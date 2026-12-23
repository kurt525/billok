import { randomUUID } from 'node:crypto';
import type { Prisma } from '@/generated/prisma/client';
import { AppError } from './app-error';
import { loadGroupBalances, lockGroupMembers } from './group-balances';
import { simplifyDebts } from './balance-calculator';
import { MAX_MONEY_CENTS } from '@/lib/money';

type Pair = { groupId: string; fromId: string; toId: string };
type Tx = Prisma.TransactionClient;

/** Serialize declarations, receipts, membership changes and confirmation in
 * the same group. The guest flow will use these methods with its verified
 * member ID, not an ID supplied by the browser. */
async function lockPaymentPair(tx: Tx, pair: Pair, actorId: string) {
  await lockGroupMembers(tx, pair.groupId);
  const group = await tx.group.findUnique({
    where: { id: pair.groupId },
    select: { currency: true, archivedAt: true },
  });
  if (!group || group.archivedAt) throw new AppError('BAD_REQUEST', 'archivedCreateSettlement');
  if (group.currency !== 'RUB') throw new AppError('BAD_REQUEST', 'rubOnlySettlement');
  if (pair.fromId === pair.toId) throw new AppError('BAD_REQUEST', 'settleWithYourself');
  const members = await tx.groupMember.findMany({
    where: { groupId: pair.groupId, userId: { in: [pair.fromId, pair.toId] } },
    select: { userId: true, removedAt: true },
  });
  if (members.length !== 2 || !members.some((m) => m.userId === actorId && !m.removedAt))
    throw new AppError('FORBIDDEN', 'settlementPartiesNotMembers');
  return members;
}
const matches = (entry: Pair, pair: Pair) =>
  entry.groupId === pair.groupId && entry.fromId === pair.fromId && entry.toId === pair.toId;

export async function declareGroupPayment(tx: Tx, input: Pair & { id: string }, actorId: string) {
  if (input.fromId !== actorId) throw new AppError('FORBIDDEN');
  const members = await lockPaymentPair(tx, input, actorId);
  const existing = await tx.groupPaymentDeclaration.findUnique({ where: { id: input.id } });
  if (existing) {
    if (!matches(existing, input)) throw new AppError('CONFLICT');
    return existing;
  }
  // A delayed retry of a withdrawn declaration must never recreate it.
  const withdrawn = await tx.activityLog.findFirst({
    where: {
      groupId: input.groupId,
      entityId: input.id,
      type: 'SETTLEMENT_DELETED',
      metadata: { path: ['declarationRevoked'], equals: true },
    },
    select: { id: true },
  });
  if (withdrawn) throw new AppError('CONFLICT', 'groupPaymentDeclarationWithdrawn');
  if (members.some((m) => m.removedAt)) throw new AppError('BAD_REQUEST', 'settlementPartiesNotMembers');
  const pending = await tx.groupPaymentDeclaration.findFirst({
    where: { groupId: input.groupId, fromId: input.fromId, toId: input.toId, settlementId: null },
  });
  if (pending) throw new AppError('CONFLICT', 'groupPaymentPending');
  const debt = simplifyDebts(await loadGroupBalances(tx, input.groupId)).find(
    (d) => d.from === input.fromId && d.to === input.toId,
  );
  if (!debt) throw new AppError('CONFLICT', 'groupPaymentDebtChanged');
  return tx.groupPaymentDeclaration.create({
    data: { id: input.id, groupId: input.groupId, fromId: input.fromId, toId: input.toId },
  });
}

/** Withdrawal is not a ledger operation. The audit entry also retires the
 * request ID, so a delayed declare retry cannot resurrect the notification. */
export async function revokeGroupPayment(tx: Tx, input: Pair & { id: string }, actorId: string) {
  if (input.fromId !== actorId) throw new AppError('FORBIDDEN');
  await lockPaymentPair(tx, input, actorId);
  const declaration = await tx.groupPaymentDeclaration.findUnique({ where: { id: input.id } });
  if (!declaration) {
    const withdrawn = await tx.activityLog.findFirst({
      where: {
        groupId: input.groupId,
        entityId: input.id,
        userId: actorId,
        type: 'SETTLEMENT_DELETED',
        metadata: { path: ['declarationRevoked'], equals: true },
      },
      select: { id: true },
    });
    if (withdrawn) return { success: true };
    throw new AppError('NOT_FOUND');
  }
  if (!matches(declaration, input)) throw new AppError('FORBIDDEN');
  if (declaration.settlementId) throw new AppError('CONFLICT', 'paymentAlreadyVerified');
  await tx.groupPaymentDeclaration.delete({ where: { id: declaration.id } });
  await tx.activityLog.create({
    data: {
      groupId: input.groupId,
      userId: actorId,
      type: 'SETTLEMENT_DELETED',
      entityId: declaration.id,
      metadata: { declarationRevoked: true, fromId: input.fromId, toId: input.toId },
    },
  });
  return { success: true };
}

export async function confirmGroupPayment(
  tx: Tx,
  input: Pair & { id: string; amount: number; declarationId?: string },
  actorId: string,
) {
  if (input.toId !== actorId) throw new AppError('FORBIDDEN');
  if (!Number.isSafeInteger(input.amount) || input.amount <= 0 || input.amount > MAX_MONEY_CENTS)
    throw new AppError('BAD_REQUEST');
  await lockPaymentPair(tx, input, actorId);
  const old = await tx.settlement.findUnique({ where: { id: input.id } });
  if (old) {
    if (
      !old.recipientConfirmed ||
      !matches(old, input) ||
      old.amount !== input.amount ||
      old.confirmationRevision !== 0
    )
      throw new AppError('CONFLICT');
    return old;
  }
  const declaration = input.declarationId
    ? await tx.groupPaymentDeclaration.findUnique({ where: { id: input.declarationId } })
    : await tx.groupPaymentDeclaration.findFirst({
        where: { groupId: input.groupId, fromId: input.fromId, toId: input.toId, settlementId: null },
      });
  if (input.declarationId && !declaration) throw new AppError('NOT_FOUND');
  if (declaration && !matches(declaration, input)) throw new AppError('FORBIDDEN');
  if (declaration?.settlementId) {
    // Different requests cannot confirm the same declaration even if the debt
    // has changed and the new requested amount is identical.
    throw new AppError('CONFLICT', 'paymentAlreadyVerified');
  }
  // With or without declaration the recipient records the actual funds;
  // never derive their amount or parties from a possibly changed net debt.
  const settlement = await tx.settlement.create({
    data: {
      id: input.id,
      groupId: input.groupId,
      fromId: input.fromId,
      toId: input.toId,
      amount: input.amount,
      currency: 'RUB',
      recipientConfirmed: true,
      ...(declaration?.originalFromId
        ? { originalFromId: declaration.originalFromId, originalFromName: declaration.originalFromName }
        : {}),
      ...(declaration?.originalToId
        ? { originalToId: declaration.originalToId, originalToName: declaration.originalToName }
        : {}),
    },
  });
  if (declaration)
    await tx.groupPaymentDeclaration.update({ where: { id: declaration.id }, data: { settlementId: settlement.id } });
  await tx.activityLog.create({
    data: {
      groupId: input.groupId,
      userId: actorId,
      type: 'SETTLEMENT_CREATED',
      entityId: settlement.id,
      metadata: {
        fromId: input.fromId,
        toId: input.toId,
        amount: input.amount,
        recipientConfirmed: true,
        declarationId: declaration?.id ?? null,
      },
    },
  });
  return settlement;
}

export async function correctGroupPayment(
  tx: Tx,
  input: { groupId: string; settlementId: string; expectedRevision: number; amount: number; reason: string },
  actorId: string,
) {
  await lockGroupMembers(tx, input.groupId);
  const current = await tx.settlement.findUnique({ where: { id: input.settlementId } });
  if (!current || current.groupId !== input.groupId || !current.recipientConfirmed) throw new AppError('NOT_FOUND');
  if (current.toId !== actorId) throw new AppError('FORBIDDEN');
  await lockPaymentPair(tx, current, actorId);
  if (current.confirmationRevision !== input.expectedRevision)
    throw new AppError('CONFLICT', 'receiptFinalizationChanged');
  if (
    !Number.isSafeInteger(input.amount) ||
    input.amount < 0 ||
    input.amount > MAX_MONEY_CENTS ||
    !input.reason.trim() ||
    input.reason.length > 500
  )
    throw new AppError('BAD_REQUEST');
  if (current.amount === input.amount) return current;
  // A cancelled record is history only; re-confirm via the current declaration
  // (or a new actual receipt), never reactivate a zeroed historical transfer.
  if (current.amount === 0) throw new AppError('CONFLICT', 'receiptFinalizationChanged');
  const updated = await tx.settlement.update({
    where: { id: current.id },
    data: { amount: input.amount, confirmationRevision: { increment: 1 } },
  });
  let reopenedDeclarationId: string | null = null;
  if (input.amount === 0) {
    const original = await tx.groupPaymentDeclaration.findUnique({ where: { settlementId: current.id } });
    if (original) {
      // Preserve the original settled declaration and its history; a fresh key
      // prevents delayed confirmation requests from confirming the reopened state.
      // An existing newer pending declaration already represents the same pair.
      const pending = await tx.groupPaymentDeclaration.findFirst({
        where: { groupId: current.groupId, fromId: current.fromId, toId: current.toId, settlementId: null },
      });
      const reopened =
        pending ??
        (await tx.groupPaymentDeclaration.create({
          data: {
            id: randomUUID(),
            groupId: current.groupId,
            fromId: current.fromId,
            toId: current.toId,
            createdAt: original.createdAt,
            originalFromId: original.originalFromId,
            originalFromName: original.originalFromName,
            originalToId: original.originalToId,
            originalToName: original.originalToName,
          },
        }));
      reopenedDeclarationId = reopened.id;
    }
  }
  await tx.activityLog.create({
    data: {
      groupId: input.groupId,
      userId: actorId,
      type: 'SETTLEMENT_CORRECTED',
      entityId: current.id,
      metadata: {
        correction: true,
        fromId: current.fromId,
        toId: current.toId,
        previousAmount: current.amount,
        amount: input.amount,
        reason: input.reason.trim(),
        revision: updated.confirmationRevision,
        ...(input.amount === 0 ? { confirmationRevoked: true, reopenedDeclarationId } : {}),
      },
    },
  });
  return updated;
}

/** Only a debtor who currently needs to pay a specific member may read that
 * member's unverified SBP details. No group-wide contact directory. */
export async function groupPaymentContact(tx: Tx, input: { groupId: string; toId: string }, actorId: string) {
  const members = await lockPaymentPair(tx, { ...input, fromId: actorId }, actorId);
  if (members.some((m) => m.removedAt)) throw new AppError('FORBIDDEN');
  const debt = simplifyDebts(await loadGroupBalances(tx, input.groupId)).find(
    (d) => d.from === actorId && d.to === input.toId,
  );
  if (!debt) throw new AppError('FORBIDDEN');
  const recipient = await tx.user.findUnique({
    where: { id: input.toId },
    select: { name: true, sbpPhone: true, sbpBankId: true },
  });
  return {
    name: recipient?.name ?? null,
    phone: recipient?.sbpPhone ?? null,
    bankId: recipient?.sbpBankId ?? null,
    amount: debt.amount,
  };
}

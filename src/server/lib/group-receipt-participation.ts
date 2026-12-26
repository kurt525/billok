import { z } from 'zod';
import type { Prisma } from '@/generated/prisma/client';
import { AppError } from './app-error';
import { lockActiveGroup } from './group-balances';
import { parseExtractedData, type ExtractedData } from './json-schemas';
import { manualKnownPartsBalance } from '@/lib/manual-known-parts';
import { MAX_MONEY_CENTS } from '@/lib/money';
import { canEditGroupReceiptPart } from '@/lib/group-receipt-payment-groups';

export const receiptParticipantIdsSchema = z.array(z.string().min(1).max(64)).max(500);
export const ownPartsChangesSchema = z
  .array(
    z.strictObject({
      itemId: z.string().min(1).max(64),
      personId: z.string().min(1).max(64).optional(),
      expectedParts: z.number().int().min(0).max(10000),
      parts: z.number().int().min(0).max(10000),
    }),
  )
  .min(1)
  .max(200);
type OwnParts = z.infer<typeof ownPartsChangesSchema>;
type ReceiptParticipation = {
  uploadedById?: string | null;
  paidById?: string | null;
  items?: readonly { assignments: readonly { userId: string; shareOfItem: number }[] }[];
};

/** A selected participant can discover an editable receipt without first
 * having a portion. Existing assignments and payment groups also authorize
 * discovery, so legacy receipts keep their original participants. */
export function isReceiptParticipant(receipt: ReceiptParticipation, data: ExtractedData, actorId: string) {
  return (
    receipt.uploadedById === actorId ||
    receipt.paidById === actorId ||
    data.participantIds?.includes(actorId) === true ||
    data.paymentGroups?.some((g) => g.memberIds.includes(actorId)) === true ||
    receipt.items?.some((i) => i.assignments.some((a) => a.userId === actorId && a.shareOfItem > 0)) === true
  );
}

function checkParticipation(receipt: ReceiptParticipation, data: ExtractedData, actorId: string, guest: boolean) {
  // Legacy account group members retain their original claim workflow. Once
  // an explicit selection exists, self-service is restricted to that check.
  if ((guest || data.participantIds !== undefined) && !isReceiptParticipant(receipt, data, actorId))
    throw new AppError('FORBIDDEN', 'notParticipant');
}

export async function saveGroupReceiptOwnParts(
  tx: Prisma.TransactionClient,
  input: { groupId: string; receiptId: string; changes: OwnParts },
  actorId: string,
  guest = false,
) {
  await lockActiveGroup(tx, input.groupId, 'archivedAddExpense');
  await tx.$queryRaw`SELECT 1 FROM "Receipt" WHERE "id" = ${input.receiptId} FOR UPDATE`;
  const receipt = await tx.receipt.findUnique({
    where: { id: input.receiptId },
    include: {
      group: { include: { members: { where: { removedAt: null } } } },
      items: { include: { assignments: true } },
    },
  });
  if (!receipt) throw new AppError('NOT_FOUND');
  if (receipt.groupId !== input.groupId || !receipt.group?.members.some((m) => m.userId === actorId))
    throw new AppError('FORBIDDEN');
  if (receipt.status !== 'COMPLETED' || receipt.isGuest) throw new AppError('BAD_REQUEST', 'receiptNotReady');
  const data = parseExtractedData(receipt.extractedData);
  checkParticipation(receipt, data, actorId, guest);
  if (receipt.group.currency !== 'RUB' || data.currency !== 'RUB') throw new AppError('BAD_REQUEST', 'rubOnlyReceipt');
  if (await tx.expense.findUnique({ where: { receiptId: receipt.id } }))
    throw new AppError('BAD_REQUEST', 'receiptAlreadyHasExpense');
  const items = receipt.items;
  const active = receipt.group.members.map((member) => member.userId);
  const changes = input.changes.map((change) => ({ ...change, userId: change.personId ?? actorId }));
  if (
    changes.some((change) => !canEditGroupReceiptPart(active, data.paymentGroups ?? [], actorId, false, change.userId))
  )
    throw new AppError('FORBIDDEN');
  const changesByItem = new Map<string, Map<string, (typeof changes)[number]>>();
  for (const change of changes) {
    if (!items.some((item) => item.id === change.itemId)) throw new AppError('BAD_REQUEST', 'receiptNotReady');
    const changed = changesByItem.get(change.itemId) ?? new Map();
    if (changed.has(change.userId)) throw new AppError('BAD_REQUEST', 'receiptNotReady');
    changed.set(change.userId, change);
    changesByItem.set(change.itemId, changed);
  }
  for (const item of items) {
    for (const change of changesByItem.get(item.id)?.values() ?? []) {
      const currentParts = item.assignments.find((a) => a.userId === change.userId)?.shareOfItem ?? 0;
      if (currentParts !== change.expectedParts && currentParts !== change.parts)
        throw new AppError('CONFLICT', 'receiptFinalizationChanged');
    }
  }
  const assignments = items.map((item) => {
    const changed = changesByItem.get(item.id);
    const parts = item.assignments.filter((a) => !changed?.has(a.userId)).map((a) => a.shareOfItem);
    for (const change of changed?.values() ?? []) if (change.parts > 0) parts.push(change.parts);
    return { receiptItemId: item.id, parts };
  });
  let known;
  try {
    known = manualKnownPartsBalance({
      itemIds: items.map((i) => i.id),
      declaredTotalPartsByItem: data.declaredTotalPartsByItem,
      assignments,
    });
  } catch (error) {
    throw new AppError('BAD_REQUEST', 'receiptNotReady', undefined, { cause: error });
  }
  if (known.overclaimed) throw new AppError('PRECONDITION_FAILED', 'receiptKnownPartsOverclaimed');
  for (const userId of new Set(changes.map((change) => change.userId))) {
    await tx.receiptItemAssignment.deleteMany({
      where: {
        userId,
        receiptItemId: { in: changes.filter((change) => change.userId === userId).map((change) => change.itemId) },
      },
    });
  }
  const own = changes
    .filter((c) => c.parts > 0)
    .map((c) => ({ receiptItemId: c.itemId, userId: c.userId, shareOfItem: c.parts }));
  if (own.length) await tx.receiptItemAssignment.createMany({ data: own });
  return { success: true };
}

export async function saveGroupReceiptOwnTip(
  tx: Prisma.TransactionClient,
  input: { groupId: string; receiptId: string; tipCents: number },
  actorId: string,
  guest = false,
) {
  if (!Number.isSafeInteger(input.tipCents) || input.tipCents < 0 || input.tipCents > MAX_MONEY_CENTS)
    throw new AppError('BAD_REQUEST');
  // Group then receipt locks are the same order used by claims, removal,
  // archive and finalization. A revoked guest cannot write after revocation.
  await lockActiveGroup(tx, input.groupId, 'archivedAddExpense');
  const [locked] = await tx.$queryRaw<
    { id: string }[]
  >`SELECT "id" FROM "Receipt" WHERE "id" = ${input.receiptId} FOR UPDATE`;
  if (!locked) throw new AppError('NOT_FOUND');
  const receipt = await tx.receipt.findUnique({
    where: { id: input.receiptId },
    include: { items: { include: { assignments: true } } },
  });
  if (!receipt || receipt.groupId !== input.groupId) throw new AppError('NOT_FOUND');
  if (receipt.status !== 'COMPLETED' || receipt.isGuest) throw new AppError('BAD_REQUEST', 'receiptNotReady');
  const [group, member, expense] = await Promise.all([
    tx.group.findUnique({ where: { id: input.groupId }, select: { currency: true, archivedAt: true } }),
    tx.groupMember.findUnique({ where: { userId_groupId: { userId: actorId, groupId: input.groupId } } }),
    tx.expense.findUnique({ where: { receiptId: input.receiptId } }),
  ]);
  if (!member || member.removedAt) throw new AppError('FORBIDDEN');
  if (!group || group.archivedAt) throw new AppError('BAD_REQUEST', 'archivedAddExpense');
  if (group.currency.toUpperCase() !== 'RUB') throw new AppError('BAD_REQUEST', 'rubOnlyReceipt');
  if (expense) throw new AppError('BAD_REQUEST', 'receiptAlreadyHasExpense');
  const data = parseExtractedData(receipt.extractedData);
  checkParticipation(receipt, data, actorId, guest);
  if (data.currency.toUpperCase() !== 'RUB' || data.tax !== 0 || data.tip !== 0)
    throw new AppError('BAD_REQUEST', 'rubOnlyReceipt');
  const raw = data.personalTips;
  const tips = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, number>) : {};
  if ((tips[actorId] ?? 0) !== input.tipCents) {
    await tx.receipt.update({
      where: { id: input.receiptId },
      data: {
        extractedData: { ...data, personalTips: { ...tips, [actorId]: input.tipCents } } as Prisma.InputJsonValue,
      },
    });
  }
  return { success: true, tipCents: input.tipCents };
}

export async function setGroupReceiptParticipants(
  tx: Prisma.TransactionClient,
  input: { groupId: string; receiptId: string; participantIds: string[]; expectedParticipantIds: string[] },
  actorId: string,
) {
  await lockActiveGroup(tx, input.groupId, 'archivedAddExpense');
  await tx.$queryRaw`SELECT 1 FROM "Receipt" WHERE "id" = ${input.receiptId} FOR UPDATE`;
  const receipt = await tx.receipt.findUnique({
    where: { id: input.receiptId },
    include: {
      group: { include: { members: { where: { removedAt: null } } } },
      items: { include: { assignments: true } },
    },
  });
  if (
    !receipt ||
    receipt.groupId !== input.groupId ||
    receipt.uploadedById !== actorId ||
    !receipt.group?.members.some((m) => m.userId === actorId)
  )
    throw new AppError('FORBIDDEN');
  if (
    receipt.status !== 'COMPLETED' ||
    receipt.isGuest ||
    (await tx.expense.findUnique({ where: { receiptId: receipt.id } }))
  )
    throw new AppError('BAD_REQUEST', 'receiptNotReady');
  const data = parseExtractedData(receipt.extractedData);
  const old = [...(data.participantIds ?? [])].sort();
  if (JSON.stringify(old) !== JSON.stringify([...input.expectedParticipantIds].sort()))
    throw new AppError('CONFLICT', 'receiptFinalizationChanged');
  const ids = [...new Set(input.participantIds)].sort();
  const active = new Set(receipt.group.members.map((m) => m.userId));
  if (ids.length !== input.participantIds.length || ids.some((id) => !active.has(id)))
    throw new AppError('BAD_REQUEST', 'assigneeNotMember');
  await tx.receipt.update({
    where: { id: receipt.id },
    data: { extractedData: { ...data, participantIds: ids } as Prisma.InputJsonValue },
  });
  return { success: true, participantIds: ids };
}

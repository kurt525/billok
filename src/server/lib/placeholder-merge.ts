import { AppError } from './app-error';
import { isAllowedRegistrationEmailDomain } from './registration-email-domain';
import { lockGroupMembers } from './group-balances';
import { parseExtractedData } from './json-schemas';
import { planGroupReceiptIdentityMerge } from '@/lib/group-receipt-identity-merge';
import type { Prisma, SplitMode } from '@/generated/prisma/client';

type ShareFields = { amount: number; shares: number; percentage: number | null };

/**
 * One person's share of an expense that the placeholder merged into them was
 * also in: the two amounts added up. Share units or percentages recomputed for
 * the merged person can land a cent away from what's stored (the edit form's
 * rounding depends on member order), so the expense becomes an exact split of
 * its stored amounts, and saving it unchanged moves nothing. A receipt split
 * keeps its mode; the edit form already opens it as exact amounts.
 */
export function combineShares(
  mode: SplitMode,
  target: ShareFields,
  placeholder: ShareFields,
): { mode: SplitMode; share: ShareFields } {
  return {
    mode: mode === 'ITEM' ? 'ITEM' : 'EXACT',
    share: { amount: target.amount + placeholder.amount, shares: 1, percentage: null },
  };
}

/**
 * Hand a placeholder's expenses, shares, payments and receipts in one group to
 * the member with an account they stand for, then delete the placeholder once
 * no group has them. Run inside the caller's transaction. Returns false, moving
 * nothing, when the placeholder is no longer in the group (merged or removed
 * by a transaction that got there first).
 *
 * A placeholder removed from the group at a zero balance (#284) can still be
 * merged, unless `requireCurrent`: a claim link is for a placeholder who is
 * still in the group.
 */
export async function mergePlaceholderIntoUser(
  tx: Prisma.TransactionClient,
  placeholderUserId: string,
  realUserId: string,
  groupId: string,
  { requireCurrent = false }: { requireCurrent?: boolean } = {},
): Promise<boolean> {
  if (placeholderUserId === realUserId) {
    throw new AppError('BAD_REQUEST', 'mergeIntoItself');
  }
  // No placeholder merge can ever absorb or delete the ONE global owner row,
  // even if a historical/forged flag incorrectly says isPlaceholder=true.
  // Group OWNER roles are unrelated to the single BillOK OwnerBootstrap ID.
  // Read inside the caller's transaction; database invariants are separate
  // acceptance work under Issue 6.12.10.
  const billokOwner = await tx.ownerBootstrap.findUnique({
    where: { id: 1 },
    select: { userId: true },
  });
  if (billokOwner?.userId === placeholderUserId) throw new AppError('FORBIDDEN');
  await lockGroupMembers(tx, groupId);
  // Hard guard: this reassigns financial history and may delete the user row,
  // so it must never run against a real (non-placeholder) account.
  const [placeholder, target, group] = await Promise.all([
    tx.user.findUnique({
      where: { id: placeholderUserId },
      select: { isPlaceholder: true, suspendedAt: true, name: true, placeholderName: true },
    }),
    tx.user.findUnique({
      where: { id: realUserId },
      select: { isPlaceholder: true, suspendedAt: true, emailVerified: true, email: true },
    }),
    tx.group.findUnique({ where: { id: groupId }, select: { archivedAt: true } }),
  ]);
  if (!placeholder?.isPlaceholder) {
    throw new AppError('BAD_REQUEST', 'notPlaceholderUser');
  }
  // A deleted account is kept as a placeholder for its history, which can
  // span groups it left, so it stays as it is.
  if (placeholder.suspendedAt) {
    throw new AppError('BAD_REQUEST', 'mergeDeletedAccount');
  }
  if (
    !target ||
    target.isPlaceholder ||
    target.suspendedAt ||
    !target.emailVerified ||
    !isAllowedRegistrationEmailDomain(target.email)
  ) {
    throw new AppError('BAD_REQUEST', 'mergeTargetNeedsAccount');
  }
  // History handed to someone outside the group couldn't be settled. Lock their
  // membership row (Prisma has no row-lock API): a removal waits for this
  // transaction, and one that got in first leaves no row to lock.
  const targetMembership = await tx.$queryRaw<{ id: string }[]>`
    SELECT "id" FROM "GroupMember" WHERE "userId" = ${realUserId} AND "groupId" = ${groupId} AND "removedAt" IS NULL FOR SHARE`;
  if (targetMembership.length === 0) {
    throw new AppError('BAD_REQUEST', 'mergeTargetNotMember');
  }
  // An archived group refuses changes to its expenses and payments, and a
  // merge rewrites both.
  if (group?.archivedAt) {
    throw new AppError('BAD_REQUEST', 'mergeArchivedGroup');
  }

  // The target may already have a pending notification for the same pair.
  // Never collapse or silently acknowledge either transfer. Require resolution
  // before merging an ambiguous pair or a pending transfer between identities.
  const pending = await tx.groupPaymentDeclaration.findMany({
    where: {
      groupId,
      settlementId: null,
      OR: [{ fromId: { in: [placeholderUserId, realUserId] } }, { toId: { in: [placeholderUserId, realUserId] } }],
    },
    select: { fromId: true, toId: true },
  });
  const mappedPairs = new Set<string>();
  for (const payment of pending) {
    const from = payment.fromId === placeholderUserId ? realUserId : payment.fromId;
    const to = payment.toId === placeholderUserId ? realUserId : payment.toId;
    const key = JSON.stringify([from, to]);
    if (from === to || mappedPairs.has(key)) throw new AppError('PRECONDITION_FAILED', 'mergePendingPayments');
    mappedPairs.add(key);
  }
  // Inspect the entire receipt before changing any financial identity. Merely
  // moving expense shares is insufficient when the guest is represented by
  // another participant and has no separate expense share.
  const receipts = await tx.receipt.findMany({
    where: { OR: [{ groupId }, { expense: { groupId } }] },
    include: {
      items: { orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }], include: { assignments: true } },
      expense: { include: { shares: true } },
    },
  });
  const plans = [];
  for (const receipt of receipts) {
    const data = parseExtractedData(receipt.extractedData);
    const tips = data.personalTips as Record<string, number> | undefined;
    if (
      !receipt.items.some((item) => item.assignments.some((a) => a.userId === placeholderUserId)) &&
      !data.paymentGroups?.some((g) => g.memberIds.includes(placeholderUserId)) &&
      !data.participantIds?.includes(placeholderUserId) &&
      !Object.hasOwn(tips ?? {}, placeholderUserId) &&
      receipt.paidById !== placeholderUserId &&
      receipt.expense?.paidById !== placeholderUserId
    )
      continue;
    try {
      const plan = planGroupReceiptIdentityMerge({
        data: { ...data, ...(tips !== undefined ? { personalTips: tips } : {}) },
        creatorId: receipt.uploadedById,
        payerId: receipt.expense?.paidById ?? receipt.paidById,
        items: receipt.items,
        expense: receipt.expense,
        sourceId: placeholderUserId,
        targetId: realUserId,
      });
      plans.push({ id: receipt.id, data: plan.data });
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      throw new AppError('PRECONDITION_FAILED', 'mergeReceiptConflict');
    }
  }

  // Removing the membership first locks it: a second merge of the same
  // placeholder waits here, then finds nothing to remove and stops.
  const removed = await tx.groupMember.deleteMany({
    where: { userId: placeholderUserId, groupId, ...(requireCurrent ? { removedAt: null } : {}) },
  });
  if (removed.count === 0) {
    return false;
  }

  for (const plan of plans) {
    await tx.receipt.update({ where: { id: plan.id }, data: { extractedData: plan.data as Prisma.InputJsonValue } });
  }

  // Preserve every historical transfer, even a transfer becoming internal
  // to the merged identity. It has zero effect on the net group balance.
  // Snapshot the original guest, not their replacement's display name.
  const originalName = placeholder.name ?? placeholder.placeholderName ?? null;
  await tx.settlement.updateMany({
    where: { groupId, fromId: placeholderUserId, originalFromId: null },
    data: { originalFromId: placeholderUserId, originalFromName: originalName },
  });
  await tx.settlement.updateMany({
    where: { groupId, toId: placeholderUserId, originalToId: null },
    data: { originalToId: placeholderUserId, originalToName: originalName },
  });

  const shares = await tx.expenseShare.findMany({
    where: { userId: placeholderUserId, expense: { groupId } },
    include: { expense: { select: { splitMode: true } } },
  });
  for (const share of shares) {
    const existing = await tx.expenseShare.findUnique({
      where: { expenseId_userId: { expenseId: share.expenseId, userId: realUserId } },
    });
    if (!existing) {
      await tx.expenseShare.update({ where: { id: share.id }, data: { userId: realUserId } });
      continue;
    }
    const combined = combineShares(share.expense.splitMode, existing, share);
    await tx.expenseShare.delete({ where: { id: share.id } });
    await tx.expenseShare.update({ where: { id: existing.id }, data: combined.share });
    if (combined.mode !== share.expense.splitMode) {
      await tx.expense.update({ where: { id: share.expenseId }, data: { splitMode: combined.mode } });
    }
  }

  const groupReceiptItemIds = (
    await tx.receiptItem.findMany({
      where: {
        receipt: {
          OR: [{ expense: { groupId } }, { groupId }],
        },
      },
      select: { id: true },
    })
  ).map((ri) => ri.id);
  if (groupReceiptItemIds.length > 0) {
    const placeholderAssignments = await tx.receiptItemAssignment.findMany({
      where: { userId: placeholderUserId, receiptItemId: { in: groupReceiptItemIds } },
    });
    for (const assignment of placeholderAssignments) {
      const existing = await tx.receiptItemAssignment.findFirst({
        where: { receiptItemId: assignment.receiptItemId, userId: realUserId },
      });
      if (existing) {
        await tx.receiptItemAssignment.update({
          where: { id: existing.id },
          data: { shareOfItem: existing.shareOfItem + assignment.shareOfItem },
        });
        await tx.receiptItemAssignment.delete({ where: { id: assignment.id } });
      } else {
        await tx.receiptItemAssignment.update({
          where: { id: assignment.id },
          data: { userId: realUserId },
        });
      }
    }
  }

  // A receipt saved for later keeps its payer until it becomes an expense
  await tx.receipt.updateMany({
    where: { paidById: placeholderUserId, OR: [{ groupId }, { expense: { groupId } }] },
    data: { paidById: realUserId },
  });

  await tx.expense.updateMany({
    where: { paidById: placeholderUserId, groupId },
    data: { paidById: realUserId },
  });
  await tx.expense.updateMany({
    where: { addedById: placeholderUserId, groupId },
    data: { addedById: realUserId },
  });

  await tx.settlement.updateMany({
    where: { fromId: placeholderUserId, groupId },
    data: { fromId: realUserId },
  });
  await tx.settlement.updateMany({
    where: { toId: placeholderUserId, groupId },
    data: { toId: realUserId },
  });

  await tx.groupPaymentDeclaration.updateMany({
    where: { groupId, fromId: placeholderUserId, originalFromId: null },
    data: { originalFromId: placeholderUserId, originalFromName: originalName },
  });
  await tx.groupPaymentDeclaration.updateMany({
    where: { groupId, toId: placeholderUserId, originalToId: null },
    data: { originalToId: placeholderUserId, originalToName: originalName },
  });
  // Confirmed declarations remain attached to the same immutable ledger row;
  // pending pairs were validated above while holding the same group lock.
  await tx.groupPaymentDeclaration.updateMany({
    where: { fromId: placeholderUserId, groupId },
    data: { fromId: realUserId },
  });
  await tx.groupPaymentDeclaration.updateMany({
    where: { toId: placeholderUserId, groupId },
    data: { toId: realUserId },
  });

  await tx.activityLog.updateMany({
    where: { userId: placeholderUserId, groupId },
    data: { userId: realUserId },
  });

  await tx.activityLog.create({
    data: {
      groupId,
      userId: realUserId,
      type: 'PLACEHOLDER_MERGED',
      metadata: { mergedPlaceholderId: placeholderUserId },
    },
  });

  const remainingMemberships = await tx.groupMember.count({
    where: { userId: placeholderUserId },
  });
  if (remainingMemberships === 0) {
    await tx.user.delete({ where: { id: placeholderUserId } });
  }
  return true;
}

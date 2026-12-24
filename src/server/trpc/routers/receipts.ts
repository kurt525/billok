import { z } from 'zod';
import { createHash, randomUUID } from 'node:crypto';
import { AppError } from '@/server/lib/app-error';
import { Prisma } from '@/generated/prisma/client';
import type { PrismaClient } from '@/generated/prisma/client';
import { createTRPCRouter, protectedProcedure, groupMemberProcedure } from '../init';
import { parseExtractedData } from '../../lib/json-schemas';
import { stripUndefined } from '../../lib/strip-undefined';
import { lockActiveGroup } from '../../lib/group-balances';
import {
  calculateManualReceiptTotals,
  calculateTotalsWithPersonalTips,
  manualPortionProgress,
} from '@/lib/manual-receipt-split';
import { MAX_MONEY_CENTS } from '@/lib/money';
import { manualPartsConfirmationSnapshot } from '@/lib/manual-parts-confirmation';
import { manualKnownPartsBalance } from '@/lib/manual-known-parts';
import { deleteUnusedSplitReceipts } from '../../lib/receipt-cleanup';
import { planGroupReceiptRevision } from '@/lib/group-receipt-revision';
import {
  consolidateGroupReceiptShares,
  groupReceiptPaymentGroupsSchema,
  type GroupReceiptPaymentGroups,
} from '@/lib/group-receipt-payment-groups';
import { receiptGroupsRevision } from '@/lib/receipt-payment-groups';
import {
  ownPartsChangesSchema,
  receiptParticipantIdsSchema,
  saveGroupReceiptOwnParts,
  saveGroupReceiptOwnTip,
  setGroupReceiptParticipants,
} from '../../lib/group-receipt-participation';
import { manualExpenseBreakdown } from '@/lib/manual-expense-breakdown';

/**
 * Verify that a receipt exists and the user has access to it (via group membership).
 * When additional `include` fields are passed, the return type is widened since
 * Prisma cannot statically infer dynamic includes -- callers should cast as needed.
 */
async function verifyReceiptAccess(
  db: PrismaClient | Prisma.TransactionClient,
  receiptId: string,
  userId: string,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  include?: Record<string, any>,
) {
  const receipt = await db.receipt.findUnique({
    where: { id: receiptId },
    // A placeholder removed from the group keeps their row (#284), which isn't membership
    include: { group: { include: { members: { where: { removedAt: null } } } }, ...include },
  });
  if (!receipt) throw new AppError('NOT_FOUND');
  if (receipt.group) {
    const isMember = receipt.group.members.some((m: { userId: string }) => m.userId === userId);
    if (!isMember) throw new AppError('FORBIDDEN');
  } else {
    // Ungrouped receipt: only the uploader can access it
    if (receipt.uploadedById !== userId) {
      throw new AppError('FORBIDDEN');
    }
  }
  return receipt;
}

/** Item writes are draft-only and must serialize with finalization.
 * Do not allow direct item endpoints to bypass the atomic finalized correction.
 */
async function withEditableReceipt<T>(
  db: PrismaClient,
  receiptId: string,
  userId: string,
  write: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  const initial = await verifyReceiptAccess(db, receiptId, userId);
  if (initial.uploadedById !== userId) throw new AppError('FORBIDDEN');
  return db.$transaction(async (tx) => {
    if (initial.groupId) await lockActiveGroup(tx, initial.groupId, 'archivedEditExpense');
    await tx.$queryRaw`SELECT 1 FROM "Receipt" WHERE "id" = ${receiptId} FOR UPDATE`;
    const current = await verifyReceiptAccess(tx, receiptId, userId);
    if (current.groupId !== initial.groupId || current.uploadedById !== userId) throw new AppError('FORBIDDEN');
    if (current.status !== 'COMPLETED') throw new AppError('BAD_REQUEST', 'receiptNotReady');
    if (await tx.expense.findUnique({ where: { receiptId } })) {
      throw new AppError('BAD_REQUEST', 'receiptAlreadyHasExpense');
    }
    return write(tx);
  });
}

function savedAssignmentsRevision(rows: readonly { receiptItemId: string; userId: string; shareOfItem: number }[]) {
  return createHash('sha256')
    .update(
      JSON.stringify(
        rows
          .map((row) => [row.receiptItemId, row.userId, row.shareOfItem])
          .sort((a, b) => String(a[0]).localeCompare(String(b[0])) || String(a[1]).localeCompare(String(b[1]))),
      ),
    )
    .digest('hex');
}

function manualReceiptRevision(receipt: {
  extractedData: unknown;
  paidById?: string | null;
  items: readonly {
    id: string;
    name: string;
    quantity: number;
    totalPrice: number;
    assignments: readonly { userId: string; shareOfItem: number }[];
  }[];
}): string {
  const data = parseExtractedData(receipt.extractedData);
  return createHash('sha256')
    .update(
      JSON.stringify({
        parts: manualPartsConfirmationSnapshot({
          items: receipt.items,
          declaredTotalPartsByItem: data.declaredTotalPartsByItem,
          assignments: receipt.items
            .filter((item) => item.assignments.length > 0)
            .map((item) => ({
              receiptItemId: item.id,
              people: item.assignments.map((assignment) => ({
                userId: assignment.userId,
                parts: assignment.shareOfItem,
              })),
            })),
        }),
        details: receipt.items
          .map((item) => [item.id, item.name, item.quantity])
          .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
        tips: Object.entries((data.personalTips ?? {}) as Record<string, number>).sort(([a], [b]) =>
          a.localeCompare(b),
        ),
        payer: receipt.paidById ?? null,
        paymentGroups: receiptGroupsRevision(data.paymentGroups ?? []),
        participantIds: data.participantIds ? [...data.participantIds].sort() : null,
      }),
    )
    .digest('hex');
}

export const receiptsRouter = createTRPCRouter({
  // Manual group receipts reuse ReceiptItem and ReceiptItemAssignment; never require OCR.
  createManual: groupMemberProcedure.input(z.object({ groupId: z.string() })).mutation(async ({ ctx, input }) => {
    return ctx.db.$transaction(async (tx) => {
      await lockActiveGroup(tx, input.groupId, 'archivedAddExpense');
      // Guard direct API calls as well as the RUB-only mobile form. This read
      // follows the group row lock, so a concurrent currency change cannot
      // slip between validation and creating the manual receipt.
      const group = await tx.group.findUnique({
        where: { id: input.groupId },
        select: { currency: true },
      });
      if (!group || group.currency.toUpperCase() !== 'RUB') {
        throw new AppError('BAD_REQUEST', 'rubOnlyReceipt');
      }
      const receipt = await tx.receipt.create({
        data: {
          groupId: input.groupId,
          uploadedById: ctx.user.id,
          savedById: ctx.user.id,
          status: 'COMPLETED',
          extractedData: { merchantName: '', subtotal: 0, tax: 0, tip: 0, total: 0, currency: 'RUB' },
        },
      });
      return { receiptId: receipt.id };
    });
  }),

  getReceiptItems: protectedProcedure.input(z.object({ receiptId: z.string() })).query(async ({ ctx, input }) => {
    const receipt = await verifyReceiptAccess(ctx.db, input.receiptId, ctx.user.id, {
      items: {
        orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
        include: { assignments: true },
      },
      expense: { select: { id: true, paidById: true } },
    });

    type ReceiptItem = {
      id: string;
      name: string;
      quantity: number;
      unitPrice: number;
      totalPrice: number;
      sortOrder: number;
      assignments: { id: string; receiptItemId: string; userId: string; shareOfItem: number }[];
    };

    const receiptWithItems = receipt as typeof receipt & {
      items: ReceiptItem[];
      expense?: { id: string; paidById: string } | null;
    };

    return {
      receipt: {
        id: receiptWithItems.id,
        groupId: receiptWithItems.groupId,
        expenseId: receiptWithItems.expense?.id ?? null,
        status: receiptWithItems.status,
        isManual: true,
        creatorId: receiptWithItems.uploadedById,
        paidById: receiptWithItems.expense?.paidById ?? receiptWithItems.paidById,
        extractedData: receiptWithItems.extractedData as {
          merchantName?: string;
          date?: string;
          subtotal: number;
          tax: number;
          tip: number;
          total: number;
          currency: string;
          personalTips?: Record<string, number>;
          participantIds?: string[];
          paymentGroups?: GroupReceiptPaymentGroups;
          declaredTotalPartsByItem?: Record<string, number>;
        } | null,
      },
      items: receiptWithItems.items as ReceiptItem[],
      finalizationRevision: manualReceiptRevision(receiptWithItems),
      assignmentsRevision: savedAssignmentsRevision(
        receiptWithItems.items.flatMap((item) =>
          item.assignments.map((claim) => ({
            receiptItemId: item.id,
            userId: claim.userId,
            shareOfItem: claim.shareOfItem,
          })),
        ),
      ),
    };
  }),

  // Optional original count for one hand-entered dish. Only the receipt
  // creator may set/clear the control value; it never replaces consumption
  // claims or creates amounts outside the receipt.
  setManualItemTotalParts: groupMemberProcedure
    .input(
      z.object({
        groupId: z.string(),
        receiptId: z.string(),
        itemId: z.string(),
        totalParts: z.number().int().min(1).max(10000).nullable(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      return ctx.db.$transaction(async (tx) => {
        await lockActiveGroup(tx, input.groupId, 'archivedAddExpense');
        const [locked] = await tx.$queryRaw<{ id: string }[]>`
          SELECT "id" FROM "Receipt" WHERE "id" = ${input.receiptId} FOR UPDATE`;
        if (!locked) throw new AppError('NOT_FOUND');
        const receipt = await tx.receipt.findUnique({ where: { id: input.receiptId } });
        if (!receipt || receipt.groupId !== input.groupId) throw new AppError('NOT_FOUND');
        if (receipt.uploadedById !== ctx.user.id) throw new AppError('FORBIDDEN');
        if (receipt.status !== 'COMPLETED') {
          throw new AppError('BAD_REQUEST', 'receiptNotReady');
        }
        const group = await tx.group.findUnique({
          where: { id: input.groupId },
          select: { currency: true },
        });
        if (!group || group.currency.toUpperCase() !== 'RUB') {
          throw new AppError('BAD_REQUEST', 'rubOnlyReceipt');
        }
        if (await tx.expense.findUnique({ where: { receiptId: input.receiptId } })) {
          throw new AppError('BAD_REQUEST', 'receiptAlreadyHasExpense');
        }
        const item = await tx.receiptItem.findUnique({ where: { id: input.itemId } });
        if (!item || item.receiptId !== receipt.id) throw new AppError('NOT_FOUND');
        const extracted = parseExtractedData(receipt.extractedData);
        if (extracted.currency.toUpperCase() !== 'RUB') throw new AppError('BAD_REQUEST', 'rubOnlyReceipt');
        const original = extracted.declaredTotalPartsByItem;
        const saved =
          original && typeof original === 'object' && !Array.isArray(original)
            ? (original as Record<string, number>)
            : {};
        // Reject a new limit lower than already-saved personal claims.
        if (input.totalParts !== null) {
          const claims = await tx.receiptItemAssignment.findMany({
            where: { receiptItemId: input.itemId },
            select: { shareOfItem: true },
          });
          if (
            manualPortionProgress(
              claims.map((claim) => claim.shareOfItem),
              input.totalParts,
            ).overclaimed
          ) {
            throw new AppError('BAD_REQUEST', 'receiptNotReady');
          }
        }
        if ((saved[input.itemId] ?? null) !== input.totalParts) {
          const next = { ...saved };
          if (input.totalParts === null) delete next[input.itemId];
          else next[input.itemId] = input.totalParts;
          await tx.receipt.update({
            where: { id: receipt.id },
            data: { extractedData: { ...extracted, declaredTotalPartsByItem: next } as Prisma.InputJsonValue },
          });
        }
        return { success: true, totalParts: input.totalParts };
      });
    }),

  // One voluntary RUB tip per registered participant, stored alongside this
  // unfinalized manual receipt. Separate from dish prices and all expense debts
  // until the subsequent personal-tip settlement stage.
  setPersonalTip: groupMemberProcedure
    .input(
      z.strictObject({
        groupId: z.string(),
        receiptId: z.string(),
        tipCents: z.number().int().min(0).max(MAX_MONEY_CENTS),
      }),
    )
    .mutation(({ ctx, input }) => {
      if (ctx.impersonating) throw new AppError('FORBIDDEN');
      return ctx.db.$transaction((tx) => saveGroupReceiptOwnTip(tx, input, ctx.user.id));
    }),

  updateItem: protectedProcedure
    .input(
      z.object({
        itemId: z.string(),
        name: z.string().trim().min(1).max(200).optional(),
        quantity: z.number().int().min(1).max(MAX_MONEY_CENTS).optional(),
        unitPrice: z.number().int().min(0).max(MAX_MONEY_CENTS).optional(),
        totalPrice: z.number().int().min(0).max(MAX_MONEY_CENTS).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const item = await ctx.db.receiptItem.findUnique({
        where: { id: input.itemId },
      });
      if (!item) throw new AppError('NOT_FOUND');
      const { itemId, ...data } = input;
      return withEditableReceipt(ctx.db, item.receiptId, ctx.user.id, (tx) =>
        tx.receiptItem.update({ where: { id: itemId }, data: stripUndefined(data) }),
      );
    }),

  addItem: protectedProcedure
    .input(
      z.object({
        receiptId: z.string(),
        name: z.string().trim().min(1).max(200),
        quantity: z.number().int().min(1).max(MAX_MONEY_CENTS).default(1),
        unitPrice: z.number().int().min(0).max(MAX_MONEY_CENTS),
        totalPrice: z.number().int().min(0).max(MAX_MONEY_CENTS),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      return withEditableReceipt(ctx.db, input.receiptId, ctx.user.id, async (tx) => {
        const maxSort = await tx.receiptItem.findFirst({
          where: { receiptId: input.receiptId },
          orderBy: { sortOrder: 'desc' },
          select: { sortOrder: true },
        });
        return tx.receiptItem.create({
          data: {
            receiptId: input.receiptId,
            name: input.name,
            quantity: input.quantity,
            unitPrice: input.unitPrice,
            totalPrice: input.totalPrice,
            sortOrder: (maxSort?.sortOrder ?? 0) + 1,
          },
        });
      });
    }),

  deleteItem: protectedProcedure.input(z.object({ itemId: z.string() })).mutation(async ({ ctx, input }) => {
    const item = await ctx.db.receiptItem.findUnique({
      where: { id: input.itemId },
    });
    if (!item) throw new AppError('NOT_FOUND');
    return withEditableReceipt(ctx.db, item.receiptId, ctx.user.id, async (tx) => {
      await tx.receiptItemAssignment.deleteMany({ where: { receiptItemId: input.itemId } });
      await tx.receiptItem.delete({ where: { id: input.itemId } });
      return { success: true };
    });
  }),

  splitItem: protectedProcedure
    .input(
      z.object({
        itemId: z.string(),
        splitQuantity: z.number().int().min(1),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const item = await ctx.db.receiptItem.findUnique({
        where: { id: input.itemId },
      });
      if (!item) throw new AppError('NOT_FOUND');
      return withEditableReceipt(ctx.db, item.receiptId, ctx.user.id, async (tx) => {
        const current = await tx.receiptItem.findUniqueOrThrow({
          where: { id: input.itemId },
        });

        if (input.splitQuantity >= current.quantity) {
          throw new AppError('BAD_REQUEST', 'splitQuantityOverTotal');
        }

        const maxNewTotal = current.totalPrice - 1;
        if (maxNewTotal <= 0) {
          throw new AppError('BAD_REQUEST', 'itemPriceTooLowToSplit');
        }

        const newTotalPrice = Math.min(current.unitPrice * input.splitQuantity, maxNewTotal);
        const remainingQuantity = current.quantity - input.splitQuantity;
        const remainingTotalPrice = current.totalPrice - newTotalPrice;

        if (newTotalPrice <= 0 || remainingTotalPrice <= 0) {
          throw new AppError('BAD_REQUEST', 'splitPriceInvalid');
        }

        await tx.receiptItem.updateMany({
          where: {
            receiptId: current.receiptId,
            sortOrder: { gt: current.sortOrder },
          },
          data: { sortOrder: { increment: 1 } },
        });

        await tx.receiptItem.update({
          where: { id: input.itemId },
          data: {
            quantity: remainingQuantity,
            totalPrice: remainingTotalPrice,
          },
        });

        return tx.receiptItem.create({
          data: {
            receiptId: current.receiptId,
            name: current.name,
            quantity: input.splitQuantity,
            unitPrice: current.unitPrice,
            totalPrice: newTotalPrice,
            sortOrder: current.sortOrder + 1,
          },
        });
      });
    }),

  assignItemsAndCreateExpense: groupMemberProcedure
    .input(
      z.object({
        groupId: z.string(),
        receiptId: z.string(),
        title: z.string().min(1).max(200),
        paidById: z.string(),
        tipOverride: z.never().optional(), // shared tips are not part of BillOK receipts
        confirmedPartsSnapshot: z.string().max(500000).optional(),
        expectedRevision: z
          .string()
          .regex(/^[a-f0-9]{64}$/)
          .optional(),
        assignments: z.array(
          z.object({
            receiptItemId: z.string(),
            userIds: z.array(z.string()).min(1),
            parts: z.array(z.number().int().min(1).max(10000)).optional(),
          }),
        ),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      // Refuse an archived group before receipt checks;
      // lockActiveGroup in the transaction is the check that holds (#289)
      const group = await ctx.db.group.findUnique({ where: { id: input.groupId } });
      if (group?.archivedAt) {
        throw new AppError('BAD_REQUEST', 'archivedCreateExpense');
      }
      if (!group || group.currency.toUpperCase() !== 'RUB') {
        throw new AppError('BAD_REQUEST', 'rubOnlyReceipt');
      }

      const receipt = await ctx.db.receipt.findUnique({
        where: { id: input.receiptId },
        include: { items: { orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }] } },
      });
      if (!receipt || receipt.status !== 'COMPLETED') {
        throw new AppError('BAD_REQUEST', 'receiptNotReady');
      }

      // Verify the caller has access to this receipt
      if (receipt.groupId) {
        // If already assigned to a group, it must match the target group
        if (receipt.groupId !== input.groupId) {
          throw new AppError('FORBIDDEN', 'receiptInOtherGroup');
        }
      } else {
        // Ungrouped receipt: only the uploader can use it
        if (receipt.uploadedById !== ctx.user.id) {
          throw new AppError('FORBIDDEN');
        }
      }

      const extractedData = parseExtractedData(receipt.extractedData);
      if (extractedData.currency.toUpperCase() !== 'RUB') {
        throw new AppError('BAD_REQUEST', 'rubOnlyReceipt');
      }
      {
        const itemIds = new Set(receipt.items.map((item) => item.id));
        const assigned = input.assignments.map((assignment) => assignment.receiptItemId);
        if (
          !itemIds.size ||
          input.assignments.length !== itemIds.size ||
          new Set(assigned).size !== itemIds.size ||
          assigned.some((id) => !itemIds.has(id)) ||
          input.assignments.some(
            (a) =>
              new Set(a.userIds).size !== a.userIds.length ||
              (a.parts !== undefined && a.parts.length !== a.userIds.length),
          )
        ) {
          throw new AppError('BAD_REQUEST', 'receiptNotReady');
        }
      }

      // Prices already include restaurant taxes. Additional tax and common
      // tips are not supported; personal voluntary tips are a separate step.
      if (extractedData.tax !== 0 || extractedData.tip !== 0) {
        throw new AppError('BAD_REQUEST', 'receiptExtraChargesNotSupported');
      }

      // Build item map and verify all referenced items belong to this receipt
      const itemMap = new Map(receipt.items.map((item) => [item.id, item]));
      for (const a of input.assignments) {
        if (!itemMap.has(a.receiptItemId)) {
          throw new AppError('BAD_REQUEST', 'itemNotOnReceipt');
        }
      }

      // All BillOK receipts are manual; each share uses integer kopecks.
      const totalAmount = receipt.items.reduce((sum, item) => sum + item.totalPrice, 0);
      const orderedAssignments = [...input.assignments].sort(
        (a, b) =>
          receipt.items.findIndex((item) => item.id === a.receiptItemId) -
          receipt.items.findIndex((item) => item.id === b.receiptItemId),
      );
      const userTotals = calculateManualReceiptTotals({
        items: receipt.items,
        assignments: orderedAssignments.map((a) => ({
          receiptItemId: a.receiptItemId,
          people: a.userIds.map((userId, i) => ({ userId, parts: a.parts?.[i] ?? 1 })),
        })),
        creatorId: receipt.uploadedById ?? ctx.user.id,
      });

      // Save assignments in a single batch (replaces N×M individual upserts)
      const assignmentData = input.assignments.flatMap((a) =>
        a.userIds.map((userId, i) => ({
          receiptItemId: a.receiptItemId,
          userId,
          shareOfItem: a.parts?.[i] ?? 1,
        })),
      );

      // All writes in a single transaction for atomicity
      const expense = await ctx.db.$transaction(async (tx) => {
        await lockActiveGroup(tx, input.groupId, 'archivedCreateExpense');
        // Recheck the RUB-only invariant under the group row lock.
        const lockedGroup = await tx.group.findUnique({
          where: { id: input.groupId },
          select: { currency: true },
        });
        if (!lockedGroup || lockedGroup.currency.toUpperCase() !== 'RUB') {
          throw new AppError('BAD_REQUEST', 'rubOnlyReceipt');
        }

        // Always serialize manual receipt finalization and personal-tip updates.
        // This prevents stale claims from finalizing against an outdated receipt.
        const [current] = await tx.$queryRaw<{ groupId: string | null }[]>`
          SELECT "groupId" FROM "Receipt" WHERE "id" = ${input.receiptId} FOR UPDATE`;
        if (!current || current.groupId !== receipt.groupId) {
          throw new AppError('CONFLICT', 'receiptRemovedFromGroup');
        }

        // Verify paidBy and all assignees are members of this group (after the lock,
        // so someone leaving meanwhile is either gone or waits for this, #279). A
        // placeholder removed from the group isn't (#284).
        const groupMembers = await tx.groupMember.findMany({
          where: { groupId: input.groupId, removedAt: null },
          select: { userId: true },
        });
        const memberIds = new Set(groupMembers.map((m) => m.userId));
        if (!memberIds.has(input.paidById)) {
          throw new AppError('BAD_REQUEST', 'payerNotMember');
        }
        for (const a of input.assignments) {
          for (const uid of a.userIds) {
            if (!memberIds.has(uid)) {
              throw new AppError('BAD_REQUEST', 'assigneeNotMember');
            }
          }
        }

        // The receipt was locked BEFORE this read. Never use the snapshot
        // fetched outside the transaction: tips might have changed meanwhile.
        // Both expense.amount and the shares must reflect one coherent version.
        let finalTotalAmount = totalAmount;
        let finalUserTotals = userTotals;
        {
          const currentReceipt = await tx.receipt.findUnique({
            where: { id: input.receiptId },
            include: { items: { include: { assignments: true } } },
          });
          if (!currentReceipt || currentReceipt.groupId !== receipt.groupId || currentReceipt.status !== 'COMPLETED') {
            throw new AppError('CONFLICT', 'receiptRemovedFromGroup');
          }
          const currentData = parseExtractedData(currentReceipt.extractedData);
          if (currentData.currency.toUpperCase() !== 'RUB') {
            throw new AppError('BAD_REQUEST', 'rubOnlyReceipt');
          }
          if (currentData.tax !== 0 || currentData.tip !== 0) {
            throw new AppError('BAD_REQUEST', 'receiptExtraChargesNotSupported');
          }

          // Only the creator can affirm completeness of this manual receipt.
          // The exact approved portions and prices must still match the locked
          // receipt; no stale or fabricated checkbox can finalize the expense.
          if (currentReceipt.uploadedById !== ctx.user.id) {
            throw new AppError('FORBIDDEN');
          }
          if (
            input.expectedRevision !== undefined &&
            input.expectedRevision !== manualReceiptRevision(currentReceipt)
          ) {
            throw new AppError('CONFLICT', 'receiptFinalizationChanged');
          }
          const snapshot = manualPartsConfirmationSnapshot({
            items: currentReceipt.items,
            declaredTotalPartsByItem: currentData.declaredTotalPartsByItem,
            assignments: input.assignments.map((assignment) => ({
              receiptItemId: assignment.receiptItemId,
              people: assignment.userIds.map((userId, index) => ({
                userId,
                parts: assignment.parts?.[index] ?? 1,
              })),
            })),
          });
          if (input.confirmedPartsSnapshot !== snapshot) {
            throw new AppError('PRECONDITION_FAILED', 'receiptPartsConfirmationRequired');
          }
          if (
            currentReceipt.items.length !== receipt.items.length ||
            currentReceipt.items.some(
              (item) =>
                !receipt.items.some((original) => original.id === item.id && original.totalPrice === item.totalPrice),
            )
          ) {
            throw new AppError('CONFLICT', 'receiptNotReady');
          }

          // 2.20.1: even a valid creator approval cannot finalize a known
          // original count until its every portion has been claimed. Check the
          // current receipt under the row lock: changing the count on another
          // device must not let an older confirmation finish stale shares.
          let knownBalance: ReturnType<typeof manualKnownPartsBalance>;
          try {
            knownBalance = manualKnownPartsBalance({
              itemIds: currentReceipt.items.map((item) => item.id),
              declaredTotalPartsByItem: currentData.declaredTotalPartsByItem,
              assignments: input.assignments.map((assignment) => ({
                receiptItemId: assignment.receiptItemId,
                parts: assignment.userIds.map((_, i) => assignment.parts?.[i] ?? 1),
              })),
            });
          } catch {
            throw new AppError('BAD_REQUEST', 'receiptNotReady');
          }
          if (knownBalance.overclaimed) {
            throw new AppError('PRECONDITION_FAILED', 'receiptKnownPartsOverclaimed');
          }
          if (knownBalance.hasRemaining) {
            throw new AppError('PRECONDITION_FAILED', 'receiptKnownPartsRemaining');
          }

          try {
            const consumingIds = new Set(input.assignments.flatMap((assignment) => assignment.userIds));
            const totals = calculateTotalsWithPersonalTips(
              userTotals,
              currentData.personalTips,
              memberIds,
              consumingIds,
            );
            if (totals.itemTotal !== totalAmount) {
              throw new RangeError('Receipt item shares do not reconcile');
            }
            finalTotalAmount = totals.total;
            finalUserTotals = consolidateGroupReceiptShares(
              totals.userTotals,
              currentData.paymentGroups,
              input.paidById,
              memberIds,
            );
          } catch (error) {
            if (!(error instanceof RangeError)) throw error;
            throw new AppError('BAD_REQUEST', 'receiptPersonalTipsInvalid', undefined, { cause: error });
          }
        }

        // Remaining kopecks may belong to the creator who consumed nothing.
        for (const userId of finalUserTotals.keys()) {
          if (!memberIds.has(userId)) throw new AppError('BAD_REQUEST', 'assigneeNotMember');
        }

        const exp = await tx.expense.create({
          data: {
            groupId: input.groupId,
            title: input.title,
            amount: finalTotalAmount,
            currency: 'RUB',
            splitMode: 'ITEM',
            paidById: input.paidById,
            addedById: ctx.user.id,
            receiptId: input.receiptId,
            shares: {
              create: Array.from(finalUserTotals.entries()).map(([userId, amount]) => ({
                userId,
                amount,
              })),
            },
          },
        });

        const itemIds = [...new Set(input.assignments.map((a) => a.receiptItemId))];
        await tx.receiptItemAssignment.deleteMany({
          where: { receiptItemId: { in: itemIds } },
        });
        await tx.receiptItemAssignment.createMany({
          data: assignmentData,
          skipDuplicates: true,
        });

        await tx.activityLog.create({
          data: {
            groupId: input.groupId,
            userId: ctx.user.id,
            type: 'EXPENSE_CREATED',
            entityId: exp.id,
            metadata: { title: input.title, amount: finalTotalAmount, fromReceipt: true },
          },
        });

        return exp;
      });

      return expense;
    }),

  // Correct the original completed receipt and its existing expense in one
  // transaction. No Settlement write: payments belong to the whole group.
  reviseFinalized: groupMemberProcedure
    .input(
      z.object({
        groupId: z.string(),
        receiptId: z.string(),
        expectedRevision: z.string().regex(/^[a-f0-9]{64}$/),
        changes: z
          .array(
            z.object({
              id: z.string(),
              name: z.string().trim().min(1).max(200),
              quantity: z.number().int().positive().max(MAX_MONEY_CENTS),
              totalPrice: z.number().int().nonnegative().max(MAX_MONEY_CENTS),
              people: z
                .array(z.object({ userId: z.string(), parts: z.number().int().min(1).max(10000) }))
                .max(100)
                .optional(),
            }),
          )
          .max(200),
        paymentGroups: groupReceiptPaymentGroupsSchema.optional(),
        additions: z
          .array(
            z.object({
              name: z.string().trim().min(1).max(200),
              quantity: z.number().int().positive().max(MAX_MONEY_CENTS),
              totalPrice: z.number().int().nonnegative().max(MAX_MONEY_CENTS),
              people: z
                .array(z.object({ userId: z.string(), parts: z.number().int().min(1).max(10000) }))
                .min(1)
                .max(100),
            }),
          )
          .max(200),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      if (ctx.impersonating) throw new AppError('FORBIDDEN');
      return ctx.db.$transaction(async (tx) => {
        await lockActiveGroup(tx, input.groupId, 'archivedEditExpense');
        await tx.$queryRaw`SELECT 1 FROM "Receipt" WHERE "id" = ${input.receiptId} FOR UPDATE`;
        const receipt = await tx.receipt.findUnique({
          where: { id: input.receiptId },
          include: { items: { orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }], include: { assignments: true } } },
        });
        if (!receipt || receipt.groupId !== input.groupId) throw new AppError('NOT_FOUND');
        if (receipt.uploadedById !== ctx.user.id) throw new AppError('FORBIDDEN');
        if (receipt.status !== 'COMPLETED' || receipt.isGuest) throw new AppError('BAD_REQUEST', 'receiptNotReady');
        if (manualReceiptRevision(receipt) !== input.expectedRevision) {
          throw new AppError('CONFLICT', 'receiptFinalizationChanged');
        }
        await tx.$queryRaw`SELECT 1 FROM "Expense" WHERE "receiptId" = ${receipt.id} FOR UPDATE`;
        const expense = await tx.expense.findUnique({ where: { receiptId: receipt.id }, include: { shares: true } });
        const group = await tx.group.findUnique({ where: { id: input.groupId }, select: { currency: true } });
        const data = parseExtractedData(receipt.extractedData);
        if (
          !expense ||
          expense.groupId !== input.groupId ||
          expense.splitMode !== 'ITEM' ||
          group?.currency !== 'RUB' ||
          expense.currency !== 'RUB' ||
          data.currency !== 'RUB' ||
          !manualExpenseBreakdown({
            receipt: {
              creatorId: receipt.uploadedById,
              extractedData: data as Parameters<typeof manualExpenseBreakdown>[0]['receipt']['extractedData'],
            },
            items: receipt.items,
            expense,
          })
        ) {
          throw new AppError('CONFLICT', 'receiptFinalizationChanged');
        }
        const members = await tx.groupMember.findMany({
          where: { groupId: input.groupId, removedAt: null },
          select: { userId: true },
        });
        const additions = input.additions.map((item) => ({ ...item, id: randomUUID() }));
        let plan;
        try {
          plan = planGroupReceiptRevision({
            original: receipt.items.map((item) => ({
              id: item.id,
              name: item.name,
              quantity: item.quantity,
              totalPrice: item.totalPrice,
              people: item.assignments.map((a) => ({ userId: a.userId, parts: a.shareOfItem })),
            })),
            changes: input.changes,
            additions,
            creatorId: ctx.user.id,
            activeMemberIds: new Set(members.map((member) => member.userId)),
            personalTips: data.personalTips,
            declaredTotalPartsByItem: data.declaredTotalPartsByItem,
          });
        } catch (error) {
          if (!(error instanceof RangeError)) throw error;
          throw new AppError('BAD_REQUEST', 'receiptNotReady', undefined, { cause: error });
        }
        const paymentGroups = input.paymentGroups ?? data.paymentGroups;
        const activeIds = new Set(members.map((member) => member.userId));
        // Preserve historical groups when omitted. Any explicitly changed
        // group may contain only active members and never the payer.
        if (input.paymentGroups) {
          const previous = new Set((data.paymentGroups ?? []).map((group) => receiptGroupsRevision([group])));
          if (
            input.paymentGroups.some(
              (group) =>
                !previous.has(receiptGroupsRevision([group])) && group.memberIds.some((id) => !activeIds.has(id)),
            )
          )
            throw new AppError('BAD_REQUEST', 'assigneeNotMember');
        }
        const eligible = new Set([
          expense.paidById,
          ...activeIds,
          ...plan.userTotals.keys(),
          ...(data.paymentGroups ?? []).flatMap((g) => g.memberIds),
        ]);
        let revisedShares;
        try {
          revisedShares = consolidateGroupReceiptShares(plan.userTotals, paymentGroups, expense.paidById, eligible);
        } catch (error) {
          if (!(error instanceof RangeError)) throw error;
          throw new AppError('BAD_REQUEST', 'receiptNotReady', undefined, { cause: error });
        }
        for (const item of input.changes) {
          await tx.receiptItem.update({
            where: { id: item.id },
            data: {
              name: item.name,
              quantity: item.quantity,
              totalPrice: item.totalPrice,
              unitPrice: Math.round(item.totalPrice / item.quantity),
            },
          });
        }
        // Update only explicitly changed assignments. Unchanged rows retain
        // their original IDs. The receipt and group locks cover the entire revision.
        for (const change of input.changes) {
          if (!change.people) continue;
          const before = receipt.items.find((item) => item.id === change.id)!.assignments;
          const next = new Map(change.people.map((person) => [person.userId, person.parts]));
          const removed = before.filter((person) => !next.has(person.userId)).map((person) => person.userId);
          if (removed.length) {
            await tx.receiptItemAssignment.deleteMany({ where: { receiptItemId: change.id, userId: { in: removed } } });
          }
          for (const [userId, parts] of next) {
            if (before.some((person) => person.userId === userId && person.shareOfItem === parts)) continue;
            await tx.receiptItemAssignment.upsert({
              where: { receiptItemId_userId: { receiptItemId: change.id, userId } },
              create: { receiptItemId: change.id, userId, shareOfItem: parts },
              update: { shareOfItem: parts },
            });
          }
        }
        let sortOrder = Math.max(0, ...receipt.items.map((item) => item.sortOrder));
        for (const item of additions) {
          await tx.receiptItem.create({
            data: {
              id: item.id,
              receiptId: receipt.id,
              name: item.name,
              quantity: item.quantity,
              totalPrice: item.totalPrice,
              unitPrice: Math.round(item.totalPrice / item.quantity),
              sortOrder: ++sortOrder,
              assignments: { create: item.people.map((p) => ({ userId: p.userId, shareOfItem: p.parts })) },
            },
          });
        }
        await tx.receipt.update({
          where: { id: receipt.id },
          data: {
            extractedData: {
              ...data,
              subtotal: plan.itemTotal,
              total: plan.itemTotal,
              ...(input.paymentGroups !== undefined ? { paymentGroups: input.paymentGroups } : {}),
            } as Prisma.InputJsonValue,
          },
        });
        await tx.expenseShare.deleteMany({ where: { expenseId: expense.id } });
        await tx.expenseShare.createMany({
          data: [...revisedShares].map(([userId, amount]) => ({ expenseId: expense.id, userId, amount })),
        });
        await tx.expense.update({ where: { id: expense.id }, data: { amount: plan.total } });
        await tx.activityLog.create({
          data: {
            groupId: input.groupId,
            userId: ctx.user.id,
            entityId: expense.id,
            type: 'EXPENSE_UPDATED',
            metadata: { fromReceipt: true, previousAmount: expense.amount, amount: plan.total },
          },
        });
        return { receiptId: receipt.id, expenseId: expense.id, amount: plan.total };
      });
    }),

  // A participant can replace only their own explicitly changed portions.
  // Concurrent changes to other participants are merged under the receipt lock.
  saveOwnParts: groupMemberProcedure
    .input(z.strictObject({ groupId: z.string(), receiptId: z.string(), changes: ownPartsChangesSchema }))
    .mutation(({ ctx, input }) => {
      if (ctx.impersonating) throw new AppError('FORBIDDEN');
      return ctx.db.$transaction((tx) => saveGroupReceiptOwnParts(tx, input, ctx.user.id));
    }),

  setParticipants: groupMemberProcedure
    .input(
      z.strictObject({
        groupId: z.string(),
        receiptId: z.string(),
        participantIds: receiptParticipantIdsSchema,
        expectedParticipantIds: receiptParticipantIdsSchema,
      }),
    )
    .mutation(({ ctx, input }) => {
      if (ctx.impersonating) throw new AppError('FORBIDDEN');
      return ctx.db.$transaction((tx) => setGroupReceiptParticipants(tx, input, ctx.user.id));
    }),

  setPaymentGroups: groupMemberProcedure
    .input(
      z.object({
        groupId: z.string(),
        receiptId: z.string(),
        paidById: z.string(),
        expectedGroupRevision: z.string().max(50000),
        groups: groupReceiptPaymentGroupsSchema,
      }),
    )
    .mutation(async ({ ctx, input }) => {
      return withEditableReceipt(ctx.db, input.receiptId, ctx.user.id, async (tx) => {
        const receipt = await verifyReceiptAccess(tx, input.receiptId, ctx.user.id);
        if (receipt.groupId !== input.groupId || !receipt.group) throw new AppError('FORBIDDEN');
        const data = parseExtractedData(receipt.extractedData);
        if (data.currency !== 'RUB') throw new AppError('BAD_REQUEST', 'rubOnlyReceipt');
        if (receiptGroupsRevision(data.paymentGroups ?? []) !== input.expectedGroupRevision)
          throw new AppError('CONFLICT', 'receiptFinalizationChanged');
        const ids = new Set<string>(receipt.group.members.map((m: { userId: string }) => m.userId));
        if (!ids.has(input.paidById))
          throw new AppError('BAD_REQUEST', 'userNotGroupMember', { userId: input.paidById });
        try {
          consolidateGroupReceiptShares(new Map(), input.groups, input.paidById, ids);
        } catch {
          throw new AppError('BAD_REQUEST', 'receiptNotReady');
        }
        await tx.receipt.update({
          where: { id: receipt.id },
          data: {
            paidById: input.paidById,
            extractedData: { ...data, paymentGroups: input.groups } as Prisma.InputJsonValue,
          },
        });
      });
    }),

  saveForLater: groupMemberProcedure
    .input(
      z.object({
        groupId: z.string(),
        receiptId: z.string(),
        paidById: z.string().nullable().optional(),
        title: z.string().trim().max(200).optional(),
        expectedDraftTitle: z.string().max(200).optional(),
        expectedAssignmentsRevision: z
          .string()
          .regex(/^[a-f0-9]{64}$/)
          .optional(),
        assignments: z
          .array(
            z.object({
              receiptItemId: z.string(),
              userIds: z.array(z.string()).max(100),
              parts: z.array(z.number().int().min(1).max(10000)).optional(),
            }),
          )
          .max(200)
          .optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await verifyReceiptAccess(ctx.db, input.receiptId, ctx.user.id);

      await ctx.db.$transaction(async (tx) => {
        // Keep group-before-receipt lock order, matching expense finalization.
        await lockActiveGroup(tx, input.groupId, 'archivedAddExpense');
        const group = await tx.group.findUnique({
          where: { id: input.groupId },
          select: { currency: true },
        });
        if (!group || group.currency.toUpperCase() !== 'RUB') {
          throw new AppError('BAD_REQUEST', 'rubOnlyReceipt');
        }

        // Deleting it from the pending list takes it off the group and keeps it while a claim
        // session uses it (#318). Under its lock, that either waits for this save or is seen
        // here, and the access check above runs again on what the delete left
        await tx.$queryRaw`SELECT 1 FROM "Receipt" WHERE "id" = ${input.receiptId} FOR NO KEY UPDATE`;
        const receipt = await verifyReceiptAccess(tx, input.receiptId, ctx.user.id);
        if (receipt.groupId && receipt.groupId !== input.groupId) {
          throw new AppError('FORBIDDEN', 'receiptInOtherGroup');
        }
        if (receipt.status !== 'COMPLETED') {
          throw new AppError('BAD_REQUEST', 'receiptNotProcessed');
        }
        if (parseExtractedData(receipt.extractedData).currency.toUpperCase() !== 'RUB') {
          throw new AppError('BAD_REQUEST', 'rubOnlyReceipt');
        }
        // Check it's not already linked to an expense
        const existing = await tx.expense.findUnique({
          where: { receiptId: input.receiptId },
        });
        if (existing) {
          throw new AppError('BAD_REQUEST', 'receiptAlreadyHasExpense');
        }

        if (receipt.uploadedById !== ctx.user.id && (input.assignments !== undefined || input.paidById !== undefined)) {
          throw new AppError('FORBIDDEN');
        }

        if (input.assignments !== undefined) {
          if (!input.expectedAssignmentsRevision)
            throw new AppError('PRECONDITION_FAILED', 'receiptFinalizationChanged');
          const saved = await tx.receiptItemAssignment.findMany({
            where: { receiptItem: { receiptId: receipt.id } },
            select: { receiptItemId: true, userId: true, shareOfItem: true },
          });
          if (savedAssignmentsRevision(saved) !== input.expectedAssignmentsRevision) {
            throw new AppError('CONFLICT', 'receiptFinalizationChanged');
          }
        }

        // The title belongs to the manual receipt creator. Read the latest JSON
        // under the receipt lock, retaining personal tips and portion limits.
        const extracted = parseExtractedData(receipt.extractedData);
        if (
          input.paidById !== undefined &&
          extracted.paymentGroups?.length &&
          (!input.paidById || extracted.paymentGroups.some((g) => g.memberIds.includes(input.paidById!)))
        ) {
          throw new AppError('BAD_REQUEST', 'receiptNotReady');
        }
        if (input.title !== undefined) {
          if (receipt.uploadedById !== ctx.session?.user?.id || ctx.impersonating) {
            throw new AppError('FORBIDDEN');
          }
          if (input.expectedDraftTitle !== (extracted.merchantName ?? '') && input.title !== extracted.merchantName) {
            throw new AppError('CONFLICT', 'receiptFinalizationChanged');
          }
        }

        const userIdsToValidate = new Set<string>();
        if (input.paidById) {
          userIdsToValidate.add(input.paidById);
        }
        for (const assignment of input.assignments ?? []) {
          for (const userId of assignment.userIds) {
            userIdsToValidate.add(userId);
          }
        }

        if (userIdsToValidate.size > 0) {
          const validMembers = await tx.groupMember.findMany({
            where: {
              groupId: input.groupId,
              userId: { in: Array.from(userIdsToValidate) },
              removedAt: null,
            },
            select: { userId: true },
          });
          const validMemberIds = new Set(validMembers.map((member) => member.userId));
          for (const userId of userIdsToValidate) {
            if (!validMemberIds.has(userId)) {
              throw new AppError('BAD_REQUEST', 'userNotGroupMember', { userId });
            }
          }
        }

        if (input.assignments?.some((a) => a.parts && a.parts.length !== a.userIds.length)) {
          throw new AppError('BAD_REQUEST', 'receiptNotReady');
        }

        // A resumable draft can leave known portions unassigned; however an
        // over-limit draft must never be persisted, even via the direct API.
        if (input.assignments) {
          const known = parseExtractedData(receipt.extractedData).declaredTotalPartsByItem;
          if (known !== undefined && known !== null) {
            let balance: ReturnType<typeof manualKnownPartsBalance>;
            try {
              balance = manualKnownPartsBalance({
                itemIds: typeof known === 'object' && !Array.isArray(known) ? Object.keys(known) : [],
                declaredTotalPartsByItem: known,
                assignments: input.assignments.map((assignment) => ({
                  receiptItemId: assignment.receiptItemId,
                  parts: assignment.userIds.map((_, i) => assignment.parts?.[i] ?? 1),
                })),
              });
            } catch {
              throw new AppError('BAD_REQUEST', 'receiptNotReady');
            }
            if (balance.overclaimed) {
              throw new AppError('PRECONDITION_FAILED', 'receiptKnownPartsOverclaimed');
            }
          }
        }

        await tx.receipt.update({
          where: { id: input.receiptId },
          data: {
            groupId: input.groupId,
            savedById: ctx.user.id,
            ...(input.paidById !== undefined ? { paidById: input.paidById } : {}),
            ...(input.title !== undefined && input.title !== extracted.merchantName
              ? { extractedData: { ...extracted, merchantName: input.title } as Prisma.InputJsonValue }
              : {}),
          },
        });

        // Save partial assignments if provided (empty array clears existing)
        if (input.assignments) {
          // Validate that all receiptItemIds belong to this receipt
          if (input.assignments.length > 0) {
            const itemIds = input.assignments.map((a) => a.receiptItemId);
            const validItems = await tx.receiptItem.findMany({
              where: { id: { in: itemIds }, receiptId: input.receiptId },
              select: { id: true },
            });
            const validIds = new Set(validItems.map((i) => i.id));
            for (const id of itemIds) {
              if (!validIds.has(id)) {
                throw new AppError('BAD_REQUEST', 'itemIdNotOnReceipt', { id });
              }
            }
          }

          // Clear any existing assignments first
          await tx.receiptItemAssignment.deleteMany({
            where: {
              receiptItem: { receiptId: input.receiptId },
            },
          });

          // Create new assignments
          const seenAssignments = new Set<string>();
          const assignmentData: { receiptItemId: string; userId: string; shareOfItem: number }[] = [];
          for (const assignment of input.assignments) {
            for (const [i, userId] of assignment.userIds.entries()) {
              const key = `${assignment.receiptItemId}\u0000${userId}`;
              if (seenAssignments.has(key)) {
                continue;
              }
              seenAssignments.add(key);
              assignmentData.push({
                receiptItemId: assignment.receiptItemId,
                userId,
                shareOfItem: assignment.parts?.[i] ?? 1,
              });
            }
          }
          if (assignmentData.length > 0) {
            await tx.receiptItemAssignment.createMany({
              data: assignmentData,
            });
          }
        }
      });

      return { success: true };
    }),

  listPending: groupMemberProcedure.input(z.object({ groupId: z.string() })).query(async ({ ctx, input }) => {
    const receipts = await ctx.db.receipt.findMany({
      where: {
        groupId: input.groupId,
        status: 'COMPLETED',
        expense: null,
      },
      take: 200,
      orderBy: { createdAt: 'desc' },
    });

    return receipts.map((r) => ({
      id: r.id,
      createdAt: r.createdAt,
      extractedData: r.extractedData as {
        merchantName?: string;
        date?: string;
        subtotal: number;
        tax: number;
        tip: number;
        total: number;
        currency: string;
      } | null,
    }));
  }),

  deletePending: protectedProcedure.input(z.object({ receiptId: z.string() })).mutation(async ({ ctx, input }) => {
    const receipt = await ctx.db.receipt.findUnique({
      where: { id: input.receiptId },
    });
    if (!receipt) {
      throw new AppError('NOT_FOUND');
    }
    // Only the uploader or the person who saved it can delete it
    const isUploader = receipt.uploadedById === ctx.user.id;
    const isSaver = receipt.savedById && receipt.savedById === ctx.user.id;
    if (!isUploader && !isSaver) {
      throw new AppError('FORBIDDEN');
    }

    // It leaves the group's pending list either way. A claim session made from it (the group
    // scan page's Share Link) still references it, so it stays until no split uses it
    // and deleteUnusedSplitReceipts deletes it (#318); otherwise it's deleted now. The row
    // lock comes first, so an expense or a split being made from it meanwhile is seen.
    await ctx.db.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<unknown[]>`SELECT 1 FROM "Receipt" WHERE "id" = ${input.receiptId} FOR UPDATE`;
      if (locked.length === 0) {
        throw new AppError('NOT_FOUND');
      }
      // Can't delete if already linked to expense
      const expense = await tx.expense.findUnique({ where: { receiptId: input.receiptId } });
      if (expense) {
        throw new AppError('BAD_REQUEST', 'receiptHasExpense');
      }
      await tx.receipt.update({ where: { id: input.receiptId }, data: { groupId: null } });
      return deleteUnusedSplitReceipts(tx, [input.receiptId]);
    });

    return { success: true };
  }),
});

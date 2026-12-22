import { z } from 'zod';
import { AppError } from '@/server/lib/app-error';
import { createTRPCRouter, groupMemberProcedure } from '../init';
import { SplitMode } from '@/generated/prisma/client';
import { MAX_MONEY_CENTS } from '@/lib/money';
import { stripUndefined } from '../../lib/strip-undefined';
import { lockActiveGroup } from '../../lib/group-balances';

const expenseShareSchema = z.object({
  userId: z.string(),
  amount: z.number().int().nonnegative().max(MAX_MONEY_CENTS),
  shares: z.number().int().optional(),
  percentage: z.number().int().optional(),
});

const expenseSharesArraySchema = z
  .array(expenseShareSchema)
  .min(1)
  .refine((shares) => new Set(shares.map((s) => s.userId)).size === shares.length, {
    message: 'Duplicate user in shares',
  });

export const expensesRouter = createTRPCRouter({
  list: groupMemberProcedure
    .input(
      z.object({
        groupId: z.string(),
        cursor: z.string().optional(),
        limit: z.number().int().min(1).max(100).default(20),
      }),
    )
    .query(async ({ ctx, input }) => {
      const expenses = await ctx.db.expense.findMany({
        where: { groupId: input.groupId },
        take: input.limit + 1,
        ...(input.cursor ? { cursor: { id: input.cursor } } : {}),
        orderBy: { expenseDate: 'desc' },
        include: {
          paidBy: { select: { id: true, name: true, email: true, image: true } },
          shares: {
            include: { user: { select: { id: true, name: true, email: true, image: true } } },
          },
        },
      });

      let nextCursor: string | undefined;
      if (expenses.length > input.limit) {
        const next = expenses.pop();
        nextCursor = next?.id;
      }

      return { expenses, nextCursor };
    }),

  get: groupMemberProcedure
    .input(z.object({ groupId: z.string(), expenseId: z.string() }))
    .query(async ({ ctx, input }) => {
      const expense = await ctx.db.expense.findUnique({
        where: { id: input.expenseId },
        include: {
          paidBy: { select: { id: true, name: true, email: true, image: true } },
          addedBy: { select: { id: true, name: true, email: true, image: true } },
          shares: {
            include: { user: { select: { id: true, name: true, email: true, image: true } } },
          },
        },
      });
      if (!expense || expense.groupId !== input.groupId) {
        throw new AppError('NOT_FOUND');
      }
      return expense;
    }),

  create: groupMemberProcedure
    .input(
      z.object({
        groupId: z.string(),
        title: z.string().min(1).max(200),
        description: z.string().max(1000).optional(),
        amount: z.number().int().positive().max(MAX_MONEY_CENTS),
        currency: z
          .string()
          .length(3)
          .regex(/^[a-zA-Z]{3}$/)
          .transform((c) => c.toUpperCase())
          .pipe(z.literal('RUB'))
          .default('RUB'),
        // Reject rather than silently ignore a legacy manual-rate override.
        exchangeRate: z.never().optional(),
        category: z.never().optional(),
        expenseDate: z.string().datetime().optional(),
        paidById: z.string(),
        splitMode: z.nativeEnum(SplitMode),
        shares: expenseSharesArraySchema,
        receiptId: z.string().optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      // Refuse an archived group before the checks and rate lookup below;
      // lockActiveGroup in the transaction is the check that holds (#289)
      const group = await ctx.db.group.findUnique({
        where: { id: input.groupId },
        select: { archivedAt: true, currency: true },
      });
      if (group?.archivedAt) {
        throw new AppError('BAD_REQUEST', 'archivedAddExpense');
      }

      if (group && group.currency.toUpperCase() !== 'RUB') {
        throw new AppError('BAD_REQUEST', 'rubOnlyGroup');
      }

      if (input.receiptId !== undefined) throw new AppError('BAD_REQUEST', 'receiptNotReady');

      // Validate shares sum equals total in kopecks.
      const sharesSum = input.shares.reduce((sum, s) => sum + s.amount, 0);
      if (sharesSum !== input.amount) {
        throw new AppError('BAD_REQUEST', 'sharesSumMismatch', { sum: sharesSum, amount: input.amount });
      }

      const expense = await ctx.db.$transaction(async (tx) => {
        await lockActiveGroup(tx, input.groupId, 'archivedAddExpense');

        // Re-check under the group row lock so a concurrent change cannot
        // insert a RUB expense into a group whose currency has changed.
        const lockedGroup = await tx.group.findUnique({
          where: { id: input.groupId },
          select: { currency: true },
        });
        if (!lockedGroup || lockedGroup.currency.toUpperCase() !== 'RUB') {
          throw new AppError('BAD_REQUEST', 'rubOnlyGroup');
        }

        // Validate paidById is a member of the group (after the lock, so someone
        // leaving meanwhile is either gone or waits for this, #279). A placeholder
        // removed from the group isn't (#284).
        const paidByMember = await tx.groupMember.findFirst({
          where: { groupId: input.groupId, userId: input.paidById, removedAt: null },
        });
        if (!paidByMember) {
          throw new AppError('BAD_REQUEST', 'paidByNotMember');
        }

        // Validate all share userIds are group members
        const shareUserIds = input.shares.map((s) => s.userId);
        const memberCount = await tx.groupMember.count({
          where: { groupId: input.groupId, userId: { in: shareUserIds }, removedAt: null },
        });
        if (memberCount !== new Set(shareUserIds).size) {
          throw new AppError('BAD_REQUEST', 'shareUsersNotMembers');
        }

        const created = await tx.expense.create({
          data: {
            groupId: input.groupId,
            title: input.title,
            ...(input.description !== undefined ? { description: input.description } : {}),
            amount: input.amount,
            currency: 'RUB',
            expenseDate: input.expenseDate ? new Date(input.expenseDate) : new Date(),
            paidById: input.paidById,
            addedById: ctx.user.id,
            splitMode: input.splitMode,
            ...(input.receiptId !== undefined ? { receiptId: input.receiptId } : {}),
            shares: {
              create: input.shares.map((s) => ({
                userId: s.userId,
                amount: s.amount,
                shares: s.shares ?? 1,
                ...(s.percentage !== undefined ? { percentage: s.percentage } : {}),
              })),
            },
          },
          include: {
            shares: true,
          },
        });

        await tx.activityLog.create({
          data: {
            groupId: input.groupId,
            userId: ctx.user.id,
            type: 'EXPENSE_CREATED',
            entityId: created.id,
            metadata: { title: input.title, amount: input.amount },
          },
        });

        return created;
      });

      return expense;
    }),

  update: groupMemberProcedure
    .input(
      z
        .object({
          groupId: z.string(),
          expenseId: z.string(),
          title: z.string().min(1).max(200).optional(),
          description: z.string().max(1000).optional(),
          amount: z.number().int().positive().max(MAX_MONEY_CENTS).optional(),
          // Reject attempts to change the currency or pass a manual rate.
          currency: z.never().optional(),
          exchangeRate: z.never().optional(),
          category: z.never().optional(),
          expenseDate: z.string().datetime().optional(),
          paidById: z.string().optional(),
          splitMode: z.nativeEnum(SplitMode).optional(),
          shares: expenseSharesArraySchema.optional(),
        })
        .refine((data) => !data.amount || data.shares, {
          message: 'Shares are required when updating the amount',
          path: ['shares'],
        }),
    )
    .mutation(async ({ ctx, input }) => {
      // Refuse an archived group before currency and membership checks;
      // lockActiveGroup in the transaction is the check that holds (#289)
      const groupCheck = await ctx.db.group.findUnique({
        where: { id: input.groupId },
        select: { archivedAt: true, currency: true },
      });
      if (groupCheck?.archivedAt) {
        throw new AppError('BAD_REQUEST', 'archivedEditExpense');
      }

      const existing = await ctx.db.expense.findUnique({
        where: { id: input.expenseId },
      });
      if (!existing || existing.groupId !== input.groupId) {
        throw new AppError('NOT_FOUND');
      }

      const isOwnerOrAdmin = ctx.membership.role === 'OWNER' || ctx.membership.role === 'ADMIN';
      const isCreatorOrPayer = existing.paidById === ctx.user.id || existing.addedById === ctx.user.id;
      if (!isOwnerOrAdmin && !isCreatorOrPayer) {
        throw new AppError('FORBIDDEN', 'onlyCreatorEditsExpense');
      }
      if (groupCheck?.currency.toUpperCase() !== 'RUB' || existing.currency.toUpperCase() !== 'RUB') {
        throw new AppError('BAD_REQUEST', 'rubOnlyExpense');
      }

      const { groupId, expenseId, shares, ...data } = input;

      if (shares) {
        const expectedAmount = data.amount ?? existing.amount;
        const sharesSum = shares.reduce((sum, s) => sum + s.amount, 0);
        if (sharesSum !== expectedAmount) {
          throw new AppError('BAD_REQUEST', 'sharesSumMismatch', { sum: sharesSum, amount: expectedAmount });
        }
      }

      const expense = await ctx.db.$transaction(async (tx) => {
        await lockActiveGroup(tx, groupId, 'archivedEditExpense');
        const lockedGroup = await tx.group.findUnique({ where: { id: groupId }, select: { currency: true } });
        if (!lockedGroup || lockedGroup.currency.toUpperCase() !== 'RUB') {
          throw new AppError('BAD_REQUEST', 'rubOnlyExpense');
        }

        // Validate a new payer and the shares' people are members (after the lock,
        // so someone leaving meanwhile is either gone or waits for this, #279). A
        // placeholder removed from the group stays in the part they had in this
        // expense, so editing it keeps that part theirs instead of moving it onto
        // someone else, but isn't put in a part they didn't have (#284). Who has
        // which part is read under the expense's row lock, so two edits at once
        // can't each check against what the other is replacing.
        const [stored] = await tx.$queryRaw<
          { paidById: string; currency: string; receiptId: string | null; splitMode: SplitMode }[]
        >`
          SELECT "paidById", "currency", "receiptId", "splitMode" FROM "Expense" WHERE "id" = ${expenseId} FOR NO KEY UPDATE`;
        if (!stored || stored.currency?.toUpperCase() !== 'RUB') {
          throw new AppError('BAD_REQUEST', 'rubOnlyExpense');
        }
        // A linked itemized receipt and its expense have a single financial revision.
        // Do not let the generic editor overwrite its amount or portions independently.
        if (
          stored.receiptId &&
          stored.splitMode === SplitMode.ITEM &&
          (shares !== undefined ||
            data.amount !== undefined ||
            data.paidById !== undefined ||
            data.splitMode !== undefined)
        ) {
          throw new AppError('BAD_REQUEST', 'receiptAlreadyHasExpense');
        }
        const storedShareIds = (await tx.expenseShare.findMany({ where: { expenseId }, select: { userId: true } })).map(
          (s) => s.userId,
        );
        if (input.paidById) {
          const paidByMember = await tx.groupMember.findFirst({
            where: {
              groupId,
              userId: input.paidById,
              ...(input.paidById === stored?.paidById ? {} : { removedAt: null }),
            },
          });
          if (!paidByMember) {
            throw new AppError('BAD_REQUEST', 'paidByNotMember');
          }
        }
        if (shares) {
          const shareUserIds = shares.map((s) => s.userId);
          const memberCount = await tx.groupMember.count({
            where: {
              groupId,
              userId: { in: shareUserIds },
              OR: [{ removedAt: null }, { userId: { in: storedShareIds } }],
            },
          });
          if (memberCount !== new Set(shareUserIds).size) {
            throw new AppError('BAD_REQUEST', 'shareUsersNotMembers');
          }
        }

        if (shares) {
          await tx.expenseShare.deleteMany({ where: { expenseId } });
          await tx.expenseShare.createMany({
            data: shares.map((s) => ({
              expenseId,
              userId: s.userId,
              amount: s.amount,
              shares: s.shares ?? 1,
              ...(s.percentage !== undefined ? { percentage: s.percentage } : {}),
            })),
          });
        }

        const updated = await tx.expense.update({
          where: { id: expenseId },
          data: {
            ...stripUndefined(data),
            currency: 'RUB',
            ...(data.expenseDate ? { expenseDate: new Date(data.expenseDate) } : {}),
          },
          include: { shares: true },
        });

        await tx.activityLog.create({
          data: {
            groupId,
            userId: ctx.user.id,
            type: 'EXPENSE_UPDATED',
            entityId: expenseId,
          },
        });

        return updated;
      });

      return expense;
    }),

  delete: groupMemberProcedure
    .input(z.object({ groupId: z.string(), expenseId: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const groupCheck = await ctx.db.group.findUnique({
        where: { id: input.groupId },
        select: { archivedAt: true },
      });
      if (groupCheck?.archivedAt) {
        throw new AppError('BAD_REQUEST', 'archivedDeleteExpense');
      }

      const expense = await ctx.db.expense.findUnique({
        where: { id: input.expenseId },
      });
      if (!expense || expense.groupId !== input.groupId) {
        throw new AppError('NOT_FOUND');
      }

      const isOwnerOrAdmin = ctx.membership.role === 'OWNER' || ctx.membership.role === 'ADMIN';
      const isCreatorOrPayer = expense.paidById === ctx.user.id || expense.addedById === ctx.user.id;
      if (!isOwnerOrAdmin && !isCreatorOrPayer) {
        throw new AppError('FORBIDDEN', 'onlyCreatorDeletesExpense');
      }

      await ctx.db.$transaction(async (tx) => {
        await lockActiveGroup(tx, input.groupId, 'archivedDeleteExpense');
        await tx.expense.delete({ where: { id: input.expenseId } });

        await tx.activityLog.create({
          data: {
            groupId: input.groupId,
            userId: ctx.user.id,
            type: 'EXPENSE_DELETED',
            entityId: input.expenseId,
            metadata: { title: expense.title, amount: expense.amount },
          },
        });
      });

      return { success: true };
    }),
});

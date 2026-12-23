import { z } from 'zod';
import { AppError } from '@/server/lib/app-error';
import { createTRPCRouter, groupMemberProcedure } from '../init';
import { MAX_MONEY_CENTS } from '@/lib/money';
import {
  declareGroupPayment,
  revokeGroupPayment,
  confirmGroupPayment,
  correctGroupPayment,
  groupPaymentContact,
} from '../../lib/group-payment-confirmation';
import { lockActiveGroup } from '../../lib/group-balances';

export const settlementsRouter = createTRPCRouter({
  recipientContact: groupMemberProcedure
    .input(z.strictObject({ groupId: z.string(), toId: z.string() }))
    .mutation(({ ctx, input }) => {
      if (ctx.impersonating) throw new AppError('FORBIDDEN');
      return ctx.db.$transaction((tx) => groupPaymentContact(tx, input, ctx.user.id));
    }),
  declarations: groupMemberProcedure.input(z.object({ groupId: z.string() })).query(async ({ ctx, input }) => {
    if (ctx.impersonating) throw new AppError('FORBIDDEN');
    return ctx.db.groupPaymentDeclaration.findMany({
      where: { groupId: input.groupId, OR: [{ fromId: ctx.user.id }, { toId: ctx.user.id }] },
      include: { settlement: { select: { id: true, amount: true, settledAt: true, confirmationRevision: true } } },
      orderBy: { createdAt: 'desc' },
    });
  }),
  declare: groupMemberProcedure
    .input(z.strictObject({ groupId: z.string(), toId: z.string(), id: z.string().uuid() }))
    .mutation(({ ctx, input }) => {
      if (ctx.impersonating) throw new AppError('FORBIDDEN');
      return ctx.db.$transaction((tx) => declareGroupPayment(tx, { ...input, fromId: ctx.user.id }, ctx.user.id));
    }),
  revoke: groupMemberProcedure
    .input(z.strictObject({ groupId: z.string(), toId: z.string(), id: z.string().uuid() }))
    .mutation(({ ctx, input }) => {
      if (ctx.impersonating) throw new AppError('FORBIDDEN');
      return ctx.db.$transaction((tx) => revokeGroupPayment(tx, { ...input, fromId: ctx.user.id }, ctx.user.id));
    }),
  confirm: groupMemberProcedure
    .input(
      z.strictObject({
        groupId: z.string(),
        fromId: z.string(),
        id: z.string().uuid(),
        amount: z.number().int().positive().max(MAX_MONEY_CENTS),
        declarationId: z.string().uuid().optional(),
      }),
    )
    .mutation(({ ctx, input }) => {
      if (ctx.impersonating) throw new AppError('FORBIDDEN');
      const { declarationId, ...other } = input;
      return ctx.db.$transaction((tx) =>
        confirmGroupPayment(
          tx,
          { ...other, toId: ctx.user.id, ...(declarationId ? { declarationId } : {}) },
          ctx.user.id,
        ),
      );
    }),
  correct: groupMemberProcedure
    .input(
      z.strictObject({
        groupId: z.string(),
        settlementId: z.string(),
        expectedRevision: z.number().int().nonnegative(),
        amount: z.number().int().nonnegative().max(MAX_MONEY_CENTS),
        reason: z.string().trim().min(1).max(500),
      }),
    )
    .mutation(({ ctx, input }) => {
      if (ctx.impersonating) throw new AppError('FORBIDDEN');
      return ctx.db.$transaction((tx) => correctGroupPayment(tx, input, ctx.user.id));
    }),

  list: groupMemberProcedure
    .input(
      z.object({
        groupId: z.string(),
        cursor: z.string().optional(),
        limit: z.number().int().min(1).max(200).default(100),
      }),
    )
    .query(async ({ ctx, input }) => {
      const items = await ctx.db.settlement.findMany({
        where: { groupId: input.groupId },
        take: input.limit + 1,
        ...(input.cursor ? { cursor: { id: input.cursor } } : {}),
        include: {
          from: { select: { id: true, name: true, email: true, image: true } },
          to: { select: { id: true, name: true, email: true, image: true } },
        },
        orderBy: [{ settledAt: 'desc' }, { id: 'desc' }],
      });

      let nextCursor: string | undefined;
      if (items.length > input.limit) {
        const next = items.pop();
        nextCursor = next?.id;
      }

      return { items, nextCursor };
    }),

  create: groupMemberProcedure
    .input(
      z.object({
        groupId: z.string(),
        fromId: z.string().optional(),
        toId: z.string(),
        amount: z.number().int().positive().max(MAX_MONEY_CENTS),
        currency: z
          .string()
          .length(3)
          .regex(/^[a-zA-Z]{3}$/)
          .transform((c) => c.toUpperCase())
          .pipe(z.literal('RUB'))
          .default('RUB'),
        exchangeRate: z.never().optional(), // no manual FX override
        note: z.string().max(500).optional(),
      }),
    )
    .mutation(() => {
      // Old clients may still call this route, but may never write a payment
      // on behalf of the recipient. Use declare/confirm instead.
      throw new AppError('FORBIDDEN', 'groupPaymentRecipientOnly');
    }),

  delete: groupMemberProcedure
    .input(z.object({ groupId: z.string(), settlementId: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const group = await ctx.db.group.findUnique({
        where: { id: input.groupId },
        select: { archivedAt: true },
      });
      if (group?.archivedAt) {
        throw new AppError('BAD_REQUEST', 'archivedDeletePayment');
      }

      const settlement = await ctx.db.settlement.findUnique({
        where: { id: input.settlementId },
      });
      if (!settlement || settlement.groupId !== input.groupId) {
        throw new AppError('NOT_FOUND');
      }

      if (settlement.recipientConfirmed || settlement.fromId === settlement.toId)
        throw new AppError('FORBIDDEN', 'groupPaymentCorrectionOnly');

      // A member can only record a payment from themselves, so the payer is
      // whoever recorded it unless an owner/admin recorded it for them. The
      // recipient can't delete it: that would let them deny being paid.
      const isOwnerOrAdmin = ctx.membership.role === 'OWNER' || ctx.membership.role === 'ADMIN';
      if (!isOwnerOrAdmin && settlement.fromId !== ctx.user.id) {
        throw new AppError('FORBIDDEN', 'onlyPayerDeletesPayment');
      }

      await ctx.db.$transaction(async (tx) => {
        await lockActiveGroup(tx, input.groupId, 'archivedDeletePayment');
        // deleteMany so a payment someone else deleted in the meantime is NOT_FOUND, not a Prisma error
        const { count } = await tx.settlement.deleteMany({
          where: {
            id: input.settlementId,
            groupId: input.groupId,
            recipientConfirmed: false,
            fromId: settlement.fromId,
            toId: settlement.toId,
          },
        });
        if (count === 0) {
          throw new AppError('NOT_FOUND');
        }

        await tx.activityLog.create({
          data: {
            groupId: input.groupId,
            userId: ctx.user.id,
            type: 'SETTLEMENT_DELETED',
            entityId: input.settlementId,
            metadata: {
              fromId: settlement.fromId,
              toId: settlement.toId,
              amount: settlement.amount,
              currency: settlement.currency,
            },
          },
        });
      });

      return { success: true };
    }),
});

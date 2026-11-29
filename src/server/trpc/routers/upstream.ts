import { z } from 'zod';
import { createTRPCRouter, protectedProcedure } from '../init';
import { requireOwner } from '@/server/lib/owner-access';
import { AppError } from '@/server/lib/app-error';
import { isAnalysisReleaseId } from '@/server/lib/upstream-analysis-contract';
import { DECISIONS } from '@/server/lib/upstream-review-decisions';
import { getBuildInfo } from '@/server/lib/build-info';
import { getUpstreamSnapshotStatus } from '@/server/lib/upstream-maintenance';
import { listIncomingPackages } from '@/server/lib/upstream-inbox';
import {
  exportUpstreamRelease,
  issueUpstreamRequest,
  listUpstreamReleases,
  lockUpdatesOwner,
  readRelease,
  updateUpstreamDecision,
} from '@/server/lib/upstream-storage';

const adminProcedure = protectedProcedure.use(async ({ ctx, next }) => {
  if (ctx.impersonating) throw new AppError('FORBIDDEN', 'adminRequired');
  await requireOwner(ctx.db, ctx.user.id);
  return next({ ctx });
});

const release = z.strictObject({ releaseId: z.string().max(10).refine(isAnalysisReleaseId) });
const cardId = z.string().regex(/^[a-f0-9]{64}$/u);
const revision = z.number().int().min(0).max(2147483646);

export const upstreamRouter = createTRPCRouter({
  releases: adminProcedure.query(async ({ ctx }) => ({
    ...(await listUpstreamReleases(ctx.db, ctx.user.id)),
    snapshotStatus: getUpstreamSnapshotStatus(),
    cryptoAvailable: false as const,
  })),
  release: adminProcedure.input(release).query(async ({ ctx, input }) =>
    ctx.db.$transaction(async (tx) => {
      await lockUpdatesOwner(tx, ctx.user.id);
      const data = await readRelease(tx, input.releaseId);
      return {
        ...data,
        cards: data.cards.map(({ decision, ...card }) => ({ ...card, decision: { ...decision, history: [] } })),
      };
    }),
  ),
  history: adminProcedure.input(z.strictObject({ cardId, before: revision.optional() })).query(async ({ ctx, input }) =>
    ctx.db.$transaction(async (tx) => {
      await lockUpdatesOwner(tx, ctx.user.id);
      const history = await tx.upstreamDecisionEvent.findMany({
        where: { cardId: input.cardId, ...(input.before === undefined ? {} : { revision: { lt: input.before } }) },
        orderBy: { revision: 'desc' },
        take: 51,
        select: {
          revision: true,
          previous: true,
          value: true,
          previousComment: true,
          comment: true,
          analysisRevision: true,
          changedAt: true,
        },
      });
      const items = history.slice(0, 50);
      return { items, next: history.length > 50 ? (items.at(-1)?.revision ?? null) : null };
    }),
  ),
  request: adminProcedure.input(release).mutation(async ({ ctx, input }) => {
    const build = getBuildInfo().commitSha;
    const state = await ctx.db.upstreamCollectorState.findUnique({ where: { id: 1 } });
    // Do not guess the full SHA or prepare against a different deployed build.
    if (!state || state.billokSha !== build || !/^[a-f0-9]{40}$/u.test(build)) throw new AppError('CONFLICT');
    return issueUpstreamRequest(ctx.db, ctx.user.id, input.releaseId, build);
  }),
  decision: adminProcedure
    .input(
      z.strictObject({
        cardId,
        expectedRevision: revision,
        expectedAnalysisRevision: revision.min(1),
        decision: z.enum(DECISIONS),
        comment: z.string().max(2000),
        acknowledgeLinkedTask: z.boolean(),
      }),
    )
    .mutation(({ ctx, input }) => updateUpstreamDecision(ctx.db, ctx.user.id, input)),
  export: adminProcedure
    .input(release)
    .query(({ ctx, input }) => exportUpstreamRelease(ctx.db, ctx.user.id, input.releaseId)),
  inbox: adminProcedure.query(async () => {
    if (process.env.BILLOK_UPSTREAM_INBOX_ENABLED !== '1') return { status: 'not_configured' as const, items: [] };
    try {
      return { status: 'ok' as const, items: await listIncomingPackages() };
    } catch {
      return { status: 'error' as const, items: [] };
    }
  }),
  // Deliberately NO raw JSON upload, crypto approval redemption, or final
  // import mutation. These are enabled only with the approved crypto worker.
});

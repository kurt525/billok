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
  issueUpstreamRequest,
  listUpstreamReleases,
  lockUpdatesOwner,
  readRelease,
  updateUpstreamDecision,
} from '@/server/lib/upstream-storage';

import {
  listCryptoKeys,
  prepareKeyRegistration,
  proveKeyRegistration,
  prepareKeyDisable,
  prepareKeyRevocation,
  confirmKeyChange,
  prepareAnalysisImport,
  confirmAnalysisImport,
  prepareDecisionExport,
  confirmDecisionExport,
  cancelCryptoOperation,
} from '@/server/lib/upstream-crypto-operations';
import { cryptoEnabled } from '@/server/lib/upstream-crypto-client';
import { readActiveGeneration } from '@/server/lib/upstream-generation';
import { withGenerationLease } from '@/server/lib/upstream-generation-lease';
import { upstreamSessionFingerprint } from '@/server/lib/upstream-session-binding';
import type { PrismaClient } from '@/generated/prisma/client';
import { checkRateLimit } from '@/server/lib/rate-limit';

async function cryptoActor(ctx: { db: PrismaClient; user: { id: string }; headers: Headers }, rate = true) {
  if (rate && !checkRateLimit('upstream-crypto:' + ctx.user.id, 8, 2000).allowed)
    throw new AppError('TOO_MANY_REQUESTS');
  return { ownerId: ctx.user.id, sessionHash: await upstreamSessionFingerprint(ctx.db, ctx.headers, ctx.user.id) };
}
const operationId = z.string().regex(/^[a-f0-9]{32}$/u);
const proof = z.string().regex(/^[A-Za-z0-9_-]{43}$/u);
const fingerprint = z.string().regex(/^[a-f0-9]{40}$/u);
const keyFile = z
  .string()
  .min(4)
  .max(87384)
  .regex(/^[A-Za-z0-9+/]+={0,2}$/u);
const confirmation = z.strictObject({ operationId, approvalToken: proof });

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
    cryptoAvailable: cryptoEnabled(),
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
    const generation = cryptoEnabled() ? await readActiveGeneration() : null;
    if (!generation) throw new AppError('CONFLICT');
    return withGenerationLease(() =>
      issueUpstreamRequest(ctx.db, ctx.user.id, input.releaseId, build, new Date(), generation),
    );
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
  keys: adminProcedure.query(({ ctx }) => listCryptoKeys(ctx.db, ctx.user.id)),
  prepareKey: adminProcedure
    .input(z.strictObject({ armor: keyFile }))
    .mutation(async ({ ctx, input }) => prepareKeyRegistration(ctx.db, await cryptoActor(ctx), input.armor)),
  proveKey: adminProcedure
    .input(z.strictObject({ operationId, signature: keyFile }))
    .mutation(async ({ ctx, input }) =>
      proveKeyRegistration(ctx.db, await cryptoActor(ctx), input.operationId, input.signature),
    ),
  prepareDisableKey: adminProcedure.mutation(async ({ ctx }) => prepareKeyDisable(ctx.db, await cryptoActor(ctx))),
  prepareRevocation: adminProcedure
    .input(z.strictObject({ fingerprint, armor: keyFile }))
    .mutation(async ({ ctx, input }) =>
      prepareKeyRevocation(ctx.db, await cryptoActor(ctx), input.fingerprint, input.armor),
    ),
  confirmKey: adminProcedure
    .input(confirmation)
    .mutation(async ({ ctx, input }) =>
      confirmKeyChange(ctx.db, await cryptoActor(ctx), input.operationId, input.approvalToken),
    ),
  prepareImport: adminProcedure
    .input(
      z.strictObject({ releaseId: z.string().refine(isAnalysisReleaseId), containerId: cardId, expectedHash: cardId }),
    )
    .mutation(async ({ ctx, input }) =>
      prepareAnalysisImport(ctx.db, await cryptoActor(ctx), input.releaseId, input.containerId, input.expectedHash),
    ),
  confirmImport: adminProcedure
    .input(confirmation)
    .mutation(async ({ ctx, input }) =>
      confirmAnalysisImport(ctx.db, await cryptoActor(ctx), input.operationId, input.approvalToken),
    ),
  prepareExport: adminProcedure
    .input(release)
    .mutation(async ({ ctx, input }) => prepareDecisionExport(ctx.db, await cryptoActor(ctx), input.releaseId)),
  confirmExport: adminProcedure
    .input(confirmation)
    .mutation(async ({ ctx, input }) =>
      confirmDecisionExport(ctx.db, await cryptoActor(ctx), input.operationId, input.approvalToken),
    ),
  cancelCrypto: adminProcedure
    .input(z.strictObject({ operationId }))
    .mutation(async ({ ctx, input }) => cancelCryptoOperation(ctx.db, await cryptoActor(ctx), input.operationId)),
  // Plaintext decision exports are deliberately not exposed.
  inbox: adminProcedure.query(async () => {
    if (process.env.BILLOK_UPSTREAM_INBOX_ENABLED !== '1')
      return { status: 'not_configured' as const, items: [], serverDirectory: null };
    // Only the authorized owner query returns the HOST delivery path.
    // It is not a request argument or the container's internal mount.
    const serverDirectory = '/var/lib/billok-import/incoming/';
    try {
      return { status: 'ok' as const, items: await listIncomingPackages(), serverDirectory };
    } catch {
      return { status: 'error' as const, items: [], serverDirectory };
    }
  }),
  // No raw JSON upload or plaintext decision export. Only prepared operations
  // with an exact one-use proof and a separately enabled worker are accepted.
});

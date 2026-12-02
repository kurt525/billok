import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { Prisma, type PrismaClient } from '@/generated/prisma/client';
import { AppError } from './app-error';
import { lockUpdatesOwner } from './upstream-storage';
import { refreshImplementationProjection } from './upstream-implementation-storage';
import { getBuildInfo } from './build-info';
import { isAnalysisReleaseId } from './upstream-analysis-contract';
import { decisionCardId } from './upstream-review-decisions';
import {
  approvedScopeV2Schema,
  DECISIONS_V2,
  scopeHashV2,
  validateCardV2,
  validateApprovedScopeV2,
  validateDecisionReviewV2,
  type ApprovedScopeV2,
  type DecisionV2,
  type ExpectedReviewCardV2,
} from './upstream-v2-contract';
import { type ReviewBinding } from './upstream-decision-review-binding';

type Store = Prisma.TransactionClient;
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const hash = z.string().regex(/^[a-f0-9]{64}$/u);
const sha = z.string().regex(/^[a-f0-9]{40}$/u);
const id = z.string().regex(/^[a-f0-9]{32}$/u);
const revision = z.number().int().min(0).max(2147483646);
const cardIdsSchema = z
  .array(hash)
  .min(1)
  .max(100)
  .refine((a) => new Set(a).size === a.length);
const snapshotSchema = z
  .array(
    z.strictObject({
      cardId: hash,
      analysisRevision: revision.min(1),
      decisionRevision: revision,
      decision: z.enum(DECISIONS_V2),
      scopeHash: hash.nullable(),
      comment: z.string().max(2000),
    }),
  )
  .min(1)
  .max(100);
function requireReview(
  ok: unknown,
  code: 'CONFLICT' | 'BAD_REQUEST' | 'FORBIDDEN' | 'TOO_MANY_REQUESTS' = 'CONFLICT',
): asserts ok {
  if (!ok) throw new AppError(code);
}
type LiveCard = ExpectedReviewCardV2 & {
  comment: string;
  implementationState: 'not_started' | 'task_created' | 'in_progress' | 'deployed';
  linkedTask: string | null;
};
function isVotableV2(value: string) {
  return value === 'recommend_adopt' || value === 'adopt_partial';
}
// Internal only. Every caller reads and writes under the shared owner/upstream lock.
async function readCards(tx: Store, releaseId: string, ids: readonly string[]): Promise<LiveCard[]> {
  const selected = cardIdsSchema.parse(ids);
  const rows = await tx.upstreamCard.findMany({
    where: { releaseId, id: { in: selected } },
    orderBy: { id: 'asc' },
    include: {
      decision: true,
      discoveries: { orderBy: { sha: 'asc' } },
      analyses: { orderBy: { revision: 'desc' }, take: 1 },
    },
  });
  requireReview(rows.length === selected.length);
  return rows.map((row) => {
    const a = row.analyses[0],
      d = row.decision;
    requireReview(
      a && d && a.revision === row.analysisRevision && a.analysisSchemaVersion === 2 && isVotableV2(a.recommendation),
    );
    const analysis = validateCardV2({
      upstreamShas: row.discoveries.map((v) => v.sha),
      titleRu: a.titleRu,
      descriptionRu: a.descriptionRu,
      billokStateRu: a.billokStateRu,
      evidenceRu: a.evidenceRu,
      benefitRu: a.benefitRu,
      risksRu: a.risksRu,
      componentsRu: a.componentsRu,
      migrationRu: a.migrationRu,
      recommendation: a.recommendation,
      recommendationReasonRu: a.recommendationReasonRu,
      changeTypes: a.changeTypes,
      componentsV2: a.componentsV2,
    });
    requireReview(row.id === decisionCardId(releaseId, analysis.upstreamShas));
    const approvedScope = approvedScopeV2Schema.nullable().parse(d.approvedScope);
    requireReview(d.value !== 'accepted_partial' || approvedScope !== null);
    requireReview(approvedScope === null || d.value === 'accepted' || d.value === 'accepted_partial');
    return {
      cardId: row.id,
      analysisRevision: row.analysisRevision,
      decisionRevision: d.revision,
      decision: d.value,
      approvedScope,
      analysis,
      comment: d.comment,
      implementationState: row.implementationState,
      linkedTask: row.linkedTask,
    };
  });
}
function snapshot(cards: readonly LiveCard[]) {
  return snapshotSchema.parse(
    cards.map((c) => ({
      cardId: c.cardId,
      analysisRevision: c.analysisRevision,
      decisionRevision: c.decisionRevision,
      decision: c.decision,
      scopeHash: scopeHashV2(c.approvedScope),
      comment: c.comment,
    })),
  );
}
async function currentBuild(tx: Store) {
  const build = getBuildInfo().commitSha;
  requireReview(sha.safeParse(build).success);
  const collector = await tx.upstreamCollectorState.findUnique({ where: { id: 1 } });
  requireReview(collector?.billokSha === build);
  return build;
}
// Creates a finite, server-selected review request; no decision or history write.
// Called by the protected crypto orchestration while holding owner+upstream locks and generation lease.
export async function createDecisionReviewRequestInTransaction(
  tx: Store,
  input: {
    ownerId: string;
    releaseId: string;
    cardIds: readonly string[];
    keyRevision: number;
    serverGeneration: string;
    expiresAt: Date;
    now: Date;
  },
) {
  requireReview(
    isAnalysisReleaseId(input.releaseId) &&
      sha.safeParse(input.serverGeneration).success &&
      revision.safeParse(input.keyRevision).success,
    'BAD_REQUEST',
  );
  const build = await currentBuild(tx);
  const release = await tx.upstreamRelease.findUnique({ where: { id: input.releaseId } });
  requireReview(release);
  const cards = await readCards(tx, release.id, input.cardIds);
  requireReview(input.expiresAt > input.now && input.expiresAt.getTime() - input.now.getTime() <= 7 * 86400000);
  const expectedCards = snapshot(cards);
  const active = await tx.upstreamDecisionReviewRequest.count({
    where: { ownerId: input.ownerId, consumedAt: null, expiresAt: { gt: input.now } },
  });
  requireReview(active < 20, 'TOO_MANY_REQUESTS');
  const request = await tx.upstreamDecisionReviewRequest.create({
    data: {
      id: randomBytes(16).toString('hex'),
      ownerId: input.ownerId,
      releaseId: release.id,
      releaseRevision: release.revision,
      billokSha: build,
      keyRevision: input.keyRevision,
      serverGeneration: input.serverGeneration,
      expectedCards,
      expiresAt: input.expiresAt,
      createdAt: input.now,
    },
  });
  return {
    schemaVersion: 2 as const,
    documentType: 'billok-upstream-decision-review-request' as const,
    requestId: request.id,
    releaseId: release.id,
    billokSha: build,
    releaseRevision: release.revision,
    expiresAt: request.expiresAt.toISOString(),
    items: cards,
  };
}
type Context = { ownerId: string; releaseId: string; keyRevision: number; serverGeneration: string };
export async function validateLiveDecisionReview(
  tx: Store,
  ctx: Context,
  bytes: Uint8Array,
  fileHash: string,
  now = new Date(),
) {
  requireReview(bytes.length > 0 && bytes.length <= 2 * 1024 * 1024 && digest(bytes) === fileHash);
  const header = z
    .object({ requestId: id })
    .parse(JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)));
  const request = await tx.upstreamDecisionReviewRequest.findUnique({
    where: { id: header.requestId },
    include: { release: true },
  });
  const build = await currentBuild(tx);
  requireReview(
    request &&
      request.ownerId === ctx.ownerId &&
      request.releaseId === ctx.releaseId &&
      request.keyRevision === ctx.keyRevision &&
      request.serverGeneration === ctx.serverGeneration &&
      request.billokSha === build &&
      !request.consumedAt &&
      request.expiresAt > now &&
      request.release.revision === request.releaseRevision,
  );
  const expected = snapshotSchema.parse(request.expectedCards);
  const cards = await readCards(
    tx,
    ctx.releaseId,
    expected.map((c) => c.cardId),
  );
  requireReview(JSON.stringify(snapshot(cards)) === JSON.stringify(expected));
  const review = validateDecisionReviewV2(
    bytes,
    fileHash,
    {
      schemaVersion: 2,
      requestId: request.id,
      releaseId: request.releaseId,
      billokSha: request.billokSha,
      expiresAt: request.expiresAt.getTime(),
      consumed: false,
      expectedCards: cards,
    },
    build,
    now.getTime(),
  );
  return { request, review, cards };
}
type Mutation = {
  decision: DecisionV2;
  comment: string;
  approvedScope: ApprovedScopeV2 | null;
  acknowledgeLinkedTask: boolean;
};
function normalizedComment(input: string) {
  requireReview(
    typeof input === 'string' &&
      input.length <= 2000 &&
      [...input].every((c) => {
        const cp = c.codePointAt(0)!;
        return (
          (cp >= 32 || cp === 10) &&
          !(cp >= 127 && cp <= 159) &&
          !(cp >= 0xd800 && cp <= 0xdfff) &&
          !(cp >= 0x202a && cp <= 0x202e) &&
          !(cp >= 0x2066 && cp <= 0x2069)
        );
      }),
    'BAD_REQUEST',
  );
  return input.trim() ? input : '-';
}
function planMutation(current: LiveCard, input: Mutation) {
  const comment = normalizedComment(input.comment);
  validateApprovedScopeV2(input.decision, input.approvedScope, current.analysis, current.analysisRevision);
  const scopeChanged = scopeHashV2(input.approvedScope) !== scopeHashV2(current.approvedScope);
  const decisionChanged = input.decision !== current.decision || scopeChanged;
  requireReview(!decisionChanged || current.implementationState === 'not_started' || input.acknowledgeLinkedTask);
  const changed = decisionChanged || comment !== current.comment;
  requireReview(!changed || current.decisionRevision < 2147483647);
  return { changed, comment };
}
// One domain write for both an ordinary V2 vote and a reviewed package.
// No changes to code, release deployment, implementation links or existing events.
async function applyMutation(
  tx: Store,
  ownerId: string,
  current: LiveCard,
  input: Mutation,
  now: Date,
  reviewRequestId?: string,
) {
  const plan = planMutation(current, input);
  if (!plan.changed) return false;
  const revision = current.decisionRevision + 1;
  const approvedScope = input.approvedScope === null ? Prisma.DbNull : input.approvedScope;
  const result = await tx.upstreamDecision.updateMany({
    where: { cardId: current.cardId, revision: current.decisionRevision },
    data: { revision, value: input.decision, comment: plan.comment, approvedScope },
  });
  requireReview(result.count === 1);
  await tx.upstreamDecisionEvent.create({
    data: {
      cardId: current.cardId,
      revision,
      previous: current.decision,
      value: input.decision,
      previousComment: current.comment,
      comment: plan.comment,
      ownerId,
      analysisRevision: current.analysisRevision,
      changedAt: now,
      previousScope: current.approvedScope === null ? Prisma.DbNull : current.approvedScope,
      approvedScope,
      ...(reviewRequestId ? { reviewRequestId } : {}),
    },
  });
  await refreshImplementationProjection(tx, current.cardId);
  return true;
}
export async function updateUpstreamDecisionV2(
  db: PrismaClient,
  ownerId: string,
  input: Mutation & {
    cardId: string;
    expectedRevision: number;
    expectedAnalysisRevision: number;
  },
) {
  return db.$transaction(async (tx) => {
    await lockUpdatesOwner(tx, ownerId);
    const card = await tx.upstreamCard.findUnique({ where: { id: input.cardId }, select: { releaseId: true } });
    requireReview(card);
    const current = (await readCards(tx, card.releaseId, [input.cardId]))[0]!;
    requireReview(
      current.decisionRevision === input.expectedRevision &&
        current.analysisRevision === input.expectedAnalysisRevision,
    );
    const changed = await applyMutation(tx, ownerId, current, input, new Date());
    if (changed)
      await tx.upstreamRelease.update({ where: { id: card.releaseId }, data: { revision: { increment: 1 } } });
    return { revision: current.decisionRevision + (changed ? 1 : 0) };
  });
}
// Private orchestration contract: only called after independent OpenPGP re-verification
// and exact one-time owner proof redemption in the SAME transaction. Never expose as a route.
export async function persistReviewedDecisionsInTransaction(
  tx: Store,
  ctx: Context,
  binding: ReviewBinding,
  bytes: Uint8Array,
  now: Date,
) {
  const { request, review, cards } = await validateLiveDecisionReview(tx, ctx, bytes, binding.fileHash, now);
  requireReview(
    request.id === binding.requestId &&
      request.releaseRevision === binding.releaseRevision &&
      request.billokSha === binding.billokSha &&
      request.serverGeneration === binding.serverGeneration &&
      request.keyRevision === binding.keyRevision &&
      request.releaseId === binding.releaseId,
  );
  let count = 0;
  // Deterministic order, already validated as an exact set. Any error rolls back all writes.
  for (const current of cards) {
    const item = review.items.find((v) => v.cardId === current.cardId)!;
    if (
      await applyMutation(
        tx,
        ctx.ownerId,
        current,
        {
          decision: item.newDecision,
          comment: item.comment,
          approvedScope: item.proposedScope,
          acknowledgeLinkedTask: true,
        },
        now,
        request.id,
      )
    )
      count++;
  }
  requireReview(count > 0);
  const consumed = await tx.upstreamDecisionReviewRequest.updateMany({
    where: { id: request.id, ownerId: ctx.ownerId, consumedAt: null, expiresAt: { gt: now } },
    data: { consumedAt: now, fileHash: binding.fileHash, containerHash: binding.containerHash },
  });
  requireReview(consumed.count === 1);
  const release = await tx.upstreamRelease.updateMany({
    where: { id: request.releaseId, revision: request.releaseRevision },
    data: { revision: { increment: 1 } },
  });
  requireReview(release.count === 1);
  await tx.securityEvent.create({
    data: {
      actorId: ctx.ownerId,
      action: 'admin.upstream.decision_review',
      outcome: 'ALLOWED',
      targetFingerprint: binding.fileHash,
    },
  });
  return { requestId: request.id, fileHash: binding.fileHash, count };
}

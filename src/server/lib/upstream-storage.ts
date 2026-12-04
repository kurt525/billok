import { lockUpstreamSessionActor } from './upstream-session-binding';
import type { AccountSessionAuthority } from './account-session-binding';
import { createHash } from 'node:crypto';
import { redeemUpstreamImportApproval, type VerifiedImportBinding } from './upstream-import-approval';
import type {
  Prisma,
  PrismaClient,
  UpstreamAnalysisRequest,
  UpstreamAnalysisRevision,
} from '@/generated/prisma/client';
import { validateAnalysisV2, validateCardV2, approvedScopeV2Schema } from './upstream-v2-contract';
import initialLedger from './upstream-initial-ledger.json';
import { AppError } from './app-error';
import { isVotableRecommendation } from '@/lib/upstream-recommendations';
import { requireOwner } from './owner-access';
import {
  createAnalysisRequest,
  RECOMMENDATIONS,
  validateAnalysisFile,
  type AnalysisCard,
} from './upstream-analysis-contract';
import {
  changeDecision,
  DECISIONS,
  decisionCardId,
  DecisionError,
  exportDecisions,
  type Decision,
  type DecisionRecord,
  type ExportCard,
} from './upstream-review-decisions';
import { addDays, moscowWeek, type DiscoverySnapshot } from './upstream-snapshot';
import { resolveSnapshotStatus, snapshotRelation } from './upstream-snapshot-status';
import { prepareUpstreamNotice } from './upstream-review-notice';
import { readActiveGeneration, sameGeneration, type ActiveGeneration } from './upstream-generation';

type Store = Prisma.TransactionClient;
function legacyDecision(value: string): Decision {
  if (!DECISIONS.includes(value as Decision)) throw new AppError('CONFLICT');
  return value as Decision;
}
export async function lockUpdates(tx: Store) {
  // One project-local transaction lock, also used by discovery and notice enqueue.
  await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(132026013)`;
}
export async function lockUpdatesOwner(tx: Store, ownerId: string) {
  await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${ownerId} FOR UPDATE`;
  await tx.$queryRaw`SELECT id FROM "OwnerBootstrap" WHERE id = 1 FOR SHARE`;
  await requireOwner(tx, ownerId);
  await lockUpdates(tx);
}

export async function ensureInitialRelease(tx: Store) {
  const exists = await tx.upstreamRelease.findUnique({ where: { id: 'initial' } });
  if (exists) return;
  await tx.upstreamRelease.create({ data: { id: 'initial', startDate: '-', endDate: '-' } });
  await tx.upstreamDiscovery.createMany({
    data: initialLedger.entries.map((entry) => ({
      sha: entry.sha,
      releaseId: 'initial',
      upstreamSubject: entry.subject.slice(0, 1000),
      upstreamPr: entry.upstreamPr,
      discoveredAt: new Date(initialLedger.reviewDate + 'T00:00:00Z'),
    })),
  });
}

// Shared, read-only validation of cumulative history. Both the writer and
// the status query use it while holding lockUpdates; the query never imports.
async function planDiscoverySnapshot(tx: Store, snapshot: DiscoverySnapshot) {
  const weeks = await tx.upstreamRelease.findMany({
    where: { id: { not: 'initial' } },
    select: { id: true, checkedAt: true },
  });
  const existing = await tx.upstreamDiscovery.findMany({
    select: {
      sha: true,
      releaseId: true,
      upstreamSubject: true,
      upstreamPr: true,
      committedAt: true,
      discoveredAt: true,
      late: true,
    },
  });
  const supplied = new Map(snapshot.weeks.map((week) => [week.releaseId, week]));
  const weekById = new Map(weeks.map((week) => [week.id, week]));
  if (weeks.some((week) => !supplied.has(week.id))) throw new Error('WEEK_MISSING');
  const oldBySha = new Map(existing.map((row) => [row.sha, row]));
  const initialShas = new Set(initialLedger.entries.map((entry) => entry.sha));
  const suppliedBySha = new Map(
    snapshot.weeks.flatMap((week) => week.items.map((row) => [row.sha, week.releaseId] as const)),
  );
  if (existing.some((row) => row.releaseId !== 'initial' && suppliedBySha.get(row.sha) !== row.releaseId))
    throw new Error('WEEK_TRUNCATED');
  return snapshot.weeks.map((week) => {
    const current = weekById.get(week.releaseId);
    const time = week.checkedAt ? new Date(week.checkedAt) : null;
    if (current?.checkedAt && (!time || current.checkedAt > time)) throw new Error('WEEK_ROLLBACK');
    for (const row of week.items) {
      const old = oldBySha.get(row.sha);
      if (initialShas.has(row.sha) || (old && old.releaseId !== week.releaseId)) throw new Error('WEEK_SHA_CONFLICT');
      if (
        old &&
        (old.upstreamSubject !== row.upstreamSubject ||
          old.upstreamPr !== row.upstreamPr ||
          old.committedAt?.getTime() !== new Date(row.committedAt).getTime() ||
          old.discoveredAt.getTime() !== new Date(row.discoveredAt).getTime() ||
          old.late !== row.late)
      )
        throw new Error('WEEK_METADATA_CHANGED');
    }
    return { week, time, added: week.items.filter((row) => !oldBySha.has(row.sha)) };
  });
}

export async function applyDiscoverySnapshot(db: PrismaClient, snapshot: DiscoverySnapshot) {
  return db.$transaction(
    async (tx) => {
      await lockUpdates(tx);
      await ensureInitialRelease(tx);
      const previous = await tx.upstreamCollectorState.findUnique({ where: { id: 1 } });
      if (snapshotRelation(snapshot, previous) === 'same') return false;
      const plan = await planDiscoverySnapshot(tx, snapshot);
      for (const { week, time, added } of plan) {
        await tx.upstreamRelease.upsert({
          where: { id: week.releaseId },
          create: { id: week.releaseId, startDate: week.releaseId, endDate: week.endDate, checkedAt: time },
          update: { checkedAt: time },
        });
        if (added.length) {
          await tx.upstreamDiscovery.createMany({
            data: added.map((row) => ({
              sha: row.sha,
              releaseId: week.releaseId,
              upstreamSubject: row.upstreamSubject,
              upstreamPr: row.upstreamPr,
              committedAt: new Date(row.committedAt),
              discoveredAt: new Date(row.discoveredAt),
              late: row.late,
            })),
          });
          await tx.upstreamRelease.update({ where: { id: week.releaseId }, data: { revision: { increment: 1 } } });
        }
      }
      const state = {
        checkedAt: new Date(snapshot.checkedAt),
        snapshotHash: snapshot.snapshotHash,
        billokSha: snapshot.billokSha,
        upstreamSha: snapshot.upstreamSha,
      };
      await tx.upstreamCollectorState.upsert({ where: { id: 1 }, create: { id: 1, ...state }, update: state });
      return true;
    },
    { timeout: 30000 },
  );
}

export async function enqueueUpstreamNotice(db: PrismaClient, now = new Date()) {
  return db.$transaction(
    async (tx) => {
      const owner = await tx.ownerBootstrap.findUnique({ where: { id: 1 }, select: { userId: true } });
      if (!owner) return null;
      await lockUpdatesOwner(tx, owner.userId);
      const state = await tx.upstreamCollectorState.findUnique({ where: { id: 1 } });
      if (!state) return null;
      // Only weeks known to have ended by the last successful collector check.
      const closedThrough = addDays(moscowWeek(state.checkedAt), -1);
      const rows = await tx.upstreamRelease.findMany({
        where: { id: { not: 'initial' }, endDate: { lte: closedThrough } },
        include: { discoveries: { where: { noticeId: null }, orderBy: { sha: 'asc' }, take: 1000 } },
        orderBy: { startDate: 'asc' },
        take: 520,
      });
      let remaining = 1000;
      const notice = prepareUpstreamNotice(
        rows.map((week) => ({
          releaseId: week.id,
          endDate: week.endDate,
          checkedAt: week.checkedAt?.toISOString() ?? null,
          items: week.discoveries.slice(0, Math.max(0, remaining)).map((item) => {
            remaining--;
            return item;
          }),
        })),
        new Set(),
        closedThrough,
      );
      if (!notice) return null;
      await tx.upstreamNotice.create({
        data: {
          id: notice.batchId,
          ownerId: owner.userId,
          subject: notice.message.subject,
          text: notice.message.text,
          nextAttemptAt: now,
        },
      });
      const assigned = await tx.upstreamDiscovery.updateMany({
        where: { sha: { in: notice.shas }, noticeId: null },
        data: { noticeId: notice.batchId },
      });
      if (assigned.count !== notice.shas.length) throw new Error('NOTICE_CONFLICT');
      return notice.batchId;
    },
    { timeout: 30000 },
  );
}

export async function issueUpstreamRequest(
  db: PrismaClient,
  ownerId: string,
  releaseId: string,
  billokSha: string,
  now = new Date(),
  generation?: ActiveGeneration,
  schemaVersion: 1 | 2 = 1,
) {
  return db.$transaction(async (tx) => {
    await lockUpdatesOwner(tx, ownerId);
    if (generation && !sameGeneration(generation, await readActiveGeneration())) throw new AppError('CONFLICT');
    await ensureInitialRelease(tx);
    const state = await tx.upstreamCollectorState.findUnique({ where: { id: 1 } });
    if (!state || state.billokSha !== billokSha) throw new AppError('CONFLICT');
    const release = await tx.upstreamRelease.findUnique({
      where: { id: releaseId },
      include: { discoveries: { orderBy: { sha: 'asc' } } },
    });
    if (!release || (releaseId !== 'initial' && !release.checkedAt)) throw new AppError('BAD_REQUEST');
    const shas = release.discoveries.map((row) => row.sha);
    if (!shas.length || shas.length > 1000) throw new AppError('BAD_REQUEST');
    const existingCards = await readExistingAnalysisGroups(tx, releaseId, schemaVersion);
    const existing = await tx.upstreamAnalysisRequest.findFirst({
      where: {
        ownerId,
        releaseId,
        releaseRevision: release.revision,
        billokSha,
        serverGeneration: generation?.generation ?? null,
        analysisSchemaVersion: schemaVersion,
        consumedAt: null,
        expiresAt: { gt: now },
      },
      orderBy: { createdAt: 'desc' },
    });
    const request =
      existing ??
      (await (async () => {
        const active = await tx.upstreamAnalysisRequest.count({
          where: { ownerId, consumedAt: null, expiresAt: { gt: now } },
        });
        if (active >= 20) throw new AppError('TOO_MANY_REQUESTS');
        const generated = createAnalysisRequest(releaseId, billokSha, shas, now.getTime());
        return tx.upstreamAnalysisRequest.create({
          data: {
            id: generated.requestId,
            ownerId,
            releaseId,
            releaseRevision: release.revision,
            billokSha,
            upstreamShas: shas,
            serverGeneration: generation?.generation ?? null,
            analysisSchemaVersion: schemaVersion,
            expiresAt: new Date(Math.min(generated.expiresAt, generation ? generation.expiresAt * 1000 : Infinity)),
          },
        });
      })());
    if (generation && !sameGeneration(generation, await readActiveGeneration())) throw new AppError('CONFLICT');
    return {
      schemaVersion,
      documentType: 'billok-upstream-request',
      requestId: request.id,
      releaseId,
      billokSha,
      upstreamShas: request.upstreamShas,
      ...(schemaVersion === 2 ? { existingCards } : {}),
      expiresAt: request.expiresAt.toISOString(),
    };
  });
}

export async function initializeUpstreamStorage(db: PrismaClient) {
  await db.$transaction(async (tx) => {
    await lockUpdates(tx);
    await ensureInitialRelease(tx);
  });
}
export async function listUpstreamReleases(db: PrismaClient, ownerId: string, build: string) {
  return db.$transaction(async (tx) => {
    await lockUpdatesOwner(tx, ownerId);
    const releases = await tx.upstreamRelease.findMany({
      orderBy: { startDate: 'desc' },
      take: 521,
      select: {
        id: true,
        startDate: true,
        endDate: true,
        checkedAt: true,
        _count: { select: { discoveries: true, cards: true } },
      },
    });
    const check = await tx.upstreamCollectorState.findUnique({ where: { id: 1 } });
    const snapshotStatus = await resolveSnapshotStatus(
      check,
      build,
      process.env.BILLOK_UPSTREAM_SNAPSHOT_UID,
      (snapshot) => planDiscoverySnapshot(tx, snapshot),
    );
    return { releases, checkedAt: check?.checkedAt ?? null, snapshotStatus };
  });
}

// Existing groups are immutable across analysis revisions. V1 cannot
// overwrite a card once V2 semantics have been introduced.
export async function readExistingAnalysisGroups(tx: Store, releaseId: string, version: 1 | 2) {
  const rows = await tx.upstreamCard.findMany({
    where: { releaseId },
    orderBy: { id: 'asc' },
    include: {
      discoveries: { select: { sha: true }, orderBy: { sha: 'asc' } },
      analyses: { orderBy: { revision: 'desc' }, take: 1, select: { revision: true, analysisSchemaVersion: true } },
    },
  });
  return rows.map((row) => {
    const current = row.analyses[0];
    const upstreamShas = row.discoveries.map((d) => d.sha);
    if (
      !current ||
      current.revision !== row.analysisRevision ||
      ![1, 2].includes(current.analysisSchemaVersion) ||
      (version === 1 && current.analysisSchemaVersion !== 1) ||
      !upstreamShas.length ||
      decisionCardId(releaseId, upstreamShas) !== row.id
    )
      throw new AppError('CONFLICT');
    return { cardId: row.id, upstreamShas };
  });
}

// Read the original wire vocabulary, not a coerced projection of V2.
export function storedAnalysis(row: UpstreamAnalysisRevision, upstreamShas: string[]) {
  const common = {
    upstreamShas,
    titleRu: row.titleRu,
    descriptionRu: row.descriptionRu,
    billokStateRu: row.billokStateRu,
    evidenceRu: row.evidenceRu,
    benefitRu: row.benefitRu,
    risksRu: row.risksRu,
    componentsRu: row.componentsRu,
    migrationRu: row.migrationRu,
    recommendation: row.recommendation,
    recommendationReasonRu: row.recommendationReasonRu,
  };
  if (row.analysisSchemaVersion === 2)
    return {
      schemaVersion: 2 as const,
      analysis: validateCardV2({ ...common, changeTypes: row.changeTypes, componentsV2: row.componentsV2 }),
    };
  if (
    row.analysisSchemaVersion !== 1 ||
    row.changeTypes.length ||
    row.componentsV2 !== null ||
    !RECOMMENDATIONS.includes(row.recommendation as AnalysisCard['recommendation'])
  )
    throw new AppError('CONFLICT');
  return {
    schemaVersion: 1 as const,
    analysis: { ...common, recommendation: row.recommendation as AnalysisCard['recommendation'] },
  };
}

export async function readPriorAnalysisV2(tx: Store, releaseId: string) {
  const cards = await tx.upstreamCard.findMany({
    where: { releaseId },
    orderBy: { id: 'asc' },
    include: {
      discoveries: { orderBy: { sha: 'asc' } },
      decision: true,
      analyses: { orderBy: { revision: 'desc' }, take: 1 },
    },
  });
  return cards.map((c) => {
    const a = c.analyses[0];
    if (!a || a.revision !== c.analysisRevision || !c.decision) throw new AppError('CONFLICT');
    return {
      cardId: c.id,
      ...storedAnalysis(
        a,
        c.discoveries.map((d) => d.sha),
      ),
      analysisRevision: a.revision,
      decision: c.decision.value,
      decisionRevision: c.decision.revision,
      approvedScope: approvedScopeV2Schema.nullable().parse(c.decision.approvedScope),
    };
  });
}

export async function validateStoredAnalysisRequest(
  tx: Store,
  request: UpstreamAnalysisRequest,
  version: 1 | 2,
  bytes: Uint8Array,
  checksum: string,
  build: string,
  now: Date,
) {
  if (request.analysisSchemaVersion !== version) throw new AppError('CONFLICT');
  const existingCards = await readExistingAnalysisGroups(tx, request.releaseId, version);
  const base = {
    requestId: request.id,
    releaseId: request.releaseId,
    billokSha: request.billokSha,
    upstreamShas: request.upstreamShas,
    expiresAt: request.expiresAt.getTime(),
    consumed: request.consumedAt !== null,
  };
  if (version === 2)
    return validateAnalysisV2(bytes, checksum, { ...base, schemaVersion: 2, existingCards }, build, now.getTime());
  const analysis = validateAnalysisFile(bytes, checksum, base, build, now.getTime());
  const groupBySha = new Map(existingCards.flatMap((c) => c.upstreamShas.map((sha) => [sha, c.cardId] as const)));
  for (const item of analysis.items) {
    const group = decisionCardId(request.releaseId, item.upstreamShas);
    if (!item.upstreamShas.every((sha) => !groupBySha.has(sha) || groupBySha.get(sha) === group))
      throw new AppError('CONFLICT');
  }
  return analysis;
}

export async function readRelease(tx: Store, releaseId: string) {
  const release = await tx.upstreamRelease.findUnique({
    where: { id: releaseId },
    include: {
      discoveries: { where: { cardId: null }, orderBy: { sha: 'asc' } },
      cards: {
        orderBy: { id: 'asc' },
        include: {
          discoveries: { orderBy: { sha: 'asc' } },
          analyses: { orderBy: { revision: 'desc' }, take: 2 },
          decision: { include: { history: { orderBy: { revision: 'desc' }, take: 1 } } },
        },
      },
    },
  });
  if (!release) throw new AppError('NOT_FOUND');
  const cards = release.cards.map((card) => {
    const analysis = card.analyses[0];
    const decision = card.decision;
    if (
      !analysis ||
      !decision ||
      analysis.revision !== card.analysisRevision ||
      analysis.analysisSchemaVersion !== 1 ||
      decision.approvedScope !== null ||
      !RECOMMENDATIONS.includes(analysis.recommendation as AnalysisCard['recommendation'])
    )
      throw new Error('INVALID_STORED_ANALYSIS');
    const current: DecisionRecord = {
      revision: decision.revision,
      decision: legacyDecision(decision.value),
      comment: decision.comment,
      history: decision.history.map((event) => ({
        revision: event.revision,
        previous: legacyDecision(event.previous),
        decision: legacyDecision(event.value),
        previousComment: event.previousComment,
        comment: event.comment,
        ownerId: event.ownerId,
        analysisRevision: event.analysisRevision,
        changedAt: event.changedAt.toISOString(),
      })),
    };
    const exportCard: ExportCard = {
      analysis: {
        upstreamShas: card.discoveries.map((row) => row.sha),
        titleRu: analysis.titleRu,
        descriptionRu: analysis.descriptionRu,
        billokStateRu: analysis.billokStateRu,
        evidenceRu: analysis.evidenceRu,
        benefitRu: analysis.benefitRu,
        risksRu: analysis.risksRu,
        componentsRu: analysis.componentsRu,
        migrationRu: analysis.migrationRu,
        recommendation: analysis.recommendation as AnalysisCard['recommendation'],
        recommendationReasonRu: analysis.recommendationReasonRu,
      },
      analysisRevision: analysis.revision,
      billokSha: analysis.billokSha,
      decision: current,
      upstreamPullRequests: [
        ...new Set(card.discoveries.flatMap((row) => (row.upstreamPr === null ? [] : [row.upstreamPr]))),
      ],
      implementationState: card.implementationState,
      linkedTask: card.linkedTask ?? '-',
      linkedPullRequest: card.linkedPullRequest,
    };
    const previous = card.analyses[1];
    if (previous && !RECOMMENDATIONS.includes(previous.recommendation as AnalysisCard['recommendation']))
      throw new Error('INVALID_STORED_ANALYSIS');
    return {
      id: card.id,
      ...exportCard,
      previousRecommendation: previous ? (previous.recommendation as AnalysisCard['recommendation']) : null,
      decisionAnalysisRevision: decision.history[0]?.analysisRevision ?? null,
    };
  });
  return {
    releaseId: release.id,
    startDate: release.startDate,
    endDate: release.endDate,
    checkedAt: release.checkedAt,
    pending: release.discoveries.map(({ sha, upstreamSubject, upstreamPr, late }) => ({
      sha,
      upstreamSubject,
      upstreamPr,
      late,
    })),
    cards,
  };
}

export async function updateUpstreamDecision(
  db: PrismaClient,
  ownerId: string,
  input: {
    cardId: string;
    expectedRevision: number;
    expectedAnalysisRevision: number;
    decision: Decision;
    comment: string;
    acknowledgeLinkedTask: boolean;
  },
) {
  return db.$transaction(async (tx) => {
    await lockUpdatesOwner(tx, ownerId);
    const card = await tx.upstreamCard.findUnique({
      where: { id: input.cardId },
      include: { decision: true, analyses: { orderBy: { revision: 'desc' }, take: 1 } },
    });
    if (!card?.decision || card.analysisRevision !== input.expectedAnalysisRevision) throw new AppError('CONFLICT');
    const analysis = card.analyses[0];
    // Check under the same advisory lock as import, before any vote/history write.
    if (
      !analysis ||
      analysis.revision !== card.analysisRevision ||
      analysis.analysisSchemaVersion !== 1 ||
      card.decision.approvedScope !== null ||
      !isVotableRecommendation(analysis.recommendation)
    )
      throw new AppError('CONFLICT');
    const current: DecisionRecord = {
      revision: card.decision.revision,
      decision: legacyDecision(card.decision.value),
      comment: card.decision.comment,
      history: [],
    };
    let next;
    try {
      next = changeDecision(current, input, {
        ownerId,
        analysisRevision: card.analysisRevision,
        implementationState: card.implementationState,
        now: new Date(),
      });
    } catch (error) {
      if (error instanceof DecisionError) throw new AppError(error.code === 'INVALID' ? 'BAD_REQUEST' : 'CONFLICT');
      throw error;
    }
    if (next === current) return { revision: current.revision };
    const event = next.history[0]!;
    const changed = await tx.upstreamDecision.updateMany({
      where: { cardId: card.id, revision: current.revision },
      data: { revision: next.revision, value: next.decision, comment: next.comment },
    });
    if (changed.count !== 1) throw new AppError('CONFLICT');
    await tx.upstreamDecisionEvent.create({
      data: {
        cardId: card.id,
        revision: event.revision,
        previous: event.previous,
        value: event.decision,
        previousComment: event.previousComment,
        comment: event.comment,
        ownerId,
        analysisRevision: event.analysisRevision,
        changedAt: new Date(event.changedAt),
      },
    });
    await tx.upstreamRelease.update({ where: { id: card.releaseId }, data: { revision: { increment: 1 } } });
    return { revision: next.revision };
  });
}

export async function exportUpstreamSnapshot(tx: Store, releaseId: string, now: Date) {
  const release = await readRelease(tx, releaseId);
  const data = JSON.parse(exportDecisions(release, release.cards, now));
  return (
    JSON.stringify(
      {
        ...data,
        awaitingAnalysis: release.pending.map((row) => ({
          ...row,
          decision: 'pending',
          analysisRevision: 0,
          decisionRevision: 0,
        })),
      },
      null,
      2,
    ) + '\n'
  );
}
export async function exportUpstreamRelease(db: PrismaClient, ownerId: string, releaseId: string) {
  return db.$transaction(async (tx) => {
    await lockUpdatesOwner(tx, ownerId);
    return exportUpstreamSnapshot(tx, releaseId, new Date());
  });
}

// Internal persistence primitive for the future crypto integration. No HTTP
// caller can invoke it. The caller must lock owner+release, verify the exact
// registered keys and immutable OpenPGP container and redeem the
// UPSTREAM_IMPORT proof in this SAME transaction before calling this.
async function persistValidatedAnalysis(
  tx: Store,
  ownerId: string,
  requestId: string,
  verifiedJson: Uint8Array,
  verifiedChecksum: string,
  currentBillokSha: string,
  schemaVersion: 1 | 2,
  now = new Date(),
) {
  const request = await tx.upstreamAnalysisRequest.findUnique({ where: { id: requestId }, include: { release: true } });
  if (
    !request ||
    request.ownerId !== ownerId ||
    request.analysisSchemaVersion !== schemaVersion ||
    request.consumedAt ||
    request.release.revision !== request.releaseRevision
  )
    throw new AppError('CONFLICT');
  const state = await tx.upstreamCollectorState.findUnique({ where: { id: 1 } });
  if (!state || state.billokSha !== currentBillokSha) throw new AppError('CONFLICT');
  const analysis = await validateStoredAnalysisRequest(
    tx,
    request,
    schemaVersion,
    verifiedJson,
    verifiedChecksum,
    currentBillokSha,
    now,
  );
  const rows = await tx.upstreamDiscovery.findMany({
    where: { releaseId: request.releaseId, sha: { in: request.upstreamShas } },
  });
  if (rows.length !== request.upstreamShas.length) throw new AppError('CONFLICT');
  const bySha = new Map(rows.map((row) => [row.sha, row]));
  for (const item of analysis.items) {
    const id = decisionCardId(request.releaseId, item.upstreamShas);
    if (
      item.upstreamShas.some((sha) => {
        const row = bySha.get(sha);
        return !row || (row.cardId !== null && row.cardId !== id);
      })
    )
      throw new AppError('CONFLICT');
    const card = await tx.upstreamCard.findUnique({
      where: { id },
      include: { discoveries: { select: { sha: true } }, analyses: { orderBy: { revision: 'desc' }, take: 1 } },
    });
    if (
      card &&
      (!card.analyses[0] ||
        ![1, 2].includes(card.analyses[0].analysisSchemaVersion) ||
        (schemaVersion === 1 && card.analyses[0].analysisSchemaVersion !== 1) ||
        card.releaseId !== request.releaseId ||
        card.discoveries.length !== item.upstreamShas.length ||
        card.discoveries.some((row) => !item.upstreamShas.includes(row.sha)))
    )
      throw new AppError('CONFLICT');
    const revision = (card?.analysisRevision ?? 0) + 1;
    if (card) {
      await tx.upstreamCard.update({ where: { id }, data: { analysisRevision: revision } });
    } else {
      await tx.upstreamCard.create({
        data: { id, releaseId: request.releaseId, analysisRevision: revision, decision: { create: {} } },
      });
      const assigned = await tx.upstreamDiscovery.updateMany({
        where: { releaseId: request.releaseId, sha: { in: item.upstreamShas }, cardId: null },
        data: { cardId: id },
      });
      if (assigned.count !== item.upstreamShas.length) throw new AppError('CONFLICT');
    }
    await tx.upstreamAnalysisRevision.create({
      data: {
        cardId: id,
        revision,
        requestId,
        billokSha: analysis.billokSha,
        fileHash: analysis.sha256,
        titleRu: item.titleRu,
        descriptionRu: item.descriptionRu,
        billokStateRu: item.billokStateRu,
        evidenceRu: item.evidenceRu,
        benefitRu: item.benefitRu,
        risksRu: item.risksRu,
        componentsRu: item.componentsRu,
        migrationRu: item.migrationRu,
        recommendation: item.recommendation,
        recommendationReasonRu: item.recommendationReasonRu,
        analysisSchemaVersion: schemaVersion,
        ...('componentsV2' in item ? { changeTypes: item.changeTypes, componentsV2: item.componentsV2 } : {}),
      },
    });
  }
  const consumed = await tx.upstreamAnalysisRequest.updateMany({
    where: { id: requestId, ownerId, consumedAt: null, expiresAt: { gt: now } },
    data: { consumedAt: now, importedHash: analysis.sha256 },
  });
  if (consumed.count !== 1) throw new AppError('CONFLICT');
  const release = await tx.upstreamRelease.updateMany({
    where: { id: request.releaseId, revision: request.releaseRevision },
    data: { revision: { increment: 1 } },
  });
  if (release.count !== 1) throw new AppError('CONFLICT');
  return { requestId, fileHash: analysis.sha256, count: analysis.items.length };
}

// No route calls this until the key registry/verification worker is
// implemented. The future caller must obtain and recheck verification from
// that trusted service, never from request JSON. Even then a separate exact
// Passkey proof is mandatory and consumed in the same transaction.
export type VerifiedAnalysisCommit = {
  ownerId: string;
  sessionHash: string;
  account: AccountSessionAuthority;
  approvalToken: string;
  binding: VerifiedImportBinding;
  verifiedJson: Uint8Array;
  verifiedChecksum: string;
  currentBillokSha: string;
};
export async function commitVerifiedUpstreamAnalysisInTransaction(tx: Store, input: VerifiedAnalysisCommit) {
  // Caller holds the owner and release lock, and rechecks the registry
  // and the cryptographic result within this SAME transaction.
  const binding = input.binding;
  const request = await tx.upstreamAnalysisRequest.findUnique({ where: { id: binding.requestId } });
  if (
    !request ||
    request.ownerId !== input.ownerId ||
    request.consumedAt ||
    request.releaseId !== binding.releaseId ||
    request.releaseRevision !== binding.releaseRevision ||
    request.billokSha !== binding.billokSha ||
    request.analysisSchemaVersion !== binding.envelopeVersion ||
    input.currentBillokSha !== binding.billokSha ||
    createHash('sha256').update(input.verifiedJson).digest('hex') !== binding.fileHash ||
    input.verifiedChecksum !== binding.fileHash
  )
    throw new AppError('CONFLICT');
  await redeemUpstreamImportApproval(tx, {
    ownerId: input.ownerId,
    sessionHash: input.sessionHash,
    account: input.account,
    token: input.approvalToken,
    binding,
  });
  const result = await persistValidatedAnalysis(
    tx,
    input.ownerId,
    binding.requestId,
    input.verifiedJson,
    input.verifiedChecksum,
    input.currentBillokSha,
    binding.envelopeVersion,
  );
  await tx.securityEvent.create({
    data: {
      actorId: input.ownerId,
      action: 'admin.upstream.import',
      outcome: 'ALLOWED',
      targetFingerprint: binding.fileHash,
    },
  });
  return result;
}

export async function commitVerifiedUpstreamAnalysis(db: PrismaClient, input: VerifiedAnalysisCommit) {
  return db.$transaction(
    async (tx) => {
      await lockUpstreamSessionActor(tx, input);
      await lockUpdatesOwner(tx, input.ownerId);
      return commitVerifiedUpstreamAnalysisInTransaction(tx, input);
    },
    { timeout: 30000 },
  );
}

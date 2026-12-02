import type { Prisma, PrismaClient, UpstreamImplementationEvent } from '@/generated/prisma/client';
import { getBuildInfo, getDeploymentReceipt } from './build-info';
import installedManifest from './billok-upstream-implementation.json';
import { lockUpdates, storedAnalysis } from './upstream-storage';
import {
  authorizedImplementationScope,
  implementationDeclarationHash,
  parseImplementationDeclaration,
  type ImplementationSnapshot,
  type ImplementationObservation,
} from './upstream-implementation-contract';
import {
  implementationEvidenceHashV2,
  implementationLinkIdV2,
  projectImplementationV2,
  type DecisionSnapshotV2,
} from './upstream-v2-export-contract';
import { approvedScopeV2Schema, scopeHashV2, type ApprovedScopeV2 } from './upstream-v2-contract';
import { z } from 'zod';

type Store = Prisma.TransactionClient;
type Event = DecisionSnapshotV2['items'][number]['links'][number]['events'][number];
type EventData = Omit<Event, 'revision' | 'observedAt'>;
type ObservationPR = ImplementationObservation['pullRequests'][number];
type Build = ReturnType<typeof getBuildInfo>;
type Local = { build: Build; receipt: ReturnType<typeof getDeploymentReceipt>; manifest: unknown };
const sha = z.string().regex(/^[a-f0-9]{40}$/u);
const version = z
  .string()
  .max(32)
  .regex(/^[1-9]\d*\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u);
const manifestSchema = z.strictObject({
  schemaVersion: z.literal(1),
  documentType: z.literal('billok-upstream-pr-implementation'),
  repository: z.literal('kurt525/billok'),
  taskId: z
    .string()
    .max(40)
    .regex(/^TASK-BILLOK-\d{3,}$/u),
  pullRequest: z.number().int().positive(),
  declarations: z.array(z.unknown()).min(1).max(1000),
});
function check(ok: unknown, code: string): asserts ok {
  if (!ok) throw new Error(code);
}
function localEvidence(): Local {
  const build = getBuildInfo();
  return { build, receipt: getDeploymentReceipt(build), manifest: installedManifest };
}
// Only the current locally confirmed build may establish a NEW deployed event.
// GitHub supplies neither the installed manifest nor the receipt.
export function confirmedImplementation(
  row: ImplementationObservation,
  pr: ObservationPR,
  snapshotSha: string,
  local: Local,
  observedAt: Date,
) {
  const { build, receipt } = local;
  const deployedAt = receipt?.deployedAt;
  if (
    !deployedAt ||
    !receipt ||
    !/^[a-f0-9]{64}$/u.test(receipt.receiptHash) ||
    !sha.safeParse(build.commitSha).success ||
    !version.safeParse(build.version).success ||
    !build.release ||
    snapshotSha !== build.commitSha ||
    pr.status !== 'pr_merged' ||
    pr.mergedSha !== build.commitSha ||
    pr.mainCi?.headSha !== build.commitSha ||
    build.release.taskId !== row.declaration.taskId ||
    build.release.pullRequest !== pr.number ||
    !Number.isFinite(Date.parse(deployedAt)) ||
    new Date(deployedAt).toISOString() !== deployedAt ||
    Date.parse(deployedAt) > observedAt.getTime()
  )
    return null;
  try {
    const m = manifestSchema.parse(local.manifest);
    if (m.taskId !== build.release.taskId || m.pullRequest !== pr.number) return null;
    const hashes = m.declarations.map((d) => {
      const parsed = parseImplementationDeclaration(d);
      check(parsed.taskId === m.taskId, 'IMPLEMENTATION_MANIFEST_TASK');
      return implementationDeclarationHash(parsed);
    });
    if (
      new Set(hashes).size !== hashes.length ||
      !hashes.includes(pr.declarationHash) ||
      pr.declarationHash !== implementationDeclarationHash(row.declaration)
    )
      return null;
    return {
      deployedSha: build.commitSha,
      deployedVersion: build.version,
      deployedAt,
      deploymentReceiptHash: receipt.receiptHash,
    };
  } catch {
    return null;
  }
}

function eventData(
  row: ImplementationObservation,
  pr: ObservationPR | null,
  deployment: ReturnType<typeof confirmedImplementation>,
): EventData {
  const evidence = {
    declarationHash: implementationDeclarationHash(row.declaration),
    mainCi: pr?.mainCi ?? null,
    deploymentReceiptHash: deployment?.deploymentReceiptHash ?? null,
  };
  return {
    state: deployment ? 'deployed' : pr ? 'in_progress' : 'task_created',
    pullRequest: pr?.number ?? null,
    observedStatus: pr?.status ?? row.issueStatus,
    prHeadSha: pr?.headSha ?? null,
    mergedSha: pr?.mergedSha ?? null,
    deployedSha: deployment?.deployedSha ?? null,
    deployedVersion: deployment?.deployedVersion ?? null,
    deployedAt: deployment?.deployedAt ?? null,
    evidence,
    evidenceHash: implementationEvidenceHashV2(evidence),
  };
}
function equalEvent(old: UpstreamImplementationEvent, next: EventData) {
  return (
    old.state === next.state &&
    old.pullRequest === next.pullRequest &&
    old.observedStatus === next.observedStatus &&
    old.prHeadSha === next.prHeadSha &&
    old.mergedSha === next.mergedSha &&
    old.deployedSha === next.deployedSha &&
    old.deployedVersion === next.deployedVersion &&
    (old.deployedAt?.toISOString() ?? null) === next.deployedAt &&
    old.evidenceHash === next.evidenceHash
  );
}

// Only append semantic changes. A later rollback or missing receipt cannot
// erase (or append a false retraction of) a historically confirmed deployment.
async function appendEvent(tx: Store, linkId: string, next: EventData, observedAt: Date) {
  const latest = await tx.upstreamImplementationEvent.findFirst({
    where: { linkId, pullRequest: next.pullRequest },
    orderBy: { revision: 'desc' },
  });
  if (latest && equalEvent(latest, next)) return false;
  if (
    latest?.state === 'deployed' &&
    next.state === 'in_progress' &&
    latest.observedStatus === next.observedStatus &&
    latest.prHeadSha === next.prHeadSha &&
    latest.mergedSha === next.mergedSha
  )
    return false;
  const last = await tx.upstreamImplementationEvent.findFirst({ where: { linkId }, orderBy: { revision: 'desc' } });
  check(!last || (last.revision < 1000 && last.observedAt <= observedAt), 'IMPLEMENTATION_EVENT_ORDER');
  await tx.upstreamImplementationEvent.create({
    data: {
      linkId,
      revision: (last?.revision ?? 0) + 1,
      ...next,
      deployedAt: next.deployedAt === null ? null : new Date(next.deployedAt),
      observedAt,
    },
  });
  return true;
}
async function resolveLink(tx: Store, row: ImplementationObservation, observedAt: Date) {
  const d = row.declaration;
  const card = await tx.upstreamCard.findUnique({
    where: { id: d.cardId },
    include: {
      discoveries: { orderBy: { sha: 'asc' } },
      decision: true,
      implementationLinks: {
        where: { issueNumber: d.issueNumber, taskId: d.taskId },
        include: { events: { orderBy: { revision: 'asc' }, take: 1 } },
        take: 1001,
      },
    },
  });
  if (!card || card.releaseId !== d.releaseId || !card.decision) return null;
  const shas = card.discoveries.map((x) => x.sha);
  check(JSON.stringify(shas) === JSON.stringify(d.upstreamShas), 'IMPLEMENTATION_CARD_SHA');
  const hash = implementationDeclarationHash(d);
  check(card.implementationLinks.length <= 1000, 'IMPLEMENTATION_LINK_LIMIT');
  const existing = card.implementationLinks.filter((l) => {
    const evidence = l.events[0]?.evidence as { declarationHash?: unknown } | undefined;
    return evidence?.declarationHash === hash;
  });
  check(existing.length <= 1, 'IMPLEMENTATION_AMBIGUOUS_LINK');
  if (existing[0]) {
    const currentScope = approvedScopeV2Schema.nullable().parse(card.decision.approvedScope);
    const linkedScope = approvedScopeV2Schema.parse(existing[0].scope);
    const active =
      (card.decision.value === 'accepted' || card.decision.value === 'accepted_partial') &&
      currentScope !== null &&
      linkedScope.units.every((u) =>
        currentScope.units.some((v) => v.unitId === u.unitId && v.definitionHash === u.definitionHash),
      );
    return { link: existing[0], created: false, releaseId: card.releaseId, active };
  }
  // No NEW authorization from an earlier withdrawn decision. A still-current
  // explicit grant may refer to a historical analysis revision.
  const decision = card.decision;
  if (decision.value !== 'accepted' && decision.value !== 'accepted_partial') return null;
  if (decision.approvedScope === null) return null;
  const scope = approvedScopeV2Schema.parse(decision.approvedScope);
  const event = await tx.upstreamDecisionEvent.findUnique({
    where: { cardId_revision: { cardId: card.id, revision: decision.revision } },
  });
  check(
    event &&
      event.value === decision.value &&
      event.comment === decision.comment &&
      event.analysisRevision === scope.analysisRevision &&
      scopeHashV2(approvedScopeV2Schema.nullable().parse(event.approvedScope)) === scopeHashV2(scope),
    'IMPLEMENTATION_APPROVAL_HISTORY',
  );
  const analysis = await tx.upstreamAnalysisRevision.findUnique({
    where: { cardId_revision: { cardId: card.id, revision: scope.analysisRevision } },
  });
  check(analysis?.analysisSchemaVersion === 2, 'IMPLEMENTATION_APPROVAL_ANALYSIS');
  const parsed = storedAnalysis(analysis, shas);
  check(parsed.schemaVersion === 2, 'IMPLEMENTATION_APPROVAL_ANALYSIS');
  let selected: ApprovedScopeV2;
  try {
    selected = authorizedImplementationScope(d, parsed.analysis, scope.analysisRevision, decision.value, scope);
  } catch {
    // Candidate only; a declaration is never owner consent.
    return null;
  }
  const scopeHash = scopeHashV2(selected)!;
  const id = implementationLinkIdV2(card.id, d.issueNumber, d.taskId, scopeHash);
  check(!(await tx.upstreamImplementationLink.findUnique({ where: { id } })), 'IMPLEMENTATION_LINK_CONFLICT');
  check(event.changedAt <= observedAt, 'IMPLEMENTATION_APPROVAL_TIME');
  const link = await tx.upstreamImplementationLink.create({
    data: {
      id,
      cardId: card.id,
      taskId: d.taskId,
      issueNumber: d.issueNumber,
      analysisRevision: scope.analysisRevision,
      decisionRevision: event.revision,
      scope: selected,
      scopeHash,
      createdAt: observedAt,
    },
  });
  return { link, created: true, releaseId: card.releaseId, active: true };
}
export async function refreshImplementationProjection(tx: Store, cardId: string) {
  const card = await tx.upstreamCard.findUniqueOrThrow({
    where: { id: cardId },
    include: {
      decision: { include: { history: { orderBy: { revision: 'asc' }, take: 1001 } } },
      implementationLinks: { include: { events: { orderBy: { revision: 'asc' }, take: 1001 } }, take: 1001 },
    },
  });
  // Preserve legacy data for cards without structured evidence. V2 export
  // derives its independent projection and never treats legacy fields as proof.
  if (!card.implementationLinks.length) return false;
  check(
    card.decision && card.decision.history.length <= 1000 && card.implementationLinks.length <= 1000,
    'IMPLEMENTATION_PROJECTION_LIMIT',
  );
  const links = card.implementationLinks.map((l) => {
    check(l.events.length > 0 && l.events.length <= 1000, 'IMPLEMENTATION_EVENT_LIMIT');
    return {
      ...l,
      scope: approvedScopeV2Schema.parse(l.scope),
      createdAt: l.createdAt.toISOString(),
      events: l.events.map((e) => ({
        ...e,
        deployedAt: e.deployedAt?.toISOString() ?? null,
        observedAt: e.observedAt.toISOString(),
        evidence: e.evidence as Event['evidence'],
        observedStatus: e.observedStatus as Event['observedStatus'],
      })),
    };
  });
  const projection = projectImplementationV2({
    approvedScope: approvedScopeV2Schema.nullable().parse(card.decision.approvedScope),
    decisionHistory: card.decision.history.map((h) => ({
      ...h,
      changedAt: h.changedAt.toISOString(),
      approvedScope: approvedScopeV2Schema.nullable().parse(h.approvedScope),
      previousScope: approvedScopeV2Schema.nullable().parse(h.previousScope),
    })),
    links,
  });
  const next = { ...projection, linkedTask: projection.linkedTask === '-' ? null : projection.linkedTask };
  if (
    card.implementationState === next.implementationState &&
    card.linkedTask === next.linkedTask &&
    card.linkedPullRequest === next.linkedPullRequest &&
    card.adoptedSha === next.adoptedSha
  )
    return false;
  await tx.upstreamCard.update({ where: { id: cardId }, data: next });
  return true;
}

// Internal only, called with a validated snapshot from the fixed trusted
// read-only file. The optional local reader exists for isolated QA.
export async function applyImplementationSnapshot(
  db: PrismaClient,
  snapshot: ImplementationSnapshot,
  readLocal = localEvidence,
) {
  return db.$transaction(
    async (tx) => {
      await lockUpdates(tx);
      const previous = await tx.upstreamImplementationSyncState.findUnique({ where: { id: 1 } });
      const checkedAt = new Date(snapshot.checkedAt);
      check(!previous || checkedAt >= previous.checkedAt, 'IMPLEMENTATION_SNAPSHOT_ROLLBACK');
      check(
        !previous ||
          checkedAt.getTime() !== previous.checkedAt.getTime() ||
          snapshot.snapshotHash === previous.snapshotHash,
        'IMPLEMENTATION_SNAPSHOT_CONFLICT',
      );
      const local = readLocal();
      const observedAt = new Date();
      check(checkedAt.getTime() <= observedAt.getTime() + 60000, 'IMPLEMENTATION_FUTURE');
      const changed = new Map<string, string>();
      let candidates = 0;
      for (const row of snapshot.observations) {
        const match = await resolveLink(tx, row, observedAt);
        if (!match) {
          candidates++;
          continue;
        }
        const { link, releaseId, created, active } = match;
        let modified = await appendEvent(tx, link.id, eventData(row, null, null), observedAt);
        for (const pr of row.pullRequests) {
          const deployment = active ? confirmedImplementation(row, pr, snapshot.billokSha, local, observedAt) : null;
          if (await appendEvent(tx, link.id, eventData(row, pr, deployment), observedAt)) modified = true;
        }
        if (created || modified) changed.set(link.cardId, releaseId);
      }
      for (const cardId of changed.keys()) await refreshImplementationProjection(tx, cardId);
      for (const releaseId of new Set(changed.values()))
        await tx.upstreamRelease.update({ where: { id: releaseId }, data: { revision: { increment: 1 } } });
      if (!previous || checkedAt > previous.checkedAt) {
        const state = { checkedAt, snapshotHash: snapshot.snapshotHash, billokSha: snapshot.billokSha };
        await tx.upstreamImplementationSyncState.upsert({
          where: { id: 1 },
          create: { id: 1, ...state },
          update: state,
        });
      }
      return { changedCards: changed.size, candidates };
    },
    { timeout: 30000 },
  );
}

import { Prisma } from '@/generated/prisma/client';
import { AppError } from './app-error';
import { getBuildInfo } from './build-info';
import { storedAnalysis } from './upstream-storage';
import {
  approvedScopeV2Schema,
  scopeHashV2,
  unitDefinitionHashV2,
  validateApprovedScopeV2,
  type ComponentV2,
  type ApprovedScopeV2,
} from './upstream-v2-contract';
import { projectImplementationV2 } from './upstream-v2-export-contract';
import type { DecisionSnapshotV2 } from './upstream-v2-export-contract';
import {
  readImplementationSnapshot,
  implementationDeclarationHash,
  type ImplementationSnapshot,
} from './upstream-implementation-contract';
import { snapshotUid } from './upstream-snapshot-status';

type Store = Prisma.TransactionClient;
type SnapshotCard = DecisionSnapshotV2['items'][number];
type ComponentView = ReturnType<typeof componentView>;
type LinkView = SnapshotCard['links'][number] & { components: ComponentView[] };

async function scopeReader(tx: Store, cardId: string, shas: string[], scopes: (ApprovedScopeV2 | null)[]) {
  const revisions = [...new Set(scopes.flatMap((scope) => (scope ? [scope.analysisRevision] : [])))];
  const rows = revisions.length
    ? await tx.upstreamAnalysisRevision.findMany({
        where: { cardId, revision: { in: revisions } },
      })
    : [];
  const byRevision = new Map(rows.map((row) => [row.revision, storedAnalysis(row, shas)]));
  return (scope: ApprovedScopeV2 | null) => {
    if (!scope) return [];
    const a = byRevision.get(scope.analysisRevision);
    if (!a || a.schemaVersion !== 2) throw new AppError('CONFLICT');
    const components = a.analysis.componentsV2
      .filter(
        (u) =>
          u.proposedAction === 'adopt' &&
          scope.units.some((v) => v.unitId === u.unitId && v.definitionHash === unitDefinitionHashV2(u)),
      )
      .map(componentView);
    if (components.length !== scope.units.length) throw new AppError('CONFLICT');
    return components;
  };
}

export async function readDecisionHistoryView(tx: Store, cardId: string, before?: number) {
  const history = await tx.upstreamDecisionEvent.findMany({
    where: { cardId, ...(before === undefined ? {} : { revision: { lt: before } }) },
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
      previousScope: true,
      approvedScope: true,
    },
  });
  const items = history.slice(0, 50);
  const scopes = items.map((h) => ({
    previousScope: approvedScopeV2Schema.nullable().parse(h.previousScope),
    approvedScope: approvedScopeV2Schema.nullable().parse(h.approvedScope),
  }));
  const shas = (
    await tx.upstreamDiscovery.findMany({ where: { cardId }, orderBy: { sha: 'asc' }, select: { sha: true } })
  ).map((d) => d.sha);
  const resolve = await scopeReader(
    tx,
    cardId,
    shas,
    scopes.flatMap((v) => [v.previousScope, v.approvedScope]),
  );
  return {
    items: items.map((h, i) => ({
      ...h,
      ...scopes[i]!,
      previousComponents: resolve(scopes[i]!.previousScope),
      approvedComponents: resolve(scopes[i]!.approvedScope),
    })),
    next: history.length > 50 ? (items.at(-1)?.revision ?? null) : null,
  };
}

// Owner-only view, called under the shared lock. Neither reading nor rendering
// may authorize a declaration, vote, or deployment.
export async function readReleaseView(tx: Store, releaseId: string) {
  const release = await tx.upstreamRelease.findUnique({
    where: { id: releaseId },
    include: {
      discoveries: { where: { cardId: null }, orderBy: { sha: 'asc' }, take: 1001 },
      cards: {
        orderBy: { id: 'asc' },
        take: 1001,
        include: {
          discoveries: { orderBy: { sha: 'asc' }, take: 1001 },
          analyses: { orderBy: { revision: 'desc' }, take: 2 },
          decision: { include: { history: { orderBy: { revision: 'desc' }, take: 1 } } },
          implementationLinks: {
            orderBy: { id: 'asc' },
            take: 1001,
            include: { events: { orderBy: { revision: 'asc' }, take: 1001 } },
          },
        },
      },
    },
  });
  if (!release) throw new AppError('NOT_FOUND');
  if (release.cards.length > 1000 || release.discoveries.length > 1000) throw new AppError('CONFLICT');
  const cards = await Promise.all(
    release.cards.map(async (row) => {
      const current = row.analyses[0],
        decision = row.decision;
      if (
        !current ||
        !decision ||
        current.revision !== row.analysisRevision ||
        row.discoveries.length > 1000 ||
        row.implementationLinks.length > 1000
      )
        throw new AppError('CONFLICT');
      const shas = row.discoveries.map((d) => d.sha);
      const parsed = storedAnalysis(current, shas);
      const previous = row.analyses[1] ? storedAnalysis(row.analyses[1], shas).analysis.recommendation : null;
      const scope = approvedScopeV2Schema.nullable().parse(decision.approvedScope);
      const latestDecision = decision.history[0];
      if (
        (latestDecision?.revision ?? 0) !== decision.revision ||
        (scope &&
          (!latestDecision ||
            latestDecision.value !== decision.value ||
            latestDecision.comment !== decision.comment ||
            scopeHashV2(approvedScopeV2Schema.nullable().parse(latestDecision.approvedScope)) !== scopeHashV2(scope)))
      )
        throw new AppError('CONFLICT');
      // Keep approval bound to the historical component definitions, even when
      // the current analysis changes their target or wording.
      const historicalEvent = scope
        ? latestDecision
        : await tx.upstreamDecisionEvent.findFirst({
            where: { cardId: row.id, approvedScope: { not: Prisma.DbNull } },
            orderBy: { revision: 'desc' },
          });
      const historicalScope = scope ?? approvedScopeV2Schema.nullable().parse(historicalEvent?.approvedScope ?? null);
      let approvedComponents: ReturnType<typeof componentView>[] = [];
      if (historicalScope) {
        const historical = await tx.upstreamAnalysisRevision.findUnique({
          where: { cardId_revision: { cardId: row.id, revision: historicalScope.analysisRevision } },
        });
        if (!historical) throw new AppError('CONFLICT');
        const a = storedAnalysis(historical, shas);
        if (a.schemaVersion !== 2 || !historicalEvent) throw new AppError('CONFLICT');
        validateApprovedScopeV2(historicalEvent.value, historicalScope, a.analysis, historical.revision);
        approvedComponents = a.analysis.componentsV2
          .filter((u) =>
            historicalScope.units.some((v) => v.unitId === u.unitId && v.definitionHash === unitDefinitionHashV2(u)),
          )
          .map(componentView);
      }
      const linkScopes = row.implementationLinks.map((l) => approvedScopeV2Schema.parse(l.scope));
      const resolveLinkScope = await scopeReader(tx, row.id, shas, linkScopes);
      const links: LinkView[] = row.implementationLinks.map((l, i) => {
        if (!l.events.length || l.events.length > 1000) throw new AppError('CONFLICT');
        return {
          id: l.id,
          analysisRevision: l.analysisRevision,
          decisionRevision: l.decisionRevision,
          taskId: l.taskId,
          issueNumber: l.issueNumber,
          scope: linkScopes[i]!,
          components: resolveLinkScope(linkScopes[i]!),
          scopeHash: l.scopeHash,
          createdAt: l.createdAt.toISOString(),
          events: l.events.map((e) => ({
            revision: e.revision,
            state: e.state,
            pullRequest: e.pullRequest,
            observedStatus: e.observedStatus as SnapshotCard['links'][number]['events'][number]['observedStatus'],
            prHeadSha: e.prHeadSha,
            mergedSha: e.mergedSha,
            deployedSha: e.deployedSha,
            deployedVersion: e.deployedVersion,
            deployedAt: e.deployedAt?.toISOString() ?? null,
            observedAt: e.observedAt.toISOString(),
            evidence: e.evidence as SnapshotCard['links'][number]['events'][number]['evidence'],
            evidenceHash: e.evidenceHash,
          })),
        };
      });
      // For V2, only structured evidence is authoritative; legacy summary fields
      // are not proof. For V1 retain the existing view without inventing scope.
      const projection =
        parsed.schemaVersion === 2
          ? projectImplementationV2({
              approvedScope: scope,
              decisionHistory: historicalEvent
                ? [
                    {
                      revision: historicalEvent.revision,
                      previous: historicalEvent.previous,
                      value: historicalEvent.value,
                      previousComment: historicalEvent.previousComment,
                      comment: historicalEvent.comment,
                      analysisRevision: historicalEvent.analysisRevision,
                      changedAt: historicalEvent.changedAt.toISOString(),
                      previousScope: approvedScopeV2Schema.nullable().parse(historicalEvent.previousScope),
                      approvedScope: historicalScope,
                    },
                  ]
                : [],
              links,
            })
          : {
              implementationState: row.implementationState,
              linkedTask: row.linkedTask ?? '-',
              linkedPullRequest: row.linkedPullRequest,
              adoptedSha: row.adoptedSha,
            };
      return {
        id: row.id,
        ...parsed,
        analysisRevision: row.analysisRevision,
        billokSha: current.billokSha,
        previousRecommendation: previous,
        decisionAnalysisRevision: latestDecision?.analysisRevision ?? null,
        decision: { decision: decision.value, revision: decision.revision, comment: decision.comment, history: [] },
        approvedScope: scope,
        historicalScope,
        approvedComponents,
        components: parsed.schemaVersion === 2 ? parsed.analysis.componentsV2.map(componentView) : [],
        upstreamPullRequests: [
          ...new Set(row.discoveries.flatMap((d) => (d.upstreamPr === null ? [] : [d.upstreamPr]))),
        ].sort((a, b) => a - b),
        ...projection,
        links,
      };
    }),
  );
  const sync = await tx.upstreamImplementationSyncState.findUnique({ where: { id: 1 } });
  const build = getBuildInfo();
  // Candidates are a read-only view of the exact snapshot accepted by the
  // transaction cursor. Do not treat a newer, rejected or missing file as an
  // empty successful check. Historical links do not depend on file presence.
  let candidateStatus: 'not_configured' | 'unavailable' | 'confirmed' = 'not_configured';
  let observations: ImplementationSnapshot['observations'] = [];
  if (process.env.BILLOK_UPSTREAM_SNAPSHOT_UID !== undefined) {
    candidateStatus = 'unavailable';
    try {
      const current = await readImplementationSnapshot(snapshotUid(process.env.BILLOK_UPSTREAM_SNAPSHOT_UID));
      if (
        sync &&
        sync.snapshotHash === current.snapshotHash &&
        sync.billokSha === current.billokSha &&
        sync.checkedAt.getTime() === Date.parse(current.checkedAt)
      ) {
        candidateStatus = 'confirmed';
        const confirmed = new Set(cards.flatMap((c) => c.links.map((l) => l.events[0]!.evidence.declarationHash)));
        observations = current.observations.filter(
          (o) => o.declaration.releaseId === releaseId && !confirmed.has(implementationDeclarationHash(o.declaration)),
        );
      }
    } catch {
      /* The previous successful history remains authoritative. */
    }
  }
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
    cards: cards.map((c) => ({ ...c, candidates: observations.filter((o) => o.declaration.cardId === c.id) })),
    candidateStatus,
    unmatchedCandidates: observations.filter((o) => !cards.some((c) => c.id === o.declaration.cardId)),
    implementationCheckedAt: sync?.checkedAt ?? null,
    installedBuild: { commitSha: build.commitSha, version: build.version },
  };
}
function componentView(unit: ComponentV2) {
  return { ...unit, definitionHash: unitDefinitionHashV2(unit) };
}

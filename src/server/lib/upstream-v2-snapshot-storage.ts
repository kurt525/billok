import type { Prisma } from '@/generated/prisma/client';
import { AppError } from './app-error';
import { storedAnalysis } from './upstream-storage';
import { encodeDecisionSnapshotV2 } from './upstream-v2-export-contract';

type Store = Prisma.TransactionClient;

// Internal only. Called in the protected export transaction under
// lockUpdatesOwner; plaintext bytes are never exposed by a public route.
export async function exportUpstreamSnapshotV2(tx: Store, releaseId: string, now: Date) {
  const release = await tx.upstreamRelease.findUnique({
    where: { id: releaseId },
    include: {
      discoveries: { where: { cardId: null }, orderBy: { sha: 'asc' }, take: 1001 },
      cards: {
        orderBy: { id: 'asc' },
        take: 1001,
        include: {
          discoveries: { orderBy: { sha: 'asc' }, take: 1001 },
          analyses: { orderBy: { revision: 'asc' }, take: 1001 },
          decision: { include: { history: { orderBy: { revision: 'asc' }, take: 1001 } } },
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
  return encodeDecisionSnapshotV2({
    schemaVersion: 2,
    documentType: 'billok-upstream-decisions',
    releaseId,
    startDate: release.startDate,
    endDate: release.endDate,
    exportedAt: now.toISOString(),
    items: release.cards.map((row) => {
      const d = row.decision;
      if (!d) throw new AppError('CONFLICT');
      const upstreamShas = row.discoveries.map((v) => v.sha);
      const analyses = row.analyses.map((a) => {
        const parsed = storedAnalysis(a, upstreamShas);
        return {
          schemaVersion: parsed.schemaVersion,
          revision: a.revision,
          billokSha: a.billokSha,
          analysis: parsed.analysis,
        };
      });
      return {
        cardId: row.id,
        upstreamShas,
        upstreamPullRequests: [
          ...new Set(row.discoveries.flatMap((v) => (v.upstreamPr === null ? [] : [v.upstreamPr]))),
        ].sort((a, b) => a - b),
        analysisRevision: row.analysisRevision,
        analyses,
        decision: d.value,
        comment: d.comment,
        decisionRevision: d.revision,
        decisionChangedAt: d.history.at(-1)?.changedAt.toISOString() ?? '-',
        approvedScope: d.approvedScope,
        decisionHistory: d.history.map((h) => ({
          revision: h.revision,
          previous: h.previous,
          value: h.value,
          previousComment: h.previousComment,
          comment: h.comment,
          analysisRevision: h.analysisRevision,
          previousScope: h.previousScope,
          approvedScope: h.approvedScope,
          changedAt: h.changedAt.toISOString(),
        })),
        links: row.implementationLinks.map((l) => ({
          id: l.id,
          analysisRevision: l.analysisRevision,
          decisionRevision: l.decisionRevision,
          taskId: l.taskId,
          issueNumber: l.issueNumber,
          scope: l.scope,
          scopeHash: l.scopeHash,
          createdAt: l.createdAt.toISOString(),
          events: l.events.map((e) => ({
            revision: e.revision,
            state: e.state,
            pullRequest: e.pullRequest,
            observedStatus: e.observedStatus,
            prHeadSha: e.prHeadSha,
            mergedSha: e.mergedSha,
            deployedSha: e.deployedSha,
            deployedVersion: e.deployedVersion,
            deployedAt: e.deployedAt?.toISOString() ?? null,
            evidence: e.evidence,
            evidenceHash: e.evidenceHash,
            observedAt: e.observedAt.toISOString(),
          })),
        })),
      };
    }),
    awaitingAnalysis: release.discoveries.map((v) => ({
      sha: v.sha,
      upstreamSubject: v.upstreamSubject,
      upstreamPr: v.upstreamPr,
      late: v.late,
      decision: 'pending',
      analysisRevision: 0,
      decisionRevision: 0,
    })),
  });
}

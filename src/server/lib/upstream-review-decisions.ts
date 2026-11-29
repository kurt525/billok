import { createHash } from 'node:crypto';
import { isAnalysisReleaseId, type AnalysisCard } from './upstream-analysis-contract';

// Pure domain operations. The caller must enforce owner access and execute
// revision checks + history append in one durable transaction. No authorization
// is granted by a document, hash, status or value returned by these functions.
export const DECISIONS = ['pending', 'accepted', 'rejected', 'deferred'] as const;
export type Decision = (typeof DECISIONS)[number];
export const IMPLEMENTATION_STATES = ['not_started', 'task_created', 'in_progress', 'deployed'] as const;
export type ImplementationState = (typeof IMPLEMENTATION_STATES)[number];

export type DecisionEvent = Readonly<{
  revision: number;
  previous: Decision;
  decision: Decision;
  previousComment: string;
  comment: string;
  ownerId: string;
  analysisRevision: number;
  changedAt: string;
}>;
export type DecisionRecord = Readonly<{
  decision: Decision;
  comment: string;
  revision: number;
  history: readonly DecisionEvent[];
}>;
export function initialDecision(): DecisionRecord {
  return { decision: 'pending', comment: '-', revision: 0, history: [] };
}
export class DecisionError extends Error {
  constructor(public readonly code: 'CONFLICT' | 'INVALID' | 'LINKED_TASK') {
    super(code);
    this.name = 'DecisionError';
  }
}

function validComment(value: string) {
  return (
    typeof value === 'string' &&
    value.length <= 2000 &&
    [...value].every((c) => {
      const cp = c.codePointAt(0)!;
      return (
        (cp >= 32 || cp === 10) &&
        !(cp >= 0x7f && cp <= 0x9f) &&
        !(cp >= 0xd800 && cp <= 0xdfff) &&
        !(cp >= 0x202a && cp <= 0x202e) &&
        !(cp >= 0x2066 && cp <= 0x2069)
      );
    })
  );
}
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u;
const SHA = /^[a-f0-9]{40}$/u;

export function decisionCardId(releaseId: string, upstreamShas: readonly string[]) {
  // A group cannot be changed by importing new analysis under the same ID.
  if (
    !upstreamShas.length ||
    upstreamShas.some((s) => !SHA.test(s)) ||
    new Set(upstreamShas).size !== upstreamShas.length
  )
    throw new DecisionError('INVALID');
  if (!isAnalysisReleaseId(releaseId)) throw new DecisionError('INVALID');
  return createHash('sha256')
    .update(releaseId + ':' + [...upstreamShas].sort().join(','))
    .digest('hex');
}
export function changeDecision(
  current: DecisionRecord,
  input: Readonly<{
    expectedRevision: number;
    decision: Decision;
    comment: string;
    acknowledgeLinkedTask: boolean;
  }>,
  context: Readonly<{
    ownerId: string;
    analysisRevision: number;
    implementationState: ImplementationState;
    now: Date;
  }>,
): DecisionRecord {
  if (input.expectedRevision !== current.revision) throw new DecisionError('CONFLICT');
  if (
    !DECISIONS.includes(input.decision) ||
    !validComment(input.comment) ||
    !UUID.test(context.ownerId) ||
    !Number.isSafeInteger(context.analysisRevision) ||
    context.analysisRevision < 1 ||
    !IMPLEMENTATION_STATES.includes(context.implementationState) ||
    !Number.isSafeInteger(current.revision + 1) ||
    !Number.isFinite(context.now.getTime())
  )
    throw new DecisionError('INVALID');
  const comment = input.comment.trim() ? input.comment : '-';
  if (input.decision === current.decision && comment === current.comment) return current;
  if (
    input.decision !== current.decision &&
    context.implementationState !== 'not_started' &&
    input.acknowledgeLinkedTask !== true
  )
    throw new DecisionError('LINKED_TASK');
  const revision = current.revision + 1;
  const event: DecisionEvent = {
    revision,
    previous: current.decision,
    decision: input.decision,
    previousComment: current.comment,
    comment,
    ownerId: context.ownerId,
    analysisRevision: context.analysisRevision,
    changedAt: context.now.toISOString(),
  };
  return { revision, decision: input.decision, comment, history: [...current.history, event] };
}

export type ExportCard = Readonly<{
  analysis: AnalysisCard;
  analysisRevision: number;
  decision: DecisionRecord;
  upstreamPullRequests: readonly number[];
  implementationState: ImplementationState;
  linkedTask: string;
  linkedPullRequest: number | null;
  billokSha: string;
}>;

export function decisionTotals(cards: readonly Pick<ExportCard, 'decision'>[]) {
  const totals: Record<Decision, number> = { pending: 0, accepted: 0, rejected: 0, deferred: 0 };
  for (const card of cards) totals[card.decision.decision]++;
  return totals;
}

/** Export a snapshot, never a command or a source of authorization. Explicit
 * field mapping prevents accidental exposure of owner UUIDs or storage fields. */
export function exportDecisions(
  release: Readonly<{ releaseId: string; startDate: string; endDate: string }>,
  cards: readonly ExportCard[],
  now: Date,
) {
  const seen = new Set<string>();
  const items = cards.map((row) => {
    const analysis = row.analysis;
    const cardId = decisionCardId(release.releaseId, analysis.upstreamShas);
    for (const sha of analysis.upstreamShas) {
      if (seen.has(sha)) throw new DecisionError('INVALID');
      seen.add(sha);
    }
    return {
      cardId,
      upstreamShas: [...analysis.upstreamShas],
      upstreamPullRequests: [...row.upstreamPullRequests],
      billokSha: row.billokSha,
      analysisRevision: row.analysisRevision,
      titleRu: analysis.titleRu,
      descriptionRu: analysis.descriptionRu,
      billokStateRu: analysis.billokStateRu,
      evidenceRu: analysis.evidenceRu,
      benefitRu: analysis.benefitRu,
      risksRu: analysis.risksRu,
      componentsRu: analysis.componentsRu,
      migrationRu: analysis.migrationRu,
      recommendation: analysis.recommendation,
      recommendationReasonRu: analysis.recommendationReasonRu,
      decision: row.decision.decision,
      comment: row.decision.comment,
      decisionRevision: row.decision.revision,
      decisionChangedAt: row.decision.history.at(-1)?.changedAt ?? '-',
      implementationState: row.implementationState,
      linkedTask: row.linkedTask,
      linkedPullRequest: row.linkedPullRequest,
    };
  });
  return (
    JSON.stringify(
      {
        schemaVersion: 1,
        documentType: 'billok-upstream-decisions',
        releaseId: release.releaseId,
        startDate: release.startDate,
        endDate: release.endDate,
        exportedAt: now.toISOString(),
        items,
      },
      null,
      2,
    ) + '\n'
  );
}

import { decisionCardId } from '../src/server/lib/upstream-review-decisions';
import { unitIdV2, unitDefinitionHashV2, scopeHashV2, type ComponentV2 } from '../src/server/lib/upstream-v2-contract';
import {
  implementationLinkIdV2,
  implementationEvidenceHashV2,
  REQUIRED_BILLOK_CI_JOBS,
  type DecisionSnapshotV2,
} from '../src/server/lib/upstream-v2-export-contract';
export const sha = 'a'.repeat(40),
  build = 'b'.repeat(40),
  merged = 'c'.repeat(40),
  now = '2026-12-02T10:00:00Z';
export const unit: ComponentV2 = {
  unitId: unitIdV2([sha], 'dependency:x'),
  upstreamShas: [sha],
  componentKey: 'dependency:x',
  titleRu: 'Обновление',
  changeTypes: ['internal_update'],
  proposedAction: 'adopt',
  currentRu: 'Версия 1',
  targetRu: 'Версия 2',
  reasonRu: 'Совместимость',
  userImpactRu: 'Интерфейс прежний',
  evidenceRu: 'Diff',
};
export const extra: ComponentV2 = { ...unit, unitId: unitIdV2([sha], 'dependency:y'), componentKey: 'dependency:y' };
export const scopeFor = (analysisRevision: number, units: ComponentV2[]) => ({
  analysisRevision,
  units: units
    .map((u) => ({ unitId: u.unitId, definitionHash: unitDefinitionHashV2(u) }))
    .sort((a, b) => a.unitId.localeCompare(b.unitId)),
});
export function fixture(): DecisionSnapshotV2 {
  const cardId = decisionCardId('initial', [sha]),
    scope = scopeFor(2, [unit]),
    scopeHash = scopeHashV2(scope)!;
  const legacy = {
    upstreamShas: [sha],
    titleRu: 'Анализ',
    descriptionRu: 'Описание',
    billokStateRu: 'Состояние',
    evidenceRu: 'Проверка',
    benefitRu: '-',
    risksRu: '-',
    componentsRu: 'Зависимости',
    migrationRu: '-',
    recommendation: 'candidate' as const,
    recommendationReasonRu: 'Старый вердикт',
  };
  const a2 = {
    ...legacy,
    recommendation: 'recommend_adopt' as const,
    changeTypes: ['internal_update' as const],
    componentsV2: [unit, extra],
  };
  const evidence = {
    declarationHash: 'd'.repeat(64),
    mainCi: {
      runId: '1234',
      headSha: merged,
      jobs: REQUIRED_BILLOK_CI_JOBS.map((name) => ({ name, conclusion: 'success' as const })),
    },
    deploymentReceiptHash: 'e'.repeat(64),
  };
  return {
    schemaVersion: 2,
    documentType: 'billok-upstream-decisions',
    releaseId: 'initial',
    startDate: '-',
    endDate: '-',
    exportedAt: now,
    items: [
      {
        cardId,
        upstreamShas: [sha],
        upstreamPullRequests: [258],
        analysisRevision: 2,
        analyses: [
          { schemaVersion: 1, revision: 1, billokSha: build, analysis: legacy },
          { schemaVersion: 2, revision: 2, billokSha: build, analysis: a2 },
        ],
        decision: 'accepted_partial',
        comment: 'Частично',
        decisionRevision: 2,
        decisionChangedAt: now,
        approvedScope: scope,
        decisionHistory: [
          {
            revision: 1,
            previous: 'pending',
            value: 'rejected',
            previousComment: '-',
            comment: 'Отказ',
            analysisRevision: 1,
            previousScope: null,
            approvedScope: null,
            changedAt: now,
          },
          {
            revision: 2,
            previous: 'rejected',
            value: 'accepted_partial',
            previousComment: 'Отказ',
            comment: 'Частично',
            analysisRevision: 2,
            previousScope: null,
            approvedScope: scope,
            changedAt: now,
          },
        ],
        implementationState: 'deployed',
        linkedTask: 'TASK-BILLOK-019',
        linkedPullRequest: 56,
        adoptedSha: merged,
        links: [
          {
            id: implementationLinkIdV2(cardId, 55, 'TASK-BILLOK-019', scopeHash),
            analysisRevision: 2,
            decisionRevision: 2,
            taskId: 'TASK-BILLOK-019',
            issueNumber: 55,
            scope,
            scopeHash,
            createdAt: now,
            events: [
              {
                revision: 1,
                state: 'deployed',
                pullRequest: 56,
                observedStatus: 'pr_merged',
                prHeadSha: build,
                mergedSha: merged,
                deployedSha: merged,
                deployedVersion: '1.7.0',
                deployedAt: now,
                evidence,
                evidenceHash: implementationEvidenceHashV2(evidence),
                observedAt: now,
              },
            ],
          },
        ],
      },
    ],
    awaitingAnalysis: [],
  };
}
export const encodeSnapshotV2 = (v: unknown) => Buffer.from(JSON.stringify(v, null, 2) + '\n');

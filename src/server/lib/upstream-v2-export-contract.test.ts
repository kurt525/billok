import { describe, expect, it } from 'vitest';
import { decisionCardId } from './upstream-review-decisions';
import { unitIdV2, unitDefinitionHashV2, scopeHashV2, type ComponentV2 } from './upstream-v2-contract';
import {
  validateDecisionSnapshotV2,
  implementationLinkIdV2,
  implementationEvidenceHashV2,
  REQUIRED_BILLOK_CI_JOBS,
  type DecisionSnapshotV2,
} from './upstream-v2-export-contract';
const sha = 'a'.repeat(40),
  build = 'b'.repeat(40),
  merged = 'c'.repeat(40),
  now = '2026-12-02T10:00:00Z';
const unit: ComponentV2 = {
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
const omitted: ComponentV2 = {
  ...unit,
  unitId: unitIdV2([sha], 'dependency:y'),
  componentKey: 'dependency:y',
  proposedAction: 'skip',
};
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
function fixture(): DecisionSnapshotV2 {
  const cardId = decisionCardId('initial', [sha]),
    scope = { analysisRevision: 2, units: [{ unitId: unit.unitId, definitionHash: unitDefinitionHashV2(unit) }] };
  const scopeHash = scopeHashV2(scope)!;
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
        analysisRevision: 3,
        analyses: [
          { schemaVersion: 1, revision: 1, billokSha: build, analysis: legacy },
          {
            schemaVersion: 2,
            revision: 2,
            billokSha: build,
            analysis: {
              ...legacy,
              recommendation: 'adopt_partial',
              changeTypes: ['internal_update'],
              componentsV2: [unit, omitted],
            },
          },
          {
            schemaVersion: 2,
            revision: 3,
            billokSha: merged,
            analysis: {
              ...legacy,
              recommendation: 'adopt_partial',
              changeTypes: ['internal_update'],
              componentsV2: [{ ...unit, targetRu: 'Версия 3' }, omitted],
            },
          },
        ],
        decision: 'accepted_partial',
        comment: 'Принято частично',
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
            comment: 'Принято частично',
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
const encode = (value: unknown) => Buffer.from(JSON.stringify(value, null, 2) + '\n');
describe('Строгий экспорт V2', () => {
  it('сохраняет исторический V1, частичное согласие, точный SHA и прежний объём при новом анализе', () => {
    const data = fixture();
    expect(validateDecisionSnapshotV2(encode(data))).toEqual(data);
  });
  it('не допускает расширения согласия после нового анализа', () => {
    const data = fixture();
    data.items[0]!.approvedScope!.analysisRevision = 3;
    expect(() => validateDecisionSnapshotV2(encode(data))).toThrow();
  });
  it('не допускает отсутствующего исторического решения или подмены scope', () => {
    const data = fixture();
    data.items[0]!.links[0]!.decisionRevision = 1;
    expect(() => validateDecisionSnapshotV2(encode(data))).toThrow();
    const changed = fixture();
    changed.items[0]!.links[0]!.scope.units[0]!.definitionHash = 'f'.repeat(64);
    expect(() => validateDecisionSnapshotV2(encode(changed))).toThrow();
  });
  it('отклоняет неподтверждённое внедрение, неправильный SHA и неполный CI', () => {
    const a = fixture();
    a.items[0]!.links[0]!.events[0]!.evidence.mainCi = null;
    expect(() => validateDecisionSnapshotV2(encode(a))).toThrow();
    const b = fixture();
    b.items[0]!.links[0]!.events[0]!.deployedSha = sha;
    expect(() => validateDecisionSnapshotV2(encode(b))).toThrow();
    const c = fixture(),
      e = c.items[0]!.links[0]!.events[0]!;
    e.evidence.mainCi!.jobs[4] = e.evidence.mainCi!.jobs[0]!;
    e.evidenceHash = implementationEvidenceHashV2(e.evidence);
    expect(() => validateDecisionSnapshotV2(encode(c))).toThrow('EXPORT_V2_CI');
  });
  it('не экспортирует UUID/секретные поля, дубликаты ключей и чужие SHA', () => {
    const d = fixture();
    expect(() => validateDecisionSnapshotV2(encode({ ...d, ownerId: 'private' }))).toThrow();
    expect(() =>
      validateDecisionSnapshotV2(
        Buffer.from(encode(d).toString().replace('"schemaVersion": 2,', '"schemaVersion": 2,\n  "schemaVersion": 2,')),
      ),
    ).toThrow();
    d.items[0]!.adoptedSha = sha;
    expect(() => validateDecisionSnapshotV2(encode(d))).toThrow();
  });
  it('отклоняет несогласованный переход статуса и превышение глубины', () => {
    const d = fixture();
    d.items[0]!.links[0]!.events[0]!.observedStatus = 'pr_open';
    expect(() => validateDecisionSnapshotV2(encode(d))).toThrow();
    expect(() => validateDecisionSnapshotV2(Buffer.from('['.repeat(18) + ']'.repeat(18)))).toThrow();
  });
});

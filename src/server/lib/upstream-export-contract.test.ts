import { describe, expect, it } from 'vitest';
import { validateDecisionSnapshot } from './upstream-export-contract';
import { decisionCardId, exportDecisions, initialDecision, type ExportCard } from './upstream-review-decisions';
const sha = 'a'.repeat(40);
const now = new Date('2026-11-29T12:00:00Z');
const card: ExportCard = {
  analysis: {
    upstreamShas: [sha],
    titleRu: 'Изменение',
    descriptionRu: 'Описание',
    billokStateRu: 'Состояние',
    evidenceRu: '-',
    benefitRu: '-',
    risksRu: '-',
    componentsRu: '-',
    migrationRu: '-',
    recommendation: 'candidate',
    recommendationReasonRu: 'Проверка',
  },
  analysisRevision: 1,
  billokSha: 'b'.repeat(40),
  decision: initialDecision(),
  upstreamPullRequests: [4],
  implementationState: 'not_started',
  linkedTask: '-',
  linkedPullRequest: null,
};
const snapshot = () => ({
  ...JSON.parse(exportDecisions({ releaseId: 'initial', startDate: '-', endDate: '-' }, [card], now)),
  awaitingAnalysis: [],
});
const encode = (value: unknown) => Buffer.from(JSON.stringify(value, null, 2) + '\n');
describe('контракт снимка для подписывающей службы', () => {
  it('принимает только снимок текущего формата с корректным идентификатором группы', () => {
    expect(validateDecisionSnapshot(encode(snapshot())).items[0]?.cardId).toBe(decisionCardId('initial', [sha]));
  });
  it('экспортирует все пять рекомендаций и прежний голос информационной карточки', () => {
    const valid = snapshot();
    const recommendations = ['recommend_adopt', 'candidate', 'analyze', 'excluded', 'implemented'] as const;
    const items = recommendations.map((recommendation, i) => {
      const upstreamShas = [String(i + 1).repeat(40)];
      return {
        ...valid.items[0],
        upstreamShas,
        cardId: decisionCardId('initial', upstreamShas),
        recommendation,
        ...(i === 3
          ? {
              decision: 'accepted',
              decisionRevision: 1,
              comment: 'Прежнее решение',
              decisionChangedAt: now.toISOString(),
            }
          : {}),
      };
    });
    const parsed = validateDecisionSnapshot(encode({ ...valid, items }));
    expect(parsed.items).toMatchObject(items);
    expect(parsed.items[0]?.decision).toBe('pending');
    expect(parsed.items[3]?.decision).toBe('accepted');
    expect(() =>
      validateDecisionSnapshot(encode({ ...valid, items: [{ ...items[0], recommendation: 'auto_accept' }] })),
    ).toThrow();
  });
  it('отказывает при неизвестных полях, повторе ключа, подмене группы, ревизии или периода', () => {
    const valid = snapshot();
    expect(() => validateDecisionSnapshot(encode({ ...valid, command: 'test' }))).toThrow();
    expect(() =>
      validateDecisionSnapshot(
        Buffer.from(
          encode(valid).toString().replace('"schemaVersion": 1,', '"schemaVersion": 1,\n  "schemaVersion": 1,'),
        ),
      ),
    ).toThrow();
    for (const delta of [
      { cardId: '0'.repeat(64) },
      { decision: 'accepted' },
      { decisionRevision: 2 },
      { unknown: 'field' },
    ]) {
      expect(() => validateDecisionSnapshot(encode({ ...valid, items: [{ ...valid.items[0], ...delta }] }))).toThrow();
    }
    expect(() => validateDecisionSnapshot(encode({ ...valid, endDate: '2026-11-27' }))).toThrow();
    expect(() =>
      validateDecisionSnapshot(
        encode({
          ...valid,
          awaitingAnalysis: [
            {
              sha,
              upstreamSubject: 'QA',
              upstreamPr: null,
              late: false,
              decision: 'pending',
              analysisRevision: 0,
              decisionRevision: 0,
            },
          ],
        }),
      ),
    ).toThrow();
    expect(() =>
      validateDecisionSnapshot(Buffer.from('{"schemaVersion":1,"documentType":"billok-upstream-decisions"}')),
    ).toThrow();
  });
});

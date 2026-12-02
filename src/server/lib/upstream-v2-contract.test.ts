import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { decisionCardId } from './upstream-review-decisions';
import {
  unitIdV2,
  unitDefinitionHashV2,
  validateAnalysisV2,
  validateDecisionReviewV2,
  validateApprovedScopeV2,
  scopeHashV2,
  type ComponentV2,
  type AnalysisCardV2,
} from './upstream-v2-contract';
const sha = 'a'.repeat(40),
  otherSha = 'b'.repeat(40),
  build = 'c'.repeat(40);
const now = Date.UTC(2026, 11, 2);
const encode = (value: unknown) => Buffer.from(JSON.stringify(value));
const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const unit: ComponentV2 = {
  unitId: unitIdV2([sha], 'typescript'),
  upstreamShas: [sha],
  componentKey: 'typescript',
  titleRu: 'Обновление компилятора',
  changeTypes: ['internal_update'],
  proposedAction: 'adopt',
  currentRu: 'TypeScript 5.9.3',
  targetRu: 'TypeScript 6.0.3',
  reasonRu: 'Проверенная совместимость типов',
  userImpactRu: 'Новые функции отсутствуют',
  evidenceRu: 'Проверка типов на целевой версии',
};
const excluded: ComponentV2 = {
  ...unit,
  unitId: unitIdV2([sha], 'groups'),
  componentKey: 'groups',
  titleRu: 'Переработка групп',
  proposedAction: 'skip',
  targetRu: 'Не переносить',
  changeTypes: ['user_feature'],
};
const card: AnalysisCardV2 = {
  upstreamShas: [sha],
  titleRu: 'Выборочный перенос',
  descriptionRu: 'Обновление',
  billokStateRu: 'Фактические версии',
  evidenceRu: 'Проверенный diff',
  benefitRu: 'Совместимость',
  risksRu: '-',
  componentsRu: 'Компилятор и группы',
  migrationRu: '-',
  recommendation: 'adopt_partial',
  recommendationReasonRu: 'Перенести только компилятор',
  changeTypes: ['internal_update', 'user_feature'],
  componentsV2: [unit, excluded],
};
const id = decisionCardId('initial', [sha]);
const request = {
  schemaVersion: 2 as const,
  requestId: 'd'.repeat(32),
  releaseId: 'initial',
  billokSha: build,
  expiresAt: now + 1000,
  consumed: false,
  upstreamShas: [sha],
  existingCards: [{ cardId: id, upstreamShas: [sha] }],
};
const document = {
  schemaVersion: 2,
  documentType: 'billok-upstream-analysis',
  requestId: request.requestId,
  releaseId: request.releaseId,
  billokSha: build,
  items: [card],
};
function analysis(value: unknown = document, req = request) {
  const bytes = encode(value);
  return validateAnalysisV2(bytes, hash(bytes), req, build, now);
}
const scope = { analysisRevision: 2, units: [{ unitId: unit.unitId, definitionHash: unitDefinitionHashV2(unit) }] };
const reviewReq = {
  ...request,
  expectedCards: [
    {
      cardId: id,
      analysisRevision: 2,
      decisionRevision: 1,
      decision: 'rejected' as const,
      approvedScope: null,
      analysis: card,
    },
  ],
};
const review = {
  schemaVersion: 2,
  documentType: 'billok-upstream-decision-review',
  requestId: request.requestId,
  releaseId: request.releaseId,
  billokSha: build,
  items: [
    {
      cardId: id,
      upstreamShas: [sha],
      expectedAnalysisRevision: 2,
      expectedDecisionRevision: 1,
      previousDecision: 'rejected',
      previousScopeHash: null,
      newDecision: 'accepted_partial',
      proposedScope: scope,
      comment: 'Владелец одобрил обновление компилятора',
    },
  ],
};
function revision(value: unknown = review, req = reviewReq) {
  const bytes = encode(value);
  return validateDecisionReviewV2(bytes, hash(bytes), req, build, now);
}
describe('контракт V2', () => {
  it('принимает однозначный частичный вердикт с точным составом', () => {
    expect(analysis().items).toEqual([card]);
    const pretty = Buffer.from(JSON.stringify(document, null, 2) + '\n');
    expect(validateAnalysisV2(pretty, hash(pretty), request, build, now).items).toEqual([card]);
  });
  it.each(['candidate', 'analyze', 'recommend_adopt', 'implemented', 'excluded'])(
    'отклоняет несовместимый вердикт %s',
    (recommendation) => {
      expect(() => analysis({ ...document, items: [{ ...card, recommendation }] })).toThrow();
    },
  );
  it('проверяет полный набор исходных SHA, единицы и классификацию', () => {
    for (const invalid of [
      { ...card, upstreamShas: [sha, otherSha] },
      { ...card, componentsV2: [unit, unit] },
      { ...card, componentsV2: [{ ...unit, unitId: 'e'.repeat(64) }, excluded] },
      { ...card, changeTypes: ['internal_update'] },
      { ...card, componentsV2: [{ ...unit, currentRu: '-' }, excluded] },
    ])
      expect(() => analysis({ ...document, items: [invalid] })).toThrow();
    expect(() =>
      analysis(document, { ...request, existingCards: [{ cardId: 'f'.repeat(64), upstreamShas: [sha] }] }),
    ).toThrow();
  });
  it('не принимает чужой тип, версию, неизвестные поля, повтор ключа и превышение глубины', () => {
    const valid = encode(document);
    for (const raw of [
      valid.toString().replace('"schemaVersion":2', '"schemaVersion":2,"schemaVersion":2'),
      valid.toString().replace('"schemaVersion":2', '"schemaVersion":2.0'),
      valid.toString().replace('"schemaVersion"', '"\\u0073chemaVersion"'),
      valid.toString().replace('"schemaVersion":2', '"schemaVersion":1'),
      JSON.stringify({ ...document, decision: 'accepted' }),
      JSON.stringify(review),
      '['.repeat(10000) + ']'.repeat(10000),
      '\ufeff' + valid.toString(),
    ]) {
      const bytes = Buffer.from(raw);
      expect(() => validateAnalysisV2(bytes, hash(bytes), request, build, now)).toThrow();
    }
    expect(() => validateAnalysisV2(valid, '0'.repeat(64), request, build, now)).toThrow('UPSTREAM_V2_HASH');
    expect(() => analysis(document, { ...request, expiresAt: now })).toThrow();
    expect(() => analysis(document, { ...request, consumed: true })).toThrow();
  });
  it('связывает определение с целью, но не порядком множества SHA', () => {
    expect(unitIdV2([sha, otherSha], 'x')).toBe(unitIdV2([otherSha, sha], 'x'));
    expect(unitDefinitionHashV2({ ...unit, targetRu: 'TypeScript 7' })).not.toBe(unitDefinitionHashV2(unit));
    expect(scopeHashV2(scope)).toMatch(/^[a-f0-9]{64}$/u);
  });
  it('отклоняет расширение частичного согласия, устаревшие хеши и запрещенные компоненты', () => {
    expect(() => validateApprovedScopeV2('accepted_partial', scope, card, 2)).not.toThrow();
    expect(() => validateApprovedScopeV2('accepted', scope, card, 2)).toThrow();
    expect(() => validateApprovedScopeV2('rejected', scope, card, 2)).toThrow();
    expect(() => validateApprovedScopeV2('accepted_partial', scope, card, 3)).toThrow();
    expect(() =>
      validateApprovedScopeV2(
        'accepted_partial',
        scope,
        { ...card, componentsV2: [{ ...unit, targetRu: '7' }, excluded] },
        2,
      ),
    ).toThrow();
    expect(() =>
      validateApprovedScopeV2(
        'accepted_partial',
        { analysisRevision: 2, units: [{ unitId: excluded.unitId, definitionHash: unitDefinitionHashV2(excluded) }] },
        card,
        2,
      ),
    ).toThrow();
  });
  it('проверяет пакет пересмотра целиком и не меняет прежнее решение', () => {
    expect(revision().items[0]?.newDecision).toBe('accepted_partial');
    expect(reviewReq.expectedCards[0]?.decision).toBe('rejected');
    const item = review.items[0]!;
    for (const invalid of [
      { ...item, expectedDecisionRevision: 0 },
      { ...item, expectedAnalysisRevision: 1 },
      { ...item, previousDecision: 'accepted' },
      { ...item, previousScopeHash: 'e'.repeat(64) },
      { ...item, newDecision: 'accepted' },
      { ...item, cardId: 'e'.repeat(64) },
    ])
      expect(() => revision({ ...review, items: [invalid] })).toThrow();
    expect(() => revision({ ...review, items: [item, item] })).toThrow();
    expect(() => revision(review, { ...reviewReq, consumed: true })).toThrow();
    expect(() => revision(review, { ...reviewReq, expiresAt: now })).toThrow();
  });
});

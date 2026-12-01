import { describe, expect, it } from 'vitest';
import {
  changeDecision,
  decisionCardId,
  decisionTotals,
  exportDecisions,
  initialDecision,
  type Decision,
  type ExportCard,
} from './upstream-review-decisions';

const context = {
  ownerId: '01234567-89ab-4cde-8f01-23456789abcd',
  analysisRevision: 1,
  implementationState: 'not_started' as const,
  now: new Date('2026-12-05T05:30:00Z'),
};
const sha = 'a'.repeat(40);
const change = (current = initialDecision(), decision: Decision = 'accepted') =>
  changeDecision(
    current,
    { expectedRevision: current.revision, decision, comment: '', acknowledgeLinkedTask: false },
    context,
  );
const row: ExportCard = {
  analysis: {
    upstreamShas: [sha],
    titleRu: 'Проверка долгов',
    descriptionRu: 'Описание',
    billokStateRu: 'Нужна проверка',
    evidenceRu: '-',
    benefitRu: '-',
    risksRu: '-',
    componentsRu: '-',
    migrationRu: '-',
    recommendation: 'candidate',
    recommendationReasonRu: 'Кандидат',
  },
  analysisRevision: 1,
  billokSha: 'b'.repeat(40),
  decision: initialDecision(),
  upstreamPullRequests: [500],
  implementationState: 'not_started',
  linkedTask: '-',
  linkedPullRequest: null,
};
const release = { releaseId: '2026-11-28', startDate: '2026-11-28', endDate: '2026-12-04' };

describe('недельные решения владельца', () => {
  it('сохраняет все переходы и предыдущие снимки', () => {
    const start = initialDecision();
    const accepted = change(start, 'accepted');
    const rejected = change(accepted, 'rejected');
    const deferred = change(rejected, 'deferred');
    const pending = change(deferred, 'pending');
    expect(start.history).toEqual([]);
    expect(accepted.history).toHaveLength(1);
    expect(pending.history.map((x) => [x.previous, x.decision])).toEqual([
      ['pending', 'accepted'],
      ['accepted', 'rejected'],
      ['rejected', 'deferred'],
      ['deferred', 'pending'],
    ]);
    expect(pending.revision).toBe(4);
    expect(pending.history[3]).toMatchObject({
      ownerId: context.ownerId,
      analysisRevision: 1,
      changedAt: context.now.toISOString(),
    });
  });
  it('не переписывает решение из старой вкладки', () => {
    expect(() =>
      changeDecision(
        change(),
        { expectedRevision: 0, decision: 'rejected', comment: '-', acknowledgeLinkedTask: false },
        context,
      ),
    ).toThrow('CONFLICT');
  });
  it('повтор без изменения не создаёт лишний журнал', () => {
    const current = change();
    expect(change(current)).toBe(current);
  });
  it('сохраняет комментарии и ревизию анализа', () => {
    const result = changeDecision(
      change(),
      { expectedRevision: 1, decision: 'accepted', comment: 'Уточнение', acknowledgeLinkedTask: false },
      { ...context, analysisRevision: 2 },
    );
    expect(result.history.at(-1)).toMatchObject({
      previousComment: '-',
      comment: 'Уточнение',
      analysisRevision: 2,
      revision: 2,
    });
  });
  it('изменение по связанной задаче требует явного подтверждения', () => {
    const current = change();
    const input = { expectedRevision: 1, decision: 'rejected' as const, comment: '-', acknowledgeLinkedTask: false };
    const linked = { ...context, implementationState: 'deployed' as const };
    expect(() => changeDecision(current, input, linked)).toThrow('LINKED_TASK');
    expect(changeDecision(current, { ...input, acknowledgeLinkedTask: true }, linked).decision).toBe('rejected');
    expect(linked.implementationState).toBe('deployed');
  });
  it('не принимает некорректный комментарий или ревизию анализа', () => {
    const input = {
      expectedRevision: 0,
      decision: 'accepted' as const,
      comment: 'a\u0000',
      acknowledgeLinkedTask: false,
    };
    expect(() => changeDecision(initialDecision(), input, context)).toThrow('INVALID');
    expect(() =>
      changeDecision(initialDecision(), { ...input, comment: 'ok' }, { ...context, analysisRevision: 0 }),
    ).toThrow('INVALID');
  });
  it('идентификатор группы стабилен, но зависит от состава и выпуска', () => {
    const other = 'c'.repeat(40);
    expect(decisionCardId(release.releaseId, [sha, other])).toBe(decisionCardId(release.releaseId, [other, sha]));
    expect(decisionCardId(release.releaseId, [sha])).not.toBe(decisionCardId(release.releaseId, [other, sha]));
    expect(decisionCardId(release.releaseId, [sha])).not.toBe(decisionCardId('initial', [sha]));
    expect(() => decisionCardId('initial', [sha, sha])).toThrow('INVALID');
  });
  it('пересчитывает счётчики, экспортирует все решения и новую ревизию', () => {
    const statuses = ['accepted', 'rejected', 'deferred', 'pending'] as const;
    const rows = statuses.map((decision, i) => ({
      ...row,
      analysis: { ...row.analysis, upstreamShas: [String(i + 1).repeat(40)] },
      decision: change(initialDecision(), decision),
    }));
    expect(decisionTotals(rows)).toEqual({ pending: 1, accepted: 1, rejected: 1, deferred: 1 });
    expect(
      decisionTotals([
        ...rows,
        { ...row, analysis: { ...row.analysis, recommendation: 'excluded' } },
        { ...row, analysis: { ...row.analysis, recommendation: 'implemented' }, decision: change() },
      ]),
    ).toEqual({ pending: 1, accepted: 1, rejected: 1, deferred: 1 });
    const first = exportDecisions(release, rows, context.now);
    expect(JSON.parse(first).items.map((item: { decision: string }) => item.decision)).toEqual(statuses);
    expect(first).not.toContain(context.ownerId);
    expect(first).not.toContain('ownerId');
    const updated = { ...rows[0]!, decision: change(rows[0]!.decision, 'rejected') };
    const next = JSON.parse(
      exportDecisions(release, [updated, ...rows.slice(1)], new Date(context.now.getTime() + 1000)),
    );
    expect(next.items[0]).toMatchObject({ decision: 'rejected', decisionRevision: 2 });
    expect(JSON.parse(first).items[0].decision).toBe('accepted');
  });
  it('не экспортирует дубликаты SHA и не выдумывает записи пустой недели', () => {
    expect(() => exportDecisions(release, [row, row], context.now)).toThrow('INVALID');
    expect(JSON.parse(exportDecisions(release, [], context.now)).items).toEqual([]);
  });
});

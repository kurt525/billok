import { describe, expect, it } from 'vitest';
import {
  fixture,
  scopeFor,
  unit,
  extra,
  now,
  encodeSnapshotV2 as encode,
} from '../../../scripts/qa-upstream-v2-fixture';
import {
  projectImplementationV2,
  validateDecisionSnapshotV2,
  implementationLinkIdV2,
  implementationEvidenceHashV2,
} from './upstream-v2-export-contract';
import { scopeHashV2 } from './upstream-v2-contract';
describe('Проекция внедрения V2', () => {
  it('принимает подтверждённый исторический частичный объём', () => {
    const d = fixture();
    expect(validateDecisionSnapshotV2(encode(d))).toEqual(d);
  });
  it('отклоняет любые поддельные итоговые поля', () => {
    for (const delta of [
      { implementationState: 'in_progress' },
      { linkedTask: 'TASK-BILLOK-999' },
      { linkedPullRequest: 57 },
      { adoptedSha: null },
      { links: [] },
    ]) {
      const d = fixture();
      expect(() => validateDecisionSnapshotV2(encode({ ...d, items: [{ ...d.items[0], ...delta }] }))).toThrow(
        'EXPORT_V2_PROJECTION',
      );
    }
  });
  it('сохраняет историческое внедрение после отзыва согласия', () => {
    const d = fixture(),
      c = d.items[0]!;
    c.decisionHistory.push({
      revision: 3,
      previous: c.decision,
      value: 'rejected',
      previousComment: c.comment,
      comment: 'Отказ',
      analysisRevision: 2,
      previousScope: c.approvedScope,
      approvedScope: null,
      changedAt: now,
    });
    c.decision = 'rejected';
    c.comment = 'Отказ';
    c.decisionRevision = 3;
    c.approvedScope = null;
    expect(validateDecisionSnapshotV2(encode(d)).items[0]?.implementationState).toBe('deployed');
  });
  it('не объявляет весь расширенный объём внедрённым; учитывает несколько PR', () => {
    const d = fixture(),
      c = d.items[0]!,
      scope = scopeFor(2, [unit, extra]);
    c.decisionHistory.push({
      revision: 3,
      previous: c.decision,
      value: 'accepted',
      previousComment: c.comment,
      comment: 'Расширение',
      analysisRevision: 2,
      previousScope: c.approvedScope,
      approvedScope: scope,
      changedAt: now,
    });
    c.approvedScope = scope;
    c.decision = 'accepted';
    c.comment = 'Расширение';
    c.decisionRevision = 3;
    expect(() => validateDecisionSnapshotV2(encode(d))).toThrow('EXPORT_V2_PROJECTION');
    Object.assign(c, projectImplementationV2(c));
    expect(c.implementationState).toBe('in_progress');
    expect(c.adoptedSha).toBeNull();
    expect(validateDecisionSnapshotV2(encode(d))).toEqual(d);
    const scope2 = scopeFor(2, [extra]),
      hash = scopeHashV2(scope2)!,
      old = c.links[0]!,
      e = old.events[0]!,
      sha2 = '9'.repeat(40);
    const evidence = { ...e.evidence, mainCi: { ...e.evidence.mainCi!, headSha: sha2 } };
    c.links.push({
      ...old,
      id: implementationLinkIdV2(c.cardId, 57, 'TASK-BILLOK-020', hash),
      issueNumber: 57,
      taskId: 'TASK-BILLOK-020',
      scope: scope2,
      scopeHash: hash,
      decisionRevision: 3,
      events: [
        {
          ...e,
          pullRequest: 58,
          mergedSha: sha2,
          deployedSha: sha2,
          evidence,
          evidenceHash: implementationEvidenceHashV2(evidence),
        },
      ],
    });
    Object.assign(c, projectImplementationV2(c));
    expect(c.implementationState).toBe('deployed');
    expect(c.adoptedSha).toBeNull();
    expect(c.linkedTask).toBe('-');
    expect(c.linkedPullRequest).toBeNull();
    expect(validateDecisionSnapshotV2(encode(d))).toEqual(d);
  });
  it('не переносит старый факт внедрения на новую версию компонента', () => {
    const d = fixture(),
      c = d.items[0]!,
      a = c.analyses[1]!;
    if (a.schemaVersion !== 2) throw Error('fixture');
    const changed = { ...unit, targetRu: 'Версия 3' };
    c.analyses.push({ ...a, revision: 3, analysis: { ...a.analysis, componentsV2: [changed, extra] } });
    const scope = scopeFor(3, [changed]);
    c.analysisRevision = 3;
    c.decisionHistory.push({
      revision: 3,
      previous: c.decision,
      value: 'accepted_partial',
      previousComment: c.comment,
      comment: 'Новая версия',
      analysisRevision: 3,
      previousScope: c.approvedScope,
      approvedScope: scope,
      changedAt: now,
    });
    c.approvedScope = scope;
    c.comment = 'Новая версия';
    c.decisionRevision = 3;
    Object.assign(c, projectImplementationV2(c));
    expect(c.implementationState).toBe('not_started');
    expect(c.links[0]?.events[0]?.state).toBe('deployed');
    expect(validateDecisionSnapshotV2(encode(d))).toEqual(d);
  });
  it('отличает созданную задачу от PR и от выкладки', () => {
    const d = fixture(),
      c = d.items[0]!,
      e = c.links[0]!.events[0]!;
    Object.assign(e, {
      state: 'task_created',
      pullRequest: null,
      observedStatus: 'issue_open',
      prHeadSha: null,
      mergedSha: null,
      deployedSha: null,
      deployedVersion: null,
      deployedAt: null,
      evidence: { ...e.evidence, mainCi: null, deploymentReceiptHash: null },
    });
    e.evidenceHash = implementationEvidenceHashV2(e.evidence);
    Object.assign(c, projectImplementationV2(c));
    expect(c.implementationState).toBe('task_created');
    expect(c.linkedPullRequest).toBeNull();
    expect(validateDecisionSnapshotV2(encode(d))).toEqual(d);
  });
});

import { chmod, link, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';
import { decisionCardId } from './upstream-review-decisions';
import { unitIdV2, unitDefinitionHashV2, type ComponentV2, type AnalysisCardV2 } from './upstream-v2-contract';
import { REQUIRED_BILLOK_CI_JOBS } from './upstream-v2-export-contract';
import {
  parseImplementationDeclaration,
  implementationDeclarationHash,
  authorizedImplementationScope,
  parseImplementationSnapshot,
  encodeImplementationSnapshot,
  readImplementationSnapshot,
} from './upstream-implementation-contract';

const sha = 'a'.repeat(40),
  other = 'b'.repeat(40),
  build = 'c'.repeat(40);
const unit: ComponentV2 = {
  unitId: unitIdV2([sha], 'typescript'),
  upstreamShas: [sha],
  componentKey: 'typescript',
  titleRu: 'Компилятор',
  changeTypes: ['internal_update'],
  proposedAction: 'adopt',
  currentRu: 'Версия 1',
  targetRu: 'Версия 2',
  reasonRu: 'Совместимость',
  userImpactRu: 'Без новых функций',
  evidenceRu: 'Проверка типов',
};
const skipped: ComponentV2 = {
  ...unit,
  unitId: unitIdV2([other], 'groups'),
  upstreamShas: [other],
  componentKey: 'groups',
  titleRu: 'Группы',
  proposedAction: 'skip',
  changeTypes: ['user_feature'],
};
const analysis: AnalysisCardV2 = {
  upstreamShas: [sha, other],
  titleRu: 'Частичный перенос',
  descriptionRu: 'Описание',
  billokStateRu: 'Состояние',
  evidenceRu: 'Diff',
  benefitRu: '-',
  risksRu: '-',
  componentsRu: 'Компилятор и группы',
  migrationRu: '-',
  recommendation: 'adopt_partial',
  recommendationReasonRu: 'Только компилятор',
  changeTypes: ['internal_update', 'user_feature'],
  componentsV2: [unit, skipped],
};
const publicUnit = (u: ComponentV2) => ({
  unitId: u.unitId,
  definitionHash: unitDefinitionHashV2(u),
  componentKey: u.componentKey,
  upstreamShas: u.upstreamShas,
});
const d = parseImplementationDeclaration({
  schemaVersion: 1,
  documentType: 'billok-upstream-link',
  repository: 'kurt525/billok',
  taskId: 'TASK-BILLOK-019',
  issueNumber: 55,
  releaseId: 'initial',
  cardId: decisionCardId('initial', [sha, other]),
  upstreamShas: [sha, other],
  selectedShas: [sha],
  mode: 'partial',
  units: [publicUnit(unit)],
});
const scope = { analysisRevision: 2, units: [{ unitId: unit.unitId, definitionHash: unitDefinitionHashV2(unit) }] };
const pr = {
  number: 56,
  repository: 'kurt525/billok',
  baseRef: 'main',
  headSha: 'd'.repeat(40),
  baseSha: 'e'.repeat(40),
  status: 'pr_merged',
  mergedSha: build,
  declarationHash: implementationDeclarationHash(d),
  mainCi: {
    runId: '123',
    headSha: build,
    jobs: REQUIRED_BILLOK_CI_JOBS.map((name) => ({ name, conclusion: 'success' })),
  },
};
const observation = { declaration: d, issueStatus: 'issue_open', pullRequests: [pr] };
const snapshot = () => ({
  schemaVersion: 1,
  documentType: 'billok-upstream-implementation',
  repository: 'kurt525/billok',
  checkedAt: new Date().toISOString(),
  billokSha: build,
  observations: [observation],
});
describe('декларации и снимок внедрения', () => {
  it('совпадает с контрольным вектором Python-сборщика', () => {
    const a = '5'.repeat(40),
      c = '6'.repeat(40);
    expect(
      implementationDeclarationHash({
        schemaVersion: 1,
        documentType: 'billok-upstream-link',
        repository: 'kurt525/billok',
        taskId: 'TASK-BILLOK-019',
        issueNumber: 55,
        releaseId: 'initial',
        cardId: decisionCardId('initial', [a, c]),
        upstreamShas: [a, c],
        selectedShas: [a],
        mode: 'partial',
        units: [
          {
            unitId: unitIdV2([a], 'typescript'),
            definitionHash: 'd'.repeat(64),
            componentKey: 'typescript',
            upstreamShas: [a],
          },
        ],
      }),
    ).toBe('f5eea40cfd9147b0f97c7d4daba9069e30b95154d6731616608e5d6311039e1e');
  });
  it('проверяет детерминированную декларацию без приватных данных', () => {
    expect(implementationDeclarationHash(d)).toMatch(/^[a-f0-9]{64}$/u);
    expect(implementationDeclarationHash(Object.fromEntries(Object.entries(d).reverse()))).toBe(
      implementationDeclarationHash(d),
    );
    const s = snapshot();
    expect(parseImplementationSnapshot(encodeImplementationSnapshot(s)).observations).toEqual(s.observations);
  });
  it('не принимает произвольный репозиторий, cardId, состав SHA, идентификатор единицы или поле', () => {
    for (const invalid of [
      { ...d, repository: 'foreign/repo' },
      { ...d, cardId: '0'.repeat(64) },
      { ...d, selectedShas: [sha, other] },
      { ...d, upstreamShas: [other, sha] },
      { ...d, units: [{ ...d.units[0], unitId: '0'.repeat(64) }] },
      { ...d, units: [d.units[0], d.units[0]] },
      { ...d, ownerComment: 'private' },
    ])
      expect(() => parseImplementationDeclaration(invalid)).toThrow();
  });
  it('проверяет только точный явно одобренный объём, даже когда SHA общий', () => {
    expect(authorizedImplementationScope(d, analysis, 2, 'accepted_partial', scope)).toEqual(scope);
    for (const invalid of [
      { ...d, mode: 'full' },
      { ...d, selectedShas: [other], units: [publicUnit(skipped)] },
      { ...d, units: [{ ...d.units[0], definitionHash: '0'.repeat(64) }] },
    ])
      expect(() =>
        authorizedImplementationScope(parseImplementationDeclaration(invalid), analysis, 2, 'accepted_partial', scope),
      ).toThrow();
    expect(() => authorizedImplementationScope(d, analysis, 2, 'rejected', scope)).toThrow();
    expect(() => authorizedImplementationScope(d, analysis, 2, 'accepted', null)).toThrow();
    expect(() => authorizedImplementationScope(d, analysis, 3, 'accepted_partial', scope)).toThrow();
    expect(() =>
      authorizedImplementationScope(
        d,
        { ...analysis, componentsV2: [{ ...unit, targetRu: 'Версия 3' }, skipped] },
        2,
        'accepted_partial',
        scope,
      ),
    ).toThrow();
  });
  it('не путает CI на head с CI на merge, отбрасывает дубли и несовместимые статусы', () => {
    for (const invalid of [
      { ...pr, repository: 'other/repo' },
      { ...pr, baseRef: 'develop' },
      { ...pr, declarationHash: '0'.repeat(64) },
      { ...pr, status: 'pr_open' },
      { ...pr, mainCi: { ...pr.mainCi, headSha: pr.headSha } },
      { ...pr, mainCi: { ...pr.mainCi, jobs: Array(5).fill(pr.mainCi.jobs[0]) } },
      { ...pr, deployedSha: build },
      { ...pr, deployedAt: new Date().toISOString() },
    ])
      expect(() =>
        encodeImplementationSnapshot({ ...snapshot(), observations: [{ ...observation, pullRequests: [invalid] }] }),
      ).toThrow();
    expect(() => encodeImplementationSnapshot({ ...snapshot(), observations: [observation, observation] })).toThrow();
    expect(() =>
      encodeImplementationSnapshot({ ...snapshot(), observations: [{ ...observation, pullRequests: [pr, pr] }] }),
    ).toThrow();
  });
  it('различает открытый PR, merge без CI и merge с CI; не присваивает deployed', () => {
    for (const row of [{ ...pr, status: 'pr_open', mergedSha: null, mainCi: null }, { ...pr, mainCi: null }, pr]) {
      const parsed = parseImplementationSnapshot(
        encodeImplementationSnapshot({ ...snapshot(), observations: [{ ...observation, pullRequests: [row] }] }),
      );
      expect(parsed.observations[0]?.pullRequests[0]).toEqual(row);
    }
    expect(
      parseImplementationSnapshot(encodeImplementationSnapshot({ ...snapshot(), observations: [] })).observations,
    ).toEqual([]);
  });
  it('отклоняет дубли ключей, неканонический JSON, слишком глубокие и будущие снимки', () => {
    const bytes = encodeImplementationSnapshot(snapshot());
    for (const raw of [
      bytes.toString().replace('"schemaVersion":1', '"schemaVersion":1,"schemaVersion":1'),
      JSON.stringify(snapshot()),
      '['.repeat(10000) + ']'.repeat(10000),
      bytes.toString().replace('"schemaVersion":1', '"schemaVersion":1.0'),
    ])
      expect(() => parseImplementationSnapshot(Buffer.from(raw))).toThrow();
    expect(() => encodeImplementationSnapshot({ ...snapshot(), checkedAt: '2099-01-01T00:00:00Z' })).toThrow();
  });
  it('читает только обычный ограниченный файл нужного UID без symlink и hardlink', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'billok-implementation-qa-'));
    try {
      const file = join(dir, 'implementation.json'),
        uid = process.getuid!();
      await writeFile(file, encodeImplementationSnapshot(snapshot()), { mode: 0o640 });
      expect((await readImplementationSnapshot(uid, file)).observations).toHaveLength(1);
      await expect(readImplementationSnapshot(uid + 1, file)).rejects.toThrow();
      await symlink(file, join(dir, 'symlink'));
      await expect(readImplementationSnapshot(uid, join(dir, 'symlink'))).rejects.toThrow();
      await link(file, join(dir, 'hardlink'));
      await expect(readImplementationSnapshot(uid, file)).rejects.toThrow();
      await rm(join(dir, 'hardlink'));
      await chmod(file, 0o666);
      await expect(readImplementationSnapshot(uid, file)).rejects.toThrow();
      await mkdir(join(dir, 'directory'));
      await expect(readImplementationSnapshot(uid, join(dir, 'directory'))).rejects.toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

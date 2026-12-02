import { createHash } from 'node:crypto';
import type {
  Prisma,
  PrismaClient,
  UpstreamAnalysisRequest,
  UpstreamAnalysisRevision,
} from '@/generated/prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { fixture, sha, build, unit, scopeFor } from '../../../scripts/qa-upstream-v2-fixture';
import { decisionCardId } from './upstream-review-decisions';
import {
  storedAnalysis,
  readExistingAnalysisGroups,
  readPriorAnalysisV2,
  validateStoredAnalysisRequest,
  issueUpstreamRequest,
  initializeUpstreamStorage,
  exportUpstreamSnapshot,
  readRelease,
} from './upstream-storage';

vi.mock('./owner-access', () => ({ requireOwner: vi.fn(async () => {}) }));
const now = new Date('2026-12-02T10:00:00Z');
const card = fixture().items[0]!;
const v1 = card.analyses[0]!.analysis;
const v2 = card.analyses[1]!.analysis;
const id = decisionCardId('initial', [sha]);
const scope = scopeFor(2, [unit]);
function revision(version: 1 | 2) {
  const { upstreamShas, ...a } = version === 1 ? v1 : v2;
  expect(upstreamShas).toEqual([sha]);
  return {
    ...a,
    cardId: id,
    revision: version,
    billokSha: build,
    fileHash: 'd'.repeat(64),
    requestId: 'e'.repeat(32),
    createdAt: now,
    analysisSchemaVersion: version,
    changeTypes: version === 1 ? [] : 'changeTypes' in a ? a.changeTypes : [],
    componentsV2: version === 1 ? null : 'componentsV2' in a ? a.componentsV2 : null,
  } as UpstreamAnalysisRevision;
}
function state(version: 1 | 2 = 2) {
  const a = revision(version);
  const c = {
    id,
    releaseId: 'initial',
    analysisRevision: Number(version),
    discoveries: [{ sha, upstreamPr: 258 }],
    analyses: [a],
    decision: {
      value: version === 1 ? 'rejected' : 'accepted_partial',
      revision: 1,
      comment: 'QA',
      approvedScope: version === 1 ? null : scope,
      history: [],
    },
    implementationState: 'not_started',
    linkedTask: null,
    linkedPullRequest: null,
  };
  const release = {
    id: 'initial',
    revision: 3,
    startDate: '-',
    endDate: '-',
    checkedAt: null,
    discoveries: [{ sha, upstreamSubject: 'QA', upstreamPr: 258, late: false }],
    cards: [c],
  };
  const request: UpstreamAnalysisRequest = {
    id: 'e'.repeat(32),
    ownerId: 'owner',
    releaseId: 'initial',
    releaseRevision: 3,
    billokSha: build,
    upstreamShas: [sha],
    expiresAt: new Date(now.getTime() + 60000),
    consumedAt: null,
    importedHash: null,
    importedContainerHash: null,
    createdAt: now,
    serverGeneration: null,
    analysisSchemaVersion: version,
  };
  const models = {
    $queryRaw: vi.fn(async () => []),
    upstreamCard: { findMany: vi.fn(async () => [c]) },
    upstreamRelease: { findUnique: vi.fn(async () => release), create: vi.fn(async () => release) },
    upstreamDiscovery: { createMany: vi.fn(async () => ({ count: 1 })) },
    upstreamCollectorState: { findUnique: vi.fn(async () => ({ billokSha: build })) },
    upstreamAnalysisRequest: {
      findFirst: vi.fn(async (): Promise<UpstreamAnalysisRequest | null> => request),
      count: vi.fn(async () => 0),
      create: vi.fn(async ({ data }: { data: Partial<UpstreamAnalysisRequest> }) => ({ ...request, ...data })),
    },
  };
  const tx = models as unknown as Prisma.TransactionClient;
  const db = {
    $transaction: async (fn: (v: Prisma.TransactionClient) => unknown) => fn(tx),
  } as unknown as PrismaClient;
  return { c, a, release, request, models, tx, db };
}
function bytes(version: 1 | 2, items: unknown[]) {
  const content = Buffer.from(
    JSON.stringify({
      schemaVersion: version,
      documentType: 'billok-upstream-analysis',
      requestId: 'e'.repeat(32),
      releaseId: 'initial',
      billokSha: build,
      items,
    }),
  );
  return { content, checksum: createHash('sha256').update(content).digest('hex') };
}
describe('хранение карточек анализа V1/V2', () => {
  it('читает исходные словари обеих версий без потери компонентов', () => {
    expect(storedAnalysis(revision(1), [sha])).toEqual({ schemaVersion: 1, analysis: v1 });
    expect(storedAnalysis(revision(2), [sha])).toEqual({ schemaVersion: 2, analysis: v2 });
    for (const bad of [
      { ...revision(1), componentsV2: [] },
      { ...revision(1), changeTypes: ['security'] },
      { ...revision(1), recommendation: 'adopt_partial' },
      { ...revision(2), analysisSchemaVersion: 3 },
      { ...revision(2), componentsV2: [] },
    ])
      expect(() => storedAnalysis(bad, [sha])).toThrow();
  });
  it('не разрешает откат формата, смену состава и повреждённую ревизию', async () => {
    const s = state();
    expect(await readExistingAnalysisGroups(s.tx, 'initial', 2)).toEqual([{ cardId: id, upstreamShas: [sha] }]);
    await expect(readExistingAnalysisGroups(s.tx, 'initial', 1)).rejects.toThrow();
    s.c.analysisRevision++;
    await expect(readExistingAnalysisGroups(s.tx, 'initial', 2)).rejects.toThrow();
    s.c.analysisRevision--;
    s.c.discoveries = [{ sha: 'f'.repeat(40), upstreamPr: 258 }];
    await expect(readExistingAnalysisGroups(s.tx, 'initial', 2)).rejects.toThrow();
    s.c.discoveries = [];
    await expect(readExistingAnalysisGroups(s.tx, 'initial', 2)).rejects.toThrow();
    const legacy = state(1);
    expect(await readExistingAnalysisGroups(legacy.tx, 'initial', 1)).toEqual([{ cardId: id, upstreamShas: [sha] }]);
  });
  it('сохраняет исторический scope при чтении новой ревизии', async () => {
    const s = state();
    expect(await readPriorAnalysisV2(s.tx, 'initial')).toEqual([
      {
        cardId: id,
        schemaVersion: 2,
        analysis: v2,
        analysisRevision: 2,
        decision: 'accepted_partial',
        decisionRevision: 1,
        approvedScope: scope,
      },
    ]);
    s.c.analysisRevision = 3;
    await expect(readPriorAnalysisV2(s.tx, 'initial')).rejects.toThrow();
  });
  it('проверяет точные байты, версию запроса, неизменную группу и SHA', async () => {
    const s = state();
    const b = bytes(2, [v2]);
    expect((await validateStoredAnalysisRequest(s.tx, s.request, 2, b.content, b.checksum, build, now)).items).toEqual([
      v2,
    ]);
    await expect(
      validateStoredAnalysisRequest(s.tx, s.request, 1, b.content, b.checksum, build, now),
    ).rejects.toThrow();
    await expect(
      validateStoredAnalysisRequest(s.tx, s.request, 2, b.content, '0'.repeat(64), build, now),
    ).rejects.toThrow();
    await expect(
      validateStoredAnalysisRequest(s.tx, s.request, 2, b.content, b.checksum, '0'.repeat(40), now),
    ).rejects.toThrow();
    const l = state(1),
      a = bytes(1, [v1]);
    expect((await validateStoredAnalysisRequest(l.tx, l.request, 1, a.content, a.checksum, build, now)).items).toEqual([
      v1,
    ]);
    l.c.id = '0'.repeat(64);
    await expect(
      validateStoredAnalysisRequest(l.tx, l.request, 1, a.content, a.checksum, build, now),
    ).rejects.toThrow();
  });
  it('переиспользует только незавершённый запрос нужной версии и ревизии', async () => {
    const s = state();
    const result = await issueUpstreamRequest(s.db, 'owner', 'initial', build, now, undefined, 2);
    expect(result).toMatchObject({
      schemaVersion: 2,
      requestId: s.request.id,
      existingCards: [{ cardId: id, upstreamShas: [sha] }],
    });
    expect(s.models.upstreamAnalysisRequest.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          analysisSchemaVersion: 2,
          releaseRevision: 3,
          ownerId: 'owner',
          consumedAt: null,
          expiresAt: { gt: now },
        }),
      }),
    );
    expect(s.models.upstreamAnalysisRequest.create).not.toHaveBeenCalled();
    await expect(issueUpstreamRequest(s.db, 'owner', 'initial', build, now, undefined, 1)).rejects.toThrow();
    s.models.upstreamAnalysisRequest.findFirst.mockResolvedValue(null);
    const fresh = await issueUpstreamRequest(s.db, 'owner', 'initial', build, now, undefined, 2);
    expect(fresh.requestId).not.toBe(s.request.id);
    expect(s.models.upstreamAnalysisRequest.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ analysisSchemaVersion: 2, releaseRevision: 3, upstreamShas: [sha] }),
    });
    s.models.upstreamAnalysisRequest.count.mockResolvedValue(20);
    await expect(issueUpstreamRequest(s.db, 'owner', 'initial', build, now, undefined, 2)).rejects.toThrow();
    await expect(issueUpstreamRequest(s.db, 'owner', 'initial', '0'.repeat(40), now, undefined, 2)).rejects.toThrow();
    s.release.discoveries = [];
    await expect(issueUpstreamRequest(s.db, 'owner', 'initial', build, now, undefined, 2)).rejects.toThrow();
  });
  it('не переписывает initial и не экспортирует V2 через прежний формат', async () => {
    const s = state();
    await initializeUpstreamStorage(s.db);
    expect(s.models.upstreamRelease.create).not.toHaveBeenCalled();
    await expect(readRelease(s.tx, 'initial')).rejects.toThrow('INVALID_STORED_ANALYSIS');
    await expect(exportUpstreamSnapshot(s.tx, 'initial', now)).rejects.toThrow('INVALID_STORED_ANALYSIS');
    const l = state(1);
    expect((await readRelease(l.tx, 'initial')).cards[0]?.analysis).toEqual(v1);
    const exported = JSON.parse(await exportUpstreamSnapshot(l.tx, 'initial', now));
    expect(exported.items[0]).toMatchObject({ decision: 'rejected', analysisRevision: 1 });
  });
});

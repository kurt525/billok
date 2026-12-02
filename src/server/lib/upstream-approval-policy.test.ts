import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Prisma } from '@/generated/prisma/client';
import { createHash } from 'node:crypto';
import { reviewApprovalTarget, type ReviewBinding } from './upstream-decision-review-binding';
import { checkStagedUpstreamApproval, isUpstreamApproval } from './upstream-approval-policy';

const generation = vi.hoisted(() => ({ value: '4'.repeat(40) as string | null }));
vi.mock('./upstream-generation', async (original) => {
  const real = await original<typeof import('./upstream-generation')>();
  return {
    ...real,
    readActiveGeneration: async () =>
      generation.value
        ? {
            generation: generation.value,
            signingFingerprint: '5'.repeat(40),
            encryptionFingerprint: '6'.repeat(40),
            expiresAt: Date.parse('2026-11-29T12:05:00Z') / 1000,
          }
        : null,
  };
});
vi.mock('./build-info', () => ({ getBuildInfo: () => ({ commitSha: '7'.repeat(40) }) }));
const now = new Date('2026-11-29T12:00:00Z');
const actor = { ownerId: 'owner', sessionHash: '1'.repeat(64) };
const target = '2'.repeat(64);
function store() {
  const op = {
    ownerId: actor.ownerId,
    sessionHash: actor.sessionHash,
    expiresAt: new Date(now.getTime() + 60000),
    kind: 'import',
    keyRevision: 4,
    serverGeneration: '4'.repeat(40),
    releaseId: 'initial' as string | null,
    releaseRevision: 7 as number | null,
    payload: Buffer.from('cipher') as Buffer | null,
  };
  const state = { ownerId: actor.ownerId, revision: 4, activeFingerprint: 'a'.repeat(40) as string | null };
  const release = { revision: 7 };
  const key = { ownerId: actor.ownerId, status: 'active', expiresAt: new Date(now.getTime() + 60000) };
  const tx = {
    upstreamCryptoOperation: { findUnique: vi.fn(async () => op) },
    upstreamCryptoState: { findUnique: vi.fn(async () => state) },
    upstreamRelease: { findUnique: vi.fn(async () => release) },
    upstreamCryptoKey: { findUnique: vi.fn(async () => key) },
  };
  return { tx: tx as unknown as Prisma.TransactionClient, op, state, release, key, models: tx };
}
function reviewStore() {
  const s = store();
  const expiresAt = new Date(now.getTime() + 600000).toISOString();
  const ownerKey = {
    fingerprint: 'a'.repeat(40),
    signingFingerprint: 'b'.repeat(40),
    encryptionFingerprint: 'c'.repeat(40),
    expiresAt,
    publicArmor: 'owner fixture',
    revoked: false,
  };
  const serverKey = {
    fingerprint: '4'.repeat(40),
    signingFingerprint: '5'.repeat(40),
    encryptionFingerprint: '6'.repeat(40),
    expiresAt,
    publicArmor: 'server fixture',
    revoked: false,
  };
  const b: ReviewBinding = {
    requestId: 'd'.repeat(32),
    operationId: 'e'.repeat(32),
    releaseId: 'initial',
    releaseRevision: 7,
    billokSha: '7'.repeat(40),
    fileHash: 'f'.repeat(64),
    containerHash: createHash('sha256').update(s.op.payload!).digest('hex'),
    keyRevision: 4,
    serverGeneration: serverKey.fingerprint,
    signerFingerprint: ownerKey.signingFingerprint,
    signerPrimaryFingerprint: ownerKey.fingerprint,
    recipientFingerprint: serverKey.encryptionFingerprint,
    recipientPrimaryFingerprint: serverKey.fingerprint,
    envelopeVersion: 2,
  };
  const metadata = { binding: b, ownerKey, serverKey, inboxId: '1'.repeat(64) };
  const op = { ...s.op, id: b.operationId, kind: 'decision_review', metadata };
  const request = {
    ownerId: actor.ownerId,
    consumedAt: null as Date | null,
    expiresAt: new Date(now.getTime() + 60000),
    releaseId: b.releaseId,
    releaseRevision: b.releaseRevision,
    billokSha: b.billokSha,
    serverGeneration: b.serverGeneration,
    keyRevision: b.keyRevision,
  };
  const collector = { billokSha: b.billokSha };
  const key = { ...s.key, signingFingerprint: ownerKey.signingFingerprint };
  const models = {
    ...s.models,
    upstreamCryptoOperation: { findUnique: vi.fn(async () => op) },
    upstreamCryptoKey: { findUnique: vi.fn(async () => key) },
    upstreamDecisionReviewRequest: { findUnique: vi.fn(async () => request) },
    upstreamCollectorState: { findUnique: vi.fn(async () => collector) },
  };
  const tx = models as unknown as Prisma.TransactionClient;
  return {
    op,
    b,
    metadata,
    request,
    collector,
    key,
    models,
    check: (target = reviewApprovalTarget(b)) =>
      checkStagedUpstreamApproval(tx, actor, 'UPSTREAM_DECISION_REVIEW', target, now),
  };
}
describe('Passkey допускается только для актуальной подготовленной операции', () => {
  beforeEach(() => {
    generation.value = '4'.repeat(40);
    vi.stubEnv('BILLOK_UPSTREAM_CRYPTO_ENABLED', '1');
  });
  afterEach(() => vi.unstubAllEnvs());
  it('разрешает пакетный пересмотр только для точного контейнера, ключей, запроса и текущей сборки', async () => {
    expect(isUpstreamApproval('UPSTREAM_DECISION_REVIEW')).toBe(true);
    const valid = reviewStore();
    expect(await valid.check()).toBe(true);
    expect(await valid.check('0'.repeat(64))).toBe(false);
    const changes: ((s: ReturnType<typeof reviewStore>) => void)[] = [
      (s) => {
        s.op.id = '0'.repeat(32);
      },
      (s) => {
        s.op.payload = Buffer.from('other');
      },
      (s) => {
        s.metadata.ownerKey.signingFingerprint = '0'.repeat(40);
      },
      (s) => {
        s.metadata.serverKey.revoked = true;
      },
      (s) => {
        s.key.signingFingerprint = '0'.repeat(40);
      },
      (s) => {
        s.b.recipientFingerprint = '0'.repeat(40);
      },
      (s) => {
        s.b.signerPrimaryFingerprint = '0'.repeat(40);
      },
      (s) => {
        s.request.consumedAt = now;
      },
      (s) => {
        s.request.expiresAt = now;
      },
      (s) => {
        s.request.ownerId = 'other';
      },
      (s) => {
        s.request.releaseRevision++;
      },
      (s) => {
        s.request.releaseId = '2026-11-28';
      },
      (s) => {
        s.request.billokSha = '0'.repeat(40);
      },
      (s) => {
        s.collector.billokSha = '0'.repeat(40);
      },
      (s) => {
        s.request.keyRevision++;
      },
      (s) => {
        s.request.serverGeneration = '0'.repeat(40);
      },
      (s) => {
        s.b.billokSha = s.request.billokSha = s.collector.billokSha = '0'.repeat(40);
      },
    ];
    for (const change of changes) {
      const s = reviewStore();
      change(s);
      expect(await s.check()).toBe(false);
    }
    const malformed = reviewStore();
    Object.assign(malformed.metadata, { unexpected: true });
    expect(await malformed.check()).toBe(false);
  });
  it('проверяет вид операции, текущую сессию, срок, ревизию ключа и выпуска', async () => {
    expect(isUpstreamApproval('UPSTREAM_IMPORT')).toBe(true);
    expect(isUpstreamApproval('ADMIN_EXPORT')).toBe(false);
    const x = store(),
      check = () => checkStagedUpstreamApproval(x.tx, actor, 'UPSTREAM_IMPORT', target, now);
    expect(await check()).toBe(true);
    generation.value = '5'.repeat(40);
    expect(await check()).toBe(false);
    generation.value = null;
    expect(await check()).toBe(false);
    generation.value = '4'.repeat(40);
    expect(
      await checkStagedUpstreamApproval(
        x.tx,
        { ...actor, sessionHash: '3'.repeat(64) },
        'UPSTREAM_IMPORT',
        target,
        now,
      ),
    ).toBe(false);
    expect(
      await checkStagedUpstreamApproval(x.tx, { ...actor, ownerId: 'ordinary' }, 'UPSTREAM_IMPORT', target, now),
    ).toBe(false);
    expect(await checkStagedUpstreamApproval(x.tx, actor, 'UPSTREAM_EXPORT', target, now)).toBe(false);
    x.op.expiresAt = now;
    expect(await check()).toBe(false);
    x.op.expiresAt = new Date(now.getTime() + 60000);
    x.state.revision++;
    expect(await check()).toBe(false);
    x.state.revision--;
    x.release.revision++;
    expect(await check()).toBe(false);
    x.release.revision--;
    x.key.status = 'revoked';
    expect(await check()).toBe(false);
    x.key.status = 'active';
    x.key.expiresAt = now;
    expect(await check()).toBe(false);
  });
  it('отказывает без данных предпросмотра, без зарегистрированного ключа или с выключенной службой', async () => {
    const x = store(),
      check = () => checkStagedUpstreamApproval(x.tx, actor, 'UPSTREAM_IMPORT', target, now);
    x.op.payload = null;
    expect(await check()).toBe(false);
    x.op.payload = Buffer.from('cipher');
    x.state.activeFingerprint = null;
    expect(await check()).toBe(false);
    x.state.activeFingerprint = 'a'.repeat(40);
    vi.stubEnv('BILLOK_UPSTREAM_CRYPTO_ENABLED', '0');
    expect(await check()).toBe(false);
    expect(await checkStagedUpstreamApproval(x.tx, actor, 'UPSTREAM_IMPORT', 'bad', now)).toBe(false);
  });
  it('разрешает отдельную блокировку доверия даже без доступной криптослужбы, не смешивает её с импортом', async () => {
    const x = store();
    x.op.kind = 'disable';
    x.op.releaseId = null;
    x.op.releaseRevision = null;
    x.op.payload = null;
    expect(await checkStagedUpstreamApproval(x.tx, actor, 'UPSTREAM_KEY_CHANGE', target, now)).toBe(true);
    expect(await checkStagedUpstreamApproval(x.tx, actor, 'UPSTREAM_IMPORT', target, now)).toBe(false);
    x.op.kind = 'register';
    x.op.payload = Buffer.alloc(32);
    expect(await checkStagedUpstreamApproval(x.tx, actor, 'UPSTREAM_KEY_CHANGE', target, now)).toBe(false);
    x.op.payload = null;
    expect(await checkStagedUpstreamApproval(x.tx, actor, 'UPSTREAM_KEY_CHANGE', target, now)).toBe(true);
  });
});

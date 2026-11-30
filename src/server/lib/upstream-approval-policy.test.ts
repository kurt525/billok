import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Prisma } from '@/generated/prisma/client';
import { checkStagedUpstreamApproval, isUpstreamApproval } from './upstream-approval-policy';

const generation = vi.hoisted(() => ({ value: '4'.repeat(40) as string | null }));
vi.mock('./upstream-generation', () => ({
  readActiveGeneration: async () => (generation.value ? { generation: generation.value } : null),
}));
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
describe('Passkey допускается только для актуальной подготовленной операции', () => {
  beforeEach(() => {
    generation.value = '4'.repeat(40);
    vi.stubEnv('BILLOK_UPSTREAM_CRYPTO_ENABLED', '1');
  });
  afterEach(() => vi.unstubAllEnvs());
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

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { PrismaClient } from '@/generated/prisma/client';
const { recheck } = vi.hoisted(() => ({ recheck: vi.fn() }));
vi.mock('./verified-account-request', () => ({ recheckVerifiedAccountRequest: recheck }));
import { upstreamSessionFingerprint } from './upstream-session-binding';
const db = {} as PrismaClient;
const req = new Request('https://billok.ru/api/trpc/admin.upstream.proveKey');
const account = { id: randomUUID(), userId: 'owner', version: 7, keyThumbprint: 'a'.repeat(64) };
beforeEach(() => {
  vi.stubEnv('AUTH_SECRET', 'qa-secret-for-logical-session-binding-0123456789');
  recheck.mockReset().mockResolvedValue(account);
});
afterEach(() => vi.unstubAllEnvs());
describe('V2 upstream logical binding', () => {
  it('changes binding for every new login, key, and security version', async () => {
    const base = await upstreamSessionFingerprint(db, req, 'owner');
    expect(base).toMatch(/^[a-f0-9]{64}$/u);
    expect(await upstreamSessionFingerprint(db, req, 'owner')).toBe(base);
    for (const changed of [{ id: randomUUID() }, { keyThumbprint: 'b'.repeat(64) }, { version: 8 }]) {
      recheck.mockResolvedValueOnce({ ...account, ...changed });
      expect(await upstreamSessionFingerprint(db, req, 'owner')).not.toBe(base);
    }
  });
  it('never derives authority from a cookie or caller-supplied user id', async () => {
    await expect(upstreamSessionFingerprint(db, null, 'owner')).rejects.toThrow();
    await expect(upstreamSessionFingerprint(db, req, 'different')).rejects.toThrow();
    recheck.mockResolvedValueOnce(null);
    await expect(
      upstreamSessionFingerprint(db, new Request(req, { headers: { cookie: 'authjs.session-token=old' } }), 'owner'),
    ).rejects.toThrow();
  });
});

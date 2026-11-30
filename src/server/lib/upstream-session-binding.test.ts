import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { encode } from '@auth/core/jwt';
import { randomBytes } from 'node:crypto';
import type { PrismaClient } from '@/generated/prisma/client';
import { ownerSessionFingerprint } from './owner-passkey-action-approval';
import { upstreamSessionFingerprint } from './upstream-session-binding';

const secret = randomBytes(48).toString('base64url');
const nonce = randomBytes(32).toString('base64url');
const login = { id: 'owner', impersonationSessionNonce: nonce, sessionSecurityValid: true, sessionSecurityVersion: 7 };
const account = { sessionSecurityVersion: 7, suspendedAt: null, emailVerified: new Date() };
const findUnique = vi.fn();
const db = { user: { findUnique } } as unknown as Pick<PrismaClient, 'user'>;
const salt = '__Secure-authjs.session-token';
async function cookie(overrides: Record<string, unknown> = {}, maxAge = 43200, name = salt) {
  const jwt = await encode({ token: { ...login, ...overrides }, secret, salt: name, maxAge });
  return new Headers({ cookie: name + '=' + jwt });
}
const binding = (headers: Headers, owner = 'owner') => upstreamSessionFingerprint(db, headers, owner);

beforeEach(() => {
  vi.stubEnv('AUTH_SECRET', secret);
  findUnique.mockReset().mockResolvedValue(account);
});
afterEach(() => vi.unstubAllEnvs());

describe('TASK-BILLOK-015: stable verified upstream login', () => {
  it('survives re-encryption without changing the existing raw-cookie policy', async () => {
    const a = await cookie();
    const b = await cookie();
    expect(ownerSessionFingerprint(a)).not.toBe(ownerSessionFingerprint(b));
    expect(await binding(a)).toMatch(/^[a-f0-9]{64}$/u);
    expect(await binding(a)).toBe(await binding(b));
  });
  it('isolates another Passkey login of the same owner', async () => {
    expect(await binding(await cookie())).not.toBe(
      await binding(await cookie({ impersonationSessionNonce: randomBytes(32).toString('base64url') })),
    );
  });
  it('supports ordered cookie chunks without accepting duplicates', async () => {
    const h = await cookie();
    const jwt = h.get('cookie')!.slice(salt.length + 1);
    const chunked = new Headers({ cookie: salt + '.1=' + jwt.slice(100) + '; ' + salt + '.0=' + jwt.slice(0, 100) });
    expect(await binding(chunked)).toBe(await binding(h));
    chunked.append('cookie', salt + '.0=duplicate');
    await expect(binding(chunked)).rejects.toThrow();
  });
  it('rejects invalid token, missing cookie, bearer fallback, mixed cookie names and another user', async () => {
    const h = await cookie();
    await expect(binding(h, 'different')).rejects.toThrow();
    await expect(binding(new Headers({ cookie: salt + '=invalid' }))).rejects.toThrow();
    await expect(
      binding(new Headers({ authorization: 'Bearer ' + h.get('cookie')!.slice(salt.length + 1) })),
    ).rejects.toThrow();
    h.append('cookie', 'authjs.session-token=other');
    await expect(binding(h)).rejects.toThrow();
  });
  it('rejects expired JWTs and absent, malformed or unverified login nonces', async () => {
    await expect(binding(await cookie({}, -120))).rejects.toThrow();
    for (const overrides of [
      { impersonationSessionNonce: null },
      { impersonationSessionNonce: 'a'.repeat(43) },
      { sessionSecurityValid: false },
      { sessionSecurityVersion: null },
    ])
      await expect(binding(await cookie(overrides))).rejects.toThrow();
  });
  it('rejects a revoked session, suspended or unverified account despite valid JWT', async () => {
    const h = await cookie();
    findUnique.mockResolvedValueOnce({ ...account, sessionSecurityVersion: 8 });
    await expect(binding(h)).rejects.toThrow();
    findUnique.mockResolvedValueOnce({ ...account, suspendedAt: new Date() });
    await expect(binding(h)).rejects.toThrow();
    findUnique.mockResolvedValueOnce({ ...account, emailVerified: null });
    await expect(binding(h)).rejects.toThrow();
    findUnique.mockResolvedValueOnce(null);
    await expect(binding(h)).rejects.toThrow();
  });
});

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { signPayload } from './signed-cookie';

const { recheck } = vi.hoisted(() => ({ recheck: vi.fn() }));
vi.mock('./verified-account-request', () => ({ recheckVerifiedAccountRequest: recheck }));
import type { PrismaClient } from '@/generated/prisma/client';
const db = {} as PrismaClient;
import {
  currentImpersonationSessionBinding,
  issueAuthSessionNonce,
  verifiedImpersonationSession,
} from './impersonation-session';

const secret = 'test-auth-secret-for-impersonation-session-binding-12345678';
const owner = 'immutable-owner-id';
const target = 'registered-user-id';

function request(name: 'authjs.session-token' | '__Secure-authjs.session-token' = 'authjs.session-token') {
  return new Request('https://billok.ru/api/trpc', { headers: { cookie: name + '=real-signed-jwt' } });
}
function cookie(binding: string, overrides: Record<string, unknown> = {}) {
  return signPayload(
    JSON.stringify({
      adminId: owner,
      adminEmail: 'owner@example.ru',
      targetId: target,
      targetName: 'Друг',
      targetEmail: 'friend@example.ru',
      sessionBinding: binding,
      startedAt: new Date().toISOString(),
      ...overrides,
    }),
  );
}

beforeEach(() => {
  vi.stubEnv('AUTH_SECRET', secret);
  recheck.mockReset();
});
afterEach(() => vi.unstubAllEnvs());

describe('Issue 6.12.3: impersonation is bound to one Passkey login', () => {
  test('same logical session survives cookie rotation; new login does not inherit the mode', async () => {
    const firstAccount = {
      userId: owner,
      id: '11111111-1111-4111-8111-111111111111',
      version: 2,
      keyThumbprint: 'a'.repeat(64),
    };
    recheck.mockResolvedValue(firstAccount);
    const first = await currentImpersonationSessionBinding(db, request(), owner);
    expect(first).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(await currentImpersonationSessionBinding(db, request('__Secure-authjs.session-token'), owner)).toBe(first);
    recheck.mockResolvedValue({ ...firstAccount, id: '22222222-2222-4222-8222-222222222222' });
    const second = await currentImpersonationSessionBinding(db, request(), owner);
    expect(second).not.toBe(first);
    expect(verifiedImpersonationSession(cookie(first!), owner, second!)).toBeNull();
    expect(verifiedImpersonationSession(cookie(first!), owner, first!)).toMatchObject({
      adminId: owner,
      targetId: target,
    });
  });
  test('fails closed without live verified physical authority', async () => {
    recheck.mockResolvedValue({
      userId: owner,
      id: '11111111-1111-4111-8111-111111111111',
      version: 2,
      keyThumbprint: 'a'.repeat(64),
    });
    expect(await currentImpersonationSessionBinding(db, request(), 'attacker')).toBeNull();
    recheck.mockResolvedValue(null);
    expect(await currentImpersonationSessionBinding(db, request(), owner)).toBeNull();
    recheck.mockRejectedValue(Error('unavailable'));
    expect(await currentImpersonationSessionBinding(db, request(), owner)).toBeNull();
  });

  test('signed cookie rejects changed target/admin, stale, future, malformed and another-session replay', async () => {
    const nonce = issueAuthSessionNonce();
    const another = issueAuthSessionNonce();
    const now = Date.now();
    expect(verifiedImpersonationSession(cookie(nonce), owner, nonce)).toMatchObject({ targetId: target });
    const variations: Record<string, unknown>[] = [
      { adminId: 'other-owner' },
      { targetId: owner },
      { targetId: '' },
      { targetName: 123 },
      { adminEmail: null },
      { startedAt: new Date(now - 3_600_000 - 1).toISOString() },
      { startedAt: new Date(now + 30_000).toISOString() },
      { startedAt: 'not-a-date' },
      { sessionBinding: another },
    ];
    for (const fields of variations) {
      expect(verifiedImpersonationSession(cookie(nonce, fields), owner, nonce, now), JSON.stringify(fields)).toBeNull();
    }
    expect(verifiedImpersonationSession(cookie(nonce).replace(target, 'foreign-user'), owner, nonce)).toBeNull();
  });
});

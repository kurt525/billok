import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { PrismaClient } from '@/generated/prisma/client';
import { browserViewScope } from './browser-view-scope';
import { bindingForAccount } from './account-session-binding';
import { signPayload } from './signed-cookie';
const { owner, target } = vi.hoisted(() => ({ owner: vi.fn(), target: vi.fn() }));
vi.mock('./owner-access', () => ({ requireOwner: owner }));
const account = {
  id: '11111111-1111-4111-8111-111111111111',
  userId: 'owner',
  version: 2,
  keyThumbprint: 'a'.repeat(64),
};
const targetRow = {
  id: 'target',
  name: 'QA',
  email: 'qa@example.ru',
  emailVerified: new Date(),
  suspendedAt: null,
  isPlaceholder: false,
};
const db = { user: { findUnique: target }, ownerBootstrap: {} } as unknown as PrismaClient;
const mode = (changes: Record<string, unknown> = {}) => {
  const value = signPayload(
    JSON.stringify({
      adminId: account.userId,
      adminEmail: 'owner@example.ru',
      targetId: targetRow.id,
      targetName: targetRow.name,
      targetEmail: targetRow.email,
      sessionBinding: Buffer.from(bindingForAccount(account, 'billok:impersonation-session:v2'), 'hex').toString(
        'base64url',
      ),
      startedAt: new Date().toISOString(),
      ...changes,
    }),
  );
  return new Headers({ cookie: 'sharetab-impersonate=' + encodeURIComponent(value) });
};
beforeEach(() => {
  vi.stubEnv('AUTH_SECRET', 'qa-view-scope-secret-only-for-unit-testing');
  owner.mockResolvedValue(account.userId);
  target.mockResolvedValue(targetRow);
});
afterEach(() => vi.unstubAllEnvs());
describe('server browser view scope (not an authorization token)', () => {
  it('is stable for the same logical login and differs across accounts, keys, versions and logical logins', async () => {
    const scope = await browserViewScope(db, account, new Headers());
    expect(scope).toMatch(/^[a-f0-9]{64}$/);
    expect(await browserViewScope(db, account, new Headers({ cookie: 'authjs.session-token=rotated' }))).toBe(scope);
    for (const changed of [
      { id: '22222222-2222-4222-8222-222222222222' },
      { userId: 'other' },
      { version: 3 },
      { keyThumbprint: 'b'.repeat(64) },
    ])
      expect(await browserViewScope(db, { ...account, ...changed }, new Headers())).not.toBe(scope);
  });
  it('separates active, expired, malformed and suspended modes from real account context', async () => {
    const base = await browserViewScope(db, account, new Headers());
    const signed = mode();
    const active = await browserViewScope(db, account, signed);
    const invalid = await browserViewScope(db, account, new Headers({ cookie: 'sharetab-impersonate=bad' }));
    expect(new Set([base, active, invalid]).size).toBe(3);
    expect(await browserViewScope(db, account, signed)).toBe(active);
    expect(await browserViewScope(db, account, mode({ startedAt: new Date(Date.now() - 3600000).toISOString() }))).toBe(
      invalid,
    );
    target.mockResolvedValueOnce({ ...targetRow, suspendedAt: new Date() });
    expect(await browserViewScope(db, account, signed)).toBe(invalid);
    owner.mockRejectedValueOnce(Error('denied'));
    expect(await browserViewScope(db, account, signed)).toBe(invalid);
    expect(
      await browserViewScope(db, account, new Headers({ cookie: 'sharetab-impersonate=a; sharetab-impersonate=b' })),
    ).toBe(invalid);
  });
});

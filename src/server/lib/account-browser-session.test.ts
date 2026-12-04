import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { describe, it, expect, vi } from 'vitest';
import type { PrismaClient } from '@/generated/prisma/client';
import { parseBrowserPublicKey } from './browser-request-proof';
import { resolveAccountBrowserSession, revokeAccountBrowserSession } from './account-browser-session';

const now = new Date('2026-12-03T00:00:00Z');
function fixture() {
  const key = parseBrowserPublicKey(
    generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).publicKey.export({ format: 'jwk' }),
  );
  const id = randomUUID(),
    userId = 'qa-user';
  const user = {
    id: userId,
    name: 'QA',
    email: 'qa@example.ru',
    emailVerified: now,
    suspendedAt: null,
    isPlaceholder: false,
    sessionSecurityVersion: 3,
  };
  const row = {
    id,
    kind: 'ACCOUNT',
    userId,
    userSecurityVersion: 3,
    personId: null,
    guestSplitId: null,
    keyThumbprint: key.thumbprint,
    keyX: key.jwk.x,
    keyY: key.jwk.y,
    createdAt: new Date(now.getTime() - 1000),
    expiresAt: new Date(now.getTime() + 1000),
    revokedAt: null,
    user,
  };
  const marker = { protocolVersion: 2, migrationId: randomUUID(), invariantHash: 'a'.repeat(64) };
  const delegate = { findUnique: vi.fn().mockResolvedValue(row), updateMany: vi.fn().mockResolvedValue({ count: 1 }) };
  const cutover = { findUnique: vi.fn().mockResolvedValue(marker) };
  const store = { browserSession: delegate, sessionSecurityCutover: cutover } as unknown as Pick<
    PrismaClient,
    'browserSession' | 'sessionSecurityCutover'
  >;
  return {
    store,
    delegate,
    cutover,
    row,
    user,
    claims: { id: userId, browserSessionId: id, sessionSecurityVersion: 3 },
    key,
  };
}
describe('TASK-BILLOK-021 account browser-session persistence', () => {
  it('resolves a current account and its server-stored public key, not client-supplied key material', async () => {
    const f = fixture();
    expect(await resolveAccountBrowserSession(f.store, f.claims, now)).toMatchObject({
      id: f.row.id,
      user: f.user,
      publicKey: f.key.jwk,
      keyThumbprint: f.key.thumbprint,
      expiresAt: f.row.expiresAt,
    });
  });
  it('denies legacy JWTs, missing cutover and database failures', async () => {
    const f = fixture();
    await expect(
      resolveAccountBrowserSession(f.store, { ...f.claims, browserSessionId: undefined }, now),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(f.cutover.findUnique).not.toHaveBeenCalled();
    f.cutover.findUnique.mockResolvedValueOnce(null);
    await expect(resolveAccountBrowserSession(f.store, f.claims, now)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    f.delegate.findUnique.mockRejectedValueOnce(Error('DB'));
    await expect(resolveAccountBrowserSession(f.store, f.claims, now)).rejects.toThrow('DB');
  });
  it('denies expired, revoked, mismatched and suspended/placeholder sessions', async () => {
    const f = fixture();
    for (const patch of [
      { kind: 'GUEST' },
      { userId: 'other' },
      { guestSplitId: 'receipt' },
      { personId: randomUUID() },
      { userSecurityVersion: 2 },
      { revokedAt: now },
      { expiresAt: now },
      { createdAt: new Date(now.getTime() + 1) },
      { keyThumbprint: 'b'.repeat(64) },
      { user: { ...f.user, sessionSecurityVersion: 4 } },
      { user: { ...f.user, suspendedAt: now } },
      { user: { ...f.user, isPlaceholder: true } },
      { user: { ...f.user, emailVerified: null } },
      { user: { ...f.user, email: 'qa@example.com' } },
    ]) {
      f.delegate.findUnique.mockResolvedValueOnce({ ...f.row, ...patch });
      await expect(resolveAccountBrowserSession(f.store, f.claims, now)).rejects.toThrow();
    }
  });
  it('revokes only the specified verified account session', async () => {
    const f = fixture();
    await revokeAccountBrowserSession(f.store, { id: f.row.id, userId: f.user.id }, now);
    expect(f.delegate.updateMany).toHaveBeenCalledWith({
      where: { id: f.row.id, userId: f.user.id, kind: 'ACCOUNT', revokedAt: null },
      data: { revokedAt: now },
    });
  });
});

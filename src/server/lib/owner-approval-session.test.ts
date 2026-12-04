import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Prisma } from '@/generated/prisma/client';
import { bindingForAccount } from './account-session-binding';
import { lockOwnerApprovalSession } from './owner-approval-session';
const { lock } = vi.hoisted(() => ({ lock: vi.fn() }));
vi.mock('./verified-account-request', () => ({ lockLiveAccountSession: lock }));
const account = {
  id: '11111111-1111-4111-8111-111111111111',
  userId: 'owner',
  version: 2,
  keyThumbprint: 'a'.repeat(64),
};
const tx = {} as Prisma.TransactionClient;
beforeEach(() => {
  vi.stubEnv('AUTH_SECRET', 'qa-owner-binding-secret-only-for-unit-testing');
  lock.mockReset().mockResolvedValue(account);
});
afterEach(() => vi.unstubAllEnvs());
describe('transaction-local owner approval authority', () => {
  it('requires matching server binding and specific live account identity', async () => {
    const input = {
      userId: account.userId,
      account,
      sessionHash: bindingForAccount(account, 'billok:owner-approval:v2'),
    };
    await lockOwnerApprovalSession(tx, input, false);
    expect(lock).toHaveBeenCalledWith(tx, account);
    for (const changed of [
      { userId: 'other' },
      { sessionHash: '0'.repeat(64) },
      { account: { ...account, id: '22222222-2222-4222-8222-222222222222' } },
      { account: { ...account, version: 3 } },
      { account: { ...account, keyThumbprint: 'b'.repeat(64) } },
    ]) {
      await expect(lockOwnerApprovalSession(tx, { ...input, ...changed }, false)).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
    }
    await expect(lockOwnerApprovalSession(tx, input, true)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(lock).toHaveBeenCalledTimes(1);
    await lockOwnerApprovalSession(
      tx,
      { ...input, sessionHash: bindingForAccount(account, 'billok:upstream-session:v2') },
      true,
    );
    expect(lock).toHaveBeenCalledTimes(2);
  });
  it('propagates revoked-session denial and does not fall back to the proof hash', async () => {
    const input = {
      userId: account.userId,
      account,
      sessionHash: bindingForAccount(account, 'billok:owner-approval:v2'),
    };
    lock.mockRejectedValueOnce(Error('revoked'));
    await expect(lockOwnerApprovalSession(tx, input, false)).rejects.toThrow('revoked');
  });
});

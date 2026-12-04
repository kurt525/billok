import { describe, it, expect, vi } from 'vitest';
import type { PrismaClient } from '@/generated/prisma/client';
import { cleanupBrowserSecurity, createBrowserSecurityMaintenance } from './browser-session-maintenance';
function fixture() {
  const marker = {
    protocolVersion: 2,
    migrationId: '11111111-1111-4111-8111-111111111111',
    invariantHash: 'a'.repeat(64),
  };
  const query = vi.fn().mockResolvedValue([]);
  const find = vi.fn().mockResolvedValue(marker);
  const db = { $queryRaw: query, sessionSecurityCutover: { findUnique: find } } as unknown as PrismaClient;
  return { db, query, find };
}
describe('bounded browser security cleanup', () => {
  it('checks cutover and uses independent bounded locked deletion with retention margins', async () => {
    const f = fixture();
    f.query.mockResolvedValueOnce([{ proofId: 'p' }]).mockResolvedValueOnce([{ id: 's' }]);
    expect(await cleanupBrowserSecurity(f.db)).toEqual({ proofs: 1, sessions: 1 });
    expect(f.find).toHaveBeenCalledTimes(1);
    const [proofSql, proofRetention, proofBatch] = f.query.mock.calls[0]!;
    const [sessionSql, expiresRetention, revokedRetention, sessionBatch] = f.query.mock.calls[1]!;
    expect(proofSql.join('')).toContain('FOR UPDATE SKIP LOCKED');
    expect(proofSql.join('')).toContain('DELETE FROM "BrowserRequestProof"');
    expect(sessionSql.join('')).toContain('DELETE FROM "BrowserSession"');
    expect([proofRetention, proofBatch]).toEqual([300000, 1000]);
    expect([expiresRetention, revokedRetention, sessionBatch]).toEqual([86400000, 86400000, 1000]);
  });
  it('never cleans before migration; bounds each pass to twenty batches per table', async () => {
    const f = fixture();
    f.find.mockResolvedValueOnce(null);
    await expect(cleanupBrowserSecurity(f.db)).rejects.toThrow();
    expect(f.query).not.toHaveBeenCalled();
    f.query.mockResolvedValue(Array.from({ length: 1000 }, () => ({ id: 'test' })));
    expect(await cleanupBrowserSecurity(f.db)).toEqual({ proofs: 20000, sessions: 20000 });
    expect(f.query).toHaveBeenCalledTimes(40);
  });
  it('does not overlap local ticks and recovers after failure', async () => {
    const f = fixture();
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const cleanup = vi
      .fn()
      .mockImplementationOnce(async () => {
        await pending;
        throw Error('offline');
      })
      .mockResolvedValue({ proofs: 0, sessions: 0 });
    const tick = createBrowserSecurityMaintenance(cleanup);
    const first = tick(f.db);
    await tick(f.db);
    expect(cleanup).toHaveBeenCalledTimes(1);
    finish();
    await first;
    await tick(f.db);
    expect(cleanup).toHaveBeenCalledTimes(2);
  });
});

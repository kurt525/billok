import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@/generated/prisma/client';
import { cleanupConsumedInbox } from './upstream-inbox-cleanup';
import { createHash } from 'node:crypto';

afterEach(() => vi.unstubAllEnvs());
describe('очистка принятых контейнеров', () => {
  it('только после записи успешного импорта, повтор при сбое', async () => {
    vi.stubEnv('BILLOK_UPSTREAM_INBOX_ENABLED', '1');
    vi.stubEnv('BILLOK_UPSTREAM_INBOX_CLEANUP_ENABLED', '1');
    const bytes = Buffer.from('QA'),
      containerHash = createHash('sha256').update(bytes).digest('hex');
    const identity = { name: 'test.gpg', dev: 1, ino: 2, size: bytes.length };
    const accepted = vi.fn().mockResolvedValue(null);
    const reviewed = vi.fn().mockResolvedValue(null);
    const db = {
      upstreamAnalysisRequest: { findFirst: accepted },
      upstreamDecisionReviewRequest: { findFirst: reviewed },
    } as unknown as PrismaClient;
    const io = {
      list: vi.fn().mockResolvedValue([{ id: 'id', label: identity.name, bytes: bytes.length }]),
      read: vi.fn().mockResolvedValue({ bytes, containerHash, identity }),
      remove: vi.fn().mockResolvedValue(false),
    };
    await cleanupConsumedInbox(db, undefined, io);
    expect(io.remove).not.toHaveBeenCalled();
    accepted.mockResolvedValue({ id: 'accepted' });
    await cleanupConsumedInbox(db, 'other', io);
    expect(io.remove).not.toHaveBeenCalled();
    await cleanupConsumedInbox(db, 'id', io);
    expect(accepted).toHaveBeenLastCalledWith({
      where: { importedContainerHash: containerHash, consumedAt: { not: null } },
      select: { id: true },
    });
    expect(io.remove).toHaveBeenCalledWith(identity, containerHash);
    io.remove.mockResolvedValue(true);
    await cleanupConsumedInbox(db, undefined, io);
    expect(io.remove).toHaveBeenCalledTimes(2);
    accepted.mockResolvedValue(null);
    reviewed.mockResolvedValue({ id: 'reviewed' });
    await cleanupConsumedInbox(db, undefined, io);
    expect(reviewed).toHaveBeenLastCalledWith({
      where: { containerHash, consumedAt: { not: null } },
      select: { id: true },
    });
    expect(io.remove).toHaveBeenCalledTimes(3);
    vi.stubEnv('BILLOK_UPSTREAM_INBOX_CLEANUP_ENABLED', '0');
    await cleanupConsumedInbox(db, undefined, io);
    expect(io.remove).toHaveBeenCalledTimes(3);
  });
});

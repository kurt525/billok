import { createConnection } from 'node:net';
import type { PrismaClient } from '@/generated/prisma/client';
import { listIncomingPackages, readIncomingContainer } from './upstream-inbox';

type Identity = Awaited<ReturnType<typeof readIncomingContainer>>['identity'];
export async function requestInboxCleanup(identity: Identity, hash: string): Promise<boolean> {
  const request = JSON.stringify({ ...identity, hash });
  if (Buffer.byteLength(request) > 1024) return false;
  return new Promise((resolve) => {
    const socket = createConnection('/run/billok-inbox-cleanup/cleanup.sock');
    let body = '',
      finished = false;
    const finish = (ok: boolean) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), 3000);
    socket.on('error', () => finish(false));
    socket.on('close', () => finish(false));
    socket.on('connect', () => socket.end(request));
    socket.on('data', (data: Buffer) => {
      body += data.toString('ascii');
      if (body.length > 16) finish(false);
    });
    socket.on('end', () => finish(body === 'OK\n'));
  });
}

export async function cleanupConsumedInbox(
  db: PrismaClient,
  target?: string,
  io = { list: listIncomingPackages, read: readIncomingContainer, remove: requestInboxCleanup },
) {
  if (process.env.BILLOK_UPSTREAM_INBOX_ENABLED !== '1' || process.env.BILLOK_UPSTREAM_INBOX_CLEANUP_ENABLED !== '1')
    return;
  for (const item of await io.list()) {
    if (target && item.id !== target) continue;
    try {
      const file = await io.read(item.id);
      // The durable successful import is the authorization to remove these
      // exact encrypted bytes. Neither a preview nor a failed COMMIT qualifies.
      const accepted = await db.upstreamAnalysisRequest.findFirst({
        where: { importedContainerHash: file.containerHash, consumedAt: { not: null } },
        select: { id: true },
      });
      const reviewed = accepted
        ? null
        : await db.upstreamDecisionReviewRequest.findFirst({
            where: { containerHash: file.containerHash, consumedAt: { not: null } },
            select: { id: true },
          });
      if (accepted || reviewed) await io.remove(file.identity, file.containerHash);
    } catch {
      // File may have disappeared or changed. Next maintenance tick retries.
    }
  }
}

import { randomUUID } from 'node:crypto';
import type { PrismaClient } from '@/generated/prisma/client';
import { readRegistrationEmailConfig } from './auth-config';
import { sendBillokTransactionalEmail } from './transactional-email';
import { requireOwner } from './owner-access';
import { readBillokWebAuthnRelyingParty } from './webauthn-relying-party';
import { logger } from './logger';
import { readDiscoverySnapshot, moscowWeek } from './upstream-snapshot';
import {
  applyDiscoverySnapshot,
  enqueueUpstreamNotice,
  initializeUpstreamStorage,
  lockUpdates,
} from './upstream-storage';
import { readActiveGeneration } from './upstream-generation';
import { cleanupConsumedInbox } from './upstream-inbox-cleanup';

const LEASE_MS = 5 * 60_000;
type Env = Record<string, string | undefined>;
export async function deliverUpstreamNotice(
  db: PrismaClient,
  env: Env = process.env,
  now = new Date(),
  send = sendBillokTransactionalEmail,
) {
  const available = {
    deliveredAt: null,
    nextAttemptAt: { lte: now },
    OR: [{ leaseUntil: null }, { leaseUntil: { lte: now } }],
  };
  const row = await db.upstreamNotice.findFirst({ where: available, orderBy: { createdAt: 'asc' } });
  if (!row) return false;
  const leaseId = randomUUID();
  const leased = await db.upstreamNotice.updateMany({
    where: { id: row.id, ...available },
    data: { leaseId, leaseUntil: new Date(now.getTime() + LEASE_MS), attempts: { increment: 1 } },
  });
  if (leased.count !== 1) return false;
  try {
    await requireOwner(db, row.ownerId);
    const recipient = await db.user.findUniqueOrThrow({ where: { id: row.ownerId }, select: { email: true } });
    if (!recipient.email) throw new Error('NOTICE_OWNER');
    const config = readRegistrationEmailConfig(env);
    if (config.siteOrigin !== readBillokWebAuthnRelyingParty(env).origin) throw new Error('NOTICE_ORIGIN');
    await send({
      from: config.from,
      to: recipient.email,
      server: config.server,
      message: { subject: row.subject, text: row.text },
      errorMessage: 'Upstream notice delivery failed',
      timeouts: { connectionTimeout: 4000, greetingTimeout: 4000, socketTimeout: 6000 },
    });
    const ack = await db.upstreamNotice.updateMany({
      where: { id: row.id, leaseId, deliveredAt: null },
      data: { deliveredAt: new Date(), leaseId: null, leaseUntil: null },
    });
    if (ack.count !== 1) throw new Error('NOTICE_ACK');
    return true;
  } catch {
    // At-least-once delivery: an ambiguous SMTP disconnect can repeat a message.
    // Keep the durable row and SHA assignments; no terminal drop on SMTP failure.
    const delay = Math.min(24 * 3600000, 60_000 * 2 ** Math.min(row.attempts, 10));
    await db.upstreamNotice.updateMany({
      where: { id: row.id, leaseId, deliveredAt: null },
      data: { nextAttemptAt: new Date(Date.now() + delay), leaseId: null, leaseUntil: null },
    });
    logger.warn('upstream.notice_delivery_failed');
    return false;
  }
}

export async function expireUpstreamExchange(db: PrismaClient, now = new Date()) {
  await db.$transaction(async (tx) => {
    await lockUpdates(tx);
    const generation = await readActiveGeneration();
    const stale = generation
      ? { OR: [{ serverGeneration: null }, { serverGeneration: { not: generation.generation } }] }
      : {};
    await tx.upstreamCryptoOperation.deleteMany({
      where: { OR: [{ expiresAt: { lte: now } }, { kind: { in: ['import', 'export'] }, ...stale }] },
    });
    await tx.upstreamAnalysisRequest.updateMany({
      where: { consumedAt: null, expiresAt: { gt: now }, ...stale },
      data: { expiresAt: now },
    });
  });
}
let timer: ReturnType<typeof setInterval> | undefined;
let running = false;
let snapshotStatus: 'not_configured' | 'waiting' | 'ok' | 'error' = 'not_configured';
export function getUpstreamSnapshotStatus() {
  return snapshotStatus;
}

// No automatic crypto processing. Only the separately provisioned read-only
// discovery mount is polled. The collector does not receive database secrets.
export function startUpstreamMaintenance(db: PrismaClient, env: Env = process.env) {
  if (timer) return;
  const uid = env.BILLOK_UPSTREAM_SNAPSHOT_UID;
  snapshotStatus = uid === undefined ? 'not_configured' : 'waiting';
  async function tick() {
    if (running) return;
    running = true;
    try {
      await initializeUpstreamStorage(db);
      await expireUpstreamExchange(db);
      await cleanupConsumedInbox(db).catch(() => logger.warn('upstream.inbox_cleanup_failed'));
      if (uid !== undefined) {
        try {
          if (!/^\d{1,10}$/u.test(uid)) throw new Error('SNAPSHOT_UID');
          const snapshot = await readDiscoverySnapshot(Number(uid));
          await applyDiscoverySnapshot(db, snapshot);
          // The collector retains its last good snapshot on network failure.
          // Do not display a stale snapshot as a current successful check.
          const now = new Date();
          const expected = new Date(moscowWeek(now) + 'T05:00:00Z');
          snapshotStatus =
            now.getTime() >= expected.getTime() + 30 * 60_000 && new Date(snapshot.checkedAt) < expected
              ? 'error'
              : 'ok';
        } catch {
          if (snapshotStatus !== 'error') logger.warn('upstream.snapshot_rejected');
          snapshotStatus = 'error';
        }
      }
      await enqueueUpstreamNotice(db);
      await deliverUpstreamNotice(db, env);
    } catch {
      logger.warn('upstream.maintenance_failed');
    } finally {
      running = false;
    }
  }
  timer = setInterval(() => void tick(), 60_000);
  timer.unref();
  void tick();
}

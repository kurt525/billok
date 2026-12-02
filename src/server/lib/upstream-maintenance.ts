import { createHash, randomUUID } from 'node:crypto';
import type { PrismaClient } from '@/generated/prisma/client';
import { readRegistrationEmailConfig } from './auth-config';
import { sendBillokTransactionalEmail } from './transactional-email';
import { requireOwner } from './owner-access';
import { readBillokWebAuthnRelyingParty } from './webauthn-relying-party';
import { logger } from './logger';
import { readDiscoverySnapshot } from './upstream-snapshot';
import { readImplementationSnapshot } from './upstream-implementation-contract';
import { applyImplementationSnapshot } from './upstream-implementation-storage';
import { snapshotUid } from './upstream-snapshot-status';
import {
  applyDiscoverySnapshot,
  enqueueUpstreamNotice,
  initializeUpstreamStorage,
  lockUpdates,
  lockUpdatesOwner,
} from './upstream-storage';
import {
  readActiveGeneration,
  readBootObservation,
  requireActiveGeneration,
  sameGeneration,
} from './upstream-generation';
import { withGenerationLease } from './upstream-generation-lease';
import { cryptoEnabled } from './upstream-crypto-client';
import { inspectServer } from './upstream-crypto-operations';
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

export async function enqueueBootRecoveryNotice(db: PrismaClient, now = new Date()) {
  if (!cryptoEnabled()) return null;
  const owner = await db.ownerBootstrap.findUnique({ where: { id: 1 }, select: { userId: true } });
  if (!owner) return null;
  const current = await readActiveGeneration();
  if (!current) return null;
  const observed = await readBootObservation(current);
  if (!observed) return null;
  // Stable event ID across ticks, process restarts and later rotations.
  const id = createHash('sha256')
    .update(JSON.stringify(['billok-boot-recovery-v1', observed.bootId, observed.generation]))
    .digest('hex');
  if (await db.upstreamNotice.findUnique({ where: { id }, select: { id: true } })) return null;
  return withGenerationLease(async () => {
    const verified = await requireActiveGeneration();
    if (!sameGeneration(current, verified)) return null;
    await inspectServer();
    return db.$transaction(
      async (tx) => {
        await lockUpdatesOwner(tx, owner.userId);
        if (!sameGeneration(verified, await requireActiveGeneration())) return null;
        if (await tx.upstreamNotice.findUnique({ where: { id }, select: { id: true } })) return null;
        const again = await readBootObservation(verified);
        if (!sameGeneration(observed, again)) return null;
        await tx.upstreamNotice.create({
          data: {
            id,
            ownerId: owner.userId,
            nextAttemptAt: now,
            subject: 'BillOK — защищённый обмен восстановлен',
            text:
              'После перезагрузки VPS BillOK автоматически создал новый комплект OpenPGP.\n' +
              'Активация: ' +
              new Date(observed.activatedAt * 1000).toISOString() +
              ' (UTC).\n' +
              'Откройте закрытую панель «Обновления → Криптографические ключи», скачайте действующий открытый сертификат и независимо сверьте полные отпечатки в Kleopatra. ' +
              'Незавершённые запросы и контейнеры прежнего поколения нужно сформировать заново. Личный ключ владельца и Passkey сохраняются. ' +
              'Это уведомление не подтверждает доверие к открытому ключу; используйте независимый доверенный канал.',
          },
        });
        return id;
      },
      { timeout: 30000 },
    );
  });
}

export async function expireUpstreamExchange(db: PrismaClient, now = new Date()) {
  await db.$transaction(async (tx) => {
    await lockUpdates(tx);
    const generation = await readActiveGeneration();
    const stale = generation
      ? { OR: [{ serverGeneration: null }, { serverGeneration: { not: generation.generation } }] }
      : {};
    await tx.upstreamCryptoOperation.deleteMany({
      where: { OR: [{ expiresAt: { lte: now } }, { kind: { in: ['import', 'export', 'decision_review'] }, ...stale }] },
    });
    await tx.upstreamDecisionReviewRequest.deleteMany({
      where: {
        consumedAt: null,
        ...(generation
          ? { OR: [{ expiresAt: { lte: now } }, { serverGeneration: { not: generation.generation } }] }
          : {}),
      },
    });
    await tx.upstreamAnalysisRequest.updateMany({
      where: { consumedAt: null, expiresAt: { gt: now }, ...stale },
      data: { expiresAt: now },
    });
  });
}
let timer: ReturnType<typeof setInterval> | undefined;
let running = false;
// No automatic crypto processing. Only the separately provisioned read-only
// discovery mount is polled. The collector does not receive database secrets.
export function startUpstreamMaintenance(db: PrismaClient, env: Env = process.env) {
  if (timer) return;
  const uid = env.BILLOK_UPSTREAM_SNAPSHOT_UID;
  // Local state is only for log deduplication, never the API status.
  let snapshotWarning = false;
  let implementationWarning = false;
  async function tick() {
    if (running) return;
    running = true;
    try {
      await initializeUpstreamStorage(db);
      await expireUpstreamExchange(db);
      await cleanupConsumedInbox(db).catch(() => logger.warn('upstream.inbox_cleanup_failed'));
      if (uid !== undefined) {
        try {
          const snapshot = await readDiscoverySnapshot(snapshotUid(uid));
          await applyDiscoverySnapshot(db, snapshot);
          snapshotWarning = false;
        } catch {
          if (!snapshotWarning) logger.warn('upstream.snapshot_rejected');
          snapshotWarning = true;
        }
      }
      if (uid !== undefined) {
        try {
          await applyImplementationSnapshot(db, await readImplementationSnapshot(snapshotUid(uid)));
          implementationWarning = false;
        } catch {
          if (!implementationWarning) logger.warn('upstream.implementation_snapshot_rejected');
          implementationWarning = true;
        }
      }
      await enqueueUpstreamNotice(db);
      await enqueueBootRecoveryNotice(db).catch(() => logger.warn('upstream.boot_notice_deferred'));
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

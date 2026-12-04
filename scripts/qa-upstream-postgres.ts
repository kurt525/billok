import { bindingForAccount } from '../src/server/lib/account-session-binding';
import { createAccountBrowserSession } from '../src/server/lib/account-browser-session';
import { parseBrowserPublicKey } from '../src/server/lib/browser-request-proof';
import type { VerifiedBrowserEnrollment } from '../src/server/lib/browser-enrollment';
/** Real transaction/lease regressions on the disposable local QA database only.
 * Cryptographic verification is NOT simulated as a production endpoint. Here
 * an isolated test inserts a synthetic approval row solely to test redemption,
 * exact binding, rollback and decision preservation in PostgreSQL.
 */
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID, generateKeyPairSync } from 'node:crypto';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../src/generated/prisma/client';
import { assertDisposableQaDatabase } from './qa-fixture-database';
import {
  applyDiscoverySnapshot,
  commitVerifiedUpstreamAnalysis,
  enqueueUpstreamNotice,
  exportUpstreamRelease,
  issueUpstreamRequest,
  initializeUpstreamStorage,
  updateUpstreamDecision,
} from '../src/server/lib/upstream-storage';
import { parseDiscoverySnapshot, addDays, moscowWeek } from '../src/server/lib/upstream-snapshot';
import { decisionCardId } from '../src/server/lib/upstream-review-decisions';
import { upstreamImportApprovalTarget } from '../src/server/lib/upstream-import-approval';
import { deliverUpstreamNotice } from '../src/server/lib/upstream-maintenance';

const digest = (data: Uint8Array | string) => createHash('sha256').update(data).digest('hex');
let stage = 'start';
async function main() {
  const url = assertDisposableQaDatabase(process.env);
  if (process.env.BILLOK_QA_DISPOSABLE_DB !== 'I_ACKNOWLEDGE_DISPOSABLE_DB') throw new Error('QA gate');
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }), errorFormat: 'minimal' });
  try {
    assert.equal(await db.upstreamRelease.count(), 0, 'Fresh isolated schema required');
    stage = 'legacy_data';
    const before = await db.user.findUniqueOrThrow({ where: { email: 'preserved-task013@mail.ru' } });
    assert.equal(before.name, 'Данные до миграции');
    stage = 'owner_fixture';
    const owner = await db.user.create({
      data: { email: 'owner-upstream-qa@mail.ru', name: 'QA owner', emailVerified: new Date() },
    });
    const ordinary = await db.user.create({
      data: { email: 'ordinary-upstream-qa@mail.ru', emailVerified: new Date() },
    });
    const key = await db.passkeyCredential.create({
      data: {
        userId: owner.id,
        credentialId: randomBytes(32).toString('base64url'),
        publicKey: Buffer.from([1, 2, 3]),
        deviceType: 'singleDevice',
      },
    });
    await db.ownerBootstrap.create({ data: { id: 1, userId: owner.id, completedAt: new Date() } });
    // Only the disposable QA database passed the explicit gate above.
    if (!process.env.AUTH_SECRET && !process.env.NEXTAUTH_SECRET)
      process.env.AUTH_SECRET = randomBytes(32).toString('hex');
    await db.sessionSecurityCutover.upsert({
      where: { id: 1 },
      update: {},
      create: { id: 1, protocolVersion: 2, migrationId: randomUUID(), auditCounts: {}, invariantHash: 'a'.repeat(64) },
    });
    const publicKey = parseBrowserPublicKey(
      generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).publicKey.export({ format: 'jwk' }),
    );
    const enrollment = {
      keyX: publicKey.jwk.x,
      keyY: publicKey.jwk.y,
      keyThumbprint: publicKey.thumbprint,
    } as VerifiedBrowserEnrollment;
    const browserSessionId = await db.$transaction((tx) =>
      createAccountBrowserSession(tx, {
        userId: owner.id,
        version: owner.sessionSecurityVersion,
        enrollment,
        now: new Date(),
      }),
    );
    const account = {
      id: browserSessionId,
      userId: owner.id,
      version: owner.sessionSecurityVersion,
      keyThumbprint: publicKey.thumbprint,
    };
    stage = 'initial_release';
    await initializeUpstreamStorage(db);
    await initializeUpstreamStorage(db);
    assert.equal(await db.upstreamDiscovery.count({ where: { releaseId: 'initial' } }), 54);
    const now = new Date();
    const day = addDays(moscowWeek(now), -7);
    const billokSha = 'b'.repeat(40);
    const sha = 'a'.repeat(40);
    const checkedAt = now.toISOString();
    const row = {
      sha,
      upstreamPr: 10,
      upstreamSubject: 'fix: QA',
      committedAt: day + 'T09:00:00Z',
      discoveredAt: checkedAt,
      late: false,
    };
    const source = {
      schemaVersion: 1,
      documentType: 'billok-upstream-discovery',
      checkedAt,
      upstreamSha: 'c'.repeat(40),
      billokSha,
      weeks: [{ releaseId: day, endDate: addDays(day, 6), checkedAt, items: [row] }],
    };
    const encode = (data: unknown) => Buffer.from(JSON.stringify(data));
    stage = 'snapshot';
    const snapshot = parseDiscoverySnapshot(encode(source), now);
    assert.equal(await applyDiscoverySnapshot(db, snapshot), true);
    assert.equal(await applyDiscoverySnapshot(db, snapshot), false);
    await assert.rejects(applyDiscoverySnapshot(db, { ...snapshot, snapshotHash: '0'.repeat(64) }));
    const later = new Date(now.getTime() + 1000).toISOString();
    await assert.rejects(
      applyDiscoverySnapshot(
        db,
        parseDiscoverySnapshot(
          encode({ ...source, checkedAt: later, weeks: [{ ...source.weeks[0], checkedAt: later, items: [] }] }),
          now,
        ),
      ),
    );
    assert.equal(await db.upstreamDiscovery.count({ where: { releaseId: day } }), 1);
    stage = 'notice_queue';
    const queued = await Promise.all([enqueueUpstreamNotice(db), enqueueUpstreamNotice(db)]);
    assert.equal(queued.filter(Boolean).length, 1);
    assert.equal(await db.upstreamNotice.count(), 1);
    const config = {
      NEXTAUTH_URL: 'https://billok.ru',
      EMAIL_SERVER_HOST: 'mail.hosting.reg.ru',
      EMAIL_SERVER_PORT: '587',
      EMAIL_SERVER_USER: 'noreply@billok.ru',
      EMAIL_SERVER_PASSWORD: 'qa-fake-not-used',
      EMAIL_FROM: 'noreply@billok.ru',
    };
    stage = 'notice_delivery';
    let calls = 0;
    assert.equal(
      await deliverUpstreamNotice(db, config, new Date(), async () => {
        calls++;
        throw new Error('QA SMTP failure');
      }),
      false,
    );
    assert.equal(await db.upstreamNotice.count({ where: { deliveredAt: null } }), 1);
    await db.upstreamNotice.updateMany({ data: { nextAttemptAt: new Date(0) } });
    const delivered = await Promise.all([
      deliverUpstreamNotice(db, config, new Date(), async (input) => {
        calls++;
        assert.equal(input.to, owner.email);
        assert.ok(input.message.text.includes(sha));
      }),
      deliverUpstreamNotice(db, config, new Date(), async () => {
        calls++;
      }),
    ]);
    assert.equal(delivered.filter(Boolean).length, 1);
    assert.equal(calls, 2);
    assert.equal(await enqueueUpstreamNotice(db), null);
    await assert.rejects(issueUpstreamRequest(db, ordinary.id, day, billokSha));
    stage = 'request';
    const request = await issueUpstreamRequest(db, owner.id, day, billokSha);
    assert.equal((await issueUpstreamRequest(db, owner.id, day, billokSha)).requestId, request.requestId);
    const card = {
      upstreamShas: [sha],
      titleRu: 'Проверка',
      descriptionRu: 'Описание',
      billokStateRu: 'Состояние',
      evidenceRu: '-',
      benefitRu: '-',
      risksRu: '-',
      componentsRu: '-',
      migrationRu: '-',
      recommendation: 'candidate',
      recommendationReasonRu: 'Проверка',
    };
    async function packageFor(req: typeof request, titleRu: string, recommendation = 'candidate') {
      const current = await db.upstreamRelease.findUniqueOrThrow({ where: { id: day } });
      const json = encode({
        schemaVersion: 1,
        documentType: 'billok-upstream-analysis',
        requestId: req.requestId,
        releaseId: day,
        billokSha,
        items: [{ ...card, titleRu, recommendation }],
      });
      const hash = digest(json);
      const binding = {
        requestId: req.requestId,
        operationId: randomBytes(16).toString('hex'),
        keyRevision: 1,
        releaseId: day,
        releaseRevision: current.revision,
        billokSha,
        fileHash: hash,
        signerFingerprint: 'd'.repeat(40),
        signerPrimaryFingerprint: '1'.repeat(40),
        recipientFingerprint: '2'.repeat(40),
        recipientPrimaryFingerprint: '3'.repeat(40),
        containerHash: 'e'.repeat(64),
        envelopeVersion: 1 as const,
      };
      const token = randomBytes(32).toString('base64url');
      const sessionHash = bindingForAccount(account, 'billok:upstream-session:v2');
      await db.ownerPasskeyActionProof.create({
        data: {
          userId: owner.id,
          tokenHash: digest(token),
          action: 'UPSTREAM_IMPORT',
          ownerActionTargetId: upstreamImportApprovalTarget(binding),
          signerCredentialRowId: key.id,
          sessionBindingHash: sessionHash,
          sessionSecurityVersion: owner.sessionSecurityVersion,
          expiresAt: new Date(Date.now() + 120000),
        },
      });
      return {
        ownerId: owner.id,
        sessionHash,
        account,
        approvalToken: token,
        binding,
        verifiedJson: json,
        verifiedChecksum: hash,
        currentBillokSha: billokSha,
      };
    }
    stage = 'import';
    const input = await packageFor(request, 'Первый анализ');
    await assert.rejects(
      commitVerifiedUpstreamAnalysis(db, {
        ...input,
        binding: { ...input.binding, containerHash: '0'.repeat(64) },
      }),
    );
    assert.equal(await db.upstreamCard.count(), 0);
    const attempts = await Promise.allSettled([
      commitVerifiedUpstreamAnalysis(db, input),
      commitVerifiedUpstreamAnalysis(db, input),
    ]);
    assert.equal(attempts.filter((a) => a.status === 'fulfilled').length, 1);
    assert.equal(await db.upstreamAnalysisRevision.count(), 1);
    const cardId = decisionCardId(day, [sha]);
    stage = 'decision';
    const decision = {
      cardId,
      expectedRevision: 0,
      expectedAnalysisRevision: 1,
      decision: 'accepted' as const,
      comment: 'Согласовано',
      acknowledgeLinkedTask: false,
    };
    await assert.rejects(updateUpstreamDecision(db, ordinary.id, decision));
    const votes = await Promise.allSettled([
      updateUpstreamDecision(db, owner.id, decision),
      updateUpstreamDecision(db, owner.id, { ...decision, decision: 'rejected' }),
    ]);
    assert.equal(votes.filter((r) => r.status === 'fulfilled').length, 1);
    const saved = await db.upstreamDecision.findUniqueOrThrow({ where: { cardId } });
    assert.equal(saved.revision, 1);
    assert.equal(await db.upstreamDecisionEvent.count(), 1);
    stage = 'reimport';
    const next = await issueUpstreamRequest(db, owner.id, day, billokSha);
    const second = await packageFor(next, 'Дополненный анализ');
    await commitVerifiedUpstreamAnalysis(db, second);
    assert.equal(await db.upstreamAnalysisRevision.count(), 2);
    assert.deepEqual(await db.upstreamDecision.findUniqueOrThrow({ where: { cardId } }), saved);
    assert.equal(await db.upstreamDecisionEvent.count(), 1);
    stage = 'recommendation_race';
    const excludedRequest = await issueUpstreamRequest(db, owner.id, day, billokSha);
    const excluded = await packageFor(excludedRequest, 'Неприменимо', 'excluded');
    const race = await Promise.allSettled([
      commitVerifiedUpstreamAnalysis(db, excluded),
      updateUpstreamDecision(db, owner.id, {
        ...decision,
        expectedRevision: 1,
        expectedAnalysisRevision: 2,
        decision: 'deferred',
        comment: 'Одновременный голос',
      }),
    ]);
    assert.equal(race.filter((row) => row.status === 'fulfilled').length, 1);
    // If the vote won, its release revision invalidates the concurrent import.
    // Retry via a new request and keep the actually committed vote.
    if (race[0]?.status === 'rejected') {
      const retryRequest = await issueUpstreamRequest(db, owner.id, day, billokSha);
      await commitVerifiedUpstreamAnalysis(db, await packageFor(retryRequest, 'Неприменимо', 'excluded'));
    }
    const afterRace = await db.upstreamDecision.findUniqueOrThrow({ where: { cardId } });
    assert.equal(await db.upstreamAnalysisRevision.count(), 3);
    const historyCount = await db.upstreamDecisionEvent.count();
    await assert.rejects(
      updateUpstreamDecision(db, owner.id, {
        ...decision,
        expectedRevision: afterRace.revision,
        expectedAnalysisRevision: 3,
        decision: 'accepted',
        comment: 'Запрещённый голос',
      }),
    );
    assert.deepEqual(await db.upstreamDecision.findUniqueOrThrow({ where: { cardId } }), afterRace);
    assert.equal(await db.upstreamDecisionEvent.count(), historyCount);
    stage = 'export';
    const exported = await exportUpstreamRelease(db, owner.id, day);
    const parsed = JSON.parse(exported);
    assert.equal(parsed.items[0].decision, afterRace.value);
    assert.equal(parsed.items[0].analysisRevision, 3);
    assert.equal(parsed.items[0].recommendation, 'excluded');
    assert.equal(parsed.items[0].decisionRevision, afterRace.revision);
    assert.ok(!exported.includes(owner.id));
    assert.ok(!exported.includes(owner.email));
    await assert.rejects(exportUpstreamRelease(db, ordinary.id, day));
    assert.equal((await db.user.findUniqueOrThrow({ where: { id: before.id } })).name, 'Данные до миграции');
    console.log('BILLOK_UPSTREAM_POSTGRES=PASS');
  } finally {
    await db.$disconnect();
  }
}
main().catch((error: unknown) => {
  const code =
    error &&
    typeof error === 'object' &&
    'code' in error &&
    typeof error.code === 'string' &&
    /^[A-Z0-9_]{1,40}$/u.test(error.code)
      ? error.code
      : 'unknown';
  console.error('BILLOK_UPSTREAM_POSTGRES=FAIL', stage, code);
  process.exitCode = 1;
});

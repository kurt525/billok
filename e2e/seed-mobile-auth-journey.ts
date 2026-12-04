import { registrationEmailProofHash } from '../src/server/lib/registration-email-proof';
/**
 * Fixtures only for the disposable PostgreSQL created by BillOK Chromium CI.
 * No secrets or test accounts are written to the normal deployment.
 */
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../src/generated/prisma/client';
import { assertDisposableQaDatabase } from '../scripts/qa-fixture-database';
import { initializeFreshQaSessionSecurity } from '../scripts/qa-fresh-session-security';
import { hashEmailVerificationToken } from '../src/server/lib/email-verification-token';
import { SYSTEM_INVITE_TTL_MS } from '../src/server/lib/system-invite-lifetime';
import { EXTRA_MOBILE_PASSKEY_RESERVE } from './qa-passkey-reserve';
import { decisionCardId } from '../src/server/lib/upstream-review-decisions';

async function main() {
  const url = assertDisposableQaDatabase(process.env);

  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url.toString() }) });
  const unique = randomBytes(8).toString('hex');
  const ruCode = 'qa-ru-' + unique;
  const suCode = 'qa-su-' + unique;
  const expiredToken = 'E'.repeat(43);
  const passkeyFile = process.env.BILLOK_QA_PASSKEY_FILE;
  if (!passkeyFile) throw new Error('Disposable passkey fixture file is required');

  try {
    await initializeFreshQaSessionSecurity(db, process.env);
    await db.systemSetting.upsert({
      where: { key: 'registrationMode' },
      update: { value: 'invite-only' },
      create: { key: 'registrationMode', value: 'invite-only' },
    });
    // Invite-only QA accounts must use the same strict seven-day expiry
    // as administrator-created invitations (Issue #1 6.2).
    const expiresAt = new Date(Date.now() + SYSTEM_INVITE_TTL_MS);
    await db.systemInvite.createMany({
      data: [
        { code: ruCode, expiresAt },
        { code: suCode, expiresAt },
      ],
    });
    const pending = await db.user.create({
      data: {
        name: 'Истёкшая регистрация QA',
        email: 'expired-' + unique + '@mail.ru',
        emailVerified: null,
        registrationEmailVerificationRequired: true,
      },
    });
    await db.emailVerificationRequest.create({
      data: {
        userId: pending.id,
        tokenHash: hashEmailVerificationToken(expiredToken),
        emailHash: registrationEmailProofHash(pending.email),
        expiresAt: new Date(Date.now() - 60_000),
      },
    });

    // Real P-256 keys: the disposable browser tests sign genuine WebAuthn assertions.
    // Private keys are written ONLY to a short-lived CI fixture file.
    const passkeys: Record<
      string,
      {
        userHandle: string;
        credentials: { id: string; privateKey: string; rowId: string }[];
      }
    > = {};
    for (const [alias, email, count] of [
      ['alice', 'alice@qa.billok.ru', 150 + EXTRA_MOBILE_PASSKEY_RESERVE],
      ['bob', 'bob@qa.billok.ru', 70 + EXTRA_MOBILE_PASSKEY_RESERVE],
      ['charlie', 'charlie@qa.billok.ru', 40 + EXTRA_MOBILE_PASSKEY_RESERVE],
      ['recovery', 'recovery@mail.ru', 1],
      ['owner-qa', 'owner-qa@mail.ru', 3],
      ['login-probe', 'login-probe@mail.ru', 1],
      ['member-manage', 'member-manage@mail.ru', 1],
      ['email-change', 'email-change@mail.ru', 1],
      ['owner-users-target', 'owner-users-target@mail.ru', 1],
    ] as const) {
      const user =
        alias === 'recovery' ||
        alias === 'owner-qa' ||
        alias === 'login-probe' ||
        alias === 'member-manage' ||
        alias === 'email-change' ||
        alias === 'owner-users-target'
          ? await db.user.create({
              data: {
                name: 'Восстановление QA',
                email,
                emailVerified: new Date(),
                registrationEmailVerificationRequired: true,
                webAuthnUserHandle: randomBytes(32).toString('base64url'),
              },
              select: { id: true, webAuthnUserHandle: true },
            })
          : await db.user.update({
              where: { email },
              data: { emailVerified: new Date(), webAuthnUserHandle: randomBytes(32).toString('base64url') },
              select: { id: true, webAuthnUserHandle: true },
            });
      if (alias === 'recovery') {
        // A real expired recovery token, separate from invitation confirmation.
        // Never used on production or by other test accounts.
        await db.passkeyRecoveryRequest.create({
          data: {
            userId: user.id,
            tokenHash: hashEmailVerificationToken('R'.repeat(43)),
            emailHash: createHash('sha256').update(email).digest('hex'),
            expiresAt: new Date(Date.now() - 60_000),
            createdAt: new Date(Date.now() - 2 * 60 * 60_000),
          },
        });
      }
      const credentials: { id: string; privateKey: string; rowId: string }[] = [];
      for (let i = 0; i < count; i++) {
        const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
        const jwk = publicKey.export({ format: 'jwk' });
        const x = Buffer.from(jwk.x!, 'base64url');
        const y = Buffer.from(jwk.y!, 'base64url');
        // COSE_Key: EC2 / ES256 / P-256 / x / y (RFC 9052, RFC 9053).
        const cose = Buffer.concat([
          Buffer.from([0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21, 0x58, 0x20]),
          x,
          Buffer.from([0x22, 0x58, 0x20]),
          y,
        ]);
        const credentialId = randomBytes(32).toString('base64url');
        const stored = await db.passkeyCredential.create({
          data: {
            userId: user.id,
            credentialId,
            publicKey: cose,
            signCount: BigInt(0),
            deviceType: 'singleDevice',
            backedUp: false,
            transports: ['internal'],
          },
        });
        credentials.push({
          id: credentialId,
          privateKey: privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'),
          rowId: stored.id,
        });
      }
      if (alias === 'owner-qa') {
        // Only this isolated QA database has a completed owner singleton.
        // Auth.js does not have a bootstrap or impersonation test bypass.
        // The disposable fixture respects the SAME two-phase invariants
        // as production bootstrap: pending singleton first, then an active
        // verified owner with already-registered Passkeys.
        await db.ownerBootstrap.create({ data: { id: 1, userId: user.id } });
        await db.ownerBootstrap.update({
          where: { id: 1 },
          data: { completedAt: new Date() },
        });
        // A separate historic synthetic release for genuine browser voting.
        // Never modify the initial 54 upstream discoveries or enable crypto
        // in the normal Mobile Chromium CI application.
        const releaseId = '2000-01-01';
        const upstreamSha = 'f'.repeat(40);
        const cardId = decisionCardId(releaseId, [upstreamSha]);
        const requestId = 'e'.repeat(32);
        const at = new Date();
        await db.$transaction(async (tx) => {
          await tx.upstreamRelease.create({
            data: { id: releaseId, startDate: releaseId, endDate: '2000-01-07', checkedAt: at, revision: 1 },
          });
          await tx.upstreamAnalysisRequest.create({
            data: {
              id: requestId,
              ownerId: user.id,
              releaseId,
              releaseRevision: 0,
              billokSha: 'a'.repeat(40),
              upstreamShas: [upstreamSha],
              expiresAt: at,
              consumedAt: at,
              importedHash: 'a'.repeat(64),
            },
          });
          await tx.upstreamCard.create({
            data: {
              id: cardId,
              releaseId,
              analysisRevision: 1,
              decision: { create: {} },
              analyses: {
                create: {
                  revision: 1,
                  billokSha: 'a'.repeat(40),
                  fileHash: 'a'.repeat(64),
                  requestId,
                  titleRu: 'Проверка голосования QA',
                  descriptionRu: 'Отдельная тестовая карточка мобильного интерфейса.',
                  billokStateRu: 'Тестовое состояние',
                  evidenceRu: '-',
                  benefitRu: '-',
                  risksRu: '-',
                  componentsRu: '-',
                  migrationRu: '-',
                  recommendation: 'candidate',
                  recommendationReasonRu: 'Тестовое обоснование',
                },
              },
            },
          });
          await tx.upstreamDiscovery.create({
            data: {
              sha: upstreamSha,
              releaseId,
              cardId,
              upstreamSubject: 'Synthetic mobile UI fixture',
              discoveredAt: at,
            },
          });
        });
        await db.passkeyRecoveryRequest.create({
          data: {
            userId: user.id,
            tokenHash: hashEmailVerificationToken('O'.repeat(43)),
            emailHash: createHash('sha256').update(email).digest('hex'),
            expiresAt: new Date(Date.now() - 60_000),
            createdAt: new Date(Date.now() - 2 * 60 * 60_000),
          },
        });
      }
      passkeys[alias] = { userHandle: user.webAuthnUserHandle!, credentials };
    }
    writeFileSync(passkeyFile, JSON.stringify(passkeys), { mode: 0o600 });
    process.stdout.write('BILLOK_QA_AUTH_INVITE_RU=' + ruCode + '\n');
    process.stdout.write('BILLOK_QA_AUTH_INVITE_SU=' + suCode + '\n');
    process.stdout.write('BILLOK_QA_EXPIRED_CONFIRM=' + expiredToken + '\n');
  } finally {
    await db.$disconnect();
  }
}
main().catch((error: unknown) => {
  console.error('Disposable auth journey fixtures failed:', error instanceof Error ? error.message : 'unknown error');
  process.exitCode = 1;
});

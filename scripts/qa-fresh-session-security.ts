import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import type { PrismaClient } from '../src/generated/prisma/client';
import { assertDisposableQaDatabase } from './qa-fixture-database';

// Fresh-schema QA is not an upgrade. Never use this fixture initializer for
// an existing application database or to represent a production migration.
export async function initializeFreshQaSessionSecurity(db: PrismaClient, env: Record<string, string | undefined>) {
  assertDisposableQaDatabase(env);
  const identity = await db.$queryRaw<{ database: string; account: string }[]>`
    SELECT current_database() AS database, current_user AS account
  `;
  assert.deepEqual(identity, [{ database: 'billokqa', account: 'billokqa' }]);
  await db.$transaction(async (tx) => {
    const counts = {
      accountSessions: await tx.session.count(),
      browserSessions: await tx.browserSession.count(),
      browserProofs: await tx.browserRequestProof.count(),
      loginTickets: await tx.passkeyLoginTicket.count(),
      webauthnChallenges: await tx.webAuthnChallenge.count(),
      guestReceipts: await tx.guestSplit.count(),
      markers: await tx.sessionSecurityCutover.count(),
    };
    assert(
      Object.values(counts).every((count) => count === 0),
      'Fresh isolated session schema required',
    );
    const invariantHash = createHash('sha256').update(JSON.stringify(counts)).digest('hex');
    await tx.sessionSecurityCutover.create({
      data: {
        id: 1,
        protocolVersion: 2,
        migrationId: randomUUID(),
        invariantHash,
        auditCounts: { ...counts, freshQaSchema: true },
      },
    });
  });
}

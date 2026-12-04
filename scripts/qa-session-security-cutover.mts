// Real PostgreSQL 16 migration test. Only disposable local Unix-socket QA.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { randomBytes, randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { performSessionSecurityCutover } from './ops/session-security-cutover';
import { revealGuestPersonToken, sealGuestPersonToken } from '@/server/lib/guest-person-secret';
import { issueGuestShareLink, revealGuestShareLink } from '@/server/lib/guest-share-link';
import { guestSettlementDigest } from '@/server/lib/guest-settlement-lock';

const socket = process.env.BILLOK_TASK021_QA_SOCKET;
if (
  process.env.BILLOK_QA_FIXTURES !== '1' ||
  !socket ||
  !/^\/tmp\/billok-task021-pg-[A-Za-z0-9_-]+\/socket$/u.test(socket)
)
  throw new Error('DISPOSABLE_QA_REQUIRED');
const baselineFile = process.env.BILLOK_TASK021_BASELINE;
if (!baselineFile || !/^\/tmp\/billok-task021-pg-[A-Za-z0-9_-]+\/baseline.sql$/u.test(baselineFile))
  throw new Error('DISPOSABLE_QA_REQUIRED');
const client = new Client({
  host: socket,
  user: 'billokqa',
  database: 'billokqa',
  connectionTimeoutMillis: 5000,
  query_timeout: 45_000,
});
process.env.AUTH_SECRET = randomBytes(48).toString('hex');
delete process.env.NEXTAUTH_SECRET;
const ddl = await readFile('prisma/migrations/session_security_v2_schema.sql', 'utf8');
const run = () => performSessionSecurityCutover(client, { ddl, mode: 'qa' });
const query = async (sql: string, params?: unknown[]) => client.query(sql, params);
const scalar = async (sql: string, params?: unknown[]) => Object.values((await query(sql, params)).rows[0] ?? {})[0];
const pass = (name: string) => console.log(name + '=PASS');
const fresh = () => randomBytes(32).toString('base64url');

let phase = 'connect';
try {
  await client.connect();
  assert.equal(await scalar('SELECT current_database()'), 'billokqa');
  assert.match(String(await scalar('SHOW server_version_num')), /^16/);
  assert.equal(await scalar('SELECT inet_server_addr() IS NULL'), true);
  assert.equal(await scalar("SELECT count(*)::int FROM information_schema.tables WHERE table_schema='public'"), 0);
  await query(await readFile(baselineFile, 'utf8'));
  for (const name of [
    'guest_person_link_storage_guard',
    'guest_share_link_storage_guard',
    'user_email_ru_su_guard',
    'user_email_lower_unique',
    'owner_bootstrap_identity_guard',
  ])
    await query(await readFile('prisma/after-push/' + name + '.sql', 'utf8'));
  pass('QA_LEGACY_SCHEMA');
  phase = 'users';
  const owner = 'qa-owner',
    member = 'qa-member';
  await query(
    'INSERT INTO "User" (id,email,name,"emailVerified","sessionSecurityVersion","updatedAt") VALUES ($1,$2,$3,now(),7,now()),($4,$5,$6,now(),1,now())',
    [owner, 'owner@example.ru', 'QA Owner', member, 'member@example.ru', 'QA Member'],
  );
  phase = 'passkey';
  await query(
    'INSERT INTO "PasskeyCredential" (id,"userId","credentialId","publicKey","deviceType") VALUES ($1,$2,$3,$4,$5)',
    ['qa-passkey', owner, fresh(), randomBytes(32), 'singleDevice'],
  );
  phase = 'session';
  await query('INSERT INTO "Session" (id,"sessionToken","userId",expires) VALUES ($1,$2,$3,now()+interval \'1 day\')', [
    'qa-legacy-session',
    fresh(),
    owner,
  ]);
  phase = 'tickets';
  for (const consumed of [false, true]) {
    const key = consumed ? 'used' : 'unused';
    await query(
      'INSERT INTO "PasskeyLoginTicket" (id,"tokenHash","userId","expiresAt","consumedAt") VALUES ($1,$2,$3,now()+interval \'1 hour\',CASE WHEN $4::boolean THEN now() END)',
      ['ticket-' + key, randomBytes(32).toString('hex'), owner, consumed],
    );
    await query(
      'INSERT INTO "OwnerPasskeyActionProof" (id,"userId","tokenHash",action,"signerCredentialRowId","sessionBindingHash","sessionSecurityVersion","expiresAt","consumedAt") VALUES ($1,$2,$3,\'UPSTREAM_EXPORT\',\'qa-passkey\',$4,7,now()+interval \'1 hour\',CASE WHEN $5::boolean THEN now() END)',
      ['proof-' + key, owner, randomBytes(32).toString('hex'), randomBytes(32).toString('hex'), consumed],
    );
  }
  phase = 'challenges';
  for (const purpose of ['LOGIN', 'REGISTER', 'RECOVER', 'OWNER_APPROVAL']) {
    await query(
      'INSERT INTO "WebAuthnChallenge" (id,"challengeHash","bindingHash",purpose,"userId","expiresAt") VALUES ($1,$2,$3,$4::"WebAuthnChallengePurpose",$5,now()+interval \'1 hour\')',
      ['challenge-' + purpose, randomBytes(32).toString('hex'), randomBytes(32).toString('hex'), purpose, owner],
    );
  }
  phase = 'crypto';
  await query(
    'INSERT INTO "UpstreamCryptoOperation" (id,"ownerId","sessionHash",kind,"keyRevision",metadata,"expiresAt") VALUES ($1,$2,$3,\'export\',1,\'{}\',now()+interval \'1 hour\')',
    [randomBytes(16).toString('hex'), owner, randomBytes(32).toString('hex')],
  );
  phase = 'links';
  const ids = [randomUUID(), randomUUID(), randomUUID()] as const;
  const oldTokens = [fresh(), fresh()];
  const shared = issueGuestShareLink();
  const people = [
    {
      id: ids[0],
      name: 'QA owner',
      accountUserId: owner,
      personToken: sealGuestPersonToken(ids[0]!, oldTokens[0]!),
      tipCents: 20,
      personalLinkReadyAt: '2026-11-20T01:00:00Z',
      join: { key: randomUUID(), name: 'QA owner', expiresAt: Date.now() + 60_000 },
      saves: [{ key: 'save', hash: 'hash' }],
    },
    {
      id: ids[1],
      name: 'QA guest',
      guestSlotNumber: 1,
      personToken: sealGuestPersonToken(ids[1]!, oldTokens[1]!),
      tipCents: 17,
      paymentDeclaredAmountCents: 317,
      paymentReceivedTransfers: [{ id: randomUUID(), amountCents: 317 }],
      paymentReceiptNotification: { id: randomUUID(), readAt: '2026-11-20T01:00:00Z' },
      guestPushSubscriptions: [{ endpoint: 'https://example.invalid/qa', tokenBinding: 'old-token-binding' }],
      paymentDeclarationActionRequests: [{ id: randomUUID(), action: 'mark', at: '2026-11-20T01:00:00Z' }],
      personalLinkRotation: { requestKey: randomUUID(), rotatedAt: '2026-11-20T01:00:00Z', count: 3 },
    },
    { id: ids[2], name: 'QA unjoined', guestSlotNumber: 2 },
  ];
  const summary = [
    { personIndex: 0, total: 383, tip: 20 },
    { personIndex: 1, total: 317, tip: 17 },
    { personIndex: 2, total: 0, tip: 0 },
  ];
  const receiptData = {
    total: 700,
    subtotal: 663,
    tip: 37,
    currency: 'RUB',
    paymentSettlementLock: {
      version: 1,
      digest: guestSettlementDigest({ people, paidByIndex: 0, summary, receiptTotalCents: 700 }),
      lockedAt: '2026-11-20T01:00:00Z',
    },
  };
  phase = 'receipt';
  await query(
    'INSERT INTO "GuestSplit" (id,"shareToken","shareTokenSealed","receiptData",items,people,assignments,summary,"paidByIndex","userId","expiresAt","updatedAt") VALUES ($1,$2,$3,$4::jsonb,$5::jsonb,$6::jsonb,$7::jsonb,$8::jsonb,0,$9,now()+interval \'1 day\',now())',
    [
      'qa-receipt',
      shared.stored.shareToken,
      shared.stored.shareTokenSealed,
      JSON.stringify(receiptData),
      JSON.stringify([{ name: 'QA dish', quantity: 1, unitPrice: 663, totalPrice: 663 }]),
      JSON.stringify(people),
      JSON.stringify([{ itemIndex: 0, personIndices: [0, 1] }]),
      JSON.stringify(summary),
      owner,
    ],
  );
  // The number cannot round-trip through JS, but must be preserved in PG JSONB.
  phase = 'exact_number';
  await query(
    "UPDATE \"GuestSplit\" SET people=jsonb_set(people,'{1,legacyExactAuditNumber}','9007199254740993'::jsonb) WHERE id='qa-receipt'",
  );
  phase = 'presence';
  await query('INSERT INTO "GuestPresence" (id,"sessionId","personId","deviceId") VALUES ($1,$2,$3,$4)', [
    'qa-presence',
    'qa-receipt',
    ids[1],
    randomUUID(),
  ]);
  phase = 'snapshot';
  const before = await scalar('SELECT to_jsonb(t)::text FROM "GuestSplit" t WHERE id=\'qa-receipt\'');
  const priorVersion = () => scalar('SELECT "sessionSecurityVersion" FROM "User" WHERE id=\'qa-owner\'');
  const tableMissing = () => scalar('SELECT to_regclass(\'public."BrowserSession"\') IS NULL');
  // An authenticated-ciphertext failure must roll back even after prior DDL
  // and a version increment/rotation of the first participant.
  phase = 'corruption';
  const second = people[1]!.personToken!;
  const bad = second.slice(0, 5) + (second[5] === 'A' ? 'B' : 'A') + second.slice(6);
  await query(
    "UPDATE \"GuestSplit\" SET people=jsonb_set(people,'{1,personToken}',to_jsonb($1::text)) WHERE id='qa-receipt'",
    [bad],
  );
  const damaged = await scalar('SELECT to_jsonb(t)::text FROM "GuestSplit" t WHERE id=\'qa-receipt\'');
  await assert.rejects(run);
  assert.equal(await tableMissing(), true);
  assert.equal(await priorVersion(), 7);
  assert.equal(await scalar('SELECT to_jsonb(t)::text FROM "GuestSplit" t WHERE id=\'qa-receipt\''), damaged);
  await query(
    "UPDATE \"GuestSplit\" SET people=jsonb_set(people,'{1,personToken}',to_jsonb($1::text)) WHERE id='qa-receipt'",
    [second],
  );
  assert.equal(await scalar('SELECT to_jsonb(t)::text FROM "GuestSplit" t WHERE id=\'qa-receipt\''), before);
  pass('ROLLBACK_CORRUPTED_CIPHERTEXT');
  // Simulate an unexpected financial change by a trigger. The invariant
  // must reject and roll back every change, including the trigger's write.
  phase = 'drift';
  await query(
    'CREATE FUNCTION qa_financial_drift() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW."receiptData"=jsonb_set(NEW."receiptData",\'{total}\',\'701\'::jsonb); RETURN NEW; END $$; CREATE TRIGGER qa_financial_drift BEFORE UPDATE ON "GuestSplit" FOR EACH ROW EXECUTE FUNCTION qa_financial_drift();',
  );
  await assert.rejects(run, /CUTOVER_DATA_INVARIANT/);
  assert.equal(await tableMissing(), true);
  assert.equal(await priorVersion(), 7);
  assert.equal(await scalar('SELECT to_jsonb(t)::text FROM "GuestSplit" t WHERE id=\'qa-receipt\''), before);
  await query('DROP TRIGGER qa_financial_drift ON "GuestSplit"; DROP FUNCTION qa_financial_drift()');
  pass('ROLLBACK_FINANCIAL_INVARIANT');
  phase = 'migration';
  const applied = await run();
  assert.equal(applied.status, 'APPLIED');
  assert.deepEqual(applied.counts, {
    users: 2,
    guestLinks: 2,
    recoveryLinks: 2,
    guestReceipts: 1,
    sessions: 1,
    presence: 1,
    loginTickets: 1,
    challenges: 2,
    ownerProofs: 1,
    cryptoOperations: 1,
    emailChanges: 0,
  });
  assert.equal(await priorVersion(), 8);
  assert.equal(await scalar('SELECT count(*)::int FROM "Session"'), 0);
  assert.equal(await scalar('SELECT count(*)::int FROM "GuestPresence"'), 0);
  assert.equal(await scalar('SELECT count(*)::int FROM "UpstreamCryptoOperation"'), 0);
  assert.equal(await scalar('SELECT count(*)::int FROM "PasskeyCredential"'), 1);
  assert.equal(await scalar('SELECT count(*)::int FROM "PasskeyLoginTicket" WHERE "consumedAt" IS NOT NULL'), 1);
  assert.equal(await scalar('SELECT count(*)::int FROM "OwnerPasskeyActionProof" WHERE "consumedAt" IS NOT NULL'), 1);
  assert.equal(
    await scalar("SELECT count(*)::int FROM \"WebAuthnChallenge\" WHERE purpose::text IN ('REGISTER','RECOVER')"),
    2,
  );
  assert.equal(
    await scalar("SELECT count(*)::int FROM \"WebAuthnChallenge\" WHERE purpose::text IN ('LOGIN','OWNER_APPROVAL')"),
    0,
  );
  pass('ATOMIC_REVOKE_AND_PRESERVE_PASSKEY');
  phase = 'verify';
  const row = (
    await query(
      'SELECT people,"shareToken","shareTokenSealed","receiptData",summary,"paidByIndex" FROM "GuestSplit" WHERE id=\'qa-receipt\'',
    )
  ).rows[0];
  assert.equal(revealGuestShareLink(row), shared.token);
  for (let i = 0; i < 2; i++) {
    const p = row.people[i];
    assert.notEqual(revealGuestPersonToken(ids[i]!, p.personToken), oldTokens[i]);
    assert.equal(p.id, ids[i]);
    assert.equal(p.personalLinkCutoverRecovery, true);
    assert.equal(p.join, undefined);
    assert.equal(p.tipCents, people[i]!.tipCents);
  }
  assert.equal(row.people[2].personToken, undefined);
  assert.equal(row.people[2].personalLinkCutoverRecovery, undefined);
  assert.equal(row.people[1].personalLinkRotation.count, 3);
  assert.equal(row.people[1].paymentDeclaredAmountCents, 317);
  assert.deepEqual(row.people[0].saves, people[0]!.saves);
  assert.deepEqual(row.people[1].paymentReceivedTransfers, people[1]!.paymentReceivedTransfers);
  assert.equal(await scalar('SELECT people->1->>\'legacyExactAuditNumber\' FROM "GuestSplit"'), '9007199254740993');
  assert.equal(
    row.receiptData.paymentSettlementLock.digest,
    guestSettlementDigest({
      people: row.people,
      paidByIndex: row.paidByIndex,
      summary: row.summary,
      receiptTotalCents: 700,
    }),
  );
  pass('PERSONAL_LINK_ROTATION_AND_EXACT_FINANCIAL_HISTORY');
  phase = 'repeat';
  const after = await scalar('SELECT to_jsonb(t)::text FROM "GuestSplit" t WHERE id=\'qa-receipt\'');
  const repeated = await run();
  assert.deepEqual(repeated, { ...applied, status: 'ALREADY_CURRENT' });
  assert.equal(await priorVersion(), 8);
  assert.equal(await scalar('SELECT to_jsonb(t)::text FROM "GuestSplit" t WHERE id=\'qa-receipt\''), after);
  pass('CUTOVER_IDEMPOTENT');
  const scopeConstraint = await scalar(
    "SELECT pg_get_constraintdef(oid,false) FROM pg_constraint WHERE conrelid='public.\"BrowserSession\"'::regclass AND conname='BrowserSession_scope_check'",
  );
  assert.equal(typeof scopeConstraint, 'string');
  assert.match(scopeConstraint as string, /^CHECK \(/u);
  await query(
    'ALTER TABLE "BrowserSession" DROP CONSTRAINT "BrowserSession_scope_check"; ALTER TABLE "BrowserSession" ADD CONSTRAINT "BrowserSession_scope_check" CHECK (true)',
  );
  await assert.rejects(run, /CUTOVER_SCHEMA_FINGERPRINT/);
  assert.equal(await priorVersion(), 8);
  assert.equal(await scalar('SELECT to_jsonb(t)::text FROM "GuestSplit" t WHERE id=\'qa-receipt\''), after);
  await query(
    'ALTER TABLE "BrowserSession" DROP CONSTRAINT "BrowserSession_scope_check"; ALTER TABLE "BrowserSession" ADD CONSTRAINT "BrowserSession_scope_check" ' +
      scopeConstraint,
  );
  assert.deepEqual(await run(), { ...applied, status: 'ALREADY_CURRENT' });
  pass('SCHEMA_DRIFT_REJECTED');
  phase = 'guest-browser-session';
  const { qaGuestBrowserSession } = await import('./qa-guest-browser-session');
  await qaGuestBrowserSession({
    client,
    socket,
    receiptId: 'qa-receipt',
    personId: ids[1],
    shareToken: shared.token,
    oldLink: oldTokens[1]!,
    currentLink: revealGuestPersonToken(ids[1], row.people[1].personToken),
  });

  await query('DELETE FROM "SessionSecurityCutover"');
  await assert.rejects(run, /CUTOVER_MISSING_OR_INVALID_MARKER/);
  assert.equal(await priorVersion(), 8);
  assert.equal(await scalar('SELECT to_jsonb(t)::text FROM "GuestSplit" t WHERE id=\'qa-receipt\''), after);
  pass('PARTIAL_STATE_REJECTED');
  pass('TASK021_CUTOVER_QA');
} catch (err) {
  // Avoid printing pg invocation data or fixture tokens.
  const info = err as { code?: string; constraint?: string; table?: string };
  console.error(
    'TASK021_CUTOVER_QA_FAILED',
    phase,
    err instanceof Error ? err.name : 'unknown',
    [info.code, info.constraint, info.table].filter((v) => v && /^[A-Za-z0-9_]+$/u.test(v)).join(' '),
    err instanceof Error && /^CUTOVER_[A-Z_]+$/u.test(err.message) ? err.message : '',
  );
  process.exitCode = 1;
} finally {
  await client.end();
  delete process.env.AUTH_SECRET;
}

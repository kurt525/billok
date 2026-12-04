import { createHash, randomUUID } from 'node:crypto';
import type { Client } from 'pg';
import { BROWSER_PROOF_UUID } from '@/lib/browser-proof-contract';
import { revealGuestPersonToken, sealGuestPersonToken, issueGuestPersonToken } from '@/server/lib/guest-person-secret';

const DDL_SHA256 = '1531e2bad14d100bb7fe639b27e0c6b8cc0e56d33fd42b862b5aa3bbc66216c1';
const LEGACY_TABLES = [
  'Session',
  'PasskeyCredential',
  'OwnerBootstrap',
  'PasskeyLoginTicket',
  'WebAuthnChallenge',
  'OwnerPasskeyActionProof',
  'EmailVerificationRequest',
  'PasskeyRecoveryRequest',
  'EmailChangeRequest',
  'EmailChangeNotification',
  'User',
  'Group',
  'GroupMember',
  'GroupInvite',
  'Expense',
  'ExpenseShare',
  'Receipt',
  'ReceiptItem',
  'ReceiptItemAssignment',
  'Settlement',
  'ActivityLog',
  'SecurityEvent',
  'SecurityAlertDelivery',
  'AdminAuditLog',
  'SystemSetting',
  'SystemInvite',
  'GuestPresence',
  'GuestSplit',
  'UpstreamRelease',
  'UpstreamDiscovery',
  'UpstreamCard',
  'UpstreamAnalysisRevision',
  'UpstreamDecision',
  'UpstreamDecisionEvent',
  'UpstreamAnalysisRequest',
  'UpstreamNotice',
  'UpstreamCollectorState',
  'UpstreamCryptoKey',
  'UpstreamCryptoState',
  'UpstreamCryptoOperation',
  'UpstreamCryptoKeyEvent',
  'UpstreamCryptoExchangeEvent',
  'UpstreamDecisionReviewRequest',
  'UpstreamImplementationLink',
  'UpstreamImplementationEvent',
  'UpstreamImplementationSyncState',
].sort();
const NEW_TABLES = ['BrowserSession', 'BrowserRequestProof', 'SessionSecurityCutover'].sort();
const TRANSIENT = ['Session', 'GuestPresence', 'UpstreamCryptoOperation', 'EmailChangeRequest'];
const STALE_CHALLENGES = "\"usedAt\" IS NULL AND purpose::text IN ('LOGIN','ADD_KEY','OWNER_REVOKE','OWNER_APPROVAL')";
const FILTERS: Record<string, string> = {
  PasskeyLoginTicket: '"consumedAt" IS NOT NULL',
  OwnerPasskeyActionProof: '"consumedAt" IS NOT NULL',
  WebAuthnChallenge: 'NOT (' + STALE_CHALLENGES + ')',
};
const RECOVERY = 'personalLinkCutoverRecovery';
const SCHEMA_CONSTRAINTS = [
  'BrowserSession_pkey',
  'BrowserSession_userId_fkey',
  'BrowserSession_guestSplitId_fkey',
  'BrowserSession_scope_check',
  'BrowserSession_key_format_check',
  'BrowserSession_uuid_check',
  'BrowserSession_dates_check',
  'BrowserRequestProof_pkey',
  'BrowserRequestProof_format_check',
  'SessionSecurityCutover_pkey',
  'SessionSecurityCutover_singleton_check',
  'WebAuthnChallenge_browser_key_check',
  'PasskeyLoginTicket_browser_key_check',
].sort();
const NEW_SCHEMA_SHA256 = 'c39daff2c7051bba65aa95874bfee2381e55a3ccc47f706c2f04fe5042b2d67a';
const NEW_SCHEMA_FINGERPRINT_SQL = `WITH targets AS (
  SELECT c.oid,c.relname,c.relkind,c.relpersistence,c.relrowsecurity,c.relforcerowsecurity
  FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
  WHERE n.nspname='public' AND c.relname IN ('BrowserSession','BrowserRequestProof','SessionSecurityCutover','WebAuthnChallenge','PasskeyLoginTicket')
), objects AS (
  SELECT 'table'::text AS category,t.relname::text AS table_name,''::text AS object_name,
    jsonb_build_array(t.relkind,t.relpersistence,t.relrowsecurity,t.relforcerowsecurity) AS shape
  FROM targets t WHERE t.relname IN ('BrowserSession','BrowserRequestProof','SessionSecurityCutover')
  UNION ALL
  SELECT 'column',t.relname::text,a.attname::text,
    jsonb_build_array(format_type(a.atttypid,a.atttypmod),a.attnotnull,pg_get_expr(d.adbin,d.adrelid),a.attidentity,a.attgenerated)
  FROM targets t JOIN pg_attribute a ON a.attrelid=t.oid
  LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
  WHERE a.attnum>0 AND NOT a.attisdropped AND
    (t.relname IN ('BrowserSession','BrowserRequestProof','SessionSecurityCutover') OR a.attname='browserKeyThumbprint')
  UNION ALL
  SELECT 'constraint',t.relname::text,c.conname::text,
    jsonb_build_array(c.contype,pg_get_constraintdef(c.oid,false),c.convalidated,c.condeferrable,c.condeferred)
  FROM targets t JOIN pg_constraint c ON c.conrelid=t.oid
  WHERE t.relname IN ('BrowserSession','BrowserRequestProof','SessionSecurityCutover')
    OR c.conname IN ('WebAuthnChallenge_browser_key_check','PasskeyLoginTicket_browser_key_check')
  UNION ALL
  SELECT 'index',t.relname::text,i.relname::text,
    jsonb_build_array(pg_get_indexdef(i.oid),x.indisvalid,x.indisready,x.indisunique,x.indisprimary)
  FROM targets t JOIN pg_index x ON x.indrelid=t.oid JOIN pg_class i ON i.oid=x.indexrelid
  WHERE t.relname IN ('BrowserSession','BrowserRequestProof','SessionSecurityCutover')
)
SELECT encode(sha256(convert_to(COALESCE(jsonb_agg(jsonb_build_array(category,table_name,object_name,shape)
 ORDER BY category COLLATE "C",table_name COLLATE "C",object_name COLLATE "C")::text,'[]'),'UTF8')),'hex') AS fingerprint
FROM objects`;
const SHA = /^[a-f0-9]{64}$/u;
const digest = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');
const quoted = (name: string) => {
  if (!/^[A-Za-z][A-Za-z0-9]*$/u.test(name)) throw new Error('CUTOVER_IDENTIFIER');
  return 'public."' + name + '"';
};
const fail = (code: string): never => {
  throw new Error('CUTOVER_' + code);
};
function requireValue(value: unknown, code: string): asserts value {
  if (!value) fail(code);
}
const same = (a: string[], b: string[]) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());

async function state(client: Client) {
  const tables = await client.query<{ name: string }>(
    "SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind IN ('r','p') ORDER BY c.relname",
  );
  const columns = await client.query<{ table_name: string; data_type: string; character_maximum_length: number }>(
    "SELECT table_name,data_type,character_maximum_length FROM information_schema.columns WHERE table_schema='public' AND table_name IN ('PasskeyLoginTicket','WebAuthnChallenge') AND column_name='browserKeyThumbprint'",
  );
  const types = await client.query<{ enumlabel: string }>(
    "SELECT e.enumlabel FROM pg_enum e JOIN pg_type t ON t.oid=e.enumtypid JOIN pg_namespace n ON n.oid=t.typnamespace WHERE n.nspname='public' AND t.typname='BrowserSessionKind' ORDER BY e.enumsortorder",
  );
  return {
    tables: tables.rows.map((r) => r.name),
    columns: columns.rows,
    enumLabels: types.rows.map((r) => r.enumlabel),
  };
}

async function validateNewSchema(client: Client) {
  const s = await state(client);
  requireValue(same(s.tables, [...LEGACY_TABLES, ...NEW_TABLES]), 'SCHEMA_TABLES');
  requireValue(
    s.columns.length === 2 &&
      s.columns.every((c) => c.data_type === 'character varying' && c.character_maximum_length === 64),
    'SCHEMA_COLUMNS',
  );
  requireValue(JSON.stringify(s.enumLabels) === '["ACCOUNT","GUEST"]', 'SCHEMA_ENUM');
  const constraints = await client.query<{ conname: string; convalidated: boolean }>(
    "SELECT c.conname,c.convalidated FROM pg_constraint c JOIN pg_namespace n ON n.oid=c.connamespace WHERE n.nspname='public' AND c.conname=ANY($1::text[])",
    [SCHEMA_CONSTRAINTS],
  );
  requireValue(
    same(
      constraints.rows.map((r) => r.conname),
      SCHEMA_CONSTRAINTS,
    ) && constraints.rows.every((r) => r.convalidated),
    'SCHEMA_CONSTRAINTS',
  );
  const exact = await client.query<{ fingerprint: string }>(NEW_SCHEMA_FINGERPRINT_SQL);
  requireValue(exact.rows[0]?.fingerprint === NEW_SCHEMA_SHA256, 'SCHEMA_FINGERPRINT');
  // Full deployed schema and component fingerprints must also be verified by
  // the separately approved deployment wrapper, not inferred from this marker.
}

type AuditCounts = {
  users: number;
  guestLinks: number;
  recoveryLinks: number;
  guestReceipts: number;
  sessions: number;
  presence: number;
  loginTickets: number;
  challenges: number;
  ownerProofs: number;
  cryptoOperations: number;
  emailChanges: number;
};

const auditKeys = [
  'users',
  'guestLinks',
  'recoveryLinks',
  'guestReceipts',
  'sessions',
  'presence',
  'loginTickets',
  'challenges',
  'ownerProofs',
  'cryptoOperations',
  'emailChanges',
].sort();
function validAudit(value: unknown): value is AuditCounts {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  return (
    same(Object.keys(r), auditKeys) &&
    Object.values(r).every((v) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0)
  );
}

type CutoverResult = {
  status: 'APPLIED' | 'ALREADY_CURRENT';
  migrationId: string;
  invariantHash: string;
  counts: AuditCounts;
};
type PersonLinkRow = {
  receipt_id: string;
  ordinal: string;
  person_id: string | null;
  entry_type: string;
  token_present: boolean;
  token_type: string | null;
  token: string | null;
  join_present: boolean;
  recovery_present: boolean;
  ready: boolean;
  fixed: boolean;
};

// Use PostgreSQL JSONB and a cursor of row digests. Never round-trip financial
// JSON through JS Number: PostgreSQL can store integers beyond JS precision.
// Exclude ONLY the explicitly rotated/revoked access fields; record whether
// a person was already joined so clearing a token cannot pass this check.
function projectedRow(table: string): string {
  if (table === 'User') return "(to_jsonb(t)-'sessionSecurityVersion')";
  if (table === 'GuestSplit')
    return (
      "(to_jsonb(t)-'people') || jsonb_build_object('people', (SELECT COALESCE(jsonb_agg(jsonb_build_array(e.value ? 'personToken',e.value - ARRAY['personToken','join','" +
      RECOVERY +
      "']::text[]) ORDER BY e.ordinality),'[]'::jsonb) FROM jsonb_array_elements(t.people) WITH ORDINALITY AS e(value,ordinality)))"
    );
  if (table === 'PasskeyLoginTicket' || table === 'WebAuthnChallenge') return "(to_jsonb(t)-'browserKeyThumbprint')";
  return 'to_jsonb(t)';
}

async function invariant(client: Client, checkDeadline: () => void): Promise<string> {
  const hash = createHash('sha256');
  for (const table of LEGACY_TABLES) {
    if (TRANSIENT.includes(table)) continue;
    checkDeadline();
    const filter = FILTERS[table];
    const query =
      'SELECT encode(sha256(convert_to((' +
      projectedRow(table) +
      ")::text,'UTF8')),'hex') AS h FROM " +
      quoted(table) +
      ' AS t' +
      (filter ? ' WHERE ' + filter : '') +
      ' ORDER BY h';
    hash.update(table + '\0');
    await client.query('DECLARE cutover_invariant NO SCROLL CURSOR FOR ' + query);
    let count = 0;
    for (;;) {
      checkDeadline();
      const page = await client.query<{ h: string }>('FETCH FORWARD 256 FROM cutover_invariant');
      if (!page.rows.length) break;
      for (const r of page.rows) {
        requireValue(SHA.test(r.h), 'INVARIANT_ROW');
        hash.update(r.h);
        count++;
      }
    }
    await client.query('CLOSE cutover_invariant');
    hash.update('\0' + String(count) + '\0');
  }
  return hash.digest('hex');
}

async function rotateLinks(client: Client, checkDeadline: () => void) {
  const malformed = await client.query(
    'SELECT 1 FROM public."GuestSplit" WHERE jsonb_typeof(people) IS DISTINCT FROM \'array\' LIMIT 1',
  );
  requireValue(!malformed.rows.length, 'PEOPLE_SHAPE');
  const duplicate = await client.query(
    "SELECT 1 FROM public.\"GuestSplit\" t CROSS JOIN LATERAL jsonb_array_elements(t.people) e WHERE e->>'id' IS NOT NULL GROUP BY t.id,lower(e->>'id') HAVING count(*)>1 LIMIT 1",
  );
  requireValue(!duplicate.rows.length, 'DUPLICATE_PERSON_ID');
  await client.query(
    "DECLARE cutover_people NO SCROLL CURSOR FOR SELECT t.id AS receipt_id,e.ordinality AS ordinal,e.value->>'id' AS person_id,jsonb_typeof(e.value) AS entry_type,e.value ? 'personToken' AS token_present,jsonb_typeof(e.value->'personToken') AS token_type,e.value->>'personToken' AS token,e.value ? 'join' AS join_present,e.value ? '" +
      RECOVERY +
      "' AS recovery_present,COALESCE(jsonb_typeof(e.value->'personalLinkReadyAt')='string' AND length(e.value->>'personalLinkReadyAt')>0,false) AS ready,e.value ? 'guestSlotNumber' AS fixed FROM public.\"GuestSplit\" t CROSS JOIN LATERAL jsonb_array_elements(t.people) WITH ORDINALITY e(value,ordinality) ORDER BY t.id,e.ordinality",
  );
  let guestLinks = 0,
    recoveryLinks = 0;
  const oldDigests = new Set<string>(),
    newDigests = new Set<string>();
  const receipts = new Set<string>();
  for (;;) {
    checkDeadline();
    const page = await client.query<PersonLinkRow>('FETCH FORWARD 128 FROM cutover_people');
    if (!page.rows.length) break;
    for (const row of page.rows) {
      requireValue(row.entry_type === 'object' && !row.recovery_present, 'PERSON_SHAPE');
      const index = Number(row.ordinal) - 1;
      requireValue(Number.isSafeInteger(index) && index >= 0, 'PERSON_ORDINAL');
      if (!row.token_present) {
        // An unjoined place must not contain a replayable identity claim.
        requireValue(!row.join_present, 'JOIN_WITHOUT_TOKEN');
        continue;
      }
      requireValue(
        row.token_type === 'string' &&
          typeof row.token === 'string' &&
          typeof row.person_id === 'string' &&
          BROWSER_PROOF_UUID.test(row.person_id),
        'PERSON_TOKEN_FORMAT',
      );
      // Validate the authenticated old ciphertext before overwriting it.
      const old = revealGuestPersonToken(row.person_id, row.token);
      const oldHash = digest(old);
      requireValue(!oldDigests.has(oldHash) && !newDigests.has(oldHash), 'TOKEN_COLLISION');
      oldDigests.add(oldHash);
      const next = issueGuestPersonToken(),
        nextHash = digest(next);
      requireValue(!oldDigests.has(nextHash) && !newDigests.has(nextHash), 'TOKEN_COLLISION');
      newDigests.add(nextHash);
      const sealed = sealGuestPersonToken(row.person_id, next);
      requireValue(revealGuestPersonToken(row.person_id, sealed) === next, 'TOKEN_SEAL');
      const recovery = !row.ready || !row.fixed;
      // Do not change JSON numeric representations, dates, ordering or any
      // unknown historical financial fields. Modify only the selected entry.
      const result = await client.query(
        "UPDATE public.\"GuestSplit\" SET people=jsonb_set(people,ARRAY[$2::text],((people->($2::int)) - 'join') || jsonb_build_object('personToken',$3::text) || CASE WHEN $4::boolean THEN jsonb_build_object('" +
          RECOVERY +
          "',true) ELSE '{}'::jsonb END,false) WHERE id=$1 AND people->($2::int)->>'id'=$5 AND people->($2::int)->>'personToken'=$6",
        [row.receipt_id, index, sealed, recovery, row.person_id, row.token],
      );
      requireValue(result.rowCount === 1, 'PERSON_CONCURRENT_CHANGE');
      guestLinks++;
      if (recovery) recoveryLinks++;
      receipts.add(row.receipt_id);
    }
  }
  await client.query('CLOSE cutover_people');
  return { guestLinks, recoveryLinks, guestReceipts: receipts.size };
}

/**
 * Transaction core only. There is intentionally no production CLI or auto
 * startup invocation here. Caller must be a dedicated connected pg Client,
 * with an independently authorized, quiescent, backed-up database, exact
 * previous schema/deployment proof and bounded connection/query deadlines.
 * A commit acknowledgement error is an unknown state; inspect the marker
 * under the deployment recovery lock, never automatically downgrade.
 */
export async function performSessionSecurityCutover(
  client: Client,
  options: { ddl: string; mode: 'qa' | 'production' },
): Promise<CutoverResult> {
  requireValue(digest(options.ddl) === DDL_SHA256, 'DDL_HASH');
  const deadline = Date.now() + 180_000;
  const checkDeadline = () => requireValue(Date.now() < deadline, 'DEADLINE');
  const expected = options.mode === 'qa' ? 'billokqa' : 'billok_prod';
  const identity = await client.query<{ db: string; usr: string; version: string }>(
    "SELECT current_database() AS db,current_user AS usr,current_setting('server_version_num') AS version",
  );
  const actual = identity.rows[0];
  requireValue(
    actual?.db === expected && actual.usr === expected && /^16[0-9]{4}$/u.test(actual.version),
    'DATABASE_IDENTITY',
  );

  await client.query('BEGIN');
  try {
    await client.query(
      "SET LOCAL search_path TO public,pg_catalog; SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='30s'; SET LOCAL idle_in_transaction_session_timeout='30s'",
    );
    await client.query('SELECT pg_advisory_xact_lock(584021,2)');
    const initial = await state(client);
    const previous = same(initial.tables, LEGACY_TABLES);
    const migrated = same(initial.tables, [...LEGACY_TABLES, ...NEW_TABLES]);
    requireValue(previous || migrated, 'UNEXPECTED_SCHEMA');
    // No application writer may change a legacy row during the cutover.
    await client.query('LOCK TABLE ' + initial.tables.map(quoted).join(',') + ' IN ACCESS EXCLUSIVE MODE');
    if (migrated) {
      await validateNewSchema(client);
      const marker = await client.query<{
        id: number;
        protocolVersion: number;
        migrationId: string;
        invariantHash: string;
        auditCounts: unknown;
      }>(
        'SELECT id,"protocolVersion","migrationId","invariantHash","auditCounts" FROM public."SessionSecurityCutover"',
      );
      const m = marker.rows[0];
      requireValue(
        marker.rows.length === 1 &&
          m?.id === 1 &&
          m.protocolVersion === 2 &&
          BROWSER_PROOF_UUID.test(m.migrationId) &&
          SHA.test(m.invariantHash) &&
          validAudit(m.auditCounts),
        'MISSING_OR_INVALID_MARKER',
      );
      await client.query('COMMIT');
      return {
        status: 'ALREADY_CURRENT',
        migrationId: m.migrationId,
        invariantHash: m.invariantHash,
        counts: m.auditCounts,
      };
    }
    requireValue(initial.columns.length === 0 && initial.enumLabels.length === 0, 'PARTIAL_SCHEMA');
    const before = await invariant(client, checkDeadline);
    await client.query(options.ddl);
    await validateNewSchema(client);
    const invalidVersion = await client.query(
      'SELECT 1 FROM public."User" WHERE "sessionSecurityVersion"<0 OR "sessionSecurityVersion">=2147483647 LIMIT 1',
    );
    requireValue(!invalidVersion.rows.length, 'SECURITY_VERSION_RANGE');
    const users = await client.query('UPDATE public."User" SET "sessionSecurityVersion"="sessionSecurityVersion"+1');
    const removed = async (table: string, where?: string) => {
      checkDeadline();
      const r = await client.query('DELETE FROM ' + quoted(table) + (where ? ' WHERE ' + where : ''));
      requireValue(r.rowCount !== null, 'ROW_COUNT');
      return r.rowCount;
    };
    const counts: AuditCounts = {
      users: users.rowCount ?? fail('ROW_COUNT'),
      ...(await rotateLinks(client, checkDeadline)),
      sessions: await removed('Session'),
      presence: await removed('GuestPresence'),
      loginTickets: await removed('PasskeyLoginTicket', '"consumedAt" IS NULL'),
      challenges: await removed('WebAuthnChallenge', STALE_CHALLENGES),
      ownerProofs: await removed('OwnerPasskeyActionProof', '"consumedAt" IS NULL'),
      cryptoOperations: await removed('UpstreamCryptoOperation'),
      // This table contains only pending requests; completed changes and
      // delivery/audit records are separate and included in invariants.
      emailChanges: await removed('EmailChangeRequest'),
    };
    const after = await invariant(client, checkDeadline);
    requireValue(before === after && validAudit(counts), 'DATA_INVARIANT');
    const migrationId = randomUUID();
    await client.query(
      'INSERT INTO public."SessionSecurityCutover" (id,"protocolVersion","migrationId","auditCounts","invariantHash") VALUES (1,2,$1,$2::jsonb,$3)',
      [migrationId, JSON.stringify(counts), after],
    );
    checkDeadline();
    await client.query('COMMIT');
    return { status: 'APPLIED', migrationId, invariantHash: after, counts };
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      /* caller must inspect durable marker before recovery */
    }
    throw err;
  }
}

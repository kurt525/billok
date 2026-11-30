// Disposable database only. Tests the reviewed migration SQL and conditional
// psql program with a minimal owner/email guard fixture. Production psql
// invocation itself is accepted separately on the working VPS.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import EmbeddedPostgres from 'embedded-postgres';
import pgModule from 'pg';

const { Client } = pgModule;
const program = execFileSync(
  'python3',
  [
    '-B',
    '-c',
    'import sys; sys.path.insert(0,"scripts/ops"); from upstream_release_migration import migration_program; print(migration_program("prisma/migrations",database="billokqa",role="billokqa"))',
  ],
  { encoding: 'utf8', timeout: 10000 },
);
const root = await mkdtemp(join(tmpdir(), 'billok-release-ddl-'));
const sock = join(root, 'socket');
await mkdir(sock, { mode: 0o700 });
const port = await new Promise((resolve, reject) => {
  const server = createServer();
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => {
    const address = server.address();
    server.close(() => resolve(address.port));
  });
});
const password = randomBytes(24).toString('hex');
const postgres = new EmbeddedPostgres({
  databaseDir: join(root, 'db'),
  port,
  user: 'billokqa',
  password,
  authMethod: 'scram-sha-256',
  persistent: true,
  createPostgresUser: false,
  initdbFlags: ['--encoding=UTF8', '--locale=C'],
  postgresFlags: ['-h', '127.0.0.1', '-k', sock],
  onLog: () => {},
  onError: () => {},
});
let started = false,
  client;
async function fixture() {
  // All destructive fixture resets are confined to the randomly created
  // EmbeddedPostgres cluster on loopback with ephemeral credentials.
  await client.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await client.query(`
    CREATE TABLE public."User" (id text PRIMARY KEY, email text NOT NULL);
    CREATE FUNCTION public.qa_guard() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;
    CREATE TRIGGER billok_owner_user_row_guard BEFORE UPDATE ON public."User" FOR EACH ROW EXECUTE FUNCTION public.qa_guard();
    CREATE UNIQUE INDEX "User_email_lower_key" ON public."User"(lower(email));
    CREATE TYPE public."OwnerPasskeyActionType" AS ENUM ('QA');
    INSERT INTO public."User" VALUES ('fixture','fixture@example.ru');
  `);
}
// Deliberately only the three static psql meta-commands used by the
// reviewed wrapper. SQL statements themselves execute on real PostgreSQL.
// Unknown directives are test errors, not silently discarded.
async function execute(source = program) {
  let buffer = [],
    active = true;
  const vars = {};
  async function flush() {
    const sql = buffer.join('\n').trim();
    buffer = [];
    if (!sql) return;
    await client.query(
      sql.replaceAll(":'upstream_marker'", () => {
        assert.match(vars.upstream_marker, /^BillOK TASK-BILLOK-013 [a-f0-9]{64} [a-f0-9]{64}$/u);
        return "'" + vars.upstream_marker + "'";
      }),
    );
  }
  try {
    for (const line of source.split('\n')) {
      if (line.endsWith(' \\gset')) {
        if (!active) continue;
        await flush();
        const result = await client.query(line.slice(0, -6));
        assert.equal(result.rows.length, 1);
        Object.assign(vars, result.rows[0]);
      } else if (line === '\\if :needs_upstream') {
        await flush();
        active = vars.needs_upstream === true;
      } else if (line === '\\endif') {
        if (active) await flush();
        active = true;
      } else {
        assert(!line.startsWith('\\'), 'unknown psql command');
        if (active) buffer.push(line);
      }
    }
    await flush();
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  }
}
async function tableCount() {
  const r = await client.query(
    "SELECT count(*)::int AS n FROM pg_tables WHERE schemaname='public' AND tablename LIKE 'Upstream%'",
  );
  return r.rows[0].n;
}
try {
  await postgres.initialise();
  await postgres.start();
  started = true;
  await postgres.createDatabase('billokqa');
  client = new Client({ host: '127.0.0.1', port, user: 'billokqa', password, database: 'billokqa' });
  await client.connect();
  await fixture();
  await execute();
  assert.equal(await tableCount(), 14);
  await client.query(
    `INSERT INTO "UpstreamRelease"(id,"startDate","endDate") VALUES ('initial','2026-11-28','2026-12-04')`,
  );
  await execute();
  assert.equal((await client.query('SELECT count(*)::int AS n FROM "UpstreamRelease"')).rows[0].n, 1);
  assert.equal((await client.query('SELECT email FROM "User"')).rows[0].email, 'fixture@example.ru');
  console.log('DDL_ATOMIC_REPEAT_AND_HISTORY=PASS');
  await client.query('ALTER TABLE "UpstreamNotice" ALTER COLUMN attempts SET DEFAULT 9');
  await assert.rejects(execute(), /upstream schema signature not confirmed/u);
  console.log('DDL_SCHEMA_DRIFT_REJECTED=PASS');
  await client.query('DROP TABLE "UpstreamCryptoExchangeEvent"');
  await assert.rejects(execute(), /partial upstream schema/u);
  assert.equal(await tableCount(), 13);
  console.log('DDL_PARTIAL_SCHEMA_REJECTED=PASS');
  await fixture();
  await client.query('ALTER TABLE "User" DISABLE TRIGGER billok_owner_user_row_guard');
  await assert.rejects(execute(), /owner\/email protection not confirmed/u);
  assert.equal(await tableCount(), 0);
  console.log('DDL_EXISTING_GUARD_REQUIRED=PASS');
  await fixture();
  const fail = program.replace(
    'CREATE TABLE "UpstreamCryptoState" (',
    'SELECT 1/0;\nCREATE TABLE "UpstreamCryptoState" (',
  );
  assert.notEqual(fail, program);
  await assert.rejects(execute(fail), /division by zero/u);
  assert.equal(await tableCount(), 0);
  assert.equal(
    (await client.query("SELECT count(*)::int AS n FROM pg_enum WHERE enumlabel LIKE 'UPSTREAM_%'")).rows[0].n,
    0,
  );
  console.log('DDL_BOTH_MIGRATIONS_ROLLBACK=PASS');
} finally {
  if (client) await client.end();
  if (started) await postgres.stop();
  await rm(root, { recursive: true, force: true });
}

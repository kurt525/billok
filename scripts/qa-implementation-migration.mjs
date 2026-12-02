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
const program = (name) =>
  execFileSync(
    'python3',
    [
      '-B',
      '-c',
      'import sys; sys.path.insert(0,"scripts/ops"); from ' +
        (name === 'v1'
          ? 'upstream_release_migration import migration_program'
          : 'upstream_implementation_migration import implementation_migration_program as migration_program') +
        '; print(migration_program("prisma/migrations",database="billokqa",role="billokqa"))',
    ],
    { encoding: 'utf8', timeout: 10000 },
  );
const legacy = program('v1'),
  upgrade = program('v2');
const root = await mkdtemp(join(tmpdir(), 'billok-v2guard-'));
const socket = join(root, 'socket');
await mkdir(socket, { mode: 0o700 });
const port = await new Promise((resolve, reject) => {
  const s = createServer();
  s.once('error', reject);
  s.listen(0, '127.0.0.1', () => {
    const p = s.address().port;
    s.close(() => resolve(p));
  });
});
// Use a disposable loopback-only cluster and random credentials.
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
  postgresFlags: ['-h', '127.0.0.1', '-k', socket],
  onLog: () => {},
  onError: () => {},
});
let started = false,
  client;
async function execute(source) {
  const flags = [],
    vars = {};
  let buffer = [];
  const active = () => flags.every(Boolean);
  async function flush() {
    const sql = buffer.join('\n').trim();
    buffer = [];
    if (!sql) return;
    await client.query(
      sql.replace(/:'(upstream_marker|implementation_marker)'/gu, (_, key) => {
        assert.match(vars[key], /^BillOK TASK-BILLOK-(013|019) [a-f0-9]{64} [a-f0-9]{64}$/u);
        return "'" + vars[key] + "'";
      }),
    );
  }
  try {
    for (const line of source.split('\n')) {
      if (line.endsWith(' \\gset')) {
        if (!active()) continue;
        await flush();
        const r = await client.query(line.slice(0, -6));
        assert.equal(r.rows.length, 1);
        Object.assign(vars, r.rows[0]);
      } else if (line.startsWith('\\if :')) {
        await flush();
        const parent = active();
        flags.push(parent && vars[line.slice(5)] === true);
      } else if (line === '\\endif') {
        await flush();
        assert(flags.length);
        flags.pop();
      } else {
        assert(!line.startsWith('\\'), 'unknown psql command');
        if (active()) buffer.push(line);
      }
    }
    assert.equal(flags.length, 0);
    await flush();
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  }
}
async function fixture() {
  await client.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await client.query(
    'CREATE TABLE public."User" (id text PRIMARY KEY, email text NOT NULL); CREATE FUNCTION public.qa_guard() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$; CREATE TRIGGER billok_owner_user_row_guard BEFORE UPDATE ON public."User" FOR EACH ROW EXECUTE FUNCTION public.qa_guard(); CREATE UNIQUE INDEX "User_email_lower_key" ON public."User"(lower(email)); CREATE TYPE public."OwnerPasskeyActionType" AS ENUM (\'QA\'); INSERT INTO public."User" VALUES (\'fixture\',\'fixture@example.ru\');',
  );
}
const count = async () =>
  (
    await client.query(
      "SELECT count(*)::int AS n FROM pg_tables WHERE schemaname='public' AND tablename LIKE 'Upstream%'",
    )
  ).rows[0].n;
const marker = async () =>
  (await client.query("SELECT obj_description('public.\"UpstreamRelease\"'::regclass,'pg_class') AS marker")).rows[0]
    .marker;
try {
  await postgres.initialise();
  await postgres.start();
  started = true;
  await postgres.createDatabase('billokqa');
  client = new Client({ host: '127.0.0.1', port, user: 'billokqa', password, database: 'billokqa' });
  await client.connect();
  await fixture();
  await execute(legacy);
  const old = await marker();
  assert.match(old, /^BillOK TASK-BILLOK-013 /u);
  await client.query('INSERT INTO "UpstreamRelease"(id,"startDate","endDate") VALUES (\'initial\',\'-\',\'-\')');
  await client.query('INSERT INTO "UpstreamCard"(id,"releaseId","analysisRevision") VALUES ($1,\'initial\',1)', [
    'a'.repeat(64),
  ]);
  await client.query(
    'INSERT INTO "UpstreamDecision"("cardId",revision,value,comment) VALUES ($1,1,\'rejected\',\'Историческое решение\')',
    ['a'.repeat(64)],
  );
  const historical = await client.query('SELECT "cardId",revision,value,comment FROM "UpstreamDecision"');
  const bad = upgrade.replace(
    'CREATE TABLE "UpstreamImplementationEvent" (',
    'SELECT 1/0;\nCREATE TABLE "UpstreamImplementationEvent" (',
  );
  assert.notEqual(bad, upgrade);
  await assert.rejects(execute(bad), /division by zero/u);
  assert.equal(await marker(), old);
  assert.equal(await count(), 14);
  await execute(legacy);
  await execute(upgrade);
  assert.equal(await count(), 18);
  const newer = await marker();
  assert.match(newer, /^BillOK TASK-BILLOK-019 /u);
  assert.deepEqual(
    (await client.query('SELECT "cardId",revision,value,comment FROM "UpstreamDecision"')).rows,
    historical.rows,
  );
  await execute(upgrade);
  assert.equal(await marker(), newer);
  await fixture();
  await execute(legacy);
  const sqlFixture = (name) =>
    execFileSync(
      'python3',
      [
        '-B',
        '-c',
        'import sys; sys.path.insert(0,"scripts/ops"); import upstream_implementation_pg_ci as qa; print(getattr(qa,sys.argv[1]))',
        name,
      ],
      { encoding: 'utf8', timeout: 10000 },
    );
  await client.query(sqlFixture('HISTORY'));
  await execute(upgrade);
  try {
    await client.query(sqlFixture('V2'));
  } catch (e) {
    console.error('QA_SQLSTATE=' + e.code + ' constraint=' + e.constraint + ' message=' + e.message);
    throw e;
  }
  console.log('V2_BACKUP_FIXTURE_SQL=PASS');

  assert.equal(await count(), 18);
  console.log('V2_GUARD_UPGRADE_HISTORY_REPEAT_ROLLBACK=PASS');
  await assert.rejects(execute(legacy), /upstream schema signature not confirmed/u);
  await client.query(
    'ALTER TABLE "UpstreamImplementationEvent" DROP CONSTRAINT "UpstreamImplementationEvent_deployment_check"',
  );
  await assert.rejects(execute(upgrade), /implementation schema signature not confirmed/u);
  assert.equal(await marker(), newer);
  console.log('V2_GUARD_DRIFT_REJECTED=PASS');
  await fixture();
  await execute(legacy);
  await client.query('ALTER TABLE "UpstreamNotice" ALTER COLUMN attempts SET DEFAULT 9');
  await assert.rejects(execute(upgrade), /upstream schema signature not confirmed/u);
  assert.equal(await count(), 14);
  console.log('V2_GUARD_OLD_DRIFT_REJECTED=PASS');
  await fixture();
  await execute(legacy);
  await client.query('CREATE TABLE "UpstreamImplementationLink"(id text)');
  await assert.rejects(execute(upgrade));
  assert.equal(await count(), 15);
  console.log('V2_GUARD_PARTIAL_REJECTED=PASS');
  await fixture();
  await execute(upgrade);
  assert.equal(await count(), 18);
  await execute(upgrade);
  console.log('V2_GUARD_FRESH_REPEAT=PASS');
  await client.query('ALTER TABLE "User" DISABLE TRIGGER billok_owner_user_row_guard');
  await assert.rejects(execute(upgrade), /owner\/email protection not confirmed/u);
  console.log('V2_GUARD_OWNER_PROTECTION=PASS');
} finally {
  if (client) await client.end();
  if (started) await postgres.stop();
  await rm(root, { recursive: true, force: true });
}

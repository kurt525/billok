// Проверка перехода TASK-BILLOK-027 в отдельном временном PostgreSQL.
// Никогда не использует DATABASE_URL из окружения и не подключается к VPS.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import EmbeddedPostgres from 'embedded-postgres';

const baseline = '9ae1f404a459d9bb27e3f4a64e072b1fee6d35b8';
const work = mkdtempSync(join(process.cwd(), '.qa-group-migration-'));
const reserve = createServer();
await new Promise((resolve, reject) => {
  reserve.on('error', reject);
  reserve.listen(0, '127.0.0.1', resolve);
});
const port = reserve.address().port;
await new Promise((resolve, reject) => reserve.close((error) => (error ? reject(error) : resolve())));
const password = randomBytes(24).toString('hex');
const pg = new EmbeddedPostgres({
  databaseDir: join(work, 'db'),
  port,
  user: 'postgres',
  password,
  persistent: false,
  initdbFlags: ['--encoding=UTF8', '--locale=C'],
  onLog: () => {},
  onError: () => {},
});
let started = false;
let client;
try {
  const oldSchema = join(work, 'schema.prisma');
  writeFileSync(oldSchema, execFileSync('git', ['show', baseline + ':prisma/schema.prisma']));
  await pg.initialise();
  await pg.start();
  started = true;
  const env = {
    ...process.env,
    DATABASE_URL: 'postgresql://postgres:' + password + '@127.0.0.1:' + port + '/postgres',
  };
  const prisma = (...args) => execFileSync('node_modules/.bin/prisma', args, { env, stdio: 'pipe' });
  prisma('db', 'push', '--schema', oldSchema);
  client = pg.getPgClient('postgres', '127.0.0.1');
  await client.connect();
  const sql = (query, params) => client.query(query, params);
  const a = randomUUID(),
    b = randomUUID(),
    g = randomUUID(),
    m = randomUUID(),
    old = randomUUID();
  await sql('INSERT INTO "User" ("id","email","updatedAt") VALUES ($1,$2,now()), ($3,$4,now())', [
    a,
    'a@example.ru',
    b,
    'b@example.ru',
  ]);
  await sql('INSERT INTO "Group" ("id","name","updatedAt") VALUES ($1,\'QA\',now())', [g]);
  await sql('INSERT INTO "GroupMember" ("id","userId","groupId") VALUES ($1,$2,$3)', [m, b, g]);
  await sql('INSERT INTO "Settlement" ("id","groupId","fromId","toId","amount") VALUES ($1,$2,$3,$4,12345)', [
    old,
    g,
    b,
    a,
  ]);
  for (const name of ['group_payment_confirmation.sql', 'group_guest_access.sql']) {
    await sql('BEGIN');
    try {
      await sql(readFileSync(join('prisma/migrations', name), 'utf8'));
      await sql('COMMIT');
    } catch (e) {
      await sql('ROLLBACK');
      throw e;
    }
  }
  assert.deepEqual(
    (
      await sql(
        'SELECT "amount","fromId","toId","recipientConfirmed","confirmationRevision" FROM "Settlement" WHERE "id"=$1',
        [old],
      )
    ).rows,
    [{ amount: 12345, fromId: b, toId: a, recipientConfirmed: false, confirmationRevision: 0 }],
  );
  assert.equal((await sql('SELECT count(*)::int AS n FROM "GroupPaymentDeclaration"')).rows[0].n, 0);
  prisma('migrate', 'diff', '--from-config-datasource', '--to-schema', 'prisma/schema.prisma', '--exit-code');
  const link = randomUUID(),
    session = randomUUID(),
    decl = randomUUID();
  await sql('INSERT INTO "GroupGuestLink" ("id","membershipId","secretDigest","secretSealed") VALUES ($1,$2,$3,$4)', [
    link,
    m,
    'a'.repeat(64),
    'v1.' + 'a'.repeat(95),
  ]);
  await sql(
    'INSERT INTO "GroupGuestBrowserSession" ("id","linkId","keyThumbprint","keyX","keyY","expiresAt") VALUES ($1,$2,$3,$4,$5,now()+interval \'1 day\')',
    [session, link, 'b'.repeat(64), 'c'.repeat(43), 'd'.repeat(43)],
  );
  await sql('INSERT INTO "GroupPaymentDeclaration" ("id","groupId","fromId","toId") VALUES ($1,$2,$3,$4)', [
    decl,
    g,
    b,
    a,
  ]);
  await assert.rejects(
    sql('INSERT INTO "GroupPaymentDeclaration" ("id","groupId","fromId","toId") VALUES ($1,$2,$3,$4)', [
      randomUUID(),
      g,
      b,
      a,
    ]),
    { code: '23505' },
  );
  await sql('UPDATE "GroupPaymentDeclaration" SET "settlementId"=$1 WHERE "id"=$2', [old, decl]);
  await sql('DELETE FROM "Group" WHERE "id"=$1', [g]);
  const remaining = await sql(`
    SELECT
      (SELECT count(*)::int FROM "GroupGuestLink") AS links,
      (SELECT count(*)::int FROM "GroupGuestBrowserSession") AS sessions,
      (SELECT count(*)::int FROM "GroupPaymentDeclaration") AS declarations,
      (SELECT count(*)::int FROM "Settlement") AS settlements
  `);
  assert.deepEqual(remaining.rows[0], { links: 0, sessions: 0, declarations: 0, settlements: 0 });
  console.log('TASK-BILLOK-027: миграции, исторический перевод, уникальность и каскад удаления — PASS');
} finally {
  if (client) await client.end();
  if (started) await pg.stop();
  rmSync(work, { recursive: true, force: true });
}

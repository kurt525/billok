import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import EmbeddedPostgres from 'embedded-postgres';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@/generated/prisma/client';
import { assertPasskeyEnrollmentCapacity } from '@/server/lib/passkey-account-limit';
import { revokeAccountAuthenticationState } from '@/server/lib/revoke-account-auth';
import { findUsersByEmail } from '@/server/lib/user-email';
import { expect, test } from 'vitest';

async function localPort() {
  const reserve = createServer();
  await new Promise<void>((ok, fail) => {
    reserve.once('error', fail);
    reserve.listen(0, '127.0.0.1', ok);
  });
  const address = reserve.address();
  if (!address || typeof address === 'string') throw new Error('No local QA port');
  await new Promise<void>((ok, fail) => reserve.close((error) => (error ? fail(error) : ok())));
  return address.port;
}

test('real isolated PostgreSQL preserves SQL value boundaries for saved IDs, lookup and account revocation', async () => {
  const port = await localPort();
  const work = mkdtempSync(join(process.cwd(), '.qa-sql-'));
  const password = randomBytes(32).toString('hex');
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
  let db: PrismaClient | undefined;
  try {
    await pg.initialise();
    await pg.start();
    started = true;
    const url = 'postgresql://postgres:' + password + '@127.0.0.1:' + port + '/postgres';
    execFileSync('node_modules/.bin/prisma', ['db', 'push'], {
      env: { ...process.env, DATABASE_URL: url },
      stdio: 'pipe',
      timeout: 45_000,
    });
    const admin = pg.getPgClient('postgres', '127.0.0.1');
    await admin.connect();
    try {
      // Fixed test-only role; no DDL permission for the Prisma application connection.
      await admin.query(
        "CREATE ROLE billok_sql_qa LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD 'local-fixture-only'",
      );
      await admin.query('GRANT USAGE ON SCHEMA public TO billok_sql_qa');
      await admin.query('GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO billok_sql_qa');
    } finally {
      await admin.end();
    }
    db = new PrismaClient({
      adapter: new PrismaPg({
        connectionString: 'postgresql://billok_sql_qa:local-fixture-only@127.0.0.1:' + port + '/postgres',
      }),
    });
    const identity = await db.$queryRaw<
      { usr: string; superuser: boolean }[]
    >`SELECT current_user AS usr, rolsuper AS superuser FROM pg_roles WHERE rolname=current_user`;
    expect(identity).toEqual([{ usr: 'billok_sql_qa', superuser: false }]);
    // Fixtures contain SQL punctuation, not real account data. The odd ID is
    // stored first and subsequently used as a value in the actual app helpers.
    const oddId = "qa' \\ ; -- %_ гость";
    const oddEmail = "qa'o_%@qa.billok.ru";
    const other = await db.user.create({ data: { email: 'other@qa.billok.ru' } });
    await db.user.create({ data: { id: oddId, email: oddEmail } });
    const missing = "missing' OR 'a'='a";
    expect(await findUsersByEmail(db, oddEmail.toUpperCase())).toMatchObject([{ id: oddId }]);
    for (const value of [missing, '%', '_', "';--", 'я'.repeat(1024)]) {
      expect(await findUsersByEmail(db, value)).toEqual([]);
      const client = db;
      await expect(
        client.$transaction((tx) => assertPasskeyEnrollmentCapacity(tx, value, 'FIRST')),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(revokeAccountAuthenticationState({ db: client, userId: value })).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
    }
    expect(await db.$transaction((tx) => assertPasskeyEnrollmentCapacity(tx, oddId, 'FIRST'))).toEqual({
      activeCount: 0,
      maxActive: 1,
    });
    expect(await revokeAccountAuthenticationState({ db, userId: oddId })).toEqual({ revoked: true });
    expect(await db.user.findUniqueOrThrow({ where: { id: oddId } })).toMatchObject({
      email: oddEmail,
      sessionSecurityVersion: 1,
    });
    expect(await db.user.findUniqueOrThrow({ where: { id: other.id } })).toMatchObject({
      email: other.email,
      sessionSecurityVersion: 0,
    });
    expect(await db.user.count()).toBe(2);
  } finally {
    try {
      if (db) await db.$disconnect();
    } finally {
      if (started) await pg.stop();
      rmSync(work, { recursive: true, force: true });
    }
  }
}, 90_000);

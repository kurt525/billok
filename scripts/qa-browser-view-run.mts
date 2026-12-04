// Explicit standalone QA. Never uses the deployment database or credentials.
import assert from 'node:assert/strict';
import { randomBytes, generateKeyPairSync } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import EmbeddedPostgres from 'embedded-postgres';
import { PrismaClient } from '../src/generated/prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { assertDisposableQaDatabase } from './qa-fixture-database';
import { initializeFreshQaSessionSecurity } from './qa-fresh-session-security';
async function port() {
  return new Promise<number>((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const a = s.address();
      if (!a || typeof a === 'string') return reject(Error('port'));
      s.close(() => resolve(a.port));
    });
  });
}
if (process.env.BILLOK_QA_FIXTURES !== '1') throw Error('Explicit QA opt-in required');
assert.equal(
  execFileSync('git', ['branch', '--show-current'], { encoding: 'utf8' }).trim(),
  'billok/task-021-session-security',
);
const raceSuite = process.argv[2] === '--guest-race-e2e';
const syncSuite = process.argv[2] === '--guest-sync-e2e';
const aclSuite = process.argv[2] === '--guest-acl-e2e';
const privacySuite = process.argv[2] === '--guest-privacy-e2e';
const financeSuite = process.argv[2] === '--guest-finance-e2e';
const actualSuite = process.argv[2] === '--guest-actual-e2e';
const rolesSuite = process.argv[2] === '--guest-roles-e2e';
const remainingSuite = process.argv[2] === '--guest-remaining-e2e';
const creationSuite = process.argv[2] === '--guest-creation-e2e';
const lifecycleSuite = process.argv[2] === '--guest-lifecycle-e2e';
const otherMobileSuite = process.argv[2] === '--guest-other-mobile-e2e';
const concurrentSuite = process.argv[2] === '--guest-concurrent-e2e';
const rateSuite = process.argv[2] === '--guest-rate-e2e';
const tabFinalizeSuite = process.argv[2] === '--guest-tab-finalize-e2e';
const releaseMobileSuite = process.argv[2] === '--release-mobile-e2e';
const releaseAdminSuite = process.argv[2] === '--release-admin-e2e';
const releaseAuthSuite = process.argv[2] === '--release-auth-e2e';
const adminRetrySuite = process.argv[2] === '--release-admin-retry-e2e';
const publicRetrySuite = process.argv[2] === '--release-public-retry-e2e';
const mailSuite = releaseAdminSuite || releaseAuthSuite || adminRetrySuite || publicRetrySuite;
const recoverySuite =
  process.argv[2] === '--guest-recovery-e2e' ||
  raceSuite ||
  syncSuite ||
  aclSuite ||
  privacySuite ||
  financeSuite ||
  actualSuite ||
  rolesSuite ||
  remainingSuite ||
  creationSuite ||
  lifecycleSuite ||
  otherMobileSuite ||
  concurrentSuite ||
  rateSuite ||
  tabFinalizeSuite ||
  releaseMobileSuite ||
  mailSuite;
if (process.argv.length > (recoverySuite ? 3 : 2)) throw Error('Unknown QA mode');
const root = await mkdtemp(join(tmpdir(), 'billok-view-qa-'));
const socket = join(root, 'socket');
await mkdir(socket, { mode: 0o700 });
const dbPort = await port(),
  appPort = await port();
// Fixed non-secret QA sentinel required by the existing isolated SMTP guard.
const password = mailSuite ? 'billokqa_local_only' : randomBytes(24).toString('hex'),
  origin = 'http://localhost:' + appPort;
const url = 'postgresql://billokqa:' + password + '@127.0.0.1:' + dbPort + '/billokqa';
const env: NodeJS.ProcessEnv = {
  PATH: process.env.PATH,
  HOME: root,
  NODE_ENV: 'production',
  DATABASE_URL: url,
  BILLOK_QA_FIXTURES: '1',
  BILLOK_QA_WEBAUTHN_LOOPBACK: '1',
  BILLOK_WEBAUTHN_RP_ID: 'localhost',
  BILLOK_WEBAUTHN_ORIGIN: origin,
  AUTH_URL: origin,
  NEXTAUTH_URL: origin,
  AUTH_SECRET: randomBytes(48).toString('hex'),
  NEXT_TELEMETRY_DISABLED: '1',
  UPLOAD_DIR: join(root, 'uploads'),
  ADMIN_EMAIL: mailSuite ? 'alice@qa.billok.ru' : 'owner@qa.billok.ru',
};
assertDisposableQaDatabase(env);
const pg = new EmbeddedPostgres({
  databaseDir: join(root, 'db'),
  port: dbPort,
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
let db: PrismaClient | undefined,
  started = false,
  server: ReturnType<typeof spawn> | undefined,
  smtp: ReturnType<typeof spawn> | undefined;
try {
  await pg.initialise();
  await pg.start();
  started = true;
  await pg.createDatabase('billokqa');
  execFileSync('node_modules/.bin/prisma', ['db', 'push'], { env, stdio: 'pipe', timeout: 30000 });
  db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }), errorFormat: 'minimal' });
  for (const file of [
    'user_email_lower_unique.sql',
    'user_email_ru_su_guard.sql',
    'owner_bootstrap_identity_guard.sql',
    'guest_person_link_storage_guard.sql',
    'guest_share_link_storage_guard.sql',
  ]) {
    // Execute each existing guard as a complete SQL script, not a split of function bodies.
    const { Client } = await import('pg');
    const c = new Client({ connectionString: url });
    await c.connect();
    try {
      await c.query(await readFile('prisma/after-push/' + file, 'utf8'));
    } finally {
      await c.end();
    }
  }
  if (!recoverySuite) await initializeFreshQaSessionSecurity(db, env);
  async function seed(name: string, email: string) {
    const handle = randomBytes(32).toString('base64url'),
      id = randomBytes(32).toString('base64url');
    const user = await db!.user.create({
      data: { name, email, emailVerified: new Date(), webAuthnUserHandle: handle },
    });
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const jwk = publicKey.export({ format: 'jwk' });
    const cose = Buffer.concat([
      Buffer.from([0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21, 0x58, 0x20]),
      Buffer.from(jwk.x!, 'base64url'),
      Buffer.from([0x22, 0x58, 0x20]),
      Buffer.from(jwk.y!, 'base64url'),
    ]);
    await db!.passkeyCredential.create({
      data: {
        userId: user.id,
        credentialId: id,
        publicKey: cose,
        deviceType: 'singleDevice',
        transports: ['internal'],
      },
    });
    return {
      userId: user.id,
      name,
      id,
      handle,
      privateKey: privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'),
    };
  }
  const fixture = join(root, 'fixtures.json');
  const mobileFixtureEnv: string[] = [];
  if (mailSuite) {
    const smtpPort = await port(),
      httpPort = await port();
    assert.notEqual(smtpPort, httpPort);
    const cert = join(root, 'qa-mail.crt'),
      key = join(root, 'qa-mail.key');
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-days',
        '1',
        '-subj',
        '/CN=localhost',
        '-addext',
        'subjectAltName=DNS:localhost,IP:127.0.0.1',
        '-keyout',
        key,
        '-out',
        cert,
      ],
      { stdio: 'ignore', timeout: 30000 },
    );
    Object.assign(env, {
      BILLOK_QA_SMTP_PORT: String(smtpPort),
      BILLOK_QA_MAIL_HTTP_PORT: String(httpPort),
      BILLOK_QA_TLS_KEY: key,
      BILLOK_QA_TLS_CERT: cert,
      NODE_EXTRA_CA_CERTS: cert,
      EMAIL_SERVER_HOST: '127.0.0.1',
      EMAIL_SERVER_PORT: String(smtpPort),
      EMAIL_SERVER_USER: 'billok-qa',
      EMAIL_SERVER_PASSWORD: 'qa-local-only',
      EMAIL_FROM: 'noreply@billok.ru',
    });
    smtp = spawn(process.execPath, ['scripts/qa-smtp-mailbox.mjs'], { env, stdio: 'ignore' });
    const mailbox = 'http://127.0.0.1:' + httpPort;
    let ready = false;
    for (let attempt = 0; attempt < 30; attempt++) {
      try {
        if ((await fetch(mailbox + '/health')).ok) {
          ready = true;
          break;
        }
      } catch {}
      await delay(250);
    }
    assert(ready, 'Isolated SMTP failed to start');
    mobileFixtureEnv.push('-e', 'BILLOK_QA_MAILBOX_URL=' + mailbox);
    console.log('QA_ISOLATED_SMTP=PASS');
  }
  if (recoverySuite) {
    // Reuse the official CI fixture setup and real Passkey proof transport.
    execFileSync('node_modules/.bin/tsx', ['prisma/seed.ts'], { env, stdio: 'pipe', timeout: 60000 });
    const authFixtureOutput = execFileSync('node_modules/.bin/tsx', ['e2e/seed-mobile-auth-journey.ts'], {
      env: { ...env, BILLOK_QA_PASSKEY_FILE: fixture },
      encoding: 'utf8',
      timeout: 60000,
    });
    if (releaseAuthSuite) {
      for (const line of authFixtureOutput.trim().split('\n')) {
        assert.match(line, /^BILLOK_QA_(AUTH_INVITE_RU|AUTH_INVITE_SU|EXPIRED_CONFIRM)=[A-Za-z0-9_-]+$/);
        mobileFixtureEnv.push('-e', line);
      }
    }
    if (releaseMobileSuite) {
      const fixtureOutput = execFileSync('node_modules/.bin/tsx', ['e2e/seed-mobile-receipt.ts'], {
        env,
        encoding: 'utf8',
        timeout: 60000,
      });
      for (const line of fixtureOutput.trim().split('\n')) {
        assert.match(line, /^BILLOK_MOBILE_(RECEIPT|GROUP)_ID=[A-Za-z0-9_-]+$/);
        mobileFixtureEnv.push('-e', line);
      }
      assert.equal(mobileFixtureEnv.length, 4);
    }
  } else {
    const first = await seed('QA Первая учётная запись', 'first@qa.billok.ru'),
      second = await seed('QA Вторая учётная запись', 'second@qa.billok.ru');
    const owner = await seed('QA Системный владелец', 'owner@qa.billok.ru');
    await db.ownerBootstrap.create({ data: { id: 1, userId: owner.userId } });
    await db.ownerBootstrap.update({ where: { id: 1 }, data: { completedAt: new Date() } });
    await writeFile(fixture, JSON.stringify({ first, second, owner }), { mode: 0o600 });
  }
  console.log('QA_DISPOSABLE_SCHEMA_AND_PASSKEYS=PASS');
  // Production-mode Next.js build; no test-only substitution of app logic.
  const build = spawn('node_modules/.bin/next', ['build'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  const errors: string[] = [];
  build.stdout.on('data', (d) => {
    output = (output + d).slice(-10000);
    for (const line of String(d).split('\n'))
      if (/Type error|error TS|Error:|Failed to compile|Module not found/i.test(line)) errors.push(line.slice(0, 800));
  });
  build.stderr.on('data', (d) => {
    output = (output + d).slice(-10000);
    for (const line of String(d).split('\n'))
      if (/Type error|error TS|Error:|Failed to compile|Module not found/i.test(line)) errors.push(line.slice(0, 800));
  });
  const code = await new Promise<number | null>((resolve, reject) => {
    build.once('error', reject);
    build.once('exit', resolve);
  });
  if (code !== 0) {
    console.error(
      (errors.slice(0, 20).join('\n') + '\n' + output.slice(-3000))
        .replaceAll(password, '[redacted]')
        .replaceAll(env.AUTH_SECRET!, '[redacted]'),
    );
    throw Error('QA_BUILD_FAILED');
  }
  console.log('QA_COMPILED_NEXT_BUILD=PASS');
  server = spawn('node_modules/.bin/next', ['start', '-H', '127.0.0.1', '-p', String(appPort)], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });
  let logs = '';
  let serverLogBytes = 0;
  server.stdout?.on('data', (d) => {
    serverLogBytes += d.length;
    logs = (logs + d).slice(-8000);
  });
  server.stderr?.on('data', (d) => {
    serverLogBytes += d.length;
    logs = (logs + d).slice(-8000);
  });
  try {
    for (let i = 0; i < 60; i++) {
      try {
        if ((await fetch(origin + '/login', { signal: AbortSignal.timeout(2000) })).ok) break;
      } catch {}
      if (i === 59) throw Error('QA_HTTP_NOT_READY');
      await delay(500);
    }
    console.log('QA_HTTP_READY=PASS');
    const browserRun = spawn(
      'sudo',
      [
        '-n',
        'docker',
        'run',
        '--rm',
        '--network',
        'host',
        '--memory',
        '2g',
        '--cpus',
        '2',
        '--shm-size',
        '512m',
        '-e',
        'BASE_URL=' + origin,
        '-e',
        'BILLOK_QA_FIXTURES=1',
        '-v',
        process.cwd() + ':/work:ro',
        '-v',
        fixture + ':/qa/fixtures.json:ro',
        ...(recoverySuite ? ['-e', 'BILLOK_QA_PASSKEY_FILE=/qa/fixtures.json'] : []),
        ...mobileFixtureEnv,
        '-w',
        '/work',
        'mcr.microsoft.com/playwright:v1.64.1-noble',
        'node',
        ...(recoverySuite
          ? [
              '/work/node_modules/@playwright/test/cli.js',
              'test',
              ...(publicRetrySuite
                ? ['e2e/billok-mobile-public.spec.ts']
                : releaseAuthSuite
                  ? [
                      'e2e/billok-passkey-smoke.spec.ts',
                      'e2e/billok-passkey-login-security.spec.ts',
                      'e2e/billok-passkey-recovery.spec.ts',
                      'e2e/billok-owner-passkey-recovery.spec.ts',
                      'e2e/billok-mobile-auth-journey.spec.ts',
                      'e2e/billok-mobile-public.spec.ts',
                      'e2e/billok-mobile-wide.spec.ts',
                    ]
                  : releaseAdminSuite || adminRetrySuite
                    ? ['e2e/billok-mobile-authenticated.spec.ts']
                    : releaseMobileSuite
                      ? [
                          'e2e/assignment-chip-names.spec.ts',
                          'e2e/claim-share-link.spec.ts',
                          'e2e/groups-archive-manual.spec.ts',
                          'e2e/groups-archive-ui.spec.ts',
                          'e2e/groups-archive-access.spec.ts',
                          'e2e/confirm-dialogs-manual.spec.ts',
                          'e2e/confirm-dialogs-people-splits.spec.ts',
                          'e2e/confirm-dialogs-final.spec.ts',
                          'e2e/billok-mobile-receipt-actions.spec.ts',
                          'e2e/billok-passkey-management-regular.spec.ts',
                          'e2e/groups-archive-financial.spec.ts',
                          'e2e/split-item.spec.ts',
                        ]
                      : tabFinalizeSuite
                        ? ['e2e/claim-tab-identity.spec.ts', 'e2e/finalize-session.spec.ts']
                        : rateSuite
                          ? [
                              'e2e/guest-claim-rate-limit.spec.ts',
                              'e2e/guest-join-rate-limit.spec.ts',
                              'e2e/expired-session.spec.ts',
                            ]
                          : concurrentSuite
                            ? ['e2e/claim-concurrent-edits.spec.ts', 'e2e/claim-person-removal.spec.ts']
                            : otherMobileSuite
                              ? [
                                  'e2e/billok-mobile-receipt-title.spec.ts',
                                  'e2e/billok-mobile-author-group-allocations.spec.ts',
                                ]
                              : [
                                  actualSuite
                                    ? 'e2e/billok-mobile-actual-receipts.spec.ts'
                                    : 'e2e/billok-mobile-guest-split.spec.ts',
                                ]),
              '--project=parallel',
              '--no-deps',
              '--workers=1',
              '--retries=0',
              '--reporter=line',
              '--output=/tmp/billok-guest-recovery-results',
              '--grep',
              publicRetrySuite
                ? 'invited mobile signup waits|Russian login is canonical|mobile confirmation recovery handles'
                : adminRetrySuite
                  ? 'mobile SBP profile persists|Issue 19\\.18:|six-width final authenticated mobile adaptation|TASK-BILLOK-012 real Passkey email change'
                  : releaseAuthSuite ||
                      releaseAdminSuite ||
                      releaseMobileSuite ||
                      tabFinalizeSuite ||
                      rateSuite ||
                      concurrentSuite
                    ? '.'
                    : otherMobileSuite
                      ? 'Issue #19 (13:|section 20:)'
                      : lifecycleSuite
                        ? 'mobile guest finalization reconciles|TASK-BILLOK-002: obsolete create API'
                        : creationSuite
                          ? 'TASK-BILLOK-002: one mobile flow|TASK-BILLOK-003:|Issue #19 14–16:|two grouped payments plus a solo guest'
                          : remainingSuite
                            ? 'Issue 2\\.19\\.3:|Issue 3\\.2:|anonymous mobile participant can join a long-name slot|anonymous mobile guest selects a partial portion'
                            : rolesSuite
                              ? 'Issue 3\\.(3|4):'
                              : actualSuite
                                ? '5\\.22:|Issue #19 12\\.3:|Issue #19 section 19:'
                                : privacySuite
                                  ? 'Issue 3\\.25\\.4\\.2:'
                                  : financeSuite
                                    ? 'Issue 3\\.24\\.1\\.5:'
                                    : aclSuite
                                      ? 'Issue 3\\.14:|Issue 3\\.25\\.(3\\.[123]|4\\.[12]|2\\.4):'
                                      : syncSuite
                                        ? 'Issue 3\\.(14|15|16|17|21):'
                                        : raceSuite
                                          ? 'TASK-BILLOK-002 10–15:|Issue 3\\.7\\.2:|Issue 3\\.6:|Issue 3\\.20:|Issue 3\\.12:|Issue 3\\.18:'
                                          : 'Issue 3\\.8\\.[23]:',
            ]
          : ['scripts/qa-browser-view.mjs']),
      ],
      { stdio: 'inherit', timeout: recoverySuite ? 600000 : 180000 },
    );
    // Keep draining Next.js/embedded Postgres output and processing child
    // events while Chromium runs. execFileSync blocked this event loop.
    const browserExit = await new Promise<number | null>((resolve, reject) => {
      browserRun.once('error', reject);
      browserRun.once('close', resolve);
    });
    console.log('QA_SERVER_OUTPUT_BYTES=' + serverLogBytes);
    if (browserExit !== 0) throw Error('QA_BROWSER_EXIT=' + browserExit);
  } catch (error) {
    console.error('QA_SERVER_OUTPUT_BYTES=' + serverLogBytes, 'QA_SERVER_LOG_TAIL_BYTES=' + Buffer.byteLength(logs));
    throw error;
  }
  console.log(
    publicRetrySuite
      ? 'CHROMIUM_RELEASE_PUBLIC_RETRY_E2E=PASS'
      : releaseAuthSuite
        ? 'CHROMIUM_RELEASE_AUTH_E2E=PASS'
        : adminRetrySuite
          ? 'CHROMIUM_RELEASE_ADMIN_RETRY_E2E=PASS'
          : releaseAdminSuite
            ? 'CHROMIUM_RELEASE_ADMIN_E2E=PASS'
            : releaseMobileSuite
              ? 'CHROMIUM_RELEASE_MOBILE_E2E=PASS'
              : tabFinalizeSuite
                ? 'CHROMIUM_GUEST_TAB_FINALIZE_E2E=PASS'
                : rateSuite
                  ? 'CHROMIUM_GUEST_RATE_E2E=PASS'
                  : concurrentSuite
                    ? 'CHROMIUM_GUEST_CONCURRENT_E2E=PASS'
                    : otherMobileSuite
                      ? 'CHROMIUM_GUEST_OTHER_MOBILE_E2E=PASS'
                      : lifecycleSuite
                        ? 'CHROMIUM_GUEST_LIFECYCLE_E2E=PASS'
                        : creationSuite
                          ? 'CHROMIUM_GUEST_CREATION_E2E=PASS'
                          : remainingSuite
                            ? 'CHROMIUM_GUEST_REMAINING_E2E=PASS'
                            : rolesSuite
                              ? 'CHROMIUM_GUEST_ROLES_E2E=PASS'
                              : actualSuite
                                ? 'CHROMIUM_GUEST_ACTUAL_E2E=PASS'
                                : privacySuite
                                  ? 'CHROMIUM_GUEST_PRIVACY_E2E=PASS'
                                  : financeSuite
                                    ? 'CHROMIUM_GUEST_FINANCE_E2E=PASS'
                                    : aclSuite
                                      ? 'CHROMIUM_GUEST_ACL_E2E=PASS'
                                      : syncSuite
                                        ? 'CHROMIUM_GUEST_SYNC_E2E=PASS'
                                        : raceSuite
                                          ? 'CHROMIUM_GUEST_RACE_E2E=PASS'
                                          : recoverySuite
                                            ? 'CHROMIUM_GUEST_RECOVERY_E2E=PASS'
                                            : 'CHROMIUM_VIEW_QA=PASS',
  );
} finally {
  if (server?.pid) {
    try {
      process.kill(-server.pid, 'SIGTERM');
    } catch {}
    await delay(1000);
  }
  smtp?.kill('SIGTERM');
  await db?.$disconnect();
  if (started) await pg.stop();
  await rm(root, { recursive: true, force: true });
}

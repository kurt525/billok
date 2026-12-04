// Production-mode standalone smoke. Run only inside a network-none,
// unprivileged disposable container with the checkout mounted read-only.
// The public BillOK hostname resolves exclusively to this synthetic TLS proxy.
// No production network, database, Passkey, certificate or secrets are used.
import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, generateKeyPairSync, X509Certificate, createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer as createTcpServer } from 'node:net';
import { createServer as createHttpsServer } from 'node:https';
import { request as httpRequest } from 'node:http';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium, type Browser } from 'playwright';
import { expect } from '@playwright/test';
import { Client } from 'pg';
import { PrismaClient } from '../src/generated/prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { assertDisposableQaDatabase } from './qa-fixture-database';
import { initializeFreshQaSessionSecurity } from './qa-fresh-session-security';

assert.equal(process.env.BILLOK_QA_FIXTURES, '1');
assert.ok(process.getuid && process.getuid() !== 0, 'QA must not run as root');
assert.deepEqual((await readdir('/sys/class/net')).sort(), ['lo'], 'Network-none isolation required');
const origin = 'https://billok.ru';
const root = await mkdtemp(join(tmpdir(), 'billok-private-proxy-'));
const socket = join(root, 'socket');
await mkdir(socket, { mode: 0o700 });
const dbPort = await new Promise<number>((resolve, reject) => {
  const s = createTcpServer();
  s.once('error', reject);
  s.listen(0, '127.0.0.1', () => {
    const addr = s.address();
    if (!addr || typeof addr === 'string') return reject(Error('QA_PORT'));
    s.close(() => resolve(addr.port));
  });
});
const password = randomBytes(24).toString('hex');
const databaseUrl = 'postgresql://billokqa:' + password + '@127.0.0.1:' + dbPort + '/billokqa';
const env: NodeJS.ProcessEnv = {
  PATH: process.env.PATH,
  HOME: root,
  NODE_ENV: 'production',
  DATABASE_URL: databaseUrl,
  BILLOK_QA_FIXTURES: '1',
  BILLOK_WEBAUTHN_ORIGIN: origin,
  BILLOK_WEBAUTHN_RP_ID: 'billok.ru',
  AUTH_URL: origin,
  NEXTAUTH_URL: origin,
  AUTH_SECRET: randomBytes(48).toString('hex'),
  PORT: '3000',
  HOSTNAME: '0.0.0.0',
  NEXT_TELEMETRY_DISABLED: '1',
  UPLOAD_DIR: join(root, 'uploads'),
  ADMIN_EMAIL: 'owner@qa.billok.ru',
};
assertDisposableQaDatabase(env);
const pgBin = join(process.cwd(), 'node_modules/@embedded-postgres/linux-x64/native/bin');
const pgDir = join(root, 'db');
const pgEnv: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: root, LC_ALL: 'C', NODE_ENV: 'production' };
let db: PrismaClient | undefined;
let pgServer: ChildProcess | undefined;
let pgLogs = '';
let app: ChildProcess | undefined;
let browser: Browser | undefined;
let proxy: ReturnType<typeof createHttpsServer> | undefined;
let logs = '';
try {
  // The Playwright image has C/POSIX only. Use the actual pinned PostgreSQL
  // binaries with C locale rather than embedded-postgres's en_US default.
  const passwordFile = join(root, 'pg-password');
  await writeFile(passwordFile, password + '\n', { mode: 0o600 });
  execFileSync(
    join(pgBin, 'initdb'),
    [
      '-D',
      pgDir,
      '--auth=scram-sha-256',
      '--username=billokqa',
      '--pwfile=' + passwordFile,
      '--encoding=UTF8',
      '--locale=C',
    ],
    { env: pgEnv, stdio: 'pipe', timeout: 60000 },
  );
  await rm(passwordFile);
  pgServer = spawn(join(pgBin, 'postgres'), ['-D', pgDir, '-h', '127.0.0.1', '-p', String(dbPort), '-k', socket], {
    env: pgEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  for (const stream of [pgServer.stdout, pgServer.stderr])
    stream?.on('data', (d) => (pgLogs = (pgLogs + d).slice(-6000)));
  const postgresUrl = new URL(databaseUrl);
  postgresUrl.pathname = '/postgres';
  for (let i = 0; i < 80; i++) {
    const client = new Client({
      connectionString: postgresUrl.href,
      connectionTimeoutMillis: 1000,
    });
    try {
      await client.connect();
      await client.query('CREATE DATABASE billokqa');
      break;
    } catch {
      if (i === 79 || pgServer.exitCode !== null) throw Error('QA_POSTGRES_NOT_READY');
      await delay(250);
    } finally {
      await client.end().catch(() => {});
    }
  }
  execFileSync('node_modules/.bin/prisma', ['db', 'push'], { env, stdio: 'pipe', timeout: 60000 });
  db = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl }), errorFormat: 'minimal' });
  for (const file of [
    'user_email_lower_unique.sql',
    'user_email_ru_su_guard.sql',
    'owner_bootstrap_identity_guard.sql',
    'guest_person_link_storage_guard.sql',
    'guest_share_link_storage_guard.sql',
  ]) {
    const client = new Client({ connectionString: databaseUrl });
    await client.connect();
    try {
      await client.query(await readFile('prisma/after-push/' + file, 'utf8'));
    } finally {
      await client.end();
    }
  }
  await initializeFreshQaSessionSecurity(db, env);
  const handle = randomBytes(32).toString('base64url');
  const id = randomBytes(32).toString('base64url');
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const jwk = publicKey.export({ format: 'jwk' });
  const cose = Buffer.concat([
    Buffer.from([0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21, 0x58, 0x20]),
    Buffer.from(jwk.x!, 'base64url'),
    Buffer.from([0x22, 0x58, 0x20]),
    Buffer.from(jwk.y!, 'base64url'),
  ]);
  const owner = await db.user.create({
    data: { name: 'QA Владелец', email: 'owner@qa.billok.ru', emailVerified: new Date(), webAuthnUserHandle: handle },
  });
  await db.passkeyCredential.create({
    data: { userId: owner.id, credentialId: id, publicKey: cose, deviceType: 'singleDevice', transports: ['internal'] },
  });
  await db.ownerBootstrap.create({ data: { id: 1, userId: owner.id } });
  await db.ownerBootstrap.update({ where: { id: 1 }, data: { completedAt: new Date() } });
  console.log('QA_ISOLATED_PG_PASSKEY=PASS');
  app = spawn(process.execPath, ['server.js'], {
    cwd: join(process.cwd(), '.next/standalone'),
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  for (const stream of [app.stdout, app.stderr]) stream?.on('data', (d) => (logs = (logs + d).slice(-20000)));
  for (let i = 0; i < 80; i++) {
    try {
      if ((await fetch('http://127.0.0.1:3000/api/health', { signal: AbortSignal.timeout(1500) })).ok) break;
    } catch {}
    if (i === 79 || app.exitCode !== null) throw Error('QA_APP_NOT_READY');
    await delay(250);
  }
  const key = join(root, 'qa.key'),
    cert = join(root, 'qa.crt');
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
      '/CN=billok.ru',
      '-addext',
      'subjectAltName=DNS:billok.ru',
      '-keyout',
      key,
      '-out',
      cert,
    ],
    { stdio: 'ignore' },
  );
  const certificate = await readFile(cert);
  const pin = createHash('sha256')
    .update(new X509Certificate(certificate).publicKey.export({ type: 'spki', format: 'der' }))
    .digest('base64');
  // Model the trusted TLS termination boundary, not a bypass of app auth.
  proxy = createHttpsServer({ key: await readFile(key), cert: certificate }, (incoming, outgoing) => {
    const headers = {
      ...incoming.headers,
      host: 'billok.ru',
      'x-forwarded-host': 'billok.ru',
      'x-forwarded-proto': 'https',
      'x-forwarded-port': '443',
      'x-forwarded-for': '127.0.0.1',
    };
    const upstream = httpRequest(
      { hostname: '127.0.0.1', port: 3000, path: incoming.url, method: incoming.method, headers },
      (response) => {
        outgoing.writeHead(response.statusCode ?? 502, response.headers);
        response.pipe(outgoing);
      },
    );
    upstream.on('error', () => {
      if (!outgoing.headersSent) outgoing.writeHead(502);
      outgoing.end();
    });
    incoming.pipe(upstream);
  });
  await new Promise<void>((resolve, reject) => {
    proxy!.once('error', reject);
    proxy!.listen(443, '127.0.0.1', resolve);
  });
  browser = await chromium.launch({
    args: [
      '--no-proxy-server',
      '--host-resolver-rules=MAP billok.ru 127.0.0.1',
      '--ignore-certificate-errors-spki-list=' + pin,
    ],
  });
  const context = await browser.newContext({
    baseURL: origin,
    viewport: { width: 393, height: 704 },
    isMobile: true,
    hasTouch: true,
  });
  const page = await context.newPage();
  const response = await page.goto('/login', { waitUntil: 'domcontentloaded' });
  assert.equal(response?.status(), 200);
  await expect(page.getByTestId('passkey-login')).toBeVisible({ timeout: 30000 });
  assert.equal(await page.evaluate(() => isSecureContext), true);
  await expect(page.locator('html')).toHaveAttribute('lang', 'ru');
  console.log('QA_CANONICAL_HTTPS_LOGIN=PASS');
  // Probe historical URL preservation without following or authenticating it.
  const legacy = await context.request.get('/ru/split/qa-token/claim?view=a%20b', {
    maxRedirects: 0,
    ignoreHTTPSErrors: true,
  });
  assert.equal(legacy.status(), 307);
  assert.equal(new URL(legacy.headers().location!, origin).href, origin + '/split/qa-token/claim?view=a%20b');
  const anonymous = await context.request.get('/admin', { maxRedirects: 0, ignoreHTTPSErrors: true });
  assert.equal(anonymous.status(), 307);
  assert.equal(new URL(anonymous.headers().location!, origin).pathname, '/login');
  for (const headers of [{ 'x-forwarded-host': 'other.invalid' }, { 'x-forwarded-proto': 'http' }]) {
    const invalid = await fetch('http://127.0.0.1:3000/login', {
      redirect: 'manual',
      headers: { host: 'billok.ru', 'x-forwarded-host': 'billok.ru', 'x-forwarded-proto': 'https', ...headers },
    });
    assert.equal(invalid.status, 403);
  }
  console.log('QA_LEGACY_REDIRECT_AND_ORIGIN_GUARD=PASS');
  const cdp = await context.newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  await cdp.send('WebAuthn.addCredential', {
    authenticatorId,
    credential: {
      credentialId: Buffer.from(id, 'base64url').toString('base64'),
      isResidentCredential: true,
      rpId: 'billok.ru',
      privateKey: privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'),
      signCount: 0,
      userHandle: Buffer.from(handle, 'base64url').toString('base64'),
    },
  });
  async function login() {
    await page.getByTestId('passkey-login').click();
    await page.waitForURL(/\/dashboard(?:\?.*)?$/, { timeout: 30000 });
    await expect(page.getByRole('heading', { name: 'Главная' })).toBeVisible({ timeout: 30000 });
  }
  await login();
  await page.goto('/admin', { waitUntil: 'domcontentloaded' });
  const version = JSON.parse(await readFile('package.json', 'utf8')).version;
  await expect(page.getByTestId('admin-system-version')).toHaveText('v' + version, { timeout: 30000 });
  await page.getByTestId('owner-users-nav').click();
  await expect(page.getByTestId('owner-users-page')).toBeVisible({ timeout: 30000 });
  await expect(page.getByText('owner@qa.billok.ru', { exact: true }).first()).toBeVisible({ timeout: 30000 });
  console.log('QA_HTTPS_REAL_PASSKEY_AND_OWNER_QUERIES=PASS');
  for (const width of [320, 360, 393, 412, 430, 480, 600, 720]) {
    await page.setViewportSize({ width, height: 704 });
    await page.evaluate(() => (document.documentElement.style.fontSize = '125%'));
    await expect(page.getByTestId('owner-users-page')).toBeVisible();
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1),
      false,
      'Owner users overflow at ' + width,
    );
  }
  console.log('QA_OWNER_USERS_8_WIDTHS_FONT_125=PASS');
  const other = await context.newPage();
  await other.goto('/admin');
  await expect(other.getByTestId('admin-system-version')).toHaveText('v' + version, { timeout: 30000 });
  await page.bringToFront();
  await page.getByRole('button', { name: 'Открыть меню' }).click();
  const logoutResponse = page.waitForResponse(
    (r) => new URL(r.url()).pathname === '/api/auth/signout' && r.request().method() === 'POST',
  );
  await page.getByRole('button', { name: 'Выйти', exact: true }).click();
  const logout = await logoutResponse;
  assert.equal(logout.status(), 200);
  assert.equal(logout.headers()['x-billok-account-state'], 'inactive');
  await page.waitForURL(/\/login(?:\?.*)?$/, { timeout: 30000 });
  await other.bringToFront();
  await other.waitForURL(/\/login(?:\?.*)?$/, { timeout: 30000 });
  assert.equal(await db.browserSession.count({ where: { userId: owner.id, kind: 'ACCOUNT', revokedAt: null } }), 0);
  console.log('QA_HTTPS_SERVER_REVOCATION_AND_TWO_TAB_LOGOUT=PASS');
  await page.bringToFront();
  await expect(page.getByTestId('passkey-login')).toBeVisible();
  await login();
  await page.goto('/admin');
  await expect(page.getByTestId('admin-system-version')).toHaveText('v' + version);
  assert.doesNotMatch(logs, /Failed to proxy/);
  console.log('QA_HTTPS_RELOGIN_NO_EXTERNAL_REWRITE=PASS');
} catch (error) {
  // Avoid returning raw application exceptions or credentials.
  console.error(String(error).replaceAll(password, '[redacted]').replaceAll(env.AUTH_SECRET!, '[redacted]'));
  console.error(
    logs
      .split('\n')
      .filter((line) => /Failed to proxy|ETIMEDOUT|Error:|^.*Ready in/.test(line))
      .slice(-15)
      .join('\n')
      .replaceAll(password, '[redacted]')
      .replaceAll(env.AUTH_SECRET!, '[redacted]'),
  );
  if (pgLogs) console.error(pgLogs.replaceAll(password, '[redacted]'));
  process.exitCode = 1;
} finally {
  await browser?.close();
  proxy?.close();
  app?.kill('SIGTERM');
  await db?.$disconnect();
  if (pgServer && pgServer.exitCode === null) {
    const exit = new Promise<void>((resolve) => pgServer!.once('exit', () => resolve()));
    pgServer.kill('SIGTERM');
    await Promise.race([exit, delay(5000)]);
    if (pgServer.exitCode === null) pgServer.kill('SIGKILL');
  }
  await rm(root, { recursive: true, force: true });
}

if (!process.exitCode) console.log('QA_PRIVATE_PROXY_SMOKE=PASS');

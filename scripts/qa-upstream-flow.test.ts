// Explicit isolated integration acceptance, never part of production startup.
// Run: vitest run --config scripts/qa-upstream-flow.vitest.config.ts
import { expect, it, vi } from 'vitest';
import { encode } from '@auth/core/jwt';
import { canonicalBrowserProofTranscript, type BrowserPublicJwk } from '../src/lib/browser-proof-contract';
import { parseBrowserPublicKey } from '../src/server/lib/browser-request-proof';
import { createAccountBrowserSession } from '../src/server/lib/account-browser-session';
import type { VerifiedBrowserEnrollment } from '../src/server/lib/browser-enrollment';
import { upstreamSessionFingerprint, verifiedUpstreamActor } from '../src/server/lib/upstream-session-binding';
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign as signBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { checkRateLimit, peekRateLimit } from '../src/server/lib/rate-limit';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import EmbeddedPostgres from 'embedded-postgres';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../src/generated/prisma/client';
import type { CryptoRole, WorkerResponse } from '../src/server/lib/upstream-crypto-protocol';
import type { OwnerPasskeyAction } from '../src/server/lib/owner-passkey-action-approval';
import type { Session } from 'next-auth';

const qa = vi.hoisted(() => ({
  build: 'b'.repeat(40),
  database: null as PrismaClient | null,
  session: null as Session | null,
  incoming: '',
  sockets: '',
  lease: '',
  snapshot: '',
  implementationSnapshot: '',
  bootObservation: '',
  generation: null as import('../src/server/lib/upstream-generation').ActiveGeneration | null,
  workers: {} as Record<CryptoRole, (input: unknown) => Promise<WorkerResponse>>,
}));
// Only fixture socket/mount paths and build configuration are substituted.
// The real Unix transport, worker, GnuPG, inbox reader, PostgreSQL and
// WebAuthn verification are exercised; the production paths stay fixed.
vi.mock('../src/server/lib/upstream-crypto-protocol', async (original) => {
  const real = await original<typeof import('../src/server/lib/upstream-crypto-protocol')>();
  return { ...real, cryptoSocket: (role: CryptoRole) => join(qa.sockets, role + '.sock') };
});
vi.mock('../src/server/lib/upstream-inbox', async (original) => {
  const real = await original<typeof import('../src/server/lib/upstream-inbox')>();
  return {
    ...real,
    readIncomingContainer: (id: string) =>
      real.readIncomingContainer(id, qa.incoming, { directoryUid: process.getuid!(), fileUid: process.getuid!() }),
  };
});
vi.mock('../src/server/lib/upstream-snapshot', async (original) => {
  const real = await original<typeof import('../src/server/lib/upstream-snapshot')>();
  return { ...real, readDiscoverySnapshot: (uid: number) => real.readDiscoverySnapshot(uid, qa.snapshot) };
});
vi.mock('../src/server/lib/upstream-generation', async (original) => {
  const real = await original<typeof import('../src/server/lib/upstream-generation')>();
  return {
    ...real,
    readGenerationState: async () => qa.generation,
    readActiveGeneration: async () => qa.generation,
    readBootObservation: async (current: import('../src/server/lib/upstream-generation').ActiveGeneration) => {
      const bytes = await readFile(qa.bootObservation).catch(() => null);
      return bytes ? real.parseBootObservation(bytes, current) : null;
    },
    requireActiveGeneration: async () => {
      if (!qa.generation) throw new Error('CRYPTO_GENERATION_UNAVAILABLE');
      return qa.generation;
    },
  };
});
vi.mock('../src/server/lib/upstream-generation-lease', async (original) => {
  const real = await original<typeof import('../src/server/lib/upstream-generation-lease')>();
  return {
    ...real,
    withGenerationLease: async (fn: () => Promise<unknown>) =>
      real.withSharedFileLease(qa.lease, process.getuid!(), async () => {
        if (!qa.generation) throw new Error('CRYPTO_GENERATION_UNAVAILABLE');
        return fn();
      }),
  };
});
vi.mock('../src/server/lib/upstream-implementation-contract', async (original) => {
  const real = await original<typeof import('../src/server/lib/upstream-implementation-contract')>();
  return {
    ...real,
    readImplementationSnapshot: (uid: number) => real.readImplementationSnapshot(uid, qa.implementationSnapshot),
  };
});
vi.mock('../src/server/lib/build-info', () => ({
  getBuildInfo: () => ({ commitSha: qa.build, version: '1.7.0', release: null }),
}));
// Use real tRPC middleware and the disposable database, never an actual
// Auth.js singleton or SMTP server in this server integration scenario.
vi.mock('../src/server/auth', () => ({ auth: async () => qa.session }));
vi.mock('../src/server/db', () => ({
  db: new Proxy(
    {},
    {
      get: (_target, key) => {
        if (!qa.database) throw new Error('QA_DATABASE_UNAVAILABLE');
        const value: unknown = Reflect.get(qa.database, key);
        return typeof value === 'function' ? value.bind(qa.database) : value;
      },
    },
  ),
}));
vi.mock('next/headers', () => ({ cookies: vi.fn() }));
vi.mock('../src/server/lib/transactional-email', () => ({
  sendBillokTransactionalEmail: vi.fn().mockResolvedValue(undefined),
}));

import { createCryptoWorker } from '../src/server/lib/upstream-crypto-worker';
import { listenCryptoWorker } from '../src/server/lib/upstream-crypto-socket';
import { callCryptoWorker } from '../src/server/lib/upstream-crypto-client';
import { cryptoSocket } from '../src/server/lib/upstream-crypto-protocol';
import { inspectPublicKey } from '../src/server/lib/upstream-key-material';
import { signEncryptEnvelope, decryptVerifiedEnvelope } from '../src/server/lib/upstream-openpgp';
import { validateDecisionSnapshotV2, REQUIRED_BILLOK_CI_JOBS } from '../src/server/lib/upstream-v2-export-contract';
import { applyImplementationSnapshot } from '../src/server/lib/upstream-implementation-storage';
import {
  parseImplementationSnapshot,
  encodeImplementationSnapshot,
  parseImplementationDeclaration,
  implementationDeclarationHash,
} from '../src/server/lib/upstream-implementation-contract';
import { exportUpstreamSnapshotV2 } from '../src/server/lib/upstream-v2-snapshot-storage';
import { approvedScopeV2Schema } from '../src/server/lib/upstream-v2-contract';
import { encodeUpstreamEnvelope } from '../src/server/lib/upstream-envelope';
import { listIncomingPackages, readIncomingContainer } from '../src/server/lib/upstream-inbox';
import { cleanupConsumedInbox } from '../src/server/lib/upstream-inbox-cleanup';
import {
  applyDiscoverySnapshot,
  enqueueUpstreamNotice,
  issueUpstreamRequest,
  updateUpstreamDecision,
} from '../src/server/lib/upstream-storage';
import { parseDiscoverySnapshot, addDays, moscowWeek } from '../src/server/lib/upstream-snapshot';
import {
  expireUpstreamExchange,
  enqueueBootRecoveryNotice,
  deliverUpstreamNotice,
} from '../src/server/lib/upstream-maintenance';
import {
  prepareKeyRegistration,
  confirmKeyChange,
  prepareKeyDisable,
  prepareKeyRevocation,
  prepareAnalysisImport,
  confirmAnalysisImport,
  prepareDecisionExport,
  issueDecisionReviewRequest,
  prepareDecisionReview,
  confirmDecisionReview,
  confirmDecisionExport,
  validateUpstreamApprovalTarget,
  listCryptoKeys,
  cancelCryptoOperation,
} from '../src/server/lib/upstream-crypto-operations';
import {
  beginOwnerPasskeyActionApproval,
  finishOwnerPasskeyActionApproval,
  ownerSessionFingerprint,
  OWNER_APPROVAL_BINDING_COOKIE,
} from '../src/server/lib/owner-passkey-action-approval';
import { POST as approvalStart } from '../src/app/api/webauthn/owner/approval/start/route';
import { POST as approvalFinish } from '../src/app/api/webauthn/owner/approval/finish/route';
import { decisionCardId } from '../src/server/lib/upstream-review-decisions';
import { unitIdV2, unitDefinitionHashV2, scopeHashV2 } from '../src/server/lib/upstream-v2-contract';
import { updateUpstreamDecisionV2 } from '../src/server/lib/upstream-decision-review-storage';
import { assertDisposableQaDatabase } from './qa-fixture-database';
import { createTRPCRouter } from '../src/server/trpc/init';
import { upstreamRouter } from '../src/server/trpc/routers/upstream';
import { securityTargetFingerprint } from '../src/server/lib/security-event-audit';
const qaRouter = createTRPCRouter({ admin: createTRPCRouter({ upstream: upstreamRouter }) });

const hash = (value: Uint8Array | string) => createHash('sha256').update(value).digest('hex');
const gpg = (home: string, args: string[], input?: Uint8Array) =>
  execFileSync(
    '/usr/bin/gpg',
    ['--no-options', '--homedir', home, '--batch', '--no-tty', '--no-auto-key-retrieve', ...args],
    { input, stdio: ['pipe', 'pipe', 'pipe'], timeout: 15000 },
  );
const b64 = (b: Uint8Array) => Buffer.from(b).toString('base64');

it('реальные PostgreSQL + GnuPG + криптографическая проверка WebAuthn: регистрация, импорт, голосование, экспорт, отзыв', async () => {
  const root = await mkdtemp(join(tmpdir(), 'billok-qa-flow-'));
  const homes = ['owner', 'server', 'sign', 'decrypt', 'inspect'].map((v) => join(root, v));
  const [ownerHome, serverHome, signHome, decryptHome, inspectHome] = homes as [string, string, string, string, string];
  const inboxRoot = join(root, 'inbox');
  qa.incoming = join(inboxRoot, 'incoming');
  qa.sockets = join(root, 'ipc');
  qa.lease = join(root, 'exchange.lock');
  qa.snapshot = join(root, 'snapshot.json');
  qa.implementationSnapshot = join(root, 'implementation.json');
  qa.bootObservation = join(root, 'boot-recovery.json');
  await writeFile(qa.lease, '', { mode: 0o644 });
  const servers: Server[] = [];
  const socketDir = join(root, 'pgsock');
  const port = await new Promise<number>((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const address = s.address();
      if (!address || typeof address === 'string') return reject(Error('port'));
      s.close(() => resolve(address.port));
    });
  });
  const password = randomBytes(24).toString('hex');
  const url = 'postgresql://billokqa:' + password + '@127.0.0.1:' + port + '/billokqa';
  const pg = new EmbeddedPostgres({
    databaseDir: join(root, 'db'),
    port,
    user: 'billokqa',
    password,
    authMethod: 'scram-sha-256',
    persistent: true,
    createPostgresUser: false,
    initdbFlags: ['--encoding=UTF8', '--locale=C'],
    postgresFlags: ['-h', '127.0.0.1', '-k', socketDir],
    onLog: () => {},
    onError: () => {},
  });
  let db: PrismaClient | undefined;
  let running = false;
  try {
    await mkdir(inboxRoot, { mode: 0o700 });
    for (const dir of [...homes, qa.incoming, join(inboxRoot, 'quarantine'), socketDir, qa.sockets])
      await mkdir(dir, { mode: 0o700 });
    await chmod(qa.incoming, 0o2750);
    await writeFile(join(inboxRoot, 'cleanup.lock'), '', { mode: 0o600 });
    await pg.initialise();
    await pg.start();
    running = true;
    await pg.createDatabase('billokqa');
    const qaEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: root,
      NODE_ENV: 'test',
      DATABASE_URL: url,
      BILLOK_QA_FIXTURES: '1',
    };
    assertDisposableQaDatabase(qaEnv);
    execFileSync('node_modules/.bin/prisma', ['db', 'push'], { env: qaEnv, stdio: 'pipe', timeout: 30000 });
    db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }), errorFormat: 'minimal' });
    const store = db;
    qa.database = store;
    // db push creates the structural models but cannot create manual CHECK
    // constraints. Apply the exact CHECK statements from the migration to
    // the disposable fixture, without running production deployment code.
    const implementationSql = await readFile('prisma/migrations/upstream_review_implementation.sql', 'utf8');
    const checks = implementationSql
      .slice(implementationSql.indexOf('-- Дополнительные ограничения целостности'))
      .replace(/\bCOMMIT;\s*$/u, '');
    for (const statement of checks
      .split(';')
      .map((v) => v.trim())
      .filter(Boolean))
      await store.$executeRawUnsafe(statement);
    console.log('FLOW_V2_SQL_CONSTRAINTS=PASS');

    const owner = await store.user.create({
      data: { email: 'owner-flow-qa@mail.ru', name: 'QA', emailVerified: new Date() },
    });
    await store.ownerBootstrap.create({ data: { id: 1, userId: owner.id, completedAt: new Date() } });
    // Real ES256 WebAuthn assertions using a test-only generated authenticator.
    // The test directly provisions a fixture credential; no production login,
    // no fabricated proof row and no mock of verifyAuthenticationResponse.
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const jwk = publicKey.export({ format: 'jwk' });
    const cose = Buffer.concat([
      Buffer.from('a5010203262001215820', 'hex'),
      Buffer.from(jwk.x!, 'base64url'),
      Buffer.from('225820', 'hex'),
      Buffer.from(jwk.y!, 'base64url'),
    ]);
    const credentialId = randomBytes(32).toString('base64url');
    const credential = await store.passkeyCredential.create({
      data: { userId: owner.id, credentialId, publicKey: cose, deviceType: 'singleDevice' },
    });
    const secret = randomBytes(48).toString('base64url');
    vi.stubEnv('AUTH_SECRET', secret);
    const salt = '__Secure-authjs.session-token';
    vi.stubEnv('BILLOK_WEBAUTHN_ORIGIN', 'https://billok.ru');
    vi.stubEnv('BILLOK_WEBAUTHN_RP_ID', 'billok.ru');
    await store.sessionSecurityCutover.create({
      data: { id: 1, protocolVersion: 2, migrationId: randomUUID(), auditCounts: {}, invariantHash: 'a'.repeat(64) },
    });
    const browserKey = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const browserPublic = parseBrowserPublicKey(browserKey.publicKey.export({ format: 'jwk' }) as BrowserPublicJwk);
    // This is a fresh disposable database. Provision only test logins;
    // no runtime bypass, actual JWT and P-256 proof verification below.
    const enrollment = {
      keyX: browserPublic.jwk.x,
      keyY: browserPublic.jwk.y,
      keyThumbprint: browserPublic.thumbprint,
    } as VerifiedBrowserEnrollment;
    const issueBrowserLogin = async (userId: string, version: number) =>
      store.$transaction((tx) => createAccountBrowserSession(tx, { userId, version, enrollment, now: new Date() }));
    const firstId = await issueBrowserLogin(owner.id, owner.sessionSecurityVersion);
    const secondId = await issueBrowserLogin(owner.id, owner.sessionSecurityVersion);
    const login = {
      id: owner.id,
      sessionSecurityValid: true,
      sessionSecurityVersion: owner.sessionSecurityVersion,
      impersonationSessionNonce: randomBytes(32).toString('base64url'),
    };
    const headers = new Headers();
    let logicalId = firstId;
    const refresh = async (nonce = login.impersonationSessionNonce) => {
      logicalId = nonce === login.impersonationSessionNonce ? firstId : secondId;
      const token = await encode({
        token: { ...login, impersonationSessionNonce: nonce, browserSessionId: logicalId },
        secret,
        salt,
        maxAge: 43200,
      });
      headers.set('cookie', salt + '=' + token);
    };
    const signedRequest = (
      path = '/api/trpc/admin.upstream.releases',
      method = 'GET',
      body = '',
      extra?: Headers,
      id = logicalId,
    ) => {
      const h = new Headers(extra ?? headers);
      const proofId = randomUUID(),
        issuedAt = Date.now();
      const transcript = canonicalBrowserProofTranscript({
        origin: 'https://billok.ru',
        method,
        target: path,
        bodyHash: createHash('sha256').update(body).digest('hex'),
        scope: { kind: 'ACCOUNT', id },
        keyThumbprint: browserPublic.thumbprint,
        issuedAt,
        proofId,
      });
      const signature = signBytes('sha256', Buffer.from(transcript), {
        key: browserKey.privateKey,
        dsaEncoding: 'ieee-p1363',
      }).toString('base64url');
      h.set(
        'x-billok-browser-proof',
        Buffer.from(JSON.stringify({ proofId, issuedAt, signature })).toString('base64url'),
      );
      return new Request('https://billok.ru' + path, { method, headers: h, ...(method === 'GET' ? {} : { body }) });
    };
    await refresh();
    const actor = await verifiedUpstreamActor(store, signedRequest(), owner.id);
    const caller = qaRouter.createCaller({
      db: store,
      session: { user: { id: owner.id, email: owner.email }, expires: new Date(Date.now() + 3600000).toISOString() },
      // Internal business-rule caller: supply a fresh signed test request.
      // Real HTTP approval handlers below sign their actual path and body.
      get request() {
        return signedRequest();
      },
      headers,
      impersonating: null,
      guest: null,
      locale: 'ru',
    });
    // Real 8/2s server limiter: the integration scenario must not rely on
    // GnuPG or PostgreSQL being slow enough to stay within the window.
    const cryptoRateKey = 'upstream-crypto:' + owner.id;
    const paced =
      <A extends unknown[], R>(operation: (...args: A) => Promise<R>) =>
      async (...args: A): Promise<R> => {
        const budget = peekRateLimit(cryptoRateKey, 8);
        if (!budget.allowed) {
          expect(budget.retryAfterMs).toBeLessThanOrEqual(2000);
          await sleep(budget.retryAfterMs + 20);
        }
        expect(peekRateLimit(cryptoRateKey, 8).allowed).toBe(true);
        return operation(...args);
      };
    const pacedCrypto = {
      proveKey: paced(caller.admin.upstream.proveKey),
      confirmKey: paced(caller.admin.upstream.confirmKey),
      prepareImport: paced(caller.admin.upstream.prepareImport),
      confirmImport: paced(caller.admin.upstream.confirmImport),
      prepareImportV2: paced(caller.admin.upstream.prepareImportV2),
      requestReview: paced(caller.admin.upstream.requestReview),
      prepareReview: paced(caller.admin.upstream.prepareReview),
      cancelCrypto: paced(caller.admin.upstream.cancelCrypto),
      prepareExportV2: paced(caller.admin.upstream.prepareExportV2),
      confirmExport: paced(caller.admin.upstream.confirmExport),
    };
    const ordinary = await store.user.create({
      data: { email: 'upstream-ordinary-qa@mail.ru', name: 'QA ordinary', emailVerified: new Date() },
    });
    const ordinaryId = await issueBrowserLogin(ordinary.id, ordinary.sessionSecurityVersion);
    const ordinaryJWT = await encode({
      token: {
        id: ordinary.id,
        sessionSecurityValid: true,
        sessionSecurityVersion: ordinary.sessionSecurityVersion,
        browserSessionId: ordinaryId,
      },
      secret,
      salt,
      maxAge: 43200,
    });
    const ordinaryCaller = qaRouter.createCaller({
      db: store,
      session: {
        user: { id: ordinary.id, email: ordinary.email },
        expires: new Date(Date.now() + 3600000).toISOString(),
      },
      request: null,
      headers,
      impersonating: null,
      guest: null,
      locale: 'ru',
    });

    for (let i = 0; i < 8; i++) expect(checkRateLimit(cryptoRateKey, 8, 2000).allowed).toBe(true);
    await expect(caller.admin.upstream.cancelCrypto({ operationId: '0'.repeat(32) })).rejects.toMatchObject({
      code: 'TOO_MANY_REQUESTS',
    });
    console.log('FLOW_CRYPTO_REAL_BURST_LIMIT=PASS');

    const env = { NEXTAUTH_URL: 'https://billok.ru', BILLOK_WEBAUTHN_RP_ID: 'billok.ru' };
    let counter = 0;
    async function approveReviewHttp(
      targetId: string,
      action: 'UPSTREAM_DECISION_REVIEW' | 'OWNER_SETTING_UPDATE' = 'UPSTREAM_DECISION_REVIEW',
    ) {
      // The real route handlers, genuine DB-backed target and a real ES256
      // assertion. Only Auth.js session retrieval and the isolated DB/socket
      // addresses are fixtures. No production HTTP request is sent.
      vi.stubEnv('BILLOK_WEBAUTHN_RP_ID', 'billok.ru');
      vi.stubEnv('BILLOK_WEBAUTHN_ORIGIN', 'https://billok.ru');
      qa.session = {
        user: { id: owner.id, email: owner.email },
        expires: new Date(Date.now() + 3600000).toISOString(),
      };
      const makeRequest = (step: 'start' | 'finish', payload: unknown, cookie?: string) => {
        const h = new Headers(headers);
        h.set('content-type', 'application/json');
        if (cookie) h.set('cookie', h.get('cookie') + '; ' + cookie);
        const ordinaryRequest = qa.session?.user?.id === ordinary.id;
        if (ordinaryRequest) h.set('cookie', salt + '=' + ordinaryJWT);
        return signedRequest(
          '/api/webauthn/owner/approval/' + step,
          'POST',
          JSON.stringify(payload),
          h,
          ordinaryRequest ? ordinaryId : logicalId,
        );
      };
      const wrong = await approvalStart(
        makeRequest('start', { action: 'UPSTREAM_DECISION_REVIEW', targetId: '0'.repeat(64) }),
      );
      expect(wrong.status).toBe(403);
      qa.session = {
        user: { id: ordinary.id, email: ordinary.email },
        expires: new Date(Date.now() + 3600000).toISOString(),
      };
      expect((await approvalStart(makeRequest('start', { action, targetId }))).status).toBe(403);
      qa.session = {
        user: { id: owner.id, email: owner.email },
        expires: new Date(Date.now() + 3600000).toISOString(),
      };
      const response = await approvalStart(makeRequest('start', { action, targetId }));
      expect(response.status).toBe(200);
      const { options } = (await response.json()) as { options: { challenge: string } };
      const binding = response.headers.get('set-cookie')?.split(';')[0];
      expect(binding?.startsWith(OWNER_APPROVAL_BINDING_COOKIE + '=')).toBe(true);
      expect(response.headers.get('set-cookie')).toContain('HttpOnly');
      expect(response.headers.get('set-cookie')).toContain('Secure');
      const clientData = Buffer.from(
        JSON.stringify({
          type: 'webauthn.get',
          challenge: options.challenge,
          origin: 'https://billok.ru',
          crossOrigin: false,
        }),
      );
      const authData = Buffer.alloc(37);
      createHash('sha256').update('billok.ru').digest().copy(authData);
      authData[32] = 0x05;
      authData.writeUInt32BE(++counter, 33);
      const assertion = {
        id: credentialId,
        rawId: credentialId,
        type: 'public-key',
        clientExtensionResults: {},
        response: {
          clientDataJSON: clientData.toString('base64url'),
          authenticatorData: authData.toString('base64url'),
          signature: signBytes(
            'sha256',
            Buffer.concat([authData, createHash('sha256').update(clientData).digest()]),
            privateKey,
          ).toString('base64url'),
        },
      };
      expect((await approvalFinish(makeRequest('finish', assertion))).status).toBe(403);
      await refresh(randomBytes(32).toString('base64url'));
      expect((await approvalFinish(makeRequest('finish', assertion, binding))).status).toBe(403);
      await refresh();
      const verified = await approvalFinish(makeRequest('finish', assertion, binding));
      expect(verified.status).toBe(200);
      const { approvalToken } = (await verified.json()) as { approvalToken: string };
      expect(approvalToken).toMatch(/^[A-Za-z0-9_-]{43}$/u);
      const proof = await store.ownerPasskeyActionProof.findUniqueOrThrow({
        where: { tokenHash: hash(approvalToken) },
      });
      expect(proof).toMatchObject({
        action,
        ownerActionTargetId: targetId,
        sessionBindingHash:
          action === 'OWNER_SETTING_UPDATE'
            ? await ownerSessionFingerprint(store, signedRequest(), owner.id)
            : actor.sessionHash,
        consumedAt: null,
      });
      expect((await approvalFinish(makeRequest('finish', assertion, binding))).status).toBe(403);
      qa.session = null;
      console.log('FLOW_V2_REAL_HTTP_PASSKEY_APPROVAL=PASS');
      return approvalToken;
    }
    async function approve(
      action: OwnerPasskeyAction,
      targetId: string,
      extra?: { id: string; privateKey: typeof privateKey; beforeFinish?: () => Promise<void> },
      forActor = actor,
    ) {
      expect(await validateUpstreamApprovalTarget(store, forActor, action, targetId)).toBe(true);
      const bindingSecret = randomBytes(32).toString('base64url');
      const options = await beginOwnerPasskeyActionApproval({
        db: store,
        userId: owner.id,
        sessionHash: forActor.sessionHash,
        account: forActor.account,
        bindingSecret,
        action,
        targetId,
        env,
      });
      const clientData = Buffer.from(
        JSON.stringify({
          type: 'webauthn.get',
          challenge: options.challenge,
          origin: 'https://billok.ru',
          crossOrigin: false,
        }),
      );
      const authData = Buffer.alloc(37);
      createHash('sha256').update('billok.ru').digest().copy(authData);
      authData[32] = 0x05;
      authData.writeUInt32BE(extra ? 1 : ++counter, 33);
      const signature = signBytes(
        'sha256',
        Buffer.concat([authData, createHash('sha256').update(clientData).digest()]),
        extra?.privateKey ?? privateKey,
      );
      await extra?.beforeFinish?.();
      await refresh(
        forActor.account.id === firstId ? login.impersonationSessionNonce : randomBytes(32).toString('base64url'),
      );
      const result = await finishOwnerPasskeyActionApproval({
        db: store,
        userId: owner.id,
        sessionHash: await ownerSessionFingerprint(store, signedRequest(), owner.id),
        account: forActor.account,
        resolveUpstreamSessionHash: () => upstreamSessionFingerprint(store, signedRequest(), owner.id),
        bindingSecret,
        env,
        response: {
          id: extra?.id ?? credentialId,
          rawId: extra?.id ?? credentialId,
          type: 'public-key',
          clientExtensionResults: {},
          response: {
            clientDataJSON: clientData.toString('base64url'),
            authenticatorData: authData.toString('base64url'),
            signature: signature.toString('base64url'),
          },
        },
      });
      return result.approvalToken;
    }
    // Actual ordinary owner step-up HTTP routes and admin mutation.
    const { adminRouter } = await import('../src/server/trpc/routers/admin');
    const { announcementApprovalTarget } = await import('../src/lib/admin-setting-approval-target');
    const admin = adminRouter.createCaller({
      db: store,
      session: { user: { id: owner.id, email: owner.email }, expires: new Date(Date.now() + 3600000).toISOString() },
      get request() {
        return signedRequest('/api/trpc/admin.setAnnouncement', 'POST', '{}');
      },
      headers,
      impersonating: null,
      guest: null,
      locale: 'ru',
    });
    const message = 'Изолированное тестовое объявление';
    const target = await announcementApprovalTarget(message);
    const ownerProof = await approveReviewHttp(target, 'OWNER_SETTING_UPDATE');
    await refresh(randomBytes(32).toString('base64url'));
    await expect(admin.setAnnouncement({ message, approvalToken: ownerProof })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(await store.systemSetting.findUnique({ where: { key: 'announcement' } })).toBeNull();
    await refresh();
    await expect(admin.setAnnouncement({ message: message + '!', approvalToken: ownerProof })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await admin.setAnnouncement({ message, approvalToken: ownerProof });
    expect((await store.systemSetting.findUniqueOrThrow({ where: { key: 'announcement' } })).value).toBe(message);
    await expect(admin.setAnnouncement({ message, approvalToken: ownerProof })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await store.systemSetting.delete({ where: { key: 'announcement' } });
    console.log('FLOW_OWNER_LOGICAL_APPROVAL_REFRESH_OTHER_LOGIN_TARGET_REPLAY=PASS');

    async function additionalAuthenticator() {
      const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
      const pub = pair.publicKey.export({ format: 'jwk' });
      const publicKey = Buffer.concat([
        Buffer.from('a5010203262001215820', 'hex'),
        Buffer.from(pub.x!, 'base64url'),
        Buffer.from('225820', 'hex'),
        Buffer.from(pub.y!, 'base64url'),
      ]);
      const id = randomBytes(32).toString('base64url');
      const row = await store.passkeyCredential.create({
        data: { userId: owner.id, credentialId: id, publicKey, deviceType: 'singleDevice' },
      });
      return { id, rowId: row.id, privateKey: pair.privateKey };
    }
    function generate(home: string, label: string, dedicated: boolean) {
      gpg(home, [
        '--pinentry-mode',
        'loopback',
        '--passphrase',
        '',
        '--quick-generate-key',
        label,
        'ed25519',
        dedicated ? 'cert' : 'cert,sign',
        '1d',
      ]);
      const primary = gpg(home, ['--with-colons', '--list-keys'])
        .toString()
        .split('\n')
        .find((l) => l.startsWith('fpr:'))!
        .split(':')[9]!
        .toLowerCase();
      if (dedicated)
        gpg(home, [
          '--pinentry-mode',
          'loopback',
          '--passphrase',
          '',
          '--quick-add-key',
          primary,
          'ed25519',
          'sign',
          '1d',
        ]);
      gpg(home, [
        '--pinentry-mode',
        'loopback',
        '--passphrase',
        '',
        '--quick-add-key',
        primary,
        'cv25519',
        'encr',
        '1d',
      ]);
      return gpg(home, ['--armor', '--export', primary]);
    }
    const ownerArmor = generate(ownerHome, 'BillOK flow QA owner', false);
    const serverArmor = generate(serverHome, 'BillOK flow QA server', true);
    const own = await inspectPublicKey(ownerArmor),
      srv = await inspectPublicKey(serverArmor);
    for (const [home, fpr] of [
      [signHome, srv.signingFingerprint],
      [decryptHome, srv.encryptionFingerprint],
    ] as const) {
      const secret = gpg(serverHome, [
        '--pinentry-mode',
        'loopback',
        '--passphrase',
        '',
        '--export-secret-subkeys',
        fpr + '!',
      ]);
      try {
        gpg(home, ['--import'], secret);
        gpg(home, ['--import'], serverArmor);
      } finally {
        secret.fill(0);
      }
    }
    gpg(ownerHome, ['--import'], serverArmor);
    qa.workers = {
      inspect: createCryptoWorker('inspect', inspectHome, ''),
      sign: createCryptoWorker('sign', signHome, srv.fingerprint),
      decrypt: createCryptoWorker('decrypt', decryptHome, srv.fingerprint),
    };
    for (const role of ['inspect', 'sign', 'decrypt'] as const)
      servers.push(await listenCryptoWorker(cryptoSocket(role), (input) => qa.workers[role](input)));
    vi.stubEnv('BILLOK_UPSTREAM_CRYPTO_ENABLED', '1');
    vi.stubEnv('BILLOK_UPSTREAM_INBOX_ENABLED', '1');
    const activated = Math.floor(Date.now() / 1000);
    const expires = Date.parse(srv.expiresAt!) / 1000;
    qa.generation = {
      schemaVersion: 1,
      bootId: '11111111-1111-1111-1111-111111111111',
      status: 'active',
      reason: 'ready',
      generation: srv.fingerprint,
      signingFingerprint: srv.signingFingerprint,
      encryptionFingerprint: srv.encryptionFingerprint,
      activatedAt: activated,
      expiresAt: expires,
      activatedBootMs: 0,
      expiresBootMs: (expires - activated) * 1000,
    };
    expect(await enqueueBootRecoveryNotice(store)).toBeNull();
    const register = async () => {
      const reg = await prepareKeyRegistration(store, actor, b64(ownerArmor));
      const plaintext = gpg(ownerHome, ['--decrypt'], Buffer.from(reg.challenge, 'base64'));
      const file = join(root, 'challenge.bin');
      await writeFile(file, plaintext, { mode: 0o600 });
      const signature = gpg(ownerHome, [
        '--digest-algo',
        'SHA256',
        '--local-user',
        own.signingFingerprint + '!',
        '--output',
        '-',
        '--detach-sign',
        file,
      ]);
      expect(await validateUpstreamApprovalTarget(store, actor, 'UPSTREAM_KEY_CHANGE', reg.operationId)).toBe(false);
      // Only a live stage is redeemable, independently of cookie renewal.
      const expiration = await store.upstreamCryptoOperation.findUniqueOrThrow({
        where: { id: reg.operationId },
        select: { expiresAt: true },
      });
      await store.upstreamCryptoOperation.update({ where: { id: reg.operationId }, data: { expiresAt: new Date(0) } });
      await expect(pacedCrypto.proveKey({ operationId: reg.operationId, signature: b64(signature) })).rejects.toThrow();
      // This is a disposable QA fixture, not a way to restore expired production operations.
      await store.upstreamCryptoOperation.update({
        where: { id: reg.operationId },
        data: { expiresAt: expiration.expiresAt },
      });
      const oldCookie = headers.get('cookie');
      const oldOwnerHash = await ownerSessionFingerprint(store, signedRequest(), owner.id);
      await refresh();
      expect(headers.get('cookie')).not.toBe(oldCookie);
      expect(await ownerSessionFingerprint(store, signedRequest(), owner.id)).toBe(oldOwnerHash);
      const refreshed = await verifiedUpstreamActor(store, signedRequest(), owner.id);
      expect(refreshed).toEqual(actor);
      await refresh(randomBytes(32).toString('base64url'));
      await expect(pacedCrypto.proveKey({ operationId: reg.operationId, signature: b64(signature) })).rejects.toThrow();
      await refresh();
      const prepared = await pacedCrypto.proveKey({
        operationId: reg.operationId,
        signature: b64(signature),
      });
      console.log('FLOW_COOKIE_REFRESH_REGISTRATION=PASS');
      const token = await approve('UPSTREAM_KEY_CHANGE', prepared.targetId);
      await refresh();
      await pacedCrypto.confirmKey({ operationId: prepared.operationId, approvalToken: token });
      await expect(confirmKeyChange(store, actor, prepared.operationId, token)).rejects.toThrow();
    };
    await register();
    expect((await listCryptoKeys(store, owner.id)).activeFingerprint).toBe(own.fingerprint);
    const serverKeys = await Promise.all([
      callCryptoWorker('sign', { action: 'serverPublic' }),
      callCryptoWorker('decrypt', { action: 'serverPublic' }),
    ]);
    expect(serverKeys[0]).toEqual(serverKeys[1]);
    expect((await listCryptoKeys(store, owner.id)).server?.fingerprint).toBe(srv.fingerprint);
    console.log('FLOW_REGISTER=PASS');
    const now = new Date(),
      day = addDays(moscowWeek(now), -7),
      sha = 'a'.repeat(40);
    const checkedAt = now.toISOString();
    const document = {
      schemaVersion: 1,
      documentType: 'billok-upstream-discovery',
      checkedAt,
      upstreamSha: 'c'.repeat(40),
      billokSha: 'f'.repeat(40),
      weeks: [
        {
          releaseId: day,
          endDate: addDays(day, 6),
          checkedAt,
          items: [
            {
              sha,
              upstreamPr: 10,
              upstreamSubject: 'QA',
              committedAt: day + 'T09:00:00Z',
              discoveredAt: checkedAt,
              late: false,
            },
          ],
        },
      ],
    };
    vi.stubEnv('BILLOK_UPSTREAM_SNAPSHOT_UID', undefined);
    expect((await caller.admin.upstream.releases()).snapshotStatus).toBe('not_configured');
    vi.stubEnv('BILLOK_UPSTREAM_SNAPSHOT_UID', String(process.getuid!()));
    const missingStatus = await caller.admin.upstream.releases();
    expect(missingStatus.snapshotStatus).toBe('waiting');
    expect(missingStatus.checkedAt).toBeNull();
    await expect(ordinaryCaller.admin.upstream.releases()).rejects.toThrow();
    const previousBytes = Buffer.from(JSON.stringify(document));
    const previousSnapshot = parseDiscoverySnapshot(previousBytes, now);
    await writeFile(qa.snapshot, previousBytes, { mode: 0o640 });
    expect((await caller.admin.upstream.releases()).snapshotStatus).toBe('waiting');
    expect(await store.upstreamCollectorState.count()).toBe(0);
    await applyDiscoverySnapshot(store, previousSnapshot);
    expect((await caller.admin.upstream.releases()).snapshotStatus).toBe('waiting');
    // Installed build is newer than the last genuine collector snapshot.
    await expect(caller.admin.upstream.request({ releaseId: day })).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(issueUpstreamRequest(store, owner.id, day, qa.build, new Date(), qa.generation!)).rejects.toThrow();
    expect(await store.upstreamAnalysisRequest.count()).toBe(0);
    const notice = await enqueueUpstreamNotice(store, now);
    expect(notice).not.toBeNull();
    const counts = async () => ({
      releases: await store.upstreamRelease.count(),
      discoveries: await store.upstreamDiscovery.count(),
      notices: await store.upstreamNotice.count(),
      revision: (await store.upstreamRelease.findUniqueOrThrow({ where: { id: day } })).revision,
    });
    const beforeRefreshCounts = await counts();
    const nextCheckedAt = new Date(now.getTime() + 1).toISOString();
    const freshDocument = {
      ...document,
      billokSha: qa.build,
      checkedAt: nextCheckedAt,
      weeks: document.weeks.map((week) => ({ ...week, checkedAt: nextCheckedAt })),
    };
    const freshBytes = Buffer.from(JSON.stringify(freshDocument));
    const freshSnapshot = parseDiscoverySnapshot(freshBytes, now);
    await writeFile(qa.snapshot, freshBytes);
    expect((await caller.admin.upstream.releases()).snapshotStatus).toBe('waiting');
    expect((await store.upstreamCollectorState.findUniqueOrThrow({ where: { id: 1 } })).snapshotHash).toBe(
      previousSnapshot.snapshotHash,
    );
    expect(await applyDiscoverySnapshot(store, freshSnapshot)).toBe(true);
    expect(await applyDiscoverySnapshot(store, freshSnapshot)).toBe(false);
    expect(await enqueueUpstreamNotice(store, now)).toBeNull();
    expect(await counts()).toEqual(beforeRefreshCounts);
    await expect(applyDiscoverySnapshot(store, previousSnapshot)).rejects.toThrow('SNAPSHOT_ROLLBACK');
    const acceptedStatus = await caller.admin.upstream.releases();
    expect(acceptedStatus.snapshotStatus).toBe('ok');
    expect(acceptedStatus.checkedAt?.toISOString()).toBe(nextCheckedAt);
    // Newer but cumulative history is invalid; the status query rejects
    // without modifying the DB or hiding the last accepted date/releases.
    const rejectedAt = new Date(now.getTime() + 2).toISOString();
    const truncated = Buffer.from(
      JSON.stringify({
        ...freshDocument,
        checkedAt: rejectedAt,
        weeks: [{ ...freshDocument.weeks[0], checkedAt: rejectedAt, items: [] }],
      }),
    );
    await writeFile(qa.snapshot, truncated);
    const rejected = await caller.admin.upstream.releases();
    expect(rejected.snapshotStatus).toBe('error');
    expect(rejected.checkedAt).toEqual(acceptedStatus.checkedAt);
    expect(rejected.releases).toEqual(acceptedStatus.releases);
    await expect(applyDiscoverySnapshot(store, parseDiscoverySnapshot(truncated, now))).rejects.toThrow(
      'WEEK_TRUNCATED',
    );
    await writeFile(qa.snapshot, previousBytes);
    expect((await caller.admin.upstream.releases()).snapshotStatus).toBe('error');
    await writeFile(qa.snapshot, freshBytes);
    await chmod(qa.snapshot, 0o666);
    expect((await caller.admin.upstream.releases()).snapshotStatus).toBe('error');
    await chmod(qa.snapshot, 0o640);
    expect((await caller.admin.upstream.releases()).snapshotStatus).toBe('ok');
    expect(await counts()).toEqual(beforeRefreshCounts);
    expect((await store.upstreamCollectorState.findUniqueOrThrow({ where: { id: 1 } })).snapshotHash).toBe(
      freshSnapshot.snapshotHash,
    );
    vi.stubEnv('BILLOK_UPSTREAM_SNAPSHOT_UID', undefined);
    console.log('FLOW_SNAPSHOT_STATUS_READ_ONLY=PASS');

    const freshRequest = await caller.admin.upstream.request({ releaseId: day });
    expect(freshRequest.billokSha).toBe(qa.build);
    expect(freshRequest.upstreamShas).toEqual([sha]);
    const inboxInfo = await caller.admin.upstream.inbox();
    expect(inboxInfo.serverDirectory).toBe('/var/lib/billok-import/incoming/');
    console.log('FLOW_DEPLOY_SNAPSHOT_REFRESH_NO_DUPLICATES=PASS');
    const identity = (key: typeof own, kind: 'sign' | 'decrypt') => ({
      primaryFingerprint: key.fingerprint,
      keyFingerprint: kind === 'sign' ? key.signingFingerprint : key.encryptionFingerprint,
    });
    async function packet(
      name: string,
      title: string,
      receiver = srv,
      recommendation: 'candidate' | 'recommend_adopt' | 'excluded' | 'implemented' = 'candidate',
    ) {
      const req = await issueUpstreamRequest(store, owner.id, day, qa.build, new Date(), qa.generation!);
      const bytes = Buffer.from(
        JSON.stringify({
          schemaVersion: 1,
          documentType: 'billok-upstream-analysis',
          requestId: req.requestId,
          releaseId: day,
          billokSha: qa.build,
          items: [
            {
              upstreamShas: [sha],
              titleRu: title,
              descriptionRu: 'Описание',
              billokStateRu: 'Состояние',
              evidenceRu: '-',
              benefitRu: '-',
              risksRu: '-',
              componentsRu: '-',
              migrationRu: '-',
              recommendation,
              recommendationReasonRu: 'Проверка',
            },
          ],
        }),
      );
      const cipher = await signEncryptEnvelope(
        ownerHome,
        encodeUpstreamEnvelope(bytes, 'analysis'),
        identity(own, 'sign'),
        identity(receiver, 'decrypt'),
        'analysis',
      );
      const file = join(qa.incoming, name + '.gpg');
      await writeFile(file, cipher, { mode: 0o600 });
      const id = (
        await listIncomingPackages(qa.incoming, { directoryUid: process.getuid!(), fileUid: process.getuid!() })
      ).find((row) => row.label === name + '.gpg')!.id;
      return { id, file, bytes, cipher, sha: hash(bytes), requestId: req.requestId };
    }
    const p = await packet('Анализ 01.12.2026 (первый).json', 'Первичный анализ');
    const beforeRejected = await store.upstreamAnalysisRequest.count({ where: { consumedAt: { not: null } } });
    const badInput = { releaseId: day, containerId: p.id, expectedHash: '0'.repeat(64) };
    await expect(pacedCrypto.prepareImport(badInput)).rejects.toThrow();
    await expect(
      ordinaryCaller.admin.upstream.prepareImport({ releaseId: day, containerId: p.id }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const denied = await store.securityEvent.findMany({
      where: { action: 'admin.upstream.prepareImport', outcome: 'DENIED' },
    });
    expect(denied).toHaveLength(2);
    expect(denied.map((row) => row.actorId).sort()).toEqual([owner.id, ordinary.id].sort());
    expect(denied.every((row) => row.targetFingerprint === securityTargetFingerprint(p.id))).toBe(true);
    expect(await store.upstreamAnalysisRequest.count({ where: { consumedAt: { not: null } } })).toBe(beforeRejected);
    expect(await store.upstreamCryptoOperation.count()).toBe(0);
    expect(await store.upstreamCard.count()).toBe(0);
    console.log('FLOW_DENIED_AUDIT=PASS');
    // Valid cryptographic protection does not allow unknown fields or a
    // different SHA set inside the inner analysis. Neither rejection may
    // consume the request or create a preview.
    for (const bad of [
      Buffer.from(p.bytes.toString().replace('"schemaVersion":1', '"schemaVersion":1,"unknown":true')),
      Buffer.from(p.bytes.toString().replace(sha, 'd'.repeat(40))),
    ]) {
      await writeFile(
        p.file,
        await signEncryptEnvelope(
          ownerHome,
          encodeUpstreamEnvelope(bad, 'analysis'),
          identity(own, 'sign'),
          identity(srv, 'decrypt'),
          'analysis',
        ),
        { mode: 0o600 },
      );
      await expect(prepareAnalysisImport(store, actor, day, p.id)).rejects.toThrow();
      expect(await store.upstreamCryptoOperation.count()).toBe(0);
      expect(await store.upstreamAnalysisRequest.count({ where: { consumedAt: { not: null } } })).toBe(beforeRejected);
    }
    // A trusted owner signature is not sufficient if the signed envelope
    // itself has an absent or incorrect checksum. Build these negative
    // fixtures with raw GnuPG, bypassing only the *test sender* codec.
    const envelopeText = encodeUpstreamEnvelope(p.bytes, 'analysis').toString();
    for (const invalid of [
      envelopeText.replace('"sha256":"' + p.sha + '"', '"sha256":"' + '0'.repeat(64) + '"'),
      envelopeText.replace('"sha256":"' + p.sha + '",', ''),
    ]) {
      expect(invalid).not.toBe(envelopeText);
      const cipher = gpg(
        ownerHome,
        [
          '--trust-model',
          'always',
          '--local-user',
          own.signingFingerprint + '!',
          '--recipient',
          srv.encryptionFingerprint + '!',
          '--cipher-algo',
          'AES256',
          '--digest-algo',
          'SHA256',
          '--compress-algo',
          'none',
          '--sign',
          '--encrypt',
          '--output',
          '-',
        ],
        Buffer.from(invalid),
      );
      await writeFile(p.file, cipher, { mode: 0o600 });
      await expect(prepareAnalysisImport(store, actor, day, p.id)).rejects.toThrow();
      expect(await store.upstreamCryptoOperation.count()).toBe(0);
      expect(await store.upstreamAnalysisRequest.count({ where: { consumedAt: { not: null } } })).toBe(beforeRejected);
    }
    await writeFile(p.file, p.cipher, { mode: 0o600 });
    console.log('FLOW_INVALID_SIGNED_ANALYSIS_AND_CHECKSUM=PASS');

    const preview = await pacedCrypto.prepareImport({ releaseId: day, containerId: p.id });
    expect(preview.verifiedHash).toBe(p.sha);
    expect(
      await validateUpstreamApprovalTarget(
        store,
        { ...actor, sessionHash: hash('other') },
        'UPSTREAM_IMPORT',
        preview.targetId,
      ),
    ).toBe(false);
    expect(await validateUpstreamApprovalTarget(store, actor, 'UPSTREAM_EXPORT', preview.targetId)).toBe(false);
    // An actual ES256 proof, issued while the secondary fixture Passkey was
    // valid, must not be redeemable after its revocation. Keep another live
    // credential so refusal is not merely due to an empty key list.
    const extra = await additionalAuthenticator();
    const revokedProof = await approve('UPSTREAM_IMPORT', preview.targetId, extra);
    const revokedRow = await store.ownerPasskeyActionProof.findUniqueOrThrow({
      where: { tokenHash: hash(revokedProof) },
    });
    await store.passkeyCredential.update({ where: { id: extra.rowId }, data: { revokedAt: new Date() } });
    await expect(
      pacedCrypto.confirmImport({ operationId: preview.operationId, approvalToken: revokedProof }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(
      (await store.ownerPasskeyActionProof.findUniqueOrThrow({ where: { id: revokedRow.id } })).consumedAt,
    ).toBeNull();
    expect(await store.upstreamCryptoExchangeEvent.count()).toBe(0);
    expect(await store.upstreamCard.count()).toBe(0);
    const revokedAudit = await store.securityEvent.findFirstOrThrow({
      where: { action: 'admin.upstream.confirmImport', outcome: 'DENIED', actorId: owner.id },
    });
    expect(revokedAudit.targetFingerprint).toBe(securityTargetFingerprint(preview.operationId));
    expect(JSON.stringify(revokedAudit)).not.toContain(revokedProof);
    const second = await additionalAuthenticator();
    await expect(
      approve('UPSTREAM_IMPORT', preview.targetId, {
        ...second,
        beforeFinish: async () => {
          await store.passkeyCredential.update({ where: { id: second.rowId }, data: { revokedAt: new Date() } });
        },
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    console.log('FLOW_REVOKED_PASSKEY=PASS');
    const token = await approve('UPSTREAM_IMPORT', preview.targetId);
    await expect(
      pacedCrypto.confirmImport({ operationId: preview.operationId, approvalToken: 'x'.repeat(43) }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // Replace the incoming file after preview: immutable stored bytes must win.
    await writeFile(p.file, Buffer.from('changed'));
    const attempts = await Promise.allSettled([
      confirmAnalysisImport(store, actor, preview.operationId, token),
      confirmAnalysisImport(store, actor, preview.operationId, token),
    ]);
    expect(attempts.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(await store.upstreamCryptoExchangeEvent.count({ where: { kind: 'import' } })).toBe(1);
    await writeFile(p.file, p.cipher);
    await expect(prepareAnalysisImport(store, actor, day, p.id)).rejects.toMatchObject({
      messageKey: 'upstreamAlreadyImported',
    });
    console.log('FLOW_IMPORT_IMMUTABLE_REPLAY=PASS');
    vi.stubEnv('BILLOK_UPSTREAM_INBOX_CLEANUP_ENABLED', '1');
    const cleanupIo = {
      list: () => listIncomingPackages(qa.incoming, { directoryUid: process.getuid!(), fileUid: process.getuid!() }),
      read: readIncomingContainer,
      remove: async (identity: Awaited<ReturnType<typeof readIncomingContainer>>['identity'], hash: string) => {
        const answer = execFileSync(
          'python3',
          [
            '-B',
            '-c',
            'import json,os,sys; from pathlib import Path; sys.path.insert(0,"scripts/ops"); from upstream_inbox_cleanup import Inbox,parse_request; print("OK" if Inbox(Path(sys.argv[1]),os.getuid()).cleanup(parse_request(sys.stdin.read())) else "SKIP")',
            inboxRoot,
          ],
          { input: JSON.stringify({ ...identity, hash }), timeout: 5000 },
        )
          .toString()
          .trim();
        return answer === 'OK';
      },
    };
    // Same filename with different bytes must not be deleted even though
    // this request was accepted earlier. Replay of exact bytes is removed.
    await writeFile(p.file, Buffer.from('new unaccepted content'));
    await cleanupConsumedInbox(store, p.id, cleanupIo);
    expect((await readFile(p.file)).toString()).toBe('new unaccepted content');
    await writeFile(p.file, p.cipher);
    await cleanupConsumedInbox(store, p.id, cleanupIo);
    await expect(readFile(p.file)).rejects.toMatchObject({ code: 'ENOENT' });
    await cleanupConsumedInbox(store, p.id, cleanupIo);
    expect(await store.upstreamCryptoExchangeEvent.count({ where: { kind: 'import' } })).toBe(1);
    vi.stubEnv('BILLOK_UPSTREAM_INBOX_CLEANUP_ENABLED', '0');
    console.log('FLOW_COMMITTED_INBOX_CLEANUP=PASS');
    const cardId = decisionCardId(day, [sha]);
    await updateUpstreamDecision(store, owner.id, {
      cardId,
      expectedRevision: 0,
      expectedAnalysisRevision: 1,
      decision: 'accepted',
      comment: 'Согласовано',
      acknowledgeLinkedTask: false,
    });
    const historyAfterFirstVote = await caller.admin.upstream.history({ cardId });
    expect(historyAfterFirstVote).toMatchObject({
      items: [
        {
          revision: 1,
          previous: 'pending',
          value: 'accepted',
          previousComment: '-',
          comment: 'Согласовано',
          analysisRevision: 1,
        },
      ],
      next: null,
    });
    expect(historyAfterFirstVote.items[0]?.changedAt).toBeInstanceOf(Date);
    const stale = await prepareDecisionExport(store, actor, day);
    const staleToken = await approve('UPSTREAM_EXPORT', stale.targetId);
    await updateUpstreamDecision(store, owner.id, {
      cardId,
      expectedRevision: 1,
      expectedAnalysisRevision: 1,
      decision: 'deferred',
      comment: 'Отложено',
      acknowledgeLinkedTask: false,
    });
    await expect(confirmDecisionExport(store, actor, stale.operationId, staleToken)).rejects.toThrow();
    await cancelCryptoOperation(store, actor, stale.operationId);
    const p2 = await packet('second', 'Обновлённый анализ', srv, 'recommend_adopt');
    const preview2 = await prepareAnalysisImport(store, actor, day, p2.id);
    expect(preview2.items[0]?.previous?.decision).toBe('deferred');
    await confirmAnalysisImport(
      store,
      actor,
      preview2.operationId,
      await approve('UPSTREAM_IMPORT', preview2.targetId),
    );
    expect((await store.upstreamDecision.findUniqueOrThrow({ where: { cardId } })).value).toBe('deferred');
    expect(await store.upstreamDecisionEvent.count()).toBe(2);
    const output = await prepareDecisionExport(store, actor, day);
    const exportToken = await approve('UPSTREAM_EXPORT', output.targetId);
    await expect(confirmDecisionExport(store, actor, output.operationId, 'z'.repeat(43))).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    const currentGeneration = qa.generation;
    qa.generation = null;
    expect(await validateUpstreamApprovalTarget(store, actor, 'UPSTREAM_EXPORT', output.targetId)).toBe(false);
    await expect(confirmDecisionExport(store, actor, output.operationId, exportToken)).rejects.toThrow();
    expect(
      (await store.ownerPasskeyActionProof.findUniqueOrThrow({ where: { tokenHash: hash(exportToken) } })).consumedAt,
    ).toBeNull();
    qa.generation = { ...currentGeneration!, generation: '7'.repeat(40) };
    expect(await validateUpstreamApprovalTarget(store, actor, 'UPSTREAM_EXPORT', output.targetId)).toBe(false);
    await expect(confirmDecisionExport(store, actor, output.operationId, exportToken)).rejects.toThrow();
    qa.generation = currentGeneration;
    const signWorker = qa.workers.sign;
    qa.workers.sign = async (input) => {
      if (typeof input === 'object' && input && 'action' in input && input.action === 'sign')
        throw Error('QA signing unavailable');
      return signWorker(input);
    };
    await expect(confirmDecisionExport(store, actor, output.operationId, exportToken)).rejects.toThrow();
    expect(
      (await store.ownerPasskeyActionProof.findUniqueOrThrow({ where: { tokenHash: hash(exportToken) } })).consumedAt,
    ).toBeNull();
    expect(await store.upstreamCryptoOperation.findUnique({ where: { id: output.operationId } })).not.toBeNull();
    qa.workers.sign = signWorker;
    const result = await confirmDecisionExport(store, actor, output.operationId, exportToken);
    console.log('FLOW_EXPORT_FAILURE_ROLLBACK=PASS');

    expect(result.filename.endsWith('.gpg')).toBe(true);
    const decoded = await decryptVerifiedEnvelope(
      ownerHome,
      Buffer.from(result.data, 'base64'),
      identity(srv, 'sign'),
      identity(own, 'decrypt'),
      'decisions',
    );
    expect(decoded.sha256).toBe(output.fileHash);
    expect(JSON.parse(decoded.payload.toString()).items[0]).toMatchObject({
      decision: 'deferred',
      decisionRevision: 2,
      analysisRevision: 2,
      recommendation: 'recommend_adopt',
    });
    await expect(confirmDecisionExport(store, actor, output.operationId, exportToken)).rejects.toThrow();
    console.log('FLOW_VOTE_REIMPORT_EXPORT=PASS');
    // Real new signed snapshots after every remaining decision value.
    // Previously issued ciphertext stays a historical snapshot.
    let revision = 2;
    for (const decision of ['accepted', 'rejected', 'pending'] as const) {
      const comment = 'QA решение ' + decision;
      await updateUpstreamDecision(store, owner.id, {
        cardId,
        expectedRevision: revision,
        expectedAnalysisRevision: 2,
        decision,
        comment,
        acknowledgeLinkedTask: false,
      });
      revision++;
      const current = await prepareDecisionExport(store, actor, day);
      const exported = await confirmDecisionExport(
        store,
        actor,
        current.operationId,
        await approve('UPSTREAM_EXPORT', current.targetId),
      );
      const data = await decryptVerifiedEnvelope(
        ownerHome,
        Buffer.from(exported.data, 'base64'),
        identity(srv, 'sign'),
        identity(own, 'decrypt'),
        'decisions',
      );
      expect(data.sha256).toBe(current.fileHash);
      expect(JSON.parse(data.payload.toString()).items[0]).toMatchObject({
        decision,
        comment,
        decisionRevision: revision,
        analysisRevision: 2,
      });
      expect((await store.upstreamDecision.findUniqueOrThrow({ where: { cardId } })).revision).toBe(revision);
    }
    expect(await store.upstreamDecisionEvent.count()).toBe(5);
    const historyAfterReimport = await caller.admin.upstream.history({ cardId });
    expect(historyAfterReimport.items.map((event) => event.revision)).toEqual([5, 4, 3, 2, 1]);
    expect(historyAfterReimport.items[0]).toMatchObject({
      value: 'pending',
      comment: 'QA решение pending',
      analysisRevision: 2,
    });
    const older = await caller.admin.upstream.history({ cardId, before: 3 });
    expect(older.items.map((event) => event.revision)).toEqual([2, 1]);
    await expect(ordinaryCaller.admin.upstream.history({ cardId })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    console.log('FLOW_HISTORY_API=PASS');

    expect(JSON.parse(decoded.payload.toString()).items[0]).toMatchObject({
      decision: 'deferred',
      decisionRevision: 2,
    });
    console.log('FLOW_ALL_DECISIONS_REEXPORT=PASS');

    // Real second generation: discard all old private server material,
    // retain only the owner's existing key and the durable database history.
    const oldPacket = await packet('old-generation', 'Старый запрос');
    const oldExport = await prepareDecisionExport(store, actor, day);
    const oldProof = await approve('UPSTREAM_EXPORT', oldExport.targetId);
    // Drain the pre-existing weekly notice through the actual queue with
    // test-only SMTP transport, never an external mailbox or credentials.
    const smtpEnv = {
      ...env,
      EMAIL_SERVER_HOST: 'mail.hosting.reg.ru',
      EMAIL_SERVER_PORT: '465',
      EMAIL_SERVER_USER: 'noreply@billok.ru',
      EMAIL_SERVER_PASSWORD: 'qa-only',
    };
    const mail = vi.fn().mockResolvedValue(undefined);
    expect(await deliverUpstreamNotice(store, smtpEnv, new Date(Date.now() + 1000), mail)).toBe(true);
    expect(await store.upstreamNotice.count({ where: { deliveredAt: null } })).toBe(0);
    mail.mockClear();
    const permanentHistory = await store.upstreamDecisionEvent.count();
    const importedCount = await store.upstreamAnalysisRequest.count({ where: { consumedAt: { not: null } } });
    qa.generation = null;
    await expireUpstreamExchange(store);
    expect(await store.upstreamCryptoOperation.findUnique({ where: { id: oldExport.operationId } })).toBeNull();
    expect(
      (
        await store.upstreamAnalysisRequest.findUniqueOrThrow({ where: { id: oldPacket.requestId } })
      ).expiresAt.getTime(),
    ).toBeLessThanOrEqual(Date.now());
    await expect(confirmDecisionExport(store, actor, oldExport.operationId, oldProof)).rejects.toThrow();
    expect(await store.upstreamDecisionEvent.count()).toBe(permanentHistory);
    expect(await store.upstreamAnalysisRequest.count({ where: { consumedAt: { not: null } } })).toBe(importedCount);
    for (const home of [serverHome, signHome, decryptHome]) {
      execFileSync('/usr/bin/gpgconf', ['--homedir', home, '--kill', 'all'], { stdio: 'ignore', timeout: 5000 });
      await rm(home, { recursive: true, force: true });
      await mkdir(home, { mode: 0o700 });
    }
    const nextArmor = generate(serverHome, 'BillOK flow QA next server', true);
    const next = await inspectPublicKey(nextArmor);
    expect(next.fingerprint).not.toBe(srv.fingerprint);
    for (const [home, fingerprint] of [
      [signHome, next.signingFingerprint],
      [decryptHome, next.encryptionFingerprint],
    ] as const) {
      const secret = gpg(serverHome, [
        '--pinentry-mode',
        'loopback',
        '--passphrase',
        '',
        '--export-secret-subkeys',
        fingerprint + '!',
      ]);
      try {
        gpg(home, ['--import'], secret);
        gpg(home, ['--import'], nextArmor);
      } finally {
        secret.fill(0);
      }
    }
    execFileSync('/usr/bin/gpgconf', ['--homedir', serverHome, '--kill', 'all'], { stdio: 'ignore', timeout: 5000 });
    await rm(serverHome, { recursive: true, force: true });
    gpg(ownerHome, ['--import'], nextArmor);
    qa.workers.sign = createCryptoWorker('sign', signHome, next.fingerprint);
    qa.workers.decrypt = createCryptoWorker('decrypt', decryptHome, next.fingerprint);
    const start = Math.floor(Date.now() / 1000),
      end = Date.parse(next.expiresAt!) / 1000;
    qa.generation = {
      schemaVersion: 1,
      bootId: '22222222-2222-2222-2222-222222222222',
      status: 'active',
      reason: 'ready',
      generation: next.fingerprint,
      signingFingerprint: next.signingFingerprint,
      encryptionFingerprint: next.encryptionFingerprint,
      activatedAt: start,
      expiresAt: end,
      activatedBootMs: 1000,
      expiresBootMs: 1000 + (end - start) * 1000,
    };
    const bootRecord = Buffer.from(
      JSON.stringify({
        restored: true,
        state: Object.fromEntries(Object.entries(qa.generation).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
      }) + '\n',
    );
    await writeFile(qa.bootObservation, bootRecord, { mode: 0o644 });
    const goodDecrypt = qa.workers.decrypt;
    const goodSign = qa.workers.sign;
    const beforeNotices = await store.upstreamNotice.count();
    let signCompleted = false;
    qa.workers.sign = async (input) => {
      // Make the failure arrive before the healthy worker completes.
      // No successful state or lease release until both IPC calls settle.
      await new Promise((resolve) => setTimeout(resolve, 100));
      try {
        return await goodSign(input);
      } finally {
        signCompleted = true;
      }
    };
    qa.workers.decrypt = async () => {
      throw new Error('QA_ROLE_OFFLINE');
    };
    await expect(enqueueBootRecoveryNotice(store)).rejects.toThrow();
    expect(signCompleted).toBe(true);
    expect(await store.upstreamNotice.count()).toBe(beforeNotices);
    signCompleted = false;
    expect((await listCryptoKeys(store, owner.id)).bootRestoredAt).toBeNull();
    expect(signCompleted).toBe(true);
    qa.workers.sign = goodSign;
    qa.workers.decrypt = goodDecrypt;
    console.log('FLOW_CRYPTO_ROLE_FAILURE_DRAINS_BOTH_IPC_CALLS=PASS');
    const bootKeyPanel = await listCryptoKeys(store, owner.id);
    expect(bootKeyPanel.server?.fingerprint).toBe(next.fingerprint);
    expect(bootKeyPanel.bootRestoredAt).toBe(start);
    const noticeAttempts = await Promise.allSettled([
      enqueueBootRecoveryNotice(store),
      enqueueBootRecoveryNotice(store),
    ]);
    const ids = noticeAttempts.flatMap((result) =>
      result.status === 'fulfilled' && result.value ? [result.value] : [],
    );
    expect(ids).toHaveLength(1);
    const bootNoticeId = ids[0]!;
    expect(await enqueueBootRecoveryNotice(store)).toBeNull();
    expect(await store.upstreamNotice.count()).toBe(beforeNotices + 1);
    const initialNotice = await store.upstreamNotice.findUniqueOrThrow({ where: { id: bootNoticeId } });
    expect(initialNotice.ownerId).toBe(owner.id);
    expect(initialNotice.deliveredAt).toBeNull();
    expect(initialNotice.text).toContain('После перезагрузки VPS');
    mail.mockRejectedValueOnce(new Error('QA_SMTP_OFFLINE'));
    expect(await deliverUpstreamNotice(store, smtpEnv, new Date(Date.now() + 1000), mail)).toBe(false);
    const retryNotice = await store.upstreamNotice.findUniqueOrThrow({ where: { id: bootNoticeId } });
    expect(retryNotice.attempts).toBe(1);
    expect(retryNotice.deliveredAt).toBeNull();
    expect(retryNotice.leaseId).toBeNull();
    expect(await enqueueBootRecoveryNotice(store)).toBeNull();
    expect((await listCryptoKeys(store, owner.id)).server?.fingerprint).toBe(next.fingerprint);
    expect(await deliverUpstreamNotice(store, smtpEnv, new Date(retryNotice.nextAttemptAt.getTime() + 1), mail)).toBe(
      true,
    );
    expect(mail).toHaveBeenCalledTimes(2);
    expect(mail.mock.calls[1]?.[0]).toMatchObject({
      to: owner.email,
      message: { subject: initialNotice.subject, text: initialNotice.text },
    });
    expect((await store.upstreamNotice.findUniqueOrThrow({ where: { id: bootNoticeId } })).deliveredAt).not.toBeNull();
    expect(await enqueueBootRecoveryNotice(store)).toBeNull();
    expect(await store.upstreamNotice.count()).toBe(beforeNotices + 1);
    console.log('FLOW_BOOT_NOTICE_IDEMPOTENT_RETRY=PASS');
    await expect(prepareAnalysisImport(store, actor, day, oldPacket.id)).rejects.toThrow();
    // Even re-encryption of the old request under the NEW public key
    // must not revive an expired request from the previous generation.
    await writeFile(
      oldPacket.file,
      await signEncryptEnvelope(
        ownerHome,
        encodeUpstreamEnvelope(oldPacket.bytes, 'analysis'),
        identity(own, 'sign'),
        identity(next, 'decrypt'),
        'analysis',
      ),
      { mode: 0o600 },
    );
    await expect(prepareAnalysisImport(store, actor, day, oldPacket.id)).rejects.toThrow();
    const freshPacket = await packet('new-generation', 'Новый анализ', next);
    const freshPreview = await prepareAnalysisImport(store, actor, day, freshPacket.id);
    await confirmAnalysisImport(
      store,
      actor,
      freshPreview.operationId,
      await approve('UPSTREAM_IMPORT', freshPreview.targetId),
    );
    expect((await store.upstreamDecision.findUniqueOrThrow({ where: { cardId } })).value).toBe('pending');
    expect(await store.upstreamDecisionEvent.count()).toBe(permanentHistory);
    const freshExport = await prepareDecisionExport(store, actor, day);
    const newFile = await confirmDecisionExport(
      store,
      actor,
      freshExport.operationId,
      await approve('UPSTREAM_EXPORT', freshExport.targetId),
    );
    const newDecoded = await decryptVerifiedEnvelope(
      ownerHome,
      Buffer.from(newFile.data, 'base64'),
      identity(next, 'sign'),
      identity(own, 'decrypt'),
      'decisions',
    );
    expect(newDecoded.sha256).toBe(freshExport.fileHash);
    expect(JSON.parse(newDecoded.payload.toString()).items[0]).toMatchObject({
      decision: 'pending',
      decisionRevision: 5,
      analysisRevision: 3,
    });
    expect(await store.upstreamCryptoOperation.count()).toBe(0);
    console.log('FLOW_REAL_ROTATION_CLEANUP_REIMPORT_REEXPORT=PASS');

    // TASK-BILLOK-017: real import, transactional vote rejection and protected
    // export after both information-only classifications. No automatic task,
    // fabricated vote, destructive reclassification or revision reset.
    await updateUpstreamDecision(store, owner.id, {
      cardId,
      expectedRevision: 5,
      expectedAnalysisRevision: 3,
      decision: 'accepted',
      comment: 'Историческое решение',
      acknowledgeLinkedTask: false,
    });
    await store.upstreamCard.update({
      where: { id: cardId },
      data: {
        implementationState: 'task_created',
        linkedTask: 'TASK-BILLOK-999',
        linkedPullRequest: 999,
      },
    });
    const historicalDecision = await store.upstreamDecision.findUniqueOrThrow({ where: { cardId } });
    const historicalEvents = await store.upstreamDecisionEvent.count();
    let analysisRevision = 3;
    for (const recommendation of ['excluded', 'implemented', 'recommend_adopt'] as const) {
      const packetFile = await packet('review-' + recommendation, 'Уточнённая рекомендация', next, recommendation);
      const reviewPreview = await prepareAnalysisImport(store, actor, day, packetFile.id);
      expect(reviewPreview.items[0]?.previous?.decision).toBe('accepted');
      await confirmAnalysisImport(
        store,
        actor,
        reviewPreview.operationId,
        await approve('UPSTREAM_IMPORT', reviewPreview.targetId),
      );
      analysisRevision++;
      const review = await caller.admin.upstream.release({ releaseId: day });
      expect(review.cards).toHaveLength(1);
      expect(review.cards[0]).toMatchObject({
        analysisRevision,
        analysis: { recommendation },
        decision: { decision: 'accepted', revision: 6, comment: 'Историческое решение' },
        implementationState: 'task_created',
        linkedTask: 'TASK-BILLOK-999',
        linkedPullRequest: 999,
      });
      if (recommendation !== 'recommend_adopt') {
        await expect(
          caller.admin.upstream.decision({
            cardId,
            expectedRevision: 6,
            expectedAnalysisRevision: analysisRevision,
            decision: 'rejected',
            comment: 'Новый голос запрещён',
            acknowledgeLinkedTask: true,
          }),
        ).rejects.toMatchObject({ code: 'CONFLICT' });
      }
      expect(await store.upstreamDecision.findUniqueOrThrow({ where: { cardId } })).toEqual(historicalDecision);
      expect(await store.upstreamDecisionEvent.count()).toBe(historicalEvents);
      const prepared = await prepareDecisionExport(store, actor, day);
      const exported = await confirmDecisionExport(
        store,
        actor,
        prepared.operationId,
        await approve('UPSTREAM_EXPORT', prepared.targetId),
      );
      const plain = await decryptVerifiedEnvelope(
        ownerHome,
        Buffer.from(exported.data, 'base64'),
        identity(next, 'sign'),
        identity(own, 'decrypt'),
        'decisions',
      );
      expect(JSON.parse(plain.payload.toString()).items[0]).toMatchObject({
        recommendation,
        analysisRevision,
        decision: 'accepted',
        decisionRevision: 6,
        comment: 'Историческое решение',
        linkedTask: 'TASK-BILLOK-999',
        linkedPullRequest: 999,
      });
    }
    // A caller with a stale revision must not vote after an analysis change.
    await expect(
      caller.admin.upstream.decision({
        cardId,
        expectedRevision: 6,
        expectedAnalysisRevision: 3,
        decision: 'rejected',
        comment: 'Старая вкладка',
        acknowledgeLinkedTask: true,
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    console.log('FLOW_RECOMMENDATION_RECLASSIFY_EXPORT=PASS');

    const pending = await prepareDecisionExport(store, actor, day);
    const pendingToken = await approve('UPSTREAM_EXPORT', pending.targetId);
    const disable = await prepareKeyDisable(store, actor);
    await confirmKeyChange(store, actor, disable.operationId, await approve('UPSTREAM_KEY_CHANGE', disable.targetId));
    await expect(confirmDecisionExport(store, actor, pending.operationId, pendingToken)).rejects.toThrow();
    expect(await store.upstreamCryptoOperation.count()).toBe(0);
    await register();

    // Actual V2 analysis import upgrades an existing V1 card and creates a new
    // card through the real worker and one-use Passkey, not database fixtures.
    const extraSha = 'e'.repeat(40),
      extraCardId = decisionCardId(day, [extraSha]);
    const oldCard = await store.upstreamCard.findUniqueOrThrow({ where: { id: cardId } });
    const oldAnalyses = await store.upstreamAnalysisRevision.findMany({
      where: { cardId },
      orderBy: { revision: 'asc' },
    });
    const oldDecision = await store.upstreamDecision.findUniqueOrThrow({ where: { cardId } });
    const oldEvents = await store.upstreamDecisionEvent.findMany({
      where: { cardId },
      orderBy: { revision: 'asc' },
    });
    // Model a newly discovered upstream SHA, never a new analysis or vote.
    await store.upstreamDiscovery.create({
      data: { sha: extraSha, releaseId: day, upstreamSubject: 'QA V2', upstreamPr: 258, discoveredAt: new Date() },
    });
    await store.upstreamRelease.update({ where: { id: day }, data: { revision: { increment: 1 } } });
    const legacyRequest = await issueUpstreamRequest(store, owner.id, day, qa.build, new Date(), qa.generation!);
    const v2Request = await caller.admin.upstream.requestV2({ releaseId: day });
    expect(v2Request.schemaVersion).toBe(2);
    expect(v2Request.requestId).not.toBe(legacyRequest.requestId);
    expect(v2Request.existingCards).toEqual([{ cardId, upstreamShas: [sha] }]);
    expect(v2Request.upstreamShas).toEqual([sha, extraSha].sort());
    await expect(ordinaryCaller.admin.upstream.requestV2({ releaseId: day })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    const v2Items = [sha, extraSha].map((sourceSha) => ({
      upstreamShas: [sourceSha],
      titleRu: 'Анализ V2',
      descriptionRu: 'Описание',
      billokStateRu: 'Состояние',
      evidenceRu: 'Доказательства',
      benefitRu: 'Совместимость',
      risksRu: '-',
      componentsRu: 'Две зависимости',
      migrationRu: '-',
      recommendation: 'recommend_adopt',
      recommendationReasonRu: 'Проверено',
      changeTypes: ['internal_update'],
      componentsV2: ['dependency:x', 'dependency:y'].map((componentKey) => ({
        unitId: unitIdV2([sourceSha], componentKey),
        upstreamShas: [sourceSha],
        componentKey,
        titleRu: 'Обновление',
        changeTypes: ['internal_update'],
        proposedAction: 'adopt',
        currentRu: 'Версия 1',
        targetRu: 'Версия 2',
        reasonRu: 'Совместимость',
        userImpactRu: 'Интерфейс прежний',
        evidenceRu: 'Diff',
      })),
    }));
    async function analysisV2File(name: string, requestId: string, items = v2Items) {
      const bytes = Buffer.from(
        JSON.stringify({
          schemaVersion: 2,
          documentType: 'billok-upstream-analysis',
          requestId,
          releaseId: day,
          billokSha: qa.build,
          items,
        }),
      );
      const cipher = await signEncryptEnvelope(
        ownerHome,
        encodeUpstreamEnvelope(bytes, 'analysis', 2),
        identity(own, 'sign'),
        identity(next, 'decrypt'),
        'analysis',
        2,
      );
      await writeFile(join(qa.incoming, name + '.gpg'), cipher, { mode: 0o600 });
      const entry = (
        await listIncomingPackages(qa.incoming, {
          directoryUid: process.getuid!(),
          fileUid: process.getuid!(),
        })
      ).find((row) => row.label === name + '.gpg')!;
      return { id: entry.id, hash: hash(bytes), containerHash: hash(cipher) };
    }
    const prepareV2 = (containerId: string) => pacedCrypto.prepareImportV2({ releaseId: day, containerId });
    const wrongVersion = await analysisV2File('analysis-v2-with-v1-request', legacyRequest.requestId);
    await expect(prepareV2(wrongVersion.id)).rejects.toThrow();
    const wrongGroup = await analysisV2File('analysis-v2-regrouping', v2Request.requestId, [
      {
        ...v2Items[0]!,
        upstreamShas: [sha, extraSha],
        componentsV2: [...v2Items[0]!.componentsV2, ...v2Items[1]!.componentsV2],
      },
    ]);
    await expect(prepareV2(wrongGroup.id)).rejects.toThrow();
    const correctV2 = await analysisV2File('analysis-v2-valid', v2Request.requestId);
    await expect(prepareAnalysisImport(store, actor, day, correctV2.id)).rejects.toThrow();
    await expect(
      ordinaryCaller.admin.upstream.prepareImportV2({
        releaseId: day,
        containerId: correctV2.id,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const analysisPreview = await prepareV2(correctV2.id);
    expect(analysisPreview.schemaVersion).toBe(2);
    expect(analysisPreview.binding.envelopeVersion).toBe(2);
    expect(analysisPreview.verifiedHash).toBe(correctV2.hash);
    expect(analysisPreview.items).toHaveLength(2);
    expect(analysisPreview.items.find((row) => row.previous)?.previous).toMatchObject({
      schemaVersion: 1,
      analysisRevision: oldCard.analysisRevision,
      decision: oldDecision.value,
    });
    expect(await store.upstreamCard.findUnique({ where: { id: extraCardId } })).toBeNull();
    expect(await store.upstreamDecision.findUniqueOrThrow({ where: { cardId } })).toEqual(oldDecision);
    const v2ImportToken = await approve('UPSTREAM_IMPORT', analysisPreview.targetId);
    await expect(
      confirmAnalysisImport(
        store,
        { ...actor, sessionHash: '7'.repeat(64) },
        analysisPreview.operationId,
        v2ImportToken,
      ),
    ).rejects.toThrow();
    await store.$executeRawUnsafe(
      "CREATE FUNCTION qa_fail_analysis_v2() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'QA_FORCED_IMPORT_ROLLBACK'; END $$",
    );
    await store.$executeRawUnsafe(
      'CREATE TRIGGER qa_fail_analysis_v2 BEFORE UPDATE ON "UpstreamAnalysisRequest" FOR EACH ROW EXECUTE FUNCTION qa_fail_analysis_v2()',
    );
    await expect(confirmAnalysisImport(store, actor, analysisPreview.operationId, v2ImportToken)).rejects.toThrow();
    expect(await store.upstreamCard.findUnique({ where: { id: extraCardId } })).toBeNull();
    expect(await store.upstreamCard.findUniqueOrThrow({ where: { id: cardId } })).toEqual(oldCard);
    expect(
      (
        await store.ownerPasskeyActionProof.findUniqueOrThrow({
          where: { tokenHash: hash(v2ImportToken) },
        })
      ).consumedAt,
    ).toBeNull();
    await store.$executeRawUnsafe('DROP TRIGGER qa_fail_analysis_v2 ON "UpstreamAnalysisRequest"');
    await store.$executeRawUnsafe('DROP FUNCTION qa_fail_analysis_v2()');
    const importedV2 = await pacedCrypto.confirmImport({
      operationId: analysisPreview.operationId,
      approvalToken: v2ImportToken,
    });
    expect(importedV2.count).toBe(2);
    const v2Row = await store.upstreamAnalysisRequest.findUniqueOrThrow({ where: { id: v2Request.requestId } });
    expect(v2Row.consumedAt).not.toBeNull();
    expect(v2Row.importedHash).toBe(correctV2.hash);
    expect(v2Row.importedContainerHash).toBe(correctV2.containerHash);
    expect(await store.upstreamDecision.findUniqueOrThrow({ where: { cardId } })).toEqual(oldDecision);
    expect(
      await store.upstreamDecisionEvent.findMany({
        where: { cardId },
        orderBy: { revision: 'asc' },
      }),
    ).toEqual(oldEvents);
    expect(
      await store.upstreamAnalysisRevision.findMany({
        where: { cardId, revision: { lte: oldCard.analysisRevision } },
        orderBy: { revision: 'asc' },
      }),
    ).toEqual(oldAnalyses);
    for (const [cid, revision] of [
      [cardId, oldCard.analysisRevision + 1],
      [extraCardId, 1],
    ] as const) {
      expect(
        await store.upstreamAnalysisRevision.findUniqueOrThrow({
          where: { cardId_revision: { cardId: cid, revision } },
        }),
      ).toMatchObject({ analysisSchemaVersion: 2, changeTypes: ['internal_update'] });
    }
    await expect(issueUpstreamRequest(store, owner.id, day, qa.build, new Date(), qa.generation!)).rejects.toThrow();
    await expect(prepareV2(correctV2.id)).rejects.toThrow();
    await expect(confirmAnalysisImport(store, actor, analysisPreview.operationId, v2ImportToken)).rejects.toThrow();
    console.log('FLOW_V2_ANALYSIS_REAL_IMPORT_VERSION_GROUP_SCOPE_HISTORY_ROLLBACK=PASS');
    const voteState = () =>
      store.upstreamDecision.findMany({ where: { cardId: { in: [cardId, extraCardId] } }, orderBy: { cardId: 'asc' } });
    const initialVotes = await voteState(),
      initialHistory = await store.upstreamDecisionEvent.count();
    const issue = () => pacedCrypto.requestReview({ releaseId: day, cardIds: [cardId, extraCardId] });
    await expect(
      issueDecisionReviewRequest(store, { ...actor, ownerId: ordinary.id }, day, [cardId]),
    ).rejects.toThrow();
    await expect(issueDecisionReviewRequest(store, actor, day, [cardId, cardId])).rejects.toThrow();
    const makeScope = (card: Awaited<ReturnType<typeof issue>>['items'][number], partial: boolean) => {
      const selected = partial ? card.analysis.componentsV2.slice(0, 1) : card.analysis.componentsV2;
      return {
        analysisRevision: card.analysisRevision,
        units: selected
          .map((unit) => ({
            unitId: unit.unitId,
            definitionHash: unitDefinitionHashV2(unit),
          }))
          .sort((a, b) => a.unitId.localeCompare(b.unitId)),
      };
    };
    async function reviewFile(name: string, request: Awaited<ReturnType<typeof issue>>, bad = false) {
      const bytes = Buffer.from(
        JSON.stringify({
          schemaVersion: 2,
          documentType: 'billok-upstream-decision-review',
          requestId: request.requestId,
          releaseId: request.releaseId,
          billokSha: request.billokSha,
          items: request.items.map((c) => ({
            cardId: c.cardId,
            upstreamShas: c.analysis.upstreamShas,
            expectedAnalysisRevision: c.analysisRevision,
            expectedDecisionRevision: c.decisionRevision + (bad && c.cardId === extraCardId ? 1 : 0),
            previousDecision: c.decision,
            previousScopeHash: scopeHashV2(c.approvedScope),
            newDecision: c.cardId === cardId ? 'accepted_partial' : 'accepted',
            proposedScope: makeScope(c, c.cardId === cardId),
            comment: 'Подтверждённый пересмотр',
          })),
        }),
      );
      const cipher = await signEncryptEnvelope(
        ownerHome,
        encodeUpstreamEnvelope(bytes, 'decision_review', 2),
        identity(own, 'sign'),
        identity(next, 'decrypt'),
        'decision_review',
        2,
      );
      const file = join(qa.incoming, name + '.gpg');
      await writeFile(file, cipher, { mode: 0o600 });
      const result = (
        await listIncomingPackages(qa.incoming, { directoryUid: process.getuid!(), fileUid: process.getuid!() })
      ).find((row) => row.label === name + '.gpg')!;
      return result.id;
    }

    const expiredRequest = await issue(),
      expiredFile = await reviewFile('v2-expired-review', expiredRequest);
    const expiryRow = await store.upstreamDecisionReviewRequest.findUniqueOrThrow({
      where: { id: expiredRequest.requestId },
    });
    await store.upstreamDecisionReviewRequest.update({
      where: { id: expiredRequest.requestId },
      data: { expiresAt: new Date(expiryRow.createdAt.getTime() + 1) },
    });
    await expect(prepareDecisionReview(store, actor, day, expiredFile)).rejects.toThrow();
    expect(await voteState()).toEqual(initialVotes);
    await expect(
      ordinaryCaller.admin.upstream.requestReview({ releaseId: day, cardIds: [cardId] }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const req1 = await issue();
    const wrongFile = await reviewFile('v2-invalid-review', req1, true);
    await expect(prepareDecisionReview(store, actor, day, wrongFile)).rejects.toThrow();
    const file1 = await reviewFile('v2-stale-review', req1);
    const pre1 = await prepareDecisionReview(store, actor, day, file1);
    expect(pre1.items).toHaveLength(2);
    expect(pre1.items.find((row) => row.proposal.cardId === cardId)?.proposedComponents).toHaveLength(1);
    expect(pre1.items.find((row) => row.proposal.cardId === extraCardId)?.proposedComponents).toHaveLength(2);
    expect(pre1.items.every((row) => row.previousComponents.length === 0)).toBe(true);
    expect(await voteState()).toEqual(initialVotes);
    expect(await store.upstreamDecisionEvent.count()).toBe(initialHistory);
    expect(await validateUpstreamApprovalTarget(store, actor, 'UPSTREAM_IMPORT', pre1.targetId)).toBe(false);
    expect(
      await validateUpstreamApprovalTarget(
        store,
        { ...actor, sessionHash: '1'.repeat(64) },
        'UPSTREAM_DECISION_REVIEW',
        pre1.targetId,
      ),
    ).toBe(false);
    const token1 = await approve('UPSTREAM_DECISION_REVIEW', pre1.targetId);
    // A real ordinary vote using the same domain operation invalidates the package.
    await updateUpstreamDecisionV2(store, owner.id, {
      cardId: extraCardId,
      expectedRevision: 0,
      expectedAnalysisRevision: 1,
      decision: 'rejected',
      approvedScope: null,
      comment: 'Обычное голосование',
      acknowledgeLinkedTask: false,
    });
    expect(await validateUpstreamApprovalTarget(store, actor, 'UPSTREAM_DECISION_REVIEW', pre1.targetId)).toBe(false);
    await expect(confirmDecisionReview(store, actor, pre1.operationId, token1)).rejects.toThrow();
    await cancelCryptoOperation(store, actor, pre1.operationId);
    await expect(prepareDecisionReview(store, actor, day, file1)).rejects.toThrow();
    const req2 = await issue(),
      file2 = await reviewFile('v2-valid-review', req2);
    const reviewPreview2 = await pacedCrypto.prepareReview({ releaseId: day, containerId: file2 });
    const beforeReview = await voteState(),
      beforeEvents = await store.upstreamDecisionEvent.count();
    const oldHistory = await store.upstreamDecisionEvent.findMany({
      orderBy: [{ cardId: 'asc' }, { revision: 'asc' }],
    });

    vi.stubEnv('BILLOK_UPSTREAM_INBOX_CLEANUP_ENABLED', '1');
    await cleanupConsumedInbox(store, file2, cleanupIo);
    expect((await readIncomingContainer(file2)).containerHash).toBe(reviewPreview2.binding.containerHash);
    vi.stubEnv('BILLOK_UPSTREAM_INBOX_CLEANUP_ENABLED', '0');
    const expiredToken = await approve('UPSTREAM_DECISION_REVIEW', reviewPreview2.targetId);
    await store.ownerPasskeyActionProof.update({
      where: { tokenHash: hash(expiredToken) },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    await expect(confirmDecisionReview(store, actor, reviewPreview2.operationId, expiredToken)).rejects.toThrow();
    expect(await voteState()).toEqual(beforeReview);
    const token2 = await approveReviewHttp(reviewPreview2.targetId);
    await expect(
      confirmDecisionReview(store, { ...actor, sessionHash: '2'.repeat(64) }, reviewPreview2.operationId, token2),
    ).rejects.toThrow();
    await expect(confirmDecisionReview(store, actor, reviewPreview2.operationId, token1)).rejects.toThrow();
    expect(await voteState()).toEqual(beforeReview);
    // A failure AFTER all decisions/events were written must roll back even
    // the real WebAuthn proof consumption, request, and every prior mutation.
    await store.$executeRawUnsafe(
      "CREATE FUNCTION qa_fail_review_commit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'QA_FORCED_ROLLBACK'; END $$",
    );
    await store.$executeRawUnsafe(
      'CREATE TRIGGER qa_fail_review_commit BEFORE UPDATE ON "UpstreamDecisionReviewRequest" FOR EACH ROW EXECUTE FUNCTION qa_fail_review_commit()',
    );
    await expect(confirmDecisionReview(store, actor, reviewPreview2.operationId, token2)).rejects.toThrow();
    expect(await voteState()).toEqual(beforeReview);
    expect(await store.upstreamDecisionEvent.count()).toBe(beforeEvents);
    expect(
      (await store.upstreamDecisionReviewRequest.findUniqueOrThrow({ where: { id: req2.requestId } })).consumedAt,
    ).toBeNull();
    expect(
      (await store.ownerPasskeyActionProof.findUniqueOrThrow({ where: { tokenHash: hash(token2) } })).consumedAt,
    ).toBeNull();
    await store.$executeRawUnsafe('DROP TRIGGER qa_fail_review_commit ON "UpstreamDecisionReviewRequest"');
    await store.$executeRawUnsafe('DROP FUNCTION qa_fail_review_commit()');
    const beforeRelease = await store.upstreamRelease.findUniqueOrThrow({ where: { id: day } });
    // A fresh window guarantees BOTH concurrent requests reach the domain
    // operation; do not let rate limiting simulate a rejected replay.
    await sleep(2020);
    const results = await Promise.allSettled([
      caller.admin.upstream.confirmReview({ operationId: reviewPreview2.operationId, approvalToken: token2 }),
      caller.admin.upstream.confirmReview({ operationId: reviewPreview2.operationId, approvalToken: token2 }),
    ]);
    expect(results.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((x) => x.status === 'rejected')).toHaveLength(1);
    const replay = results.find((x) => x.status === 'rejected');
    expect(replay).toBeDefined();
    if (replay?.status === 'rejected') expect(replay.reason).not.toMatchObject({ code: 'TOO_MANY_REQUESTS' });

    const first = await store.upstreamDecision.findUniqueOrThrow({ where: { cardId } });
    const reviewSecond = await store.upstreamDecision.findUniqueOrThrow({ where: { cardId: extraCardId } });
    expect(first.value).toBe('accepted_partial');
    expect(reviewSecond.value).toBe('accepted');
    expect(first.approvedScope).toMatchObject(
      makeScope(
        req2.items.find((c) => c.cardId === cardId)!,
        true,
      ),
    );
    expect(reviewSecond.approvedScope).toMatchObject(
      makeScope(
        req2.items.find((c) => c.cardId === extraCardId)!,
        false,
      ),
    );
    const historical = await store.upstreamDecisionEvent.findMany({ where: { reviewRequestId: req2.requestId } });
    expect(historical).toHaveLength(2);
    expect(await store.upstreamDecisionEvent.count()).toBe(beforeEvents + 2);
    for (const old of oldHistory)
      expect(
        await store.upstreamDecisionEvent.findUniqueOrThrow({
          where: { cardId_revision: { cardId: old.cardId, revision: old.revision } },
        }),
      ).toEqual(old);
    expect((await store.upstreamRelease.findUniqueOrThrow({ where: { id: day } })).revision).toBe(
      beforeRelease.revision + 1,
    );
    expect(
      (await store.upstreamDecisionReviewRequest.findUniqueOrThrow({ where: { id: req2.requestId } })).consumedAt,
    ).not.toBeNull();
    expect(
      (await store.ownerPasskeyActionProof.findUniqueOrThrow({ where: { tokenHash: hash(token2) } })).consumedAt,
    ).not.toBeNull();
    await expect(prepareDecisionReview(store, actor, day, file2)).rejects.toThrow();
    await expect(confirmDecisionReview(store, actor, reviewPreview2.operationId, token2)).rejects.toThrow();
    // Legacy V1 mutation must fail closed instead of erasing a partial scope.
    await expect(
      updateUpstreamDecision(store, owner.id, {
        cardId,
        expectedRevision: first.revision,
        expectedAnalysisRevision: oldCard.analysisRevision + 1,
        decision: 'accepted',
        comment: 'Неверный V1',
        acknowledgeLinkedTask: true,
      }),
    ).rejects.toThrow();
    expect(await store.upstreamDecision.findUniqueOrThrow({ where: { cardId } })).toEqual(first);

    // V2 snapshots contain complete history, not a coerced V1 acceptance.
    await expect(prepareDecisionExport(store, actor, day)).rejects.toThrow();
    await expect(ordinaryCaller.admin.upstream.prepareExportV2({ releaseId: day })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    const staleV2Export = await prepareDecisionExport(store, actor, day, 2);
    const staleV2Token = await approve('UPSTREAM_EXPORT', staleV2Export.targetId);
    const decisionsBeforeReanalysis = await voteState();
    const historyBeforeReanalysis = await store.upstreamDecisionEvent.findMany({
      orderBy: [{ cardId: 'asc' }, { revision: 'asc' }],
    });
    const reanalysisRequest = await caller.admin.upstream.requestV2({ releaseId: day });
    const updatedItems = v2Items.map((item) => ({
      ...item,
      componentsV2: item.componentsV2.map((u) => ({ ...u, targetRu: 'Версия 3' })),
    }));
    const reanalysisFile = await analysisV2File(
      'analysis-v2-changed-target',
      reanalysisRequest.requestId,
      updatedItems,
    );
    const reanalysis = await prepareV2(reanalysisFile.id);
    expect(reanalysis.items.find((row) => row.previous?.cardId === cardId)?.previous?.approvedScope).toEqual(
      first.approvedScope,
    );
    await confirmAnalysisImport(
      store,
      actor,
      reanalysis.operationId,
      await approve('UPSTREAM_IMPORT', reanalysis.targetId),
    );
    expect(await voteState()).toEqual(decisionsBeforeReanalysis);
    expect(
      await store.upstreamDecisionEvent.findMany({
        orderBy: [{ cardId: 'asc' }, { revision: 'asc' }],
      }),
    ).toEqual(historyBeforeReanalysis);
    const viewAfterReanalysis = await caller.admin.upstream.release({ releaseId: day });
    const partialView = viewAfterReanalysis.cards.find((c) => c.id === cardId)!;
    expect(partialView).toMatchObject({
      schemaVersion: 2,
      decision: { decision: 'accepted_partial', revision: first.revision },
      approvedScope: first.approvedScope,
      implementationState: 'not_started',
    });
    expect(partialView.components.map((u) => u.targetRu)).toEqual(['Версия 3', 'Версия 3']);
    expect(partialView.approvedComponents).toHaveLength(1);
    expect(partialView.approvedComponents[0]?.targetRu).toBe('Версия 2');
    expect(
      partialView.components.find((u) => u.unitId === partialView.approvedComponents[0]?.unitId)?.definitionHash,
    ).not.toBe(partialView.approvedComponents[0]?.definitionHash);
    expect(viewAfterReanalysis.installedBuild).toEqual({ commitSha: qa.build, version: '1.7.0' });
    await expect(ordinaryCaller.admin.upstream.release({ releaseId: day })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    const nextReview = await issue();
    const nextReviewFile = await reviewFile('v2-review-previous-scope-ui', nextReview);
    const nextReviewPreview = await pacedCrypto.prepareReview({
      releaseId: day,
      containerId: nextReviewFile,
    });
    const previousPartial = nextReviewPreview.items.find((row) => row.proposal.cardId === cardId)!;
    expect(previousPartial.previousComponents).toHaveLength(1);
    expect(previousPartial.previousComponents[0]?.targetRu).toBe('Версия 2');
    expect(previousPartial.proposedComponents[0]?.targetRu).toBe('Версия 3');
    await pacedCrypto.cancelCrypto({ operationId: nextReviewPreview.operationId });
    expect(await voteState()).toEqual(decisionsBeforeReanalysis);
    console.log('FLOW_V2_OWNER_VIEW_HISTORICAL_SCOPE_REVIEW_PREVIEW=PASS');
    expect(await validateUpstreamApprovalTarget(store, actor, 'UPSTREAM_EXPORT', staleV2Export.targetId)).toBe(false);
    await expect(confirmDecisionExport(store, actor, staleV2Export.operationId, staleV2Token)).rejects.toThrow();
    await cancelCryptoOperation(store, actor, staleV2Export.operationId);
    const exportV2 = await pacedCrypto.prepareExportV2({ releaseId: day });
    const exportV2Token = await approve('UPSTREAM_EXPORT', exportV2.targetId);
    await expect(
      confirmDecisionExport(store, { ...actor, sessionHash: '7'.repeat(64) }, exportV2.operationId, exportV2Token),
    ).rejects.toThrow();
    const oldSignWorker = qa.workers.sign;
    qa.workers.sign = async (input) => {
      if (typeof input === 'object' && input && 'action' in input && input.action === 'sign')
        throw Error('QA signing unavailable');
      return oldSignWorker(input);
    };
    await expect(confirmDecisionExport(store, actor, exportV2.operationId, exportV2Token)).rejects.toThrow();
    expect(
      (
        await store.ownerPasskeyActionProof.findUniqueOrThrow({
          where: { tokenHash: hash(exportV2Token) },
        })
      ).consumedAt,
    ).toBeNull();
    qa.workers.sign = oldSignWorker;
    const exportedV2 = await pacedCrypto.confirmExport({
      operationId: exportV2.operationId,
      approvalToken: exportV2Token,
    });
    expect(exportedV2.filename).toBe('billok-decisions-' + day + '-v2.gpg');
    const decodedV2 = await decryptVerifiedEnvelope(
      ownerHome,
      Buffer.from(exportedV2.data, 'base64'),
      identity(next, 'sign'),
      identity(own, 'decrypt'),
      'decisions',
      2,
    );
    expect(decodedV2.sha256).toBe(exportV2.fileHash);
    const snapshotV2 = validateDecisionSnapshotV2(decodedV2.payload);
    expect(snapshotV2.items).toHaveLength(2);
    const exportedCard = snapshotV2.items.find((c) => c.cardId === cardId)!;
    expect(exportedCard.decision).toBe('accepted_partial');
    expect(exportedCard.approvedScope).toEqual(first.approvedScope);
    expect(exportedCard.analysisRevision).toBe(oldCard.analysisRevision + 2);
    expect(exportedCard.analyses.map((a) => a.schemaVersion)).toEqual([...oldAnalyses.map(() => 1), 2, 2]);
    expect(exportedCard.analyses.at(-1)?.schemaVersion).toBe(2);
    expect(exportedCard.decisionHistory).toHaveLength(first.revision);
    expect(exportedCard.decisionHistory.at(-1)?.approvedScope).toEqual(first.approvedScope);
    expect(exportedCard.decisionHistory.at(-1)?.analysisRevision).toBe(oldCard.analysisRevision + 1);
    // No structured deployment evidence exists yet; legacy manually filled
    // summary fields do not authorize a fabricated V2 implementation event.
    expect(exportedCard).toMatchObject({
      implementationState: 'not_started',
      linkedTask: '-',
      linkedPullRequest: null,
      adoptedSha: null,
      links: [],
    });
    expect((await store.upstreamCard.findUniqueOrThrow({ where: { id: cardId } })).linkedTask).toBe(oldCard.linkedTask);
    expect(snapshotV2.items.find((c) => c.cardId === extraCardId)).toMatchObject({
      decision: 'accepted',
      approvedScope: reviewSecond.approvedScope,
      analysisRevision: 2,
    });
    expect(JSON.stringify(snapshotV2)).not.toContain(owner.id);
    await expect(confirmDecisionExport(store, actor, exportV2.operationId, exportV2Token)).rejects.toThrow();
    console.log('FLOW_V2_REAL_EXPORT_HISTORY_EXACT_SCOPE_NO_LEGACY_PROJECTION_ROLLBACK=PASS');
    // Actual isolated DB writes with synthetic GitHub and local deployment
    // evidence. Never read or modify the real production receipt.
    const approvedFirst = approvedScopeV2Schema.parse(first.approvedScope);
    const approvedSecond = approvedScopeV2Schema.parse(reviewSecond.approvedScope);
    const mkDeclaration = (
      id: string,
      units: (typeof v2Items)[number]['componentsV2'],
      selected: typeof approvedFirst,
      issue = 55,
    ) =>
      parseImplementationDeclaration({
        schemaVersion: 1,
        documentType: 'billok-upstream-link',
        repository: 'kurt525/billok',
        taskId: issue === 55 ? 'TASK-BILLOK-019' : 'TASK-BILLOK-020',
        issueNumber: issue,
        releaseId: day,
        cardId: id,
        upstreamShas: units[0]!.upstreamShas,
        selectedShas: units[0]!.upstreamShas,
        mode: selected.units.length === units.length ? 'full' : 'partial',
        units: units
          .filter((u) => selected.units.some((v) => v.unitId === u.unitId))
          .map((u) => ({
            unitId: u.unitId,
            definitionHash: unitDefinitionHashV2(u as Parameters<typeof unitDefinitionHashV2>[0]),
            componentKey: u.componentKey,
            upstreamShas: u.upstreamShas,
          }))
          .sort((a, b) => a.unitId.localeCompare(b.unitId)),
      });
    const firstUnits = v2Items[0]!.componentsV2;
    const secondUnits = v2Items[1]!.componentsV2;
    const declaration1 = mkDeclaration(cardId, firstUnits, approvedFirst);
    // Two declarations on one Issue; second card's implementation is split.
    const declaration2 = mkDeclaration(extraCardId, secondUnits, {
      ...approvedSecond,
      units: approvedSecond.units.slice(0, 1),
    });
    const declaration3 = mkDeclaration(
      extraCardId,
      secondUnits,
      { ...approvedSecond, units: approvedSecond.units.slice(1) },
      57,
    );
    const unapproved = mkDeclaration(cardId, firstUnits, {
      ...approvedFirst,
      units: firstUnits
        .map((u) => ({
          unitId: u.unitId,
          definitionHash: unitDefinitionHashV2(u as Parameters<typeof unitDefinitionHashV2>[0]),
        }))
        .sort((a, b) => a.unitId.localeCompare(b.unitId)),
    });
    type Decl = typeof declaration1;
    const makePR = (d: Decl, number: number, status: 'pr_open' | 'pr_closed' | 'pr_merged', ci = false) => ({
      number,
      repository: 'kurt525/billok',
      baseRef: 'main',
      headSha: 'a'.repeat(40),
      baseSha: 'f'.repeat(40),
      status,
      mergedSha: status === 'pr_merged' ? qa.build : null,
      declarationHash: implementationDeclarationHash(d),
      mainCi: ci
        ? {
            runId: '123',
            headSha: qa.build,
            jobs: REQUIRED_BILLOK_CI_JOBS.map((name) => ({ name, conclusion: 'success' })),
          }
        : null,
    });
    let cursor = Date.now() - 1000;
    const snap = (rows: unknown[]) =>
      parseImplementationSnapshot(
        encodeImplementationSnapshot({
          schemaVersion: 1,
          documentType: 'billok-upstream-implementation',
          repository: 'kurt525/billok',
          checkedAt: new Date(++cursor).toISOString(),
          billokSha: qa.build,
          observations: rows,
        }),
      );
    const row = (d: Decl, prs: unknown[] = [], closed = false) => ({
      declaration: d,
      issueStatus: closed ? 'issue_closed' : 'issue_open',
      pullRequests: prs,
    });
    const deploymentDate = new Date(Date.now() - 10000).toISOString();
    const local = {
      build: {
        version: '1.7.0',
        commitSha: qa.build,
        release: { taskId: 'TASK-BILLOK-019', taskTitle: 'QA', pullRequest: 56 },
      },
      receipt: { deployedAt: deploymentDate, receiptHash: 'd'.repeat(64) },
      manifest: {
        schemaVersion: 1,
        documentType: 'billok-upstream-pr-implementation',
        repository: 'kurt525/billok',
        taskId: 'TASK-BILLOK-019',
        pullRequest: 56,
        declarations: [declaration1, declaration2],
      },
    };
    const noReceipt = () => ({ ...local, receipt: null });
    const countEvents = () => store.upstreamImplementationEvent.count();
    const originalDecisions = await voteState();
    const originalHistory = await store.upstreamDecisionEvent.findMany({
      orderBy: [{ cardId: 'asc' }, { revision: 'asc' }],
    });
    const beforeSync = await store.upstreamRelease.findUniqueOrThrow({ where: { id: day } });
    const issueSnapshot = snap([row(declaration1), row(declaration2), row(declaration3), row(unapproved)]);
    expect(await applyImplementationSnapshot(store, issueSnapshot, noReceipt)).toEqual({
      changedCards: 2,
      candidates: 1,
    });
    expect(await store.upstreamImplementationLink.count()).toBe(3);
    expect(await countEvents()).toBe(3);
    vi.stubEnv('BILLOK_UPSTREAM_SNAPSHOT_UID', String(process.getuid!()));
    const issueBytes = encodeImplementationSnapshot({
      schemaVersion: issueSnapshot.schemaVersion,
      documentType: issueSnapshot.documentType,
      repository: issueSnapshot.repository,
      checkedAt: issueSnapshot.checkedAt,
      billokSha: issueSnapshot.billokSha,
      observations: issueSnapshot.observations,
    });
    await writeFile(qa.implementationSnapshot, issueBytes, { mode: 0o640 });
    const candidatesView = await caller.admin.upstream.release({ releaseId: day });
    expect(candidatesView.candidateStatus).toBe('confirmed');
    expect(candidatesView.cards.find((c) => c.id === cardId)?.candidates).toHaveLength(1);
    expect(candidatesView.cards.find((c) => c.id === cardId)?.candidates[0]?.declaration).toEqual(unapproved);
    await writeFile(qa.implementationSnapshot, Buffer.from('{}'), { mode: 0o640 });
    const unavailableView = await caller.admin.upstream.release({ releaseId: day });
    expect(unavailableView.candidateStatus).toBe('unavailable');
    expect(unavailableView.cards.find((c) => c.id === cardId)?.links).toHaveLength(1);
    vi.stubEnv('BILLOK_UPSTREAM_SNAPSHOT_UID', undefined);
    expect((await store.upstreamCard.findUniqueOrThrow({ where: { id: cardId } })).implementationState).toBe(
      'task_created',
    );
    expect((await store.upstreamRelease.findUniqueOrThrow({ where: { id: day } })).revision).toBe(
      beforeSync.revision + 1,
    );
    expect((await applyImplementationSnapshot(store, issueSnapshot, noReceipt)).changedCards).toBe(0);
    expect(await countEvents()).toBe(3);
    const opened = snap([
      row(declaration1, [makePR(declaration1, 56, 'pr_open')]),
      row(declaration2, [makePR(declaration2, 56, 'pr_open')]),
      row(declaration3, [makePR(declaration3, 58, 'pr_open')]),
    ]);
    expect((await applyImplementationSnapshot(store, opened, noReceipt)).changedCards).toBe(2);
    expect(await countEvents()).toBe(6);
    const closed = snap([row(declaration1, [makePR(declaration1, 56, 'pr_closed')], true)]);
    await applyImplementationSnapshot(store, closed, noReceipt);
    expect(await countEvents()).toBe(8);
    await expect(applyImplementationSnapshot(store, opened, noReceipt)).rejects.toThrow(
      'IMPLEMENTATION_SNAPSHOT_ROLLBACK',
    );
    await expect(
      applyImplementationSnapshot(store, { ...closed, snapshotHash: 'e'.repeat(64) }, noReceipt),
    ).rejects.toThrow('IMPLEMENTATION_SNAPSHOT_CONFLICT');
    const merged = snap([
      row(declaration1, [makePR(declaration1, 56, 'pr_merged', true)]),
      row(declaration2, [makePR(declaration2, 56, 'pr_merged', true)]),
      row(declaration3, [makePR(declaration3, 58, 'pr_open')]),
    ]);
    await applyImplementationSnapshot(store, merged, noReceipt);
    expect(await store.upstreamImplementationEvent.count({ where: { state: 'deployed' } })).toBe(0);
    const missingCi = snap([
      row(declaration1, [makePR(declaration1, 56, 'pr_merged')]),
      row(declaration2, [makePR(declaration2, 56, 'pr_merged')]),
    ]);
    await applyImplementationSnapshot(store, missingCi, () => local);
    expect(await store.upstreamImplementationEvent.count({ where: { state: 'deployed' } })).toBe(0);
    const confirmedCi = snap(merged.observations);
    await applyImplementationSnapshot(store, confirmedCi, noReceipt);
    const beforeDeployment = await countEvents();
    for (const bad of [
      { ...local, build: { ...local.build, commitSha: 'e'.repeat(40) } },
      { ...local, build: { ...local.build, version: 'unknown' } },
      { ...local, build: { ...local.build, release: { ...local.build.release, pullRequest: 58 } } },
      { ...local, manifest: { ...local.manifest, declarations: [unapproved] } },
      { ...local, receipt: { ...local.receipt, deployedAt: '2099-01-01T00:00:00.000Z' } },
    ]) {
      expect((await applyImplementationSnapshot(store, confirmedCi, () => bad)).changedCards).toBe(0);
      expect(await countEvents()).toBe(beforeDeployment);
    }
    await store.$executeRawUnsafe(
      "CREATE FUNCTION qa_fail_implementation() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'QA_FORCED_IMPLEMENTATION_ROLLBACK'; END $$",
    );
    await store.$executeRawUnsafe(
      'CREATE TRIGGER qa_fail_implementation BEFORE UPDATE ON "UpstreamRelease" FOR EACH ROW EXECUTE FUNCTION qa_fail_implementation()',
    );
    const deploymentSnapshot = snap(merged.observations);
    const beforeCursor = await store.upstreamImplementationSyncState.findUniqueOrThrow({ where: { id: 1 } });
    await expect(applyImplementationSnapshot(store, deploymentSnapshot, () => local)).rejects.toThrow();
    expect(await countEvents()).toBe(beforeDeployment);
    expect(await store.upstreamImplementationSyncState.findUniqueOrThrow({ where: { id: 1 } })).toEqual(beforeCursor);
    await store.$executeRawUnsafe('DROP TRIGGER qa_fail_implementation ON "UpstreamRelease"');
    await store.$executeRawUnsafe('DROP FUNCTION qa_fail_implementation()');
    const concurrent = await Promise.all([
      applyImplementationSnapshot(store, deploymentSnapshot, () => local),
      applyImplementationSnapshot(store, deploymentSnapshot, () => local),
    ]);
    expect(concurrent.map((x) => x.changedCards).sort()).toEqual([0, 2]);
    expect(await store.upstreamImplementationEvent.count({ where: { state: 'deployed' } })).toBe(2);
    const card1 = await store.upstreamCard.findUniqueOrThrow({ where: { id: cardId } });
    const card2 = await store.upstreamCard.findUniqueOrThrow({ where: { id: extraCardId } });
    expect(card1).toMatchObject({
      implementationState: 'deployed',
      linkedTask: 'TASK-BILLOK-019',
      linkedPullRequest: 56,
      adoptedSha: qa.build,
    });
    expect(card2).toMatchObject({
      implementationState: 'in_progress',
      linkedTask: null,
      linkedPullRequest: null,
      adoptedSha: null,
    });
    expect(await voteState()).toEqual(originalDecisions);
    expect(await store.upstreamDecisionEvent.findMany({ orderBy: [{ cardId: 'asc' }, { revision: 'asc' }] })).toEqual(
      originalHistory,
    );
    const historyAfterDeploy = await store.upstreamImplementationEvent.findMany({
      orderBy: [{ linkId: 'asc' }, { revision: 'asc' }],
    });
    expect((await applyImplementationSnapshot(store, snap([]), noReceipt)).changedCards).toBe(0);
    expect((await applyImplementationSnapshot(store, snap(merged.observations), noReceipt)).changedCards).toBe(0);
    expect(
      await store.upstreamImplementationEvent.findMany({ orderBy: [{ linkId: 'asc' }, { revision: 'asc' }] }),
    ).toEqual(historyAfterDeploy);
    const implementationExport = validateDecisionSnapshotV2(await exportUpstreamSnapshotV2(store, day, new Date()));
    expect(implementationExport.items.find((c) => c.cardId === cardId)).toMatchObject({
      implementationState: 'deployed',
      approvedScope: approvedFirst,
    });
    expect(implementationExport.items.find((c) => c.cardId === extraCardId)).toMatchObject({
      implementationState: 'in_progress',
      linkedTask: '-',
      linkedPullRequest: null,
    });
    const linkedExport = await pacedCrypto.prepareExportV2({ releaseId: day });
    const linkedCipher = await pacedCrypto.confirmExport({
      operationId: linkedExport.operationId,
      approvalToken: await approve('UPSTREAM_EXPORT', linkedExport.targetId),
    });
    const linkedPlain = await decryptVerifiedEnvelope(
      ownerHome,
      Buffer.from(linkedCipher.data, 'base64'),
      identity(next, 'sign'),
      identity(own, 'decrypt'),
      'decisions',
      2,
    );
    expect(linkedPlain.sha256).toBe(linkedExport.fileHash);
    const signedLinks = validateDecisionSnapshotV2(linkedPlain.payload);
    expect(signedLinks.items.flatMap((c) => c.links)).toHaveLength(3);
    expect(
      signedLinks.items
        .flatMap((c) => c.links)
        .flatMap((l) => l.events)
        .filter((e) => e.state === 'deployed'),
    ).toHaveLength(2);
    expect(
      signedLinks.items.find((c) => c.cardId === cardId)?.links[0]?.events.at(-1)?.evidence.deploymentReceiptHash,
    ).toBe(local.receipt.receiptHash);
    console.log('FLOW_IMPLEMENTATION_SIGNED_EXPORT=PASS');
    const secondCurrent = await store.upstreamCard.findUniqueOrThrow({ where: { id: extraCardId } });
    await updateUpstreamDecisionV2(store, owner.id, {
      cardId: extraCardId,
      expectedRevision: reviewSecond.revision,
      expectedAnalysisRevision: secondCurrent.analysisRevision,
      decision: 'rejected',
      approvedScope: null,
      comment: 'QA отзыв согласия',
      acknowledgeLinkedTask: true,
    });
    const later = {
      ...local,
      build: { ...local.build, release: { taskId: 'TASK-BILLOK-020', taskTitle: 'QA', pullRequest: 58 } },
      manifest: { ...local.manifest, taskId: 'TASK-BILLOK-020', pullRequest: 58, declarations: [declaration3] },
    };
    const withdrawn = snap([row(declaration3, [makePR(declaration3, 58, 'pr_merged', true)])]);
    await applyImplementationSnapshot(store, withdrawn, () => later);
    expect(await store.upstreamImplementationEvent.count({ where: { state: 'deployed' } })).toBe(2);
    expect((await store.upstreamDecision.findUniqueOrThrow({ where: { cardId: extraCardId } })).value).toBe('rejected');
    expect(await store.upstreamImplementationLink.count()).toBe(3);
    const withdrawnView = await caller.admin.upstream.release({ releaseId: day });
    expect(withdrawnView.cards.find((c) => c.id === cardId)).toMatchObject({
      implementationState: 'deployed',
      links: [{ taskId: 'TASK-BILLOK-019' }],
    });
    const withdrawnCard = withdrawnView.cards.find((c) => c.id === extraCardId)!;
    expect(withdrawnCard).toMatchObject({
      decision: { decision: 'rejected' },
      approvedScope: null,
      historicalScope: approvedSecond,
    });
    expect(withdrawnCard.approvedComponents).toHaveLength(2);
    expect(withdrawnCard.links).toHaveLength(2);
    expect(
      withdrawnCard.links.every((l) => l.components.length === 1 && l.components[0]?.targetRu === 'Версия 2'),
    ).toBe(true);
    const historyV2 = await caller.admin.upstream.history({ cardId: extraCardId });
    expect(historyV2.items[0]?.previousComponents).toHaveLength(2);
    expect(historyV2.items[0]?.previousComponents.every((u) => u.targetRu === 'Версия 2')).toBe(true);
    expect(historyV2.items[0]?.approvedComponents).toEqual([]);
    console.log('FLOW_V2_OWNER_VIEW_CANDIDATES_AND_IMPLEMENTATION_HISTORY=PASS');
    console.log('FLOW_IMPLEMENTATION_APPROVAL_HISTORY_CURSOR_ATOMIC_CONCURRENT_DEPLOYMENT=PASS');

    vi.stubEnv('BILLOK_UPSTREAM_INBOX_CLEANUP_ENABLED', '1');
    await cleanupConsumedInbox(store, file2, cleanupIo);
    await expect(readIncomingContainer(file2)).rejects.toThrow();
    vi.stubEnv('BILLOK_UPSTREAM_INBOX_CLEANUP_ENABLED', '0');
    await expireUpstreamExchange(store);
    expect(
      (await store.upstreamDecisionReviewRequest.findUniqueOrThrow({ where: { id: req2.requestId } })).consumedAt,
    ).not.toBeNull();
    expect(
      await store.upstreamDecisionReviewRequest.findUnique({ where: { id: expiredRequest.requestId } }),
    ).toBeNull();
    console.log('FLOW_V2_REVIEW_EXPIRY_OWNER_API_CLEANUP=PASS');
    console.log('FLOW_V2_REVIEW_PREVIEW_STALE_PROOF_ROLLBACK_ATOMIC_CONCURRENT=PASS');

    const rev = await readFile(join(ownerHome, 'openpgp-revocs.d', own.fingerprint.toUpperCase() + '.rev'));
    // A real staged operation and a valid one-time WebAuthn approval from
    // a separate logical login. Revoke that login while its confirmation
    // is waiting for the actual BrowserSession row lock.
    await refresh(randomBytes(32).toString('base64url'));
    const delayedActor = await verifiedUpstreamActor(store, signedRequest(), owner.id);
    const delayedOperation = await prepareKeyRevocation(store, delayedActor, own.fingerprint, b64(rev));
    const delayedProof = await approve('UPSTREAM_KEY_CHANGE', delayedOperation.targetId, undefined, delayedActor);
    const proofHash = createHash('sha256').update(delayedProof).digest('hex');
    const beforeProof = await store.ownerPasskeyActionProof.findUniqueOrThrow({ where: { tokenHash: proofHash } });
    const beforeOperation = await store.upstreamCryptoOperation.findUniqueOrThrow({
      where: { id: delayedOperation.operationId },
    });
    const beforeKey = await store.upstreamCryptoKey.findUniqueOrThrow({ where: { fingerprint: own.fingerprint } });
    const beforeDelayedCryptoEvents = await store.upstreamCryptoExchangeEvent.count();
    let delayedConfirmation: Promise<{ ok: boolean }> | undefined;
    await store.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM "BrowserSession" WHERE id=${delayedActor.account.id}::uuid FOR UPDATE`;
        const pid = (await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`)[0]!.pid;
        delayedConfirmation = confirmKeyChange(store, delayedActor, delayedOperation.operationId, delayedProof).then(
          () => ({ ok: true }),
          () => ({ ok: false }),
        );
        let blocked = false;
        for (let attempt = 0; attempt < 80; attempt++) {
          const rows = await tx.$queryRaw<
            { blocked: boolean }[]
          >`SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE ${pid}::int=ANY(pg_blocking_pids(pid))) AS blocked`;
          if (rows[0]?.blocked) {
            blocked = true;
            break;
          }
          await sleep(25);
        }
        expect(blocked).toBe(true);
        await tx.browserSession.update({ where: { id: delayedActor.account.id }, data: { revokedAt: new Date() } });
      },
      { timeout: 10000 },
    );
    expect(await delayedConfirmation).toEqual({ ok: false });
    expect(await store.ownerPasskeyActionProof.findUniqueOrThrow({ where: { tokenHash: proofHash } })).toEqual(
      beforeProof,
    );
    expect(
      await store.upstreamCryptoOperation.findUniqueOrThrow({ where: { id: delayedOperation.operationId } }),
    ).toEqual(beforeOperation);
    expect(await store.upstreamCryptoKey.findUniqueOrThrow({ where: { fingerprint: own.fingerprint } })).toEqual(
      beforeKey,
    );
    expect(await store.upstreamCryptoExchangeEvent.count()).toBe(beforeDelayedCryptoEvents);
    await expect(cancelCryptoOperation(store, delayedActor, delayedOperation.operationId)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await refresh();
    console.log('FLOW_UPSTREAM_REVOKED_WHILE_WAITING_TRANSACTION_NO_MUTATION=PASS');
    const revoke = await prepareKeyRevocation(store, actor, own.fingerprint, b64(rev));
    await confirmKeyChange(store, actor, revoke.operationId, await approve('UPSTREAM_KEY_CHANGE', revoke.targetId));
    expect((await listCryptoKeys(store, owner.id)).keys[0]?.status).toBe('revoked');
    await expect(prepareKeyRegistration(store, actor, b64(ownerArmor))).rejects.toThrow();
    await expect(prepareDecisionExport(store, actor, day)).rejects.toThrow();
    expect(await store.upstreamCryptoExchangeEvent.count()).toBe(19);
    expect((await store.passkeyCredential.findUniqueOrThrow({ where: { id: credential.id } })).signCount).toBe(
      BigInt(counter),
    );
    // Real owner approval, then a revocation that commits while the
    // mutation is blocked on the originating BrowserSession row.
    const raceMessage = 'Изолированное объявление для проверки отзыва';
    const raceToken = await approveReviewHttp(await announcementApprovalTarget(raceMessage), 'OWNER_SETTING_UPDATE');
    const raceProofHash = hash(raceToken);
    const raceProofBefore = await store.ownerPasskeyActionProof.findUniqueOrThrow({
      where: { tokenHash: raceProofHash },
    });
    const raceAuditBefore = await store.adminAuditLog.count({ where: { action: 'ANNOUNCEMENT_SET' } });
    const raceSettingBefore = await store.systemSetting.findUnique({ where: { key: 'announcement' } });
    let raceMutation: Promise<{ ok: boolean; code?: string }> | undefined;
    await store.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM "BrowserSession" WHERE id=${actor.account.id}::uuid FOR UPDATE`;
        const pid = (await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`)[0]!.pid;
        raceMutation = admin.setAnnouncement({ message: raceMessage, approvalToken: raceToken }).then(
          () => ({ ok: true }),
          (error: unknown) => ({
            ok: false,
            code: typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : 'UNKNOWN',
          }),
        );
        let blocked = false;
        for (let attempt = 0; attempt < 120; attempt++) {
          const rows = await tx.$queryRaw<
            { blocked: boolean }[]
          >`SELECT EXISTS(SELECT 1 FROM pg_locks WHERE NOT granted AND ${pid}::int=ANY(pg_blocking_pids(pid))) AS blocked`;
          if (rows[0]?.blocked) {
            blocked = true;
            break;
          }
          await sleep(25);
        }
        expect(blocked).toBe(true);
        await tx.browserSession.update({ where: { id: actor.account.id }, data: { revokedAt: new Date() } });
      },
      { timeout: 10000 },
    );
    expect(await raceMutation).toEqual({ ok: false, code: 'FORBIDDEN' });
    expect(await store.ownerPasskeyActionProof.findUniqueOrThrow({ where: { tokenHash: raceProofHash } })).toEqual(
      raceProofBefore,
    );
    expect(await store.systemSetting.findUnique({ where: { key: 'announcement' } })).toEqual(raceSettingBefore);
    expect(await store.adminAuditLog.count({ where: { action: 'ANNOUNCEMENT_SET' } })).toBe(raceAuditBefore);
    console.log('FLOW_OWNER_REVOKED_WHILE_WAITING_TRANSACTION_NO_MUTATION=PASS');
    await store.user.update({ where: { id: owner.id }, data: { sessionSecurityVersion: { increment: 1 } } });
    await expect(upstreamSessionFingerprint(store, signedRequest(), owner.id)).rejects.toThrow();
    console.log('FLOW_REVOKED_LOGIN_REJECTED=PASS');
    console.log('FLOW_DISABLE_REVOCATION_HISTORY=PASS');
  } finally {
    for (const server of servers)
      await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    vi.unstubAllEnvs();
    if (db) await db.$disconnect();
    if (running) await pg.stop();
    for (const home of homes)
      try {
        execFileSync('/usr/bin/gpgconf', ['--homedir', home, '--kill', 'all'], { stdio: 'ignore', timeout: 5000 });
      } catch {}
    await rm(root, { recursive: true, force: true });
  }
});

// Explicit isolated integration acceptance, never part of production startup.
// Run: vitest run --config scripts/qa-upstream-flow.vitest.config.ts
import { expect, it, vi } from 'vitest';
import { encode } from '@auth/core/jwt';
import { upstreamSessionFingerprint } from '../src/server/lib/upstream-session-binding';
import { createHash, generateKeyPairSync, randomBytes, sign as signBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:net';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import EmbeddedPostgres from 'embedded-postgres';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../src/generated/prisma/client';
import type { CryptoRole, WorkerResponse } from '../src/server/lib/upstream-crypto-protocol';
import type { OwnerPasskeyAction } from '../src/server/lib/owner-passkey-action-approval';

const qa = vi.hoisted(() => ({
  build: 'b'.repeat(40),
  incoming: '',
  sockets: '',
  lease: '',
  snapshot: '',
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
vi.mock('../src/server/lib/build-info', () => ({ getBuildInfo: () => ({ commitSha: qa.build }) }));
// Use real tRPC middleware and the disposable database, never an actual
// Auth.js singleton or SMTP server in this server integration scenario.
vi.mock('../src/server/auth', () => ({ auth: vi.fn() }));
vi.mock('../src/server/db', () => ({ db: {} }));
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
  confirmDecisionExport,
  validateUpstreamApprovalTarget,
  listCryptoKeys,
  cancelCryptoOperation,
} from '../src/server/lib/upstream-crypto-operations';
import {
  beginOwnerPasskeyActionApproval,
  finishOwnerPasskeyActionApproval,
  ownerSessionFingerprint,
} from '../src/server/lib/owner-passkey-action-approval';
import { decisionCardId } from '../src/server/lib/upstream-review-decisions';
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
    const salt = 'authjs.session-token';
    const login = {
      id: owner.id,
      sessionSecurityValid: true,
      sessionSecurityVersion: owner.sessionSecurityVersion,
      impersonationSessionNonce: randomBytes(32).toString('base64url'),
    };
    const headers = new Headers();
    const refresh = async (nonce = login.impersonationSessionNonce) => {
      const token = await encode({
        token: { ...login, impersonationSessionNonce: nonce },
        secret,
        salt,
        maxAge: 43200,
      });
      headers.set('cookie', salt + '=' + token);
    };
    await refresh();
    const actor = { ownerId: owner.id, sessionHash: await upstreamSessionFingerprint(store, headers, owner.id) };
    const caller = qaRouter.createCaller({
      db: store,
      session: { user: { id: owner.id, email: owner.email }, expires: new Date(Date.now() + 3600000).toISOString() },
      headers,
      impersonating: null,
      locale: 'ru',
    });
    const ordinary = await store.user.create({
      data: { email: 'upstream-ordinary-qa@mail.ru', name: 'QA ordinary', emailVerified: new Date() },
    });
    const ordinaryCaller = qaRouter.createCaller({
      db: store,
      session: {
        user: { id: ordinary.id, email: ordinary.email },
        expires: new Date(Date.now() + 3600000).toISOString(),
      },
      headers,
      impersonating: null,
      locale: 'ru',
    });

    const env = { NEXTAUTH_URL: 'https://billok.ru', BILLOK_WEBAUTHN_RP_ID: 'billok.ru' };
    let counter = 0;
    async function approve(
      action: OwnerPasskeyAction,
      targetId: string,
      extra?: { id: string; privateKey: typeof privateKey; beforeFinish?: () => Promise<void> },
    ) {
      expect(await validateUpstreamApprovalTarget(store, actor, action, targetId)).toBe(true);
      const bindingSecret = randomBytes(32).toString('base64url');
      const options = await beginOwnerPasskeyActionApproval({
        db: store,
        userId: owner.id,
        sessionHash: actor.sessionHash,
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
      await refresh();
      const result = await finishOwnerPasskeyActionApproval({
        db: store,
        userId: owner.id,
        sessionHash: ownerSessionFingerprint(headers),
        resolveUpstreamSessionHash: () => upstreamSessionFingerprint(store, headers, owner.id),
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
      await expect(
        caller.admin.upstream.proveKey({ operationId: reg.operationId, signature: b64(signature) }),
      ).rejects.toThrow();
      // This is a disposable QA fixture, not a way to restore expired production operations.
      await store.upstreamCryptoOperation.update({
        where: { id: reg.operationId },
        data: { expiresAt: expiration.expiresAt },
      });
      const oldCookieHash = ownerSessionFingerprint(headers);
      await refresh();
      expect(ownerSessionFingerprint(headers)).not.toBe(oldCookieHash);
      const refreshed = { ownerId: owner.id, sessionHash: await upstreamSessionFingerprint(store, headers, owner.id) };
      expect(refreshed).toEqual(actor);
      await refresh(randomBytes(32).toString('base64url'));
      await expect(
        caller.admin.upstream.proveKey({ operationId: reg.operationId, signature: b64(signature) }),
      ).rejects.toThrow();
      await refresh();
      const prepared = await caller.admin.upstream.proveKey({
        operationId: reg.operationId,
        signature: b64(signature),
      });
      console.log('FLOW_COOKIE_REFRESH_REGISTRATION=PASS');
      const token = await approve('UPSTREAM_KEY_CHANGE', prepared.targetId);
      await refresh();
      await caller.admin.upstream.confirmKey({ operationId: prepared.operationId, approvalToken: token });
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
    await expect(caller.admin.upstream.prepareImport(badInput)).rejects.toThrow();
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

    const preview = await caller.admin.upstream.prepareImport({ releaseId: day, containerId: p.id });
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
      caller.admin.upstream.confirmImport({ operationId: preview.operationId, approvalToken: revokedProof }),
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
      caller.admin.upstream.confirmImport({ operationId: preview.operationId, approvalToken: 'x'.repeat(43) }),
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
    const beforeNotices = await store.upstreamNotice.count();
    qa.workers.decrypt = async () => {
      throw new Error('QA_ROLE_OFFLINE');
    };
    await expect(enqueueBootRecoveryNotice(store)).rejects.toThrow();
    expect(await store.upstreamNotice.count()).toBe(beforeNotices);
    expect((await listCryptoKeys(store, owner.id)).bootRestoredAt).toBeNull();
    qa.workers.decrypt = goodDecrypt;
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
    const rev = await readFile(join(ownerHome, 'openpgp-revocs.d', own.fingerprint.toUpperCase() + '.rev'));
    const revoke = await prepareKeyRevocation(store, actor, own.fingerprint, b64(rev));
    await confirmKeyChange(store, actor, revoke.operationId, await approve('UPSTREAM_KEY_CHANGE', revoke.targetId));
    expect((await listCryptoKeys(store, owner.id)).keys[0]?.status).toBe('revoked');
    await expect(prepareKeyRegistration(store, actor, b64(ownerArmor))).rejects.toThrow();
    await expect(prepareDecisionExport(store, actor, day)).rejects.toThrow();
    expect(await store.upstreamCryptoExchangeEvent.count()).toBe(14);
    expect((await store.passkeyCredential.findUniqueOrThrow({ where: { id: credential.id } })).signCount).toBe(
      BigInt(counter),
    );
    await store.user.update({ where: { id: owner.id }, data: { sessionSecurityVersion: { increment: 1 } } });
    await expect(upstreamSessionFingerprint(store, headers, owner.id)).rejects.toThrow();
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

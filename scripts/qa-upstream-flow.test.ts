// Explicit isolated integration acceptance, never part of production startup.
// Run: vitest run --config scripts/qa-upstream-flow.vitest.config.ts
import { expect, it, vi } from 'vitest';
import { createHash, generateKeyPairSync, randomBytes, sign as signBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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
  return { ...real, readIncomingContainer: (id: string) => real.readIncomingContainer(id, qa.incoming) };
});
vi.mock('../src/server/lib/build-info', () => ({ getBuildInfo: () => ({ commitSha: qa.build }) }));

import { createCryptoWorker } from '../src/server/lib/upstream-crypto-worker';
import { listenCryptoWorker } from '../src/server/lib/upstream-crypto-socket';
import { callCryptoWorker } from '../src/server/lib/upstream-crypto-client';
import { cryptoSocket } from '../src/server/lib/upstream-crypto-protocol';
import { inspectPublicKey } from '../src/server/lib/upstream-key-material';
import { signEncryptEnvelope, decryptVerifiedEnvelope } from '../src/server/lib/upstream-openpgp';
import { encodeUpstreamEnvelope } from '../src/server/lib/upstream-envelope';
import { listIncomingPackages } from '../src/server/lib/upstream-inbox';
import {
  applyDiscoverySnapshot,
  issueUpstreamRequest,
  updateUpstreamDecision,
} from '../src/server/lib/upstream-storage';
import { parseDiscoverySnapshot, addDays, moscowWeek } from '../src/server/lib/upstream-snapshot';
import {
  prepareKeyRegistration,
  proveKeyRegistration,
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
} from '../src/server/lib/owner-passkey-action-approval';
import { decisionCardId } from '../src/server/lib/upstream-review-decisions';
import { assertDisposableQaDatabase } from './qa-fixture-database';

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
  qa.incoming = join(root, 'incoming');
  qa.sockets = join(root, 'ipc');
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
    for (const dir of [...homes, qa.incoming, socketDir, qa.sockets]) await mkdir(dir, { mode: 0o700 });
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
    const actor = { ownerId: owner.id, sessionHash: hash('QA-session') };
    const env = { NEXTAUTH_URL: 'https://billok.ru', BILLOK_WEBAUTHN_RP_ID: 'billok.ru' };
    let counter = 0;
    async function approve(action: OwnerPasskeyAction, targetId: string) {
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
      authData.writeUInt32BE(++counter, 33);
      const signature = signBytes(
        'sha256',
        Buffer.concat([authData, createHash('sha256').update(clientData).digest()]),
        privateKey,
      );
      const result = await finishOwnerPasskeyActionApproval({
        db: store,
        userId: owner.id,
        sessionHash: actor.sessionHash,
        bindingSecret,
        env,
        response: {
          id: credentialId,
          rawId: credentialId,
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
      servers.push(await listenCryptoWorker(cryptoSocket(role), qa.workers[role]));
    vi.stubEnv('BILLOK_UPSTREAM_CRYPTO_ENABLED', '1');
    vi.stubEnv('BILLOK_UPSTREAM_INBOX_ENABLED', '1');
    vi.stubEnv('BILLOK_CRYPTO_SERVER_FINGERPRINT', srv.fingerprint);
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
      const prepared = await proveKeyRegistration(store, actor, reg.operationId, b64(signature));
      const token = await approve('UPSTREAM_KEY_CHANGE', prepared.targetId);
      await confirmKeyChange(store, actor, prepared.operationId, token);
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
    await applyDiscoverySnapshot(
      store,
      parseDiscoverySnapshot(
        Buffer.from(
          JSON.stringify({
            schemaVersion: 1,
            documentType: 'billok-upstream-discovery',
            checkedAt,
            upstreamSha: 'c'.repeat(40),
            billokSha: qa.build,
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
          }),
        ),
        now,
      ),
    );
    const identity = (key: typeof own, kind: 'sign' | 'decrypt') => ({
      primaryFingerprint: key.fingerprint,
      keyFingerprint: kind === 'sign' ? key.signingFingerprint : key.encryptionFingerprint,
    });
    async function packet(name: string, title: string) {
      const req = await issueUpstreamRequest(store, owner.id, day, qa.build);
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
              recommendation: 'candidate',
              recommendationReasonRu: 'Проверка',
            },
          ],
        }),
      );
      const cipher = await signEncryptEnvelope(
        ownerHome,
        encodeUpstreamEnvelope(bytes, 'analysis'),
        identity(own, 'sign'),
        identity(srv, 'decrypt'),
        'analysis',
      );
      const file = join(qa.incoming, name + '.gpg');
      await writeFile(file, cipher, { mode: 0o600 });
      const id = (await listIncomingPackages(qa.incoming)).find((row) => row.label === name + '.gpg')!.id;
      return { id, file, bytes, cipher, sha: hash(bytes) };
    }
    const p = await packet('first', 'Первичный анализ');
    await expect(prepareAnalysisImport(store, actor, day, p.id, '0'.repeat(64))).rejects.toThrow();
    const preview = await prepareAnalysisImport(store, actor, day, p.id, p.sha);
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
    const token = await approve('UPSTREAM_IMPORT', preview.targetId);
    // Replace the incoming file after preview: immutable stored bytes must win.
    await writeFile(p.file, Buffer.from('changed'));
    const attempts = await Promise.allSettled([
      confirmAnalysisImport(store, actor, preview.operationId, token),
      confirmAnalysisImport(store, actor, preview.operationId, token),
    ]);
    expect(attempts.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(await store.upstreamCryptoExchangeEvent.count({ where: { kind: 'import' } })).toBe(1);
    await writeFile(p.file, p.cipher);
    await expect(prepareAnalysisImport(store, actor, day, p.id, p.sha)).rejects.toMatchObject({
      messageKey: 'upstreamAlreadyImported',
    });
    console.log('FLOW_IMPORT_IMMUTABLE_REPLAY=PASS');
    const cardId = decisionCardId(day, [sha]);
    await updateUpstreamDecision(store, owner.id, {
      cardId,
      expectedRevision: 0,
      expectedAnalysisRevision: 1,
      decision: 'accepted',
      comment: 'Согласовано',
      acknowledgeLinkedTask: false,
    });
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
    const p2 = await packet('second', 'Обновлённый анализ');
    const preview2 = await prepareAnalysisImport(store, actor, day, p2.id, p2.sha);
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
    const result = await confirmDecisionExport(store, actor, output.operationId, exportToken);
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
    });
    await expect(confirmDecisionExport(store, actor, output.operationId, exportToken)).rejects.toThrow();
    console.log('FLOW_VOTE_REIMPORT_EXPORT=PASS');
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
    expect(await store.upstreamCryptoExchangeEvent.count()).toBe(3);
    expect((await store.passkeyCredential.findUniqueOrThrow({ where: { id: credential.id } })).signCount).toBe(
      BigInt(counter),
    );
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

import { fixture, encodeSnapshotV2 } from './qa-upstream-v2-fixture';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { createCryptoWorker } from '../src/server/lib/upstream-crypto-worker';
import { inspectPublicKey } from '../src/server/lib/upstream-key-material';
import { encodeUpstreamEnvelope, decodeUpstreamEnvelope } from '../src/server/lib/upstream-envelope';
import { signEncryptEnvelope, decryptVerifiedEnvelope } from '../src/server/lib/upstream-openpgp';
const gpg = (home: string, args: string[], input?: Uint8Array) =>
  execFileSync(
    '/usr/bin/gpg',
    ['--no-options', '--homedir', home, '--batch', '--no-tty', '--no-auto-key-retrieve', ...args],
    { input, stdio: ['pipe', 'pipe', 'pipe'], timeout: 15000 },
  );
async function main() {
  const root = await mkdtemp(join(tmpdir(), 'billok-worker-qa-'));
  const homes = ['owner', 'server', 'sign', 'decrypt', 'inspect'].map((v) => join(root, v));
  const [owner, server, sign, decrypt, inspect] = homes as [string, string, string, string, string];
  let stage = 'start';
  try {
    for (const home of homes) await mkdir(home, { mode: 0o700 });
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
    stage = 'public-key';
    const ownerArmor = generate(owner, 'BillOK QA owner', false);
    const serverArmor = generate(server, 'BillOK QA server', true);
    const own = await inspectPublicKey(ownerArmor);
    const srv = await inspectPublicKey(serverArmor);
    assert.equal(own.signingFingerprint, own.fingerprint);
    assert.notEqual(srv.signingFingerprint, srv.fingerprint);
    await assert.rejects(
      inspectPublicKey(
        gpg(owner, [
          '--pinentry-mode',
          'loopback',
          '--passphrase',
          '',
          '--armor',
          '--export-secret-keys',
          own.fingerprint,
        ]),
      ),
    );
    stage = 'provision-split-homes';
    for (const [home, fpr] of [
      [sign, srv.signingFingerprint],
      [decrypt, srv.encryptionFingerprint],
    ] as const) {
      const secret = gpg(server, [
        '--pinentry-mode',
        'loopback',
        '--passphrase',
        '',
        '--export-secret-subkeys',
        fpr + '!',
      ]);
      gpg(home, ['--import'], secret);
      secret.fill(0);
      gpg(home, ['--import'], serverArmor);
    }
    const iw = createCryptoWorker('inspect', inspect, '');
    const sw = createCryptoWorker('sign', sign, srv.fingerprint);
    const dw = createCryptoWorker('decrypt', decrypt, srv.fingerprint);
    stage = 'split-key-verification';
    assert.equal((await sw({ action: 'serverPublic' })).type, 'key');
    assert.equal((await dw({ action: 'serverPublic' })).type, 'key');
    await assert.rejects(createCryptoWorker('sign', server, srv.fingerprint)({ action: 'serverPublic' }));
    await assert.rejects(sw({ action: 'inspect', armor: ownerArmor.toString('base64') }));
    stage = 'challenge';
    const nonce = randomBytes(32);
    const challenge = await iw({ action: 'challenge', key: own, nonce: nonce.toString('base64') });
    assert.equal(challenge.type, 'bytes');
    if (challenge.type !== 'bytes') throw Error('challenge');
    assert.deepEqual(gpg(owner, ['--decrypt'], Buffer.from(challenge.data, 'base64')), nonce);
    const plain = join(root, 'challenge.bin');
    await writeFile(plain, nonce, { mode: 0o600 });
    const sig = gpg(owner, [
      '--digest-algo',
      'SHA256',
      '--local-user',
      own.signingFingerprint + '!',
      '--output',
      '-',
      '--detach-sign',
      plain,
    ]);
    assert.deepEqual(
      await iw({ action: 'proof', key: own, nonce: nonce.toString('base64'), signature: sig.toString('base64') }),
      { type: 'proof', verified: true },
    );
    await assert.rejects(
      iw({ action: 'proof', key: own, nonce: randomBytes(32).toString('base64'), signature: sig.toString('base64') }),
    );
    stage = 'roundtrip';
    gpg(owner, ['--import'], serverArmor);
    const identity = (key: typeof own, kind: 'sign' | 'decrypt') => ({
      primaryFingerprint: key.fingerprint,
      keyFingerprint: kind === 'sign' ? key.signingFingerprint : key.encryptionFingerprint,
    });
    const analysis = Buffer.from('{"schemaVersion":1,"documentType":"billok-upstream-analysis","note":"Проверка"}\n');
    const cipher = await signEncryptEnvelope(
      owner,
      encodeUpstreamEnvelope(analysis, 'analysis'),
      identity(own, 'sign'),
      identity(srv, 'decrypt'),
      'analysis',
    );
    const read = await dw({
      action: 'decrypt',
      key: own,
      serverFingerprint: srv.fingerprint,
      container: cipher.toString('base64'),
    });
    assert.equal(read.type, 'bytes');
    if (read.type !== 'bytes') throw Error('decrypt');
    assert.deepEqual(Buffer.from(read.data, 'base64'), analysis);
    stage = 'roundtrip-v2';
    // Disposable keyrings only. Deliberately test byte transport, not approval of a decision.
    for (const direction of ['analysis', 'decision_review'] as const) {
      const payload = Buffer.from(
        JSON.stringify({
          schemaVersion: 2,
          documentType: direction === 'analysis' ? 'billok-upstream-analysis' : 'billok-upstream-decision-review',
          items: [],
        }),
      );
      const encrypted = await signEncryptEnvelope(
        owner,
        encodeUpstreamEnvelope(payload, direction, 2),
        identity(own, 'sign'),
        identity(srv, 'decrypt'),
        direction,
        2,
      );
      const request = {
        action: 'decrypt',
        key: own,
        serverFingerprint: srv.fingerprint,
        container: encrypted.toString('base64'),
      };
      const verified = await dw({ ...request, format: { schemaVersion: 2, direction } });
      assert.equal(verified.type, 'bytes');
      if (verified.type !== 'bytes') throw Error('v2');
      assert.deepEqual(Buffer.from(verified.data, 'base64'), payload);
      await assert.rejects(dw(request));
      await assert.rejects(
        dw({
          ...request,
          format: { schemaVersion: 2, direction: direction === 'analysis' ? 'decision_review' : 'analysis' },
        }),
      );
      await assert.rejects(sw({ ...request, format: { schemaVersion: 2, direction } }));
    }
    await assert.rejects(
      dw({
        action: 'decrypt',
        key: own,
        serverFingerprint: srv.fingerprint,
        container: cipher.toString('base64'),
        format: { schemaVersion: 2, direction: 'analysis' },
      }),
    );
    console.log('V2_EXPLICIT_DIRECTION_AND_VERSION=PASS');
    stage = 'roundtrip-sign-v2';
    const snapshotV2 = fixture();
    const payloadV2 = encodeSnapshotV2(snapshotV2);
    const v2Envelope = encodeUpstreamEnvelope(payloadV2, 'decisions', 2);
    const signRequest = {
      action: 'sign',
      key: own,
      serverFingerprint: srv.fingerprint,
      envelope: v2Envelope.toString('base64'),
    };
    const format = { schemaVersion: 2, direction: 'decisions' } as const;
    const signedV2 = await sw({ ...signRequest, format });
    if (signedV2.type !== 'bytes') throw Error('v2 sign');
    assert.deepEqual(
      (
        await decryptVerifiedEnvelope(
          owner,
          Buffer.from(signedV2.data, 'base64'),
          identity(srv, 'sign'),
          identity(own, 'decrypt'),
          'decisions',
          2,
        )
      ).payload,
      payloadV2,
    );
    await assert.rejects(sw(signRequest));
    await assert.rejects(dw({ ...signRequest, format }));
    for (const delta of [
      { implementationState: 'not_started' },
      { linkedTask: 'TASK-BILLOK-999' },
      { adoptedSha: null },
      { links: [] },
    ]) {
      const wrong = encodeSnapshotV2({ ...snapshotV2, items: [{ ...snapshotV2.items[0], ...delta }] });
      await assert.rejects(
        sw({ ...signRequest, format, envelope: encodeUpstreamEnvelope(wrong, 'decisions', 2).toString('base64') }),
        /EXPORT_V2_PROJECTION/u,
      );
    }
    console.log('V2_SIGN_ROUNDTRIP_AND_FALSE_PROJECTION_REJECTION=PASS');
    stage = 'compression-bounds';
    const signedCompressed = (payload: Uint8Array, algorithm: string) =>
      gpg(
        owner,
        [
          '--rfc4880',
          '--force-mdc',
          '--trust-model',
          'always',
          '--local-user',
          own.signingFingerprint + '!',
          '--recipient',
          srv.encryptionFingerprint + '!',
          '--cipher-algo',
          'AES256',
          '--digest-algo',
          'SHA512',
          '--compress-algo',
          algorithm,
          '--compress-level',
          '6',
          '--output',
          '-',
          '--sign',
          '--encrypt',
        ],
        payload,
      );
    for (const algorithm of ['ZIP', 'ZLIB', 'BZIP2']) {
      const compressed = signedCompressed(encodeUpstreamEnvelope(analysis, 'analysis'), algorithm);
      const result = await dw({
        action: 'decrypt',
        key: own,
        serverFingerprint: srv.fingerprint,
        container: compressed.toString('base64'),
      });
      assert.equal(result.type, 'bytes');
      if (result.type !== 'bytes') throw Error('compressed');
      assert.deepEqual(Buffer.from(result.data, 'base64'), analysis);
    }
    // Ordinary 3 MiB QA document exceeds only the analysis envelope limit.
    // The test checks the GnuPG output cap, not a large-resource load test.
    const beyondLimit = Buffer.from(
      '{"schemaVersion":1,"documentType":"billok-upstream-analysis","note":"' + 'A'.repeat(3 * 1024 * 1024) + '"}\n',
    );
    const tooLarge = signedCompressed(beyondLimit, 'ZLIB');
    await assert.rejects(
      decryptVerifiedEnvelope(decrypt, tooLarge, identity(own, 'sign'), identity(srv, 'decrypt'), 'analysis'),
      /OPENPGP_FAILED/u,
    );
    // A mathematically correct signature must not approve a wrong embedded
    // checksum or an unknown envelope version.
    const envelopeText = encodeUpstreamEnvelope(analysis, 'analysis').toString('utf8');
    const wrongHash = Buffer.from(
      envelopeText.replace(/"sha256":"[a-f0-9]{64}"/u, '"sha256":"' + '0'.repeat(64) + '"'),
    );
    const wrongVersion = Buffer.from(envelopeText.replace('"schemaVersion":1', '"schemaVersion":2'));
    const duplicate = Buffer.from(envelopeText.replace('"schemaVersion":1', '"schemaVersion":1,"schemaVersion":1'));
    for (const [invalid, reason] of [
      [wrongHash, /ENVELOPE_HASH/u],
      [wrongVersion, /ENVELOPE_FORMAT/u],
      [duplicate, /ENVELOPE_FORMAT/u],
    ] as const) {
      const signed = signedCompressed(invalid, 'none');
      await assert.rejects(
        decryptVerifiedEnvelope(decrypt, signed, identity(own, 'sign'), identity(srv, 'decrypt'), 'analysis'),
        reason,
      );
    }
    const afterLimit = await dw({
      action: 'decrypt',
      key: own,
      serverFingerprint: srv.fingerprint,
      container: cipher.toString('base64'),
    });
    assert.equal(afterLimit.type, 'bytes');
    console.log(
      'COMPRESSED_OPENPGP_BOUNDS=PASS ZIP/ZLIB/BZIP2 and oversized output rejection, subsequent normal request succeeds',
    );

    stage = 'negative-containers';
    const common = [
      '--trust-model',
      'always',
      '--recipient',
      srv.encryptionFingerprint + '!',
      '--cipher-algo',
      'AES256',
      '--compress-algo',
      'none',
      '--output',
      '-',
    ];
    const validEnvelope = encodeUpstreamEnvelope(analysis, 'analysis');
    const unsigned = gpg(owner, [...common, '--encrypt'], validEnvelope);
    await assert.rejects(
      decryptVerifiedEnvelope(decrypt, unsigned, identity(own, 'sign'), identity(srv, 'decrypt'), 'analysis'),
    );
    const multiple = gpg(
      owner,
      [
        ...common,
        '--recipient',
        own.encryptionFingerprint + '!',
        '--local-user',
        own.signingFingerprint + '!',
        '--digest-algo',
        'SHA256',
        '--sign',
        '--encrypt',
      ],
      validEnvelope,
    );
    await assert.rejects(
      decryptVerifiedEnvelope(decrypt, multiple, identity(own, 'sign'), identity(srv, 'decrypt'), 'analysis'),
    );
    const differentCipher = gpg(
      owner,
      [
        '--trust-model',
        'always',
        '--recipient',
        srv.encryptionFingerprint + '!',
        '--local-user',
        own.signingFingerprint + '!',
        '--cipher-algo',
        'AES128',
        '--digest-algo',
        'SHA256',
        '--compress-algo',
        'none',
        '--output',
        '-',
        '--sign',
        '--encrypt',
      ],
      validEnvelope,
    );
    await assert.rejects(
      decryptVerifiedEnvelope(decrypt, differentCipher, identity(own, 'sign'), identity(srv, 'decrypt'), 'analysis'),
    );
    console.log('SIGNED_INVALID_ENVELOPE_AND_CONTAINER=PASS');
    const mdc = gpg(
      owner,
      [
        '--rfc4880',
        '--force-mdc',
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
        '--output',
        '-',
        '--sign',
        '--encrypt',
      ],
      encodeUpstreamEnvelope(analysis, 'analysis'),
    );
    const mdcRead = await dw({
      action: 'decrypt',
      key: own,
      serverFingerprint: srv.fingerprint,
      container: mdc.toString('base64'),
    });
    assert.equal(mdcRead.type, 'bytes');
    if (mdcRead.type !== 'bytes') throw Error('mdc');
    assert.deepEqual(Buffer.from(mdcRead.data, 'base64'), analysis);

    const decisions = Buffer.from(
      JSON.stringify(
        {
          schemaVersion: 1,
          documentType: 'billok-upstream-decisions',
          releaseId: 'initial',
          startDate: '-',
          endDate: '-',
          exportedAt: new Date().toISOString(),
          items: [],
          awaitingAnalysis: [],
        },
        null,
        2,
      ) + '\n',
    );
    const invalid = Buffer.from(
      JSON.stringify({ ...JSON.parse(decisions.toString()), arbitrary: 'Недопустимое поле' }, null, 2) + '\n',
    );
    await assert.rejects(
      sw({
        action: 'sign',
        key: own,
        serverFingerprint: srv.fingerprint,
        envelope: encodeUpstreamEnvelope(invalid, 'decisions').toString('base64'),
      }),
    );

    const written = await sw({
      action: 'sign',
      key: own,
      serverFingerprint: srv.fingerprint,
      envelope: encodeUpstreamEnvelope(decisions, 'decisions').toString('base64'),
    });
    assert.equal(written.type, 'bytes');
    if (written.type !== 'bytes') throw Error('sign');
    assert.deepEqual(
      (
        await decryptVerifiedEnvelope(
          owner,
          Buffer.from(written.data, 'base64'),
          identity(srv, 'sign'),
          identity(own, 'decrypt'),
          'decisions',
        )
      ).payload,
      decisions,
    );
    assert.deepEqual(
      decodeUpstreamEnvelope(encodeUpstreamEnvelope(analysis, 'analysis'), 'analysis').payload,
      analysis,
    );
    stage = 'revocation';
    const rev = await readFile(join(owner, 'openpgp-revocs.d', own.fingerprint.toUpperCase() + '.rev'));
    const revoked = await iw({ action: 'revocation', key: own, armor: rev.toString('base64') });
    assert.equal(revoked.type, 'key');
    if (revoked.type !== 'key') throw Error('revoke');
    assert.equal(revoked.key.revoked, true);
    const revokedPublic = await iw({
      action: 'revocation',
      key: own,
      armor: Buffer.from(revoked.key.publicArmor).toString('base64'),
    });
    assert.equal(revokedPublic.type, 'key');
    if (revokedPublic.type !== 'key') throw Error('revoked public');
    assert.deepEqual(revokedPublic.key, revoked.key);

    await assert.rejects(
      dw({
        action: 'decrypt',
        key: revoked.key,
        serverFingerprint: srv.fingerprint,
        container: cipher.toString('base64'),
      }),
    );
    await assert.rejects(
      iw({
        action: 'revocation',
        key: own,
        armor: (await readFile(join(server, 'openpgp-revocs.d', srv.fingerprint.toUpperCase() + '.rev'))).toString(
          'base64',
        ),
      }),
    );
    console.log(
      'WORKER_QA=PASS: public-only inspection, split secret subkeys, possession proof, signed encrypted roundtrip, revocation and role denial',
    );
  } catch (error) {
    console.error('WORKER_QA=FAIL stage=' + stage, error instanceof Error ? error.message.slice(0, 200) : 'unknown');
    process.exitCode = 1;
  } finally {
    for (const home of homes)
      try {
        execFileSync('/usr/bin/gpgconf', ['--homedir', home, '--kill', 'all'], { stdio: 'ignore', timeout: 5000 });
      } catch {}
    await rm(root, { recursive: true, force: true });
  }
}
void main();

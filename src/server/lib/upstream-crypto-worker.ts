import {
  decodeCanonicalBase64,
  encryptKeyChallenge,
  importPublicArmor,
  inspectPublicKey,
  inspectRevocation,
  readPublicKey,
  verifyKeyChallenge,
  keyGpg,
  type PublicKeyInfo,
} from './upstream-key-material';
import { decryptVerifiedEnvelope, signEncryptEnvelope } from './upstream-openpgp';
import { decodeUpstreamEnvelope } from './upstream-envelope';
import { validateDecisionSnapshot } from './upstream-export-contract';
import { validateDecisionSnapshotV2 } from './upstream-v2-export-contract';
import {
  CRYPTO_KEY_MAX,
  CRYPTO_PAYLOAD_MAX,
  roleAllows,
  workerRequestSchema,
  type CryptoRole,
  type WorkerResponse,
} from './upstream-crypto-protocol';

function sameKey(a: PublicKeyInfo, b: PublicKeyInfo) {
  return (
    a.fingerprint === b.fingerprint &&
    a.signingFingerprint === b.signingFingerprint &&
    a.encryptionFingerprint === b.encryptionFingerprint &&
    a.expiresAt === b.expiresAt &&
    !a.revoked &&
    !b.revoked
  );
}
function requireWorker(value: unknown): asserts value {
  if (!value) throw new Error('CRYPTO_WORKER');
}
const signer = (key: PublicKeyInfo) => ({
  primaryFingerprint: key.fingerprint,
  keyFingerprint: key.signingFingerprint,
});
const recipient = (key: PublicKeyInfo) => ({
  primaryFingerprint: key.fingerprint,
  keyFingerprint: key.encryptionFingerprint,
});

// A worker is created with operator-supplied fixed configuration, never
// from an HTTP request. Signing and decryption use distinct service users
// and private homes; the inspector holds no private keys.
export function createCryptoWorker(role: CryptoRole, home: string, serverFingerprint: string) {
  async function serverKey() {
    requireWorker(role !== 'inspect' && /^[a-f0-9]{40}$/u.test(serverFingerprint));
    const key = await readPublicKey(home, serverFingerprint);
    requireWorker(key.signingFingerprint !== key.fingerprint && key.signingFingerprint !== key.encryptionFingerprint);
    // Verify that the dedicated home contains only the intended private
    // subkey (GnuPG colon field 15: '+' available, '#' unavailable).
    const listing = (
      await keyGpg(home, ['--with-colons', '--with-fingerprint', '--with-subkey-fingerprint', '--list-secret-keys'])
    ).toString();
    const available: string[] = [];
    let present = false;
    for (const line of listing.split('\n')) {
      const row = line.split(':');
      if (row[0] === 'sec' || row[0] === 'ssb') {
        requireWorker(row[14] === '+' || row[14] === '#');
        present = row[14] === '+';
      } else if (row[0] === 'fpr' && present) {
        available.push((row[9] ?? '').toLowerCase());
        present = false;
      }
    }
    const expected = role === 'sign' ? key.signingFingerprint : key.encryptionFingerprint;
    requireWorker(available.length === 1 && available[0] === expected);
    return key;
  }
  return async (input: unknown): Promise<WorkerResponse> => {
    const req = workerRequestSchema.parse(input);
    requireWorker(roleAllows(role, req.action));
    switch (req.action) {
      case 'inspect':
        return { type: 'key', key: await inspectPublicKey(decodeCanonicalBase64(req.armor, CRYPTO_KEY_MAX)) };
      case 'revocation':
        return { type: 'key', key: await inspectRevocation(req.key, decodeCanonicalBase64(req.armor, CRYPTO_KEY_MAX)) };
      case 'challenge':
        return {
          type: 'bytes',
          data: (await encryptKeyChallenge(req.key, decodeCanonicalBase64(req.nonce, 32))).toString('base64'),
        };
      case 'proof':
        await verifyKeyChallenge(
          req.key,
          decodeCanonicalBase64(req.nonce, 32),
          decodeCanonicalBase64(req.signature, CRYPTO_KEY_MAX),
        );
        return { type: 'proof', verified: true };
      case 'serverPublic':
        return { type: 'key', key: await serverKey() };
      case 'decrypt':
      case 'sign': {
        const server = await serverKey();
        requireWorker(server.fingerprint === req.serverFingerprint && server.fingerprint !== req.key.fingerprint);
        const checked = await inspectPublicKey(Buffer.from(req.key.publicArmor));
        requireWorker(sameKey(checked, req.key));
        await importPublicArmor(home, Buffer.from(checked.publicArmor));
        // Revocation in a worker keyring is monotonic. A stale public
        // certificate cannot resurrect a key that has been revoked there.
        const current = await readPublicKey(home, checked.fingerprint);
        requireWorker(sameKey(current, checked));
        if (req.action === 'decrypt') {
          const result = await decryptVerifiedEnvelope(
            home,
            decodeCanonicalBase64(req.container, CRYPTO_PAYLOAD_MAX),
            signer(current),
            recipient(server),
            req.format?.direction ?? 'analysis',
            req.format?.schemaVersion ?? 1,
          );
          return { type: 'bytes', data: result.payload.toString('base64') };
        }
        const envelope = decodeCanonicalBase64(req.envelope, CRYPTO_PAYLOAD_MAX);
        const version = req.format?.schemaVersion ?? 1;
        const payload = decodeUpstreamEnvelope(envelope, 'decisions', version).payload;
        if (version === 2) validateDecisionSnapshotV2(payload);
        else validateDecisionSnapshot(payload);
        const bytes = await signEncryptEnvelope(
          home,
          envelope,
          signer(server),
          recipient(current),
          'decisions',
          version,
        );
        return { type: 'bytes', data: bytes.toString('base64') };
      }
    }
  };
}

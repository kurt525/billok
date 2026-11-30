import { cryptoProcessEnv } from './upstream-crypto-process';
import { createHash, randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { normalizeRevocationArmor } from './upstream-revocation';
import { validKleopatraNotation } from './upstream-openpgp';

const exec = promisify(execFile);
export const MAX_PUBLIC_KEY_BYTES = 64 * 1024;
const FPR = /^[a-f0-9]{40}$/u;
export type PublicKeyInfo = {
  fingerprint: string;
  signingFingerprint: string;
  encryptionFingerprint: string;
  expiresAt: string | null;
  publicArmor: string;
  revoked: boolean;
};
export function sha256(bytes: Uint8Array | string) {
  return createHash('sha256').update(bytes).digest('hex');
}
function requireKey(value: unknown): asserts value {
  if (!value) throw new Error('OPENPGP_KEY');
}
export function decodeCanonicalBase64(value: string, limit: number) {
  requireKey(value.length > 0 && value.length <= Math.ceil(limit / 3) * 4 && /^[A-Za-z0-9+/]+={0,2}$/u.test(value));
  const result = Buffer.from(value, 'base64');
  requireKey(result.length <= limit && result.toString('base64') === value);
  return result;
}

// Inspect packet tags before import, including all lengths. A secret key must
// never enter even a scratch public-only keyring. No compressed or nested
// packets, unknown tags, partial/indeterminate lengths or trailing data.
function readPublicPackets(bytes: Uint8Array, revocation = false) {
  requireKey(bytes.length > 0 && bytes.length <= MAX_PUBLIC_KEY_BYTES);
  let at = 0;
  let primary = 0;
  let count = 0;
  const packets: { tag: number; bytes: Buffer }[] = [];
  const read = () => {
    requireKey(at < bytes.length);
    return bytes[at++]!;
  };
  while (at < bytes.length) {
    const start = at;
    const header = read();
    requireKey(header & 128 && ++count <= 512);
    const modern = (header & 64) !== 0;
    const tag = modern ? header & 63 : (header >> 2) & 15;
    let size = 0;
    if (modern) {
      const first = read();
      if (first < 192) size = first;
      else if (first < 224) size = (first - 192) * 256 + read() + 192;
      else {
        requireKey(first === 255);
        size = read() * 16777216 + read() * 65536 + read() * 256 + read();
      }
    } else {
      const mode = header & 3;
      requireKey(mode !== 3);
      for (let i = 0; i < 2 ** mode; i++) size = size * 256 + read();
    }
    requireKey(size > 0 && size <= bytes.length - at && [2, 6, 13, 14].includes(tag));
    if (tag === 6) {
      requireKey(count === 1 && bytes[at] === 4);
      primary++;
    } else if (tag === 14) requireKey(primary === 1 && bytes[at] === 4);
    else if (tag === 13) requireKey(primary === 1);
    else if (!primary) requireKey(revocation && count === 1 && bytes[at] === 4 && bytes[at + 1] === 0x20);
    at += size;
    packets.push({ tag, bytes: Buffer.from(bytes.subarray(start, at)) });
  }
  requireKey(primary === 1 || (revocation && primary === 0 && count === 1));
  return packets;
}
export function checkPublicPackets(bytes: Uint8Array, revocation = false) {
  readPublicPackets(bytes, revocation);
}

// GnuPG exports a selected secret subkey first in some keyrings. The
// transfer certificate does not change when complete subkey+binding
// signature groups are permuted. Keep the primary/UID prefix and every
// packet verbatim, sort only complete subkey groups, and re-armor.
// Any change to a binding signature, revocation, preference, UID or
// packet remains detectable by the application's exact certificate hash.
export function canonicalPublicArmor(bytes: Uint8Array) {
  const prefix: Buffer[] = [];
  const groups: Buffer[][] = [];
  for (const packet of readPublicPackets(bytes)) {
    if (packet.tag === 14) groups.push([packet.bytes]);
    else if (groups.length) {
      requireKey(packet.tag === 2);
      groups[groups.length - 1]!.push(packet.bytes);
    } else prefix.push(packet.bytes);
  }
  requireKey(groups.every((group) => group.length > 1));
  const canonical = Buffer.concat([...prefix, ...groups.map((group) => Buffer.concat(group)).sort(Buffer.compare)]);
  // OpenPGP ASCII armor CRC-24 (transport checksum, not a trust check).
  let crc = 0xb704ce;
  for (const byte of canonical) {
    crc ^= byte << 16;
    for (let i = 0; i < 8; i++) {
      crc <<= 1;
      if (crc & 0x1000000) crc ^= 0x1864cfb;
    }
  }
  const checksum = Buffer.from([(crc >> 16) & 255, (crc >> 8) & 255, crc & 255]).toString('base64');
  const body = canonical
    .toString('base64')
    .match(/.{1,64}/gu)
    ?.join('\n');
  requireKey(body);
  const armor =
    '-----BEGIN PGP PUBLIC KEY BLOCK-----\n\n' + body + '\n=' + checksum + '\n-----END PGP PUBLIC KEY BLOCK-----\n';
  requireKey(Buffer.byteLength(armor) <= MAX_PUBLIC_KEY_BYTES);
  return armor;
}

// This helper belongs to the standalone crypto worker, not a web request
// process. Fixed executable/arguments; never pass user paths or shell text.
export async function keyGpg(home: string, args: string[]) {
  const result = await exec(
    '/usr/bin/gpg',
    [
      '--no-options',
      '--homedir',
      home,
      '--batch',
      '--no-tty',
      '--no-auto-key-retrieve',
      '--auto-key-locate',
      'local',
      '--no-auto-key-import',
      ...args,
    ],
    {
      encoding: 'buffer',
      timeout: 15000,
      maxBuffer: 256 * 1024,
      env: cryptoProcessEnv(),
    },
  );
  // execFile does not accept stdin data. All callers requiring input use
  // a fixed private file in the scratch keyring, never a request path.
  return result.stdout;
}
export async function withPublicScratch<T>(fn: (home: string) => Promise<T>) {
  const home = await mkdtemp(join(tmpdir(), 'billok-public-key-'));
  try {
    return await fn(home);
  } finally {
    await exec('/usr/bin/gpgconf', ['--homedir', home, '--kill', 'all'], {
      timeout: 5000,
      env: cryptoProcessEnv(),
    }).catch(() => undefined);
    await rm(home, { recursive: true, force: true });
  }
}
async function publicBytes(home: string, input: Uint8Array, revocation: boolean) {
  requireKey(input.length <= MAX_PUBLIC_KEY_BYTES && input.length > 0);
  const bytes = revocation ? normalizeRevocationArmor(input) : Buffer.from(input);
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  requireKey(
    /^-----BEGIN PGP PUBLIC KEY BLOCK-----\r?\n/u.test(text) &&
      /-----END PGP PUBLIC KEY BLOCK-----[ \t\r\n]*$/u.test(text) &&
      text.match(/-----BEGIN PGP /gu)?.length === 1 &&
      text.match(/-----END PGP /gu)?.length === 1,
  );
  const path = join(home, 'material.asc');
  await writeFile(path, bytes, { mode: 0o600 });
  const binary = await keyGpg(home, ['--output', '-', '--dearmor', path]);
  checkPublicPackets(binary, revocation);
  return path;
}
export async function importPublicArmor(home: string, input: Uint8Array, revocation = false) {
  const path = await publicBytes(home, input, revocation);
  try {
    await keyGpg(home, ['--import-options', 'import-minimal', '--import', path]);
  } finally {
    await rm(path, { force: true });
  }
}
type KeyRow = {
  type: string;
  validity: string;
  algorithm: string;
  curve: string;
  capabilities: string;
  expires: number;
  fingerprint: string;
};
export function parsePublicListing(
  text: string,
  expected?: string,
  allowRevoked = false,
  now = Date.now(),
): Omit<PublicKeyInfo, 'publicArmor'> {
  const keys: KeyRow[] = [];
  let current: KeyRow | undefined;
  for (const line of text.split('\n')) {
    const row = line.split(':');
    if (row[0] === 'pub' || row[0] === 'sub') {
      current = {
        type: row[0],
        validity: row[1] ?? '',
        algorithm: row[3] ?? '',
        curve: row[16] ?? '',
        capabilities: row[11] ?? '',
        expires: Number(row[6] || 0),
        fingerprint: '',
      };
      keys.push(current);
    } else if (row[0] === 'fpr' && current && !current.fingerprint) current.fingerprint = (row[9] ?? '').toLowerCase();
  }
  requireKey(
    keys.length >= 2 &&
      keys.length <= 8 &&
      keys[0]?.type === 'pub' &&
      keys.filter((k) => k.type === 'pub').length === 1,
  );
  const primary = keys[0]!;
  requireKey(
    primary.algorithm === '22' &&
      primary.curve === 'ed25519' &&
      FPR.test(primary.fingerprint) &&
      (!expected || expected === primary.fingerprint),
  );
  const revoked = primary.validity === 'r';
  requireKey(!revoked || allowRevoked);
  // A revoked listing may no longer advertise usable capabilities. Preserve
  // the registered fingerprints from the trusted previous record instead.
  if (revoked)
    return {
      fingerprint: primary.fingerprint,
      signingFingerprint: primary.fingerprint,
      encryptionFingerprint: primary.fingerprint,
      expiresAt: null,
      revoked: true,
    };
  const valid = (k: KeyRow) =>
    !['r', 'e', 'd', 'i'].includes(k.validity) &&
    !k.capabilities.includes('D') &&
    FPR.test(k.fingerprint) &&
    Number.isSafeInteger(k.expires) &&
    k.expires >= 0 &&
    (!k.expires || k.expires * 1000 > now);
  requireKey(valid(primary) && primary.capabilities.includes('c'));
  const sign = keys.filter(
    (k) => k.capabilities.includes('s') && valid(k) && k.algorithm === '22' && k.curve === 'ed25519',
  );
  const enc = keys.filter(
    (k) =>
      k.capabilities.includes('e') && valid(k) && k.type === 'sub' && k.algorithm === '18' && k.curve === 'cv25519',
  );
  // Prefer one dedicated signing subkey; Kleopatra's primary [SC] is valid
  // when there is no separate signing subkey.
  const subSign = sign.filter((k) => k.type === 'sub');
  requireKey(enc.length === 1 && (subSign.length === 1 || (!subSign.length && sign.length === 1)));
  const chosen = subSign[0] ?? sign[0]!;
  const expiry = [primary.expires, chosen.expires, enc[0]!.expires].filter(Boolean);
  return {
    fingerprint: primary.fingerprint,
    signingFingerprint: chosen.fingerprint,
    encryptionFingerprint: enc[0]!.fingerprint,
    expiresAt: expiry.length ? new Date(Math.min(...expiry) * 1000).toISOString() : null,
    revoked: false,
  };
}
export async function readPublicKey(home: string, fingerprint?: string, allowRevoked = false): Promise<PublicKeyInfo> {
  if (fingerprint) requireKey(FPR.test(fingerprint));
  const info = parsePublicListing(
    (
      await keyGpg(home, [
        '--with-colons',
        '--with-fingerprint',
        '--with-subkey-fingerprint',
        '--list-keys',
        ...(fingerprint ? [fingerprint] : []),
      ])
    ).toString('utf8'),
    fingerprint,
    allowRevoked,
  );
  const armor = canonicalPublicArmor(
    await keyGpg(home, ['--export-options', 'export-minimal', '--export', info.fingerprint]),
  );
  requireKey(
    armor.startsWith('-----BEGIN PGP PUBLIC KEY BLOCK-----') && Buffer.byteLength(armor) <= MAX_PUBLIC_KEY_BYTES,
  );
  return { ...info, publicArmor: armor };
}
export async function inspectPublicKey(input: Uint8Array) {
  return withPublicScratch(async (home) => {
    await importPublicArmor(home, input);
    return readPublicKey(home);
  });
}
export async function inspectRevocation(previous: PublicKeyInfo, update: Uint8Array) {
  return withPublicScratch(async (home) => {
    await importPublicArmor(home, Buffer.from(previous.publicArmor));
    const before = (
      await keyGpg(home, [
        '--with-colons',
        '--with-fingerprint',
        '--with-subkey-fingerprint',
        '--list-keys',
        previous.fingerprint,
      ])
    )
      .toString()
      .split('\n');
    const fingerprints = before.filter((l) => l.startsWith('fpr:')).map((l) => l.split(':')[9]?.toLowerCase());
    requireKey(
      fingerprints[0] === previous.fingerprint &&
        fingerprints.includes(previous.signingFingerprint) &&
        fingerprints.includes(previous.encryptionFingerprint),
    );
    await importPublicArmor(home, update, true);
    const after = await readPublicKey(home, previous.fingerprint, true);
    requireKey(after.revoked);
    // Ensure an unrelated extra primary key cannot be smuggled in.
    const all = (await keyGpg(home, ['--with-colons', '--list-keys']))
      .toString()
      .split('\n')
      .filter((l) => l.startsWith('pub:'));
    requireKey(all.length === 1);
    return {
      ...after,
      signingFingerprint: previous.signingFingerprint,
      encryptionFingerprint: previous.encryptionFingerprint,
      expiresAt: previous.expiresAt,
    };
  });
}
export async function encryptKeyChallenge(key: PublicKeyInfo, nonce: Uint8Array) {
  requireKey(nonce.length === 32);
  return withPublicScratch(async (home) => {
    await importPublicArmor(home, Buffer.from(key.publicArmor));
    const verified = await readPublicKey(home, key.fingerprint);
    requireKey(verified.encryptionFingerprint === key.encryptionFingerprint);
    const path = join(home, 'challenge.bin');
    await writeFile(path, nonce, { mode: 0o600 });
    return keyGpg(home, [
      '--trust-model',
      'always',
      '--recipient',
      key.encryptionFingerprint + '!',
      '--cipher-algo',
      'AES256',
      '--compress-algo',
      'none',
      '--output',
      '-',
      '--encrypt',
      path,
    ]);
  });
}
export async function verifyKeyChallenge(key: PublicKeyInfo, nonce: Uint8Array, signature: Uint8Array) {
  requireKey(nonce.length === 32 && signature.length > 0 && signature.length <= MAX_PUBLIC_KEY_BYTES);
  return withPublicScratch(async (home) => {
    await importPublicArmor(home, Buffer.from(key.publicArmor));
    const verified = await readPublicKey(home, key.fingerprint);
    requireKey(verified.signingFingerprint === key.signingFingerprint);
    const payload = join(home, 'challenge.bin'),
      sig = join(home, 'challenge.sig');
    await writeFile(payload, nonce, { mode: 0o600 });
    await writeFile(sig, signature, { mode: 0o600 });
    const result = await keyGpg(home, ['--status-fd', '1', '--verify', sig, payload]);
    const rows = result
      .toString('utf8')
      .trimEnd()
      .split('\n')
      .map((l) => {
        requireKey(l.startsWith('[GNUPG:] '));
        return l.slice(9).split(' ');
      });
    const valid = rows.filter((r) => r[0] === 'VALIDSIG');
    const allowed = new Set([
      'NEWSIG',
      'KEY_CONSIDERED',
      'SIG_ID',
      'GOODSIG',
      'NOTATION_NAME',
      'NOTATION_FLAGS',
      'NOTATION_DATA',
      'VALIDSIG',
      'TRUST_UNDEFINED',
      'TRUST_NEVER',
      'TRUST_MARGINAL',
      'TRUST_FULLY',
      'TRUST_ULTIMATE',
    ]);
    requireKey(
      rows.every((r) => allowed.has(r[0]!)) &&
        validKleopatraNotation(rows) &&
        valid.length === 1 &&
        rows.filter((r) => r[0] === 'GOODSIG').length === 1 &&
        valid[0]![1]?.toLowerCase() === key.signingFingerprint &&
        valid[0]![10]?.toLowerCase() === key.fingerprint &&
        valid[0]![5] === '4' &&
        valid[0]![7] === '22' &&
        ['8', '10'].includes(valid[0]![8]!) &&
        valid[0]![9] === '00',
    );
    return true;
  });
}
export const newKeyChallenge = () => randomBytes(32);

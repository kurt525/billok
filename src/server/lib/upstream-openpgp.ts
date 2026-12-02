import { cryptoProcessEnv } from './upstream-crypto-process';
import { spawn } from 'node:child_process';
import { isAbsolute } from 'node:path';
import {
  ANALYSIS_ENVELOPE_MAX_BYTES,
  EXPORT_MAX_BYTES,
  decodeUpstreamEnvelope,
  type Direction,
  type EnvelopeVersion,
} from './upstream-envelope';

export type OpenPgpIdentity = Readonly<{ primaryFingerprint: string; keyFingerprint: string }>;
const FPR = /^[a-f0-9]{40}$/u;
const MAX_INPUT = 24 * 1024 * 1024;
const MAX_STATUS = 128 * 1024;
const MAX_OUTPUT = 24 * 1024 * 1024;
function requireProfile(ok: unknown): asserts ok {
  if (!ok) throw new Error('OPENPGP_PROFILE');
}
function checkIdentity(identity: OpenPgpIdentity) {
  requireProfile(FPR.test(identity.primaryFingerprint) && FPR.test(identity.keyFingerprint));
}

// Inspect outer packet framing only, not cryptographic contents. GnuPG remains
// responsible for cryptography. Accept exactly one v3 ECDH recipient and one
// integrity-protected encrypted data packet. Bound partial lengths without
// allocating data or trusting packet names.
export function checkOpenPgpContainer(bytes: Uint8Array, recipient: OpenPgpIdentity) {
  checkIdentity(recipient);
  requireProfile(bytes.length > 0 && bytes.length <= MAX_INPUT);
  let at = 0;
  let tags = 0;
  const read = () => {
    requireProfile(at < bytes.length);
    return bytes[at++]!;
  };
  function length(first: number): { n: number; partial: boolean } {
    if (first < 192) return { n: first, partial: false };
    if (first < 224) return { n: (first - 192) * 256 + read() + 192, partial: false };
    if (first < 255) return { n: 2 ** (first & 31), partial: true };
    return { n: read() * 16777216 + read() * 65536 + read() * 256 + read(), partial: false };
  }
  while (at < bytes.length) {
    const header = read();
    requireProfile((header & 128) !== 0 && ++tags <= 2);
    const modern = (header & 64) !== 0;
    const tag = modern ? header & 63 : (header >> 2) & 15;
    let len;
    if (modern) len = length(read());
    else {
      const mode = header & 3;
      requireProfile(mode !== 3);
      let n = 0;
      for (let i = 0; i < 2 ** mode; i++) n = n * 256 + read();
      len = { n, partial: false };
    }
    const start = at;
    requireProfile(len.n > 0 && len.n <= bytes.length - at);
    if (tags === 1) {
      requireProfile(
        tag === 1 &&
          !len.partial &&
          len.n >= 10 &&
          bytes[start] === 3 &&
          bytes[start + 9] === 18 &&
          Buffer.from(bytes.subarray(start + 1, start + 9)).toString('hex') === recipient.keyFingerprint.slice(-16),
      );
    } else {
      requireProfile(tag === 18 || tag === 20);
      // v1 SEIPD (MDC) or GnuPG v1 AEAD OCB with AES-256. Reject
      // unauthenticated tag 9 and all untested packet versions.
      requireProfile(bytes[start] === 1);
      if (tag === 20) requireProfile(len.n >= 4 && bytes[start + 1] === 9 && bytes[start + 2] === 2);
    }
    at += len.n;
    while (len.partial) {
      len = length(read());
      requireProfile(len.n <= bytes.length - at);
      at += len.n;
    }
  }
  requireProfile(tags === 2 && at === bytes.length);
}

// Gpg4win/Kleopatra emits a noncritical, human-readable "manu"
// signature notation. Accept only the observed bounded metadata triplet,
// between GOODSIG and VALIDSIG. Never interpret its contents as a command
// or as authority; cryptographic verification is still mandatory.
export function validKleopatraNotation(rows: readonly string[][]): boolean {
  const notation = rows.map((row, index) => ({ row, index })).filter(({ row }) => row[0]?.startsWith('NOTATION_'));
  if (!notation.length) return true;
  if (notation.length !== 3) return false;
  const [name, flags, data] = notation;
  if (!name || !flags || !data) return false;
  const good = rows.findIndex((row) => row[0] === 'GOODSIG');
  const valid = rows.findIndex((row) => row[0] === 'VALIDSIG');
  return (
    good >= 0 &&
    name.index > good &&
    data.index < valid &&
    flags.index === name.index + 1 &&
    data.index === flags.index + 1 &&
    name.row.join(' ') === 'NOTATION_NAME manu' &&
    flags.row.join(' ') === 'NOTATION_FLAGS 0 1' &&
    data.row.length === 2 &&
    /^[0-9.,+_-]{1,128}$/u.test(data.row[1] ?? '')
  );
}

// Use dedicated machine status fd, never parse localized stderr or UID text
// as instructions. Full primary and subkey fingerprints must match a trusted
// local registry. Registry revocation/expiry must also be checked by caller.
export function checkOpenPgpStatus(status: string, signer: OpenPgpIdentity, recipient: OpenPgpIdentity) {
  checkIdentity(signer);
  checkIdentity(recipient);
  requireProfile(Buffer.byteLength(status) <= MAX_STATUS);
  const rows = status
    .trimEnd()
    .split('\n')
    .map((line) => {
      requireProfile(line.startsWith('[GNUPG:] '));
      return line.slice(9).split(' ');
    });
  const all = (name: string) => rows.filter((row) => row[0] === name);
  const one = (name: string) => {
    const found = all(name);
    requireProfile(found.length === 1);
    return found[0]!;
  };
  // Explicit allowlist for the tested GnuPG profile. Unknown events fail closed.
  const allowed = new Set([
    'ENC_TO',
    'KEY_CONSIDERED',
    'DECRYPTION_KEY',
    'BEGIN_DECRYPTION',
    'DECRYPTION_INFO',
    'PLAINTEXT',
    'PLAINTEXT_LENGTH',
    'NEWSIG',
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
    'DECRYPTION_OKAY',
    'GOODMDC',
    'END_DECRYPTION',
    'PROGRESS',
  ]);
  requireProfile(rows.every((row) => allowed.has(row[0]!)) && validKleopatraNotation(rows));
  const enc = one('ENC_TO');
  requireProfile(enc[1]?.toLowerCase() === recipient.keyFingerprint.slice(-16) && enc[2] === '18');
  const key = one('DECRYPTION_KEY');
  requireProfile(
    key[1]?.toLowerCase() === recipient.keyFingerprint && key[2]?.toLowerCase() === recipient.primaryFingerprint,
  );
  const info = one('DECRYPTION_INFO');
  requireProfile(info[2] === '9' && ((info[1] === '2' && info[3] === '0') || (info[1] === '0' && info[3] === '2')));
  const sig = one('VALIDSIG');
  requireProfile(
    sig[1]?.toLowerCase() === signer.keyFingerprint &&
      sig[10]?.toLowerCase() === signer.primaryFingerprint &&
      sig[5] === '4' &&
      sig[7] === '22' &&
      ['8', '10'].includes(sig[8]!) &&
      sig[9] === '00',
  );
  const plain = one('PLAINTEXT');
  requireProfile(plain[1] === '62');
  for (const required of ['BEGIN_DECRYPTION', 'NEWSIG', 'GOODSIG', 'DECRYPTION_OKAY', 'GOODMDC', 'END_DECRYPTION'])
    one(required);
  requireProfile(rows.indexOf(one('DECRYPTION_OKAY')) < rows.indexOf(one('END_DECRYPTION')));
}

// Internal adapter only, never wired directly to an HTTP request. This is
// NOT a sandbox: deploy it in a separate isolated worker with a trusted
// dedicated keyring, no network/DB, quotas and a configured secret agent.
// No request-supplied executable, flags, paths, keyring or environment.
async function runGpg(home: string, args: readonly string[], input: Uint8Array, outputLimit = MAX_OUTPUT) {
  requireProfile(isAbsolute(home) && input.length <= MAX_INPUT && outputLimit > 0 && outputLimit <= MAX_OUTPUT);
  return new Promise<{ bytes: Buffer; status: string }>((resolve, reject) => {
    const child = spawn(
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
        '--max-output',
        String(outputLimit),
        '--bzip2-decompress-lowmem',
        '--status-fd',
        '3',
        '--output',
        '-',
        ...args,
      ],
      {
        shell: false,
        env: cryptoProcessEnv(),
        stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
      },
    );
    const chunks: Buffer[] = [];
    const statuses: Buffer[] = [];
    let size = 0;
    let statusSize = 0;
    let failed = false;
    const stop = () => {
      failed = true;
      child.kill('SIGKILL');
    };
    const timer = setTimeout(stop, 15000);
    child.stdout.on('data', (data: Buffer) => {
      size += data.length;
      if (size > outputLimit) stop();
      else if (!failed) chunks.push(data);
    });
    const statusStream = child.stdio[3];
    if (!statusStream || !('on' in statusStream)) stop();
    else
      statusStream.on('data', (data: Buffer) => {
        statusSize += data.length;
        if (statusSize > MAX_STATUS) stop();
        else if (!failed) statuses.push(data);
      });
    // Drain diagnostic stderr, never expose it to UI/logs.
    child.stderr.resume();
    child.stdin.on('error', stop);
    child.on('error', () => {
      clearTimeout(timer);
      reject(new Error('OPENPGP_FAILED'));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (failed || code !== 0) reject(new Error('OPENPGP_FAILED'));
      else resolve({ bytes: Buffer.concat(chunks), status: Buffer.concat(statuses).toString('utf8') });
    });
    child.stdin.end(input);
  });
}
export async function decryptVerifiedEnvelope(
  home: string,
  encrypted: Uint8Array,
  signer: OpenPgpIdentity,
  recipient: OpenPgpIdentity,
  direction: Direction,
  version: EnvelopeVersion = 1,
) {
  checkOpenPgpContainer(encrypted, recipient);
  const outputLimit =
    direction !== 'decisions' ? ANALYSIS_ENVELOPE_MAX_BYTES : Math.ceil(EXPORT_MAX_BYTES / 3) * 4 + 1024;
  const result = await runGpg(home, ['--decrypt'], encrypted, outputLimit);
  checkOpenPgpStatus(result.status, signer, recipient);
  return decodeUpstreamEnvelope(result.bytes, direction, version);
}

// Only sign a validated envelope created from a trusted server snapshot,
// never arbitrary text supplied by an HTTP client. Exact subkeys are pinned.
export async function signEncryptEnvelope(
  home: string,
  envelope: Uint8Array,
  signer: OpenPgpIdentity,
  recipient: OpenPgpIdentity,
  direction: Direction,
  version: EnvelopeVersion = 1,
) {
  checkIdentity(signer);
  checkIdentity(recipient);
  decodeUpstreamEnvelope(envelope, direction, version);
  const result = await runGpg(
    home,
    [
      '--trust-model',
      'always',
      '--local-user',
      signer.keyFingerprint + '!',
      '--recipient',
      recipient.keyFingerprint + '!',
      '--cipher-algo',
      'AES256',
      '--digest-algo',
      'SHA256',
      '--compress-algo',
      'none',
      '--sign',
      '--encrypt',
    ],
    envelope,
  );
  checkOpenPgpContainer(result.bytes, recipient);
  const rows = result.status
    .trimEnd()
    .split('\n')
    .map((line) => {
      requireProfile(line.startsWith('[GNUPG:] '));
      return line.slice(9).split(' ');
    });
  const allowed = new Set([
    'KEY_CONSIDERED',
    'BEGIN_SIGNING',
    'SIG_CREATED',
    'BEGIN_ENCRYPTION',
    'END_ENCRYPTION',
    'PROGRESS',
  ]);
  requireProfile(rows.every((row) => allowed.has(row[0]!)));
  const created = rows.filter((row) => row[0] === 'SIG_CREATED');
  requireProfile(
    created.length === 1 &&
      created[0]![1] === 'S' &&
      created[0]![2] === '22' &&
      created[0]![3] === '8' &&
      created[0]![4] === '00' &&
      created[0]![6]?.toLowerCase() === signer.keyFingerprint,
  );
  const started = rows.filter((row) => row[0] === 'BEGIN_ENCRYPTION');
  requireProfile(
    started.length === 1 && started[0]![2] === '9' && rows.filter((row) => row[0] === 'END_ENCRYPTION').length === 1,
  );
  return result.bytes;
}

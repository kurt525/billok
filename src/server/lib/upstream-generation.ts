import { constants } from 'node:fs';
import { lstat, open, readFile } from 'node:fs/promises';
import { uptime } from 'node:os';
import { z } from 'zod';
import type { PublicKeyInfo } from './upstream-key-material';

const PATH = '/run/billok-upstream-generation/generation.json';
const BOOT_OBSERVATION = '/run/billok-upstream-generation/boot-recovery.json';
const MAX_BYTES = 4096;
export const GENERATION_SECONDS = 907200;
const fingerprint = z.string().regex(/^[a-f0-9]{40}$/u);
const bootId = z.string().regex(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u);
const integer = z.number().int().safe().nonnegative();
const schema = z.discriminatedUnion('status', [
  z.strictObject({
    schemaVersion: z.literal(1),
    bootId,
    status: z.literal('active'),
    reason: z.literal('ready'),
    generation: fingerprint,
    signingFingerprint: fingerprint,
    encryptionFingerprint: fingerprint,
    activatedAt: integer,
    expiresAt: integer,
    activatedBootMs: integer,
    expiresBootMs: integer,
  }),
  z.strictObject({
    schemaVersion: z.literal(1),
    bootId,
    status: z.literal('blocked'),
    reason: z.enum(['initial', 'rotating', 'disabled', 'failed', 'invalid_state', 'expired']),
    generation: z.null(),
    signingFingerprint: z.null(),
    encryptionFingerprint: z.null(),
    activatedAt: z.null(),
    expiresAt: z.null(),
    activatedBootMs: z.null(),
    expiresBootMs: z.null(),
  }),
]);
export type GenerationState = z.infer<typeof schema>;
export type ActiveGeneration = Extract<GenerationState, { status: 'active' }>;

export function parseGeneration(bytes: Uint8Array, boot: string, utcMs: number, bootMs: number): GenerationState {
  if (!bytes.length || bytes.length > MAX_BYTES) throw new Error('CRYPTO_GENERATION_SIZE');
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const state = schema.parse(JSON.parse(text));
  // The trusted Python writer emits sorted, compact JSON plus LF. Reject
  // duplicate fields, alternate representations and trailing data too.
  const sorted = Object.fromEntries(Object.entries(state).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  if (text !== JSON.stringify(sorted) + '\n' || state.bootId !== boot) throw new Error('CRYPTO_GENERATION_STATE');
  if (state.status === 'active') {
    const duration = state.expiresAt - state.activatedAt;
    if (
      new Set([state.generation, state.signingFingerprint, state.encryptionFingerprint]).size !== 3 ||
      duration <= 0 ||
      duration > GENERATION_SECONDS ||
      state.expiresBootMs - state.activatedBootMs !== duration * 1000 ||
      utcMs < state.activatedAt * 1000 ||
      utcMs >= state.expiresAt * 1000 ||
      bootMs < state.activatedBootMs ||
      bootMs >= state.expiresBootMs
    )
      throw new Error('CRYPTO_GENERATION_EXPIRED');
  }
  return state;
}

async function readPublicGenerationFile(path: string): Promise<Buffer | null> {
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const before = await file.stat();
      if (
        !before.isFile() ||
        before.uid !== 0 ||
        before.nlink !== 1 ||
        (before.mode & 0o7777) !== 0o644 ||
        before.size <= 0 ||
        before.size > MAX_BYTES
      )
        return null;
      const bytes = Buffer.alloc(before.size + 1);
      let offset = 0;
      while (offset < bytes.length) {
        const part = await file.read(bytes, offset, bytes.length - offset, offset);
        if (!part.bytesRead) break;
        offset += part.bytesRead;
      }
      const after = await file.stat();
      const named = await lstat(path);
      if (
        offset !== before.size ||
        after.size !== before.size ||
        after.ctimeMs !== before.ctimeMs ||
        after.mtimeMs !== before.mtimeMs ||
        after.nlink !== 1 ||
        !named.isFile() ||
        named.dev !== before.dev ||
        named.ino !== before.ino ||
        named.ctimeMs !== before.ctimeMs
      )
        return null;
      return bytes.subarray(0, offset);
    } finally {
      await file.close();
    }
  } catch {
    return null;
  }
}
export async function readGenerationState(): Promise<GenerationState | null> {
  try {
    const bytes = await readPublicGenerationFile(PATH);
    if (!bytes) return null;
    const boot = (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim();
    return parseGeneration(bytes, boot, Date.now(), Math.floor(uptime() * 1000));
  } catch {
    return null;
  }
}

// A notification is about a confirmed first activation in a new boot,
// not about a routine rotation. The record never gates cryptographic access.
export function parseBootObservation(bytes: Uint8Array, current: ActiveGeneration): ActiveGeneration | null {
  if (!bytes.length || bytes.length > MAX_BYTES) return null;
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    const value = z.strictObject({ restored: z.literal(true), state: schema }).parse(JSON.parse(text));
    if (value.state.status !== 'active') return null;
    const sorted = Object.fromEntries(Object.entries(value.state).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
    if (text !== JSON.stringify({ restored: true, state: sorted }) + '\n') return null;
    // The historical activation must be internally consistent and belong
    // to the current boot. It may have since been replaced by routine rotation.
    const observed = parseGeneration(
      Buffer.from(JSON.stringify(sorted) + '\n'),
      current.bootId,
      value.state.activatedAt * 1000,
      value.state.activatedBootMs,
    );
    if (observed.status !== 'active' || observed.activatedBootMs > current.activatedBootMs) return null;
    if (observed.generation === current.generation && !sameGeneration(observed, current)) return null;
    return observed;
  } catch {
    return null;
  }
}
export async function readBootObservation(current: ActiveGeneration) {
  const bytes = await readPublicGenerationFile(BOOT_OBSERVATION);
  return bytes ? parseBootObservation(bytes, current) : null;
}

export async function readActiveGeneration(): Promise<ActiveGeneration | null> {
  const state = await readGenerationState();
  return state?.status === 'active' ? state : null;
}
export async function requireActiveGeneration(): Promise<ActiveGeneration> {
  const state = await readActiveGeneration();
  if (!state) throw new Error('CRYPTO_GENERATION_UNAVAILABLE');
  return state;
}
export function sameGeneration(a: ActiveGeneration, b: ActiveGeneration | null) {
  return (
    !!b &&
    a.bootId === b.bootId &&
    a.generation === b.generation &&
    a.signingFingerprint === b.signingFingerprint &&
    a.encryptionFingerprint === b.encryptionFingerprint &&
    a.activatedAt === b.activatedAt &&
    a.expiresAt === b.expiresAt &&
    a.activatedBootMs === b.activatedBootMs &&
    a.expiresBootMs === b.expiresBootMs
  );
}
export function keyMatchesGeneration(key: PublicKeyInfo, state: ActiveGeneration) {
  return (
    !key.revoked &&
    key.fingerprint === state.generation &&
    key.signingFingerprint === state.signingFingerprint &&
    key.encryptionFingerprint === state.encryptionFingerprint &&
    key.expiresAt !== null &&
    Date.parse(key.expiresAt) >= state.expiresAt * 1000
  );
}

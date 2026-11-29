import { createHash, timingSafeEqual } from 'node:crypto';
import { ANALYSIS_MAX_BYTES } from './upstream-analysis-contract';

export const ENVELOPE_VERSION = 1;
export const EXPORT_MAX_BYTES = 16 * 1024 * 1024;
export const ANALYSIS_ENVELOPE_MAX_BYTES = Math.ceil(ANALYSIS_MAX_BYTES / 3) * 4 + 1024;
export type Direction = 'analysis' | 'decisions';
const TYPES = { analysis: 'billok-upstream-analysis', decisions: 'billok-upstream-decisions' } as const;

const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
function limit(direction: Direction) {
  if (direction === 'analysis') return ANALYSIS_MAX_BYTES;
  if (direction === 'decisions') return EXPORT_MAX_BYTES;
  throw new Error('ENVELOPE_DIRECTION');
}
function validatePayload(bytes: Uint8Array, direction: Direction) {
  if (!bytes.length || bytes.length > limit(direction)) throw new Error('ENVELOPE_SIZE');
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  const object: unknown = JSON.parse(text);
  if (
    !object ||
    typeof object !== 'object' ||
    Array.isArray(object) ||
    !('schemaVersion' in object) ||
    object.schemaVersion !== 1 ||
    !('documentType' in object) ||
    object.documentType !== TYPES[direction]
  )
    throw new Error('ENVELOPE_DIRECTION');
  // This is only a direction check, not validation of the inner analysis.
  // The trusted import transaction must still invoke validateAnalysisFile.
}
export function encodeUpstreamEnvelope(bytes: Uint8Array, direction: Direction) {
  validatePayload(bytes, direction);
  return Buffer.from(
    JSON.stringify({
      schemaVersion: ENVELOPE_VERSION,
      documentType: TYPES[direction],
      sha256: hash(bytes),
      payloadBase64: Buffer.from(bytes).toString('base64'),
    }) + '\n',
    'utf8',
  );
}
export function decodeUpstreamEnvelope(bytes: Uint8Array, direction: Direction) {
  const max = limit(direction);
  if (!bytes.length || bytes.length > Math.ceil(max / 3) * 4 + 1024) throw new Error('ENVELOPE_SIZE');
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  // Fixed grammar; literal keys, no duplicates, no escaping, no arbitrary
  // nesting. The only large token is the bounded Base64 string.
  const match =
    /^[ \t\r\n]*\{[ \t\r\n]*"schemaVersion"[ \t\r\n]*:[ \t\r\n]*1[ \t\r\n]*,[ \t\r\n]*"documentType"[ \t\r\n]*:[ \t\r\n]*"(billok-upstream-analysis|billok-upstream-decisions)"[ \t\r\n]*,[ \t\r\n]*"sha256"[ \t\r\n]*:[ \t\r\n]*"([a-f0-9]{64})"[ \t\r\n]*,[ \t\r\n]*"payloadBase64"[ \t\r\n]*:[ \t\r\n]*"([A-Za-z0-9+/]+={0,2})"[ \t\r\n]*\}[ \t\r\n]*$/u.exec(
      text,
    );
  if (!match || match[1] !== TYPES[direction]) throw new Error('ENVELOPE_FORMAT');
  const encoded = match[3]!;
  if (encoded.length > Math.ceil(max / 3) * 4 || encoded.length % 4) throw new Error('ENVELOPE_SIZE');
  const payload = Buffer.from(encoded, 'base64');
  if (payload.length > max || payload.toString('base64') !== encoded) throw new Error('ENVELOPE_BASE64');
  const sha256 = hash(payload);
  if (!timingSafeEqual(Buffer.from(sha256, 'hex'), Buffer.from(match[2]!, 'hex'))) throw new Error('ENVELOPE_HASH');
  validatePayload(payload, direction);
  return { payload, sha256 };
}

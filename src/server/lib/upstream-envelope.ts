import { createHash, timingSafeEqual } from 'node:crypto';
import { ANALYSIS_MAX_BYTES } from './upstream-analysis-contract';

export const ENVELOPE_VERSION = 1;
export const EXPORT_MAX_BYTES = 16 * 1024 * 1024;
export const ANALYSIS_ENVELOPE_MAX_BYTES = Math.ceil(ANALYSIS_MAX_BYTES / 3) * 4 + 1024;
export type EnvelopeVersion = 1 | 2;
export type Direction = 'analysis' | 'decisions' | 'decision_review';
const TYPES = {
  analysis: 'billok-upstream-analysis',
  decisions: 'billok-upstream-decisions',
  decision_review: 'billok-upstream-decision-review',
} as const;

const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
function limit(direction: Direction) {
  if (direction === 'analysis' || direction === 'decision_review') return ANALYSIS_MAX_BYTES;
  if (direction === 'decisions') return EXPORT_MAX_BYTES;
  throw new Error('ENVELOPE_DIRECTION');
}
function validateFormat(direction: Direction, version: EnvelopeVersion) {
  limit(direction);
  if ((version !== 1 && version !== 2) || (version === 1 && direction === 'decision_review'))
    throw new Error('ENVELOPE_FORMAT');
}
function validatePayload(bytes: Uint8Array, direction: Direction, version: EnvelopeVersion) {
  validateFormat(direction, version);
  if (!bytes.length || bytes.length > limit(direction)) throw new Error('ENVELOPE_SIZE');
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  const object: unknown = JSON.parse(text);
  if (
    !object ||
    typeof object !== 'object' ||
    Array.isArray(object) ||
    !('schemaVersion' in object) ||
    object.schemaVersion !== version ||
    !('documentType' in object) ||
    object.documentType !== TYPES[direction]
  )
    throw new Error('ENVELOPE_DIRECTION');
  if (version === 2) {
    // Limit nesting before serialization; JSON.parse itself is iterative.
    let depth = 0,
      quoted = false,
      escaped = false;
    for (const char of text) {
      if (quoted) {
        if (escaped) escaped = false;
        else if (char === '\\') escaped = true;
        else if (char === '"') quoted = false;
      } else if (char === '"') quoted = true;
      else if (char === '{' || char === '[') {
        if (++depth > 16) throw new Error('ENVELOPE_FORMAT');
      } else if (char === '}' || char === ']') {
        if (--depth < 0) throw new Error('ENVELOPE_FORMAT');
      }
    }
    if (quoted || depth !== 0 || (text !== JSON.stringify(object) && text !== JSON.stringify(object, null, 2) + '\n'))
      throw new Error('ENVELOPE_FORMAT');
  }
  // This is only a direction check, not validation of the inner analysis.
  // The trusted import transaction must still invoke validateAnalysisFile.
}
export function encodeUpstreamEnvelope(
  bytes: Uint8Array,
  direction: Direction,
  version: EnvelopeVersion = ENVELOPE_VERSION,
) {
  validatePayload(bytes, direction, version);
  return Buffer.from(
    JSON.stringify({
      schemaVersion: version,
      documentType: TYPES[direction],
      sha256: hash(bytes),
      payloadBase64: Buffer.from(bytes).toString('base64'),
    }) + '\n',
    'utf8',
  );
}
export function decodeUpstreamEnvelope(
  bytes: Uint8Array,
  direction: Direction,
  version: EnvelopeVersion = ENVELOPE_VERSION,
) {
  validateFormat(direction, version);
  const max = limit(direction);
  if (!bytes.length || bytes.length > Math.ceil(max / 3) * 4 + 1024) throw new Error('ENVELOPE_SIZE');
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  // Fixed grammar; literal keys, no duplicates, no escaping, no arbitrary
  // nesting. The only large token is the bounded Base64 string.
  const match =
    /^[ \t\r\n]*\{[ \t\r\n]*"schemaVersion"[ \t\r\n]*:[ \t\r\n]*([12])[ \t\r\n]*,[ \t\r\n]*"documentType"[ \t\r\n]*:[ \t\r\n]*"(billok-upstream-analysis|billok-upstream-decisions|billok-upstream-decision-review)"[ \t\r\n]*,[ \t\r\n]*"sha256"[ \t\r\n]*:[ \t\r\n]*"([a-f0-9]{64})"[ \t\r\n]*,[ \t\r\n]*"payloadBase64"[ \t\r\n]*:[ \t\r\n]*"([A-Za-z0-9+/]+={0,2})"[ \t\r\n]*\}[ \t\r\n]*$/u.exec(
      text,
    );
  if (!match || match[1] !== String(version) || match[2] !== TYPES[direction]) throw new Error('ENVELOPE_FORMAT');
  const encoded = match[4]!;
  if (encoded.length > Math.ceil(max / 3) * 4 || encoded.length % 4) throw new Error('ENVELOPE_SIZE');
  const payload = Buffer.from(encoded, 'base64');
  if (payload.length > max || payload.toString('base64') !== encoded) throw new Error('ENVELOPE_BASE64');
  const sha256 = hash(payload);
  if (!timingSafeEqual(Buffer.from(sha256, 'hex'), Buffer.from(match[3]!, 'hex'))) throw new Error('ENVELOPE_HASH');
  validatePayload(payload, direction, version);
  return { payload, sha256 };
}

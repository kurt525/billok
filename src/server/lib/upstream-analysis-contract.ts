import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

// TASK-BILLOK-013: fixed wire grammar. No dynamic keys, object merging or
// evaluation of imported values. This module has no storage or IO authority.
export const ANALYSIS_MAX_BYTES = 2 * 1024 * 1024;
export const ANALYSIS_MAX_ITEMS = 100;
export const ANALYSIS_MAX_SHAS = 1000;
const SHA = /^[a-f0-9]{40}$/u;
const HASH = /^[a-f0-9]{64}$/u;
const REQUEST = /^[a-f0-9]{32}$/u;
const RELEASE = /^\d{4}-\d{2}-\d{2}$/u;
export function isAnalysisReleaseId(value: string) {
  if (value === 'initial') return true;
  if (!RELEASE.test(value)) return false;
  const date = new Date(value + 'T00:00:00Z');
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value && date.getUTCDay() === 6;
}
export { RECOMMENDATIONS, type Recommendation } from '@/lib/upstream-recommendations';
import { RECOMMENDATIONS, type Recommendation } from '@/lib/upstream-recommendations';

export class AnalysisImportError extends Error {
  constructor(public readonly code: 'SIZE' | 'HASH' | 'FORMAT' | 'REQUEST' | 'REVISION' | 'SHA_SET') {
    super(code);
    this.name = 'AnalysisImportError';
  }
}
function requireValue(condition: unknown, code: AnalysisImportError['code']): asserts condition {
  if (!condition) throw new AnalysisImportError(code);
}

export type AnalysisRequest = Readonly<{
  requestId: string;
  releaseId: string;
  billokSha: string;
  upstreamShas: readonly string[];
  expiresAt: number;
  consumed: boolean;
}>;

export function createAnalysisRequest(
  releaseId: string,
  billokSha: string,
  upstreamShas: readonly string[],
  now: number,
): AnalysisRequest {
  requireValue(isAnalysisReleaseId(releaseId) && SHA.test(billokSha), 'REQUEST');
  requireValue(
    upstreamShas.length > 0 &&
      upstreamShas.length <= ANALYSIS_MAX_SHAS &&
      upstreamShas.every((s) => SHA.test(s)) &&
      new Set(upstreamShas).size === upstreamShas.length &&
      Number.isSafeInteger(now),
    'REQUEST',
  );
  return {
    requestId: randomBytes(16).toString('hex'),
    releaseId,
    billokSha,
    upstreamShas: [...upstreamShas],
    expiresAt: now + 7 * 24 * 60 * 60 * 1000,
    consumed: false,
  };
}

// Read the original token stream. JSON.parse alone loses duplicate keys and
// cannot enforce the literal order or spelling of keys.
class Reader {
  private at = 0;
  constructor(private readonly source: string) {}
  private space() {
    while (this.at < this.source.length && /[ \t\r\n]/u.test(this.source[this.at]!)) this.at++;
  }
  literal(value: string) {
    this.space();
    requireValue(this.source.startsWith(value, this.at), 'FORMAT');
    this.at += value.length;
  }
  key(name: string, first = false) {
    if (!first) this.literal(',');
    this.literal('"' + name + '"');
    this.literal(':');
  }
  string() {
    this.space();
    const start = this.at;
    requireValue(this.source[this.at++] === '"', 'FORMAT');
    // Bound the token before parsing, including escape sequences. A giant
    // invalid string must not trigger unbounded regex recursion or allocation.
    let closed = false;
    while (this.at < this.source.length && this.at - start <= 36_001) {
      const character = this.source[this.at++];
      if (character === '"') {
        closed = true;
        break;
      }
      if (character === '\\') this.at++;
    }
    requireValue(closed, 'FORMAT');
    let value: unknown;
    try {
      value = JSON.parse(this.source.slice(start, this.at));
    } catch {
      throw new AnalysisImportError('FORMAT');
    }
    requireValue(typeof value === 'string', 'FORMAT');
    for (const character of value) {
      const cp = character.codePointAt(0)!;
      requireValue(
        (cp >= 32 || cp === 10) &&
          !(cp >= 0x7f && cp <= 0x9f) &&
          !(cp >= 0x202a && cp <= 0x202e) &&
          !(cp >= 0x2066 && cp <= 0x2069) &&
          !(cp >= 0xd800 && cp <= 0xdfff),
        'FORMAT',
      );
    }
    return value;
  }
  text(max: number, allowMissing: boolean) {
    const value = this.string();
    const visible = value.replace(/[\p{White_Space}\p{Default_Ignorable_Code_Point}]/gu, '');
    requireValue(
      value.length <= max &&
        visible.length > 0 &&
        (!/^[\p{Dash}\u2212]+$/u.test(visible) || (allowMissing && value === '-')),
      'FORMAT',
    );
    return value;
  }
  array<T>(max: number, read: () => T): T[] {
    this.literal('[');
    const values: T[] = [];
    // Arrays in the contract are nonempty; limit before each item.
    do {
      requireValue(values.length < max, 'FORMAT');
      values.push(read());
      this.space();
      if (this.source[this.at] === ']') {
        this.at++;
        return values;
      }
      this.literal(',');
    } while (true);
  }
  end() {
    this.space();
    requireValue(this.at === this.source.length, 'FORMAT');
  }
}

function readCard(reader: Reader) {
  reader.literal('{');
  reader.key('upstreamShas', true);
  const upstreamShas = reader.array(ANALYSIS_MAX_SHAS, () => {
    const sha = reader.string();
    requireValue(SHA.test(sha), 'FORMAT');
    return sha;
  });
  reader.key('titleRu');
  const titleRu = reader.text(180, false);
  reader.key('descriptionRu');
  const descriptionRu = reader.text(3000, false);
  reader.key('billokStateRu');
  const billokStateRu = reader.text(3000, false);
  reader.key('evidenceRu');
  const evidenceRu = reader.text(6000, true);
  reader.key('benefitRu');
  const benefitRu = reader.text(2000, true);
  reader.key('risksRu');
  const risksRu = reader.text(2000, true);
  reader.key('componentsRu');
  const componentsRu = reader.text(2000, true);
  reader.key('migrationRu');
  const migrationRu = reader.text(2000, true);
  reader.key('recommendation');
  const recommendation = reader.string() as Recommendation;
  requireValue(RECOMMENDATIONS.includes(recommendation), 'FORMAT');
  reader.key('recommendationReasonRu');
  const recommendationReasonRu = reader.text(3000, false);
  reader.literal('}');
  return {
    upstreamShas,
    titleRu,
    descriptionRu,
    billokStateRu,
    evidenceRu,
    benefitRu,
    risksRu,
    componentsRu,
    migrationRu,
    recommendation,
    recommendationReasonRu,
  };
}
export type AnalysisCard = ReturnType<typeof readCard>;

// Only a trusted server request and a separately provided hash may be passed
// here. Calling this validator is NOT owner authentication or proof redemption.
export function validateAnalysisFile(
  bytes: Uint8Array,
  expectedHash: string,
  request: AnalysisRequest,
  currentBillokSha: string,
  now: number,
) {
  requireValue(bytes.byteLength > 0 && bytes.byteLength <= ANALYSIS_MAX_BYTES, 'SIZE');
  requireValue(HASH.test(expectedHash), 'HASH');
  const digest = createHash('sha256').update(bytes).digest();
  requireValue(timingSafeEqual(digest, Buffer.from(expectedHash, 'hex')), 'HASH');
  requireValue(
    REQUEST.test(request.requestId) &&
      isAnalysisReleaseId(request.releaseId) &&
      Number.isSafeInteger(now) &&
      Number.isSafeInteger(request.expiresAt) &&
      now < request.expiresAt &&
      !request.consumed,
    'REQUEST',
  );
  requireValue(SHA.test(currentBillokSha) && request.billokSha === currentBillokSha, 'REVISION');
  let source: string;
  try {
    source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new AnalysisImportError('FORMAT');
  }
  const reader = new Reader(source);
  reader.literal('{');
  reader.key('schemaVersion', true);
  reader.literal('1');
  reader.key('documentType');
  reader.literal('"billok-upstream-analysis"');
  reader.key('requestId');
  requireValue(reader.string() === request.requestId, 'REQUEST');
  reader.key('releaseId');
  requireValue(reader.string() === request.releaseId, 'REQUEST');
  reader.key('billokSha');
  requireValue(reader.string() === request.billokSha, 'REVISION');
  reader.key('items');
  const items = reader.array(ANALYSIS_MAX_ITEMS, () => readCard(reader));
  reader.literal('}');
  reader.end();
  const actual = items.flatMap((item) => item.upstreamShas);
  const expected = new Set(request.upstreamShas);
  requireValue(
    expected.size > 0 &&
      expected.size <= ANALYSIS_MAX_SHAS &&
      expected.size === request.upstreamShas.length &&
      actual.length === expected.size &&
      new Set(actual).size === actual.length &&
      actual.every((s) => expected.has(s)),
    'SHA_SET',
  );
  return {
    schemaVersion: 1 as const,
    documentType: 'billok-upstream-analysis' as const,
    requestId: request.requestId,
    releaseId: request.releaseId,
    billokSha: request.billokSha,
    items,
    sha256: digest.toString('hex'),
  };
}

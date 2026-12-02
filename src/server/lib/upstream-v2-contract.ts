import { createHash, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import {
  ANALYSIS_MAX_BYTES,
  ANALYSIS_MAX_ITEMS,
  ANALYSIS_MAX_SHAS,
  isAnalysisReleaseId,
} from './upstream-analysis-contract';
import { decisionCardId } from './upstream-review-decisions';

// Pure validators only. These functions grant no authorization or DB access.
export const CHANGE_TYPES_V2 = ['internal_update', 'bugfix', 'security', 'user_feature'] as const;
export const VERDICTS_V2 = ['recommend_adopt', 'adopt_partial', 'excluded', 'implemented'] as const;
export const DECISIONS_V2 = ['pending', 'accepted', 'rejected', 'deferred', 'accepted_partial'] as const;
const sha = z.string().regex(/^[a-f0-9]{40}$/u);
const hash = z.string().regex(/^[a-f0-9]{64}$/u);
const requestId = z.string().regex(/^[a-f0-9]{32}$/u);
const revision = z.number().int().min(0).max(2147483646);
const releaseId = z.string().refine(isAnalysisReleaseId);
function requireV2(ok: unknown, code = 'UPSTREAM_V2_FORMAT'): asserts ok {
  if (!ok) throw new Error(code);
}
const digest = (data: Uint8Array | string) => createHash('sha256').update(data).digest('hex');
const unique = <T>(values: readonly T[]) => new Set(values).size === values.length;
function sameSet<T>(a: readonly T[], b: readonly T[]) {
  return unique(a) && unique(b) && a.length === b.length && a.every((v) => b.includes(v));
}
const text = (max: number, allowMissing = false) =>
  z
    .string()
    .max(max)
    .refine((value) => {
      const visible = value.replace(/[\p{White_Space}\p{Default_Ignorable_Code_Point}]/gu, '');
      if (!visible || (/^[\p{Dash}\u2212]+$/u.test(visible) && !(allowMissing && value === '-'))) return false;
      return [...value].every((c) => {
        const cp = c.codePointAt(0)!;
        return (
          (cp >= 32 || cp === 10) &&
          !(cp >= 0x7f && cp <= 0x9f) &&
          !(cp >= 0xd800 && cp <= 0xdfff) &&
          !(cp >= 0x202a && cp <= 0x202e) &&
          !(cp >= 0x2066 && cp <= 0x2069)
        );
      });
    });
const shas = z.array(sha).min(1).max(ANALYSIS_MAX_SHAS).refine(unique);
const changeTypes = z.array(z.enum(CHANGE_TYPES_V2)).min(1).max(4).refine(unique);
const componentKey = z
  .string()
  .max(120)
  .regex(/^[a-z0-9][a-z0-9._:/@-]*$/u);
export const componentV2Schema = z.strictObject({
  unitId: hash,
  upstreamShas: shas,
  componentKey,
  titleRu: text(180),
  changeTypes,
  proposedAction: z.enum(['adopt', 'skip', 'already_implemented']),
  currentRu: text(2000),
  targetRu: text(2000),
  reasonRu: text(2000),
  userImpactRu: text(2000),
  evidenceRu: text(4000),
});
export type ComponentV2 = z.infer<typeof componentV2Schema>;
export function unitIdV2(upstreamShas: readonly string[], key: string) {
  requireV2(shas.safeParse(upstreamShas).success && componentKey.safeParse(key).success);
  return digest(JSON.stringify(['billok-upstream-unit-v2', [...upstreamShas].sort(), key]));
}
export function unitDefinitionHashV2(unit: ComponentV2) {
  const parsed = componentV2Schema.parse(unit);
  requireV2(parsed.unitId === unitIdV2(parsed.upstreamShas, parsed.componentKey));
  // Deliberately bind all reviewed fields; rewording cannot silently broaden a grant.
  return digest(
    JSON.stringify([
      'billok-upstream-unit-definition-v2',
      { ...parsed, upstreamShas: [...parsed.upstreamShas].sort(), changeTypes: [...parsed.changeTypes].sort() },
    ]),
  );
}
export const analysisCardV2Schema = z.strictObject({
  upstreamShas: shas,
  titleRu: text(180),
  descriptionRu: text(3000),
  billokStateRu: text(3000),
  evidenceRu: text(6000),
  benefitRu: text(2000, true),
  risksRu: text(2000, true),
  componentsRu: text(2000),
  migrationRu: text(2000, true),
  recommendation: z.enum(VERDICTS_V2),
  recommendationReasonRu: text(3000),
  changeTypes,
  componentsV2: z.array(componentV2Schema).min(1).max(100),
});
export type AnalysisCardV2 = z.infer<typeof analysisCardV2Schema>;
export function validateCardV2(value: unknown): AnalysisCardV2 {
  const card = analysisCardV2Schema.parse(value);
  const covered = [...new Set(card.componentsV2.flatMap((u) => u.upstreamShas))];
  requireV2(sameSet(covered, card.upstreamShas) && unique(card.componentsV2.map((u) => u.unitId)));
  requireV2(sameSet([...new Set(card.componentsV2.flatMap((u) => u.changeTypes))], card.changeTypes));
  for (const unit of card.componentsV2) unitDefinitionHashV2(unit);
  const adopted = card.componentsV2.filter((u) => u.proposedAction === 'adopt').length;
  const implemented = card.componentsV2.filter((u) => u.proposedAction === 'already_implemented').length;
  const expected =
    adopted === card.componentsV2.length
      ? 'recommend_adopt'
      : adopted > 0
        ? 'adopt_partial'
        : implemented === card.componentsV2.length
          ? 'implemented'
          : 'excluded';
  requireV2(card.recommendation === expected, 'UPSTREAM_V2_VERDICT');
  return card;
}
const analysisDocument = z.strictObject({
  schemaVersion: z.literal(2),
  documentType: z.literal('billok-upstream-analysis'),
  requestId,
  releaseId,
  billokSha: sha,
  items: z.array(analysisCardV2Schema).min(1).max(ANALYSIS_MAX_ITEMS),
});
// Bound nesting before parse/stringify. Canonical serialization from a strict
// schema rejects duplicate keys, alternate key spelling, order, and unknown fields.
function decodeStrict<T>(bytes: Uint8Array, schema: z.ZodType<T>, max = ANALYSIS_MAX_BYTES) {
  requireV2(bytes.length > 0 && bytes.length <= max, 'UPSTREAM_V2_SIZE');
  const source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  let depth = 0,
    quoted = false,
    escaped = false;
  for (const char of source) {
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === '{' || char === '[') requireV2(++depth <= 16);
    else if (char === '}' || char === ']') requireV2(--depth >= 0);
  }
  requireV2(!quoted && depth === 0);
  const value = schema.parse(JSON.parse(source));
  requireV2(source === JSON.stringify(value) || source === JSON.stringify(value, null, 2) + '\n');
  return value;
}
function verifyHash(bytes: Uint8Array, expected: string) {
  requireV2(
    hash.safeParse(expected).success &&
      timingSafeEqual(Buffer.from(digest(bytes), 'hex'), Buffer.from(expected, 'hex')),
    'UPSTREAM_V2_HASH',
  );
}
type RequestBaseV2 = Readonly<{
  schemaVersion: 2;
  requestId: string;
  releaseId: string;
  billokSha: string;
  expiresAt: number;
  consumed: boolean;
}>;
function verifyRequest(
  doc: { schemaVersion: 2; requestId: string; releaseId: string; billokSha: string },
  request: RequestBaseV2,
  build: string,
  now: number,
) {
  requireV2(
    request.schemaVersion === 2 &&
      doc.requestId === request.requestId &&
      doc.releaseId === request.releaseId &&
      doc.billokSha === request.billokSha &&
      doc.billokSha === build &&
      !request.consumed &&
      Number.isSafeInteger(now) &&
      Number.isSafeInteger(request.expiresAt) &&
      now < request.expiresAt,
    'UPSTREAM_V2_REQUEST',
  );
}
export function validateAnalysisV2(
  bytes: Uint8Array,
  expectedHash: string,
  request: RequestBaseV2 & {
    upstreamShas: readonly string[];
    existingCards: readonly { cardId: string; upstreamShas: readonly string[] }[];
  },
  build: string,
  now: number,
) {
  requireV2(bytes.length > 0 && bytes.length <= ANALYSIS_MAX_BYTES, 'UPSTREAM_V2_SIZE');
  verifyHash(bytes, expectedHash);
  const doc = decodeStrict(bytes, analysisDocument);
  verifyRequest(doc, request, build, now);
  const all = doc.items.flatMap((c) => validateCardV2(c).upstreamShas);
  requireV2(all.length <= ANALYSIS_MAX_SHAS && sameSet(all, request.upstreamShas), 'UPSTREAM_V2_SHA_SET');
  const byId = new Map(doc.items.map((c) => [decisionCardId(doc.releaseId, c.upstreamShas), c]));
  for (const card of request.existingCards)
    requireV2(sameSet(byId.get(card.cardId)?.upstreamShas ?? [], card.upstreamShas), 'UPSTREAM_V2_GROUP');
  return { ...doc, sha256: expectedHash };
}
export const approvedScopeV2Schema = z
  .strictObject({
    analysisRevision: revision.min(1),
    units: z
      .array(z.strictObject({ unitId: hash, definitionHash: hash }))
      .min(1)
      .max(100),
  })
  .refine(
    (scope) =>
      unique(scope.units.map((unit) => unit.unitId)) &&
      scope.units.every((u, i) => i === 0 || scope.units[i - 1]!.unitId < u.unitId),
  );
export type ApprovedScopeV2 = z.infer<typeof approvedScopeV2Schema>;
export type DecisionV2 = (typeof DECISIONS_V2)[number];
export function scopeHashV2(scope: ApprovedScopeV2 | null) {
  return scope === null
    ? null
    : digest(JSON.stringify(['billok-upstream-approved-scope-v2', approvedScopeV2Schema.parse(scope)]));
}
export function validateApprovedScopeV2(
  decision: DecisionV2,
  scope: ApprovedScopeV2 | null,
  analysis: AnalysisCardV2,
  currentAnalysisRevision: number,
) {
  requireV2(DECISIONS_V2.includes(decision));
  if (decision !== 'accepted' && decision !== 'accepted_partial') {
    requireV2(scope === null, 'UPSTREAM_V2_SCOPE');
    return;
  }
  const checked = approvedScopeV2Schema.parse(scope);
  const card = validateCardV2(analysis);
  requireV2(checked.analysisRevision === currentAnalysisRevision, 'UPSTREAM_V2_SCOPE');
  for (const entry of checked.units) {
    const unit = card.componentsV2.find((u) => u.unitId === entry.unitId);
    requireV2(
      unit && unit.proposedAction === 'adopt' && entry.definitionHash === unitDefinitionHashV2(unit),
      'UPSTREAM_V2_SCOPE',
    );
  }
  requireV2((decision === 'accepted') === (checked.units.length === card.componentsV2.length), 'UPSTREAM_V2_SCOPE');
}
const reviewItem = z.strictObject({
  cardId: hash,
  upstreamShas: shas,
  expectedAnalysisRevision: revision.min(1),
  expectedDecisionRevision: revision,
  previousDecision: z.enum(DECISIONS_V2),
  previousScopeHash: hash.nullable(),
  newDecision: z.enum(DECISIONS_V2),
  proposedScope: approvedScopeV2Schema.nullable(),
  comment: text(2000, true),
});
const reviewDocument = z.strictObject({
  schemaVersion: z.literal(2),
  documentType: z.literal('billok-upstream-decision-review'),
  requestId,
  releaseId,
  billokSha: sha,
  items: z.array(reviewItem).min(1).max(100),
});
export type ExpectedReviewCardV2 = Readonly<{
  cardId: string;
  analysisRevision: number;
  decisionRevision: number;
  decision: DecisionV2;
  approvedScope: ApprovedScopeV2 | null;
  analysis: AnalysisCardV2;
}>;
export function validateDecisionReviewV2(
  bytes: Uint8Array,
  expectedHash: string,
  request: RequestBaseV2 & {
    expectedCards: readonly ExpectedReviewCardV2[];
  },
  build: string,
  now: number,
) {
  requireV2(bytes.length > 0 && bytes.length <= ANALYSIS_MAX_BYTES, 'UPSTREAM_V2_SIZE');
  verifyHash(bytes, expectedHash);
  const doc = decodeStrict(bytes, reviewDocument);
  verifyRequest(doc, request, build, now);
  requireV2(
    sameSet(
      doc.items.map((item) => item.cardId),
      request.expectedCards.map((card) => card.cardId),
    ),
    'UPSTREAM_V2_REVIEW_SET',
  );
  for (const item of doc.items) {
    const expected = request.expectedCards.find((c) => c.cardId === item.cardId)!;
    requireV2(
      item.cardId === decisionCardId(doc.releaseId, item.upstreamShas) &&
        sameSet(item.upstreamShas, expected.analysis.upstreamShas) &&
        item.expectedAnalysisRevision === expected.analysisRevision &&
        item.expectedDecisionRevision === expected.decisionRevision &&
        item.previousDecision === expected.decision &&
        item.previousScopeHash === scopeHashV2(expected.approvedScope),
      'UPSTREAM_V2_REVIEW_CONFLICT',
    );
    validateApprovedScopeV2(item.newDecision, item.proposedScope, expected.analysis, expected.analysisRevision);
  }
  // Caller must still recheck live revisions under lock and redeem exact Passkey proof.
  return { ...doc, sha256: expectedHash };
}

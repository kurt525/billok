import { z } from 'zod';
import { isAnalysisReleaseId, RECOMMENDATIONS } from './upstream-analysis-contract';
import { DECISIONS, IMPLEMENTATION_STATES, decisionCardId } from './upstream-review-decisions';
import { EXPORT_MAX_BYTES } from './upstream-envelope';

const sha = z.string().regex(/^[a-f0-9]{40}$/u);
const hash = z.string().regex(/^[a-f0-9]{64}$/u);
const revision = z.number().int().min(0).max(2147483647);
const pr = z.number().int().positive().max(2147483647);
const time = z.string().datetime({ offset: true });
const description = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine((v) => !v.includes('\0'));
const item = z.strictObject({
  cardId: hash,
  upstreamShas: z.array(sha).min(1).max(1000),
  upstreamPullRequests: z.array(pr).max(1000),
  billokSha: sha,
  analysisRevision: revision.min(1),
  titleRu: description(180),
  descriptionRu: description(3000),
  billokStateRu: description(3000),
  evidenceRu: description(6000),
  benefitRu: description(2000),
  risksRu: description(2000),
  componentsRu: description(2000),
  migrationRu: description(2000),
  recommendation: z.enum(RECOMMENDATIONS),
  recommendationReasonRu: description(3000),
  decision: z.enum(DECISIONS),
  comment: description(2000),
  decisionRevision: revision,
  decisionChangedAt: z.union([z.literal('-'), time]),
  implementationState: z.enum(IMPLEMENTATION_STATES),
  linkedTask: z
    .string()
    .max(40)
    .regex(/^(?:-|TASK-BILLOK-\d{3,})$/u),
  linkedPullRequest: pr.nullable(),
});
const pending = z.strictObject({
  sha,
  upstreamSubject: z
    .string()
    .max(1000)
    .refine((v) => !v.includes('\0')),
  upstreamPr: pr.nullable(),
  late: z.boolean(),
  decision: z.literal('pending'),
  analysisRevision: z.literal(0),
  decisionRevision: z.literal(0),
});
const schema = z.strictObject({
  schemaVersion: z.literal(1),
  documentType: z.literal('billok-upstream-decisions'),
  releaseId: z.string().refine(isAnalysisReleaseId),
  startDate: z.string(),
  endDate: z.string(),
  exportedAt: time,
  items: z.array(item).max(1000),
  awaitingAnalysis: z.array(pending).max(1000),
});

// The signing worker accepts only the internal snapshot format. No coercion,
// arbitrary fields, duplicates, nested commands, or unrelated payloads.
// Serialization must exactly match the trusted server's JSON builder.
export function validateDecisionSnapshot(bytes: Uint8Array) {
  if (!bytes.length || bytes.length > EXPORT_MAX_BYTES) throw new Error('EXPORT_CONTRACT');
  const source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  const raw: unknown = JSON.parse(source);
  if (JSON.stringify(raw, null, 2) + '\n' !== source) throw new Error('EXPORT_CONTRACT');
  const value = schema.parse(raw);
  if (value.releaseId === 'initial') {
    if (value.startDate !== '-' || value.endDate !== '-') throw new Error('EXPORT_PERIOD');
  } else {
    const end = new Date(value.releaseId + 'T00:00:00Z');
    end.setUTCDate(end.getUTCDate() + 6);
    if (value.startDate !== value.releaseId || value.endDate !== end.toISOString().slice(0, 10))
      throw new Error('EXPORT_PERIOD');
  }
  const shas = new Set<string>();
  const add = (value: string) => {
    if (shas.has(value) || shas.size >= 1000) throw new Error('EXPORT_SHA_SET');
    shas.add(value);
  };
  for (const card of value.items) {
    if (
      card.cardId !== decisionCardId(value.releaseId, card.upstreamShas) ||
      new Set(card.upstreamPullRequests).size !== card.upstreamPullRequests.length ||
      (card.decisionRevision === 0 &&
        (card.decision !== 'pending' || card.comment !== '-' || card.decisionChangedAt !== '-')) ||
      (card.decisionRevision > 0 && card.decisionChangedAt === '-')
    )
      throw new Error('EXPORT_CARD');
    card.upstreamShas.forEach(add);
  }
  value.awaitingAnalysis.forEach((row) => add(row.sha));
  return value;
}

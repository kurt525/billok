import { createHash } from 'node:crypto';
import { z } from 'zod';
import { RECOMMENDATIONS, isAnalysisReleaseId } from './upstream-analysis-contract';
import { decisionCardId, IMPLEMENTATION_STATES } from './upstream-review-decisions';
import { EXPORT_MAX_BYTES } from './upstream-envelope';
import {
  analysisCardV2Schema,
  approvedScopeV2Schema,
  DECISIONS_V2,
  scopeHashV2,
  validateApprovedScopeV2,
  validateCardV2,
} from './upstream-v2-contract';

const sha = z.string().regex(/^[a-f0-9]{40}$/u);
const hash = z.string().regex(/^[a-f0-9]{64}$/u);
const positive = z.number().int().min(1).max(2147483647);
const revision = z.number().int().min(0).max(2147483647);
const time = z.string().datetime({ offset: true });
const text = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine((v) => !v.includes('\0'));
const shas = z.array(sha).min(1).max(1000);
const decision = z.enum(DECISIONS_V2);
const scope = approvedScopeV2Schema.nullable();
const taskId = z
  .string()
  .max(40)
  .regex(/^TASK-BILLOK-\d{3,}$/u);
const legacyAnalysis = z.strictObject({
  upstreamShas: shas,
  titleRu: text(180),
  descriptionRu: text(3000),
  billokStateRu: text(3000),
  evidenceRu: text(6000),
  benefitRu: text(2000),
  risksRu: text(2000),
  componentsRu: text(2000),
  migrationRu: text(2000),
  recommendation: z.enum(RECOMMENDATIONS),
  recommendationReasonRu: text(3000),
});
const analysisHistory = z.discriminatedUnion('schemaVersion', [
  z.strictObject({ schemaVersion: z.literal(1), revision: positive, billokSha: sha, analysis: legacyAnalysis }),
  z.strictObject({ schemaVersion: z.literal(2), revision: positive, billokSha: sha, analysis: analysisCardV2Schema }),
]);
const decisionEvent = z.strictObject({
  revision: positive,
  previous: decision,
  value: decision,
  previousComment: text(2000),
  comment: text(2000),
  analysisRevision: positive,
  previousScope: scope,
  approvedScope: scope,
  changedAt: time,
});
// Fixed job names from the existing required workflow. The collector/server
// must establish these facts independently; a signed export does not prove CI.
export const REQUIRED_BILLOK_CI_JOBS = [
  'Code quality and types',
  'Unit tests (Vitest)',
  'Mobile Chromium (320–720 px)',
  'BillOK mobile PWA tests',
  'Coverage regression (%)',
] as const;
const ci = z.strictObject({
  runId: z.string().regex(/^[1-9][0-9]{0,19}$/u),
  headSha: sha,
  jobs: z.array(z.strictObject({ name: z.enum(REQUIRED_BILLOK_CI_JOBS), conclusion: z.literal('success') })).length(5),
});
const evidence = z.strictObject({
  declarationHash: hash,
  mainCi: ci.nullable(),
  deploymentReceiptHash: hash.nullable(),
});
const event = z.strictObject({
  revision: positive,
  state: z.enum(IMPLEMENTATION_STATES),
  pullRequest: positive.nullable(),
  observedStatus: z.enum(['issue_open', 'issue_closed', 'pr_draft', 'pr_open', 'pr_closed', 'pr_merged']),
  prHeadSha: sha.nullable(),
  mergedSha: sha.nullable(),
  deployedSha: sha.nullable(),
  deployedVersion: z
    .string()
    .max(32)
    .regex(/^[1-9]\d*\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u)
    .nullable(),
  deployedAt: time.nullable(),
  evidence,
  evidenceHash: hash,
  observedAt: time,
});
const link = z.strictObject({
  id: hash,
  analysisRevision: positive,
  decisionRevision: positive,
  taskId,
  issueNumber: positive,
  scope: approvedScopeV2Schema,
  scopeHash: hash,
  createdAt: time,
  events: z.array(event).min(1).max(1000),
});
const card = z.strictObject({
  cardId: hash,
  upstreamShas: shas,
  upstreamPullRequests: z.array(positive).max(1000),
  analysisRevision: positive,
  analyses: z.array(analysisHistory).min(1).max(1000),
  decision,
  comment: text(2000),
  decisionRevision: revision,
  decisionChangedAt: z.union([time, z.literal('-')]),
  approvedScope: scope,
  decisionHistory: z.array(decisionEvent).max(1000),
  implementationState: z.enum(IMPLEMENTATION_STATES),
  linkedTask: z.union([taskId, z.literal('-')]),
  linkedPullRequest: positive.nullable(),
  adoptedSha: sha.nullable(),
  links: z.array(link).max(1000),
});
const pending = z.strictObject({
  sha,
  upstreamSubject: z
    .string()
    .max(1000)
    .refine((v) => !v.includes('\0')),
  upstreamPr: positive.nullable(),
  late: z.boolean(),
  decision: z.literal('pending'),
  analysisRevision: z.literal(0),
  decisionRevision: z.literal(0),
});
const snapshot = z.strictObject({
  schemaVersion: z.literal(2),
  documentType: z.literal('billok-upstream-decisions'),
  releaseId: z.string().refine(isAnalysisReleaseId),
  startDate: z.string(),
  endDate: z.string(),
  exportedAt: time,
  items: z.array(card).max(1000),
  awaitingAnalysis: z.array(pending).max(1000),
});
export type DecisionSnapshotV2 = z.infer<typeof snapshot>;
const snapshotSource = snapshot.extend({
  items: z
    .array(
      card.omit({
        implementationState: true,
        linkedTask: true,
        linkedPullRequest: true,
        adoptedSha: true,
      }),
    )
    .max(1000),
});

// Construct the wire snapshot in the strict canonical order. Projection fields
// can only be derived from its verified history, never supplied by a caller.
export function encodeDecisionSnapshotV2(input: unknown) {
  const source = snapshotSource.parse(input);
  const value = snapshot.parse({
    ...source,
    items: source.items.map((c) => ({ ...c, ...projectImplementationV2(c) })),
  });
  const bytes = Buffer.from(JSON.stringify(value, null, 2) + '\n', 'utf8');
  validateDecisionSnapshotV2(bytes);
  return bytes;
}
type Link = z.infer<typeof link>;
type Evidence = z.infer<typeof evidence>;
function requireExport(ok: unknown, code = 'EXPORT_V2_CONTRACT'): asserts ok {
  if (!ok) throw new Error(code);
}
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export function implementationLinkIdV2(cardId: string, issueNumber: number, task: string, scopeHash: string) {
  return digest(['billok-upstream-link-v2', cardId, issueNumber, task, scopeHash]);
}
export function implementationEvidenceHashV2(value: Evidence) {
  const parsed = evidence.parse(value);
  return digest(['billok-upstream-implementation-evidence-v2', parsed]);
}
function unique<T>(values: readonly T[]) {
  return new Set(values).size === values.length;
}
function sameSet<T>(a: readonly T[], b: readonly T[]) {
  return unique(a) && unique(b) && a.length === b.length && a.every((v) => b.includes(v));
}
// Legacy summary fields are derived, never trusted. Use the current explicit
// approval, or the latest historical explicit approval after withdrawal.
// A new scope may be incomplete while historical deployments remain recorded.
// Each PR event must cover the entire immutable link scope; split declarations
// into separate links for PRs that implement different subsets of a task.
export function projectImplementationV2(c: Pick<z.infer<typeof card>, 'approvedScope' | 'decisionHistory' | 'links'>) {
  const target = c.approvedScope ?? c.decisionHistory.findLast((h) => h.approvedScope !== null)?.approvedScope;
  const key = (u: { unitId: string; definitionHash: string }) => u.unitId + ':' + u.definitionHash;
  const required = new Set(target?.units.map(key) ?? []);
  const covered = new Set<string>();
  const tasks = new Set<string>();
  const prs = new Set<number>();
  const deployments = new Set<string>();
  for (const l of c.links) {
    const matching = l.scope.units.map(key).filter((u) => required.has(u));
    if (!matching.length) continue;
    tasks.add(l.taskId);
    for (const e of l.events) {
      if (e.pullRequest !== null) prs.add(e.pullRequest);
      if (e.state === 'deployed' && e.deployedSha !== null) {
        matching.forEach((u) => covered.add(u));
        deployments.add(e.deployedSha);
      }
    }
  }
  const complete = required.size > 0 && covered.size === required.size;
  const implementationState = complete
    ? 'deployed'
    : prs.size
      ? 'in_progress'
      : tasks.size
        ? 'task_created'
        : 'not_started';
  return {
    implementationState,
    linkedTask: tasks.size === 1 ? [...tasks][0]! : '-',
    linkedPullRequest: prs.size === 1 ? [...prs][0]! : null,
    adoptedSha: complete && deployments.size === 1 ? [...deployments][0]! : null,
  } as const;
}
function validateLink(
  row: Link,
  cardId: string,
  history: readonly z.infer<typeof decisionEvent>[],
  exportedAt: number,
) {
  const approved = history[row.decisionRevision - 1];
  requireExport(
    approved?.approvedScope &&
      approved.analysisRevision === row.analysisRevision &&
      row.scope.analysisRevision === row.analysisRevision &&
      row.scope.units.every((u) =>
        approved.approvedScope?.units.some((a) => a.unitId === u.unitId && a.definitionHash === u.definitionHash),
      ) &&
      row.scopeHash === scopeHashV2(row.scope) &&
      row.id === implementationLinkIdV2(cardId, row.issueNumber, row.taskId, row.scopeHash),
    'EXPORT_V2_LINK_SCOPE',
  );
  requireExport(Date.parse(row.createdAt) >= Date.parse(approved.changedAt) && Date.parse(row.createdAt) <= exportedAt);
  let previous = Date.parse(row.createdAt);
  for (const [i, e] of row.events.entries()) {
    const observed = Date.parse(e.observedAt);
    requireExport(
      e.revision === i + 1 &&
        observed >= previous &&
        observed <= exportedAt &&
        e.evidenceHash === implementationEvidenceHashV2(e.evidence),
    );
    previous = observed;
    const issue = e.observedStatus === 'issue_open' || e.observedStatus === 'issue_closed';
    requireExport(
      issue
        ? e.pullRequest === null && e.prHeadSha === null && e.mergedSha === null && e.state === 'task_created'
        : e.pullRequest !== null && e.prHeadSha !== null && e.state !== 'not_started' && e.state !== 'task_created',
    );
    requireExport((e.observedStatus === 'pr_merged') === (e.mergedSha !== null));
    if (e.evidence.mainCi) {
      requireExport(
        e.mergedSha === e.evidence.mainCi.headSha &&
          sameSet(
            e.evidence.mainCi.jobs.map((j) => j.name),
            REQUIRED_BILLOK_CI_JOBS,
          ),
        'EXPORT_V2_CI',
      );
    }
    if (e.state === 'deployed') {
      requireExport(
        e.observedStatus === 'pr_merged' &&
          e.deployedSha !== null &&
          e.deployedSha === e.mergedSha &&
          e.deployedVersion !== null &&
          e.deployedAt !== null &&
          Date.parse(e.deployedAt) <= observed &&
          e.evidence.mainCi !== null &&
          e.evidence.deploymentReceiptHash !== null,
        'EXPORT_V2_DEPLOYMENT',
      );
    } else
      requireExport(
        e.deployedSha === null &&
          e.deployedVersion === null &&
          e.deployedAt === null &&
          e.evidence.deploymentReceiptHash === null,
        'EXPORT_V2_DEPLOYMENT',
      );
  }
}
// Pure signing boundary: strict schema and cross-reference checks only.
// Actual GitHub, CI, deployment and owner authorization belong to the server.
export function validateDecisionSnapshotV2(bytes: Uint8Array): DecisionSnapshotV2 {
  requireExport(bytes.length > 0 && bytes.length <= EXPORT_MAX_BYTES);
  const source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  let depth = 0,
    quoted = false,
    escaped = false;
  for (const ch of source) {
    if (quoted) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') quoted = false;
    } else if (ch === '"') quoted = true;
    else if (ch === '[' || ch === '{') requireExport(++depth <= 16);
    else if (ch === ']' || ch === '}') requireExport(--depth >= 0);
  }
  requireExport(!quoted && depth === 0);
  const value = snapshot.parse(JSON.parse(source));
  requireExport(source === JSON.stringify(value, null, 2) + '\n');
  if (value.releaseId === 'initial') requireExport(value.startDate === '-' && value.endDate === '-');
  else {
    const end = new Date(value.releaseId + 'T00:00:00Z');
    end.setUTCDate(end.getUTCDate() + 6);
    requireExport(value.startDate === value.releaseId && value.endDate === end.toISOString().slice(0, 10));
  }
  const seen = new Set<string>(),
    exportedAt = Date.parse(value.exportedAt);
  const add = (s: string) => {
    requireExport(!seen.has(s) && seen.size < 1000);
    seen.add(s);
  };
  for (const c of value.items) {
    requireExport(c.cardId === decisionCardId(value.releaseId, c.upstreamShas) && unique(c.upstreamPullRequests));
    c.upstreamShas.forEach(add);
    requireExport(c.analyses.length === c.analysisRevision && c.decisionHistory.length === c.decisionRevision);
    for (const [i, a] of c.analyses.entries()) {
      requireExport(a.revision === i + 1 && sameSet(a.analysis.upstreamShas, c.upstreamShas));
      if (a.schemaVersion === 2) validateCardV2(a.analysis);
    }
    let previous: z.infer<typeof decisionEvent> | undefined;
    for (const [i, h] of c.decisionHistory.entries()) {
      requireExport(
        h.revision === i + 1 &&
          h.previous === (previous?.value ?? 'pending') &&
          h.previousComment === (previous?.comment ?? '-') &&
          scopeHashV2(h.previousScope) === scopeHashV2(previous?.approvedScope ?? null) &&
          Date.parse(h.changedAt) <= exportedAt &&
          (!previous || Date.parse(h.changedAt) >= Date.parse(previous.changedAt)),
      );
      const a = c.analyses[h.analysisRevision - 1];
      requireExport(a);
      if (a.schemaVersion === 2) validateApprovedScopeV2(h.value, h.approvedScope, a.analysis, a.revision);
      else requireExport(h.value !== 'accepted_partial' && h.approvedScope === null);
      previous = h;
    }
    requireExport(
      c.decision === (previous?.value ?? 'pending') &&
        c.comment === (previous?.comment ?? '-') &&
        c.decisionChangedAt === (previous?.changedAt ?? '-') &&
        scopeHashV2(c.approvedScope) === scopeHashV2(previous?.approvedScope ?? null),
    );
    requireExport(unique(c.links.map((l) => l.id)));
    for (const l of c.links) validateLink(l, c.cardId, c.decisionHistory, exportedAt);
    const projection = projectImplementationV2(c);
    requireExport(
      c.implementationState === projection.implementationState &&
        c.linkedTask === projection.linkedTask &&
        c.linkedPullRequest === projection.linkedPullRequest &&
        c.adoptedSha === projection.adoptedSha,
      'EXPORT_V2_PROJECTION',
    );
  }
  value.awaitingAnalysis.forEach((r) => add(r.sha));
  return value;
}

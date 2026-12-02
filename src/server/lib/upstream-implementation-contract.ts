import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { z } from 'zod';
import { isAnalysisReleaseId } from './upstream-analysis-contract';
import { decisionCardId } from './upstream-review-decisions';
import { REQUIRED_BILLOK_CI_JOBS } from './upstream-v2-export-contract';
import {
  approvedScopeV2Schema,
  validateApprovedScopeV2,
  validateCardV2,
  unitDefinitionHashV2,
  unitIdV2,
  type DecisionV2,
} from './upstream-v2-contract';

export const IMPLEMENTATION_PATH = '/run/billok-upstream/implementation.json';
export const IMPLEMENTATION_MAX_BYTES = 16 * 1024 * 1024;
export const BILLOK_REPOSITORY = 'kurt525/billok';
const sha = z.string().regex(/^[a-f0-9]{40}$/u);
const hash = z.string().regex(/^[a-f0-9]{64}$/u);
const positive = z.number().int().min(1).max(2147483647);
const timestamp = z.string().datetime({ offset: true });
const taskId = z
  .string()
  .max(40)
  .regex(/^TASK-BILLOK-\d{3,}$/u);
const componentKey = z
  .string()
  .max(120)
  .regex(/^[a-z0-9][a-z0-9._:/@-]*$/u);
const sortedUnique = (values: readonly string[]) => values.every((v, i) => i === 0 || values[i - 1]! < v);
const shas = z.array(sha).min(1).max(1000).refine(sortedUnique);
const unit = z.strictObject({
  unitId: hash,
  definitionHash: hash,
  componentKey,
  upstreamShas: shas,
});
const declarationSchema = z.strictObject({
  schemaVersion: z.literal(1),
  documentType: z.literal('billok-upstream-link'),
  repository: z.literal(BILLOK_REPOSITORY),
  taskId,
  issueNumber: positive,
  releaseId: z.string().refine(isAnalysisReleaseId),
  cardId: hash,
  upstreamShas: shas,
  selectedShas: shas,
  mode: z.enum(['full', 'partial']),
  units: z.array(unit).min(1).max(100),
});
export type ImplementationDeclaration = z.infer<typeof declarationSchema>;
function requireImplementation(ok: unknown, code: string): asserts ok {
  if (!ok) throw new Error(code);
}
export function parseImplementationDeclaration(input: unknown): ImplementationDeclaration {
  const d = declarationSchema.parse(input);
  const selected = [...new Set(d.units.flatMap((u) => u.upstreamShas))].sort();
  requireImplementation(
    d.cardId === decisionCardId(d.releaseId, d.upstreamShas) &&
      sortedUnique(d.units.map((u) => u.unitId)) &&
      d.units.every((u) => u.unitId === unitIdV2(u.upstreamShas, u.componentKey)) &&
      selected.every((s) => d.upstreamShas.includes(s)) &&
      JSON.stringify(selected) === JSON.stringify(d.selectedShas),
    'IMPLEMENTATION_DECLARATION_SCOPE',
  );
  return d;
}
// All declaration fields are ASCII. Recursively sorted keys define an
// interoperable digest independent of GitHub JSON formatting or property order.
function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value !== null && typeof value === 'object') {
    const row = value as Record<string, unknown>;
    return (
      '{' +
      Object.keys(row)
        .sort()
        .map((k) => JSON.stringify(k) + ':' + canonical(row[k]))
        .join(',') +
      '}'
    );
  }
  return JSON.stringify(value);
}
export function implementationDeclarationHash(value: unknown) {
  return createHash('sha256')
    .update(canonical(parseImplementationDeclaration(value)))
    .digest('hex');
}
const ciSchema = z.strictObject({
  runId: z.string().regex(/^[1-9][0-9]{0,19}$/u),
  headSha: sha,
  jobs: z.array(z.strictObject({ name: z.enum(REQUIRED_BILLOK_CI_JOBS), conclusion: z.literal('success') })).length(5),
});
const prSchema = z.strictObject({
  number: positive,
  repository: z.literal(BILLOK_REPOSITORY),
  baseRef: z.literal('main'),
  headSha: sha,
  baseSha: sha,
  status: z.enum(['pr_draft', 'pr_open', 'pr_closed', 'pr_merged']),
  mergedSha: sha.nullable(),
  declarationHash: hash,
  mainCi: ciSchema.nullable(),
});
const observationSchema = z.strictObject({
  declaration: declarationSchema,
  issueStatus: z.enum(['issue_open', 'issue_closed']),
  pullRequests: z.array(prSchema).max(1000),
});
const snapshotSchema = z.strictObject({
  schemaVersion: z.literal(1),
  documentType: z.literal('billok-upstream-implementation'),
  repository: z.literal(BILLOK_REPOSITORY),
  checkedAt: timestamp,
  billokSha: sha,
  observations: z.array(observationSchema).max(1000),
});
export type ImplementationSnapshot = ReturnType<typeof parseImplementationSnapshot>;
export type ImplementationObservation = z.infer<typeof observationSchema>;
export function parseImplementationSnapshot(bytes: Uint8Array, now = new Date()) {
  requireImplementation(bytes.length > 0 && bytes.length <= IMPLEMENTATION_MAX_BYTES, 'IMPLEMENTATION_SIZE');
  const source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  // Canonical compact sorted-key JSON (plus newline) rejects duplicate keys
  // and bounds nesting before parsing. No arbitrary paths or URLs in this schema.
  let depth = 0,
    quoted = false,
    escaped = false;
  for (const ch of source) {
    if (quoted) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') quoted = false;
    } else if (ch === '"') quoted = true;
    else if (ch === '{' || ch === '[') requireImplementation(++depth <= 16, 'IMPLEMENTATION_DEPTH');
    else if (ch === '}' || ch === ']') requireImplementation(--depth >= 0, 'IMPLEMENTATION_DEPTH');
  }
  requireImplementation(!quoted && depth === 0, 'IMPLEMENTATION_DEPTH');
  const raw: unknown = JSON.parse(source);
  requireImplementation(source === canonical(raw) + '\n', 'IMPLEMENTATION_CANONICAL');
  const value = snapshotSchema.parse(raw);
  requireImplementation(Date.parse(value.checkedAt) <= now.getTime() + 60000, 'IMPLEMENTATION_FUTURE');
  const seen = new Set<string>();
  const issues = new Map<number, string>();
  const prs = new Map<number, string>();
  let total = 0;
  for (const row of value.observations) {
    const d = parseImplementationDeclaration(row.declaration);
    const digest = implementationDeclarationHash(d);
    const issue = canonical([d.taskId, row.issueStatus]);
    requireImplementation(
      !seen.has(digest) && (!issues.has(d.issueNumber) || issues.get(d.issueNumber) === issue),
      'IMPLEMENTATION_DUPLICATE',
    );
    seen.add(digest);
    issues.set(d.issueNumber, issue);
    const localPrs = new Set<number>();
    for (const pr of row.pullRequests) {
      const identity = canonical([
        pr.repository,
        pr.baseRef,
        pr.baseSha,
        pr.headSha,
        pr.status,
        pr.mergedSha,
        pr.mainCi,
      ]);
      requireImplementation(
        ++total <= 1000 &&
          !localPrs.has(pr.number) &&
          (!prs.has(pr.number) || prs.get(pr.number) === identity) &&
          pr.declarationHash === digest,
        'IMPLEMENTATION_PR_IDENTITY',
      );
      localPrs.add(pr.number);
      prs.set(pr.number, identity);
      requireImplementation((pr.status === 'pr_merged') === (pr.mergedSha !== null), 'IMPLEMENTATION_MERGE');
      if (pr.mainCi) {
        const jobs = pr.mainCi.jobs.map((j) => j.name);
        requireImplementation(
          pr.mergedSha === pr.mainCi.headSha && new Set(jobs).size === REQUIRED_BILLOK_CI_JOBS.length,
          'IMPLEMENTATION_CI',
        );
      }
    }
  }
  return { ...value, snapshotHash: createHash('sha256').update(bytes).digest('hex') };
}
export function encodeImplementationSnapshot(value: unknown) {
  const bytes = Buffer.from(canonical(value) + '\n', 'utf8');
  parseImplementationSnapshot(bytes);
  return bytes;
}
export async function readImplementationSnapshot(expectedUid: number, path = IMPLEMENTATION_PATH) {
  requireImplementation(Number.isSafeInteger(expectedUid) && expectedUid >= 0, 'IMPLEMENTATION_UID');
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await file.stat();
    const trusted = (s: typeof before) =>
      s.isFile() &&
      s.nlink === 1 &&
      s.uid === expectedUid &&
      (s.mode & 0o027) === 0 &&
      s.size > 0 &&
      s.size <= IMPLEMENTATION_MAX_BYTES;
    requireImplementation(trusted(before), 'IMPLEMENTATION_FILE');
    const bytes = Buffer.alloc(before.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const part = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!part.bytesRead) break;
      offset += part.bytesRead;
    }
    const after = await file.stat();
    requireImplementation(
      trusted(after) &&
        offset === before.size &&
        before.size === after.size &&
        before.mtimeMs === after.mtimeMs &&
        before.ctimeMs === after.ctimeMs &&
        before.ino === after.ino &&
        before.dev === after.dev,
      'IMPLEMENTATION_CHANGED',
    );
    return parseImplementationSnapshot(bytes.subarray(0, offset));
  } finally {
    await file.close();
  }
}

// GitHub data is never approval. For a NEW link the caller must load the
// current decision and matching immutable event under lock, then supply the
// referenced V2 analysis revision (not the newest unrelated analysis).
export function authorizedImplementationScope(
  declaration: ImplementationDeclaration,
  analysis: unknown,
  analysisRevision: number,
  decision: DecisionV2,
  approvedScope: unknown,
) {
  const d = parseImplementationDeclaration(declaration);
  const a = validateCardV2(analysis);
  const scope = approvedScopeV2Schema.parse(approvedScope);
  validateApprovedScopeV2(decision, scope, a, analysisRevision);
  requireImplementation(
    JSON.stringify([...a.upstreamShas].sort()) === JSON.stringify(d.upstreamShas) &&
      (d.mode === 'full') === (d.units.length === a.componentsV2.length),
    'IMPLEMENTATION_APPROVAL_CARD',
  );
  for (const u of d.units) {
    const unit = a.componentsV2.find((v) => v.unitId === u.unitId);
    requireImplementation(
      unit &&
        unit.componentKey === u.componentKey &&
        JSON.stringify([...unit.upstreamShas].sort()) === JSON.stringify(u.upstreamShas) &&
        unitDefinitionHashV2(unit) === u.definitionHash &&
        scope.units.some((v) => v.unitId === u.unitId && v.definitionHash === u.definitionHash),
      'IMPLEMENTATION_NOT_APPROVED',
    );
  }
  return approvedScopeV2Schema.parse({
    analysisRevision,
    units: d.units.map(({ unitId, definitionHash }) => ({ unitId, definitionHash })),
  });
}

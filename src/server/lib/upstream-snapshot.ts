import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { isAnalysisReleaseId } from './upstream-analysis-contract';

export const SNAPSHOT_MAX_BYTES = 16 * 1024 * 1024;
export const SNAPSHOT_PATH = '/run/billok-upstream/snapshot.json';
const sha = z.string().regex(/^[a-f0-9]{40}$/u);
const timestamp = z.string().datetime({ offset: true });
const row = z.strictObject({
  sha,
  upstreamPr: z.number().int().positive().max(2147483647).nullable(),
  upstreamSubject: z
    .string()
    .max(1000)
    .refine((s) => !s.includes('\0')),
  committedAt: timestamp,
  discoveredAt: timestamp,
  late: z.boolean(),
});
const week = z.strictObject({
  releaseId: z.string().refine((s) => s !== 'initial' && isAnalysisReleaseId(s)),
  endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/u),
  checkedAt: timestamp.nullable(),
  items: z.array(row).max(1000),
});
const schema = z.strictObject({
  schemaVersion: z.literal(1),
  documentType: z.literal('billok-upstream-discovery'),
  checkedAt: timestamp,
  upstreamSha: sha,
  billokSha: sha,
  weeks: z.array(week).min(1).max(520),
});

export function moscowWeek(date: Date) {
  const local = new Date(date.getTime() + 3 * 3600000);
  local.setUTCDate(local.getUTCDate() - ((local.getUTCDay() + 1) % 7));
  return local.toISOString().slice(0, 10);
}
export function addDays(day: string, n: number) {
  const date = new Date(day + 'T00:00:00Z');
  date.setUTCDate(date.getUTCDate() + n);
  return date.toISOString().slice(0, 10);
}

export function parseDiscoverySnapshot(bytes: Uint8Array, now = new Date()) {
  if (!bytes.length || bytes.length > SNAPSHOT_MAX_BYTES) throw new Error('SNAPSHOT_SIZE');
  const raw: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes));
  const result = schema.parse(raw);
  const check = new Date(result.checkedAt);
  if (check.getTime() > now.getTime() + 60000) throw new Error('SNAPSHOT_FUTURE');
  const closed = addDays(moscowWeek(check), -7);
  const seen = new Set<string>();
  const releases = new Set<string>();
  for (const w of result.weeks) {
    if (releases.has(w.releaseId) || w.endDate !== addDays(w.releaseId, 6)) throw new Error('SNAPSHOT_WEEK');
    releases.add(w.releaseId);
    if (w.checkedAt && (new Date(w.checkedAt) > check || moscowWeek(new Date(w.checkedAt)) <= w.releaseId))
      throw new Error('SNAPSHOT_CHECK');
    if (w.releaseId === closed && w.checkedAt !== result.checkedAt) throw new Error('SNAPSHOT_CHECK');
    for (const item of w.items) {
      if (
        seen.has(item.sha) ||
        seen.size >= 10000 ||
        moscowWeek(new Date(item.committedAt)) !== w.releaseId ||
        new Date(item.discoveredAt) > check ||
        item.late !== w.releaseId < addDays(moscowWeek(new Date(item.discoveredAt)), -7)
      )
        throw new Error('SNAPSHOT_ITEM');
      seen.add(item.sha);
    }
  }
  if (!releases.has(closed)) throw new Error('SNAPSHOT_MISSING_WEEK');
  return { ...result, snapshotHash: createHash('sha256').update(bytes).digest('hex') };
}
export type DiscoverySnapshot = ReturnType<typeof parseDiscoverySnapshot>;

// Fixed trusted mount, never a request-supplied path. The mount and configured
// UID must be provisioned separately. File identity is checked on the open fd.
export async function readDiscoverySnapshot(expectedUid: number, path = SNAPSHOT_PATH) {
  if (!Number.isSafeInteger(expectedUid) || expectedUid < 0) throw new Error('SNAPSHOT_UID');
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.uid !== expectedUid ||
      (stat.mode & 0o027) !== 0 ||
      stat.size <= 0 ||
      stat.size > SNAPSHOT_MAX_BYTES
    )
      throw new Error('SNAPSHOT_FILE');
    const bytes = Buffer.alloc(stat.size + 1);
    let read = 0;
    while (read < bytes.length) {
      const part = await file.read(bytes, read, bytes.length - read, read);
      if (!part.bytesRead) break;
      read += part.bytesRead;
    }
    const after = await file.stat();
    if (
      read !== stat.size ||
      after.size !== stat.size ||
      after.mtimeMs !== stat.mtimeMs ||
      after.ctimeMs !== stat.ctimeMs
    )
      throw new Error('SNAPSHOT_CHANGED');
    return parseDiscoverySnapshot(bytes.subarray(0, read));
  } finally {
    await file.close();
  }
}

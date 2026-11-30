import { addDays, moscowWeek, readDiscoverySnapshot, type DiscoverySnapshot } from './upstream-snapshot';

export type SnapshotState = {
  checkedAt: Date;
  snapshotHash: string;
  billokSha: string;
  upstreamSha: string;
};
export type SnapshotStatus = 'not_configured' | 'waiting' | 'ok' | 'error';

export function snapshotUid(value: string) {
  if (!/^\d{1,10}$/u.test(value) || Number(value) > 4294967294) throw new Error('SNAPSHOT_UID');
  return Number(value);
}

// A hash identifies the exact bytes, not just the two branch heads. Never
// report a previous or equivocated snapshot as the currently accepted one.
export function snapshotRelation(snapshot: DiscoverySnapshot, previous: SnapshotState | null) {
  if (!previous) return 'new';
  const time = new Date(snapshot.checkedAt).getTime();
  const prior = previous.checkedAt.getTime();
  if (time < prior || (time === prior && snapshot.snapshotHash !== previous.snapshotHash))
    throw new Error('SNAPSHOT_ROLLBACK');
  if (snapshot.snapshotHash !== previous.snapshotHash) return 'new';
  if (time !== prior || snapshot.billokSha !== previous.billokSha || snapshot.upstreamSha !== previous.upstreamSha)
    throw new Error('SNAPSHOT_STATE_MISMATCH');
  return 'same';
}

export function snapshotIsFresh(snapshot: DiscoverySnapshot, now: Date) {
  // Saturday 08:00 Moscow time, allowing the existing 30-minute grace.
  // During the grace, the previous week's successful check is still due.
  const scheduled = new Date(moscowWeek(now) + 'T05:00:00Z');
  const due =
    now.getTime() >= scheduled.getTime() + 30 * 60_000
      ? scheduled
      : new Date(addDays(moscowWeek(now), -7) + 'T05:00:00Z');
  return new Date(snapshot.checkedAt) >= due;
}

// Read only; the transaction caller holds the same lock as the importer.
// A new snapshot is not successful until the maintenance job commits it.
// The callback checks cumulative history against the same transactional
// state; it must not write, enqueue mail, or trigger the collector.
export async function resolveSnapshotStatus(
  previous: SnapshotState | null,
  build: string,
  uid: string | undefined,
  validateAdvance: (snapshot: DiscoverySnapshot) => Promise<unknown>,
  read = readDiscoverySnapshot,
  now = new Date(),
): Promise<SnapshotStatus> {
  if (uid === undefined) return 'not_configured';
  try {
    const expectedUid = snapshotUid(uid);
    let snapshot: DiscoverySnapshot;
    try {
      snapshot = await read(expectedUid);
    } catch (error) {
      // No successful state and no file yet is a first-check wait, not
      // success. Permissions, malformed files, and missing accepted files
      // are errors. No raw filesystem details reach the client.
      if (!previous && typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT')
        return 'waiting';
      throw error;
    }
    const relation = snapshotRelation(snapshot, previous);
    if (!snapshotIsFresh(snapshot, now)) return 'error';
    if (relation === 'new') {
      await validateAdvance(snapshot);
      return 'waiting';
    }
    if (!/^[a-f0-9]{40}$/u.test(build)) return 'error';
    return snapshot.billokSha === build ? 'ok' : 'waiting';
  } catch {
    return 'error';
  }
}

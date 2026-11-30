import { chmod, link, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { addDays, moscowWeek, parseDiscoverySnapshot, readDiscoverySnapshot } from './upstream-snapshot';
import { resolveSnapshotStatus, snapshotIsFresh, snapshotRelation, snapshotUid } from './upstream-snapshot-status';

const build = 'b'.repeat(40);
const now = new Date('2026-12-05T05:30:00Z');
function document(checkedAt: Date, billokSha = build) {
  const day = addDays(moscowWeek(checkedAt), -7);
  const time = checkedAt.toISOString();
  return {
    schemaVersion: 1,
    documentType: 'billok-upstream-discovery',
    checkedAt: time,
    billokSha,
    upstreamSha: 'a'.repeat(40),
    weeks: [{ releaseId: day, endDate: addDays(day, 6), checkedAt: time, items: [] }],
  };
}
const encode = (doc: unknown) => Buffer.from(JSON.stringify(doc));
const snapshot = parseDiscoverySnapshot(encode(document(now)), now);
const state = {
  checkedAt: new Date(snapshot.checkedAt),
  snapshotHash: snapshot.snapshotHash,
  billokSha: snapshot.billokSha,
  upstreamSha: snapshot.upstreamSha,
};
const validate = async () => {};
describe('TASK-BILLOK-014: статус подтверждённого снимка', () => {
  it('проверяет конфигурацию UID и не читает отключённый канал', async () => {
    const read = vi.fn(async () => snapshot);
    expect(await resolveSnapshotStatus(state, build, undefined, validate, read, now)).toBe('not_configured');
    for (const bad of ['', '-1', '1e3', ' 0', '4294967295', '99999999999']) {
      expect(() => snapshotUid(bad)).toThrow('SNAPSHOT_UID');
      expect(await resolveSnapshotStatus(null, build, bad, validate, read, now)).toBe('error');
    }
    expect(snapshotUid('0')).toBe(0);
    expect(snapshotUid('4294967294')).toBe(4294967294);
    expect(read).not.toHaveBeenCalled();
  });

  it('ожидает первый файл, но потеря подтверждённого файла является ошибкой', async () => {
    const missing = async () => {
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    };
    expect(await resolveSnapshotStatus(null, build, '0', validate, missing, now)).toBe('waiting');
    expect(await resolveSnapshotStatus(state, build, '0', validate, missing, now)).toBe('error');
    const denied = async () => {
      throw Object.assign(new Error('denied'), { code: 'EACCES' });
    };
    expect(await resolveSnapshotStatus(null, build, '0', validate, denied, now)).toBe('error');
  });

  it('не подтверждает опубликованные, но ещё не записанные данные и другой SHA сборки', async () => {
    const read = async () => snapshot;
    const advance = vi.fn(async () => {});
    expect(await resolveSnapshotStatus(null, build, '0', advance, read, now)).toBe('waiting');
    expect(advance).toHaveBeenCalledWith(snapshot);
    expect(await resolveSnapshotStatus(state, build, '0', advance, read, now)).toBe('ok');
    expect(await resolveSnapshotStatus(state, 'c'.repeat(40), '0', advance, read, now)).toBe('waiting');
    expect(await resolveSnapshotStatus(state, 'unknown', '0', advance, read, now)).toBe('error');
    expect(advance).toHaveBeenCalledTimes(1);
    const newer = parseDiscoverySnapshot(encode(document(new Date(now.getTime() + 1))), now);
    expect(await resolveSnapshotStatus(state, build, '0', advance, async () => newer, now)).toBe('waiting');
    expect(advance).toHaveBeenLastCalledWith(newer);
    expect(
      await resolveSnapshotStatus(
        state,
        build,
        '0',
        async () => {
          throw new Error('WEEK_TRUNCATED');
        },
        async () => newer,
        now,
      ),
    ).toBe('error');
  });

  it('не доверяет старому снимку, другому хешу при том же времени или несовпадающей записи БД', async () => {
    const older = parseDiscoverySnapshot(encode(document(new Date(now.getTime() - 1))), now);
    expect(() => snapshotRelation(older, state)).toThrow('SNAPSHOT_ROLLBACK');
    expect(await resolveSnapshotStatus(state, build, '0', validate, async () => older, now)).toBe('error');
    const changed = parseDiscoverySnapshot(Buffer.concat([encode(document(now)), Buffer.from(' ')]), now);
    expect(() => snapshotRelation(changed, state)).toThrow('SNAPSHOT_ROLLBACK');
    expect(await resolveSnapshotStatus(state, build, '0', validate, async () => changed, now)).toBe('error');
    for (const corrupted of [
      { ...state, checkedAt: new Date(now.getTime() - 1) },
      { ...state, billokSha: 'c'.repeat(40) },
      { ...state, upstreamSha: 'd'.repeat(40) },
    ]) {
      expect(() => snapshotRelation(snapshot, corrupted)).toThrow('SNAPSHOT_STATE_MISMATCH');
      expect(await resolveSnapshotStatus(corrupted, build, '0', validate, async () => snapshot, now)).toBe('error');
    }
  });

  it('учитывает субботу 08:00 МСК, 30 минут ожидания и предыдущую неделю', async () => {
    const prior = parseDiscoverySnapshot(encode(document(new Date('2026-11-28T05:00:00Z'))), now);
    const old = parseDiscoverySnapshot(encode(document(new Date('2026-11-21T05:00:00Z'))), now);
    expect(snapshotIsFresh(prior, new Date('2026-12-05T04:59:59Z'))).toBe(true);
    expect(snapshotIsFresh(prior, new Date('2026-12-05T05:29:59Z'))).toBe(true);
    expect(snapshotIsFresh(prior, now)).toBe(false);
    expect(snapshotIsFresh(old, new Date('2026-12-05T05:29:59Z'))).toBe(false);
    expect(snapshotIsFresh(snapshot, now)).toBe(true);
    const stale = { ...state, checkedAt: new Date(prior.checkedAt), snapshotHash: prior.snapshotHash };
    expect(await resolveSnapshotStatus(stale, build, '0', validate, async () => prior, now)).toBe('error');
  });

  it('заново проверяет реальные байты, UID, права, ссылки и целостность при каждом запросе', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'billok-snapshot-status-'));
    const path = join(dir, 'snapshot.json');
    const uid = String(process.getuid!());
    const liveNow = new Date();
    const bytes = encode(document(liveNow));
    const accepted = parseDiscoverySnapshot(bytes, liveNow);
    const persisted = { ...state, snapshotHash: accepted.snapshotHash, checkedAt: liveNow };
    const read = (owner: number) => readDiscoverySnapshot(owner, path);
    const status = (owner = uid) => resolveSnapshotStatus(persisted, build, owner, validate, read, liveNow);
    try {
      await writeFile(path, bytes, { mode: 0o640 });
      expect(await status()).toBe('ok');
      expect(await status(String(Number(uid) + 1))).toBe('error');
      await chmod(path, 0o666);
      expect(await status()).toBe('error');
      await chmod(path, 0o640);
      await link(path, join(dir, 'hardlink'));
      expect(await status()).toBe('error');
      await rm(join(dir, 'hardlink'));
      await writeFile(path, Buffer.concat([bytes, Buffer.from(' ')]));
      expect(await status()).toBe('error');
      await writeFile(path, '{bad');
      expect(await status()).toBe('error');
      await rm(path);
      await writeFile(join(dir, 'original'), bytes, { mode: 0o640 });
      await symlink(join(dir, 'original'), path);
      expect(await status()).toBe('error');
      await rm(path);
      expect(await status()).toBe('error');
      await writeFile(path, bytes, { mode: 0o640 });
      expect(await status()).toBe('ok');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

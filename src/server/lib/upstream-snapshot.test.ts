import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import seed from './upstream-initial-ledger.json';
import { addDays, moscowWeek, parseDiscoverySnapshot, readDiscoverySnapshot } from './upstream-snapshot';

const checkedAt = '2026-12-05T05:00:00+00:00';
const now = new Date(checkedAt);
const document = {
  schemaVersion: 1,
  documentType: 'billok-upstream-discovery',
  checkedAt,
  upstreamSha: 'a'.repeat(40),
  billokSha: 'b'.repeat(40),
  weeks: [
    {
      releaseId: '2026-11-28',
      endDate: '2026-12-04',
      checkedAt,
      items: [
        {
          sha: 'c'.repeat(40),
          upstreamPr: 10,
          upstreamSubject: 'fix: data',
          committedAt: '2026-12-04T20:59:59+00:00',
          discoveredAt: checkedAt,
          late: false,
        },
      ],
    },
  ],
};
const encode = (data: unknown) => Buffer.from(JSON.stringify(data));
describe('снимок автономного сборщика', () => {
  it('граница календарной недели по МСК', () => {
    expect(moscowWeek(new Date('2026-12-04T20:59:59Z'))).toBe('2026-11-28');
    expect(moscowWeek(new Date('2026-12-04T21:00:00Z'))).toBe('2026-12-05');
    expect(addDays('2026-12-26', 6)).toBe('2027-01-01');
  });
  it('принимает только ожидаемые поля и фиксирует точный хеш', () => {
    const bytes = encode(document);
    const parsed = parseDiscoverySnapshot(bytes, now);
    expect(parsed.weeks).toEqual(document.weeks);
    expect(parsed.snapshotHash).toMatch(/^[a-f0-9]{64}$/u);
    expect(parseDiscoverySnapshot(Buffer.concat([bytes, Buffer.from('\n')]), now).snapshotHash).not.toBe(
      parsed.snapshotHash,
    );
    expect(() => parseDiscoverySnapshot(encode({ ...document, command: 'не исполнять' }), now)).toThrow();
    expect(() => parseDiscoverySnapshot(encode({ ...document, weeks: [] }), now)).toThrow();
    expect(() => parseDiscoverySnapshot(encode({ ...document, checkedAt: '2027-01-01T00:00:00Z' }), now)).toThrow();
  });
  it('отклоняет дубли, неверную неделю и подмену статуса позднего обнаружения', () => {
    const week = document.weeks[0]!;
    expect(() => parseDiscoverySnapshot(encode({ ...document, weeks: [week, week] }), now)).toThrow();
    expect(() =>
      parseDiscoverySnapshot(encode({ ...document, weeks: [{ ...week, endDate: '2026-12-05' }] }), now),
    ).toThrow();
    expect(() =>
      parseDiscoverySnapshot(
        encode({ ...document, weeks: [{ ...week, items: [{ ...week.items[0], late: true }] }] }),
        now,
      ),
    ).toThrow();
    expect(() =>
      parseDiscoverySnapshot(encode({ ...document, weeks: [{ ...week, items: [week.items[0], week.items[0]] }] }), now),
    ).toThrow();
  });
  it('читает только ограниченный обычный файл нужного UID', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'billok-snapshot-test-'));
    try {
      const file = join(dir, 'snapshot.json');
      const live = { ...document, checkedAt: new Date().toISOString(), weeks: document.weeks };
      // The fixture is a historical successful check, not a future report.
      const day = addDays(moscowWeek(new Date()), -7);
      const timestamp = new Date().toISOString();
      live.checkedAt = timestamp;
      live.weeks = [{ releaseId: day, endDate: addDays(day, 6), checkedAt: timestamp, items: [] }];
      await writeFile(file, encode(live), { mode: 0o640 });
      const uid = process.getuid!();
      expect((await readDiscoverySnapshot(uid, file)).weeks[0]?.releaseId).toBe(day);
      await expect(readDiscoverySnapshot(uid + 1, file)).rejects.toThrow();
      await symlink(file, join(dir, 'link'));
      await expect(readDiscoverySnapshot(uid, join(dir, 'link'))).rejects.toThrow();
      await chmod(file, 0o666);
      await expect(readDiscoverySnapshot(uid, file)).rejects.toThrow();
      await mkdir(join(dir, 'directory'));
      await expect(readDiscoverySnapshot(uid, join(dir, 'directory'))).rejects.toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

it('производственный начальный реестр совпадает с утверждёнными 54 SHA', async () => {
  const ledger = JSON.parse(await readFile('docs/upstream-review.json', 'utf8')) as {
    reviewDate: string;
    entries: { sha: string; subject: string; upstreamPr: number | null }[];
  };
  expect(seed.reviewDate).toBe(ledger.reviewDate);
  expect(seed.entries).toEqual(ledger.entries.map(({ sha, subject, upstreamPr }) => ({ sha, subject, upstreamPr })));
  expect(seed.entries).toHaveLength(54);
});

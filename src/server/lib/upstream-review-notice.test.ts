import { describe, expect, it } from 'vitest';
import { prepareUpstreamNotice } from './upstream-review-notice';

const sha = 'a'.repeat(40);
const next = 'b'.repeat(40);
const row = { sha, upstreamSubject: 'fix: debt check', upstreamPr: 500 };
const week = { releaseId: '2026-11-28', endDate: '2026-12-04', checkedAt: '2026-12-05T05:00:00Z', items: [row] };
const current = { releaseId: '2026-12-05', endDate: '2026-12-11', checkedAt: null, items: [{ ...row, sha: next }] };
const closed = '2026-12-04';

describe('почтовый отчёт об обновлениях', () => {
  it('нет письма без новых коммитов закрытых недель', () => {
    expect(prepareUpstreamNotice([], new Set(), closed)).toBeNull();
    expect(prepareUpstreamNotice([week], new Set([sha]), closed)).toBeNull();
    expect(prepareUpstreamNotice([current], new Set(), closed)).toBeNull();
  });
  it('сохраняет неизменный пакет до подтверждённой отправки', () => {
    const notified = new Set<string>();
    const first = prepareUpstreamNotice([week, current], notified, closed);
    expect(first?.shas).toEqual([sha]);
    expect(first?.message.subject).toBe('BillOK — новые обновления ShareTab');
    expect(first?.message.text).toContain('https://github.com/sw-carlos-cristobal/sharetab/commit/' + sha);
    expect(first?.message.text).not.toContain(next);
    expect(prepareUpstreamNotice([current, week], notified, closed)).toEqual(first);
    expect(notified.size).toBe(0);
    expect(prepareUpstreamNotice([current, week], new Set([sha]), '2026-12-11')?.shas).toEqual([next]);
  });
  it('обнаруженный позднее коммит прошлой недели не теряется', () => {
    expect(prepareUpstreamNotice([week], new Set(), '2026-12-11')?.shas).toEqual([sha]);
  });
  it('английский заголовок только данные, не SMTP-заголовок и не ссылка', () => {
    const notice = prepareUpstreamNotice(
      [{ ...week, items: [{ ...row, upstreamSubject: 'x\r\nBcc: other@example.test <script>' }] }],
      new Set(),
      closed,
    );
    expect(notice?.message.subject).not.toContain('Bcc');
    expect(notice?.message.text).toContain('x  Bcc:');
    expect(notice?.message.text).toContain('<script>');
    expect(notice?.message).not.toHaveProperty('html');
    expect(notice).not.toHaveProperty('to');
  });
  it('не допускает произвольный SHA для ссылки или дубликаты', () => {
    expect(() =>
      prepareUpstreamNotice([{ ...week, items: [{ ...row, sha: 'https://evil.example' }] }], new Set(), closed),
    ).toThrow('INVALID_DISCOVERY');
    expect(() => prepareUpstreamNotice([{ ...week, items: [row, row] }], new Set(), closed)).toThrow(
      'INVALID_DISCOVERY',
    );
  });
});

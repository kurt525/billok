import { createHash } from 'node:crypto';

// Build a bounded plain-text notice from trusted discovery records. Transport,
// recipient lookup, durable outbox and acknowledgment are separate integration.
type DiscoveryRow = Readonly<{ sha: string; upstreamSubject: string; upstreamPr: number | null }>;
type DiscoveryWeek = Readonly<{
  releaseId: string;
  endDate: string;
  checkedAt: string | null;
  items: readonly DiscoveryRow[];
}>;
const SHA = /^[a-f0-9]{40}$/u;
const DATE = /^\d{4}-\d{2}-\d{2}$/u;
const ROOT = 'https://github.com/sw-carlos-cristobal/sharetab';

function plainSubject(value: string) {
  // Never place a commit message in SMTP headers, HTML, or URLs.
  return (
    [...value]
      .slice(0, 1000)
      .map((character) => {
        const cp = character.codePointAt(0)!;
        return cp < 32 || (cp >= 0x7f && cp <= 0x9f) || (cp >= 0x202a && cp <= 0x202e) || (cp >= 0x2066 && cp <= 0x2069)
          ? ' '
          : character;
      })
      .join('')
      .trim() || '-'
  );
}

export function prepareUpstreamNotice(
  weeks: readonly DiscoveryWeek[],
  notifiedShas: ReadonlySet<string>,
  closedThrough: string,
) {
  if (!DATE.test(closedThrough) || weeks.length > 520) throw new Error('INVALID_RELEASE');
  const seen = new Set<string>();
  const entries: { release: string; row: DiscoveryRow }[] = [];
  for (const week of weeks) {
    if (!DATE.test(week.releaseId) || !DATE.test(week.endDate)) throw new Error('INVALID_RELEASE');
    for (const row of week.items) {
      if (!SHA.test(row.sha) || seen.has(row.sha) || typeof row.upstreamSubject !== 'string')
        throw new Error('INVALID_DISCOVERY');
      seen.add(row.sha);
      // A late discovery in an older week remains eligible. Current Saturday
      // belongs to the new week and is reported only when that week is closed.
      if (week.endDate <= closedThrough && !notifiedShas.has(row.sha)) {
        entries.push({ release: week.releaseId + ' — ' + week.endDate, row });
      }
    }
  }
  if (!entries.length) return null;
  if (entries.length > 1000) throw new Error('NOTICE_LIMIT');
  entries.sort((a, b) => a.release.localeCompare(b.release) || a.row.sha.localeCompare(b.row.sha));
  const shas = entries.map(({ row }) => row.sha);
  const batchId = createHash('sha256')
    .update([...shas].sort().join(','))
    .digest('hex');
  return {
    batchId,
    shas,
    message: {
      subject: 'BillOK — новые обновления ShareTab',
      text: [
        'Обнаружено новых изменений: ' + entries.length + '.',
        'Ниже приведены исходные английские заголовки, не перевод и не рекомендация к внедрению.',
        ...entries.map(
          ({ release, row }) => release + '\n' + plainSubject(row.upstreamSubject) + '\n' + ROOT + '/commit/' + row.sha,
        ),
        'Для русскоязычного анализа откройте раздел «Обновления» после входа в BillOK:',
        'https://billok.ru/ru/admin/updates',
        'Проверка не вносит изменений в код или рабочий сайт.',
      ].join('\n\n'),
    },
  };
}

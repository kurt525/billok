'use client';

import { useState } from 'react';
import { trpc } from '@/lib/trpc';
import { Link } from '@/i18n/navigation';
import { Button } from '@/components/ui/button';
import { CryptoKeysPanel, ProtectedExchange } from './upstream-crypto-client';
import { RecommendationIndicator } from './upstream-recommendation';
import { DecisionCardV2 } from './upstream-decision-card-v2';
import { isVotableRecommendation, recommendationLabels, type ReviewFilter } from '@/lib/upstream-recommendations';
import type { inferRouterOutputs } from '@trpc/server';
import type { AppRouter } from '@/server/trpc/router';

type Release = inferRouterOutputs<AppRouter>['admin']['upstream']['release'];
type Card = Release['cards'][number];
type Decision = Exclude<Card['decision']['decision'], 'accepted_partial'>;
type DisplayDecision = Card['decision']['decision'];
const decisions: Record<Decision, string> = {
  pending: 'Решение не принято',
  accepted: 'Принять',
  rejected: 'Отклонить',
  deferred: 'Отложить',
};
const historyDecisionLabels = { ...decisions, accepted_partial: 'Принято частично' };
const date = (value: string) => (value === '-' ? value : value.split('-').reverse().join('.'));
const time = (value: Date | string) => new Date(value).toLocaleString('ru-RU', { timeZone: 'Europe/Moscow' }) + ' МСК';
function download(name: string, value: string) {
  const url = URL.createObjectURL(new Blob([value], { type: 'application/json;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
function ExternalCommit({ sha }: { sha: string }) {
  return (
    <a
      className="block break-all text-primary underline"
      href={'https://github.com/sw-carlos-cristobal/sharetab/commit/' + sha}
      target="_blank"
      rel="noopener noreferrer"
    >
      {sha.slice(0, 12)}
    </a>
  );
}
function DecisionCard({ card, refresh }: { card: Card; refresh: () => Promise<unknown> }) {
  const utils = trpc.useUtils();
  const [editing, setEditing] = useState(false);
  const [decision, setDecision] = useState<Decision>(
    card.decision.decision === 'accepted_partial' ? 'pending' : card.decision.decision,
  );
  const [comment, setComment] = useState(card.decision.comment === '-' ? '' : card.decision.comment);
  const [ack, setAck] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const [before, setBefore] = useState<number | undefined>();
  const history = trpc.admin.upstream.history.useQuery(
    { cardId: card.id, ...(before === undefined ? {} : { before }) },
    { enabled: showHistory, retry: false },
  );
  const save = trpc.admin.upstream.decision.useMutation({
    onSuccess: async () => {
      // The card is remounted for a new decision revision. Do not fetch a
      // closed history panel from the old component or allow another edit
      // while the authoritative card is still being refreshed.
      await utils.admin.upstream.history.invalidate({ cardId: card.id }, { refetchType: 'none' });
      await refresh();
      setEditing(false);
    },
  });
  const linked = card.implementationState !== 'not_started';
  const analysis = card.analysis;
  const votable = isVotableRecommendation(analysis.recommendation);
  const changedRecommendation = card.previousRecommendation && card.previousRecommendation !== analysis.recommendation;
  return (
    <article
      className="min-w-0 space-y-3 rounded-xl border p-3 break-words"
      data-testid="upstream-analysis-card"
      data-decision-revision={card.decision.revision}
    >
      <h3 className="font-semibold">{analysis.titleRu}</h3>
      <RecommendationIndicator recommendation={analysis.recommendation} />
      <p className="whitespace-pre-wrap">{analysis.descriptionRu}</p>
      {!votable && (
        <div className="min-w-0 space-y-1 text-sm">
          <p className="font-semibold">Решение владельца не требуется</p>
          <p className="whitespace-pre-wrap">{analysis.recommendationReasonRu}</p>
          <p className="whitespace-pre-wrap">{analysis.evidenceRu}</p>
          <p className="break-all">Ревизия BillOK: {card.billokSha}</p>
          {analysis.upstreamShas.map((sha) => (
            <ExternalCommit key={sha} sha={sha} />
          ))}
          {card.upstreamPullRequests.map((pr) => (
            <a
              key={pr}
              className="block text-primary underline"
              href={'https://github.com/sw-carlos-cristobal/sharetab/pull/' + pr}
              target="_blank"
              rel="noopener noreferrer"
            >
              ShareTab PR №{pr}
            </a>
          ))}
        </div>
      )}
      {changedRecommendation && (
        <p data-testid="upstream-recommendation-change" className="text-sm">
          Рекомендация изменена: {recommendationLabels[card.previousRecommendation!]} →{' '}
          {recommendationLabels[analysis.recommendation]}. Прежнее решение и история сохранены.
          {votable &&
            card.decision.decision !== 'pending' &&
            ' Имеется ранее принятое решение; новый голос автоматически не выставлен.'}
        </p>
      )}
      <details className="min-w-0">
        <summary className="cursor-pointer">Подробный анализ</summary>
        {(
          [
            ['Состояние BillOK', analysis.billokStateRu],
            ['Доказательства', analysis.evidenceRu],
            ['Польза', analysis.benefitRu],
            ['Риски', analysis.risksRu],
            ['Компоненты', analysis.componentsRu],
            ['Миграции и настройки', analysis.migrationRu],
            ['Обоснование', analysis.recommendationReasonRu],
          ] as const
        ).map(([label, text]) => (
          <div key={label} className="mt-2">
            <p className="font-medium">{label}</p>
            <p className="whitespace-pre-wrap">{text}</p>
          </div>
        ))}
        <p className="mt-2 break-all text-xs">Ревизия BillOK: {card.billokSha}</p>
        {analysis.upstreamShas.map((sha) => (
          <ExternalCommit key={sha} sha={sha} />
        ))}
      </details>
      {(votable || card.decision.revision > 0) && (
        <p data-testid="upstream-owner-decision" className="font-medium">
          {!votable || (card.decisionAnalysisRevision !== null && card.decisionAnalysisRevision < card.analysisRevision)
            ? 'Прежнее решение владельца: '
            : 'Решение владельца: '}
          {historyDecisionLabels[card.decision.decision]}
        </p>
      )}
      {card.decision.comment !== '-' && (
        <p data-testid="upstream-saved-comment" className="whitespace-pre-wrap text-sm">
          {card.decision.comment}
        </p>
      )}
      {linked && (
        <p className="text-sm">
          Связанная задача: {card.linkedTask}. Изменение решения не отменяет работу и не откатывает код.
        </p>
      )}
      {card.linkedPullRequest && (
        <a
          className="block text-primary underline"
          href={'https://github.com/kurt525/billok/pull/' + card.linkedPullRequest}
          target="_blank"
          rel="noopener noreferrer"
        >
          PR №{card.linkedPullRequest}
        </a>
      )}
      {votable &&
        (editing ? (
          <div className="min-w-0 space-y-2">
            <label className="block text-sm" htmlFor={'decision-' + card.id}>
              Новое решение
            </label>
            <select
              id={'decision-' + card.id}
              className="w-full min-w-0 rounded-md border bg-background p-2"
              value={decision}
              onChange={(e) => setDecision(e.target.value as Decision)}
            >
              {Object.entries(decisions).map(([key, text]) => (
                <option key={key} value={key}>
                  {text}
                </option>
              ))}
            </select>
            <label className="block text-sm" htmlFor={'comment-' + card.id}>
              Комментарий
            </label>
            <textarea
              id={'comment-' + card.id}
              className="w-full min-w-0 rounded-md border bg-background p-2"
              rows={3}
              maxLength={2000}
              value={comment}
              onChange={(e) => setComment(e.target.value)}
            />
            {linked && decision !== card.decision.decision && (
              <label className="flex items-start gap-2 text-sm">
                <input
                  type="checkbox"
                  className="mt-1 shrink-0"
                  checked={ack}
                  onChange={(e) => setAck(e.target.checked)}
                />
                Понимаю, что связанная задача не будет отменена автоматически
              </label>
            )}
            <Button
              className="w-full min-h-11 whitespace-normal"
              disabled={save.isPending || (linked && decision !== card.decision.decision && !ack)}
              onClick={() =>
                save.mutate({
                  cardId: card.id,
                  expectedRevision: card.decision.revision,
                  expectedAnalysisRevision: card.analysisRevision,
                  decision,
                  comment,
                  acknowledgeLinkedTask: ack,
                })
              }
            >
              Подтвердить решение
            </Button>
            <Button variant="outline" className="w-full min-h-11" onClick={() => setEditing(false)}>
              Отмена
            </Button>
            {save.isError && (
              <p role="alert" className="text-sm text-destructive">
                Не удалось сохранить решение. Обновите данные и повторите.
              </p>
            )}
          </div>
        ) : (
          <Button
            variant="outline"
            className="w-full min-h-11 whitespace-normal"
            onClick={() => {
              setDecision(card.decision.decision === 'accepted_partial' ? 'pending' : card.decision.decision);
              setComment(card.decision.comment === '-' ? '' : card.decision.comment);
              setAck(false);
              setEditing(true);
            }}
          >
            Изменить решение
          </Button>
        ))}
      <Button
        variant="ghost"
        className="w-full min-h-11"
        aria-expanded={showHistory}
        disabled={save.isPending}
        onClick={() => {
          setShowHistory((visible) => !visible);
          setBefore(undefined);
        }}
      >
        История решений
      </Button>
      {showHistory && (
        <div className="space-y-2 text-sm" data-testid="upstream-decision-history">
          {history.isPending && <p>Загрузка…</p>}
          {history.isError && <p role="alert">Не удалось загрузить историю.</p>}
          {history.data?.items.length === 0 && <p>Изменений пока нет.</p>}
          {history.data?.items.map((event) => (
            <div
              className="rounded border p-2 break-words"
              key={event.revision}
              data-testid="upstream-history-event"
              data-revision={event.revision}
            >
              <p>{time(event.changedAt)}</p>
              <p>
                {historyDecisionLabels[event.previous]} → {historyDecisionLabels[event.value]}
              </p>
              <p className="whitespace-pre-wrap">
                Комментарий: {event.previousComment} → {event.comment}
              </p>
              <p>Ревизия анализа: {event.analysisRevision}</p>
            </div>
          ))}
          {history.data?.next !== null && history.data?.next !== undefined && (
            <Button variant="outline" className="w-full" onClick={() => setBefore(history.data!.next!)}>
              Предыдущие решения
            </Button>
          )}
          {before !== undefined && (
            <Button variant="outline" className="w-full" onClick={() => setBefore(undefined)}>
              Последние решения
            </Button>
          )}
        </div>
      )}
    </article>
  );
}
function ReleasePanel({
  id,
  cryptoEnabled,
  cryptoReady,
  inbox,
  refreshInbox,
  inboxRefreshing,
  serverDirectory,
}: {
  id: string;
  cryptoEnabled: boolean;
  cryptoReady: boolean;
  inbox: inferRouterOutputs<AppRouter>['admin']['upstream']['inbox']['items'];
  refreshInbox: () => void;
  inboxRefreshing: boolean;
  serverDirectory: string | null;
}) {
  const query = trpc.admin.upstream.release.useQuery({ releaseId: id }, { retry: false });
  const [filter, setFilter] = useState<ReviewFilter | 'accepted_partial'>('reviewable');
  const request = trpc.admin.upstream.request.useMutation({
    onSuccess: (value) => download('billok-request-' + id + '.json', JSON.stringify(value, null, 2) + '\n'),
  });
  const requestV2 = trpc.admin.upstream.requestV2.useMutation({
    onSuccess: (value) => download('billok-request-' + id + '-v2.json', JSON.stringify(value, null, 2) + '\n'),
  });
  const [selectedVersion, setVersion] = useState<1 | 2>(2);
  const [exchangeLocked, setExchangeLocked] = useState(false);
  if (query.isPending) return <p>Загрузка выпуска…</p>;
  if (query.isError) return <p role="alert">Не удалось загрузить выпуск.</p>;
  const data = query.data;
  const hasV2 = data.cards.some((c) => c.schemaVersion === 2);
  const version = hasV2 ? 2 : selectedVersion;
  const votable = (card: Card) =>
    card.schemaVersion === 2
      ? ['recommend_adopt', 'adopt_partial'].includes(card.analysis.recommendation)
      : isVotableRecommendation(card.analysis.recommendation);
  const reviewable = data.cards.filter(votable);
  const cards = data.cards.filter(
    (card) =>
      filter === 'all' ||
      (filter !== 'awaiting' &&
        (filter === 'excluded' || filter === 'implemented'
          ? card.analysis.recommendation === filter
          : votable(card) && (filter === 'reviewable' || card.decision.decision === filter))),
  );
  const count = (value: DisplayDecision) => reviewable.filter((card) => card.decision.decision === value).length;
  return (
    <div className="min-w-0 space-y-3 pt-3">
      <p className="text-sm" data-testid="upstream-review-summary">
        Ожидают анализа: {data.pending.length}. Анализ готов: {data.cards.length}. Неприменимо:{' '}
        {data.cards.filter((card) => card.analysis.recommendation === 'excluded').length}. Уже реализовано:{' '}
        {data.cards.filter((card) => card.analysis.recommendation === 'implemented').length}. Потенциально новые:{' '}
        {reviewable.length}. На решение: {count('pending')}.
      </p>
      <p className="text-sm" data-testid="upstream-decision-summary">
        Принято: {count('accepted')}; принято частично: {count('accepted_partial')}; отклонено: {count('rejected')};
        отложено: {count('deferred')}; без решения: {count('pending')}.
      </p>
      <label className="block text-sm">
        Версия защищённого обмена
        <select
          className="w-full min-w-0 rounded-md border bg-background p-2"
          value={version}
          disabled={hasV2 || exchangeLocked || request.isPending || requestV2.isPending}
          onChange={(e) => setVersion(e.target.value === '1' ? 1 : 2)}
        >
          <option value={2}>V2 — актуальный формат</option>
          <option value={1}>V1 — прежние пакеты</option>
        </select>
      </label>
      <Button
        variant="outline"
        className="w-full min-h-11 whitespace-normal"
        disabled={
          request.isPending ||
          requestV2.isPending ||
          !cryptoReady ||
          (!data.pending.length && !data.cards.length) ||
          (id !== 'initial' && !data.checkedAt)
        }
        onClick={() => (version === 2 ? requestV2 : request).mutate({ releaseId: id })}
      >
        Выгрузить запрос анализа
      </Button>
      {(request.isError || requestV2.isError) && (
        <p role="alert" className="text-sm text-destructive">
          Запрос не создан. Нужны действующий ключ BillOK, актуальная проверка GitHub и установленная ревизия.
        </p>
      )}
      <ProtectedExchange
        key={version}
        releaseId={id}
        version={version}
        onLockChange={setExchangeLocked}
        reviewCards={reviewable
          .filter((c) => c.schemaVersion === 2)
          .map((c) => ({ id: c.id, title: c.analysis.titleRu }))}
        enabled={cryptoEnabled}
        ready={cryptoReady}
        inbox={inbox}
        refreshInbox={refreshInbox}
        inboxRefreshing={inboxRefreshing}
        serverDirectory={serverDirectory}
        refresh={() => {
          void query.refetch();
          refreshInbox();
        }}
      />
      {data.candidateStatus === 'unavailable' && (
        <p className="text-sm" role="status">
          Актуальные кандидаты связей недоступны. Прежняя подтверждённая история сохранена.
        </p>
      )}
      {data.unmatchedCandidates.length > 0 && (
        <details className="min-w-0 rounded border p-2">
          <summary className="cursor-pointer">
            Кандидаты без соответствующей карточки ({data.unmatchedCandidates.length})
          </summary>
          {data.unmatchedCandidates.map((o) => (
            <div key={o.declaration.cardId + ':' + o.declaration.issueNumber} className="min-w-0 border-t pt-2 text-sm">
              <a
                className="block text-primary underline"
                href={'https://github.com/kurt525/billok/issues/' + o.declaration.issueNumber}
                target="_blank"
                rel="noopener noreferrer"
              >
                {o.declaration.taskId} · Issue №{o.declaration.issueNumber}
              </a>
              <p className="break-all">{o.declaration.cardId}</p>
              <p>Связь не подтверждена.</p>
            </div>
          ))}
        </details>
      )}
      <label className="block text-sm" htmlFor={'filter-' + id}>
        Состояние
      </label>
      <select
        id={'filter-' + id}
        className="w-full min-w-0 rounded-md border bg-background p-2"
        value={filter}
        onChange={(e) => setFilter(e.target.value as typeof filter)}
      >
        <option value="reviewable">Потенциально новые изменения</option>
        <option value="pending">Без решения / На решение</option>
        <option value="excluded">Неприменимо</option>
        <option value="implemented">Уже реализовано</option>
        <option value="all">Все изменения</option>
        <option value="awaiting">Ожидают анализа</option>
        <option value="accepted_partial">Принято частично</option>
        {Object.entries(decisions)
          .filter(([key]) => key !== 'pending')
          .map(([key, text]) => (
            <option key={key} value={key}>
              {text}
            </option>
          ))}
      </select>
      {(filter === 'all' || filter === 'awaiting') &&
        data.pending.map((row) => (
          <div className="min-w-0 rounded-xl border p-3 break-words" key={row.sha}>
            <p className="font-medium">{row.upstreamSubject}</p>
            <p className="text-sm">Ожидает анализа{row.late ? ' · Обнаружено позднее' : ''}</p>
            <ExternalCommit sha={row.sha} />
          </div>
        ))}
      {cards.map((card) =>
        card.schemaVersion === 2 ? (
          <DecisionCardV2
            key={card.id + ':' + card.decision.revision + ':' + card.analysisRevision}
            card={card}
            checkedAt={data.implementationCheckedAt}
            installedBuild={data.installedBuild}
            refresh={() => query.refetch()}
          />
        ) : (
          <DecisionCard
            key={card.id + ':' + card.decision.revision + ':' + card.analysisRevision}
            card={card}
            refresh={() => query.refetch()}
          />
        ),
      )}
      {!cards.length && (filter === 'reviewable' || filter === 'pending') && data.cards.length > 0 && (
        <p>Нет карточек в выбранной категории.</p>
      )}
      {!data.pending.length && !data.cards.length && (
        <p>{data.checkedAt ? 'Новых изменений нет.' : 'Проверка недели ещё не завершена.'}</p>
      )}
    </div>
  );
}
export function UpstreamUpdatesClient() {
  const releases = trpc.admin.upstream.releases.useQuery(undefined, { retry: false, refetchInterval: 60_000 });
  const inbox = trpc.admin.upstream.inbox.useQuery(undefined, { retry: false, refetchInterval: 60_000 });
  const [expanded, setExpanded] = useState<string | null>(null);
  const keys = trpc.admin.upstream.keys.useQuery(undefined, { retry: false, refetchInterval: 30_000 });
  const enabled = keys.data?.enabled === true;
  const ready =
    !!keys.data?.server &&
    keys.data.keys.some(
      (row) => row.status === 'active' && row.key.fingerprint === keys.data?.activeFingerprint && !row.expired,
    );
  return (
    <div className="min-w-0 space-y-4 break-words" data-testid="owner-updates-page">
      <Link href="/admin" className="inline-flex min-h-11 items-center text-primary underline">
        Администрирование
      </Link>
      <h1 className="text-2xl font-bold">Обновления</h1>
      <p className="text-sm">
        Проверка ShareTab по субботам в 08:00 МСК. После выкладки BillOK выполняется дополнительная проверка при
        несовпадении ревизий. Обновления ShareTab не внедряются автоматически.
      </p>
      <CryptoKeysPanel data={keys.data} refresh={() => void keys.refetch()} />
      {releases.isError ? (
        <p role="alert">Не удалось загрузить выпуски.</p>
      ) : releases.isPending ? (
        <p>Загрузка…</p>
      ) : (
        <>
          <p className="text-sm">
            {releases.data.checkedAt
              ? 'Последняя успешная проверка: ' + time(releases.data.checkedAt)
              : 'Успешная проверка ещё не получена.'}
          </p>
          <p role="status" data-testid="upstream-snapshot-status" className="text-sm break-words">
            {
              {
                not_configured: 'Канал сборщика не подключён.',
                waiting: 'Канал сборщика подключён. Ожидается подтверждение актуального снимка.',
                ok: 'Канал сборщика работает. Актуальный снимок подтверждён.',
                error: releases.data.checkedAt
                  ? 'Снимок недоступен, отклонён или просрочен. Последний успешный результат сохранён.'
                  : 'Снимок недоступен, отклонён или просрочен. Успешная проверка ещё не получена.',
              }[releases.data.snapshotStatus]
            }
          </p>
          {releases.data.releases.map((row) => (
            <section key={row.id} className="min-w-0 rounded-xl border p-3">
              <button
                type="button"
                className="w-full min-h-11 text-left font-semibold break-words"
                aria-expanded={expanded === row.id}
                onClick={() => setExpanded(expanded === row.id ? null : row.id)}
              >
                {row.id === 'initial'
                  ? 'Первичный исторический выпуск'
                  : date(row.startDate) + ' — ' + date(row.endDate)}
              </button>
              <p className="text-sm">
                Изменений: {row._count.discoveries}. Карточек: {row._count.cards}.
              </p>
              {expanded === row.id && (
                <ReleasePanel
                  key={row.id + ':' + (keys.data?.revision ?? 0)}
                  id={row.id}
                  cryptoEnabled={enabled}
                  cryptoReady={ready}
                  inbox={inbox.isError ? [] : (inbox.data?.items ?? [])}
                  refreshInbox={() => void inbox.refetch()}
                  inboxRefreshing={inbox.isFetching}
                  serverDirectory={inbox.data?.serverDirectory ?? null}
                />
              )}
            </section>
          ))}
        </>
      )}
      <section className="min-w-0 space-y-2 rounded-xl border p-3">
        <h2 className="font-semibold">Входящие файлы</h2>
        <p className="text-sm">
          {enabled
            ? 'Выберите доставленный контейнер в нужном выпуске. Загрузка анализа через сайт не предусмотрена.'
            : 'Импорт заблокирован до проверки совместимости OpenPGP. Загрузка через сайт не предусмотрена.'}
        </p>
        {inbox.isError || inbox.data?.status === 'error' ? (
          <p role="alert">Ошибка чтения входящего каталога.</p>
        ) : inbox.data?.status === 'not_configured' ? (
          <p className="text-sm">Каталог ещё не подключён.</p>
        ) : (
          inbox.data?.items.map((item) => (
            <div className="rounded border p-2 break-all" key={item.id}>
              <p>{item.label}</p>
              <p className="text-sm">
                {enabled ? 'Получен контейнер, ожидает проверки' : 'Получен контейнер, проверка недоступна'}
              </p>
            </div>
          ))
        )}
        {inbox.data?.status === 'ok' && !inbox.data.items.length && <p>Нет входящих файлов.</p>}
      </section>
    </div>
  );
}

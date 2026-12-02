'use client';

import { useState } from 'react';
import { trpc } from '@/lib/trpc';
import { Button } from '@/components/ui/button';
import { RecommendationIndicator } from './upstream-recommendation';
import type { inferRouterOutputs } from '@trpc/server';
import type { AppRouter } from '@/server/trpc/router';

type Card = inferRouterOutputs<AppRouter>['admin']['upstream']['release']['cards'][number];
type Component = Card['components'][number];
type Decision = Card['decision']['decision'];
type Build = { commitSha: string; version: string };
const labels: Record<Decision, string> = {
  pending: 'Решение не принято',
  accepted: 'Принято',
  accepted_partial: 'Принято частично',
  rejected: 'Отклонено',
  deferred: 'Отложено',
};
const states = {
  not_started: 'Не начато',
  task_created: 'Задача создана',
  in_progress: 'В процессе',
  deployed: 'Внедрено',
} as const;
const statuses = {
  issue_open: 'Issue открыт',
  issue_closed: 'Issue закрыт',
  pr_draft: 'Черновик PR',
  pr_open: 'PR открыт',
  pr_closed: 'PR закрыт',
  pr_merged: 'PR слит',
} as const;
const types = {
  internal_update: 'Внутреннее техническое обновление (без новой пользовательской функции)',
  bugfix: 'Исправление ошибки',
  security: 'Обновление безопасности',
  user_feature: 'Новая пользовательская функция',
} as const;
const actions = { adopt: 'Перенести', skip: 'Не переносить', already_implemented: 'Уже реализовано' } as const;
const time = (v: Date | string) => new Date(v).toLocaleString('ru-RU', { timeZone: 'Europe/Moscow' }) + ' МСК';
function GithubLink({ kind, value }: { kind: 'issues' | 'pull' | 'commit'; value: string | number }) {
  return (
    <a
      className="block break-all text-primary underline"
      href={'https://github.com/kurt525/billok/' + kind + '/' + value}
      target="_blank"
      rel="noopener noreferrer"
    >
      {kind === 'commit' ? String(value) : (kind === 'issues' ? 'Issue №' : 'PR №') + value}
    </a>
  );
}
function ComponentDetails({ unit }: { unit: Component }) {
  return (
    <div className="min-w-0 space-y-1 break-words text-sm">
      <p className="font-medium">{unit.titleRu}</p>
      <p>
        {actions[unit.proposedAction]} · {unit.changeTypes.map((t) => types[t]).join(', ')}
      </p>
      <p className="whitespace-pre-wrap">Сейчас: {unit.currentRu}</p>
      <p className="whitespace-pre-wrap">Цель: {unit.targetRu}</p>
      <p className="whitespace-pre-wrap">Обоснование: {unit.reasonRu}</p>
      <p className="whitespace-pre-wrap">Влияние: {unit.userImpactRu}</p>
      <p className="whitespace-pre-wrap">Доказательства: {unit.evidenceRu}</p>
      <p className="break-all text-xs">Компонент: {unit.componentKey}</p>
      {unit.upstreamShas.map((sha) => (
        <a
          key={sha}
          className="block break-all text-primary underline"
          href={'https://github.com/sw-carlos-cristobal/sharetab/commit/' + sha}
          target="_blank"
          rel="noopener noreferrer"
        >
          {sha}
        </a>
      ))}
    </div>
  );
}
export function DecisionCardV2({
  card,
  checkedAt,
  installedBuild,
  refresh,
}: {
  card: Card;
  checkedAt: Date | null;
  installedBuild: Build;
  refresh: () => Promise<unknown>;
}) {
  const [editing, setEditing] = useState(false);
  const [decision, setDecision] = useState<Decision>(card.decision.decision);
  const [selected, setSelected] = useState<string[]>([]);
  const [comment, setComment] = useState(card.decision.comment === '-' ? '' : card.decision.comment);
  const [ack, setAck] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [before, setBefore] = useState<number | undefined>();
  const utils = trpc.useUtils();
  const history = trpc.admin.upstream.history.useQuery(
    { cardId: card.id, ...(before === undefined ? {} : { before }) },
    { enabled: historyOpen, retry: false },
  );
  const save = trpc.admin.upstream.decisionV2.useMutation({
    onSuccess: async () => {
      await utils.admin.upstream.history.invalidate({ cardId: card.id }, { refetchType: 'none' });
      await refresh();
      setEditing(false);
    },
  });
  const adoptable = card.components.filter((u) => u.proposedAction === 'adopt');
  const votable = ['recommend_adopt', 'adopt_partial'].includes(card.analysis.recommendation);
  const allAllowed = adoptable.length > 0 && adoptable.length === card.components.length;
  const scope =
    decision === 'accepted' || decision === 'accepted_partial'
      ? {
          analysisRevision: card.analysisRevision,
          units: adoptable
            .filter((u) => selected.includes(u.unitId))
            .map(({ unitId, definitionHash }) => ({ unitId, definitionHash }))
            .sort((a, b) => a.unitId.localeCompare(b.unitId)),
        }
      : null;
  const valid =
    scope === null ||
    (scope.units.length > 0 &&
      (decision === 'accepted'
        ? allAllowed && scope.units.length === card.components.length
        : scope.units.length < card.components.length));
  const changed = decision !== card.decision.decision || JSON.stringify(scope) !== JSON.stringify(card.approvedScope);
  const linked = card.links.length > 0 || card.implementationState !== 'not_started';
  function choose(value: Decision) {
    setDecision(value);
    setSelected(value === 'accepted' ? adoptable.map((u) => u.unitId) : value === 'accepted_partial' ? selected : []);
    setAck(false);
  }
  return (
    <article
      className="min-w-0 space-y-3 rounded-xl border p-3 break-words"
      data-testid="upstream-analysis-card"
      data-decision-revision={card.decision.revision}
      data-schema-version="2"
    >
      <h3 className="font-semibold">{card.analysis.titleRu}</h3>
      <RecommendationIndicator recommendation={card.analysis.recommendation} version={2} />
      <p className="whitespace-pre-wrap">{card.analysis.descriptionRu}</p>
      <p className="text-sm">
        {card.components.length} компонентов · {adoptable.length} рекомендовано к переносу
      </p>
      <div className="min-w-0 space-y-2" data-testid="upstream-visible-reason-v2">
        <p className="font-medium text-sm">
          Тип изменения: {[...new Set(card.components.flatMap((u) => u.changeTypes))].map((t) => types[t]).join('; ')}
        </p>
        <p className="whitespace-pre-wrap text-sm">Вывод: {card.analysis.recommendationReasonRu}</p>
        {card.components.map((unit) => (
          <div key={unit.unitId} className="min-w-0 rounded border p-2 text-sm space-y-1">
            <p className="font-medium">
              {unit.titleRu} · {actions[unit.proposedAction]}
            </p>
            <p className="whitespace-pre-wrap">Сейчас: {unit.currentRu}</p>
            <p className="whitespace-pre-wrap">Что изменится: {unit.targetRu}</p>
            <p className="whitespace-pre-wrap">Зачем BillOK: {unit.reasonRu}</p>
            <p className="whitespace-pre-wrap">Для пользователя: {unit.userImpactRu}</p>
          </div>
        ))}
        <p className="text-sm whitespace-pre-wrap">Совместимость и миграции: {card.analysis.migrationRu}</p>
      </div>
      <details className="min-w-0">
        <summary className="cursor-pointer">Подробный анализ</summary>
        {(
          [
            ['Состояние BillOK', card.analysis.billokStateRu],
            ['Доказательства', card.analysis.evidenceRu],
            ['Польза', card.analysis.benefitRu],
            ['Риски', card.analysis.risksRu],
            ['Миграции и настройки', card.analysis.migrationRu],
            ['Обоснование', card.analysis.recommendationReasonRu],
          ] as const
        ).map(([label, value]) => (
          <div key={label} className="mt-2">
            <p className="font-medium">{label}</p>
            <p className="whitespace-pre-wrap">{value}</p>
          </div>
        ))}
        <p className="mt-2 break-all text-xs">Ревизия BillOK: {card.billokSha}</p>
        {card.analysis.upstreamShas.map((sha) => (
          <a
            key={sha}
            className="block break-all text-primary underline"
            href={'https://github.com/sw-carlos-cristobal/sharetab/commit/' + sha}
            target="_blank"
            rel="noopener noreferrer"
          >
            {sha}
          </a>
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
      </details>
      <details className="min-w-0" data-testid="upstream-components-v2">
        <summary className="cursor-pointer">Компоненты анализа ({card.components.length})</summary>
        {card.components.map((unit) => (
          <div key={unit.unitId} className="mt-2 rounded border p-2">
            <ComponentDetails unit={unit} />
          </div>
        ))}
      </details>
      <p className="font-medium" data-testid="upstream-owner-decision">
        Решение владельца: {labels[card.decision.decision]}
      </p>
      {card.decision.comment !== '-' && (
        <p className="whitespace-pre-wrap text-sm" data-testid="upstream-saved-comment">
          {card.decision.comment}
        </p>
      )}
      {card.historicalScope && (
        <details className="min-w-0 rounded border p-2">
          <summary className="cursor-pointer">
            {card.approvedScope ? 'Согласованный объём' : 'Прежний согласованный объём'} (
            {card.approvedComponents.length})
          </summary>
          <p className="text-sm">Ревизия анализа: {card.historicalScope.analysisRevision}</p>
          {card.historicalScope.analysisRevision !== card.analysisRevision && (
            <p className="text-sm">
              Анализ обновлён. Прежнее согласие не распространяется автоматически на новые определения.
            </p>
          )}
          {card.approvedComponents.map((unit) => (
            <div className="mt-2 border-t pt-2" key={unit.unitId}>
              <ComponentDetails unit={unit} />
            </div>
          ))}
        </details>
      )}
      {!votable && (
        <p className="text-sm">Решение владельца по текущей рекомендации не требуется. История сохранена.</p>
      )}
      <section className="min-w-0 space-y-2 rounded border p-2" data-testid="upstream-implementation-v2">
        <p className="font-medium">Внедрение: {states[card.implementationState]}</p>
        <p className="text-sm">Последняя проверка: {checkedAt ? time(checkedAt) : 'не подтверждена'}</p>
        <p className="break-all text-xs">
          Установленная сборка: {installedBuild.version} · {installedBuild.commitSha}
        </p>
        {card.links.length === 0 && <p className="text-sm">Подтверждённых связей нет.</p>}
        {card.candidates.map((candidate) => (
          <details
            key={candidate.declaration.issueNumber + ':' + candidate.declaration.units.map((u) => u.unitId).join(':')}
            className="min-w-0 rounded border p-2"
          >
            <summary className="cursor-pointer break-words">
              Неподтверждённая связь: {candidate.declaration.taskId} · Issue №{candidate.declaration.issueNumber}
            </summary>
            <p className="text-sm">Декларация GitHub не является согласием владельца и не подтверждает внедрение.</p>
            <GithubLink kind="issues" value={candidate.declaration.issueNumber} />
            {candidate.declaration.units.map((u) => (
              <p key={u.unitId} className="break-all text-xs">
                {u.componentKey} · {u.definitionHash}
              </p>
            ))}
            {candidate.pullRequests.map((pr) => (
              <div key={pr.number} className="text-sm">
                <GithubLink kind="pull" value={pr.number} />
                <p>{statuses[pr.status]}</p>
              </div>
            ))}
          </details>
        ))}
        {card.links.map((link) => (
          <details key={link.id} className="min-w-0 rounded border p-2">
            <summary className="cursor-pointer break-words">
              {link.taskId} · Issue №{link.issueNumber}
            </summary>
            <GithubLink kind="issues" value={link.issueNumber} />
            <p className="text-sm">
              Ревизия решения: {link.decisionRevision}; анализа: {link.analysisRevision}
            </p>
            <p className="text-sm">Объём: {link.scope.units.length} компонентов</p>
            {link.components.map((unit) => (
              <div key={unit.unitId} className="min-w-0 border-t pt-2">
                <ComponentDetails unit={unit} />
              </div>
            ))}
            {link.events.map((event) => (
              <div key={event.revision} className="mt-2 space-y-1 border-t pt-2 text-sm">
                <p>
                  {time(event.observedAt)} · {statuses[event.observedStatus]} · {states[event.state]}
                </p>
                {event.pullRequest !== null && <GithubLink kind="pull" value={event.pullRequest} />}
                {event.mergedSha && <GithubLink kind="commit" value={event.mergedSha} />}
                {event.evidence.mainCi && <p>CI: 5/5 на SHA слияния</p>}
                {event.deployedSha && (
                  <>
                    <p>
                      Подтверждено развёртывание: {event.deployedVersion} ·{' '}
                      {event.deployedAt ? time(event.deployedAt) : ''}
                    </p>
                    <GithubLink kind="commit" value={event.deployedSha} />
                    {event.deployedSha !== installedBuild.commitSha && (
                      <p>Историческое внедрение, не текущая сборка.</p>
                    )}
                  </>
                )}
              </div>
            ))}
          </details>
        ))}
        {linked && <p className="text-sm">Изменение решения не отменяет задачу и не откатывает код.</p>}
      </section>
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
              disabled={save.isPending}
              onChange={(e) => choose(e.target.value as Decision)}
            >
              {Object.entries(labels)
                .filter(([key]) => key !== 'accepted' || allAllowed)
                .filter(([key]) => key !== 'accepted_partial' || card.components.length > 1)
                .map(([key, label]) => (
                  <option key={key} value={key}>
                    {label}
                  </option>
                ))}
            </select>
            {decision === 'accepted_partial' &&
              adoptable.map((unit) => (
                <label key={unit.unitId} className="flex items-start gap-2 text-sm">
                  <input
                    type="checkbox"
                    className="mt-1 shrink-0"
                    checked={selected.includes(unit.unitId)}
                    disabled={save.isPending}
                    onChange={(e) => {
                      setSelected((old) =>
                        e.target.checked ? [...old, unit.unitId] : old.filter((id) => id !== unit.unitId),
                      );
                      setAck(false);
                    }}
                  />
                  <span className="min-w-0 break-words">
                    {unit.titleRu} — {unit.targetRu}
                  </span>
                </label>
              ))}
            <label className="block text-sm" htmlFor={'comment-' + card.id}>
              Комментарий
            </label>
            <textarea
              id={'comment-' + card.id}
              className="w-full min-w-0 rounded-md border bg-background p-2"
              rows={3}
              maxLength={2000}
              value={comment}
              disabled={save.isPending}
              onChange={(e) => setComment(e.target.value)}
            />
            {linked && changed && (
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
              disabled={!valid || save.isPending || (linked && changed && !ack)}
              onClick={() =>
                save.mutate({
                  cardId: card.id,
                  expectedRevision: card.decision.revision,
                  expectedAnalysisRevision: card.analysisRevision,
                  decision,
                  approvedScope: scope,
                  comment,
                  acknowledgeLinkedTask: ack,
                })
              }
            >
              Подтвердить решение
            </Button>
            <Button
              className="w-full min-h-11"
              variant="outline"
              disabled={save.isPending}
              onClick={() => setEditing(false)}
            >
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
              const sameRevision = card.approvedScope?.analysisRevision === card.analysisRevision;
              setDecision(
                sameRevision ||
                  (!card.approvedScope && !['accepted', 'accepted_partial'].includes(card.decision.decision))
                  ? card.decision.decision
                  : 'pending',
              );
              setSelected(sameRevision ? card.approvedScope!.units.map((u) => u.unitId) : []);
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
        aria-expanded={historyOpen}
        onClick={() => {
          setHistoryOpen(!historyOpen);
          setBefore(undefined);
        }}
      >
        История решений
      </Button>
      {historyOpen && (
        <div className="space-y-2 text-sm" data-testid="upstream-decision-history">
          {history.isPending && <p>Загрузка…</p>}
          {history.isError && <p role="alert">Не удалось загрузить историю.</p>}
          {history.data?.items.length === 0 && <p>Изменений пока нет.</p>}
          {history.data?.items.map((event) => (
            <div key={event.revision} className="min-w-0 rounded border p-2 break-words">
              <p>{time(event.changedAt)}</p>
              <p>
                {labels[event.previous]} → {labels[event.value]}
              </p>
              <p className="whitespace-pre-wrap">
                Комментарий: {event.previousComment} → {event.comment}
              </p>
              <p>Ревизия анализа: {event.analysisRevision}</p>
              {event.previousComponents.length > 0 && (
                <div className="min-w-0">
                  <p className="font-medium">Прежний согласованный объём</p>
                  {event.previousComponents.map((unit) => (
                    <p key={unit.unitId} className="whitespace-pre-wrap">
                      {unit.titleRu}: {unit.currentRu} → {unit.targetRu}
                    </p>
                  ))}
                </div>
              )}
              {event.approvedComponents.length > 0 && (
                <div className="min-w-0">
                  <p className="font-medium">Согласованный объём (ревизия {event.approvedScope?.analysisRevision})</p>
                  {event.approvedComponents.map((unit) => (
                    <p key={unit.unitId} className="whitespace-pre-wrap">
                      {unit.titleRu}: {unit.currentRu} → {unit.targetRu}
                    </p>
                  ))}
                </div>
              )}
            </div>
          ))}
          {history.data?.next != null && (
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

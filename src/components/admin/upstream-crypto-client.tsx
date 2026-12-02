'use client';

import { RecommendationIndicator } from './upstream-recommendation';
import { recommendationLabels } from '@/lib/upstream-recommendations';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { trpc } from '@/lib/trpc';
import { Button } from '@/components/ui/button';
import { copyToClipboard } from '@/lib/clipboard';
import { approveOwnerPrivilegedAction } from '@/lib/owner-admin-approval';
import type { inferRouterOutputs } from '@trpc/server';
import type { AppRouter } from '@/server/trpc/router';
type Outputs = inferRouterOutputs<AppRouter>['admin']['upstream'];
type Key = NonNullable<Outputs['keys']['server']>;
type Prepared = { operationId: string; targetId: string };
const actionButton = 'w-full min-h-11 whitespace-normal scroll-mt-[calc(4.5rem+env(safe-area-inset-top))]';
const field = 'w-full min-w-0 rounded-md border bg-background p-2 text-sm';
const keyStates: Record<string, string> = {
  active: 'Действует',
  disabled: 'Доверие заблокировано',
  superseded: 'Заменён',
  revoked: 'Отозван',
};
async function fileBase64(file: File) {
  if (!file.size || file.size > 64 * 1024) throw new Error('Файл должен быть не больше 64 КиБ.');
  const bytes = new Uint8Array(await file.arrayBuffer());
  let text = '';
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text);
}
function download(name: string, data: Blob) {
  const url = URL.createObjectURL(data);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
function downloadBinary(name: string, data: string) {
  const raw = atob(data),
    bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  download(name, new Blob([bytes], { type: 'application/pgp-encrypted' }));
}
function KeyDetails({ value }: { value: Key }) {
  return (
    <dl className="space-y-1 break-all text-sm">
      <dt className="font-semibold">Основной отпечаток</dt>
      <dd className="font-mono">{value.fingerprint}</dd>
      <dt className="font-semibold">Подпись</dt>
      <dd className="font-mono">{value.signingFingerprint}</dd>
      <dt className="font-semibold">Шифрование</dt>
      <dd className="font-mono">{value.encryptionFingerprint}</dd>
      <dt className="font-semibold">Действует до</dt>
      <dd>
        {value.expiresAt
          ? new Date(value.expiresAt).toLocaleString('ru-RU', { timeZone: 'Europe/Moscow' }) + ' МСК'
          : 'Без ограничения срока'}
      </dd>
    </dl>
  );
}
export function CryptoKeysPanel({ data, refresh }: { data: Outputs['keys'] | undefined; refresh: () => void }) {
  const prepare = trpc.admin.upstream.prepareKey.useMutation();
  const prove = trpc.admin.upstream.proveKey.useMutation();
  const disable = trpc.admin.upstream.prepareDisableKey.useMutation();
  const revoke = trpc.admin.upstream.prepareRevocation.useMutation();
  const confirm = trpc.admin.upstream.confirmKey.useMutation();
  const cancel = trpc.admin.upstream.cancelCrypto.useMutation();
  const [registration, setRegistration] = useState<Outputs['prepareKey'] | null>(null);
  const [pending, setPending] = useState<(Prepared & { key: Key; kind: string }) | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const [sig, setSig] = useState<File | null>(null);
  const [revFile, setRevFile] = useState<File | null>(null);
  const [selected, setSelected] = useState('');
  const [checked, setChecked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError('');
    try {
      await fn();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Операция не выполнена.');
    } finally {
      setBusy(false);
    }
  };
  if (!data?.enabled)
    return (
      <section className="min-w-0 rounded-xl border p-3" data-testid="upstream-crypto-keys">
        <h2 className="font-semibold">Криптографические ключи</h2>
        <p className="text-sm">Криптографические службы пока не подключены.</p>
      </section>
    );
  const active = data.keys.find((row) => row.status === 'active' && row.key.fingerprint === data.activeFingerprint);
  const reset = () => {
    setRegistration(null);
    setPending(null);
    setFile(null);
    setSig(null);
    setRevFile(null);
    setChecked(false);
    refresh();
  };
  return (
    <section className="min-w-0 space-y-3 rounded-xl border p-3" data-testid="upstream-crypto-keys">
      <h2 className="font-semibold">Криптографические ключи</h2>
      <div className="space-y-2 rounded-lg border p-2">
        <h3 className="font-semibold">Ключ BillOK</h3>
        {data.server ? (
          <>
            <KeyDetails value={data.server} />
            {data.generation?.status === 'active' && (
              <div className="space-y-1 text-sm">
                <p>
                  <strong>Активирован:</strong>{' '}
                  {new Date(data.generation.activatedAt * 1000).toLocaleString('ru-RU', { timeZone: 'Europe/Moscow' })}{' '}
                  МСК
                </p>
                <p>
                  <strong>Следующая ротация не позднее:</strong>{' '}
                  {new Date(data.generation.expiresAt * 1000).toLocaleString('ru-RU', { timeZone: 'Europe/Moscow' })}{' '}
                  МСК
                </p>
              </div>
            )}
            <Button
              className={actionButton}
              variant="outline"
              onClick={() =>
                download('billok-public.asc', new Blob([data.server!.publicArmor], { type: 'application/pgp-keys' }))
              }
            >
              Скачать открытый ключ BillOK
            </Button>
            {data.bootRestoredAt && (
              <p role="status" className="text-sm break-words">
                <strong>Обмен восстановлен после загрузки VPS:</strong>{' '}
                {new Date(data.bootRestoredAt * 1000).toLocaleString('ru-RU', { timeZone: 'Europe/Moscow' })} МСК.
              </p>
            )}
            <p className="text-sm">
              После каждой ротации или загрузки VPS скачайте действующий открытый ключ BillOK, независимо сверьте полные
              отпечатки в Kleopatra и заново сформируйте незавершённые запросы и контейнеры. Повторная регистрация
              действующего личного ключа и Passkey не требуется.
            </p>
          </>
        ) : (
          <p role="status" className="text-sm">
            <strong>Обмен заблокирован:</strong>{' '}
            {data.generation?.status === 'blocked'
              ? {
                  initial: 'Ожидается создание комплекта.',
                  rotating: 'Подготавливается новый комплект.',
                  disabled: 'Обмен аварийно отключён.',
                  failed: 'Создание или проверка комплекта не удались. Ожидается повторная попытка.',
                  invalid_state: 'Публичное состояние поколения недействительно. Ожидается восстановление.',
                  expired: 'Срок действия комплекта истёк.',
                }[data.generation.reason]
              : 'Действующий комплект или криптографические службы недоступны.'}{' '}
            После восстановления создайте новый запрос и зашифруйте файл действующим ключом.
          </p>
        )}
      </div>
      <h3 className="font-semibold">Ключи владельца</h3>
      {data.keys.length === 0 && (
        <p className="text-sm">
          <strong>Открытый ключ владельца не зарегистрирован.</strong>
        </p>
      )}
      {data.keys.map((row) => (
        <details key={row.key.fingerprint} className="min-w-0 rounded-lg border p-2">
          <summary className="cursor-pointer break-all text-sm">
            <strong>{keyStates[row.status] ?? 'Неизвестное состояние'}</strong> · {row.key.fingerprint.slice(-16)}
            {row.expired && <strong> · Срок истёк</strong>}
          </summary>
          <KeyDetails value={row.key} />
          <Button
            variant="outline"
            className={actionButton}
            onClick={() =>
              download(
                'owner-' + row.key.fingerprint + '.asc',
                new Blob([row.key.publicArmor], { type: 'application/pgp-keys' }),
              )
            }
          >
            Скачать открытый ключ
          </Button>
        </details>
      ))}
      {!registration && !pending && (
        <>
          <label className="block text-sm font-semibold" htmlFor="upstream-key-file">
            Открытый ключ владельца (.asc)
          </label>
          <input
            id="upstream-key-file"
            type="file"
            accept=".asc,.pgp,.gpg"
            className={field}
            onChange={(e) => setFile(e.target.files?.[0] ?? null)}
            disabled={busy}
          />
          <Button
            variant="outline"
            className={actionButton}
            disabled={!file || busy}
            onClick={() =>
              void run(async () => {
                if (file) {
                  setRegistration(await prepare.mutateAsync({ armor: await fileBase64(file) }));
                  setChecked(false);
                }
              })
            }
          >
            {active ? 'Подготовить замену ключа' : 'Подготовить регистрацию ключа'}
          </Button>
          {active && (
            <Button
              variant="outline"
              className={actionButton}
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  const result = await disable.mutateAsync();
                  setPending({ ...result, kind: 'Заблокировать доверие' });
                })
              }
            >
              Заблокировать доверие к действующему ключу
            </Button>
          )}
          {data.keys.some((row) => row.status !== 'revoked') && (
            <>
              <label className="block text-sm font-semibold" htmlFor="upstream-revoke-key">
                Ключ для криптографического отзыва
              </label>
              <select
                id="upstream-revoke-key"
                className={field}
                value={selected}
                onChange={(e) => setSelected(e.target.value)}
              >
                <option value="">Выберите ключ</option>
                {data.keys
                  .filter((row) => row.status !== 'revoked')
                  .map((row) => (
                    <option key={row.key.fingerprint} value={row.key.fingerprint}>
                      {row.key.fingerprint}
                    </option>
                  ))}
              </select>
              <label className="block text-sm font-semibold" htmlFor="upstream-revoke-file">
                Сертификат отзыва или обновлённый открытый ключ (.rev/.asc)
              </label>
              <input
                id="upstream-revoke-file"
                type="file"
                accept=".rev,.asc"
                className={field}
                onChange={(e) => setRevFile(e.target.files?.[0] ?? null)}
              />
              <Button
                variant="outline"
                className={actionButton}
                disabled={!selected || !revFile || busy}
                onClick={() =>
                  void run(async () => {
                    if (revFile) {
                      const result = await revoke.mutateAsync({
                        fingerprint: selected,
                        armor: await fileBase64(revFile),
                      });
                      setPending({ ...result, kind: 'Подтвердить необратимый отзыв ключа' });
                    }
                  })
                }
              >
                Проверить сертификат отзыва
              </Button>
            </>
          )}
        </>
      )}
      {registration && !pending && (
        <div className="space-y-2 rounded-lg border p-2">
          <h3 className="font-semibold">Проверка владения ключом</h3>
          <KeyDetails value={registration.key} />
          <label className="flex items-start gap-2 text-sm">
            <input type="checkbox" checked={checked} onChange={(e) => setChecked(e.target.checked)} />
            Полный отпечаток совпадает с моим ключом в Kleopatra
          </label>
          <Button
            variant="outline"
            className={actionButton}
            disabled={!checked || busy}
            onClick={() => downloadBinary('billok-key-challenge.gpg', registration.challenge)}
          >
            Скачать зашифрованное задание
          </Button>
          <p className="text-sm">
            Расшифруйте задание своим ключом, сохраните исходный файл без изменений и создайте отдельную бинарную
            подпись OpenPGP этого файла. Загрузите только подпись.
          </p>
          <label className="block text-sm font-semibold" htmlFor="upstream-proof-file">
            Отдельная подпись задания (.sig)
          </label>
          <input
            id="upstream-proof-file"
            className={field}
            type="file"
            accept=".sig,.asc"
            onChange={(e) => setSig(e.target.files?.[0] ?? null)}
            disabled={busy}
          />
          <Button
            className={actionButton}
            disabled={!checked || !sig || busy}
            onClick={() =>
              void run(async () => {
                if (sig) {
                  const result = await prove.mutateAsync({
                    operationId: registration.operationId,
                    signature: await fileBase64(sig),
                  });
                  setPending({ ...result, kind: 'Зарегистрировать проверенный ключ' });
                }
              })
            }
          >
            Проверить подпись задания
          </Button>
        </div>
      )}
      {pending && (
        <div className="space-y-2 rounded-lg border p-2">
          <p className="font-semibold">{pending.kind}</p>
          <KeyDetails value={pending.key} />
          <p className="text-sm">
            Изменение доверия аннулирует незавершённые криптографические операции, но не удаляет историю решений.
          </p>
          <Button
            className={actionButton}
            disabled={busy}
            onClick={() =>
              void run(async () => {
                const approvalToken = await approveOwnerPrivilegedAction('UPSTREAM_KEY_CHANGE', pending.targetId);
                await confirm.mutateAsync({ operationId: pending.operationId, approvalToken });
                reset();
              })
            }
          >
            Подтвердить через Passkey
          </Button>
        </div>
      )}
      {(registration || pending) && (
        <Button
          variant="outline"
          className={actionButton}
          disabled={busy}
          onClick={() =>
            void run(async () => {
              await cancel.mutateAsync({ operationId: (pending ?? registration)!.operationId });
              reset();
            })
          }
        >
          Отменить операцию
        </Button>
      )}
      {error && (
        <p role="alert" className="text-sm text-destructive break-words">
          {error}
        </p>
      )}
    </section>
  );
}
function DeliveryInstructions({ serverInboxPath }: { serverInboxPath: string }) {
  const [copied, setCopied] = useState<boolean | null>(null);
  return (
    <section className="min-w-0 space-y-2 rounded-md border p-2 text-sm" data-testid="upstream-delivery-instructions">
      <h4 className="font-semibold">Каталог загрузки на сервере</h4>
      <p className="font-mono break-all select-all" data-testid="upstream-server-inbox-path">
        {serverInboxPath}
      </p>
      <Button
        variant="outline"
        className={actionButton}
        onClick={async () => setCopied(await copyToClipboard(serverInboxPath))}
      >
        Скопировать путь
      </Button>
      <p role="status">
        {copied === null ? '' : copied ? 'Путь скопирован.' : 'Не удалось скопировать. Выделите путь вручную.'}
      </p>
      <p className="font-semibold">Порядок доставки через SFTP</p>
      <ol className="list-decimal space-y-1 pl-5 break-words">
        <li>
          Используйте существующее SFTP-подключение к VPS. Передайте один подписанный и зашифрованный бинарный контейнер
          (не более 4 МиБ) с выбранным безопасным именем, например{' '}
          <code className="break-all">Анализ 01.12.2026.json.gpg.part</code>. Полное имя вместе с суффиксом — до 200
          байт UTF-8.
        </li>
        <li>
          После завершения передачи установите права <code>0640</code> и удалите только конечный суффикс{' '}
          <code>.part</code>, без перезаписи существующего файла. Разрешены кириллица, латиница, цифры, пробелы, точки,
          дефисы, подчёркивания и круглые скобки; скрытые имена запрещены.
        </li>
        <li>
          Обновите список входящих контейнеров, выберите готовый файл и нажмите «Проверить контейнер». SHA-256
          проверяется автоматически. После проверки подтвердите импорт через Passkey.
        </li>
      </ol>
      <p>
        <strong>Не загружайте</strong> открытый JSON, закрытые ключи или незашифрованные данные.
      </p>
    </section>
  );
}

export function ProtectedExchange({
  releaseId,
  version,
  onLockChange,
  reviewCards,
  enabled,
  ready,
  inbox,
  refreshInbox,
  inboxRefreshing,
  serverDirectory,
  refresh,
}: {
  releaseId: string;
  version: 1 | 2;
  onLockChange: (locked: boolean) => void;
  reviewCards: { id: string; title: string }[];
  enabled: boolean;
  ready: boolean;
  inbox: Outputs['inbox']['items'];
  refreshInbox: () => void;
  inboxRefreshing: boolean;
  serverDirectory: string | null;
  refresh: () => void;
}) {
  const prepareImport = trpc.admin.upstream.prepareImport.useMutation(),
    confirmImport = trpc.admin.upstream.confirmImport.useMutation();
  const prepareExport = trpc.admin.upstream.prepareExport.useMutation(),
    confirmExport = trpc.admin.upstream.confirmExport.useMutation();
  const prepareImportV2 = trpc.admin.upstream.prepareImportV2.useMutation();
  const prepareExportV2 = trpc.admin.upstream.prepareExportV2.useMutation();
  const requestReview = trpc.admin.upstream.requestReview.useMutation();
  const prepareReview = trpc.admin.upstream.prepareReview.useMutation();
  const confirmReview = trpc.admin.upstream.confirmReview.useMutation();
  const cancel = trpc.admin.upstream.cancelCrypto.useMutation();
  const [reviewIds, setReviewIds] = useState<string[]>([]);
  const [reviewMode, setReviewMode] = useState(false);
  const [reviewPreview, setReviewPreview] = useState<Outputs['prepareReview'] | null>(null);
  const [selected, setSelected] = useState('');
  const [preview, setPreview] = useState<Outputs['prepareImport'] | Outputs['prepareImportV2'] | null>(null);
  const [exportPreview, setExportPreview] = useState<Outputs['prepareExport'] | null>(null);
  const previewHeading = useRef<HTMLHeadingElement>(null);
  // A shorter preview replaces the long delivery form. Preserve the user's
  // reading position at the start of the new step, below the sticky header,
  // instead of retaining the scroll offset of the removed form.
  useLayoutEffect(() => {
    if (!preview && !exportPreview && !reviewPreview) return;
    const heading = previewHeading.current;
    if (!heading) return;
    heading.focus({ preventScroll: true });
    heading.scrollIntoView({ block: 'start', behavior: 'instant' });
  }, [preview, exportPreview, reviewPreview]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');
  useEffect(() => {
    onLockChange(busy || !!preview || !!exportPreview || !!reviewPreview);
    return () => onLockChange(false);
  }, [busy, preview, exportPreview, reviewPreview, onLockChange]);
  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError('');
    setSuccess('');
    try {
      await fn();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Операция не выполнена.');
    } finally {
      setBusy(false);
    }
  };
  if (!enabled)
    return (
      <>
        <Button variant="outline" className={actionButton} disabled>
          Выгрузить решения (.gpg)
        </Button>
        <p className="text-sm">Защищённая выгрузка недоступна до подключения OpenPGP.</p>
      </>
    );
  return (
    <div className="min-w-0 space-y-2 rounded-lg border p-2">
      <h3 className="font-semibold">Защищённый обмен OpenPGP</h3>
      {serverDirectory ? (
        <DeliveryInstructions serverInboxPath={serverDirectory} />
      ) : (
        <p className="text-sm">Каталог доставки пока недоступен.</p>
      )}
      {!ready && (
        <p role="status" className="text-sm">
          Для обмена необходимы действующие ключи обеих сторон и подключённые криптографические службы.
        </p>
      )}
      {!preview && !exportPreview && !reviewPreview && (
        <>
          <Button variant="outline" className={actionButton} disabled={busy || inboxRefreshing} onClick={refreshInbox}>
            {inboxRefreshing ? 'Обновление списка…' : 'Обновить список входящих контейнеров'}
          </Button>
          {version === 2 && (
            <details className="min-w-0 rounded border p-2">
              <summary className="cursor-pointer">Пакетный пересмотр решений</summary>
              <p className="text-sm">
                Выберите карточки для запроса. Решения изменятся только после проверки подписанного пакета и одного
                подтверждения Passkey.
              </p>
              {reviewCards.length === 0 && <p className="text-sm">Нет карточек V2, доступных для пересмотра.</p>}
              {reviewCards.map((card) => (
                <label className="mt-2 flex items-start gap-2 text-sm" key={card.id}>
                  <input
                    type="checkbox"
                    className="mt-1 shrink-0"
                    disabled={busy || !ready}
                    checked={reviewIds.includes(card.id)}
                    onChange={(e) =>
                      setReviewIds((ids) => (e.target.checked ? [...ids, card.id] : ids.filter((id) => id !== card.id)))
                    }
                  />
                  <span className="min-w-0 break-words">{card.title}</span>
                </label>
              ))}
              <Button
                className={actionButton + ' mt-2'}
                variant="outline"
                disabled={
                  !ready ||
                  busy ||
                  reviewIds.length === 0 ||
                  reviewIds.length > 100 ||
                  reviewIds.some((id) => !reviewCards.some((c) => c.id === id))
                }
                onClick={() =>
                  void run(async () => {
                    const result = await requestReview.mutateAsync({ releaseId, cardIds: reviewIds });
                    download(
                      'billok-review-request-' + releaseId + '.json',
                      new Blob([JSON.stringify(result, null, 2) + '\n'], { type: 'application/json;charset=utf-8' }),
                    );
                    setReviewMode(true);
                    setSuccess('Запрос пересмотра сформирован. Решения не изменены.');
                  })
                }
              >
                Выгрузить запрос пересмотра
              </Button>
            </details>
          )}
          {version === 2 && (
            <label className="block text-sm">
              Тип входящего пакета
              <select
                className={field}
                disabled={busy}
                value={reviewMode ? 'review' : 'analysis'}
                onChange={(e) => {
                  setReviewMode(e.target.value === 'review');
                  setSelected('');
                }}
              >
                <option value="analysis">Анализ V2</option>
                <option value="review">Пакет пересмотра решений V2</option>
              </select>
            </label>
          )}
          <label className="block text-sm font-semibold" htmlFor={'upstream-file-' + releaseId}>
            Входящий контейнер .gpg
          </label>
          <select
            id={'upstream-file-' + releaseId}
            className={field}
            value={selected}
            onChange={(e) => setSelected(e.target.value)}
            disabled={busy || !ready}
          >
            <option value="">Выберите файл</option>
            {inbox.map((item) => (
              <option key={item.id} value={item.id}>
                {item.label}
              </option>
            ))}
          </select>
          <Button
            className={actionButton}
            variant="outline"
            disabled={!ready || busy || inboxRefreshing || !inbox.some((item) => item.id === selected)}
            onClick={() =>
              void run(async () => {
                if (version === 2 && reviewMode)
                  setReviewPreview(await prepareReview.mutateAsync({ releaseId, containerId: selected }));
                else
                  setPreview(
                    await (version === 2 ? prepareImportV2 : prepareImport).mutateAsync({
                      releaseId,
                      containerId: selected,
                    }),
                  );
              })
            }
          >
            Проверить контейнер
          </Button>
          <Button
            className={actionButton}
            variant="outline"
            disabled={!ready || busy}
            onClick={() =>
              void run(async () => {
                setExportPreview(await (version === 2 ? prepareExportV2 : prepareExport).mutateAsync({ releaseId }));
              })
            }
          >
            Выгрузить решения (.gpg)
          </Button>
        </>
      )}
      {preview && (
        <div className="space-y-2 break-all">
          <h4
            ref={previewHeading}
            tabIndex={-1}
            className="font-semibold scroll-mt-[calc(4.5rem+env(safe-area-inset-top))]"
          >
            Проверенный анализ: {preview.items.length} карточек
          </h4>
          <p className="text-sm">
            <strong>Подписант:</strong>{' '}
            <span className="font-mono break-all">{preview.binding.signerPrimaryFingerprint}</span>
          </p>
          <p className="text-sm">
            <strong>Ожидаемый SHA-256:</strong> <span className="font-mono break-all">{preview.binding.fileHash}</span>
          </p>
          <p className="text-sm">
            <strong>Вычисленный SHA-256:</strong> <span className="font-mono break-all">{preview.verifiedHash}</span>
          </p>
          <p className="text-sm">
            <strong>SHA-256 контейнера:</strong>{' '}
            <span className="font-mono break-all">{preview.binding.containerHash}</span>
          </p>
          {preview.items.map(({ analysis, previous }) => (
            <details key={analysis.upstreamShas.join('-')} className="min-w-0 rounded border p-2 break-words">
              <summary className="cursor-pointer font-medium">{analysis.titleRu}</summary>
              <p className="text-sm">
                {previous ? 'Обновление существующей карточки; решение будет сохранено.' : 'Новая карточка'}
              </p>
              {analysis.upstreamShas.map((sha) => (
                <p key={sha} className="break-all text-xs">
                  {sha}
                </p>
              ))}
              <RecommendationIndicator
                recommendation={analysis.recommendation}
                version={'componentsV2' in analysis ? 2 : 1}
              />
              {'componentsV2' in analysis &&
                analysis.componentsV2.map((u) => (
                  <div key={u.unitId} className="mt-2 rounded border p-2 text-sm break-words">
                    <p className="font-medium">
                      {u.titleRu} · {u.componentKey}
                    </p>
                    <p>Сейчас: {u.currentRu}</p>
                    <p>Цель: {u.targetRu}</p>
                    <p>{u.reasonRu}</p>
                    <p>Влияние: {u.userImpactRu}</p>
                    <p>Доказательства: {u.evidenceRu}</p>
                    <p>
                      {
                        { adopt: 'Перенести', skip: 'Не переносить', already_implemented: 'Уже реализовано' }[
                          u.proposedAction
                        ]
                      }
                    </p>
                  </div>
                ))}
              <p className="whitespace-pre-wrap">{analysis.descriptionRu}</p>
              {previous && previous.analysis.recommendation !== analysis.recommendation && (
                <p className="text-sm">
                  Прежняя рекомендация: {recommendationLabels[previous.analysis.recommendation]}
                </p>
              )}
              {previous && (
                <p className="text-sm whitespace-pre-wrap">
                  Предыдущая версия: {previous.analysis.titleRu} — {previous.analysis.descriptionRu}
                </p>
              )}
              {(
                [
                  ['Состояние BillOK', 'billokStateRu'],
                  ['Доказательства', 'evidenceRu'],
                  ['Польза', 'benefitRu'],
                  ['Риски', 'risksRu'],
                  ['Компоненты', 'componentsRu'],
                  ['Миграции', 'migrationRu'],
                  ['Обоснование', 'recommendationReasonRu'],
                ] as const
              ).map(([label, field]) => (
                <div className="text-sm whitespace-pre-wrap" key={field}>
                  <strong>{label}: </strong>
                  {analysis[field]}
                  {previous && previous.analysis[field] !== analysis[field] && (
                    <p className="text-muted-foreground">Было: {previous.analysis[field]}</p>
                  )}
                </div>
              ))}
              {previous && (
                <p className="text-sm">
                  Ревизия анализа: {previous.analysisRevision}; ревизия решения: {previous.decisionRevision}. Решение
                  сохранится без изменений.
                </p>
              )}
            </details>
          ))}
          <Button
            className={actionButton}
            disabled={busy}
            onClick={() =>
              void run(async () => {
                const approvalToken = await approveOwnerPrivilegedAction('UPSTREAM_IMPORT', preview.targetId);
                await confirmImport.mutateAsync({ operationId: preview.operationId, approvalToken });
                setPreview(null);
                setSelected('');
                setSuccess('Проверенный анализ импортирован.');
                refresh();
              })
            }
          >
            Импортировать с подтверждением Passkey
          </Button>
        </div>
      )}
      {reviewPreview && (
        <div className="min-w-0 space-y-3 break-words" data-testid="upstream-review-preview">
          <h4
            ref={previewHeading}
            tabIndex={-1}
            className="font-semibold scroll-mt-[calc(4.5rem+env(safe-area-inset-top))]"
          >
            Проверенный пакет пересмотра: {reviewPreview.items.length} карточек
          </h4>
          <p className="text-sm">Весь пакет применяется атомарно. Отказ или ошибка не изменят ни одного решения.</p>
          <p className="break-all text-xs">Подписант: {reviewPreview.binding.signerPrimaryFingerprint}</p>
          <p className="break-all text-xs">SHA-256 пакета: {reviewPreview.binding.fileHash}</p>
          <p className="break-all text-xs">SHA-256 контейнера: {reviewPreview.binding.containerHash}</p>
          {reviewPreview.items.map(({ proposal, previous, previousComponents, proposedComponents }) => {
            const labels = {
              pending: 'Без решения',
              accepted: 'Принято',
              accepted_partial: 'Принято частично',
              rejected: 'Отклонено',
              deferred: 'Отложено',
            };
            return (
              <section key={proposal.cardId} className="min-w-0 space-y-2 rounded border p-2">
                <p className="font-medium">{previous.analysis.titleRu}</p>
                <p>
                  {labels[previous.decision]} → {labels[proposal.newDecision]}
                </p>
                <p className="text-sm">
                  Ревизия решения: {proposal.expectedDecisionRevision}; анализа: {proposal.expectedAnalysisRevision}
                </p>
                <p className="text-sm whitespace-pre-wrap">Прежний комментарий: {previous.comment}</p>
                <p className="text-sm whitespace-pre-wrap">Новый комментарий: {proposal.comment}</p>
                <p className="font-medium text-sm">Прежний объём ({previousComponents.length})</p>
                {previousComponents.map((u) => (
                  <div key={u.unitId} className="text-sm break-words">
                    <p>
                      {u.titleRu}: {u.currentRu} → {u.targetRu}
                    </p>
                    <p className="break-all text-xs">
                      {u.componentKey} · {u.unitId}
                    </p>
                  </div>
                ))}
                <p className="font-medium text-sm">Предлагаемый объём ({proposedComponents.length})</p>
                {proposedComponents.map((u) => (
                  <div key={u.unitId} className="text-sm break-words">
                    <p>
                      {u.titleRu}: {u.currentRu} → {u.targetRu}
                    </p>
                    <p>{u.reasonRu}</p>
                    <p className="break-all text-xs">
                      {u.componentKey} · {u.unitId}
                    </p>
                  </div>
                ))}
                {proposal.upstreamShas.map((sha) => (
                  <p key={sha} className="break-all text-xs">
                    {sha}
                  </p>
                ))}
                {previous.implementationState !== 'not_started' && (
                  <p className="text-sm">
                    Связанная работа не отменяется автоматически. Код и история внедрения останутся без изменений.
                  </p>
                )}
              </section>
            );
          })}
          <Button
            className={actionButton}
            disabled={busy}
            onClick={() =>
              void run(async () => {
                const approvalToken = await approveOwnerPrivilegedAction(
                  'UPSTREAM_DECISION_REVIEW',
                  reviewPreview.targetId,
                );
                await confirmReview.mutateAsync({ operationId: reviewPreview.operationId, approvalToken });
                setReviewPreview(null);
                setSelected('');
                setSuccess('Пакет пересмотра применён. Прежняя история сохранена.');
                refresh();
              })
            }
          >
            Применить весь пакет с Passkey
          </Button>
        </div>
      )}
      {exportPreview && (
        <div className="space-y-2 break-all">
          <h4
            ref={previewHeading}
            tabIndex={-1}
            className="font-semibold scroll-mt-[calc(4.5rem+env(safe-area-inset-top))]"
          >
            Подготовлен снимок решений
          </h4>
          <p className="text-sm">
            <strong>Ревизия выпуска:</strong> {exportPreview.releaseRevision}
          </p>
          <p className="text-sm">
            <strong>SHA-256:</strong> <span className="font-mono break-all">{exportPreview.fileHash}</span>
          </p>
          <p className="text-sm">
            <strong>Подключ получателя:</strong> <span className="font-mono break-all">{exportPreview.recipient}</span>
          </p>
          <Button
            className={actionButton}
            disabled={busy}
            onClick={() =>
              void run(async () => {
                const approvalToken = await approveOwnerPrivilegedAction('UPSTREAM_EXPORT', exportPreview.targetId);
                const result = await confirmExport.mutateAsync({
                  operationId: exportPreview.operationId,
                  approvalToken,
                });
                downloadBinary(result.filename, result.data);
                setExportPreview(null);
                setSuccess('Защищённый файл сформирован.');
              })
            }
          >
            Подписать и выгрузить с Passkey
          </Button>
        </div>
      )}
      {(preview || exportPreview || reviewPreview) && (
        <Button
          className={actionButton}
          variant="outline"
          disabled={busy}
          onClick={() =>
            void run(async () => {
              await cancel.mutateAsync({ operationId: (preview ?? exportPreview ?? reviewPreview)!.operationId });
              setPreview(null);
              setExportPreview(null);
              setReviewPreview(null);
            })
          }
        >
          Отменить операцию
        </Button>
      )}
      {error && (
        <p role="alert" className="text-sm text-destructive break-words">
          {error}
        </p>
      )}
      {success && (
        <p role="status" className="text-sm">
          {success}
        </p>
      )}
    </div>
  );
}

'use client';
import { use, useEffect, useState, useCallback, useRef } from 'react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { useTranslations } from 'use-intl';
import {
  OwnIncomingPayment,
  WithdrawGroupPaymentButton,
  CancelGroupConfirmationButton,
  useGroupPaymentCancellationNotice,
} from '@/components/groups/group-payment-actions';
import { GroupGuestReceiptEditor } from '@/components/receipts/group-guest-receipt-editor';
import { SbpBankLogo } from '@/components/sbp-bank-logo';
import {
  exchangeGroupGuestBrowserLink,
  groupGuestRequest,
  GuestLinkRequestError,
} from '@/lib/browser-enrollment-client';
import { formatCents, centsToDecimal, parseToCents, isValidMoneyInput, MAX_MONEY_CENTS } from '@/lib/money';
import { SBP_BANKS, formatSbpPhoneForDisplay, sbpPhoneForBankInput, isSbpPhoneDraft } from '@/lib/sbp-banks';
import { copyToClipboard } from '@/lib/clipboard';
import type { groupGuestOverview } from '@/server/lib/group-guest-overview';
import { toast } from 'sonner';

type Overview = Awaited<ReturnType<typeof groupGuestOverview>>;
type Contact = { name: string | null; phone: string | null; bankId: string | null; amount: number };
type Incoming = { fromId: string; declarationId?: string; id: string };
export default function GroupGuestPage({ params }: { params: Promise<{ linkId: string }> }) {
  const { linkId } = use(params);
  const [session, setSession] = useState('');
  const [data, setData] = useState<Overview | null>(null);
  const [error, setError] = useState('');
  const [contact, setContact] = useState<{ toId: string; details: Contact } | null>(null);
  const [incoming, setIncoming] = useState<Incoming | null>(null);
  const [amount, setAmount] = useState('');
  const paymentsText = useTranslations('groups.payments');
  const [busy, setBusy] = useState(false);
  const [phone, setPhone] = useState('');
  const [bank, setBank] = useState('');
  const [correction, setCorrection] = useState<{ id: string; revision: number } | null>(null);
  const [reason, setReason] = useState('');
  const requests = useRef(new Map<string, string>());
  const slot = 'billok-group-guest:' + linkId;
  useEffect(() => {
    let disposed = false;
    async function enter() {
      try {
        const secret = window.location.hash.slice(1);
        const selector = secret ? await exchangeGroupGuestBrowserLink(linkId, secret) : sessionStorage.getItem(slot);
        if (!selector) throw new Error();
        const view = await groupGuestRequest<Overview>(selector, { action: 'overview' });
        if (disposed) return;
        sessionStorage.setItem(slot, selector);
        if (secret) window.history.replaceState(null, '', window.location.pathname);
        setSession(selector);
        setData(view);
        setPhone(view.me.phone ?? '');
        setBank(view.me.bankId ?? '');
      } catch {
        if (!disposed) {
          sessionStorage.removeItem(slot);
          setError('Персональная ссылка недоступна. Обратитесь к владельцу группы.');
        }
      }
    }
    // Reopening the personal URL on this same path changes only the
    // fragment. Reinitialize the page rather than reuse a revoked session
    // or allow an in-flight response from the previous session to win.
    function reopen() {
      if (window.location.hash.length > 1) window.location.reload();
    }
    window.addEventListener('hashchange', reopen);
    void enter();
    return () => {
      disposed = true;
      window.removeEventListener('hashchange', reopen);
    };
  }, [linkId, slot]);
  const reload = useCallback(async () => {
    if (!session) return;
    try {
      setData(await groupGuestRequest<Overview>(session, { action: 'overview' }));
    } catch (e) {
      if (e instanceof GuestLinkRequestError && e.status === 403) {
        sessionStorage.removeItem(slot);
        setData(null);
        setSession('');
        setContact(null);
        setError('Гостевой доступ недоступен. Обратитесь к владельцу группы.');
      }
    }
  }, [session, slot]);
  useEffect(() => {
    if (!session) return;
    const timer = window.setInterval(() => void reload(), 5000);
    return () => window.clearInterval(timer);
  }, [session, reload]);
  async function act(payload: unknown, success?: string) {
    if (busy) return false;
    setBusy(true);
    try {
      await groupGuestRequest(session, payload);
      setContact(null);
      if (success) toast.success(success);
      await reload();
      return true;
    } catch {
      toast.error('Не удалось выполнить действие. Проверьте текущие взаиморасчёты и повторите.');
      await reload();
      return false;
    } finally {
      setBusy(false);
    }
  }
  async function showContact(toId: string) {
    setContact(null);
    setBusy(true);
    try {
      setContact({ toId, details: await groupGuestRequest<Contact>(session, { action: 'contact', toId }) });
    } catch {
      toast.error('Реквизиты недоступны.');
      await reload();
    } finally {
      setBusy(false);
    }
  }
  const copy = async (value: string) => {
    if (await copyToClipboard(value)) toast.success('Скопировано.');
    else toast.error('Не удалось скопировать.');
  };
  useGroupPaymentCancellationNotice(linkId, data?.me.id, data?.payments);
  if (!data) return <p role="status">{error || 'Загрузка персонального участия…'}</p>;
  const me = data.me.id;
  const cents = parseToCents(amount);
  const valid =
    isValidMoneyInput(amount) && !/[.,]\d{3,}/.test(amount) && Number.isSafeInteger(cents) && cents <= MAX_MONEY_CENTS;
  const begin = (fromId: string, declarationId?: string) => {
    setCorrection(null);
    setAmount('');
    setIncoming({ fromId, id: crypto.randomUUID(), ...(declarationId ? { declarationId } : {}) });
  };
  return (
    <div className="space-y-4 min-w-0 [overflow-wrap:anywhere]">
      <h1 className="text-2xl font-bold">{data.groupName}</h1>
      <p>Ваше участие: {data.me.name}</p>
      {data.archived && <p>Группа в архиве. Доступна история.</p>}
      <Card>
        <CardHeader>
          <CardTitle>Взаиморасчёты</CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          {!data.debts.length && <p>У вас нет задолженностей и ожидаемых поступлений.</p>}
          {data.debts.map((d) => {
            const outgoing = d.from === me;
            const pending = data.pending.find((p) => p.fromId === d.from && p.toId === d.to);
            const details = contact?.toId === d.to && contact.details.amount === d.amount ? contact.details : null;
            const recipientBank = SBP_BANKS.find((b) => b.id === details?.bankId && b.active !== false);
            const recipientPhone = details?.phone ? formatSbpPhoneForDisplay(details.phone) : null;
            const recipientDigits = details?.phone ? sbpPhoneForBankInput(details.phone) : null;
            return (
              <div
                key={d.from + ':' + d.to}
                data-testid="guest-group-debt-row"
                className="space-y-2 rounded-md border p-3 min-w-0"
              >
                <p>
                  {outgoing ? 'Вы должны: ' : 'Вам должны перевести: '}
                  {d.name}
                </p>
                <p className={outgoing ? 'font-bold text-red-600' : 'font-bold text-emerald-700'}>
                  {formatCents(d.amount)}
                </p>
                {pending && <p>{outgoing ? 'Ожидается подтверждение получателем' : 'Участник сообщил о переводе'}</p>}
                {!data.archived && outgoing && pending && (
                  <WithdrawGroupPaymentButton
                    busy={busy}
                    onWithdraw={() =>
                      void act({ action: 'revoke', toId: pending.toId, id: pending.id }, 'Сообщение об оплате отозвано')
                    }
                  />
                )}
                {!data.archived && outgoing && !pending && (
                  <>
                    <Button
                      className="w-full min-h-11 whitespace-normal"
                      variant="outline"
                      disabled={busy}
                      onClick={() => void showContact(d.to)}
                    >
                      Перевести через СБП
                    </Button>
                    {details && (
                      <div className="space-y-2">
                        {recipientBank && recipientPhone && recipientDigits ? (
                          <>
                            <div className="flex items-center min-w-0 gap-2">
                              <SbpBankLogo bank={recipientBank} unavailableLabel="Логотип банка недоступен" />
                              <span>{recipientBank.name}</span>
                            </div>
                            <p>{recipientPhone}</p>
                            <Button
                              variant="outline"
                              className="w-full min-h-11"
                              onClick={() => void copy(recipientDigits)}
                            >
                              Скопировать номер
                            </Button>
                            <Button
                              variant="outline"
                              className="w-full min-h-11"
                              onClick={() => void copy(centsToDecimal(details.amount))}
                            >
                              Скопировать сумму
                            </Button>
                            <p className="text-sm text-muted-foreground">
                              В приложении банка выберите перевод через СБП по номеру телефона, укажите банк и сумму.
                              Проверьте получателя перед переводом.
                            </p>
                          </>
                        ) : (
                          <p>Получатель не указал реквизиты СБП.</p>
                        )}
                      </div>
                    )}
                    <Button
                      className="w-full min-h-11"
                      disabled={busy}
                      onClick={async () => {
                        const id = requests.current.get(d.to) ?? crypto.randomUUID();
                        requests.current.set(d.to, id);
                        if (await act({ action: 'declare', toId: d.to, id }, 'Ожидается подтверждение получателем'))
                          requests.current.delete(d.to);
                      }}
                    >
                      Я оплатил
                    </Button>
                  </>
                )}
                {!outgoing && !data.archived && (
                  <Button
                    variant="outline"
                    className="w-full min-h-11 whitespace-normal"
                    onClick={() => begin(d.from, pending?.id)}
                  >
                    Подтвердить поступление
                  </Button>
                )}
              </div>
            );
          })}
          {data.pending
            .filter((p) => !data.debts.some((d) => d.from === p.fromId && d.to === p.toId))
            .map((p) => (
              <div key={p.id} className="border rounded-md p-3 space-y-2">
                <p>Перевод: {p.name}. Ожидается подтверждение.</p>
                {!data.archived && p.fromId === me && (
                  <WithdrawGroupPaymentButton
                    busy={busy}
                    onWithdraw={() =>
                      void act({ action: 'revoke', toId: p.toId, id: p.id }, 'Сообщение об оплате отозвано')
                    }
                  />
                )}
                {!data.archived && p.toId === me && (
                  <Button className="w-full min-h-11 whitespace-normal" onClick={() => begin(p.fromId, p.id)}>
                    Подтвердить поступление
                  </Button>
                )}
              </div>
            ))}
          {!data.archived && (
            <OwnIncomingPayment
              members={data.activeMembers.filter(
                (m) =>
                  !data.debts.some((d) => d.from === m.id && d.to === me) &&
                  !data.pending.some((p) => p.fromId === m.id && p.toId === me),
              )}
              busy={busy}
              onSelect={(id) => begin(id)}
            />
          )}
          {!data.archived && (incoming || correction) && (
            <div className="border rounded-md p-3 space-y-2">
              {incoming && (
                <p>
                  Поступление от:{' '}
                  {data.activeMembers.find((m) => m.id === incoming.fromId)?.name ??
                    data.pending.find((p) => p.fromId === incoming.fromId && p.toId === me)?.name ??
                    data.debts.find((d) => d.from === incoming.fromId && d.to === me)?.name ??
                    'Участник'}
                </p>
              )}
              <Label htmlFor="guest-actual">Фактически полученная сумма (₽)</Label>
              <Input id="guest-actual" value={amount} inputMode="decimal" onChange={(e) => setAmount(e.target.value)} />
              {correction && (
                <>
                  <Label htmlFor="guest-correction-reason">Причина корректировки</Label>
                  <Input
                    id="guest-correction-reason"
                    value={reason}
                    onChange={(e) => setReason(e.target.value)}
                    maxLength={500}
                  />
                </>
              )}
              <Button
                className="w-full min-h-11 whitespace-normal"
                disabled={busy || !valid || (!correction && cents <= 0) || (correction !== null && !reason.trim())}
                onClick={async () => {
                  const payload = correction
                    ? {
                        action: 'correct',
                        settlementId: correction.id,
                        expectedRevision: correction.revision,
                        amount: cents,
                        reason,
                      }
                    : { action: 'confirm', ...incoming, amount: cents };
                  if (await act(payload, 'Поступление сохранено')) {
                    setIncoming(null);
                    setCorrection(null);
                  }
                }}
              >
                Сохранить поступление
              </Button>
              <Button
                variant="ghost"
                className="w-full min-h-11"
                onClick={() => {
                  setIncoming(null);
                  setCorrection(null);
                }}
              >
                Отмена
              </Button>
            </div>
          )}
        </CardContent>
      </Card>
      {!data.archived && (
        <Card>
          <CardHeader>
            <CardTitle>Ваши реквизиты СБП</CardTitle>
          </CardHeader>
          <CardContent className="space-y-2">
            <Label htmlFor="guest-phone">Телефон</Label>
            <Input
              id="guest-phone"
              value={phone}
              inputMode="tel"
              onChange={(e) => {
                if (isSbpPhoneDraft(e.target.value)) setPhone(e.target.value);
              }}
            />
            <Label htmlFor="guest-bank">Банк</Label>
            <select
              id="guest-bank"
              className="w-full min-w-0 min-h-11 rounded-md border bg-background p-2"
              value={bank}
              onChange={(e) => setBank(e.target.value)}
            >
              <option value="">Выберите банк</option>
              {SBP_BANKS.filter((b) => b.active !== false).map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name}
                </option>
              ))}
            </select>
            <Button
              className="w-full min-h-11"
              disabled={busy}
              onClick={() =>
                void act({ action: 'profile', phone: phone || null, bankId: bank || null }, 'Реквизиты сохранены')
              }
            >
              Сохранить
            </Button>
          </CardContent>
        </Card>
      )}
      <Card>
        <CardHeader>
          <CardTitle>Ваши чеки и расходы</CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          {!data.receipts.length && !data.expenses.length && <p>Пока нет чеков с вашим участием.</p>}
          {data.receipts.map((r) => (
            <div key={r.id} className="border rounded-md p-3 space-y-2">
              <p className="font-semibold">{r.title}</p>
              <p>{r.finalized ? 'Завершён' : 'В редактировании'}</p>
              {r.editable && (
                <GroupGuestReceiptEditor receiptId={r.id} items={r.editableItems} tip={r.tip} busy={busy} act={act} />
              )}
              {!r.editable &&
                r.items.map((i) => (
                  <p key={i.id}>
                    {i.name} · {i.parts} ч. {i.amount !== null && ' · ' + formatCents(i.amount)}
                  </p>
                ))}
              {r.tip > 0 && <p>Чаевые: {formatCents(r.tip)}</p>}
              {r.personalAmount !== null && <p>Ваша доля: {formatCents(r.personalAmount)}</p>}
              {r.finalized && <p>Учтено в балансе группы: {formatCents(r.ledgerShare)}</p>}
              {r.representative && <p>Ответственный за общую оплату: {r.representative}</p>}
            </div>
          ))}
          {data.expenses.map((e) => (
            <div key={e.id} className="border rounded-md p-3">
              <p>{e.title}</p>
              <p>Ваша доля: {formatCents(e.ownShare)}</p>
              {e.paidAmount !== null && <p>Вы оплатили: {formatCents(e.paidAmount)}</p>}
            </div>
          ))}
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>История ваших переводов</CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          {!data.payments.length && <p>Пока нет переводов.</p>}
          {data.payments.map((p) => (
            <div key={p.id} className="border rounded-md p-3 space-y-2">
              <p>
                Отправитель: {p.from}; получатель: {p.to}
              </p>
              <p>
                {formatCents(p.amount)} · {new Date(p.settledAt).toLocaleDateString('ru-RU')}
              </p>
              <p>
                {p.recipientConfirmed
                  ? p.amount === 0
                    ? paymentsText('cancelled')
                    : 'Подтверждено получателем'
                  : 'Записано ранее'}
              </p>
              {!data.archived && p.recipientConfirmed && p.amount > 0 && p.toId === me && p.fromId !== me && (
                <CancelGroupConfirmationButton
                  busy={busy}
                  onCancel={() =>
                    act(
                      {
                        action: 'correct',
                        settlementId: p.id,
                        expectedRevision: p.confirmationRevision,
                        amount: 0,
                        reason: paymentsText('cancelReason'),
                      },
                      paymentsText('cancelled'),
                    )
                  }
                />
              )}
              {!data.archived && p.recipientConfirmed && p.amount > 0 && p.toId === me && p.fromId !== me && (
                <Button
                  variant="outline"
                  className="w-full min-h-11 whitespace-normal"
                  onClick={() => {
                    setIncoming(null);
                    setCorrection({ id: p.id, revision: p.confirmationRevision });
                    setAmount(centsToDecimal(p.amount));
                    setReason('');
                  }}
                >
                  Скорректировать поступление
                </Button>
              )}
            </div>
          ))}
        </CardContent>
      </Card>
    </div>
  );
}

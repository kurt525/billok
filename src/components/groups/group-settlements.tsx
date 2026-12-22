'use client';

import { useState, useRef } from 'react';
import { useTranslations } from 'use-intl';
import { toast } from 'sonner';
import { trpc } from '@/lib/trpc';
import { formatCents, centsToDecimal, isValidMoneyInput, parseToCents, MAX_MONEY_CENTS } from '@/lib/money';
import { SBP_BANKS, formatSbpPhoneForDisplay, sbpPhoneForBankInput } from '@/lib/sbp-banks';
import { copyToClipboard } from '@/lib/clipboard';
import { SbpBankLogo } from '@/components/sbp-bank-logo';
import { localizedTrpcError } from '@/lib/localized-trpc-error';
import { Button } from '@/components/ui/button';
import { Card, CardHeader, CardTitle, CardContent } from '@/components/ui/card';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';

type Debt = { from: string; to: string; amount: number };
type Member = { id: string; name: string | null; email: string };
type Declaration = { id: string; fromId: string; toId: string; settlementId: string | null };
type Confirmation = { id: string; fromId: string; declarationId?: string };
type Contact = { name: string | null; phone: string | null; bankId: string | null; amount: number };

export function GroupSettlements({
  groupId,
  debtRows,
  members,
  activeIds,
  myId,
  archived,
}: {
  groupId: string;
  debtRows: Debt[];
  members: Member[];
  activeIds: string[];
  myId: string;
  archived: boolean;
}) {
  const t = useTranslations('groups');
  const tc = useTranslations('common');
  const utils = trpc.useUtils();
  const declarations = trpc.settlements.declarations.useQuery({ groupId }, { refetchInterval: 5000 });
  const pending = (declarations.data ?? []).filter((d) => !d.settlementId);
  const [dialog, setDialog] = useState<Confirmation | null>(null);
  const [amount, setAmount] = useState('');
  const [directSender, setDirectSender] = useState('');
  const name = (id: string) =>
    members.find((m) => m.id === id)?.name ?? members.find((m) => m.id === id)?.email ?? t('detail.unknown');
  const active = new Set(activeIds);
  const refresh = async () => {
    await Promise.all([
      utils.settlements.declarations.invalidate({ groupId }),
      utils.settlements.list.invalidate({ groupId }),
      utils.balances.getSimplifiedDebts.invalidate({ groupId }),
      utils.balances.getGroupBalances.invalidate({ groupId }),
      utils.balances.getOverallDebts.invalidate(),
      utils.balances.getDashboard.invalidate(),
    ]);
  };
  const confirmation = trpc.settlements.confirm.useMutation({
    onSuccess: async () => {
      setDialog(null);
      setAmount('');
      toast.success(t('mutual.confirmed'));
      await refresh();
    },
    onError: (err) => toast.error(localizedTrpcError(err, tc('errors.generic'))),
  });
  const start = (id: string, declaration?: Declaration) => {
    setAmount('');
    setDialog({ id: crypto.randomUUID(), fromId: id, ...(declaration ? { declarationId: declaration.id } : {}) });
  };
  const cents = parseToCents(amount);
  const valid =
    isValidMoneyInput(amount) &&
    !/[.,]\d{3,}/.test(amount) &&
    Number.isSafeInteger(cents) &&
    cents > 0 &&
    cents <= MAX_MONEY_CENTS;
  const outgoing = debtRows.filter((d) => d.from === myId);
  const incoming = debtRows.filter((d) => d.to === myId);
  const other = debtRows.filter((d) => d.from !== myId && d.to !== myId);
  const unlinked = pending.filter((p) => !debtRows.some((d) => d.from === p.fromId && d.to === p.toId));
  const pendingFor = (from: string, to: string) => pending.find((d) => d.fromId === from && d.toId === to);
  return (
    <Card className="min-w-0">
      <CardHeader>
        <CardTitle className="min-w-0 text-base [overflow-wrap:anywhere]" data-testid="balances-title">
          {t('detail.balances')}
        </CardTitle>
      </CardHeader>
      <CardContent className="min-w-0 space-y-4">
        {!debtRows.length && <p className="text-sm text-muted-foreground">{t('detail.allSettledUp')}</p>}
        {!!debtRows.length && !outgoing.length && !incoming.length && (
          <p className="text-sm text-muted-foreground">{t('mutual.personalZero')}</p>
        )}
        {!!outgoing.length && (
          <section className="space-y-2">
            <h3 className="font-semibold">{t('mutual.outgoing')}</h3>
            {outgoing.map((d) => (
              <div
                key={d.to}
                data-testid="group-debt-row"
                className="min-h-11 min-w-0 space-y-2 rounded-md border p-3 [overflow-wrap:anywhere]"
              >
                <div className="flex min-w-0 flex-wrap justify-between gap-2">
                  <span className="min-w-0 flex-1 basis-24">{t('mutual.youOwe', { name: name(d.to) })}</span>
                  <span
                    className="ml-auto font-semibold tabular-nums text-red-600 dark:text-red-400"
                    data-testid="group-debt-amount"
                  >
                    {formatCents(d.amount)}
                  </span>
                </div>
                {pendingFor(myId, d.to) ? (
                  <p className="text-sm text-muted-foreground">{t('mutual.awaiting')}</p>
                ) : !archived && active.has(d.to) ? (
                  <OutgoingPayment groupId={groupId} toId={d.to} amount={d.amount} refresh={refresh} />
                ) : !archived ? (
                  <p className="text-sm text-muted-foreground">{t('mutual.inactive')}</p>
                ) : null}
              </div>
            ))}
          </section>
        )}
        {!!incoming.length && (
          <section className="space-y-2">
            <h3 className="font-semibold">{t('mutual.incoming')}</h3>
            {incoming.map((d) => (
              <div
                key={d.from}
                data-testid="group-debt-row"
                className="min-h-11 min-w-0 space-y-2 rounded-md border p-3 [overflow-wrap:anywhere]"
              >
                <div className="flex min-w-0 flex-wrap justify-between gap-2">
                  <span className="min-w-0 flex-1 basis-24">{t('mutual.owesYou', { name: name(d.from) })}</span>
                  <span
                    className="ml-auto font-semibold tabular-nums text-emerald-700 dark:text-emerald-400"
                    data-testid="group-debt-amount"
                  >
                    {formatCents(d.amount)}
                  </span>
                </div>
                {pendingFor(d.from, myId) && <p className="text-sm font-medium">{t('mutual.declared')}</p>}
                {!archived && members.some((m) => m.id === d.from) && (
                  <Button
                    type="button"
                    className="min-h-11 w-full whitespace-normal"
                    variant="outline"
                    onClick={() => start(d.from, pendingFor(d.from, myId))}
                  >
                    {t('mutual.confirm')}
                  </Button>
                )}
              </div>
            ))}
          </section>
        )}
        {!!other.length && (
          <section className="space-y-2">
            <h3 className="font-semibold">{t('mutual.others')}</h3>
            {other.map((d) => (
              <div
                key={d.from + ':' + d.to}
                data-testid="group-debt-row"
                className="flex min-h-11 min-w-0 flex-wrap items-center justify-between gap-2 rounded-md border p-3 [overflow-wrap:anywhere]"
              >
                <span className="min-w-0 flex-1 basis-24">
                  {t('mutual.otherDebt', { from: name(d.from), to: name(d.to) })}
                </span>
                <span className="ml-auto font-semibold tabular-nums" data-testid="group-debt-amount">
                  {formatCents(d.amount)}
                </span>
              </div>
            ))}
          </section>
        )}
        {!!unlinked.length && (
          <section className="space-y-2">
            <h3 className="font-semibold">{t('mutual.pending')}</h3>
            {unlinked.map((p) => (
              <div key={p.id} className="min-w-0 space-y-2 rounded-md border p-3 [overflow-wrap:anywhere]">
                <p>
                  {p.toId === myId
                    ? t('mutual.pendingFrom', { name: name(p.fromId) })
                    : t('mutual.pendingTo', { name: name(p.toId) })}
                </p>
                <p className="text-sm text-muted-foreground">{t('mutual.changed')}</p>
                {!archived && p.toId === myId && (
                  <Button
                    className="min-h-11 w-full whitespace-normal"
                    variant="outline"
                    onClick={() => start(p.fromId, p)}
                  >
                    {t('mutual.confirm')}
                  </Button>
                )}
              </div>
            ))}
          </section>
        )}
        {!archived && activeIds.some((id) => id !== myId) && (
          <div className="min-w-0 space-y-2 border-t pt-3">
            <Label htmlFor="group-direct-sender">{t('mutual.direct')}</Label>
            <select
              id="group-direct-sender"
              value={directSender}
              onChange={(e) => setDirectSender(e.target.value)}
              className="min-h-11 w-full min-w-0 rounded-md border bg-background p-2"
            >
              <option value="">{t('settle.selectMember')}</option>
              {activeIds
                .filter((id) => id !== myId)
                .map((id) => (
                  <option key={id} value={id}>
                    {name(id)}
                  </option>
                ))}
            </select>
            <Button
              type="button"
              variant="outline"
              className="min-h-11 w-full whitespace-normal"
              disabled={!active.has(directSender) || directSender === myId}
              onClick={() => start(directSender, pendingFor(directSender, myId))}
            >
              {t('mutual.confirm')}
            </Button>
          </div>
        )}
        <Dialog
          open={dialog !== null}
          onOpenChange={(open) => {
            if (!open && !confirmation.isPending) setDialog(null);
          }}
        >
          <DialogContent className="max-h-[calc(100dvh-2rem)] min-w-0 overflow-y-auto [overflow-wrap:anywhere]">
            <DialogHeader>
              <DialogTitle>{t('mutual.confirm')}</DialogTitle>
              <DialogDescription>
                {dialog && t('mutual.confirmDescription', { name: name(dialog.fromId) })}
              </DialogDescription>
            </DialogHeader>
            <Label htmlFor="group-payment-actual">{t('mutual.actual')}</Label>
            <Input
              id="group-payment-actual"
              inputMode="decimal"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              autoComplete="off"
              disabled={confirmation.isPending}
            />
            <DialogFooter>
              <Button
                type="button"
                className="min-h-11 whitespace-normal"
                disabled={!valid || confirmation.isPending || !dialog}
                onClick={() =>
                  dialog &&
                  confirmation.mutate({
                    groupId,
                    fromId: dialog.fromId,
                    id: dialog.id,
                    amount: cents,
                    ...(dialog.declarationId ? { declarationId: dialog.declarationId } : {}),
                  })
                }
              >
                {t('mutual.confirm')}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </CardContent>
    </Card>
  );
}

function OutgoingPayment({
  groupId,
  toId,
  amount,
  refresh,
}: {
  groupId: string;
  toId: string;
  amount: number;
  refresh: () => Promise<void>;
}) {
  const t = useTranslations('groups.mutual');
  const tc = useTranslations('common');
  const [contact, setContact] = useState<Contact | null>(null);
  const requestId = useRef<string | null>(null);
  const read = trpc.settlements.recipientContact.useMutation({
    gcTime: 0,
    onSuccess: setContact,
    onError: (err) => {
      setContact(null);
      toast.error(localizedTrpcError(err, tc('errors.generic')));
    },
  });
  const declare = trpc.settlements.declare.useMutation({
    onSuccess: async () => {
      setContact(null);
      toast.success(t('awaiting'));
      await refresh();
    },
    onError: (err) => toast.error(localizedTrpcError(err, tc('errors.generic'))),
  });
  const bank = SBP_BANKS.find((b) => b.id === contact?.bankId && b.active !== false);
  const phone = contact?.phone ? formatSbpPhoneForDisplay(contact.phone) : null;
  const digits = contact?.phone ? sbpPhoneForBankInput(contact.phone) : null;
  const copy = async (value: string) => {
    if (await copyToClipboard(value)) toast.success(t('copied'));
    else toast.error(t('copyFailed'));
  };
  return (
    <div className="min-w-0 space-y-2">
      <Button
        type="button"
        variant="outline"
        className="min-h-11 w-full whitespace-normal"
        disabled={read.isPending}
        onClick={() => {
          setContact(null);
          read.mutate({ groupId, toId });
        }}
      >
        {t('sbp')}
      </Button>
      {contact && (
        <div className="min-w-0 space-y-2 rounded-md border p-3 text-sm [overflow-wrap:anywhere]">
          {contact.amount !== amount ? (
            <p className="text-muted-foreground">{t('changedRefresh')}</p>
          ) : bank && phone ? (
            <>
              <p>{t('recipient', { name: contact.name ?? '' })}</p>
              <div className="flex min-w-0 items-center gap-2">
                <SbpBankLogo bank={bank} unavailableLabel={t('bankUnavailable')} />
                <span className="min-w-0">{bank.name}</span>
              </div>
              <p className="font-semibold tabular-nums">{phone}</p>
              <Button
                type="button"
                variant="outline"
                className="min-h-11 w-full whitespace-normal"
                disabled={!digits}
                onClick={() => digits && void copy(digits)}
              >
                {t('copyPhone')}
              </Button>
              <p className="font-semibold">{formatCents(contact.amount)}</p>
              <Button
                type="button"
                variant="outline"
                className="min-h-11 w-full whitespace-normal"
                onClick={() => void copy(centsToDecimal(contact.amount))}
              >
                {t('copyAmount')}
              </Button>
              <p className="text-muted-foreground">{t('bankInstructions')}</p>
            </>
          ) : (
            <p>{t('noDetails')}</p>
          )}
        </div>
      )}
      <Button
        type="button"
        className="min-h-11 w-full whitespace-normal"
        disabled={declare.isPending}
        onClick={() => {
          requestId.current ??= crypto.randomUUID();
          declare.mutate({ groupId, toId, id: requestId.current });
        }}
      >
        {t('paid')}
      </Button>
    </div>
  );
}

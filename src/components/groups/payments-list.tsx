'use client';

import { useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { trpc } from '@/lib/trpc';
import { formatCents, centsToDecimal, isValidMoneyInput, parseToCents, MAX_MONEY_CENTS } from '@/lib/money';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Handshake, Trash2, Pencil } from 'lucide-react';
import { toast } from 'sonner';
import { localizedTrpcError } from '@/lib/localized-trpc-error';
import { CancelGroupConfirmationButton, useGroupPaymentCancellationNotice } from './group-payment-actions';

type PendingDelete = { id: string; from: string; to: string; amount: string; date: string };

/**
 * Payments recorded with Settle up, newest first. The payer, or a group
 * owner/admin, can delete a mistaken one (#261). Renders nothing until the
 * group has a payment.
 */
export function PaymentsList({
  groupId,
  groupCurrency,
  currentUserId,
  isOwnerOrAdmin,
  archived,
}: {
  groupId: string;
  groupCurrency: string;
  currentUserId: string | undefined;
  isOwnerOrAdmin: boolean;
  archived: boolean;
}) {
  const t = useTranslations('groups');
  const tc = useTranslations('common');
  const locale = useLocale();
  const utils = trpc.useUtils();
  const [pending, setPending] = useState<PendingDelete | null>(null);
  const [correction, setCorrection] = useState<{ id: string; revision: number; from: string } | null>(null);
  const [actual, setActual] = useState('');
  const [reason, setReason] = useState('');
  const correctedAmount = parseToCents(actual);
  const validCorrection =
    isValidMoneyInput(actual) &&
    !/[.,]\d{3,}/.test(actual) &&
    Number.isSafeInteger(correctedAmount) &&
    correctedAmount >= 0 &&
    correctedAmount <= MAX_MONEY_CENTS &&
    reason.trim().length > 0 &&
    reason.trim().length <= 500;
  const correct = trpc.settlements.correct.useMutation({
    onSuccess: async () => {
      setCorrection(null);
      toast.success(t('payments.corrected'));
      await Promise.all([
        utils.settlements.list.invalidate({ groupId }),
        utils.settlements.declarations.invalidate({ groupId }),
        utils.balances.getGroupBalances.invalidate({ groupId }),
        utils.balances.getSimplifiedDebts.invalidate({ groupId }),
        utils.balances.getOverallDebts.invalidate(),
        utils.balances.getDashboard.invalidate(),
      ]);
    },
    onError: (err) => toast.error(localizedTrpcError(err, tc('errors.generic'))),
  });

  const payments = trpc.settlements.list.useInfiniteQuery(
    { groupId, limit: 10 },
    { getNextPageParam: (lastPage) => lastPage.nextCursor, initialCursor: undefined, refetchInterval: 5000 },
  );

  const remove = trpc.settlements.delete.useMutation({
    onSuccess: () => {
      toast.success(t('payments.deleted'));
      setPending(null);
      void utils.settlements.list.invalidate({ groupId });
      void utils.balances.getGroupBalances.invalidate({ groupId });
      void utils.balances.getSimplifiedDebts.invalidate({ groupId });
      void utils.balances.getDashboard.invalidate();
    },
    onError: (err) => toast.error(localizedTrpcError(err, tc('errors.generic'))),
  });

  const items = payments.data?.pages.flatMap((page) => page.items) ?? [];
  useGroupPaymentCancellationNotice(groupId, currentUserId, payments.data ? items : undefined);
  if (items.length === 0) return null;

  return (
    <div data-testid="payments-section">
      <h2 className="mb-4 text-lg font-semibold">{t('payments.title')}</h2>
      <Card className="divide-y divide-border overflow-hidden">
        {items.map((p, index) => {
          const from = p.originalFromName ?? p.from.name ?? p.from.email ?? t('detail.unknown');
          const to = p.originalToName ?? p.to.name ?? p.to.email ?? t('detail.unknown');
          // Settlements are recorded directly in RUB kopecks; no legacy FX conversion.
          const amount = formatCents(p.amount, groupCurrency, locale);
          const date = new Date(p.settledAt).toLocaleDateString(locale);
          const internal = p.fromId === p.toId;
          const canDelete =
            !archived && !internal && !p.recipientConfirmed && (isOwnerOrAdmin || p.fromId === currentUserId);
          const canCorrect = !archived && !internal && p.recipientConfirmed && p.amount > 0 && p.toId === currentUserId;
          return (
            <div
              key={p.id}
              className={`flex min-w-0 flex-wrap items-center justify-between gap-3 px-4 py-3 ${index % 2 === 1 ? 'bg-muted/20' : ''}`}
              data-testid="payment-row"
            >
              <div className="flex min-w-0 flex-1 items-start gap-3">
                <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-accent">
                  <Handshake className="h-3.5 w-3.5 text-accent-foreground" />
                </div>
                <div className="min-w-0 flex-1">
                  <p className="flex min-w-0 flex-wrap items-center gap-1.5 font-medium">
                    <span className="min-w-0 [overflow-wrap:anywhere]">
                      {t('payments.senderRecipient', { from, to })}
                    </span>
                  </p>
                  <p
                    data-testid="payment-note"
                    className="min-w-0 text-sm text-muted-foreground [overflow-wrap:anywhere]"
                  >
                    {date}
                    {internal && ` · ${t('payments.mergedInternal')}`}
                    {p.note && ` · ${p.note}`}
                    {p.recipientConfirmed
                      ? ` · ${t(p.amount === 0 ? 'payments.cancelled' : p.confirmationRevision > 0 ? 'payments.corrected' : 'payments.verified')}`
                      : ` · ${t('payments.legacy')}`}
                  </p>
                </div>
              </div>
              <div className="ml-auto flex min-w-0 max-w-full flex-wrap items-center justify-end gap-2">
                <p
                  data-testid="payment-amount"
                  className="min-w-0 max-w-full text-right text-lg font-semibold tabular-nums [overflow-wrap:anywhere]"
                >
                  {amount}
                </p>
                {canCorrect && (
                  <CancelGroupConfirmationButton
                    busy={correct.isPending}
                    onCancel={async () => {
                      try {
                        await correct.mutateAsync({
                          groupId,
                          settlementId: p.id,
                          expectedRevision: p.confirmationRevision,
                          amount: 0,
                          reason: t('payments.cancelReason'),
                        });
                        return true;
                      } catch {
                        return false;
                      }
                    }}
                  />
                )}
                {canCorrect && (
                  <Button
                    variant="ghost"
                    size="icon"
                    className="size-11 shrink-0"
                    aria-label={t('payments.correct')}
                    onClick={() => {
                      setCorrection({ id: p.id, revision: p.confirmationRevision, from });
                      setActual(centsToDecimal(p.amount));
                      setReason('');
                    }}
                  >
                    <Pencil className="size-4" />
                  </Button>
                )}
                {canDelete && (
                  <Button
                    variant="ghost"
                    size="icon"
                    className="size-11 shrink-0 text-muted-foreground hover:text-destructive"
                    aria-label={t('payments.deleteLabel', { from, to, amount })}
                    onClick={() => setPending({ id: p.id, from, to, amount, date })}
                    data-testid="delete-payment"
                  >
                    <Trash2 className="h-4 w-4" />
                  </Button>
                )}
              </div>
            </div>
          );
        })}
      </Card>
      {payments.hasNextPage && (
        <Button
          variant="ghost"
          size="sm"
          className="mt-2 min-h-11"
          disabled={payments.isFetchingNextPage}
          onClick={() => void payments.fetchNextPage()}
        >
          {t('payments.showMore')}
        </Button>
      )}

      <Dialog
        open={correction !== null}
        onOpenChange={(open) => {
          if (!open && !correct.isPending) setCorrection(null);
        }}
      >
        <DialogContent className="max-h-[calc(100dvh-2rem)] min-w-0 overflow-y-auto [overflow-wrap:anywhere]">
          <DialogHeader>
            <DialogTitle>{t('payments.correct')}</DialogTitle>
            <DialogDescription>
              {correction && t('payments.correctDescription', { from: correction.from })}
            </DialogDescription>
          </DialogHeader>
          <Label htmlFor="group-correct-amount">{t('mutual.actual')}</Label>
          <Input
            id="group-correct-amount"
            value={actual}
            inputMode="decimal"
            onChange={(event) => setActual(event.target.value)}
            disabled={correct.isPending}
          />
          <Label htmlFor="group-correct-reason">{t('payments.reason')}</Label>
          <Input
            id="group-correct-reason"
            value={reason}
            maxLength={500}
            onChange={(event) => setReason(event.target.value)}
            disabled={correct.isPending}
          />
          <DialogFooter>
            <Button
              type="button"
              className="min-h-11 whitespace-normal"
              disabled={!validCorrection || correct.isPending || !correction}
              onClick={() =>
                correction &&
                correct.mutate({
                  groupId,
                  settlementId: correction.id,
                  expectedRevision: correction.revision,
                  amount: correctedAmount,
                  reason: reason.trim(),
                })
              }
            >
              {t('payments.correct')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog open={pending !== null} onOpenChange={(open) => !open && setPending(null)}>
        <DialogContent
          className="max-h-[calc(100dvh-2rem)] min-w-0 overflow-y-auto overscroll-contain pb-[calc(1rem+env(safe-area-inset-bottom))] [overflow-wrap:anywhere]"
          data-testid="mobile-payment-delete-dialog"
        >
          <DialogHeader>
            <DialogTitle>{t('payments.deleteTitle')}</DialogTitle>
            {pending && (
              <DialogDescription>
                {t('payments.deleteDescription', {
                  from: pending.from,
                  to: pending.to,
                  amount: pending.amount,
                  date: pending.date,
                })}
              </DialogDescription>
            )}
          </DialogHeader>
          <DialogFooter className="flex min-w-0 flex-wrap gap-2">
            <Button
              variant="outline"
              className="min-h-11 min-w-11"
              data-testid="cancel-delete-payment"
              onClick={() => setPending(null)}
            >
              {tc('actions.cancel')}
            </Button>
            <Button
              variant="destructive"
              className="min-h-11 min-w-11"
              disabled={remove.isPending}
              onClick={() => pending && remove.mutate({ groupId, settlementId: pending.id })}
              data-testid="confirm-delete-payment"
            >
              {remove.isPending ? t('payments.deleting') : tc('actions.delete')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

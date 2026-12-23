'use client';
import { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';

export function WithdrawGroupPaymentButton({ busy, onWithdraw }: { busy: boolean; onWithdraw: () => void }) {
  const t = useTranslations('split.claim');
  return (
    <Button
      type="button"
      variant="outline"
      className="min-h-11 w-full whitespace-normal"
      disabled={busy}
      onClick={onWithdraw}
      data-testid="group-withdraw-payment"
    >
      {t('paymentUnmarkAction')}
    </Button>
  );
}

/** A real incoming transfer can survive a changed net balance. Keep this
 * separate from outgoing payment rows, with an explicit sender direction. */
export function OwnIncomingPayment({
  members,
  busy,
  onSelect,
}: {
  members: { id: string; name: string }[];
  busy: boolean;
  onSelect: (senderId: string) => void;
}) {
  const t = useTranslations('groups.mutual');
  const [sender, setSender] = useState('');
  if (!members.length) return null;
  return (
    <details className="min-w-0 border-t pt-3">
      <summary className="cursor-pointer min-h-11 py-2 [overflow-wrap:anywhere]">{t('direct')}</summary>
      <div className="min-w-0 space-y-2 pt-2">
        <Label htmlFor="group-own-incoming-sender">{t('directSender')}</Label>
        <select
          id="group-own-incoming-sender"
          className="min-h-11 w-full min-w-0 rounded-md border bg-background p-2"
          value={sender}
          onChange={(e) => setSender(e.target.value)}
        >
          <option value="">{t('directSelect')}</option>
          {members.map((m) => (
            <option key={m.id} value={m.id}>
              {m.name}
            </option>
          ))}
        </select>
        <Button
          type="button"
          variant="outline"
          className="min-h-11 w-full whitespace-normal"
          disabled={busy || !members.some((m) => m.id === sender)}
          onClick={() => onSelect(sender)}
        >
          {t('directContinue')}
        </Button>
      </div>
    </details>
  );
}

export function CancelGroupConfirmationButton({ busy, onCancel }: { busy: boolean; onCancel: () => Promise<boolean> }) {
  const t = useTranslations('split.claim');
  const g = useTranslations('groups.payments');
  const c = useTranslations('common');
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        type="button"
        variant="outline"
        className="min-h-11 max-w-full whitespace-normal"
        disabled={busy}
        onClick={() => setOpen(true)}
        data-testid="group-cancel-confirmation"
      >
        {t('payerPaymentCancelAction')}
      </Button>
      <Dialog open={open} onOpenChange={(value) => !busy && setOpen(value)}>
        <DialogContent className="min-w-0 max-h-[calc(100dvh-2rem)] overflow-y-auto [overflow-wrap:anywhere]">
          <DialogHeader>
            <DialogTitle>{t('payerPaymentCancelAction')}</DialogTitle>
            <DialogDescription>{g('cancelConfirm')}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={() => setOpen(false)}>
              {c('actions.cancel')}
            </Button>
            <Button
              type="button"
              variant="destructive"
              disabled={busy}
              onClick={async () => {
                if (await onCancel()) setOpen(false);
              }}
            >
              {t('payerPaymentCancelAction')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

// The private history is polled for both guest and account pages. Notify the
// actual sender once when an already observed confirmation is withdrawn.
// A later visit still shows the persistent cancelled history record.
export function useGroupPaymentCancellationNotice(
  scope: string,
  actorId: string | undefined,
  payments:
    | { id: string; fromId: string; amount: number; recipientConfirmed: boolean; confirmationRevision: number }[]
    | undefined,
) {
  const t = useTranslations('split.claim');
  const previous = useRef<{ scope: string; amounts: Map<string, number> }>({ scope, amounts: new Map() });
  useEffect(() => {
    if (previous.current.scope !== scope) previous.current = { scope, amounts: new Map() };
    if (!payments || !actorId) return;
    for (const p of payments) {
      if (!p.recipientConfirmed || p.fromId !== actorId) continue;
      const last = previous.current.amounts.get(p.id);
      if (last !== undefined && last > 0 && p.amount === 0 && p.confirmationRevision > 0)
        toast.info(t('paymentCancelNoticeToast'));
      previous.current.amounts.set(p.id, p.amount);
    }
  }, [scope, actorId, payments, t]);
}

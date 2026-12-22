'use client';

import { useState } from 'react';
import { useTranslations } from 'use-intl';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import type { inferRouterOutputs } from '@trpc/server';
import type { AppRouter } from '@/server/trpc/router';
import { guestVisualColorStyle } from '@/lib/guest-visual-color';
import { receiptParticipantChipClass, ReceiptPartsBadge } from './participant-chip';
import { trpc } from '@/lib/trpc';
import { centsToDecimal, formatCents, isValidMoneyInput, MAX_MONEY_CENTS, parseToCents } from '@/lib/money';
import { parseReceiptQuantity } from '@/lib/receipt-quantity';
import { planGroupReceiptRevision } from '@/lib/group-receipt-revision';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { LoadingSpinner } from '@/components/ui/loading-spinner';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { localizedTrpcError } from '@/lib/localized-trpc-error';
import { ArrowLeft, Plus } from 'lucide-react';

type Outputs = inferRouterOutputs<AppRouter>;
type ReceiptData = Outputs['receipts']['getReceiptItems'];
type Member = { id: string; name: string };
type Draft = { id: string; name: string; quantity: string; price: string; parts: Record<string, string> };

function readDraft(item: Draft) {
  const quantity = parseReceiptQuantity(item.quantity);
  const totalPrice = parseToCents(item.price);
  if (
    !item.name.trim() ||
    quantity === null ||
    !isValidMoneyInput(item.price) ||
    /[.,]\d{3,}/.test(item.price) ||
    totalPrice < 0 ||
    totalPrice > MAX_MONEY_CENTS ||
    !Number.isSafeInteger(totalPrice)
  )
    return null;
  return { id: item.id, name: item.name.trim(), quantity, totalPrice };
}

export function GroupReceiptRevisionEditor({
  groupId,
  expenseId,
  receiptId,
  members,
  names,
  title,
}: {
  groupId: string;
  expenseId: string;
  receiptId: string;
  members: Member[];
  names: Record<string, string>;
  title: string;
}) {
  const t = useTranslations('expenses');
  const profile = trpc.auth.getProfile.useQuery();
  const receipt = trpc.receipts.getReceiptItems.useQuery(
    { receiptId },
    { refetchOnMount: 'always', refetchInterval: 3000 },
  );
  const href = `/groups/${groupId}/expenses/${expenseId}`;
  if (receipt.isLoading || profile.isLoading) return <LoadingSpinner />;
  if (
    !receipt.data ||
    !profile.data ||
    receipt.data.receipt.creatorId !== profile.data.id ||
    !receipt.data.receipt.extractedData
  ) {
    return (
      <div className="space-y-4">
        <p role="alert">{receipt.data ? t('revision.creatorOnly') : t('receipt.noReceiptData')}</p>
        <Button nativeButton={false} render={<Link href={href} />}>
          {t('edit.backToExpense')}
        </Button>
      </div>
    );
  }
  return (
    <RevisionForm
      key={receiptId}
      groupId={groupId}
      expenseId={expenseId}
      data={receipt.data}
      members={members}
      names={names}
      title={title}
    />
  );
}

function RevisionForm({
  groupId,
  expenseId,
  data,
  members,
  names,
  title,
}: {
  groupId: string;
  expenseId: string;
  data: ReceiptData;
  members: Member[];
  names: Record<string, string>;
  title: string;
}) {
  const t = useTranslations('expenses');
  const tc = useTranslations('common');
  const router = useRouter();
  const utils = trpc.useUtils();
  const [initial] = useState(data);
  const [existing, setExisting] = useState<Draft[]>(() =>
    initial.items.map((item) => ({
      id: item.id,
      name: item.name,
      quantity: String(item.quantity),
      price: centsToDecimal(item.totalPrice),
      parts: Object.fromEntries(item.assignments.map((a) => [a.userId, String(a.shareOfItem)])),
    })),
  );
  const [added, setAdded] = useState<Draft[]>([]);
  const [sequence, setSequence] = useState(0);
  const [confirm, setConfirm] = useState(false);
  const mutation = trpc.receipts.reviseFinalized.useMutation({
    onSuccess: async () => {
      await Promise.all([
        utils.receipts.getReceiptItems.invalidate({ receiptId: initial.receipt.id }),
        utils.expenses.get.invalidate({ groupId, expenseId }),
        utils.expenses.list.invalidate({ groupId }),
        utils.balances.getSimplifiedDebts.invalidate({ groupId }),
        utils.balances.getOverallDebts.invalidate(),
      ]);
      router.push(`/groups/${groupId}/expenses/${expenseId}`);
    },
  });
  const original = initial.items.map((item) => ({
    id: item.id,
    name: item.name,
    quantity: item.quantity,
    totalPrice: item.totalPrice,
    people: item.assignments.map((a) => ({ userId: a.userId, parts: a.shareOfItem })),
  }));
  const changes = existing.map(readDraft);
  const additions = added.map((item) => {
    const parsed = readDraft(item);
    const people = Object.entries(item.parts)
      .filter(([, value]) => value !== '' && value !== '0')
      .map(([userId, value]) => ({
        userId,
        parts: /^[1-9]\d*$/.test(value) ? Number(value) : NaN,
      }));
    return parsed && people.length && people.every((p) => Number.isSafeInteger(p.parts) && p.parts <= 10000)
      ? { ...parsed, people }
      : null;
  });
  let preview: ReturnType<typeof planGroupReceiptRevision> | null = null;
  if (changes.every((item) => item !== null) && additions.every((item) => item !== null)) {
    try {
      preview = planGroupReceiptRevision({
        original,
        changes,
        additions,
        creatorId: initial.receipt.creatorId!,
        activeMemberIds: new Set(members.map((member) => member.id)),
        personalTips: initial.receipt.extractedData?.personalTips,
        declaredTotalPartsByItem: initial.receipt.extractedData?.declaredTotalPartsByItem,
      });
    } catch {
      /* The same calculation is validated again on the server. */
    }
  }
  const dirty =
    added.length > 0 ||
    existing.some((item, index) => {
      const saved = original[index];
      const parsed = readDraft(item);
      return (
        !saved ||
        !parsed ||
        saved.name !== parsed.name ||
        saved.quantity !== parsed.quantity ||
        saved.totalPrice !== parsed.totalPrice
      );
    });
  const stale = initial.finalizationRevision !== data.finalizationRevision;
  function submit() {
    if (
      !preview ||
      !dirty ||
      stale ||
      mutation.isPending ||
      !changes.every((item) => item !== null) ||
      !additions.every((item) => item !== null)
    )
      return;
    mutation.mutate({
      groupId,
      receiptId: initial.receipt.id,
      expectedRevision: initial.finalizationRevision,
      changes: changes.filter(
        (item, index) =>
          item.name !== original[index]?.name ||
          item.quantity !== original[index]?.quantity ||
          item.totalPrice !== original[index]?.totalPrice,
      ),
      additions: additions.map(({ id: _id, ...item }) => {
        void _id;
        return item;
      }),
    });
  }
  function update(set: typeof setExisting, id: string, patch: Partial<Draft>) {
    set((items) => items.map((item) => (item.id === id ? { ...item, ...patch } : item)));
  }
  function fields(item: Draft, set: typeof setExisting, index: number, isNew: boolean) {
    const prefix = isNew ? 'new' : 'existing';
    return (
      <Card key={item.id} data-testid={`group-revision-${prefix}-${index}`} className="min-w-0">
        <CardHeader>
          <CardTitle className="text-base [overflow-wrap:anywhere]">
            {isNew ? t('revision.newItem') : original[index]?.name}
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="space-y-1">
            <Label htmlFor={`${prefix}-name-${index}`}>{t('receipt.itemNamePlaceholder')}</Label>
            <Input
              id={`${prefix}-name-${index}`}
              className="min-h-11"
              value={item.name}
              maxLength={200}
              onChange={(e) => update(set, item.id, { name: e.target.value })}
            />
          </div>
          <div className="grid min-w-0 grid-cols-2 gap-2">
            <div className="min-w-0 space-y-1">
              <Label htmlFor={`${prefix}-qty-${index}`}>{t('receipt.qtyPlaceholder')}</Label>
              <Input
                id={`${prefix}-qty-${index}`}
                className="min-h-11"
                inputMode="numeric"
                value={item.quantity}
                onChange={(e) => update(set, item.id, { quantity: e.target.value })}
              />
            </div>
            <div className="min-w-0 space-y-1">
              <Label htmlFor={`${prefix}-price-${index}`}>{t('revision.totalPrice')}</Label>
              <Input
                id={`${prefix}-price-${index}`}
                className="min-h-11"
                inputMode="decimal"
                value={item.price}
                onChange={(e) => update(set, item.id, { price: e.target.value })}
              />
            </div>
          </div>
          {isNew ? (
            <div className="space-y-2">
              <p className="text-sm text-muted-foreground">{t('receipt.partsHint')}</p>
              {members.map((member, memberIndex) => (
                <div key={member.id} className="flex min-w-0 items-center gap-2">
                  <Label
                    htmlFor={`new-parts-${index}-${memberIndex}`}
                    className={receiptParticipantChipClass}
                    style={guestVisualColorStyle({ id: member.id })}
                  >
                    <span className="min-w-0 [overflow-wrap:anywhere]">
                      {t('receipt.partsFor', { name: member.name })}
                    </span>
                  </Label>
                  <Input
                    id={`new-parts-${index}-${memberIndex}`}
                    className="min-h-11 w-20 shrink-0"
                    inputMode="numeric"
                    placeholder="0"
                    value={item.parts[member.id] ?? ''}
                    onChange={(e) => update(set, item.id, { parts: { ...item.parts, [member.id]: e.target.value } })}
                  />
                </div>
              ))}
              <Button
                type="button"
                variant="outline"
                className="min-h-11 w-full"
                onClick={() => setAdded((items) => items.filter((entry) => entry.id !== item.id))}
              >
                {t('receipt.remove')}
              </Button>
            </div>
          ) : (
            <div className="space-y-1 text-sm">
              <p className="text-muted-foreground">{t('revision.savedParts')}</p>
              <div className="flex min-w-0 flex-wrap gap-2">
                {Object.entries(item.parts).map(([id, parts]) => (
                  <span
                    key={id}
                    className={receiptParticipantChipClass}
                    style={guestVisualColorStyle({ id })}
                    data-testid="group-revision-allocation-chip"
                  >
                    <span className="min-w-0 [overflow-wrap:anywhere]">{names[id] ?? t('detail.unknown')}</span>
                    <ReceiptPartsBadge parts={parts} />
                  </span>
                ))}
              </div>
            </div>
          )}
        </CardContent>
      </Card>
    );
  }
  return (
    <div className="mx-auto w-full min-w-0 max-w-lg space-y-4 pb-8" data-testid="group-revision-editor">
      <div className="flex min-w-0 items-start gap-2">
        <Button
          variant="ghost"
          size="icon"
          className="size-11 shrink-0"
          aria-label={t('edit.backToExpense')}
          nativeButton={false}
          render={<Link href={`/groups/${groupId}/expenses/${expenseId}`} />}
        >
          <ArrowLeft className="size-4" />
        </Button>
        <div className="min-w-0">
          <h1 className="text-xl font-bold [overflow-wrap:anywhere]">{t('revision.title')}</h1>
          <p className="text-sm [overflow-wrap:anywhere]">{title}</p>
        </div>
      </div>
      <p className="text-sm text-muted-foreground">{t('revision.hint')}</p>
      {existing.map((item, index) => fields(item, setExisting, index, false))}
      {added.map((item, index) => fields(item, setAdded, index, true))}
      <Button
        type="button"
        variant="outline"
        className="min-h-11 w-full whitespace-normal"
        disabled={existing.length + added.length >= 200}
        onClick={() => {
          setAdded((items) => [...items, { id: `new-${sequence}`, name: '', quantity: '1', price: '', parts: {} }]);
          setSequence((n) => n + 1);
        }}
      >
        <Plus className="size-4" />
        {t('receipt.addItem')}
      </Button>
      {preview && (
        <Card>
          <CardContent className="space-y-2 py-4">
            <p className="font-semibold">{t('revision.preview')}</p>
            <p>
              {t('detail.dishesTotal')}: {formatCents(preview.itemTotal)}
            </p>
            <p>
              {t('detail.tipForWaiter')}: {formatCents(preview.tipTotal)}
            </p>
            <p data-testid="group-revision-total" className="font-semibold">
              {t('detail.totalWithTips')}: {formatCents(preview.total)}
            </p>
            {Array.from(preview.userTotals, ([id, amount]) => (
              <div key={id} className="flex flex-wrap justify-between gap-2">
                <span className="min-w-0 [overflow-wrap:anywhere]">{names[id] ?? t('detail.unknown')}</span>
                <span>{formatCents(amount)}</span>
              </div>
            ))}
          </CardContent>
        </Card>
      )}
      {!preview && (
        <p role="status" className="text-sm text-destructive">
          {t('revision.invalid')}
        </p>
      )}
      {stale && (
        <p role="alert" className="text-sm text-destructive">
          {t('revision.stale')}
        </p>
      )}
      {mutation.error && (
        <p role="alert" className="text-sm text-destructive">
          {localizedTrpcError(mutation.error, tc('errors.generic'))}
        </p>
      )}
      <Button
        type="button"
        className="min-h-11 w-full whitespace-normal"
        disabled={!dirty || !preview || stale || mutation.isPending}
        onClick={() => setConfirm(true)}
        data-testid="group-revision-save"
      >
        {mutation.isPending ? t('edit.submitting') : t('edit.submit')}
      </Button>
      <ConfirmDialog
        open={confirm}
        onOpenChange={setConfirm}
        title={t('revision.confirmTitle')}
        description={t('revision.confirmDescription')}
        confirmLabel={t('edit.submit')}
        destructive={false}
        onConfirm={submit}
      />
    </div>
  );
}

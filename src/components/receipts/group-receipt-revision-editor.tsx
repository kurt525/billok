'use client';

import { useState } from 'react';
import { useTranslations } from 'use-intl';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import type { inferRouterOutputs } from '@trpc/server';
import type { AppRouter } from '@/server/trpc/router';
import { GroupReceiptPaymentGroupsEditor } from './group-receipt-payment-groups';
import { receiptGroupsRevision } from '@/lib/receipt-payment-groups';
import { consolidateGroupReceiptShares } from '@/lib/group-receipt-payment-groups';
import { ReceiptItemAllocations } from '@/components/guest-item-allocations';
import { calculateManualReceiptAllocation } from '@/lib/manual-receipt-split';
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
import { ArrowLeft, Plus, Pencil, Crown, Banknote } from 'lucide-react';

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
  const tp = useTranslations('split.claim');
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
  const [paymentGroups, setPaymentGroups] = useState(initial.receipt.extractedData?.paymentGroups ?? []);
  const [sequence, setSequence] = useState(0);
  const [confirm, setConfirm] = useState(false);
  const [allocationEditorId, setAllocationEditorId] = useState<string | null>(null);
  const [partsDraftDirty, setPartsDraftDirty] = useState(false);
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
  function parsePeople(item: Draft) {
    return Object.entries(item.parts)
      .filter(([, value]) => value !== '' && value !== '0')
      .map(([userId, value]) => ({ userId, parts: /^[1-9]\d*$/.test(value) ? Number(value) : NaN }));
  }
  function samePeople(a: { userId: string; parts: number }[], b: { userId: string; parts: number }[]) {
    return a.length === b.length && a.every((p) => b.some((q) => p.userId === q.userId && p.parts === q.parts));
  }
  const changes = existing.map((item, index) => {
    const parsed = readDraft(item);
    const people = parsePeople(item);
    return parsed && people.every((p) => Number.isSafeInteger(p.parts) && p.parts <= 10000)
      ? { ...parsed, ...(!samePeople(people, original[index]!.people) ? { people } : {}) }
      : null;
  });
  const additions = added.map((item) => {
    const parsed = readDraft(item);
    const people = parsePeople(item);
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
  const groupsDirty =
    receiptGroupsRevision(paymentGroups) !== receiptGroupsRevision(initial.receipt.extractedData?.paymentGroups ?? []);
  let validGroups = true;
  if (preview && initial.receipt.paidById) {
    try {
      consolidateGroupReceiptShares(
        preview.userTotals,
        paymentGroups,
        initial.receipt.paidById,
        new Set([
          initial.receipt.paidById,
          ...members.map((m) => m.id),
          ...preview.userTotals.keys(),
          ...(initial.receipt.extractedData?.paymentGroups ?? []).flatMap((g) => g.memberIds),
        ]),
      );
    } catch {
      validGroups = false;
    }
  }
  const dirty =
    groupsDirty ||
    added.length > 0 ||
    existing.some((item, index) => {
      const saved = original[index];
      const parsed = readDraft(item);
      return (
        !saved ||
        !parsed ||
        saved.name !== parsed.name ||
        saved.quantity !== parsed.quantity ||
        saved.totalPrice !== parsed.totalPrice ||
        !samePeople(parsePeople(item), saved.people)
      );
    });
  const stale = initial.finalizationRevision !== data.finalizationRevision;
  function submit() {
    if (
      !preview ||
      !dirty ||
      !validGroups ||
      partsDraftDirty ||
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
      ...(groupsDirty ? { paymentGroups } : {}),
      changes: changes.filter(
        (item, index) =>
          item.name !== original[index]?.name ||
          item.quantity !== original[index]?.quantity ||
          item.totalPrice !== original[index]?.totalPrice ||
          item.people !== undefined,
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
  const itemShares = preview
    ? calculateManualReceiptAllocation({
        items: preview.items,
        assignments: preview.items.map((item) => ({ receiptItemId: item.id, people: item.people })),
        creatorId: initial.receipt.creatorId!,
        includeItemShares: true,
      }).itemShares
    : undefined;
  function openAllocationEditor(id: string | null) {
    setAllocationEditorId(id);
    setPartsDraftDirty(false);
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
          <div className="flex items-center justify-between gap-2">
            <span className="text-sm text-muted-foreground">{tp('partsForPeople')}</span>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="size-11 shrink-0"
              aria-label={tp('partsForPeople')}
              aria-expanded={allocationEditorId === item.id}
              aria-controls={`group-parts-editor-${item.id}`}
              data-testid={`group-parts-open-${item.id}`}
              disabled={mutation.isPending || stale || (partsDraftDirty && allocationEditorId !== item.id)}
              onClick={() => openAllocationEditor(allocationEditorId === item.id ? null : item.id)}
            >
              <Pencil className="size-4" aria-hidden="true" />
            </Button>
          </div>
          <ReceiptItemAllocations
            group
            itemIndex={item.id}
            people={[
              ...members,
              ...Object.keys(item.parts)
                .filter((id) => !members.some((m) => m.id === id))
                .map((id) => ({ id, name: names[id] ?? t('detail.unknown') })),
            ].map((person) => {
              const amount = itemShares?.get(item.id)?.get(person.id);
              return {
                ...person,
                roleIcons: (
                  <>
                    {person.id === initial.receipt.creatorId && (
                      <Crown className="size-4 shrink-0" role="img" aria-label={t('receipt.authorRole')} />
                    )}
                    {person.id === initial.receipt.paidById && (
                      <Banknote className="size-4 shrink-0" role="img" aria-label={t('receipt.payerRole')} />
                    )}
                  </>
                ),
                ...(amount !== undefined ? { amount: formatCents(amount) } : {}),
              };
            })}
            currentCount={(person) => Number(item.parts[person.id] ?? 0)}
            canEdit={(person) => members.some((member) => member.id === person.id)}
            knownParts={initial.receipt.extractedData?.declaredTotalPartsByItem?.[item.id] ?? null}
            blocked={mutation.isPending || stale || (partsDraftDirty && allocationEditorId !== item.id)}
            saving={false}
            open={allocationEditorId === item.id}
            onOpenChange={(open) => openAllocationEditor(open ? item.id : null)}
            onDraftChange={setPartsDraftDirty}
            onSave={(portionChanges) => {
              const next = { ...item.parts };
              for (const { personId, parts } of portionChanges) {
                if (parts === 0) delete next[personId];
                else next[personId] = String(parts);
              }
              const known = initial.receipt.extractedData?.declaredTotalPartsByItem?.[item.id];
              if (known !== undefined && Object.values(next).reduce((sum, n) => sum + Number(n), 0) > known) return;
              update(set, item.id, { parts: next });
              openAllocationEditor(null);
            }}
          />
          {isNew && (
            <Button
              type="button"
              variant="outline"
              className="min-h-11 w-full"
              disabled={partsDraftDirty}
              onClick={() => {
                setAdded((items) => items.filter((entry) => entry.id !== item.id));
                if (allocationEditorId === item.id) openAllocationEditor(null);
              }}
            >
              {t('receipt.remove')}
            </Button>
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
      <GroupReceiptPaymentGroupsEditor
        groupId={groupId}
        receiptId={initial.receipt.id}
        payerId={initial.receipt.paidById ?? ''}
        members={members}
        groups={paymentGroups}
        editable
        disabled={stale || mutation.isPending || partsDraftDirty}
        onChange={setPaymentGroups}
      />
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
      {(!preview || !validGroups) && (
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
        disabled={!dirty || !preview || !validGroups || stale || mutation.isPending || partsDraftDirty}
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

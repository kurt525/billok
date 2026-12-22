'use client';
import { useState } from 'react';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Button } from '@/components/ui/button';
import { formatCents, centsToDecimal, parseToCents, isValidMoneyInput, MAX_MONEY_CENTS } from '@/lib/money';
type Item = { id: string; name: string; totalPrice: number; parts: number; limit: number | null };
export function GroupGuestReceiptEditor({
  receiptId,
  items,
  tip,
  busy,
  act,
}: {
  receiptId: string;
  items: Item[];
  tip: number;
  busy: boolean;
  act: (payload: unknown, success?: string) => Promise<boolean>;
}) {
  const [draft, setDraft] = useState<Record<string, { expectedParts: number; value: string }>>({});
  const [tipDraft, setTipDraft] = useState<string | null>(null);
  const tipValue = tipDraft ?? centsToDecimal(tip);
  const cents = parseToCents(tipValue);
  const validTip =
    isValidMoneyInput(tipValue) &&
    !/[.,]\d{3,}/.test(tipValue) &&
    Number.isSafeInteger(cents) &&
    cents >= 0 &&
    cents <= MAX_MONEY_CENTS;
  const changes = items.flatMap((item) => {
    const d = draft[item.id];
    return d ? [{ itemId: item.id, expectedParts: d.expectedParts, parts: Number(d.value) }] : [];
  });
  const valid = changes.every((c) => {
    const item = items.find((i) => i.id === c.itemId)!;
    return (
      /^\d{1,5}$/.test(draft[c.itemId]!.value) &&
      Number.isSafeInteger(c.parts) &&
      c.parts >= 0 &&
      c.parts <= 10000 &&
      (item.limit === null || c.parts <= item.limit)
    );
  });
  const changed = changes.some((c) => c.parts !== c.expectedParts);
  return (
    <div className="space-y-3">
      <p className="text-sm text-muted-foreground">Укажите только свои части. Ноль — не участвовали в этой позиции.</p>
      {items.map((item) => (
        <div key={item.id} className="min-w-0 rounded-md border p-2 space-y-1">
          <p className="font-medium [overflow-wrap:anywhere]">{item.name}</p>
          <p className="text-sm">Стоимость всей позиции: {formatCents(item.totalPrice)}</p>
          <Label htmlFor={'guest-parts-' + item.id}>
            Ваши части{item.limit !== null ? ' (доступно ' + item.limit + ')' : ''}
          </Label>
          <Input
            id={'guest-parts-' + item.id}
            inputMode="numeric"
            value={draft[item.id]?.value ?? String(item.parts)}
            onChange={(e) => {
              if (/^\d{0,5}$/.test(e.target.value))
                setDraft((old) => ({
                  ...old,
                  [item.id]: { expectedParts: old[item.id]?.expectedParts ?? item.parts, value: e.target.value },
                }));
            }}
          />
        </div>
      ))}
      <Button
        className="w-full min-h-11 whitespace-normal"
        type="button"
        disabled={busy || !changed || !valid}
        onClick={async () => {
          if (
            await act(
              { action: 'parts', receiptId, changes: changes.filter((c) => c.parts !== c.expectedParts) },
              'Ваши части сохранены',
            )
          )
            setDraft({});
        }}
      >
        Сохранить свои части
      </Button>
      {!!Object.keys(draft).length && (
        <Button type="button" variant="ghost" className="w-full min-h-11" onClick={() => setDraft({})}>
          Отменить изменения частей
        </Button>
      )}
      <Label htmlFor={'guest-tip-' + receiptId}>Добровольные чаевые (₽)</Label>
      <Input
        id={'guest-tip-' + receiptId}
        inputMode="decimal"
        value={tipValue}
        onChange={(e) => setTipDraft(e.target.value)}
      />
      <Button
        className="w-full min-h-11 whitespace-normal"
        type="button"
        variant="outline"
        disabled={busy || !validTip || cents === tip}
        onClick={async () => {
          if (await act({ action: 'tip', receiptId, tipCents: cents }, 'Чаевые сохранены')) setTipDraft(null);
        }}
      >
        Сохранить чаевые
      </Button>
    </div>
  );
}

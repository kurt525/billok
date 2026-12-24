'use client';
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import { Pencil, Crown, Banknote } from 'lucide-react';
import { ReceiptItemAllocations } from '@/components/guest-item-allocations';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Button } from '@/components/ui/button';
import { formatCents, centsToDecimal, parseToCents, isValidMoneyInput, MAX_MONEY_CENTS } from '@/lib/money';
type Item = {
  id: string;
  name: string;
  totalPrice: number;
  knownParts: number | null;
  people: {
    id: string;
    name: string;
    parts: number;
    canEdit: boolean;
    amount: number | null;
    creator: boolean;
    payer: boolean;
  }[];
};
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
  const t = useTranslations('split.claim');
  const e = useTranslations('expenses.receipt');
  const [open, setOpen] = useState<{ id: string; expected: Record<string, number> } | null>(null);
  const [tipDraft, setTipDraft] = useState<string | null>(null);
  const tipValue = tipDraft ?? centsToDecimal(tip);
  const cents = parseToCents(tipValue);
  const validTip =
    isValidMoneyInput(tipValue) &&
    !/[.,]\d{3,}/.test(tipValue) &&
    Number.isSafeInteger(cents) &&
    cents >= 0 &&
    cents <= MAX_MONEY_CENTS;
  return (
    <div className="space-y-3">
      {items.map((item) => {
        const isOpen = open?.id === item.id;
        const changeOpen = (next: boolean) =>
          setOpen(next ? { id: item.id, expected: Object.fromEntries(item.people.map((p) => [p.id, p.parts])) } : null);
        return (
          <div
            key={item.id}
            className="min-w-0 rounded-md border p-3 space-y-1"
            data-testid={'guest-group-dish-' + item.id}
          >
            <div className="flex items-center justify-between gap-2">
              <p className="min-w-0 font-medium [overflow-wrap:anywhere]">{item.name}</p>
              <Button
                type="button"
                size="icon"
                variant="ghost"
                className="size-11 shrink-0"
                aria-label={t('partsForPeople')}
                aria-expanded={isOpen}
                aria-controls={'group-parts-editor-' + item.id}
                disabled={busy}
                onClick={() => changeOpen(!isOpen)}
                data-testid={'group-parts-open-' + item.id}
              >
                <Pencil className="size-4" aria-hidden="true" />
              </Button>
            </div>
            <p className="text-sm">Стоимость всей позиции: {formatCents(item.totalPrice)}</p>
            <ReceiptItemAllocations
              group
              itemIndex={item.id}
              people={item.people.map((person) => ({
                id: person.id,
                name: person.name,
                roleIcons: (
                  <>
                    {person.creator && <Crown className="size-4 shrink-0" role="img" aria-label={e('authorRole')} />}
                    {person.payer && <Banknote className="size-4 shrink-0" role="img" aria-label={e('payerRole')} />}
                  </>
                ),
                ...(person.amount !== null ? { amount: formatCents(person.amount) } : {}),
              }))}
              currentCount={(person) => item.people.find((p) => p.id === person.id)?.parts ?? 0}
              canEdit={(person) => item.people.some((p) => p.id === person.id && p.canEdit)}
              knownParts={item.knownParts}
              blocked={busy}
              saving={busy}
              open={isOpen}
              onOpenChange={changeOpen}
              onSave={async (changes) => {
                if (
                  await act(
                    {
                      action: 'parts',
                      receiptId,
                      changes: changes.map((change) => ({
                        itemId: item.id,
                        personId: change.personId,
                        parts: change.parts,
                        expectedParts:
                          (isOpen ? open.expected[change.personId] : undefined) ??
                          item.people.find((p) => p.id === change.personId)?.parts ??
                          0,
                      })),
                    },
                    'Части сохранены',
                  )
                )
                  setOpen(null);
              }}
            />
          </div>
        );
      })}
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

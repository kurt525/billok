'use client';

import { useState, type ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import { toast } from 'sonner';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { trpc } from '@/lib/trpc';
import { localizedTrpcError } from '@/lib/localized-trpc-error';
import { newRequestKey } from '@/lib/guest-session';
import { guestVisualColorStyle } from '@/lib/guest-visual-color';
import { receiptParticipantChipClass, ReceiptPartsBadge } from '@/components/receipts/participant-chip';
import { canEditReceiptPerson } from '@/lib/guest-receipt-presentation';

type Person = { id: string; name: string; visualColorId?: number; paymentGroupRepresentativeId?: string };
type DisplayPerson = Person & {
  chipLabel?: string;
  roleIcons?: ReactNode;
  amount?: ReactNode;
};
type PartsChange = { personId: string; parts: number };
type Allocation = { itemIndex: number; personIndices: number[]; partsByPersonId?: Record<string, number> | undefined };

export function GuestItemAllocations({
  token,
  itemIndex,
  people,
  assignment,
  knownParts,
  actorId,
  personToken,
  isCreator,
  disabled,
  open,
  onOpenChange,
  children,
}: {
  token: string;
  itemIndex: number;
  people: Person[];
  assignment?: Allocation;
  knownParts?: number | null;
  actorId: string | null;
  personToken: string | null;
  isCreator: boolean;
  disabled: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  children?: ReactNode;
}) {
  const tc = useTranslations('common');
  const utils = trpc.useUtils();
  const update = trpc.guest.setReceiptItemParts.useMutation({
    onSuccess: async () => {
      await utils.guest.getSession.invalidate({ token });
      onOpenChange(false);
    },
    onError: (error) => {
      void utils.guest.getSession.invalidate({ token });
      toast.error(localizedTrpcError(error, tc('errors.generic')));
    },
  });
  return (
    <ReceiptItemAllocations
      itemIndex={itemIndex}
      people={people}
      currentCount={(person, index) =>
        assignment?.personIndices.includes(index) ? (assignment.partsByPersonId?.[person.id] ?? 1) : 0
      }
      canEdit={(person) => canEditReceiptPerson(people, actorId, isCreator, person.id)}
      knownParts={knownParts ?? null}
      blocked={disabled || update.isPending}
      saving={update.isPending}
      open={open}
      onOpenChange={onOpenChange}
      onSave={(changes) =>
        update.mutate({
          token,
          ...(personToken ? { personToken } : {}),
          itemIndex,
          changes,
          requestKey: newRequestKey(),
        })
      }
    >
      {children}
    </ReceiptItemAllocations>
  );
}

export function evaluateReceiptPartsDraft({
  people,
  drafts,
  open,
  currentCount,
  canEdit,
  knownParts,
}: {
  people: DisplayPerson[];
  drafts: Record<string, string>;
  open: boolean;
  currentCount: (person: DisplayPerson, index: number) => number;
  canEdit: (person: DisplayPerson) => boolean;
  knownParts: number | null;
}) {
  const countDraft = people.map((person, index) => ({
    person,
    index,
    value: open ? (drafts[person.id] ?? String(currentCount(person, index))) : String(currentCount(person, index)),
  }));
  const invalid = countDraft.some(
    ({ person, value }) =>
      canEdit(person) && (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) > 10000),
  );
  const changes = countDraft
    .filter(
      ({ person, index, value }) =>
        open && Object.hasOwn(drafts, person.id) && canEdit(person) && Number(value) !== currentCount(person, index),
    )
    .map(({ person, value }) => ({ personId: person.id, parts: Number(value) }));
  const projectedTotal = countDraft.reduce(
    (sum, { person, index, value }) => sum + (canEdit(person) ? Number(value) || 0 : currentCount(person, index)),
    0,
  );
  const overOriginal = knownParts != null && projectedTotal > knownParts;
  return { countDraft, invalid, changes, projectedTotal, overOriginal };
}

// Both receipts use the same presentation and draft interaction. Neither the
// guest transport nor the group settlement logic belongs to this component.
export function ReceiptItemAllocations({
  itemIndex,
  people,
  currentCount,
  canEdit,
  knownParts,
  blocked,
  saving,
  open,
  onOpenChange,
  onSave,
  onDraftChange,
  children,
  group = false,
}: {
  itemIndex: string | number;
  people: DisplayPerson[];
  currentCount: (person: DisplayPerson, index: number) => number;
  canEdit: (person: DisplayPerson) => boolean;
  knownParts: number | null;
  blocked: boolean;
  saving: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSave: (changes: PartsChange[]) => void;
  onDraftChange?: (dirty: boolean) => void;
  children?: ReactNode;
  group?: boolean;
}) {
  const t = useTranslations('split.claim');
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  // Reset only on opening/closing, not on server polling.
  const [previousOpen, setPreviousOpen] = useState(open);
  if (previousOpen !== open) {
    setPreviousOpen(open);
    setDrafts({});
  }

  const { countDraft, invalid, changes, projectedTotal, overOriginal } = evaluateReceiptPartsDraft({
    people,
    drafts,
    open,
    currentCount,
    canEdit,
    knownParts,
  });
  const save = (next: PartsChange[]) => {
    if (blocked || next.length === 0) return;
    onSave(next);
  };

  return (
    <div className="mt-2 min-w-0 space-y-2" onClick={(event) => event.stopPropagation()}>
      <div className="flex min-w-0 flex-wrap gap-2" data-testid={'dish-people-' + itemIndex}>
        {people.map((person, index) => {
          const parts = currentCount(person, index);
          const editable = canEdit(person);
          const chip = (
            <button
              type="button"
              key={person.id}
              data-testid={group ? 'member-toggle-' + person.id : 'dish-person-' + itemIndex + '-' + index}
              aria-label={person.name + ', ' + parts + ' ' + t('allocatedPartsUnit')}
              aria-pressed={parts > 0}
              style={editable || group ? guestVisualColorStyle(person, index) : undefined}
              disabled={blocked || !editable || parts > 1}
              onClick={() => save([{ personId: person.id, parts: parts === 0 ? 1 : 0 }])}
              className={
                receiptParticipantChipClass +
                ' text-foreground shadow-sm [overflow-wrap:anywhere] disabled:cursor-default border-border bg-background' +
                (!editable ? ' opacity-65' : '')
              }
            >
              <span
                className="min-w-0 [overflow-wrap:anywhere]"
                data-testid={group ? 'chip-label' : undefined}
                title={group ? person.name : undefined}
              >
                {person.chipLabel ?? person.name}
              </span>
              {person.roleIcons}
              {parts > 0 && (
                <ReceiptPartsBadge
                  parts={parts}
                  testId={group ? 'group-draft-allocation-parts' : 'dish-parts-count-' + itemIndex + '-' + index}
                  decorative
                />
              )}
            </button>
          );
          return group ? (
            <div
              key={person.id}
              className="flex min-w-0 max-w-full flex-col items-center gap-1"
              data-testid="group-draft-allocation"
            >
              {chip}
              {parts > 0 && person.amount !== undefined && (
                <span
                  className="min-w-0 max-w-full text-center text-xs tabular-nums [overflow-wrap:anywhere]"
                  data-testid="group-draft-allocation-amount"
                >
                  {person.amount}
                </span>
              )}
            </div>
          ) : (
            chip
          );
        })}
      </div>
      {open && (
        <div
          className="min-w-0 space-y-3 rounded-lg border bg-background p-3"
          id={group ? 'group-parts-editor-' + itemIndex : undefined}
          data-testid={group ? 'portions-for-' + itemIndex : 'dish-parts-editor-' + itemIndex}
        >
          <p className="text-sm font-semibold">{t('partsForPeople')}</p>
          <div className="space-y-2">
            {countDraft.map(({ person, index, value }) => (
              <label key={person.id} className="flex min-w-0 items-center justify-between gap-2">
                <span className="min-w-0 flex-1 text-sm [overflow-wrap:anywhere]">{person.name}</span>
                <Input
                  type="number"
                  inputMode="numeric"
                  step={1}
                  min={0}
                  max={10000}
                  className="h-11 w-24 min-w-0 shrink-0 text-base"
                  aria-label={t('partsForPerson', { name: person.name })}
                  data-testid={
                    group ? 'item-parts-' + itemIndex + '-' + person.id : 'dish-parts-input-' + itemIndex + '-' + index
                  }
                  value={value}
                  disabled={blocked || !canEdit(person)}
                  onChange={(event) => {
                    const next = { ...drafts, [person.id]: event.target.value };
                    setDrafts(next);
                    onDraftChange?.(
                      people.some(
                        (p, i) => canEdit(p) && Object.hasOwn(next, p.id) && next[p.id] !== String(currentCount(p, i)),
                      ),
                    );
                  }}
                />
              </label>
            ))}
          </div>
          {overOriginal && (
            <p className="text-xs text-destructive" role="alert">
              {t('knownPartsOverclaimed', { count: projectedTotal - knownParts! })}
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              data-testid={group ? 'group-parts-save-' + itemIndex : 'dish-parts-save-' + itemIndex}
              disabled={blocked || invalid || overOriginal || changes.length === 0}
              onClick={() => save(changes)}
              className="min-h-11"
            >
              {saving ? t('saving') : t('partsSave')}
            </Button>
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              data-testid={group ? 'group-parts-cancel-' + itemIndex : 'dish-parts-cancel-' + itemIndex}
              onClick={() => {
                setDrafts({});
                onOpenChange(false);
              }}
            >
              {t('cancelButton')}
            </Button>
          </div>
          {children}
        </div>
      )}
    </div>
  );
}

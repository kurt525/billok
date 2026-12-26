'use client';
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import { toast } from 'sonner';
import { trpc } from '@/lib/trpc';
import { receiptGroupsRevision } from '@/lib/receipt-payment-groups';
import type { GroupReceiptPaymentGroups } from '@/lib/group-receipt-payment-groups';
import { Card, CardContent } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';

export function GroupReceiptPaymentGroupsEditor({
  groupId,
  receiptId,
  payerId,
  members,
  groups,
  editable,
  onChange,
  disabled = false,
}: {
  groupId: string;
  receiptId: string;
  payerId: string;
  members: { id: string; name: string | null }[];
  groups: GroupReceiptPaymentGroups;
  editable: boolean;
  onChange?: (groups: GroupReceiptPaymentGroups) => void;
  disabled?: boolean;
}) {
  const t = useTranslations('split.claim');
  const e = useTranslations('expenses.receipt');
  const utils = trpc.useUtils();
  const [leader, setLeader] = useState('');
  const [selected, setSelected] = useState<string[]>([]);
  const [editing, setEditing] = useState<{ representativeId: string; memberIds: string[] } | null>(null);
  const occupied = new Set(groups.flatMap((g) => g.memberIds));
  const free = members.filter((m) => m.id !== payerId && !occupied.has(m.id));
  const activeLeader = free.some((m) => m.id === leader) ? leader : (free[0]?.id ?? '');
  const others = selected.filter((id) => id !== activeLeader && free.some((m) => m.id === id));
  const name = (id: string) => members.find((m) => m.id === id)?.name ?? e('unnamed');
  const save = trpc.receipts.setPaymentGroups.useMutation({
    onSuccess: async () => {
      await utils.receipts.getReceiptItems.invalidate({ receiptId });
      setLeader('');
      setSelected([]);
      toast.success(t('paymentGroupSaved'));
    },
    onError: () => {
      void utils.receipts.getReceiptItems.invalidate({ receiptId });
      toast.error(t('paymentGroupSaveFailed'));
    },
  });
  const write = (next: GroupReceiptPaymentGroups) => {
    if (disabled || save.isPending) return;
    if (onChange) {
      onChange(next);
      setLeader('');
      setSelected([]);
      setEditing(null);
      return;
    }
    save.mutate({
      groupId,
      receiptId,
      paidById: payerId,
      groups: next,
      expectedGroupRevision: receiptGroupsRevision(groups),
    });
    setEditing(null);
  };
  if (!groups.length && (!editable || (!onChange && free.length < 2))) return null;
  return (
    <Card>
      <CardContent className="min-w-0 space-y-3 pt-4" data-testid="group-receipt-payment-groups">
        <p className="font-semibold">{t('paymentGroupTitle')}</p>
        <p className="text-sm text-muted-foreground">{e('groupPaymentHint')}</p>
        {groups.map((g) => (
          <div key={g.representativeId} className="min-w-0 space-y-2 rounded-md border p-3 [overflow-wrap:anywhere]">
            <p className="font-medium">
              {t('paymentGroupResponsible')}: {name(g.representativeId)}
            </p>
            <p className="text-sm">{t('paymentGroupMembers', { names: g.memberIds.map(name).join(', ') })}</p>
            {editable && (
              <div className="space-y-2">
                <Label>{t('paymentGroupChooseResponsible')}</Label>
                <select
                  aria-label={t('paymentGroupChooseResponsible')}
                  className="min-h-11 w-full min-w-0 rounded-md border bg-background p-2"
                  value={g.representativeId}
                  disabled={disabled || save.isPending}
                  onChange={(event) =>
                    write(groups.map((other) => (other === g ? { ...g, representativeId: event.target.value } : other)))
                  }
                >
                  {g.memberIds.map((id) => (
                    <option key={id} value={id}>
                      {name(id)}
                    </option>
                  ))}
                </select>
                <Button
                  type="button"
                  variant="outline"
                  className="min-h-11 max-w-full whitespace-normal"
                  disabled={disabled || save.isPending}
                  onClick={() => setEditing({ representativeId: g.representativeId, memberIds: [...g.memberIds] })}
                >
                  {e('editPaymentGroupMembers')}
                </Button>
                {editing?.representativeId === g.representativeId && (
                  <div className="space-y-2 border-t pt-2">
                    {members
                      .filter(
                        (member) =>
                          member.id !== payerId && (g.memberIds.includes(member.id) || !occupied.has(member.id)),
                      )
                      .map((member) => (
                        <label
                          key={member.id}
                          className="flex min-h-11 items-center gap-2 text-sm [overflow-wrap:anywhere]"
                        >
                          <input
                            type="checkbox"
                            className="size-5 shrink-0"
                            checked={editing.memberIds.includes(member.id)}
                            disabled={disabled || save.isPending || member.id === g.representativeId}
                            onChange={(event) =>
                              setEditing({
                                ...editing,
                                memberIds: event.target.checked
                                  ? [...editing.memberIds, member.id]
                                  : editing.memberIds.filter((id) => id !== member.id),
                              })
                            }
                          />
                          {name(member.id)}
                        </label>
                      ))}
                    <div className="flex flex-wrap gap-2">
                      <Button
                        type="button"
                        className="min-h-11"
                        disabled={disabled || save.isPending || editing.memberIds.length < 2}
                        onClick={() => write(groups.map((other) => (other === g ? editing : other)))}
                      >
                        {e('save')}
                      </Button>
                      <Button type="button" variant="outline" className="min-h-11" onClick={() => setEditing(null)}>
                        {e('cancel')}
                      </Button>
                    </div>
                  </div>
                )}
                <Button
                  type="button"
                  variant="outline"
                  className="min-h-11 max-w-full whitespace-normal"
                  disabled={disabled || save.isPending}
                  onClick={() => write(groups.filter((other) => other !== g))}
                >
                  {t('paymentGroupDissolve')}
                </Button>
              </div>
            )}
          </div>
        ))}
        {editable && (!payerId || free.length < 2) && (
          <p className="text-sm text-muted-foreground">{e('paymentGroupUnavailable')}</p>
        )}
        {editable && payerId && free.length >= 2 && (
          <div className="space-y-2">
            <Label htmlFor="group-receipt-leader">{t('paymentGroupChooseResponsible')}</Label>
            <select
              id="group-receipt-leader"
              className="min-h-11 w-full min-w-0 rounded-md border bg-background p-2"
              value={activeLeader}
              onChange={(event) => setLeader(event.target.value)}
              disabled={disabled || save.isPending}
            >
              {free.map((m) => (
                <option key={m.id} value={m.id}>
                  {name(m.id)}
                </option>
              ))}
            </select>
            <p className="text-sm font-medium">{t('paymentGroupChooseMembers')}</p>
            {free
              .filter((m) => m.id !== activeLeader)
              .map((m) => (
                <label key={m.id} className="flex min-h-11 items-center gap-2 text-sm [overflow-wrap:anywhere]">
                  <input
                    type="checkbox"
                    className="size-5 shrink-0"
                    checked={others.includes(m.id)}
                    disabled={disabled || save.isPending}
                    onChange={(event) =>
                      setSelected((ids) => (event.target.checked ? [...ids, m.id] : ids.filter((id) => id !== m.id)))
                    }
                  />
                  {name(m.id)}
                </label>
              ))}
            <Button
              type="button"
              className="min-h-11 w-full whitespace-normal"
              disabled={disabled || !others.length || save.isPending}
              onClick={() =>
                write([...groups, { representativeId: activeLeader, memberIds: [activeLeader, ...others] }])
              }
            >
              {t('paymentGroupCreate')}
            </Button>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

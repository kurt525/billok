'use client';
import { useState } from 'react';
import { trpc } from '@/lib/trpc';
import { Card, CardHeader, CardContent, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { toast } from 'sonner';

export function GroupReceiptParticipantPicker({
  groupId,
  receiptId,
  members,
  participantIds,
  implicitIds,
  creatorId,
}: {
  groupId: string;
  receiptId: string;
  members: { id: string; name: string | null }[];
  participantIds: string[];
  implicitIds: string[];
  creatorId: string | null;
}) {
  const utils = trpc.useUtils();
  const [draft, setDraft] = useState<{ base: string[]; selected: string[] } | null>(null);
  const selected = draft?.selected ?? participantIds;
  const implicit = new Set([...implicitIds, ...(creatorId ? [creatorId] : [])]);
  const save = trpc.receipts.setParticipants.useMutation({
    onSuccess: async () => {
      await utils.receipts.getReceiptItems.invalidate({ receiptId });
      setDraft(null);
      toast.success('Участники чека сохранены.');
    },
    onError: () => toast.error('Не удалось сохранить участников. Проверьте актуальные данные.'),
  });
  const changed = !!draft && JSON.stringify([...draft.base].sort()) !== JSON.stringify([...selected].sort());
  return (
    <Card data-testid="group-receipt-participants">
      <CardHeader>
        <CardTitle className="text-base">Участники чека</CardTitle>
      </CardHeader>
      <CardContent className="space-y-2 min-w-0">
        <p className="text-sm text-muted-foreground">
          Выбранные участники смогут самостоятельно распределять блюда, в том числе по постоянной гостевой ссылке. Сам
          выбор участника не начисляет долг.
        </p>
        {members.map((m) => (
          <label key={m.id} className="flex items-center gap-3 min-h-11 min-w-0 rounded-md border p-2">
            <input
              type="checkbox"
              className="size-5 shrink-0"
              checked={implicit.has(m.id) || selected.includes(m.id)}
              disabled={save.isPending || implicit.has(m.id)}
              onChange={(e) => {
                const next = e.target.checked ? [...selected, m.id] : selected.filter((id) => id !== m.id);
                setDraft({ base: draft?.base ?? participantIds, selected: next });
              }}
            />
            <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
              {m.name ?? 'Участник'}
              {implicit.has(m.id) && <span className="text-muted-foreground text-xs block">Уже участвует в чеке</span>}
            </span>
          </label>
        ))}
        <Button
          type="button"
          className="min-h-11 w-full whitespace-normal"
          disabled={!changed || save.isPending}
          onClick={() => {
            if (draft)
              save.mutate({ groupId, receiptId, participantIds: selected, expectedParticipantIds: draft.base });
          }}
        >
          Сохранить участников
        </Button>
        {draft && (
          <Button type="button" variant="ghost" className="min-h-11 w-full" onClick={() => setDraft(null)}>
            Отмена
          </Button>
        )}
      </CardContent>
    </Card>
  );
}

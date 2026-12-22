'use client';
import { useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { trpc } from '@/lib/trpc';
import { copyToClipboard } from '@/lib/clipboard';

export function GroupGuestLinkControls({
  groupId,
  userId,
  archived,
}: {
  groupId: string;
  userId: string;
  archived: boolean;
}) {
  const [link, setLink] = useState<string | null>(null);
  const [confirm, setConfirm] = useState(false);
  const issue = trpc.groups.issueGuestLink.useMutation({
    gcTime: 0,
    onSuccess: ({ linkId, secret }) => {
      setLink(window.location.origin + '/split/group/' + linkId + '#' + secret);
      issue.reset();
    },
    onError: () => toast.error('Не удалось получить ссылку гостя.'),
  });
  const revoke = trpc.groups.revokeGuestLink.useMutation({
    onSuccess: () => {
      setConfirm(false);
      setLink(null);
      issue.reset();
      toast.success('Гостевой доступ отозван.');
    },
    onError: () => toast.error('Не удалось отозвать ссылку.'),
  });
  return (
    <div className="min-w-0 w-full space-y-2 border-t pt-2">
      {!archived && (
        <Button
          variant="outline"
          type="button"
          className="min-h-11 w-full whitespace-normal"
          disabled={issue.isPending || revoke.isPending}
          onClick={() => issue.mutate({ groupId, userId })}
        >
          Персональная ссылка гостя
        </Button>
      )}
      {link && (
        <div className="space-y-2 min-w-0">
          <p className="text-sm text-muted-foreground">
            Передайте ссылку только этому гостю. Она открывает его чеки и взаиморасчёты.
          </p>
          <Button
            type="button"
            className="w-full min-h-11 whitespace-normal"
            onClick={async () => {
              if (await copyToClipboard(link)) toast.success('Ссылка скопирована.');
              else toast.error('Не удалось скопировать ссылку.');
            }}
          >
            Скопировать ссылку
          </Button>
          <Button variant="ghost" type="button" className="w-full min-h-11" onClick={() => setLink(null)}>
            Скрыть ссылку
          </Button>
        </div>
      )}
      <Button
        variant="outline"
        type="button"
        className="min-h-11 w-full whitespace-normal"
        disabled={revoke.isPending}
        onClick={() => setConfirm(true)}
      >
        Отозвать гостевой доступ
      </Button>
      <ConfirmDialog
        open={confirm}
        onOpenChange={setConfirm}
        title="Отозвать персональную ссылку?"
        description="Все устройства гостя потеряют доступ. Чеки, долги и переводы сохранятся."
        confirmLabel="Отозвать"
        onConfirm={() => revoke.mutate({ groupId, userId })}
      />
    </div>
  );
}

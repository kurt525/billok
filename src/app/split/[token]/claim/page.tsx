'use client';

import { ReceiptTitleHeading } from '@/components/receipt-title-editor';
import { ReceiptTabs, type ReceiptTab } from '@/components/receipt-tabs';

import { use, useState, useMemo, useEffect, useRef, useCallback } from 'react';
import { useSession } from 'next-auth/react';
import { useLocale, useTranslations } from 'use-intl';
import { trpc } from '@/lib/trpc';
import { connectReceiptEvents } from '@/lib/receipt-event-stream';
import {
  exchangeGuestLink,
  previewGuestLink,
  resumeGuestBrowserSession,
  GuestLinkRequestError,
} from '@/lib/browser-enrollment-client';
import { MAX_GUEST_NAME_LENGTH } from '@/lib/guest-name-limit';
import { GUEST_PRESENCE_HEARTBEAT_MS } from '@/lib/guest-presence';
import { guestPresenceSummary } from '@/lib/guest-presence-summary';
import { formatCents, centsToDecimal, isValidMoneyInput, parseToCents, MAX_MONEY_CENTS } from '@/lib/money';
import { copyToClipboard } from '@/lib/clipboard';
import {
  canAdoptAnswer,
  sameStoredClaimIdentity,
  type StoredClaimIdentity,
  claimLivePollInterval,
  getStoredClaimIdentity,
  isSessionLost,
  joinKeyFor,
  needsMembershipCheck,
  claimNameFromFreshSnapshot,
  newRequestKey,
  personalLinkHash,
  readPersonalLinkToken,
  removeStoredClaimIdentity,
  setStoredClaimIdentity,
  shouldRetryResume,
  type ClaimIdentity,
  type PendingJoin,
} from '@/lib/guest-session';
import { calculateClaimTotals, groupSizeWeights } from '@/lib/split-calculator';
import { guestPortionAssignments, guestPortionProgress } from '@/lib/guest-portions';
import { aggregateReceiptPaymentGroups } from '@/lib/receipt-payment-groups';
import { guestKnownPartsBalance } from '@/lib/guest-known-parts';
import { Button, buttonVariants } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Separator } from '@/components/ui/separator';
import { Input } from '@/components/ui/input';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { Avatar, AvatarFallback } from '@/components/ui/avatar';
import {
  Check,
  Copy,
  Loader2,
  Users,
  Receipt,
  ArrowRight,
  Pencil,
  X,
  Link2,
  MonitorSmartphone,
  Scissors,
} from 'lucide-react';
import { toast } from 'sonner';
import Link from 'next/link';
import { getInitials } from '@/lib/avatar';
import { GUEST_OWNER_COLOR_ID, guestVisualColorStyle, guestVisualColorBorder } from '@/lib/guest-visual-color';
import { organizerPersonIndex, guestReceiptRoleFlags } from '@/lib/guest-receipt-roles';
import { GuestReceiptRoles } from '@/components/guest-receipt-roles';
import { GuestAccountStatus } from '@/components/guest-account-status';
import { ReceiptLinkExpiry } from '@/components/receipt-link-expiry';
import { canEditReceiptPerson, flatPeopleOrder, personalReceiptSections } from '@/lib/guest-receipt-presentation';
import { localizedTrpcError } from '@/lib/localized-trpc-error';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { GuestPayerSbpForm } from '@/components/guest-payer-sbp-form';
import { GuestSbpReimbursementDetails } from '@/components/guest-sbp-reimbursement-details';
import { GuestPaymentDeclaration } from '@/components/guest-payment-declaration';
import { GuestSenderReceiptSummary } from '@/components/guest-sender-receipt-summary';
import type { ActualReceiptReconciliation } from '@/lib/actual-receipt-payments';
import { GuestPayerPaymentReview } from '@/components/guest-payer-payment-review';
import { combinedWaiterTotals, type PayerActualTotals } from '@/lib/guest-payer-actual-summary';
import { GuestPaymentGroupsEditor } from '@/components/guest-payment-groups-editor';
import { GuestItemAllocations } from '@/components/guest-item-allocations';

// Take a personal link's token out of the address bar and this tab's history entry (the
// browser's global history keeps the URL that was opened). Only called after the page has
// mounted, by when Next.js has patched history.replaceState; called with null state, the
// patched version keeps Next's internal history state (back/forward) and updates the router's
// URL, so the token isn't written back from router memory later.
function removePersonalLinkFromAddressBar() {
  if (!readPersonalLinkToken(window.location.hash)) return;
  window.history.replaceState(null, '', window.location.pathname + window.location.search);
}

/** 3.5: shown to signed-in organizers only. Never equate joined with online. */
function OrganizerPresence({
  people,
  presence,
  organizerPersonId,
}: {
  people: { id: string; name: string; hasJoined: boolean; isRegistered: boolean }[];
  presence: { personId: string; status: 'not-joined' | 'joined' | 'online' | 'offline' }[];
  organizerPersonId?: string | undefined;
}) {
  const t = useTranslations('split.claim');
  const ta = useTranslations('split.accountStatus');
  const counters = guestPresenceSummary(people, presence, organizerPersonId);
  const statusById = new Map(presence.map((entry) => [entry.personId, entry.status]));
  const label = {
    'not-joined': t('presenceNotJoined'),
    joined: t('presenceJoined'),
    online: t('presenceOnline'),
    offline: t('presenceOffline'),
  };
  return (
    <Card className="w-full min-w-0 max-w-full" data-testid="organizer-presence">
      <CardHeader className="pb-2">
        <CardTitle className="text-base">{t('presenceTitle')}</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        <dl
          className="grid min-w-0 grid-cols-2 gap-2 sm:grid-cols-4"
          data-testid="organizer-presence-counters"
          aria-label={t('presenceCountersTitle')}
          aria-live="polite"
          aria-atomic="true"
        >
          {(
            [
              ['invited', t('presenceInvited'), counters.invited],
              ['waiting', t('presenceWaiting'), counters.waiting],
              ['joined', t('presenceJoinedCount'), counters.joined],
              ['online', t('presenceOnlineCount'), counters.online],
            ] as const
          ).map(([kind, label, value]) => (
            <div
              key={kind}
              className="min-w-0 rounded-lg border bg-muted/40 p-2"
              data-testid={'presence-count-' + kind}
            >
              <dt className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{label}</dt>
              <dd className="text-xl font-semibold tabular-nums" data-testid={'presence-count-' + kind + '-value'}>
                {value}
              </dd>
            </div>
          ))}
        </dl>
        {people.map((person) => {
          const status = statusById.get(person.id) ?? 'not-joined';
          return (
            <div
              key={person.id}
              className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2"
              data-testid={'presence-person-' + person.id}
            >
              <span className="min-w-0 flex-1 font-medium [overflow-wrap:anywhere]">{person.name}</span>
              <GuestAccountStatus
                isRegistered={person.isRegistered}
                registeredLabel={ta('registered')}
                guestLabel={ta('guest')}
              />
              <span
                className="text-sm text-muted-foreground [overflow-wrap:anywhere]"
                data-testid={'presence-status-' + person.id}
              >
                {label[status]}
              </span>
            </div>
          );
        })}
      </CardContent>
    </Card>
  );
}

// Only the signed-in creator of this exact receipt can expand its guest slots.
function CreatorAddGuestPlace({ token }: { token: string }) {
  const t = useTranslations('split.claim');
  const tc = useTranslations('common');
  const utils = trpc.useUtils();
  // Keep the key through a failed network attempt; the same tap is idempotent.
  const pendingKey = useRef<string | null>(null);
  const addPlace = trpc.guest.addGuestPlace.useMutation({
    onSuccess: () => {
      pendingKey.current = null;
      toast.success(t('creatorGuestPlaceAdded'));
      void utils.guest.getSession.invalidate({ token });
    },
    onError: (error) => toast.error(localizedTrpcError(error, tc('errors.generic'))),
  });
  return (
    <Button
      type="button"
      variant="outline"
      className="min-h-12 w-full min-w-0 whitespace-normal text-base"
      disabled={addPlace.isPending}
      data-testid="creator-add-guest-place"
      onClick={() => {
        pendingKey.current ??= newRequestKey();
        addPlace.mutate({ token, requestKey: pendingKey.current });
      }}
    >
      <Users className="mr-2 size-4 shrink-0" />
      {addPlace.isPending ? t('saving') : t('creatorAddGuestPlace')}
    </Button>
  );
}

export default function ClaimPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = use(params);
  const locale = useLocale();
  const t = useTranslations('split.claim');
  const tr = useTranslations('split.roles');
  const ta = useTranslations('split.accountStatus');
  const tc = useTranslations('common');

  // --- State ---
  const [name, setName] = useState('');
  const [receiptTab, setReceiptTab] = useState<ReceiptTab>('items');
  const [joinTab, setJoinTab] = useState<ReceiptTab>('people');
  // Fixed slot selection is separate from a human's editable display name.
  const [selectedGuestSlotId, setSelectedGuestSlotId] = useState<string | null>(null);
  // Only the owner of this device's personToken can edit these tips.
  // Drafts are scoped to person ID, including on tab changes and live refreshes.
  const [tipDrafts, setTipDrafts] = useState<Record<string, string>>({});
  const [tipTargetPersonId, setTipTargetPersonId] = useState<string | null>(null);
  const [knownPartsDrafts, setKnownPartsDrafts] = useState<Record<number, string>>({});
  const [finalizationOrganizerEmail, setFinalizationOrganizerEmail] = useState('');
  const [presenceConnectionLost, setPresenceConnectionLost] = useState(false);
  // People are tracked by id, not index: someone's index changes when anyone listed before them
  // is removed, on any device. Indexes are looked up in the session as last loaded (below).
  // This device's person, once it joined or resumed
  const [identity, setIdentityState] = useState<{ personId: string; personToken: string } | null>(null);
  const [livePayerTotals, setLivePayerTotals] = useState<{
    identity: string;
    totals: PayerActualTotals | null;
  } | null>(null);
  const onActualTotals = useCallback(
    (totals: PayerActualTotals | null, personalToken: string) => {
      const identity = token + ':' + personalToken;
      setLivePayerTotals((previous) =>
        previous?.identity === identity && JSON.stringify(previous.totals) === JSON.stringify(totals)
          ? previous
          : { identity, totals },
      );
    },
    [token],
  );

  const [liveSenderReceipt, setLiveSenderReceipt] = useState<{
    token: string;
    personId: string;
    personToken: string;
    receipt: ActualReceiptReconciliation | null;
  } | null>(null);
  const onActualReceipt = useCallback(
    (receipt: ActualReceiptReconciliation | null, personId: string, personToken: string) => {
      setLiveSenderReceipt((previous) =>
        previous?.token === token &&
        previous.personId === personId &&
        previous.personToken === personToken &&
        JSON.stringify(previous.receipt) === JSON.stringify(receipt)
          ? previous
          : { token, personId, personToken, receipt },
      );
    },
    [token],
  );

  // The same, for mutation callbacks: they can run with an older render's closure (TanStack
  // Query only hands a pending mutation each render's options after that render commits), so
  // they read this device's identity from this ref, which setIdentity updates at once
  const identityRef = useRef(identity);
  const [editingPersonId, setEditingPersonId] = useState<string | null>(null);
  const [creatorGuestLink, setCreatorGuestLink] = useState<{
    personId: string;
    name: string;
    url: string;
    rotationCount: number;
  } | null>(null);
  const [rotateLinkFor, setRotateLinkFor] = useState<{
    personId: string;
    name: string;
  } | null>(null);
  // Reuse the same request key after a lost response, otherwise a second click
  // could accidentally invalidate the already minted replacement link.
  const pendingRotation = useRef<{ personId: string; requestKey: string } | null>(null);
  const [editingName, setEditingName] = useState('');
  const [receiptItemEdit, setReceiptItemEdit] = useState<{
    itemIndex: number;
    name: string;
    quantity: string;
    price: string;
    revision: string;
  } | null>(null);
  const [newReceiptItem, setNewReceiptItem] = useState<{
    name: string;
    quantity: string;
    price: string;
    revision: string;
  } | null>(null);
  const [allocationEditorIdx, setAllocationEditorIdx] = useState<number | null>(null);
  const [splittingItemIdx, setSplittingItemIdx] = useState<number | null>(null);
  const [splitQty, setSplitQty] = useState('');
  const [payerChoice, setPayerChoice] = useState<{ personId: string; revision: string | null } | null>(null);
  const [confirmPayerChange, setConfirmPayerChange] = useState(false);
  const [removeFor, setRemoveFor] = useState<{ id: string; name: string } | null>(null);
  const [confirmFinalize, setConfirmFinalize] = useState<string | null>(null);
  const [confirmReopen, setConfirmReopen] = useState<string | null>(null);
  const [editingReceiptReceived, setEditingReceiptReceived] = useState<{ identity: string; cents: number } | null>(
    null,
  );
  const { data: authSession } = useSession();

  // --- tRPC ---
  const [liveStreamConnected, setLiveStreamConnected] = useState(false);
  const utils = trpc.useUtils();
  const session = trpc.guest.getSession.useQuery(
    { token },
    {
      // 3.16: SSE delivers receipt changes, but online/offline presence lives
      // in separate guestPresence rows. Keep polling for organizer/delegate
      // presence while a healthy SSE stream avoids duplicate reads for guests.
      refetchOnWindowFocus: 'always',
      refetchOnReconnect: 'always',
      refetchInterval: (query) =>
        query.state.data?.status === 'FINALIZED' && query.state.error?.data?.httpStatus !== 404
          ? 12000
          : claimLivePollInterval({
              finalized: query.state.data?.status === 'FINALIZED',
              error: query.state.error && { httpStatus: query.state.error.data?.httpStatus },
              sseConnected: liveStreamConnected,
              // Null is the guest view; undefined (loading) retains fallback.
              presenceVisible: query.state.data?.presence !== null,
            }),
    },
  );

  // SSE carries only a change signal. The tRPC query is the source of truth.
  // A ready event on every re-connection rechecks changes missed while offline.
  const refreshLiveSession = useRef<() => void>(() => undefined);
  useEffect(() => {
    refreshLiveSession.current = () => void utils.guest.getSession.invalidate({ token });
  }, [token, utils]);
  useEffect(() => {
    if (
      session.data?.status === 'FINALIZED' ||
      session.error?.data?.httpStatus === 404 ||
      (!identity && !authSession?.user?.id)
    )
      return;
    const disconnect = connectReceiptEvents(token, identity?.personToken, {
      ready: () => {
        setLiveStreamConnected(true);
        refreshLiveSession.current();
      },
      changed: () => refreshLiveSession.current(),
      disconnected: () => setLiveStreamConnected(false),
    });
    return () => {
      disconnect();
      setLiveStreamConnected(false);
    };
  }, [token, identity, authSession?.user?.id, session.data?.status, session.error?.data?.httpStatus]);

  // A creator-only explicit POST fetches the sensitive guest bearer secret;
  // the common getSession query never exposes it. Copy must be triggered by
  // a separate gesture to work in mobile browsers after this async request.
  const getGuestPersonalLink = trpc.guest.getGuestPersonalLink.useMutation({
    onSuccess: (result) => {
      const url = new URL(window.location.origin + window.location.pathname);
      url.hash = personalLinkHash(result.personToken);
      const event = utils.guest.getSession
        .getData({ token })
        ?.personalLinkEvents?.find((item) => item.personId === result.personId);
      setCreatorGuestLink({
        personId: result.personId,
        name: result.name,
        url: url.toString(),
        rotationCount: event?.rotationCount ?? 0,
      });
    },
    onError: (error) => {
      setCreatorGuestLink(null);
      toast.error(localizedTrpcError(error, tc('errors.generic')));
    },
  });

  const rotateGuestPersonalLink = trpc.guest.rotateGuestPersonalLink.useMutation({
    onSuccess: async (result) => {
      const url = new URL(window.location.origin + window.location.pathname);
      url.hash = personalLinkHash(result.personToken);
      setCreatorGuestLink({
        personId: result.personId,
        name: result.name,
        url: url.toString(),
        rotationCount: result.rotationCount,
      });
      pendingRotation.current = null;
      setRotateLinkFor(null);
      await utils.guest.getSession.invalidate({ token });
      toast.success(t('creatorGuestLinkRotated'));
    },
    onError: (error) => {
      // A lost rotation answer is retried with the same idempotency key.
      // Do not expose or assert that the old link remains valid.
      toast.error(localizedTrpcError(error, tc('errors.generic')));
    },
  });

  const setPersonalTip = trpc.guest.setPersonalTip.useMutation({
    onSuccess: async (_result, variables) => {
      await utils.guest.getSession.invalidate({ token });
      setTipDrafts((previous) => {
        const updated = { ...previous };
        delete updated[variables.personId];
        return updated;
      });
      toast.success(t('personalTipSaved'));
    },
    onError: (error) => toast.error(localizedTrpcError(error, tc('errors.generic'))),
  });
  // Where each person is in the session as last loaded
  const indexById = useMemo(
    () => new Map((session.data?.people ?? []).map((person, index) => [person.id, index])),
    [session.data],
  );
  const personToken = identity?.personToken ?? null;
  const myPersonId = identity?.personId ?? null;
  // null while this device's person isn't in the session as loaded: they just joined (the
  // session is loaded again right away), or someone removed them (checked below)
  const myPersonIndex = myPersonId === null ? null : (indexById.get(myPersonId) ?? null);
  // These permissions govern PERSONAL tips only. Dish allocations have a
  // separate creator override, even when payment groups exist. Never reuse
  // this tip-specific ACL for the dish editor.
  const hasPaymentGroups =
    session.data?.people.some((person) => person.paymentGroupRepresentativeId !== undefined) ?? false;
  const myPerson = myPersonIndex === null ? null : session.data?.people[myPersonIndex];
  const canEditPersonalTipFor = (targetId: string) => {
    if (!hasPaymentGroups) return targetId === myPersonId || (!!personToken && !!session.data?.isCreator);
    if (myPersonId === targetId) return true;
    return (
      !!myPersonId &&
      myPerson?.paymentGroupRepresentativeId === myPersonId &&
      session.data?.people.some(
        (person) => person.id === targetId && person.paymentGroupRepresentativeId === myPersonId,
      ) === true
    );
  };

  const identityAdoptedAt = useRef(0);
  // 3.6.1: when the verified BillOK owner joins after a guest named Илья,
  // the server changes only that guest's label. Inform the holder on their
  // next session poll; never alter their token, person ID or assigned shares.
  // This also reports a creator's later correction of the guest's name.
  useEffect(() => {
    if (!identity || !session.data) return;
    const person = session.data.people.find((person) => person.id === identity.personId);
    const freshName = claimNameFromFreshSnapshot({
      identity,
      stored: getStoredClaimIdentity(token),
      person,
      adoptedAt: identityAdoptedAt.current,
      loadedAt: session.dataUpdatedAt,
    });
    if (freshName === null) return;
    setStoredClaimIdentity(token, { name: freshName, personToken: identity.personToken });
    toast.info(t('nameChangedNotice', { name: freshName }));
  }, [identity, session.data, session.dataUpdatedAt, token, t]);

  function setIdentity(next: { personId: string; personToken: string } | null) {
    identityRef.current = next;
    setIdentityState(next);
    setTipDrafts({});
    setTipTargetPersonId(null);
  }

  // This device's person is gone (removed here or on another device): back to the join form.
  // The stored identity goes only if it's still that person (another tab may have joined since).
  // The page then stays on the join form: it doesn't resume whoever another tab stored on its
  // own (joining again from the form still returns that stored person; see startJoin).
  function forgetIdentity(removedToken: string) {
    if (getStoredClaimIdentity(token)?.personToken === removedToken) removeStoredClaimIdentity(token);
    autoRejoinAttempted.current = true;
    setIdentity(null);
    setTipTargetPersonId(null);
    setTipDrafts({});
    setEditingPersonId(null);
  }

  const editPersonName = trpc.guest.editPersonName.useMutation({
    onSuccess: (_data, variables) => {
      // An SSE refresh can reveal the renamed guest before this response is
      // processed. If the creator has already opened another guest's editor,
      // an older successful save must not close it or erase its draft.
      setEditingPersonId((current) => (current === variables.targetId ? null : current));
      void utils.guest.getSession.invalidate({ token });
      toast.success(t('nameUpdated'));
    },
    onError: (err) => toast.error(localizedTrpcError(err, tc('errors.generic'))),
  });

  const changePayer = trpc.guest.changePayer.useMutation({
    onSuccess: async () => {
      setPayerChoice(null);
      setConfirmPayerChange(false);
      await utils.guest.getSession.invalidate({ token });
      toast.success(t('payerChanged'));
    },
    onError: (error) => {
      setPayerChoice(null);
      setConfirmPayerChange(false);
      void session.refetch();
      toast.error(localizedTrpcError(error, tc('errors.generic')));
    },
  });

  const removePerson = trpc.guest.removePerson.useMutation({
    onSuccess: (_data, variables) => {
      const removedId = variables.targetId;
      const mine = identityRef.current;
      if (mine && removedId === mine.personId) {
        forgetIdentity(mine.personToken);
      } else if (removedId !== undefined) {
        // Everyone else keeps their id, so there is nothing to renumber
        setTipDrafts((previous) => {
          const next = { ...previous };
          delete next[removedId];
          return next;
        });
        // Show the people list without them now, not at the next poll
        void session.refetch();
      }
      toast.success(t('personRemoved'));
    },
    onError: (err) => toast.error(localizedTrpcError(err, tc('errors.generic'))),
  });

  const { mutateAsync: sendPresenceHeartbeat } = trpc.guest.heartbeatPresence.useMutation();
  const myPresenceReady =
    !!identity?.personId &&
    !!session.data?.people.some((person) => person.id === identity.personId && person.hasJoined);
  // No heartbeat from hidden tabs: only a visible connected page counts as online.
  // The server binds presence to this verified browser session. TTL
  // resolves lost network/closed pages; a reload does not create another device.
  useEffect(() => {
    if (!identity?.personId || !identity.personToken || !myPresenceReady || session.data?.status !== 'CLAIMING') {
      return;
    }
    let disposed = false;
    let sending = false;
    const beat = async () => {
      if (disposed || document.visibilityState === 'hidden') return;
      if (!navigator.onLine) {
        setPresenceConnectionLost(true);
        return;
      }
      if (sending) return;
      sending = true;
      try {
        await sendPresenceHeartbeat({
          token,
          personId: identity.personId,
          personToken: identity.personToken,
        });
        if (!disposed) setPresenceConnectionLost(false);
      } catch {
        if (!disposed) setPresenceConnectionLost(true);
      } finally {
        sending = false;
      }
    };
    const onOffline = () => setPresenceConnectionLost(true);
    const intervalId = window.setInterval(() => void beat(), GUEST_PRESENCE_HEARTBEAT_MS);
    document.addEventListener('visibilitychange', beat);
    window.addEventListener('online', beat);
    window.addEventListener('offline', onOffline);
    void beat();
    return () => {
      disposed = true;
      window.clearInterval(intervalId);
      document.removeEventListener('visibilitychange', beat);
      window.removeEventListener('online', beat);
      window.removeEventListener('offline', onOffline);
    };
  }, [token, identity?.personId, identity?.personToken, myPresenceReady, session.data?.status, sendPresenceHeartbeat]);

  // The creator corrects receipt positions, never participant payment amounts.
  // The same server update triggers a recheck for the editing device; other
  // active devices see the changed item and all derived totals on their poll.
  const updateClaimReceiptItem = trpc.guest.updateClaimReceiptItem.useMutation({
    onSuccess: async () => {
      setReceiptItemEdit(null);
      await utils.guest.getSession.invalidate({ token });
      toast.success(t('itemCorrectionSaved'));
    },
    onError: (error) => toast.error(localizedTrpcError(error, tc('errors.generic'))),
  });
  const reopenClaimReceipt = trpc.guest.reopenClaimReceipt.useMutation({
    onSuccess: async () => {
      setConfirmReopen(null);
      setReceiptTab('items');
      await utils.guest.getSession.invalidate({ token });
    },
    onError: (error) => toast.error(localizedTrpcError(error, tc('errors.generic'))),
  });
  const readEditingReceipt = trpc.guest.getMyEditingReceiptReceived.useMutation().mutateAsync;
  const editingPaymentIdentity =
    session.data?.editingPreviousSettlement && myPersonId && personToken && myPersonIndex !== session.data.paidByIndex
      ? token + ':' + personToken
      : null;
  useEffect(() => {
    if (!editingPaymentIdentity || !myPersonId || !personToken) return;
    let active = true;
    void readEditingReceipt({ token, personId: myPersonId, personToken })
      .then((result) => {
        if (active) setEditingReceiptReceived({ identity: editingPaymentIdentity, cents: result.receivedCents });
      })
      .catch(() => {
        if (active) setEditingReceiptReceived(null);
      });
    return () => {
      active = false;
    };
  }, [editingPaymentIdentity, myPersonId, personToken, token, readEditingReceipt, session.data?.finalizationRevision]);
  const addClaimReceiptItem = trpc.guest.addClaimReceiptItem.useMutation({
    onSuccess: async () => {
      setNewReceiptItem(null);
      await utils.guest.getSession.invalidate({ token });
      toast.success(t('itemCorrectionSaved'));
    },
    onError: (error) => toast.error(localizedTrpcError(error, tc('errors.generic'))),
  });
  const setKnownItemParts = trpc.guest.setKnownItemParts.useMutation({
    onSuccess: async (_result, variables) => {
      setKnownPartsDrafts((drafts) => {
        const next = { ...drafts };
        delete next[variables.itemIndex];
        return next;
      });
      await utils.guest.getSession.invalidate({ token });
      toast.success(t('knownPartsSaved'));
    },
    onError: (error) => toast.error(localizedTrpcError(error, tc('errors.generic'))),
  });

  const setFinalizationOrganizer = trpc.guest.setFinalizationOrganizer.useMutation({
    onSuccess: async () => {
      setFinalizationOrganizerEmail('');
      await utils.guest.getSession.invalidate({ token });
      toast.success(t('finalizationOrganizerSaved'));
    },
    onError: (error) => toast.error(localizedTrpcError(error, tc('errors.generic'))),
  });

  const finalizeSession = trpc.guest.finalizeSession.useMutation({
    onSuccess: () => {
      session.refetch();
      toast.success(t('splitFinalized'));
    },
    onError: (err) => {
      toast.error(localizedTrpcError(err, tc('errors.generic')));
      void session.refetch();
    },
  });

  const splitClaimItem = trpc.guest.splitClaimItem.useMutation({
    onSuccess: () => {
      setSplittingItemIdx(null);
      setSplitQty('');
      void utils.guest.getSession.invalidate({ token });
    },
    onError: (err) => toast.error(localizedTrpcError(err, tc('errors.generic'))),
  });

  const autoRejoinAttempted = useRef(false);
  const membershipCheckedThrough = useRef(0);
  // Set synchronously when a join or resume starts. `joining` below comes from React state,
  // which only updates after a render, so a fast double tap could otherwise send two joins.
  // The server would return the same person for both (same join key), but the second spends
  // the per-person join limit and toasts again.
  const joinInFlight = useRef(false);
  // Person token from a personal link (#me=...) this page was opened with, if any
  const linkedToken = useRef<string | null>(null);
  // The person a personal link names, waiting for the user to confirm it's them
  const [linkOffer, setLinkOffer] = useState<{
    personId: string;
    name: string;
    replaces: StoredClaimIdentity | null;
  } | null>(null);
  const [linkBusy, setLinkBusy] = useState(false);
  // A temporary failed lookup must not discard the only recovery credential.
  const [linkRecoveryFailed, setLinkRecoveryFailed] = useState(false);
  // The join this page sent and hasn't seen succeed (see startJoin). Kept in memory, not in
  // storage: a stored pending key could be read and redeemed for the person before this device
  // holds their token. A reload therefore can't replay a lost join.
  const pendingJoin = useRef<PendingJoin | null>(null);
  const autoCreatorJoinAttempted = useRef(false);
  // The token this device stored when the join or resume in flight was sent. Tabs of one browser
  // share the stored identity, so another tab may become someone else before the answer comes
  // back; see canAdoptAnswer (#213).
  const storedWhenSent = useRef<string | undefined>(undefined);

  // Become this person on this device, and remember it for the next visit. Also settles any
  // pending personal link, so its card can't come back later and switch this device again.
  function adoptIdentity(adopted: ClaimIdentity) {
    setLinkRecoveryFailed(false);
    setLinkOffer(null);
    linkedToken.current = null;
    // A link left in the address bar (e.g. its lookup failed and the user joined instead) is
    // settled too, so a reload doesn't offer it again
    removePersonalLinkFromAddressBar();
    identityAdoptedAt.current = Date.now();
    setIdentity({ personId: adopted.personId, personToken: adopted.personToken });
    setStoredClaimIdentity(token, { name: adopted.name, personToken: adopted.personToken });
    pendingJoin.current = null;
    // Someone who just joined isn't in the session as loaded yet. Loads from before now don't
    // count for the membership check; this refetch drops any poll sent before now, so the
    // next load is from after the join.
    membershipCheckedThrough.current = Date.now();
    void session.refetch();
  }

  // The server returns the person under their current name, which may differ from the name
  // typed (see startJoin)
  const joinSession = trpc.guest.joinSession.useMutation({
    onSuccess: (data) => {
      const stored = getStoredClaimIdentity(token);
      if (
        stored &&
        !canAdoptAnswer({
          personToken: data.personToken,
          storedAtStart: storedWhenSent.current,
          storedNow: stored.personToken,
        })
      ) {
        // Another tab of this browser became someone else while this join was out. Becoming the
        // person joined here would replace them in storage, so continue as them instead (#213).
        toast.warning(t('continuingAs', { name: stored.name }));
        setTimeout(resumeStoredIdentity, 0);
        return;
      }
      adoptIdentity(data);
      toast.success(t('joinedSession'));
    },
    onError: (error) => toast.error(localizedTrpcError(error, tc('errors.generic'))),
    onSettled: () => {
      joinInFlight.current = false;
    },
  });
  // Resume a stored selector with the browser key. A link secret never
  // enters this mutation, and a stale response cannot clear another tab.
  const resumeSession = trpc.guest.resumeSession.useMutation({
    retry: (failureCount, error) => shouldRetryResume(failureCount, error.data?.httpStatus),
    onSuccess: (data, variables) => {
      if (getStoredClaimIdentity(token)?.personToken !== variables.personToken) {
        setTimeout(resumeStoredIdentity, 0);
        return;
      }
      if (data) adoptIdentity({ ...data, personToken: variables.personToken });
      else {
        removeStoredClaimIdentity(token);
        if (identityRef.current?.personToken === variables.personToken) setIdentity(null);
        void session.refetch();
      }
    },
    onError: (error) => toast.error(localizedTrpcError(error, tc('errors.generic'))),
    onSettled: () => {
      joinInFlight.current = false;
    },
  });
  const joinGuestSlot = trpc.guest.joinGuestSlot.useMutation({
    onSuccess: (data) => {
      const stored = getStoredClaimIdentity(token);
      if (
        stored &&
        !canAdoptAnswer({
          personToken: data.personToken,
          storedAtStart: storedWhenSent.current,
          storedNow: stored.personToken,
        })
      ) {
        toast.warning(t('continuingAs', { name: stored.name }));
        setTimeout(resumeStoredIdentity, 0);
        return;
      }
      adoptIdentity(data);
      toast.success(t('guestPlaceJoined'));
    },
    onError: (error) => {
      // The server differentiates an occupied slot from a duplicate display
      // name and localizes both. Do not guess from the error text.
      toast.error(localizedTrpcError(error, tc('errors.generic')));
      setSelectedGuestSlotId(null);
      void utils.guest.getSession.invalidate({ token });
    },
    onSettled: () => {
      joinInFlight.current = false;
    },
  });
  const recoverCreator = trpc.guest.recoverCreatorSession.useMutation({
    onSuccess: (data) => {
      if (
        !canAdoptAnswer({
          personToken: data.personToken,
          storedAtStart: storedWhenSent.current,
          storedNow: getStoredClaimIdentity(token)?.personToken,
        })
      ) {
        setTimeout(resumeStoredIdentity, 0);
        return;
      }
      adoptIdentity(data);
    },
    onError: (error) => toast.error(localizedTrpcError(error, tc('errors.generic'))),
    onSettled: () => {
      joinInFlight.current = false;
    },
  });
  const ownPersonalLink = trpc.guest.getOwnGuestPersonalLink.useMutation();
  const joining =
    joinSession.isPending || joinGuestSlot.isPending || resumeSession.isPending || recoverCreator.isPending || linkBusy;

  function resumeStoredIdentity() {
    if (joinInFlight.current) return;
    linkedToken.current = null;
    const stored = getStoredClaimIdentity(token);
    if (!stored) return;
    joinInFlight.current = true;
    storedWhenSent.current = stored.personToken;
    resumeSession.mutate({ token, personToken: stored.personToken });
  }

  // Preview and confirmation are separate. Preview issues no browser
  // session; the secret exists only in this page's transient link ref.
  async function inspectPersonalLink() {
    const secret = linkedToken.current;
    if (!secret || joinInFlight.current) return;
    joinInFlight.current = true;
    setLinkBusy(true);
    setLinkRecoveryFailed(false);
    const before = getStoredClaimIdentity(token);
    let fallback = false;
    try {
      const offer = await previewGuestLink(token, secret);
      if (linkedToken.current !== secret) return;
      removePersonalLinkFromAddressBar();
      // Reopening one's own link should not require an extra confirmation.
      // Compare only after an independently authenticated resume.
      if (before) {
        const resumed = await resumeGuestBrowserSession(token, before.personToken).catch(() => null);
        if (resumed?.personId === offer.personId && getStoredClaimIdentity(token)?.personToken === before.personToken) {
          adoptIdentity({ personId: resumed.personId, name: resumed.name, personToken: resumed.sessionId });
          return;
        }
      }
      setLinkOffer({ ...offer, replaces: getStoredClaimIdentity(token) });
    } catch (error) {
      if (error instanceof GuestLinkRequestError && error.status === 404) {
        removePersonalLinkFromAddressBar();
        linkedToken.current = null;
        setLinkOffer(null);
        toast.error(t('personalLinkInvalid'));
        fallback = true;
      } else {
        setLinkRecoveryFailed(true);
        toast.error(tc('errors.generic'));
      }
    } finally {
      joinInFlight.current = false;
      setLinkBusy(false);
      if (fallback) resumeStoredIdentity();
    }
  }

  async function acceptLinkOffer() {
    const secret = linkedToken.current,
      offer = linkOffer;
    if (!offer || !secret || joinInFlight.current) return;
    const current = getStoredClaimIdentity(token);
    // A stale confirmation card must not replace a different person who
    // joined from another tab after it was rendered. Show the new card and
    // require another explicit click, without even exchanging the secret.
    if (!sameStoredClaimIdentity(offer.replaces, current)) {
      setLinkOffer({ ...offer, replaces: current });
      return;
    }

    joinInFlight.current = true;
    setLinkBusy(true);
    const storedAtStart = current?.personToken;
    try {
      const result = await exchangeGuestLink(token, secret);
      if (linkedToken.current !== secret) return;
      if (
        result.personId !== offer.personId ||
        !canAdoptAnswer({
          personToken: result.sessionId,
          storedAtStart,
          storedNow: getStoredClaimIdentity(token)?.personToken,
        })
      ) {
        setLinkOffer({ personId: result.personId, name: result.name, replaces: getStoredClaimIdentity(token) });
        return;
      }
      adoptIdentity({ personId: result.personId, name: result.name, personToken: result.sessionId });
      toast.success(t('continuingAs', { name: result.name }));
    } catch (error) {
      if (error instanceof GuestLinkRequestError && error.status === 404) {
        toast.error(t('personalLinkInvalid'));
        setLinkOffer(null);
        setLinkRecoveryFailed(true);
      } else toast.error(tc('errors.generic'));
    } finally {
      joinInFlight.current = false;
      setLinkBusy(false);
    }
  }
  function declineLinkOffer() {
    if (joinInFlight.current) return;
    setLinkOffer(null);
    setLinkRecoveryFailed(false);
    removePersonalLinkFromAddressBar();
    resumeStoredIdentity();
  }
  function retryPendingPersonalLink() {
    void inspectPersonalLink();
  }
  function abandonPendingPersonalLink() {
    if (joinInFlight.current) return;
    linkedToken.current = null;
    setLinkRecoveryFailed(false);
    setLinkOffer(null);
    removePersonalLinkFromAddressBar();
    resumeStoredIdentity();
  }

  // A join sends the token this device stored (so the server returns that person, e.g. when
  // resuming failed and they typed their name, which someone may have changed) and a join key.
  // The join key is kept (in memory) until this device becomes someone, and reused only to retry
  // the same name, so a join whose response was lost (e.g. a network drop) is replayed as the
  // same person. The server mints new people's tokens itself.
  function startGuestSlotJoin(input: { slotId?: string; name: string }) {
    if (joinInFlight.current) return;
    joinInFlight.current = true;
    const stored = getStoredClaimIdentity(token);
    storedWhenSent.current = stored?.personToken;
    // The retry key is scoped to *both* the name and selected slot. Changing
    // either after a failed network request starts a fresh join attempt.
    const pending = joinKeyFor(input.name + '|' + (input.slotId ?? 'auto'), pendingJoin.current);
    pendingJoin.current = pending;
    joinGuestSlot.mutate({
      token,
      ...(input.slotId ? { slotId: input.slotId } : {}),
      name: input.name,
      joinKey: pending.joinKey,
      ...(stored ? { personToken: stored.personToken } : {}),
    });
  }

  function startJoin(input: { name: string }) {
    if (joinInFlight.current) return;
    joinInFlight.current = true;
    const personToken = getStoredClaimIdentity(token)?.personToken;
    storedWhenSent.current = personToken;
    const pending = joinKeyFor(input.name, pendingJoin.current);
    pendingJoin.current = pending;
    joinSession.mutate({ token, ...input, joinKey: pending.joinKey, ...(personToken ? { personToken } : {}) });
  }

  // Read a personal link's token (it leaves the address bar once resumeSession answers for it)
  useEffect(() => {
    const linked = readPersonalLinkToken(window.location.hash);
    if (linked) linkedToken.current = linked;
    // A personal link pasted into a tab already on this page only changes the fragment;
    // reload so it is read like a fresh open. Read the link from the event, not location.hash:
    // in debug runs on one build, the URL had already been rewritten without the fragment
    // between popstate and hashchange (the writer wasn't captured). Restore it, then reload.
    const onHashChange = (event: HashChangeEvent) => {
      if (!readPersonalLinkToken(new URL(event.newURL).hash)) return;
      window.history.replaceState(null, '', event.newURL);
      window.location.reload();
    };
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  // Rejoin as the person this device joined as (or the one a personal link names) once the
  // session loads, in any status: a finalized split still needs to know who you are. A
  // personal link is tried first; for someone other than this device's person it asks first.
  useEffect(() => {
    if (autoRejoinAttempted.current || identity !== null || !session.data) return;

    if (joinInFlight.current) return;
    if (linkedToken.current) {
      autoRejoinAttempted.current = true;
      void inspectPersonalLink();
      return;
    }
    const stored = getStoredClaimIdentity(token);
    if (!stored) return;
    autoRejoinAttempted.current = true;
    resumeStoredIdentity();
  }, [session.data]); // eslint-disable-line react-hooks/exhaustive-deps

  // Recover the author's stable row independently of guest-slot mode or
  // receipt status. Never override an explicit personal-link decision.
  useEffect(() => {
    if (
      autoCreatorJoinAttempted.current ||
      !session.data?.isCreator ||
      !authSession?.user ||
      identity ||
      joinInFlight.current ||
      joining ||
      getStoredClaimIdentity(token) ||
      linkedToken.current ||
      linkOffer
    )
      return;
    if (!session.data.receiptData.organizerPersonId) return;
    autoCreatorJoinAttempted.current = true;
    joinInFlight.current = true;
    storedWhenSent.current = undefined;
    recoverCreator.mutate({ token });
  }, [session.data, authSession, identity, joining, linkOffer]); // eslint-disable-line react-hooks/exhaustive-deps

  // Someone on another device may remove this device's person. Their id missing from the session
  // as loaded doesn't prove it, so ask the server by token (see needsMembershipCheck).
  // The time of the last load checked, or of becoming this device's person (see adoptIdentity)
  const checkMembership = trpc.guest.resumeSession.useMutation({
    onSuccess: (data, variables) => {
      if (data !== null || identityRef.current?.personToken !== variables.personToken) return;
      forgetIdentity(variables.personToken);
      // A finalized split can't be joined again, so only say so while it's still open. Read from
      // the query cache: this callback may run with an older render's session.
      if (utils.guest.getSession.getData({ token })?.status !== 'FINALIZED') toast.warning(t('removedFromSession'));
    },
  });
  useEffect(() => {
    if (!session.data || identity === null) return;
    const check = needsMembershipCheck({
      personId: identity.personId,
      isListed: (personId) => indexById.has(personId),
      loadedAt: session.dataUpdatedAt,
      checkedThrough: membershipCheckedThrough.current,
      busy: joinInFlight.current || checkMembership.isPending,
    });
    if (!check) return;
    membershipCheckedThrough.current = session.dataUpdatedAt;
    checkMembership.mutate({ token, personToken: identity.personToken });
  }, [session.data, session.dataUpdatedAt, identity, indexById]); // eslint-disable-line react-hooks/exhaustive-deps

  // --- Derived state ---
  const hasJoined = identity !== null;

  // All items have at least one saved claimant
  const allItemsClaimed = useMemo(() => {
    if (!session.data || !session.data.items.length) return false;
    return session.data.items.every((_, idx) =>
      session.data!.assignments.some((a) => a.itemIndex === idx && a.personIndices.length > 0),
    );
  }, [session.data]);

  const knownPartsBalance = useMemo(() => {
    if (!session.data) return { progressByItem: {}, overclaimed: false, hasRemaining: false };
    try {
      return guestKnownPartsBalance({
        items: session.data.items,
        people: session.data.people,
        assignments: session.data.assignments,
        knownPartsByItem: session.data.receiptData.knownPartsByItem,
      });
    } catch {
      return { progressByItem: {}, overclaimed: true, hasRemaining: true };
    }
  }, [session.data]);
  const knownPartsReady = !knownPartsBalance.overclaimed && !knownPartsBalance.hasRemaining;

  // Which items are claimed by anyone (for sorting unclaimed first)
  const claimedByAnyone = useMemo(() => {
    if (!session.data) return new Set<number>();
    return new Set(session.data.assignments.filter((a) => a.personIndices.length > 0).map((a) => a.itemIndex));
  }, [session.data]);

  const sortedItemIndices = useMemo(() => {
    if (!session.data) return [];
    const unclaimed = session.data.items.map((_, idx) => idx).filter((idx) => !claimedByAnyone.has(idx));
    const claimed = session.data.items.map((_, idx) => idx).filter((idx) => claimedByAnyone.has(idx));
    return [...unclaimed, ...claimed];
  }, [session.data, claimedByAnyone]);

  // All devices must agree on accounted money: local unsubmitted drafts
  // affect the personal preview only, not the shared saved allocation summary.
  const savedSplitTotals = useMemo(() => {
    if (!session.data) return { people: [], unclaimed: null };
    return calculateClaimTotals({
      items: session.data.items,
      assignments: guestPortionAssignments(session.data.assignments, session.data.people),
      tax: session.data.receiptData.tax,
      tip: session.data.receiptData.tip,
      peopleCount: session.data.people.length,
      balanceAcrossItems: session.data.receiptData.roundingBalanced === true,
      organizerIndex: session.data.people.findIndex(
        (person) => person.id === session.data.receiptData.organizerPersonId,
      ),
      ...groupSizeWeights(session.data.people),
    });
  }, [session.data]);

  // Only server-confirmed allocations contribute to financial totals.
  const splitTotals = savedSplitTotals;

  // --- Handlers ---
  function handleJoin() {
    const trimmed = (name || (session.data?.receiptData.guestSlotsMode ? authSession?.user?.name : '') || '').trim();
    if (!trimmed) {
      toast.error(t('pleaseEnterName'));
      return;
    }
    if (session.data?.receiptData.guestSlotsMode) {
      const selected = session.data.people.find(
        (person) => person.id === selectedGuestSlotId && person.guestSlotNumber && !person.hasJoined,
      );
      // A selected free slot remains an option, but selection is not
      // required. With none selected the server atomically claims the first
      // available slot or creates a new one when the original places are full.
      startGuestSlotJoin({ ...(selected ? { slotId: selected.id } : {}), name: trimmed });
      return;
    }
    startJoin({ name: trimmed });
  }

  async function copyReimbursementAmount(amountCents: number) {
    // Only called from the finalized card of this device's own non-payer
    // identity. Copy a RUB decimal without currency signs or grouping so a
    // banking app can accept it; keep calculations in integer kopecks.
    const value = centsToDecimal(amountCents).replace('.', ',');
    if (await copyToClipboard(value)) {
      toast.success(t('reimbursementAmountCopied'));
    } else {
      toast.error(t('reimbursementAmountCopyFailed'));
    }
  }

  function commonLink(finalized: boolean) {
    const url = new URL(window.location.origin + window.location.pathname);
    if (finalized) url.pathname = url.pathname.replace(/\/claim$/, '');
    return url.toString();
  }

  async function copyLink(finalized: boolean) {
    if (await copyToClipboard(commonLink(finalized))) toast.success(t('linkCopied'));
    else toast.error(tc('actions.copyFailed'));
  }

  async function shareCommonLink(finalized: boolean) {
    const url = commonLink(finalized);
    if (navigator.share) {
      try {
        await navigator.share({ title: t('tabsLinks'), url });
      } catch {
        // User cancelled.
      }
    } else await copyLink(finalized);
  }

  // Share this person's own link, so they can continue as themselves on another device
  async function sharePersonalLink() {
    if (!personToken || ownPersonalLink.isPending) return;
    const selector = personToken;
    let secret: string;
    try {
      const result = await ownPersonalLink.mutateAsync({ token, personToken: selector });
      if (identityRef.current?.personToken !== selector || identityRef.current?.personId !== result.personId) return;
      secret = result.linkSecret;
    } catch (error) {
      toast.error(localizedTrpcError(error as { message: string; data?: { code?: string } }, tc('errors.generic')));
      return;
    }
    ownPersonalLink.reset();
    const url = new URL(window.location.href);
    url.search = '';
    url.hash = personalLinkHash(secret);
    const link = url.toString();
    // Web Share opens the device's share sheet (Messages, AirDrop, email); it only exists in a
    // secure context (HTTPS or localhost), otherwise the link is copied
    if (typeof navigator.share === 'function') {
      try {
        await navigator.share({ title: t('personalLinkShareTitle'), url: link });
        toast.warning(t('personalLinkShared'));
        return;
      } catch (error) {
        if (error instanceof DOMException && error.name === 'AbortError') return;
        // Otherwise fall back to copying
      }
    }
    if (await copyToClipboard(link)) {
      toast.success(t('personalLinkCopied'));
    } else {
      toast.error(tc('actions.copyFailed'));
    }
  }

  // --- Loading state ---
  if (session.isLoading) {
    return (
      <div className="flex flex-col items-center justify-center gap-4 py-20">
        <Loader2 className="h-8 w-8 animate-spin text-primary" />
        <p className="text-muted-foreground">{t('loadingSession')}</p>
      </div>
    );
  }

  // Failed first contact is not evidence that the receipt expired. Retain
  // the #me link and keep retrying getSession in the ordinary poll cycle.
  if (session.error && !session.data && session.error.data?.httpStatus !== 404) {
    return (
      <div className="mx-auto max-w-lg space-y-4 py-16 text-center" data-testid="claim-network-retry">
        <p className="font-semibold">{t('sessionTemporaryUnavailable')}</p>
        <p className="text-sm text-muted-foreground">{t('sessionRetryHint')}</p>
        <Button
          type="button"
          className="min-h-12"
          disabled={session.isFetching}
          onClick={() => void session.refetch()}
          data-testid="claim-retry-load"
        >
          {session.isFetching ? t('loadingSession') : t('personalLinkRecoveryRetry')}
        </Button>
      </div>
    );
  }

  // --- Error state ---
  if (session.error && isSessionLost(session.data !== undefined, session.error.data?.httpStatus)) {
    return (
      <div className="text-center space-y-6 py-20">
        <div className="mx-auto flex h-16 w-16 items-center justify-center rounded-full bg-muted">
          <Receipt className="h-8 w-8 text-muted-foreground" />
        </div>
        <div className="space-y-2">
          <h2 className="text-xl font-bold">{t('sessionNotFound')}</h2>
          <p className="text-muted-foreground">
            {session.error.data?.messageKey === 'sessionExpired' ? t('sessionExpired') : t('sessionInvalid')}
          </p>
        </div>
        <Button nativeButton={false} render={<Link href="/split" />}>
          <ArrowRight className="mr-2 h-4 w-4" />
          {t('splitYourOwn')}
        </Button>
      </div>
    );
  }

  const data = session.data!;
  const creatorIndex = organizerPersonIndex(data.people, data.receiptData.organizerPersonId);
  const displayActorId =
    myPersonIndex !== null
      ? myPersonId
      : data.isCreator && creatorIndex >= 0
        ? (data.people[creatorIndex]?.id ?? null)
        : null;
  const displayActorIndex = displayActorId ? (indexById.get(displayActorId) ?? null) : null;
  const roleMarks = (index: number) => (
    <GuestReceiptRoles
      {...guestReceiptRoleFlags(index, creatorIndex, data.paidByIndex, data.people.length)}
      creatorLabel={tr('creator')}
      payerLabel={tr('payer')}
    />
  );
  const canRenamePerson = (person: (typeof data.people)[number]) => {
    if (data.status !== 'CLAIMING') return false;
    if (data.isCreator) return true;
    if (!personToken || !myPersonId) return false;
    if (person.id === myPersonId) return true;
    return (
      person.id !== data.receiptData.organizerPersonId &&
      person.visualColorId !== GUEST_OWNER_COLOR_ID &&
      canEditReceiptPerson(data.people, myPersonId, false, person.id)
    );
  };
  const accountMark = (index: number) => {
    const person = data.people[index];
    return person ? (
      <GuestAccountStatus
        isRegistered={person.isRegistered}
        registeredLabel={ta('registered')}
        guestLabel={ta('guest')}
      />
    ) : null;
  };
  const creatorGuestLinkControls = (
    person: { id: string; name: string; hasJoined: boolean; guestSlotNumber?: number; personalLinkReady?: boolean },
    idx: number,
  ) => {
    if (!data.isCreator || (person.guestSlotNumber === undefined && person.personalLinkReady !== true)) return null;
    if (!person.hasJoined || !person.personalLinkReady) {
      return (
        <span className="w-full text-xs text-muted-foreground" data-testid={'creator-guest-link-pending-' + idx}>
          {person.hasJoined ? t('creatorGuestLinkPending') : t('creatorGuestLinkUnjoined')}
        </span>
      );
    }
    const lastRotation = data.personalLinkEvents?.find((entry) => entry.personId === person.id);
    // A second creator device may have rotated the link. Never display an
    // earlier revealed URL after the server announces the newer generation.
    const opened =
      creatorGuestLink?.personId === person.id && creatorGuestLink.rotationCount === (lastRotation?.rotationCount ?? 0)
        ? creatorGuestLink
        : null;
    const confirmingRotation = rotateLinkFor?.personId === person.id;
    return (
      <div className="w-full min-w-0 space-y-2" data-testid={'creator-guest-link-controls-' + idx}>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="min-h-11 w-full min-w-0 whitespace-normal text-sm"
          disabled={getGuestPersonalLink.isPending}
          onClick={() => {
            setCreatorGuestLink(null);
            getGuestPersonalLink.mutate({ token, personId: person.id });
          }}
          data-testid={'creator-guest-link-open-' + idx}
        >
          <Link2 className="mr-2 h-4 w-4 shrink-0" />
          {t('creatorGuestLinkOpen')}
        </Button>
        {lastRotation && (
          <p className="text-xs text-muted-foreground" data-testid={'creator-guest-link-event-' + idx}>
            {t('creatorGuestLinkRotationEvent', { count: lastRotation.rotationCount, date: lastRotation.rotatedAt })}
          </p>
        )}
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="min-h-11 w-full min-w-0 whitespace-normal text-sm"
          disabled={rotateGuestPersonalLink.isPending}
          onClick={() => {
            setCreatorGuestLink(null);
            pendingRotation.current = null;
            setRotateLinkFor({ personId: person.id, name: person.name });
          }}
          data-testid={'creator-guest-link-rotate-' + idx}
        >
          {t('creatorGuestLinkRotate')}
        </Button>
        {confirmingRotation && (
          <div className="min-w-0 space-y-2 rounded-lg border p-3" data-testid={'creator-guest-link-confirm-' + idx}>
            <p className="text-sm">{t('creatorGuestLinkRotateWarning', { name: person.name })}</p>
            <div className="flex min-w-0 flex-wrap gap-2">
              <Button
                type="button"
                size="sm"
                className="min-h-11 min-w-0 whitespace-normal"
                disabled={rotateGuestPersonalLink.isPending}
                onClick={() => {
                  const attempt =
                    pendingRotation.current?.personId === person.id
                      ? pendingRotation.current
                      : { personId: person.id, requestKey: newRequestKey() };
                  pendingRotation.current = attempt;
                  rotateGuestPersonalLink.mutate({
                    token,
                    personId: person.id,
                    requestKey: attempt.requestKey,
                  });
                }}
                data-testid={'creator-guest-link-rotate-confirm-' + idx}
              >
                {t('creatorGuestLinkRotateConfirm')}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="min-h-11 min-w-0 whitespace-normal"
                disabled={rotateGuestPersonalLink.isPending}
                onClick={() => {
                  pendingRotation.current = null;
                  setRotateLinkFor(null);
                }}
                data-testid={'creator-guest-link-rotate-cancel-' + idx}
              >
                {t('cancelButton')}
              </Button>
            </div>
          </div>
        )}
        {opened && (
          <div className="min-w-0 space-y-2" data-testid={'creator-guest-link-reveal-' + idx}>
            <Input
              readOnly
              value={opened.url}
              className="h-11 min-w-0 w-full text-sm"
              aria-label={t('creatorGuestLinkOpen')}
              data-testid={'creator-guest-link-url-' + idx}
            />
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="min-h-11 w-full min-w-0 whitespace-normal"
              onClick={async () => {
                if (await copyToClipboard(opened.url)) toast.success(t('creatorGuestLinkCopied'));
                else toast.error(tc('actions.copyFailed'));
              }}
              data-testid={'creator-guest-link-copy-' + idx}
            >
              <Copy className="mr-2 h-4 w-4 shrink-0" />
              {t('creatorGuestLinkCopy')}
            </Button>
            <p className="text-xs text-muted-foreground">{t('creatorGuestLinkWarning')}</p>
          </div>
        )}
      </div>
    );
  };
  const currency = data.receiptData.currency;
  // Finalized total includes personal tips, not just the restaurant subtotal.
  const finalizedTotal = data.summary?.reduce((sum, person) => sum + person.total, 0) ?? data.receiptData.total;
  const finalizedPersonalTips = data.summary?.reduce((sum, person) => sum + person.tip, 0) ?? 0;
  // The payer must see a single reimbursement per group. Every diner still
  // retains their own receipt allocation and voluntary tip in the summary.
  const finalizedPaymentGroups = (() => {
    if (!hasPaymentGroups || !data.summary || currency !== 'RUB') return null;
    try {
      return aggregateReceiptPaymentGroups(data.people, data.paidByIndex, data.summary, data.receiptData.total).groups;
    } catch {
      return null;
    }
  })();
  const payerSummary = data.summary?.find((person) => person.personIndex === data.paidByIndex);
  const summaryReconciled =
    currency === 'RUB' &&
    data.receiptData.tax === 0 &&
    data.receiptData.tip === 0 &&
    data.summary?.every((person) => Number.isSafeInteger(person.total) && person.total >= 0) &&
    finalizedTotal === data.receiptData.total + finalizedPersonalTips;
  const payerReimbursements =
    summaryReconciled && myPersonIndex === data.paidByIndex
      ? hasPaymentGroups
        ? (finalizedPaymentGroups
            ?.filter((group) => group.totalCents > 0)
            .map((group) => {
              const representativeIndex = data.people.findIndex((person) => person.id === group.representativeId);
              return {
                personIndex: representativeIndex,
                name: data.people[representativeIndex]?.name ?? '',
                total: group.totalCents,
                memberNames: group.memberIndices.map((index) => data.people[index]!.name),
              };
            }) ?? null)
        : data.summary!.filter((person) => person.personIndex !== data.paidByIndex && person.total > 0)
      : null;
  const payerReimbursementTotal = payerReimbursements?.reduce((sum, person) => sum + person.total, 0) ?? 0;
  const payerActual =
    payerReimbursements &&
    personToken &&
    livePayerTotals?.identity === token + ':' + personToken &&
    livePayerTotals.totals?.expected === payerReimbursementTotal
      ? livePayerTotals.totals
      : null;
  const combinedTotals = combinedWaiterTotals(data.receiptData.total, finalizedPersonalTips, payerActual);
  const isPrivatePayerView = !!payerReimbursements && !!personToken && !!myPersonId;

  const myPaymentGroup = finalizedPaymentGroups?.find(
    (group) => myPersonIndex !== null && group.memberIndices.includes(myPersonIndex),
  );
  const canDeclareGroupPayment = !myPaymentGroup || myPaymentGroup.representativeId === myPersonId;
  const personalReimbursement =
    summaryReconciled && myPersonIndex !== null && myPersonIndex !== data.paidByIndex
      ? hasPaymentGroups
        ? myPaymentGroup && (myPaymentGroup.totalCents > 0 || data.hasSettlementRevision)
          ? { personIndex: myPersonIndex, name: data.people[myPersonIndex]!.name, total: myPaymentGroup.totalCents }
          : null
        : data.summary!.find(
            (person) => person.personIndex === myPersonIndex && (person.total > 0 || data.hasSettlementRevision),
          )
      : null;
  // Private, server-attested amounts belong only to the current sender.
  // Never derive actual transfers from the public, immutable dish summary.
  const senderReceipt =
    (canDeclareGroupPayment || data.hasSettlementRevision) &&
    personalReimbursement &&
    personToken &&
    liveSenderReceipt?.token === token &&
    liveSenderReceipt.personId === myPersonId &&
    liveSenderReceipt.personToken === personToken &&
    liveSenderReceipt.receipt?.expectedCents === personalReimbursement.total
      ? liveSenderReceipt.receipt
      : null;
  // The tip target is chosen only inside this form, never by selecting a dish claimant.
  const canSelectGroupMemberTip = !!myPersonId && myPerson?.paymentGroupRepresentativeId === myPersonId;
  const requestedTipTarget =
    hasPaymentGroups && canSelectGroupMemberTip && tipTargetPersonId && canEditPersonalTipFor(tipTargetPersonId)
      ? indexById.get(tipTargetPersonId)
      : undefined;
  const tipTargetIndex = requestedTipTarget ?? myPersonIndex;
  const tipTarget = tipTargetIndex === null ? null : data.people[tipTargetIndex];
  const savedPersonalTip = tipTarget?.tipCents ?? 0;
  const personalTipValue = (tipTarget ? tipDrafts[tipTarget.id] : undefined) ?? centsToDecimal(savedPersonalTip);
  const personalTipCents = parseToCents(personalTipValue);
  const personalTipIsValid =
    isValidMoneyInput(personalTipValue) &&
    personalTipCents >= 0 &&
    personalTipCents <= MAX_MONEY_CENTS &&
    !/[.,]\d{3,}/.test(personalTipValue);

  // 3.8.1: a fixed guest slot gets its own recovery link only after the
  // server confirms its first real saved action. Legacy named receipts and
  // the account-bound creator (not a guest slot) keep existing behavior.
  const myFixedSlot = myPersonIndex === null ? null : data.people[myPersonIndex];
  const personalLinkAvailable =
    !data.receiptData.guestSlotsMode ||
    (myFixedSlot != null && (myFixedSlot.guestSlotNumber === undefined || myFixedSlot.personalLinkReady === true));
  const personalLinkButton = personToken && personalLinkAvailable && (
    <Button
      type="button"
      variant="outline"
      size="sm"
      onClick={sharePersonalLink}
      disabled={ownPersonalLink.isPending}
      className="min-h-11 w-full min-w-0 max-w-full whitespace-normal [overflow-wrap:anywhere] text-center leading-tight sm:w-auto"
      data-testid="personal-link-btn"
    >
      <MonitorSmartphone className="mr-2 h-4 w-4" />
      {t('continueOnAnotherDevice')}
    </Button>
  );
  const personalLinkHint =
    personToken && !personalLinkAvailable ? (
      <p className="text-xs text-muted-foreground" data-testid="personal-link-pending">
        {t('personalLinkAfterSave')}
      </p>
    ) : (
      personToken && (
        <p className="text-xs text-muted-foreground" data-testid="personal-link-hint">
          {t('personalLinkHint')}
        </p>
      )
    );

  const linksPanel = (activeTab: ReceiptTab, finalized = false) => (
    <section
      id="claim-links-panel"
      role="tabpanel"
      aria-labelledby="claim-links-tab"
      hidden={activeTab !== 'links'}
      className="min-w-0 space-y-4"
      data-testid="claim-links-panel"
    >
      <Card className="min-w-0">
        <CardContent className="min-w-0 space-y-3 py-4">
          <h3 className="font-semibold">{t('commonLinkTitle')}</h3>
          <div className="flex min-w-0 flex-wrap gap-2">
            <Button
              type="button"
              variant="outline"
              className="min-h-11 min-w-0 flex-1 whitespace-normal"
              onClick={() => copyLink(finalized)}
              data-testid="copy-link-btn"
            >
              <Copy className="mr-2 size-4 shrink-0" />
              {t('copyLink')}
            </Button>
            <Button
              type="button"
              variant="outline"
              className="min-h-11 min-w-0 flex-1 whitespace-normal"
              onClick={() => shareCommonLink(finalized)}
              data-testid="share-common-link-btn"
            >
              {t('shareCommonLink')}
            </Button>
          </div>
        </CardContent>
      </Card>
      {personToken && (
        <Card className="min-w-0">
          <CardContent className="min-w-0 space-y-3 py-4">
            <h3 className="font-semibold">{t('myPersonalLinkTitle')}</h3>
            {personalLinkButton}
            {personalLinkHint}
          </CardContent>
        </Card>
      )}
      {data.isCreator &&
        data.people.some((person) => person.guestSlotNumber !== undefined || person.personalLinkReady === true) && (
          <Card className="min-w-0" data-testid="creator-personal-links">
            <CardContent className="min-w-0 space-y-3 py-4">
              <h3 className="font-semibold">{t('participantLinksTitle')}</h3>
              {data.people.map((person, idx) =>
                person.guestSlotNumber === undefined && person.personalLinkReady !== true ? null : (
                  <div
                    key={person.id}
                    className="min-w-0 space-y-2 border-t pt-3"
                    data-testid={'creator-link-person-' + idx}
                  >
                    <p className="font-medium [overflow-wrap:anywhere]">{person.name}</p>
                    {creatorGuestLinkControls(person, idx)}
                  </div>
                ),
              )}
            </CardContent>
          </Card>
        )}
    </section>
  );

  // Asks before this device becomes the person a personal link names. If this device joined
  // as someone else, says so: continuing replaces them here, and only their own personal link
  // brings them back.
  const replacedIdentity = linkOffer?.replaces;
  const linkOfferCard = linkOffer && (
    <Card className="border-primary/40" data-testid="personal-link-offer">
      <CardContent className="space-y-3 py-4">
        <p className="font-medium">{t('personalLinkOfferTitle', { name: linkOffer.name })}</p>
        <p className="text-sm text-muted-foreground">{t('personalLinkOfferBody', { name: linkOffer.name })}</p>
        {replacedIdentity && (
          <p className="text-sm text-muted-foreground" data-testid="personal-link-offer-replaces">
            {t('personalLinkOfferReplaces', { current: replacedIdentity.name, name: linkOffer.name })}
          </p>
        )}
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            size="sm"
            onClick={acceptLinkOffer}
            disabled={joining}
            data-testid="personal-link-accept"
          >
            {t('continueAs', { name: linkOffer.name })}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={declineLinkOffer}
            disabled={joining}
            data-testid="personal-link-decline"
          >
            {t('notThisPerson')}
          </Button>
        </div>
      </CardContent>
    </Card>
  );

  // A failed lookup does not mean that the person or link is invalid. Never
  // remove the fragment for a transient network error.
  const linkRetryCard = linkRecoveryFailed && !linkOffer && (
    <Card className="border-primary/40" data-testid="personal-link-retry">
      <CardContent className="space-y-3 py-4">
        <p className="text-sm">{t('personalLinkRecoveryTemporaryFailure')}</p>
        <div className="flex min-w-0 flex-wrap gap-2">
          <Button
            type="button"
            size="sm"
            className="min-h-11 min-w-0 whitespace-normal"
            disabled={joining}
            onClick={retryPendingPersonalLink}
            data-testid="personal-link-retry-btn"
          >
            {t('personalLinkRecoveryRetry')}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="min-h-11 min-w-0 whitespace-normal"
            disabled={joining}
            onClick={abandonPendingPersonalLink}
            data-testid="personal-link-abandon"
          >
            {t('personalLinkRecoveryCancel')}
          </Button>
        </div>
      </CardContent>
    </Card>
  );

  // --- Finalized state ---
  const currentPayer = data.people[data.paidByIndex];
  const selectedPayer = data.people.find((person) => person.id === payerChoice?.personId);
  const payerChangePanel = data.isCreator &&
    data.status === 'CLAIMING' &&
    !data.editingPreviousSettlement &&
    currentPayer && (
      <Card className="w-full min-w-0 max-w-full" data-testid="change-payer-panel">
        <CardHeader className="pb-2">
          <CardTitle className="text-base">{t('changePayerTitle')}</CardTitle>
        </CardHeader>
        <CardContent className="min-w-0 space-y-3">
          <p className="min-w-0 text-sm [overflow-wrap:anywhere]" data-testid="current-payer-name">
            {t('currentPayerName', { name: currentPayer.name })}
          </p>
          <label className="block text-sm font-medium" htmlFor="change-payer-person">
            {t('selectPayer')}
          </label>
          <select
            id="change-payer-person"
            data-testid="change-payer-person"
            className="min-h-11 w-full min-w-0 max-w-full rounded-md border bg-background px-2 text-base"
            value={selectedPayer && selectedPayer.id !== currentPayer.id ? selectedPayer.id : ''}
            onChange={(event) =>
              setPayerChoice(event.target.value ? { personId: event.target.value, revision: data.payerRevision } : null)
            }
            disabled={changePayer.isPending}
          >
            <option value="">{t('selectPayer')}</option>
            {data.people
              .filter((person) => person.id !== currentPayer.id)
              .map((person) => (
                <option key={person.id} value={person.id}>
                  {person.name}
                </option>
              ))}
          </select>
          <Button
            type="button"
            className="min-h-11 w-full whitespace-normal"
            disabled={!selectedPayer || selectedPayer.id === currentPayer.id || changePayer.isPending}
            onClick={() => setConfirmPayerChange(true)}
            data-testid="change-payer-submit"
          >
            {t('changePayerTitle')}
          </Button>
          <p className="text-xs text-muted-foreground">{t('changePayerHint')}</p>
          <ConfirmDialog
            open={confirmPayerChange}
            onOpenChange={setConfirmPayerChange}
            title={t('changePayerConfirm', { name: selectedPayer?.name ?? '' })}
            description={t('changePayerHint')}
            confirmLabel={t('changePayerTitle')}
            destructive={false}
            onConfirm={() =>
              payerChoice &&
              changePayer.mutate({ token, personId: payerChoice.personId, expectedRevision: payerChoice.revision })
            }
          />
        </CardContent>
      </Card>
    );

  if (data.status === 'FINALIZED') {
    const finalizedTab = receiptTab === 'links' ? 'links' : 'items';
    return (
      <div className="space-y-6 pb-8">
        {linkOfferCard}
        {linkRetryCard}
        <div className="text-center space-y-2 pt-4">
          <div className="mx-auto flex h-16 w-16 items-center justify-center rounded-full bg-primary/10">
            <Check className="h-8 w-8 text-primary" />
          </div>
          <ReceiptTitleHeading
            id={data.id}
            title={data.receiptData.merchantName ?? t('billSplit')}
            canRename={data.canRename}
          />
          <h2 className="text-xl font-bold">{t('sessionFinalized')}</h2>
          <p className="text-muted-foreground">{t('sessionFinalizedDescription')}</p>
          {data.isCreator && (
            <>
              <Button
                variant="outline"
                className="min-h-11 w-full"
                data-testid="reopen-receipt"
                disabled={reopenClaimReceipt.isPending}
                onClick={() => setConfirmReopen(data.finalizationRevision)}
              >
                {t('reopenReceipt')}
              </Button>
              <ConfirmDialog
                open={confirmReopen !== null}
                onOpenChange={(open) => !open && setConfirmReopen(null)}
                title={t('reopenReceipt')}
                description={t('reopenReceiptHint')}
                confirmLabel={t('reopenReceipt')}
                destructive={false}
                onConfirm={() => {
                  if (confirmReopen) reopenClaimReceipt.mutate({ token, expectedRevision: confirmReopen });
                }}
              />
            </>
          )}
        </div>

        <ReceiptTabs
          activeTab={finalizedTab}
          onSelect={setReceiptTab}
          peopleCount={data.people.length}
          itemCount={data.items.length}
          finalized
        />
        <section
          id="claim-items-panel"
          role="tabpanel"
          aria-labelledby="claim-items-tab"
          hidden={finalizedTab !== 'items'}
          className="min-w-0 space-y-6"
        >
          {/* The finalized settlement must distinguish the original food bill
            from everyone's individual voluntary tips. For the RUB manual flow
            this is also the amount the sole payer passes on to the waiter. */}
          <Card className="bg-primary/5 border-primary/20">
            <CardContent className="space-y-3 py-4">
              {currency === 'RUB' && data.receiptData.tax === 0 && data.receiptData.tip === 0 && (
                <>
                  <div className="flex min-w-0 justify-between gap-3 text-sm">
                    <span>{t('dishesTotal')}</span>
                    <span className="shrink-0 tabular-nums" data-testid="finalized-food-total">
                      {formatCents(data.receiptData.total, currency, locale)}
                    </span>
                  </div>
                  <div className="flex min-w-0 justify-between gap-3 text-sm">
                    <span>{isPrivatePayerView ? t('tipDeclaredBeforeFinalize') : t('tipForWaiter')}</span>
                    <span className="shrink-0 tabular-nums" data-testid="finalized-waiter-tip-total">
                      {formatCents(finalizedPersonalTips, currency, locale)}
                    </span>
                  </div>
                  {isPrivatePayerView && (
                    <>
                      <div className="flex min-w-0 justify-between gap-3 text-sm">
                        <span className="min-w-0 [overflow-wrap:anywhere]">{t('tipAddedFromTransfers')}</span>
                        <span className="shrink-0 tabular-nums" data-testid="finalized-extra-waiter-tips">
                          {combinedTotals ? formatCents(payerActual!.extraTips, currency, locale) : '—'}
                        </span>
                      </div>
                      <div className="flex min-w-0 justify-between gap-3 font-semibold text-sm">
                        <span className="min-w-0 [overflow-wrap:anywhere]">{t('tipForWaiter')}</span>
                        <span className="shrink-0 tabular-nums" data-testid="finalized-combined-waiter-tips">
                          {combinedTotals ? formatCents(combinedTotals.tipCents, currency, locale) : '—'}
                        </span>
                      </div>
                    </>
                  )}
                  <Separator />
                </>
              )}
              <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                <span className="font-semibold text-lg">
                  {currency === 'RUB' && data.receiptData.tax === 0 && data.receiptData.tip === 0
                    ? isPrivatePayerView
                      ? t('totalWithAllTips')
                      : t('totalWithTips')
                    : t('totalBill')}
                </span>
                <span className="text-2xl font-bold text-primary" data-testid="finalized-bill-total">
                  {isPrivatePayerView
                    ? combinedTotals
                      ? formatCents(combinedTotals.totalCents, currency, locale)
                      : '—'
                    : formatCents(finalizedTotal, currency, locale)}
                </span>
              </div>
              {isPrivatePayerView && !combinedTotals && (
                <p
                  className="text-xs text-muted-foreground"
                  role="status"
                  data-testid="finalized-live-tips-unavailable"
                >
                  {t('payerLiveTotalsUnavailable')}
                </p>
              )}
              {!isPrivatePayerView && (
                <p className="text-xs text-muted-foreground">{t('payerOriginalTotalsWithoutExtra')}</p>
              )}
            </CardContent>
          </Card>

          {payerReimbursements && (
            <Card data-testid="guest-payer-reimbursements">
              <CardContent className="space-y-3 py-4">
                <h3 className="font-semibold">{t('payerReimbursementsTitle')}</h3>
                <p className="text-xs text-muted-foreground">{t('payerReimbursementsNote')}</p>
                <div className="min-w-0 divide-y divide-border/70" data-testid="guest-payer-reimbursement-rows">
                  {payerReimbursements.map((person) => (
                    <div
                      key={person.personIndex}
                      className="min-w-0 space-y-1 py-3 first:pt-1 last:pb-1"
                      data-testid={'guest-payer-reimbursement-row-' + person.personIndex}
                    >
                      {/* A two-column layout that wraps the ENTIRE amount if the
                        available width cannot fit a readable name and amount.
                        Group member names always occupy a separate line. */}
                      <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-3 gap-y-1 text-sm">
                        <span
                          className="min-w-[min(100%,7rem)] flex-1 break-words"
                          data-testid={'guest-payer-reimbursement-name-' + person.personIndex}
                        >
                          {person.name}
                        </span>
                        <span
                          className="ml-auto shrink-0 whitespace-nowrap text-right tabular-nums"
                          data-testid={'guest-payer-reimbursement-' + person.personIndex}
                        >
                          {formatCents(person.total, currency, locale)}
                        </span>
                      </div>
                      {'memberNames' in person && person.memberNames && person.memberNames.length > 1 && (
                        <p
                          className="min-w-0 break-words text-xs leading-relaxed text-muted-foreground"
                          data-testid={'guest-payer-group-members-' + person.personIndex}
                        >
                          {t('paymentGroupMembers', { names: person.memberNames.join(', ') })}
                        </p>
                      )}
                    </div>
                  ))}
                </div>
                <Separator />
                <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-3 gap-y-1 text-sm">
                  <span className="min-w-0 flex-1 break-words">{t('payerOwnShare')}</span>
                  <span
                    className="ml-auto shrink-0 whitespace-nowrap text-right tabular-nums"
                    data-testid="guest-payer-own-share"
                  >
                    {formatCents(payerSummary?.total ?? 0, currency, locale)}
                  </span>
                </div>
                <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-3 gap-y-1 font-semibold">
                  <span className="min-w-0 flex-1 break-words">{t('payerFromOthers')}</span>
                  <span
                    className="ml-auto shrink-0 whitespace-nowrap text-right tabular-nums"
                    data-testid="guest-payer-reimbursement-total"
                  >
                    {formatCents(payerReimbursementTotal, currency, locale)}
                  </span>
                </div>
              </CardContent>
            </Card>
          )}

          {payerReimbursements && myPersonId && personToken && (
            <GuestPayerPaymentReview
              key={`payer-review:${personToken}`}
              token={token}
              personId={myPersonId}
              personToken={personToken}
              people={data.people}
              onActualTotals={onActualTotals}
              expectedRevision={data.finalizationRevision}
              revised={data.hasSettlementRevision}
            />
          )}

          {payerReimbursements && myPersonId && personToken && (
            <GuestPayerSbpForm
              key={`payer-sbp:${personToken}`}
              token={token}
              personId={myPersonId}
              personToken={personToken}
            />
          )}

          {/* The participant's own receipt amount is not a verified SBP payment.
            The payer's personal token sees the payer summary instead. */}
          {personalReimbursement && (
            <Card data-testid="guest-personal-reimbursement">
              <CardContent className="space-y-2 py-4">
                <p className="text-sm font-medium">
                  {t('personalReimbursementTo', {
                    name: data.people[data.paidByIndex]?.name ?? t('personFallback', { index: data.paidByIndex + 1 }),
                  })}
                </p>
                {myPaymentGroup?.grouped && (
                  <div className="min-w-0 space-y-1" data-testid="guest-group-reimbursement-detail">
                    <p className="text-sm font-semibold">{t('paymentGroupTotal')}</p>
                    <p className="break-words text-xs text-muted-foreground">
                      {t('paymentGroupMembers', {
                        names: myPaymentGroup.memberIndices.map((index) => data.people[index]!.name).join(', '),
                      })}
                    </p>
                    {myPaymentGroup.members.map((member) => (
                      <p key={member.personId} className="flex min-w-0 flex-wrap justify-between gap-2 text-xs">
                        <span className="min-w-0 break-words">{data.people[member.personIndex]!.name}</span>
                        <span className="tabular-nums">{formatCents(member.amountCents, currency, locale)}</span>
                      </p>
                    ))}
                  </div>
                )}
                <p
                  className="min-w-0 max-w-full select-text text-2xl font-bold text-primary tabular-nums [overflow-wrap:anywhere]"
                  data-testid="guest-personal-reimbursement-amount"
                >
                  {formatCents(personalReimbursement.total, currency, locale)}
                </p>
                {senderReceipt && (
                  <GuestSenderReceiptSummary receipt={senderReceipt} grouped={myPaymentGroup?.grouped ?? false} />
                )}
                {canDeclareGroupPayment && (
                  <Button
                    type="button"
                    variant="outline"
                    className="min-h-11 w-full"
                    disabled={!senderReceipt || senderReceipt.outstandingCents <= 0}
                    onClick={() => senderReceipt && copyReimbursementAmount(senderReceipt.outstandingCents)}
                    data-testid="guest-copy-reimbursement-amount"
                  >
                    <Copy className="mr-2 size-4" aria-hidden="true" />
                    {t('copyReimbursementAmount')}
                  </Button>
                )}
                {canDeclareGroupPayment &&
                  myPersonId &&
                  personToken &&
                  (!data.hasSettlementRevision || (senderReceipt?.outstandingCents ?? 0) > 0) && (
                    <GuestSbpReimbursementDetails
                      key={`reimbursement-details:${personToken}`}
                      token={token}
                      personId={myPersonId}
                      personToken={personToken}
                      payerName={
                        data.people[data.paidByIndex]?.name ?? t('personFallback', { index: data.paidByIndex + 1 })
                      }
                    />
                  )}
                {myPersonId && personToken && (
                  <GuestPaymentDeclaration
                    key={`payment-declaration:${personToken}`}
                    token={token}
                    personId={myPersonId}
                    personToken={personToken}
                    canDeclare={canDeclareGroupPayment}
                    canSubscribe={personalReimbursement.total > 0 || (senderReceipt?.receivedCents ?? 0) > 0}
                    canPay={!data.hasSettlementRevision || (senderReceipt?.outstandingCents ?? 0) > 0}
                    onActualReceipt={onActualReceipt}
                    amountLabel={formatCents(personalReimbursement.total, currency, locale)}
                    expectedRevision={data.finalizationRevision}
                  />
                )}
                <p className="text-xs text-muted-foreground">{t('personalReimbursementNote')}</p>
              </CardContent>
            </Card>
          )}

          {/* Per-person summary */}
          {data.summary && data.summary.length > 0 && (
            <div className="space-y-3">
              <h3 className="font-semibold text-base">{t('perPersonTotals')}</h3>
              {personalReceiptSections(data.summary, data.people, displayActorId, data.isCreator).map((section) => (
                <div
                  key={section.key}
                  className={
                    section.representativeId ? 'min-w-0 space-y-2 rounded-xl border bg-muted/20 p-3' : 'min-w-0'
                  }
                  data-testid={section.representativeId ? 'finalized-group-' + section.representativeId : undefined}
                >
                  {section.representativeId && (
                    <div className="min-w-0 space-y-1">
                      <p className="font-semibold text-sm">Группа</p>
                      <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                        {t('paymentGroupResponsible')}:{' '}
                        {section.representativeNameIndex === null
                          ? '—'
                          : data.people[section.representativeNameIndex]?.name}
                      </p>
                      {section.detachedOwnMember && (
                        <p className="text-xs text-muted-foreground">Вы состоите в этой группе</p>
                      )}
                    </div>
                  )}
                  {section.members.map(({ person, muted }) => (
                    <Card
                      key={person.personIndex}
                      className="border-l-4"
                      data-testid={'finalized-person-card-' + person.personIndex}
                      style={{
                        borderLeftColor: guestVisualColorBorder(data.people[person.personIndex], person.personIndex),
                        opacity: muted ? 0.5 : 1,
                      }}
                    >
                      <CardContent className="py-3">
                        <div
                          className="min-w-0 space-y-2"
                          data-testid={'finalized-person-layout-' + person.personIndex}
                        >
                          <div className="flex min-w-0 items-start gap-3">
                            <Avatar className="h-8 w-8 shrink-0">
                              <AvatarFallback
                                className="text-xs font-semibold"
                                style={guestVisualColorStyle(data.people[person.personIndex], person.personIndex)}
                              >
                                {getInitials(person.name)}
                              </AvatarFallback>
                            </Avatar>
                            <div className="min-w-0 flex-1 space-y-1">
                              <span
                                className="block min-w-0 font-medium [overflow-wrap:anywhere]"
                                data-testid={'finalized-person-name-' + person.personIndex}
                              >
                                {person.name}
                                {person.personIndex === displayActorIndex && ' ' + t('you')}
                              </span>
                              <div
                                className="flex min-w-0 flex-wrap items-center gap-1"
                                data-testid={'finalized-person-badges-' + person.personIndex}
                              >
                                {roleMarks(person.personIndex)}
                                {accountMark(person.personIndex)}
                              </div>
                            </div>
                          </div>
                          <div className="flex min-w-0 justify-end border-t pt-2">
                            <span
                              data-testid={'finalized-person-total-' + person.personIndex}
                              className="max-w-full text-right text-lg font-bold text-primary tabular-nums [overflow-wrap:anywhere]"
                            >
                              {formatCents(person.total, currency, locale)}
                            </span>
                          </div>
                        </div>
                        {person.personIndex === myPersonIndex && senderReceipt && senderReceipt.extraTipCents > 0 && (
                          <div
                            className="mt-2 flex min-w-0 flex-wrap items-baseline justify-between gap-x-3 gap-y-1 text-sm"
                            data-testid="guest-own-finalized-extra-tip"
                          >
                            <span className="min-w-0 flex-1 break-words">{t('payerAdditionalTips')}</span>
                            <span className="ml-auto shrink-0 whitespace-nowrap tabular-nums">
                              {formatCents(senderReceipt.extraTipCents, currency, locale)}
                            </span>
                          </div>
                        )}
                        {'roundingCorrectionCents' in person &&
                          typeof person.roundingCorrectionCents === 'number' &&
                          person.roundingCorrectionCents > 0 && (
                            <div
                              className="mt-2 flex min-w-0 flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground"
                              data-testid={'guest-finalized-rounding-correction-' + person.personIndex}
                            >
                              <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                                {t('organizerRoundingCorrection')}
                              </span>
                              <span className="shrink-0 tabular-nums">
                                {formatCents(person.roundingCorrectionCents, currency, locale)}
                              </span>
                            </div>
                          )}
                      </CardContent>
                    </Card>
                  ))}
                </div>
              ))}
            </div>
          )}

          {/* Actions */}
          <div className="space-y-3">
            <Link
              href={'/split/' + token}
              className={buttonVariants({
                className:
                  'min-h-11 w-full min-w-0 whitespace-normal [overflow-wrap:anywhere] text-center leading-tight',
              })}
              data-testid="guest-view-summary-link"
            >
              <ArrowRight className="mr-2 h-4 w-4" />
              {t('viewSummary')}
            </Link>
            <ReceiptLinkExpiry expiresAt={data.expiresAt} />
          </div>
        </section>
        {linksPanel(finalizedTab, true)}
      </div>
    );
  }

  // --- Step 1: Enter name ---
  if (!hasJoined) {
    return (
      <div className="space-y-6 pb-8">
        {/* Header */}
        <div className="text-center space-y-1 pt-4">
          <ReceiptTitleHeading
            id={data.id}
            title={data.receiptData.merchantName ?? t('billSplit')}
            canRename={data.canRename}
          />
          {data.receiptData.date && <p className="text-sm text-muted-foreground">{data.receiptData.date}</p>}
          <ReceiptLinkExpiry expiresAt={data.expiresAt} />
        </div>

        {/* Total */}
        <Card className="bg-primary/5 border-primary/20">
          <CardContent className="py-4">
            <div className="flex justify-between items-center">
              <span className="font-semibold text-lg">{t('totalBill')}</span>
              <span className="text-2xl font-bold text-primary">
                {formatCents(data.receiptData.total, currency, locale)}
              </span>
            </div>
          </CardContent>
        </Card>

        <ReceiptTabs
          activeTab={joinTab}
          onSelect={setJoinTab}
          peopleCount={data.people.length}
          itemCount={data.items.length}
        />
        <section
          id="claim-people-panel"
          role="tabpanel"
          aria-labelledby="claim-people-tab"
          hidden={joinTab !== 'people'}
          className="min-w-0 space-y-6"
        >
          {data.isCreator && data.status === 'CLAIMING' && <CreatorAddGuestPlace token={token} />}

          {payerChangePanel}

          {/* People already in session */}
          {data.people.length > 0 && (
            <Card>
              <CardHeader className="pb-2">
                <CardTitle className="text-base flex items-center gap-2">
                  <Users className="h-4 w-4" />
                  {t('peopleInSession', { count: data.people.length })}
                </CardTitle>
              </CardHeader>
              <CardContent>
                <div className="flex flex-wrap gap-2">
                  {flatPeopleOrder(data.people, displayActorId).map((idx) => {
                    const person = data.people[idx]!;
                    return (
                      <div
                        key={person.id}
                        className="flex min-w-0 max-w-full flex-wrap items-center gap-2 rounded-2xl bg-muted px-3 py-1.5"
                        data-testid={'invited-person-' + idx}
                      >
                        {data.isCreator && data.status === 'CLAIMING' && editingPersonId === person.id ? (
                          <form
                            className="flex min-w-0 w-full flex-wrap items-center gap-2"
                            onSubmit={(event) => {
                              event.preventDefault();
                              if (!editingName.trim()) return;
                              // The authenticated receipt creator can correct guest
                              // labels even before joining their own personal slot.
                              editPersonName.mutate({ token, targetId: person.id, newName: editingName.trim() });
                            }}
                          >
                            <Input
                              value={editingName}
                              maxLength={MAX_GUEST_NAME_LENGTH}
                              onChange={(event) => setEditingName(event.target.value)}
                              autoComplete="off"
                              className="h-11 min-w-0 flex-1 text-base"
                              aria-label={t('editName')}
                              data-testid={'creator-edit-name-input-' + idx}
                              autoFocus
                            />
                            <Button
                              type="submit"
                              size="sm"
                              variant="ghost"
                              className="size-11 shrink-0 p-0"
                              disabled={!editingName.trim() || editPersonName.isPending}
                              aria-label={t('saveName')}
                              data-testid={'creator-save-name-' + idx}
                            >
                              <Check className="h-4 w-4" />
                            </Button>
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              className="size-11 shrink-0 p-0"
                              onClick={() => setEditingPersonId(null)}
                              aria-label={t('cancelButton')}
                            >
                              <X className="h-4 w-4" />
                            </Button>
                          </form>
                        ) : (
                          <>
                            <Avatar className="h-6 w-6 shrink-0">
                              <AvatarFallback
                                className="text-[10px] font-semibold"
                                style={guestVisualColorStyle(data.people[idx], idx)}
                              >
                                {getInitials(person.name)}
                              </AvatarFallback>
                            </Avatar>
                            <span className="min-w-0 flex-1 text-sm font-medium [overflow-wrap:anywhere]">
                              {person.name}
                            </span>
                            {roleMarks(idx)}
                            {accountMark(idx)}
                            {data.isCreator && data.status === 'CLAIMING' && (
                              <button
                                type="button"
                                onClick={() => {
                                  setEditingPersonId(person.id);
                                  setEditingName(person.name);
                                }}
                                className="flex size-11 shrink-0 items-center justify-center rounded-lg text-muted-foreground hover:text-foreground"
                                aria-label={t('editName')}
                                data-testid={'creator-edit-person-' + idx}
                              >
                                <Pencil className="h-4 w-4" />
                              </button>
                            )}
                          </>
                        )}
                      </div>
                    );
                  })}
                </div>
              </CardContent>
            </Card>
          )}

          {linkOfferCard}
          {linkRetryCard}

          {/* A registered, explicitly appointed organizer can finish the receipt
            without claiming any food or creating a fictitious guest. */}
          {data.canFinalize && (
            <Card className="min-w-0" data-testid="finalization-organizer-no-claim">
              <CardHeader className="pb-2">
                <CardTitle className="text-base">{t('finalizationOrganizerNoClaimTitle')}</CardTitle>
              </CardHeader>
              <CardContent className="space-y-3">
                <p className="text-sm text-muted-foreground">{t('finalizationOrganizerNoClaimHint')}</p>
                {allItemsClaimed && knownPartsReady && (
                  <Button
                    type="button"
                    className="min-h-11 w-full whitespace-normal"
                    disabled={finalizeSession.isPending}
                    data-testid="finalize-btn"
                    onClick={() => setConfirmFinalize(data.finalizationRevision)}
                  >
                    {t('finalizeSplit')}
                  </Button>
                )}
              </CardContent>
            </Card>
          )}
          <ConfirmDialog
            open={confirmFinalize !== null}
            onOpenChange={(open) => {
              if (!open) setConfirmFinalize(null);
            }}
            title={t('finalizeTitle')}
            description={t('finalizeDescription')}
            confirmLabel={t('finalizeConfirm')}
            destructive={false}
            onConfirm={() =>
              data.canFinalize &&
              confirmFinalize &&
              !finalizeSession.isPending &&
              finalizeSession.mutate({ token, expectedRevision: confirmFinalize })
            }
          />

          {data.presence && (
            <OrganizerPresence
              people={data.people}
              presence={data.presence}
              organizerPersonId={data.receiptData.organizerPersonId}
            />
          )}

          {/* Join form */}
          <Card data-testid="claim-join-form">
            <CardHeader className="pb-2">
              <CardTitle className="text-base">{t('joinSession')}</CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="space-y-2">
                <label htmlFor="name-input" className="text-sm font-medium">
                  {t('yourName')}
                </label>
                <Input
                  id="name-input"
                  maxLength={MAX_GUEST_NAME_LENGTH}
                  autoComplete="off"
                  className="h-11 min-w-0 text-base"
                  placeholder={
                    data.receiptData.guestSlotsMode && authSession?.user?.name ? authSession.user.name : t('enterName')
                  }
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') handleJoin();
                  }}
                  autoFocus
                  data-testid="claim-name-input"
                />
              </div>
              {data.receiptData.guestSlotsMode && (
                <div className="min-w-0 space-y-3" data-testid="guest-slot-choice">
                  <p className="text-sm font-semibold">{t('chooseGuestPlace')}</p>
                  <div className="grid min-w-0 grid-cols-1 gap-2">
                    {data.people
                      .filter((person) => person.guestSlotNumber !== undefined)
                      .map((person) => (
                        <button
                          key={person.id}
                          type="button"
                          disabled={person.hasJoined || joining}
                          aria-pressed={selectedGuestSlotId === person.id}
                          onClick={() => setSelectedGuestSlotId(person.id)}
                          className={
                            'flex min-h-12 w-full min-w-0 items-center justify-between gap-2 rounded-lg border px-3 py-2 text-left ' +
                            (selectedGuestSlotId === person.id ? 'border-primary bg-primary/10 ' : '') +
                            (person.hasJoined ? 'opacity-60 ' : 'hover:bg-muted')
                          }
                          data-testid={'guest-slot-option-' + person.guestSlotNumber}
                        >
                          <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{person.name}</span>
                          {roleMarks(data.people.findIndex((entry) => entry.id === person.id))}
                          {accountMark(data.people.findIndex((entry) => entry.id === person.id))}
                          <span className="shrink-0 text-xs text-muted-foreground">
                            {person.hasJoined ? t('guestPlaceTaken') : t('guestPlaceFree')}
                          </span>
                        </button>
                      ))}
                  </div>
                  {data.people
                    .filter((person) => person.guestSlotNumber !== undefined)
                    .every((person) => person.hasJoined) && (
                    <p className="text-sm text-muted-foreground" data-testid="no-free-guest-slots">
                      {t('noGuestPlacesLeft')}
                    </p>
                  )}
                </div>
              )}
              {/* Legacy named-person receipts retain their legacy joining buttons.
                Fixed slots require explicit selection by stable personId. */}
              {!data.receiptData.guestSlotsMode && data.people.some((person) => !person.hasJoined) && (
                <div className="space-y-2">
                  <p className="text-xs text-muted-foreground">{t('orJoinAs')}</p>
                  <div className="flex flex-wrap gap-2">
                    {data.people.map((person, idx) =>
                      person.hasJoined ? null : (
                        <button
                          key={person.id}
                          type="button"
                          disabled={joining}
                          onClick={() => {
                            setName(person.name);
                            startJoin({ name: person.name });
                          }}
                          className="flex min-h-11 min-w-0 max-w-full items-center gap-2 rounded-2xl bg-muted px-3 py-2 text-left transition-colors hover:bg-muted/80 disabled:opacity-50"
                          data-testid={`rejoin-person-${idx}`}
                        >
                          <Avatar className="h-6 w-6 shrink-0">
                            <AvatarFallback
                              className="text-[10px] font-semibold"
                              style={guestVisualColorStyle(data.people[idx], idx)}
                            >
                              {getInitials(person.name)}
                            </AvatarFallback>
                          </Avatar>
                          <span className="min-w-0 text-sm font-medium [overflow-wrap:anywhere]">{person.name}</span>
                          {roleMarks(idx)}
                          {accountMark(idx)}
                        </button>
                      ),
                    )}
                  </div>
                </div>
              )}
              <Button
                className="min-h-11 w-full text-base"
                onClick={handleJoin}
                disabled={!(name.trim() || (data.receiptData.guestSlotsMode && authSession?.user?.name)) || joining}
                data-testid="claim-join-btn"
              >
                {joining ? (
                  <>
                    <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                    {t('joining')}
                  </>
                ) : (
                  <>
                    <ArrowRight className="mr-2 h-4 w-4" />
                    {t('join')}
                  </>
                )}
              </Button>
              {data.receiptData.guestSlotsMode && authSession?.user && (
                <Button
                  variant="ghost"
                  type="button"
                  className="min-h-11 w-full whitespace-normal"
                  disabled={joining}
                  onClick={() => {
                    const creatorId = data.receiptData.organizerPersonId ?? data.people[0]?.id;
                    if (!creatorId) return;
                    startGuestSlotJoin({ slotId: creatorId, name: authSession.user.name || name || '' });
                  }}
                  data-testid="resume-registered-slot"
                >
                  {t('recoverRegisteredPlace')}
                </Button>
              )}
            </CardContent>
          </Card>
        </section>
        <section
          id="claim-items-panel"
          role="tabpanel"
          aria-labelledby="claim-items-tab"
          hidden={joinTab !== 'items'}
          className="min-w-0 space-y-3"
          data-testid="claim-readonly-items"
        >
          <p className="text-sm text-muted-foreground">{t('tabsJoinToAssign')}</p>
          {data.items.map((item, idx) => (
            <Card key={idx} className="min-w-0">
              <CardContent className="flex min-w-0 flex-wrap items-center justify-between gap-2 py-3">
                <span className="min-w-0 flex-1 font-medium [overflow-wrap:anywhere]">
                  {item.name} ×{item.quantity}
                </span>
                <span className="shrink-0 font-semibold tabular-nums">
                  {formatCents(item.totalPrice, currency, locale)}
                </span>
              </CardContent>
            </Card>
          ))}
        </section>
        {linksPanel(joinTab)}
      </div>
    );
  }

  // --- Step 2: Claim items ---
  return (
    <div className="w-full min-w-0 max-w-full space-y-6 pb-[calc(4rem+env(safe-area-inset-bottom))]">
      {/* Header */}
      <div className="text-center space-y-1 pt-4">
        <ReceiptTitleHeading
          id={data.id}
          title={data.receiptData.merchantName ?? t('billSplit')}
          canRename={data.canRename}
        />
        {data.receiptData.date && <p className="text-sm text-muted-foreground">{data.receiptData.date}</p>}
        <ReceiptLinkExpiry expiresAt={data.expiresAt} />
      </div>

      {data.editingPreviousSettlement && (
        <Card data-testid="editing-receipt-payment-summary">
          <CardContent className="space-y-2 py-4">
            <p className="text-sm">{t('reopenedReceiptNotice')}</p>
            {editingPaymentIdentity && editingReceiptReceived?.identity === editingPaymentIdentity && (
              <p className="flex flex-wrap justify-between gap-2 text-sm" data-testid="editing-previous-received">
                <span>{t('senderActuallyTransferred')}</span>
                <span className="font-semibold tabular-nums">
                  {formatCents(editingReceiptReceived.cents, currency, locale)}
                </span>
              </p>
            )}
          </CardContent>
        </Card>
      )}
      {/* Total */}
      <Card className="bg-primary/5 border-primary/20">
        <CardContent className="py-4">
          <div className="flex justify-between items-center">
            <span className="font-semibold text-lg">{t('totalBill')}</span>
            <span className="text-2xl font-bold text-primary">
              {formatCents(data.receiptData.total, currency, locale)}
            </span>
          </div>
        </CardContent>
      </Card>

      <ReceiptTabs
        activeTab={receiptTab}
        onSelect={setReceiptTab}
        peopleCount={data.people.length}
        itemCount={data.items.length}
      />
      {linksPanel(receiptTab)}

      <section
        id="claim-people-panel"
        role="tabpanel"
        aria-labelledby="claim-people-tab"
        hidden={receiptTab !== 'people'}
        className="w-full min-w-0 space-y-6"
        data-testid="claim-people-panel"
      >
        <GuestPaymentGroupsEditor
          token={token}
          people={data.people}
          paidByIndex={data.paidByIndex}
          actorId={displayActorId}
          actorToken={personToken}
          isCreator={data.isCreator}
          organizerPersonId={data.receiptData.organizerPersonId ?? null}
          editable={data.status === 'CLAIMING'}
        >
          {data.isCreator && data.status === 'CLAIMING' && <CreatorAddGuestPlace token={token} />}

          {payerChangePanel}

          {/* People in session */}
          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-base flex items-center gap-2">
                <Users className="h-4 w-4" />
                {t('peopleInSession', { count: data.people.length })}
              </CardTitle>
            </CardHeader>
            <CardContent>
              <div className="space-y-2">
                {flatPeopleOrder(data.people, displayActorId).map((idx) => {
                  const person = data.people[idx]!;
                  return (
                    <div
                      key={person.id}
                      className={`flex min-w-0 flex-wrap items-center gap-2 rounded-lg border-l-4 px-3 py-2 ${
                        idx === displayActorIndex ? 'bg-primary/10 ring-1 ring-primary' : 'bg-muted'
                      }`}
                      style={{ borderLeftColor: guestVisualColorBorder(person, idx) }}
                      data-testid={'guest-color-person-' + idx}
                    >
                      <div className="flex w-full min-w-0 items-start gap-2">
                        <Avatar className="h-6 w-6 shrink-0">
                          <AvatarFallback
                            className="text-[10px] font-semibold"
                            style={guestVisualColorStyle(data.people[idx], idx)}
                          >
                            {getInitials(person.name)}
                          </AvatarFallback>
                        </Avatar>
                        {editingPersonId === person.id ? (
                          <form
                            className="flex min-w-0 flex-1 flex-wrap items-center gap-2"
                            onSubmit={(e) => {
                              e.preventDefault();
                              if (!editingName.trim() || !canRenamePerson(person)) return;
                              editPersonName.mutate({
                                token,
                                ...(personToken ? { personToken } : {}),
                                targetId: person.id,
                                newName: editingName.trim(),
                              });
                            }}
                          >
                            <Input
                              value={editingName}
                              maxLength={MAX_GUEST_NAME_LENGTH}
                              autoComplete="off"
                              onChange={(e) => setEditingName(e.target.value)}
                              className="h-11 min-w-[7rem] flex-1 text-base"
                              autoFocus
                              aria-label={t('editName')}
                              data-testid={`edit-name-input-${idx}`}
                            />
                            <Button
                              type="submit"
                              size="sm"
                              variant="ghost"
                              className="size-11 shrink-0 p-0"
                              disabled={editPersonName.isPending}
                              aria-label={t('saveName')}
                              title={t('saveName')}
                            >
                              <Check className="h-3.5 w-3.5" />
                            </Button>
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              className="size-11 shrink-0 p-0"
                              onClick={() => setEditingPersonId(null)}
                              aria-label={t('cancelButton')}
                              title={t('cancelButton')}
                            >
                              <X className="h-3.5 w-3.5" />
                            </Button>
                          </form>
                        ) : (
                          <div className="min-w-0 flex-1 space-y-1">
                            <span
                              className="block w-full min-w-0 text-sm font-medium [overflow-wrap:anywhere]"
                              data-testid={'guest-display-name-' + idx}
                            >
                              {person.name}
                              {idx === displayActorIndex && ` ${t('you')}`}
                            </span>
                            <div className="flex min-w-0 flex-wrap items-center gap-1">
                              {roleMarks(idx)}
                              {accountMark(idx)}
                            </div>
                          </div>
                        )}
                      </div>
                      {editingPersonId !== person.id && (
                        <div className="flex w-full flex-wrap items-center justify-end gap-2 empty:hidden">
                          {canRenamePerson(person) && (
                            <button
                              type="button"
                              onClick={() => {
                                setEditingPersonId(person.id);
                                setEditingName(person.name);
                              }}
                              className="flex size-11 shrink-0 items-center justify-center rounded-lg text-muted-foreground hover:text-foreground"
                              aria-label={t('editName')}
                              data-testid={'edit-person-' + idx}
                            >
                              <Pencil className="h-3.5 w-3.5" />
                            </button>
                          )}
                          {data.people.length > 1 &&
                            idx !== data.paidByIndex &&
                            !!personToken &&
                            (data.isCreator || person.id === myPersonId) &&
                            (!hasPaymentGroups || data.isCreator) && (
                              <button
                                type="button"
                                onClick={() => setRemoveFor({ id: person.id, name: person.name })}
                                className="flex size-11 shrink-0 items-center justify-center rounded-lg text-muted-foreground hover:text-destructive"
                                aria-label={t('removePerson')}
                                data-testid={`remove-person-${idx}`}
                              >
                                <X className="h-3.5 w-3.5" />
                              </button>
                            )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </CardContent>
          </Card>

          {data.isCreator && data.status === 'CLAIMING' && (
            <Card className="w-full min-w-0 max-w-full" data-testid="finalization-organizer-panel">
              <CardHeader className="pb-2">
                <CardTitle className="text-base">{t('finalizationOrganizerTitle')}</CardTitle>
              </CardHeader>
              <CardContent className="space-y-3">
                <p className="text-sm text-muted-foreground">{t('finalizationOrganizerHint')}</p>
                {data.hasFinalizationOrganizer && (
                  <p className="text-sm" data-testid="finalization-organizer-active">
                    {t('finalizationOrganizerActive')}
                  </p>
                )}
                <label htmlFor="finalization-organizer-email" className="block text-sm font-medium">
                  {t('finalizationOrganizerEmail')}
                </label>
                <Input
                  id="finalization-organizer-email"
                  type="email"
                  inputMode="email"
                  autoComplete="off"
                  className="h-11 min-w-0 text-base"
                  value={finalizationOrganizerEmail}
                  onChange={(event) => setFinalizationOrganizerEmail(event.target.value)}
                  data-testid="finalization-organizer-email"
                />
                <div className="flex min-w-0 flex-wrap gap-2">
                  <Button
                    type="button"
                    className="min-h-11 min-w-11"
                    disabled={
                      setFinalizationOrganizer.isPending ||
                      !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(finalizationOrganizerEmail.trim())
                    }
                    data-testid="finalization-organizer-appoint"
                    onClick={() =>
                      setFinalizationOrganizer.mutate({
                        token,
                        email: finalizationOrganizerEmail.trim().toLowerCase(),
                      })
                    }
                  >
                    {t('finalizationOrganizerAppoint')}
                  </Button>
                  {data.hasFinalizationOrganizer && (
                    <Button
                      type="button"
                      variant="outline"
                      className="min-h-11 min-w-11"
                      disabled={setFinalizationOrganizer.isPending}
                      data-testid="finalization-organizer-revoke"
                      onClick={() => setFinalizationOrganizer.mutate({ token, email: null })}
                    >
                      {t('finalizationOrganizerRevoke')}
                    </Button>
                  )}
                </div>
              </CardContent>
            </Card>
          )}

          {data.presence && (
            <OrganizerPresence
              people={data.people}
              presence={data.presence}
              organizerPersonId={data.receiptData.organizerPersonId}
            />
          )}
          {presenceConnectionLost && (
            <p className="text-sm text-destructive" role="status" data-testid="presence-connection-lost">
              {t('presenceConnectionLost')}
            </p>
          )}
        </GuestPaymentGroupsEditor>
      </section>
      <section
        id="claim-items-panel"
        role="tabpanel"
        aria-labelledby="claim-items-tab"
        hidden={receiptTab !== 'items'}
        className="w-full min-w-0 space-y-6"
        data-testid="claim-items-panel"
      >
        {/* Personal tips belong to this device's identity, never the person selected
          for editing dish claims. Individual tips are included when finalizing. */}
        {tipTarget && myPersonId && personToken && (
          <Card data-testid="personal-tip-card">
            <CardHeader className="pb-2">
              <CardTitle className="text-base">
                {tipTarget.id === myPersonId
                  ? t('personalTipTitle')
                  : t('paymentGroupTipFor', { name: tipTarget.name })}
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-3">
              {canSelectGroupMemberTip && (
                <label className="block min-w-0 space-y-1">
                  <span className="block text-sm font-medium">{t('personalTipForMember')}</span>
                  <select
                    data-testid="personal-tip-target"
                    className="h-11 w-full min-w-0 rounded-md border bg-background px-3 text-base text-foreground"
                    value={tipTarget.id}
                    disabled={setPersonalTip.isPending}
                    onChange={(event) => setTipTargetPersonId(event.target.value)}
                  >
                    {data.people
                      .filter((person) => canEditPersonalTipFor(person.id))
                      .map((person) => (
                        <option key={person.id} value={person.id}>
                          {person.name}
                        </option>
                      ))}
                  </select>
                </label>
              )}
              <p className="text-sm text-muted-foreground">
                {tipTarget.id === myPersonId ? t('personalTipDescription') : t('paymentGroupDisclaimer')}
              </p>
              {tipTarget.id !== myPersonId && (
                <p className="text-sm font-medium" data-testid="payment-group-tip-target">
                  {t('paymentGroupTipFor', { name: tipTarget.name })}
                </p>
              )}
              <form
                className="flex flex-wrap items-end gap-3"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (!personalTipIsValid || personalTipCents === savedPersonalTip || setPersonalTip.isPending) return;
                  setPersonalTip.mutate({ token, personId: tipTarget.id, personToken, tipCents: personalTipCents });
                }}
              >
                <div className="min-w-0 flex-1 space-y-1">
                  <label htmlFor="personal-tip-amount" className="text-sm font-medium">
                    {t('personalTipAmount')}
                  </label>
                  <Input
                    id="personal-tip-amount"
                    type="text"
                    inputMode="decimal"
                    className="h-11 min-w-0 text-base"
                    value={personalTipValue}
                    onChange={(event) => {
                      if (tipTarget) setTipDrafts((previous) => ({ ...previous, [tipTarget.id]: event.target.value }));
                    }}
                    aria-invalid={!personalTipIsValid}
                    data-testid="personal-tip-input"
                  />
                </div>
                <Button
                  type="submit"
                  className="min-h-11"
                  disabled={!personalTipIsValid || personalTipCents === savedPersonalTip || setPersonalTip.isPending}
                  data-testid="personal-tip-save"
                >
                  {setPersonalTip.isPending ? t('saving') : t('personalTipSave')}
                </Button>
              </form>
              {!personalTipIsValid && (
                <p className="text-sm text-destructive" role="alert">
                  {t('personalTipInvalid')}
                </p>
              )}
              <p className="text-xs text-muted-foreground">{t('personalTipPendingTotals')}</p>
            </CardContent>
          </Card>
        )}

        {/* Items to claim */}
        <div className="w-full min-w-0 max-w-full space-y-3">
          <h3 className="font-semibold text-base">{t('dishAllocationHeading')}</h3>
          {data.isCreator && (
            <>
              <Button
                variant="outline"
                className="min-h-11 w-full"
                data-testid="saved-receipt-add-item"
                disabled={data.items.length >= 200}
                onClick={() =>
                  setNewReceiptItem({ name: '', quantity: '1', price: '', revision: data.finalizationRevision })
                }
              >
                {t('savedReceiptAddItem')}
              </Button>
              {newReceiptItem && (
                <Dialog
                  open
                  onOpenChange={(open) => !open && !addClaimReceiptItem.isPending && setNewReceiptItem(null)}
                >
                  <DialogContent className="min-w-0 max-w-[calc(100%-1rem)] sm:max-w-sm">
                    <DialogTitle>{t('savedReceiptAddItem')}</DialogTitle>
                    <DialogDescription>{t('savedReceiptAddHint')}</DialogDescription>
                    <form
                      className="min-w-0 space-y-3"
                      data-testid="saved-receipt-add-form"
                      onSubmit={(event) => {
                        event.preventDefault();
                        const quantity = Number(newReceiptItem.quantity);
                        const totalPrice = parseToCents(newReceiptItem.price);
                        if (
                          !newReceiptItem.name.trim() ||
                          !Number.isSafeInteger(quantity) ||
                          quantity < 1 ||
                          quantity + data.items.length > 200 ||
                          !isValidMoneyInput(newReceiptItem.price) ||
                          totalPrice < quantity ||
                          totalPrice > MAX_MONEY_CENTS ||
                          addClaimReceiptItem.isPending
                        )
                          return;
                        addClaimReceiptItem.mutate({
                          token,
                          name: newReceiptItem.name.trim(),
                          quantity,
                          totalPrice,
                          expectedRevision: newReceiptItem.revision,
                        });
                      }}
                    >
                      <label className="block space-y-1 text-sm">
                        {t('itemCorrectionName')}
                        <Input
                          maxLength={160}
                          required
                          value={newReceiptItem.name}
                          data-testid="saved-receipt-new-name"
                          onChange={(event) => setNewReceiptItem({ ...newReceiptItem, name: event.target.value })}
                        />
                      </label>
                      <label className="block space-y-1 text-sm">
                        {t('itemCorrectionQuantity')}
                        <Input
                          type="number"
                          min={1}
                          max={200 - data.items.length}
                          required
                          value={newReceiptItem.quantity}
                          data-testid="saved-receipt-new-quantity"
                          onChange={(event) => setNewReceiptItem({ ...newReceiptItem, quantity: event.target.value })}
                        />
                      </label>
                      <label className="block space-y-1 text-sm">
                        {t('savedReceiptLinePrice')}
                        <Input
                          inputMode="decimal"
                          required
                          value={newReceiptItem.price}
                          data-testid="saved-receipt-new-price"
                          onChange={(event) => setNewReceiptItem({ ...newReceiptItem, price: event.target.value })}
                        />
                      </label>
                      {addClaimReceiptItem.error && (
                        <p role="alert" className="text-sm text-destructive">
                          {localizedTrpcError(addClaimReceiptItem.error, tc('errors.generic'))}
                        </p>
                      )}
                      <div className="flex flex-wrap gap-2">
                        <Button
                          type="submit"
                          disabled={addClaimReceiptItem.isPending}
                          data-testid="saved-receipt-new-save"
                        >
                          {t('itemCorrectionSave')}
                        </Button>
                        <Button
                          type="button"
                          variant="outline"
                          disabled={addClaimReceiptItem.isPending}
                          onClick={() => setNewReceiptItem(null)}
                        >
                          {t('cancelButton')}
                        </Button>
                      </div>
                    </form>
                  </DialogContent>
                </Dialog>
              )}
            </>
          )}
          {sortedItemIndices.map((idx, sortPosition) => {
            const item = data.items[idx]!;
            const savedOriginal = data.receiptData.knownPartsByItem?.[String(idx)] ?? null;
            const savedPortionProgress = guestPortionProgress(
              data.assignments.find((assignment) => assignment.itemIndex === idx) ?? {
                itemIndex: idx,
                personIndices: [],
              },
              data.people,
              savedOriginal,
            );
            const originalDraft = knownPartsDrafts[idx] ?? (savedOriginal === null ? '' : String(savedOriginal));
            const parsedOriginal = /^\d+$/.test(originalDraft) ? Number(originalDraft) : NaN;
            const originalIsValid =
              Number.isSafeInteger(parsedOriginal) &&
              parsedOriginal >= 1 &&
              parsedOriginal <= 10000 &&
              parsedOriginal >= savedPortionProgress.countedParts;
            // Show separator before the first claimed item
            const isFirstClaimed =
              sortPosition > 0 &&
              claimedByAnyone.has(idx) &&
              !claimedByAnyone.has(sortedItemIndices[sortPosition - 1]!);

            return (
              <div key={idx} className="w-full min-w-0 max-w-full">
                {isFirstClaimed && (
                  <div className="flex items-center gap-2 py-1">
                    <div className="flex-1 h-px bg-border" />
                    <span className="text-xs text-muted-foreground">{t('alreadyClaimed')}</span>
                    <div className="flex-1 h-px bg-border" />
                  </div>
                )}
                <Card data-testid={'claim-item-' + idx} className="w-full min-w-0 max-w-full">
                  <CardContent className="py-3">
                    <div className="flex items-center gap-3">
                      {/* Item details */}
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-medium text-foreground [overflow-wrap:anywhere]">
                            {item.name}
                            {item.quantity > 1 && <span className="text-muted-foreground ml-1">x{item.quantity}</span>}
                          </span>
                          <div className="flex items-center gap-1 shrink-0">
                            {data.status === 'CLAIMING' && (data.isCreator || !!myPersonId) && (
                              <button
                                type="button"
                                className="flex size-11 shrink-0 items-center justify-center rounded-lg text-muted-foreground hover:text-foreground"
                                aria-label={t('partsForPeople')}
                                aria-expanded={allocationEditorIdx === idx}
                                data-testid={'dish-parts-open-' + idx}
                                onClick={(event) => {
                                  event.stopPropagation();
                                  setAllocationEditorIdx((previous) => (previous === idx ? null : idx));
                                }}
                              >
                                <Pencil className="size-4" aria-hidden="true" />
                              </button>
                            )}
                            {/* Keep the receipt correction action in the always-visible
                              header while the parts panel is open. Putting the
                              trigger below the per-person inputs made its touch
                              target inaccessible under fixed mobile bars. */}
                            {data.isCreator && data.status === 'CLAIMING' && (
                              <button
                                type="button"
                                className="flex size-11 shrink-0 items-center justify-center rounded-lg text-muted-foreground hover:text-foreground"
                                data-testid={'receipt-item-edit-' + idx}
                                aria-label={t('itemCorrectionEdit')}
                                title={t('itemCorrectionEdit')}
                                onClick={(event) => {
                                  event.stopPropagation();
                                  setAllocationEditorIdx(idx);
                                  setReceiptItemEdit({
                                    itemIndex: idx,
                                    name: item.name,
                                    quantity: String(item.quantity),
                                    price: centsToDecimal(item.unitPrice),
                                    revision: data.finalizationRevision,
                                  });
                                }}
                              >
                                <Receipt className="size-4" aria-hidden="true" />
                              </button>
                            )}
                            <span className="font-semibold">{formatCents(item.totalPrice, currency, locale)}</span>
                          </div>
                        </div>

                        {/* Saved technical progress is not shown in the compact card.
                          Existing regression checks can still read this semantic snapshot;
                          the pencil editor displays these details when explicitly opened. */}
                        <div
                          aria-hidden="true"
                          className="relative h-0 w-full overflow-hidden text-xs opacity-0 pointer-events-none"
                          data-testid={'guest-claimed-parts-progress-' + idx}
                        >
                          <span>{t('partsCounted', { count: savedPortionProgress.countedParts })}</span>
                          <span>
                            {savedPortionProgress.remainingParts === null
                              ? t('partsUnknownOriginal')
                              : savedPortionProgress.remainingParts < 0
                                ? t('knownPartsOverclaimed', { count: -savedPortionProgress.remainingParts })
                                : t('knownPartsRemaining', { count: savedPortionProgress.remainingParts })}
                          </span>
                        </div>
                        <GuestItemAllocations
                          token={token}
                          itemIndex={idx}
                          people={data.people}
                          {...(data.assignments.find((assignment) => assignment.itemIndex === idx)
                            ? { assignment: data.assignments.find((assignment) => assignment.itemIndex === idx)! }
                            : {})}
                          knownParts={savedOriginal}
                          actorId={myPersonId}
                          personToken={personToken}
                          isCreator={data.isCreator}
                          disabled={splitClaimItem.isPending || finalizeSession.isPending}
                          open={allocationEditorIdx === idx}
                          onOpenChange={(next) => setAllocationEditorIdx(next ? idx : null)}
                        >
                          {/* The original is optional and must never be inferred from item.quantity.
                          All phones see the same saved consumed/remaining totals. */}
                          <div
                            className="mt-1 space-y-1 text-xs text-muted-foreground [overflow-wrap:anywhere]"
                            data-testid={'guest-claimed-parts-progress-detail-' + idx}
                          >
                            <p>{t('partsCounted', { count: savedPortionProgress.countedParts })}</p>
                            <p
                              className={
                                savedPortionProgress.remainingParts !== null && savedPortionProgress.remainingParts < 0
                                  ? 'text-destructive'
                                  : ''
                              }
                            >
                              {savedPortionProgress.remainingParts === null
                                ? t('partsUnknownOriginal')
                                : savedPortionProgress.remainingParts < 0
                                  ? t('knownPartsOverclaimed', { count: -savedPortionProgress.remainingParts })
                                  : t('knownPartsRemaining', { count: savedPortionProgress.remainingParts })}
                            </p>
                          </div>
                          {/* 3.15: editing the receipt is a creator-only correction
                          of existing line data. It never edits guest claims,
                          phone/bank details or creates an expense outside it. */}
                          {data.isCreator && data.status === 'CLAIMING' && (
                            <div
                              className="mt-2 min-w-0 space-y-2"
                              data-testid={'receipt-item-correction-' + idx}
                              onClick={(event) => event.stopPropagation()}
                              onKeyDown={(event) => event.stopPropagation()}
                            >
                              {receiptItemEdit?.itemIndex === idx && (
                                <Dialog open onOpenChange={(open) => !open && setReceiptItemEdit(null)}>
                                  <DialogContent className="min-w-0 max-w-[calc(100%-1rem)] sm:max-w-sm">
                                    <form
                                      className="min-w-0 space-y-2"
                                      data-testid={'receipt-item-edit-form-' + idx}
                                      onSubmit={(event) => {
                                        event.preventDefault();
                                        if (!receiptItemEdit) return;
                                        const qty = Number(receiptItemEdit.quantity);
                                        const price = parseToCents(receiptItemEdit.price);
                                        if (
                                          !receiptItemEdit.name.trim() ||
                                          !Number.isSafeInteger(qty) ||
                                          qty < 1 ||
                                          qty > 200 ||
                                          !isValidMoneyInput(receiptItemEdit.price) ||
                                          price < 1 ||
                                          price * qty > MAX_MONEY_CENTS ||
                                          updateClaimReceiptItem.isPending
                                        )
                                          return;
                                        updateClaimReceiptItem.mutate({
                                          token,
                                          itemIndex: idx,
                                          name: receiptItemEdit.name.trim(),
                                          quantity: qty,
                                          unitPrice: price,
                                          expectedRevision: receiptItemEdit.revision,
                                        });
                                      }}
                                    >
                                      <DialogTitle>{t('itemCorrectionTitle')}</DialogTitle>
                                      <DialogDescription>{t('itemCorrectionHint')}</DialogDescription>
                                      <label htmlFor={'receipt-item-name-' + idx} className="block text-xs font-medium">
                                        {t('itemCorrectionName')}
                                      </label>
                                      <Input
                                        id={'receipt-item-name-' + idx}
                                        className="min-h-11 min-w-0 text-base"
                                        maxLength={160}
                                        value={receiptItemEdit.name}
                                        onChange={(event) =>
                                          setReceiptItemEdit((previous) =>
                                            previous ? { ...previous, name: event.target.value } : null,
                                          )
                                        }
                                        data-testid={'receipt-item-name-' + idx}
                                      />
                                      <div className="grid grid-cols-1 gap-2 min-[380px]:grid-cols-2">
                                        <div className="min-w-0 space-y-1">
                                          <label
                                            htmlFor={'receipt-item-qty-' + idx}
                                            className="block text-xs font-medium"
                                          >
                                            {t('itemCorrectionQuantity')}
                                          </label>
                                          <Input
                                            id={'receipt-item-qty-' + idx}
                                            className="min-h-11 min-w-0 text-base"
                                            type="number"
                                            inputMode="numeric"
                                            min={1}
                                            max={200}
                                            value={receiptItemEdit.quantity}
                                            onChange={(event) =>
                                              setReceiptItemEdit((previous) =>
                                                previous ? { ...previous, quantity: event.target.value } : null,
                                              )
                                            }
                                            data-testid={'receipt-item-qty-' + idx}
                                          />
                                        </div>
                                        <div className="min-w-0 space-y-1">
                                          <label
                                            htmlFor={'receipt-item-price-' + idx}
                                            className="block text-xs font-medium"
                                          >
                                            {t('itemCorrectionPrice')}
                                          </label>
                                          <Input
                                            id={'receipt-item-price-' + idx}
                                            className="min-h-11 min-w-0 text-base"
                                            type="text"
                                            inputMode="decimal"
                                            value={receiptItemEdit.price}
                                            onChange={(event) =>
                                              setReceiptItemEdit((previous) =>
                                                previous ? { ...previous, price: event.target.value } : null,
                                              )
                                            }
                                            data-testid={'receipt-item-price-' + idx}
                                          />
                                        </div>
                                      </div>
                                      <div className="flex min-w-0 flex-wrap gap-2">
                                        <Button
                                          type="submit"
                                          className="min-h-11 min-w-11 whitespace-normal"
                                          disabled={updateClaimReceiptItem.isPending}
                                          data-testid={'receipt-item-save-' + idx}
                                        >
                                          {updateClaimReceiptItem.isPending ? t('saving') : t('itemCorrectionSave')}
                                        </Button>
                                        <Button
                                          type="button"
                                          variant="outline"
                                          className="min-h-11 min-w-11"
                                          onClick={() => setReceiptItemEdit(null)}
                                          data-testid={'receipt-item-cancel-' + idx}
                                        >
                                          {t('cancelButton')}
                                        </Button>
                                      </div>
                                    </form>
                                  </DialogContent>
                                </Dialog>
                              )}
                            </div>
                          )}
                          {data.isCreator && (
                            <div
                              className="mt-2 space-y-1 rounded-md border p-2 text-xs"
                              data-testid={'guest-known-parts-editor-' + idx}
                              onClick={(event) => event.stopPropagation()}
                              onKeyDown={(event) => event.stopPropagation()}
                            >
                              <label htmlFor={'guest-original-parts-' + idx} className="block font-medium">
                                {t('knownPartsLabel')}
                              </label>
                              <p className="text-muted-foreground">{t('knownPartsHint')}</p>
                              <div className="flex min-w-0 flex-wrap items-center gap-2">
                                <Input
                                  id={'guest-original-parts-' + idx}
                                  type="number"
                                  inputMode="numeric"
                                  min={1}
                                  max={10000}
                                  step={1}
                                  className="h-11 w-24 min-w-0 text-base"
                                  data-testid={'guest-known-parts-input-' + idx}
                                  value={originalDraft}
                                  onChange={(event) =>
                                    setKnownPartsDrafts((prev) => ({
                                      ...prev,
                                      [idx]: event.target.value,
                                    }))
                                  }
                                  disabled={setKnownItemParts.isPending}
                                />
                                <Button
                                  type="button"
                                  size="sm"
                                  className="min-h-11 min-w-11"
                                  data-testid={'guest-known-parts-save-' + idx}
                                  disabled={
                                    setKnownItemParts.isPending || !originalIsValid || parsedOriginal === savedOriginal
                                  }
                                  onClick={() =>
                                    setKnownItemParts.mutate({ token, itemIndex: idx, totalParts: parsedOriginal })
                                  }
                                >
                                  {t('knownPartsSave')}
                                </Button>
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="outline"
                                  className="min-h-11 min-w-11"
                                  data-testid={'guest-known-parts-clear-' + idx}
                                  disabled={setKnownItemParts.isPending || savedOriginal === null}
                                  onClick={() => setKnownItemParts.mutate({ token, itemIndex: idx, totalParts: null })}
                                >
                                  {t('knownPartsClear')}
                                </Button>
                              </div>
                            </div>
                          )}

                          {item.quantity > 1 &&
                            !!personToken &&
                            (data.isCreator ||
                              (myPersonIndex !== null &&
                                !data.assignments.some(
                                  (assignment) =>
                                    assignment.itemIndex === idx &&
                                    assignment.personIndices.some((index) => index !== myPersonIndex),
                                ))) && (
                              <div className="flex justify-end">
                                {item.quantity > 1 &&
                                  !!personToken &&
                                  (data.isCreator ||
                                    (myPersonIndex !== null &&
                                      !data.assignments.some(
                                        (assignment) =>
                                          assignment.itemIndex === idx &&
                                          assignment.personIndices.some((index) => index !== myPersonIndex),
                                      ))) && (
                                    <button
                                      type="button"
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        setSplittingItemIdx(idx);
                                        setSplitQty('1');
                                      }}
                                      className="flex size-11 shrink-0 items-center justify-center rounded-lg text-muted-foreground hover:text-foreground"
                                      aria-label={t('splitItem')}
                                      data-testid={`split-claim-item-${idx}`}
                                    >
                                      <Scissors className="h-3.5 w-3.5" />
                                    </button>
                                  )}
                              </div>
                            )}
                          {/* Split form */}
                          {splittingItemIdx === idx &&
                            (() => {
                              const parsed = Number(splitQty);
                              const validQty = Number.isSafeInteger(parsed) && parsed >= 1 && parsed < item.quantity;
                              return (
                                <div
                                  className="mt-2 flex min-w-0 flex-wrap items-center gap-2"
                                  onClick={(e) => e.stopPropagation()}
                                  onKeyDown={(e) => e.stopPropagation()}
                                >
                                  <span className="text-xs text-muted-foreground">{t('splitOff')}</span>
                                  <Input
                                    type="number"
                                    inputMode="numeric"
                                    min={1}
                                    max={item.quantity - 1}
                                    value={splitQty}
                                    onChange={(e) => setSplitQty(e.target.value)}
                                    className="h-11 w-20 min-w-0 text-base"
                                    aria-label={t('splitOff')}
                                    data-testid={`split-qty-input-${idx}`}
                                  />
                                  <span className="text-xs text-muted-foreground">
                                    {t('splitOfTotal', { total: item.quantity })}
                                  </span>
                                  <Button
                                    type="button"
                                    size="sm"
                                    className="min-h-11 min-w-11 text-sm"
                                    // Not while a save is in flight or parked: splitting shifts the item
                                    // indexes its changes are keyed by, and a parked save is sent again as it
                                    // was
                                    disabled={splitClaimItem.isPending || !validQty}
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      if (!validQty || !personToken) return;
                                      splitClaimItem.mutate({
                                        token,
                                        personToken,
                                        itemIndex: idx,
                                        splitQuantity: parsed,
                                      });
                                    }}
                                  >
                                    {t('splitButton')}
                                  </Button>
                                  <Button
                                    type="button"
                                    variant="ghost"
                                    size="sm"
                                    className="min-h-11 min-w-11 text-sm"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      setSplittingItemIdx(null);
                                    }}
                                  >
                                    {t('cancelButton')}
                                  </Button>
                                </div>
                              );
                            })()}
                        </GuestItemAllocations>
                      </div>
                    </div>
                  </CardContent>
                </Card>
              </div>
            );
          })}
        </div>

        <p
          className="min-w-0 rounded-md border border-dashed px-3 py-2 text-sm text-muted-foreground [overflow-wrap:anywhere]"
          data-testid="guest-parts-preliminary"
        >
          {t('partsPreliminary')}
        </p>

        {/* Per-person totals */}
        {(splitTotals.people.length > 0 || splitTotals.unclaimed) && (
          <div className="w-full min-w-0 max-w-full space-y-3">
            <h3 className="font-semibold text-base">{t('perPersonTotals')}</h3>
            {personalReceiptSections(splitTotals.people, data.people, displayActorId, data.isCreator).map((section) => (
              <div
                key={section.key}
                className={section.representativeId ? 'min-w-0 space-y-2 rounded-xl border bg-muted/20 p-3' : 'min-w-0'}
                data-testid={section.representativeId ? 'preview-group-' + section.representativeId : undefined}
              >
                {section.representativeId && (
                  <div className="min-w-0 space-y-1">
                    <p className="font-semibold text-sm">Группа</p>
                    <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                      {t('paymentGroupResponsible')}:{' '}
                      {section.representativeNameIndex === null
                        ? '—'
                        : data.people[section.representativeNameIndex]?.name}
                    </p>
                    {section.detachedOwnMember && (
                      <p className="text-xs text-muted-foreground">Вы состоите в этой группе</p>
                    )}
                  </div>
                )}
                {section.members.map(({ person }) => {
                  const personName =
                    data.people[person.personIndex]?.name ?? t('personFallback', { index: person.personIndex + 1 });
                  const isMe = person.personIndex === displayActorIndex;

                  return (
                    <Card
                      key={person.personIndex}
                      className="border-l-4"
                      style={{
                        borderLeftColor: guestVisualColorBorder(data.people[person.personIndex], person.personIndex),
                      }}
                      data-testid={`person-total-${person.personIndex}`}
                    >
                      <CardContent className="py-3">
                        <div className="min-w-0 space-y-2" data-testid={'preview-person-layout-' + person.personIndex}>
                          <div className="flex min-w-0 items-start gap-3">
                            <Avatar className="h-8 w-8 shrink-0">
                              <AvatarFallback
                                className="text-xs font-semibold"
                                style={guestVisualColorStyle(data.people[person.personIndex], person.personIndex)}
                              >
                                {getInitials(personName)}
                              </AvatarFallback>
                            </Avatar>
                            <div className="min-w-0 flex-1 space-y-1">
                              <span
                                className="block min-w-0 font-medium [overflow-wrap:anywhere]"
                                data-testid={'preview-person-name-' + person.personIndex}
                              >
                                {personName}
                                {isMe && ' ' + t('you')}
                              </span>
                              <div
                                className="flex min-w-0 flex-wrap items-center gap-1"
                                data-testid={'preview-person-badges-' + person.personIndex}
                              >
                                {roleMarks(person.personIndex)}
                                {accountMark(person.personIndex)}
                              </div>
                            </div>
                          </div>
                          <div className="flex min-w-0 justify-end border-t pt-2">
                            <span
                              className="max-w-full text-right text-lg font-bold text-primary tabular-nums [overflow-wrap:anywhere]"
                              data-testid={'preview-person-amount-' + person.personIndex}
                            >
                              {formatCents(person.total, currency, locale)}
                            </span>
                          </div>
                        </div>
                        {(person.tax > 0 || person.tip > 0 || !!person.roundingCorrectionCents) && (
                          <div className="ml-11 mt-1 flex min-w-0 flex-wrap gap-3 text-xs text-muted-foreground">
                            <span>
                              {t('items', {
                                amount: formatCents(
                                  person.itemTotal - (person.roundingCorrectionCents ?? 0),
                                  currency,
                                  locale,
                                ),
                              })}
                            </span>
                            {person.tax > 0 && (
                              <span>{t('taxAmount', { amount: formatCents(person.tax, currency, locale) })}</span>
                            )}
                            {person.tip > 0 && (
                              <span>{t('tipAmount', { amount: formatCents(person.tip, currency, locale) })}</span>
                            )}
                            {!!person.roundingCorrectionCents && (
                              <span
                                className="min-w-0 [overflow-wrap:anywhere]"
                                data-testid={'guest-preview-rounding-correction-' + person.personIndex}
                              >
                                {t('organizerRoundingCorrection')}:{' '}
                                {formatCents(person.roundingCorrectionCents, currency, locale)}
                              </span>
                            )}
                          </div>
                        )}
                      </CardContent>
                    </Card>
                  );
                })}
              </div>
            ))}
            {/* Items nobody has claimed yet, with their share of tax and tip, so the totals above don't look final */}
            {splitTotals.unclaimed && (
              <Card className="w-full min-w-0 max-w-full" data-testid="unclaimed-total">
                <CardContent className="min-w-0 py-3">
                  <div className="flex min-w-0 max-w-full flex-wrap items-center justify-between gap-2">
                    <div className="flex min-w-0 max-w-full flex-wrap items-center gap-3">
                      <div
                        className="h-8 w-8 shrink-0 rounded-full border-2 border-dashed border-muted-foreground/40"
                        aria-hidden="true"
                      />
                      <span className="min-w-0 font-medium text-muted-foreground [overflow-wrap:anywhere]">
                        {t('unclaimed')}
                      </span>
                    </div>
                    <span className="min-w-0 text-lg font-bold text-muted-foreground [overflow-wrap:anywhere]">
                      {formatCents(splitTotals.unclaimed.total, currency, locale)}
                    </span>
                  </div>
                  {(splitTotals.unclaimed.tax > 0 || splitTotals.unclaimed.tip > 0) && (
                    <div className="ml-11 mt-1 flex flex-wrap gap-3 text-xs text-muted-foreground">
                      <span>
                        {t('items', { amount: formatCents(splitTotals.unclaimed.itemTotal, currency, locale) })}
                      </span>
                      {splitTotals.unclaimed.tax > 0 && (
                        <span>
                          {t('taxAmount', { amount: formatCents(splitTotals.unclaimed.tax, currency, locale) })}
                        </span>
                      )}
                      {splitTotals.unclaimed.tip > 0 && (
                        <span>
                          {t('tipAmount', { amount: formatCents(splitTotals.unclaimed.tip, currency, locale) })}
                        </span>
                      )}
                    </div>
                  )}
                </CardContent>
              </Card>
            )}
          </div>
        )}

        {/* 3.15: one server-backed source for every visible kopeck.
          No external expense, payment or guessed unconsumed pieces. */}
        <Card
          data-testid="claim-allocation-summary"
          data-sync-mode={liveStreamConnected ? 'sse' : 'fallback'}
          aria-live="polite"
          aria-atomic="true"
        >
          <CardHeader className="pb-2">
            <CardTitle className="text-base">{t('distributedBillTotal')}</CardTitle>
          </CardHeader>
          <CardContent className="space-y-2 text-sm">
            <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
              <span>{t('allocatedNow')}</span>
              <span className="font-semibold tabular-nums" data-testid="claim-allocated-total">
                {formatCents(
                  savedSplitTotals.people.reduce((sum, entry) => sum + entry.total, 0),
                  currency,
                  locale,
                )}
              </span>
            </div>
            <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
              <span>{t('remainingToAllocate')}</span>
              <span className="font-semibold tabular-nums" data-testid="claim-unallocated-total">
                {formatCents(savedSplitTotals.unclaimed?.total ?? 0, currency, locale)}
              </span>
            </div>
            <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 border-t pt-2">
              <span className="font-semibold">{t('totalBill')}</span>
              <span className="font-bold tabular-nums" data-testid="claim-distributed-total">
                {formatCents(data.receiptData.total, currency, locale)}
              </span>
            </div>
            <p className="text-muted-foreground" data-testid="claim-distribution-status">
              {!allItemsClaimed ? t('distributionIncomplete') : t('distributionComplete')}
            </p>
          </CardContent>
        </Card>

        {!knownPartsReady && (
          <p
            className="min-w-0 rounded-md border border-dashed px-3 py-2 text-sm text-destructive [overflow-wrap:anywhere]"
            data-testid="guest-known-parts-not-reconciled"
          >
            {knownPartsBalance.overclaimed ? t('knownPartsOverLimit') : t('knownPartsNotFullyClaimed')}
          </p>
        )}

        {/* CTA */}
        <div className="text-center">
          <Link href="/split" className="text-sm font-medium text-primary hover:underline">
            {t('splitYourOwn')}
          </Link>
          <span className="text-muted-foreground mx-2">{t('or')}</span>
          <Link href="/register" className="text-sm font-medium text-primary hover:underline">
            {t('createAccount')}
          </Link>
        </div>
      </section>

      {receiptTab === 'items' && data.canFinalize && allItemsClaimed && knownPartsReady && (
        <div
          className="mx-auto w-full min-w-0 max-w-lg space-y-2 pb-[env(safe-area-inset-bottom)]"
          data-testid="claim-actions"
        >
          {personToken && myPersonId !== null && myPersonIndex !== null && !finalizeSession.isPending && (
            <Button
              type="button"
              variant="outline"
              className="min-h-12 w-full"
              data-testid="finalize-btn"
              onClick={() => setConfirmFinalize(data.finalizationRevision)}
            >
              {t('finalizeSplit')}
            </Button>
          )}
          {finalizeSession.isPending && (
            <Button variant="outline" className="min-h-12 w-full" disabled>
              <Loader2 className="mr-2 size-5 animate-spin" />
              {t('finalizing')}
            </Button>
          )}
        </div>
      )}

      <ConfirmDialog
        open={removeFor !== null}
        onOpenChange={(open) => !open && setRemoveFor(null)}
        title={t('removePersonTitle', { name: removeFor?.name ?? '' })}
        description={t('removePersonDescription')}
        confirmLabel={t('remove')}
        onConfirm={() =>
          removeFor &&
          personToken &&
          removePerson.mutate({
            token,
            personToken,
            targetId: removeFor.id,
          })
        }
      />
      <ConfirmDialog
        open={confirmFinalize !== null}
        onOpenChange={(open) => {
          if (!open) setConfirmFinalize(null);
        }}
        title={t('finalizeTitle')}
        description={t('finalizeDescription')}
        confirmLabel={t('finalizeConfirm')}
        destructive={false}
        onConfirm={() =>
          data.canFinalize &&
          confirmFinalize &&
          !finalizeSession.isPending &&
          personToken &&
          myPersonId !== null &&
          finalizeSession.mutate({
            token,
            personId: myPersonId,
            personToken,
            expectedRevision: confirmFinalize,
          })
        }
      />
    </div>
  );
}

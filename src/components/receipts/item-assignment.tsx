'use client';

import { GroupReceiptParticipantPicker } from '@/components/receipts/group-receipt-participant-picker';

import { GroupReceiptPaymentGroupsEditor } from './group-receipt-payment-groups';

import { useState, useEffect, useMemo } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { trpc } from '@/lib/trpc';
import { formatCents, centsToDecimal, parseToCents, isValidMoneyInput, MAX_MONEY_CENTS } from '@/lib/money';
import { parseReceiptQuantity } from '@/lib/receipt-quantity';
import { calculateSplitTotals } from '@/lib/split-calculator';
import {
  calculateManualReceiptAllocation,
  manualPortionProgress,
  type ManualReceiptAllocation,
} from '@/lib/manual-receipt-split';
import { manualPartsConfirmationSnapshot } from '@/lib/manual-parts-confirmation';
import { manualKnownPartsBalance } from '@/lib/manual-known-parts';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Separator } from '@/components/ui/separator';
import { guestVisualColorStyle } from '@/lib/guest-visual-color';
import { receiptParticipantChipClass, ReceiptPartsBadge } from './participant-chip';
import { chipLabels } from '@/lib/avatar';
import { Check, Users, Pencil, Trash2, Plus, Scissors, Bookmark, Crown, Banknote, ListChecks } from 'lucide-react';
import { toast } from 'sonner';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { localizedTrpcError } from '@/lib/localized-trpc-error';

type Member = { id: string; name: string | null };

type Assignments = Record<string, Set<string>>; // receiptItemId -> Set<userId>

export function ItemAssignment({
  groupId,
  receiptId,
  members,
  onComplete,
  onSaveForLater,
}: {
  groupId: string;
  receiptId: string;
  members: Member[];
  onComplete: () => void;
  onSaveForLater?: () => void;
}) {
  const locale = useLocale();
  const t = useTranslations('expenses.receipt');
  const tc = useTranslations('common');
  const tp = useTranslations('split.claim');
  const receiptData = trpc.receipts.getReceiptItems.useQuery(
    { receiptId },
    {
      // Guest claims already poll. Group member tips need the same live
      // visibility across devices; never overwrite unsaved local assignments.
      refetchInterval: (query) => (query.state.data?.receipt.isManual ? 3_000 : false),
      refetchOnMount: 'always',
    },
  );
  // Who tRPC acts as: the impersonated user while an admin impersonates, where
  // useSession() would still report the admin
  const profile = trpc.auth.getProfile.useQuery();
  const utils = trpc.useUtils();

  const [localAssignments, setAssignments] = useState<Assignments>({});
  const [claimsDirty, setClaimsDirty] = useState(false);
  const [savedAssignmentsRevision, setSavedAssignmentsRevision] = useState('');
  const [ownDraft, setOwnDraft] = useState<Record<string, { expectedParts: number; parts: number; selected: boolean }>>(
    {},
  );
  // A changed item, consumer or portion invalidates a previous confirmation.
  const [approvedPartsSnapshot, setApprovedPartsSnapshot] = useState<{
    parts: string;
    revision: string;
    payer: string;
    title: string;
  } | null>(null);
  const [localPartsByItem, setPartsByItem] = useState<Record<string, Record<string, number>>>({});
  const [totalPartsDrafts, setTotalPartsDrafts] = useState<Record<string, string>>({});
  const [title, setTitle] = useState('');
  const [initialTitle, setInitialTitle] = useState('');
  const [formFilled, setFormFilled] = useState(false);
  const [paidById, setPaidById] = useState('');
  // This field is tied to the authenticated member, never the selected payer.
  const [personalTipDraft, setPersonalTipDraft] = useState<string | null>(null);
  const [editingItem, setEditingItem] = useState<string | null>(null);
  const [openPartsEditors, setOpenPartsEditors] = useState<Set<string>>(() => new Set());
  const [editValues, setEditValues] = useState<{ name: string; quantity: string; totalPrice: string }>({
    name: '',
    quantity: '',
    totalPrice: '',
  });
  const [addingItem, setAddingItem] = useState(false);
  const [newItem, setNewItem] = useState({ name: '', quantity: '1', totalPrice: '' });
  const [splittingItem, setSplittingItem] = useState<string | null>(null);
  const [splitQuantity, setSplitQuantity] = useState('');
  const [removeItem, setRemoveItem] = useState<{ id: string; name: string } | null>(null);

  const createExpense = trpc.receipts.assignItemsAndCreateExpense.useMutation({
    onSuccess: onComplete,
    onError: () => {
      void utils.receipts.getReceiptItems.invalidate({ receiptId });
    },
  });
  const updateItem = trpc.receipts.updateItem.useMutation({
    onSuccess: () => {
      setEditingItem(null);
      setApprovedPartsSnapshot(null);
      utils.receipts.getReceiptItems.invalidate({ receiptId });
    },
    onError: (e) => toast.error(localizedTrpcError(e, tc('errors.generic'))),
  });
  const deleteItem = trpc.receipts.deleteItem.useMutation({
    onSuccess: () => {
      setApprovedPartsSnapshot(null);
      utils.receipts.getReceiptItems.invalidate({ receiptId });
    },
    onError: (e) => toast.error(localizedTrpcError(e, tc('errors.generic'))),
  });
  const addItem = trpc.receipts.addItem.useMutation({
    onSuccess: () => {
      setApprovedPartsSnapshot(null);
      setAddingItem(false);
      setNewItem({ name: '', quantity: '1', totalPrice: '' });
      utils.receipts.getReceiptItems.invalidate({ receiptId });
    },
    onError: (e) => toast.error(localizedTrpcError(e, tc('errors.generic'))),
  });
  const splitItem = trpc.receipts.splitItem.useMutation({
    onSuccess: () => {
      setApprovedPartsSnapshot(null);
      utils.receipts.getReceiptItems.invalidate({ receiptId });
    },
    onError: (e) => toast.error(localizedTrpcError(e, tc('errors.generic'))),
  });
  const saveForLater = trpc.receipts.saveForLater.useMutation({
    onSuccess: () => onSaveForLater?.(),
    onError: (e) => toast.error(localizedTrpcError(e, tc('errors.generic'))),
  });

  const saveOwnParts = trpc.receipts.saveOwnParts.useMutation({
    onSuccess: async () => {
      await utils.receipts.getReceiptItems.invalidate({ receiptId });
      setOwnDraft({});
      onSaveForLater?.();
    },
    onError: (e) => toast.error(localizedTrpcError(e, tc('errors.generic'))),
  });

  const setTotalParts = trpc.receipts.setManualItemTotalParts.useMutation({
    onError: (error) => toast.error(localizedTrpcError(error, tc('errors.generic'))),
  });

  const savePersonalTip = trpc.receipts.setPersonalTip.useMutation({
    onSuccess: async () => {
      await utils.receipts.getReceiptItems.invalidate({ receiptId });
      setPersonalTipDraft(null);
      toast.success(t('personalTipSaved'));
    },
    onError: (error) => toast.error(localizedTrpcError(error, tc('errors.generic'))),
  });

  // Wait for a successful fetch after mounting, not a cached pre-save
  // snapshot. Restore exactly once so polling never clobbers local edits.
  const hasFreshData = receiptData.isSuccess && receiptData.isFetchedAfterMount;

  /* eslint-disable react-hooks/set-state-in-effect -- init from async query data */
  useEffect(() => {
    const data = receiptData.data;
    if (formFilled || !hasFreshData || !data?.receipt.extractedData) return;
    const savedTitle = data.receipt.extractedData.merchantName ?? '';
    setTitle(savedTitle);
    setInitialTitle(savedTitle);
    setPaidById(data.receipt.paidById ?? '');
    const restored: Assignments = {};
    const restoredParts: Record<string, Record<string, number>> = {};
    for (const item of data.items) {
      if (item.assignments.length > 0) {
        restored[item.id] = new Set(item.assignments.map((a) => a.userId));
        restoredParts[item.id] = Object.fromEntries(item.assignments.map((a) => [a.userId, a.shareOfItem || 1]));
      }
    }
    setAssignments(restored);
    setPartsByItem(restoredParts);
    setSavedAssignmentsRevision(data.assignmentsRevision);
    setFormFilled(true);
  }, [receiptData.data, formFilled, hasFreshData]);
  /* eslint-enable react-hooks/set-state-in-effect */

  const { receipt, items } = receiptData.data ?? { receipt: null, items: [] };
  const extracted = receipt?.extractedData ?? null;
  // Until someone picks a payer or a saved one loads, default to the current user (when
  // they're in the group), as Add Expense does (#271, #265)
  const currentUserId = profile.data?.id;
  const isManualCreator = !!receipt?.isManual && !!currentUserId && receipt.creatorId === currentUserId;
  const isParticipant = !!receipt?.isManual && !!currentUserId && !isManualCreator;
  const serverAssignmentsRevision = receiptData.data?.assignmentsRevision;
  const creatorClaimsStale =
    isManualCreator && !!serverAssignmentsRevision && savedAssignmentsRevision !== serverAssignmentsRevision;

  function restoreSavedClaims() {
    const data = receiptData.data;
    if (!data) return;
    setAssignments(
      Object.fromEntries(data.items.map((item) => [item.id, new Set(item.assignments.map((a) => a.userId))])),
    );
    setPartsByItem(
      Object.fromEntries(
        data.items.map((item) => [item.id, Object.fromEntries(item.assignments.map((a) => [a.userId, a.shareOfItem]))]),
      ),
    );
    setSavedAssignmentsRevision(data.assignmentsRevision);
    setClaimsDirty(false);
    setApprovedPartsSnapshot(null);
  }
  /* eslint-disable react-hooks/set-state-in-effect -- sync persisted claims only when no unsaved creator claims exist */
  useEffect(() => {
    const data = receiptData.data;
    if (
      !formFilled ||
      !isManualCreator ||
      claimsDirty ||
      !data ||
      savedAssignmentsRevision === data.assignmentsRevision
    )
      return;
    setAssignments(
      Object.fromEntries(data.items.map((item) => [item.id, new Set(item.assignments.map((a) => a.userId))])),
    );
    setPartsByItem(
      Object.fromEntries(
        data.items.map((item) => [item.id, Object.fromEntries(item.assignments.map((a) => [a.userId, a.shareOfItem]))]),
      ),
    );
    setSavedAssignmentsRevision(data.assignmentsRevision);
    setApprovedPartsSnapshot(null);
  }, [formFilled, isManualCreator, claimsDirty, receiptData.data, savedAssignmentsRevision]);
  /* eslint-enable react-hooks/set-state-in-effect */

  const participantClaims = useMemo(() => {
    const selected: Assignments = {};
    const counts: Record<string, Record<string, number>> = {};
    for (const item of items) {
      selected[item.id] = new Set(item.assignments.map((a) => a.userId));
      counts[item.id] = Object.fromEntries(item.assignments.map((a) => [a.userId, a.shareOfItem]));
      const draft = ownDraft[item.id];
      if (currentUserId && draft) {
        if (draft.selected) {
          selected[item.id]!.add(currentUserId);
          counts[item.id]![currentUserId] = draft.parts;
        } else {
          selected[item.id]!.delete(currentUserId);
          delete counts[item.id]![currentUserId];
        }
      }
    }
    return { selected, counts };
  }, [items, ownDraft, currentUserId]);
  const assignments = isParticipant ? participantClaims.selected : localAssignments;
  const partsByItem = isParticipant ? participantClaims.counts : localPartsByItem;

  function changeOwnPart(itemId: string, selected: boolean, parts: number) {
    if (!currentUserId || !isParticipant) return;
    const saved =
      items.find((item) => item.id === itemId)?.assignments.find((a) => a.userId === currentUserId)?.shareOfItem ?? 0;
    setOwnDraft((previous) => ({
      ...previous,
      [itemId]: { expectedParts: previous[itemId]?.expectedParts ?? saved, selected, parts },
    }));
  }

  const defaultPaidById = currentUserId && members.some((m) => m.id === currentUserId) ? currentUserId : '';
  const effectivePaidById = isParticipant ? (receipt?.paidById ?? '') : paidById || defaultPaidById;
  const ownTipCents = currentUserId ? (extracted?.personalTips?.[currentUserId] ?? 0) : 0;
  const personalTipValue = personalTipDraft ?? centsToDecimal(ownTipCents);
  const parsedPersonalTip = parseToCents(personalTipValue);
  const personalTipIsValid =
    isValidMoneyInput(personalTipValue) &&
    !/[.,]\d{3,}/.test(personalTipValue) &&
    parsedPersonalTip >= 0 &&
    parsedPersonalTip <= MAX_MONEY_CENTS;
  const canEditOwnTip =
    receipt?.isManual === true && !!currentUserId && members.some((member) => member.id === currentUserId);
  function submitPersonalTip() {
    if (!canEditOwnTip || !personalTipIsValid || parsedPersonalTip === ownTipCents || savePersonalTip.isPending) return;
    savePersonalTip.mutate({ groupId, receiptId, tipCents: parsedPersonalTip });
  }

  const canSetTotalParts = receipt?.isManual === true && !!currentUserId && receipt.creatorId === currentUserId;
  async function persistTotalParts(itemId: string, totalParts: number | null) {
    if (!canSetTotalParts || setTotalParts.isPending) return;
    try {
      await setTotalParts.mutateAsync({ groupId, receiptId, itemId, totalParts });
      setApprovedPartsSnapshot(null);
      await utils.receipts.getReceiptItems.invalidate({ receiptId });
      setTotalPartsDrafts((drafts) => {
        const next = { ...drafts };
        delete next[itemId];
        return next;
      });
      toast.success(t('totalPartsSaved'));
    } catch {
      // The mutation's onError displays the localized error. Keep the draft.
    }
  }

  // Note (Finding #29): toggleAssignment and assignAllToEveryone are intentionally
  // duplicated from split/page.tsx. This component uses Record<string, Set<string>>
  // (id-based) while split/page uses Record<number, Set<number>> (index-based).
  // The different key types make a shared abstraction more complex than the duplication.
  function setItemPart(itemId: string, userId: string, parts: number) {
    if (isParticipant) {
      if (userId === currentUserId) changeOwnPart(itemId, parts !== 0, parts);
      return;
    }
    if (!isManualCreator && userId !== currentUserId) return;
    setClaimsDirty(true);
    setApprovedPartsSnapshot(null);
    setPartsByItem((prev) => ({
      ...prev,
      [itemId]: { ...prev[itemId], [userId]: parts },
    }));
    setAssignments((prev) => {
      const current = new Set(prev[itemId] ?? []);
      if (parts === 0) current.delete(userId);
      else current.add(userId);
      return { ...prev, [itemId]: current };
    });
  }

  function toggleAssignment(itemId: string, userId: string) {
    const current = assignments[itemId]?.has(userId) ? (partsByItem[itemId]?.[userId] ?? 1) : 0;
    // Like a standalone receipt, multiple parts are edited explicitly, not erased by a tap.
    if (current > 1) return;
    setItemPart(itemId, userId, current === 0 ? 1 : 0);
  }

  function togglePartsEditor(itemId: string) {
    setOpenPartsEditors((previous) => {
      const next = new Set(previous);
      if (next.has(itemId)) next.delete(itemId);
      else next.add(itemId);
      return next;
    });
  }

  function assignAllToEveryone() {
    if (!isManualCreator) return;
    setClaimsDirty(true);
    setApprovedPartsSnapshot(null);
    const next: Assignments = {};
    for (const item of items) {
      next[item.id] = new Set(members.map((m) => m.id));
    }
    setAssignments(next);
    setPartsByItem({});
  }

  function startEditing(item: { id: string; name: string; quantity: number; totalPrice: number }) {
    setEditingItem(item.id);
    setEditValues({
      name: item.name,
      quantity: String(item.quantity),
      totalPrice: centsToDecimal(item.totalPrice),
    });
  }

  function saveEdit(itemId: string) {
    const trimmedName = editValues.name.trim();
    if (!trimmedName) {
      toast.error(t('validationNameRequired'));
      return;
    }
    const totalPrice = parseToCents(editValues.totalPrice);
    if (totalPrice <= 0) {
      toast.error(t('validationPricePositive'));
      return;
    }
    const quantity = parseReceiptQuantity(editValues.quantity);
    if (quantity === null) {
      toast.error(t('validationQtyPositive'));
      return;
    }
    updateItem.mutate({
      itemId,
      name: trimmedName,
      quantity,
      totalPrice,
      unitPrice: Math.round(totalPrice / quantity),
    });
  }

  function handleAddItem() {
    const totalPrice = parseToCents(newItem.totalPrice);
    const quantity = parseReceiptQuantity(newItem.quantity);
    if (quantity === null) {
      toast.error(t('validationQtyPositive'));
      return;
    }
    if (!newItem.name.trim() || totalPrice <= 0) return;
    addItem.mutate({
      receiptId,
      name: newItem.name.trim(),
      quantity,
      unitPrice: Math.round(totalPrice / quantity),
      totalPrice,
    });
  }

  // Calculate per-person totals using shared calculateSplitTotals (Finding #30).
  // Memoized to avoid recomputation on every render (Finding #36).
  const perPersonAllocation = useMemo<ManualReceiptAllocation>(() => {
    if (receipt?.isManual && receipt.creatorId) {
      const chosen = Object.entries(assignments)
        .filter(([receiptItemId, userIds]) => userIds.size > 0 && items.some((item) => item.id === receiptItemId))
        .map(([receiptItemId, userIds]) => ({
          receiptItemId,
          people: [...userIds].map((userId) => ({
            userId,
            parts: partsByItem[receiptItemId]?.[userId] ?? 1,
          })),
        }));
      chosen.sort(
        (a, b) =>
          items.findIndex((item) => item.id === a.receiptItemId) -
          items.findIndex((item) => item.id === b.receiptItemId),
      );
      if (chosen.some((a) => a.people.some((p) => !Number.isSafeInteger(p.parts) || p.parts < 1 || p.parts > 10000))) {
        return { totals: new Map<string, number>(), organizerCorrectionCents: 0 };
      }
      return calculateManualReceiptAllocation({
        items: items.filter((item) => chosen.some((a) => a.receiptItemId === item.id)),
        assignments: chosen,
        creatorId: receipt.creatorId,
        includeItemShares: true,
      });
    }
    // Build member-id -> index mapping for calculateSplitTotals
    const memberIdToIndex = new Map<string, number>();
    members.forEach((m, i) => memberIdToIndex.set(m.id, i));

    const assignmentList = Object.entries(assignments)
      .filter(([, userIds]) => userIds.size > 0)
      .map(([receiptItemId, userIds]) => {
        const itemIdx = items.findIndex((it) => it.id === receiptItemId);
        return {
          itemIndex: itemIdx,
          personIndices: Array.from(userIds)
            .map((uid) => memberIdToIndex.get(uid))
            .filter((idx): idx is number => idx !== undefined),
        };
      })
      .filter((a) => a.itemIndex >= 0 && a.personIndices.length > 0);

    const results = calculateSplitTotals({
      items,
      assignments: assignmentList,
      tax: 0,
      tip: 0,
      peopleCount: members.length,
    });

    // Map back from person indices to member IDs
    const totals = new Map<string, number>();
    for (const r of results) {
      const member = members[r.personIndex];
      if (member) totals.set(member.id, r.total);
    }
    return { totals, organizerCorrectionCents: 0 };
  }, [items, assignments, partsByItem, receipt, members]);
  const perPersonTotals = perPersonAllocation.totals;
  const assignedItemCount = items.filter((item) => (assignments[item.id]?.size ?? 0) > 0).length;
  const partsAreValid = Object.entries(assignments).every(([itemId, users]) =>
    [...users].every((userId) => {
      const parts = partsByItem[itemId]?.[userId] ?? 1;
      return Number.isSafeInteger(parts) && parts >= 1 && parts <= 10000;
    }),
  );
  const allAssigned = items.length > 0 && assignedItemCount === items.length && (!receipt?.isManual || partsAreValid);
  const knownParts = useMemo(() => {
    try {
      return manualKnownPartsBalance({
        itemIds: items.map((item) => item.id),
        declaredTotalPartsByItem: extracted?.declaredTotalPartsByItem,
        assignments: Object.entries(assignments).map(([receiptItemId, users]) => ({
          receiptItemId,
          parts: [...users].map((userId) => partsByItem[receiptItemId]?.[userId] ?? 1),
        })),
      });
    } catch {
      return { progressByItem: {}, overclaimed: true, hasRemaining: true };
    }
  }, [items, extracted, assignments, partsByItem]);
  const canConfirmParts = allAssigned && !knownParts.overclaimed && !knownParts.hasRemaining;
  const currentPartsSnapshot = useMemo(
    () =>
      manualPartsConfirmationSnapshot({
        items,
        declaredTotalPartsByItem: extracted?.declaredTotalPartsByItem,
        assignments: Object.entries(assignments)
          .filter(([receiptItemId, userIds]) => userIds.size > 0 && items.some((item) => item.id === receiptItemId))
          .map(([receiptItemId, userIds]) => ({
            receiptItemId,
            people: [...userIds].map((userId) => ({ userId, parts: partsByItem[receiptItemId]?.[userId] ?? 1 })),
          })),
      }),
    [items, extracted, assignments, partsByItem],
  );

  const finalizationRevision = receiptData.data?.finalizationRevision;

  // First names, or whole names where two people share one (#277)
  const memberLabels = useMemo(() => {
    const labels = chipLabels(members.map((m) => m.name));
    return new Map(members.map((m, i) => [m.id, labels[i]]));
  }, [members]);

  if (receiptData.isLoading || (!formFilled && !receiptData.isError && !!receiptData.data?.receipt.extractedData)) {
    return <p className="text-muted-foreground">{t('loadingItems')}</p>;
  }
  if (!receiptData.data || (!formFilled && receiptData.isError)) {
    return <p className="text-destructive">{t('noReceiptData')}</p>;
  }
  if (!extracted) {
    return <p className="text-destructive">{t('noExtractedData')}</p>;
  }

  if (
    currentUserId &&
    !isManualCreator &&
    extracted.participantIds !== undefined &&
    !extracted.participantIds.includes(currentUserId) &&
    receipt?.paidById !== currentUserId &&
    !extracted.paymentGroups?.some((g) => g.memberIds.includes(currentUserId)) &&
    !items.some((item) => item.assignments.some((a) => a.userId === currentUserId))
  ) {
    return <p className="text-muted-foreground">Вы пока не участвуете в этом чеке. Обратитесь к создателю чека.</p>;
  }

  // After early returns, these are guaranteed non-null
  const safeReceipt = receipt!;
  const safeExtracted = extracted;
  const subtotal = safeReceipt.isManual
    ? items.reduce((sum, item) => sum + item.totalPrice, 0)
    : safeExtracted.subtotal;

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!effectivePaidById || !allAssigned || createExpense.isPending) return;
    if (receipt?.isManual) {
      if (!isManualCreator || creatorClaimsStale || !canConfirmParts || !finalizationRevision) return;
      setApprovedPartsSnapshot({
        parts: currentPartsSnapshot,
        revision: finalizationRevision,
        payer: effectivePaidById,
        title,
      });
      return;
    }
    finishExpense();
  }

  function finishExpense(approval?: NonNullable<typeof approvedPartsSnapshot>) {
    if (createExpense.isPending || !effectivePaidById || !allAssigned) return;
    if (
      receipt?.isManual &&
      (!approval ||
        !isManualCreator ||
        creatorClaimsStale ||
        !canConfirmParts ||
        approval.parts !== currentPartsSnapshot ||
        approval.revision !== finalizationRevision ||
        approval.payer !== effectivePaidById ||
        approval.title !== title)
    ) {
      toast.error(tc('errors.generic'));
      void utils.receipts.getReceiptItems.invalidate({ receiptId });
      return;
    }

    createExpense.mutate({
      groupId,
      receiptId,
      title,
      paidById: effectivePaidById,
      ...(approval ? { confirmedPartsSnapshot: approval.parts, expectedRevision: approval.revision } : {}),
      assignments: Object.entries(assignments)
        .filter(([itemId, userIds]) => userIds.size > 0 && items.some((item) => item.id === itemId))
        .map(([receiptItemId, userIds]) => ({
          receiptItemId,
          userIds: Array.from(userIds),
          ...(receipt?.isManual
            ? {
                parts: Array.from(userIds).map((userId) => partsByItem[receiptItemId]?.[userId] ?? 1),
              }
            : {}),
        })),
    });
  }

  function handleSaveForLater() {
    if (isParticipant) {
      const changes = Object.entries(ownDraft)
        .map(([itemId, draft]) => ({
          itemId,
          expectedParts: draft.expectedParts,
          parts: draft.selected ? draft.parts : 0,
        }))
        .filter((change) => change.expectedParts !== change.parts);
      if (changes.length) saveOwnParts.mutate({ groupId, receiptId, changes });
      else onSaveForLater?.();
      return;
    }
    if (!isManualCreator || creatorClaimsStale) return;
    saveForLater.mutate({
      groupId,
      receiptId,
      paidById: effectivePaidById || null,
      expectedAssignmentsRevision: savedAssignmentsRevision,
      ...(isManualCreator && title !== initialTitle ? { title, expectedDraftTitle: initialTitle } : {}),
      assignments: Object.entries(assignments)
        .filter(([itemId, userIds]) => userIds.size > 0 && items.some((item) => item.id === itemId))
        .map(([receiptItemId, userIds]) => ({
          receiptItemId,
          userIds: Array.from(userIds),
          ...(receipt?.isManual
            ? {
                parts: Array.from(userIds).map((userId) => partsByItem[receiptItemId]?.[userId] ?? 1),
              }
            : {}),
        })),
    });
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-4 pb-28" data-testid="item-assignment-form">
      {/* Receipt summary */}
      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-base">{t('receiptSummary')}</CardTitle>
        </CardHeader>
        <CardContent className="space-y-1 text-sm">
          {safeExtracted.merchantName && (
            <div className="flex justify-between">
              <span className="text-muted-foreground">{t('merchant')}</span>
              <span>{safeExtracted.merchantName}</span>
            </div>
          )}
          <div className="flex justify-between">
            <span className="text-muted-foreground">{t('subtotal')}</span>
            <span>{formatCents(subtotal, safeExtracted.currency, locale)}</span>
          </div>
          <Separator />
          <div className="flex justify-between font-semibold">
            <span>{t('total')}</span>
            <span>{formatCents(subtotal, safeExtracted.currency, locale)}</span>
          </div>
        </CardContent>
      </Card>

      {isManualCreator && (
        <GroupReceiptParticipantPicker
          groupId={groupId}
          receiptId={receiptId}
          members={members}
          participantIds={safeExtracted.participantIds ?? []}
          creatorId={safeReceipt.creatorId}
          implicitIds={[
            ...new Set([
              ...items.flatMap((item) => item.assignments.map((a) => a.userId)),
              ...(safeExtracted.paymentGroups ?? []).flatMap((g) => g.memberIds),
              ...(safeReceipt.paidById ? [safeReceipt.paidById] : []),
            ]),
          ]}
        />
      )}

      {/* Tips are owned by the signed-in member, not by the chosen payer or
          any other person whose items this device might assign. No debt changes yet. */}
      {canEditOwnTip && (
        <Card data-testid="group-personal-tip-card">
          <CardHeader className="pb-2">
            <CardTitle className="text-base">{t('personalTipTitle')}</CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            <p className="text-sm text-muted-foreground">{t('personalTipDescription')}</p>
            <div className="flex flex-wrap items-end gap-3">
              <div className="min-w-0 flex-1 space-y-1">
                <Label htmlFor="group-personal-tip">{t('personalTipAmount')}</Label>
                <Input
                  id="group-personal-tip"
                  type="text"
                  inputMode="decimal"
                  className="h-11 min-w-0 text-base"
                  value={personalTipValue}
                  onChange={(event) => setPersonalTipDraft(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') {
                      event.preventDefault();
                      submitPersonalTip();
                    }
                  }}
                  aria-invalid={!personalTipIsValid}
                  data-testid="group-personal-tip-input"
                />
              </div>
              <Button
                type="button"
                className="min-h-11"
                onClick={submitPersonalTip}
                disabled={!personalTipIsValid || parsedPersonalTip === ownTipCents || savePersonalTip.isPending}
                data-testid="group-personal-tip-save"
              >
                {savePersonalTip.isPending ? t('personalTipSaving') : t('personalTipSave')}
              </Button>
            </div>
            {!personalTipIsValid && (
              <p className="text-sm text-destructive" role="alert">
                {t('personalTipInvalid')}
              </p>
            )}
            <p className="text-xs text-muted-foreground">{t('personalTipPendingTotals')}</p>
            <div className="space-y-2 border-t pt-3" data-testid="group-personal-tip-list">
              <p className="text-sm font-medium">{t('personalTipMembersTitle')}</p>
              {members.map((member) => (
                <div
                  key={member.id}
                  className="flex min-w-0 items-center justify-between gap-2 text-sm"
                  data-testid={'group-personal-tip-member-' + member.id}
                >
                  <span className="min-w-0 truncate">{member.name ?? t('unnamed')}</span>
                  <span className="shrink-0 tabular-nums">
                    {formatCents(extracted?.personalTips?.[member.id] ?? 0, 'RUB', locale)}
                  </span>
                </div>
              ))}
              <p className="text-xs text-muted-foreground">{t('personalTipMembersLive')}</p>
            </div>
          </CardContent>
        </Card>
      )}

      {/* Expense details */}
      <Card>
        <CardContent className="space-y-3 pt-4">
          <div className="space-y-2">
            <Label htmlFor="title">{t('expenseTitle')}</Label>
            <Input
              id="title"
              maxLength={200}
              readOnly={!isManualCreator}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder={t('expenseTitlePlaceholder')}
              required
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="paidBy">{t('paidBy')}</Label>
            <select
              id="paidBy"
              value={effectivePaidById}
              onChange={(e) => setPaidById(e.target.value)}
              disabled={!isManualCreator}
              required
              className="flex h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-sm shadow-sm"
              data-testid="paid-by-select"
            >
              <option value="">{t('selectMember')}</option>
              {members.map((m) => (
                <option
                  key={m.id}
                  value={m.id}
                  disabled={safeExtracted.paymentGroups?.some((g) => g.memberIds.includes(m.id))}
                >
                  {m.name ?? t('unnamed')}
                </option>
              ))}
            </select>
          </div>
        </CardContent>
      </Card>

      <GroupReceiptPaymentGroupsEditor
        groupId={groupId}
        receiptId={receiptId}
        payerId={effectivePaidById}
        members={members}
        groups={safeExtracted.paymentGroups ?? []}
        editable={isManualCreator}
      />

      {/* Quick actions */}
      {isManualCreator && (
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="min-h-11 whitespace-normal"
            onClick={assignAllToEveryone}
            data-testid="split-all-btn"
          >
            <Users className="mr-2 h-4 w-4" />
            {t('splitAllEqually')}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="min-h-11 whitespace-normal"
            onClick={() => setAddingItem(true)}
            data-testid="add-item-btn"
          >
            <Plus className="mr-2 h-4 w-4" />
            {t('addItem')}
          </Button>
        </div>
      )}

      {/* Add new item form */}
      {isManualCreator && addingItem && (
        <Card className="border-primary/50" data-testid="add-item-form">
          <CardContent className="py-3">
            <div
              className="space-y-2"
              onKeyDown={(e) => {
                if (e.key === 'Enter' && (e.target as HTMLElement).tagName === 'INPUT' && !addItem.isPending) {
                  e.preventDefault();
                  handleAddItem();
                }
              }}
            >
              <div className="grid min-w-0 grid-cols-2 gap-2 sm:grid-cols-[minmax(0,1fr)_4rem_6rem]">
                <Input
                  placeholder={t('itemNamePlaceholder')}
                  value={newItem.name}
                  onChange={(e) => setNewItem((p) => ({ ...p, name: e.target.value }))}
                  className="col-span-2 h-11 min-w-0 sm:col-span-1"
                />
                <Input
                  type="number"
                  placeholder={t('qtyPlaceholder')}
                  value={newItem.quantity}
                  onChange={(e) => setNewItem((p) => ({ ...p, quantity: e.target.value }))}
                  inputMode="numeric"
                  className="h-11 min-w-0"
                  min="1"
                />
                <Input
                  type="text"
                  inputMode="decimal"
                  placeholder={t('pricePlaceholder')}
                  value={newItem.totalPrice}
                  onChange={(e) => setNewItem((p) => ({ ...p, totalPrice: e.target.value }))}
                  className="h-11 min-w-0"
                />
              </div>
              <div className="flex gap-2">
                <Button
                  type="button"
                  size="sm"
                  disabled={addItem.isPending}
                  className="min-h-11"
                  onClick={handleAddItem}
                >
                  {addItem.isPending ? t('adding') : t('add')}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="min-h-11"
                  onClick={() => setAddingItem(false)}
                >
                  {t('cancel')}
                </Button>
              </div>
            </div>
          </CardContent>
        </Card>
      )}

      {/* Item assignment */}
      <div className="space-y-2">
        <Label>{t('assignItems', { assigned: assignedItemCount, total: items.length })}</Label>
        {items.map((item) => {
          const assigned = assignments[item.id] ?? new Set();
          const partsOpen = openPartsEditors.has(item.id);
          const isEditing = editingItem === item.id;
          const consumedParts = [...assigned].map((userId) => partsByItem[item.id]?.[userId] ?? 1);
          const validConsumedParts = consumedParts.every(
            (parts) => Number.isSafeInteger(parts) && parts >= 1 && parts <= 10000,
          );
          const savedTotalParts = extracted.declaredTotalPartsByItem?.[item.id] ?? null;
          const enteredTotalParts =
            totalPartsDrafts[item.id] ?? (savedTotalParts === null ? '' : String(savedTotalParts));
          const parsedTotalParts = /^\d+$/.test(enteredTotalParts) ? Number(enteredTotalParts) : NaN;
          const consumedCount = validConsumedParts
            ? manualPortionProgress(consumedParts, savedTotalParts).countedParts
            : null;
          const totalPartsValid =
            Number.isSafeInteger(parsedTotalParts) &&
            parsedTotalParts >= 1 &&
            parsedTotalParts <= 10000 &&
            consumedCount !== null &&
            parsedTotalParts >= consumedCount;
          const remainingParts =
            consumedCount === null || savedTotalParts === null ? null : savedTotalParts - consumedCount;

          return (
            <Card
              key={item.id}
              className={assigned.size === 0 ? 'border-amber-300' : ''}
              data-testid={`item-card-${item.id}`}
            >
              <CardContent className="py-3">
                {isEditing ? (
                  <div className="mb-2 space-y-2">
                    <div className="grid min-w-0 grid-cols-2 gap-2 sm:grid-cols-[minmax(0,1fr)_4rem_6rem]">
                      <Input
                        value={editValues.name}
                        onChange={(e) => setEditValues((p) => ({ ...p, name: e.target.value }))}
                        className="col-span-2 h-11 min-w-0 sm:col-span-1"
                        placeholder={t('itemNamePlaceholder')}
                      />
                      <Input
                        type="number"
                        value={editValues.quantity}
                        onChange={(e) => setEditValues((p) => ({ ...p, quantity: e.target.value }))}
                        inputMode="numeric"
                        className="h-11 min-w-0"
                        placeholder={t('qtyPlaceholder')}
                        min="1"
                      />
                      <Input
                        type="text"
                        inputMode="decimal"
                        value={editValues.totalPrice}
                        onChange={(e) => setEditValues((p) => ({ ...p, totalPrice: e.target.value }))}
                        className="h-11 min-w-0"
                        placeholder={t('pricePlaceholder')}
                      />
                    </div>
                    <div className="flex gap-1">
                      <Button
                        type="button"
                        size="sm"
                        className="min-h-11"
                        onClick={() => saveEdit(item.id)}
                        data-testid={'item-edit-save-' + item.id}
                        disabled={updateItem.isPending}
                      >
                        {t('save')}
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="min-h-11"
                        onClick={() => setEditingItem(null)}
                      >
                        {t('cancel')}
                      </Button>
                    </div>
                  </div>
                ) : (
                  <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                    <div className="flex min-w-0 flex-wrap items-center gap-1">
                      <span className="min-w-0 break-words font-medium">{item.name}</span>
                      {item.quantity > 1 && <span className="text-xs text-muted-foreground">x{item.quantity}</span>}
                      {isManualCreator && (
                        <>
                          <button
                            type="button"
                            onClick={() => startEditing(item)}
                            className="flex size-11 shrink-0 items-center justify-center rounded-lg text-muted-foreground hover:bg-muted hover:text-foreground"
                            aria-label={t('editItem', { name: item.name })}
                            title={t('editItem', { name: item.name })}
                          >
                            <Pencil className="h-3 w-3" />
                          </button>
                          <button
                            type="button"
                            onClick={() => setRemoveItem({ id: item.id, name: item.name })}
                            className="flex size-11 shrink-0 items-center justify-center rounded-lg text-muted-foreground hover:bg-muted hover:text-destructive"
                            aria-label={t('removeItem', { name: item.name })}
                            title={t('removeItem', { name: item.name })}
                          >
                            <Trash2 className="h-3 w-3" />
                          </button>
                          {item.quantity > 1 && (
                            <button
                              type="button"
                              onClick={() => {
                                setSplittingItem(item.id);
                                setSplitQuantity('1');
                              }}
                              className="flex size-11 shrink-0 items-center justify-center rounded-lg text-muted-foreground hover:bg-muted hover:text-foreground"
                              title={t('split')}
                              aria-label={t('splitAriaLabel', { name: item.name })}
                              data-testid={`split-btn-${item.id}`}
                            >
                              <Scissors className="h-3 w-3" />
                            </button>
                          )}
                        </>
                      )}
                      {receipt?.isManual && (isManualCreator || isParticipant) && (
                        <button
                          type="button"
                          className="flex size-11 shrink-0 items-center justify-center rounded-lg text-muted-foreground hover:text-foreground"
                          aria-label={tp('partsForPeople')}
                          aria-expanded={partsOpen}
                          aria-controls={`group-parts-editor-${item.id}`}
                          data-testid={`group-parts-open-${item.id}`}
                          onClick={() => togglePartsEditor(item.id)}
                        >
                          <ListChecks className="size-4" aria-hidden="true" />
                        </button>
                      )}
                    </div>
                    <span className="font-semibold">
                      {formatCents(item.totalPrice, safeExtracted.currency, locale)}
                    </span>
                  </div>
                )}
                {!isEditing &&
                  splittingItem === item.id &&
                  (() => {
                    const parsed = Number(splitQuantity);
                    const validQty = Number.isSafeInteger(parsed) && parsed >= 1 && parsed < item.quantity;
                    return (
                      <div className="mb-2 flex flex-wrap items-center gap-2" data-testid="split-form">
                        <span className="text-xs text-muted-foreground">{t('splitOff')}</span>
                        <Input
                          type="number"
                          min={1}
                          max={item.quantity - 1}
                          value={splitQuantity}
                          onChange={(e) => setSplitQuantity(e.target.value)}
                          inputMode="numeric"
                          className="h-11 w-20 text-base"
                          data-testid="split-qty-input"
                        />
                        <span className="text-xs text-muted-foreground">
                          {t('splitOfTotal', { total: item.quantity })}
                        </span>
                        <Button
                          type="button"
                          size="sm"
                          className="min-h-11"
                          disabled={splitItem.isPending || !validQty}
                          data-testid="split-submit"
                          onClick={() => {
                            if (!validQty) return;
                            splitItem.mutate({ itemId: item.id, splitQuantity: parsed });
                            setSplittingItem(null);
                          }}
                        >
                          {t('split')}
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="min-h-11"
                          onClick={() => setSplittingItem(null)}
                        >
                          {t('cancel')}
                        </Button>
                      </div>
                    );
                  })()}
                <div className="flex flex-wrap gap-1.5">
                  {members.map((m) => {
                    const isAssigned = assigned.has(m.id);
                    const parts = isAssigned ? (partsByItem[item.id]?.[m.id] ?? 1) : 0;
                    const share = perPersonAllocation.itemShares?.get(item.id)?.get(m.id);
                    return (
                      <div
                        key={m.id}
                        className="flex min-w-0 max-w-full flex-col items-center gap-1"
                        data-testid="group-draft-allocation"
                      >
                        <button
                          type="button"
                          onClick={() => toggleAssignment(item.id, m.id)}
                          disabled={(!isManualCreator && m.id !== currentUserId) || parts > 1}
                          aria-pressed={isAssigned}
                          data-testid={`member-toggle-${m.id}`}
                          style={guestVisualColorStyle({ id: m.id })}
                          className={`${receiptParticipantChipClass} focus-visible:outline-2 focus-visible:outline-offset-2 ${isAssigned ? 'ring-2 ring-current ring-offset-1' : ''}`}
                        >
                          <span
                            data-testid="chip-label"
                            className="min-w-0 text-left [overflow-wrap:anywhere]"
                            title={m.name ?? undefined}
                          >
                            {memberLabels.get(m.id) ?? '?'}
                          </span>
                          {m.id === safeReceipt.creatorId && (
                            <Crown className="size-4 shrink-0" role="img" aria-label={t('authorRole')} />
                          )}
                          {m.id === effectivePaidById && (
                            <Banknote className="size-4 shrink-0" role="img" aria-label={t('payerRole')} />
                          )}
                          {isAssigned && (
                            <>
                              <ReceiptPartsBadge parts={parts} testId="group-draft-allocation-parts" />
                              <Check
                                className="size-4 shrink-0"
                                aria-hidden="true"
                                data-testid="group-draft-selected"
                              />
                            </>
                          )}
                        </button>
                        {isAssigned && share !== undefined && (
                          <span
                            className="min-w-0 max-w-full text-center text-xs tabular-nums [overflow-wrap:anywhere]"
                            data-testid="group-draft-allocation-amount"
                          >
                            {formatCents(share, safeExtracted.currency, locale)}
                          </span>
                        )}
                      </div>
                    );
                  })}
                </div>
                {receipt?.isManual && (partsOpen || savedTotalParts !== null || !validConsumedParts) && (
                  <div
                    data-testid={
                      (canSetTotalParts ? 'item-total-parts-progress-' : 'item-consumed-parts-progress-') + item.id
                    }
                    className="space-y-1 text-xs"
                  >
                    <p>
                      {consumedCount === null
                        ? t('totalPartsInvalidConsumed')
                        : t('totalPartsCounted', { count: consumedCount })}
                    </p>
                    <p
                      className={
                        remainingParts !== null && remainingParts < 0 ? 'text-destructive' : 'text-muted-foreground'
                      }
                    >
                      {remainingParts === null
                        ? t('totalPartsUnknown')
                        : remainingParts < 0
                          ? t('totalPartsOverclaimed', { count: -remainingParts })
                          : t('totalPartsRemaining', { count: remainingParts })}
                    </p>
                  </div>
                )}
                {receipt?.isManual && partsOpen && (
                  <div
                    id={`group-parts-editor-${item.id}`}
                    className="mt-3 min-w-0 space-y-3 rounded-lg border p-3"
                    data-testid={`portions-for-${item.id}`}
                  >
                    <p className="text-sm font-semibold">{tp('partsForPeople')}</p>
                    <div className="space-y-2">
                      {members.map((m) => (
                        <div key={m.id} className="flex min-w-0 items-center gap-2">
                          <Label
                            htmlFor={'parts-' + item.id + '-' + m.id}
                            className="min-w-0 flex-1 text-sm [overflow-wrap:anywhere]"
                          >
                            {t('partsFor', { name: m.name ?? t('unnamed') })}
                          </Label>
                          <Input
                            id={'parts-' + item.id + '-' + m.id}
                            data-testid={'item-parts-' + item.id + '-' + m.id}
                            type="number"
                            inputMode="numeric"
                            min={0}
                            max={10000}
                            step={1}
                            className="h-11 w-24 min-w-0 shrink-0 text-base"
                            value={assigned.has(m.id) ? (partsByItem[item.id]?.[m.id] ?? 1) : 0}
                            disabled={!isManualCreator && m.id !== currentUserId}
                            onChange={(e) => setItemPart(item.id, m.id, Number(e.target.value))}
                          />
                        </div>
                      ))}
                    </div>
                    {canSetTotalParts && (
                      <div className="min-w-0 space-y-2 border-t pt-3" data-testid={'item-total-parts-' + item.id}>
                        <Label htmlFor={'total-parts-' + item.id} className="text-sm">
                          {t('totalPartsLabel')}
                        </Label>
                        <p className="text-xs text-muted-foreground">{t('totalPartsHint')}</p>
                        <div className="flex min-w-0 flex-wrap items-center gap-2">
                          <Input
                            id={'total-parts-' + item.id}
                            data-testid={'item-total-parts-input-' + item.id}
                            type="number"
                            inputMode="numeric"
                            min={1}
                            max={10000}
                            step={1}
                            value={enteredTotalParts}
                            onChange={(event) =>
                              setTotalPartsDrafts((drafts) => ({ ...drafts, [item.id]: event.target.value }))
                            }
                            disabled={setTotalParts.isPending}
                            className="h-11 w-24 min-w-0 text-base"
                            placeholder={t('totalPartsOptional')}
                          />
                          <Button
                            type="button"
                            size="sm"
                            className="min-h-11 min-w-11"
                            data-testid={'item-total-parts-save-' + item.id}
                            disabled={
                              setTotalParts.isPending || !totalPartsValid || parsedTotalParts === savedTotalParts
                            }
                            onClick={() => persistTotalParts(item.id, parsedTotalParts)}
                          >
                            {t('save')}
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            className="min-h-11 min-w-11"
                            data-testid={'item-total-parts-clear-' + item.id}
                            disabled={setTotalParts.isPending || (savedTotalParts === null && enteredTotalParts === '')}
                            onClick={() =>
                              savedTotalParts === null
                                ? setTotalPartsDrafts((drafts) => {
                                    const next = { ...drafts };
                                    delete next[item.id];
                                    return next;
                                  })
                                : persistTotalParts(item.id, null)
                            }
                          >
                            {t('totalPartsClear')}
                          </Button>
                        </div>
                      </div>
                    )}
                    <Button
                      type="button"
                      variant="outline"
                      className="min-h-11 w-full"
                      onClick={() => togglePartsEditor(item.id)}
                    >
                      {tc('actions.close')}
                    </Button>
                  </div>
                )}
              </CardContent>
            </Card>
          );
        })}
      </div>

      {receipt?.isManual && (
        <p
          className="min-w-0 rounded-md border border-dashed px-3 py-2 text-sm text-muted-foreground [overflow-wrap:anywhere]"
          data-testid="group-parts-preliminary"
        >
          {t('partsPreliminary')}
        </p>
      )}
      {receipt?.isManual && (
        <p className="text-xs text-muted-foreground" data-testid="manual-rounding-guidance">
          {t(items.length > 1 ? 'roundingBalancedReceipt' : 'roundingCreator')}
        </p>
      )}

      {/* Per-person summary */}
      {perPersonTotals.size > 0 && (
        <Card className="min-w-0 w-full max-w-full" data-testid="per-person-totals">
          <CardHeader className="pb-2">
            <CardTitle className="text-base">{t('perPersonTotals')}</CardTitle>
          </CardHeader>
          <CardContent className="space-y-1">
            {members.map((m) => {
              const total = perPersonTotals.get(m.id);
              if (!total) return null;
              return (
                <div key={m.id} className="flex min-w-0 items-center justify-between gap-2 text-sm">
                  <span className="flex min-w-0 items-center gap-2 [overflow-wrap:anywhere]">
                    <span
                      className="size-5 shrink-0 rounded-full border"
                      style={guestVisualColorStyle({ id: m.id })}
                      aria-hidden="true"
                    />
                    <span className="min-w-0">{m.name ?? t('unnamed')}</span>
                  </span>
                  <span className="shrink-0 font-medium tabular-nums">
                    {formatCents(total, safeExtracted.currency, locale)}
                  </span>
                </div>
              );
            })}
            {receipt?.isManual && receipt.creatorId && perPersonAllocation.organizerCorrectionCents > 0 && (
              <div
                className="flex min-w-0 flex-wrap items-start justify-between gap-2 border-t pt-2 text-sm"
                data-testid="group-rounding-correction-preview"
              >
                <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                  {t('organizerRoundingCorrection', {
                    name: members.find((member) => member.id === receipt.creatorId)?.name ?? t('unnamed'),
                  })}
                </span>
                <span className="shrink-0 font-medium tabular-nums">
                  {formatCents(perPersonAllocation.organizerCorrectionCents, 'RUB', locale)}
                </span>
              </div>
            )}
          </CardContent>
        </Card>
      )}

      {receipt?.isManual && (knownParts.overclaimed || knownParts.hasRemaining) && (
        <p
          className="min-w-0 rounded-md border border-dashed px-3 py-2 text-sm text-destructive [overflow-wrap:anywhere]"
          data-testid="known-parts-must-reconcile"
        >
          {knownParts.overclaimed ? t('totalPartsSaveOverclaimed') : t('totalPartsFinishRemaining')}
        </p>
      )}
      {receipt?.isManual && !isManualCreator && (
        <p className="text-sm text-muted-foreground">{t('partsConfirmCreatorOnly')}</p>
      )}

      {creatorClaimsStale && (
        <div className="space-y-2 rounded-md border p-3 text-sm">
          <p role="status">{t('claimsChanged')}</p>
          <Button
            type="button"
            className="min-h-11 w-full whitespace-normal"
            variant="outline"
            onClick={restoreSavedClaims}
          >
            {t('reloadClaims')}
          </Button>
        </div>
      )}
      {createExpense.error && (
        <div className="rounded-md bg-destructive/10 p-3 text-sm text-destructive">
          {localizedTrpcError(createExpense.error, tc('errors.generic'))}
        </div>
      )}

      <Button
        type="submit"
        className="min-h-11 w-full"
        disabled={
          createExpense.isPending ||
          creatorClaimsStale ||
          !allAssigned ||
          !effectivePaidById ||
          (receipt?.isManual && (!isManualCreator || !canConfirmParts || !finalizationRevision))
        }
        data-testid="create-expense-btn"
      >
        {createExpense.isPending
          ? t('creatingExpense')
          : !allAssigned
            ? t('assignAllItems', { remaining: items.length - assignedItemCount })
            : receipt?.isManual
              ? t('finalizeButton')
              : t('createExpense')}
      </Button>

      {onSaveForLater && (
        <Button
          type="button"
          variant="outline"
          className="min-h-11 w-full"
          onClick={handleSaveForLater}
          disabled={
            saveForLater.isPending ||
            saveOwnParts.isPending ||
            creatorClaimsStale ||
            !currentUserId ||
            (receipt?.isManual && (!partsAreValid || knownParts.overclaimed))
          }
          data-testid="save-for-later-btn"
        >
          <Bookmark className="mr-2 h-4 w-4" />
          {saveForLater.isPending || saveOwnParts.isPending
            ? t('saving')
            : isParticipant
              ? t('saveOwnClaims')
              : t('saveForLater')}
        </Button>
      )}
      <ConfirmDialog
        open={approvedPartsSnapshot !== null}
        onOpenChange={(open) => {
          if (!open) setApprovedPartsSnapshot(null);
        }}
        title={t('finalizeTitle')}
        description={t('finalizeDescription')}
        confirmLabel={t('finalizeConfirm')}
        destructive={false}
        onConfirm={() => {
          if (approvedPartsSnapshot) finishExpense(approvedPartsSnapshot);
        }}
      />
      <ConfirmDialog
        open={removeItem !== null}
        onOpenChange={(open) => !open && setRemoveItem(null)}
        title={t('removeTitle', { name: removeItem?.name ?? '' })}
        description={t('removeDescription')}
        confirmLabel={t('remove')}
        onConfirm={() => removeItem && deleteItem.mutate({ itemId: removeItem.id })}
      />
    </form>
  );
}

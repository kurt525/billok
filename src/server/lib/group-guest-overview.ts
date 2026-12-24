import type { Prisma } from '@/generated/prisma/client';
import { loadGroupBalances } from './group-balances';
import { simplifyDebts } from './balance-calculator';
import { parseExtractedData } from './json-schemas';
import { manualExpenseBreakdown } from '@/lib/manual-expense-breakdown';
import { isReceiptParticipant } from './group-receipt-participation';
import { MAX_MONEY_CENTS } from '@/lib/money';
import { canEditGroupReceiptPart } from '@/lib/group-receipt-payment-groups';
import { calculateManualReceiptAllocation } from '@/lib/manual-receipt-split';

export async function groupGuestOverview(tx: Prisma.TransactionClient, groupId: string, userId: string) {
  const [group, profile, memberships, balances, declarations, payments, expenses, receipts] = await Promise.all([
    tx.group.findUniqueOrThrow({ where: { id: groupId }, select: { name: true, archivedAt: true } }),
    tx.user.findUniqueOrThrow({ where: { id: userId }, select: { name: true, sbpPhone: true, sbpBankId: true } }),
    tx.groupMember.findMany({
      where: { groupId },
      select: { userId: true, removedAt: true, user: { select: { name: true, placeholderName: true } } },
    }),
    loadGroupBalances(tx, groupId),
    tx.groupPaymentDeclaration.findMany({
      where: { groupId, OR: [{ fromId: userId }, { toId: userId }], settlementId: null },
      select: { id: true, fromId: true, toId: true },
      orderBy: { createdAt: 'desc' },
    }),
    tx.settlement.findMany({
      where: { groupId, OR: [{ fromId: userId }, { toId: userId }] },
      select: {
        id: true,
        fromId: true,
        toId: true,
        amount: true,
        settledAt: true,
        recipientConfirmed: true,
        confirmationRevision: true,
        originalFromName: true,
        originalToName: true,
        from: { select: { name: true, placeholderName: true } },
        to: { select: { name: true, placeholderName: true } },
      },
      orderBy: [{ settledAt: 'desc' }, { id: 'desc' }],
    }),
    tx.expense.findMany({
      where: { groupId, receiptId: null, OR: [{ paidById: userId }, { shares: { some: { userId } } }] },
      select: {
        id: true,
        title: true,
        expenseDate: true,
        paidById: true,
        amount: true,
        shares: { where: { userId }, select: { amount: true } },
      },
      orderBy: { expenseDate: 'desc' },
    }),
    tx.receipt.findMany({
      where: { isGuest: false, OR: [{ groupId }, { expense: { groupId } }] },
      select: {
        id: true,
        extractedData: true,
        createdAt: true,
        uploadedById: true,
        paidById: true,
        status: true,
        items: {
          orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
          select: {
            id: true,
            name: true,
            quantity: true,
            unitPrice: true,
            totalPrice: true,
            assignments: { select: { userId: true, shareOfItem: true } },
          },
        },
        expense: {
          select: {
            amount: true,
            currency: true,
            paidById: true,
            title: true,
            expenseDate: true,
            shares: { select: { userId: true, amount: true } },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    }),
  ]);
  const names = new Map(memberships.map((m) => [m.userId, m.user.name ?? m.user.placeholderName ?? 'Участник']));
  const ownReceipts = receipts.flatMap((receipt) => {
    const data = parseExtractedData(receipt.extractedData);
    const paymentGroup = data.paymentGroups?.find((g) => g.memberIds.includes(userId));
    const participates = isReceiptParticipant(receipt, data, userId);
    const ownShare = receipt.expense?.shares.find((s) => s.userId === userId);
    if (
      !participates &&
      !ownShare &&
      !paymentGroup &&
      receipt.paidById !== userId &&
      receipt.expense?.paidById !== userId &&
      receipt.uploadedById !== userId
    )
      return [];
    const rawTips = data.personalTips;
    const tips =
      rawTips && typeof rawTips === 'object' && !Array.isArray(rawTips)
        ? (rawTips as Record<string, number>)
        : undefined;
    const breakdown = receipt.expense
      ? manualExpenseBreakdown({
          receipt: { creatorId: receipt.uploadedById, extractedData: { ...data, personalTips: tips } },
          items: receipt.items,
          expense: receipt.expense,
        })
      : null;
    const tip = tips?.[userId] ?? 0;
    const editable = !group.archivedAt && !receipt.expense && receipt.status === 'COMPLETED' && participates;
    const activeIds = memberships.filter((member) => !member.removedAt).map((member) => member.userId);
    // Only participants of this particular receipt (never unrelated members'
    // private bills), and only display names/allocations, not payment data.
    const receiptPeople = [
      ...new Set(
        [
          userId,
          receipt.uploadedById,
          receipt.paidById,
          ...(data.participantIds ?? []),
          ...(data.paymentGroups ?? []).flatMap((g) => g.memberIds),
          ...receipt.items.flatMap((item) => item.assignments.map((a) => a.userId)),
        ].filter((id): id is string => !!id && names.has(id)),
      ),
    ];
    let allocation: ReturnType<typeof calculateManualReceiptAllocation> | undefined;
    if (editable && receipt.uploadedById) {
      try {
        allocation = calculateManualReceiptAllocation({
          items: receipt.items,
          assignments: receipt.items
            .filter((item) => item.assignments.length)
            .map((item) => ({
              receiptItemId: item.id,
              people: item.assignments.map((a) => ({ userId: a.userId, parts: a.shareOfItem })),
            })),
          creatorId: receipt.uploadedById,
          includeItemShares: true,
        });
      } catch {
        /* Do not invent amounts when the saved allocation is invalid. */
      }
    }
    return [
      {
        id: receipt.id,
        title: receipt.expense?.title ?? data.merchantName ?? 'Чек',
        date: receipt.expense?.expenseDate ?? receipt.createdAt,
        finalized: Boolean(receipt.expense),
        editable,
        editableItems: editable
          ? receipt.items
              .map((item) => {
                const rawDeclared = data.declaredTotalPartsByItem;
                const value =
                  rawDeclared && typeof rawDeclared === 'object' && !Array.isArray(rawDeclared)
                    ? (rawDeclared as Record<string, unknown>)[item.id]
                    : undefined;
                const declared = typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null;
                const people = receiptPeople.map((id) => ({
                  id,
                  name: names.get(id) ?? 'Участник',
                  parts: item.assignments.find((a) => a.userId === id)?.shareOfItem ?? 0,
                  canEdit: canEditGroupReceiptPart(activeIds, data.paymentGroups ?? [], userId, false, id),
                  amount: allocation?.itemShares?.get(item.id)?.get(id) ?? null,
                  creator: id === receipt.uploadedById,
                  payer: id === receipt.paidById,
                }));
                // If a legacy row no longer has a membership, keep its claimed
                // parts in the limit calculation but do not grant any access.
                for (const assignment of item.assignments) {
                  if (!people.some((person) => person.id === assignment.userId))
                    people.push({
                      id: assignment.userId,
                      name: 'Участник',
                      parts: assignment.shareOfItem,
                      canEdit: false,
                      amount: null,
                      creator: false,
                      payer: false,
                    });
                }
                return { id: item.id, name: item.name, totalPrice: item.totalPrice, knownParts: declared, people };
              })
              .sort((a, b) => a.name.localeCompare(b.name, 'ru'))
          : [],

        paidBy: receipt.expense?.paidById === userId || receipt.paidById === userId,
        personalAmount: breakdown?.personalTotals.get(userId) ?? null,
        ledgerShare: ownShare?.amount ?? 0,
        tip: Number.isSafeInteger(tip) && tip >= 0 && tip <= MAX_MONEY_CENTS ? tip : 0,
        representative: paymentGroup ? (names.get(paymentGroup.representativeId) ?? 'Участник') : null,
        items: receipt.items
          .flatMap((item) => {
            const own = item.assignments.find((a) => a.userId === userId);
            if (!own) return [];
            return [
              {
                id: item.id,
                name: item.name,
                parts: own.shareOfItem,
                amount: breakdown?.itemShares.get(item.id)?.get(userId) ?? null,
              },
            ];
          })
          .sort((a, b) => a.name.localeCompare(b.name, 'ru')),
      },
    ];
  });
  const ownDebts = simplifyDebts(balances)
    .filter((d) => d.from === userId || d.to === userId)
    .map((d) => ({ ...d, name: names.get(d.from === userId ? d.to : d.from) ?? 'Участник' }));
  return {
    groupName: group.name,
    archived: group.archivedAt !== null,
    me: { id: userId, name: profile.name ?? 'Гость', phone: profile.sbpPhone, bankId: profile.sbpBankId },
    debts: ownDebts,
    // These are display names and IDs for the actual sender selector, never emails or banking data.
    activeMembers: memberships
      .filter((m) => !m.removedAt && m.userId !== userId)
      .map((m) => ({ id: m.userId, name: names.get(m.userId) ?? 'Участник' })),
    pending: declarations.map((d) => ({
      ...d,
      name: names.get(d.fromId === userId ? d.toId : d.fromId) ?? 'Участник',
    })),
    payments: payments.map((p) => ({
      id: p.id,
      fromId: p.fromId,
      toId: p.toId,
      amount: p.amount,
      settledAt: p.settledAt,
      recipientConfirmed: p.recipientConfirmed,
      confirmationRevision: p.confirmationRevision,
      from: p.originalFromName ?? p.from.name ?? p.from.placeholderName ?? 'Участник',
      to: p.originalToName ?? p.to.name ?? p.to.placeholderName ?? 'Участник',
    })),
    receipts: ownReceipts,
    expenses: expenses.map((e) => ({
      id: e.id,
      title: e.title,
      date: e.expenseDate,
      paidAmount: e.paidById === userId ? e.amount : null,
      ownShare: e.shares[0]?.amount ?? 0,
    })),
  };
}

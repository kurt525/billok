import { consolidateGroupReceiptShares, type GroupReceiptPaymentGroups } from './group-receipt-payment-groups';
import { calculateManualReceiptAllocation, calculateTotalsWithPersonalTips } from './manual-receipt-split';

/**
 * Read-only reconciliation of a FINALIZED manual group receipt. Never infer
 * voluntary tips from a difference alone: compare every saved expense share
 * to the matching food share plus that member's own recorded tip.
 */
export function manualExpenseBreakdown(input: {
  receipt: {
    creatorId: string | null;
    extractedData: {
      currency: string;
      tax: number;
      tip: number;
      paymentGroups?: GroupReceiptPaymentGroups | undefined;
      personalTips?: Record<string, number> | undefined;
    } | null;
  };
  items: readonly {
    id: string;
    totalPrice: number;
    assignments: readonly { userId: string; shareOfItem: number }[];
  }[];
  expense: {
    amount: number;
    currency: string;
    paidById: string;
    shares: readonly { userId: string; amount: number }[];
  };
}): {
  personalTotals: Map<string, number>;
  itemShares: Map<string, Map<string, number>>;
  foodTotal: number;
  tipTotal: number;
  total: number;
  payerShare: number;
  reimbursementTotal: number;
  reimbursements: { fromId: string; amount: number }[];
  /** Separate adjustment, NOT a dish eaten by the organizer. */
  organizerCorrection: { userId: string; amount: number } | null;
} | null {
  const { receipt, items, expense } = input;
  const data = receipt.extractedData;
  if (
    !receipt.creatorId ||
    !data ||
    data.currency.toUpperCase() !== 'RUB' ||
    expense.currency.toUpperCase() !== 'RUB' ||
    data.tax !== 0 ||
    data.tip !== 0 ||
    items.length === 0 ||
    !Number.isSafeInteger(expense.amount) ||
    expense.shares.length === 0 ||
    new Set(expense.shares.map((share) => share.userId)).size !== expense.shares.length ||
    items.some((item) => item.assignments.length === 0)
  ) {
    return null;
  }

  try {
    const allocation = calculateManualReceiptAllocation({
      items: items.map((item) => ({ id: item.id, totalPrice: item.totalPrice })),
      assignments: items.map((item) => ({
        receiptItemId: item.id,
        people: item.assignments.map((assignment) => ({
          userId: assignment.userId,
          parts: assignment.shareOfItem,
        })),
      })),
      creatorId: receipt.creatorId,
      includeItemShares: true,
    });
    const consumers = new Set(items.flatMap((item) => item.assignments.map((assignment) => assignment.userId)));
    // Zero tips can be saved by members before they have any assignments.
    const validMembers = new Set([
      ...expense.shares.map((share) => share.userId),
      ...Object.keys(data.personalTips ?? {}),
      ...(data.paymentGroups?.length
        ? [...consumers, receipt.creatorId, expense.paidById, ...data.paymentGroups.flatMap((g) => g.memberIds)]
        : []),
    ]);
    const calculated = calculateTotalsWithPersonalTips(allocation.totals, data.personalTips, validMembers, consumers);
    const shares = consolidateGroupReceiptShares(
      calculated.userTotals,
      data.paymentGroups,
      expense.paidById,
      validMembers,
    );
    if (calculated.total !== expense.amount || shares.size !== expense.shares.length) return null;
    if (expense.shares.some((share) => shares.get(share.userId) !== share.amount)) return null;

    // This is the ORIGINAL per-receipt settlement, not the group's running
    // balance after other expenses or previously recorded payments.
    // The sole payer never needs to reimburse themselves.
    const payerShare = calculated.userTotals.get(expense.paidById) ?? 0;
    const reimbursements = expense.shares
      .filter((share) => share.userId !== expense.paidById && share.amount > 0)
      .map((share) => ({ fromId: share.userId, amount: share.amount }));
    const reimbursementTotal = reimbursements.reduce((sum, payment) => sum + payment.amount, 0);
    if (reimbursementTotal + payerShare !== calculated.total) return null;
    return {
      personalTotals: calculated.userTotals,
      itemShares: allocation.itemShares!,
      foodTotal: calculated.itemTotal,
      tipTotal: calculated.tipTotal,
      total: calculated.total,
      payerShare,
      reimbursementTotal,
      reimbursements,
      organizerCorrection:
        allocation.organizerCorrectionCents > 0
          ? { userId: receipt.creatorId, amount: allocation.organizerCorrectionCents }
          : null,
    };
  } catch (error) {
    if (error instanceof RangeError) return null;
    throw error;
  }
}

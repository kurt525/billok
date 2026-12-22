import { MAX_MONEY_CENTS } from './money';
import { consolidateGroupReceiptShares, type GroupReceiptPaymentGroups } from './group-receipt-payment-groups';
import { manualExpenseBreakdown } from './manual-expense-breakdown';

type ReceiptData = NonNullable<Parameters<typeof manualExpenseBreakdown>[0]['receipt']['extractedData']> & {
  participantIds?: string[] | undefined;
};
type Item = Parameters<typeof manualExpenseBreakdown>[0]['items'][number];
type Expense = Parameters<typeof manualExpenseBreakdown>[0]['expense'];

/** Merge identities, never recompute the ledger into a different obligation.
 * A collision between two different paying groups is deliberately rejected. */
export function planGroupReceiptIdentityMerge<T extends ReceiptData>(input: {
  data: T;
  creatorId: string | null;
  payerId: string | null;
  items: readonly Item[];
  expense: Expense | null;
  sourceId: string;
  targetId: string;
}) {
  const { data, sourceId, targetId, items, expense } = input;
  const replace = (id: string) => (id === sourceId ? targetId : id);
  const groups = data.paymentGroups ?? [];
  const sourceGroup = groups.find((g) => g.memberIds.includes(sourceId));
  const targetGroup = groups.find((g) => g.memberIds.includes(targetId));
  if (sourceGroup && targetGroup && sourceGroup !== targetGroup) throw new RangeError('Different payment groups');
  const nextGroups: GroupReceiptPaymentGroups = groups
    .map((g) => ({
      representativeId: replace(g.representativeId),
      memberIds: [...new Set(g.memberIds.map(replace))],
    }))
    .filter((g) => g.memberIds.length >= 2);
  const payerId = input.payerId ? replace(input.payerId) : null;
  const nextItems = items.map((item) => {
    const totals = new Map<string, number>();
    for (const a of item.assignments) {
      const id = replace(a.userId);
      const parts = (totals.get(id) ?? 0) + a.shareOfItem;
      if (!Number.isSafeInteger(parts) || parts < 1 || parts > 10000) throw new RangeError('Too many merged portions');
      totals.set(id, parts);
    }
    return { ...item, assignments: [...totals].map(([userId, shareOfItem]) => ({ userId, shareOfItem })) };
  });
  const tips: Record<string, number> = Object.create(null);
  for (const [id, amount] of Object.entries(data.personalTips ?? {})) {
    const key = replace(id);
    const total = (tips[key] ?? 0) + amount;
    if (!Number.isSafeInteger(amount) || amount < 0 || !Number.isSafeInteger(total) || total > MAX_MONEY_CENTS)
      throw new RangeError('Invalid merged tips');
    tips[key] = total;
  }
  const nextData = {
    ...data,
    ...(data.paymentGroups !== undefined ? { paymentGroups: nextGroups } : {}),
    ...(data.personalTips !== undefined ? { personalTips: tips } : {}),
    ...(data.participantIds !== undefined ? { participantIds: [...new Set(data.participantIds.map(replace))] } : {}),
  };
  if (nextGroups.length) {
    if (!payerId) throw new RangeError('Missing payer');
    consolidateGroupReceiptShares(
      new Map(),
      nextGroups,
      payerId,
      new Set([payerId, ...nextGroups.flatMap((g) => g.memberIds)]),
    );
  }
  if (expense) {
    if (!manualExpenseBreakdown({ receipt: { creatorId: input.creatorId, extractedData: data }, items, expense }))
      throw new RangeError('Original receipt cannot be reconciled');
    const shares = new Map<string, number>();
    for (const share of expense.shares) {
      const id = replace(share.userId);
      shares.set(id, (shares.get(id) ?? 0) + share.amount);
    }
    const nextExpense = {
      ...expense,
      paidById: replace(expense.paidById),
      shares: [...shares].map(([userId, amount]) => ({ userId, amount })),
    };
    if (
      !manualExpenseBreakdown({
        receipt: { creatorId: input.creatorId ? replace(input.creatorId) : null, extractedData: nextData },
        items: nextItems,
        expense: nextExpense,
      })
    )
      throw new RangeError('Merge would change saved financial responsibility');
  }
  return { data: nextData, items: nextItems };
}

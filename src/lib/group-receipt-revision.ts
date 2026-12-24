import { MAX_MONEY_CENTS } from './money';
import { calculateManualReceiptTotals, calculateTotalsWithPersonalTips } from './manual-receipt-split';
import { manualKnownPartsBalance } from './manual-known-parts';

type Part = { userId: string; parts: number };
export type GroupReceiptRevisionItem = {
  id: string;
  name: string;
  quantity: number;
  totalPrice: number;
  people: Part[];
};
export type GroupReceiptItemChange = {
  id: string;
  name: string;
  quantity: number;
  totalPrice: number;
  people?: Part[] | undefined;
};

/** Plan a correction of a finalized group receipt without replacing its existing positions or portions.
 * The caller persists the plan transactionally against the same receipt and expense.
 * Confirmed transfers are deliberately not an input: they remain in the group's settlement ledger.
 */
export function planGroupReceiptRevision(input: {
  original: readonly GroupReceiptRevisionItem[];
  changes: readonly GroupReceiptItemChange[];
  additions: readonly GroupReceiptRevisionItem[];
  creatorId: string;
  activeMemberIds: ReadonlySet<string>;
  personalTips: unknown;
  declaredTotalPartsByItem: unknown;
}) {
  const originals = new Map(input.original.map((item) => [item.id, item]));
  const changes = new Map(input.changes.map((item) => [item.id, item]));
  if (
    !input.original.length ||
    originals.size !== input.original.length ||
    changes.size !== input.changes.length ||
    [...changes.keys()].some((id) => !originals.has(id)) ||
    input.original.length + input.additions.length > 200 ||
    !input.activeMemberIds.has(input.creatorId)
  ) {
    throw new RangeError('Invalid receipt revision');
  }
  const ids = new Set(originals.keys());
  for (const item of input.additions) {
    if (ids.has(item.id) || item.people.some((person) => !input.activeMemberIds.has(person.userId))) {
      throw new RangeError('Invalid new receipt item or member');
    }
    ids.add(item.id);
  }
  // Historical claims of departed members are immutable; the creator can
  // correct only active participants' portions. Never drop unrelated claims.
  for (const change of input.changes) {
    if (!change.people) continue;
    const before = new Map(originals.get(change.id)!.people.map((p) => [p.userId, p.parts]));
    const after = new Map(change.people.map((p) => [p.userId, p.parts]));
    if (after.size !== change.people.length) throw new RangeError('Duplicated portion participant');
    for (const id of new Set([...before.keys(), ...after.keys()])) {
      if (!input.activeMemberIds.has(id) && before.get(id) !== after.get(id))
        throw new RangeError('Cannot change a departed or foreign participant');
    }
  }
  const items = [
    ...input.original.map((item) => {
      const change = changes.get(item.id);
      return change ? { ...item, ...change, people: change.people ?? item.people } : item;
    }),
    ...input.additions,
  ];
  for (const item of items) {
    if (
      !item.name.trim() ||
      item.name.length > 200 ||
      !Number.isSafeInteger(item.quantity) ||
      item.quantity < 1 ||
      item.quantity > MAX_MONEY_CENTS ||
      !Number.isSafeInteger(item.totalPrice) ||
      item.totalPrice < 0 ||
      item.totalPrice > MAX_MONEY_CENTS ||
      !item.people.length
    ) {
      throw new RangeError('Invalid item');
    }
  }
  const assignments = items.map((item) => ({ receiptItemId: item.id, people: item.people }));
  const known = manualKnownPartsBalance({
    itemIds: items.map((item) => item.id),
    declaredTotalPartsByItem: input.declaredTotalPartsByItem,
    assignments: assignments.map((a) => ({ receiptItemId: a.receiptItemId, parts: a.people.map((p) => p.parts) })),
  });
  if (known.overclaimed || known.hasRemaining) throw new RangeError('Incomplete portions');

  const consumers = new Set(items.flatMap((item) => item.people.map((person) => person.userId)));
  // A departed participant's existing obligations remain theirs, but they
  // cannot be assigned a newly added dish. Stored zero tips are preserved.
  const eligible = new Set([...input.activeMemberIds, ...consumers]);
  const totals = calculateTotalsWithPersonalTips(
    calculateManualReceiptTotals({ items, assignments, creatorId: input.creatorId }),
    input.personalTips,
    eligible,
    consumers,
  );
  if (totals.total <= 0 || totals.itemTotal !== items.reduce((sum, item) => sum + item.totalPrice, 0)) {
    throw new RangeError('Receipt does not reconcile');
  }
  return { items, ...totals };
}

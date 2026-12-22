import { describe, expect, it } from 'vitest';
import { planGroupReceiptRevision } from './group-receipt-revision';

const original = [
  { id: 'existing', name: 'Салат', quantity: 1, totalPrice: 120000, people: [{ userId: 'andrey', parts: 2 }] },
];
const base = {
  original,
  changes: [],
  additions: [],
  creatorId: 'ilya',
  activeMemberIds: new Set(['ilya', 'andrey']),
  personalTips: { andrey: 1000 },
  declaredTotalPartsByItem: { existing: 2 },
};

describe('correction of a group receipt', () => {
  it('keeps existing ids, consumed parts and tips when correcting the price and adding a dish', () => {
    const plan = planGroupReceiptRevision({
      ...base,
      changes: [{ id: 'existing', name: 'Салат', quantity: 2, totalPrice: 125000 }],
      additions: [
        { id: 'new', name: 'Кофе', quantity: 1, totalPrice: 35000, people: [{ userId: 'andrey', parts: 1 }] },
      ],
    });
    expect(plan.items[0]?.people).toEqual(original[0]?.people);
    expect(plan.itemTotal).toBe(160000);
    expect(plan.tipTotal).toBe(1000);
    expect(plan.userTotals.get('andrey')).toBe(161000);
    expect(original[0]?.totalPrice).toBe(120000);
  });

  it('refuses another receipt item, duplicate changes and duplicate item ids', () => {
    const change = { id: 'existing', name: 'Салат', quantity: 1, totalPrice: 1 };
    expect(() => planGroupReceiptRevision({ ...base, changes: [{ ...change, id: 'foreign' }] })).toThrow(RangeError);
    expect(() => planGroupReceiptRevision({ ...base, changes: [change, change] })).toThrow(RangeError);
    expect(() => planGroupReceiptRevision({ ...base, additions: original })).toThrow(RangeError);
  });

  it('preserves a departed consumer but rejects new portions for that person', () => {
    const activeMemberIds = new Set(['ilya']);
    expect(planGroupReceiptRevision({ ...base, activeMemberIds }).userTotals.get('andrey')).toBe(121000);
    expect(() =>
      planGroupReceiptRevision({ ...base, activeMemberIds, additions: [{ ...original[0]!, id: 'new' }] }),
    ).toThrow(RangeError);
  });

  it('refuses invalid known parts and sums that overflow storage', () => {
    expect(() => planGroupReceiptRevision({ ...base, declaredTotalPartsByItem: { existing: 3 } })).toThrow(RangeError);
    expect(() =>
      planGroupReceiptRevision({
        ...base,
        changes: [{ id: 'existing', name: 'Салат', quantity: 1, totalPrice: 2147483647 }],
      }),
    ).toThrow(RangeError);
  });
});

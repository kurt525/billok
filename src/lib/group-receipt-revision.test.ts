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

  it('redistributes 400 RUB from equal parts to 1:3, without replacing the item', () => {
    const item = {
      id: 'existing',
      name: 'Блюдо',
      quantity: 1,
      totalPrice: 40000,
      people: [
        { userId: 'ilya', parts: 1 },
        { userId: 'andrey', parts: 1 },
      ],
    };
    const people = [
      { userId: 'ilya', parts: 1 },
      { userId: 'andrey', parts: 3 },
    ];
    const plan = planGroupReceiptRevision({
      ...base,
      original: [item],
      changes: [{ ...item, people }],
      declaredTotalPartsByItem: undefined,
      personalTips: undefined,
    });
    expect(plan.items[0]?.id).toBe(item.id);
    expect(plan.userTotals.get('ilya')).toBe(10000);
    expect(plan.userTotals.get('andrey')).toBe(30000);
    expect(plan.total).toBe(40000);
    expect(item.people[1]?.parts).toBe(1);
    expect(() =>
      planGroupReceiptRevision({
        ...base,
        original: [item],
        changes: [{ ...item, people }],
        declaredTotalPartsByItem: { existing: 2 },
      }),
    ).toThrow(RangeError);
  });

  it('allows zero by removing a claim, rejects a removed/foreign member and duplicate claims', () => {
    const item = original[0]!;
    const change = { ...item, people: [{ userId: 'ilya', parts: 2 }] };
    expect(
      planGroupReceiptRevision({ ...base, changes: [change], personalTips: undefined }).userTotals.get('ilya'),
    ).toBe(120000);
    expect(() => planGroupReceiptRevision({ ...base, changes: [change], activeMemberIds: new Set(['ilya']) })).toThrow(
      RangeError,
    );
    expect(() =>
      planGroupReceiptRevision({ ...base, changes: [{ ...item, people: [{ userId: 'foreign', parts: 2 }] }] }),
    ).toThrow(RangeError);
    expect(() =>
      planGroupReceiptRevision({
        ...base,
        changes: [
          {
            ...item,
            people: [
              { userId: 'andrey', parts: 1 },
              { userId: 'andrey', parts: 1 },
            ],
          },
        ],
      }),
    ).toThrow(RangeError);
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

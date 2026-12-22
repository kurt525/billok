import { describe, expect, test } from 'vitest';
import { planGroupReceiptIdentityMerge } from './group-receipt-identity-merge';

describe('merge a group guest identity without changing financial responsibility', () => {
  const base = {
    creatorId: 'payer',
    payerId: 'payer',
    sourceId: 'guest',
    targetId: 'registered',
    data: {
      currency: 'RUB',
      tax: 0,
      tip: 0,
      personalTips: { guest: 100 },
      paymentGroups: [{ representativeId: 'rep', memberIds: ['rep', 'guest'] }],
    },
    items: [
      {
        id: 'food',
        totalPrice: 1000,
        assignments: [
          { userId: 'guest', shareOfItem: 1 },
          { userId: 'rep', shareOfItem: 1 },
        ],
      },
    ],
    expense: {
      currency: 'RUB',
      amount: 1100,
      paidById: 'payer',
      shares: [
        { userId: 'rep', amount: 1100 },
        { userId: 'payer', amount: 0 },
      ],
    },
  };
  test('moves individual claims and tips even if guest has no separate expense share', () => {
    const result = planGroupReceiptIdentityMerge(base);
    expect(result.data.paymentGroups).toEqual([{ representativeId: 'rep', memberIds: ['rep', 'registered'] }]);
    expect(result.data.personalTips).toEqual({ registered: 100 });
    expect(result.items[0]?.assignments).toEqual([
      { userId: 'registered', shareOfItem: 1 },
      { userId: 'rep', shareOfItem: 1 },
    ]);
  });
  test('merges parts and tips without losing the family sum when both are already represented', () => {
    const result = planGroupReceiptIdentityMerge({ ...base, targetId: 'rep' });
    expect(result.data.paymentGroups).toEqual([]);
    expect(result.data.personalTips).toEqual({ rep: 100 });
    expect(result.items[0]?.assignments).toEqual([{ userId: 'rep', shareOfItem: 2 }]);
  });
  test('rejects a collision with another responsible group, rather than silently shifting debt', () => {
    expect(() =>
      planGroupReceiptIdentityMerge({
        ...base,
        data: {
          ...base.data,
          paymentGroups: [
            ...base.data.paymentGroups,
            { representativeId: 'registered', memberIds: ['registered', 'other'] },
          ],
        },
      }),
    ).toThrow(RangeError);
  });
  test('refuses a merge into the payer while it would shift a family obligation', () => {
    expect(() => planGroupReceiptIdentityMerge({ ...base, targetId: 'payer' })).toThrow(RangeError);
  });
});

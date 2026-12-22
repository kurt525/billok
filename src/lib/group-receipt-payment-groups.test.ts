import { describe, expect, test } from 'vitest';
import { consolidateGroupReceiptShares } from './group-receipt-payment-groups';
import { manualExpenseBreakdown } from './manual-expense-breakdown';

const groups = [{ representativeId: 'wife', memberIds: ['wife', 'husband', 'child'] }];
const eligible = new Set(['payer', 'wife', 'husband', 'child', 'friend']);
describe('group receipt payment responsibility', () => {
  test('consolidates without changing the personal portions or creating another expense', () => {
    const personal = new Map([
      ['payer', 500],
      ['wife', 650],
      ['husband', 700],
      ['child', 400],
      ['friend', 100],
    ]);
    expect(consolidateGroupReceiptShares(personal, groups, 'payer', eligible)).toEqual(
      new Map([
        ['payer', 500],
        ['wife', 1750],
        ['friend', 100],
      ]),
    );
    expect(personal.get('child')).toBe(400);
  });
  test('rejects unknown, duplicated or payer members and invalid representative', () => {
    for (const invalid of [
      [{ representativeId: 'wife', memberIds: ['wife', 'payer'] }],
      [{ representativeId: 'wife', memberIds: ['wife', 'stranger'] }],
      [{ representativeId: 'wife', memberIds: ['wife', 'wife'] }],
      [{ representativeId: 'wife', memberIds: ['husband', 'child'] }],
      [...groups, { representativeId: 'friend', memberIds: ['friend', 'child'] }],
    ])
      expect(() => consolidateGroupReceiptShares(new Map(), invalid, 'payer', eligible)).toThrow(RangeError);
  });
  test('reconciles an expense while retaining personal amounts and tips', () => {
    const result = manualExpenseBreakdown({
      receipt: {
        creatorId: 'payer',
        extractedData: { currency: 'RUB', tax: 0, tip: 0, paymentGroups: groups, personalTips: { wife: 200 } },
      },
      items: [
        {
          id: 'one',
          totalPrice: 1001,
          assignments: ['wife', 'husband', 'child', 'payer'].map((userId) => ({ userId, shareOfItem: 1 })),
        },
      ],
      expense: {
        amount: 1201,
        currency: 'RUB',
        paidById: 'payer',
        shares: [
          { userId: 'wife', amount: 950 },
          { userId: 'payer', amount: 251 },
        ],
      },
    });
    expect(result?.personalTotals.get('wife')).toBe(450);
    expect(result?.itemShares.get('one')?.get('wife')).toBe(250);
    expect(result?.reimbursements).toEqual([{ fromId: 'wife', amount: 950 }]);
  });
});

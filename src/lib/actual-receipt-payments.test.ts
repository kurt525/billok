import { describe, expect, it } from 'vitest';
import {
  parseExactReceivedRub,
  reconcileActualReceiptTransfers,
  type ActualReceiptTransfer,
} from './actual-receipt-payments';
import { MAX_MONEY_CENTS } from './money';

const transfer = (amountCents: number, id = 't1'): ActualReceiptTransfer => ({
  id,
  amountCents,
  confirmedAt: '2026-11-18T10:00:00.000Z',
  confirmedByPersonId: 'payer-id',
});

describe('5.22: payer-attested RUB input', () => {
  it.each([
    ['1450', 145000],
    ['1 450,50', 145050],
    ['1\\u00a0450,5', 145050],
    ['1\\u202f450.05', 145005],
    ['0,01', 1],
    ['21474836,47', MAX_MONEY_CENTS],
  ])('%s -> exactly %d kopecks', (rub, kopecks) => {
    expect(parseExactReceivedRub(rub.replace('\\u00a0', '\u00a0').replace('\\u202f', '\u202f'))).toBe(kopecks);
  });

  it.each(['', '0', '0,00', '-1', '1,234', '1.000.50', '1e3', 'abc', '21474836,48', '999999999999'])(
    'rejects non-positive, ambiguous, rounded or out-of-range input: %s',
    (input) => expect(parseExactReceivedRub(input)).toBeNull(),
  );
});

describe('5.22: immutable dish debt, separate additional tips and refunds', () => {
  it('keeps an original 1200 RUB dish and 100 RUB declared tip, adds 150 RUB once', () => {
    const result = reconcileActualReceiptTransfers(130000, 10000, [transfer(145000)], 'tip');
    expect(result).toEqual({
      expectedCents: 130000,
      foodCents: 120000,
      declaredTipCents: 10000,
      receivedCents: 145000,
      appliedToDebtCents: 130000,
      outstandingCents: 0,
      excessCents: 15000,
      extraTipCents: 15000,
      refundDueCents: 0,
      refundedCents: 0,
      pendingExcessCents: 0,
    });
  });

  it('treats excess as refundable, not additional tips, when payer chooses refund', () => {
    const x = reconcileActualReceiptTransfers(130000, 10000, [transfer(145000)], 'refund');
    expect([x.extraTipCents, x.refundDueCents]).toEqual([0, 15000]);
  });

  it('does not silently classify undecided overpayment', () => {
    const x = reconcileActualReceiptTransfers(130000, 10000, [transfer(145000)]);
    expect([x.extraTipCents, x.refundDueCents, x.pendingExcessCents]).toEqual([0, 0, 15000]);
  });

  it('tracks a partial payment and exact remaining debt', () => {
    const x = reconcileActualReceiptTransfers(130000, 10000, [transfer(50000)]);
    expect([x.appliedToDebtCents, x.outstandingCents, x.extraTipCents]).toEqual([50000, 80000, 0]);
  });

  it('combines two payments without assuming an extra second debt', () => {
    const x = reconcileActualReceiptTransfers(130000, 10000, [transfer(50000), transfer(95000, 't2')], 'tip');
    expect([x.receivedCents, x.appliedToDebtCents, x.outstandingCents, x.extraTipCents]).toEqual([
      145000, 130000, 0, 15000,
    ]);
  });

  it('excludes cancelled receipts while retaining them for audit', () => {
    const cancelled = { ...transfer(50000), cancelledAt: '2026-11-18T11:00:00.000Z' };
    const x = reconcileActualReceiptTransfers(130000, 10000, [cancelled, transfer(95000, 't2')]);
    expect([x.receivedCents, x.outstandingCents]).toEqual([95000, 35000]);
  });

  it('never counts the same receipt ID twice', () => {
    expect(() => reconcileActualReceiptTransfers(130000, 10000, [transfer(50000), transfer(95000)])).toThrow();
  });

  it('rejects invalid costs, tips and forged or unbounded transfers', () => {
    expect(() => reconcileActualReceiptTransfers(100, 101, [])).toThrow();
    expect(() => reconcileActualReceiptTransfers(-1, 0, [])).toThrow();
    expect(() => reconcileActualReceiptTransfers(100, 0, [transfer(-1)])).toThrow();
    expect(() => reconcileActualReceiptTransfers(100, 0, [transfer(MAX_MONEY_CENTS), transfer(1, 't2')])).toThrow();
  });

  it('5.22.3: confirmed returned amount reduces only the pending refund, not the dish debt', () => {
    const refund = {
      id: 'r1',
      amountCents: 10000,
      confirmedAt: '2026-11-18T10:15:00Z',
      confirmedByPersonId: 'payer-id',
    };
    const x = reconcileActualReceiptTransfers(130000, 10000, [transfer(145000)], 'refund', [refund]);
    expect([x.receivedCents, x.appliedToDebtCents, x.excessCents]).toEqual([145000, 130000, 15000]);
    expect([x.refundedCents, x.refundDueCents, x.extraTipCents]).toEqual([10000, 5000, 0]);
  });

  it('5.22.3: refund is capped at surplus, duplicate refunds are forbidden', () => {
    const refund = {
      id: 'r1',
      amountCents: 15000,
      confirmedAt: '2026-11-18T10:15:00Z',
      confirmedByPersonId: 'payer-id',
    };
    expect(reconcileActualReceiptTransfers(130000, 10000, [transfer(145000)], 'refund', [refund]).refundDueCents).toBe(
      0,
    );
    expect(() =>
      reconcileActualReceiptTransfers(130000, 10000, [transfer(145000)], 'refund', [refund, refund]),
    ).toThrow();
    expect(() => reconcileActualReceiptTransfers(130000, 10000, [transfer(145000)], 'tip', [refund])).toThrow();
    expect(() =>
      reconcileActualReceiptTransfers(130000, 10000, [transfer(145000)], 'refund', [{ ...refund, amountCents: 15001 }]),
    ).toThrow();
    expect(() => reconcileActualReceiptTransfers(130000, 10000, [transfer(125000)], 'refund', [refund])).toThrow();
  });

  it('keeps a grouped transfer as one debt, with members separate outside the ledger', () => {
    const group = reconcileActualReceiptTransfers(20000, 1000, [transfer(21000)], 'tip');
    expect([group.foodCents, group.declaredTipCents, group.extraTipCents]).toEqual([19000, 1000, 1000]);
  });
});

describe('TASK-BILLOK-026: settlement after receipt edits', () => {
  it('credits earlier bank receipts, including partial transfers, against the new debt', () => {
    expect(reconcileActualReceiptTransfers(180000, 0, [transfer(80000)])).toMatchObject({
      receivedCents: 80000,
      outstandingCents: 100000,
    });
    expect(reconcileActualReceiptTransfers(180000, 0, [transfer(80000), transfer(100000, 't2')])).toMatchObject({
      receivedCents: 180000,
      outstandingCents: 0,
    });
  });
  it('does not spend previously designated tips on newly ordered dishes', () => {
    expect(
      reconcileActualReceiptTransfers(180000, 0, [transfer(150000)], null, [], { tipCents: 20000, refundCents: 0 }),
    ).toMatchObject({
      receivedCents: 150000,
      appliedToDebtCents: 130000,
      outstandingCents: 50000,
      extraTipCents: 20000,
      pendingExcessCents: 0,
    });
  });
  it('keeps already returned funds and pending refunds out of the new debt', () => {
    const refund = {
      id: 'r1',
      amountCents: 10000,
      confirmedAt: '2026-11-18T10:15:00Z',
      confirmedByPersonId: 'payer-id',
    };
    expect(
      reconcileActualReceiptTransfers(180000, 0, [transfer(150000)], null, [refund], {
        tipCents: 0,
        refundCents: 20000,
      }),
    ).toMatchObject({
      outstandingCents: 50000,
      refundedCents: 10000,
      refundDueCents: 10000,
    });
  });
  it('exposes new excess after a price decrease without declaring it a tip', () => {
    expect(
      reconcileActualReceiptTransfers(100000, 0, [transfer(150000)], null, [], { tipCents: 20000, refundCents: 0 }),
    ).toMatchObject({
      outstandingCents: 0,
      extraTipCents: 20000,
      pendingExcessCents: 30000,
    });
  });
});

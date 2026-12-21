import { MAX_MONEY_CENTS } from './money';

/** 5.22: payer-attested incoming transfers; never treat a sender's declaration as bank evidence. */
export type ReceiptOverpaymentChoice = 'tip' | 'refund';

export type ActualReceiptTransfer = {
  id: string;
  amountCents: number;
  confirmedAt: string;
  confirmedByPersonId: string;
  cancelledAt?: string;
  cancelledByPersonId?: string;
  /** Exact transfer row superseded by this corrected entry, for immutable audit. */
  correctsTransferId?: string;
  /** Existing payer confirmation with an explicitly persisted exact amount. */
  source?: 'recorded-confirmation';
};

export type ActualReceiptRefund = {
  id: string;
  amountCents: number;
  confirmedAt: string;
  confirmedByPersonId: string;
};

/** Amounts explicitly classified before a receipt was reopened. They stay
 * separate from new obligations and are never silently reused for food. */
export type ReceiptReservedExcess = { tipCents: number; refundCents: number };

export type ActualReceiptReconciliation = {
  expectedCents: number;
  foodCents: number;
  declaredTipCents: number;
  receivedCents: number;
  appliedToDebtCents: number;
  outstandingCents: number;
  excessCents: number;
  extraTipCents: number;
  refundDueCents: number;
  refundedCents: number;
  pendingExcessCents: number;
};

function safeCents(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0 && value <= MAX_MONEY_CENTS;
}

/** Convert typed RUB into EXACT kopecks. Never silently round 3+ decimal places. */
export function parseExactReceivedRub(input: string): number | null {
  const normalized = input
    .trim()
    .replace(/[ \u00a0\u202f]/g, '')
    .replace(',', '.');
  if (!/^\d{1,12}(?:\.\d{1,2})?$/.test(normalized)) return null;
  const [rub, kopecks = ''] = normalized.split('.');
  const value = Number(rub) * 100 + Number(kopecks.padEnd(2, '0'));
  return safeCents(value) && value > 0 ? value : null;
}

/** Reconcile distinct transfers for ONE finalized receipt debtor / group representative.
 * Original dishes, declared tips and the immutable settlement lock are never altered.
 * An undecided excess is not secretly treated as tips or a refund.
 */
export function reconcileActualReceiptTransfers(
  expectedCents: number,
  declaredTipCents: number,
  transfers: readonly ActualReceiptTransfer[],
  choice: ReceiptOverpaymentChoice | null = null,
  refunds: readonly ActualReceiptRefund[] = [],
  reserved: ReceiptReservedExcess = { tipCents: 0, refundCents: 0 },
): ActualReceiptReconciliation {
  if (!safeCents(expectedCents) || !safeCents(declaredTipCents) || declaredTipCents > expectedCents) {
    throw new Error('Invalid finalized payment amount or declared tips');
  }
  if (choice !== null && choice !== 'tip' && choice !== 'refund') {
    throw new Error('Invalid excess payment disposition');
  }
  let receivedCents = 0;
  const ids = new Set<string>();
  for (const entry of transfers) {
    if (
      typeof entry.id !== 'string' ||
      !entry.id ||
      ids.has(entry.id) ||
      !safeCents(entry.amountCents) ||
      entry.amountCents <= 0 ||
      typeof entry.confirmedAt !== 'string' ||
      !entry.confirmedAt ||
      typeof entry.confirmedByPersonId !== 'string' ||
      !entry.confirmedByPersonId
    ) {
      throw new Error('Invalid or duplicated incoming payment');
    }
    ids.add(entry.id);
    if (entry.cancelledAt) continue;
    receivedCents += entry.amountCents;
    if (!safeCents(receivedCents)) throw new Error('Incoming amount exceeds monetary limit');
  }
  let refundedCents = 0;
  const refundIds = new Set<string>();
  for (const refund of refunds) {
    if (
      typeof refund.id !== 'string' ||
      !refund.id ||
      refundIds.has(refund.id) ||
      !safeCents(refund.amountCents) ||
      refund.amountCents <= 0 ||
      typeof refund.confirmedAt !== 'string' ||
      !refund.confirmedAt ||
      typeof refund.confirmedByPersonId !== 'string' ||
      !refund.confirmedByPersonId
    ) {
      throw new Error('Invalid or duplicated refund');
    }
    refundIds.add(refund.id);
    refundedCents += refund.amountCents;
    if (!safeCents(refundedCents)) throw new Error('Refund total exceeds monetary limit');
  }
  if (
    !safeCents(reserved.tipCents) ||
    !safeCents(reserved.refundCents) ||
    !safeCents(reserved.tipCents + reserved.refundCents) ||
    reserved.tipCents + reserved.refundCents > receivedCents
  ) {
    throw new Error('Previously classified excess is not covered by the transfer ledger');
  }
  const available = receivedCents - reserved.tipCents - reserved.refundCents;
  const appliedToDebtCents = Math.min(expectedCents, available);
  const outstandingCents = expectedCents - appliedToDebtCents;
  const newExcess = available - appliedToDebtCents;
  const excessCents = receivedCents - appliedToDebtCents;
  const refundable = reserved.refundCents + (choice === 'refund' ? newExcess : 0);
  if (refundedCents > refundable) {
    throw new Error('Confirmed refunds cannot exceed the refundable excess or become tips');
  }
  return {
    expectedCents,
    foodCents: expectedCents - declaredTipCents,
    declaredTipCents,
    receivedCents,
    appliedToDebtCents,
    outstandingCents,
    excessCents,
    extraTipCents: reserved.tipCents + (choice === 'tip' ? newExcess : 0),
    refundDueCents: refundable - refundedCents,
    refundedCents,
    pendingExcessCents: choice === null ? newExcess : 0,
  };
}

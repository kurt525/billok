import { describe, test, expect, vi, beforeEach } from 'vitest';
import type { Prisma } from '@/generated/prisma/client';
import {
  declareGroupPayment,
  revokeGroupPayment,
  confirmGroupPayment,
  correctGroupPayment,
  groupPaymentContact,
} from './group-payment-confirmation';
import { computeBalances } from './balance-calculator';

const pair = { groupId: 'g1', fromId: 'a', toId: 'b' };
const request = { ...pair, id: 'd1' };
const confirmation = { ...pair, id: 's1', amount: 1000, declarationId: 'd1' };
const settlement = { ...pair, id: 's1', amount: 1000, recipientConfirmed: true, confirmationRevision: 0 };
const db = {
  $queryRaw: vi.fn(),
  group: { findUnique: vi.fn() },
  groupMember: { findMany: vi.fn() },
  expense: { findMany: vi.fn() },
  settlement: { findMany: vi.fn(), findUnique: vi.fn(), create: vi.fn(), update: vi.fn() },
  groupPaymentDeclaration: {
    findUnique: vi.fn(),
    findFirst: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
  },
  activityLog: { create: vi.fn(), findFirst: vi.fn() },
  user: { findUnique: vi.fn() },
};
const tx = db as unknown as Prisma.TransactionClient;
beforeEach(() => {
  vi.resetAllMocks();
  db.group.findUnique.mockResolvedValue({ currency: 'RUB', archivedAt: null });
  db.groupMember.findMany.mockResolvedValue([
    { userId: 'a', removedAt: null },
    { userId: 'b', removedAt: null },
  ]);
  db.expense.findMany.mockResolvedValue([{ paidById: 'b', amount: 1500, shares: [{ userId: 'a', amount: 1500 }] }]);
  db.settlement.findMany.mockResolvedValue([]);
  db.groupPaymentDeclaration.create.mockResolvedValue({ ...request, settlementId: null });
  db.settlement.create.mockResolvedValue(settlement);
});
describe('group actual incoming payment', () => {
  test('sender declares only a notification; no ledger change', async () => {
    await expect(declareGroupPayment(tx, request, 'a')).resolves.toMatchObject({ id: 'd1' });
    expect(db.groupPaymentDeclaration.create).toHaveBeenCalledWith({ data: request });
    expect(db.settlement.create).not.toHaveBeenCalled();
    expect(db.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(db.expense.findMany.mock.invocationCallOrder[0]!);
  });
  test('same declaration key is idempotent and a second pending key is rejected', async () => {
    db.groupPaymentDeclaration.findUnique.mockResolvedValue({ ...request, settlementId: 's1' });
    await expect(declareGroupPayment(tx, request, 'a')).resolves.toMatchObject({ settlementId: 's1' });
    db.groupPaymentDeclaration.findUnique.mockResolvedValue(null);
    db.groupPaymentDeclaration.findFirst.mockResolvedValue({ ...request, settlementId: null });
    await expect(declareGroupPayment(tx, { ...request, id: 'd2' }, 'a')).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(db.groupPaymentDeclaration.create).not.toHaveBeenCalled();
  });
  test('rejects stale debt or sender impersonation', async () => {
    db.expense.findMany.mockResolvedValue([]);
    await expect(declareGroupPayment(tx, request, 'a')).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(declareGroupPayment(tx, request, 'b')).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
  test('recipient records actual amount, even if current debts changed; ledger once', async () => {
    db.groupPaymentDeclaration.findUnique.mockResolvedValue({ ...request, settlementId: null });
    db.expense.findMany.mockResolvedValue([]);
    await expect(confirmGroupPayment(tx, confirmation, 'b')).resolves.toEqual(settlement);
    expect(db.settlement.create).toHaveBeenCalledWith({
      data: { ...pair, id: 's1', amount: 1000, currency: 'RUB', recipientConfirmed: true },
    });
    expect(db.groupPaymentDeclaration.update).toHaveBeenCalledWith({
      where: { id: 'd1' },
      data: { settlementId: 's1' },
    });
    expect(db.expense.findMany).not.toHaveBeenCalled();
    const balances = computeBalances(
      [{ paidById: 'b', amount: 1500, shares: [{ userId: 'a', amount: 1500 }] }],
      [settlement],
    );
    expect(balances.find((p) => p.userId === 'a')?.net).toBe(-500);
  });
  test('confirmation after a guest merge preserves the original sender in history', async () => {
    db.groupPaymentDeclaration.findUnique.mockResolvedValue({
      ...request,
      settlementId: null,
      originalFromId: 'old-guest',
      originalFromName: 'Гость',
    });
    await confirmGroupPayment(tx, confirmation, 'b');
    expect(db.settlement.create).toHaveBeenCalledWith({
      data: {
        ...pair,
        id: 's1',
        amount: 1000,
        currency: 'RUB',
        recipientConfirmed: true,
        originalFromId: 'old-guest',
        originalFromName: 'Гость',
      },
    });
  });
  test('replay same confirmation returns its record; different key for same declaration cannot write twice', async () => {
    db.settlement.findUnique.mockResolvedValue(settlement);
    await expect(confirmGroupPayment(tx, confirmation, 'b')).resolves.toEqual(settlement);
    db.settlement.findUnique.mockResolvedValue(null);
    db.groupPaymentDeclaration.findUnique.mockResolvedValue({ ...request, settlementId: 's1' });
    await expect(confirmGroupPayment(tx, { ...confirmation, id: 's2' }, 'b')).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    expect(db.settlement.create).not.toHaveBeenCalled();
  });
  test('sender cannot confirm and foreign declaration cannot be attached', async () => {
    await expect(confirmGroupPayment(tx, confirmation, 'a')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    db.groupPaymentDeclaration.findUnique.mockResolvedValue({ ...request, groupId: 'other', settlementId: null });
    await expect(confirmGroupPayment(tx, confirmation, 'b')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(db.settlement.create).not.toHaveBeenCalled();
  });
  test('actual amount can be confirmed without declaration and overpayment reverses remaining debt', async () => {
    await confirmGroupPayment(tx, { ...pair, id: 's2', amount: 1700 }, 'b');
    expect(db.settlement.create).toHaveBeenCalledWith({
      data: { ...pair, id: 's2', amount: 1700, currency: 'RUB', recipientConfirmed: true },
    });
    const balances = computeBalances(
      [{ paidById: 'b', amount: 1500, shares: [{ userId: 'a', amount: 1500 }] }],
      [{ ...pair, amount: 1700 }],
    );
    expect(balances.find((p) => p.userId === 'a')?.net).toBe(200);
  });
  test('only recipient can correct, with old and new sum and revision in audit', async () => {
    db.settlement.findUnique.mockResolvedValue(settlement);
    db.settlement.update.mockResolvedValue({ ...settlement, amount: 0, confirmationRevision: 1 });
    const correction = {
      groupId: 'g1',
      settlementId: 's1',
      expectedRevision: 0,
      amount: 0,
      reason: 'Ошибочная запись',
    };
    await expect(correctGroupPayment(tx, correction, 'a')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(correctGroupPayment(tx, { ...correction, expectedRevision: 2 }, 'b')).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    await expect(correctGroupPayment(tx, correction, 'b')).resolves.toMatchObject({
      amount: 0,
      confirmationRevision: 1,
    });
    expect(db.activityLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        type: 'SETTLEMENT_CORRECTED',
        metadata: expect.objectContaining({ previousAmount: 1000, amount: 0, reason: 'Ошибочная запись' }),
      }),
    });
  });
  test('sender withdraws an unconfirmed declaration even if debts changed, with a durable replay guard', async () => {
    db.groupPaymentDeclaration.findUnique.mockResolvedValue({ ...request, settlementId: null });
    await expect(revokeGroupPayment(tx, request, 'b')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(revokeGroupPayment(tx, request, 'a')).resolves.toEqual({ success: true });
    expect(db.groupPaymentDeclaration.delete).toHaveBeenCalledWith({ where: { id: 'd1' } });
    expect(db.activityLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        entityId: 'd1',
        metadata: { declarationRevoked: true, fromId: 'a', toId: 'b' },
      }),
    });
    expect(db.expense.findMany).not.toHaveBeenCalled();
    expect(db.settlement.create).not.toHaveBeenCalled();
    db.groupPaymentDeclaration.findUnique.mockResolvedValue(null);
    db.activityLog.findFirst.mockResolvedValue({ id: 'audit' });
    await expect(revokeGroupPayment(tx, request, 'a')).resolves.toEqual({ success: true });
    await expect(declareGroupPayment(tx, request, 'a')).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(confirmGroupPayment(tx, confirmation, 'b')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(db.groupPaymentDeclaration.delete).toHaveBeenCalledOnce();
    expect(db.groupPaymentDeclaration.create).not.toHaveBeenCalled();
  });
  test('already confirmed and cross-group declarations cannot be withdrawn', async () => {
    db.groupPaymentDeclaration.findUnique.mockResolvedValue({ ...request, settlementId: 's1' });
    await expect(revokeGroupPayment(tx, request, 'a')).rejects.toMatchObject({ code: 'CONFLICT' });
    db.groupPaymentDeclaration.findUnique.mockResolvedValue({ ...request, groupId: 'other', settlementId: null });
    await expect(revokeGroupPayment(tx, request, 'a')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(db.groupPaymentDeclaration.delete).not.toHaveBeenCalled();
  });
  test('cancellation retains confirmed history and reopens original declaration with a fresh key', async () => {
    db.settlement.findUnique.mockResolvedValue(settlement);
    db.settlement.update.mockResolvedValue({ ...settlement, amount: 0, confirmationRevision: 1 });
    db.groupPaymentDeclaration.findUnique.mockResolvedValue({ ...request, settlementId: 's1', createdAt: new Date(0) });
    db.groupPaymentDeclaration.create.mockResolvedValue({ id: 'fresh' });
    const correction = { groupId: 'g1', settlementId: 's1', expectedRevision: 0, amount: 0, reason: 'Отмена' };
    await correctGroupPayment(tx, correction, 'b');
    expect(db.groupPaymentDeclaration.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        ...pair,
        createdAt: new Date(0),
        id: expect.any(String),
      }),
    });
    expect(db.groupPaymentDeclaration.create.mock.calls[0]![0].data.id).not.toBe('d1');
    expect(db.groupPaymentDeclaration.update).not.toHaveBeenCalled();
    expect(db.activityLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        metadata: expect.objectContaining({ confirmationRevoked: true, reopenedDeclarationId: 'fresh' }),
      }),
    });
    db.settlement.findUnique.mockResolvedValue({ ...settlement, amount: 0, confirmationRevision: 1 });
    await expect(
      correctGroupPayment(tx, { ...correction, expectedRevision: 1, amount: 1000 }, 'b'),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
  });
  test('cancellation never invents a declaration or duplicates a newer pending one', async () => {
    db.settlement.findUnique.mockResolvedValue(settlement);
    db.settlement.update.mockResolvedValue({ ...settlement, amount: 0, confirmationRevision: 1 });
    const correction = { groupId: 'g1', settlementId: 's1', expectedRevision: 0, amount: 0, reason: 'Отмена' };
    await correctGroupPayment(tx, correction, 'b');
    expect(db.groupPaymentDeclaration.create).not.toHaveBeenCalled();
    db.groupPaymentDeclaration.findUnique.mockResolvedValue({ ...request, settlementId: 's1' });
    db.groupPaymentDeclaration.findFirst.mockResolvedValue({ ...request, id: 'newer', settlementId: null });
    await correctGroupPayment(tx, correction, 'b');
    expect(db.groupPaymentDeclaration.create).not.toHaveBeenCalled();
    expect(db.activityLog.create).toHaveBeenLastCalledWith({
      data: expect.objectContaining({
        metadata: expect.objectContaining({ reopenedDeclarationId: 'newer' }),
      }),
    });
  });
  test('archived and foreign memberships refuse changes', async () => {
    db.group.findUnique.mockResolvedValue({ currency: 'RUB', archivedAt: new Date() });
    await expect(confirmGroupPayment(tx, confirmation, 'b')).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    db.group.findUnique.mockResolvedValue({ currency: 'RUB', archivedAt: null });
    db.groupMember.findMany.mockResolvedValue([{ userId: 'b', removedAt: null }]);
    await expect(confirmGroupPayment(tx, confirmation, 'b')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(db.settlement.create).not.toHaveBeenCalled();
  });
});

test('SBP details are private to the actual debtor with current positive debt', async () => {
  db.user.findUnique.mockResolvedValue({ name: 'Б', sbpPhone: '+79991234567', sbpBankId: 'sberbank' });
  await expect(groupPaymentContact(tx, { groupId: 'g1', toId: 'b' }, 'a')).resolves.toEqual({
    name: 'Б',
    phone: '+79991234567',
    bankId: 'sberbank',
    amount: 1500,
  });
  db.expense.findMany.mockResolvedValue([]);
  await expect(groupPaymentContact(tx, { groupId: 'g1', toId: 'b' }, 'a')).rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect(db.user.findUnique).toHaveBeenCalledOnce();
});

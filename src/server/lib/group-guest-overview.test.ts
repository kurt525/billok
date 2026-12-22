import { describe, test, expect, vi } from 'vitest';
import type { Prisma } from '@/generated/prisma/client';
import { groupGuestOverview } from './group-guest-overview';

describe('group guest personal overview', () => {
  test('only own shares, debts, receipt items and payments are exposed, not bank data of others', async () => {
    const date = new Date('2026-12-22');
    const receipt = (id: string, person: string, title: string) => ({
      id,
      extractedData: { currency: 'RUB', tax: 0, tip: 0, merchantName: title },
      createdAt: date,
      uploadedById: 'owner',
      paidById: 'owner',
      status: 'COMPLETED',
      expense: null,
      items: [
        { id: id + '-1', name: 'Суп', totalPrice: 1000, assignments: [{ userId: person, shareOfItem: 1 }] },
        { id: id + '-2', name: 'Чужое блюдо', totalPrice: 3000, assignments: [{ userId: 'other', shareOfItem: 1 }] },
      ],
    });
    const tx = {
      group: { findUniqueOrThrow: vi.fn().mockResolvedValue({ name: 'Ужин', archivedAt: null }) },
      user: { findUniqueOrThrow: vi.fn().mockResolvedValue({ name: 'Гость', sbpPhone: null, sbpBankId: null }) },
      groupMember: {
        findMany: vi.fn().mockResolvedValue([
          { userId: 'guest', removedAt: null, user: { name: 'Гость' } },
          { userId: 'owner', removedAt: null, user: { name: 'Автор' } },
        ]),
      },
      expense: {
        findMany: vi
          .fn()
          .mockResolvedValueOnce([{ paidById: 'owner', amount: 1000, shares: [{ userId: 'guest', amount: 1000 }] }])
          .mockResolvedValueOnce([]),
      },
      settlement: {
        findMany: vi
          .fn()
          .mockResolvedValueOnce([])
          .mockResolvedValueOnce([
            {
              id: 'p1',
              fromId: 'guest',
              toId: 'owner',
              amount: 250,
              settledAt: date,
              recipientConfirmed: true,
              confirmationRevision: 0,
              from: { name: 'Гость' },
              to: { name: 'Автор' },
            },
          ]),
      },
      groupPaymentDeclaration: { findMany: vi.fn().mockResolvedValue([]) },
      receipt: {
        findMany: vi
          .fn()
          .mockResolvedValue([receipt('own', 'guest', 'Мой чек'), receipt('other', 'other', 'Чужой чек')]),
      },
    };
    const view = await groupGuestOverview(tx as unknown as Prisma.TransactionClient, 'g1', 'guest');
    expect(view.receipts.map((r) => r.title)).toEqual(['Мой чек']);
    expect(view.receipts[0]!.items.map((i) => i.name)).toEqual(['Суп']);
    expect(view.debts).toEqual([{ from: 'guest', to: 'owner', amount: 1000, name: 'Автор' }]);
    expect(view.payments).toHaveLength(1);
    expect(tx.settlement.findMany.mock.calls[1]![0]).toMatchObject({
      where: { groupId: 'g1', OR: [{ fromId: 'guest' }, { toId: 'guest' }] },
    });
    // all data reads are scoped to this group; no bank details or email are selected for counterparties
    expect(tx.groupMember.findMany).toHaveBeenCalledWith({
      where: { groupId: 'g1' },
      select: { userId: true, removedAt: true, user: { select: { name: true, placeholderName: true } } },
    });
    expect(view.receipts[0]!.editableItems.map((i) => i.name)).toContain('Чужое блюдо');
    expect(JSON.stringify(view)).not.toContain('Чужой чек');
  });
});

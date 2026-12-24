import { describe, test, expect, vi } from 'vitest';
import type { Prisma } from '@/generated/prisma/client';
import {
  saveGroupReceiptOwnParts,
  saveGroupReceiptOwnTip,
  setGroupReceiptParticipants,
} from './group-receipt-participation';

function fixture() {
  const receipt = {
    id: 'r',
    groupId: 'g',
    uploadedById: 'owner',
    paidById: 'owner',
    status: 'COMPLETED',
    isGuest: false,
    extractedData: {
      currency: 'RUB',
      tax: 0,
      tip: 0,
      participantIds: ['guest'],
      declaredTotalPartsByItem: { dish: 3 },
      personalTips: { owner: 100 },
    },
    group: { currency: 'RUB', members: ['owner', 'guest', 'other'].map((userId) => ({ userId })) },
    items: [{ id: 'dish', assignments: [{ userId: 'owner', shareOfItem: 2 }] }],
  };
  const db = {
    $queryRaw: vi.fn().mockResolvedValue([{ id: 'r', archivedAt: null }]),
    receipt: { findUnique: vi.fn().mockResolvedValue(receipt), update: vi.fn() },
    expense: { findUnique: vi.fn<() => Promise<unknown>>().mockResolvedValue(null) },
    group: { findUnique: vi.fn().mockResolvedValue({ currency: 'RUB', archivedAt: null }) },
    groupMember: { findUnique: vi.fn().mockResolvedValue({ removedAt: null }) },
    receiptItemAssignment: { deleteMany: vi.fn(), createMany: vi.fn() },
  };
  return { receipt, db, tx: db as unknown as Prisma.TransactionClient };
}
const input = { groupId: 'g', receiptId: 'r', changes: [{ itemId: 'dish', expectedParts: 0, parts: 1 }] };
describe('shared group receipt participation', () => {
  test('selected guest can claim own first part only', async () => {
    const { db, tx } = fixture();
    await expect(saveGroupReceiptOwnParts(tx, input, 'guest', true)).resolves.toEqual({ success: true });
    expect(db.receiptItemAssignment.deleteMany).toHaveBeenCalledWith({
      where: { userId: 'guest', receiptItemId: { in: ['dish'] } },
    });
    expect(db.receiptItemAssignment.createMany).toHaveBeenCalledWith({
      data: [{ receiptItemId: 'dish', userId: 'guest', shareOfItem: 1 }],
    });
  });
  test('representative can save own and represented parts but cannot authorize another recipient', async () => {
    const { db, tx, receipt } = fixture();
    Object.assign(receipt.extractedData, {
      paymentGroups: [{ representativeId: 'guest', memberIds: ['guest', 'other'] }],
      declaredTotalPartsByItem: { dish: 4 },
    });
    const combined = {
      ...input,
      changes: [
        { itemId: 'dish', personId: 'guest', expectedParts: 0, parts: 1 },
        { itemId: 'dish', personId: 'other', expectedParts: 0, parts: 1 },
      ],
    };
    await expect(saveGroupReceiptOwnParts(tx, combined, 'other', false)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      saveGroupReceiptOwnParts(
        tx,
        { ...input, changes: [{ ...combined.changes[0]!, personId: 'owner' }] },
        'guest',
        true,
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      saveGroupReceiptOwnParts(
        tx,
        { ...combined, changes: [combined.changes[1]!, combined.changes[1]!] },
        'guest',
        true,
      ),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(db.receiptItemAssignment.deleteMany).not.toHaveBeenCalled();
    await expect(saveGroupReceiptOwnParts(tx, combined, 'guest', true)).resolves.toEqual({ success: true });
    expect(db.receiptItemAssignment.createMany).toHaveBeenCalledWith({
      data: [
        { receiptItemId: 'dish', userId: 'guest', shareOfItem: 1 },
        { receiptItemId: 'dish', userId: 'other', shareOfItem: 1 },
      ],
    });
    db.receiptItemAssignment.deleteMany.mockClear();
    receipt.group.members = receipt.group.members.filter((member) => member.userId !== 'other');
    await expect(saveGroupReceiptOwnParts(tx, combined, 'guest', true)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(db.receiptItemAssignment.deleteMany).not.toHaveBeenCalled();
  });
  test('unselected guest or account cannot claim selected receipt', async () => {
    const { db, tx } = fixture();
    for (const guest of [true, false])
      await expect(saveGroupReceiptOwnParts(tx, input, 'other', guest)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(db.receiptItemAssignment.deleteMany).not.toHaveBeenCalled();
  });
  test('foreign group, removed member and finalized receipt refuse claims', async () => {
    const { db, tx, receipt } = fixture();
    await expect(saveGroupReceiptOwnParts(tx, { ...input, groupId: 'foreign' }, 'guest', true)).rejects.toBeDefined();
    receipt.group.members = [{ userId: 'owner' }];
    await expect(saveGroupReceiptOwnParts(tx, input, 'guest', true)).rejects.toBeDefined();
    receipt.group.members.push({ userId: 'guest' });
    db.expense.findUnique.mockResolvedValueOnce({ id: 'expense' });
    await expect(saveGroupReceiptOwnParts(tx, input, 'guest', true)).rejects.toBeDefined();
    expect(db.receiptItemAssignment.deleteMany).not.toHaveBeenCalled();
  });
  test('overclaim and stale changes do not replace assignments', async () => {
    const { db, tx } = fixture();
    await expect(
      saveGroupReceiptOwnParts(
        tx,
        { ...input, changes: [{ itemId: 'dish', expectedParts: 0, parts: 2 }] },
        'guest',
        true,
      ),
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    await expect(
      saveGroupReceiptOwnParts(
        tx,
        { ...input, changes: [{ itemId: 'dish', expectedParts: 2, parts: 1 }] },
        'guest',
        true,
      ),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(db.receiptItemAssignment.deleteMany).not.toHaveBeenCalled();
  });
  test('only creator can select active participants and selection does not write ledger', async () => {
    const { db, tx } = fixture();
    const selection = {
      groupId: 'g',
      receiptId: 'r',
      participantIds: ['guest', 'other'],
      expectedParticipantIds: ['guest'],
    };
    await expect(setGroupReceiptParticipants(tx, selection, 'guest')).rejects.toBeDefined();
    await expect(
      setGroupReceiptParticipants(tx, { ...selection, participantIds: ['foreign'] }, 'owner'),
    ).rejects.toBeDefined();
    await expect(
      setGroupReceiptParticipants(tx, { ...selection, expectedParticipantIds: [] }, 'owner'),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(setGroupReceiptParticipants(tx, selection, 'owner')).resolves.toEqual({
      success: true,
      participantIds: ['guest', 'other'],
    });
    expect(db.receipt.update).toHaveBeenCalledTimes(1);
    expect(db.receiptItemAssignment.deleteMany).not.toHaveBeenCalled();
  });
  test('guest tip changes only own entry and unselected guest cannot add tip', async () => {
    const { db, tx } = fixture();
    await expect(
      saveGroupReceiptOwnTip(tx, { groupId: 'g', receiptId: 'r', tipCents: 50 }, 'other', true),
    ).rejects.toBeDefined();
    await expect(
      saveGroupReceiptOwnTip(tx, { groupId: 'g', receiptId: 'r', tipCents: 50 }, 'guest', true),
    ).resolves.toEqual({ success: true, tipCents: 50 });
    expect(db.receipt.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { extractedData: expect.objectContaining({ personalTips: { owner: 100, guest: 50 } }) },
      }),
    );
  });
});

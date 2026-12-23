import ruErrors from '../../../../messages/ru/errors.json';
import { describe, test, expect, vi, beforeEach } from 'vitest';

vi.mock('next/headers', () => ({
  cookies: vi.fn().mockResolvedValue({ get: vi.fn().mockReturnValue(null) }),
}));
vi.mock('@/server/auth', () => ({ auth: vi.fn() }));

const mockDb = {
  user: { findUnique: vi.fn() },
  group: { findUnique: vi.fn() },
  groupMember: { findUnique: vi.fn(), findMany: vi.fn(), count: vi.fn() },
  expense: { findMany: vi.fn() },
  settlement: { findUnique: vi.fn(), findMany: vi.fn(), create: vi.fn(), update: vi.fn(), deleteMany: vi.fn() },
  groupPaymentDeclaration: {
    findMany: vi.fn(),
    findFirst: vi.fn(),
    findUnique: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
  },
  activityLog: { create: vi.fn(), findFirst: vi.fn() },
  $transaction: vi.fn(),
  $queryRaw: vi.fn(),
};
vi.mock('@/server/db', () => ({ db: mockDb }));
vi.mock('@/server/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

async function caller(userId: string, impersonating = false) {
  const { settlementsRouter } = await import('./settlements');
  const ctx = {
    session: { user: { id: userId } },
    db: mockDb,
    headers: new Headers(),
    impersonating: impersonating ? { adminId: 'owner' } : null,
  };
  return settlementsRouter.createCaller(ctx as unknown as Parameters<typeof settlementsRouter.createCaller>[0]);
}

function asRole(role: 'OWNER' | 'ADMIN' | 'MEMBER', userId: string) {
  mockDb.groupMember.findUnique.mockResolvedValue({ role, userId, groupId: 'g1' });
}

const payment = { id: 's1', groupId: 'g1', fromId: 'bob', toId: 'alice', amount: 50000, currency: 'RUB' };

beforeEach(() => {
  vi.resetAllMocks();
  // protectedProcedure looks the caller up; groupMemberProcedure checks membership.
  mockDb.user.findUnique.mockResolvedValue({ suspendedAt: null });
  mockDb.group.findUnique.mockResolvedValue({ archivedAt: null, currency: 'RUB' });
  // The transaction's lock on the group row (#289) finds it active unless a test says otherwise
  mockDb.$queryRaw.mockResolvedValue([{ archivedAt: null }]);
  mockDb.settlement.findUnique.mockResolvedValue(payment);
  mockDb.settlement.deleteMany.mockResolvedValue({ count: 1 });
  // Nobody in a payment was removed from the group unless a test says so (#284)
  mockDb.groupMember.findMany.mockResolvedValue([]);
  mockDb.$transaction.mockImplementation(async (arg: unknown) =>
    typeof arg === 'function' ? arg(mockDb) : Promise.all(arg as Promise<unknown>[]),
  );
});

describe('settlements.list', () => {
  test("includes each person's email, so a member who never set a name isn't shown as Unknown", async () => {
    asRole('MEMBER', 'bob');
    mockDb.settlement.findMany.mockResolvedValue([]);
    const api = await caller('bob');

    await api.list({ groupId: 'g1' });

    const { include } = mockDb.settlement.findMany.mock.calls[0]![0];
    expect(include.from.select).toMatchObject({ name: true, email: true });
    expect(include.to.select).toMatchObject({ name: true, email: true });
  });
});

// #261: a mistaken payment could not be removed, so it skewed balances for good
describe('settlements.delete', () => {
  test('the payer can delete their payment, and the deletion is logged', async () => {
    asRole('MEMBER', 'bob');
    const api = await caller('bob');

    await expect(api.delete({ groupId: 'g1', settlementId: 's1' })).resolves.toEqual({ success: true });

    expect(mockDb.settlement.deleteMany).toHaveBeenCalledWith({
      where: { id: 's1', groupId: 'g1', recipientConfirmed: false, fromId: 'bob', toId: 'alice' },
    });
    expect(mockDb.activityLog.create).toHaveBeenCalledWith({
      data: {
        groupId: 'g1',
        userId: 'bob',
        type: 'SETTLEMENT_DELETED',
        entityId: 's1',
        metadata: { fromId: 'bob', toId: 'alice', amount: 50000, currency: 'RUB' },
      },
    });
  });

  test.each(['OWNER', 'ADMIN'] as const)('a group %s can delete someone else’s payment', async (role) => {
    asRole(role, 'carol');
    const api = await caller('carol');

    await expect(api.delete({ groupId: 'g1', settlementId: 's1' })).resolves.toEqual({ success: true });
    expect(mockDb.settlement.deleteMany).toHaveBeenCalled();
  });

  test('a member who did not pay cannot delete the payment, even as its recipient', async () => {
    asRole('MEMBER', 'alice');
    const api = await caller('alice');

    await expect(api.delete({ groupId: 'g1', settlementId: 's1' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mockDb.settlement.deleteMany).not.toHaveBeenCalled();
    expect(mockDb.activityLog.create).not.toHaveBeenCalled();
  });

  test('an archived group refuses the deletion', async () => {
    asRole('OWNER', 'carol');
    mockDb.group.findUnique.mockResolvedValue({ archivedAt: new Date() });
    const api = await caller('carol');

    await expect(api.delete({ groupId: 'g1', settlementId: 's1' })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(mockDb.settlement.deleteMany).not.toHaveBeenCalled();
  });

  test('a payment from another group is not found', async () => {
    asRole('OWNER', 'carol');
    mockDb.settlement.findUnique.mockResolvedValue({ ...payment, groupId: 'other' });
    const api = await caller('carol');

    await expect(api.delete({ groupId: 'g1', settlementId: 's1' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(mockDb.settlement.deleteMany).not.toHaveBeenCalled();
  });

  test('a missing payment is not found', async () => {
    asRole('OWNER', 'carol');
    mockDb.settlement.findUnique.mockResolvedValue(null);
    const api = await caller('carol');

    await expect(api.delete({ groupId: 'g1', settlementId: 's1' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  test('a payment deleted by someone else in the meantime is not found and logs nothing', async () => {
    asRole('MEMBER', 'bob');
    mockDb.settlement.deleteMany.mockResolvedValue({ count: 0 });
    const api = await caller('bob');

    await expect(api.delete({ groupId: 'g1', settlementId: 's1' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(mockDb.activityLog.create).not.toHaveBeenCalled();
  });
});

describe('TASK-BILLOK-027: legacy sender endpoint is closed', () => {
  test.each(['MEMBER', 'ADMIN', 'OWNER'] as const)(
    'refuses direct recording by %s even with explicit parties',
    async (role) => {
      asRole(role, 'bob');
      const api = await caller('bob');
      await expect(api.create({ groupId: 'g1', fromId: 'bob', toId: 'alice', amount: 500 })).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: ruErrors.groupPaymentRecipientOnly,
      });
      expect(mockDb.settlement.create).not.toHaveBeenCalled();
      expect(mockDb.activityLog.create).not.toHaveBeenCalled();
    },
  );
  test.each(['USD', 'eur', 'GBP'])('refuses foreign currency %s before any write', async (currency) => {
    asRole('MEMBER', 'bob');
    await expect(
      (await caller('bob')).create({ groupId: 'g1', toId: 'alice', amount: 500, currency }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(mockDb.settlement.create).not.toHaveBeenCalled();
  });
  test('refuses a manual exchange rate', async () => {
    asRole('MEMBER', 'bob');
    const api = await caller('bob');
    await expect(
      api.create({ groupId: 'g1', toId: 'alice', amount: 500, currency: 'RUB', exchangeRate: 2 } as never),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });
  test('a confirmed payment cannot be deleted by anyone, including administrator or recipient', async () => {
    mockDb.settlement.findUnique.mockResolvedValue({ ...payment, recipientConfirmed: true });
    for (const id of ['bob', 'alice', 'carol']) {
      asRole('OWNER', id);
      await expect((await caller(id)).delete({ groupId: 'g1', settlementId: 's1' })).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
    }
    expect(mockDb.settlement.deleteMany).not.toHaveBeenCalled();
  });
  test('a group archived during a legacy deletion refuses the operation', async () => {
    asRole('MEMBER', 'bob');
    mockDb.$queryRaw.mockResolvedValue([{ archivedAt: new Date() }]);
    await expect((await caller('bob')).delete({ groupId: 'g1', settlementId: 's1' })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: ruErrors.archivedDeletePayment,
    });
    expect(mockDb.settlement.deleteMany).not.toHaveBeenCalled();
  });
});

describe('recipient confirmation route under group lock', () => {
  const id = '00000000-0000-4000-8000-000000000001';
  beforeEach(() => {
    asRole('MEMBER', 'alice');
    mockDb.groupMember.findMany.mockResolvedValue([
      { userId: 'alice', removedAt: null },
      { userId: 'bob', removedAt: null },
    ]);
    mockDb.settlement.findUnique.mockResolvedValue(null);
    mockDb.settlement.create.mockResolvedValue({ ...payment, id, recipientConfirmed: true });
    mockDb.groupPaymentDeclaration.findFirst.mockResolvedValue(null);
  });
  test('recipient records exact kopecks, never an FX amount, after group and membership locks', async () => {
    await (await caller('alice')).confirm({ groupId: 'g1', fromId: 'bob', id, amount: 505 });
    expect(mockDb.$queryRaw.mock.calls[0]![0].join('?')).toContain('FOR NO KEY UPDATE');
    expect(mockDb.groupMember.findMany.mock.invocationCallOrder[0]).toBeGreaterThan(
      mockDb.$queryRaw.mock.invocationCallOrder[0]!,
    );
    expect(mockDb.settlement.create.mock.invocationCallOrder[0]).toBeGreaterThan(
      mockDb.groupMember.findMany.mock.invocationCallOrder[0]!,
    );
    expect(mockDb.settlement.create).toHaveBeenCalledWith({
      data: { groupId: 'g1', fromId: 'bob', toId: 'alice', id, amount: 505, currency: 'RUB', recipientConfirmed: true },
    });
  });
  test.each([
    { currency: 'USD', archivedAt: null },
    { currency: 'RUB', archivedAt: new Date() },
  ])('rejects archived or non-RUB group under lock', async (group) => {
    mockDb.group.findUnique.mockResolvedValue(group);
    await expect(
      (await caller('alice')).confirm({ groupId: 'g1', fromId: 'bob', id, amount: 505 }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(mockDb.settlement.create).not.toHaveBeenCalled();
  });
  test('rejects non-member and self-payment', async () => {
    mockDb.groupMember.findMany.mockResolvedValue([{ userId: 'alice', removedAt: null }]);
    const api = await caller('alice');
    await expect(api.confirm({ groupId: 'g1', fromId: 'bob', id, amount: 505 })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(api.confirm({ groupId: 'g1', fromId: 'alice', id, amount: 505 })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    expect(mockDb.settlement.create).not.toHaveBeenCalled();
  });
  test('rejects supplied recipient, amount on declaration and currency override', async () => {
    const api = await caller('alice');
    await expect(
      api.confirm({ groupId: 'g1', fromId: 'bob', id, amount: 505, toId: 'carol' } as never),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(
      api.confirm({ groupId: 'g1', fromId: 'bob', id, amount: 505, currency: 'USD' } as never),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(api.declare({ groupId: 'g1', toId: 'bob', id, amount: 505 } as never)).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    expect(mockDb.settlement.create).not.toHaveBeenCalled();
    expect(mockDb.groupPaymentDeclaration.create).not.toHaveBeenCalled();
  });
});

describe('TASK-BILLOK-027: scoped account payment routes', () => {
  const id = '00000000-0000-4000-8000-000000000001';
  const base = { groupId: 'g1', id };
  beforeEach(() => {
    asRole('MEMBER', 'bob');
    mockDb.groupMember.findMany.mockResolvedValue([
      { userId: 'alice', removedAt: null },
      { userId: 'bob', removedAt: null },
    ]);
    mockDb.expense.findMany.mockResolvedValue([
      { paidById: 'alice', amount: 505, shares: [{ userId: 'bob', amount: 505 }] },
    ]);
    mockDb.settlement.findMany.mockResolvedValue([]);
    mockDb.groupPaymentDeclaration.create.mockResolvedValue({ ...base, fromId: 'bob', toId: 'alice' });
  });
  test('declaration is scoped to the signed in sender, and history query does not expose other pairs', async () => {
    const api = await caller('bob');
    await api.declare({ ...base, toId: 'alice' });
    expect(mockDb.groupPaymentDeclaration.create).toHaveBeenCalledWith({
      data: { ...base, fromId: 'bob', toId: 'alice' },
    });
    mockDb.groupPaymentDeclaration.findMany.mockResolvedValue([]);
    await expect(api.declarations({ groupId: 'g1' })).resolves.toEqual([]);
    expect(mockDb.groupPaymentDeclaration.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { groupId: 'g1', OR: [{ fromId: 'bob' }, { toId: 'bob' }] } }),
    );
    expect(mockDb.settlement.create).not.toHaveBeenCalled();
  });
  test('withdrawal uses the session sender and rejects even a group owner acting for someone else', async () => {
    mockDb.groupPaymentDeclaration.findUnique.mockResolvedValue({
      ...base,
      fromId: 'bob',
      toId: 'alice',
      settlementId: null,
    });
    await expect((await caller('alice')).revoke({ ...base, toId: 'bob' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      (await caller('bob')).revoke({ ...base, toId: 'alice', fromId: 'alice' } as never),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(mockDb.groupPaymentDeclaration.delete).not.toHaveBeenCalled();
    await expect((await caller('bob')).revoke({ ...base, toId: 'alice' })).resolves.toEqual({ success: true });
    expect(mockDb.groupPaymentDeclaration.delete).toHaveBeenCalledWith({ where: { id } });
  });
  test('contact is visible to current debtor only', async () => {
    mockDb.user.findUnique
      .mockResolvedValueOnce({ suspendedAt: null })
      .mockResolvedValueOnce({ name: 'Алиса', sbpPhone: '79991234567', sbpBankId: 'bank' });
    await expect((await caller('bob')).recipientContact({ groupId: 'g1', toId: 'alice' })).resolves.toEqual({
      name: 'Алиса',
      phone: '79991234567',
      bankId: 'bank',
      amount: 505,
    });
    await expect((await caller('alice')).recipientContact({ groupId: 'g1', toId: 'bob' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
  });
  test('confirmation resolves the supplied declaration; correction only by recipient', async () => {
    const declarationId = '00000000-0000-4000-8000-000000000002';
    mockDb.settlement.findUnique.mockResolvedValue(null);
    mockDb.groupPaymentDeclaration.findUnique.mockResolvedValue({
      id: declarationId,
      groupId: 'g1',
      fromId: 'bob',
      toId: 'alice',
      settlementId: null,
    });
    mockDb.settlement.create.mockResolvedValue({ ...payment, id, recipientConfirmed: true, confirmationRevision: 0 });
    await (await caller('alice')).confirm({ ...base, fromId: 'bob', amount: 505, declarationId });
    expect(mockDb.groupPaymentDeclaration.update).toHaveBeenCalledWith({
      where: { id: declarationId },
      data: { settlementId: id },
    });
    mockDb.settlement.findUnique.mockResolvedValue({ ...payment, recipientConfirmed: true, confirmationRevision: 0 });
    mockDb.settlement.update.mockResolvedValue({ ...payment, amount: 0, confirmationRevision: 1 });
    const correction = {
      groupId: 'g1',
      settlementId: 's1',
      expectedRevision: 0,
      amount: 0,
      reason: 'Ошибочный перевод',
    };
    await expect((await caller('bob')).correct(correction)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await (await caller('alice')).correct(correction);
    expect(mockDb.settlement.update).toHaveBeenCalledWith({
      where: { id: 's1' },
      data: { amount: 0, confirmationRevision: { increment: 1 } },
    });
  });
  test('impersonation never grants financial actions or private contact', async () => {
    mockDb.user.findUnique.mockResolvedValue({ suspendedAt: null, email: 'bob@qa.billok.ru' });
    const api = await caller('bob', true);
    for (const action of [
      () => api.declare({ ...base, toId: 'alice' }),
      () => api.revoke({ ...base, toId: 'alice' }),
      () => api.confirm({ ...base, fromId: 'alice', amount: 505 }),
      () => api.correct({ groupId: 'g1', settlementId: 's1', expectedRevision: 0, amount: 0, reason: 'Ошибка' }),
      () => api.recipientContact({ groupId: 'g1', toId: 'alice' }),
      () => api.declarations({ groupId: 'g1' }),
    ])
      await expect(action()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mockDb.settlement.create).not.toHaveBeenCalled();
    expect(mockDb.groupPaymentDeclaration.create).not.toHaveBeenCalled();
    expect(mockDb.settlement.update).not.toHaveBeenCalled();
  });
  test('internal historical transfer is retained even if not marked recipient-confirmed', async () => {
    mockDb.settlement.findUnique.mockResolvedValue({
      ...payment,
      fromId: 'bob',
      toId: 'bob',
      recipientConfirmed: false,
    });
    await expect((await caller('bob')).delete({ groupId: 'g1', settlementId: 's1' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(mockDb.settlement.deleteMany).not.toHaveBeenCalled();
  });
});

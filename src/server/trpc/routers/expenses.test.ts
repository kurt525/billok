import ruErrors from '../../../../messages/ru/errors.json';
import { describe, test, expect, vi, beforeEach } from 'vitest';

vi.mock('next/headers', () => ({
  cookies: vi.fn().mockResolvedValue({ get: vi.fn().mockReturnValue(null) }),
}));
vi.mock('@/server/auth', () => ({ auth: vi.fn() }));

const mockDb = {
  user: { findUnique: vi.fn() },
  group: { findUnique: vi.fn() },
  groupMember: { findUnique: vi.fn(), findFirst: vi.fn(), count: vi.fn() },
  expense: { findUnique: vi.fn(), findMany: vi.fn(), create: vi.fn(), update: vi.fn(), delete: vi.fn() },
  expenseShare: { findMany: vi.fn(), deleteMany: vi.fn(), createMany: vi.fn() },
  activityLog: { create: vi.fn() },
  $transaction: vi.fn(),
  $queryRaw: vi.fn(),
};
vi.mock('@/server/db', () => ({ db: mockDb }));
vi.mock('@/server/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

async function caller() {
  const { expensesRouter } = await import('./expenses');
  const ctx = { session: { user: { id: 'u1' } }, db: mockDb, headers: new Headers(), impersonating: null };
  return expensesRouter.createCaller(ctx as unknown as Parameters<typeof expensesRouter.createCaller>[0]);
}

const scannedReceipt = {
  id: 'r1',
};

beforeEach(() => {
  vi.clearAllMocks();
  mockDb.user.findUnique.mockResolvedValue({ suspendedAt: null });
  mockDb.groupMember.findUnique.mockResolvedValue({ role: 'MEMBER', userId: 'u1', groupId: 'g1' });
  // Answers like Prisma: the receipt comes back only when the query includes or selects it
  mockDb.expense.findUnique.mockImplementation(
    async (args: { include?: Record<string, unknown>; select?: Record<string, unknown> }) => ({
      id: 'e1',
      groupId: 'g1',
      receiptId: 'r1',
      ...(args.include?.receipt || args.select?.receipt ? { receipt: scannedReceipt } : {}),
    }),
  );
});

describe('Issue 3.2: expenses in own group only, no per-owner creation quota', () => {
  test('cannot list, read or create expenses in a group without active membership', async () => {
    mockDb.groupMember.findUnique.mockResolvedValue(null);
    const api = await caller();
    await expect(api.list({ groupId: 'foreign' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(api.get({ groupId: 'foreign', expenseId: 'e1' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(
      api.create({
        groupId: 'foreign',
        title: ruErrors.signInRequired,
        amount: 101,
        paidById: 'u1',
        splitMode: 'EQUAL',
        shares: [{ userId: 'u1', amount: 101 }],
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mockDb.expense.findMany).not.toHaveBeenCalled();
    expect(mockDb.expense.findUnique).not.toHaveBeenCalled();
    expect(mockDb.expense.create).not.toHaveBeenCalled();
    expect(mockDb.group.findUnique).not.toHaveBeenCalled();
  });

  test('different authenticated members can create their own successive exact RUB expenses', async () => {
    mockDb.group.findUnique.mockResolvedValue({ archivedAt: null, currency: 'RUB' });
    mockDb.$queryRaw.mockResolvedValue([{ archivedAt: null }]);
    mockDb.groupMember.findFirst.mockResolvedValue({ userId: 'u1' });
    mockDb.groupMember.count.mockResolvedValue(1);
    mockDb.$transaction.mockImplementation(async (fn: (tx: typeof mockDb) => unknown) => fn(mockDb));
    mockDb.expense.create.mockImplementation(async ({ data }: { data: { title: string } }) => ({
      id: 'expense-' + data.title,
      shares: [],
    }));
    const api = await caller();
    for (let i = 0; i < 3; i++) {
      const result = await api.create({
        groupId: 'g1',
        title: 'Receipt ' + i,
        amount: 101 + i,
        paidById: 'u1',
        splitMode: 'EQUAL',
        shares: [{ userId: 'u1', amount: 101 + i }],
      });
      expect(result.id).toBe('expense-Receipt ' + i);
    }
    expect(mockDb.expense.create).toHaveBeenCalledTimes(3);
    for (const [index, [query]] of mockDb.expense.create.mock.calls.entries()) {
      expect(query.data.amount).toBe(101 + index);
      expect(query.data.currency).toBe('RUB');
      expect(query.data.addedById).toBe('u1');
      expect(query.data.shares.create).toEqual([{ userId: 'u1', amount: 101 + index, shares: 1 }]);
    }
  });

  test('expense lookup does not disclose a different group when IDs are guessed', async () => {
    mockDb.expense.findUnique.mockResolvedValue({
      id: 'foreign-expense',
      groupId: 'other-group',
      amount: 987,
    });
    const api = await caller();
    await expect(api.get({ groupId: 'g1', expenseId: 'foreign-expense' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

describe('expenses.get (#280)', () => {
  test("doesn't return private receipt metadata or image path", async () => {
    const api = await caller();
    const expense = await api.get({ groupId: 'g1', expenseId: 'e1' });
    expect(expense).not.toHaveProperty('receipt');
  });
});

// #289: each write checked archivedAt in its own statement before writing, so
// an archive that landed in between let the write through, and the group could
// end up archived with a balance nobody can settle. The check that counts now
// locks the group's row as the write's transaction starts.
describe('a group archived while a change was on its way (#289)', () => {
  // The SQL of each $queryRaw call (a tagged template, strings first)
  const rawSql = () => mockDb.$queryRaw.mock.calls.map(([strings]) => (strings as string[]).join('?'));
  const ownExpense = {
    id: 'e1',
    groupId: 'g1',
    paidById: 'u1',
    addedById: 'u1',
    amount: 1000,
    currency: 'RUB',
    expenseDate: new Date('2026-10-01T00:00:00Z'),
  };
  const newExpense = {
    groupId: 'g1',
    currency: 'RUB', // Creation now accepts only rubles.
    title: 'Dinner',
    amount: 1000,
    paidById: 'u1',
    splitMode: 'EQUAL' as const,
    shares: [{ userId: 'u1', amount: 1000 }],
  };

  beforeEach(() => {
    // The early check still sees the group active...
    mockDb.group.findUnique.mockResolvedValue({ archivedAt: null, currency: 'RUB' });
    // ...but by the time the transaction locks its row, it's archived
    mockDb.$queryRaw.mockResolvedValue([{ archivedAt: new Date() }]);
    mockDb.expense.findUnique.mockResolvedValue(ownExpense);
    mockDb.groupMember.findFirst.mockResolvedValue({ userId: 'u1' });
    mockDb.groupMember.count.mockResolvedValue(1);
    mockDb.expenseShare.findMany.mockResolvedValue([]);
    mockDb.$transaction.mockImplementation(async (fn: (tx: typeof mockDb) => unknown) => fn(mockDb));
  });

  test('rejects other currencies before writing or looking up any exchange rate', async () => {
    const api = await caller();
    await expect(api.create({ ...newExpense, currency: 'USD' })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(api.create({ ...newExpense, currency: 'eur' })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(mockDb.group.findUnique).not.toHaveBeenCalled();
    expect(mockDb.$transaction).not.toHaveBeenCalled();
  });

  test('rejects a manual exchange rate even when the currency is RUB', async () => {
    const api = await caller();
    // Cast only in this negative test: TypeScript already rejects this legacy
    // field, but the server must also reject a malformed HTTP payload.
    const invalidRequest = { ...newExpense, exchangeRate: 2 } as unknown as Parameters<typeof api.create>[0];
    await expect(api.create(invalidRequest)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(mockDb.group.findUnique).not.toHaveBeenCalled();
    expect(mockDb.expense.create).not.toHaveBeenCalled();
  });

  test('rejects adding a RUB expense into a legacy non-RUB group', async () => {
    mockDb.group.findUnique.mockResolvedValue({ archivedAt: null, currency: 'USD' });
    const api = await caller();
    await expect(api.create(newExpense)).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: ruErrors.rubOnlyGroup,
    });
    expect(mockDb.$transaction).not.toHaveBeenCalled();
  });

  test('does not create if the currency changes before the group row lock', async () => {
    mockDb.group.findUnique
      .mockResolvedValueOnce({ archivedAt: null, currency: 'RUB' })
      .mockResolvedValueOnce({ currency: 'USD' });
    mockDb.$queryRaw.mockResolvedValue([{ archivedAt: null }]);
    const api = await caller();
    await expect(api.create(newExpense)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(mockDb.$queryRaw).toHaveBeenCalledOnce();
    expect(mockDb.expense.create).not.toHaveBeenCalled();
  });

  test('creates a normal RUB expense without any conversion and defaults omitted currency', async () => {
    mockDb.$queryRaw.mockResolvedValue([{ archivedAt: null }]);
    mockDb.expense.create.mockResolvedValue({ id: 'e2', shares: [] });
    const api = await caller();
    await api.create({
      groupId: newExpense.groupId,
      title: newExpense.title,
      amount: newExpense.amount,
      paidById: newExpense.paidById,
      splitMode: newExpense.splitMode,
      shares: newExpense.shares,
    });
    expect(mockDb.expense.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          amount: 1000,
          currency: 'RUB',
        }),
      }),
    );
    const written = mockDb.expense.create.mock.calls[0]![0].data;
    expect(written).not.toHaveProperty('exchangeRate');
    expect(written).not.toHaveProperty('baseCurrencyAmount');
  });

  test('create refuses, writing nothing', async () => {
    const api = await caller();
    await expect(api.create(newExpense)).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: ruErrors.archivedAddExpense,
    });
    expect(mockDb.expense.create).not.toHaveBeenCalled();
    expect(mockDb.activityLog.create).not.toHaveBeenCalled();
  });

  test('update refuses, writing nothing', async () => {
    const api = await caller();
    await expect(
      api.update({ groupId: 'g1', expenseId: 'e1', amount: 2000, shares: [{ userId: 'u1', amount: 2000 }] }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST', message: ruErrors.archivedEditExpense });
    expect(mockDb.expenseShare.deleteMany).not.toHaveBeenCalled();
    expect(mockDb.expense.update).not.toHaveBeenCalled();
  });

  test('delete refuses, deleting nothing', async () => {
    const api = await caller();
    await expect(api.delete({ groupId: 'g1', expenseId: 'e1' })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: ruErrors.archivedDeleteExpense,
    });
    expect(mockDb.expense.delete).not.toHaveBeenCalled();
  });

  test('an active group is locked FOR SHARE inside the transaction, before the write', async () => {
    mockDb.$queryRaw.mockResolvedValue([{ archivedAt: null }]);
    mockDb.expense.create.mockResolvedValue({ id: 'e2', shares: [] });
    const api = await caller();
    await api.create(newExpense);

    expect(rawSql()).toEqual([expect.stringMatching(/FROM "Group" WHERE "id" = \? FOR SHARE/)]);
    const [locked] = mockDb.$queryRaw.mock.invocationCallOrder;
    expect(locked).toBeGreaterThan(mockDb.$transaction.mock.invocationCallOrder[0]!);
    expect(locked).toBeLessThan(mockDb.expense.create.mock.invocationCallOrder[0]!);
  });

  // Codex on #308: a write that checked its people were members before a leave
  // committed could still write them in afterwards. Checked after the group
  // lock, a leave in progress has either finished (and they're gone) or waits.
  test('create checks its people are members inside the transaction, after the lock', async () => {
    mockDb.$queryRaw.mockResolvedValue([{ archivedAt: null }]);
    mockDb.expense.create.mockResolvedValue({ id: 'e2', shares: [] });
    const api = await caller();
    await api.create(newExpense);

    const [locked] = mockDb.$queryRaw.mock.invocationCallOrder;
    expect(mockDb.groupMember.findFirst.mock.invocationCallOrder[0]).toBeGreaterThan(locked!);
    expect(mockDb.groupMember.count.mock.invocationCallOrder[0]).toBeGreaterThan(locked!);
    expect(mockDb.groupMember.count.mock.invocationCallOrder[0]).toBeLessThan(
      mockDb.expense.create.mock.invocationCallOrder[0]!,
    );
  });

  test('update checks its people are members inside the transaction, after the lock', async () => {
    mockDb.$queryRaw.mockImplementation(async (strings: string[]) =>
      strings.join('?').includes('FROM "Expense"') ? [{ paidById: 'u1', currency: 'RUB' }] : [{ archivedAt: null }],
    );
    mockDb.expense.update.mockResolvedValue({ id: 'e1' });
    const api = await caller();
    await api.update({
      groupId: 'g1',
      expenseId: 'e1',
      paidById: 'u1',
      amount: 2000,
      shares: [{ userId: 'u1', amount: 2000 }],
    });

    const [locked] = mockDb.$queryRaw.mock.invocationCallOrder;
    expect(mockDb.groupMember.findFirst.mock.invocationCallOrder[0]).toBeGreaterThan(locked!);
    expect(mockDb.groupMember.count.mock.invocationCallOrder[0]).toBeGreaterThan(locked!);
    expect(mockDb.groupMember.count.mock.invocationCallOrder[0]).toBeLessThan(
      mockDb.expenseShare.deleteMany.mock.invocationCallOrder[0]!,
    );
  });
});

// #284: a placeholder removed from the group stays in the expenses they were in, so
// editing one keeps their part theirs. But only in the part they had: making them the
// payer of an expense they had a share in would put them in something new.
describe('editing an expense a removed placeholder is in', () => {
  const rawSql = () => mockDb.$queryRaw.mock.calls.map(([strings]) => (strings as string[]).join('?'));
  const halPaid = {
    id: 'e1',
    groupId: 'g1',
    paidById: 'hal',
    addedById: 'u1',
    amount: 1000,
    currency: 'RUB',
    expenseDate: new Date('2026-10-01T00:00:00Z'),
  };
  const update = { groupId: 'g1', expenseId: 'e1', amount: 1000 };

  beforeEach(() => {
    mockDb.group.findUnique.mockResolvedValue({ archivedAt: null, currency: 'RUB' });
    mockDb.$queryRaw.mockImplementation(async (strings: string[]) =>
      strings.join('?').includes('FROM "Expense"') ? [{ paidById: 'hal', currency: 'RUB' }] : [{ archivedAt: null }],
    );
    // As the edit started; the row read under the lock says who's in it now
    mockDb.expense.findUnique.mockResolvedValue({ ...halPaid, paidById: 'u1' });
    mockDb.expenseShare.findMany.mockResolvedValue([{ userId: 'hal' }, { userId: 'u1' }]);
    mockDb.groupMember.findFirst.mockResolvedValue({ userId: 'hal' });
    // Everyone the check names is found
    mockDb.groupMember.count.mockImplementation(
      async ({ where }: { where: { userId: { in: string[] } } }) => where.userId.in.length,
    );
    mockDb.expense.update.mockResolvedValue({ id: 'e1' });
    mockDb.$transaction.mockImplementation(async (fn: (tx: typeof mockDb) => unknown) => fn(mockDb));
  });

  // Two edits at once would each check against what the other is replacing
  test('locks the expense row after the group, then reads who is in it', async () => {
    const api = await caller();
    await api.update({ ...update, paidById: 'hal', shares: [{ userId: 'u1', amount: 1000 }] });

    expect(rawSql()).toEqual([
      expect.stringMatching(/FROM "Group" WHERE "id" = \? FOR SHARE/),
      expect.stringMatching(/FROM "Expense" WHERE "id" = \? FOR NO KEY UPDATE/),
    ]);
    const lockedExpense = mockDb.$queryRaw.mock.invocationCallOrder[1]!;
    expect(mockDb.expenseShare.findMany.mock.invocationCallOrder[0]).toBeGreaterThan(lockedExpense);
    expect(mockDb.groupMember.findFirst.mock.invocationCallOrder[0]).toBeGreaterThan(lockedExpense);
  });

  test('keeps a removed payer as the payer', async () => {
    const api = await caller();
    await api.update({ ...update, paidById: 'hal', shares: [{ userId: 'u1', amount: 1000 }] });
    expect(mockDb.groupMember.findFirst).toHaveBeenCalledWith({ where: { groupId: 'g1', userId: 'hal' } });
  });

  test('a new payer must be a current member', async () => {
    const api = await caller();
    await api.update({ ...update, paidById: 'u2', shares: [{ userId: 'u1', amount: 1000 }] });
    expect(mockDb.groupMember.findFirst).toHaveBeenCalledWith({
      where: { groupId: 'g1', userId: 'u2', removedAt: null },
    });
  });

  test('a share may be a current member, or someone removed who had one', async () => {
    const api = await caller();
    await api.update({ ...update, shares: [{ userId: 'hal', amount: 1000 }] });
    expect(mockDb.groupMember.count).toHaveBeenCalledWith({
      where: { groupId: 'g1', userId: { in: ['hal'] }, OR: [{ removedAt: null }, { userId: { in: ['hal', 'u1'] } }] },
    });
  });
});

describe('RUB-only expense editing API', () => {
  const ownExpense = {
    id: 'e1',
    groupId: 'g1',
    paidById: 'u1',
    addedById: 'u1',
    amount: 1000,
    currency: 'RUB',
    expenseDate: new Date('2026-10-01T00:00:00Z'),
  };

  beforeEach(() => {
    mockDb.group.findUnique.mockResolvedValue({ archivedAt: null, currency: 'RUB' });
    mockDb.expense.findUnique.mockResolvedValue(ownExpense);
    mockDb.$queryRaw.mockImplementation(async (strings: string[]) =>
      strings.join('?').includes('FROM "Expense"') ? [{ paidById: 'u1', currency: 'RUB' }] : [{ archivedAt: null }],
    );
    mockDb.expenseShare.findMany.mockResolvedValue([{ userId: 'u1' }]);
    mockDb.groupMember.count.mockResolvedValue(1);
    mockDb.expense.update.mockResolvedValue({ id: 'e1' });
    mockDb.$transaction.mockImplementation(async (fn: (tx: typeof mockDb) => unknown) => fn(mockDb));
  });

  test('rejects currency changes and manual rates at the API boundary', async () => {
    const api = await caller();
    for (const invalid of [{ currency: 'USD' }, { currency: 'RUB' }, { exchangeRate: 1.5 }]) {
      const payload = { groupId: 'g1', expenseId: 'e1', ...invalid } as unknown as Parameters<typeof api.update>[0];
      await expect(api.update(payload)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    }
    expect(mockDb.group.findUnique).not.toHaveBeenCalled();
    expect(mockDb.expense.update).not.toHaveBeenCalled();
  });

  test('rejects editing a foreign-currency group or historical foreign-currency expense', async () => {
    const api = await caller();
    mockDb.group.findUnique.mockResolvedValueOnce({ archivedAt: null, currency: 'USD' });
    await expect(api.update({ groupId: 'g1', expenseId: 'e1', title: 'Dinner' })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: ruErrors.rubOnlyExpense,
    });
    mockDb.expense.findUnique.mockResolvedValueOnce({ ...ownExpense, currency: 'USD' });
    await expect(api.update({ groupId: 'g1', expenseId: 'e1', title: 'Dinner' })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    expect(mockDb.$transaction).not.toHaveBeenCalled();
  });

  test('rechecks group currency under transaction lock', async () => {
    mockDb.group.findUnique
      .mockResolvedValueOnce({ archivedAt: null, currency: 'RUB' })
      .mockResolvedValueOnce({ currency: 'EUR' });
    const api = await caller();
    await expect(api.update({ groupId: 'g1', expenseId: 'e1', title: 'Dinner' })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    expect(mockDb.$queryRaw).toHaveBeenCalledOnce();
    expect(mockDb.expense.update).not.toHaveBeenCalled();
  });

  test('rejects currency changing after the expense row lock', async () => {
    mockDb.$queryRaw.mockImplementation(async (strings: string[]) =>
      strings.join('?').includes('FROM "Expense"') ? [{ paidById: 'u1', currency: 'USD' }] : [{ archivedAt: null }],
    );
    const api = await caller();
    await expect(api.update({ groupId: 'g1', expenseId: 'e1', title: 'Dinner' })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    expect(mockDb.expense.update).not.toHaveBeenCalled();
  });

  test('edits a RUB amount and shares without calling FX or changing their currency', async () => {
    const api = await caller();
    await api.update({ groupId: 'g1', expenseId: 'e1', amount: 2345, shares: [{ userId: 'u1', amount: 2345 }] });
    expect(mockDb.expense.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ amount: 2345, currency: 'RUB' }),
      }),
    );
    const updatedFields = mockDb.expense.update.mock.calls[0]![0].data;
    expect(updatedFields).not.toHaveProperty('exchangeRate');
    expect(updatedFields).not.toHaveProperty('baseCurrencyAmount');
    expect(mockDb.expenseShare.createMany).toHaveBeenCalledWith({
      data: [{ expenseId: 'e1', userId: 'u1', amount: 2345, shares: 1 }],
    });
    expect(mockDb.activityLog.create).toHaveBeenCalledOnce();
  });
});

describe('TASK-BILLOK-027: preserve financial consistency of itemized receipts', () => {
  beforeEach(() => {
    mockDb.group.findUnique.mockResolvedValue({ archivedAt: null, currency: 'RUB' });
    mockDb.expense.findUnique.mockResolvedValue({
      id: 'e1',
      groupId: 'g1',
      paidById: 'u1',
      addedById: 'u1',
      amount: 1000,
      currency: 'RUB',
      receiptId: 'r1',
      splitMode: 'ITEM',
    });
    mockDb.$queryRaw.mockImplementation(async (strings: string[]) =>
      strings.join('?').includes('FROM "Expense"')
        ? [{ paidById: 'u1', currency: 'RUB', receiptId: 'r1', splitMode: 'ITEM' }]
        : [{ archivedAt: null }],
    );
    mockDb.$transaction.mockImplementation(async (fn: (tx: typeof mockDb) => unknown) => fn(mockDb));
  });
  test('refuses generic financial edits of a linked itemized receipt', async () => {
    const api = await caller();
    for (const change of [
      { amount: 2000, shares: [{ userId: 'u1', amount: 2000 }] },
      { splitMode: 'EQUAL' as const },
      { paidById: 'u2' },
    ]) {
      await expect(api.update({ groupId: 'g1', expenseId: 'e1', ...change })).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: ruErrors.receiptAlreadyHasExpense,
      });
    }
    expect(mockDb.expense.update).not.toHaveBeenCalled();
    expect(mockDb.expenseShare.deleteMany).not.toHaveBeenCalled();
  });
  test('refuses attaching arbitrary receipts directly to a generic expense', async () => {
    await expect(
      (await caller()).create({
        groupId: 'g1',
        title: 'Receipt',
        receiptId: 'foreign',
        amount: 1000,
        paidById: 'u1',
        splitMode: 'ITEM',
        shares: [{ userId: 'u1', amount: 1000 }],
      }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST', message: ruErrors.receiptNotReady });
    expect(mockDb.expense.create).not.toHaveBeenCalled();
  });
});

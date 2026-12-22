import ruErrors from '../../../../messages/ru/errors.json';
import { describe, test, expect, vi, beforeEach } from 'vitest';

vi.mock('next/headers', () => ({
  cookies: vi.fn().mockResolvedValue({ get: vi.fn().mockReturnValue(null) }),
}));
vi.mock('@/server/auth', () => ({ auth: vi.fn() }));

const mockDb = {
  user: { findUnique: vi.fn(), create: vi.fn(), update: vi.fn(), delete: vi.fn(), deleteMany: vi.fn() },
  group: {
    create: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
    findUnique: vi.fn(),
    findMany: vi.fn(),
    delete: vi.fn(),
  },
  groupMember: {
    findUnique: vi.fn(),
    findMany: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
    delete: vi.fn(),
    deleteMany: vi.fn(),
    count: vi.fn(),
  },
  groupInvite: { findUnique: vi.fn(), create: vi.fn(), updateMany: vi.fn() },
  ownerBootstrap: { findUnique: vi.fn() },
  activityLog: { create: vi.fn(), deleteMany: vi.fn(), updateMany: vi.fn() },
  expense: { count: vi.fn(), findMany: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
  expenseShare: {
    count: vi.fn(),
    findMany: vi.fn(),
    findUnique: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
    create: vi.fn(),
    delete: vi.fn(),
  },
  groupGuestLink: { deleteMany: vi.fn() },
  groupPaymentDeclaration: { count: vi.fn(), findMany: vi.fn(), updateMany: vi.fn() },
  settlement: { count: vi.fn(), findMany: vi.fn(), updateMany: vi.fn(), deleteMany: vi.fn() },
  receipt: { update: vi.fn(), updateMany: vi.fn(), findMany: vi.fn(), deleteMany: vi.fn() },
  guestSplit: { findMany: vi.fn() },
  receiptItem: { findMany: vi.fn() },
  receiptItemAssignment: {
    findMany: vi.fn(),
    findFirst: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    deleteMany: vi.fn(),
  },
  $transaction: vi.fn(),
  $queryRaw: vi.fn(),
};
vi.mock('@/server/db', () => ({ db: mockDb }));
vi.mock('@/server/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

async function caller(userId = 'owner') {
  const { groupsRouter } = await import('./groups');
  const ctx = { session: { user: { id: userId } }, db: mockDb, headers: new Headers(), impersonating: null };
  return groupsRouter.createCaller(ctx as unknown as Parameters<typeof groupsRouter.createCaller>[0]);
}

beforeEach(() => {
  vi.resetAllMocks();
  // protectedProcedure looks the caller up; groupMemberProcedure checks membership.
  mockDb.user.findUnique.mockResolvedValue({ suspendedAt: null });
  mockDb.ownerBootstrap.findUnique.mockResolvedValue({ userId: 'global-owner' });
  mockDb.groupMember.findUnique.mockResolvedValue({ role: 'OWNER', userId: 'owner', groupId: 'g1' });
  mockDb.$transaction.mockImplementation(async (arg: unknown) =>
    typeof arg === 'function' ? arg(mockDb) : Promise.all(arg as Promise<unknown>[]),
  );
  // The merge locks the target's membership row; it's there unless a test says otherwise
  mockDb.$queryRaw.mockResolvedValue([{ id: 'gm-target' }]);
  mockDb.groupMember.findMany.mockResolvedValue([]);
  mockDb.receipt.findMany.mockResolvedValue([]);
  mockDb.groupPaymentDeclaration.count.mockResolvedValue(0);
  mockDb.groupPaymentDeclaration.findMany.mockResolvedValue([]);
});

type Membership = { id: string; role: 'OWNER' | 'ADMIN' | 'MEMBER'; userId: string; groupId: string };
const member = (userId: string, role: Membership['role'], extra: object = {}) => ({
  id: `gm-${userId}`,
  role,
  userId,
  groupId: 'g1',
  ...extra,
});

// Memberships by user id as the request finds them before it locks the group (the
// middleware's check), and once it holds the lock: a transfer that commits in between
// changes them (#309)
function mockMemberships(before: Record<string, object>, after: Record<string, object> = before) {
  let locked = false;
  mockDb.$queryRaw.mockImplementation(async () => {
    locked = true;
    return [];
  });
  mockDb.groupMember.findUnique.mockImplementation(
    async ({ where }: { where: { userId_groupId: { userId: string } } }) =>
      (locked ? after : before)[where.userId_groupId.userId] ?? null,
  );
}

// #284: a placeholder can't sign in, but an admin can impersonate one
test("a removed placeholder's membership doesn't open the group", async () => {
  mockDb.groupMember.findUnique.mockResolvedValue({ ...member('owner', 'MEMBER'), removedAt: new Date() });
  mockDb.group.findUnique.mockResolvedValue({ id: 'g1', members: [] });
  const api = await caller();
  await expect(api.get({ groupId: 'g1' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
});

// Codex on #322: the list matched the caller's membership row even once removed, so an
// admin impersonating a removed placeholder saw a group tile that wouldn't open
test.each(['list', 'listArchived'] as const)(
  "%s leaves out a group the caller's membership was removed from",
  async (proc) => {
    mockDb.group.findMany.mockResolvedValue([]);
    const api = await caller();
    await api[proc]();
    expect(mockDb.group.findMany.mock.calls[0]![0].where.members).toEqual({
      some: { userId: 'owner', removedAt: null },
    });
  },
);

describe('Issue 3.2: independent groups, no artificial list cap, private membership', () => {
  test.each(['list', 'listArchived'] as const)(
    '%s returns every matching group including results after the previous 200-group cutoff',
    async (procedure) => {
      const groups = Array.from({ length: 225 }, (_, i) => ({ id: 'owned-' + i, name: 'Group ' + i }));
      mockDb.group.findMany.mockResolvedValue(groups);
      const listed = await (await caller('owner'))[procedure]();
      expect(listed).toHaveLength(225);
      expect(listed.at(-1)?.id).toBe('owned-224');
      const query = mockDb.group.findMany.mock.calls[0]![0];
      expect(query).not.toHaveProperty('take');
      expect(query.where.members.some).toEqual({ userId: 'owner', removedAt: null });
    },
  );

  test('a signed-in user can create successive groups without a per-user quota', async () => {
    mockDb.group.create.mockImplementation(async ({ data }: { data: { name: string } }) => ({
      id: 'g-' + data.name,
      ...data,
    }));
    const owner = await caller('owner');
    for (let i = 0; i < 3; i++) {
      const created = await owner.create({ name: 'Own ' + i });
      expect(created.id).toBe('g-Own ' + i);
    }
    expect(mockDb.group.create).toHaveBeenCalledTimes(3);
    for (const [index, [query]] of mockDb.group.create.mock.calls.entries()) {
      expect(query.data.members.create).toEqual({ userId: 'owner', role: 'OWNER' });
      expect(query.data.name).toBe('Own ' + index);
    }
  });

  test('another signed-in user can create their own group but never open or change a foreign one', async () => {
    mockDb.group.create.mockResolvedValue({ id: 'other-group' });
    await (await caller('outsider')).create({ name: 'My own group' });
    expect(mockDb.group.create.mock.calls[0]![0].data.members.create.userId).toBe('outsider');

    mockDb.groupMember.findUnique.mockResolvedValue(null);
    const outsider = await caller('outsider');
    await expect(outsider.get({ groupId: 'g1' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(outsider.update({ groupId: 'g1', name: 'Hijacked' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(mockDb.group.findUnique).not.toHaveBeenCalled();
    expect(mockDb.group.update).not.toHaveBeenCalled();
  });
});

describe('group and placeholder names are trimmed', () => {
  test('create refuses a group name that is only whitespace', async () => {
    const api = await caller();
    await expect(api.create({ name: '   ' })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(mockDb.group.create).not.toHaveBeenCalled();
  });

  test('create stores the group name without surrounding whitespace', async () => {
    mockDb.group.create.mockResolvedValue({ id: 'g1', name: 'Trip' });
    const api = await caller();
    await api.create({ name: '  Trip  ' });
    expect(mockDb.group.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ name: 'Trip' }) }),
    );
  });

  test('update refuses a group name that is only whitespace', async () => {
    const api = await caller();
    await expect(api.update({ groupId: 'g1', name: '   ' })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(mockDb.group.update).not.toHaveBeenCalled();
  });

  test('addPlaceholder refuses a name that is only whitespace', async () => {
    const api = await caller();
    await expect(api.addPlaceholder({ groupId: 'g1', name: '   ' })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(mockDb.user.create).not.toHaveBeenCalled();
  });

  test('addPlaceholder stores the name without surrounding whitespace', async () => {
    mockDb.user.create.mockResolvedValue({ id: 'p1', name: 'Dave' });
    const api = await caller();
    await api.addPlaceholder({ groupId: 'g1', name: '  Dave  ' });
    expect(mockDb.user.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ name: 'Dave', placeholderName: 'Dave' }) }),
    );
  });

  // #265: a group deleted between two separate writes left the new placeholder with no
  // group. One write rolls the placeholder back when its membership can't be made.
  test('addPlaceholder creates the placeholder and its membership in one write', async () => {
    mockDb.user.create.mockResolvedValue({ id: 'p1', name: 'Dave' });
    const api = await caller();
    await api.addPlaceholder({ groupId: 'g1', name: 'Dave' });
    expect(mockDb.user.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          isPlaceholder: true,
          groupMembers: { create: { groupId: 'g1' } },
          email: expect.stringMatching(/^placeholder-[a-f0-9-]{36}@placeholder\.billok\.ru$/u),
        }),
      }),
    );
    expect(mockDb.groupMember.create).not.toHaveBeenCalled();
  });

  test('renamePlaceholder refuses a name that is only whitespace', async () => {
    // The caller lookup, then the placeholder lookup: without the trim the rename would go through.
    mockDb.user.findUnique
      .mockResolvedValueOnce({ suspendedAt: null })
      .mockResolvedValueOnce({ id: 'p1', isPlaceholder: true });
    const api = await caller();
    await expect(api.renamePlaceholder({ groupId: 'g1', placeholderUserId: 'p1', name: '   ' })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    expect(mockDb.user.update).not.toHaveBeenCalled();
  });
});

// #265: "Alice" and "alice" could both be added to a group, and the expense pickers then
// showed two rows that look the same. A placeholder's name is compared with every
// member's, ignoring case and surrounding spaces, as claim sessions compare names.
describe('placeholder names are unique in the group', () => {
  const members = [
    { userId: 'owner', user: { name: 'Olivia Owner', placeholderName: null } },
    { userId: 'p1', user: { name: 'Alice', placeholderName: 'Alice' } },
  ];
  const lockIndex = () =>
    mockDb.$queryRaw.mock.calls.findIndex(([strings]) =>
      /FROM "Group" WHERE "id" = \? FOR NO KEY UPDATE/.test((strings as string[]).join('?')),
    );

  beforeEach(() => {
    mockDb.groupMember.findMany.mockResolvedValue(members);
    mockDb.user.create.mockResolvedValue({ id: 'p2', name: 'Bob' });
  });

  test.each(['alice', '  ALICE ', 'olivia owner'])(
    'addPlaceholder refuses %j, a name a member already has',
    async (name) => {
      const api = await caller();
      await expect(api.addPlaceholder({ groupId: 'g1', name })).rejects.toMatchObject({ code: 'CONFLICT' });
      expect(mockDb.user.create).not.toHaveBeenCalled();
      expect(mockDb.activityLog.create).not.toHaveBeenCalled();
    },
  );

  // Two people adding "Alice" at the same moment would each see no Alice yet
  test('addPlaceholder reads the names under the group member lock, then adds', async () => {
    const api = await caller();
    await api.addPlaceholder({ groupId: 'g1', name: 'Bob' });

    expect(lockIndex()).toBeGreaterThanOrEqual(0);
    const locked = mockDb.$queryRaw.mock.invocationCallOrder[lockIndex()]!;
    expect(mockDb.groupMember.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { groupId: 'g1' } }));
    expect(mockDb.groupMember.findMany.mock.invocationCallOrder[0]!).toBeGreaterThan(locked);
    expect(mockDb.user.create.mock.invocationCallOrder[0]!).toBeGreaterThan(locked);
  });

  // #284: a removed placeholder keeps their name, since their expenses still show it
  describe('when a removed placeholder has the name', () => {
    const hal = {
      userId: 'p9',
      removedAt: new Date('2026-10-01'),
      user: { name: 'Hal', placeholderName: 'Hal', isPlaceholder: true },
    };

    beforeEach(() => {
      mockDb.groupMember.findMany.mockResolvedValue([...members, hal]);
      mockDb.groupMember.updateMany.mockResolvedValue({ count: 1 });
    });

    test('addPlaceholder brings them back instead of adding someone new', async () => {
      const api = await caller();
      await expect(api.addPlaceholder({ groupId: 'g1', name: ' hal ' })).resolves.toEqual({
        id: 'p9',
        name: 'Hal',
        isPlaceholder: true,
        restored: true,
      });
      expect(mockDb.groupMember.updateMany).toHaveBeenCalledWith({
        where: { userId: 'p9', groupId: 'g1', removedAt: { not: null } },
        data: { removedAt: null },
      });
      expect(mockDb.user.create).not.toHaveBeenCalled();
      expect(mockDb.activityLog.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            type: 'PLACEHOLDER_CREATED',
            metadata: { placeholderName: 'Hal', placeholderUserId: 'p9', restored: true },
          }),
        }),
      );
    });

    // Only possible with names added before #265 made them unique
    test('addPlaceholder refuses a name a current member has, even if someone removed has it too', async () => {
      mockDb.groupMember.findMany.mockResolvedValue([
        hal,
        { userId: 'p8', removedAt: null, user: { name: 'hal', placeholderName: 'hal', isPlaceholder: true } },
      ]);
      const api = await caller();
      await expect(api.addPlaceholder({ groupId: 'g1', name: 'Hal' })).rejects.toMatchObject({ code: 'CONFLICT' });
      expect(mockDb.groupMember.updateMany).not.toHaveBeenCalled();
      expect(mockDb.user.create).not.toHaveBeenCalled();
    });

    test('addPlaceholder adds someone new when the removed one was merged meanwhile', async () => {
      mockDb.groupMember.updateMany.mockResolvedValue({ count: 0 });
      mockDb.user.create.mockResolvedValue({ id: 'p10', name: 'Hal' });
      const api = await caller();
      await expect(api.addPlaceholder({ groupId: 'g1', name: 'Hal' })).resolves.toEqual({
        id: 'p10',
        name: 'Hal',
        isPlaceholder: true,
        restored: false,
      });
      expect(mockDb.user.create).toHaveBeenCalled();
    });

    test('renamePlaceholder refuses it', async () => {
      mockDb.user.findUnique
        .mockResolvedValueOnce({ suspendedAt: null })
        .mockResolvedValueOnce({ id: 'p1', isPlaceholder: true });
      const api = await caller();
      await expect(
        api.renamePlaceholder({ groupId: 'g1', placeholderUserId: 'p1', name: 'HAL' }),
      ).rejects.toMatchObject({ code: 'CONFLICT' });
      expect(mockDb.user.update).not.toHaveBeenCalled();
    });
  });

  test('renamePlaceholder refuses a name another member already has', async () => {
    mockDb.user.findUnique
      .mockResolvedValueOnce({ suspendedAt: null })
      .mockResolvedValueOnce({ id: 'p3', isPlaceholder: true });
    const api = await caller();
    await expect(
      api.renamePlaceholder({ groupId: 'g1', placeholderUserId: 'p3', name: 'ALICE' }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(mockDb.user.update).not.toHaveBeenCalled();
  });

  test("renamePlaceholder reads the names under the group member lock, and lets a placeholder change its own name's case", async () => {
    mockDb.user.findUnique
      .mockResolvedValueOnce({ suspendedAt: null })
      .mockResolvedValueOnce({ id: 'p1', isPlaceholder: true });
    mockDb.user.update.mockResolvedValue({ id: 'p1', name: 'alice' });
    const api = await caller();
    await api.renamePlaceholder({ groupId: 'g1', placeholderUserId: 'p1', name: 'alice' });

    expect(mockDb.user.update).toHaveBeenCalledWith({
      where: { id: 'p1' },
      data: { placeholderName: 'alice', name: 'alice' },
    });
    expect(lockIndex()).toBeGreaterThanOrEqual(0);
    expect(mockDb.groupMember.findMany.mock.invocationCallOrder[0]!).toBeGreaterThan(
      mockDb.$queryRaw.mock.invocationCallOrder[lockIndex()]!,
    );
  });
});

describe('invites', () => {
  const inAWeek = () => new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
  const validInvite = () => ({
    usedAt: null,
    expiresAt: inAWeek(),
    group: { name: 'Ski Trip', _count: { members: 4 } },
    createdBy: { name: 'Alice', isPlaceholder: false, suspendedAt: null },
  });

  test('createInvite records who made the invite', async () => {
    mockDb.groupInvite.create.mockResolvedValue({ token: 't1' });
    const api = await caller();
    await api.createInvite({ groupId: 'g1' });
    expect(mockDb.groupInvite.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ createdById: 'owner' }) }),
    );
  });

  test('getInvite returns the group name, inviter and member count', async () => {
    mockDb.groupInvite.findUnique.mockResolvedValue(validInvite());
    const api = await caller();
    await expect(api.getInvite({ token: 't1' })).resolves.toEqual({
      groupName: 'Ski Trip',
      inviterName: 'Alice',
      memberCount: 4,
      placeholderName: null,
    });
    expect(mockDb.groupInvite.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { token: 't1' } }));
  });

  test('getInvite returns null for a token that matches no invite', async () => {
    mockDb.groupInvite.findUnique.mockResolvedValue(null);
    const api = await caller();
    await expect(api.getInvite({ token: 'nope' })).resolves.toBeNull();
  });

  test('getInvite returns null for an invite that was already used', async () => {
    mockDb.groupInvite.findUnique.mockResolvedValue({ ...validInvite(), usedAt: new Date() });
    const api = await caller();
    await expect(api.getInvite({ token: 't1' })).resolves.toBeNull();
  });

  test('getInvite returns null for an expired invite', async () => {
    mockDb.groupInvite.findUnique.mockResolvedValue({ ...validInvite(), expiresAt: new Date(Date.now() - 1000) });
    const api = await caller();
    await expect(api.getInvite({ token: 't1' })).resolves.toBeNull();
  });

  test('getInvite has no inviter for an invite made before inviters were recorded', async () => {
    mockDb.groupInvite.findUnique.mockResolvedValue({ ...validInvite(), createdBy: null });
    const api = await caller();
    await expect(api.getInvite({ token: 't1' })).resolves.toMatchObject({ groupName: 'Ski Trip', inviterName: null });
  });

  test('getInvite has no inviter once the inviter is a placeholder (a deleted account)', async () => {
    mockDb.groupInvite.findUnique.mockResolvedValue({
      ...validInvite(),
      // admin.deleteUser also suspends the account; leave that out to pin the placeholder check on its own
      createdBy: { name: 'Deleted user', isPlaceholder: true, suspendedAt: null },
    });
    const api = await caller();
    await expect(api.getInvite({ token: 't1' })).resolves.toMatchObject({ inviterName: null });
  });

  test('getInvite has no inviter while the inviter is suspended', async () => {
    mockDb.groupInvite.findUnique.mockResolvedValue({
      ...validInvite(),
      createdBy: { name: 'Mallory', isPlaceholder: false, suspendedAt: new Date() },
    });
    const api = await caller();
    await expect(api.getInvite({ token: 't1' })).resolves.toMatchObject({ inviterName: null });
  });

  test('getInvite and joinByInvite refuse a token longer than 64 characters without a lookup', async () => {
    const api = await caller();
    const token = 'x'.repeat(65);
    await expect(api.getInvite({ token })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(api.joinByInvite({ token })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(mockDb.groupInvite.findUnique).not.toHaveBeenCalled();
  });

  test('6.13.2: an invitation token never accepts a supplied actor ID or group role', async () => {
    const api = await caller('owner');
    for (const field of ['userId', 'ownerId', 'id', 'role', 'isAdmin', 'emailVerified']) {
      const forged = { token: 'valid-token', [field]: 'foreign-user-uuid' };
      await expect(api.getInvite(forged as never)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      await expect(api.joinByInvite(forged as never)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    }
    expect(mockDb.groupInvite.findUnique).not.toHaveBeenCalled();
    expect(mockDb.groupMember.create).not.toHaveBeenCalled();
    expect(mockDb.groupInvite.updateMany).not.toHaveBeenCalled();
  });

  // #276: the link would only fail once someone accepted it
  test.each([
    ['a deleted account', { suspendedAt: new Date(), isPlaceholder: true }, null],
    ['a placeholder in an archived group', { suspendedAt: null, isPlaceholder: true }, new Date()],
  ])('createInvite refuses a claim link for %s', async (_, placeholder, archivedAt) => {
    mockDb.user.findUnique.mockResolvedValueOnce({ suspendedAt: null }).mockResolvedValueOnce(placeholder);
    mockDb.group.findUnique.mockResolvedValue({ archivedAt });
    const api = await caller();
    await expect(api.createInvite({ groupId: 'g1', placeholderUserId: 'p1' })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    expect(mockDb.groupInvite.create).not.toHaveBeenCalled();
  });

  // #276: accepting a link made for a placeholder takes over their expenses and
  // payments, so the invite page says whose.
  test('getInvite names the placeholder a claim link hands over', async () => {
    mockDb.groupInvite.findUnique.mockResolvedValue({ ...validInvite(), groupId: 'g1', placeholderUserId: 'p1' });
    mockDb.user.findUnique
      .mockResolvedValueOnce({ suspendedAt: null })
      .mockResolvedValueOnce({ isPlaceholder: true, placeholderName: 'Bob', name: 'Bob' });
    mockDb.groupMember.findUnique.mockResolvedValue({ id: 'gm-p1', userId: 'p1', groupId: 'g1' });
    const api = await caller('bob');
    await expect(api.getInvite({ token: 't1' })).resolves.toMatchObject({ placeholderName: 'Bob' });
  });

  // A claim link is for that placeholder only; once they're merged or removed it's dead
  test('getInvite treats a claim link whose placeholder is gone as invalid', async () => {
    mockDb.groupInvite.findUnique.mockResolvedValue({ ...validInvite(), groupId: 'g1', placeholderUserId: 'p1' });
    mockDb.user.findUnique.mockResolvedValueOnce({ suspendedAt: null }).mockResolvedValueOnce(null);
    const api = await caller('bob');
    await expect(api.getInvite({ token: 't1' })).resolves.toBeNull();
  });

  test('joinByInvite refuses a claim link whose placeholder is gone, without joining', async () => {
    mockDb.groupInvite.findUnique.mockResolvedValue({
      id: 'i1',
      groupId: 'g1',
      usedAt: null,
      expiresAt: inAWeek(),
      placeholderUserId: 'p1',
    });
    // Merged into someone else through another link: the user row is gone
    mockDb.user.findUnique.mockImplementation(async ({ where }: { where: { id: string } }) =>
      where.id === 'p1' ? null : { suspendedAt: null, isPlaceholder: false },
    );
    mockDb.groupMember.findUnique.mockResolvedValue(null);
    mockDb.groupInvite.updateMany.mockResolvedValue({ count: 1 });
    const api = await caller('mallory');
    await expect(api.joinByInvite({ token: 't1' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(mockDb.groupMember.create).not.toHaveBeenCalled();
  });

  test('joinByInvite refuses an invite someone else redeemed first, without joining', async () => {
    mockDb.groupInvite.findUnique.mockResolvedValue({ id: 'i1', groupId: 'g1', usedAt: null, expiresAt: inAWeek() });
    mockDb.groupMember.findUnique.mockResolvedValue(null);
    // Redeemed between the lookup and the claim
    mockDb.groupInvite.updateMany.mockResolvedValue({ count: 0 });
    const api = await caller('bob');
    await expect(api.joinByInvite({ token: 't1' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(mockDb.groupInvite.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'i1', usedAt: null, expiresAt: { gte: expect.any(Date) } } }),
    );
    expect(mockDb.groupMember.create).not.toHaveBeenCalled();
  });

  // Not a member when the invite is looked up; a member by the time the claim fails
  function claimFailsAfterJoining(usedById: string) {
    mockDb.groupInvite.findUnique
      .mockResolvedValueOnce({ id: 'i1', groupId: 'g1', usedAt: null, expiresAt: inAWeek(), placeholderUserId: 'p1' })
      .mockResolvedValue({ usedById });
    mockDb.groupMember.findUnique.mockResolvedValueOnce(null).mockResolvedValue({ id: 'gm-bob', userId: 'bob' });
    mockDb.groupInvite.updateMany.mockResolvedValue({ count: 0 });
  }

  test('joinByInvite answers a second submit of the same join as already a member', async () => {
    claimFailsAfterJoining('bob');
    const api = await caller('bob');
    await expect(api.joinByInvite({ token: 't1' })).resolves.toEqual({ groupId: 'g1', alreadyMember: true });
    expect(mockDb.groupMember.create).not.toHaveBeenCalled();
  });

  // They joined through another link meanwhile, and someone else took this one (and its placeholder)
  test('joinByInvite tells someone who lost the invite to another person that it is gone, even if they joined meanwhile', async () => {
    claimFailsAfterJoining('charlie');
    const api = await caller('bob');
    await expect(api.joinByInvite({ token: 't1' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  // An admin merged the placeholder between this request's check and its merge
  test('joinByInvite does not join a first-time claimant whose placeholder went to someone else', async () => {
    mockDb.groupInvite.findUnique.mockResolvedValue({
      id: 'i1',
      groupId: 'g1',
      usedAt: null,
      expiresAt: inAWeek(),
      placeholderUserId: 'p1',
    });
    mockDb.user.findUnique.mockImplementation(async ({ where }: { where: { id: string } }) =>
      where.id === 'p1'
        ? { suspendedAt: null, isPlaceholder: true }
        : { suspendedAt: null, isPlaceholder: false, emailVerified: new Date('2026-11-01'), email: 'bob@qa.billok.ru' },
    );
    mockDb.groupMember.findUnique.mockImplementation(
      async ({ where }: { where: { userId_groupId: { userId: string } } }) =>
        where.userId_groupId.userId === 'p1' ? { id: 'gm-p1', userId: 'p1', groupId: 'g1' } : null,
    );
    mockDb.groupInvite.updateMany.mockResolvedValue({ count: 1 });
    // The merge finds the placeholder's membership already gone
    mockDb.groupMember.deleteMany.mockResolvedValue({ count: 0 });
    const api = await caller('bob');
    await expect(api.joinByInvite({ token: 't1' })).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  test('joinByInvite answers a retry of a join that already went through as already a member', async () => {
    // The first request joined them and used the invite; its answer never arrived
    mockDb.groupInvite.findUnique.mockResolvedValue({
      id: 'i1',
      groupId: 'g1',
      usedAt: new Date(),
      usedById: 'bob',
      expiresAt: inAWeek(),
    });
    mockDb.groupMember.findUnique.mockResolvedValue({ id: 'gm-bob', userId: 'bob' });
    const api = await caller('bob');
    await expect(api.joinByInvite({ token: 't1' })).resolves.toEqual({ groupId: 'g1', alreadyMember: true });
    expect(mockDb.groupInvite.updateMany).not.toHaveBeenCalled();
  });

  function memberOpensClaimLink({ claimed, usedById }: { claimed: boolean; usedById?: string }) {
    mockDb.groupInvite.findUnique
      .mockResolvedValueOnce({ id: 'i1', groupId: 'g1', usedAt: null, expiresAt: inAWeek(), placeholderUserId: 'p1' })
      .mockResolvedValue({ usedById: usedById ?? null });
    mockDb.user.findUnique.mockImplementation(async ({ where }: { where: { id: string } }) =>
      where.id === 'p1'
        ? { suspendedAt: null, isPlaceholder: true }
        : { suspendedAt: null, isPlaceholder: false, emailVerified: new Date('2026-11-01'), email: 'bob@qa.billok.ru' },
    );
    mockDb.groupMember.findUnique.mockImplementation(
      async ({ where }: { where: { userId_groupId: { userId: string } } }) => ({
        id: `gm-${where.userId_groupId.userId}`,
        userId: where.userId_groupId.userId,
        groupId: 'g1',
      }),
    );
    mockDb.groupInvite.updateMany.mockResolvedValue({ count: claimed ? 1 : 0 });
  }

  test('joinByInvite tells a member who lost a claim link to someone else that the link is gone', async () => {
    memberOpensClaimLink({ claimed: false, usedById: 'charlie' });
    const api = await caller('bob');
    await expect(api.joinByInvite({ token: 't1' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(mockDb.expense.updateMany).not.toHaveBeenCalled();
  });

  test('joinByInvite tells a member that a claim link is gone once its placeholder was merged elsewhere', async () => {
    memberOpensClaimLink({ claimed: true, usedById: 'charlie' });
    // The placeholder's user row is gone (merged through another link)
    mockDb.user.findUnique.mockImplementation(async ({ where }: { where: { id: string } }) =>
      where.id === 'p1' ? null : { suspendedAt: null, isPlaceholder: false },
    );
    const api = await caller('bob');
    await expect(api.joinByInvite({ token: 't1' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(mockDb.groupInvite.updateMany).not.toHaveBeenCalled();
  });

  test("joinByInvite answers a member's second submit of their own claim as done", async () => {
    memberOpensClaimLink({ claimed: false, usedById: 'bob' });
    const api = await caller('bob');
    await expect(api.joinByInvite({ token: 't1' })).resolves.toEqual({ groupId: 'g1', alreadyMember: true });
    expect(mockDb.expense.updateMany).not.toHaveBeenCalled();
  });

  test('joinByInvite does not hand a placeholder to a member who left before the claim went through', async () => {
    memberOpensClaimLink({ claimed: true });
    // In the group when the request starts; the merge's lock finds no membership row
    mockDb.$queryRaw.mockResolvedValue([]);
    const api = await caller('bob');
    await expect(api.joinByInvite({ token: 't1' })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(mockDb.expense.updateMany).not.toHaveBeenCalled();
    // A share lock, so a removal waits for the merge instead of slipping in after the check
    const [sql, ...values] = mockDb.$queryRaw.mock.calls.find(([strings]) =>
      (strings as string[]).join('?').includes('FROM "GroupMember"'),
    )! as [TemplateStringsArray, ...unknown[]];
    expect(sql.join('?')).toMatch(
      /FROM "GroupMember" WHERE "userId" = \? AND "groupId" = \? AND "removedAt" IS NULL FOR SHARE/,
    );
    expect(values).toEqual(['bob', 'g1']);
  });

  // The person joined through a plain link first, then the admin sent them the claim link.
  // Codex on #322: only an admin impersonating a removed placeholder has such a row (#284)
  test("joinByInvite doesn't take a removed membership as being in the group", async () => {
    mockDb.groupInvite.findUnique.mockResolvedValue({
      id: 'i1',
      groupId: 'g1',
      usedAt: null,
      usedById: null,
      expiresAt: inAWeek(),
      placeholderUserId: null,
    });
    mockDb.groupMember.findUnique.mockResolvedValue({ ...member('owner', 'MEMBER'), removedAt: new Date() });
    const api = await caller();
    await expect(api.joinByInvite({ token: 't1' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(mockDb.groupMember.create).not.toHaveBeenCalled();
    expect(mockDb.groupInvite.updateMany).not.toHaveBeenCalled();
  });

  test('joinByInvite with a claim link hands the placeholder to someone already in the group', async () => {
    mockDb.groupInvite.findUnique.mockResolvedValue({
      id: 'i1',
      groupId: 'g1',
      usedAt: null,
      expiresAt: inAWeek(),
      placeholderUserId: 'p1',
    });
    mockDb.user.findUnique.mockImplementation(async ({ where }: { where: { id: string } }) =>
      where.id === 'p1'
        ? { suspendedAt: null, isPlaceholder: true }
        : { suspendedAt: null, isPlaceholder: false, emailVerified: new Date('2026-11-01'), email: 'bob@qa.billok.ru' },
    );
    mockDb.groupMember.findUnique.mockImplementation(
      async ({ where }: { where: { userId_groupId: { userId: string } } }) => ({
        id: `gm-${where.userId_groupId.userId}`,
        userId: where.userId_groupId.userId,
        groupId: 'g1',
      }),
    );
    mockDb.groupInvite.updateMany.mockResolvedValue({ count: 1 });
    mockDb.groupMember.deleteMany.mockResolvedValue({ count: 1 });
    mockDb.expenseShare.findMany.mockResolvedValue([]);
    mockDb.receiptItem.findMany.mockResolvedValue([]);
    mockDb.groupMember.count.mockResolvedValue(0);
    const api = await caller('bob');
    await expect(api.joinByInvite({ token: 't1' })).resolves.toEqual({ groupId: 'g1', alreadyMember: true });
    expect(mockDb.groupInvite.updateMany).toHaveBeenCalled();
    expect(mockDb.groupMember.create).not.toHaveBeenCalled();
    // Not one removed from the group since the check above (#284)
    expect(mockDb.groupMember.deleteMany).toHaveBeenCalledWith({
      where: { userId: 'p1', groupId: 'g1', removedAt: null },
    });
    expect(mockDb.expense.updateMany).toHaveBeenCalledWith({
      where: { paidById: 'p1', groupId: 'g1' },
      data: { paidById: 'bob' },
    });
  });

  test('joinByInvite with a claim link joins and takes over the placeholder in one transaction', async () => {
    mockDb.groupInvite.findUnique.mockResolvedValue({
      id: 'i1',
      groupId: 'g1',
      usedAt: null,
      expiresAt: inAWeek(),
      placeholderUserId: 'p1',
    });
    mockDb.user.findUnique.mockImplementation(async ({ where }: { where: { id: string } }) =>
      where.id === 'p1'
        ? { suspendedAt: null, isPlaceholder: true }
        : { suspendedAt: null, isPlaceholder: false, emailVerified: new Date('2026-11-01'), email: 'bob@qa.billok.ru' },
    );
    // Bob isn't a member until the transaction adds him
    let bobJoined = false;
    mockDb.groupMember.create.mockImplementation(async () => (bobJoined = true));
    mockDb.groupMember.findUnique.mockImplementation(
      async ({ where }: { where: { userId_groupId: { userId: string } } }) => {
        const userId = where.userId_groupId.userId;
        return userId === 'p1' || bobJoined ? { id: `gm-${userId}`, userId, groupId: 'g1' } : null;
      },
    );
    mockDb.groupInvite.updateMany.mockResolvedValue({ count: 1 });
    mockDb.groupMember.deleteMany.mockResolvedValue({ count: 1 });
    mockDb.expenseShare.findMany.mockResolvedValue([]);
    mockDb.receiptItem.findMany.mockResolvedValue([]);
    mockDb.groupMember.count.mockResolvedValue(0);
    const api = await caller('bob');
    await expect(api.joinByInvite({ token: 't1' })).resolves.toEqual({ groupId: 'g1', alreadyMember: false });
    expect(mockDb.groupMember.create).toHaveBeenCalledWith({ data: { userId: 'bob', groupId: 'g1' } });
    expect(mockDb.groupMember.deleteMany).toHaveBeenCalledWith({
      where: { userId: 'p1', groupId: 'g1', removedAt: null },
    });
    expect(mockDb.expense.updateMany).toHaveBeenCalledWith({
      where: { paidById: 'p1', groupId: 'g1' },
      data: { paidById: 'bob' },
    });
    expect(mockDb.user.delete).toHaveBeenCalledWith({ where: { id: 'p1' } });
    expect(mockDb.$transaction).toHaveBeenCalledTimes(1);
  });

  test('getInvite allows 30 lookups a minute per user, then refuses without a lookup', async () => {
    mockDb.groupInvite.findUnique.mockResolvedValue(null);
    const api = await caller('prober');
    for (let i = 0; i < 30; i++) await api.getInvite({ token: `guess-${i}` });
    await expect(api.getInvite({ token: 'guess-30' })).rejects.toMatchObject({ code: 'TOO_MANY_REQUESTS' });
    expect(mockDb.groupInvite.findUnique).toHaveBeenCalledTimes(30);
    // Another user's budget is separate
    await expect((await caller('someone-else')).getInvite({ token: 'guess-0' })).resolves.toBeNull();
  });
});

// #260: removing a placeholder moved their shares onto each expense's payer,
// their expenses onto the acting admin, and deleted their settlements, so
// whatever they owed or were owed vanished from everyone else's balance.
// #284: one at a zero balance is marked removed instead, history and all.
describe('removing a placeholder', () => {
  // Alice (p1) paid $10.00 split with the owner, so the owner owes Alice $5.00
  const ownerOwesAlice = [
    {
      paidById: 'p1',
      amount: 1000,
      shares: [
        { userId: 'owner', amount: 500 },
        { userId: 'p1', amount: 500 },
      ],
    },
  ];
  const ownerPaidAlice = [{ fromId: 'owner', toId: 'p1', amount: 500 }];

  function setUp({
    shares = 0,
    expenses = 0,
    settlements = 0,
    target = member('p1', 'MEMBER') as object,
  }: { shares?: number; expenses?: number; settlements?: number; target?: object } = {}) {
    mockMemberships({ owner: member('owner', 'OWNER'), p1: target });
    // The caller lookup, then the target's user row
    mockDb.user.findUnique
      .mockResolvedValueOnce({ suspendedAt: null })
      .mockResolvedValueOnce({ isPlaceholder: true, name: 'Alice', placeholderName: 'Alice' });
    mockDb.expenseShare.count.mockResolvedValue(shares);
    mockDb.expense.count.mockResolvedValue(expenses);
    mockDb.settlement.count.mockResolvedValue(settlements);
    mockDb.expense.findMany.mockResolvedValue([]);
    mockDb.settlement.findMany.mockResolvedValue([]);
    mockDb.groupMember.updateMany.mockResolvedValue({ count: 1 });
    // Read by the old cleanup, which looked up the shares to move
    mockDb.expenseShare.findMany.mockResolvedValue([]);
  }

  function expectNothingChanged() {
    expect(mockDb.expenseShare.update).not.toHaveBeenCalled();
    expect(mockDb.expenseShare.create).not.toHaveBeenCalled();
    expect(mockDb.expenseShare.delete).not.toHaveBeenCalled();
    expect(mockDb.expense.updateMany).not.toHaveBeenCalled();
    expect(mockDb.settlement.deleteMany).not.toHaveBeenCalled();
    expect(mockDb.groupMember.delete).not.toHaveBeenCalled();
    expect(mockDb.groupMember.updateMany).not.toHaveBeenCalled();
    expect(mockDb.receiptItemAssignment.deleteMany).not.toHaveBeenCalled();
    expect(mockDb.user.delete).not.toHaveBeenCalled();
  }

  // Their balance would drop out of view with nobody to settle it
  test('is refused while the placeholder owes or is owed money', async () => {
    setUp({ shares: 1, expenses: 1 });
    mockDb.expense.findMany.mockResolvedValue(ownerOwesAlice);
    const api = await caller();
    await expect(api.removeMember({ groupId: 'g1', userId: 'p1' })).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: ruErrors.placeholderUnsettled.replace('{name}', 'Alice'),
    });
    expectNothingChanged();
  });

  // Moving their part onto others shifts who owes whom, so it all stays theirs
  test.each([
    ['has a share in an expense', { shares: 1 }],
    ['paid an expense', { expenses: 1 }],
    ['is in a settlement', { settlements: 1 }],
  ])('marks a settled-up placeholder who %s removed, keeping their history', async (_, history) => {
    setUp(history);
    mockDb.expense.findMany.mockResolvedValue(ownerOwesAlice);
    mockDb.settlement.findMany.mockResolvedValue(ownerPaidAlice);
    const api = await caller();
    await expect(api.removeMember({ groupId: 'g1', userId: 'p1' })).resolves.toEqual({ success: true });

    // Only if they weren't merged or removed meanwhile
    expect(mockDb.groupMember.updateMany).toHaveBeenCalledWith({
      where: { id: 'gm-p1', removedAt: null },
      data: { removedAt: expect.any(Date) },
    });
    expect(mockDb.user.delete).not.toHaveBeenCalled();
    expect(mockDb.groupMember.delete).not.toHaveBeenCalled();
    expect(mockDb.expenseShare.update).not.toHaveBeenCalled();
    expect(mockDb.expense.updateMany).not.toHaveBeenCalled();
    expect(mockDb.settlement.deleteMany).not.toHaveBeenCalled();
    // A receipt saved for later can't be finished with them in it. Ones already made into
    // expenses keep their items' people, which a merge hands over.
    const pending = { groupId: 'g1', expense: { is: null } };
    expect(mockDb.receiptItemAssignment.deleteMany).toHaveBeenCalledWith({
      where: { userId: 'p1', receiptItem: { receipt: pending } },
    });
    expect(mockDb.receipt.updateMany).toHaveBeenCalledWith({
      where: { paidById: 'p1', ...pending },
      data: { paidById: null },
    });
    expect(mockDb.activityLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          type: 'MEMBER_LEFT',
          metadata: { removedUserId: 'p1', wasPlaceholder: true },
        }),
      }),
    );
  });

  // Balance changes take the group's row lock too, so this one is final
  test('refuses removal while a payment notification involving the guest is pending', async () => {
    setUp();
    mockDb.groupPaymentDeclaration.count.mockResolvedValue(1);
    await expect((await caller()).removeMember({ groupId: 'g1', userId: 'p1' })).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
    });
    expectNothingChanged();
    expect(mockDb.groupGuestLink.deleteMany).not.toHaveBeenCalled();
  });
  test('removing a guest before the first claim prunes selected receipt participants and revokes their link', async () => {
    setUp();
    mockDb.receipt.findMany.mockResolvedValue([
      {
        id: 'r1',
        extractedData: { currency: 'RUB', tax: 0, tip: 0, participantIds: ['p1', 'owner'] },
        expense: null,
        items: [],
      },
    ]);
    await (await caller()).removeMember({ groupId: 'g1', userId: 'p1' });
    expect(mockDb.receipt.update).toHaveBeenCalledWith({
      where: { id: 'r1' },
      data: { extractedData: expect.objectContaining({ participantIds: ['owner'] }) },
    });
    expect(mockDb.groupGuestLink.deleteMany).toHaveBeenCalledWith({ where: { membershipId: 'gm-p1' } });
  });
  test('guest in a finalized payment group is history even without an expense share', async () => {
    setUp();
    mockDb.receipt.findMany.mockResolvedValue([
      {
        id: 'r1',
        extractedData: {
          currency: 'RUB',
          tax: 0,
          tip: 0,
          paymentGroups: [{ representativeId: 'owner', memberIds: ['p1', 'owner'] }],
        },
        expense: { id: 'e1' },
        items: [],
      },
    ]);
    await (await caller()).removeMember({ groupId: 'g1', userId: 'p1' });
    expect(mockDb.groupMember.updateMany).toHaveBeenCalled();
    expect(mockDb.user.delete).not.toHaveBeenCalled();
  });
  test('guest in a draft payment group must be explicitly released before removal', async () => {
    setUp();
    mockDb.receipt.findMany.mockResolvedValue([
      {
        id: 'r1',
        extractedData: {
          currency: 'RUB',
          tax: 0,
          tip: 0,
          paymentGroups: [{ representativeId: 'owner', memberIds: ['p1', 'owner'] }],
        },
        expense: null,
        items: [],
      },
    ]);
    await expect((await caller()).removeMember({ groupId: 'g1', userId: 'p1' })).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
    });
    expectNothingChanged();
  });
  test('reads the balance under the group member lock', async () => {
    setUp({ shares: 1 });
    const api = await caller();
    await api.removeMember({ groupId: 'g1', userId: 'p1' });
    expect(mockDb.expense.findMany.mock.invocationCallOrder[0]!).toBeGreaterThan(
      mockDb.$queryRaw.mock.invocationCallOrder[0]!,
    );
  });

  test('finds nobody to remove once they were merged meanwhile', async () => {
    setUp({ shares: 1 });
    mockDb.groupMember.updateMany.mockResolvedValue({ count: 0 });
    const api = await caller();
    await expect(api.removeMember({ groupId: 'g1', userId: 'p1' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(mockDb.activityLog.create).not.toHaveBeenCalled();
  });

  test('finds nobody to remove when they were removed already', async () => {
    setUp({ shares: 1, target: member('p1', 'MEMBER', { removedAt: new Date() }) });
    const api = await caller();
    await expect(api.removeMember({ groupId: 'g1', userId: 'p1' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expectNothingChanged();
  });

  test('keeps a finalized diner whose responsibility belongs to another member', async () => {
    setUp();
    mockDb.receipt.findMany.mockResolvedValue([
      {
        extractedData: { currency: 'RUB', paymentGroups: [{ representativeId: 'owner', memberIds: ['owner', 'p1'] }] },
        expense: { id: 'e1' },
        items: [{ assignments: [{ id: 'a1' }] }],
      },
    ]);
    await expect((await caller()).removeMember({ groupId: 'g1', userId: 'p1' })).resolves.toEqual({ success: true });
    expect(mockDb.user.delete).not.toHaveBeenCalled();
    expect(mockDb.groupMember.updateMany).toHaveBeenCalled();
  });

  test('refuses removal from a saved calculation group until the author changes it', async () => {
    setUp();
    mockDb.receipt.findMany.mockResolvedValue([
      {
        extractedData: { currency: 'RUB', paymentGroups: [{ representativeId: 'owner', memberIds: ['owner', 'p1'] }] },
        expense: null,
        items: [],
      },
    ]);
    await expect((await caller()).removeMember({ groupId: 'g1', userId: 'p1' })).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
    });
    expectNothingChanged();
  });

  test('deletes a placeholder who was never in an expense or payment', async () => {
    setUp();
    const api = await caller();
    await expect(api.removeMember({ groupId: 'g1', userId: 'p1' })).resolves.toEqual({ success: true });
    expect(mockDb.expense.updateMany).not.toHaveBeenCalled();
    expect(mockDb.settlement.deleteMany).not.toHaveBeenCalled();
    expect(mockDb.groupMember.updateMany).not.toHaveBeenCalled();
    // Their activity-log entries stay (the user link is cleared by the database)
    expect(mockDb.activityLog.deleteMany).not.toHaveBeenCalled();
    expect(mockDb.receiptItemAssignment.deleteMany).toHaveBeenCalledWith({ where: { userId: 'p1' } });
    expect(mockDb.activityLog.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ type: 'MEMBER_LEFT' }) }),
    );
    expect(mockDb.user.delete).toHaveBeenCalledWith({ where: { id: 'p1' } });
  });
});

// #279: members had no way to leave a group, and the server let the owner
// leave (leaving the group with nobody who can manage or delete it) and let a
// member leave while owing money (the group, and that debt, then drop out of
// their view).
describe('leaving a group', () => {
  // The owner paid $10.00 split with Bob, so Bob owes the owner $5.00.
  const bobOwesHalf = [
    {
      paidById: 'owner',
      amount: 1000,
      shares: [
        { userId: 'owner', amount: 500 },
        { userId: 'bob', amount: 500 },
      ],
    },
  ];
  const bobPaidBack = [{ fromId: 'bob', toId: 'owner', amount: 500 }];

  // The caller's user lookup, then the target's user row
  function setUp(
    caller: { userId: string; role: 'OWNER' | 'MEMBER' },
    target: { userId: string; role: 'OWNER' | 'MEMBER' },
  ) {
    mockMemberships({
      [caller.userId]: member(caller.userId, caller.role),
      [target.userId]: member(target.userId, target.role),
    });
    mockDb.user.findUnique
      .mockResolvedValueOnce({ suspendedAt: null })
      .mockResolvedValueOnce({ isPlaceholder: false, name: target.userId, placeholderName: null });
    mockDb.expense.findMany.mockResolvedValue(bobOwesHalf);
    mockDb.settlement.findMany.mockResolvedValue([]);
  }

  test("the owner can't leave", async () => {
    setUp({ userId: 'owner', role: 'OWNER' }, { userId: 'owner', role: 'OWNER' });
    mockDb.expense.findMany.mockResolvedValue([]);
    const api = await caller('owner');
    await expect(api.removeMember({ groupId: 'g1', userId: 'owner' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: ruErrors.ownerCannotLeave,
    });
    expect(mockDb.groupMember.delete).not.toHaveBeenCalled();
  });

  test.each([
    ['owes money', 'bob'],
    ['is owed money', 'owner'],
  ] as const)("a member who %s can't leave", async (_, leaver) => {
    setUp({ userId: leaver, role: 'MEMBER' }, { userId: leaver, role: 'MEMBER' });
    const api = await caller(leaver);
    await expect(api.removeMember({ groupId: 'g1', userId: leaver })).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: ruErrors.leaveWithBalance,
    });
    expect(mockDb.groupMember.delete).not.toHaveBeenCalled();
  });

  test('a member who is settled up leaves, and their history stays', async () => {
    setUp({ userId: 'bob', role: 'MEMBER' }, { userId: 'bob', role: 'MEMBER' });
    mockDb.settlement.findMany.mockResolvedValue(bobPaidBack);
    const api = await caller('bob');
    await expect(api.removeMember({ groupId: 'g1', userId: 'bob' })).resolves.toEqual({ success: true });
    expect(mockDb.groupMember.delete).toHaveBeenCalledWith({ where: { id: 'gm-bob' } });
    expect(mockDb.expense.updateMany).not.toHaveBeenCalled();
    expect(mockDb.settlement.deleteMany).not.toHaveBeenCalled();
  });

  // Removing someone else is a separate decision for the owner, who still sees the
  // balance (and the archive check names it), so it isn't held up by one.
  test('the owner can still remove a member who owes money', async () => {
    setUp({ userId: 'owner', role: 'OWNER' }, { userId: 'bob', role: 'MEMBER' });
    const api = await caller('owner');
    await expect(api.removeMember({ groupId: 'g1', userId: 'bob' })).resolves.toEqual({ success: true });
    expect(mockDb.groupMember.delete).toHaveBeenCalledWith({ where: { id: 'gm-bob' } });
  });

  // Codex on #308: a balance change that checked this member before they left
  // could commit after the balance check, leaving them gone with a balance. The
  // leave locks the group's row against those writes (they hold it FOR SHARE,
  // see lockActiveGroup) before it reads the balance and removes the membership.
  test('locks the group row before reading the balance and removing the membership', async () => {
    setUp({ userId: 'bob', role: 'MEMBER' }, { userId: 'bob', role: 'MEMBER' });
    mockDb.settlement.findMany.mockResolvedValue(bobPaidBack);
    const api = await caller('bob');
    await api.removeMember({ groupId: 'g1', userId: 'bob' });

    const lockCall = mockDb.$queryRaw.mock.calls.findIndex(([strings]) =>
      /FROM "Group" WHERE "id" = .* FOR NO KEY UPDATE/.test((strings as string[]).join('?')),
    );
    expect(lockCall).toBeGreaterThanOrEqual(0);
    const locked = mockDb.$queryRaw.mock.invocationCallOrder[lockCall]!;
    expect(locked).toBeGreaterThan(mockDb.$transaction.mock.invocationCallOrder[0]!);
    expect(locked).toBeLessThan(mockDb.expense.findMany.mock.invocationCallOrder[0]!);
    expect(locked).toBeLessThan(mockDb.groupMember.delete.mock.invocationCallOrder[0]!);
  });

  // #309: ownership can move while a removal is in flight. A transfer takes the same
  // lock, so the roles a removal decides on are read once it holds the lock.
  describe('when ownership moved after the request started', () => {
    beforeEach(() => {
      mockDb.user.findUnique
        .mockResolvedValueOnce({ suspendedAt: null })
        .mockResolvedValueOnce({ isPlaceholder: false, name: 'x', placeholderName: null });
      mockDb.expense.findMany.mockResolvedValue([]);
      mockDb.settlement.findMany.mockResolvedValue([]);
    });

    test("the new owner can't leave", async () => {
      mockMemberships(
        { owner: member('owner', 'OWNER'), bob: member('bob', 'MEMBER') },
        { owner: member('owner', 'MEMBER'), bob: member('bob', 'OWNER') },
      );
      const api = await caller('bob');
      await expect(api.removeMember({ groupId: 'g1', userId: 'bob' })).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: ruErrors.ownerCannotLeave,
      });
      expect(mockDb.groupMember.delete).not.toHaveBeenCalled();
    });

    test("the new owner can't be removed", async () => {
      mockMemberships(
        { owner: member('owner', 'OWNER'), bob: member('bob', 'MEMBER') },
        { owner: member('owner', 'ADMIN'), bob: member('bob', 'OWNER') },
      );
      const api = await caller('owner');
      await expect(api.removeMember({ groupId: 'g1', userId: 'bob' })).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: ruErrors.cannotRemoveOwner,
      });
      expect(mockDb.groupMember.delete).not.toHaveBeenCalled();
    });

    test("the former owner can't remove anyone", async () => {
      mockMemberships(
        { owner: member('owner', 'OWNER'), bob: member('bob', 'MEMBER'), carol: member('carol', 'MEMBER') },
        { owner: member('owner', 'MEMBER'), bob: member('bob', 'OWNER'), carol: member('carol', 'MEMBER') },
      );
      const api = await caller('owner');
      await expect(api.removeMember({ groupId: 'g1', userId: 'carol' })).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: ruErrors.cannotRemoveOthers,
      });
      expect(mockDb.groupMember.delete).not.toHaveBeenCalled();
    });
  });
});

// #309: an owner had no way to hand the group over, so they couldn't leave a group
// other people still use
describe('transferring ownership', () => {
  const account = { isPlaceholder: false, suspendedAt: null };

  test('6.13.2: group owner role transfer cannot also set global ownerId, JWT or arbitrary roles', async () => {
    const api = await caller('owner');
    for (const field of ['ownerId', 'userId', 'role', 'isAdmin', 'sessionSecurityVersion', 'id']) {
      await expect(
        api.transferOwnership({
          groupId: 'g1',
          newOwnerId: 'bob',
          [field]: 'foreign-user-uuid',
        } as never),
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    }
    expect(mockDb.groupMember.update).not.toHaveBeenCalled();
    expect(mockDb.ownerBootstrap.findUnique).not.toHaveBeenCalled();
  });

  test('makes a member with an account the owner, and the old owner a member', async () => {
    mockMemberships({ owner: member('owner', 'OWNER'), bob: member('bob', 'MEMBER', { user: account }) });
    const api = await caller('owner');
    await expect(api.transferOwnership({ groupId: 'g1', newOwnerId: 'bob' })).resolves.toEqual({ success: true });
    expect(mockDb.groupMember.update).toHaveBeenCalledWith({ where: { id: 'gm-bob' }, data: { role: 'OWNER' } });
    expect(mockDb.groupMember.update).toHaveBeenCalledWith({ where: { id: 'gm-owner' }, data: { role: 'MEMBER' } });
    expect(mockDb.activityLog.create).toHaveBeenCalledWith({
      data: {
        groupId: 'g1',
        userId: 'owner',
        type: 'OWNERSHIP_TRANSFERRED',
        metadata: { fromUserId: 'owner', toUserId: 'bob' },
      },
    });
  });

  // A removal or leave takes the same lock, so neither can slip in between the checks
  // and the role change (lockGroupMembers)
  test('locks the group before reading the roles and changing them', async () => {
    mockMemberships({ owner: member('owner', 'OWNER'), bob: member('bob', 'MEMBER', { user: account }) });
    const api = await caller('owner');
    await api.transferOwnership({ groupId: 'g1', newOwnerId: 'bob' });

    const lockCall = mockDb.$queryRaw.mock.calls.findIndex(([strings]) =>
      /FROM "Group" WHERE "id" = .* FOR NO KEY UPDATE/.test((strings as string[]).join('?')),
    );
    expect(lockCall).toBeGreaterThanOrEqual(0);
    const locked = mockDb.$queryRaw.mock.invocationCallOrder[lockCall]!;
    expect(locked).toBeGreaterThan(mockDb.$transaction.mock.invocationCallOrder[0]!);
    // Every membership read after the middleware's
    const reads = mockDb.groupMember.findUnique.mock.invocationCallOrder.slice(1);
    expect(reads.length).toBeGreaterThanOrEqual(2);
    for (const read of reads) expect(read).toBeGreaterThan(locked);
  });

  test.each(['MEMBER', 'ADMIN'] as const)('is refused to a group %s', async (role) => {
    mockMemberships({ owner: member('owner', role), bob: member('bob', 'MEMBER', { user: account }) });
    const api = await caller('owner');
    await expect(api.transferOwnership({ groupId: 'g1', newOwnerId: 'bob' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: ruErrors.onlyOwnerTransfers,
    });
    expect(mockDb.groupMember.update).not.toHaveBeenCalled();
  });

  // Two transfers sent at once (say to two different members) both pass the
  // middleware's check; without the check under the lock, the second would leave
  // the group with two owners
  test('is refused once the caller no longer owns the group', async () => {
    mockMemberships(
      { owner: member('owner', 'OWNER'), bob: member('bob', 'MEMBER', { user: account }) },
      { owner: member('owner', 'MEMBER'), bob: member('bob', 'MEMBER', { user: account }) },
    );
    const api = await caller('owner');
    await expect(api.transferOwnership({ groupId: 'g1', newOwnerId: 'bob' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: ruErrors.onlyOwnerTransfers,
    });
    expect(mockDb.groupMember.update).not.toHaveBeenCalled();
  });

  test('is refused to the owner themselves', async () => {
    mockMemberships({ owner: member('owner', 'OWNER', { user: account }) });
    const api = await caller('owner');
    await expect(api.transferOwnership({ groupId: 'g1', newOwnerId: 'owner' })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: ruErrors.alreadyOwner,
    });
    expect(mockDb.groupMember.update).not.toHaveBeenCalled();
  });

  test('is refused to someone not in the group', async () => {
    mockMemberships({ owner: member('owner', 'OWNER') });
    const api = await caller('owner');
    await expect(api.transferOwnership({ groupId: 'g1', newOwnerId: 'bob' })).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: ruErrors.memberNotFound,
    });
    expect(mockDb.groupMember.update).not.toHaveBeenCalled();
  });

  test.each([
    ['a placeholder', { isPlaceholder: true, suspendedAt: null }, ruErrors.ownerNeedsAccount],
    ['a suspended account', { isPlaceholder: false, suspendedAt: new Date() }, ruErrors.ownerSuspended],
  ])('is refused to %s', async (_, user, message) => {
    mockMemberships({ owner: member('owner', 'OWNER'), bob: member('bob', 'MEMBER', { user }) });
    const api = await caller('owner');
    await expect(api.transferOwnership({ groupId: 'g1', newOwnerId: 'bob' })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message,
    });
    expect(mockDb.groupMember.update).not.toHaveBeenCalled();
    expect(mockDb.activityLog.create).not.toHaveBeenCalled();
  });
});

// #309: ownership can move while a delete is in flight. A delete can't be undone, so
// the owner's role is read again once the delete holds the lock a transfer takes.
describe('deleting a group', () => {
  beforeEach(() => {
    mockDb.receipt.findMany.mockResolvedValue([]);
    mockDb.groupMember.findMany.mockResolvedValue([]);
    mockDb.guestSplit.findMany.mockResolvedValue([]);
  });

  test('the owner deletes it', async () => {
    mockMemberships({ owner: member('owner', 'OWNER') });
    const api = await caller('owner');
    await expect(api.delete({ groupId: 'g1' })).resolves.toEqual({ success: true });
    expect(mockDb.group.delete).toHaveBeenCalledWith({ where: { id: 'g1' } });
  });

  test("locks the group before reading the owner's role and deleting it", async () => {
    mockMemberships({ owner: member('owner', 'OWNER') });
    const api = await caller('owner');
    await api.delete({ groupId: 'g1' });

    const lockCall = mockDb.$queryRaw.mock.calls.findIndex(([strings]) =>
      /FROM "Group" WHERE "id" = .* FOR NO KEY UPDATE/.test((strings as string[]).join('?')),
    );
    expect(lockCall).toBeGreaterThanOrEqual(0);
    const locked = mockDb.$queryRaw.mock.invocationCallOrder[lockCall]!;
    expect(locked).toBeGreaterThan(mockDb.$transaction.mock.invocationCallOrder[0]!);
    // The read after the middleware's
    const reads = mockDb.groupMember.findUnique.mock.invocationCallOrder.slice(1);
    expect(reads.length).toBeGreaterThanOrEqual(1);
    for (const read of reads) expect(read).toBeGreaterThan(locked);
    expect(mockDb.group.delete.mock.invocationCallOrder[0]!).toBeGreaterThan(locked);
  });

  test.each(['MEMBER', 'ADMIN'] as const)('is refused to a group %s', async (role) => {
    mockMemberships({ owner: member('owner', role) });
    const api = await caller('owner');
    await expect(api.delete({ groupId: 'g1' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: ruErrors.onlyOwnerDeletesGroup,
    });
    expect(mockDb.group.delete).not.toHaveBeenCalled();
  });

  // The old owner sends a delete while handing the group over: it would otherwise
  // delete a group someone else now owns
  test('is refused once the caller has handed the group over', async () => {
    mockMemberships(
      { owner: member('owner', 'OWNER'), bob: member('bob', 'MEMBER') },
      { owner: member('owner', 'MEMBER'), bob: member('bob', 'OWNER') },
    );
    const api = await caller('owner');
    await expect(api.delete({ groupId: 'g1' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: ruErrors.onlyOwnerDeletesGroup,
    });
    expect(mockDb.group.delete).not.toHaveBeenCalled();
    expect(mockDb.receipt.deleteMany).not.toHaveBeenCalled();
  });

  // #265: the group's scanned receipts stayed behind, with their items, assignments

  test('deletes unreferenced group receipt records atomically', async () => {
    mockMemberships({ owner: member('owner', 'OWNER') });
    mockDb.receipt.findMany.mockResolvedValue([{ id: 'r1' }, { id: 'r2' }]);
    const api = await caller('owner');
    await api.delete({ groupId: 'g1' });

    expect(mockDb.receipt.findMany).toHaveBeenCalledWith({
      where: { groupId: 'g1' },
      select: { id: true },
    });
    expect(mockDb.receipt.deleteMany).toHaveBeenCalledWith({ where: { id: { in: ['r1', 'r2'] } } });
  });

  // A claim session references this receipt until its last
  // split goes (guest.deleteSplit)
  test('keeps a receipt that a Quick Split or claim session still shows', async () => {
    mockMemberships({ owner: member('owner', 'OWNER') });
    mockDb.receipt.findMany.mockResolvedValue([{ id: 'r1' }, { id: 'r2' }]);
    mockDb.guestSplit.findMany.mockResolvedValue([{ receiptId: 'r2' }]);
    const api = await caller('owner');
    await api.delete({ groupId: 'g1' });

    expect(mockDb.guestSplit.findMany).toHaveBeenCalledWith({
      where: { receiptId: { in: ['r1', 'r2'] } },
      select: { receiptId: true },
    });
    expect(mockDb.receipt.deleteMany).toHaveBeenCalledWith({ where: { id: { in: ['r1'] } } });
  });

  // Nothing new can join the group or be scanned into it once its receipts are read,
  // and a split deleted at the same moment waits for the receipt it shares
  test('locks the group and its receipts before reading them', async () => {
    mockMemberships({ owner: member('owner', 'OWNER') });
    const api = await caller('owner');
    await api.delete({ groupId: 'g1' });

    const sql = mockDb.$queryRaw.mock.calls.map(([strings]) => (strings as string[]).join('?'));
    const groupLock = sql.findIndex((q) => /FROM "Group" WHERE "id" = \? FOR UPDATE/.test(q));
    const receiptLock = sql.findIndex((q) => /FROM "Receipt" WHERE "groupId" = \?.* FOR UPDATE/.test(q));
    expect(groupLock).toBeGreaterThanOrEqual(0);
    expect(receiptLock).toBeGreaterThanOrEqual(0);
    const order = mockDb.$queryRaw.mock.invocationCallOrder;
    expect(order[receiptLock]!).toBeGreaterThan(order[groupLock]!);
    expect(mockDb.receipt.findMany.mock.invocationCallOrder[0]!).toBeGreaterThan(order[receiptLock]!);
    expect(mockDb.groupMember.findMany.mock.invocationCallOrder[0]!).toBeGreaterThan(order[groupLock]!);
  });

  // #265: placeholders can't sign in or be in another group, so once the group is gone
  // nothing can reach them
  test('deletes its placeholder members once the group is gone', async () => {
    mockMemberships({ owner: member('owner', 'OWNER') });
    mockDb.groupMember.findMany.mockResolvedValue([{ userId: 'p1' }, { userId: 'p2' }]);
    const api = await caller('owner');
    await api.delete({ groupId: 'g1' });

    expect(mockDb.groupMember.findMany).toHaveBeenCalledWith({
      where: { groupId: 'g1', user: { isPlaceholder: true } },
      select: { userId: true },
    });
    // Only ones nothing else refers to, so a placeholder that somehow is
    // can't make the delete fail
    expect(mockDb.user.deleteMany).toHaveBeenCalledWith({
      where: {
        id: { in: ['p1', 'p2'] },
        isPlaceholder: true,
        groupMembers: { none: {} },
        expensesPaid: { none: {} },
        expensesAdded: { none: {} },
        expenseShares: { none: {} },
        settlementsPaid: { none: {} },
        settlementsFor: { none: {} },
      },
    });
    expect(mockDb.user.deleteMany.mock.invocationCallOrder[0]!).toBeGreaterThan(
      mockDb.group.delete.mock.invocationCallOrder[0]!,
    );
  });
});

// #276: merging a placeholder into the member it stands for moves their
// expenses, shares and payments over, so the balance follows them.
describe('merging a placeholder into a member', () => {
  const users: Record<
    string,
    { suspendedAt: Date | null; isPlaceholder: boolean; emailVerified: Date | null; email: string; name?: string }
  > = {
    owner: {
      suspendedAt: null,
      isPlaceholder: false,
      emailVerified: new Date('2026-11-01'),
      email: 'owner@qa.billok.ru',
    },
    bob: { suspendedAt: null, isPlaceholder: false, emailVerified: new Date('2026-11-01'), email: 'bob@qa.billok.ru' },
    p1: { suspendedAt: null, isPlaceholder: true, emailVerified: null, email: 'p1@qa.billok.ru', name: 'Гость' },
    p2: { suspendedAt: null, isPlaceholder: true, emailVerified: null, email: 'p2@qa.billok.ru' },
  };
  // admin.deleteUser turns an account into a suspended placeholder that keeps its history in other groups
  const deletedAccount = { suspendedAt: new Date(), isPlaceholder: true };

  beforeEach(() => {
    mockDb.user.findUnique.mockImplementation(async ({ where }: { where: { id: string } }) => users[where.id] ?? null);
    mockDb.groupMember.findUnique.mockImplementation(
      async ({ where }: { where: { userId_groupId: { userId: string } } }) => {
        const userId = where.userId_groupId.userId;
        return { id: `gm-${userId}`, role: userId === 'owner' ? 'OWNER' : 'MEMBER', userId, groupId: 'g1' };
      },
    );
    mockDb.groupMember.deleteMany.mockResolvedValue({ count: 1 });
    mockDb.expenseShare.findMany.mockResolvedValue([]);
    mockDb.receiptItem.findMany.mockResolvedValue([]);
    mockDb.groupMember.count.mockResolvedValue(0);
  });

  function expectNothingMoved() {
    expect(mockDb.expenseShare.update).not.toHaveBeenCalled();
    expect(mockDb.expense.updateMany).not.toHaveBeenCalled();
    expect(mockDb.settlement.updateMany).not.toHaveBeenCalled();
    expect(mockDb.settlement.deleteMany).not.toHaveBeenCalled();
    expect(mockDb.user.delete).not.toHaveBeenCalled();
  }

  test('Issue 6.12.5: global owner ID cannot become a removable placeholder even if a flag is forged', async () => {
    const api = await caller('owner');
    mockDb.ownerBootstrap.findUnique.mockResolvedValue({ userId: 'p1' });
    await expect(
      api.mergePlaceholder({
        groupId: 'g1',
        placeholderUserId: 'p1',
        realUserId: 'bob',
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mockDb.ownerBootstrap.findUnique).toHaveBeenCalledWith({
      where: { id: 1 },
      select: { userId: true },
    });
    expect(mockDb.groupMember.deleteMany).not.toHaveBeenCalled();
    expect(mockDb.user.delete).not.toHaveBeenCalled();
    expectNothingMoved();
  });

  test('Issue 6.12.5: forged owner privilege fields cannot enter merge operations', async () => {
    const api = await caller();
    for (const field of ['ownerId', 'userId', 'role', 'isAdmin', 'emailVerified', 'sessionSecurityVersion']) {
      await expect(
        api.mergePlaceholder({
          groupId: 'g1',
          placeholderUserId: 'p1',
          realUserId: 'bob',
          [field]: 'owner',
        } as never),
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    }
    expect(mockDb.ownerBootstrap.findUnique).not.toHaveBeenCalled();
    expect(mockDb.groupMember.deleteMany).not.toHaveBeenCalled();
    expectNothingMoved();
  });

  test('6.13.2: a known UUID outside the current check cannot receive guest debt', async () => {
    mockDb.$queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    const api = await caller('owner');
    await expect(
      api.mergePlaceholder({
        groupId: 'g1',
        placeholderUserId: 'p1',
        realUserId: 'bob',
      }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST', message: ruErrors.mergeTargetNotMember });
    expect(mockDb.$queryRaw).toHaveBeenCalledTimes(2);
    expect(mockDb.groupMember.deleteMany).not.toHaveBeenCalled();
    expectNothingMoved();
  });

  test('6.13.2: removed membership never qualifies for merging financial data', async () => {
    const { readFileSync } = await import('node:fs');
    const code = readFileSync('src/server/lib/placeholder-merge.ts', 'utf8');
    expect(code).toContain('AND "removedAt" IS NULL FOR SHARE');
    const api = await caller('owner');
    mockDb.$queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    await expect(
      api.mergePlaceholder({
        groupId: 'g1',
        placeholderUserId: 'p1',
        realUserId: 'bob',
      }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expectNothingMoved();
  });

  test('6.13.2: a deleted/suspended or unverified target UUID never receives a guest receipt', async () => {
    for (const target of [
      { ...users.bob, suspendedAt: new Date('2026-11-02') },
      { ...users.bob, emailVerified: null },
    ]) {
      mockDb.user.findUnique.mockImplementation(async ({ where }: { where: { id: string } }) =>
        where.id === 'bob' ? target : (users[where.id] ?? null),
      );
      const api = await caller('owner');
      await expect(
        api.mergePlaceholder({
          groupId: 'g1',
          placeholderUserId: 'p1',
          realUserId: 'bob',
        }),
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      expect(mockDb.groupMember.deleteMany).not.toHaveBeenCalled();
      expectNothingMoved();
    }
  });

  test('6.13.2: knowing other account UUID cannot impersonate acting owner via JSON fields', async () => {
    const api = await caller('owner');
    for (const key of ['ownerId', 'userId', 'role', 'isAdmin', 'emailVerified', 'id']) {
      await expect(
        api.mergePlaceholder({
          groupId: 'g1',
          placeholderUserId: 'p1',
          realUserId: 'bob',
          [key]: 'other-user-uuid',
        } as never),
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    }
    expect(mockDb.groupMember.deleteMany).not.toHaveBeenCalled();
    expectNothingMoved();
  });

  test('refuses to merge a placeholder into itself', async () => {
    const api = await caller();
    await expect(
      api.mergePlaceholder({ groupId: 'g1', placeholderUserId: 'p1', realUserId: 'p1' }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expectNothingMoved();
  });

  test('refuses to merge a placeholder into another placeholder', async () => {
    const api = await caller();
    await expect(
      api.mergePlaceholder({ groupId: 'g1', placeholderUserId: 'p1', realUserId: 'p2' }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expectNothingMoved();
  });

  test('refuses to merge a deleted account', async () => {
    mockDb.user.findUnique.mockImplementation(async ({ where }: { where: { id: string } }) =>
      where.id === 'p1' ? deletedAccount : (users[where.id] ?? null),
    );
    const api = await caller();
    await expect(
      api.mergePlaceholder({ groupId: 'g1', placeholderUserId: 'p1', realUserId: 'bob' }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expectNothingMoved();
  });

  // An archived group refuses changes to its expenses and payments, and a merge rewrites both.
  test('refuses to merge in an archived group', async () => {
    mockDb.group.findUnique.mockResolvedValue({ archivedAt: new Date() });
    const api = await caller();
    await expect(
      api.mergePlaceholder({ groupId: 'g1', placeholderUserId: 'p1', realUserId: 'bob' }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST', message: ruErrors.mergeArchivedGroup });
    expectNothingMoved();
  });

  // Two merges of one placeholder (an admin's merge and a claim link, say): the
  // second waits on the first's lock on the membership, then finds it gone.
  test('a merge that finds the placeholder already merged moves nothing', async () => {
    mockDb.groupMember.deleteMany.mockResolvedValue({ count: 0 });
    const api = await caller();
    await expect(
      api.mergePlaceholder({ groupId: 'g1', placeholderUserId: 'p1', realUserId: 'bob' }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expectNothingMoved();
  });

  test('moves the payer of a receipt saved for later to the member', async () => {
    const api = await caller();
    await api.mergePlaceholder({ groupId: 'g1', placeholderUserId: 'p1', realUserId: 'bob' });
    expect(mockDb.receipt.updateMany).toHaveBeenCalledWith({
      where: { paidById: 'p1', OR: [{ groupId: 'g1' }, { expense: { groupId: 'g1' } }] },
      data: { paidById: 'bob' },
    });
  });

  test('moves a share only the placeholder had to the member', async () => {
    mockDb.expenseShare.findMany.mockResolvedValue([
      {
        id: 's-p1',
        expenseId: 'e1',
        userId: 'p1',
        amount: 500,
        shares: 1,
        percentage: null,
        expense: { splitMode: 'EQUAL' },
      },
    ]);
    mockDb.expenseShare.findUnique.mockResolvedValue(null);
    const api = await caller();
    await api.mergePlaceholder({ groupId: 'g1', placeholderUserId: 'p1', realUserId: 'bob' });
    expect(mockDb.expenseShare.update).toHaveBeenCalledWith({ where: { id: 's-p1' }, data: { userId: 'bob' } });
    expect(mockDb.expense.update).not.toHaveBeenCalled();
  });

  // Recomputing units or percentages for the merged person can land a cent away
  // from what's stored, so the expense keeps the stored amounts as exact ones.
  test('an expense both were in becomes an exact split of the stored amounts', async () => {
    mockDb.expenseShare.findMany.mockResolvedValue([
      {
        id: 's-p1',
        expenseId: 'e1',
        userId: 'p1',
        amount: 333,
        shares: 1,
        percentage: null,
        expense: { splitMode: 'EQUAL' },
      },
    ]);
    mockDb.expenseShare.findUnique.mockResolvedValue({
      id: 's-bob',
      expenseId: 'e1',
      userId: 'bob',
      amount: 333,
      shares: 1,
      percentage: null,
    });
    const api = await caller();
    await api.mergePlaceholder({ groupId: 'g1', placeholderUserId: 'p1', realUserId: 'bob' });
    expect(mockDb.expenseShare.delete).toHaveBeenCalledWith({ where: { id: 's-p1' } });
    expect(mockDb.expenseShare.update).toHaveBeenCalledWith({
      where: { id: 's-bob' },
      data: { amount: 666, shares: 1, percentage: null },
    });
    expect(mockDb.expense.update).toHaveBeenCalledWith({ where: { id: 'e1' }, data: { splitMode: 'EXACT' } });
  });

  test('preserves payments including internal transfers, original guest identity and linked declarations', async () => {
    const api = await caller();
    await api.mergePlaceholder({ groupId: 'g1', placeholderUserId: 'p1', realUserId: 'bob' });
    expect(mockDb.settlement.deleteMany).not.toHaveBeenCalled();
    expect(mockDb.settlement.updateMany).toHaveBeenCalledWith({
      where: { groupId: 'g1', fromId: 'p1', originalFromId: null },
      data: { originalFromId: 'p1', originalFromName: 'Гость' },
    });
    expect(mockDb.settlement.updateMany).toHaveBeenCalledWith({
      where: { fromId: 'p1', groupId: 'g1' },
      data: { fromId: 'bob' },
    });
    expect(mockDb.groupPaymentDeclaration.updateMany).toHaveBeenCalledWith({
      where: { fromId: 'p1', groupId: 'g1' },
      data: { fromId: 'bob' },
    });
    expect(mockDb.groupPaymentDeclaration.updateMany).toHaveBeenCalledWith({
      where: { toId: 'p1', groupId: 'g1' },
      data: { toId: 'bob' },
    });
  });

  test('merges selected guest identity on a draft even before the guest claims a dish', async () => {
    mockDb.receipt.findMany.mockResolvedValue([
      {
        id: 'unrelated',
        uploadedById: 'owner',
        paidById: 'owner',
        extractedData: { currency: 'RUB', tax: 0, tip: 0 },
        items: [],
        expense: null,
      },
      {
        id: 'selected',
        uploadedById: 'owner',
        paidById: 'owner',
        extractedData: { currency: 'RUB', tax: 0, tip: 0, participantIds: ['p1', 'bob'] },
        items: [],
        expense: null,
      },
    ]);
    await (await caller()).mergePlaceholder({ groupId: 'g1', placeholderUserId: 'p1', realUserId: 'bob' });
    expect(mockDb.receipt.update).toHaveBeenCalledExactlyOnceWith({
      where: { id: 'selected' },
      data: { extractedData: expect.objectContaining({ participantIds: ['bob'] }) },
    });
  });
  test('moves a pending payment when no pair conflict exists', async () => {
    mockDb.groupPaymentDeclaration.findMany.mockResolvedValue([{ fromId: 'p1', toId: 'alice' }]);
    const api = await caller();
    await api.mergePlaceholder({ groupId: 'g1', placeholderUserId: 'p1', realUserId: 'bob' });
    expect(mockDb.groupPaymentDeclaration.updateMany).toHaveBeenCalledTimes(4);
  });

  test('rejects a merge with an ambiguous or internal pending payment without touching the ledger', async () => {
    const api = await caller();
    for (const pending of [
      [
        { fromId: 'p1', toId: 'alice' },
        { fromId: 'bob', toId: 'alice' },
      ],
      [{ fromId: 'p1', toId: 'bob' }],
    ]) {
      mockDb.groupPaymentDeclaration.findMany.mockResolvedValue(pending);
      await expect(
        api.mergePlaceholder({ groupId: 'g1', placeholderUserId: 'p1', realUserId: 'bob' }),
      ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED', message: ruErrors.mergePendingPayments });
      expectNothingMoved();
      expect(mockDb.groupPaymentDeclaration.updateMany).not.toHaveBeenCalled();
    }
  });
});

// #275: archiving hid a group's open balances from the dashboard, and an
// archived group refuses settlements, so the debt was frozen out of sight.
describe('archiving a group', () => {
  const expense = (paidById: string, shares: { userId: string; amount: number }[]) => ({
    paidById,
    amount: shares.reduce((sum, s) => sum + s.amount, 0),
    shares,
  });
  // The owner paid $10.00 split with Bob, so Bob owes the owner $5.00.
  const bobOwesHalf = [
    expense('owner', [
      { userId: 'owner', amount: 500 },
      { userId: 'bob', amount: 500 },
    ]),
  ];
  // Calls made inside the archive's transaction, in order
  let inTransaction: string[] | null = null;
  const track = (name: string) => () => inTransaction?.push(name);

  beforeEach(() => {
    inTransaction = null;
    mockDb.$transaction.mockImplementation(async (fn: (tx: typeof mockDb) => unknown) => {
      inTransaction = [];
      return fn(mockDb);
    });
    mockDb.groupMember.findMany.mockResolvedValue([{ userId: 'owner' }, { userId: 'bob' }]);
    mockDb.group.updateMany.mockImplementation(async () => (track('archive')(), { count: 1 }));
    mockDb.group.findUnique.mockResolvedValue({ id: 'g1', name: 'Trip', archivedAt: new Date() });
    mockDb.expense.findMany.mockImplementation(async () => (track('read expenses')(), bobOwesHalf));
    mockDb.settlement.findMany.mockImplementation(async () => (track('read payments')(), []));
  });

  test('is refused while anyone in the group owes money', async () => {
    const api = await caller();
    await expect(api.archive({ groupId: 'g1' })).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: ruErrors.archiveUnsettled,
    });
    expect(mockDb.expense.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { groupId: 'g1' } }));
    expect(mockDb.settlement.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { groupId: 'g1' } }));
    expect(mockDb.activityLog.create).not.toHaveBeenCalled();
  });

  // Settlements need both people to be members, so "settle up" alone can't
  // clear a balance with someone who has left.
  test('says so when the open balance belongs to someone no longer in the group', async () => {
    mockDb.groupMember.findMany.mockResolvedValue([{ userId: 'owner' }]);
    const api = await caller();
    await expect(api.archive({ groupId: 'g1' })).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: ruErrors.archiveFormerMemberUnsettled,
    });
    expect(mockDb.activityLog.create).not.toHaveBeenCalled();
  });

  test('goes ahead once everyone is settled up', async () => {
    // Bob paid the owner back.
    mockDb.settlement.findMany.mockResolvedValue([{ fromId: 'bob', toId: 'owner', amount: 500 }]);
    const api = await caller();
    await expect(api.archive({ groupId: 'g1' })).resolves.toMatchObject({ id: 'g1', name: 'Trip' });
    expect(mockDb.group.updateMany).toHaveBeenCalledWith({
      where: { id: 'g1', archivedAt: null },
      data: { archivedAt: expect.any(Date) },
    });
    expect(mockDb.activityLog.create).toHaveBeenCalledWith({
      data: { groupId: 'g1', userId: 'owner', type: 'GROUP_ARCHIVED', metadata: { name: 'Trip' } },
    });
  });

  // #289: the balances were read, then the group archived in a separate
  // statement, so an expense or payment written in between left the group
  // archived with a balance nobody could settle. Archiving first takes the
  // group's row lock, which waits for every balance change in flight (each holds
  // the row FOR SHARE) and holds off new ones, so the balances read after it are
  // final, and a refusal throws inside the transaction, undoing the archive.
  test('zero balance alone does not permit archiving an unconfirmed payment declaration', async () => {
    mockDb.settlement.findMany.mockResolvedValue([{ fromId: 'bob', toId: 'owner', amount: 500 }]);
    mockDb.groupPaymentDeclaration.count.mockResolvedValue(1);
    await expect((await caller()).archive({ groupId: 'g1' })).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(mockDb.activityLog.create).not.toHaveBeenCalled();
  });
  test('archives before reading the balances, all in one transaction', async () => {
    const api = await caller();
    await expect(api.archive({ groupId: 'g1' })).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(inTransaction).toEqual(['archive', 'read expenses', 'read payments']);
  });

  test('leaves a group archived already as it is', async () => {
    mockDb.group.updateMany.mockResolvedValue({ count: 0 });
    const api = await caller();
    await expect(api.archive({ groupId: 'g1' })).resolves.toMatchObject({ id: 'g1' });
    expect(mockDb.expense.findMany).not.toHaveBeenCalled();
    expect(mockDb.activityLog.create).not.toHaveBeenCalled();
  });
});

describe('RUB-only group API', () => {
  test('creates a group in RUB when the currency is omitted', async () => {
    mockDb.group.create.mockResolvedValue({ id: 'g2', currency: 'RUB' });
    const api = await caller();
    await api.create({ name: 'Поездка' });
    expect(mockDb.group.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        name: 'Поездка',
        currency: 'RUB',
        members: { create: { userId: 'owner', role: 'OWNER' } },
      }),
    });
  });

  test('accepts an explicit lowercase rub and stores RUB', async () => {
    mockDb.group.create.mockResolvedValue({ id: 'g2', currency: 'RUB' });
    const api = await caller();
    await api.create({ name: 'Поездка', currency: 'rub' });
    expect(mockDb.group.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ name: 'Поездка', currency: 'RUB' }),
    });
  });

  test.each(['USD', 'eur', 'GBP'])('refuses currency %s when creating a group', async (currency) => {
    const api = await caller();
    await expect(api.create({ name: 'Поездка', currency })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(mockDb.group.create).not.toHaveBeenCalled();
  });

  test.each(['USD', 'RUB'])('refuses any currency argument %s when updating a group', async (currency) => {
    const api = await caller();
    const invalidPayload = { groupId: 'g1', currency } as unknown as Parameters<typeof api.update>[0];
    await expect(api.update(invalidPayload)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(mockDb.group.update).not.toHaveBeenCalled();
    expect(mockDb.group.findUnique).not.toHaveBeenCalled();
  });

  test('rejects obsolete per-group debt simplification setting, keeping the global algorithm intact', async () => {
    const api = await caller();
    const invalidPayload = { groupId: 'g1', simplifyDebts: false } as unknown as Parameters<typeof api.update>[0];
    await expect(api.update(invalidPayload)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(mockDb.group.update).not.toHaveBeenCalled();
  });

  test('updates allowed fields without modifying currency or querying conversion-related tables', async () => {
    mockDb.group.update.mockResolvedValue({ id: 'g1', currency: 'RUB', name: 'Новое название' });
    const api = await caller();
    await api.update({ groupId: 'g1', name: 'Новое название', description: 'Общие покупки' });
    expect(mockDb.group.update).toHaveBeenCalledWith({
      where: { id: 'g1' },
      data: { name: 'Новое название', description: 'Общие покупки' },
    });
    expect(mockDb.expense.count).not.toHaveBeenCalled();
    expect(mockDb.settlement.count).not.toHaveBeenCalled();
    expect(mockDb.group.findUnique).not.toHaveBeenCalled();
  });
});

describe('Issue 6.12.5: group member removal cannot delete platform owner identity', () => {
  test('a forged placeholder flag cannot delete global owner through membership removal', async () => {
    mockMemberships({
      owner: member('owner', 'OWNER'),
      'global-owner': member('global-owner', 'MEMBER'),
    });
    mockDb.user.findUnique.mockImplementation(async ({ where }: { where: { id: string } }) =>
      where.id === 'global-owner'
        ? { id: 'global-owner', isPlaceholder: true, name: 'Владелец', placeholderName: null }
        : { suspendedAt: null },
    );
    mockDb.ownerBootstrap.findUnique.mockResolvedValue({ userId: 'global-owner' });
    await expect(
      (await caller('owner')).removeMember({
        groupId: 'g1',
        userId: 'global-owner',
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mockDb.user.delete).not.toHaveBeenCalled();
    expect(mockDb.groupMember.delete).not.toHaveBeenCalled();
    expect(mockDb.groupMember.updateMany).not.toHaveBeenCalled();
    expect(mockDb.activityLog.create).not.toHaveBeenCalled();
  });
});

describe('Issue 6.12.5: group role is not global BillOK ownership', () => {
  test('group creation refuses client ownerId/userId/role/isAdmin even with an authenticated group owner', async () => {
    const api = await caller();
    for (const field of ['ownerId', 'userId', 'role', 'isAdmin', 'emailVerified', 'sessionSecurityVersion']) {
      await expect(api.create({ name: 'Наш чек', [field]: 'owner' } as never)).rejects.toMatchObject({
        code: 'BAD_REQUEST',
      });
    }
    expect(mockDb.group.create).not.toHaveBeenCalled();
    expect(mockDb.ownerBootstrap.findUnique).not.toHaveBeenCalled();
  });

  test('group update and placeholder creation/rename reject privilege injection before any mutation', async () => {
    const api = await caller();
    for (const field of ['ownerId', 'userId', 'role', 'isAdmin', 'sessionSecurityVersion']) {
      await expect(api.update({ groupId: 'g1', name: 'Обычный чек', [field]: 'OWNER' } as never)).rejects.toMatchObject(
        { code: 'BAD_REQUEST' },
      );
      await expect(
        api.addPlaceholder({ groupId: 'g1', name: 'Гость', [field]: 'OWNER' } as never),
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      await expect(
        api.renamePlaceholder({
          groupId: 'g1',
          placeholderUserId: 'p1',
          name: 'Гость',
          [field]: 'OWNER',
        } as never),
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    }
    expect(mockDb.group.update).not.toHaveBeenCalled();
    expect(mockDb.user.create).not.toHaveBeenCalled();
    expect(mockDb.user.update).not.toHaveBeenCalled();
    expect(mockDb.ownerBootstrap.findUnique).not.toHaveBeenCalled();
  });
});

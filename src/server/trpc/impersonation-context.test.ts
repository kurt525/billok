import { beforeEach, afterEach, describe, expect, test, vi } from 'vitest';
import { signPayload } from '@/server/lib/signed-cookie';

const { authMock, guestMock, cookiesMock, bindingMock, dbMock, store, ownerCheck } = vi.hoisted(() => ({
  authMock: vi.fn(),
  guestMock: vi.fn(),
  cookiesMock: vi.fn(),
  bindingMock: vi.fn(),
  ownerCheck: vi.fn(),
  dbMock: { user: { findUnique: vi.fn() } },
  store: { signed: '' },
}));
vi.mock('../lib/verified-account-request', () => ({ verifiedAccountSession: authMock }));
vi.mock('../lib/verified-guest-request', () => ({ verifiedGuestRequest: guestMock }));
vi.mock('../db', () => ({ db: dbMock }));
vi.mock('../lib/owner-access', () => ({ requireOwner: ownerCheck }));
vi.mock('next/headers', () => ({ cookies: cookiesMock }));
vi.mock('../lib/impersonation-session', async (original) => {
  const actual = await original<typeof import('../lib/impersonation-session')>();
  return { ...actual, currentImpersonationSessionBinding: bindingMock };
});

const owner = 'owner-1';
const target = 'other-user-1';
const fingerprint = 'b'.repeat(42) + 'g';
const req = () =>
  new Request('https://billok.ru/api/trpc/admin.getImpersonationStatus', {
    headers: {
      cookie:
        'authjs.session-token=owner-session' +
        (store.signed ? '; sharetab-impersonate=' + encodeURIComponent(store.signed) : ''),
    },
  });

beforeEach(() => {
  vi.clearAllMocks();
  guestMock.mockReset().mockResolvedValue(null);
  vi.stubEnv('AUTH_SECRET', 'test-auth-secret-for-impersonation-context-12345678');
  authMock.mockImplementation(async () => ({ user: { id: owner, email: 'owner@example.ru', name: 'Владелец' } }));
  bindingMock.mockResolvedValue(fingerprint);
  ownerCheck.mockResolvedValue(owner);
  dbMock.user.findUnique.mockResolvedValue({
    id: target,
    name: 'Анна',
    email: 'anna@example.ru',
    emailVerified: new Date(),
    suspendedAt: null,
    isPlaceholder: false,
  });
  cookiesMock.mockImplementation(async () => ({
    get: () => ({ value: store.signed }),
  }));
  store.signed = signPayload(
    JSON.stringify({
      adminId: owner,
      adminEmail: 'owner@example.ru',
      targetId: target,
      targetName: 'Анна',
      targetEmail: 'anna@example.ru',
      startedAt: new Date().toISOString(),
      sessionBinding: fingerprint,
    }),
  );
});
afterEach(() => vi.unstubAllEnvs());

describe('Issue 6.12.3: tRPC identity under impersonation', () => {
  test('only a valid same-login cookie can switch the effective user; original owner session is not modified', async () => {
    const { createTRPCContext } = await import('./init');
    const ctx = await createTRPCContext({ req: req() });
    expect(ctx.impersonating).toMatchObject({ adminId: owner, targetId: target });
    expect(ctx.session?.user).toMatchObject({ id: target, email: 'anna@example.ru' });
    expect(bindingMock).toHaveBeenCalledWith(dbMock, expect.any(Request), owner);
    expect((await authMock.mock.results[0]?.value).user.id).toBe(owner);
  });

  test('another login or a tampered/expired cookie never changes the owner context', async () => {
    const { createTRPCContext } = await import('./init');
    bindingMock.mockResolvedValueOnce('c'.repeat(42) + 'w');
    const replay = await createTRPCContext({ req: req() });
    expect(replay.impersonating).toBeNull();
    expect(replay.session).toBeNull();
    expect(replay.invalidImpersonation).toBe(true);
    store.signed = store.signed.replace(target, 'forged-target');
    const tampered = await createTRPCContext({ req: req() });
    expect(tampered.impersonating).toBeNull();
    expect(tampered.session).toBeNull();
    expect(tampered.invalidImpersonation).toBe(true);
    const missingRequest = await createTRPCContext();
    expect(missingRequest.impersonating).toBeNull();
    expect(missingRequest.session).toBeNull();
  });
});

describe('TASK-BILLOK-021 restrictive mode and current target', () => {
  test('denies a suspended, pending, deleted, placeholder or changed-email target', async () => {
    const { createTRPCContext } = await import('./init');
    const valid = {
      id: target,
      name: 'Анна',
      email: 'anna@example.ru',
      emailVerified: new Date(),
      suspendedAt: null,
      isPlaceholder: false,
    };
    for (const changed of [
      { suspendedAt: new Date() },
      { emailVerified: null },
      { isPlaceholder: true },
      { email: 'new@example.ru' },
      null,
    ]) {
      dbMock.user.findUnique.mockResolvedValueOnce(changed ? { ...valid, ...changed } : null);
      const ctx = await createTRPCContext({ req: req() });
      expect(ctx.session).toBeNull();
      expect(ctx.impersonating).toBeNull();
      expect(ctx.invalidImpersonation).toBe(true);
    }
  });
  test('denies loss of owner privileges and restores normal identity only without a mode marker', async () => {
    const { createTRPCContext } = await import('./init');
    ownerCheck.mockRejectedValueOnce(Error('owner unavailable'));
    const denied = await createTRPCContext({ req: req() });
    expect(denied.session).toBeNull();
    expect(denied.invalidImpersonation).toBe(true);
    store.signed = '';
    const normal = await createTRPCContext({ req: req() });
    expect(normal.session?.user?.id).toBe(owner);
    expect(normal.invalidImpersonation).toBeUndefined();
  });
  test.each(['sharetab-impersonate=', 'sharetab-impersonate=%XX', 'sharetab-impersonate=a; sharetab-impersonate=b'])(
    'malformed marker %s fails closed',
    async (cookie) => {
      const { createTRPCContext } = await import('./init');
      const ctx = await createTRPCContext({
        req: new Request('https://billok.ru/api/trpc/admin.getImpersonationStatus', { headers: { cookie } }),
      });
      expect(ctx.session).toBeNull();
      expect(ctx.invalidImpersonation).toBe(true);
    },
  );
});

describe('TASK-BILLOK-021 independent account/guest request identities', () => {
  test('keeps guest proof authority separate from impersonation and account login', async () => {
    const { createTRPCContext } = await import('./init');
    const guest = { id: 'guest-session', receiptId: 'receipt', personId: 'guest-person' };
    guestMock.mockResolvedValue(guest);
    const request = req();
    const ctx = await createTRPCContext({ req: request });
    expect(ctx.guest).toBe(guest);
    expect(ctx.session?.user?.id).toBe(target);
    expect(guestMock).toHaveBeenCalledWith(dbMock, request);
    authMock.mockResolvedValueOnce(null);
    const anonymous = await createTRPCContext({ req: request });
    expect(anonymous.session).toBeNull();
    expect(anonymous.impersonating).toBeNull();
    expect(anonymous.guest).toBe(guest);
    const internal = await createTRPCContext();
    expect(internal.guest).toBeNull();
    expect(internal.session).toBeNull();
  });
});

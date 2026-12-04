import { beforeEach, describe, expect, it, vi } from 'vitest';

const { authMock, beginMock, rateMock, sessionFingerprintMock } = vi.hoisted(() => ({
  authMock: vi.fn(),
  beginMock: vi.fn(),
  rateMock: vi.fn(),
  sessionFingerprintMock: vi.fn(),
}));
vi.mock('@/server/lib/verified-account-request', () => ({ verifiedAccountSession: authMock }));
vi.mock('@/server/db', () => ({ db: {} }));
vi.mock('@/server/lib/upstream-session-binding', () => ({
  verifiedUpstreamActor: vi.fn(),
}));
vi.mock('@/server/lib/upstream-crypto-operations', () => ({
  validateUpstreamApprovalTarget: vi.fn().mockResolvedValue(false),
}));
vi.mock('@/server/lib/owner-access', () => ({ requireOwner: vi.fn().mockResolvedValue('owner') }));
vi.mock('@/server/lib/owner-passkey-action-approval', () => ({
  beginOwnerPasskeyActionApproval: beginMock,
  verifiedOwnerApproval: sessionFingerprintMock,
  isOwnerPasskeyAction: (value: unknown) =>
    [
      'ADD',
      'RENAME',
      'REVOKE',
      'USER_SUSPEND',
      'USER_UNSUSPEND',
      'USER_DELETE',
      'SYSTEM_INVITE_CREATE',
      'SYSTEM_INVITE_REVOKE',
      'REGISTRATION_MODE_UPDATE',
      'OWNER_SETTING_UPDATE',
      'IMPERSONATE',
      'ADMIN_EXPORT',
      'UPSTREAM_IMPORT',
      'UPSTREAM_KEY_CHANGE',
      'UPSTREAM_EXPORT',
    ].includes(value as string),
  OWNER_APPROVAL_BINDING_COOKIE: 'billok-owner-approval',
}));
vi.mock('@/server/lib/webauthn-registration', () => ({
  newWebAuthnBindingSecret: () => 'b'.repeat(43),
}));
vi.mock('@/server/lib/webauthn-relying-party', () => ({
  readBillokWebAuthnRelyingParty: () => ({ origin: 'https://billok.ru' }),
  WEBAUTHN_CHALLENGE_TTL_MS: 300_000,
}));
vi.mock('@/server/lib/rate-limit', () => ({ checkRateLimit: rateMock }));
import { verifiedUpstreamActor } from '@/server/lib/upstream-session-binding';
import { requireOwner } from '@/server/lib/owner-access';
import { POST } from './route';
import { validateUpstreamApprovalTarget } from '@/server/lib/upstream-crypto-operations';

const createRequest = (body: unknown, cookie = 'authjs.session-token=owner-session') =>
  new Request('https://billok.ru/api/webauthn/owner/approval/start', {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

beforeEach(() => {
  vi.resetAllMocks();
  authMock.mockResolvedValue({ user: { id: 'owner' } });
  rateMock.mockReturnValue({ allowed: true });
  beginMock.mockResolvedValue({ challenge: 'q'.repeat(43), allowCredentials: [] });
  sessionFingerprintMock.mockReturnValue({
    sessionHash: 'a'.repeat(64),
    account: { id: '11111111-1111-4111-8111-111111111111', userId: 'owner', version: 2, keyThumbprint: 'a'.repeat(64) },
  });
  vi.mocked(verifiedUpstreamActor).mockResolvedValue({
    ownerId: 'owner',
    sessionHash: 'c'.repeat(64),
    account: { id: '11111111-1111-4111-8111-111111111111', userId: 'owner', version: 1, keyThumbprint: 'a'.repeat(64) },
  });
});

describe('Issue #1 6.10.2.2: approval/start requires logged-in owner', () => {
  it('has no hourly owner-action quota: only a short burst guard, not shared IP', async () => {
    const first = await POST(createRequest({ action: 'SYSTEM_INVITE_CREATE', targetId: 'invite:v1:7:none' }));
    expect(first.status).toBe(200);
    expect(rateMock).toHaveBeenCalledTimes(1);
    expect(rateMock).toHaveBeenNthCalledWith(1, 'owner-webauthn-burst:approval-start:owner', 8, 2000);
    rateMock.mockClear();
    const next = await POST(createRequest({ action: 'SYSTEM_INVITE_REVOKE', targetId: 'invite-row-1' }));
    expect(next.status).toBe(200);
    expect(rateMock).toHaveBeenCalledTimes(1);
    expect(rateMock).toHaveBeenNthCalledWith(1, 'owner-webauthn-burst:approval-start:owner', 8, 2000);
  });

  it('creates an HttpOnly browser nonce tied to one validated operation', async () => {
    const response = await POST(createRequest({ action: 'REVOKE', targetId: 'target-1' }));
    expect(response.status).toBe(200);
    expect((await response.json()).options.challenge).toBe('q'.repeat(43));
    expect(beginMock).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'owner',
        action: 'REVOKE',
        targetId: 'target-1',
        bindingSecret: 'b'.repeat(43),
        sessionHash: 'a'.repeat(64),
      }),
    );
    expect(response.headers.get('set-cookie')).toMatch(/HttpOnly/u);
    expect(response.headers.get('set-cookie')).toMatch(/SameSite=strict/iu);
    expect(response.headers.get('set-cookie')).toMatch(/Secure/u);
  });
  it('permits explicitly declared user-management confirmation with a specific object', async () => {
    const response = await POST(createRequest({ action: 'USER_SUSPEND', targetId: 'registered-user-42' }));
    expect(response.status).toBe(200);
    expect(beginMock).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'USER_SUSPEND', targetId: 'registered-user-42' }),
    );
  });

  it('rejects anonymous/impersonated attempts and bad action without generating a challenge', async () => {
    authMock.mockResolvedValueOnce(null);
    expect((await POST(createRequest({ action: 'ADD' }))).status).toBe(403);
    expect(
      (await POST(createRequest({ action: 'RENAME' }, 'authjs.session-token=owner-session; sharetab-impersonate=x')))
        .status,
    ).toBe(403);
    for (const action of ['LOGIN', 'EMAIL', 'OWNER_RESET', null]) {
      expect((await POST(createRequest({ action }))).status).toBe(403);
    }
    expect(beginMock).not.toHaveBeenCalled();
  });
  it('refuses account authorization failure before any privileged WebAuthn action', async () => {
    vi.mocked(requireOwner).mockRejectedValueOnce(new Error('suspended/placeholder owner'));
    const response = await POST(createRequest({ action: 'REVOKE', targetId: 'target-1' }));
    expect(response.status).toBe(403);
    expect(beginMock).not.toHaveBeenCalled();
    expect(rateMock).not.toHaveBeenCalled();
  });

  it('rejects unauthenticated cookie and machine-speed burst without starting new challenge', async () => {
    sessionFingerprintMock.mockImplementationOnce(() => {
      throw Error('no session');
    });
    expect((await POST(createRequest({ action: 'ADD' }))).status).toBe(403);
    rateMock.mockReturnValueOnce({ allowed: false });
    expect((await POST(createRequest({ action: 'ADD' }))).status).toBe(429);
    expect(beginMock).not.toHaveBeenCalled();
  });
});

describe('TASK-BILLOK-013: неподключённый криптоимпорт закрыт', () => {
  it('не выдаёт доказательство для импорта до проверенного предпросмотра', async () => {
    const response = await POST(createRequest({ action: 'UPSTREAM_IMPORT', targetId: 'a'.repeat(64) }));
    expect(response.status).toBe(403);
    expect(beginMock).not.toHaveBeenCalled();
  });
  it('проверяет точную подготовленную операцию и раздельное действие перед выдачей challenge', async () => {
    vi.mocked(validateUpstreamApprovalTarget).mockResolvedValueOnce(true);
    const targetId = 'b'.repeat(64);
    expect((await POST(createRequest({ action: 'UPSTREAM_EXPORT', targetId }))).status).toBe(200);
    expect(validateUpstreamApprovalTarget).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        ownerId: 'owner',
        sessionHash: 'c'.repeat(64),
        account: expect.objectContaining({ userId: 'owner' }),
      }),
      'UPSTREAM_EXPORT',
      targetId,
    );
    expect(beginMock).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'UPSTREAM_EXPORT', targetId, sessionHash: 'c'.repeat(64) }),
    );
    expect(sessionFingerprintMock).not.toHaveBeenCalled();
    vi.mocked(validateUpstreamApprovalTarget).mockResolvedValueOnce(false);
    expect((await POST(createRequest({ action: 'UPSTREAM_KEY_CHANGE', targetId }))).status).toBe(403);
  });
});

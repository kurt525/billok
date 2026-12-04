import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POST } from './route';
const f = vi.hoisted(() => ({
  recheck: vi.fn(),
  start: vi.fn(),
  approve: vi.fn(),
  complete: vi.fn(),
  cancel: vi.fn(),
  status: vi.fn(),
  audit: vi.fn(),
  rate: vi.fn(),
  after: vi.fn(),
  maintenance: vi.fn(),
}));
vi.mock('next/server', () => ({ after: f.after }));
vi.mock('@/server/lib/verified-account-request', () => ({ recheckVerifiedAccountRequest: f.recheck }));
vi.mock('@/server/db', () => ({ db: { securityEvent: { create: f.audit } } }));
vi.mock('@/server/lib/rate-limit', () => ({ checkRateLimit: f.rate, checkTokenRateLimit: f.rate }));
vi.mock('@/server/lib/email-change-notification', () => ({ processEmailChangeNotifications: f.maintenance }));
vi.mock('@/server/lib/email-change', () => ({
  beginEmailChange: f.start,
  approveEmailChange: f.approve,
  completeEmailChange: f.complete,
  cancelEmailChange: f.cancel,
  emailChangeStatus: f.status,
  emailChangeDigest: (v: string) => 'hash:' + v,
}));
const id = '11111111-1111-4111-8111-111111111111';
const browserSessionId = '22222222-2222-4222-8222-222222222222';
const payload = { email: 'new@mail.ru' };
const cookie = 'authjs.session-token=verified-qa-cookie';
function request(action: string, data: unknown = payload, headers: Record<string, string> = {}, suffix = '') {
  return POST(
    new Request('https://billok.ru/api/webauthn/email-change/' + action + suffix, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://billok.ru', Cookie: cookie, ...headers },
      body: JSON.stringify(data),
    }),
    { params: Promise.resolve({ action }) },
  );
}
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv('AUTH_SECRET', 'a'.repeat(48));
  vi.stubEnv('BILLOK_WEBAUTHN_ORIGIN', 'https://billok.ru');
  vi.stubEnv('BILLOK_WEBAUTHN_RP_ID', 'billok.ru');
  f.recheck.mockResolvedValue({ userId: id, version: 3, id: browserSessionId, keyThumbprint: 'a'.repeat(64) });
  f.rate.mockReturnValue({ allowed: true });
  f.start.mockResolvedValue({ challenge: 'mock-options' });
  f.approve.mockResolvedValue({ delivered: true });
  f.complete.mockResolvedValue({ changed: true });
  f.cancel.mockResolvedValue({ cancelled: true });
  f.status.mockResolvedValue({ allowed: true, owner: false, pending: null });
  f.audit.mockResolvedValue({});
});
afterEach(() => vi.unstubAllEnvs());
describe('TASK-BILLOK-012 — route authorization', () => {
  it('uses only verified JWT identity, version and stable domain-separated session binding', async () => {
    const r = await request('start');
    expect(r.status).toBe(200);
    expect(r.headers.get('cache-control')).toContain('no-store');
    expect(r.headers.get('referrer-policy')).toBe('no-referrer');
    expect(f.start).toHaveBeenCalledWith(
      expect.objectContaining({
        email: payload.email,
        session: {
          userId: id,
          version: 3,
          browserSessionId,
          keyThumbprint: 'a'.repeat(64),
          binding: expect.stringMatching(/^[a-f0-9]{64}$/u),
        },
      }),
    );
    const first = f.start.mock.calls[0]![0].session.binding;
    await request('start', payload, { Cookie: 'authjs.session-token=renewed-cookie' });
    expect(f.start.mock.calls[1]![0].session.binding).toBe(first);
    f.recheck.mockResolvedValue({
      userId: id,
      version: 3,
      id: '33333333-3333-4333-8333-333333333333',
      keyThumbprint: 'a'.repeat(64),
    });
    await request('start');
    expect(f.start.mock.calls[2]![0].session.binding).not.toBe(first);
  });
  it.each([
    { Origin: 'https://evil.invalid' },
    { 'Sec-Fetch-Site': 'cross-site' },
    { 'Content-Type': 'text/plain' },
    { Cookie: 'sharetab-impersonate=bad; ' + cookie },
  ])('refuses untrusted requests or impersonation (%j)', async (headers) => {
    expect((await request('start', payload, headers)).status).toBe(403);
    expect(f.start).not.toHaveBeenCalled();
  });
  it('rejects absent verified account proof, including copied and ambiguous cookies', async () => {
    for (const headers of [{}, { Cookie: cookie + '; __Secure-authjs.session-token=ambiguous' }, { Cookie: '' }]) {
      f.recheck.mockResolvedValueOnce(null);
      expect((await request('start', payload, headers)).status).toBe(403);
    }
    expect(f.start).not.toHaveBeenCalled();
  });
  it('rejects arbitrary input keys and query tokens', async () => {
    expect((await request('start', { ...payload, userId: 'another' })).status).toBe(400);
    expect((await request('complete', { token: 'X'.repeat(43) }, {}, '?token=forbidden')).status).toBe(403);
    expect(f.start).not.toHaveBeenCalled();
    expect(f.complete).not.toHaveBeenCalled();
    for (const [args] of f.audit.mock.calls) expect(JSON.stringify(args)).not.toContain('new@mail.ru');
  });
  it('rejects oversized JSON even if the request claims a small length', async () => {
    expect((await request('approve', { response: { id: 'a'.repeat(25_000) } }, { 'Content-Length': '1' })).status).toBe(
      400,
    );
    expect(f.approve).not.toHaveBeenCalled();
  });
  it('uses separate state-changing POSTs and handles committed completion independently of scheduling', async () => {
    expect((await request('approve', { response: { id: 'qa' } })).status).toBe(200);
    f.after.mockImplementationOnce(() => {
      throw new Error('schedule unavailable');
    });
    expect(await (await request('complete', { token: 'X'.repeat(43) })).json()).toEqual({ changed: true });
    expect(f.complete).toHaveBeenCalledTimes(1);
    expect((await request('cancel', {})).status).toBe(200);
    expect((await request('status', {})).status).toBe(200);
    expect((await request('unknown', {})).status).toBe(404);
  });
  it('limits requests before any sensitive action', async () => {
    f.rate.mockReturnValue({ allowed: false });
    expect((await request('start')).status).toBe(429);
    expect(f.start).not.toHaveBeenCalled();
    expect(f.audit).not.toHaveBeenCalled();
  });
});

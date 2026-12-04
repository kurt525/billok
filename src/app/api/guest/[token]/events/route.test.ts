import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { newGuestLinkSecret, hashGuestLinkSecret } from '@/server/lib/guest-link-secret';
const { queryRaw, account, accountLive, guest, guestLive, rate } = vi.hoisted(() => ({
  queryRaw: vi.fn(),
  account: vi.fn(),
  accountLive: vi.fn(),
  guest: vi.fn(),
  guestLive: vi.fn(),
  rate: vi.fn(),
}));
vi.mock('@/server/db', () => ({ db: { $queryRawUnsafe: queryRaw } }));
vi.mock('@/server/lib/verified-account-request', () => ({
  verifiedAccountRequest: account,
  recheckVerifiedAccountRequest: accountLive,
}));
vi.mock('@/server/lib/verified-guest-request', () => ({
  verifiedGuestRequest: guest,
  requireVerifiedGuestScope: guestLive,
}));
vi.mock('@/server/lib/rate-limit', () => ({ checkTokenRateLimit: rate }));
const token = newGuestLinkSecret(),
  otherToken = newGuestLinkSecret(),
  selector = '11111111-1111-4111-8111-111111111111';
const identity = { id: selector, personId: 'qa-person', receiptId: 'qa-receipt' };
const author = { id: 'account-session', userId: 'owner-1' };
const snapshot = (version = '100', change = {}) => [
  { id: 'qa-receipt', version, expiresAt: new Date(Date.now() + 86400000), userId: author.userId, ...change },
];
async function get(share = token, headers: Record<string, string> = {}, signal?: AbortSignal, search = '') {
  const { GET } = await import('./route');
  return GET(
    new Request('https://billok.ru/api/guest/' + share + '/events' + search, { headers, signal: signal ?? null }),
    {
      params: Promise.resolve({ token: share }),
    },
  );
}
const guestHeaders = { 'x-billok-guest-session': selector, 'x-billok-guest-proof': 'qa-verified-fixture' };
const decoder = new TextDecoder();
beforeEach(() => {
  vi.clearAllMocks();
  rate.mockReturnValue({ allowed: true });
  queryRaw.mockResolvedValue(snapshot());
  account.mockResolvedValue(null);
  accountLive.mockResolvedValue(null);
  guest.mockResolvedValue(null);
  guestLive.mockImplementation(async (_db, verified, input) => {
    if (
      verified !== identity ||
      input.token !== token ||
      input.sessionId !== selector ||
      input.receiptId !== identity.receiptId
    )
      throw Error('denied');
    return identity;
  });
});
afterEach(() => vi.useRealTimers());
describe('signed receipt stream boundary', () => {
  test('rejects legacy ticket issuance, copied cookie, missing or wrong proof and malformed path before DB', async () => {
    const { POST } = await import('./route');
    expect((await POST()).status).toBe(404);
    expect((await POST()).headers.get('set-cookie')).toBeNull();
    expect((await get(token, { cookie: 'billok_receipt_events=old-ticket' })).status).toBe(404);
    expect((await get(token, guestHeaders)).status).toBe(404);
    expect((await get('bad')).status).toBe(404);
    expect((await get(token, {}, undefined, '?personToken=old')).status).toBe(404);
    expect(queryRaw).not.toHaveBeenCalled();
    account.mockResolvedValue(author);
    accountLive.mockResolvedValue(author);
    expect((await get(token, guestHeaders)).status).toBe(404); // no fallback to account
  });
  test('scope check rejects another receipt and unknown person', async () => {
    guest.mockResolvedValue(identity);
    expect((await get(otherToken, guestHeaders)).status).toBe(404);
    guestLive.mockRejectedValueOnce(Error('removed'));
    expect((await get(token, guestHeaders)).status).toBe(404);
  });
  test('two authorized streams receive only invalidations; reconnect begins at current revision', async () => {
    vi.useFakeTimers();
    guest.mockResolvedValue(identity);
    account.mockResolvedValue(author);
    accountLive.mockResolvedValue(author);
    let version = '100';
    queryRaw.mockImplementation(async () => snapshot(version));
    const a = await get(token, guestHeaders),
      b = await get(token);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(a.headers.get('content-type')).toContain('text/event-stream');
    expect(a.headers.get('cache-control')).toContain('no-store');
    expect(a.headers.get('x-accel-buffering')).toBe('no');
    expect(a.headers.get('set-cookie')).toBeNull();
    const readers = [a.body!.getReader(), b.body!.getReader()];
    for (const reader of readers) expect(decoder.decode((await reader.read()).value)).toContain('event: ready');
    version = '101';
    await vi.advanceTimersByTimeAsync(1500);
    for (const reader of readers)
      expect(decoder.decode((await reader.read()).value)).toBe('event: changed\ndata: {}\n\n');
    expect(queryRaw.mock.calls.every((c) => c[1] === hashGuestLinkSecret(token))).toBe(true);
    await readers[0]!.cancel();
    const resumed = await get(token, guestHeaders);
    const r = resumed.body!.getReader();
    expect(decoder.decode((await r.read()).value)).toContain('event: ready');
    version = '102';
    await vi.advanceTimersByTimeAsync(1500);
    expect(decoder.decode((await r.read()).value)).toContain('event: changed');
    await r.cancel();
    await readers[1]!.cancel();
    expect(vi.getTimerCount()).toBe(0);
  });
  test('revocation closes guest stream before a changed hint and rejects reconnect', async () => {
    vi.useFakeTimers();
    guest.mockResolvedValue(identity);
    const response = await get(token, guestHeaders);
    const r = response.body!.getReader();
    await r.read();
    queryRaw.mockResolvedValue(snapshot('101'));
    guestLive.mockRejectedValue(Error('revoked'));
    await vi.advanceTimersByTimeAsync(1500);
    expect((await r.read()).done).toBe(true);
    expect((await get(token, guestHeaders)).status).toBe(404);
    expect(vi.getTimerCount()).toBe(0);
  });
  test('creator must own receipt; account revocation stops stream even without revision changes', async () => {
    vi.useFakeTimers();
    account.mockResolvedValue(author);
    accountLive.mockResolvedValue(author);
    queryRaw.mockResolvedValueOnce(snapshot('100', { userId: 'other' }));
    expect((await get()).status).toBe(404);
    const response = await get();
    const r = response.body!.getReader();
    await r.read();
    accountLive.mockResolvedValue(null);
    await vi.advanceTimersByTimeAsync(1500);
    expect((await r.read()).done).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
  test('deleted/expired receipt and DB outage close stream; abort releases capacity', async () => {
    vi.useFakeTimers();
    guest.mockResolvedValue(identity);
    for (const failure of [
      () => queryRaw.mockResolvedValueOnce([]),
      () => queryRaw.mockResolvedValueOnce(snapshot('100', { expiresAt: new Date(0) })),
      () => queryRaw.mockRejectedValueOnce(Error('outage')),
    ]) {
      const r = (await get(token, guestHeaders)).body!.getReader();
      await r.read();
      failure();
      await vi.advanceTimersByTimeAsync(1500);
      expect((await r.read()).done).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    }
    const abort = new AbortController();
    const r = (await get(token, guestHeaders, abort.signal)).body!.getReader();
    await r.read();
    abort.abort();
    expect((await r.read()).done).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
  test('bounds open streams and restores capacity on cancellation', async () => {
    vi.useFakeTimers();
    guest.mockResolvedValue(identity);
    const streams = [];
    for (let i = 0; i < 32; i++) {
      const r = await get(token, guestHeaders);
      expect(r.status).toBe(200);
      streams.push(r.body!.getReader());
    }
    const denied = await get(token, guestHeaders);
    expect(denied.status).toBe(429);
    expect(denied.headers.get('retry-after')).toBe('3');
    await streams[0]!.cancel();
    const restored = await get(token, guestHeaders);
    expect(restored.status).toBe(200);
    await restored.body!.cancel();
    for (const r of streams.slice(1)) await r.cancel();
    expect(vi.getTimerCount()).toBe(0);
  });
  test('rate limit before proof or database, regardless of receipt existence', async () => {
    rate.mockReturnValue({ allowed: false });
    expect((await get(token, guestHeaders)).status).toBe(429);
    expect((await get(otherToken, guestHeaders)).status).toBe(429);
    expect(rate).toHaveBeenCalledWith('guest-sse-connect:' + hashGuestLinkSecret(token), 600, 60000);
    expect(queryRaw).not.toHaveBeenCalled();
    expect(guest).not.toHaveBeenCalled();
  });
  test('forces a new physical connection after five minutes', async () => {
    vi.useFakeTimers();
    guest.mockResolvedValue(identity);
    const r = (await get(token, guestHeaders)).body!.getReader();
    await r.read();
    // Consume keepalives while advancing clock, so backpressure is not the reason for closure.
    for (let i = 0; i < 24; i++) {
      await vi.advanceTimersByTimeAsync(12000);
      expect(decoder.decode((await r.read()).value)).toBe(': keepalive\n\n');
    }
    await vi.advanceTimersByTimeAsync(12000);
    expect((await r.read()).done).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});

import { describe, expect, it, vi } from 'vitest';
import { requestBrowserSignOut } from './browser-signout-client';

const origin = 'https://billok.ru';
const csrf = () => Response.json({ csrfToken: 'qa-csrf-token' });
const inactive = () => Response.json(null, { headers: { 'X-Billok-Account-State': 'inactive' } });
const signedOut = () =>
  Response.json({ url: origin + '/login' }, { headers: { 'X-Billok-Account-State': 'inactive' } });
const reject = () => Response.json({ error: 'Доказательство сессии отклонено' }, { status: 403 });

describe('checked browser sign-out', () => {
  it('requires committed revocation acknowledgement and the canonical same-origin login URL', async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(csrf()).mockResolvedValueOnce(signedOut());
    await expect(requestBrowserSignOut(origin, request)).resolves.toBeUndefined();
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls[1]?.[0]).toBe('/api/auth/signout');
    const init = request.mock.calls[1]?.[1];
    expect(init).toMatchObject({ method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error' });
    expect(String(init?.body)).toBe('csrfToken=qa-csrf-token&callbackUrl=https%3A%2F%2Fbillok.ru%2Flogin');
  });
  it('does not interpret a forbidden response or an unconfirmed null session as logout', async () => {
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(csrf())
      .mockResolvedValueOnce(reject())
      .mockResolvedValueOnce(Response.json(null));
    await expect(requestBrowserSignOut(origin, request)).rejects.toThrow('BROWSER_SIGNOUT_NOT_CONFIRMED');
  });
  it('recovers after a committed revocation or expired session only with a definitive inactive result', async () => {
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(csrf())
      .mockResolvedValueOnce(reject())
      .mockResolvedValueOnce(inactive());
    await expect(requestBrowserSignOut(origin, request)).resolves.toBeUndefined();
  });
  it('does not accept an unchecked or external redirect, or a stale active session', async () => {
    for (const response of [
      Response.json({ url: origin + '/login' }),
      Response.json({ url: 'https://other.invalid/login' }, { headers: { 'X-Billok-Account-State': 'inactive' } }),
      Response.json({ url: origin + '/login?error=csrf' }, { headers: { 'X-Billok-Account-State': 'inactive' } }),
    ]) {
      const request = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(csrf())
        .mockResolvedValueOnce(response)
        .mockResolvedValueOnce(Response.json({ user: { id: 'qa' } }));
      await expect(requestBrowserSignOut(origin, request)).rejects.toThrow('BROWSER_SIGNOUT_NOT_CONFIRMED');
    }
  });
  it('does not navigate on a transport failure with no definitive session state', async () => {
    const request = vi.fn<typeof fetch>().mockRejectedValue(Error('network'));
    await expect(requestBrowserSignOut(origin, request)).rejects.toThrow('BROWSER_SIGNOUT_NOT_CONFIRMED');
  });
});

'use client';

import { notifyOtherBrowserViews } from './browser-view-lifecycle';

const deny = () => Error('BROWSER_SIGNOUT_NOT_CONFIRMED');
const options = () => ({
  credentials: 'same-origin' as const,
  cache: 'no-store' as const,
  redirect: 'error' as const,
  signal: AbortSignal.timeout(15000),
});

// The controlling Service Worker signs the actual POST body. Auth.js keeps
// its CSRF check; the route acknowledges success only after DB revocation.
// An HTTP failure must never masquerade as a successful sign-out.
export async function requestBrowserSignOut(origin: string, request: typeof fetch = fetch): Promise<void> {
  try {
    const csrf = await request('/api/auth/csrf', options());
    if (!csrf.ok) throw deny();
    const { csrfToken } = await csrf.json();
    if (typeof csrfToken !== 'string' || !csrfToken) throw deny();
    const response = await request('/api/auth/signout', {
      ...options(),
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Auth-Return-Redirect': '1' },
      body: new URLSearchParams({ csrfToken, callbackUrl: origin + '/login' }),
    });
    if (!response.ok || response.headers.get('X-Billok-Account-State') !== 'inactive') throw deny();
    const result = await response.json();
    if (typeof result?.url !== 'string' || new URL(result.url, origin).href !== origin + '/login') throw deny();
    return;
  } catch {
    // Includes an expired/revoked session and an interrupted response after
    // a committed revocation. An unconfirmed session is NOT an inactive one.
    const response = await request('/api/auth/session', options()).catch(() => null);
    if (
      !response?.ok ||
      response.headers.get('X-Billok-Account-State') !== 'inactive' ||
      (await response.json().catch(() => undefined)) !== null
    )
      throw deny();
  }
}

export async function signOutWithBrowserProof(): Promise<void> {
  await requestBrowserSignOut(window.location.origin);
  notifyOtherBrowserViews();
  window.location.replace('/login');
}

import { expect, type Page } from '@playwright/test';

export async function browserAccountRequest(
  page: Page,
  path: string,
  method: 'GET' | 'POST' | 'DELETE' = 'GET',
  data?: unknown,
) {
  const origin = new URL(page.url());
  if (
    origin.protocol !== 'http:' ||
    !['localhost', '127.0.0.1'].includes(origin.hostname) ||
    !origin.port ||
    !path.startsWith('/api/') ||
    new URL(path, origin).origin !== origin.origin
  )
    throw Error('Disposable loopback browser API only');
  await page.waitForFunction(() => !!navigator.serviceWorker.controller);
  const response = await page.evaluate(
    async ({ path, method, data }) => {
      const res = await fetch(path, {
        method,
        credentials: 'same-origin',
        cache: 'no-store',
        redirect: 'manual',
        ...(data === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) }),
      });
      return { status: res.status, body: await res.text() };
    },
    { path, method, data },
  );
  return {
    status: () => response.status,
    ok: () => response.status >= 200 && response.status < 300,
    text: async () => response.body,
    json: async () => JSON.parse(response.body),
  };
}
export function browserAccountMutation(page: Page, procedure: string, input: unknown) {
  return browserAccountRequest(page, '/api/trpc/' + procedure, 'POST', { json: input });
}
export function browserAccountQuery(page: Page, procedure: string, input?: unknown) {
  const arg = input ? { json: input } : { json: null, meta: { values: ['undefined'], v: 1 } };
  return browserAccountRequest(
    page,
    '/api/trpc/' + procedure + '?batch=1&input=' + encodeURIComponent(JSON.stringify({ '0': arg })),
  );
}
export async function assertBrowserAccount(page: Page, email: string) {
  const response = await browserAccountRequest(page, '/api/auth/session');
  expect(response.status()).toBe(200);
  expect((await response.json())?.user?.email).toBe(email);
}

// Real browser transport for E2E only. No injected key or auth bypass.
import assert from 'node:assert/strict';

/** @param {import('@playwright/test').Page} page @param {string} token */
export async function browserGuestIdentity(page, token) {
  const key = 'sharetab-claim:' + token;
  await page.waitForFunction(
    (key) => {
      try {
        const value = JSON.parse(localStorage.getItem(key) ?? 'null');
        return (
          typeof value?.name === 'string' &&
          /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value.personToken)
        );
      } catch {
        return false;
      }
    },
    key,
    { timeout: 20000 },
  );
  return page.evaluate((key) => JSON.parse(localStorage.getItem(key) ?? 'null'), key);
}

/** @param {import('@playwright/test').Page} page @param {string} token @param {string} name @param {number} [slot] */
export async function joinBrowserGuest(page, token, name, slot) {
  await page.bringToFront();
  await page.goto('/split/' + token + '/claim', { waitUntil: 'domcontentloaded' });
  await page.getByTestId('claim-join-form').waitFor({ state: 'visible', timeout: 20000 });
  if (slot !== undefined) await page.getByTestId('guest-slot-option-' + slot).click();
  await page.getByTestId('claim-name-input').fill(name);
  const joined = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === '/api/trpc/guest.' + (slot === undefined ? 'joinSession' : 'joinGuestSlot'),
    { timeout: 20000 },
  );
  await page.getByTestId('claim-join-btn').click();
  const response = await joined;
  assert.equal(response.status(), 200);
  assert.equal((await response.json()).result.data.json.name, name);

  const identity = await browserGuestIdentity(page, token);
  assert.equal(identity.name, name);
  await page.getByTestId('claim-join-form').waitFor({ state: 'detached', timeout: 20000 });
  await page.getByTestId('claim-item-0').waitFor({ state: 'visible', timeout: 20000 });
  assert.equal((await browserGuestIdentity(page, token)).name, name);
  return identity;
}

/**
 * A direct-API race test does not run the tRPC UI link, which normally
 * prepares the request key before the worker signs a join. Prepare only
 * a fresh local, non-extractable key with the same IndexedDB contract.
 * No session, foreign key, proof or authentication state is injected.
 * @param {import('@playwright/test').Page} page
 */
export async function prepareGuestApiJoin(page) {
  await page.waitForFunction(() => !!navigator.serviceWorker.controller);
  await page.evaluate(async () => {
    if (!isSecureContext || !['localhost', '127.0.0.1'].includes(location.hostname))
      throw Error('Disposable browser QA only');
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open('billok-browser-security-v2', 1);
      req.onupgradeneeded = () => req.result.createObjectStore('keys');
      req.onsuccess = () => resolve(req.result);
      req.onerror = req.onblocked = () => reject(Error('QA key store unavailable'));
    });
    try {
      const candidate = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, [
        'sign',
        'verify',
      ]);
      await new Promise((resolve, reject) => {
        const tx = db.transaction('keys', 'readwrite');
        const store = tx.objectStore('keys');
        const read = store.get('request-key');
        read.onsuccess = () => {
          if (!read.result) store.add(candidate, 'request-key');
          else if (read.result.privateKey?.extractable !== false) tx.abort();
        };
        tx.oncomplete = () => resolve(undefined);
        tx.onabort = tx.onerror = () => reject(Error('QA key preparation failed'));
      });
    } finally {
      db.close();
    }
  });
}

/** @param {import('@playwright/test').Page} page @param {string} procedure @param {Record<string, unknown>} input */
export async function guestBrowserMutation(page, procedure, input) {
  return page.evaluate(
    async ({ procedure, input }) => {
      const selector = input.sessionId ?? input.personToken;
      const headers = {
        'Content-Type': 'application/json',
        ...(typeof selector === 'string' ? { 'X-Billok-Guest-Session': selector } : {}),
      };
      const response = await fetch('/api/trpc/' + procedure, {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        redirect: 'error',
        headers,
        body: JSON.stringify({ json: input }),
      });
      return { status: response.status, body: await response.json() };
    },
    { procedure, input },
  );
}

/** @param {import('@playwright/test').Page} page @param {string} token @param {string} [selector] */
export async function browserReceiptEvent(page, token, selector) {
  return page.evaluate(
    async ({ token, selector }) => {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 10000);
      try {
        const response = await fetch('/api/guest/' + token + '/events', {
          method: 'GET',
          credentials: 'same-origin',
          cache: 'no-store',
          redirect: 'error',
          signal: controller.signal,
          headers: { Accept: 'text/event-stream', ...(selector ? { 'X-Billok-Guest-Session': selector } : {}) },
        });
        const result = {
          status: response.status,
          first: '',
          cacheControl: response.headers.get('cache-control'),
          contentType: response.headers.get('content-type'),
        };
        if (response.ok && response.body) {
          const reader = response.body.getReader(),
            decoder = new TextDecoder();
          try {
            while (!result.first.includes('\n\n')) {
              const part = await reader.read();
              if (part.done) break;
              result.first += decoder.decode(part.value, { stream: true });
              if (result.first.length > 4096) throw Error('Oversized receipt event');
            }
          } finally {
            controller.abort();
            await reader.cancel().catch(() => {});
            reader.releaseLock();
          }
        }
        return result;
      } finally {
        clearTimeout(timeout);
        controller.abort();
      }
    },
    { token, selector },
  );
}

/**
 * @param {import('@playwright/test').Page} page
 * @param {string} first
 * @param {string} second
 * @param {{ ignoreHTTPSErrors?: boolean }} [requestOptions]
 */
export async function verifyBrowserReceiptIsolation(page, first, second, requestOptions = {}) {
  // The optional TLS exception is used only by the network-none QA with its
  // generated certificate; ordinary browser/CI callers retain TLS validation.
  assert.equal((await page.request.get('/api/guest/' + first + '/events', requestOptions)).status(), 404);
  const identity = await joinBrowserGuest(page, first, 'Анна', 1);
  const legacy = await page.request.post('/api/guest/' + first + '/events', {
    ...requestOptions,
    data: { personToken: identity.personToken },
  });
  assert.equal(legacy.status(), 404);
  assert.equal(legacy.headers()['set-cookie'], undefined);
  assert.equal((await browserReceiptEvent(page, first)).status, 404);
  const ready = await browserReceiptEvent(page, first, identity.personToken);
  assert.equal(ready.status, 200);
  assert.match(ready.contentType ?? '', /^text\/event-stream/);
  assert.match(ready.cacheControl ?? '', /no-store/);
  assert.match(ready.first, /event: ready\ndata: \{\}/);
  assert.ok(!ready.first.includes(identity.personToken));
  assert.equal((await browserReceiptEvent(page, second, identity.personToken)).status, 404);
  const forged = await page.request.post('/api/guest/' + first + '/events', {
    ...requestOptions,
    headers: { Origin: 'https://untrusted.invalid' },
    data: { personToken: identity.personToken },
  });
  assert.equal(forged.status(), 403);
  return identity;
}

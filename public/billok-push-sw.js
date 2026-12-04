/* TASK-BILLOK-021: one origin worker for transport and push.
 * It never caches private responses, exports a private key, or accepts
 * signing instructions from window messages. It signs actual requests only.
 */
const BILLOK_SECURITY_PROTOCOL = 2;
const BILLOK_KEY_DB = 'billok-browser-security-v2';
const BILLOK_KEY_STORE = 'keys';
const BILLOK_ACCOUNT_SELECTOR = 'account-session-id';
const BILLOK_UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const BILLOK_COORD = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;

self.addEventListener('install', (event) => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', (event) => event.waitUntil(clients.claim()));
self.addEventListener('message', (event) => {
  // Readiness only. No signing oracle, session ids or keys in messages.
  if (event.data?.type === 'BILLOK_SECURITY_PROTOCOL' && event.ports.length === 1) {
    event.ports[0].postMessage({ protocol: BILLOK_SECURITY_PROTOCOL });
  }
});

function openSecurityDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(BILLOK_KEY_DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(BILLOK_KEY_STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = req.onblocked = () => reject(new Error('security storage unavailable'));
  });
}
async function accountSecurityMaterial() {
  const db = await openSecurityDb();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(BILLOK_KEY_STORE, 'readonly');
      const store = tx.objectStore(BILLOK_KEY_STORE);
      const key = store.get('request-key');
      const selector = store.get(BILLOK_ACCOUNT_SELECTOR);
      tx.oncomplete = () => {
        const pair = key.result,
          stored = selector.result;
        const id = typeof stored === 'string' && BILLOK_UUID.test(stored) ? stored : null;
        if (
          pair?.privateKey?.type !== 'private' ||
          pair.privateKey.extractable !== false ||
          pair.privateKey.algorithm.name !== 'ECDSA' ||
          pair.privateKey.algorithm.namedCurve !== 'P-256' ||
          !pair.privateKey.usages.includes('sign') ||
          pair.publicKey?.type !== 'public' ||
          pair.publicKey.algorithm.name !== 'ECDSA' ||
          pair.publicKey.algorithm.namedCurve !== 'P-256' ||
          !pair.publicKey.usages.includes('verify')
        )
          return resolve({ pair: null, id });
        resolve({ pair, id });
      };
      tx.onabort = tx.onerror = () => reject(new Error('security storage unavailable'));
    });
  } finally {
    db.close();
  }
}

async function clearAccountSelector(id) {
  const db = await openSecurityDb();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(BILLOK_KEY_STORE, 'readwrite');
      const store = tx.objectStore(BILLOK_KEY_STORE);
      const req = store.get(BILLOK_ACCOUNT_SELECTOR);
      let removed = false;
      req.onsuccess = () => {
        if (req.result === id) {
          store.delete(BILLOK_ACCOUNT_SELECTOR);
          removed = true;
        }
      };
      tx.oncomplete = () => resolve(removed);
      tx.onabort = tx.onerror = () => reject(new Error('security storage unavailable'));
    });
  } finally {
    db.close();
  }
}

const proofUtf8 = (text) => new TextEncoder().encode(text);
const proofHex = (bytes) => Array.from(new Uint8Array(bytes), (x) => x.toString(16).padStart(2, '0')).join('');
const proofB64 = (bytes) =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=/g, '');
async function boundedProofBody(request, limit) {
  if (!request.body) return new Uint8Array();
  const length = request.headers.get('content-length');
  if (length !== null && (!/^(?:0|[1-9]\d*)$/.test(length) || Number(length) > limit)) throw Error('request too large');
  const reader = request.clone().body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      total += part.value.byteLength;
      if (total > limit) {
        void reader.cancel().catch(() => {});
        throw Error('request too large');
      }
      chunks.push(part.value);
    }
    const body = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      body.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return body;
  } finally {
    reader.releaseLock();
  }
}

function signableRequest(request) {
  const url = new URL(request.url);
  if (
    url.origin !== self.location.origin ||
    !['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'].includes(request.method)
  )
    return false;
  const path = url.pathname;
  if (path.startsWith('/api/')) {
    return (
      /^\/api\/(?:trpc\/|admin\/|webauthn\/(?:owner\/|email-change\/)|guest\/[^/]+\/events$)/.test(path) ||
      path === '/api/guest/session/resume' ||
      path === '/api/auth/session' ||
      path === '/api/auth/signout'
    );
  }
  // Browser navigations and App Router flight requests, never static assets.
  return request.mode === 'navigate' || request.headers.get('rsc') === '1';
}

async function signedAccountFetch(request, sourceClientId) {
  const url = new URL(request.url);
  const redirect = request.mode === 'navigate' ? 'manual' : 'error';
  let material;
  try {
    material = await accountSecurityMaterial();
  } catch {
    material = null;
  }
  const headers = new Headers(request.headers);
  // The caller supplies only a non-secret selector for the specific receipt
  // operation. Never select a global guest identity for an unrelated tab.
  const guestPath =
    /^\/api\/trpc\/guest\.[A-Za-z0-9_]+$/.test(url.pathname) ||
    url.pathname === '/api/guest/session/resume' ||
    /^\/api\/guest\/[^/]+\/events$/.test(url.pathname);
  const candidate = headers.get('x-billok-guest-session');
  const guestId = guestPath && BILLOK_UUID.test(candidate ?? '') ? candidate : null;
  headers.delete('x-billok-page-target');
  headers.delete('x-billok-browser-proof');
  headers.delete('x-billok-guest-proof');
  headers.delete('x-billok-guest-session');
  headers.delete('x-billok-enrollment-proof');
  headers.delete('x-billok-browser-key');
  const joinEnrollment =
    request.method === 'POST' &&
    !url.search &&
    [
      '/api/trpc/guest.joinSession',
      '/api/trpc/guest.joinGuestSlot',
      '/api/trpc/guest.createClaimSession',
      '/api/trpc/guest.recoverCreatorSession',
    ].includes(url.pathname);
  if (material?.pair && (material.id || guestId || joinEnrollment)) {
    const pub = await crypto.subtle.exportKey('jwk', material.pair.publicKey);
    if (pub.kty !== 'EC' || pub.crv !== 'P-256' || !BILLOK_COORD.test(pub.x ?? '') || !BILLOK_COORD.test(pub.y ?? ''))
      throw Error('invalid browser key');
    const jwk = { crv: 'P-256', kty: 'EC', x: pub.x, y: pub.y };
    const body = await boundedProofBody(request, url.pathname.startsWith('/api/trpc/') ? 2 * 1024 * 1024 : 65536);
    const digest = proofHex(await crypto.subtle.digest('SHA-256', body));
    const thumb = proofHex(await crypto.subtle.digest('SHA-256', proofUtf8(JSON.stringify(jwk))));
    const sign = async (kind, id) => {
      const proofId = crypto.randomUUID(),
        issuedAt = Date.now();
      const transcript = JSON.stringify([
        'billok:browser-request:v2',
        url.origin,
        request.method,
        url.pathname + url.search,
        digest,
        kind,
        id,
        thumb,
        issuedAt,
        proofId,
      ]);
      const signature = proofB64(
        new Uint8Array(
          await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, material.pair.privateKey, proofUtf8(transcript)),
        ),
      );
      return proofB64(proofUtf8(JSON.stringify({ proofId, issuedAt, signature })));
    };
    if (joinEnrollment) {
      headers.set('x-billok-browser-key', proofB64(proofUtf8(JSON.stringify(jwk))));
      headers.set('x-billok-enrollment-proof', await sign('ENROLL', null));
    }
    if (material.id) headers.set('x-billok-browser-proof', await sign('ACCOUNT', material.id));
    if (guestId) {
      headers.set('x-billok-guest-session', guestId);
      headers.set('x-billok-guest-proof', await sign('GUEST', guestId));
    }
  }
  // A modified navigation Request is fetched with manual redirects. Never
  // forward a signed proof through a redirect to another origin or URL.
  const response = await fetch(new Request(request, { headers, cache: 'no-store', redirect }));
  let viewChanged = false;
  // Retire only the selector used by a definitive session check. Never
  // retry a rejected join as anonymous, and never erase the key or guest
  // identity. Compare-and-delete protects a newer login in another tab.
  if (
    material?.id &&
    url.pathname === '/api/auth/session' &&
    request.method === 'GET' &&
    !url.search &&
    response.status === 200 &&
    response.headers.get('x-billok-account-state') === 'inactive'
  ) {
    const result = await response
      .clone()
      .json()
      .catch(() => undefined);
    if (result === null) viewChanged = await clearAccountSelector(material.id);
  }
  if (material?.id && url.pathname === '/api/auth/signout' && request.method === 'POST' && response.ok) {
    const result = await response
      .clone()
      .json()
      .catch(() => null);
    if (typeof result?.url === 'string') await clearAccountSelector(material.id).catch(() => {});
  }
  if (
    response.ok &&
    sourceClientId &&
    (viewChanged ||
      (url.pathname === '/api/auth/signout' && request.method === 'POST') ||
      (url.pathname === '/api/admin/impersonate' && ['POST', 'DELETE'].includes(request.method)))
  ) {
    try {
      for (const client of await self.clients.matchAll({ type: 'window' })) {
        if (client.id !== sourceClientId) client.postMessage({ type: 'BILLOK_VIEW_CHANGED' });
      }
    } catch {
      /* Focus and page restore checks remain in force. */
    }
  }
  return response;
}
self.addEventListener('fetch', (event) => {
  if (!signableRequest(event.request)) return;
  event.respondWith(
    signedAccountFetch(event.request, event.clientId).catch(
      () =>
        new Response('Не удалось подтвердить защищённую сессию BillOK.', {
          status: 503,
          headers: { 'Cache-Control': 'no-store, private', 'Content-Type': 'text/plain; charset=utf-8' },
        }),
    ),
  );
});

self.addEventListener('push', (event) => {
  event.waitUntil(
    (async () => {
      let message = {};
      try {
        message = event.data ? event.data.json() : {};
      } catch {
        // A broken payload never exposes private data or prevents the fallback inbox.
      }
      const path =
        typeof message.url === 'string' && /^\/split\/[A-Za-z0-9_-]+\/claim$/.test(message.url) ? message.url : '/';
      await self.registration.showNotification('BillOK', {
        // Never trust arbitrary push payload text on the lock screen.
        body:
          message.kind === 'cancelled'
            ? 'Подтверждение поступления отменено. Откройте чек в BillOK.'
            : 'Поступление перевода подтверждено. Откройте чек в BillOK.',
        icon: '/icons/icon-192.png',
        badge: '/icons/icon-192.png',
        tag:
          typeof message.tag === 'string' && /^billok-receipt-[0-9a-f-]{36}$/.test(message.tag)
            ? message.tag
            : 'billok-receipt',
        data: { url: path },
      });
    })(),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(
    (async () => {
      const requested = event.notification.data?.url;
      const path =
        typeof requested === 'string' && /^\/split\/[A-Za-z0-9_-]+\/claim$/.test(requested) ? requested : '/';
      const target = new URL(path, self.location.origin).href;
      const windows = await clients.matchAll({ type: 'window', includeUncontrolled: true });
      const existing = windows.find((client) => client.url === target);
      if (existing) return existing.focus();
      return clients.openWindow(target);
    })(),
  );
});

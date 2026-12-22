'use client';

import { getCsrfToken } from 'next-auth/react';
import { notifyOtherBrowserViews } from './browser-view-lifecycle';
import {
  BROWSER_PROOF_UUID,
  type BrowserProofScope,
  canonicalBrowserProofTranscript,
  canonicalBrowserPublicJwk,
  type BrowserPublicJwk,
} from './browser-proof-contract';

const DATABASE = 'billok-browser-security-v2';
const STORE = 'keys';
const SLOT = 'request-key';
const enrollmentPaths = new Set([
  '/api/webauthn/authentication/start',
  '/api/webauthn/authentication/finish',
  '/api/auth/callback/passkey',
  '/api/guest/session/exchange',
  '/api/guest/group/exchange',
]);

const deny = () => new Error('BROWSER_KEY_UNAVAILABLE');
let pending: Promise<CryptoKeyPair> | undefined;

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DATABASE, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(deny());
    req.onblocked = () => reject(deny());
  });
}

function readPair(db: IDBDatabase): Promise<CryptoKeyPair | undefined> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readonly');
    const req = tx.objectStore(STORE).get(SLOT);
    tx.oncomplete = () => resolve(req.result as CryptoKeyPair | undefined);
    tx.onabort = tx.onerror = () => reject(deny());
  });
}

// Never overwrite a concurrently established key. If two tabs create a
// candidate at once, the losing tab must read and use the persisted winner.
function addPair(db: IDBDatabase, candidate: CryptoKeyPair): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).add(candidate, SLOT);
    tx.oncomplete = () => resolve();
    tx.onabort = tx.onerror = () => reject(deny());
  });
}

function checkedPair(pair: CryptoKeyPair): CryptoKeyPair {
  if (
    pair.privateKey?.type !== 'private' ||
    pair.privateKey.extractable !== false ||
    pair.publicKey?.type !== 'public' ||
    pair.privateKey.algorithm.name !== 'ECDSA' ||
    pair.publicKey.algorithm.name !== 'ECDSA' ||
    (pair.privateKey.algorithm as EcKeyAlgorithm).namedCurve !== 'P-256' ||
    (pair.publicKey.algorithm as EcKeyAlgorithm).namedCurve !== 'P-256' ||
    !pair.privateKey.usages.includes('sign') ||
    !pair.publicKey.usages.includes('verify')
  )
    throw deny();
  return pair;
}

async function loadPair(): Promise<CryptoKeyPair> {
  if (!globalThis.isSecureContext || !globalThis.crypto?.subtle || !globalThis.indexedDB) throw deny();
  const db = await openDatabase();
  try {
    const existing = await readPair(db);
    if (existing) return checkedPair(existing);
    const candidate = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, [
      'sign',
      'verify',
    ]);
    try {
      await addPair(db, candidate);
    } catch {
      const winner = await readPair(db);
      if (!winner) throw deny();
      return checkedPair(winner);
    }
    const saved = await readPair(db);
    if (!saved) throw deny();
    return checkedPair(saved);
  } finally {
    db.close();
  }
}

export function browserRequestKey(): Promise<CryptoKeyPair> {
  if (!pending) {
    // Cache only concurrent work, not a key that has been removed from IDB.
    pending = loadPair().finally(() => {
      pending = undefined;
    });
  }
  return pending;
}

const utf8 = (text: string) => new TextEncoder().encode(text);
const hex = (bytes: ArrayBuffer) => Array.from(new Uint8Array(bytes), (x) => x.toString(16).padStart(2, '0')).join('');
const base64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=/g, '');

async function signedHeaders(
  path: string,
  body: string,
  method: string,
  scope: BrowserProofScope,
): Promise<Record<string, string>> {
  if (scope.kind === 'ENROLL' && !enrollmentPaths.has(path)) throw deny();
  const pair = await browserRequestKey();
  const exported = await crypto.subtle.exportKey('jwk', pair.publicKey);
  const jwk: BrowserPublicJwk = { crv: 'P-256', kty: 'EC', x: exported.x ?? '', y: exported.y ?? '' };
  const keyThumbprint = hex(await crypto.subtle.digest('SHA-256', utf8(canonicalBrowserPublicJwk(jwk))));
  const bodyHash = hex(await crypto.subtle.digest('SHA-256', utf8(body)));
  const proofId = crypto.randomUUID(),
    issuedAt = Date.now();
  const transcript = canonicalBrowserProofTranscript({
    origin: window.location.origin,
    method,
    target: path,
    bodyHash,
    scope,
    keyThumbprint,
    issuedAt,
    proofId,
  });
  const signature = base64url(
    new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, pair.privateKey, utf8(transcript))),
  );
  return {
    'X-Billok-Browser-Key': base64url(utf8(JSON.stringify(jwk))),
    'X-Billok-Browser-Proof': base64url(utf8(JSON.stringify({ proofId, issuedAt, signature }))),
  };
}

export async function postBrowserEnrollmentJson<T>(path: string, payload: unknown): Promise<T> {
  const body = JSON.stringify(payload);
  const res = await fetch(path, {
    method: 'POST',
    credentials: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
    headers: {
      'Content-Type': 'application/json',
      ...(await signedHeaders(path, body, 'POST', { kind: 'ENROLL', id: null })),
    },
    body,
  });
  if (!res.ok) throw deny();
  return res.json() as Promise<T>;
}

// Auth.js retains its CSRF check and sole Passkey provider. Its public
// signIn helper cannot add a signature over the exact serialized form,
// so send the same credentials form through our authenticated transport.
export async function signInWithBrowserProof(ticket: string, callbackUrl: string): Promise<void> {
  const csrfToken = await getCsrfToken();
  if (!csrfToken || !/^[A-Za-z0-9_-]{43}$/u.test(ticket)) throw deny();
  const target = new URL(callbackUrl, window.location.origin);
  if (target.origin !== window.location.origin) throw deny();
  const path = '/api/auth/callback/passkey';
  const body = new URLSearchParams({ ticket, csrfToken, callbackUrl: target.href }).toString();
  const res = await fetch(path, {
    method: 'POST',
    credentials: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'X-Auth-Return-Redirect': '1',
      ...(await signedHeaders(path, body, 'POST', { kind: 'ENROLL', id: null })),
    },
    body,
  });
  if (!res.ok) throw deny();
  const data = (await res.json()) as { url?: unknown };
  if (typeof data.url !== 'string') throw deny();
  const result = new URL(data.url, window.location.origin);
  if (result.origin !== window.location.origin || result.searchParams.has('error')) throw deny();
  const id = res.headers.get('X-Billok-Session-Id');
  if (!id || !BROWSER_PROOF_UUID.test(id)) throw deny();
  // This ID is a selector, NOT a bearer credential. Persist it alongside
  // the key for the upcoming Service Worker, never in the secret key slot.
  const db = await openDatabase();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).put(id, 'account-session-id');
      tx.oncomplete = () => resolve();
      tx.onabort = tx.onerror = () => reject(deny());
    });
  } finally {
    db.close();
  }
  const sessionResponse = await fetch('/api/auth/session', {
    credentials: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
    headers: await signedHeaders('/api/auth/session', '', 'GET', { kind: 'ACCOUNT', id }),
  });
  const session = await sessionResponse.json();
  if (!sessionResponse.ok || !session?.user?.id) throw deny();
  notifyOtherBrowserViews();
}

// Explicit guest operations never use an account cookie as guest authority.
// The personal-link secret is only in the exchange request body and is
// deliberately not persisted here. Adopting a returned selector is a UI step.
export type GuestBrowserIdentity = { sessionId: string; personId: string; name: string };
function checkedGuestIdentity(value: unknown): GuestBrowserIdentity {
  const row = value as Partial<GuestBrowserIdentity> | null;
  if (
    !row ||
    typeof row.sessionId !== 'string' ||
    !BROWSER_PROOF_UUID.test(row.sessionId) ||
    typeof row.personId !== 'string' ||
    !BROWSER_PROOF_UUID.test(row.personId) ||
    typeof row.name !== 'string'
  )
    throw deny();
  return { sessionId: row.sessionId, personId: row.personId, name: row.name };
}
export class GuestLinkRequestError extends Error {
  constructor(public readonly status: number) {
    super('GUEST_LINK_REQUEST_FAILED');
  }
}
async function requestGuestLink(token: string, linkSecret: string, preview: boolean) {
  const path = '/api/guest/session/exchange';
  const body = JSON.stringify({ token, linkSecret, ...(preview ? { preview: true } : {}) });
  const response = await fetch(path, {
    method: 'POST',
    credentials: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
    headers: {
      'Content-Type': 'application/json',
      ...(await signedHeaders(path, body, 'POST', { kind: 'ENROLL', id: null })),
    },
    body,
  });
  if (!response.ok) throw new GuestLinkRequestError(response.status);
  return response.json();
}
export async function previewGuestLink(token: string, linkSecret: string): Promise<{ personId: string; name: string }> {
  const row = await requestGuestLink(token, linkSecret, true);
  if (
    !row ||
    typeof row.personId !== 'string' ||
    !BROWSER_PROOF_UUID.test(row.personId) ||
    typeof row.name !== 'string'
  )
    throw deny();
  return { personId: row.personId, name: row.name };
}
export async function exchangeGuestLink(token: string, linkSecret: string): Promise<GuestBrowserIdentity> {
  return checkedGuestIdentity(await requestGuestLink(token, linkSecret, false));
}
export async function resumeGuestBrowserSession(token: string, sessionId: string): Promise<GuestBrowserIdentity> {
  if (!BROWSER_PROOF_UUID.test(sessionId)) throw deny();
  const path = '/api/guest/session/resume';
  const body = JSON.stringify({ token, sessionId });
  const signed = await signedHeaders(path, body, 'POST', { kind: 'GUEST', id: sessionId });
  const response = await fetch(path, {
    method: 'POST',
    credentials: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
    headers: {
      'Content-Type': 'application/json',
      'X-Billok-Guest-Session': sessionId,
      'X-Billok-Guest-Proof': signed['X-Billok-Browser-Proof']!,
    },
    body,
  });
  if (!response.ok) throw deny();
  return checkedGuestIdentity(await response.json());
}

// Group guests have independent selectors; receipt guest and account sessions
// are never accepted as authorization for this endpoint.
export async function exchangeGroupGuestBrowserLink(linkId: string, secret: string) {
  const result = await postBrowserEnrollmentJson<{ sessionId: string }>('/api/guest/group/exchange', {
    linkId,
    secret,
  });
  if (!BROWSER_PROOF_UUID.test(result.sessionId)) throw deny();
  return result.sessionId;
}
export async function groupGuestRequest<T>(sessionId: string, payload: unknown): Promise<T> {
  if (!BROWSER_PROOF_UUID.test(sessionId)) throw deny();
  const path = '/api/guest/group/action';
  const body = JSON.stringify(payload);
  const signed = await signedHeaders(path, body, 'POST', { kind: 'GUEST', id: sessionId });
  const result = await fetch(path, {
    method: 'POST',
    credentials: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
    headers: {
      'Content-Type': 'application/json',
      'X-Billok-Group-Guest-Session': sessionId,
      'X-Billok-Group-Guest-Proof': signed['X-Billok-Browser-Proof']!,
    },
    body,
  });
  const data = await result.json();
  if (!result.ok) throw new GuestLinkRequestError(result.status);
  return data as T;
}

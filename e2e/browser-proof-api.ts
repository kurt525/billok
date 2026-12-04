/**
 * Test-only transport for synthetic accounts on the disposable loopback CI.
 * The application verifies every signature, nonce, ticket and session normally.
 * No server-side test bypass and no key export from a real browser.
 */
import { createHash, generateKeyPairSync, randomUUID, sign, type KeyObject } from 'node:crypto';
import { request, type APIRequestContext } from '@playwright/test';
import {
  BROWSER_PROOF_UUID,
  canonicalBrowserProofTranscript,
  canonicalBrowserPublicJwk,
  type BrowserPublicJwk,
  type BrowserProofScope,
} from '../src/lib/browser-proof-contract';

const BASE = process.env.BASE_URL || 'http://localhost:3001';
const enrollPaths = new Set([
  '/api/webauthn/authentication/start',
  '/api/webauthn/authentication/finish',
  '/api/auth/callback/passkey',
  '/api/guest/session/exchange',
]);
const joinPaths = new Set([
  '/api/trpc/guest.joinSession',
  '/api/trpc/guest.joinGuestSlot',
  '/api/trpc/guest.createClaimSession',
  '/api/trpc/guest.recoverCreatorSession',
]);
type Material = {
  raw: APIRequestContext;
  key: KeyObject;
  jwk: BrowserPublicJwk;
  thumbprint: string;
  accountId: string | null;
};
const materials = new WeakMap<APIRequestContext, Material>();
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
function localOrigin() {
  const url = new URL(BASE);
  if (
    url.protocol !== 'http:' ||
    !['localhost', '127.0.0.1'].includes(url.hostname) ||
    !url.port ||
    url.href !== url.origin + '/'
  )
    throw Error('Disposable loopback QA origin required');
  return url.origin;
}
function target(path: string) {
  const url = new URL(path, localOrigin());
  if (url.origin !== localOrigin() || !url.pathname.startsWith('/api/') || url.hash || url.username || url.password)
    throw Error('Only same-origin QA API requests are supported');
  return url;
}
function material(ctx: APIRequestContext) {
  const value = materials.get(ctx);
  if (!value) throw Error('Explicit QA proof context required');
  return value;
}
export function rawQaApiContext(ctx: APIRequestContext) {
  return material(ctx).raw;
}
export function qaAccountSelector(ctx: APIRequestContext) {
  return material(ctx).accountId;
}
// Explicitly construct a fresh proof for negative/replay tests; the caller
// chooses the physical request and scope and can send it through a raw context.
export function qaProofHeaders(
  ctx: APIRequestContext,
  path: string,
  method: string,
  body: string | Buffer,
  scope: BrowserProofScope,
) {
  const m = material(ctx),
    url = target(path),
    proofId = randomUUID(),
    issuedAt = Date.now();
  const transcript = canonicalBrowserProofTranscript({
    origin: url.origin,
    method,
    target: url.pathname + url.search,
    bodyHash: hash(body),
    scope,
    keyThumbprint: m.thumbprint,
    issuedAt,
    proofId,
  });
  const signature = sign('sha256', Buffer.from(transcript), { key: m.key, dsaEncoding: 'ieee-p1363' }).toString(
    'base64url',
  );
  return {
    'x-billok-browser-key': Buffer.from(JSON.stringify(m.jwk)).toString('base64url'),
    'x-billok-browser-proof': Buffer.from(JSON.stringify({ proofId, issuedAt, signature })).toString('base64url'),
  };
}
type Options = NonNullable<Parameters<APIRequestContext['fetch']>[1]>;
export async function newQaProofContext(): Promise<APIRequestContext> {
  const origin = localOrigin();
  const raw = await request.newContext({ baseURL: origin });
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const pub = publicKey.export({ format: 'jwk' });
  const jwk: BrowserPublicJwk = { crv: 'P-256', kty: 'EC', x: pub.x!, y: pub.y! };
  const m: Material = { raw, key: privateKey, jwk, thumbprint: hash(canonicalBrowserPublicJwk(jwk)), accountId: null };
  async function send(path: string, method: string, options: Options = {}) {
    const url = target(path);
    const headers = new Headers(options.headers);
    // Negative requests which deliberately supply their own proof must use
    // rawQaApiContext, never be silently repaired by the helper.
    for (const name of [
      'x-billok-browser-key',
      'x-billok-browser-proof',
      'x-billok-enrollment-proof',
      'x-billok-guest-proof',
      'x-billok-guest-session',
    ]) {
      if (headers.has(name)) throw Error('Use raw QA context for explicit proof/selector tests');
    }
    if (options.multipart || options.params) throw Error('Serialize QA request target/body explicitly before signing');
    let body: string | Buffer = '';
    if (options.form) {
      if (options.data !== undefined) throw Error('Ambiguous QA request body');
      body =
        typeof options.form === 'string'
          ? options.form
          : new URLSearchParams(Object.entries(options.form).map(([k, v]) => [k, String(v)])).toString();
      if (!headers.has('content-type')) headers.set('content-type', 'application/x-www-form-urlencoded');
    } else if (options.data !== undefined) {
      body =
        Buffer.isBuffer(options.data) || typeof options.data === 'string' ? options.data : JSON.stringify(options.data);
      if (!headers.has('content-type'))
        headers.set(
          'content-type',
          typeof options.data === 'string' || Buffer.isBuffer(options.data)
            ? 'application/octet-stream'
            : 'application/json',
        );
    }
    const exact = url.pathname + url.search;
    if (!['GET', 'HEAD'].includes(method) && !headers.has('origin')) headers.set('origin', origin);
    const enrollment = method === 'POST' && (enrollPaths.has(url.pathname) || joinPaths.has(url.pathname));
    if (enrollment) {
      const proof = qaProofHeaders(ctx, exact, method, body, { kind: 'ENROLL', id: null });
      headers.set('x-billok-browser-key', proof['x-billok-browser-key']);
      headers.set(
        joinPaths.has(url.pathname) ? 'x-billok-enrollment-proof' : 'x-billok-browser-proof',
        proof['x-billok-browser-proof'],
      );
    }
    if (m.accountId && (!enrollment || joinPaths.has(url.pathname))) {
      headers.set(
        'x-billok-browser-proof',
        qaProofHeaders(ctx, exact, method, body, { kind: 'ACCOUNT', id: m.accountId })['x-billok-browser-proof'],
      );
    }
    // Serialize exactly once. Never follow a redirect with a signature bound
    // to a different target; callers may navigate separately as needed.
    const { data: unusedData, form: unusedForm, params: unusedParams, multipart: unusedMultipart, ...rest } = options;
    void unusedData;
    void unusedForm;
    void unusedParams;
    void unusedMultipart;
    const response = await raw.fetch(url.href, {
      ...rest,
      method,
      headers: Object.fromEntries(headers),
      maxRedirects: 0,
      ...(options.data !== undefined || options.form !== undefined ? { data: body } : {}),
    });
    if (exact === '/api/auth/callback/passkey' && response.ok()) {
      const id = response.headers()['x-billok-session-id'];
      if (id && BROWSER_PROOF_UUID.test(id)) m.accountId = id;
    }
    if (exact === '/api/auth/signout' && response.ok()) m.accountId = null;
    return response;
  }
  const ctx = new Proxy(raw, {
    get(object, prop) {
      if (prop === 'fetch')
        return (path: string, options?: Options) => send(path, (options?.method ?? 'GET').toUpperCase(), options);
      if (typeof prop === 'string' && ['get', 'post', 'put', 'patch', 'delete', 'head'].includes(prop))
        return (path: string, options?: Options) => send(path, prop.toUpperCase(), options);
      const value = Reflect.get(object, prop, object);
      return typeof value === 'function' ? value.bind(object) : value;
    },
  });
  materials.set(ctx, m);
  return ctx;
}

// Explicit guest proof transport for API-only tests. A context owns its own
// independently generated key; no selector is implicitly adopted or repaired.
export async function qaGuestMutation(
  ctx: APIRequestContext,
  procedure: string,
  input: Record<string, unknown>,
  selector?: string,
) {
  const path = '/api/trpc/' + procedure;
  if (!/^guest\.[A-Za-z0-9_]+$/.test(procedure)) throw Error('Guest QA procedure required');
  const body = JSON.stringify({ json: input });
  const headers: Record<string, string> = { 'content-type': 'application/json', origin: localOrigin() };
  if (joinPaths.has(path)) {
    const enrollment = qaProofHeaders(ctx, path, 'POST', body, { kind: 'ENROLL', id: null });
    headers['x-billok-browser-key'] = enrollment['x-billok-browser-key'];
    headers['x-billok-enrollment-proof'] = enrollment['x-billok-browser-proof'];
  }
  if (selector !== undefined) {
    if (!BROWSER_PROOF_UUID.test(selector)) throw Error('Guest QA selector must be a UUID');
    headers['x-billok-guest-session'] = selector;
    headers['x-billok-guest-proof'] = qaProofHeaders(ctx, path, 'POST', body, {
      kind: 'GUEST',
      id: selector,
    })['x-billok-browser-proof'];
  }
  return rawQaApiContext(ctx).post(path, { data: body, headers, maxRedirects: 0 });
}

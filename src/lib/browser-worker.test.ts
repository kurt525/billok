import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { randomUUID, webcrypto } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { verifyBrowserRequestProof } from '@/server/lib/browser-request-proof';

const origin = 'https://billok.ru';
const script = readFileSync('public/billok-push-sw.js', 'utf8');

async function fixture(withKey = true) {
  const pair = await webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  const pub = await webcrypto.subtle.exportKey('jwk', pair.publicKey);
  const jwk = { crv: 'P-256', kty: 'EC', x: pub.x, y: pub.y };
  const id = randomUUID();
  const values = new Map<string, unknown>(
    withKey
      ? [
          ['request-key', pair],
          ['account-session-id', id],
        ]
      : [],
  );
  const handlers = new Map<string, (event: unknown) => void>();
  const sender = { id: 'sender', postMessage: vi.fn() };
  const other = { id: 'other', postMessage: vi.fn() };
  const matchAll = vi.fn().mockResolvedValue([sender, other]);
  const network = vi.fn(
    async (request: Request) =>
      new Response('{}', { headers: { 'content-type': 'application/json', 'x-qa-method': request.method } }),
  );
  const db = {
    close: vi.fn(),
    transaction: () => {
      const tx = {
        oncomplete: undefined as undefined | (() => void),
        objectStore: () => ({
          get: (key: string) => {
            const req = { result: values.get(key), onsuccess: undefined as undefined | (() => void) };
            queueMicrotask(() => req.onsuccess?.());
            return req;
          },
          delete: (key: string) => values.delete(key),
        }),
      };
      queueMicrotask(() => queueMicrotask(() => tx.oncomplete?.()));
      return tx;
    },
  };
  const idb = {
    open: () => {
      const req = { result: db, onsuccess: undefined as undefined | (() => void) };
      queueMicrotask(() => req.onsuccess?.());
      return req;
    },
  };
  runInNewContext(script, {
    self: {
      location: { origin },
      clients: { matchAll },
      addEventListener: (name: string, handler: (event: unknown) => void) => handlers.set(name, handler),
    },
    indexedDB: idb,
    crypto: webcrypto,
    Request,
    Response,
    Headers,
    URL,
    TextEncoder,
    Uint8Array,
    Date,
    btoa,
    fetch: network,
  });
  const intercept = (request: Request) => {
    let response: Promise<Response> | undefined;
    handlers.get('fetch')?.({
      request,
      clientId: 'sender',
      respondWith: (result: Promise<Response>) => {
        response = result;
      },
    });
    return response;
  };
  return { id, jwk, pair, handlers, network, intercept, values, sender, other, matchAll };
}

describe('TASK-BILLOK-021 actual worker transport', () => {
  it('signs the exact encoded path, query and actual body; server verifies the worker signature', async () => {
    const f = await fixture();
    const target = '/api/trpc/auth.updateProfile?batch=1';
    const body = '{"json":{"name":"Тест"}}';
    const request = new Request(origin + target, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-billok-page-target': 'untrusted' },
      body,
    });
    await f.intercept(request);
    const outgoing = f.network.mock.calls[0]?.[0];
    expect(outgoing).toBeDefined();
    if (!outgoing) throw Error('missing');
    const proof = JSON.parse(
      Buffer.from(outgoing.headers.get('x-billok-browser-proof')!, 'base64url').toString('utf8'),
    );
    expect(
      verifyBrowserRequestProof({
        publicKey: f.jwk,
        proof,
        origin,
        method: 'POST',
        target,
        body: new Uint8Array(await outgoing.arrayBuffer()),
        scope: { kind: 'ACCOUNT', id: f.id },
        maxBodyBytes: 2 * 1024 * 1024,
      }),
    ).toMatchObject({ proofId: proof.proofId });
    expect(outgoing.headers.has('x-billok-page-target')).toBe(false);
    expect(outgoing.cache).toBe('no-store');
    expect(outgoing.redirect).toBe('error');
  });
  it('uses a fresh proof for each RSC request and preserves the exact query', async () => {
    const f = await fixture();
    const target = '/groups?filter=a%20b&_rsc=x';
    for (let i = 0; i < 2; i++) await f.intercept(new Request(origin + target, { headers: { rsc: '1' } }));
    const a = f.network.mock.calls[0]?.[0],
      b = f.network.mock.calls[1]?.[0];
    expect(a?.url).toBe(origin + target);
    expect(a?.headers.get('x-billok-browser-proof')).not.toBe(b?.headers.get('x-billok-browser-proof'));
    const proof = JSON.parse(Buffer.from(a!.headers.get('x-billok-browser-proof')!, 'base64url').toString('utf8'));
    expect(
      verifyBrowserRequestProof({
        publicKey: f.jwk,
        proof,
        origin,
        method: 'GET',
        target,
        body: new Uint8Array(),
        scope: { kind: 'ACCOUNT', id: f.id },
        maxBodyBytes: 65536,
      }),
    ).toMatchObject({ proofId: proof.proofId });
  });
  it('does not intercept external URLs, static files or the independent Passkey enrollment transport', async () => {
    const f = await fixture();
    for (const url of [
      'https://other.invalid/api/trpc/auth.getProfile',
      origin + '/_next/static/foo.js',
      origin + '/api/auth/callback/passkey',
      origin + '/api/webauthn/authentication/start',
    ]) {
      expect(f.intercept(new Request(url))).toBeUndefined();
    }
    expect(f.network).not.toHaveBeenCalled();
  });
  it('does not mint a key or reuse a caller-supplied proof when the persisted session material is missing', async () => {
    const f = await fixture(false);
    await f.intercept(
      new Request(origin + '/api/auth/session', {
        headers: { 'x-billok-browser-proof': 'untrusted', 'x-billok-page-target': 'untrusted' },
      }),
    );
    const outgoing = f.network.mock.calls[0]?.[0];
    expect(outgoing?.headers.has('x-billok-browser-proof')).toBe(false);
    expect(outgoing?.headers.has('x-billok-page-target')).toBe(false);
    expect(f.values.size).toBe(0);
  });
  it('generates enrollment proof for an unbatched join independently of the account proof', async () => {
    for (const account of [false, true]) {
      const f = await fixture();
      if (!account) f.values.delete('account-session-id');
      const target = '/api/trpc/guest.joinGuestSlot',
        body = '{"json":{"name":"QA"}}';
      await f.intercept(
        new Request(origin + target, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body }),
      );
      const outgoing = f.network.mock.calls[0]![0];
      const key = JSON.parse(Buffer.from(outgoing.headers.get('x-billok-browser-key')!, 'base64url').toString('utf8'));
      const proof = JSON.parse(
        Buffer.from(outgoing.headers.get('x-billok-enrollment-proof')!, 'base64url').toString('utf8'),
      );
      expect(key).toEqual(f.jwk);
      const raw = new Uint8Array(await outgoing.arrayBuffer());
      expect(
        verifyBrowserRequestProof({
          publicKey: key,
          proof,
          origin,
          method: 'POST',
          target,
          body: raw,
          scope: { kind: 'ENROLL', id: null },
          maxBodyBytes: 24576,
        }),
      ).toMatchObject({ proofId: proof.proofId });
      expect(outgoing.headers.has('x-billok-browser-proof')).toBe(account);
    }
  });

  it('signs guest operations without an account and never treats the selector as account authority', async () => {
    const f = await fixture();
    f.values.delete('account-session-id');
    const id = randomUUID(),
      target = '/api/trpc/guest.resumeSession';
    const body = JSON.stringify({ json: { token: 'synthetic', personToken: id } });
    await f.intercept(
      new Request(origin + target, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-billok-guest-session': id, 'x-billok-guest-proof': 'forged' },
        body,
      }),
    );
    const outgoing = f.network.mock.calls[0]?.[0];
    expect(outgoing?.headers.get('x-billok-browser-proof')).toBeNull();
    expect(outgoing?.headers.get('x-billok-guest-session')).toBe(id);
    const proof = JSON.parse(Buffer.from(outgoing!.headers.get('x-billok-guest-proof')!, 'base64url').toString('utf8'));
    expect(
      verifyBrowserRequestProof({
        publicKey: f.jwk,
        proof,
        origin,
        method: 'POST',
        target,
        body: new Uint8Array(await outgoing!.arrayBuffer()),
        scope: { kind: 'GUEST', id },
        maxBodyBytes: 65536,
      }),
    ).toMatchObject({ proofId: proof.proofId });
  });
  it('independently signs account and guest scopes on the same request without nonce reuse', async () => {
    const f = await fixture(),
      id = randomUUID(),
      target = '/api/trpc/guest.heartbeatPresence';
    const body = '{"json":{}}';
    await f.intercept(
      new Request(origin + target, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-billok-guest-session': id },
        body,
      }),
    );
    const outgoing = f.network.mock.calls[0]![0];
    const raw = await outgoing.arrayBuffer();
    const verify = (header: string, kind: 'ACCOUNT' | 'GUEST', selector: string) => {
      const proof = JSON.parse(Buffer.from(outgoing.headers.get(header)!, 'base64url').toString('utf8'));
      return verifyBrowserRequestProof({
        publicKey: f.jwk,
        proof,
        origin,
        method: 'POST',
        target,
        body: new Uint8Array(raw),
        scope: { kind, id: selector },
        maxBodyBytes: 65536,
      });
    };
    const account = verify('x-billok-browser-proof', 'ACCOUNT', f.id);
    const guest = verify('x-billok-guest-proof', 'GUEST', id);
    expect(account.proofId).not.toBe(guest.proofId);
    expect(() => verify('x-billok-guest-proof', 'ACCOUNT', f.id)).toThrow();
  });
  it('strips guest selectors and proofs from account APIs, mixed batches and missing-key requests', async () => {
    for (const [withKey, target] of [
      [true, '/api/trpc/auth.getProfile'],
      [true, '/api/trpc/guest.resumeSession,guest.heartbeatPresence?batch=1'],
      [false, '/api/trpc/guest.resumeSession'],
    ] as const) {
      const f = await fixture(withKey);
      await f.intercept(
        new Request(origin + target, {
          headers: { 'x-billok-guest-session': randomUUID(), 'x-billok-guest-proof': 'forged' },
        }),
      );
      const outgoing = f.network.mock.calls[0]?.[0];
      expect(outgoing?.headers.get('x-billok-guest-session')).toBeNull();
      expect(outgoing?.headers.get('x-billok-guest-proof')).toBeNull();
    }
  });

  it('offers only a protocol readiness handshake, not a window-message signing API', async () => {
    const f = await fixture();
    const port = { postMessage: vi.fn() };
    const handler = f.handlers.get('message');
    handler?.({ data: { type: 'SIGN', path: '/api/auth/session' }, ports: [port] });
    expect(port.postMessage).not.toHaveBeenCalled();
    handler?.({ data: { type: 'BILLOK_SECURITY_PROTOCOL' }, ports: [port] });
    expect(port.postMessage).toHaveBeenCalledWith({ protocol: 2 });
    expect(f.network).not.toHaveBeenCalled();
  });
});

describe('TASK-BILLOK-021 expired account selector recovery', () => {
  const inactive = () =>
    new Response('null', { headers: { 'Content-Type': 'application/json', 'X-Billok-Account-State': 'inactive' } });
  const session = () => new Request(origin + '/api/auth/session');
  const join = () =>
    new Request(origin + '/api/trpc/guest.joinGuestSlot', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
  it('clears only the expired selector after the definitive server response, then permits a new guest join', async () => {
    const f = await fixture();
    f.network.mockResolvedValueOnce(inactive());
    expect((await f.intercept(session()))?.status).toBe(200);
    expect(f.values.has('account-session-id')).toBe(false);
    expect(f.values.get('request-key')).toBe(f.pair);
    await f.intercept(join());
    const sent = f.network.mock.calls[1]![0];
    expect(sent.headers.has('x-billok-browser-proof')).toBe(false);
    expect(sent.headers.has('x-billok-enrollment-proof')).toBe(true);
  });
  it('does not retry a rejected guest enrollment or clear the selector from its response', async () => {
    const f = await fixture();
    f.network.mockResolvedValueOnce(
      new Response('null', { status: 403, headers: { 'X-Billok-Account-State': 'inactive' } }),
    );
    expect((await f.intercept(join()))?.status).toBe(403);
    expect(f.network).toHaveBeenCalledTimes(1);
    expect(f.values.get('account-session-id')).toBe(f.id);
  });
  it('retains the selector on unconfirmed, malformed or unavailable session responses', async () => {
    const f = await fixture();
    for (const response of [
      new Response('null'),
      new Response('null', { status: 503, headers: { 'X-Billok-Account-State': 'inactive' } }),
      new Response('{}', { headers: { 'X-Billok-Account-State': 'inactive' } }),
    ]) {
      f.network.mockResolvedValueOnce(response);
      await f.intercept(session());
      expect(f.values.get('account-session-id')).toBe(f.id);
    }
  });
  it('does not erase a newer login while an older session check is outstanding', async () => {
    const f = await fixture();
    const newer = randomUUID();
    f.network.mockImplementationOnce(async () => {
      f.values.set('account-session-id', newer);
      return inactive();
    });
    await f.intercept(session());
    expect(f.values.get('account-session-id')).toBe(newer);
    expect(f.values.get('request-key')).toBe(f.pair);
  });
  it('retires an inactive selector even if its key was lost, without generating a replacement key', async () => {
    const f = await fixture();
    f.values.delete('request-key');
    f.network.mockResolvedValueOnce(inactive());
    await f.intercept(session());
    expect(f.values.size).toBe(0);
    expect(f.network.mock.calls[0]![0].headers.has('x-billok-browser-proof')).toBe(false);
  });
});

describe('TASK-BILLOK-021 view invalidation notifications', () => {
  it('notifies other controlled documents only after a successful mode transition', async () => {
    const f = await fixture();
    const req = () => new Request(origin + '/api/admin/impersonate', { method: 'DELETE' });
    f.network.mockResolvedValueOnce(new Response('{}', { status: 403 }));
    await f.intercept(req());
    expect(f.other.postMessage).not.toHaveBeenCalled();
    await f.intercept(req());
    expect(f.sender.postMessage).not.toHaveBeenCalled();
    expect(f.other.postMessage).toHaveBeenCalledExactlyOnceWith({ type: 'BILLOK_VIEW_CHANGED' });
  });
  it('notifies other documents when a terminal session check retires its selector, not on a stale response', async () => {
    const f = await fixture(),
      newer = randomUUID();
    const inactive = () => new Response('null', { headers: { 'X-Billok-Account-State': 'inactive' } });
    f.network.mockImplementationOnce(async () => {
      f.values.set('account-session-id', newer);
      return inactive();
    });
    await f.intercept(new Request(origin + '/api/auth/session'));
    expect(f.other.postMessage).not.toHaveBeenCalled();
    f.network.mockResolvedValueOnce(inactive());
    await f.intercept(new Request(origin + '/api/auth/session'));
    expect(f.other.postMessage).toHaveBeenCalledExactlyOnceWith({ type: 'BILLOK_VIEW_CHANGED' });
    expect(f.sender.postMessage).not.toHaveBeenCalled();
  });
});

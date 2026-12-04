import { afterEach, describe, expect, test, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { encode } from 'next-auth/jwt';
import { randomUUID } from 'node:crypto';
import { middleware } from './middleware';
import { PAGE_TARGET_HEADER, readPageTargetStamp, makePageTargetStamp } from '@/lib/page-target-stamp';

const secret = 'billok-qa-only-middleware-session-secret';
const secureName = '__Secure-authjs.session-token';
const localName = 'authjs.session-token';
const proof = 'synthetic-proof-for-target-stamp';

afterEach(() => vi.unstubAllEnvs());

function config(origin = 'https://billok.ru') {
  vi.stubEnv('AUTH_URL', origin);
  vi.stubEnv('NEXTAUTH_URL', origin);
  vi.stubEnv('AUTH_SECRET', secret);
  vi.stubEnv('BILLOK_WEBAUTHN_ORIGIN', origin);
  vi.stubEnv('BILLOK_WEBAUTHN_RP_ID', new URL(origin).hostname);
  vi.stubEnv('NODE_ENV', 'test');
}
const token = (salt: string, legacy = false) =>
  encode({
    token: { id: 'qa-user', ...(legacy ? {} : { browserSessionId: randomUUID(), sessionSecurityValid: true }) },
    secret,
    salt,
  });

describe('TASK-BILLOK-021 page routing is not authentication', () => {
  test('redirects an unsigned HTTPS JWT to the public bootstrap, never to private SSR', async () => {
    config();
    const req = new NextRequest('https://billok.ru/groups', {
      headers: { cookie: secureName + '=' + (await token(secureName)) },
    });
    const response = await middleware(req);
    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toBe('https://billok.ru/session-bootstrap?callbackUrl=%2Fgroups');
    expect(response.headers.get('cache-control')).toContain('no-store');
  });
  test('rejects insecure cookies, legacy JWTs and Authorization fallback', async () => {
    config();
    for (const headers of [
      { cookie: localName + '=' + (await token(localName)) },
      { cookie: secureName + '=' + (await token(secureName, true)) },
      { authorization: 'Bearer ' + (await token(secureName)) },
    ]) {
      const response = await middleware(new NextRequest('https://billok.ru/groups', { headers }));
      expect(response.status).toBe(307);
      expect(response.headers.get('location')).toBe('https://billok.ru/login?callbackUrl=%2Fgroups');
    }
  });
  test('stamps exact target through a trusted TLS proxy without treating stamp as authentication', async () => {
    config();
    const request = new NextRequest('http://billok.ru/groups?_rsc=abc&x=1', {
      headers: {
        host: 'billok.ru',
        'x-forwarded-host': 'billok.ru',
        'x-forwarded-proto': 'https',
        cookie: secureName + '=' + (await token(secureName)),
        'x-billok-browser-proof': proof,
        [PAGE_TARGET_HEADER]: 'forged',
      },
    });
    const response = await middleware(request);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toContain('no-store');
    const stamp = response.headers.get('x-middleware-request-' + PAGE_TARGET_HEADER)!;
    expect(stamp).not.toBe('forged');
    expect(await readPageTargetStamp(secret, stamp, proof, 'https://billok.ru')).toMatchObject({
      method: 'GET',
      target: '/groups?_rsc=abc&x=1',
    });
  });
  test('never preserves a client-supplied stamp, even from a genuine different request', async () => {
    config();
    const cookie = secureName + '=' + (await token(secureName));
    const original = await makePageTargetStamp(secret, {
      origin: 'https://billok.ru',
      method: 'GET',
      target: '/groups?_rsc=x',
      proof,
    });
    const headers = { cookie, 'x-billok-browser-proof': proof, [PAGE_TARGET_HEADER]: original };
    for (const url of ['https://billok.ru/settings?_rsc=x', 'https://billok.ru/groups?_rsc=y']) {
      const response = await middleware(new NextRequest(url, { headers }));
      const actual = response.headers.get('x-middleware-request-' + PAGE_TARGET_HEADER);
      expect(actual).not.toBe(original);
      expect(await readPageTargetStamp(secret, actual!, proof, 'https://billok.ru')).toMatchObject({
        target: new URL(url).pathname + new URL(url).search,
      });
    }
  });

  test('removes supplied internal stamps when no proof was provided', async () => {
    config('http://localhost:3001');
    const request = new NextRequest('http://localhost:3001/login', { headers: { [PAGE_TARGET_HEADER]: 'forged' } });
    const response = await middleware(request);
    expect(response.headers.get('x-middleware-request-' + PAGE_TARGET_HEADER)).toBeNull();
  });
  test('accepts local proof transport for subsequent server verification, but no unsigned local JWT', async () => {
    config('http://localhost:3001');
    const cookie = localName + '=' + (await token(localName));
    const unsigned = await middleware(new NextRequest('http://localhost:3001/groups', { headers: { cookie } }));
    expect(unsigned.headers.get('location')).toContain('/session-bootstrap?');
    const signed = await middleware(
      new NextRequest('http://localhost:3001/groups', { headers: { cookie, 'x-billok-browser-proof': proof } }),
    );
    expect(signed.status).toBe(200);
    expect(
      await readPageTargetStamp(
        secret,
        signed.headers.get('x-middleware-request-' + PAGE_TARGET_HEADER)!,
        proof,
        'http://localhost:3001',
      ),
    ).toMatchObject({ target: '/groups' });
  });
});

describe('TASK-BILLOK-021 canonical routes behind TLS termination', () => {
  const proxy = { host: 'billok.ru', 'x-forwarded-host': 'billok.ru', 'x-forwarded-proto': 'https' };

  test('passes public routes directly without external or internal rewrites', async () => {
    config();
    for (const listener of ['https://0.0.0.0:3000', 'http://127.0.0.1:3000', 'https://billok.ru']) {
      const response = await middleware(new NextRequest(listener + '/login?callbackUrl=%2Fadmin', { headers: proxy }));
      expect(response.status).toBe(200);
      expect(response.headers.get('x-middleware-rewrite')).toBeNull();
      expect(response.headers.get('cache-control')).toContain('no-store');
    }
  });

  test('preserves the cryptographic public origin and exact RSC target without rewriting it', async () => {
    config();
    const listener = 'https://0.0.0.0:3000';
    const target = '/groups?filter=a%20b&_rsc=x';
    const response = await middleware(
      new NextRequest(listener + target, {
        headers: {
          ...proxy,
          cookie: secureName + '=' + (await token(secureName)),
          'x-billok-browser-proof': proof,
          rsc: '1',
        },
      }),
    );
    expect(response.headers.get('x-middleware-rewrite')).toBeNull();
    expect(
      await readPageTargetStamp(
        secret,
        response.headers.get('x-middleware-request-' + PAGE_TARGET_HEADER)!,
        proof,
        'https://billok.ru',
      ),
    ).toMatchObject({ origin: 'https://billok.ru', target, method: 'GET' });
  });

  test('rejects unrelated listeners and forged proxy authority even on public pages', async () => {
    config();
    for (const request of [
      new NextRequest('https://other.invalid/login', { headers: proxy }),
      new NextRequest('https://0.0.0.0:3001/login', { headers: proxy }),
      new NextRequest('https://0.0.0.0:3000/login', { headers: { ...proxy, 'x-forwarded-host': 'other.invalid' } }),
      new NextRequest('https://0.0.0.0:3000/admin', { headers: { ...proxy, 'x-forwarded-proto': 'http' } }),
    ]) {
      const response = await middleware(request);
      expect(response.status).toBe(403);
      expect(response.headers.get('x-middleware-rewrite')).toBeNull();
      expect(response.headers.get('location')).toBeNull();
    }
  });
});

describe('legacy Russian links are redirects, never alternative authorization paths', () => {
  test('preserves the path and query and does not forward the old signature or stamp', async () => {
    config();
    const headers = {
      cookie: secureName + '=' + (await token(secureName)),
      'x-billok-browser-proof': proof,
      [PAGE_TARGET_HEADER]: 'forged',
    };
    for (const path of ['/admin', '/split/private-token/claim?view=a%20b', '/invite/qa-token']) {
      const response = await middleware(new NextRequest('https://billok.ru/ru' + path, { headers }));
      expect(response.status).toBe(307);
      expect(response.headers.get('location')).toBe('https://billok.ru' + path);
      expect(response.headers.get('x-middleware-request-' + PAGE_TARGET_HEADER)).toBeNull();
      expect(response.headers.get('x-middleware-rewrite')).toBeNull();
      expect(response.headers.get('cache-control')).toContain('no-store');
    }
    const response = await middleware(new NextRequest('https://billok.ru/admin'));
    expect(response.headers.get('location')).toBe('https://billok.ru/login?callbackUrl=%2Fadmin');
  });

  test('does not redirect old prefixed API paths or writes', async () => {
    config();
    for (const request of [
      new NextRequest('https://billok.ru/ru/api/auth/session'),
      new NextRequest('https://billok.ru/ru/login', { method: 'POST' }),
    ]) {
      const response = await middleware(request);
      expect(response.status).toBe(404);
      expect(response.headers.get('location')).toBeNull();
    }
  });
});

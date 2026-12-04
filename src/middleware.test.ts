import { afterEach, describe, expect, test, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { encode } from 'next-auth/jwt';
import { randomUUID } from 'node:crypto';
import { middleware } from './middleware';
import { PAGE_TARGET_HEADER, readPageTargetStamp, makePageTargetStamp } from '@/lib/page-target-stamp';

// These tests use /ru paths, which bypass next-intl routing.
vi.mock('next-intl/middleware', () => ({ default: () => vi.fn() }));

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
    const req = new NextRequest('https://billok.ru/ru/groups', {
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
      const response = await middleware(new NextRequest('https://billok.ru/ru/groups', { headers }));
      expect(response.status).toBe(307);
      expect(response.headers.get('location')).toBe('https://billok.ru/login?callbackUrl=%2Fgroups');
    }
  });
  test('stamps exact target through a trusted TLS proxy without treating stamp as authentication', async () => {
    config();
    const request = new NextRequest('http://billok.ru/ru/groups?_rsc=abc&x=1', {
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
      target: '/ru/groups?_rsc=abc&x=1',
    });
  });
  test('preserves a valid original target only for the exact internal locale rewrite', async () => {
    config();
    const cookie = secureName + '=' + (await token(secureName));
    const original = await makePageTargetStamp(secret, {
      origin: 'https://billok.ru',
      method: 'GET',
      target: '/groups?_rsc=x',
      proof,
    });
    const headers = { cookie, 'x-billok-browser-proof': proof, [PAGE_TARGET_HEADER]: original };
    const rewrite = await middleware(new NextRequest('https://billok.ru/ru/groups?_rsc=x', { headers }));
    expect(rewrite.headers.get('x-middleware-request-' + PAGE_TARGET_HEADER)).toBe(original);
    for (const url of ['https://billok.ru/ru/settings?_rsc=x', 'https://billok.ru/ru/groups?_rsc=y']) {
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
    const request = new NextRequest('http://localhost:3001/ru/login', { headers: { [PAGE_TARGET_HEADER]: 'forged' } });
    const response = await middleware(request);
    expect(response.headers.get('x-middleware-request-' + PAGE_TARGET_HEADER)).toBeNull();
  });
  test('accepts local proof transport for subsequent server verification, but no unsigned local JWT', async () => {
    config('http://localhost:3001');
    const cookie = localName + '=' + (await token(localName));
    const unsigned = await middleware(new NextRequest('http://localhost:3001/ru/groups', { headers: { cookie } }));
    expect(unsigned.headers.get('location')).toContain('/session-bootstrap?');
    const signed = await middleware(
      new NextRequest('http://localhost:3001/ru/groups', { headers: { cookie, 'x-billok-browser-proof': proof } }),
    );
    expect(signed.status).toBe(200);
    expect(
      await readPageTargetStamp(
        secret,
        signed.headers.get('x-middleware-request-' + PAGE_TARGET_HEADER)!,
        proof,
        'http://localhost:3001',
      ),
    ).toMatchObject({ target: '/ru/groups' });
  });
});

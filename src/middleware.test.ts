import { afterEach, describe, expect, test, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { encode } from 'next-auth/jwt';
import { middleware } from './middleware';

// Tests use /ru paths, which bypass next-intl routing.
vi.mock('next-intl/middleware', () => ({ default: () => vi.fn() }));

const secret = 'billok-qa-only-middleware-session-secret';
const secureName = '__Secure-authjs.session-token';
const localName = 'authjs.session-token';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('Issue 55: session cookie behind the HTTPS proxy', () => {
  test('reads the configured HTTPS cookie on the internal HTTP request', async () => {
    vi.stubEnv('AUTH_URL', undefined);
    vi.stubEnv('NEXTAUTH_URL', 'https://billok.ru');
    vi.stubEnv('AUTH_SECRET', secret);
    const token = await encode({ token: { id: 'qa-user' }, secret, salt: secureName });
    const req = new NextRequest('http://billok.ru/ru/groups', { headers: { cookie: secureName + '=' + token } });
    const response = await middleware(req);
    expect(response.headers.get('location')).toBeNull();
    expect(response.status).toBe(200);
  });

  test('rejects an insecure cookie at the configured HTTPS origin even with spoofed proxy headers', async () => {
    vi.stubEnv('AUTH_URL', undefined);
    vi.stubEnv('NEXTAUTH_URL', 'https://billok.ru');
    vi.stubEnv('AUTH_SECRET', secret);
    const token = await encode({ token: { id: 'qa-user' }, secret, salt: localName });
    const req = new NextRequest('http://billok.ru/ru/groups', {
      headers: { cookie: localName + '=' + token, 'x-forwarded-proto': 'http' },
    });
    const response = await middleware(req);
    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toBe('https://billok.ru/login?callbackUrl=%2Fgroups');
  });

  test('keeps the existing local HTTP development cookie usable', async () => {
    vi.stubEnv('AUTH_URL', undefined);
    vi.stubEnv('NEXTAUTH_URL', 'http://localhost:3001');
    vi.stubEnv('AUTH_SECRET', secret);
    const token = await encode({ token: { id: 'qa-user' }, secret, salt: localName });
    const req = new NextRequest('http://localhost:3001/ru/groups', { headers: { cookie: localName + '=' + token } });
    const response = await middleware(req);
    expect(response.status).toBe(200);
  });
});

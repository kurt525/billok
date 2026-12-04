import { describe, it, expect } from 'vitest';
import { browserRequestTarget } from './browser-request-target';
const origin = 'https://billok.ru';
const proxy = { host: 'billok.ru', 'x-forwarded-host': 'billok.ru', 'x-forwarded-proto': 'https' };
const path = '/groups?filter=a%20b&_rsc=x';
const request = (url: string, headers: Record<string, string> = {}) => ({ url, headers: new Headers(headers) });
describe('configured browser request target through Next.js listener', () => {
  it('accepts direct public URL and translates only the known internal listener while preserving path and query', () => {
    for (const url of [
      origin + path,
      'https://0.0.0.0:3000' + path,
      'http://127.0.0.1:3000' + path,
      'http://billok.ru' + path,
    ]) {
      expect(browserRequestTarget(request(url, proxy), origin, {}).href).toBe(origin + path);
    }
    const local = 'http://localhost:3001';
    expect(
      browserRequestTarget(
        request('http://127.0.0.1:3001' + path, {
          host: 'localhost:3001',
          'x-forwarded-host': 'localhost:3001',
          'x-forwarded-proto': 'http',
        }),
        local,
        {},
      ).href,
    ).toBe(local + path);
  });
  it('rejects spoofed, ambiguous or incomplete public authority and unrelated listener ports', () => {
    for (const r of [
      request('https://other.invalid' + path, proxy),
      request('https://127.0.0.1:3001' + path, proxy),
      request('http://127.0.0.1:3000' + path, { host: 'billok.ru' }),
      request(origin + path, { ...proxy, host: 'other.invalid' }),
      request(origin + path, { ...proxy, 'x-forwarded-host': 'billok.ru, other.invalid' }),
      request(origin + path, { ...proxy, 'x-forwarded-proto': 'http' }),
      request('http://127.0.0.1:3000//other.invalid/path', proxy),
    ])
      expect(() => browserRequestTarget(r, origin, {})).toThrow('BROWSER_REQUEST_TARGET_INVALID');
  });
});

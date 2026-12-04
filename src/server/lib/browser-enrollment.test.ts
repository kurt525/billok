import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { describe, it, expect, vi } from 'vitest';
import type { PrismaClient } from '@/generated/prisma/client';
import {
  canonicalBrowserProofTranscript,
  canonicalBrowserPublicJwk,
  type BrowserPublicJwk,
} from '@/lib/browser-proof-contract';
import { currentBrowserEnrollment, verifyBrowserEnrollmentRequest, withBrowserEnrollment } from './browser-enrollment';

const env = { NODE_ENV: 'production' };
const origin = 'https://billok.ru';
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');

function fixture(path = '/api/webauthn/authentication/start', body = '{}') {
  const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const key = pair.publicKey.export({ format: 'jwk' }) as BrowserPublicJwk;
  const thumbprint = sha(canonicalBrowserPublicJwk(key));
  const issuedAt = Date.now(),
    proofId = randomUUID();
  const transcript = canonicalBrowserProofTranscript({
    origin,
    method: 'POST',
    target: path,
    bodyHash: sha(body),
    scope: { kind: 'ENROLL', id: null },
    keyThumbprint: thumbprint,
    issuedAt,
    proofId,
  });
  const signature = sign('sha256', Buffer.from(transcript), {
    key: pair.privateKey,
    dsaEncoding: 'ieee-p1363',
  }).toString('base64url');
  const headers = {
    origin,
    'sec-fetch-site': 'same-origin',
    'content-type': path === '/api/auth/callback/passkey' ? 'application/x-www-form-urlencoded' : 'application/json',
    'x-billok-browser-key': b64(key),
    'x-billok-browser-proof': b64({ issuedAt, proofId, signature }),
  };
  const queryRaw = vi.fn().mockResolvedValueOnce([{ proofId }]).mockResolvedValueOnce([]);
  const db = { $queryRaw: queryRaw } as unknown as Pick<PrismaClient, '$queryRaw'>;
  const request = () => new Request(origin + path, { method: 'POST', headers, body });
  return { request, db, queryRaw, key, thumbprint, headers, body, path };
}

describe('TASK-BILLOK-021 HTTP enrollment boundary', () => {
  it('verifies original bytes of the form before Auth.js reconstructs it, without consuming the request body', async () => {
    const f = fixture('/api/auth/callback/passkey', 'ticket=QA%2Btest&csrfToken=synthetic&callbackUrl=%2Fdashboard');
    const req = f.request();
    const result = await verifyBrowserEnrollmentRequest(f.db, req, env);
    expect(result.enrollment).toEqual({ keyThumbprint: f.thumbprint, keyX: f.key.x, keyY: f.key.y });
    expect(new TextDecoder().decode(result.body)).toBe(f.body);
    expect(await req.text()).toBe(f.body);
    expect(Object.isFrozen(result.enrollment)).toBe(true);
    await expect(verifyBrowserEnrollmentRequest(f.db, f.request(), env)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('rejects unknown path, query, method, origin, content type, absent proof and altered bytes', async () => {
    const f = fixture();
    const make = (url = origin + f.path, patch: RequestInit = {}) =>
      new Request(url, { method: 'POST', headers: f.headers, body: f.body, ...patch });
    const h = (changes: Record<string, string>) => ({ ...f.headers, ...changes });
    const tests = [
      make(origin + '/api/webauthn/authentication/finish'),
      make(origin + f.path + '?extra=1'),
      make('https://else.invalid' + f.path),
      make(undefined, { method: 'PUT' }),
      make(undefined, { headers: h({ origin: 'https://else.invalid' }) }),
      make(undefined, { headers: h({ 'sec-fetch-site': 'same-site' }) }),
      make(undefined, { headers: h({ 'content-type': 'text/plain' }) }),
      make(undefined, { headers: h({ 'x-billok-browser-proof': '' }) }),
      make(undefined, { headers: h({ 'x-billok-browser-key': f.headers['x-billok-browser-key'] + '=' }) }),
      make(undefined, { body: '{ }' }),
      make(undefined, { body: 'x'.repeat(24_577) }),
    ];
    for (const req of tests)
      await expect(verifyBrowserEnrollmentRequest(f.db, req, env)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(f.queryRaw).not.toHaveBeenCalled();
  });

  it('requires a separate enrollment proof for an exact, unbatched guest join', async () => {
    const f = fixture('/api/trpc/guest.joinGuestSlot', '{"json":{"name":"QA"}}');
    await expect(verifyBrowserEnrollmentRequest(f.db, f.request(), env)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const headers = new Headers(f.headers);
    headers.set('x-billok-enrollment-proof', headers.get('x-billok-browser-proof')!);
    headers.delete('x-billok-browser-proof');
    for (const url of [origin + f.path + '?batch=1', origin + f.path + ',guest.joinSession']) {
      await expect(
        verifyBrowserEnrollmentRequest(f.db, new Request(url, { method: 'POST', headers, body: f.body }), env),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    }
    const result = await verifyBrowserEnrollmentRequest(
      f.db,
      new Request(origin + f.path, { method: 'POST', headers, body: f.body }),
      env,
    );
    expect(result.enrollment.keyThumbprint).toBe(f.thumbprint);
  });

  it('keeps verified enrollment context separate across concurrent asynchronous callbacks', async () => {
    const a = fixture(),
      b = fixture();
    const first = (await verifyBrowserEnrollmentRequest(a.db, a.request(), env)).enrollment;
    const second = (await verifyBrowserEnrollmentRequest(b.db, b.request(), env)).enrollment;
    expect(currentBrowserEnrollment()).toBeUndefined();
    await Promise.all([
      withBrowserEnrollment(first, async () => {
        await Promise.resolve();
        expect(currentBrowserEnrollment()).toBe(first);
      }),
      withBrowserEnrollment(second, async () => {
        await Promise.resolve();
        expect(currentBrowserEnrollment()).toBe(second);
      }),
    ]);
    expect(currentBrowserEnrollment()).toBeUndefined();
  });
});

import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { encode } from 'next-auth/jwt';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@/generated/prisma/client';
import {
  canonicalBrowserProofTranscript,
  canonicalBrowserPublicJwk,
  type BrowserPublicJwk,
} from '@/lib/browser-proof-contract';
import {
  verifiedAccountRequest,
  accountRequestResult,
  recheckVerifiedAccountRequest,
  renewVerifiedAccountLease,
  revokeFromVerifiedAuthEvent,
  withVerifiedAuthHttpRequest,
} from './verified-account-request';

import { ownerSessionFingerprint } from './owner-passkey-action-approval';
import { upstreamSessionFingerprint } from './upstream-session-binding';

const origin = 'https://billok.ru';
const secret = 'synthetic-qa-jwt-secret-for-account-proof-testing-0123456789';
const cookieName = '__Secure-authjs.session-token';
const env = { NODE_ENV: 'production', AUTH_SECRET: secret };
const sha = (v: string) => createHash('sha256').update(v).digest('hex');

async function fixture() {
  const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const jwk = pair.publicKey.export({ format: 'jwk' }) as BrowserPublicJwk;
  const thumbprint = sha(canonicalBrowserPublicJwk(jwk));
  const id = randomUUID(),
    userId = 'qa-user';
  const user = {
    id: userId,
    name: 'QA',
    email: 'qa@example.ru',
    emailVerified: new Date(),
    suspendedAt: null,
    isPlaceholder: false,
    sessionSecurityVersion: 3,
  };
  const row = {
    id,
    kind: 'ACCOUNT',
    userId,
    userSecurityVersion: 3,
    personId: null,
    guestSplitId: null,
    keyThumbprint: thumbprint,
    keyX: jwk.x,
    keyY: jwk.y,
    createdAt: new Date(Date.now() - 1000),
    expiresAt: new Date(Date.now() + 3600_000),
    revokedAt: null,
    user,
  };
  const marker = { protocolVersion: 2, migrationId: randomUUID(), invariantHash: 'a'.repeat(64) };
  const seen = new Set<string>();
  const proofs = {
    queryRaw: vi.fn(async (_sql: TemplateStringsArray, keyThumbprint: string, proofId: string) => {
      const key = keyThumbprint + ':' + proofId;
      if (seen.has(key)) return [];
      seen.add(key);
      return [{ proofId }];
    }),
  };
  const sessions = { findUnique: vi.fn().mockResolvedValue(row), updateMany: vi.fn().mockResolvedValue({ count: 1 }) };
  const cutover = { findUnique: vi.fn().mockResolvedValue(marker) };
  const transactionQuery = vi.fn(async (sql: TemplateStringsArray) => {
    const statement = sql.join('');
    if (statement.includes('AS now')) return [{ now: new Date() }];
    if (statement.includes('UPDATE "BrowserSession"')) return [{ id }];
    return [{ id }];
  });
  const tx = { $queryRaw: transactionQuery, browserSession: sessions, sessionSecurityCutover: cutover };
  const db = {
    $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(tx)),
    $queryRaw: proofs.queryRaw,
    browserSession: sessions,
    sessionSecurityCutover: cutover,
  } as unknown as Pick<PrismaClient, 'browserSession' | 'sessionSecurityCutover' | '$queryRaw' | '$transaction'>;
  const token = { id: userId, browserSessionId: id, sessionSecurityVersion: 3, sessionSecurityValid: true };
  const mint = (claims: Record<string, unknown> = {}) =>
    encode({ token: { ...token, ...claims }, secret, salt: cookieName, maxAge: 3600 });
  const jwt = await mint();
  const proof = (method: string, path: string, body = '', otherKey = false, scopeId = id) => {
    const signer = otherKey ? generateKeyPairSync('ec', { namedCurve: 'prime256v1' }) : pair;
    const pub = signer.publicKey.export({ format: 'jwk' }) as BrowserPublicJwk;
    const proofId = randomUUID(),
      issuedAt = Date.now();
    const transcript = canonicalBrowserProofTranscript({
      origin,
      method,
      target: path,
      bodyHash: sha(body),
      scope: { kind: 'ACCOUNT', id: scopeId },
      keyThumbprint: sha(canonicalBrowserPublicJwk(pub)),
      issuedAt,
      proofId,
    });
    const signature = sign('sha256', Buffer.from(transcript), {
      key: signer.privateKey,
      dsaEncoding: 'ieee-p1363',
    }).toString('base64url');
    return Buffer.from(JSON.stringify({ proofId, issuedAt, signature })).toString('base64url');
  };
  const request = (
    path: string,
    method = 'GET',
    body = '',
    signed = proof(method, path, body),
    extra: Record<string, string> = {},
  ) =>
    new Request(origin + path, {
      method,
      headers: {
        cookie: cookieName + '=' + jwt,
        'x-billok-browser-proof': signed,
        'content-type': 'application/json',
        ...extra,
      },
      ...(method === 'GET' ? {} : { body }),
    });
  return { db, sessions, proofs, cutover, row, user, token, mint, jwt, proof, request, id, userId, transactionQuery };
}

describe('TASK-BILLOK-021: verified account HTTP boundary', () => {
  it('requires both the issued Auth.js JWT and a proof from the server-stored key', async () => {
    const f = await fixture(),
      path = '/api/trpc/auth.getProfile?batch=1';
    expect(await verifiedAccountRequest(f.db, f.request(path, 'GET', '', ''), env)).toBeNull();
    expect(
      await verifiedAccountRequest(f.db, f.request(path, 'GET', '', f.proof('GET', path, '', true)), env),
    ).toBeNull();
    expect(
      await verifiedAccountRequest(f.db, f.request(path, 'GET', '', f.proof('GET', path), { cookie: '' }), env),
    ).toBeNull();
    expect(f.proofs.queryRaw).not.toHaveBeenCalled();
    const valid = await verifiedAccountRequest(f.db, f.request(path), env);
    expect(valid?.id).toBe(f.id);
    expect(valid?.session.user.id).toBe(f.userId);
  });
  it('does not consume one proof twice within a request, rejects replay by a different request', async () => {
    const f = await fixture(),
      path = '/api/trpc/auth.getProfile';
    const signed = f.proof('GET', path);
    const req = f.request(path, 'GET', '', signed);
    const both = await Promise.all([verifiedAccountRequest(f.db, req, env), verifiedAccountRequest(f.db, req, env)]);
    expect(both[0]).not.toBeNull();
    expect(both[0]).toBe(both[1]);
    expect(f.proofs.queryRaw).toHaveBeenCalledTimes(1);
    expect(await verifiedAccountRequest(f.db, f.request(path, 'GET', '', signed), env)).toBeNull();
    expect(f.proofs.queryRaw).toHaveBeenCalledTimes(2);
  });
  it('rejects altered body, route/query, scope, origin and authorization fallback', async () => {
    const f = await fixture(),
      path = '/api/trpc/auth.updateProfile?batch=1',
      body = '{"name":"QA"}';
    const proof = f.proof('POST', path, body);
    const bad = [
      f.request(path, 'POST', '{}', proof),
      f.request('/api/trpc/auth.updateProfile?batch=2', 'POST', body, proof),
      f.request(path, 'POST', body, f.proof('POST', path, body, false, randomUUID())),
      f.request(path, 'POST', body, proof, { origin: 'https://other.invalid' }),
      f.request(path, 'POST', body, proof, { 'sec-fetch-site': 'same-site' }),
      f.request(path, 'POST', body, proof, { authorization: 'Bearer ' + f.jwt }),
      f.request(path, 'POST', body, proof, { 'content-encoding': 'gzip' }),
    ];
    for (const req of bad) expect(await verifiedAccountRequest(f.db, req, env)).toBeNull();
    expect(f.proofs.queryRaw).not.toHaveBeenCalled();
    const req = f.request(path, 'POST', body, proof);
    expect(await verifiedAccountRequest(f.db, req, env)).not.toBeNull();
    expect(await req.text()).toBe(body);
  });
  it('rejects ambiguous cookie syntax, missing logical session, and invalid security version', async () => {
    const f = await fixture(),
      path = '/api/auth/session',
      proof = f.proof('GET', path);
    for (const cookie of [
      cookieName + '=' + f.jwt + '; ' + cookieName + '=' + f.jwt,
      cookieName + '=' + f.jwt + '; authjs.session-token=' + f.jwt,
      cookieName + '.1=' + f.jwt,
      cookieName + '=' + f.jwt + '; ' + cookieName + '.0=' + f.jwt,
      cookieName + '=' + (await f.mint({ browserSessionId: null })),
      cookieName + '=' + (await f.mint({ sessionSecurityVersion: 2 })),
    ])
      expect(await verifiedAccountRequest(f.db, f.request(path, 'GET', '', proof, { cookie }), env)).toBeNull();
    expect(f.proofs.queryRaw).not.toHaveBeenCalled();
    const midpoint = Math.floor(f.jwt.length / 2);
    expect(
      await verifiedAccountRequest(
        f.db,
        f.request(path, 'GET', '', proof, {
          cookie: cookieName + '.1=' + f.jwt.slice(midpoint) + '; ' + cookieName + '.0=' + f.jwt.slice(0, midpoint),
        }),
        env,
      ),
    ).not.toBeNull();
  });
  it('denies a session revoked during verification and database failure', async () => {
    const f = await fixture(),
      path = '/api/auth/session';
    f.sessions.findUnique.mockResolvedValueOnce(f.row).mockResolvedValueOnce({ ...f.row, revokedAt: new Date() });
    expect(await verifiedAccountRequest(f.db, f.request(path), env)).toBeNull();
    f.proofs.queryRaw.mockRejectedValueOnce(Error('DB'));
    expect(await verifiedAccountRequest(f.db, f.request(path), env)).toBeNull();
  });
  it('rechecks live authority on a stream, without consuming the request nonce again', async () => {
    const f = await fixture(),
      req = f.request('/api/guest/qa/events');
    expect(await verifiedAccountRequest(f.db, req, env)).not.toBeNull();
    // recheck uses the verified request cache, not a new token decode.
    expect(await recheckVerifiedAccountRequest(f.db, req)).not.toBeNull();
    f.sessions.findUnique.mockResolvedValueOnce({ ...f.row, revokedAt: new Date() });
    expect(await recheckVerifiedAccountRequest(f.db, req)).toBeNull();
    expect(f.proofs.queryRaw).toHaveBeenCalledTimes(1);
  });
  it('renews only the verified active lease and requires matching logout event scope', async () => {
    const f = await fixture(),
      account = await verifiedAccountRequest(f.db, f.request('/api/auth/session'), env);
    expect(account).not.toBeNull();
    if (!account) throw Error('missing');
    expect(await renewVerifiedAccountLease(f.db, account)).toBe(true);
    const queries = f.transactionQuery.mock.calls.map(([sql]) => sql.join(''));
    expect(queries[0]).toContain('FROM "User"');
    expect(queries[1]).toContain('FROM "BrowserSession"');
    expect(queries[2]).toContain('clock_timestamp()');
    expect(queries[3]).toContain('GREATEST("expiresAt"');
    expect(queries[3]).toContain('"revokedAt" IS NULL');
    expect(queries[3]).toContain('"expiresAt">(clock_timestamp()');
    f.sessions.findUnique.mockResolvedValueOnce({ ...f.row, revokedAt: new Date() });
    expect(await renewVerifiedAccountLease(f.db, account)).toBe(false);
    f.sessions.findUnique.mockResolvedValueOnce({ ...f.row, expiresAt: new Date(0) });
    expect(await renewVerifiedAccountLease(f.db, account)).toBe(false);
    f.sessions.findUnique.mockResolvedValueOnce({ ...f.row, user: { ...f.user, sessionSecurityVersion: 4 } });
    expect(await renewVerifiedAccountLease(f.db, account)).toBe(false);
    expect(
      f.transactionQuery.mock.calls.filter(([sql]) => sql.join('').includes('UPDATE "BrowserSession"')),
    ).toHaveLength(1);
    await expect(revokeFromVerifiedAuthEvent(f.db, f.token)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await withVerifiedAuthHttpRequest(account, async (scope) => {
      await expect(
        revokeFromVerifiedAuthEvent(f.db, { ...f.token, browserSessionId: randomUUID() }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(scope.revoked).toBe(false);
      await revokeFromVerifiedAuthEvent(f.db, f.token);
      expect(scope.revoked).toBe(true);
    });
  });
});

describe('TASK-BILLOK-021: OpenPGP operation binds to a verified logical login', () => {
  afterEach(() => vi.unstubAllEnvs());
  it('survives JWT re-encryption but rejects a new login and copied JWT', async () => {
    vi.stubEnv('AUTH_SECRET', secret);
    vi.stubEnv('BILLOK_WEBAUTHN_ORIGIN', origin);
    vi.stubEnv('BILLOK_WEBAUTHN_RP_ID', 'billok.ru');
    const f = await fixture(),
      path = '/api/trpc/admin.upstream.proveKey',
      body = '{"json":{}}';
    const a = await upstreamSessionFingerprint(f.db, f.request(path, 'POST', body), f.userId);
    expect(a).toMatch(/^[a-f0-9]{64}$/u);
    const rotated = await f.mint();
    expect(rotated).not.toBe(f.jwt);
    expect(
      await upstreamSessionFingerprint(
        f.db,
        f.request(path, 'POST', body, f.proof('POST', path, body), { cookie: cookieName + '=' + rotated }),
        f.userId,
      ),
    ).toBe(a);
    await expect(upstreamSessionFingerprint(f.db, f.request(path, 'POST', body, ''), f.userId)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(
      upstreamSessionFingerprint(f.db, f.request(path, 'POST', body, f.proof('POST', path, body, true)), f.userId),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const next = await fixture();
    expect(await upstreamSessionFingerprint(next.db, next.request(path, 'POST', body), next.userId)).not.toBe(a);
    // New login on the SAME key also changes the binding.
    const nextId = randomUUID();
    f.sessions.findUnique.mockResolvedValue({ ...f.row, id: nextId });
    const newJWT = await f.mint({ browserSessionId: nextId });
    expect(
      await upstreamSessionFingerprint(
        f.db,
        f.request(path, 'POST', body, f.proof('POST', path, body, false, nextId), {
          cookie: cookieName + '=' + newJWT,
        }),
        f.userId,
      ),
    ).not.toBe(a);
  });
  it('denies replay, a different actor, stale security version and revocation of a verified request', async () => {
    vi.stubEnv('AUTH_SECRET', secret);
    vi.stubEnv('BILLOK_WEBAUTHN_ORIGIN', origin);
    vi.stubEnv('BILLOK_WEBAUTHN_RP_ID', 'billok.ru');
    const f = await fixture(),
      path = '/api/webauthn/owner/approval/start',
      body = '{"action":"UPSTREAM_IMPORT"}';
    const proof = f.proof('POST', path, body),
      req = f.request(path, 'POST', body, proof);
    const first = await upstreamSessionFingerprint(f.db, req, f.userId);
    expect(await upstreamSessionFingerprint(f.db, req, f.userId)).toBe(first);
    expect(f.proofs.queryRaw).toHaveBeenCalledTimes(1);
    await expect(upstreamSessionFingerprint(f.db, f.request(path, 'POST', body, proof), f.userId)).rejects.toThrow();
    await expect(upstreamSessionFingerprint(f.db, req, 'other')).rejects.toThrow();
    await expect(upstreamSessionFingerprint(f.db, null, f.userId)).rejects.toThrow();
    f.sessions.findUnique.mockResolvedValue({ ...f.row, user: { ...f.user, sessionSecurityVersion: 4 } });
    await expect(upstreamSessionFingerprint(f.db, req, f.userId)).rejects.toThrow();
    f.sessions.findUnique.mockResolvedValue({ ...f.row, revokedAt: new Date() });
    await expect(upstreamSessionFingerprint(f.db, req, f.userId)).rejects.toThrow();
  });
});

describe('Owner approval logical session boundary', () => {
  afterEach(() => vi.unstubAllEnvs());
  it('preserves a verified approval across JWT rotation, separates upstream domain, rejects a copied cookie', async () => {
    vi.stubEnv('AUTH_SECRET', secret);
    vi.stubEnv('BILLOK_WEBAUTHN_ORIGIN', origin);
    vi.stubEnv('BILLOK_WEBAUTHN_RP_ID', 'billok.ru');
    const f = await fixture(),
      path = '/api/webauthn/owner/approval/start',
      body = '{"action":"ADD"}';
    const request = f.request(path, 'POST', body);
    const hash = await ownerSessionFingerprint(f.db, request, f.userId);
    expect(hash).not.toBe(await upstreamSessionFingerprint(f.db, request, f.userId));
    expect(
      await ownerSessionFingerprint(
        f.db,
        f.request(path, 'POST', body, f.proof('POST', path, body), { cookie: cookieName + '=' + (await f.mint()) }),
        f.userId,
      ),
    ).toBe(hash);
    await expect(ownerSessionFingerprint(f.db, f.request(path, 'POST', body, ''), f.userId)).rejects.toThrow();
    await expect(ownerSessionFingerprint(f.db, null, f.userId)).rejects.toThrow();
    f.sessions.findUnique.mockResolvedValue({ ...f.row, revokedAt: new Date() });
    await expect(ownerSessionFingerprint(f.db, request, f.userId)).rejects.toThrow();
  });
});

describe('TASK-BILLOK-021 definitive inactive account classification', () => {
  it('distinguishes no cookie, expired, revoked and missing rows from rejected proofs and database errors', async () => {
    const f = await fixture(),
      path = '/api/auth/session';
    expect(await accountRequestResult(f.db, f.request(path, 'GET', '', '', { cookie: '' }), env)).toEqual({
      state: 'inactive',
    });
    for (const row of [{ ...f.row, expiresAt: new Date(0) }, { ...f.row, revokedAt: new Date() }, null]) {
      f.sessions.findUnique.mockResolvedValueOnce(row);
      expect(await accountRequestResult(f.db, f.request(path), env)).toEqual({ state: 'inactive' });
    }
    expect(await accountRequestResult(f.db, f.request(path, 'GET', '', f.proof('GET', path, '', true)), env)).toEqual({
      state: 'unconfirmed',
    });
    f.sessions.findUnique.mockRejectedValueOnce(Error('DB'));
    expect(await accountRequestResult(f.db, f.request(path), env)).toEqual({ state: 'unconfirmed' });
    f.cutover.findUnique.mockResolvedValueOnce(null);
    expect(await accountRequestResult(f.db, f.request(path), env)).toEqual({ state: 'unconfirmed' });
    f.proofs.queryRaw.mockRejectedValueOnce(Error('DB'));
    expect(await accountRequestResult(f.db, f.request(path), env)).toEqual({ state: 'unconfirmed' });
    const request = f.request(path);
    const state = await accountRequestResult(f.db, request, env);
    expect(state.state).toBe('active');
    expect(await verifiedAccountRequest(f.db, request, env)).toEqual(state.state === 'active' ? state.account : null);
  });
});

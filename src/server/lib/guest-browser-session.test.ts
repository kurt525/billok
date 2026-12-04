import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@/generated/prisma/client';
import type { VerifiedBrowserEnrollment } from './browser-enrollment';
import {
  canonicalBrowserProofTranscript,
  canonicalBrowserPublicJwk,
  type BrowserPublicJwk,
} from '@/lib/browser-proof-contract';
import { parseBrowserPublicKey } from './browser-request-proof';
import {
  createGuestBrowserSession,
  exchangeGuestPersonalLink,
  previewGuestPersonalLink,
  resolveGuestBrowserSession,
  revokeGuestBrowserSessions,
} from './guest-browser-session';
import { verifiedGuestRequest, requireVerifiedGuestScope } from './verified-guest-request';
import { newGuestLinkSecret, hashGuestLinkSecret } from './guest-link-secret';

const origin = 'https://billok.ru';
const env = { NODE_ENV: 'production' };
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
function signer() {
  const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const key = parseBrowserPublicKey(pair.publicKey.export({ format: 'jwk' }));
  const enrollment = { keyThumbprint: key.thumbprint, keyX: key.jwk.x, keyY: key.jwk.y } as VerifiedBrowserEnrollment;
  function proof(id: string, method: string, target: string, body = '') {
    const proofId = randomUUID(),
      issuedAt = Date.now();
    const message = canonicalBrowserProofTranscript({
      origin,
      method,
      target,
      bodyHash: sha(body),
      scope: { kind: 'GUEST', id },
      keyThumbprint: sha(canonicalBrowserPublicJwk(key.jwk as BrowserPublicJwk)),
      issuedAt,
      proofId,
    });
    const signature = sign('sha256', Buffer.from(message), {
      key: pair.privateKey,
      dsaEncoding: 'ieee-p1363',
    }).toString('base64url');
    return Buffer.from(JSON.stringify({ proofId, issuedAt, signature })).toString('base64url');
  }
  return { enrollment, proof };
}
function fixture() {
  const a = signer(),
    b = signer(),
    token = newGuestLinkSecret(),
    linkSecret = newGuestLinkSecret(),
    personId = randomUUID(),
    receiptId = 'qa-receipt';
  const now = new Date(),
    expiry = new Date(now.getTime() + 86_400_000);
  const receipt = {
    id: receiptId,
    shareToken: hashGuestLinkSecret(token),
    expiresAt: expiry,
    updatedAt: now,
    people: [
      { id: personId, name: 'Тестовый гость', personToken: linkSecret },
      { id: randomUUID(), name: 'Свободное место' },
    ],
  };
  const rows = new Map<string, Record<string, unknown>>();
  const nonces = new Set<string>();
  const sessions = {
    findFirst: vi.fn(
      async ({ where }: { where: Record<string, unknown> }) =>
        Array.from(rows.values()).find(
          (r) =>
            r.kind === where.kind &&
            r.guestSplitId === where.guestSplitId &&
            r.personId === where.personId &&
            r.keyThumbprint === where.keyThumbprint &&
            r.revokedAt === null &&
            (r.expiresAt as Date) > (where.expiresAt as { gt: Date }).gt,
        ) ?? null,
    ),
    create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
      const row = { ...data, userId: null, userSecurityVersion: null, revokedAt: null };
      rows.set(data.id as string, row);
      return row;
    }),
    findUnique: vi.fn(async ({ where }: { where: { id: string } }) => rows.get(where.id) ?? null),
    updateMany: vi.fn(async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
      let count = 0;
      for (const row of rows.values())
        if (
          row.kind === where.kind &&
          row.guestSplitId === where.guestSplitId &&
          row.personId === where.personId &&
          row.revokedAt === null
        ) {
          Object.assign(row, data);
          count++;
        }
      return { count };
    }),
  };
  const split = {
    findUnique: vi.fn(async ({ where }: { where: { id?: string; shareToken?: string } }) =>
      where.id === receiptId || where.shareToken === receipt.shareToken ? receipt : null,
    ),
    update: vi.fn(async () => ({ id: receiptId })),
  };
  const cutover = {
    findUnique: vi
      .fn()
      .mockResolvedValue({ protocolVersion: 2, migrationId: randomUUID(), invariantHash: 'a'.repeat(64) }),
  };
  const proofs = {
    queryRaw: vi.fn(async (_sql: TemplateStringsArray, keyThumbprint: string, proofId: string) => {
      const nonce = keyThumbprint + ':' + proofId;
      if (nonces.has(nonce)) return [];
      nonces.add(nonce);
      return [{ proofId }];
    }),
  };
  const raw = {
    browserSession: sessions,
    guestSplit: split,
    sessionSecurityCutover: cutover,
    $queryRaw: proofs.queryRaw,
  };
  const db = {
    ...raw,
    $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(raw)),
  } as unknown as PrismaClient;
  const exchange = (enrollment = a.enrollment, secret = linkSecret) =>
    exchangeGuestPersonalLink(db, { shareToken: token, linkSecret: secret, enrollment, now });
  const path = '/api/guest/session/resume';
  const body = (id: string, t = token) => JSON.stringify({ token: t, sessionId: id });
  const request = (id: string, signed: string, payload = body(id), headers: Record<string, string> = {}) =>
    new Request(origin + path, {
      method: 'POST',
      headers: {
        origin,
        'content-type': 'application/json',
        'x-billok-guest-session': id,
        'x-billok-guest-proof': signed,
        ...headers,
      },
      body: payload,
    });
  return {
    db,
    raw,
    a,
    b,
    receipt,
    rows,
    token,
    linkSecret,
    personId,
    receiptId,
    now,
    expiry,
    sessions,
    split,
    cutover,
    proofs,
    exchange,
    path,
    body,
    request,
  };
}
describe('guest browser session and independent personal link', () => {
  it('preview never creates a browser session or returns a credential', async () => {
    const f = fixture();
    expect(await previewGuestPersonalLink(f.db, f.token, f.linkSecret, f.now)).toEqual({
      personId: f.personId,
      name: 'Тестовый гость',
    });
    expect(f.sessions.create).not.toHaveBeenCalled();
    expect(f.split.update).not.toHaveBeenCalled();
    await expect(previewGuestPersonalLink(f.db, f.token, newGuestLinkSecret(), f.now)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
  });

  it('creates an independent UUID, never returns the personal link, and reuses a same-key session until receipt expiry', async () => {
    const f = fixture();
    const first = await f.exchange();
    expect(first).toEqual({
      sessionId: expect.stringMatching(/^[a-f0-9-]{36}$/u),
      personId: f.personId,
      name: 'Тестовый гость',
    });
    expect(JSON.stringify(first)).not.toContain(f.linkSecret);
    expect(f.rows.get(first.sessionId)).toMatchObject({
      kind: 'GUEST',
      guestSplitId: f.receiptId,
      personId: f.personId,
      userId: null,
      userSecurityVersion: null,
      expiresAt: f.expiry,
    });
    expect(await f.exchange()).toEqual(first);
    expect(f.sessions.create).toHaveBeenCalledTimes(1);
    expect(f.split.update).toHaveBeenCalledWith({
      where: { id: f.receiptId },
      data: { updatedAt: f.now },
      select: { id: true },
    });
    const second = await f.exchange(f.b.enrollment);
    expect(second.personId).toBe(first.personId);
    expect(second.sessionId).not.toBe(first.sessionId);
  });
  it('does not authorize an old or invented link, unclaimed slot, missing cutover or a copied join key with a different browser', async () => {
    const f = fixture();
    await expect(f.exchange(f.a.enrollment, newGuestLinkSecret())).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      createGuestBrowserSession(f.db, {
        receiptId: f.receiptId,
        personId: f.receipt.people[1]!.id,
        enrollment: f.a.enrollment,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    f.cutover.findUnique.mockResolvedValueOnce(null);
    await expect(f.exchange()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const valid = await f.exchange();
    await expect(
      createGuestBrowserSession(f.db, {
        receiptId: f.receiptId,
        personId: f.personId,
        enrollment: f.a.enrollment,
        now: f.now,
        requireExisting: true,
      }),
    ).resolves.toEqual(valid);
    await expect(
      createGuestBrowserSession(f.db, {
        receiptId: f.receiptId,
        personId: f.personId,
        enrollment: f.b.enrollment,
        now: f.now,
        requireExisting: true,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(f.sessions.create).toHaveBeenCalledTimes(1);
  });
  it('requires a valid signature from the original key, binds the body and independently consumes a nonce', async () => {
    const f = fixture(),
      { sessionId: id } = await f.exchange();
    const body = f.body(id),
      proof = f.a.proof(id, 'POST', f.path, body);
    expect(await verifiedGuestRequest(f.db, f.request(id, ''), env)).toBeNull();
    expect(await verifiedGuestRequest(f.db, f.request(id, f.b.proof(id, 'POST', f.path, body)), env)).toBeNull();
    expect(await verifiedGuestRequest(f.db, f.request(id, proof, f.body(id, newGuestLinkSecret())), env)).toBeNull();
    expect(
      await verifiedGuestRequest(f.db, f.request(id, proof, body, { origin: 'https://other.invalid' }), env),
    ).toBeNull();
    expect(f.proofs.queryRaw).not.toHaveBeenCalled();
    const req = f.request(id, proof);
    const [verified, again] = await Promise.all([
      verifiedGuestRequest(f.db, req, env),
      verifiedGuestRequest(f.db, req, env),
    ]);
    expect(verified).toMatchObject({ id, receiptId: f.receiptId, personId: f.personId });
    expect(verified).toBe(again);
    expect(f.proofs.queryRaw).toHaveBeenCalledTimes(1);
    expect(await verifiedGuestRequest(f.db, f.request(id, proof), env)).toBeNull();
    expect(await req.text()).toBe(body);
    expect(await requireVerifiedGuestScope(f.db, verified, { token: f.token, sessionId: id })).toMatchObject({
      personId: f.personId,
    });
    for (const input of [
      { token: newGuestLinkSecret(), sessionId: id },
      { token: f.token, sessionId: randomUUID() },
      { token: f.token, sessionId: id, receiptId: 'other' },
    ]) {
      await expect(requireVerifiedGuestScope(f.db, verified, input)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    }
    await expect(requireVerifiedGuestScope(f.db, null, { token: f.token, sessionId: id })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
  });
  it('revokes both browsers of only that person; denies removed and expired receipts and old secrets as selectors', async () => {
    const f = fixture(),
      first = await f.exchange(),
      second = await f.exchange(f.b.enrollment);
    await revokeGuestBrowserSessions(f.db, f.receiptId, f.personId);
    for (const id of [first.sessionId, second.sessionId])
      await expect(resolveGuestBrowserSession(f.db, id)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const third = await f.exchange();
    await expect(resolveGuestBrowserSession(f.db, f.linkSecret)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(resolveGuestBrowserSession(f.db, third.sessionId, f.expiry)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    f.receipt.people.splice(0, 1);
    await expect(resolveGuestBrowserSession(f.db, third.sessionId)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
});

import { createHash, generateKeyPairSync, randomUUID, sign, webcrypto } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@/generated/prisma/client';
import {
  canonicalBrowserProofTranscript,
  canonicalBrowserPublicJwk,
  type BrowserPublicJwk,
} from '@/lib/browser-proof-contract';
import {
  parseBrowserPublicKey,
  verifyBrowserRequestProof,
  verifyAndConsumeBrowserRequestProof,
  type BrowserProofInput,
} from './browser-request-proof';

const NOW = 1_800_000_000_000;
const sha = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');

function fixture() {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const jwk = publicKey.export({ format: 'jwk' }) as BrowserPublicJwk;
  const origin = 'https://billok.ru';
  const method = 'POST';
  const target = '/api/trpc/guest.editPersonName?batch=1';
  const body = Buffer.from('{"name":"QA"}');
  const scope = { kind: 'GUEST', id: randomUUID() } as const;
  const proofId = randomUUID();
  const issuedAt = NOW;
  const keyThumbprint = sha(canonicalBrowserPublicJwk(jwk));
  const msg = canonicalBrowserProofTranscript({
    origin,
    method,
    target,
    bodyHash: sha(body),
    scope,
    keyThumbprint,
    issuedAt,
    proofId,
  });
  const signature = sign('sha256', Buffer.from(msg), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString(
    'base64url',
  );
  const input: BrowserProofInput = {
    publicKey: jwk,
    proof: { issuedAt, proofId, signature },
    origin,
    method,
    target,
    body,
    scope,
    now: NOW,
    maxBodyBytes: 1024,
  };
  return { input, proofId, keyThumbprint, jwk, privateKey };
}

describe('TASK-BILLOK-021 request proof primitive (not session authorization)', () => {
  it('accepts a real P-256 signature bound to the exact request and logical session', () => {
    const f = fixture();
    expect(verifyBrowserRequestProof(f.input)).toEqual({
      keyThumbprint: f.keyThumbprint,
      proofId: f.proofId,
      issuedAt: NOW,
      expiresAt: new Date(NOW + 65_000),
    });
  });
  it('interoperates with the browser WebCrypto ECDSA encoding, without exporting a private key', async () => {
    const keys = await webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
    await expect(webcrypto.subtle.exportKey('jwk', keys.privateKey)).rejects.toThrow();
    const exported = await webcrypto.subtle.exportKey('jwk', keys.publicKey);
    const jwk: BrowserPublicJwk = { crv: 'P-256', kty: 'EC', x: exported.x!, y: exported.y! };
    const f = fixture();
    const scope = { kind: 'ACCOUNT', id: randomUUID() } as const;
    const transcript = canonicalBrowserProofTranscript({
      origin: f.input.origin,
      method: f.input.method,
      target: f.input.target,
      bodyHash: sha(f.input.body),
      scope,
      keyThumbprint: sha(canonicalBrowserPublicJwk(jwk)),
      issuedAt: NOW,
      proofId: f.proofId,
    });
    const signature = Buffer.from(
      await webcrypto.subtle.sign(
        { name: 'ECDSA', hash: 'SHA-256' },
        keys.privateKey,
        new TextEncoder().encode(transcript),
      ),
    ).toString('base64url');
    expect(
      verifyBrowserRequestProof({
        ...f.input,
        publicKey: jwk,
        scope,
        proof: { issuedAt: NOW, proofId: f.proofId, signature },
      }).proofId,
    ).toBe(f.proofId);
  });
  it('rejects altered method, path/query, body, origin, scope, expiry and key', () => {
    const f = fixture();
    const bad: Partial<BrowserProofInput>[] = [
      { method: 'PUT' },
      { target: '/api/trpc/guest.resumeSession?batch=1' },
      { target: '/api/trpc/guest.editPersonName?batch=2' },
      { body: Buffer.from('{}') },
      { origin: 'https://other.invalid' },
      { scope: { kind: 'ACCOUNT', id: f.input.scope.id! } },
      { scope: { kind: 'GUEST', id: randomUUID() } },
      { scope: { kind: 'ENROLL', id: null } },
      { now: NOW + 60_001 },
      { now: NOW - 5_001 },
      { maxBodyBytes: 1 },
      { publicKey: fixture().jwk },
    ];
    for (const change of bad)
      expect(() => verifyBrowserRequestProof({ ...f.input, ...change })).toThrow('BROWSER_PROOF_INVALID');
  });
  it('rejects invalid EC points, private JWK fields and malformed proof signatures', () => {
    const f = fixture();
    for (const key of [
      { ...f.jwk, x: 'A'.repeat(43), y: 'A'.repeat(43) },
      { ...f.jwk, d: 'secret' },
      { ...f.jwk, x: 'A'.repeat(42) + 'B' },
      { ...f.jwk, crv: 'P-384' },
    ]) {
      expect(() => parseBrowserPublicKey(key)).toThrow('BROWSER_PROOF_INVALID');
    }
    const proof = f.input.proof as Record<string, unknown>;
    for (const signature of ['', 'A'.repeat(86) + '=', 'A'.repeat(85) + 'B', 'A'.repeat(86)]) {
      expect(() => verifyBrowserRequestProof({ ...f.input, proof: { ...proof, signature } })).toThrow(
        'BROWSER_PROOF_INVALID',
      );
    }
  });
  it('rejects URL normalization ambiguity, extra proof fields and malformed nonces', () => {
    const f = fixture();
    const base = {
      origin: f.input.origin,
      method: f.input.method,
      target: f.input.target,
      bodyHash: sha(f.input.body),
      scope: f.input.scope,
      keyThumbprint: f.keyThumbprint,
      issuedAt: NOW,
      proofId: f.proofId,
    };
    for (const target of ['//billok.ru/api', '/a/../api', '/api#fragment', '/api\\\\other', '/api?x=%ZZ', '/api?']) {
      expect(() => canonicalBrowserProofTranscript({ ...base, target })).toThrow('BROWSER_PROOF_INVALID');
    }
    expect(() =>
      verifyBrowserRequestProof({
        ...f.input,
        proof: { ...(f.input.proof as object), proofId: '00000000-0000-0000-0000-000000000000' },
      }),
    ).toThrow();
    expect(() =>
      verifyBrowserRequestProof({ ...f.input, proof: { ...(f.input.proof as object), extra: true } }),
    ).toThrow();
  });
  it('commits verified nonces once, denies duplicates and database failures', async () => {
    const f = fixture();
    const queryRaw = vi
      .fn()
      .mockResolvedValueOnce([{ proofId: f.proofId }])
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(Error('DB'));
    const db = { $queryRaw: queryRaw } as unknown as Pick<PrismaClient, '$queryRaw'>;
    await expect(verifyAndConsumeBrowserRequestProof(db, f.input)).resolves.toBeUndefined();
    await expect(verifyAndConsumeBrowserRequestProof(db, f.input)).rejects.toThrow('BROWSER_PROOF_INVALID');
    await expect(verifyAndConsumeBrowserRequestProof(db, f.input)).rejects.toThrow('DB');
    expect(queryRaw).toHaveBeenCalledTimes(3);
    await expect(
      verifyAndConsumeBrowserRequestProof(db, { ...f.input, body: Buffer.from('tampered') }),
    ).rejects.toThrow();
    expect(queryRaw).toHaveBeenCalledTimes(3);
    const [sql, thumb, id, issuedAt] = queryRaw.mock.calls[0]!;
    expect(sql.join('')).toContain('ON CONFLICT DO NOTHING');
    expect(sql.join('')).toContain('clock_timestamp()');
    expect([thumb, id, issuedAt]).toEqual([f.keyThumbprint, f.proofId, NOW]);
  });
});

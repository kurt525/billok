import { createHash, createPublicKey, verify } from 'node:crypto';
import { z } from 'zod';
import type { PrismaClient } from '@/generated/prisma/client';
import {
  BROWSER_PROOF_COORDINATE,
  BROWSER_PROOF_FUTURE_SKEW_MS,
  BROWSER_PROOF_MAX_AGE_MS,
  BROWSER_PROOF_UUID,
  canonicalBrowserProofTranscript,
  canonicalBrowserPublicJwk,
  type BrowserProofScope,
  type BrowserPublicJwk,
} from '@/lib/browser-proof-contract';

const publicKeySchema = z.strictObject({
  crv: z.literal('P-256'),
  kty: z.literal('EC'),
  x: z.string().regex(BROWSER_PROOF_COORDINATE),
  y: z.string().regex(BROWSER_PROOF_COORDINATE),
});
const proofSchema = z.strictObject({
  proofId: z.string().regex(BROWSER_PROOF_UUID),
  issuedAt: z.number().int().positive(),
  signature: z.string().regex(/^[A-Za-z0-9_-]{85}[AQgw]$/u),
});

const deny = () => new Error('BROWSER_PROOF_INVALID');
const sha256 = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');

export function parseBrowserPublicKey(input: unknown) {
  const parsed = publicKeySchema.safeParse(input);
  if (!parsed.success) throw deny();
  const jwk: BrowserPublicJwk = parsed.data;
  try {
    // Checking only coordinate lengths would accept invalid EC points.
    const key = createPublicKey({ key: jwk, format: 'jwk' });
    if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') throw deny();
    return { key, jwk, thumbprint: sha256(canonicalBrowserPublicJwk(jwk)) };
  } catch {
    throw deny();
  }
}

export type BrowserProofInput = {
  publicKey: unknown;
  proof: unknown;
  origin: string;
  method: string;
  target: string;
  scope: BrowserProofScope;
  // Actual bounded request bytes, not a digest supplied by the caller.
  body: Uint8Array;
  maxBodyBytes: number;
  now?: number;
};

export function verifyBrowserRequestProof(input: BrowserProofInput) {
  const now = input.now ?? Date.now();
  const parsed = proofSchema.safeParse(input.proof);
  if (
    !parsed.success ||
    !Number.isSafeInteger(now) ||
    now <= 0 ||
    !Number.isSafeInteger(input.maxBodyBytes) ||
    input.maxBodyBytes < 0 ||
    !(input.body instanceof Uint8Array) ||
    input.body.byteLength > input.maxBodyBytes ||
    ((input.method === 'GET' || input.method === 'HEAD') && input.body.byteLength !== 0)
  )
    throw deny();

  const { issuedAt, proofId, signature } = parsed.data;
  if (issuedAt < now - BROWSER_PROOF_MAX_AGE_MS || issuedAt > now + BROWSER_PROOF_FUTURE_SKEW_MS) throw deny();
  const { key, thumbprint } = parseBrowserPublicKey(input.publicKey);
  const raw = Buffer.from(signature, 'base64url');
  if (raw.length !== 64 || raw.toString('base64url') !== signature) throw deny();
  try {
    const transcript = canonicalBrowserProofTranscript({
      origin: input.origin,
      method: input.method,
      target: input.target,
      bodyHash: sha256(input.body),
      scope: input.scope,
      keyThumbprint: thumbprint,
      issuedAt,
      proofId,
    });
    if (!verify('sha256', Buffer.from(transcript, 'utf8'), { key, dsaEncoding: 'ieee-p1363' }, raw)) throw deny();
  } catch {
    throw deny();
  }
  // Keep the nonce longer than its entire acceptance window, including
  // a proof issued slightly in the future. Cleanup must respect this expiry.
  return {
    keyThumbprint: thumbprint,
    proofId,
    issuedAt,
    expiresAt: new Date(Math.max(now, issuedAt) + BROWSER_PROOF_MAX_AGE_MS + BROWSER_PROOF_FUTURE_SKEW_MS),
  };
}

// Commit the nonce independently of business logic, and check freshness
// against the shared database clock at insertion AND after any conflict
// wait. A suspended process cannot reinsert an old proof after cleanup.
export async function consumeVerifiedBrowserProof(
  db: Pick<PrismaClient, '$queryRaw'>,
  proof: ReturnType<typeof verifyBrowserRequestProof>,
): Promise<void> {
  const rows = await db.$queryRaw<{ proofId: string }[]>`
    WITH input AS (
      SELECT ${proof.keyThumbprint}::varchar(64) AS thumb,
        ${proof.proofId}::uuid AS nonce,
        to_timestamp(${proof.issuedAt}::double precision / 1000) AS issued
    ), inserted AS (
      INSERT INTO "BrowserRequestProof" ("keyThumbprint","proofId","expiresAt")
      SELECT thumb,nonce,(GREATEST(clock_timestamp(),issued) AT TIME ZONE 'UTC')
        + ${BROWSER_PROOF_MAX_AGE_MS + BROWSER_PROOF_FUTURE_SKEW_MS} * interval '1 millisecond'
      FROM input
      WHERE issued >= clock_timestamp() - ${BROWSER_PROOF_MAX_AGE_MS} * interval '1 millisecond'
        AND issued <= clock_timestamp() + ${BROWSER_PROOF_FUTURE_SKEW_MS} * interval '1 millisecond'
      ON CONFLICT DO NOTHING RETURNING "proofId"
    )
    SELECT "proofId" FROM inserted CROSS JOIN input
    WHERE issued >= clock_timestamp() - ${BROWSER_PROOF_MAX_AGE_MS} * interval '1 millisecond'
      AND issued <= clock_timestamp() + ${BROWSER_PROOF_FUTURE_SKEW_MS} * interval '1 millisecond'
  `;
  if (rows.length !== 1 || rows[0]?.proofId !== proof.proofId) throw deny();
}

export async function verifyAndConsumeBrowserRequestProof(
  db: Pick<PrismaClient, '$queryRaw'>,
  input: BrowserProofInput,
): Promise<void> {
  await consumeVerifiedBrowserProof(db, verifyBrowserRequestProof(input));
}

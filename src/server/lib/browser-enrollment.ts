import { AsyncLocalStorage } from 'node:async_hooks';
import type { PrismaClient } from '@/generated/prisma/client';
import { parseBrowserPublicKey, verifyAndConsumeBrowserRequestProof } from './browser-request-proof';
import { readBillokWebAuthnRelyingParty } from './webauthn-relying-party';
import { AppError } from './app-error';
import { readBrowserRequestBody } from './browser-request-body';
import { BROWSER_PROOF_UUID } from '@/lib/browser-proof-contract';
import { browserRequestTarget } from '@/lib/browser-request-target';

const KEY_HEADER = 'x-billok-browser-key';
const PROOF_HEADER = 'x-billok-browser-proof';
const MAX_ENROLLMENT_BODY = 24_576;
const MAX_HEADER = 1024;
export const guestAccountEnrollmentPaths = new Set([
  '/api/trpc/guest.createClaimSession',
  '/api/trpc/guest.recoverCreatorSession',
]);
export const guestJoinPaths = new Set([
  '/api/trpc/guest.joinGuestSlot',
  '/api/trpc/guest.joinSession',
  ...guestAccountEnrollmentPaths,
]);
const enrollmentPaths = new Set([
  '/api/webauthn/authentication/start',
  '/api/webauthn/authentication/finish',
  '/api/auth/callback/passkey',
  '/api/guest/session/exchange',
  '/api/guest/group/exchange',
  ...guestJoinPaths,
]);
const deny = () => new AppError('FORBIDDEN');

// This type can only be produced by verified enrollment in this module.
declare const verifiedEnrollment: unique symbol;
export type VerifiedBrowserEnrollment = Readonly<{
  keyThumbprint: string;
  keyX: string;
  keyY: string;
  [verifiedEnrollment]: true;
}>;

const enrollmentContext = new AsyncLocalStorage<{ enrollment: VerifiedBrowserEnrollment; issuedId?: string }>();

export function currentBrowserEnrollment(): VerifiedBrowserEnrollment | undefined {
  return enrollmentContext.getStore()?.enrollment;
}

export function withBrowserEnrollment<T>(verified: VerifiedBrowserEnrollment, handler: () => T): T {
  return enrollmentContext.run({ enrollment: verified }, handler);
}

// Non-secret selector, returned only by the actual successful login callback.
export function rememberIssuedBrowserSession(id: string): void {
  const scope = enrollmentContext.getStore();
  if (!scope || scope.issuedId || !BROWSER_PROOF_UUID.test(id)) throw deny();
  scope.issuedId = id;
}
export function issuedBrowserSessionId(): string | undefined {
  return enrollmentContext.getStore()?.issuedId;
}

function decodeHeader(headers: Headers, name: string): unknown {
  const value = headers.get(name);
  if (!value || value.length > MAX_HEADER || !/^[A-Za-z0-9_-]+$/u.test(value)) throw deny();
  const raw = Buffer.from(value, 'base64url');
  if (raw.toString('base64url') !== value) throw deny();
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
  } catch {
    throw deny();
  }
}

// Enrollment proves possession, not account identity. Only the existing
// successful Passkey ceremony and single-use ticket may authorize an account.
export async function verifyBrowserEnrollmentRequest(
  db: Pick<PrismaClient, '$queryRaw'>,
  request: Request,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<{ enrollment: VerifiedBrowserEnrollment; body: Uint8Array }> {
  try {
    const { origin } = readBillokWebAuthnRelyingParty(env);
    const url = browserRequestTarget(request, origin, env);
    // Browser proof has a server-configured origin. Never infer it from
    // X-Forwarded-Host, Origin, or a proof supplied by the requester.
    if (
      request.method !== 'POST' ||
      url.origin !== origin ||
      !enrollmentPaths.has(url.pathname) ||
      url.search ||
      request.headers.get('origin') !== origin ||
      ![null, 'same-origin', 'none'].includes(request.headers.get('sec-fetch-site')) ||
      request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !==
        (url.pathname === '/api/auth/callback/passkey' ? 'application/x-www-form-urlencoded' : 'application/json')
    )
      throw deny();

    const key = parseBrowserPublicKey(decodeHeader(request.headers, KEY_HEADER));
    const proof = decodeHeader(
      request.headers,
      guestJoinPaths.has(url.pathname) ? 'x-billok-enrollment-proof' : PROOF_HEADER,
    );
    const maxBodyBytes = url.pathname === '/api/trpc/guest.createClaimSession' ? 2 * 1024 * 1024 : MAX_ENROLLMENT_BODY;
    const body = await readBrowserRequestBody(request, maxBodyBytes);
    await verifyAndConsumeBrowserRequestProof(db, {
      publicKey: key.jwk,
      proof,
      origin,
      method: request.method,
      target: url.pathname,
      body,
      maxBodyBytes,
      scope: { kind: 'ENROLL', id: null },
    });
    const enrollment = Object.freeze({
      keyThumbprint: key.thumbprint,
      keyX: key.jwk.x,
      keyY: key.jwk.y,
    }) as VerifiedBrowserEnrollment;
    return { enrollment, body };
  } catch {
    throw deny();
  }
}

import type { PrismaClient, Prisma } from '@/generated/prisma/client';
import { BROWSER_PROOF_UUID } from '@/lib/browser-proof-contract';
import { browserRequestTarget } from '@/lib/browser-request-target';
import { readBillokWebAuthnRelyingParty } from './webauthn-relying-party';
import { verifyBrowserRequestProof, consumeVerifiedBrowserProof } from './browser-request-proof';
import { resolveGuestBrowserSession } from './guest-browser-session';
import { decodeBrowserProofHeader, readBrowserRequestBody } from './browser-request-body';
import { checkTokenRateLimit } from './rate-limit';
import { AppError } from './app-error';
import { shareLookupHash } from './guest-share-link';
import { isGuestLinkSecret } from './guest-link-secret';

type Store = Pick<PrismaClient, 'browserSession' | 'guestSplit' | 'sessionSecurityCutover' | '$queryRaw'>;
const deny = () => new AppError('FORBIDDEN', 'notParticipant');
export const GUEST_SELECTOR_HEADER = 'x-billok-guest-session';
export const GUEST_PROOF_HEADER = 'x-billok-guest-proof';

// The brand is intentionally private. A raw identifier, or the result of a
// database lookup alone, is not an authorized guest request.
declare const verifiedGuest: unique symbol;
export type VerifiedGuestRequest = Readonly<{
  id: string;
  receiptId: string;
  shareDigest: string;
  personId: string;
  keyThumbprint: string;
  expiresAt: Date;
  [verifiedGuest]: true;
}>;
const verifiedRequests = new WeakMap<Request, Promise<VerifiedGuestRequest | null>>();

async function verify(
  store: Store,
  request: Request,
  env: Readonly<Record<string, string | undefined>>,
): Promise<VerifiedGuestRequest | null> {
  const id = request.headers.get(GUEST_SELECTOR_HEADER);
  if (!id || !BROWSER_PROOF_UUID.test(id)) return null;
  const { origin } = readBillokWebAuthnRelyingParty(env);
  const url = browserRequestTarget(request, origin, env);
  if (url.origin !== origin || request.headers.has('authorization')) throw deny();
  const originHeader = request.headers.get('origin');
  if (originHeader !== null && originHeader !== origin) throw deny();
  if (![null, 'same-origin', 'none'].includes(request.headers.get('sec-fetch-site'))) throw deny();
  const proof = decodeBrowserProofHeader(request.headers, GUEST_PROOF_HEADER);
  const resolved = await resolveGuestBrowserSession(store, id);
  const max = url.pathname.startsWith('/api/trpc/') ? 2 * 1024 * 1024 : 65_536;
  const body = await readBrowserRequestBody(request, max);
  const nonce = verifyBrowserRequestProof({
    publicKey: resolved.publicKey,
    proof,
    origin,
    method: request.method,
    target: url.pathname + url.search,
    body,
    maxBodyBytes: max,
    scope: { kind: 'GUEST', id: resolved.id },
  });
  if (!checkTokenRateLimit('browser-proof-guest:' + resolved.id, 600, 60_000).allowed) throw deny();
  // Committed independently of the business transaction, including if
  // the operation fails. A failed operation cannot resurrect this proof.
  await consumeVerifiedBrowserProof(store, nonce);
  const live = await resolveGuestBrowserSession(store, id);
  if (
    live.receiptId !== resolved.receiptId ||
    live.personId !== resolved.personId ||
    live.keyThumbprint !== resolved.keyThumbprint
  )
    throw deny();
  return Object.freeze({
    id: live.id,
    receiptId: live.receiptId,
    shareDigest: live.shareDigest,
    personId: live.personId,
    keyThumbprint: live.keyThumbprint,
    expiresAt: live.expiresAt,
  }) as VerifiedGuestRequest;
}
export function verifiedGuestRequest(
  store: Store,
  request: Request,
  env: Readonly<Record<string, string | undefined>> = process.env,
) {
  const cached = verifiedRequests.get(request);
  if (cached) return cached;
  const result = verify(store, request, env).catch(() => null);
  verifiedRequests.set(request, result);
  return result;
}

// Every individual tRPC operation must check its receipt/selector, even
// when several procedures share one signed physical HTTP body. When called
// in a write transaction, recheck after reading the receipt row and BEFORE
// the financial update, so a concurrent rotation conflicts with the write.
export async function requireVerifiedGuestScope(
  store: Pick<Prisma.TransactionClient, 'browserSession' | 'guestSplit' | 'sessionSecurityCutover'>,
  guest: VerifiedGuestRequest | null | undefined,
  input: { token: string; sessionId: string; receiptId?: string },
) {
  if (
    !guest ||
    guest.id !== input.sessionId ||
    !isGuestLinkSecret(input.token) ||
    guest.shareDigest !== shareLookupHash(input.token) ||
    (input.receiptId !== undefined && guest.receiptId !== input.receiptId)
  )
    throw deny();
  const live = await resolveGuestBrowserSession(store, guest.id);
  if (
    live.shareDigest !== guest.shareDigest ||
    live.receiptId !== guest.receiptId ||
    live.personId !== guest.personId ||
    live.keyThumbprint !== guest.keyThumbprint
  )
    throw deny();
  return live;
}

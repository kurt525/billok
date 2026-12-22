import type { PrismaClient, Prisma } from '@/generated/prisma/client';
import { BROWSER_PROOF_UUID } from '@/lib/browser-proof-contract';
import { browserRequestTarget } from '@/lib/browser-request-target';
import { readBillokWebAuthnRelyingParty } from './webauthn-relying-party';
import { verifyBrowserRequestProof, consumeVerifiedBrowserProof } from './browser-request-proof';
import { decodeBrowserProofHeader, readBrowserRequestBody } from './browser-request-body';
import { checkTokenRateLimit } from './rate-limit';
import { resolveGroupGuestSession } from './group-guest-access';
import { lockGroupMembers } from './group-balances';
import { AppError } from './app-error';

const deny = () => new AppError('FORBIDDEN', 'notParticipant');
const path = '/api/guest/group/action';
declare const proofVerified: unique symbol;
type Verified = {
  sessionId: string;
  memberId: string;
  groupId: string;
  linkId: string;
  keyThumbprint: string;
  [proofVerified]: true;
};

export async function verifyGroupGuestRequest(db: PrismaClient, request: Request) {
  const id = request.headers.get('x-billok-group-guest-session');
  const { origin } = readBillokWebAuthnRelyingParty(process.env);
  const target = browserRequestTarget(request, origin);
  if (
    !id ||
    !BROWSER_PROOF_UUID.test(id) ||
    target.origin !== origin ||
    target.pathname !== path ||
    target.search ||
    request.method !== 'POST' ||
    request.headers.has('authorization') ||
    request.headers.get('origin') !== origin ||
    ![null, 'same-origin', 'none'].includes(request.headers.get('sec-fetch-site')) ||
    request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json'
  )
    throw deny();
  if (!checkTokenRateLimit('group-guest-actions:' + id, 600, 60_000).allowed) throw deny();
  const { session, member } = await resolveGroupGuestSession(db, id);
  const body = await readBrowserRequestBody(request, 65_536);
  const nonce = verifyBrowserRequestProof({
    publicKey: { crv: 'P-256', kty: 'EC', x: session.keyX, y: session.keyY },
    proof: decodeBrowserProofHeader(request.headers, 'x-billok-group-guest-proof'),
    origin,
    method: 'POST',
    target: path,
    body,
    maxBodyBytes: 65_536,
    scope: { kind: 'GUEST', id },
  });
  if (nonce.keyThumbprint !== session.keyThumbprint) throw deny();
  // Existing shared nonce table ensures the same signed request is not
  // replayable against this or any other BillOK operation.
  await consumeVerifiedBrowserProof(db, nonce);
  const verified = Object.freeze({
    sessionId: id,
    memberId: member.id,
    groupId: member.groupId,
    linkId: session.linkId,
    keyThumbprint: session.keyThumbprint,
  }) as Verified;
  return { verified, body };
}

export async function lockVerifiedGroupGuest(tx: Prisma.TransactionClient, verified: Verified) {
  await lockGroupMembers(tx, verified.groupId);
  const live = await resolveGroupGuestSession(tx, verified.sessionId);
  if (
    live.member.id !== verified.memberId ||
    live.member.groupId !== verified.groupId ||
    live.session.keyThumbprint !== verified.keyThumbprint ||
    live.session.linkId !== verified.linkId
  )
    throw deny();
  return live.member;
}

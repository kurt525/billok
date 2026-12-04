import { randomUUID } from 'node:crypto';
import type { Prisma, PrismaClient } from '@/generated/prisma/client';
import { BROWSER_PROOF_UUID } from '@/lib/browser-proof-contract';
import { AppError } from './app-error';
import { requireSessionCutover } from './account-browser-session';
import { parseBrowserPublicKey } from './browser-request-proof';
import type { VerifiedBrowserEnrollment } from './browser-enrollment';
import { hasPersonIds, type GuestSessionPerson } from './guest-people';
import { isGuestLinkSecret } from './guest-link-secret';
import { safeGuestPersonTokenEqual } from './guest-person-secret';
import { shareLookupHash } from './guest-share-link';
import { guestTransaction } from './guest-transaction';

const deny = () => new AppError('FORBIDDEN', 'notParticipant');

type ReceiptIdentity = { id: string; shareToken: string; expiresAt: Date; updatedAt: Date; people: unknown };
type GuestStore = Pick<Prisma.TransactionClient, 'browserSession' | 'guestSplit' | 'sessionSecurityCutover'>;

function activeReceipt(receipt: ReceiptIdentity | null, now: Date) {
  if (
    !receipt ||
    !Number.isFinite(now.getTime()) ||
    !Number.isFinite(receipt.expiresAt.getTime()) ||
    receipt.expiresAt <= now ||
    !Array.isArray(receipt.people) ||
    !hasPersonIds(receipt.people as GuestSessionPerson[])
  )
    throw deny();
  return { ...receipt, people: receipt.people as (GuestSessionPerson & { id: string })[] };
}

function confirmedPerson(receipt: ReturnType<typeof activeReceipt>, personId: string) {
  const person = receipt.people.find((p) => p.id === personId);
  // A vacant place does not become an authenticated person just because a
  // caller knows its stable ID. A registered row still requires a valid
  // join or explicit authorized link to acquire guest authority.
  if (!person || !isGuestLinkSecret(person.personToken)) throw deny();
  return person;
}

// A credential change participates in the same row-version serialization as
// the receipt writers. SELECT FOR UPDATE alone does not advance xmin; with
// Repeatable Read a waiting rotation could otherwise miss a newly inserted
// BrowserSession in its old snapshot. A same-value write changes only MVCC
// metadata, not receipt data, settlement digests or updatedAt. All creation,
// reissue and removal must follow receipt -> BrowserSession lock order.
async function fenceReceipt(tx: Pick<Prisma.TransactionClient, 'guestSplit'>, receipt: ReceiptIdentity) {
  const updated = await tx.guestSplit.update({
    where: { id: receipt.id },
    data: { updatedAt: receipt.updatedAt },
    select: { id: true },
  });
  if (updated.id !== receipt.id) throw deny();
}

// Caller MUST already have authorized the person inside a receipt mutation
// transaction (new join, same-key join retry, authenticated account row or
// independently checked personal link). This is not a public enrollment API.
export async function createGuestBrowserSession(
  tx: GuestStore,
  input: {
    receiptId: string;
    personId: string;
    enrollment: VerifiedBrowserEnrollment;
    now?: Date;
    requireExisting?: boolean;
  },
) {
  const now = input.now ?? new Date();
  await requireSessionCutover(tx);
  if (!BROWSER_PROOF_UUID.test(input.personId) || !input.receiptId) throw deny();
  const key = parseBrowserPublicKey({ crv: 'P-256', kty: 'EC', x: input.enrollment.keyX, y: input.enrollment.keyY });
  if (key.thumbprint !== input.enrollment.keyThumbprint) throw deny();
  const receipt = activeReceipt(
    await tx.guestSplit.findUnique({
      where: { id: input.receiptId },
      select: { id: true, shareToken: true, expiresAt: true, updatedAt: true, people: true },
    }),
    now,
  );
  const person = confirmedPerson(receipt, input.personId);
  await fenceReceipt(tx, receipt);
  const existing = await tx.browserSession.findFirst({
    where: {
      kind: 'GUEST',
      guestSplitId: receipt.id,
      personId: person.id,
      keyThumbprint: key.thumbprint,
      revokedAt: null,
      expiresAt: { gt: now },
    },
    orderBy: { createdAt: 'asc' },
  });
  if (existing) {
    if (
      existing.userId !== null ||
      existing.userSecurityVersion !== null ||
      existing.keyX !== key.jwk.x ||
      existing.keyY !== key.jwk.y ||
      existing.createdAt > now ||
      existing.expiresAt > receipt.expiresAt
    )
      throw deny();
    return { sessionId: existing.id, personId: person.id, name: person.name };
  }
  // An old join key is never a way to register a different browser. Lost
  // response retry requires a session issued atomically with the first join.
  if (input.requireExisting) throw deny();
  const id = randomUUID();
  await tx.browserSession.create({
    data: {
      id,
      kind: 'GUEST',
      guestSplitId: receipt.id,
      personId: person.id,
      keyThumbprint: key.thumbprint,
      keyX: key.jwk.x,
      keyY: key.jwk.y,
      createdAt: now,
      expiresAt: receipt.expiresAt,
    },
  });
  return { sessionId: id, personId: person.id, name: person.name };
}

export async function previewGuestPersonalLink(
  db: GuestStore,
  shareToken: string,
  linkSecret: string,
  now = new Date(),
) {
  if (!isGuestLinkSecret(shareToken) || !isGuestLinkSecret(linkSecret)) throw deny();
  await requireSessionCutover(db);
  const receipt = activeReceipt(
    await db.guestSplit.findUnique({
      where: { shareToken: shareLookupHash(shareToken) },
      select: { id: true, shareToken: true, expiresAt: true, updatedAt: true, people: true },
    }),
    now,
  );
  const matches = receipt.people.filter((p) => safeGuestPersonTokenEqual(p.personToken, linkSecret));
  if (matches.length !== 1) throw deny();
  return { personId: matches[0]!.id, name: matches[0]!.name };
}

// Explicitly presenting a currently valid personal LINK is allowed to
// authorize a new browser. The link is never returned, stored in the new
// BrowserSession, or accepted in a session selector field.
export async function exchangeGuestPersonalLink(
  db: PrismaClient,
  input: {
    shareToken: string;
    linkSecret: string;
    enrollment: VerifiedBrowserEnrollment;
    now?: Date;
  },
) {
  if (!isGuestLinkSecret(input.shareToken) || !isGuestLinkSecret(input.linkSecret)) throw deny();
  return guestTransaction(db, async (tx) => {
    const now = input.now ?? new Date();
    await requireSessionCutover(tx);
    const receipt = activeReceipt(
      await tx.guestSplit.findUnique({
        where: { shareToken: shareLookupHash(input.shareToken) },
        select: { id: true, shareToken: true, expiresAt: true, updatedAt: true, people: true },
      }),
      now,
    );
    const matches = receipt.people.filter((p) => safeGuestPersonTokenEqual(p.personToken, input.linkSecret));
    if (matches.length !== 1) throw deny();
    const person = matches[0]!;
    return createGuestBrowserSession(tx, {
      receiptId: receipt.id,
      personId: person.id,
      enrollment: input.enrollment,
      now,
    });
  });
}

// Resolving the non-secret selector is NOT proof of possession. All callers
// that grant authority MUST first verify a signed request against this key.
// Read the receipt via guestSplit (the server-only decryption boundary), not
// a nested Prisma relation which bypasses the extension.
export async function resolveGuestBrowserSession(store: GuestStore, sessionId: unknown, now = new Date()) {
  if (typeof sessionId !== 'string' || !BROWSER_PROOF_UUID.test(sessionId) || !Number.isFinite(now.getTime()))
    throw deny();
  await requireSessionCutover(store);
  const row = await store.browserSession.findUnique({ where: { id: sessionId } });
  if (
    !row ||
    row.kind !== 'GUEST' ||
    row.userId !== null ||
    row.userSecurityVersion !== null ||
    !row.guestSplitId ||
    !row.personId ||
    !BROWSER_PROOF_UUID.test(row.personId) ||
    row.revokedAt ||
    row.createdAt > now ||
    row.expiresAt <= now
  )
    throw deny();
  const receipt = activeReceipt(
    await store.guestSplit.findUnique({
      where: { id: row.guestSplitId },
      select: { id: true, shareToken: true, expiresAt: true, updatedAt: true, people: true },
    }),
    now,
  );
  const person = confirmedPerson(receipt, row.personId);
  const key = parseBrowserPublicKey({ crv: 'P-256', kty: 'EC', x: row.keyX, y: row.keyY });
  if (key.thumbprint !== row.keyThumbprint || row.expiresAt > receipt.expiresAt) throw deny();
  return {
    id: row.id,
    receiptId: receipt.id,
    shareDigest: receipt.shareToken,
    personId: person.id,
    name: person.name,
    publicKey: key.jwk,
    keyThumbprint: key.thumbprint,
    expiresAt: row.expiresAt,
  };
}

// Call within the transaction that removes a person or rotates their link,
// after writing the receipt row. No subsequent business action can recover
// an old session by submitting the former link or join key.
export async function revokeGuestBrowserSessions(
  tx: Pick<Prisma.TransactionClient, 'browserSession'>,
  receiptId: string,
  personId: string,
  now = new Date(),
) {
  if (!receiptId || !BROWSER_PROOF_UUID.test(personId) || !Number.isFinite(now.getTime())) throw deny();
  await tx.browserSession.updateMany({
    where: { kind: 'GUEST', guestSplitId: receiptId, personId, revokedAt: null },
    data: { revokedAt: now },
  });
}

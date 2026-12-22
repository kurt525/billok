import { randomUUID } from 'node:crypto';
import type { Prisma, PrismaClient } from '@/generated/prisma/client';
import { BROWSER_PROOF_UUID } from '@/lib/browser-proof-contract';
import { AppError } from './app-error';
import { hashGuestLinkSecret, isGuestLinkSecret, newGuestLinkSecret } from './guest-link-secret';
import { revealGuestPersonToken, sealGuestPersonToken } from './guest-person-secret';
import { lockGroupMembers } from './group-balances';
import { requireSessionCutover } from './account-browser-session';
import { parseBrowserPublicKey } from './browser-request-proof';
import type { VerifiedBrowserEnrollment } from './browser-enrollment';

const deny = () => new AppError('FORBIDDEN', 'notParticipant');
const sessionLifetimeMs = 30 * 24 * 60 * 60 * 1000;
const membershipSelect = {
  id: true,
  groupId: true,
  userId: true,
  removedAt: true,
  role: true,
  user: { select: { isPlaceholder: true, suspendedAt: true, name: true, placeholderName: true } },
  group: { select: { archivedAt: true, name: true } },
} satisfies Prisma.GroupMemberSelect;
const linkInclude = { membership: { select: membershipSelect } } satisfies Prisma.GroupGuestLinkInclude;
type Membership = Prisma.GroupMemberGetPayload<{ select: typeof membershipSelect }>;

function guestMember(member: Membership | null): Membership {
  if (!member || member.removedAt || member.role !== 'MEMBER' || !member.user.isPlaceholder || member.user.suspendedAt)
    throw deny();
  return member;
}

async function authorizedGuest(tx: Prisma.TransactionClient, groupId: string, actorId: string, userId: string) {
  await lockGroupMembers(tx, groupId);
  const owner = await tx.groupMember.findUnique({
    where: { userId_groupId: { userId: actorId, groupId } },
    select: { role: true, removedAt: true },
  });
  if (!owner || owner.removedAt || owner.role !== 'OWNER') throw deny();
  const member = guestMember(
    await tx.groupMember.findUnique({
      where: { userId_groupId: { userId, groupId } },
      select: membershipSelect,
    }),
  );
  // The actual global owner is never a guest, even under a corrupted flag.
  if ((await tx.ownerBootstrap.findUnique({ where: { id: 1 }, select: { userId: true } }))?.userId === userId)
    throw deny();
  return member;
}

export async function issueGroupGuestLink(
  tx: Prisma.TransactionClient,
  input: { groupId: string; userId: string },
  actorId: string,
) {
  const member = await authorizedGuest(tx, input.groupId, actorId, input.userId);
  if (member.group.archivedAt) throw deny();
  const existing = await tx.groupGuestLink.findUnique({ where: { membershipId: member.id } });
  if (existing) {
    const secret = revealGuestPersonToken(existing.id, existing.secretSealed);
    if (hashGuestLinkSecret(secret) !== existing.secretDigest) throw deny();
    return { linkId: existing.id, secret };
  }
  const linkId = randomUUID(),
    secret = newGuestLinkSecret();
  await tx.groupGuestLink.create({
    data: {
      id: linkId,
      membershipId: member.id,
      secretDigest: hashGuestLinkSecret(secret),
      secretSealed: sealGuestPersonToken(linkId, secret),
    },
  });
  return { linkId, secret };
}

export async function revokeGroupGuestLink(
  tx: Prisma.TransactionClient,
  input: { groupId: string; userId: string },
  actorId: string,
) {
  const member = await authorizedGuest(tx, input.groupId, actorId, input.userId);
  await tx.groupGuestLink.deleteMany({ where: { membershipId: member.id } });
  return { success: true };
}

// The link secret is exchanged only with proof of possession of the existing
// non-extractable browser key. Only the opaque selector goes back to the browser.
export async function exchangeGroupGuestLink(
  db: PrismaClient,
  input: { linkId: string; secret: string; enrollment: VerifiedBrowserEnrollment },
) {
  if (!BROWSER_PROOF_UUID.test(input.linkId) || !isGuestLinkSecret(input.secret)) throw deny();
  const key = parseBrowserPublicKey({ crv: 'P-256', kty: 'EC', x: input.enrollment.keyX, y: input.enrollment.keyY });
  if (key.thumbprint !== input.enrollment.keyThumbprint) throw deny();
  const digest = hashGuestLinkSecret(input.secret);
  return db.$transaction(async (tx) => {
    await requireSessionCutover(tx);
    const initial = await tx.groupGuestLink.findUnique({
      where: { id: input.linkId, secretDigest: digest },
      include: linkInclude,
    });
    if (!initial) throw deny();
    await lockGroupMembers(tx, initial.membership.groupId);
    const link = await tx.groupGuestLink.findUnique({
      where: { id: input.linkId, secretDigest: digest },
      include: linkInclude,
    });
    if (!link || link.membership.id !== initial.membership.id) throw deny();
    guestMember(link.membership);
    if (
      (await tx.ownerBootstrap.findUnique({ where: { id: 1 }, select: { userId: true } }))?.userId ===
      link.membership.userId
    )
      throw deny();
    const now = new Date();
    await tx.groupGuestBrowserSession.deleteMany({ where: { linkId: link.id, expiresAt: { lte: now } } });
    const previous = await tx.groupGuestBrowserSession.findUnique({
      where: { linkId_keyThumbprint: { linkId: link.id, keyThumbprint: key.thumbprint } },
    });
    if (previous && (previous.keyX !== key.jwk.x || previous.keyY !== key.jwk.y)) throw deny();
    const session =
      previous ??
      (await tx.groupGuestBrowserSession.create({
        data: {
          id: randomUUID(),
          linkId: link.id,
          keyThumbprint: key.thumbprint,
          keyX: key.jwk.x,
          keyY: key.jwk.y,
          createdAt: now,
          expiresAt: new Date(now.getTime() + sessionLifetimeMs),
        },
      }));
    return { sessionId: session.id };
  });
}

// Never use a caller-supplied group or person ID as authority.
// Re-read after acquiring the group lock (revocation and membership changes
// use the identical lock). The proof itself is consumed before business writes.
export async function resolveGroupGuestSession(tx: Prisma.TransactionClient, sessionId: string) {
  if (!BROWSER_PROOF_UUID.test(sessionId)) throw deny();
  await requireSessionCutover(tx);
  const session = await tx.groupGuestBrowserSession.findUnique({
    where: { id: sessionId },
    include: { link: { include: linkInclude } },
  });
  if (!session || session.expiresAt <= new Date()) throw deny();
  const member = guestMember(session.link.membership);
  if ((await tx.ownerBootstrap.findUnique({ where: { id: 1 }, select: { userId: true } }))?.userId === member.userId)
    throw deny();
  return { session, member };
}

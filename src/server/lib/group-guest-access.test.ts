import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { beforeEach, afterEach, describe, expect, test, vi } from 'vitest';
import type { Prisma, PrismaClient } from '@/generated/prisma/client';
import type { VerifiedBrowserEnrollment } from './browser-enrollment';
import { parseBrowserPublicKey } from './browser-request-proof';
import {
  issueGroupGuestLink,
  revokeGroupGuestLink,
  exchangeGroupGuestLink,
  resolveGroupGuestSession,
} from './group-guest-access';
import { hashGuestLinkSecret, newGuestLinkSecret } from './guest-link-secret';

const key = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).publicKey.export({ format: 'jwk' });
const parsed = parseBrowserPublicKey({ crv: 'P-256', kty: 'EC', x: key.x, y: key.y });
const enrollment = {
  keyThumbprint: parsed.thumbprint,
  keyX: parsed.jwk.x,
  keyY: parsed.jwk.y,
} as VerifiedBrowserEnrollment;
const member = {
  id: 'm1',
  groupId: 'g1',
  userId: 'guest',
  removedAt: null,
  role: 'MEMBER',
  user: { isPlaceholder: true, suspendedAt: null, name: 'Гость', placeholderName: 'Гость' },
  group: { archivedAt: null, name: 'Ужин' },
};
const db = {
  $queryRaw: vi.fn(),
  $transaction: vi.fn(),
  ownerBootstrap: { findUnique: vi.fn() },
  groupMember: { findUnique: vi.fn() },
  groupGuestLink: { findUnique: vi.fn(), create: vi.fn(), deleteMany: vi.fn() },
  groupGuestBrowserSession: { findUnique: vi.fn(), create: vi.fn(), deleteMany: vi.fn() },
  sessionSecurityCutover: { findUnique: vi.fn() },
};
const tx = db as unknown as Prisma.TransactionClient;
const client = db as unknown as PrismaClient;
const linkId = randomUUID(),
  secret = newGuestLinkSecret();
const link = { id: linkId, membershipId: member.id, secretDigest: hashGuestLinkSecret(secret), membership: member };
const session = {
  id: randomUUID(),
  linkId,
  keyThumbprint: enrollment.keyThumbprint,
  keyX: enrollment.keyX,
  keyY: enrollment.keyY,
  expiresAt: new Date(Date.now() + 60_000),
  link,
};

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv('AUTH_SECRET', 'unit-test-not-a-deployment-secret-0000');
  db.$transaction.mockImplementation(async (fn: (arg: typeof tx) => unknown) => fn(tx));
  db.groupMember.findUnique.mockResolvedValueOnce({ role: 'OWNER', removedAt: null }).mockResolvedValue(member);
  db.ownerBootstrap.findUnique.mockResolvedValue({ userId: 'owner' });
  db.sessionSecurityCutover.findUnique.mockResolvedValue({
    protocolVersion: 2,
    migrationId: randomUUID(),
    invariantHash: 'a'.repeat(64),
  });
  db.groupGuestLink.findUnique.mockResolvedValue(null);
});
afterEach(() => vi.unstubAllEnvs());

describe('permanent group guest access', () => {
  test('owner creates a random hashed and encrypted link, and may retrieve the very same link', async () => {
    const result = await issueGroupGuestLink(tx, { groupId: 'g1', userId: 'guest' }, 'owner');
    const stored = db.groupGuestLink.create.mock.calls[0]![0].data;
    expect(stored).toMatchObject({
      id: result.linkId,
      membershipId: 'm1',
      secretDigest: hashGuestLinkSecret(result.secret),
    });
    expect(JSON.stringify(stored)).not.toContain(result.secret);
    db.groupMember.findUnique.mockResolvedValueOnce({ role: 'OWNER', removedAt: null }).mockResolvedValueOnce(member);
    db.groupGuestLink.findUnique.mockResolvedValue(stored);
    expect(await issueGroupGuestLink(tx, { groupId: 'g1', userId: 'guest' }, 'owner')).toEqual(result);
    expect(db.groupGuestLink.create).toHaveBeenCalledOnce();
  });
  test('non-owner cannot issue or revoke and impersonated account is not a guest', async () => {
    db.groupMember.findUnique.mockReset().mockResolvedValue({ role: 'ADMIN', removedAt: null });
    await expect(issueGroupGuestLink(tx, { groupId: 'g1', userId: 'guest' }, 'admin')).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(revokeGroupGuestLink(tx, { groupId: 'g1', userId: 'guest' }, 'admin')).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(db.groupGuestLink.create).not.toHaveBeenCalled();
    expect(db.groupGuestLink.deleteMany).not.toHaveBeenCalled();
  });
  test('revocation removes membership link and only its sessions by cascade', async () => {
    await expect(revokeGroupGuestLink(tx, { groupId: 'g1', userId: 'guest' }, 'owner')).resolves.toEqual({
      success: true,
    });
    expect(db.groupGuestLink.deleteMany).toHaveBeenCalledWith({ where: { membershipId: 'm1' } });
    expect(db.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
      db.groupGuestLink.deleteMany.mock.invocationCallOrder[0]!,
    );
  });
  test('exchange requires both secret and verified non-extractable device key, and rechecks under group lock', async () => {
    db.groupGuestLink.findUnique.mockResolvedValue(link);
    db.groupGuestBrowserSession.create.mockResolvedValue(session);
    await expect(exchangeGroupGuestLink(client, { linkId, secret, enrollment })).resolves.toEqual({
      sessionId: session.id,
    });
    expect(db.groupGuestLink.findUnique).toHaveBeenCalledTimes(2);
    expect(db.groupGuestLink.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: linkId, secretDigest: hashGuestLinkSecret(secret) } }),
    );
    expect(db.groupGuestBrowserSession.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ linkId, keyThumbprint: enrollment.keyThumbprint }),
    });
    await expect(
      exchangeGroupGuestLink(client, { linkId, secret, enrollment: { ...enrollment, keyThumbprint: 'b'.repeat(64) } }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
  test('revocation during enrollment cannot create a session', async () => {
    db.groupGuestLink.findUnique.mockResolvedValueOnce(link).mockResolvedValueOnce(null);
    await expect(exchangeGroupGuestLink(client, { linkId, secret, enrollment })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(db.groupGuestBrowserSession.create).not.toHaveBeenCalled();
  });
  test('rejects removed, expired, revoked or non-placeholder guest sessions', async () => {
    db.groupGuestBrowserSession.findUnique.mockResolvedValue(session);
    expect((await resolveGroupGuestSession(tx, session.id)).member.userId).toBe('guest');
    for (const invalid of [
      null,
      { ...session, expiresAt: new Date(0) },
      { ...session, link: { ...link, membership: { ...member, removedAt: new Date() } } },
      { ...session, link: { ...link, membership: { ...member, user: { ...member.user, isPlaceholder: false } } } },
    ]) {
      db.groupGuestBrowserSession.findUnique.mockResolvedValue(invalid);
      await expect(resolveGroupGuestSession(tx, session.id)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    }
  });
});

import type { Prisma, PrismaClient } from '@/generated/prisma/client';
import { randomUUID } from 'node:crypto';
import { BROWSER_PROOF_UUID } from '@/lib/browser-proof-contract';
import { isAllowedRegistrationEmailDomain } from './registration-email-domain';
import { parseBrowserPublicKey } from './browser-request-proof';
import type { VerifiedBrowserEnrollment } from './browser-enrollment';
import { AppError } from './app-error';

export const ACCOUNT_BROWSER_SESSION_TTL_MS = 12 * 60 * 60 * 1000;

type Store = Pick<PrismaClient, 'browserSession' | 'sessionSecurityCutover'>;
const deny = () => new AppError('FORBIDDEN');

// Only terminal account/session state, not a proof, storage, clock or
// cutover error. The HTTP session endpoint uses this to retire a selector.
export class InactiveAccountSession extends AppError {
  constructor() {
    super('FORBIDDEN');
  }
}

export async function requireSessionCutover(store: Pick<Store, 'sessionSecurityCutover'>): Promise<void> {
  const marker = await store.sessionSecurityCutover.findUnique({
    where: { id: 1 },
    select: { protocolVersion: true, migrationId: true, invariantHash: true },
  });
  if (
    marker?.protocolVersion !== 2 ||
    !BROWSER_PROOF_UUID.test(marker.migrationId) ||
    !/^[a-f0-9]{64}$/u.test(marker.invariantHash)
  )
    throw deny();
}

// Caller owns a transaction with the User row locked and a freshly checked
// Passkey ticket. Creation is atomic with consumption of that exact ticket.
export async function createAccountBrowserSession(
  tx: Pick<Prisma.TransactionClient, 'browserSession' | 'sessionSecurityCutover'>,
  input: { userId: string; version: number; enrollment: VerifiedBrowserEnrollment; now: Date },
): Promise<string> {
  await requireSessionCutover(tx);
  if (
    !input.userId ||
    !Number.isSafeInteger(input.version) ||
    input.version < 0 ||
    !Number.isFinite(input.now.getTime())
  )
    throw deny();
  const key = parseBrowserPublicKey({ crv: 'P-256', kty: 'EC', x: input.enrollment.keyX, y: input.enrollment.keyY });
  if (key.thumbprint !== input.enrollment.keyThumbprint) throw deny();
  const id = randomUUID();
  await tx.browserSession.create({
    data: {
      id,
      kind: 'ACCOUNT',
      userId: input.userId,
      userSecurityVersion: input.version,
      keyThumbprint: key.thumbprint,
      keyX: key.jwk.x,
      keyY: key.jwk.y,
      createdAt: input.now,
      expiresAt: new Date(input.now.getTime() + ACCOUNT_BROWSER_SESSION_TTL_MS),
    },
  });
  return id;
}

export type AccountSessionClaims = { id: unknown; browserSessionId: unknown; sessionSecurityVersion: unknown };

// Resolves database authority, NOT proof of possession. Protected HTTP
// handlers must verify the request signature as a separate mandatory step.
// Keeping the functions separate avoids treating a UUID as a bearer token.
export async function resolveAccountBrowserSession(store: Store, claims: AccountSessionClaims, now = new Date()) {
  const { id, browserSessionId, sessionSecurityVersion } = claims;
  if (
    typeof id !== 'string' ||
    !id ||
    typeof browserSessionId !== 'string' ||
    !BROWSER_PROOF_UUID.test(browserSessionId) ||
    typeof sessionSecurityVersion !== 'number' ||
    !Number.isSafeInteger(sessionSecurityVersion) ||
    sessionSecurityVersion < 0
  )
    throw new InactiveAccountSession();
  if (!Number.isFinite(now.getTime())) throw deny();
  await requireSessionCutover(store);
  const row = await store.browserSession.findUnique({
    where: { id: browserSessionId },
    include: {
      user: {
        select: {
          id: true,
          name: true,
          email: true,
          emailVerified: true,
          suspendedAt: true,
          isPlaceholder: true,
          sessionSecurityVersion: true,
        },
      },
    },
  });
  if (
    !row ||
    row.kind !== 'ACCOUNT' ||
    row.userId !== id ||
    row.personId !== null ||
    row.guestSplitId !== null ||
    row.userSecurityVersion !== sessionSecurityVersion ||
    row.revokedAt ||
    row.expiresAt <= now ||
    !row.user ||
    row.user.id !== id ||
    row.user.sessionSecurityVersion !== sessionSecurityVersion ||
    !row.user.emailVerified ||
    row.user.suspendedAt ||
    row.user.isPlaceholder ||
    !isAllowedRegistrationEmailDomain(row.user.email)
  )
    throw new InactiveAccountSession();
  if (row.createdAt > now) throw deny();
  const key = parseBrowserPublicKey({ crv: 'P-256', kty: 'EC', x: row.keyX, y: row.keyY });
  if (key.thumbprint !== row.keyThumbprint) throw deny();
  return { id: row.id, user: row.user, publicKey: key.jwk, keyThumbprint: key.thumbprint, expiresAt: row.expiresAt };
}

// Use only after independent verification of the signed request and matching
// account scope. Revoking one login must not terminate other valid logins.
export async function revokeAccountBrowserSession(
  store: Pick<Store, 'browserSession'>,
  scope: { id: string; userId: string },
  now = new Date(),
): Promise<void> {
  if (!BROWSER_PROOF_UUID.test(scope.id) || !scope.userId || !Number.isFinite(now.getTime())) throw deny();
  await store.browserSession.updateMany({
    where: { id: scope.id, userId: scope.userId, kind: 'ACCOUNT', revokedAt: null },
    data: { revokedAt: now },
  });
}

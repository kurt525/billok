import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { PrismaClient } from '@/generated/prisma/client';
import { accountSessionBinding } from './account-session-binding';
import { verifyAndParse } from './signed-cookie';
import { requireOwner } from './owner-access';
import { isAllowedRegistrationEmailDomain } from './registration-email-domain';

// Signed mode cookie remains bound to one verified logical login.
const NONCE_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const IMPERSONATION_MAX_AGE_MS = 60 * 60_000;

export interface ImpersonationSession {
  adminId: string;
  adminEmail: string;
  targetId: string;
  targetName: string | null;
  targetEmail: string;
  sessionBinding: string;
  startedAt: string;
}

function canonicalNonce(value: unknown): value is string {
  if (typeof value !== 'string' || !NONCE_PATTERN.test(value)) return false;
  const raw = Buffer.from(value, 'base64url');
  return raw.length === 32 && raw.toString('base64url') === value;
}

export function issueAuthSessionNonce(): string {
  return randomBytes(32).toString('base64url');
}

// No transferable cookie can establish the mode binding independently
// of the physical signed HTTP request and the live account session.
export async function currentImpersonationSessionBinding(
  db: Pick<PrismaClient, 'browserSession' | 'sessionSecurityCutover' | '$queryRaw'>,
  request: Request,
  userId: string,
): Promise<string | null> {
  try {
    return Buffer.from(
      await accountSessionBinding(db, request, userId, 'billok:impersonation-session:v2'),
      'hex',
    ).toString('base64url');
  } catch {
    return null;
  }
}

/** Signed cookie must match this *specific* Passkey login, not merely owner userId. */
export function verifiedImpersonationSession(
  signed: string,
  currentUserId: string,
  sessionBinding: string,
  now = Date.now(),
): ImpersonationSession | null {
  if (!canonicalNonce(sessionBinding)) return null;
  const value = verifyAndParse<unknown>(signed);
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const data = value as Record<string, unknown>;
  if (
    data.adminId !== currentUserId ||
    typeof data.adminEmail !== 'string' ||
    typeof data.targetId !== 'string' ||
    !data.targetId ||
    data.targetId === currentUserId ||
    (data.targetName !== null && typeof data.targetName !== 'string') ||
    typeof data.targetEmail !== 'string' ||
    typeof data.startedAt !== 'string' ||
    !canonicalNonce(data.sessionBinding)
  ) {
    return null;
  }
  const started = Date.parse(data.startedAt);
  if (!Number.isFinite(started) || started > now || now - started >= IMPERSONATION_MAX_AGE_MS) return null;
  const saved = Buffer.from(data.sessionBinding, 'base64url');
  const current = Buffer.from(sessionBinding, 'base64url');
  if (!timingSafeEqual(saved, current)) return null;
  return data as unknown as ImpersonationSession;
}

// Interpret the exact physical request, including an empty or ambiguous
// cookie as a restrictive marker. Never infer mode from an unrelated
// framework cookie context. Next encodes cookie values with encodeURIComponent.
export function readImpersonationCookie(headers: Headers): { value: string | null } | null {
  let result: { value: string | null } | null = null;
  for (const segment of (headers.get('cookie') ?? '').split(';')) {
    const equal = segment.indexOf('=');
    const name = (equal < 0 ? segment : segment.slice(0, equal)).trim();
    if (name !== 'sharetab-impersonate') continue;
    if (result) return { value: null };
    const raw = equal < 0 ? '' : segment.slice(equal + 1).trim();
    try {
      result = { value: raw && raw.length <= 4096 ? decodeURIComponent(raw) : null };
    } catch {
      result = { value: null };
    }
  }
  return result;
}

// A valid signed mode is not a permanent entitlement to a target. Always
// resolve the current owner and target, and use current display data.
export async function resolveLiveImpersonation(
  db: Pick<PrismaClient, 'ownerBootstrap' | 'user'>,
  mode: ImpersonationSession,
): Promise<ImpersonationSession | null> {
  try {
    await requireOwner(db, mode.adminId);
    const target = await db.user.findUnique({
      where: { id: mode.targetId },
      select: { id: true, name: true, email: true, emailVerified: true, suspendedAt: true, isPlaceholder: true },
    });
    if (
      !target ||
      target.id !== mode.targetId ||
      !target.emailVerified ||
      target.suspendedAt ||
      target.isPlaceholder ||
      !isAllowedRegistrationEmailDomain(target.email) ||
      target.email !== mode.targetEmail
    )
      return null;
    return { ...mode, targetName: target.name, targetEmail: target.email };
  } catch {
    return null;
  }
}

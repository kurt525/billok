import { createHmac } from 'node:crypto';
import { getToken } from 'next-auth/jwt';
import type { PrismaClient } from '@/generated/prisma/client';
import { AppError } from './app-error';
import { ownerSessionFingerprint } from './owner-passkey-action-approval';

// Keep the strict cookie syntax checks. Bind only upstream operations to
// ONE verified Passkey login, not to the periodically encrypted JWT bytes.
export async function upstreamSessionFingerprint(
  db: Pick<PrismaClient, 'user'>,
  headers: Headers,
  userId: string,
): Promise<string> {
  const deny = () => new AppError('FORBIDDEN');
  const secret = process.env.AUTH_SECRET ?? process.env.NEXTAUTH_SECRET;
  if (!secret || secret.length < 32 || !userId) throw deny();
  ownerSessionFingerprint(headers);
  const cookie = headers.get('cookie') ?? '';
  const secure = /(?:^|;\s*)__Secure-authjs\.session-token(?:\.\d+)?=/u.test(cookie);
  const regular = /(?:^|;\s*)authjs\.session-token(?:\.\d+)?=/u.test(cookie);
  if (secure === regular) throw deny();
  // No Authorization fallback: only the validated Auth.js cookie.
  const token = await getToken({
    req: { headers: new Headers({ cookie }) },
    secret,
    cookieName: secure ? '__Secure-authjs.session-token' : 'authjs.session-token',
  }).catch(() => null);
  const nonce = token?.impersonationSessionNonce;
  const version = token?.sessionSecurityVersion;
  if (
    token?.id !== userId ||
    token.sessionSecurityValid !== true ||
    typeof nonce !== 'string' ||
    !/^[A-Za-z0-9_-]{43}$/u.test(nonce) ||
    Buffer.from(nonce, 'base64url').length !== 32 ||
    Buffer.from(nonce, 'base64url').toString('base64url') !== nonce ||
    typeof version !== 'number' ||
    !Number.isSafeInteger(version) ||
    version < 0
  )
    throw deny();
  // Endpoints independently authenticate and check owner. Also confirm
  // the current DB security version instead of trusting a stale JWT flag.
  const user = await db.user.findUnique({
    where: { id: userId },
    select: { sessionSecurityVersion: true, suspendedAt: true, emailVerified: true },
  });
  if (!user || user.suspendedAt || !user.emailVerified || user.sessionSecurityVersion !== version) throw deny();
  return createHmac('sha256', secret)
    .update(JSON.stringify(['billok:upstream-session:v1', userId, version, nonce]))
    .digest('hex');
}

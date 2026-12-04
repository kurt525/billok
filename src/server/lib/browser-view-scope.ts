import { createHash } from 'node:crypto';
import type { PrismaClient } from '@/generated/prisma/client';
import { bindingForAccount, type AccountSessionAuthority } from './account-session-binding';
import {
  readImpersonationCookie,
  verifiedImpersonationSession,
  resolveLiveImpersonation,
} from './impersonation-session';

// This value is ONLY a cache-isolation label, never a credential or a
// substitute for the independently verified physical HTTP request.
export async function browserViewScope(
  db: Pick<PrismaClient, 'ownerBootstrap' | 'user'>,
  account: AccountSessionAuthority,
  headers: Headers,
) {
  const marker = readImpersonationCookie(headers);
  let mode: readonly string[] = ['account'];
  if (marker) {
    mode = ['restricted'];
    const binding = Buffer.from(bindingForAccount(account, 'billok:impersonation-session:v2'), 'hex').toString(
      'base64url',
    );
    const signed = marker.value ? verifiedImpersonationSession(marker.value, account.userId, binding) : null;
    const live = signed ? await resolveLiveImpersonation(db, signed) : null;
    if (live) mode = ['impersonating', live.targetId, live.startedAt];
  }
  return createHash('sha256')
    .update(
      JSON.stringify([
        'billok:browser-view:v2',
        account.id,
        account.userId,
        account.version,
        account.keyThumbprint,
        mode,
      ]),
    )
    .digest('hex');
}

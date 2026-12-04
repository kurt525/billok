import { createHmac } from 'node:crypto';
import type { PrismaClient } from '@/generated/prisma/client';
import { AppError } from './app-error';
import { recheckVerifiedAccountRequest, type AuthorizedAccountRequest } from './verified-account-request';

// Only a verified physical request can establish this binding. The same
// logical browser login survives JWT renewal; another login, even with
// the same user and key, must start its own cryptographic operation.
type Store = Pick<PrismaClient, 'browserSession' | 'sessionSecurityCutover' | '$queryRaw'>;
type Domain =
  | 'billok:upstream-session:v2'
  | 'billok:owner-approval:v2'
  | 'billok:impersonation-session:v2'
  | 'billok:email-change-session:v2';
export type AccountSessionAuthority = Pick<AuthorizedAccountRequest, 'id' | 'userId' | 'version' | 'keyThumbprint'>;
export function bindingForAccount(account: AccountSessionAuthority, domain: Domain) {
  const secret = process.env.AUTH_SECRET ?? process.env.NEXTAUTH_SECRET;
  if (!secret || secret.length < 32) throw new AppError('FORBIDDEN');
  return createHmac('sha256', secret)
    .update(JSON.stringify([domain, account.userId, account.version, account.id, account.keyThumbprint]))
    .digest('hex');
}
export async function verifiedAccountBinding(db: Store, request: Request | null | undefined, domain: Domain) {
  if (!request) throw new AppError('FORBIDDEN');
  const account = await recheckVerifiedAccountRequest(db, request);
  if (!account) throw new AppError('FORBIDDEN');
  return { account, binding: bindingForAccount(account, domain) };
}
export async function accountSessionBinding(
  db: Store,
  request: Request | null | undefined,
  userId: string,
  domain: Domain,
): Promise<string> {
  const { account, binding } = await verifiedAccountBinding(db, request, domain);
  if (!userId || account.userId !== userId) throw new AppError('FORBIDDEN');
  return binding;
}

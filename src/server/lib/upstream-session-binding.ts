import type { PrismaClient } from '@/generated/prisma/client';
import {
  accountSessionBinding,
  verifiedAccountBinding,
  bindingForAccount,
  type AccountSessionAuthority,
} from './account-session-binding';
export function upstreamSessionFingerprint(
  db: Pick<PrismaClient, 'browserSession' | 'sessionSecurityCutover' | '$queryRaw'>,
  request: Request | null | undefined,
  userId: string,
): Promise<string> {
  return accountSessionBinding(db, request, userId, 'billok:upstream-session:v2');
}

import { AppError } from './app-error';
import { lockLiveAccountSession } from './verified-account-request';
import type { Prisma } from '@/generated/prisma/client';

export type UpstreamSessionActor = Readonly<{ ownerId: string; sessionHash: string; account: AccountSessionAuthority }>;
export async function verifiedUpstreamActor(
  db: Pick<PrismaClient, 'browserSession' | 'sessionSecurityCutover' | '$queryRaw'>,
  request: Request | null | undefined,
  userId: string,
): Promise<UpstreamSessionActor> {
  const { account, binding } = await verifiedAccountBinding(db, request, 'billok:upstream-session:v2');
  if (account.userId !== userId) throw new AppError('FORBIDDEN');
  return Object.freeze({
    ownerId: userId,
    sessionHash: binding,
    account: Object.freeze({
      id: account.id,
      userId: account.userId,
      version: account.version,
      keyThumbprint: account.keyThumbprint,
    }),
  });
}
export async function lockUpstreamSessionActor(tx: Prisma.TransactionClient, actor: UpstreamSessionActor) {
  if (
    !actor.account ||
    actor.account.userId !== actor.ownerId ||
    bindingForAccount(actor.account, 'billok:upstream-session:v2') !== actor.sessionHash
  )
    throw new AppError('FORBIDDEN');
  await lockLiveAccountSession(tx, actor.account);
}

import type { Prisma } from '@/generated/prisma/client';
import { AppError } from './app-error';
import { bindingForAccount, type AccountSessionAuthority } from './account-session-binding';
import { lockLiveAccountSession } from './verified-account-request';

// An approval hash is not an authority. Require the exact account identity
// established by a signed HTTP request, then lock it within the transaction.
export async function lockOwnerApprovalSession(
  tx: Prisma.TransactionClient,
  input: {
    userId: string;
    sessionHash: string;
    account: AccountSessionAuthority;
  },
  upstream: boolean,
) {
  if (
    !input.account ||
    input.account.userId !== input.userId ||
    bindingForAccount(input.account, upstream ? 'billok:upstream-session:v2' : 'billok:owner-approval:v2') !==
      input.sessionHash
  )
    throw new AppError('FORBIDDEN');
  await lockLiveAccountSession(tx, input.account);
}

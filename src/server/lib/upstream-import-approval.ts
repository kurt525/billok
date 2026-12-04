import type { AccountSessionAuthority } from './account-session-binding';
import { createHash } from 'node:crypto';
import type { Prisma } from '@/generated/prisma/client';
import { consumeOwnerPasskeyActionProof } from './owner-passkey-action-approval';
import { isAnalysisReleaseId } from './upstream-analysis-contract';

export type VerifiedImportBinding = Readonly<{
  requestId: string;
  operationId: string;
  keyRevision: number;
  releaseId: string;
  releaseRevision: number;
  billokSha: string;
  fileHash: string;
  signerFingerprint: string;
  containerHash: string;
  signerPrimaryFingerprint: string;
  recipientFingerprint: string;
  recipientPrimaryFingerprint: string;
  envelopeVersion: 1 | 2;
}>;

// Fixed and domain-separated, no arbitrary action payload. The crypto
// integration must construct this only from independently verified metadata.
export function upstreamImportApprovalTarget(input: VerifiedImportBinding) {
  if (
    !/^[a-f0-9]{32}$/u.test(input.requestId) ||
    !/^[a-f0-9]{32}$/u.test(input.operationId) ||
    !Number.isSafeInteger(input.keyRevision) ||
    input.keyRevision < 0 ||
    !isAnalysisReleaseId(input.releaseId) ||
    !Number.isSafeInteger(input.releaseRevision) ||
    input.releaseRevision < 0 ||
    !/^[a-f0-9]{40}$/u.test(input.billokSha) ||
    (input.envelopeVersion !== 1 && input.envelopeVersion !== 2) ||
    ![input.fileHash, input.containerHash].every((v) => /^[a-f0-9]{64}$/u.test(v)) ||
    ![
      input.signerFingerprint,
      input.signerPrimaryFingerprint,
      input.recipientFingerprint,
      input.recipientPrimaryFingerprint,
    ].every((v) => /^[a-f0-9]{40}$/u.test(v))
  )
    throw new Error('IMPORT_BINDING');
  return createHash('sha256')
    .update(
      JSON.stringify([
        'billok-upstream-import-openpgp-v2',
        input.requestId,
        input.operationId,
        input.keyRevision,
        input.releaseId,
        input.releaseRevision,
        input.billokSha,
        input.fileHash,
        input.signerFingerprint,
        input.signerPrimaryFingerprint,
        input.recipientFingerprint,
        input.recipientPrimaryFingerprint,
        input.containerHash,
        input.envelopeVersion,
      ]),
    )
    .digest('hex');
}

// Internal only. Must be called under the locked owner+release transaction,
// after rechecking the immutable package and key policy.
export async function redeemUpstreamImportApproval(
  tx: Prisma.TransactionClient,
  input: {
    ownerId: string;
    sessionHash: string;
    account: AccountSessionAuthority;
    token: string;
    binding: VerifiedImportBinding;
  },
) {
  await consumeOwnerPasskeyActionProof(tx, {
    userId: input.ownerId,
    sessionHash: input.sessionHash,
    account: input.account,
    approvalToken: input.token,
    action: 'UPSTREAM_IMPORT',
    targetId: upstreamImportApprovalTarget(input.binding),
  });
}

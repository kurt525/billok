import { createHash } from 'node:crypto';
import { z } from 'zod';
import { isAnalysisReleaseId } from './upstream-analysis-contract';
import { publicKeySchema } from './upstream-crypto-protocol';

const id = z.string().regex(/^[a-f0-9]{32}$/u);
const sha = z.string().regex(/^[a-f0-9]{40}$/u);
const hash = z.string().regex(/^[a-f0-9]{64}$/u);
const revision = z.number().int().min(0).max(2147483646);
export const reviewBindingSchema = z.strictObject({
  requestId: id,
  operationId: id,
  releaseId: z.string().refine(isAnalysisReleaseId),
  releaseRevision: revision,
  billokSha: sha,
  fileHash: hash,
  containerHash: hash,
  keyRevision: revision,
  serverGeneration: sha,
  signerFingerprint: sha,
  signerPrimaryFingerprint: sha,
  recipientFingerprint: sha,
  recipientPrimaryFingerprint: sha,
  envelopeVersion: z.literal(2),
});
export type ReviewBinding = z.infer<typeof reviewBindingSchema>;
export const reviewMetadataSchema = z.strictObject({
  binding: reviewBindingSchema,
  ownerKey: publicKeySchema,
  serverKey: publicKeySchema,
  inboxId: hash,
});
export function reviewApprovalTarget(input: ReviewBinding) {
  const b = reviewBindingSchema.parse(input);
  return createHash('sha256')
    .update(
      JSON.stringify([
        'billok-upstream-decision-review-openpgp-v2',
        b.operationId,
        b.requestId,
        b.releaseId,
        b.releaseRevision,
        b.billokSha,
        b.fileHash,
        b.containerHash,
        b.keyRevision,
        b.serverGeneration,
        b.signerFingerprint,
        b.signerPrimaryFingerprint,
        b.recipientFingerprint,
        b.recipientPrimaryFingerprint,
        b.envelopeVersion,
      ]),
    )
    .digest('hex');
}

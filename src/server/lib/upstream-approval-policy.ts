import type { Prisma } from '@/generated/prisma/client';
import { createHash } from 'node:crypto';
import { readActiveGeneration, keyMatchesGeneration } from './upstream-generation';
import { reviewApprovalTarget, reviewMetadataSchema } from './upstream-decision-review-binding';
import { getBuildInfo } from './build-info';

// Checked at challenge creation, challenge completion and grant redemption.
// The caller already holds the owner lock and the upstream advisory lock.
export function isUpstreamApproval(action: unknown) {
  return (
    action === 'UPSTREAM_IMPORT' ||
    action === 'UPSTREAM_EXPORT' ||
    action === 'UPSTREAM_KEY_CHANGE' ||
    action === 'UPSTREAM_DECISION_REVIEW'
  );
}
export async function checkStagedUpstreamApproval(
  tx: Prisma.TransactionClient,
  actor: { ownerId: string; sessionHash: string },
  action: string,
  target: unknown,
  now = new Date(),
) {
  if (
    process.env.BILLOK_UPSTREAM_CRYPTO_ENABLED !== '1' ||
    !isUpstreamApproval(action) ||
    typeof target !== 'string' ||
    !/^[a-f0-9]{64}$/u.test(target)
  )
    return false;
  const op = await tx.upstreamCryptoOperation.findUnique({ where: { targetId: target } });
  if (!op || op.ownerId !== actor.ownerId || op.sessionHash !== actor.sessionHash || op.expiresAt <= now) return false;
  const kind = op.kind;
  if (
    (action === 'UPSTREAM_IMPORT' && kind !== 'import') ||
    (action === 'UPSTREAM_EXPORT' && kind !== 'export') ||
    (action === 'UPSTREAM_DECISION_REVIEW' && kind !== 'decision_review') ||
    (action === 'UPSTREAM_KEY_CHANGE' && !['register', 'disable', 'revoke'].includes(kind))
  )
    return false;
  const state = await tx.upstreamCryptoState.findUnique({ where: { id: 1 } });
  if (!state || state.ownerId !== actor.ownerId || state.revision !== op.keyRevision) return false;
  if (kind === 'import' || kind === 'export' || kind === 'decision_review') {
    const generation = await readActiveGeneration();
    if (!generation || op.serverGeneration !== generation.generation) return false;
    if (!op.releaseId || !op.payload?.length || op.releaseRevision === null || !state.activeFingerprint) return false;
    const release = await tx.upstreamRelease.findUnique({ where: { id: op.releaseId }, select: { revision: true } });
    if (!release || release.revision !== op.releaseRevision) return false;
    const key = await tx.upstreamCryptoKey.findUnique({
      where: { fingerprint: state.activeFingerprint },
      select: { ownerId: true, status: true, expiresAt: true, signingFingerprint: true },
    });
    if (!key || key.ownerId !== actor.ownerId || key.status !== 'active' || (key.expiresAt && key.expiresAt <= now))
      return false;

    if (kind === 'decision_review') {
      const parsed = reviewMetadataSchema.safeParse(op.metadata);
      if (!parsed.success) return false;
      const { binding: b, ownerKey, serverKey } = parsed.data;
      if (
        reviewApprovalTarget(b) !== target ||
        b.operationId !== op.id ||
        b.releaseId !== op.releaseId ||
        b.releaseRevision !== op.releaseRevision ||
        b.keyRevision !== op.keyRevision ||
        b.serverGeneration !== generation.generation ||
        b.recipientPrimaryFingerprint !== generation.generation ||
        b.recipientFingerprint !== generation.encryptionFingerprint ||
        b.signerPrimaryFingerprint !== state.activeFingerprint ||
        b.signerFingerprint !== key.signingFingerprint ||
        ownerKey.fingerprint !== b.signerPrimaryFingerprint ||
        ownerKey.signingFingerprint !== b.signerFingerprint ||
        !keyMatchesGeneration(serverKey, generation) ||
        createHash('sha256').update(op.payload).digest('hex') !== b.containerHash
      )
        return false;
      const request = await tx.upstreamDecisionReviewRequest.findUnique({ where: { id: b.requestId } });
      const collector = await tx.upstreamCollectorState.findUnique({ where: { id: 1 } });
      if (
        !request ||
        request.ownerId !== actor.ownerId ||
        request.consumedAt ||
        request.expiresAt <= now ||
        request.releaseId !== b.releaseId ||
        request.releaseRevision !== b.releaseRevision ||
        request.billokSha !== b.billokSha ||
        collector?.billokSha !== b.billokSha ||
        getBuildInfo().commitSha !== b.billokSha ||
        request.serverGeneration !== b.serverGeneration ||
        request.keyRevision !== b.keyRevision
      )
        return false;
    }
  } else if (op.payload !== null) return false;
  return true;
}

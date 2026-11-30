import type { Prisma } from '@/generated/prisma/client';
import { readActiveGeneration } from './upstream-generation';

// Checked at challenge creation, challenge completion and grant redemption.
// The caller already holds the owner lock and the upstream advisory lock.
export function isUpstreamApproval(action: unknown) {
  return action === 'UPSTREAM_IMPORT' || action === 'UPSTREAM_EXPORT' || action === 'UPSTREAM_KEY_CHANGE';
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
    (action === 'UPSTREAM_KEY_CHANGE' && !['register', 'disable', 'revoke'].includes(kind))
  )
    return false;
  const state = await tx.upstreamCryptoState.findUnique({ where: { id: 1 } });
  if (!state || state.ownerId !== actor.ownerId || state.revision !== op.keyRevision) return false;
  if (kind === 'import' || kind === 'export') {
    const generation = await readActiveGeneration();
    if (!generation || op.serverGeneration !== generation.generation) return false;
    if (!op.releaseId || !op.payload?.length || op.releaseRevision === null || !state.activeFingerprint) return false;
    const release = await tx.upstreamRelease.findUnique({ where: { id: op.releaseId }, select: { revision: true } });
    if (!release || release.revision !== op.releaseRevision) return false;
    const key = await tx.upstreamCryptoKey.findUnique({
      where: { fingerprint: state.activeFingerprint },
      select: { ownerId: true, status: true, expiresAt: true },
    });
    if (!key || key.ownerId !== actor.ownerId || key.status !== 'active' || (key.expiresAt && key.expiresAt <= now))
      return false;
  } else if (op.payload !== null) return false;
  return true;
}

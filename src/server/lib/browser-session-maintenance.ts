import type { PrismaClient } from '@/generated/prisma/client';
import { requireSessionCutover } from './account-browser-session';
import { logger } from './logger';

type Store = Pick<PrismaClient, '$queryRaw' | 'sessionSecurityCutover'>;
export const BROWSER_MAINTENANCE_INTERVAL_MS = 60_000;
// Extra retention absorbs clock skew and keeps a recently revoked session
// available for diagnostics. Never delete an active or renewable session.
export const PROOF_RETENTION_GRACE_MS = 5 * 60_000;
export const INACTIVE_SESSION_RETENTION_MS = 24 * 60 * 60_000;
const BATCH = 1000;
const MAX_BATCHES = 20;

export async function cleanupBrowserSecurity(store: Store) {
  await requireSessionCutover(store);
  // PostgreSQL's clock is shared by all app workers. Conditional deletes
  // are locked and SKIP LOCKED avoids blocking live authentication.
  let proofs = 0,
    sessions = 0;
  for (let i = 0; i < MAX_BATCHES; i++) {
    const rows = await store.$queryRaw<{ proofId: string }[]>`
      WITH candidates AS (
        SELECT "keyThumbprint","proofId" FROM "BrowserRequestProof"
        WHERE "expiresAt" < (CURRENT_TIMESTAMP AT TIME ZONE 'UTC') - ${PROOF_RETENTION_GRACE_MS} * interval '1 millisecond'
        ORDER BY "expiresAt" LIMIT ${BATCH} FOR UPDATE SKIP LOCKED
      )
      DELETE FROM "BrowserRequestProof" p USING candidates c
      WHERE p."keyThumbprint"=c."keyThumbprint" AND p."proofId"=c."proofId"
      RETURNING p."proofId"
    `;
    proofs += rows.length;
    if (rows.length < BATCH) break;
  }
  for (let i = 0; i < MAX_BATCHES; i++) {
    const rows = await store.$queryRaw<{ id: string }[]>`
      WITH candidates AS (
        SELECT id FROM "BrowserSession"
        WHERE "expiresAt" < (CURRENT_TIMESTAMP AT TIME ZONE 'UTC') - ${INACTIVE_SESSION_RETENTION_MS} * interval '1 millisecond'
           OR "revokedAt" < (CURRENT_TIMESTAMP AT TIME ZONE 'UTC') - ${INACTIVE_SESSION_RETENTION_MS} * interval '1 millisecond'
        ORDER BY "expiresAt" LIMIT ${BATCH} FOR UPDATE SKIP LOCKED
      )
      DELETE FROM "BrowserSession" s USING candidates c WHERE s.id=c.id
      RETURNING s.id
    `;
    sessions += rows.length;
    if (rows.length < BATCH) break;
  }
  return { proofs, sessions };
}

export function createBrowserSecurityMaintenance(cleanup = cleanupBrowserSecurity) {
  let pending = false;
  return async (store: Store) => {
    if (pending) return;
    pending = true;
    try {
      await cleanup(store);
    } catch {
      logger.warn('auth.browser_security_cleanup_failed');
    } finally {
      pending = false;
    }
  };
}
let timer: ReturnType<typeof setInterval> | undefined;
export function startBrowserSecurityMaintenance(store: Store) {
  if (timer) return;
  const tick = createBrowserSecurityMaintenance();
  timer = setInterval(() => void tick(store), BROWSER_MAINTENANCE_INTERVAL_MS);
  timer.unref();
}

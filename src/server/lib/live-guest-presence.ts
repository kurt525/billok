import type { PrismaClient } from '@/generated/prisma/client';

// A heartbeat is only observable while the exact server-issued browser
// session remains active for the same receipt and participant. Use one DB
// snapshot for the join; a racing stale heartbeat cannot restore presence.
export function readLiveGuestPresence(db: Pick<PrismaClient, '$queryRaw'>, receiptId: string) {
  return db.$queryRaw<{ personId: string; lastSeenAt: Date }[]>`
            SELECT p."personId",MAX(p."lastSeenAt") AS "lastSeenAt"
            FROM "GuestPresence" p
            JOIN "BrowserSession" b ON b.id::text=p."deviceId"
              AND b."guestSplitId"=p."sessionId" AND b."personId"::text=p."personId"
            WHERE p."sessionId"=${receiptId} AND b.kind='GUEST'
              AND b."revokedAt" IS NULL AND b."expiresAt">(CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
              AND b."createdAt"<=(CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
            GROUP BY p."personId"
          `;
}

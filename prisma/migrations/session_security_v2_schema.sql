-- TASK-BILLOK-021: DDL only. Never run this file independently in production.
-- The explicit cutover runner owns BEGIN/COMMIT and data transformation.
-- No default cutover marker, token rotation or authorization is performed here.

-- CreateEnum
CREATE TYPE "BrowserSessionKind" AS ENUM ('ACCOUNT', 'GUEST');

-- AlterTable
ALTER TABLE "PasskeyLoginTicket" ADD COLUMN     "browserKeyThumbprint" VARCHAR(64);

-- AlterTable
ALTER TABLE "WebAuthnChallenge" ADD COLUMN     "browserKeyThumbprint" VARCHAR(64);

-- CreateTable
CREATE TABLE "BrowserSession" (
    "id" UUID NOT NULL,
    "kind" "BrowserSessionKind" NOT NULL,
    "userId" TEXT,
    "guestSplitId" TEXT,
    "personId" UUID,
    "userSecurityVersion" INTEGER,
    "keyThumbprint" VARCHAR(64) NOT NULL,
    "keyX" VARCHAR(43) NOT NULL,
    "keyY" VARCHAR(43) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "revokedAt" TIMESTAMP(3),
    "lastSeenAt" TIMESTAMP(3),

    CONSTRAINT "BrowserSession_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BrowserRequestProof" (
    "keyThumbprint" VARCHAR(64) NOT NULL,
    "proofId" UUID NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BrowserRequestProof_pkey" PRIMARY KEY ("keyThumbprint","proofId")
);

-- CreateTable
CREATE TABLE "SessionSecurityCutover" (
    "id" INTEGER NOT NULL,
    "protocolVersion" INTEGER NOT NULL,
    "migrationId" UUID NOT NULL,
    "migratedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "auditCounts" JSONB NOT NULL,
    "invariantHash" VARCHAR(64) NOT NULL,

    CONSTRAINT "SessionSecurityCutover_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "BrowserSession_userId_revokedAt_idx" ON "BrowserSession"("userId", "revokedAt");

-- CreateIndex
CREATE INDEX "BrowserSession_guestSplitId_personId_revokedAt_idx" ON "BrowserSession"("guestSplitId", "personId", "revokedAt");

-- CreateIndex
CREATE INDEX "BrowserSession_expiresAt_idx" ON "BrowserSession"("expiresAt");

-- CreateIndex
CREATE INDEX "BrowserRequestProof_expiresAt_idx" ON "BrowserRequestProof"("expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "SessionSecurityCutover_migrationId_key" ON "SessionSecurityCutover"("migrationId");

-- AddForeignKey
ALTER TABLE "BrowserSession" ADD CONSTRAINT "BrowserSession_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BrowserSession" ADD CONSTRAINT "BrowserSession_guestSplitId_fkey" FOREIGN KEY ("guestSplitId") REFERENCES "GuestSplit"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Invariants are enforced in PostgreSQL as well as by the application.
-- P-256 point membership and proof signatures are verified by Node crypto.
ALTER TABLE "BrowserSession"
 ADD CONSTRAINT "BrowserSession_scope_check" CHECK (
  ("kind" = 'ACCOUNT' AND "userId" IS NOT NULL AND "userSecurityVersion" IS NOT NULL AND "userSecurityVersion" >= 0
   AND "guestSplitId" IS NULL AND "personId" IS NULL)
  OR
  ("kind" = 'GUEST' AND "userId" IS NULL AND "userSecurityVersion" IS NULL
   AND "guestSplitId" IS NOT NULL AND "personId" IS NOT NULL)
 ),
 ADD CONSTRAINT "BrowserSession_key_format_check" CHECK (
  "keyThumbprint" ~ '^[0-9a-f]{64}$'
  AND "keyX" ~ '^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$'
  AND "keyY" ~ '^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$'
 ),
 ADD CONSTRAINT "BrowserSession_uuid_check" CHECK (
  "id"::text ~ '^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$'
  AND ("personId" IS NULL OR "personId"::text ~ '^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$')
 ),
 ADD CONSTRAINT "BrowserSession_dates_check" CHECK (
  "expiresAt" > "createdAt"
  AND ("revokedAt" IS NULL OR "revokedAt" >= "createdAt")
  AND ("lastSeenAt" IS NULL OR "lastSeenAt" >= "createdAt")
 );
ALTER TABLE "BrowserRequestProof"
 ADD CONSTRAINT "BrowserRequestProof_format_check" CHECK (
  "keyThumbprint" ~ '^[0-9a-f]{64}$'
  AND "proofId"::text ~ '^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$'
 );
ALTER TABLE "SessionSecurityCutover"
 ADD CONSTRAINT "SessionSecurityCutover_singleton_check" CHECK (
  "id" = 1 AND "protocolVersion" = 2 AND jsonb_typeof("auditCounts") = 'object'
  AND "invariantHash" ~ '^[0-9a-f]{64}$'
  AND "migrationId"::text ~ '^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$'
 );
ALTER TABLE "WebAuthnChallenge"
 ADD CONSTRAINT "WebAuthnChallenge_browser_key_check" CHECK (
  "browserKeyThumbprint" IS NULL OR "browserKeyThumbprint" ~ '^[0-9a-f]{64}$'
 );
ALTER TABLE "PasskeyLoginTicket"
 ADD CONSTRAINT "PasskeyLoginTicket_browser_key_check" CHECK (
  "browserKeyThumbprint" IS NULL OR "browserKeyThumbprint" ~ '^[0-9a-f]{64}$'
 );

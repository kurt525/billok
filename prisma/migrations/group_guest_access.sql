-- TASK-BILLOK-027: additive group-only guest credentials. The account and
-- receipt guest session tables, proof nonce storage and protection stay intact.
CREATE TABLE "GroupGuestLink" (
  "id" UUID PRIMARY KEY,
  "membershipId" TEXT NOT NULL UNIQUE REFERENCES "GroupMember"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "secretDigest" VARCHAR(64) NOT NULL UNIQUE CHECK ("secretDigest" ~ '^[0-9a-f]{64}$'),
  "secretSealed" TEXT NOT NULL CHECK ("secretSealed" ~ '^v1\.[A-Za-z0-9_-]{95}$'),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE "GroupGuestBrowserSession" (
  "id" UUID PRIMARY KEY,
  "linkId" UUID NOT NULL REFERENCES "GroupGuestLink"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "keyThumbprint" VARCHAR(64) NOT NULL CHECK ("keyThumbprint" ~ '^[0-9a-f]{64}$'),
  "keyX" VARCHAR(43) NOT NULL,
  "keyY" VARCHAR(43) NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "expiresAt" TIMESTAMP(3) NOT NULL CHECK ("expiresAt" > "createdAt"),
  CONSTRAINT "GroupGuestBrowserSession_linkId_keyThumbprint_key" UNIQUE ("linkId", "keyThumbprint")
);
CREATE INDEX "GroupGuestBrowserSession_expiresAt_idx" ON "GroupGuestBrowserSession"("expiresAt");

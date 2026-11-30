-- TASK-BILLOK-013: только аддитивная схема; рабочее применение отдельно согласуется.
BEGIN;
ALTER TYPE "OwnerPasskeyActionType" ADD VALUE 'UPSTREAM_KEY_CHANGE';
ALTER TYPE "OwnerPasskeyActionType" ADD VALUE 'UPSTREAM_EXPORT';
ALTER TABLE "UpstreamAnalysisRequest" ADD COLUMN "importedContainerHash" VARCHAR(64);
ALTER TABLE "UpstreamAnalysisRequest" ADD COLUMN "serverGeneration" VARCHAR(40);
CREATE UNIQUE INDEX "UpstreamAnalysisRequest_importedContainerHash_key" ON "UpstreamAnalysisRequest"("importedContainerHash");
CREATE TABLE "UpstreamCryptoKey" (
    "fingerprint" VARCHAR(40) NOT NULL,
    "ownerId" TEXT NOT NULL,
    "publicArmor" TEXT NOT NULL,
    "signingFingerprint" VARCHAR(40) NOT NULL,
    "encryptionFingerprint" VARCHAR(40) NOT NULL,
    "expiresAt" TIMESTAMP(3),
    "status" VARCHAR(16) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "changedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "UpstreamCryptoKey_pkey" PRIMARY KEY ("fingerprint")
);
CREATE INDEX "UpstreamCryptoKey_ownerId_status_idx" ON "UpstreamCryptoKey"("ownerId", "status");
CREATE TABLE "UpstreamCryptoState" (
    "id" INTEGER NOT NULL,
    "ownerId" TEXT NOT NULL,
    "revision" INTEGER NOT NULL DEFAULT 0,
    "activeFingerprint" VARCHAR(40),
    CONSTRAINT "UpstreamCryptoState_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "UpstreamCryptoOperation" (
    "id" VARCHAR(32) NOT NULL,
    "ownerId" TEXT NOT NULL,
    "sessionHash" VARCHAR(64) NOT NULL,
    "kind" VARCHAR(16) NOT NULL,
    "targetId" VARCHAR(64),
    "keyRevision" INTEGER NOT NULL,
    "serverGeneration" VARCHAR(40),
    "releaseId" VARCHAR(10),
    "releaseRevision" INTEGER,
    "metadata" JSONB NOT NULL,
    "payload" BYTEA,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "UpstreamCryptoOperation_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "UpstreamCryptoOperation_targetId_key" ON "UpstreamCryptoOperation"("targetId");
CREATE INDEX "UpstreamCryptoOperation_ownerId_expiresAt_idx" ON "UpstreamCryptoOperation"("ownerId", "expiresAt");
CREATE TABLE "UpstreamCryptoKeyEvent" (
    "revision" INTEGER NOT NULL,
    "ownerId" TEXT NOT NULL,
    "fingerprint" VARCHAR(40) NOT NULL,
    "event" VARCHAR(16) NOT NULL,
    "keyData" JSONB NOT NULL,
    "changedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "UpstreamCryptoKeyEvent_pkey" PRIMARY KEY ("revision")
);
CREATE INDEX "UpstreamCryptoKeyEvent_ownerId_fingerprint_idx" ON "UpstreamCryptoKeyEvent"("ownerId", "fingerprint");
CREATE TABLE "UpstreamCryptoExchangeEvent" (
    "id" VARCHAR(32) NOT NULL,
    "ownerId" TEXT NOT NULL,
    "kind" VARCHAR(16) NOT NULL,
    "releaseId" VARCHAR(10) NOT NULL,
    "releaseRevision" INTEGER NOT NULL,
    "keyRevision" INTEGER NOT NULL,
    "requestId" VARCHAR(32),
    "fileHash" VARCHAR(64) NOT NULL,
    "containerHash" VARCHAR(64) NOT NULL,
    "signerPrimaryFingerprint" VARCHAR(40) NOT NULL,
    "signerFingerprint" VARCHAR(40) NOT NULL,
    "recipientPrimaryFingerprint" VARCHAR(40) NOT NULL,
    "recipientFingerprint" VARCHAR(40) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "UpstreamCryptoExchangeEvent_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "UpstreamCryptoExchangeEvent_ownerId_createdAt_idx" ON "UpstreamCryptoExchangeEvent"("ownerId", "createdAt");
COMMIT;

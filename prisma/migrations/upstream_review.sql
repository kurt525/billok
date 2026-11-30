-- TASK-BILLOK-013: аддитивная миграция. Production только по отдельному разрешению.
BEGIN;
-- CreateEnum
CREATE TYPE "UpstreamDecisionValue" AS ENUM ('pending', 'accepted', 'rejected', 'deferred');

-- CreateEnum
CREATE TYPE "UpstreamImplementationState" AS ENUM ('not_started', 'task_created', 'in_progress', 'deployed');

-- AlterEnum
ALTER TYPE "OwnerPasskeyActionType" ADD VALUE 'UPSTREAM_IMPORT';

-- CreateTable
CREATE TABLE "UpstreamRelease" (
    "id" VARCHAR(10) NOT NULL,
    "startDate" VARCHAR(10) NOT NULL,
    "endDate" VARCHAR(10) NOT NULL,
    "checkedAt" TIMESTAMP(3),
    "revision" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "UpstreamRelease_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "UpstreamDiscovery" (
    "sha" VARCHAR(40) NOT NULL,
    "releaseId" VARCHAR(10) NOT NULL,
    "upstreamSubject" VARCHAR(1000) NOT NULL,
    "upstreamPr" INTEGER,
    "committedAt" TIMESTAMP(3),
    "discoveredAt" TIMESTAMP(3) NOT NULL,
    "late" BOOLEAN NOT NULL DEFAULT false,
    "cardId" VARCHAR(64),
    "noticeId" VARCHAR(64),

    CONSTRAINT "UpstreamDiscovery_pkey" PRIMARY KEY ("sha")
);

-- CreateTable
CREATE TABLE "UpstreamCard" (
    "id" VARCHAR(64) NOT NULL,
    "releaseId" VARCHAR(10) NOT NULL,
    "analysisRevision" INTEGER NOT NULL,
    "implementationState" "UpstreamImplementationState" NOT NULL DEFAULT 'not_started',
    "linkedTask" VARCHAR(40),
    "linkedPullRequest" INTEGER,
    "adoptedSha" VARCHAR(40),

    CONSTRAINT "UpstreamCard_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "UpstreamAnalysisRevision" (
    "cardId" VARCHAR(64) NOT NULL,
    "revision" INTEGER NOT NULL,
    "billokSha" VARCHAR(40) NOT NULL,
    "fileHash" VARCHAR(64) NOT NULL,
    "requestId" VARCHAR(32) NOT NULL,
    "titleRu" VARCHAR(180) NOT NULL,
    "descriptionRu" TEXT NOT NULL,
    "billokStateRu" TEXT NOT NULL,
    "evidenceRu" TEXT NOT NULL,
    "benefitRu" TEXT NOT NULL,
    "risksRu" TEXT NOT NULL,
    "componentsRu" TEXT NOT NULL,
    "migrationRu" TEXT NOT NULL,
    "recommendation" VARCHAR(16) NOT NULL,
    "recommendationReasonRu" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "UpstreamAnalysisRevision_pkey" PRIMARY KEY ("cardId","revision")
);

-- CreateTable
CREATE TABLE "UpstreamDecision" (
    "cardId" VARCHAR(64) NOT NULL,
    "revision" INTEGER NOT NULL DEFAULT 0,
    "value" "UpstreamDecisionValue" NOT NULL DEFAULT 'pending',
    "comment" TEXT NOT NULL DEFAULT '-',

    CONSTRAINT "UpstreamDecision_pkey" PRIMARY KEY ("cardId")
);

-- CreateTable
CREATE TABLE "UpstreamDecisionEvent" (
    "cardId" VARCHAR(64) NOT NULL,
    "revision" INTEGER NOT NULL,
    "previous" "UpstreamDecisionValue" NOT NULL,
    "value" "UpstreamDecisionValue" NOT NULL,
    "previousComment" TEXT NOT NULL,
    "comment" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "analysisRevision" INTEGER NOT NULL,
    "changedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "UpstreamDecisionEvent_pkey" PRIMARY KEY ("cardId","revision")
);

-- CreateTable
CREATE TABLE "UpstreamAnalysisRequest" (
    "id" VARCHAR(32) NOT NULL,
    "ownerId" TEXT NOT NULL,
    "releaseId" VARCHAR(10) NOT NULL,
    "releaseRevision" INTEGER NOT NULL,
    "billokSha" VARCHAR(40) NOT NULL,
    "upstreamShas" TEXT[],
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "consumedAt" TIMESTAMP(3),
    "importedHash" VARCHAR(64),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "UpstreamAnalysisRequest_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "UpstreamNotice" (
    "id" VARCHAR(64) NOT NULL,
    "ownerId" TEXT NOT NULL,
    "subject" VARCHAR(180) NOT NULL,
    "text" TEXT NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "leaseId" TEXT,
    "leaseUntil" TIMESTAMP(3),
    "deliveredAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "UpstreamNotice_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "UpstreamCollectorState" (
    "id" INTEGER NOT NULL,
    "checkedAt" TIMESTAMP(3) NOT NULL,
    "snapshotHash" VARCHAR(64) NOT NULL,
    "billokSha" VARCHAR(40) NOT NULL,
    "upstreamSha" VARCHAR(40) NOT NULL,

    CONSTRAINT "UpstreamCollectorState_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "UpstreamDiscovery_releaseId_sha_idx" ON "UpstreamDiscovery"("releaseId", "sha");

-- CreateIndex
CREATE INDEX "UpstreamDiscovery_cardId_idx" ON "UpstreamDiscovery"("cardId");

-- CreateIndex
CREATE INDEX "UpstreamDiscovery_noticeId_idx" ON "UpstreamDiscovery"("noticeId");

-- CreateIndex
CREATE INDEX "UpstreamCard_releaseId_idx" ON "UpstreamCard"("releaseId");

-- CreateIndex
CREATE INDEX "UpstreamAnalysisRevision_requestId_idx" ON "UpstreamAnalysisRevision"("requestId");

-- CreateIndex
CREATE INDEX "UpstreamAnalysisRequest_ownerId_expiresAt_idx" ON "UpstreamAnalysisRequest"("ownerId", "expiresAt");

-- CreateIndex
CREATE INDEX "UpstreamNotice_deliveredAt_nextAttemptAt_idx" ON "UpstreamNotice"("deliveredAt", "nextAttemptAt");

-- AddForeignKey
ALTER TABLE "UpstreamDiscovery" ADD CONSTRAINT "UpstreamDiscovery_releaseId_fkey" FOREIGN KEY ("releaseId") REFERENCES "UpstreamRelease"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UpstreamDiscovery" ADD CONSTRAINT "UpstreamDiscovery_cardId_fkey" FOREIGN KEY ("cardId") REFERENCES "UpstreamCard"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UpstreamDiscovery" ADD CONSTRAINT "UpstreamDiscovery_noticeId_fkey" FOREIGN KEY ("noticeId") REFERENCES "UpstreamNotice"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UpstreamCard" ADD CONSTRAINT "UpstreamCard_releaseId_fkey" FOREIGN KEY ("releaseId") REFERENCES "UpstreamRelease"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UpstreamAnalysisRevision" ADD CONSTRAINT "UpstreamAnalysisRevision_cardId_fkey" FOREIGN KEY ("cardId") REFERENCES "UpstreamCard"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UpstreamAnalysisRevision" ADD CONSTRAINT "UpstreamAnalysisRevision_requestId_fkey" FOREIGN KEY ("requestId") REFERENCES "UpstreamAnalysisRequest"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UpstreamDecision" ADD CONSTRAINT "UpstreamDecision_cardId_fkey" FOREIGN KEY ("cardId") REFERENCES "UpstreamCard"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UpstreamDecisionEvent" ADD CONSTRAINT "UpstreamDecisionEvent_cardId_fkey" FOREIGN KEY ("cardId") REFERENCES "UpstreamDecision"("cardId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UpstreamAnalysisRequest" ADD CONSTRAINT "UpstreamAnalysisRequest_releaseId_fkey" FOREIGN KEY ("releaseId") REFERENCES "UpstreamRelease"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

COMMIT;

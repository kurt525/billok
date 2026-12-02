BEGIN;
-- AlterEnum
ALTER TYPE "OwnerPasskeyActionType" ADD VALUE 'UPSTREAM_DECISION_REVIEW';

-- AlterEnum
ALTER TYPE "UpstreamDecisionValue" ADD VALUE 'accepted_partial';

-- AlterTable
ALTER TABLE "UpstreamAnalysisRevision" ADD COLUMN     "analysisSchemaVersion" INTEGER NOT NULL DEFAULT 1,
ADD COLUMN     "changeTypes" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "componentsV2" JSONB;

-- AlterTable
ALTER TABLE "UpstreamDecision" ADD COLUMN     "approvedScope" JSONB;

-- AlterTable
ALTER TABLE "UpstreamDecisionEvent" ADD COLUMN     "approvedScope" JSONB,
ADD COLUMN     "previousScope" JSONB,
ADD COLUMN     "reviewRequestId" VARCHAR(32);

-- AlterTable
ALTER TABLE "UpstreamAnalysisRequest" ADD COLUMN     "analysisSchemaVersion" INTEGER NOT NULL DEFAULT 1;

-- CreateTable
CREATE TABLE "UpstreamDecisionReviewRequest" (
    "id" VARCHAR(32) NOT NULL,
    "ownerId" TEXT NOT NULL,
    "releaseId" VARCHAR(10) NOT NULL,
    "releaseRevision" INTEGER NOT NULL,
    "billokSha" VARCHAR(40) NOT NULL,
    "keyRevision" INTEGER NOT NULL,
    "serverGeneration" VARCHAR(40) NOT NULL,
    "expectedCards" JSONB NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "consumedAt" TIMESTAMP(3),
    "fileHash" VARCHAR(64),
    "containerHash" VARCHAR(64),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "UpstreamDecisionReviewRequest_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "UpstreamImplementationLink" (
    "id" VARCHAR(64) NOT NULL,
    "cardId" VARCHAR(64) NOT NULL,
    "analysisRevision" INTEGER NOT NULL,
    "decisionRevision" INTEGER NOT NULL,
    "taskId" VARCHAR(40) NOT NULL,
    "issueNumber" INTEGER NOT NULL,
    "scope" JSONB NOT NULL,
    "scopeHash" VARCHAR(64) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "UpstreamImplementationLink_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "UpstreamImplementationEvent" (
    "linkId" VARCHAR(64) NOT NULL,
    "revision" INTEGER NOT NULL,
    "state" "UpstreamImplementationState" NOT NULL,
    "pullRequest" INTEGER,
    "observedStatus" VARCHAR(16) NOT NULL,
    "prHeadSha" VARCHAR(40),
    "mergedSha" VARCHAR(40),
    "deployedSha" VARCHAR(40),
    "deployedVersion" VARCHAR(32),
    "deployedAt" TIMESTAMP(3),
    "evidence" JSONB NOT NULL,
    "evidenceHash" VARCHAR(64) NOT NULL,
    "observedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "UpstreamImplementationEvent_pkey" PRIMARY KEY ("linkId","revision")
);

-- CreateTable
CREATE TABLE "UpstreamImplementationSyncState" (
    "id" INTEGER NOT NULL,
    "checkedAt" TIMESTAMP(3) NOT NULL,
    "snapshotHash" VARCHAR(64) NOT NULL,
    "billokSha" VARCHAR(40) NOT NULL,

    CONSTRAINT "UpstreamImplementationSyncState_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "UpstreamDecisionReviewRequest_fileHash_key" ON "UpstreamDecisionReviewRequest"("fileHash");

-- CreateIndex
CREATE UNIQUE INDEX "UpstreamDecisionReviewRequest_containerHash_key" ON "UpstreamDecisionReviewRequest"("containerHash");

-- CreateIndex
CREATE INDEX "UpstreamDecisionReviewRequest_ownerId_expiresAt_idx" ON "UpstreamDecisionReviewRequest"("ownerId", "expiresAt");

-- CreateIndex
CREATE INDEX "UpstreamImplementationLink_cardId_createdAt_idx" ON "UpstreamImplementationLink"("cardId", "createdAt");

-- CreateIndex
CREATE INDEX "UpstreamImplementationLink_issueNumber_idx" ON "UpstreamImplementationLink"("issueNumber");

-- CreateIndex
CREATE UNIQUE INDEX "UpstreamImplementationLink_cardId_issueNumber_taskId_scopeH_key" ON "UpstreamImplementationLink"("cardId", "issueNumber", "taskId", "scopeHash");

-- CreateIndex
CREATE INDEX "UpstreamImplementationEvent_linkId_pullRequest_revision_idx" ON "UpstreamImplementationEvent"("linkId", "pullRequest", "revision");

-- CreateIndex
CREATE INDEX "UpstreamDecisionEvent_reviewRequestId_idx" ON "UpstreamDecisionEvent"("reviewRequestId");

-- AddForeignKey
ALTER TABLE "UpstreamDecisionEvent" ADD CONSTRAINT "UpstreamDecisionEvent_reviewRequestId_fkey" FOREIGN KEY ("reviewRequestId") REFERENCES "UpstreamDecisionReviewRequest"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UpstreamDecisionReviewRequest" ADD CONSTRAINT "UpstreamDecisionReviewRequest_releaseId_fkey" FOREIGN KEY ("releaseId") REFERENCES "UpstreamRelease"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UpstreamImplementationLink" ADD CONSTRAINT "UpstreamImplementationLink_cardId_fkey" FOREIGN KEY ("cardId") REFERENCES "UpstreamCard"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UpstreamImplementationLink" ADD CONSTRAINT "UpstreamImplementationLink_cardId_analysisRevision_fkey" FOREIGN KEY ("cardId", "analysisRevision") REFERENCES "UpstreamAnalysisRevision"("cardId", "revision") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UpstreamImplementationLink" ADD CONSTRAINT "UpstreamImplementationLink_cardId_decisionRevision_fkey" FOREIGN KEY ("cardId", "decisionRevision") REFERENCES "UpstreamDecisionEvent"("cardId", "revision") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UpstreamImplementationEvent" ADD CONSTRAINT "UpstreamImplementationEvent_linkId_fkey" FOREIGN KEY ("linkId") REFERENCES "UpstreamImplementationLink"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- Дополнительные ограничения целостности для кандидата миграции.
-- Применяются только внутри согласованного транзакционного перехода схемы.
ALTER TABLE "UpstreamAnalysisRevision"
  ALTER COLUMN "changeTypes" SET NOT NULL,
  ADD CONSTRAINT "UpstreamAnalysisRevision_v2_shape_check" CHECK (
    ("analysisSchemaVersion" = 1 AND cardinality("changeTypes") = 0 AND "componentsV2" IS NULL)
    OR ("analysisSchemaVersion" = 2 AND cardinality("changeTypes") BETWEEN 1 AND 4
      AND array_position("changeTypes", NULL) IS NULL
      AND "changeTypes" <@ ARRAY['internal_update','bugfix','security','user_feature']::text[]
      AND "componentsV2" IS NOT NULL AND jsonb_typeof("componentsV2") = 'array'
      AND recommendation::text IN ('recommend_adopt','adopt_partial','excluded','implemented'))
  );
ALTER TABLE "UpstreamAnalysisRequest"
  ADD CONSTRAINT "UpstreamAnalysisRequest_schema_version_check" CHECK ("analysisSchemaVersion" IN (1,2));
ALTER TABLE "UpstreamDecision"
  ADD CONSTRAINT "UpstreamDecision_scope_check" CHECK (
    (value::text <> 'accepted_partial' OR "approvedScope" IS NOT NULL)
    AND ("approvedScope" IS NULL OR (value::text IN ('accepted','accepted_partial') AND jsonb_typeof("approvedScope") = 'object'))
  );
ALTER TABLE "UpstreamDecisionEvent"
  ADD CONSTRAINT "UpstreamDecisionEvent_scope_check" CHECK (
    (value::text <> 'accepted_partial' OR "approvedScope" IS NOT NULL)
    AND (previous::text <> 'accepted_partial' OR "previousScope" IS NOT NULL)
    AND ("approvedScope" IS NULL OR (value::text IN ('accepted','accepted_partial') AND jsonb_typeof("approvedScope") = 'object'))
    AND ("previousScope" IS NULL OR (previous::text IN ('accepted','accepted_partial') AND jsonb_typeof("previousScope") = 'object'))
  );
ALTER TABLE "UpstreamDecisionReviewRequest"
  ADD CONSTRAINT "UpstreamDecisionReviewRequest_identity_check" CHECK (
    id ~ '^[0-9a-f]{32}$' AND "releaseRevision" >= 0 AND "keyRevision" >= 0
    AND "billokSha" ~ '^[0-9a-f]{40}$' AND "serverGeneration" ~ '^[0-9a-f]{40}$'
    AND jsonb_typeof("expectedCards") = 'array'
    AND "expiresAt" > "createdAt"
  ),
  ADD CONSTRAINT "UpstreamDecisionReviewRequest_consumption_check" CHECK (
    ("consumedAt" IS NULL AND "fileHash" IS NULL AND "containerHash" IS NULL)
    OR ("consumedAt" IS NOT NULL AND "fileHash" IS NOT NULL AND "containerHash" IS NOT NULL
      AND "fileHash" ~ '^[0-9a-f]{64}$' AND "containerHash" ~ '^[0-9a-f]{64}$'
      AND "consumedAt" >= "createdAt" AND "consumedAt" < "expiresAt")
  );
ALTER TABLE "UpstreamImplementationLink"
  ADD CONSTRAINT "UpstreamImplementationLink_identity_check" CHECK (
    id ~ '^[0-9a-f]{64}$' AND "scopeHash" ~ '^[0-9a-f]{64}$'
    AND "analysisRevision" > 0 AND "decisionRevision" > 0 AND "issueNumber" > 0
    AND "taskId" ~ '^TASK-BILLOK-[0-9]{3,}$' AND jsonb_typeof(scope) = 'object'
  );
ALTER TABLE "UpstreamImplementationEvent"
  ADD CONSTRAINT "UpstreamImplementationEvent_identity_check" CHECK (
    revision > 0 AND ("pullRequest" IS NULL OR "pullRequest" > 0)
    AND "observedStatus"::text IN ('issue_open','issue_closed','pr_draft','pr_open','pr_closed','pr_merged')
    AND ("prHeadSha" IS NULL OR "prHeadSha" ~ '^[0-9a-f]{40}$')
    AND ("mergedSha" IS NULL OR "mergedSha" ~ '^[0-9a-f]{40}$')
    AND "evidenceHash" ~ '^[0-9a-f]{64}$' AND jsonb_typeof(evidence) = 'object'
  ),
  ADD CONSTRAINT "UpstreamImplementationEvent_deployment_check" CHECK (
    (state::text = 'deployed' AND "observedStatus" = 'pr_merged'
      AND "pullRequest" IS NOT NULL AND "prHeadSha" IS NOT NULL AND "mergedSha" IS NOT NULL
      AND "deployedSha" IS NOT NULL AND "deployedSha" ~ '^[0-9a-f]{40}$' AND "deployedSha" = "mergedSha"
      AND "deployedVersion" IS NOT NULL AND "deployedVersion" ~ '^[1-9][0-9]*\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$'
      AND "deployedAt" IS NOT NULL AND "deployedAt" <= "observedAt")
    OR (state::text <> 'deployed' AND "deployedSha" IS NULL AND "deployedVersion" IS NULL AND "deployedAt" IS NULL)
  );
ALTER TABLE "UpstreamImplementationSyncState"
  ADD CONSTRAINT "UpstreamImplementationSyncState_identity_check" CHECK (
    id = 1 AND "snapshotHash" ~ '^[0-9a-f]{64}$' AND "billokSha" ~ '^[0-9a-f]{40}$'
  );

COMMIT;

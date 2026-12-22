-- TASK-BILLOK-027: additive group payment declarations; existing settlements
-- retain their original amount, parties and date. No historical declaration
-- is inferred. Apply only as part of the separately reviewed release.
ALTER TYPE "ActivityType" ADD VALUE IF NOT EXISTS 'SETTLEMENT_CORRECTED';
ALTER TABLE "Settlement" ADD COLUMN "recipientConfirmed" BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN "confirmationRevision" INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN "originalFromId" TEXT,
    ADD COLUMN "originalFromName" TEXT,
    ADD COLUMN "originalToId" TEXT,
    ADD COLUMN "originalToName" TEXT;
CREATE TABLE "GroupPaymentDeclaration" (
    "id" UUID NOT NULL,
    "groupId" TEXT NOT NULL,
    "fromId" TEXT NOT NULL,
    "toId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "settlementId" TEXT,
    "originalFromId" TEXT,
    "originalFromName" TEXT,
    "originalToId" TEXT,
    "originalToName" TEXT,
    CONSTRAINT "GroupPaymentDeclaration_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "GroupPaymentDeclaration_distinct_parties" CHECK ("fromId" <> "toId" OR "settlementId" IS NOT NULL),
    CONSTRAINT "GroupPaymentDeclaration_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "Group"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "GroupPaymentDeclaration_fromId_fkey" FOREIGN KEY ("fromId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "GroupPaymentDeclaration_toId_fkey" FOREIGN KEY ("toId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "GroupPaymentDeclaration_settlementId_fkey" FOREIGN KEY ("settlementId") REFERENCES "Settlement"("id") ON DELETE NO ACTION ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "GroupPaymentDeclaration_settlementId_key" ON "GroupPaymentDeclaration"("settlementId");
CREATE INDEX "GroupPaymentDeclaration_groupId_fromId_toId_idx" ON "GroupPaymentDeclaration"("groupId","fromId","toId");
CREATE INDEX "GroupPaymentDeclaration_groupId_toId_settlementId_idx" ON "GroupPaymentDeclaration"("groupId","toId","settlementId");
CREATE UNIQUE INDEX "GroupPaymentDeclaration_one_pending" ON "GroupPaymentDeclaration"("groupId","fromId","toId") WHERE "settlementId" IS NULL;

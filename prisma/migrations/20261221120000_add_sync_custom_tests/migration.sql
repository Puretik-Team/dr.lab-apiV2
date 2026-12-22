-- AlterTable
ALTER TABLE "SyncVisitItemV2" ADD COLUMN     "testUuid" TEXT;

-- CreateTable
CREATE TABLE "SyncCustomTest" (
    "id" SERIAL NOT NULL,
    "clientId" INTEGER NOT NULL,
    "uuid" TEXT NOT NULL,
    "code" TEXT,
    "type" TEXT,
    "name_en" TEXT,
    "name_ar" TEXT,
    "sample_type" TEXT,
    "unit" TEXT,
    "ref_text" TEXT,
    "meta_json" TEXT,
    "price_iqd" INTEGER,
    "is_active" INTEGER,
    "version" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "deletedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "serverUpdatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SyncCustomTest_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "SyncCustomTest_clientId_serverUpdatedAt_idx" ON "SyncCustomTest"("clientId", "serverUpdatedAt");

-- CreateIndex
CREATE UNIQUE INDEX "SyncCustomTest_clientId_uuid_key" ON "SyncCustomTest"("clientId", "uuid");

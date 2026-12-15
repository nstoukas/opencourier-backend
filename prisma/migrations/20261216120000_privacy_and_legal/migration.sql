-- Spec 0078 (row 46): privacy notices, automatic erasing, and people's requests about their data.
-- Additive: five new tables and nullable (or defaulted) columns; no existing row is rewritten. Generated with
-- `prisma migrate diff`; the four hand written rules at the end (one CHECK replaced, two CHECKs and one partial
-- unique index added) live only here, because Prisma's schema cannot say them.

-- CreateExtension
CREATE EXTENSION IF NOT EXISTS "postgis";

-- CreateEnum
CREATE TYPE "EnumPrivacyNoticeAudience" AS ENUM ('RIDER', 'RESTAURANT', 'CUSTOMER');

-- CreateEnum
CREATE TYPE "EnumDataRequestKind" AS ENUM ('ACCESS', 'ERASURE', 'CORRECTION', 'OBJECTION');

-- CreateEnum
CREATE TYPE "EnumDataRequestSubjectKind" AS ENUM ('CUSTOMER', 'RIDER', 'RESTAURANT');

-- CreateEnum
CREATE TYPE "EnumDataRequestStatus" AS ENUM ('OPEN', 'CLOSED');

-- CreateEnum
CREATE TYPE "EnumDataRequestOutcome" AS ENUM ('DONE', 'PARTLY_DONE', 'NOTHING_FOUND', 'REFUSED', 'WITHDRAWN');

-- CreateEnum
CREATE TYPE "EnumDataRequestRefusalReason" AS ENUM ('IDENTITY_NOT_CONFIRMED', 'KEPT_BY_LAW', 'MEMBERSHIP_ACTIVE');

-- CreateEnum
CREATE TYPE "EnumDataRequestActionKind" AS ENUM ('OPENED', 'SEARCHED', 'IDENTITY_CONFIRMED', 'DOWNLOADED', 'ERASED', 'CLOSED');

-- CreateEnum
CREATE TYPE "EnumErasedRecordType" AS ENUM ('DELIVERY', 'QUOTE', 'SAVED_CUSTOMER', 'COURIER', 'PARTNER');

-- AlterTable
ALTER TABLE "Complaint" ADD COLUMN     "textErasedAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "Courier" ADD COLUMN     "personalErasedAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "Delivery" ADD COLUMN     "customerErasedAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "DeliveryIssue" ADD COLUMN     "textErasedAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "DeliveryRemovalRequest" ADD COLUMN     "textErasedAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "Location" ADD COLUMN     "isAreaOnly" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "Partner" ADD COLUMN     "personalErasedAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "ProductReport" ADD COLUMN     "textErasedAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "ReviewRequest" ADD COLUMN     "textErasedAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "SosIncident" ADD COLUMN     "textErasedAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "SplitRequest" ADD COLUMN     "textErasedAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "PrivacyNoticeVersion" (
    "id" TEXT NOT NULL,
    "audience" "EnumPrivacyNoticeAudience" NOT NULL,
    "contentEl" TEXT NOT NULL,
    "contentEn" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "approvedAt" TIMESTAMP(3),
    "approvedByUserId" TEXT,
    "showAgain" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "PrivacyNoticeVersion_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DataRequest" (
    "id" TEXT NOT NULL,
    "kind" "EnumDataRequestKind" NOT NULL,
    "subjectKind" "EnumDataRequestSubjectKind" NOT NULL,
    "phone" VARCHAR(32),
    "courierId" TEXT,
    "partnerId" TEXT,
    "receivedAt" TIMESTAMP(3) NOT NULL,
    "dueAt" TIMESTAMP(3) NOT NULL,
    "identityConfirmedAt" TIMESTAMP(3),
    "status" "EnumDataRequestStatus" NOT NULL DEFAULT 'OPEN',
    "outcome" "EnumDataRequestOutcome",
    "refusalReason" "EnumDataRequestRefusalReason",
    "closedAt" TIMESTAMP(3),
    "closedByUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DataRequest_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DataRequestAction" (
    "id" TEXT NOT NULL,
    "requestId" TEXT NOT NULL,
    "adminUserId" TEXT,
    "action" "EnumDataRequestActionKind" NOT NULL,
    "counts" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DataRequestAction_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ErasedRecord" (
    "id" TEXT NOT NULL,
    "requestId" TEXT NOT NULL,
    "recordType" "EnumErasedRecordType" NOT NULL,
    "recordId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "erasedAt" TIMESTAMP(3),

    CONSTRAINT "ErasedRecord_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RetentionRun" (
    "id" TEXT NOT NULL,
    "job" VARCHAR(100) NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),
    "succeeded" BOOLEAN,
    "erasedCount" INTEGER,

    CONSTRAINT "RetentionRun_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "PrivacyNoticeVersion_audience_approvedAt_idx" ON "PrivacyNoticeVersion"("audience", "approvedAt");

-- CreateIndex
CREATE INDEX "DataRequest_status_dueAt_idx" ON "DataRequest"("status", "dueAt");

-- CreateIndex
CREATE INDEX "DataRequestAction_requestId_createdAt_idx" ON "DataRequestAction"("requestId", "createdAt");

-- CreateIndex
CREATE INDEX "ErasedRecord_requestId_idx" ON "ErasedRecord"("requestId");

-- CreateIndex
CREATE UNIQUE INDEX "ErasedRecord_recordType_recordId_key" ON "ErasedRecord"("recordType", "recordId");

-- CreateIndex
CREATE INDEX "RetentionRun_job_startedAt_idx" ON "RetentionRun"("job", "startedAt");

-- CreateIndex
CREATE INDEX "Delivery_customerErasedAt_idx" ON "Delivery"("customerErasedAt");

-- AddForeignKey
ALTER TABLE "PrivacyNoticeVersion" ADD CONSTRAINT "PrivacyNoticeVersion_approvedByUserId_fkey" FOREIGN KEY ("approvedByUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DataRequest" ADD CONSTRAINT "DataRequest_courierId_fkey" FOREIGN KEY ("courierId") REFERENCES "Courier"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DataRequest" ADD CONSTRAINT "DataRequest_partnerId_fkey" FOREIGN KEY ("partnerId") REFERENCES "Partner"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DataRequest" ADD CONSTRAINT "DataRequest_closedByUserId_fkey" FOREIGN KEY ("closedByUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DataRequestAction" ADD CONSTRAINT "DataRequestAction_requestId_fkey" FOREIGN KEY ("requestId") REFERENCES "DataRequest"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DataRequestAction" ADD CONSTRAINT "DataRequestAction_adminUserId_fkey" FOREIGN KEY ("adminUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ErasedRecord" ADD CONSTRAINT "ErasedRecord_requestId_fkey" FOREIGN KEY ("requestId") REFERENCES "DataRequest"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Hand written: an upheld complaint always has a note that is not blank (spec 0075), except once its text was
-- erased (textErasedAt set). Without this exception, erasing an old upheld complaint's note would fail.
ALTER TABLE "Complaint" DROP CONSTRAINT "Complaint_upheld_has_note";
ALTER TABLE "Complaint" ADD CONSTRAINT "Complaint_upheld_has_note" CHECK (
  "finding" IS DISTINCT FROM 'UPHELD'
  OR "textErasedAt" IS NOT NULL
  OR ("outcome" IS NOT NULL AND btrim("outcome") <> '')
);

-- Hand written: at most one draft (not approved yet) per audience.
CREATE UNIQUE INDEX "PrivacyNoticeVersion_one_draft_per_audience" ON "PrivacyNoticeVersion"("audience")
  WHERE "approvedAt" IS NULL;

-- Hand written: a rider's request names only a rider, a restaurant's only a restaurant, a customer's neither.
ALTER TABLE "DataRequest" ADD CONSTRAINT "DataRequest_subject_matches_kind" CHECK (
  ("subjectKind" = 'RIDER' AND "courierId" IS NOT NULL AND "partnerId" IS NULL)
  OR ("subjectKind" = 'RESTAURANT' AND "partnerId" IS NOT NULL AND "courierId" IS NULL)
  OR ("subjectKind" = 'CUSTOMER' AND "courierId" IS NULL AND "partnerId" IS NULL)
);

-- Hand written: a phone is held only on an open request of a customer, so closing a request must erase it.
ALTER TABLE "DataRequest" ADD CONSTRAINT "DataRequest_phone_only_while_open" CHECK (
  "phone" IS NULL OR ("subjectKind" = 'CUSTOMER' AND "status" = 'OPEN')
);

-- Spec 0110: a restaurant's charge can be waived (taken back) and put back, and who cancelled an order can be corrected.
-- Only adds: no row changes. Generated with `prisma migrate diff`; the CHECK at the end was added by hand (Prisma can't see
-- hand written CHECKs). The new enum values are not used here: Postgres can't use one in the transaction that adds it.

-- CreateEnum
CREATE TYPE "EnumChargeWaivedCause" AS ENUM ('ADMIN', 'CORRECTION');

-- AlterEnum
ALTER TYPE "EnumDeliveryEventType" ADD VALUE 'CANCELLATION_CORRECTED';
ALTER TYPE "EnumDeliveryEventType" ADD VALUE 'PARTNER_CHARGE_WAIVED';
ALTER TYPE "EnumDeliveryEventType" ADD VALUE 'PARTNER_CHARGE_PUT_BACK';

-- AlterTable
ALTER TABLE "PartnerCharge" ADD COLUMN     "waiveReason" VARCHAR(500),
ADD COLUMN     "waivedAt" TIMESTAMP(3),
ADD COLUMN     "waivedByLabel" VARCHAR(255),
ADD COLUMN     "waivedByUserId" TEXT,
ADD COLUMN     "waivedCause" "EnumChargeWaivedCause";

-- AddForeignKey
ALTER TABLE "PartnerCharge" ADD CONSTRAINT "PartnerCharge_waivedByUserId_fkey" FOREIGN KEY ("waivedByUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- Hand written (AC-8): a waived charge is never in an open bill, whatever the code does.
ALTER TABLE "PartnerCharge" ADD CONSTRAINT "PartnerCharge_waived_is_not_billed" CHECK ("waivedAt" IS NULL OR "billId" IS NULL);

-- CreateExtension
CREATE EXTENSION IF NOT EXISTS "postgis";

-- AlterEnum
ALTER TYPE "EnumCourierCompensationReason" ADD VALUE 'DISPATCH_STOP';

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "EnumDeliveryEventType" ADD VALUE 'COURIER_PAID_FOR_DISPATCH_STOP';
ALTER TYPE "EnumDeliveryEventType" ADD VALUE 'COURIER_PAID_FOR_REASSIGNMENT';
ALTER TYPE "EnumDeliveryEventType" ADD VALUE 'COURIER_PAY_SETTLED';

-- AlterTable
ALTER TABLE "CourierCompensation" ADD COLUMN     "settledAt" TIMESTAMP(3),
ADD COLUMN     "stopReturnOf" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "CourierCompensation_stopReturnOf_key" ON "CourierCompensation"("stopReturnOf");


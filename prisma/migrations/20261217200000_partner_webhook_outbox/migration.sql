-- CreateExtension
CREATE EXTENSION IF NOT EXISTS "postgis";

-- CreateEnum
CREATE TYPE "EnumPartnerWebhookStatus" AS ENUM ('WAITING', 'DELIVERED', 'GIVEN_UP');

-- AlterTable
ALTER TABLE "Partner" ADD COLUMN     "webhookPreviousSecretEncrypted" TEXT,
ADD COLUMN     "webhookPreviousSecretUntil" TIMESTAMP(3),
ADD COLUMN     "webhookSecretCreatedAt" TIMESTAMP(3),
ADD COLUMN     "webhookSecretEncrypted" TEXT;

-- CreateTable
CREATE TABLE "PartnerWebhookMessage" (
    "id" TEXT NOT NULL,
    "deliveryId" TEXT NOT NULL,
    "partnerId" TEXT NOT NULL,
    "sequence" INTEGER NOT NULL,
    "eventType" "EnumDeliveryEventType" NOT NULL,
    "oldStatus" "EnumDeliveryStatus" NOT NULL,
    "newStatus" "EnumDeliveryStatus" NOT NULL,
    "occurredAt" TIMESTAMP(3) NOT NULL,
    "status" "EnumPartnerWebhookStatus" NOT NULL DEFAULT 'WAITING',
    "tries" INTEGER NOT NULL DEFAULT 0,
    "nextTryAt" TIMESTAMP(3) NOT NULL,
    "lastTryAt" TIMESTAMP(3),
    "lastAnswer" VARCHAR(200),
    "deliveredAt" TIMESTAMP(3),
    "givenUpAt" TIMESTAMP(3),
    "resentAt" TIMESTAMP(3),
    "resentByUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PartnerWebhookMessage_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "PartnerWebhookMessage_status_nextTryAt_idx" ON "PartnerWebhookMessage"("status", "nextTryAt");

-- CreateIndex
CREATE INDEX "PartnerWebhookMessage_partnerId_status_givenUpAt_idx" ON "PartnerWebhookMessage"("partnerId", "status", "givenUpAt");

-- CreateIndex
CREATE INDEX "PartnerWebhookMessage_deliveryId_status_sequence_idx" ON "PartnerWebhookMessage"("deliveryId", "status", "sequence");

-- CreateIndex
CREATE UNIQUE INDEX "PartnerWebhookMessage_deliveryId_sequence_key" ON "PartnerWebhookMessage"("deliveryId", "sequence");

-- AddForeignKey
ALTER TABLE "PartnerWebhookMessage" ADD CONSTRAINT "PartnerWebhookMessage_deliveryId_fkey" FOREIGN KEY ("deliveryId") REFERENCES "Delivery"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PartnerWebhookMessage" ADD CONSTRAINT "PartnerWebhookMessage_partnerId_fkey" FOREIGN KEY ("partnerId") REFERENCES "Partner"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PartnerWebhookMessage" ADD CONSTRAINT "PartnerWebhookMessage_resentByUserId_fkey" FOREIGN KEY ("resentByUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;


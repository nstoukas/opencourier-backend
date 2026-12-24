-- AlterTable
ALTER TABLE "DeliveryEvent" ADD COLUMN     "adminUserId" TEXT;

-- CreateIndex
CREATE INDEX "DeliveryEvent_adminUserId_createdAt_idx" ON "DeliveryEvent"("adminUserId", "createdAt");

-- CreateIndex
CREATE INDEX "DeliveryEvent_actor_createdAt_idx" ON "DeliveryEvent"("actor", "createdAt");

-- AddForeignKey
ALTER TABLE "DeliveryEvent" ADD CONSTRAINT "DeliveryEvent_adminUserId_fkey" FOREIGN KEY ("adminUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


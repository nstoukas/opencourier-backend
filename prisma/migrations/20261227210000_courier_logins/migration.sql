-- Spec 0117: each phone signed in to a rider's account gets a row, and its tokens work only while that row exists.
--
-- Every offer alert address now belongs to a sign in. The ones registered before this can't: their phones' tokens name no
-- sign in and are refused from now on. Each phone registers again when its rider signs in once more (agreed 27 December).
DELETE FROM "CourierDevice";

-- AlterTable
ALTER TABLE "CourierDevice" ADD COLUMN     "loginId" TEXT NOT NULL;

-- CreateTable
CREATE TABLE "CourierLogin" (
    "id" TEXT NOT NULL,
    "platform" "EnumDevicePlatform",
    "phoneModel" VARCHAR(80),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "courierId" TEXT NOT NULL,

    CONSTRAINT "CourierLogin_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "CourierLogin_courierId_idx" ON "CourierLogin"("courierId");

-- CreateIndex
CREATE INDEX "CourierLogin_expiresAt_idx" ON "CourierLogin"("expiresAt");

-- CreateIndex
CREATE INDEX "CourierDevice_loginId_idx" ON "CourierDevice"("loginId");

-- AddForeignKey
ALTER TABLE "CourierDevice" ADD CONSTRAINT "CourierDevice_loginId_fkey" FOREIGN KEY ("loginId") REFERENCES "CourierLogin"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CourierLogin" ADD CONSTRAINT "CourierLogin_courierId_fkey" FOREIGN KEY ("courierId") REFERENCES "Courier"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- CreateEnum
CREATE TYPE "EnumHarshWeather" AS ENUM ('RAIN', 'WIND', 'COLD_SNOW', 'HEAT', 'OTHER');

-- AlterEnum
ALTER TYPE "EnumDeliveryEventType" ADD VALUE 'WEATHER_SUPPLEMENT_ADDED';

-- AlterTable
ALTER TABLE "DeliveryQuote" ADD COLUMN     "weatherFee" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "weatherPercent" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "weatherSupplementId" TEXT;

-- CreateTable
CREATE TABLE "WeatherSupplement" (
    "id" TEXT NOT NULL,
    "weather" "EnumHarshWeather" NOT NULL,
    "percent" INTEGER NOT NULL,
    "startsAt" TIMESTAMP(3) NOT NULL,
    "endsAt" TIMESTAMP(3),
    "startedByUserId" TEXT NOT NULL,
    "endedAt" TIMESTAMP(3),
    "endedByUserId" TEXT,

    CONSTRAINT "WeatherSupplement_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WeatherSupplementEndChange" (
    "id" TEXT NOT NULL,
    "weatherSupplementId" TEXT NOT NULL,
    "oldEndsAt" TIMESTAMP(3),
    "newEndsAt" TIMESTAMP(3),
    "changedByUserId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "WeatherSupplementEndChange_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "WeatherSupplement_startsAt_idx" ON "WeatherSupplement"("startsAt");

-- CreateIndex
CREATE INDEX "WeatherSupplementEndChange_weatherSupplementId_idx" ON "WeatherSupplementEndChange"("weatherSupplementId");

-- AddForeignKey
ALTER TABLE "DeliveryQuote" ADD CONSTRAINT "DeliveryQuote_weatherSupplementId_fkey" FOREIGN KEY ("weatherSupplementId") REFERENCES "WeatherSupplement"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WeatherSupplementEndChange" ADD CONSTRAINT "WeatherSupplementEndChange_weatherSupplementId_fkey" FOREIGN KEY ("weatherSupplementId") REFERENCES "WeatherSupplement"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- Hand written (spec 0112's invariants), so they hold whatever the code does.
ALTER TABLE "WeatherSupplement" ADD CONSTRAINT "WeatherSupplement_percent_range" CHECK ("percent" >= 1 AND "percent" <= 50);
-- A quote has a percentage exactly when it names a period, and an amount only with a percentage.
ALTER TABLE "DeliveryQuote" ADD CONSTRAINT "DeliveryQuote_weatherPercent_range" CHECK ("weatherPercent" >= 0 AND "weatherPercent" <= 50);
ALTER TABLE "DeliveryQuote" ADD CONSTRAINT "DeliveryQuote_weather_whole" CHECK ("weatherFee" >= 0 AND ("weatherPercent" > 0) = ("weatherSupplementId" IS NOT NULL) AND ("weatherPercent" > 0 OR "weatherFee" = 0));

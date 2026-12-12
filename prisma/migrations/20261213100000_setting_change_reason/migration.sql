-- CreateExtension
CREATE EXTENSION IF NOT EXISTS "postgis";

-- AlterTable
ALTER TABLE "SettingChange" ADD COLUMN     "reason" VARCHAR(200);


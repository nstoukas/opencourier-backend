-- Row 263: a dispatch stop's written reason, shown to riders and restaurants. Null: none written.
-- CreateExtension
CREATE EXTENSION IF NOT EXISTS "postgis";

-- AlterTable
ALTER TABLE "DispatchStop" ADD COLUMN     "reasonText" VARCHAR(140);


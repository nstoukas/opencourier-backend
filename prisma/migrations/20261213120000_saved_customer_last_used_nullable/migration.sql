-- Row 245 (decision run9.17): a saved customer never used by an order has no last used time.
-- Existing rows keep their values; new rows start null until an order uses them.

-- CreateExtension
CREATE EXTENSION IF NOT EXISTS "postgis";

-- AlterTable
ALTER TABLE "SavedCustomer" ALTER COLUMN "lastUsedAt" DROP NOT NULL,
ALTER COLUMN "lastUsedAt" DROP DEFAULT;


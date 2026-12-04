-- Spec 0066 (row 209): riders in range left out of an automatic offer only because their last position was too old.
-- A count, never who (value 5). Additive, with a default, so every existing reason reads 0.
ALTER TABLE "OfferReason" ADD COLUMN "leftOutNoRecentPosition" INTEGER NOT NULL DEFAULT 0;

-- Spec 0072 (row 236): the Greek name of the neighbourhood around a location, from the reverse lookup at delivery creation.
-- CreateExtension
CREATE EXTENSION IF NOT EXISTS "postgis";

-- AlterTable
ALTER TABLE "Location" ADD COLUMN     "area" VARCHAR(120);

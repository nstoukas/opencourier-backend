-- Spec 0075 (row 267): a decided complaint carries a coded finding (no fault, upheld, unclear), worded
-- by each app in its reader's language; the old outcome text becomes the note. Old decisions keep a
-- null finding and their text: nothing is rewritten. Generated with `prisma migrate diff`, then the two
-- CHECKs below were added by hand. Prisma cannot see hand written CHECKs (`migrate diff` neither writes
-- nor drops them), so they live only here.

-- CreateExtension
CREATE EXTENSION IF NOT EXISTS "postgis";

-- CreateEnum
CREATE TYPE "EnumComplaintFinding" AS ENUM ('NO_FAULT', 'UPHELD', 'UNCLEAR');

-- AlterTable
ALTER TABLE "Complaint" ADD COLUMN     "finding" "EnumComplaintFinding";

-- Hand written: a finding only on a decided complaint. One way on purpose: a DECIDED row with no
-- finding stays valid (the decisions made before this change); the service requires a finding on
-- every new decision.
ALTER TABLE "Complaint" ADD CONSTRAINT "Complaint_finding_only_when_decided" CHECK (
  "finding" IS NULL OR "status" = 'DECIDED'
);

-- Hand written: an upheld complaint always has a note that is not blank, so the person it is about
-- always learns why.
ALTER TABLE "Complaint" ADD CONSTRAINT "Complaint_upheld_has_note" CHECK (
  "finding" IS DISTINCT FROM 'UPHELD' OR ("outcome" IS NOT NULL AND btrim("outcome") <> '')
);

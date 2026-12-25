-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "EnumShiftSlotChangeAction" ADD VALUE 'DATE_CHANGED';
ALTER TYPE "EnumShiftSlotChangeAction" ADD VALUE 'DATE_RESTORED';

-- AlterTable
ALTER TABLE "ShiftSlot" ADD COLUMN     "minRiders" INTEGER;

-- CreateTable
CREATE TABLE "ShiftDateChange" (
    "id" TEXT NOT NULL,
    "shiftSlotId" TEXT NOT NULL,
    "date" TEXT NOT NULL,
    "closed" BOOLEAN NOT NULL DEFAULT false,
    "riderCap" INTEGER,
    "note" TEXT,
    "changedByUserId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ShiftDateChange_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ShiftDateChange_date_idx" ON "ShiftDateChange"("date");

-- CreateIndex
CREATE UNIQUE INDEX "ShiftDateChange_shiftSlotId_date_key" ON "ShiftDateChange"("shiftSlotId", "date");

-- AddForeignKey
ALTER TABLE "ShiftDateChange" ADD CONSTRAINT "ShiftDateChange_shiftSlotId_fkey" FOREIGN KEY ("shiftSlotId") REFERENCES "ShiftSlot"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- Hand written (spec 0111's invariants), so they hold whatever the code does.
-- A slot's minimum is from 1 to its rider limit.
ALTER TABLE "ShiftSlot" ADD CONSTRAINT "ShiftSlot_minRiders_within_cap" CHECK ("minRiders" IS NULL OR ("minRiders" >= 1 AND "minRiders" <= "riderCap"));
-- A changed date is closed with no limit, or open with a limit, a note or both.
ALTER TABLE "ShiftDateChange" ADD CONSTRAINT "ShiftDateChange_says_something" CHECK (("closed" AND "riderCap" IS NULL) OR (NOT "closed" AND ("riderCap" IS NOT NULL OR "note" IS NOT NULL)));
ALTER TABLE "ShiftDateChange" ADD CONSTRAINT "ShiftDateChange_riderCap_range" CHECK ("riderCap" IS NULL OR ("riderCap" >= 1 AND "riderCap" <= 50));

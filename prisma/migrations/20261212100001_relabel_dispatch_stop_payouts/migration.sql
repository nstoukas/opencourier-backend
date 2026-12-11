-- Spec 0068 (AC-9): stop payouts written before this change used the reason REASSIGNMENT; their message names the
-- stop ("Dispatch stopped (<why>): delivery returned to waiting"). Relabel them; amounts unchanged, nothing settled.
-- A separate migration: Postgres needs the new enum value committed before an UPDATE can use it.
UPDATE "CourierCompensation"
SET "reason" = 'DISPATCH_STOP'
WHERE "reason" = 'REASSIGNMENT' AND "message" LIKE 'Dispatch stopped (%';

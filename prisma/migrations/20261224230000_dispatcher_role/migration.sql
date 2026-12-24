-- Spec 0108: the dispatcher's role. Alone in its migration: Postgres can't use a new enum value in the transaction that adds it,
-- and the next migration's CHECK names it.
-- AlterEnum
ALTER TYPE "EnumUserRole" ADD VALUE 'DISPATCHER';

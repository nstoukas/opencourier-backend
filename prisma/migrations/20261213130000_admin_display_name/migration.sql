-- Row 268: the name an admin goes by, shown in audit and history lines in place of the login. Null: not set.
-- CreateExtension
CREATE EXTENSION IF NOT EXISTS "postgis";

-- AlterTable
ALTER TABLE "User" ADD COLUMN     "displayName" VARCHAR(60);


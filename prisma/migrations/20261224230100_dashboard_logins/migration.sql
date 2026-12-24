-- Spec 0108: closed dashboard logins, the record of what happened to each, and the rule that a dispatcher's login holds one role.
-- Generated with `prisma migrate diff`; the CHECK at the end was added by hand. Prisma can't see hand written CHECKs.

-- CreateEnum
CREATE TYPE "EnumDashboardLoginChangeKind" AS ENUM ('CREATED', 'CLOSED', 'REOPENED', 'ROLE_CHANGED', 'PASSWORD_SET');

-- AlterTable
ALTER TABLE "User" ADD COLUMN     "closedAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "DashboardLoginChange" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "actorUserId" TEXT NOT NULL,
    "kind" "EnumDashboardLoginChangeKind" NOT NULL,
    "oldRole" "EnumUserRole",
    "newRole" "EnumUserRole",
    "createdAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "DashboardLoginChange_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "DashboardLoginChange_userId_createdAt_idx" ON "DashboardLoginChange"("userId", "createdAt");

-- AddForeignKey
ALTER TABLE "DashboardLoginChange" ADD CONSTRAINT "DashboardLoginChange_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DashboardLoginChange" ADD CONSTRAINT "DashboardLoginChange_actorUserId_fkey" FOREIGN KEY ("actorUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Hand written (AC-21): a dispatcher's login is only that. It is never also an admin's, a rider's or a restaurant's.
ALTER TABLE "User" ADD CONSTRAINT "User_dispatcher_holds_one_role" CHECK (
  NOT ('DISPATCHER' = ANY ("role")) OR cardinality("role") = 1
);

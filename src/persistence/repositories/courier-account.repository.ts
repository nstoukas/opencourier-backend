import { Injectable } from '@nestjs/common'
import { displayNameOf } from 'src/domains/user/admin-label'
import {
  CourierAccountChange,
  EnumCourierAccountChangeKind,
  EnumErasedRecordType,
  EnumShiftBookingEventType,
  EnumShiftBookingStatus,
  EnumUserRole,
  Prisma,
} from '@prisma/types'
import { EMERGENCY_CONTACT_FIELDS, NO_EMERGENCY_CONTACT } from 'src/domains/privacy/former-people'
import { PrismaService } from '../../services/prisma/prisma.service'
import { EntityRepository } from '../EntityRepository'
import { activeSosCourierSubQuery, heldBoxDeliveriesWhere } from './courier.repository'
import { settleErasedPerson } from './data-request.repository'

// An erase of a rider at their request can hold their row for up to a minute (LISTING_TIMEOUT_MS). A password waits it out, so
// the answer says why it was refused and not a plain error (row 323). Prisma alone would give up after 5 seconds.
export const WAIT_FOR_RIDER_ERASE = { timeout: 65_000 }

// Locks a rider's row until the transaction ends: the lock a deactivation and every erase of a rider take too.
// NO KEY: still waits for the erases' FOR UPDATE, but lets another transaction save a row that points at this rider.
export async function lockRider(courierId: string, tx: Prisma.TransactionClient): Promise<void> {
  await tx.$queryRaw`SELECT "id" FROM "Courier" WHERE "id" = ${courierId} FOR NO KEY UPDATE`
}

// One account change to write (spec 0051, AC-5). A password is never passed here, only that it changed.
export interface AccountChangeInput {
  courierId: string
  actorUserId: string | null
  actorIsRider: boolean
  kind: EnumCourierAccountChangeKind
  field?: string | null
  oldValue?: string | null
  newValue?: string | null
  reason?: string | null
}

export type DeactivateOutcome =
  | { outcome: 'DONE'; userId: string; droppedBookings: number }
  | { outcome: 'MISSING' | 'ALREADY' | 'IS_ADMIN' | 'IN_SOS' | 'HOLDS_JOB' }

export type ReactivateOutcome =
  | { outcome: 'DONE'; userId: string }
  | { outcome: 'MISSING' | 'NOT_DEACTIVATED' | 'ERASED' | 'NEEDS_EMAIL' }

// An account change as admins read it: the admin's email when an admin acted, and their display name (row 268,
// null when not set).
export type AccountChangeWithActor = CourierAccountChange & { actorEmail: string | null; actorName: string | null }

// Spec 0051 (row 108): deactivating and reactivating a rider, and the record of every account action.
// Each action runs in one transaction under the rider's row lock, the same lock every offer claim takes
// (claimForRiderWithinBox), so no offer can slip between the checks and the writes. An accept already
// past auth re-reads the rider under FOR SHARE after its take and gives it back (row 108 review).
@Injectable()
export class CourierAccountRepository extends EntityRepository {
  constructor(prisma: PrismaService) {
    super(prisma)
  }

  // AC-1, cross checks 1, 4, 5, 6, 8: refuses while the rider is an admin, has an open SOS or holds a job
  // (an accepted delivery or a return trip; an open offer does not count, the cut off ends it). Then sets
  // the fields, ends every session (credentialsChangedAt), drops every BOOKED booking that has not ended
  // (one running now included) with a DROPPED event naming the admin, and records the change.
  async deactivate(courierId: string, adminUserId: string, reason: string, now: Date): Promise<DeactivateOutcome> {
    return this.prisma.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<
        Array<{ userId: string; deactivated: boolean; inSos: boolean; holdsJob: boolean }>
      >`
        SELECT "Courier"."userId" AS "userId",
               ("Courier"."deactivatedAt" IS NOT NULL) AS "deactivated",
               EXISTS (${activeSosCourierSubQuery()}) AS "inSos",
               EXISTS (
                 SELECT 1 FROM "Delivery"
                 WHERE (${heldBoxDeliveriesWhere(Prisma.sql`"Courier"."id"`)})
                   AND "Delivery"."courierId" = "Courier"."id"
               ) AS "holdsJob"
        FROM "Courier" WHERE "Courier"."id" = ${courierId} FOR UPDATE
      `
      const row = locked[0]
      if (!row) return { outcome: 'MISSING' }
      if (row.deactivated) return { outcome: 'ALREADY' }
      const user = await tx.user.findUnique({ where: { id: row.userId }, select: { role: true } })
      if (user?.role.includes(EnumUserRole.ADMIN)) return { outcome: 'IS_ADMIN' }
      if (row.inSos) return { outcome: 'IN_SOS' }
      if (row.holdsJob) return { outcome: 'HOLDS_JOB' }

      await tx.courier.update({
        where: { id: courierId },
        data: {
          deactivatedAt: now,
          deactivatedByUserId: adminUserId,
          ...NO_EMERGENCY_CONTACT,
        },
      })
      await eraseWhatOnlyAMemberNeeds(tx, courierId)
      await tx.user.update({ where: { id: row.userId }, data: { credentialsChangedAt: now } })
      const bookings = await tx.shiftBooking.findMany({
        where: { courierId, status: EnumShiftBookingStatus.BOOKED, endsAt: { gt: now } },
        select: { id: true },
      })
      for (const booking of bookings) {
        await tx.shiftBooking.update({
          where: { id: booking.id },
          data: { status: EnumShiftBookingStatus.DROPPED, endedAt: now, swapOfferedAt: null },
        })
        await tx.shiftBookingEvent.create({
          data: { shiftBookingId: booking.id, type: EnumShiftBookingEventType.DROPPED, courierId, adminUserId },
        })
      }
      await tx.courierAccountChange.create({
        data: { courierId, actorUserId: adminUserId, kind: EnumCourierAccountChangeKind.DEACTIVATED, reason },
      })
      return { outcome: 'DONE', userId: row.userId, droppedBookings: bookings.length }
    })
  }

  // AC-3, cross check 9: clears the fields and the password, ends sessions again, and records it. Bookings
  // and devices are not restored; the rider is Offline already.
  // Spec 0078 (AC-18): false once the rider's login was erased at their request. Read again under the lock in
  // `reactivate`; this answer only spares checking an email that would not be used.
  async hasLogin(courierId: string): Promise<boolean> {
    const courier = await this.prisma.courier.findUnique({ where: { id: courierId }, select: { user: { select: { email: true } } } })
    return !!courier?.user.email
  }

  async reactivate(
    courierId: string,
    adminUserId: string,
    reason: string | null,
    now: Date,
    // Already trimmed, lower cased and checked as free; used only when the login was erased (spec 0078, AC-18).
    newEmail: string | null = null
  ): Promise<ReactivateOutcome> {
    return this.prisma.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<Array<{ userId: string; deactivated: boolean; erased: boolean }>>`
        SELECT "userId", ("deactivatedAt" IS NOT NULL) AS "deactivated", ("personalErasedAt" IS NOT NULL) AS "erased"
        FROM "Courier" WHERE "id" = ${courierId} FOR UPDATE
      `
      const row = locked[0]
      if (!row) return { outcome: 'MISSING' }
      if (!row.deactivated) return { outcome: 'NOT_DEACTIVATED' }
      // Spec 0078 (AC-11): the name and the login are gone, so there is nobody to bring back.
      if (row.erased) return { outcome: 'ERASED' }
      // Spec 0078 (AC-18): their login was erased at their request, so they need a new one to sign in again.
      const login = await tx.user.findUnique({ where: { id: row.userId }, select: { email: true } })
      const email = login?.email ? undefined : newEmail
      if (email === null) return { outcome: 'NEEDS_EMAIL' }
      await tx.courier.update({ where: { id: courierId }, data: { deactivatedAt: null, deactivatedByUserId: null } })
      // Row 296: an erase they asked for earlier is over now, so its request waits for nothing more.
      await settleErasedPerson(tx, EnumErasedRecordType.COURIER, courierId, adminUserId, now)
      await tx.user.update({
        where: { id: row.userId },
        data: { password: null, credentialsChangedAt: now, ...(email ? { email } : {}) },
      })
      // Spec 0117 (AC-12): with the sessions end their sign ins. None is left after a deactivation; this makes it certain.
      await tx.courierLogin.deleteMany({ where: { courierId } })
      // Spec 0078 (AC-11): their old preferences went when they left, so they start again from the defaults. `upsert`
      // because a rider who left before spec 0078 still has theirs.
      await tx.courierSetting.upsert({ where: { courierId }, create: { courierId }, update: {} })
      await tx.courierAccountChange.create({
        data: { courierId, actorUserId: adminUserId, kind: EnumCourierAccountChangeKind.REACTIVATED, reason },
      })
      // The new email is recorded as Edit details records one: the field, before and after.
      if (email) {
        await tx.courierAccountChange.create({
          data: {
            courierId,
            actorUserId: adminUserId,
            kind: EnumCourierAccountChangeKind.FIELD_EDITED,
            field: 'email',
            oldValue: null,
            newValue: email,
          },
        })
      }
      return { outcome: 'DONE', userId: row.userId }
    })
  }

  // Rows 302 and 323 (spec 0078, AC-11, AC-18): the rider as stored now, for an edit or a password about to be written in
  // `tx`. Takes the lock a deactivation and every erase of a rider take, so none can land between this read and the
  // writes. Always taken before the rider's login is written, the erases' own order, so the two can't deadlock.
  // The values are the ones the edit's record keeps as "before": an older read could put erased ones back into the history.
  async lockForEdit(courierId: string, tx: Prisma.TransactionClient) {
    await lockRider(courierId, tx)
    const { user, ...courier } = await tx.courier.findUniqueOrThrow({
      where: { id: courierId },
      select: {
        deactivatedAt: true,
        personalErasedAt: true,
        firstName: true,
        lastName: true,
        phoneNumber: true,
        emergencyContactName: true,
        emergencyContactPhone: true,
        deliverySetting: true,
        user: { select: { email: true } },
      },
    })
    return { ...courier, email: user.email }
  }

  // Row 323: a new password for a rider's login, set by an admin or by an emailed code. False when the login was erased
  // since the caller read it, or with `onlyIfActive` when the rider was deactivated: then nothing was saved.
  // `onlyIfEmail`: a code proves its mailbox, so it sets nothing once an admin gave the login another email.
  async setPassword(
    courierId: string,
    userId: string,
    password: string,
    credentialsChangedAt: Date,
    { onlyIfActive, onlyIfEmail }: { onlyIfActive: boolean; onlyIfEmail?: string }
  ): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      const stored = await this.lockForEdit(courierId, tx)
      if (!stored.email || (onlyIfActive && stored.deactivatedAt)) return false
      if (onlyIfEmail !== undefined && stored.email !== onlyIfEmail) return false
      await tx.user.update({ where: { id: userId }, data: { password, credentialsChangedAt } })
      // Spec 0117 (AC-12): every phone is signed out, and its offer alert address goes with its sign in.
      await tx.courierLogin.deleteMany({ where: { courierId } })
      return true
    }, WAIT_FOR_RIDER_ERASE)
  }

  // AC-5: one row per change. `tx` lets a caller write it in its own transaction.
  async record(
    changes: AccountChangeInput[],
    tx: Prisma.TransactionClient | PrismaService = this.prisma
  ): Promise<void> {
    if (changes.length === 0) return
    await tx.courierAccountChange.createMany({
      data: changes.map((change) => ({
        courierId: change.courierId,
        actorUserId: change.actorUserId,
        actorIsRider: change.actorIsRider,
        kind: change.kind,
        field: change.field ?? null,
        // Review fix: the columns hold 300 characters; a longer value was a 500.
        oldValue: cut(change.oldValue),
        newValue: cut(change.newValue),
        reason: cut(change.reason),
      })),
    })
  }

  // AC-6, AC-7: this rider's account changes, newest first. Admins also get the acting admin's email.
  async listFor(courierId: string): Promise<AccountChangeWithActor[]> {
    const rows = await this.prisma.courierAccountChange.findMany({
      where: { courierId },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    })
    const adminIds = [...new Set(rows.map((row) => row.actorUserId).filter((id): id is string => id !== null))]
    const admins = adminIds.length
      ? await this.prisma.user.findMany({
          where: { id: { in: adminIds } },
          select: { id: true, email: true, displayName: true },
        })
      : []
    const adminOf = new Map(admins.map((admin) => [admin.id, admin]))
    return rows.map((row) => {
      const admin = row.actorUserId ? adminOf.get(row.actorUserId) : undefined
      return { ...row, actorEmail: admin?.email ?? null, actorName: displayNameOf(admin) }
    })
  }
}

// Spec 0078 (AC-11): what the co-op needed only while the rider worked goes at once, in the caller's own transaction: the
// push tokens, the signed in phones (spec 0117), the app preferences, the live position, and the emergency contacts their past changes still hold. The
// change rows stay, with who and when. The emergency contact itself goes in the caller's write (NO_EMERGENCY_CONTACT).
export async function eraseWhatOnlyAMemberNeeds(tx: Prisma.TransactionClient, courierId: string): Promise<void> {
  await tx.courierDevice.deleteMany({ where: { courierId } })
  await tx.courierLogin.deleteMany({ where: { courierId } })
  await tx.courierSetting.deleteMany({ where: { courierId } })
  await tx.$executeRaw`
    UPDATE "Courier" SET "currentLocation" = NULL, "currentLocationAt" = NULL WHERE "id" = ${courierId}
  `
  await tx.courierAccountChange.updateMany({
    where: { courierId, field: { in: EMERGENCY_CONTACT_FIELDS } },
    data: { oldValue: null, newValue: null },
  })
}

// At most the 300 characters the record's columns hold.
function cut(value: string | null | undefined): string | null {
  if (value === undefined || value === null) return null
  return value.length > 300 ? value.slice(0, 300) : value
}

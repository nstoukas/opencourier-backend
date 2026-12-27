import { Injectable } from '@nestjs/common'
import { EnumDataRequestStatus, Prisma } from '@prisma/types'
import { PrismaService } from '../../services/prisma/prisma.service'
import { EntityRepository } from '../EntityRepository'

// Spec 0078 (AC-8, AC-9): records about riders' work that are only kept for a number of years. Each `delete…` handles one
// batch and answers how many rows went. Deliveries, pay rows and bills are not here: they are never deleted.
@Injectable()
export class OldRecordsErasureRepository extends EntityRepository {
  constructor(prisma: PrismaService) {
    super(prisma)
  }

  // AC-8: the other riders an offer compared. The rest of the reason (the rider's own figures, the weights) stays.
  // `Prisma.DbNull` is a real empty value in a Json column.
  async clearComparedRiders(cutoff: Date, take: number): Promise<number> {
    const rows = await this.prisma.offerReason.findMany({
      where: comparisonDue(cutoff),
      take,
      select: { id: true },
    })
    if (rows.length === 0) return 0
    const result = await this.prisma.offerReason.updateMany({
      where: { id: { in: rows.map((row) => row.id) } },
      data: { candidates: Prisma.DbNull },
    })
    return result.count
  }

  // AC-9: status changes before the cutoff, except each rider's newest one. That one says what the rider was at the
  // cutoff, so the hours worked after it still add up, and a rider who changed nothing since keeps their status.
  async deleteStatusChanges(cutoff: Date, take: number): Promise<number> {
    return this.prisma.$executeRaw`
      DELETE FROM "CourierStatusChange" WHERE "id" IN (
        SELECT "old"."id" FROM "CourierStatusChange" AS "old" WHERE ${supersededBefore(cutoff)} LIMIT ${take}
      )
    `
  }

  async deleteOfferReasons(cutoff: Date, take: number): Promise<number> {
    const rows = await this.prisma.offerReason.findMany({
      where: { createdAt: { lt: cutoff } },
      take,
      select: { id: true },
    })
    if (rows.length === 0) return 0
    return (await this.prisma.offerReason.deleteMany({ where: { id: { in: rows.map((row) => row.id) } } })).count
  }

  async deleteAccountChanges(cutoff: Date, take: number): Promise<number> {
    const rows = await this.prisma.courierAccountChange.findMany({
      where: { createdAt: { lt: cutoff } },
      take,
      select: { id: true },
    })
    if (rows.length === 0) return 0
    return (await this.prisma.courierAccountChange.deleteMany({ where: { id: { in: rows.map((row) => row.id) } } }))
      .count
  }

  async deleteStatementDownloads(cutoff: Date, take: number): Promise<number> {
    const rows = await this.prisma.statementDownload.findMany({
      where: { createdAt: { lt: cutoff } },
      take,
      select: { id: true },
    })
    if (rows.length === 0) return 0
    return (await this.prisma.statementDownload.deleteMany({ where: { id: { in: rows.map((row) => row.id) } } })).count
  }

  // A booking counts from the end of its shift. Its events go first: they point at it, and the database refuses to
  // delete a booking that still has any. Answers how many bookings went.
  async deleteShiftBookings(cutoff: Date, take: number): Promise<number> {
    return this.prisma.$transaction(async (tx) => {
      const rows = await tx.shiftBooking.findMany({ where: { endsAt: { lt: cutoff } }, take, select: { id: true } })
      if (rows.length === 0) return 0
      const ids = rows.map((row) => row.id)
      await tx.shiftBookingEvent.deleteMany({ where: { shiftBookingId: { in: ids } } })
      return (await tx.shiftBooking.deleteMany({ where: { id: { in: ids } } })).count
    })
  }

  // Spec 0117 (AC-14): phones whose login ended. The end is asked for again in the delete, though no renewal can move it
  // once it is past.
  async deleteEndedLogins(now: Date, take: number): Promise<number> {
    const ended = { expiresAt: { lte: now } }
    const rows = await this.prisma.courierLogin.findMany({ where: ended, take, select: { id: true } })
    if (rows.length === 0) return 0
    return (await this.prisma.courierLogin.deleteMany({ where: { id: { in: rows.map((row) => row.id) }, ...ended } }))
      .count
  }

  // A closed request goes with its actions and its list of erased records (the database deletes those with it).
  async deleteDataRequests(cutoff: Date): Promise<number> {
    return (await this.prisma.dataRequest.deleteMany({ where: dataRequestDue(cutoff) })).count
  }

  // ---- The dry run ----

  async countComparisonsDue(cutoff: Date): Promise<number> {
    return this.prisma.offerReason.count({ where: comparisonDue(cutoff) })
  }

  async countOldRecords(cutoff: Date, now: Date): Promise<Record<string, number>> {
    const [changes] = await this.prisma.$queryRaw<{ count: number }[]>`
      SELECT COUNT(*)::int AS "count" FROM "CourierStatusChange" AS "old" WHERE ${supersededBefore(cutoff)}
    `
    const before = { createdAt: { lt: cutoff } }
    return {
      'status changes': changes?.count ?? 0,
      'offer reasons': await this.prisma.offerReason.count({ where: before }),
      'account changes': await this.prisma.courierAccountChange.count({ where: before }),
      'statement downloads': await this.prisma.statementDownload.count({ where: before }),
      'shift bookings': await this.prisma.shiftBooking.count({ where: { endsAt: { lt: cutoff } } }),
      'data requests': await this.prisma.dataRequest.count({ where: dataRequestDue(cutoff) }),
      'ended sign ins': await this.prisma.courierLogin.count({ where: { expiresAt: { lte: now } } }),
    }
  }
}

function comparisonDue(cutoff: Date): Prisma.OfferReasonWhereInput {
  return { createdAt: { lt: cutoff }, candidates: { not: Prisma.DbNull } }
}

// "old" has a newer change of the same rider that is also before the cutoff. Two changes in the same instant are told
// apart by id, the order time worked reads them in (time-worked.repository.ts).
function supersededBefore(cutoff: Date): Prisma.Sql {
  return Prisma.sql`"old"."createdAt" < ${cutoff} AND EXISTS (
    SELECT 1 FROM "CourierStatusChange" AS "newer"
    WHERE "newer"."courierId" = "old"."courierId" AND "newer"."createdAt" < ${cutoff}
      AND ("newer"."createdAt", "newer"."id") > ("old"."createdAt", "old"."id")
  )`
}

// A closed request with a record not erased yet stays longer, because something still waits on it: for a restaurant, its
// name (the request is what says the restaurant asked, AC-19).
function dataRequestDue(cutoff: Date): Prisma.DataRequestWhereInput {
  return {
    status: EnumDataRequestStatus.CLOSED,
    closedAt: { lt: cutoff },
    erasedRecords: { none: { erasedAt: null } },
  }
}

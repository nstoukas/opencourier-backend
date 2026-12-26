import { Injectable } from '@nestjs/common'
import { ADMIN_LABEL_SELECT, AdminLabelSource, adminLabel } from 'src/domains/user/admin-label'
import {
  EnumCourierCompensationReason,
  EnumCourierStatus,
  EnumDeliveryEventType,
  EnumDeliveryStatus,
  EnumDistanceUnit,
  EnumEventActor,
  Prisma,
} from '@prisma/types'
import { convertToKM } from 'src/shared-types/distance-unit'
import { weatherCentsOf } from 'src/domains/delivery-quote/rider-pay'
import { DELIVERY_ONGOING_STATUSES } from 'src/shared-types/stateMachine'
import { CompensationRow, JobDeliveryRow, JobEventRow, StatusChangeRow } from 'src/domains/time-worked/worked-shifts'
import { PrismaService } from '../../services/prisma/prisma.service'
import { EntityRepository } from '../EntityRepository'

// Everything time worked reads (spec 0040), for one rider or, with no rider id, for every rider (the
// co-op totals only, which never return a rider id). Read only: nothing here writes.
export interface TimeWorkedRecords {
  statusChanges: Array<StatusChangeRow & { courierId: string }>
  // Each rider's status at the window's start (the last change before it); a rider not listed was Offline.
  statusBefore: Map<string, EnumCourierStatus>
  // Which deliveries each rider accepted inside the window, or still holds.
  acceptedDeliveries: Map<string, Set<string>>
  events: JobEventRow[]
  deliveries: JobDeliveryRow[]
  compensations: Array<CompensationRow & { courierId: string }>
  // `<courierId>:<deliveryId>` for every delivery a rider ever accepted with a recorded rider.
  everAccepted: Set<string>
}

// Spec 0042: one event of a delivery for the rider's timeline; it also pairs the rider's holds, so it
// carries what pairJobs reads. `message` is never read (AC-11).
export interface TimelineEventRow extends JobEventRow {
  actor: EnumEventActor
}

// Spec 0042 (AC-10): what a job's pay breakdown reads from its delivery and quote.
export interface DeliveryPayRow {
  id: string
  // Read only to tell whether the rider still holds it (pairJobs); never sent.
  status: EnumDeliveryStatus
  courierId: string | null
  totalCompensation: number | null
  tips: number
  pickupName: string
  // Row 330: read only for pairJobs, as status is; never sent.
  cancelledAt: Date | null
  cancelledFromStatus: EnumDeliveryStatus | null
  baseFee: number
  distanceFee: number
  // Spec 0112: the harsh weather supplement in the delivery's pay, and how much of its cancellation pay is supplement.
  weatherPercent: number
  weatherFee: number
  cancellationWeatherCents: number
  // Row 419: the "courier paid for cancellation" events, which say whether that pay left the supplement out.
  cancellationPaidRecords: { messageParams: unknown }[]
  paidKm: number
  // Spec 0072: the drop off location's stored neighbourhood as it is (raw `Location.area`), or null. The service that
  // answers the reader applies the town and the language (dropoffAreaFor); no address line is ever read here.
  dropoffArea: string | null
  // Spec 0078 (AC-5): when the customer's details were erased; null while they are held.
  customerErasedAt: Date | null
}

function paidKmOf(quote: { distance: number; distanceUnit: EnumDistanceUnit }): number {
  return convertToKM(quote.distance, quote.distanceUnit)
}

@Injectable()
export class TimeWorkedRepository extends EntityRepository {
  constructor(prisma: PrismaService) {
    super(prisma)
  }

  // The oldest status change still held (AC-11). Null when there is none. Since spec 0078 each rider's newest change
  // before the kept period stays, however old, so ask TimeWorkedService.recordedFrom for "recorded from".
  async findRecordedFrom(): Promise<Date | null> {
    const result = await this.prisma.courierStatusChange.aggregate({ _min: { createdAt: true } })
    return result._min.createdAt
  }

  // `courierId` undefined means every rider. `withAdminLabels` adds the admin's email, else username, on
  // admin caused changes (AC-15); the rider's own view never asks for it.
  async findRecords(args: {
    courierId?: string
    windowStart: Date
    windowEnd: Date
    rangeStart: Date
    rangeEnd: Date
    withAdminLabels: boolean
    // Spec 0042: each delivery's paid km and drop off area. Left out of the co-op totals.
    withJobDetails?: boolean
    // Spec 0112 (AC-22): how much of each pay is harsh weather supplement. Only the matcher's figures ask.
    withWeather?: boolean
  }): Promise<TimeWorkedRecords> {
    const { courierId, windowStart, windowEnd, rangeStart, rangeEnd } = args

    const changes = await this.prisma.courierStatusChange.findMany({
      where: { ...(courierId ? { courierId } : {}), createdAt: { gte: windowStart, lte: windowEnd } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      include: args.withAdminLabels
        ? { adminUser: { select: ADMIN_LABEL_SELECT } }
        : undefined,
    })
    const statusChanges = changes.map((c) => {
      // `include` widens the row type only when it is set, so the admin is read through a narrow cast.
      const admin = (
        c as { adminUser?: AdminLabelSource | null }
      ).adminUser
      return {
        id: c.id,
        courierId: c.courierId,
        createdAt: c.createdAt,
        fromStatus: c.fromStatus,
        toStatus: c.toStatus,
        cause: c.cause,
        adminUserId: c.adminUserId,
        // Row 268: the one admin label rule, "Name (login)" when a name is set, else the login alone.
        ...(args.withAdminLabels ? { adminLabel: c.adminUserId && admin ? adminLabel(admin) : null } : {}),
      }
    })

    // The newest change before the window, per rider: DISTINCT ON keeps the first row of each rider in
    // the ORDER BY, done in the database (Prisma 5.3's `distinct` would read every row into Node).
    const before = await this.prisma.$queryRaw<Array<{ courierId: string; toStatus: EnumCourierStatus }>>`
      SELECT DISTINCT ON ("courierId") "courierId", "toStatus"::text AS "toStatus"
      FROM "CourierStatusChange"
      WHERE "createdAt" < ${windowStart}
        ${courierId ? Prisma.sql`AND "courierId" = ${courierId}` : Prisma.empty}
      ORDER BY "courierId", "createdAt" DESC, "id" DESC
    `
    const statusBefore = new Map(before.map((row) => [row.courierId, row.toStatus]))

    // This rider's accepts inside the window, plus any delivery still ongoing (a job accepted earlier and
    // still held keeps the shift going).
    const accepts = await this.prisma.deliveryEvent.findMany({
      where: {
        type: EnumDeliveryEventType.ACCEPTED,
        transitionSuccessful: true,
        courierId: courierId ?? { not: null },
        OR: [
          { occurredAt: { gte: windowStart, lte: windowEnd } },
          { delivery: { status: { in: DELIVERY_ONGOING_STATUSES } } },
        ],
      },
      select: { courierId: true, deliveryId: true },
    })
    const acceptedDeliveries = new Map<string, Set<string>>()
    for (const a of accepts) {
      if (!a.courierId) continue
      const set = acceptedDeliveries.get(a.courierId) ?? new Set<string>()
      set.add(a.deliveryId)
      acceptedDeliveries.set(a.courierId, set)
    }
    const deliveryIds = [...new Set(accepts.map((a) => a.deliveryId))]

    const events =
      deliveryIds.length === 0
        ? []
        : await this.prisma.deliveryEvent.findMany({
            where: { deliveryId: { in: deliveryIds }, transitionSuccessful: true },
            select: {
              id: true,
              deliveryId: true,
              type: true,
              oldStatus: true,
              courierId: true,
              occurredAt: true,
              createdAt: true,
            },
          })

    const deliveryRows =
      deliveryIds.length === 0
        ? []
        : await this.prisma.delivery.findMany({
            where: { id: { in: deliveryIds } },
            select: {
              id: true,
              status: true,
              courierId: true,
              totalCompensation: true,
              tips: true,
              pickupBusinessName: true,
              cancelledAt: true,
              cancelledFromStatus: true,
              // `delivery` is the quote's relation name on Delivery (the schema's naming).
              ...(args.withWeather ? { delivery: { select: { weatherFee: true } } } : {}),
              ...(args.withJobDetails
                ? {
                    delivery: { select: { distance: true, distanceUnit: true, weatherFee: true } },
                    // Spec 0072: the neighbourhood only; the street, house number and city are never selected.
                    dropoffLocation: { select: { area: true } },
                    customerErasedAt: true,
                  }
                : {}),
            },
          })
    const deliveries = deliveryRows.map((d) => {
      // The nested selects widen the row type only when set, so they are read through a narrow cast.
      const extra = d as {
        delivery?: { distance: number; distanceUnit: EnumDistanceUnit; weatherFee: number }
        dropoffLocation?: { area: string | null } | null
        customerErasedAt?: Date | null
      }
      return {
        id: d.id,
        status: d.status,
        courierId: d.courierId,
        totalCompensation: d.totalCompensation,
        tips: d.tips,
        pickupName: d.pickupBusinessName,
        cancelledAt: d.cancelledAt,
        cancelledFromStatus: d.cancelledFromStatus,
        ...(args.withWeather ? { weatherFee: extra.delivery?.weatherFee ?? 0 } : {}),
        ...(args.withJobDetails
          ? {
              paidKm: extra.delivery ? paidKmOf(extra.delivery) : null,
              dropoffArea: extra.dropoffLocation?.area ?? null,
              customerErasedAt: extra.customerErasedAt ?? null,
            }
          : {}),
      }
    })

    // Every compensation for a delivery whose job is in the window, whatever its date (AC-6), and every
    // compensation written in the range (the unlinked ones, AC-7).
    const compensationRows = await this.prisma.courierCompensation.findMany({
      where: {
        ...(courierId ? { courierId } : {}),
        OR: [{ deliveryId: { in: deliveryIds } }, { createdAt: { gte: rangeStart, lt: rangeEnd } }],
      },
      select: {
        id: true,
        courierId: true,
        deliveryId: true,
        amount: true,
        currencyCode: true,
        reason: true,
        waitMinutes: true,
        createdAt: true,
        // Spec 0068: a settled payout counts 0 (countedCents).
        settledAt: true,
      },
    })

    const cancelledPaid = args.withWeather
      ? await this.findCancellationWeatherCents(
          compensationRows
            .filter((c) => c.reason === EnumCourierCompensationReason.CANCELLATION)
            .map((c) => c.deliveryId)
        )
      : null
    const compensations = compensationRows.map((c) =>
      cancelledPaid && c.reason === EnumCourierCompensationReason.CANCELLATION
        ? { ...c, weatherCents: cancelledPaid.get(c.deliveryId) ?? 0 }
        : c
    )

    const compensationDeliveryIds = [...new Set(compensations.map((c) => c.deliveryId))]
    const everAcceptedRows =
      compensationDeliveryIds.length === 0
        ? []
        : await this.prisma.deliveryEvent.findMany({
            where: {
              type: EnumDeliveryEventType.ACCEPTED,
              transitionSuccessful: true,
              courierId: courierId ?? { not: null },
              deliveryId: { in: compensationDeliveryIds },
            },
            select: { courierId: true, deliveryId: true },
          })
    const everAccepted = new Set(everAcceptedRows.map((row) => `${row.courierId}:${row.deliveryId}`))

    return { statusChanges, statusBefore, acceptedDeliveries, events, deliveries, compensations, everAccepted }
  }

  // Spec 0112: how much of each cancelled delivery's pay is harsh weather supplement, by delivery id, from the value its
  // pay record keeps beside its sentence. A delivery with none is left out. One such payment exists per delivery.
  private async findCancellationWeatherCents(deliveryIds: string[]): Promise<Map<string, number>> {
    if (deliveryIds.length === 0) return new Map()
    const events = await this.prisma.deliveryEvent.findMany({
      where: { deliveryId: { in: deliveryIds }, type: EnumDeliveryEventType.COURIER_PAID_FOR_CANCELLATION },
      select: { deliveryId: true, messageParams: true },
    })
    const cents = new Map<string, number>()
    for (const event of events) {
      const weatherCents = weatherCentsOf(event)
      if (weatherCents > 0) cents.set(event.deliveryId, weatherCents)
    }
    return cents
  }

  // Spec 0042 (AC-17): when this rider accepted this delivery, oldest first (empty: never held it).
  async findAcceptTimes(courierId: string, deliveryId: string): Promise<Date[]> {
    const rows = await this.prisma.deliveryEvent.findMany({
      where: { deliveryId, courierId, type: EnumDeliveryEventType.ACCEPTED, transitionSuccessful: true },
      orderBy: [{ occurredAt: 'asc' }, { id: 'asc' }],
      select: { occurredAt: true },
    })
    return rows.map((row) => row.occurredAt)
  }

  // Spec 0042 (AC-10): the delivery's pay parts and where it went, without any address line.
  async findDeliveryPay(deliveryId: string): Promise<DeliveryPayRow | null> {
    const row = await this.prisma.delivery.findUnique({
      where: { id: deliveryId },
      select: {
        id: true,
        status: true,
        courierId: true,
        totalCompensation: true,
        tips: true,
        pickupBusinessName: true,
        cancelledAt: true,
        cancelledFromStatus: true,
        delivery: {
          select: {
            baseFee: true,
            distanceFee: true,
            weatherPercent: true,
            weatherFee: true,
            distance: true,
            distanceUnit: true,
          },
        },
        dropoffLocation: { select: { area: true } },
        customerErasedAt: true,
        deliveryEvent: {
          where: { type: EnumDeliveryEventType.COURIER_PAID_FOR_CANCELLATION },
          select: { messageParams: true },
        },
      },
    })
    if (!row) return null
    return {
      id: row.id,
      status: row.status,
      courierId: row.courierId,
      totalCompensation: row.totalCompensation,
      tips: row.tips,
      pickupName: row.pickupBusinessName,
      cancelledAt: row.cancelledAt,
      cancelledFromStatus: row.cancelledFromStatus,
      baseFee: row.delivery.baseFee,
      distanceFee: row.delivery.distanceFee,
      weatherPercent: row.delivery.weatherPercent,
      weatherFee: row.delivery.weatherFee,
      cancellationWeatherCents: Math.max(0, ...row.deliveryEvent.map(weatherCentsOf)),
      cancellationPaidRecords: row.deliveryEvent,
      paidKm: paidKmOf(row.delivery),
      dropoffArea: row.dropoffLocation?.area ?? null,
      customerErasedAt: row.customerErasedAt,
    }
  }

  // Spec 0042 (AC-11): every successful event on the delivery, for the timeline filter. No message.
  async findTimelineEvents(deliveryId: string): Promise<TimelineEventRow[]> {
    return this.prisma.deliveryEvent.findMany({
      where: { deliveryId, transitionSuccessful: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: {
        id: true,
        deliveryId: true,
        type: true,
        oldStatus: true,
        actor: true,
        courierId: true,
        occurredAt: true,
        createdAt: true,
      },
    })
  }
}

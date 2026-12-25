import { Injectable } from '@nestjs/common'
import {
  EnumCancelledBy,
  EnumCourierCompensationReason,
  EnumDeliveryEventType,
  EnumDeliveryStatus,
  EnumFoodOutcome,
  EnumPartnerChargeReason,
  EnumRemovalRequestStatus,
  Prisma,
} from '@prisma/types'
import { DELIVERY_ONGOING_STATUSES } from 'src/shared-types/index'
import { PrismaService } from '../../services/prisma/prisma.service'
import { EntityRepository } from '../EntityRepository'

const TAKEN_AWAY_REASONS: EnumCourierCompensationReason[] = [
  EnumCourierCompensationReason.DISPATCH_STOP,
  EnumCourierCompensationReason.REASSIGNMENT,
]

// Spec 0109: the reads behind OwedMoneyService, one per kind of money, each over the time it was earned (`from` to `to`,
// both included), oldest first and with no row limit. They answer what is there; the service decides what is owed. The
// only customer detail read is the name the dispatch board shows on its other rows.
@Injectable()
export class OwedMoneyRepository extends EntityRepository {
  constructor(prisma: PrismaService) {
    super(prisma)
  }

  // Cancelled from an ongoing status, with an award, its event or a restaurant's charge missing.
  async findCancellations(from: Date, to: Date) {
    const award = { reason: EnumCourierCompensationReason.CANCELLATION }
    const paidEvent = { type: EnumDeliveryEventType.COURIER_PAID_FOR_CANCELLATION }
    const charge = { reason: EnumPartnerChargeReason.CANCELLATION }
    return this.prisma.delivery.findMany({
      where: {
        cancelledAt: { gte: from, lte: to },
        cancelledFromStatus: { in: DELIVERY_ONGOING_STATUSES },
        OR: [
          { courierId: { not: null }, courierCompensations: { none: award } },
          { courierId: { not: null }, deliveryEvent: { none: paidEvent } },
          { cancelledBy: EnumCancelledBy.RESTAURANT, partnerId: { not: null }, partnerCharges: { none: charge } },
        ],
      },
      select: {
        id: true,
        courierId: true,
        partnerId: true,
        cancelledBy: true,
        cancelledAt: true,
        courierCompensations: { where: award, select: { id: true } },
        deliveryEvent: { where: paidEvent, select: { id: true }, take: 1 },
        partnerCharges: { where: charge, select: { id: true } },
        // A removal approved after pickup for an unpaid reason: that rider gets no cancellation pay (spec 0035, AC-14).
        removalRequests: {
          where: { status: EnumRemovalRequestStatus.APPROVED, afterPickup: true, paidToRider: false },
          select: { courierId: true },
        },
      },
      orderBy: [{ cancelledAt: 'asc' }, { id: 'asc' }],
    })
  }

  // Waits still marked as owed, with every wait already paid on the order.
  async findWaits(from: Date, to: Date) {
    return this.prisma.delivery.findMany({
      where: { waitPayOwedAt: { gte: from, lte: to } },
      select: {
        id: true,
        waitPayOwedAt: true,
        courierCompensations: { where: { waitOf: { not: null } }, select: { createdAt: true } },
      },
      orderBy: [{ waitPayOwedAt: 'asc' }, { id: 'asc' }],
    })
  }

  // Split requests whose wait is still marked as owed. The money was earned at the answer; a row without one falls back to
  // its mark, as settleSplitWait does.
  async findSplitWaits(from: Date, to: Date) {
    return this.prisma.splitRequest.findMany({
      where: {
        OR: [
          { waitOwedAt: { not: null }, answeredAt: { gte: from, lte: to } },
          { waitOwedAt: { gte: from, lte: to }, answeredAt: null },
        ],
      },
      select: {
        id: true,
        deliveryId: true,
        courierId: true,
        answeredAt: true,
        waitOwedAt: true,
        answeredByUserId: true,
      },
      orderBy: [{ answeredAt: 'asc' }, { id: 'asc' }],
    })
  }

  // Approved removals not settled yet.
  async findRemovals(from: Date, to: Date) {
    return this.prisma.deliveryRemovalRequest.findMany({
      where: { status: EnumRemovalRequestStatus.APPROVED, settledAt: null, decidedAt: { gte: from, lte: to } },
      select: {
        id: true,
        deliveryId: true,
        courierId: true,
        decidedAt: true,
        decidedByUserId: true,
        afterPickup: true,
        paidToRider: true,
      },
      orderBy: [{ decidedAt: 'asc' }, { id: 'asc' }],
    })
  }

  // Which of these split requests, or removal requests, already have the rider's pay written.
  async findPaidRequestIds(key: 'splitWaitOf' | 'removalOf', requestIds: string[]): Promise<Set<string>> {
    if (requestIds.length === 0) return new Set()
    const rows = await this.prisma.courierCompensation.findMany({
      // `[key]` in square brackets uses the text in `key` as the field's name.
      where: { [key]: { in: requestIds } },
      select: { splitWaitOf: true, removalOf: true },
    })
    // `?? []` leaves out a row with no value there: flatMap adds nothing for an empty list.
    return new Set(rows.flatMap((row) => row[key] ?? []))
  }

  // Food brought back, with the trip's pay or its event missing. A trip worth 0 is here too: only the percent of its
  // own time can tell.
  async findReturnTrips(from: Date, to: Date) {
    const award = { reason: EnumCourierCompensationReason.RETURN_TRIP }
    return this.prisma.delivery.findMany({
      where: {
        foodOutcome: EnumFoodOutcome.RETURNED,
        foodOutcomeAt: { gte: from, lte: to },
        courierId: { not: null },
        OR: [
          { courierCompensations: { none: award } },
          { deliveryEvent: { none: { type: EnumDeliveryEventType.COURIER_PAID_FOR_RETURN_TRIP } } },
        ],
      },
      select: {
        id: true,
        courierId: true,
        foodOutcomeAt: true,
        // The schema calls the quote's side of this relation `delivery`.
        delivery: { select: { distanceFee: true } },
        courierCompensations: { where: award, select: { id: true } },
      },
      orderBy: [{ foodOutcomeAt: 'asc' }, { id: 'asc' }],
    })
  }

  // Orders dropped off by a rider who still holds an unsettled payout for losing them earlier (spec 0068), the same
  // conditions as the minute sweep's read. One row per payout.
  async findTakenAwayPayouts(from: Date, to: Date) {
    const rows = await this.prisma.courierCompensation.findMany({
      where: {
        settledAt: null,
        reason: { in: TAKEN_AWAY_REASONS },
        delivery: {
          status: EnumDeliveryStatus.DROPPED_OFF,
          dropoffReadyAt: { gte: from, lte: to },
          deliveryEvent: { some: { type: EnumDeliveryEventType.DROPPED_OFF, transitionSuccessful: true } },
        },
      },
      select: {
        id: true,
        reason: true,
        deliveryId: true,
        courierId: true,
        delivery: { select: { courierId: true, dropoffReadyAt: true } },
      },
      orderBy: [{ delivery: { dropoffReadyAt: 'asc' } }, { id: 'asc' }],
    })
    // Only the rider who delivered it: another rider's payout on the same order is never settled.
    return rows.filter((row) => row.delivery.courierId === row.courierId)
  }

  // What the dispatch board shows of these orders, the fields its other rows show.
  async findOrdersForBoard(deliveryIds: string[]) {
    if (deliveryIds.length === 0) return []
    return this.prisma.delivery.findMany({ where: { id: { in: deliveryIds } }, select: BOARD_ORDER_SELECT })
  }

  async findRiderNames(courierIds: string[]): Promise<Map<string, string>> {
    if (courierIds.length === 0) return new Map()
    const rows = await this.prisma.courier.findMany({
      where: { id: { in: courierIds } },
      select: { id: true, firstName: true, lastName: true },
    })
    return new Map(rows.map((row) => [row.id, `${row.firstName} ${row.lastName}`.trim()]))
  }
}

const BOARD_ORDER_SELECT = {
  id: true,
  status: true,
  courierId: true,
  orderReference: true,
  pickupBusinessName: true,
  dropoffName: true,
  dropoffBusinessName: true,
} satisfies Prisma.DeliverySelect

export type OwedMoneyOrder = Prisma.DeliveryGetPayload<{ select: typeof BOARD_ORDER_SELECT }>

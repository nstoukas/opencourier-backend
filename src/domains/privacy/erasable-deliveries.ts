import {
  EnumComplaintStatus,
  EnumDeliveryEventType,
  EnumRemovalRequestStatus,
  EnumReviewRequestStatus,
  EnumSplitRequestStatus,
  Prisma,
} from '@prisma/types'
import { INSTANCE_TIMEZONE } from 'src/constants'
import { dayjs } from 'src/core/utils/time'
import { PARTNER_ENDED_STATUSES } from 'src/domains/delivery/ready-signals'

// Spec 0078: which deliveries the customer eraser may touch. Written as Prisma conditions, so the nightly list, the
// check made again under the lock, the dry run and the admin page's count all ask the same question.

// The events that ended a delivery: the ones that moved it into an ended status. The type is asked too (row 328): what is
// recorded on a delivery later (a return trip's pay, dispatch's food answer, a product report) also carries its ended
// status, and must not start the period again.
export const ENDING_EVENTS: Prisma.DeliveryEventWhereInput = {
  type: { in: [EnumDeliveryEventType.DROPPED_OFF, EnumDeliveryEventType.CANCELED, EnumDeliveryEventType.FAILED] },
  newStatus: { in: PARTNER_ENDED_STATUSES },
  transitionSuccessful: true,
}

// An open case (spec 0078): someone still has to answer it, and may need to know who the customer was.
const OPEN_CASE: Prisma.DeliveryWhereInput = {
  OR: [
    { complaints: { some: { status: { in: [EnumComplaintStatus.OPEN, EnumComplaintStatus.AWAITING_REPLY] } } } },
    // `in` with one value is a plain filter: a guard test reads `status: EnumReviewRequestStatus.…` as a write.
    { reviewRequests: { some: { status: { in: [EnumReviewRequestStatus.OPEN] } } } },
    { removalRequests: { some: { status: EnumRemovalRequestStatus.OPEN } } },
    { splitRequests: { some: { status: EnumSplitRequestStatus.OPEN } } },
    { issues: { some: { handledAt: null } } },
    { productReports: { some: { resolvedAt: null } } },
    { sosIncidents: { some: { closedAt: null } } },
  ],
}

// An ended delivery that still holds its customer, with no open case: the eraser may erase it. How long ago it ended
// is asked separately, because a customer's own request does not wait for the period (AC-17).
export const ERASABLE_NOW: Prisma.DeliveryWhereInput = {
  customerErasedAt: null,
  status: { in: PARTNER_ENDED_STATUSES },
  NOT: OPEN_CASE,
}

// Erase again after a restore (AC-28): any delivery whose customer is still there, whatever the restored copy says
// about its status or cases. The list it reads names only deliveries that were really erased after the backup.
export const NOT_ERASED_YET: Prisma.DeliveryWhereInput = { customerErasedAt: null }

// The same deliveries held back by an open case (AC-3).
export const WAITING_ON_A_CASE: Prisma.DeliveryWhereInput = {
  customerErasedAt: null,
  status: { in: PARTNER_ENDED_STATUSES },
  AND: OPEN_CASE,
}

// Whether a delivery ended before `cutoff`. When it ended is its newest ending event, else `cancelledAt`, else
// `updatedAt` (rows so old they have neither).
export function endedBefore(cutoff: Date): Prisma.DeliveryWhereInput {
  return {
    // `none`: no ending event on or after the cutoff, so the newest one, if any, is before it.
    deliveryEvent: { none: { ...ENDING_EVENTS, occurredAt: { gte: cutoff } } },
    OR: [
      { deliveryEvent: { some: ENDING_EVENTS } },
      { cancelledAt: { lt: cutoff } },
      { cancelledAt: null, updatedAt: { lt: cutoff } },
    ],
  }
}

// The moment this many calendar months before `now` on Athens time, so a delivery that ended on 10 June at 20:00 is
// 6 months old on 10 December at 20:00, summer time or not. A month too short for the day ends on its last day.
export function athensMonthsBefore(now: Date, months: number): Date {
  const clock = dayjs(now).tz(INSTANCE_TIMEZONE).subtract(months, 'month').format('YYYY-MM-DD HH:mm:ss')
  // Read back as Athens time: dayjs keeps the first date's summer or winter offset through a subtraction.
  return dayjs.tz(clock, INSTANCE_TIMEZONE).toDate()
}

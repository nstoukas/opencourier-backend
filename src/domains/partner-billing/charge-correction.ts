import { EnumCancelledBy, EnumChargeWaivedCause, EnumDeliveryStatus, EnumPartnerChargeReason } from '@prisma/types'
import { DELIVERY_ONGOING_STATUSES } from 'src/shared-types/index'

// Spec 0110: the rules for correcting who cancelled an order, and for waiving (taking back) a restaurant's charge or
// putting it back. Plain functions with no database, so the page's preview, the write and the tests all ask the same
// question. Nothing here knows about the rider's pay, which none of it may touch.

const DAY_MS = 24 * 60 * 60 * 1000
// AC-3: how long after the cancel a correction may still charge the restaurant.
const CORRECTION_ADDS_CHARGE_DAYS = 30
// AC-3, AC-7: how long after it was waived a charge may count again.
const CHARGE_PUT_BACK_DAYS = 30

function isPast(start: Date, days: number, now: Date): boolean {
  return now.getTime() - start.getTime() > days * DAY_MS
}

// What a correction does to the restaurant's cancellation charge.
export const CHARGE_EFFECTS = ['NONE', 'ADDED', 'WAIVED', 'PUT_BACK'] as const
// `(typeof LIST)[number]` is the union of the list's words: 'NONE' | 'ADDED' | ...
export type ChargeEffect = (typeof CHARGE_EFFECTS)[number]

// Why an act is refused. Each is a key of `server.error` in src/localization/en.ts, where its sentence is.
export type CorrectionRefusal = 'CHARGE_ON_BILL' | 'CORRECTION_TOO_LATE'
export type PutBackRefusal = 'CHARGE_NOT_WAIVED' | 'CHARGE_PUT_BACK_TOO_LATE' | 'CHARGE_FOLLOWS_CANCELLATION'

// The fields of a delivery these rules read.
export interface CancelledOrder {
  cancelledBy: EnumCancelledBy | null
  cancelledFromStatus: EnumDeliveryStatus | null
  cancelledAt: Date | null
  partnerId: string | null
  totalCost: number | null
  currencyCode: string
  // Spec 0112: the harsh weather supplement inside `totalCost`; left out means none.
  weatherFee?: number
}

// The fields of its cancellation charge.
export interface CancellationCharge {
  id: string
  amount: number // cents
  currencyCode: string
  billId: string | null
  invoicedAt: Date | null
  waivedAt: Date | null
  waivedCause: EnumChargeWaivedCause | null
}

export interface CorrectionPlan {
  chargeEffect: ChargeEffect
  // Null when the effect is NONE.
  amount: number | null
  currencyCode: string | null
  // The charge that is waived or counts again; null when there is none yet, or nothing happens to it.
  chargeId: string | null
  refusal: CorrectionRefusal | null
}

const NO_EFFECT: CorrectionPlan = {
  chargeEffect: 'NONE',
  amount: null,
  currencyCode: null,
  chargeId: null,
  refusal: null,
}

// AC-1: an order counts as cancelled by its status or by its time (it may have become FAILED since).
export function isCancelled(order: { status: EnumDeliveryStatus; cancelledAt: Date | null }): boolean {
  return order.status === EnumDeliveryStatus.CANCELED || order.cancelledAt !== null
}

// A charge on a bill, or on an invoice (nothing writes `invoicedAt` yet), is only reached by undoing that first.
export function isBilled(charge: { billId: string | null; invoicedAt: Date | null }): boolean {
  return charge.billId !== null || charge.invoicedAt !== null
}

// AC-2, AC-3: what correcting this order to `to` does to the restaurant's charge, and why it may be refused.
export function planCorrection(
  order: CancelledOrder,
  charge: CancellationCharge | null,
  to: EnumCancelledBy,
  now: Date
): CorrectionPlan {
  if (to !== EnumCancelledBy.RESTAURANT) {
    const chargeStands = order.cancelledBy === EnumCancelledBy.RESTAURANT && charge !== null && charge.waivedAt === null
    if (!chargeStands) return NO_EFFECT
    return { ...onCharge('WAIVED', charge), refusal: isBilled(charge) ? 'CHARGE_ON_BILL' : null }
  }

  // Before a rider accepted, or with no restaurant or no cancel time on record, a cancel never costs the restaurant.
  const { cancelledAt } = order
  const costsRestaurant =
    order.partnerId !== null &&
    order.cancelledFromStatus !== null &&
    DELIVERY_ONGOING_STATUSES.includes(order.cancelledFromStatus)
  if (!costsRestaurant || cancelledAt === null) return NO_EFFECT

  if (charge === null) {
    return {
      chargeEffect: 'ADDED',
      // Spec 0112: without the harsh weather supplement. With no charge until now, the rider was paid without it, and a
      // correction never touches a rider's pay, so the co-op would be keeping it.
      amount: Math.max(0, (order.totalCost ?? 0) - (order.weatherFee ?? 0)),
      currencyCode: order.currencyCode,
      chargeId: null,
      refusal: isPast(cancelledAt, CORRECTION_ADDS_CHARGE_DAYS, now) ? 'CORRECTION_TOO_LATE' : null,
    }
  }
  // A charge an admin waived for its own reason stays waived; only a correction's own waiver is undone.
  if (charge.waivedAt === null || charge.waivedCause !== EnumChargeWaivedCause.CORRECTION) return NO_EFFECT
  return {
    ...onCharge('PUT_BACK', charge),
    refusal: isPast(charge.waivedAt, CHARGE_PUT_BACK_DAYS, now) ? 'CORRECTION_TOO_LATE' : null,
  }
}

function onCharge(chargeEffect: ChargeEffect, charge: CancellationCharge) {
  return { chargeEffect, amount: charge.amount, currencyCode: charge.currencyCode, chargeId: charge.id }
}

// AC-7: why a charge can't be put back now, or null when it can.
export function putBackRefusal(
  charge: { reason: EnumPartnerChargeReason; waivedAt: Date | null },
  cancelledBy: EnumCancelledBy | null,
  now: Date
): PutBackRefusal | null {
  if (charge.waivedAt === null) return 'CHARGE_NOT_WAIVED'
  if (isPast(charge.waivedAt, CHARGE_PUT_BACK_DAYS, now)) return 'CHARGE_PUT_BACK_TOO_LATE'
  if (charge.reason === EnumPartnerChargeReason.CANCELLATION && cancelledBy !== EnumCancelledBy.RESTAURANT) {
    return 'CHARGE_FOLLOWS_CANCELLATION'
  }
  return null
}

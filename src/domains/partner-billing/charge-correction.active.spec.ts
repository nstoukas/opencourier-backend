import { EnumCancelledBy, EnumChargeWaivedCause, EnumDeliveryStatus, EnumPartnerChargeReason } from '@prisma/types'
import {
  CancellationCharge,
  CancelledOrder,
  isBilled,
  isCancelled,
  planCorrection,
  putBackRefusal,
} from './charge-correction'

// Spec 0110 (AC-1, AC-2, AC-3, AC-6, AC-7): the pure rules for correcting who cancelled an order,
// and for putting a waived charge back. Every test uses fixed UTC timestamps so results never
// depend on the machine's clock or timezone.

const NOW = new Date('2026-12-25T12:00:00.000Z')
const DAY_MS = 24 * 60 * 60 * 1000
const THIRTY_DAYS_MS = 30 * DAY_MS

const msBefore = (ms: number) => new Date(NOW.getTime() - ms)
const daysBefore = (days: number) => msBefore(days * DAY_MS)

function makeOrder(overrides: Partial<CancelledOrder> = {}): CancelledOrder {
  return {
    cancelledBy: EnumCancelledBy.RESTAURANT,
    cancelledFromStatus: EnumDeliveryStatus.PICKED_UP,
    cancelledAt: daysBefore(5),
    partnerId: 'partner-1',
    totalCost: 420,
    currencyCode: 'EUR',
    ...overrides,
  }
}

function makeCharge(overrides: Partial<CancellationCharge> = {}): CancellationCharge {
  return {
    id: 'charge-1',
    amount: 420,
    currencyCode: 'EUR',
    billId: null,
    invoicedAt: null,
    waivedAt: null,
    waivedCause: null,
    ...overrides,
  }
}

describe('charge-correction pure rules (Spec 0110, AC-1, AC-2, AC-3, AC-6, AC-7)', () => {
  describe('isCancelled (AC-1)', () => {
    it.each([
      ['status CANCELED with cancelledAt', EnumDeliveryStatus.CANCELED, daysBefore(1), true],
      ['old order: status CANCELED with no cancelledAt', EnumDeliveryStatus.CANCELED, null, true],
      ['status FAILED after cancel (cancelledAt set)', EnumDeliveryStatus.FAILED, daysBefore(1), true],
      ['status FAILED with no cancelledAt', EnumDeliveryStatus.FAILED, null, false],
      ['status DROPPED_OFF with no cancelledAt', EnumDeliveryStatus.DROPPED_OFF, null, false],
      ['status PICKED_UP with no cancelledAt', EnumDeliveryStatus.PICKED_UP, null, false],
    ])('%s -> %s', (_label, status, cancelledAt, expected) => {
      expect(isCancelled({ status, cancelledAt })).toBe(expected)
    })
  })

  describe('isBilled (AC-6)', () => {
    it('is false when neither billId nor invoicedAt is set', () => {
      expect(isBilled({ billId: null, invoicedAt: null })).toBe(false)
    })

    it('is true when billId is set', () => {
      expect(isBilled({ billId: 'bill-1', invoicedAt: null })).toBe(true)
    })

    it('is true when invoicedAt is set even without billId', () => {
      expect(isBilled({ billId: null, invoicedAt: daysBefore(2) })).toBe(true)
    })
  })

  describe('planCorrection — AC-2 table line by line', () => {
    // Line 1: away from RESTAURANT, counting charge not on a bill -> WAIVED
    it.each([EnumCancelledBy.CUSTOMER, EnumCancelledBy.COOP])(
      'away from RESTAURANT to %s with a counting unbilled charge -> WAIVED with charge amount and no refusal',
      (to) => {
        const order = makeOrder({ cancelledBy: EnumCancelledBy.RESTAURANT, totalCost: 999 })
        // Charge's own amount and currency win over delivery.totalCost.
        const charge = makeCharge({ id: 'ch-10', amount: 420, currencyCode: 'EUR' })

        expect(planCorrection(order, charge, to, NOW)).toEqual({
          chargeEffect: 'WAIVED',
          amount: 420,
          currencyCode: 'EUR',
          chargeId: 'ch-10',
          refusal: null,
        })
      }
    )

    // Line 2: away from RESTAURANT, charge on a bill (or invoiced) -> WAIVED with CHARGE_ON_BILL
    it.each([
      ['open bill (billId)', { billId: 'bill-9', invoicedAt: null }],
      ['invoiced (invoicedAt)', { billId: null, invoicedAt: daysBefore(1) }],
    ])('away from RESTAURANT when charge is on %s -> WAIVED with refusal CHARGE_ON_BILL', (_how, billedFields) => {
      const order = makeOrder({ cancelledBy: EnumCancelledBy.RESTAURANT })
      const charge = makeCharge({ id: 'ch-billed', amount: 510, currencyCode: 'EUR', ...billedFields })

      expect(planCorrection(order, charge, EnumCancelledBy.CUSTOMER, NOW)).toEqual({
        chargeEffect: 'WAIVED',
        amount: 510,
        currencyCode: 'EUR',
        chargeId: 'ch-billed',
        refusal: 'CHARGE_ON_BILL',
      })
    })

    // Line 3: away from RESTAURANT, none or already waived -> NONE
    it.each([
      ['no charge', null],
      [
        'already waived by ADMIN',
        makeCharge({ waivedAt: daysBefore(1), waivedCause: EnumChargeWaivedCause.ADMIN }),
      ],
      [
        'already waived by CORRECTION',
        makeCharge({ waivedAt: daysBefore(1), waivedCause: EnumChargeWaivedCause.CORRECTION }),
      ],
    ])('away from RESTAURANT with %s -> NONE with null amount, currency, chargeId and refusal', (_how, charge) => {
      const order = makeOrder({ cancelledBy: EnumCancelledBy.RESTAURANT })

      expect(planCorrection(order, charge, EnumCancelledBy.COOP, NOW)).toEqual({
        chargeEffect: 'NONE',
        amount: null,
        currencyCode: null,
        chargeId: null,
        refusal: null,
      })
    })

    // Line 4: to RESTAURANT, none -> ADDED for delivery.totalCost (0 when null)
    it.each([EnumCancelledBy.CUSTOMER, EnumCancelledBy.COOP, null])(
      'from %s to RESTAURANT with no charge -> ADDED for delivery.totalCost',
      (from) => {
        const order = makeOrder({ cancelledBy: from, totalCost: 650, currencyCode: 'EUR' })

        expect(planCorrection(order, null, EnumCancelledBy.RESTAURANT, NOW)).toEqual({
          chargeEffect: 'ADDED',
          amount: 650,
          currencyCode: 'EUR',
          chargeId: null,
          refusal: null,
        })
      }
    )

    it('to RESTAURANT with no charge and null totalCost -> ADDED with amount 0', () => {
      const order = makeOrder({ cancelledBy: EnumCancelledBy.COOP, totalCost: null, currencyCode: 'EUR' })

      expect(planCorrection(order, null, EnumCancelledBy.RESTAURANT, NOW)).toEqual({
        chargeEffect: 'ADDED',
        amount: 0,
        currencyCode: 'EUR',
        chargeId: null,
        refusal: null,
      })
    })

    // Line 5: to RESTAURANT, waived by CORRECTION -> PUT_BACK
    it('to RESTAURANT when charge was waived by CORRECTION -> PUT_BACK with charge amount', () => {
      const order = makeOrder({ cancelledBy: EnumCancelledBy.CUSTOMER, totalCost: 999 })
      const charge = makeCharge({
        id: 'ch-corr',
        amount: 380,
        currencyCode: 'EUR',
        waivedAt: daysBefore(2),
        waivedCause: EnumChargeWaivedCause.CORRECTION,
      })

      expect(planCorrection(order, charge, EnumCancelledBy.RESTAURANT, NOW)).toEqual({
        chargeEffect: 'PUT_BACK',
        amount: 380,
        currencyCode: 'EUR',
        chargeId: 'ch-corr',
        refusal: null,
      })
    })

    // Line 6: to RESTAURANT, waived by ADMIN -> stays waived (NONE)
    it("to RESTAURANT when charge was waived by an admin's own act (ADMIN) -> NONE", () => {
      const order = makeOrder({ cancelledBy: EnumCancelledBy.CUSTOMER })
      const charge = makeCharge({
        waivedAt: daysBefore(2),
        waivedCause: EnumChargeWaivedCause.ADMIN,
      })

      expect(planCorrection(order, charge, EnumCancelledBy.RESTAURANT, NOW)).toEqual({
        chargeEffect: 'NONE',
        amount: null,
        currencyCode: null,
        chargeId: null,
        refusal: null,
      })
    })

    // Line 7: between CUSTOMER and COOP (and from null to CUSTOMER/COOP), any charge state -> NONE
    it.each([
      [EnumCancelledBy.CUSTOMER, EnumCancelledBy.COOP, null],
      [EnumCancelledBy.COOP, EnumCancelledBy.CUSTOMER, null],
      [EnumCancelledBy.CUSTOMER, EnumCancelledBy.COOP, makeCharge()],
      [EnumCancelledBy.COOP, EnumCancelledBy.CUSTOMER, makeCharge({ billId: 'bill-1' })],
      [null, EnumCancelledBy.CUSTOMER, makeCharge()],
      [null, EnumCancelledBy.COOP, null],
    ])('from %s to %s with any charge -> NONE', (from, to, charge) => {
      const order = makeOrder({ cancelledBy: from })

      expect(planCorrection(order, charge, to, NOW)).toEqual({
        chargeEffect: 'NONE',
        amount: null,
        currencyCode: null,
        chargeId: null,
        refusal: null,
      })
    })

    // Footnote of AC-2: to RESTAURANT touches a charge ONLY after a rider accepted, with a restaurant, and cancelledAt set.
    describe('to RESTAURANT touches no charge when pre-acceptance, no restaurant, or missing cancel metadata', () => {
      it.each([EnumDeliveryStatus.CREATED, EnumDeliveryStatus.ASSIGNING_COURIER, null])('cancelled before a rider accepted (cancelledFromStatus=%s) -> NONE', (cancelledFromStatus) => {
        const order = makeOrder({ cancelledBy: EnumCancelledBy.CUSTOMER, cancelledFromStatus })
        expect(planCorrection(order, null, EnumCancelledBy.RESTAURANT, NOW)).toEqual({
          chargeEffect: 'NONE',
          amount: null,
          currencyCode: null,
          chargeId: null,
          refusal: null,
        })
      })

      it('order with no restaurant (partnerId null) -> NONE', () => {
        const order = makeOrder({ cancelledBy: EnumCancelledBy.COOP, partnerId: null })
        expect(planCorrection(order, null, EnumCancelledBy.RESTAURANT, NOW)).toEqual({
          chargeEffect: 'NONE',
          amount: null,
          currencyCode: null,
          chargeId: null,
          refusal: null,
        })
      })

      it('old order with status CANCELED and no cancelledAt -> NONE (even if a waived charge existed)', () => {
        const order = makeOrder({ cancelledBy: null, cancelledAt: null })
        expect(planCorrection(order, null, EnumCancelledBy.RESTAURANT, NOW)).toEqual({
          chargeEffect: 'NONE',
          amount: null,
          currencyCode: null,
          chargeId: null,
          refusal: null,
        })
        const waivedByCorr = makeCharge({ waivedAt: daysBefore(1), waivedCause: EnumChargeWaivedCause.CORRECTION })
        expect(planCorrection(order, waivedByCorr, EnumCancelledBy.RESTAURANT, NOW)).toEqual({
          chargeEffect: 'NONE',
          amount: null,
          currencyCode: null,
          chargeId: null,
          refusal: null,
        })
      })

      it.each([
        EnumDeliveryStatus.ACCEPTED,
        EnumDeliveryStatus.DISPATCHED,
        EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION,
        EnumDeliveryStatus.PICKED_UP,
        EnumDeliveryStatus.COURIER_ARRIVED_AT_DROPOFF_LOCATION,
      ])('cancelled from ongoing status %s -> ADDED', (cancelledFromStatus) => {
        const order = makeOrder({ cancelledBy: EnumCancelledBy.CUSTOMER, cancelledFromStatus })
        expect(planCorrection(order, null, EnumCancelledBy.RESTAURANT, NOW).chargeEffect).toBe('ADDED')
      })
    })
  })

  describe('30-day time limits (AC-3)', () => {
    it('ADDED: exactly 30 days after cancelledAt is allowed; one second more is refused CORRECTION_TOO_LATE', () => {
      const atBoundary = makeOrder({
        cancelledBy: EnumCancelledBy.COOP,
        cancelledAt: msBefore(THIRTY_DAYS_MS),
      })
      const oneSecondPast = makeOrder({
        cancelledBy: EnumCancelledBy.COOP,
        cancelledAt: msBefore(THIRTY_DAYS_MS + 1000),
      })

      const allowed = planCorrection(atBoundary, null, EnumCancelledBy.RESTAURANT, NOW)
      expect(allowed).toEqual({
        chargeEffect: 'ADDED',
        amount: 420,
        currencyCode: 'EUR',
        chargeId: null,
        refusal: null,
      })

      const refused = planCorrection(oneSecondPast, null, EnumCancelledBy.RESTAURANT, NOW)
      expect(refused).toEqual({
        chargeEffect: 'ADDED',
        amount: 420,
        currencyCode: 'EUR',
        chargeId: null,
        refusal: 'CORRECTION_TOO_LATE',
      })
    })

    it('PUT_BACK: exactly 30 days after waivedAt is allowed; one second more is refused CORRECTION_TOO_LATE', () => {
      const order = makeOrder({ cancelledBy: EnumCancelledBy.CUSTOMER, cancelledAt: daysBefore(50) })

      const atBoundary = makeCharge({
        id: 'ch-1',
        waivedAt: msBefore(THIRTY_DAYS_MS),
        waivedCause: EnumChargeWaivedCause.CORRECTION,
      })
      const oneSecondPast = makeCharge({
        id: 'ch-1',
        waivedAt: msBefore(THIRTY_DAYS_MS + 1000),
        waivedCause: EnumChargeWaivedCause.CORRECTION,
      })

      expect(planCorrection(order, atBoundary, EnumCancelledBy.RESTAURANT, NOW).refusal).toBeNull()
      expect(planCorrection(order, oneSecondPast, EnumCancelledBy.RESTAURANT, NOW)).toEqual({
        chargeEffect: 'PUT_BACK',
        amount: 420,
        currencyCode: 'EUR',
        chargeId: 'ch-1',
        refusal: 'CORRECTION_TOO_LATE',
      })
    })

    it('corrected away on day 29 and back on day 31 is allowed (PUT_BACK counts from waivedAt, not cancelledAt)', () => {
      // Cancelled 31 days ago, waived 2 days ago (on day 29).
      const order = makeOrder({ cancelledBy: EnumCancelledBy.CUSTOMER, cancelledAt: daysBefore(31) })
      const charge = makeCharge({
        waivedAt: daysBefore(2),
        waivedCause: EnumChargeWaivedCause.CORRECTION,
      })

      const plan = planCorrection(order, charge, EnumCancelledBy.RESTAURANT, NOW)
      expect(plan.chargeEffect).toBe('PUT_BACK')
      expect(plan.refusal).toBeNull()
    })

    it('WAIVED and NONE corrections have no 30-day limit (400 days later still allowed)', () => {
      const veryOld = makeOrder({ cancelledBy: EnumCancelledBy.RESTAURANT, cancelledAt: daysBefore(400) })
      const charge = makeCharge()

      expect(planCorrection(veryOld, charge, EnumCancelledBy.CUSTOMER, NOW)).toEqual({
        chargeEffect: 'WAIVED',
        amount: 420,
        currencyCode: 'EUR',
        chargeId: 'charge-1',
        refusal: null,
      })

      const veryOldCoop = makeOrder({ cancelledBy: EnumCancelledBy.COOP, cancelledAt: daysBefore(400) })
      expect(planCorrection(veryOldCoop, null, EnumCancelledBy.CUSTOMER, NOW)).toEqual({
        chargeEffect: 'NONE',
        amount: null,
        currencyCode: null,
        chargeId: null,
        refusal: null,
      })
    })
  })

  describe('putBackRefusal (AC-7)', () => {
    it('returns CHARGE_NOT_WAIVED when waivedAt is null', () => {
      expect(
        putBackRefusal(
          { reason: EnumPartnerChargeReason.CANCELLATION, waivedAt: null },
          EnumCancelledBy.RESTAURANT,
          NOW
        )
      ).toBe('CHARGE_NOT_WAIVED')
    })

    it('allows put back at exactly 30 days after waivedAt and refuses one second more with CHARGE_PUT_BACK_TOO_LATE', () => {
      expect(
        putBackRefusal(
          { reason: EnumPartnerChargeReason.WAITING, waivedAt: msBefore(THIRTY_DAYS_MS) },
          null,
          NOW
        )
      ).toBeNull()

      expect(
        putBackRefusal(
          { reason: EnumPartnerChargeReason.WAITING, waivedAt: msBefore(THIRTY_DAYS_MS + 1000) },
          null,
          NOW
        )
      ).toBe('CHARGE_PUT_BACK_TOO_LATE')
    })

    it('allows a CANCELLATION charge to be put back only when cancelledBy is RESTAURANT', () => {
      const charge = { reason: EnumPartnerChargeReason.CANCELLATION, waivedAt: daysBefore(1) }

      expect(putBackRefusal(charge, EnumCancelledBy.RESTAURANT, NOW)).toBeNull()
      expect(putBackRefusal(charge, EnumCancelledBy.CUSTOMER, NOW)).toBe('CHARGE_FOLLOWS_CANCELLATION')
      expect(putBackRefusal(charge, EnumCancelledBy.COOP, NOW)).toBe('CHARGE_FOLLOWS_CANCELLATION')
      expect(putBackRefusal(charge, null, NOW)).toBe('CHARGE_FOLLOWS_CANCELLATION')
    })

    it.each([
      EnumPartnerChargeReason.WAITING,
      EnumPartnerChargeReason.REMOVAL,
      EnumPartnerChargeReason.SPLIT_LEG,
    ])('allows %s charges to be put back regardless of who cancelled', (reason) => {
      const charge = { reason, waivedAt: daysBefore(5) }
      expect(putBackRefusal(charge, EnumCancelledBy.CUSTOMER, NOW)).toBeNull()
      expect(putBackRefusal(charge, EnumCancelledBy.COOP, NOW)).toBeNull()
      expect(putBackRefusal(charge, null, NOW)).toBeNull()
    })

    it('checks 30-day expiry before CHARGE_FOLLOWS_CANCELLATION', () => {
      const oldCancelCharge = {
        reason: EnumPartnerChargeReason.CANCELLATION,
        waivedAt: msBefore(THIRTY_DAYS_MS + 1000),
      }
      expect(putBackRefusal(oldCancelCharge, EnumCancelledBy.CUSTOMER, NOW)).toBe('CHARGE_PUT_BACK_TOO_LATE')
    })
  })

  describe('Spec 0112: harsh weather supplement left out of ADDED cancellation charge', () => {
    it.each([EnumCancelledBy.CUSTOMER, EnumCancelledBy.COOP, null])(
      'from %s to RESTAURANT with price 650 and weatherFee 100 -> ADDED with amount 550',
      (from) => {
        const order = makeOrder({
          cancelledBy: from,
          totalCost: 650,
          weatherFee: 100,
          currencyCode: 'EUR',
        })

        expect(planCorrection(order, null, EnumCancelledBy.RESTAURANT, NOW)).toEqual({
          chargeEffect: 'ADDED',
          amount: 550,
          currencyCode: 'EUR',
          chargeId: null,
          refusal: null,
        })
      }
    )

    it('matches the review worked example: price 628 with 97 supplement gives a charge of 531', () => {
      const order = makeOrder({
        cancelledBy: EnumCancelledBy.CUSTOMER,
        totalCost: 628,
        weatherFee: 97,
        currencyCode: 'EUR',
      })

      expect(planCorrection(order, null, EnumCancelledBy.RESTAURANT, NOW)).toEqual({
        chargeEffect: 'ADDED',
        amount: 531,
        currencyCode: 'EUR',
        chargeId: null,
        refusal: null,
      })
    })

    it.each([
      ['weatherFee omitted (undefined)', 650, undefined, 650],
      ['weatherFee is 0', 650, 0, 650],
      ['weatherFee equals totalCost (never negative)', 100, 100, 0],
      ['weatherFee greater than totalCost (clamped at 0)', 80, 100, 0],
      ['null totalCost with a weatherFee (clamped at 0)', null, 100, 0],
      ['null totalCost with omitted weatherFee', null, undefined, 0],
    ])('edge cases for ADDED amount: %s (totalCost=%s, weatherFee=%s -> %s)', (_label, totalCost, weatherFee, expectedAmount) => {
      const order = makeOrder({
        cancelledBy: EnumCancelledBy.CUSTOMER,
        totalCost,
        ...(weatherFee === undefined ? {} : { weatherFee }),
        currencyCode: 'EUR',
      })

      expect(planCorrection(order, null, EnumCancelledBy.RESTAURANT, NOW)).toEqual({
        chargeEffect: 'ADDED',
        amount: expectedAmount,
        currencyCode: 'EUR',
        chargeId: null,
        refusal: null,
      })
    })

    it('WAIVED keeps the charge own amount (650), not totalCost minus weatherFee', () => {
      const order = makeOrder({
        cancelledBy: EnumCancelledBy.RESTAURANT,
        totalCost: 650,
        weatherFee: 100,
        currencyCode: 'EUR',
      })
      const charge = makeCharge({ id: 'ch-ws-1', amount: 650, currencyCode: 'EUR' })

      expect(planCorrection(order, charge, EnumCancelledBy.CUSTOMER, NOW)).toEqual({
        chargeEffect: 'WAIVED',
        amount: 650,
        currencyCode: 'EUR',
        chargeId: 'ch-ws-1',
        refusal: null,
      })
    })

    it('PUT_BACK keeps the charge own amount (650), not totalCost minus weatherFee', () => {
      const order = makeOrder({
        cancelledBy: EnumCancelledBy.CUSTOMER,
        totalCost: 650,
        weatherFee: 100,
        currencyCode: 'EUR',
      })
      const charge = makeCharge({
        id: 'ch-ws-2',
        amount: 650,
        currencyCode: 'EUR',
        waivedAt: daysBefore(2),
        waivedCause: EnumChargeWaivedCause.CORRECTION,
      })

      expect(planCorrection(order, charge, EnumCancelledBy.RESTAURANT, NOW)).toEqual({
        chargeEffect: 'PUT_BACK',
        amount: 650,
        currencyCode: 'EUR',
        chargeId: 'ch-ws-2',
        refusal: null,
      })
    })

    it('still reports the supplement-free amount (550) when refused for being past 30 days', () => {
      const order = makeOrder({
        cancelledBy: EnumCancelledBy.CUSTOMER,
        cancelledAt: msBefore(THIRTY_DAYS_MS + 1000),
        totalCost: 650,
        weatherFee: 100,
        currencyCode: 'EUR',
      })

      expect(planCorrection(order, null, EnumCancelledBy.RESTAURANT, NOW)).toEqual({
        chargeEffect: 'ADDED',
        amount: 550,
        currencyCode: 'EUR',
        chargeId: null,
        refusal: 'CORRECTION_TOO_LATE',
      })
    })
  })
})

import { EnumDeliveryStatus } from '@prisma/types'
import { DeliveryNotFoundException, DeliveryOlderThanHistoryException, ErrorCode } from 'src/errors'
import {
  PARTNER_ENDED_STATUSES,
  partnerHistoryCutoff,
  partnerHistoryWhere,
  isInPartnerHistory,
  olderThanHistoryMessage,
  refuseIfNotVisibleToPartner,
} from './partner-history'

describe('partner-history (Spec 0017, AC-2 & AC-3, decisions 28.2 & 28.3)', () => {
  const now = new Date('2026-11-02T12:00:00.000Z')
  const partnerId = 'partner-volos-nosh'

  describe('PARTNER_ENDED_STATUSES', () => {
    it('contains exactly DROPPED_OFF, CANCELED, and FAILED', () => {
      expect(PARTNER_ENDED_STATUSES).toEqual([
        EnumDeliveryStatus.DROPPED_OFF,
        EnumDeliveryStatus.CANCELED,
        EnumDeliveryStatus.FAILED,
      ])
    })
  })

  describe('partnerHistoryCutoff', () => {
    it('computes rolling cutoff: now minus N * 24 hours', () => {
      // 30 days = 30 * 24 * 60 * 60 * 1000 ms = 2,592,000,000 ms
      const cutoff30 = partnerHistoryCutoff(30, now)
      expect(cutoff30.getTime()).toBe(now.getTime() - 30 * 24 * 60 * 60 * 1000)
      expect(cutoff30.toISOString()).toBe('2026-10-03T12:00:00.000Z')

      // 1 day = 24 hours
      const cutoff1 = partnerHistoryCutoff(1, now)
      expect(cutoff1.getTime()).toBe(now.getTime() - 1 * 24 * 60 * 60 * 1000)
      expect(cutoff1.toISOString()).toBe('2026-11-01T12:00:00.000Z')
    })
  })

  describe('partnerHistoryWhere', () => {
    it('always sets partnerId and ORs cutoff condition with open status condition', () => {
      const days = 30
      const where = partnerHistoryWhere(partnerId, days, now)

      expect(where.partnerId).toBe(partnerId)
      expect(where.OR).toEqual([
        {
          createdAt: {
            gte: partnerHistoryCutoff(days, now),
          },
        },
        {
          status: {
            notIn: [
              EnumDeliveryStatus.DROPPED_OFF,
              EnumDeliveryStatus.CANCELED,
              EnumDeliveryStatus.FAILED,
            ],
          },
        },
      ])
    })
  })

  describe('isInPartnerHistory', () => {
    const days = 30
    const cutoff = partnerHistoryCutoff(days, now)

    describe('ended deliveries', () => {
      it('an ended delivery exactly at the cutoff is in (true)', () => {
        expect(
          isInPartnerHistory(
            { createdAt: new Date(cutoff.getTime()), status: EnumDeliveryStatus.DROPPED_OFF },
            days,
            now
          )
        ).toBe(true)
      })

      it('an ended delivery one millisecond newer than cutoff is in (true)', () => {
        expect(
          isInPartnerHistory(
            { createdAt: new Date(cutoff.getTime() + 1), status: EnumDeliveryStatus.DROPPED_OFF },
            days,
            now
          )
        ).toBe(true)
      })

      it('an ended delivery one millisecond older than cutoff is out (false)', () => {
        expect(
          isInPartnerHistory(
            { createdAt: new Date(cutoff.getTime() - 1), status: EnumDeliveryStatus.DROPPED_OFF },
            days,
            now
          )
        ).toBe(false)
      })

      it('an ended delivery days older than cutoff is out (false)', () => {
        expect(
          isInPartnerHistory(
            { createdAt: new Date(cutoff.getTime() - 5 * 24 * 60 * 60 * 1000), status: EnumDeliveryStatus.DROPPED_OFF },
            days,
            now
          )
        ).toBe(false)
      })

      it('FAILED status counts as ended and is out when older than cutoff', () => {
        expect(
          isInPartnerHistory(
            { createdAt: new Date(cutoff.getTime() - 1), status: EnumDeliveryStatus.FAILED },
            days,
            now
          )
        ).toBe(false)
      })

      it('CANCELED status counts as ended and is out when older than cutoff', () => {
        expect(
          isInPartnerHistory(
            { createdAt: new Date(cutoff.getTime() - 1), status: EnumDeliveryStatus.CANCELED },
            days,
            now
          )
        ).toBe(false)
      })
    })

    describe('open deliveries', () => {
      const openStatuses: EnumDeliveryStatus[] = [
        EnumDeliveryStatus.CREATED,
        EnumDeliveryStatus.ASSIGNING_COURIER,
        EnumDeliveryStatus.ACCEPTED,
        EnumDeliveryStatus.DISPATCHED,
        EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION,
        EnumDeliveryStatus.PICKED_UP,
        EnumDeliveryStatus.ON_THE_WAY,
        EnumDeliveryStatus.COURIER_ARRIVED_AT_DROPOFF_LOCATION,
      ]

      openStatuses.forEach((status) => {
        it(`an open delivery of status ${status} is in (true) even when 100 days older than cutoff`, () => {
          const ancientDate = new Date(cutoff.getTime() - 100 * 24 * 60 * 60 * 1000)
          expect(
            isInPartnerHistory(
              { createdAt: ancientDate, status },
              days,
              now
            )
          ).toBe(true)
        })
      })
    })
  })

  describe('olderThanHistoryMessage', () => {
    it('uses plural "days" for numbers other than 1', () => {
      expect(olderThanHistoryMessage(30)).toBe(
        'This order is older than 30 days. The co-op can look it up for you.'
      )
      expect(olderThanHistoryMessage(7)).toBe(
        'This order is older than 7 days. The co-op can look it up for you.'
      )
    })

    it('uses singular "1 day" when days is 1', () => {
      expect(olderThanHistoryMessage(1)).toBe(
        'This order is older than 1 day. The co-op can look it up for you.'
      )
    })
  })

  describe('refuseIfNotVisibleToPartner (Spec 0017 & Spec 0052)', () => {
    const days = 30

    it('does not throw when delivery belongs to partner and is within history', () => {
      expect(() =>
        refuseIfNotVisibleToPartner(
          { partnerId, createdAt: now, status: EnumDeliveryStatus.DROPPED_OFF },
          partnerId,
          days,
          now
        )
      ).not.toThrow()
    })

    it('throws DeliveryNotFoundException "Delivery not found" when delivery is null', () => {
      expect(() =>
        refuseIfNotVisibleToPartner(null, partnerId, days, now)
      ).toThrow(new DeliveryNotFoundException('Delivery not found'))
    })

    it('throws DeliveryNotFoundException "Delivery not found" when partnerId does not match (hides other partner orders)', () => {
      expect(() =>
        refuseIfNotVisibleToPartner(
          { partnerId: 'other-partner', createdAt: now, status: EnumDeliveryStatus.DROPPED_OFF },
          partnerId,
          days,
          now
        )
      ).toThrow(new DeliveryNotFoundException('Delivery not found'))
    })

    it('throws DeliveryNotFoundException with olderThanHistoryMessage when delivery is older than historyDays', () => {
      const ancientDate = new Date(now.getTime() - 40 * 24 * 60 * 60 * 1000)
      expect(() =>
        refuseIfNotVisibleToPartner(
          { partnerId, createdAt: ancientDate, status: EnumDeliveryStatus.DROPPED_OFF },
          partnerId,
          days,
          now
        )
      ).toThrow(new DeliveryNotFoundException(olderThanHistoryMessage(days)))
    })

    describe('Row 292: ORDER_OLDER_THAN_HISTORY code, params and class', () => {
      // Runs refuseIfNotVisibleToPartner and returns the thrown error so we can inspect its class, code and params.
      function catchRefusal(
        delivery: { partnerId: string | null; createdAt: Date; status: EnumDeliveryStatus } | null,
        historyDays: number
      ): unknown {
        try {
          refuseIfNotVisibleToPartner(delivery, partnerId, historyDays, now)
        } catch (err) {
          return err
        }
        throw new Error('Expected refuseIfNotVisibleToPartner to throw')
      }

      it.each([
        [1, 'ONE', 'This order is older than 1 day. The co-op can look it up for you.'],
        [2, 'MANY', 'This order is older than 2 days. The co-op can look it up for you.'],
        [7, 'MANY', 'This order is older than 7 days. The co-op can look it up for you.'],
        [30, 'MANY', 'This order is older than 30 days. The co-op can look it up for you.'],
      ] as const)(
        'refuses own ended order past %i day(s) with ORDER_OLDER_THAN_HISTORY, unit %s, status 404, and keeps DeliveryNotFoundException',
        (historyDays, expectedUnit, expectedMessage) => {
          const pastCutoff = new Date(partnerHistoryCutoff(historyDays, now).getTime() - 1000)
          const thrown = catchRefusal(
            { partnerId, createdAt: pastCutoff, status: EnumDeliveryStatus.DROPPED_OFF },
            historyDays
          )

          // Still a DeliveryNotFoundException so callers checking instanceof keep working.
          expect(thrown).toBeInstanceOf(DeliveryNotFoundException)
          expect(thrown).toBeInstanceOf(DeliveryOlderThanHistoryException)

          const err = thrown as DeliveryOlderThanHistoryException
          expect(err.statusCode).toBe(404)
          expect(err.getStatus()).toBe(404)
          expect(err.sentenceCode).toBe('ORDER_OLDER_THAN_HISTORY')
          expect(err.params).toEqual({ days: historyDays, unit: expectedUnit })
          expect(err.message).toBe(expectedMessage)
        }
      )

      it.each([
        EnumDeliveryStatus.DROPPED_OFF,
        EnumDeliveryStatus.CANCELED,
        EnumDeliveryStatus.FAILED,
      ])('uses ORDER_OLDER_THAN_HISTORY for own old ended order in status %s', (status) => {
        const ancientDate = new Date(now.getTime() - 40 * 24 * 60 * 60 * 1000)
        const thrown = catchRefusal({ partnerId, createdAt: ancientDate, status }, 30)

        expect(thrown).toBeInstanceOf(DeliveryOlderThanHistoryException)
        expect(thrown).toBeInstanceOf(DeliveryNotFoundException)
        const err = thrown as DeliveryOlderThanHistoryException
        expect(err.sentenceCode).toBe('ORDER_OLDER_THAN_HISTORY')
        expect(err.params).toEqual({ days: 30, unit: 'MANY' })
      })

      it('unknown order throws plain DeliveryNotFoundException with DELIVERY_NOT_FOUND and no params', () => {
        const thrown = catchRefusal(null, 30)

        expect(thrown).toBeInstanceOf(DeliveryNotFoundException)
        expect(thrown).not.toBeInstanceOf(DeliveryOlderThanHistoryException)
        const err = thrown as DeliveryNotFoundException
        expect(err.statusCode).toBe(404)
        expect(err.code).toBe(ErrorCode.DELIVERY_NOT_FOUND)
        expect(err.message).toBe('Delivery not found')
        expect(err.sentenceCode).toBeUndefined()
        expect(err.params).toBeUndefined()
      })

      it("another restaurant's old ended order throws the exact same plain 404 as an unknown order (row 290)", () => {
        const ancientDate = new Date(now.getTime() - 90 * 24 * 60 * 60 * 1000)
        const unknown = catchRefusal(null, 30) as DeliveryNotFoundException
        const otherPartner = catchRefusal(
          { partnerId: 'other-partner', createdAt: ancientDate, status: EnumDeliveryStatus.DROPPED_OFF },
          30
        ) as DeliveryNotFoundException
        const unowned = catchRefusal(
          { partnerId: null, createdAt: ancientDate, status: EnumDeliveryStatus.DROPPED_OFF },
          30
        ) as DeliveryNotFoundException

        for (const err of [otherPartner, unowned]) {
          expect(err).toBeInstanceOf(DeliveryNotFoundException)
          expect(err).not.toBeInstanceOf(DeliveryOlderThanHistoryException)
          expect(err.statusCode).toBe(unknown.statusCode)
          expect(err.code).toBe(unknown.code)
          expect(err.message).toBe(unknown.message)
          expect(err.sentenceCode).toBeUndefined()
          expect(err.params).toBeUndefined()
        }
      })

      it('does not refuse an own open order even when far older than a 1-day history window', () => {
        const ancientDate = new Date(now.getTime() - 100 * 24 * 60 * 60 * 1000)
        expect(() =>
          refuseIfNotVisibleToPartner(
            { partnerId, createdAt: ancientDate, status: EnumDeliveryStatus.ACCEPTED },
            partnerId,
            1,
            now
          )
        ).not.toThrow()
      })
    })
  })
})

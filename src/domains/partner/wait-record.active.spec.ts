import { EnumDeliveryEventType } from '@prisma/types'
import {
  DEFAULT_WAIT_RECORD_DAYS,
  HAND_OVER_EVENTS,
  WAIT_RECORD_DAYS,
  WaitRecordDelivery,
  waitMinutesOf,
  waitRecordOf,
} from './wait-record'

// Spec 0030: restaurant wait record calculations (AC-3, AC-4, AC-5, AC-6).
describe('wait-record domain logic (spec 0030)', () => {
  const BASE_TIME = new Date('2026-11-09T10:00:00.000Z')
  const at = (minutesOffset: number) => new Date(BASE_TIME.getTime() + minutesOffset * 60_000)

  describe('constants (AC-1)', () => {
    test('WAIT_RECORD_DAYS includes exactly 7, 30, 90 days', () => {
      expect(WAIT_RECORD_DAYS).toEqual([7, 30, 90])
    })

    test('DEFAULT_WAIT_RECORD_DAYS is 30', () => {
      expect(DEFAULT_WAIT_RECORD_DAYS).toBe(30)
    })

    test('HAND_OVER_EVENTS includes REASSIGNED, RETURNED_TO_WAITING, HANDED_BACK, WAIT_UNDISPATCHED and REMOVAL_APPROVED (AC-3)', () => {
      expect(HAND_OVER_EVENTS).toEqual([
        EnumDeliveryEventType.REASSIGNED,
        EnumDeliveryEventType.RETURNED_TO_WAITING,
        EnumDeliveryEventType.HANDED_BACK,
        EnumDeliveryEventType.WAIT_UNDISPATCHED,
        EnumDeliveryEventType.REMOVAL_APPROVED,
      ])
    })
  })

  describe('waitMinutesOf (AC-3)', () => {
    test('returns null when delivery has no readyAt', () => {
      const delivery: WaitRecordDelivery = {
        id: 'del-1',
        createdAt: at(0),
        readyAt: null,
        foodReadyAt: at(20),
        events: [
          { type: EnumDeliveryEventType.ARRIVED_AT_PICKUP_LOCATION, occurredAt: at(15) },
          { type: EnumDeliveryEventType.PICKED_UP, occurredAt: at(25) },
        ],
      }
      expect(waitMinutesOf(delivery)).toBeNull()
    })

    test('returns null when delivery has no PICKED_UP event', () => {
      const delivery: WaitRecordDelivery = {
        id: 'del-2',
        createdAt: at(0),
        readyAt: at(20),
        foodReadyAt: at(20),
        events: [
          { type: EnumDeliveryEventType.ARRIVED_AT_PICKUP_LOCATION, occurredAt: at(15) },
        ],
      }
      expect(waitMinutesOf(delivery)).toBeNull()
    })

    test('returns null when delivery has no ARRIVED_AT_PICKUP_LOCATION event', () => {
      const delivery: WaitRecordDelivery = {
        id: 'del-3',
        createdAt: at(0),
        readyAt: at(20),
        foodReadyAt: at(20),
        events: [
          { type: EnumDeliveryEventType.PICKED_UP, occurredAt: at(25) },
        ],
      }
      expect(waitMinutesOf(delivery)).toBeNull()
    })

    test('when rider arrives before readyAt, wait is measured from readyAt (early rider does not count against restaurant)', () => {
      // Arrived at +10 min, readyAt at +20 min, picked up at +25 min.
      // Wait should be 25 - 20 = 5 minutes, NOT 25 - 10 = 15 minutes.
      const delivery: WaitRecordDelivery = {
        id: 'del-early-rider',
        createdAt: at(0),
        readyAt: at(20),
        foodReadyAt: at(20),
        events: [
          { type: EnumDeliveryEventType.ARRIVED_AT_PICKUP_LOCATION, occurredAt: at(10) },
          { type: EnumDeliveryEventType.PICKED_UP, occurredAt: at(25) },
        ],
      }
      expect(waitMinutesOf(delivery)).toBe(5)
    })

    test('when rider arrives after readyAt, wait is measured from arrival', () => {
      // readyAt at +15 min, arrived at +20 min, picked up at +32 min.
      // Wait is 32 - 20 = 12 minutes.
      const delivery: WaitRecordDelivery = {
        id: 'del-late-rider',
        createdAt: at(0),
        readyAt: at(15),
        foodReadyAt: at(15),
        events: [
          { type: EnumDeliveryEventType.ARRIVED_AT_PICKUP_LOCATION, occurredAt: at(20) },
          { type: EnumDeliveryEventType.PICKED_UP, occurredAt: at(32) },
        ],
      }
      expect(waitMinutesOf(delivery)).toBe(12)
    })

    test('wait is never below 0 even if pickup occurred before readyAt', () => {
      // readyAt at +20 min, arrived at +10 min, picked up at +18 min (e.g. food was ready early).
      // Wait is max(0, 18 - 20) = 0.
      const delivery: WaitRecordDelivery = {
        id: 'del-pickup-before-ready',
        createdAt: at(0),
        readyAt: at(20),
        foodReadyAt: at(15),
        events: [
          { type: EnumDeliveryEventType.ARRIVED_AT_PICKUP_LOCATION, occurredAt: at(10) },
          { type: EnumDeliveryEventType.PICKED_UP, occurredAt: at(18) },
        ],
      }
      expect(waitMinutesOf(delivery)).toBe(0)
    })

    test('reassigned delivery with two arrivals and two pickups measures last pickup against last arrival at or before it', () => {
      // Rider 1 arrives at +10, pickup at +15, but then reassigned.
      // Rider 2 arrives at +25, pickup at +35. readyAt was +20.
      // The last pickup is +35. The last arrival at or before +35 is Rider 2 at +25.
      // Wait is 35 - max(25, 20) = 35 - 25 = 10 minutes.
      const delivery: WaitRecordDelivery = {
        id: 'del-reassigned',
        createdAt: at(0),
        readyAt: at(20),
        foodReadyAt: at(20),
        events: [
          { type: EnumDeliveryEventType.ARRIVED_AT_PICKUP_LOCATION, occurredAt: at(10) },
          { type: EnumDeliveryEventType.PICKED_UP, occurredAt: at(15) },
          { type: EnumDeliveryEventType.ARRIVED_AT_PICKUP_LOCATION, occurredAt: at(25) },
          { type: EnumDeliveryEventType.PICKED_UP, occurredAt: at(35) },
        ],
      }
      expect(waitMinutesOf(delivery)).toBe(10)
    })

    test('ignores arrival event that occurred strictly after the last pickup', () => {
      // Last pickup at +25 min. readyAt at +15 min.
      // Valid arrival at +18 min.
      // Stray/late arrival event recorded at +30 min (after pickup).
      // Wait is 25 - max(18, 15) = 25 - 18 = 7 minutes.
      const delivery: WaitRecordDelivery = {
        id: 'del-stray-arrival',
        createdAt: at(0),
        readyAt: at(15),
        foodReadyAt: at(15),
        events: [
          { type: EnumDeliveryEventType.ARRIVED_AT_PICKUP_LOCATION, occurredAt: at(18) },
          { type: EnumDeliveryEventType.PICKED_UP, occurredAt: at(25) },
          { type: EnumDeliveryEventType.ARRIVED_AT_PICKUP_LOCATION, occurredAt: at(30) },
        ],
      }
      expect(waitMinutesOf(delivery)).toBe(7)
    })

    test('an arrival at exactly the last pickup time still counts (the "at or before" boundary)', () => {
      // Arrival at +25 min, pickup at +25 min, readyAt at +15 min.
      // The arrival occurred at the exact same moment as the pickup (at or before boundary).
      // Wait is 25 - max(25, 15) = 0 minutes, NOT null.
      const delivery: WaitRecordDelivery = {
        id: 'del-arrival-exact-pickup',
        createdAt: at(0),
        readyAt: at(15),
        foodReadyAt: at(15),
        events: [
          { type: EnumDeliveryEventType.ARRIVED_AT_PICKUP_LOCATION, occurredAt: at(25) },
          { type: EnumDeliveryEventType.PICKED_UP, occurredAt: at(25) },
        ],
      }
      expect(waitMinutesOf(delivery)).toBe(0)
    })

    test.each([
      ['REASSIGNED', EnumDeliveryEventType.REASSIGNED],
      ['RETURNED_TO_WAITING', EnumDeliveryEventType.RETURNED_TO_WAITING],
      ['HANDED_BACK', EnumDeliveryEventType.HANDED_BACK],
      ['WAIT_UNDISPATCHED', EnumDeliveryEventType.WAIT_UNDISPATCHED],
    ])('an arrival before the last %s does not count: a second rider who never taps arrival returns null', (_name, eventType) => {
      // Rider 1 arrives at +10 min, delivery has a hand-over event (%s) at +15 min.
      // Rider 2 picks up at +35 min with no arrival tap. readyAt was +20 min.
      // Rider 1's arrival at +10 is before the hand-over, so it must NOT be paired with Rider 2's pickup.
      // Since Rider 2 has no arrival, waitMinutesOf returns null.
      const delivery: WaitRecordDelivery = {
        id: `del-handover-${_name}`,
        createdAt: at(0),
        readyAt: at(20),
        foodReadyAt: at(20),
        events: [
          { type: EnumDeliveryEventType.ARRIVED_AT_PICKUP_LOCATION, occurredAt: at(10) },
          { type: eventType, occurredAt: at(15) },
          { type: EnumDeliveryEventType.PICKED_UP, occurredAt: at(35) },
        ],
      }
      expect(waitMinutesOf(delivery)).toBeNull()
    })

    test('an arrival after the last hand-over event counts towards the wait figure', () => {
      // Rider 1 arrives at +10 min, REASSIGNED at +15 min.
      // Rider 2 arrives at +25 min, picks up at +35 min. readyAt was +20 min.
      // Rider 2's arrival (+25) is after the hand-over (+15).
      // Wait is 35 - max(25, 20) = 10 minutes.
      const delivery: WaitRecordDelivery = {
        id: 'del-reassigned-with-second-arrival',
        createdAt: at(0),
        readyAt: at(20),
        foodReadyAt: at(20),
        events: [
          { type: EnumDeliveryEventType.ARRIVED_AT_PICKUP_LOCATION, occurredAt: at(10) },
          { type: EnumDeliveryEventType.REASSIGNED, occurredAt: at(15) },
          { type: EnumDeliveryEventType.ARRIVED_AT_PICKUP_LOCATION, occurredAt: at(25) },
          { type: EnumDeliveryEventType.PICKED_UP, occurredAt: at(35) },
        ],
      }
      expect(waitMinutesOf(delivery)).toBe(10)
    })

    test('spec 0035: a hand over after the last pickup leaves the wait in the record (e.g. removal approved after pickup)', () => {
      // Arrival at +15 min, readyAt at +20 min, pickup at +25 min.
      // Removal approved after pickup at +35 min.
      // The hand-over is after the last pickup, so it does not discard the arrival.
      // Wait is 25 - 20 = 5 minutes.
      const delivery: WaitRecordDelivery = {
        id: 'del-removal-after-pickup',
        createdAt: at(0),
        readyAt: at(20),
        foodReadyAt: at(20),
        events: [
          { type: EnumDeliveryEventType.ARRIVED_AT_PICKUP_LOCATION, occurredAt: at(15) },
          { type: EnumDeliveryEventType.PICKED_UP, occurredAt: at(25) },
          { type: EnumDeliveryEventType.REMOVAL_APPROVED, occurredAt: at(35) },
        ],
      }
      expect(waitMinutesOf(delivery)).toBe(5)
    })

    test('spec 0035: a hand over before the last pickup still discards the earlier riders arrival', () => {
      // Rider 1 arrives at +12 min.
      // Removal approved before pickup at +18 min.
      // Order picked up at +30 min without a second arrival tap.
      // The hand-over is before the pickup, so Rider 1's arrival is discarded.
      const delivery: WaitRecordDelivery = {
        id: 'del-removal-before-pickup-discard',
        createdAt: at(0),
        readyAt: at(20),
        foodReadyAt: at(20),
        events: [
          { type: EnumDeliveryEventType.ARRIVED_AT_PICKUP_LOCATION, occurredAt: at(12) },
          { type: EnumDeliveryEventType.REMOVAL_APPROVED, occurredAt: at(18) },
          { type: EnumDeliveryEventType.PICKED_UP, occurredAt: at(30) },
        ],
      }
      expect(waitMinutesOf(delivery)).toBeNull()
    })

    test('spec 0035: a hand over at exactly the same moment as the last pickup counts as before it (the at or before rule)', () => {
      // Arrival at +15 min, readyAt at +20 min.
      // Pickup at +25 min and hand-over at exactly +25 min.
      // Under the rule (occurredAt <= lastPickup), this hand-over counts as at or before pickup,
      // discarding the arrival at +15 min. Result is null.
      const delivery: WaitRecordDelivery = {
        id: 'del-handover-exact-pickup-moment',
        createdAt: at(0),
        readyAt: at(20),
        foodReadyAt: at(20),
        events: [
          { type: EnumDeliveryEventType.ARRIVED_AT_PICKUP_LOCATION, occurredAt: at(15) },
          { type: EnumDeliveryEventType.PICKED_UP, occurredAt: at(25) },
          { type: EnumDeliveryEventType.REMOVAL_APPROVED, occurredAt: at(25) },
        ],
      }
      expect(waitMinutesOf(delivery)).toBeNull()
    })
  })

  describe('waitRecordOf: wait statistics and order counting (AC-2, AC-3)', () => {
    test('delivery with no arrival event stays in orderCount but is excluded from waitSamples', () => {
      const delWithArrival: WaitRecordDelivery = {
        id: 'del-with-arrival',
        createdAt: at(0),
        readyAt: at(20),
        foodReadyAt: at(20),
        events: [
          { type: EnumDeliveryEventType.ARRIVED_AT_PICKUP_LOCATION, occurredAt: at(20) },
          { type: EnumDeliveryEventType.PICKED_UP, occurredAt: at(30) },
        ],
      }
      const delWithoutArrival: WaitRecordDelivery = {
        id: 'del-no-arrival',
        createdAt: at(0),
        readyAt: at(20),
        foodReadyAt: at(20),
        events: [
          { type: EnumDeliveryEventType.PICKED_UP, occurredAt: at(30) },
        ],
      }

      const record = waitRecordOf([delWithArrival, delWithoutArrival], 15)
      expect(record.orderCount).toBe(2)
      expect(record.waitSamples).toBe(1)
      expect(record.averageWaitMinutes).toBe(10)
    })

    test('a delivery where a second rider never taps arrival after hand-over stays in orderCount but leaves wait figure (AC-3)', () => {
      // Reassigned delivery where second rider never taps arrival:
      // Rider 1 arrives at +10, REASSIGNED at +15, Rider 2 picks up at +35 with no arrival.
      const delHandOverNoSecondArrival: WaitRecordDelivery = {
        id: 'del-reassigned-no-arrival',
        createdAt: at(0),
        readyAt: at(20),
        foodReadyAt: at(20),
        events: [
          { type: EnumDeliveryEventType.ARRIVED_AT_PICKUP_LOCATION, occurredAt: at(10) },
          { type: EnumDeliveryEventType.REASSIGNED, occurredAt: at(15) },
          { type: EnumDeliveryEventType.PICKED_UP, occurredAt: at(35) },
        ],
      }

      // Normal delivery: arrived at +20, picked up at +26 (wait = 6 min)
      const delNormal: WaitRecordDelivery = {
        id: 'del-normal',
        createdAt: at(0),
        readyAt: at(20),
        foodReadyAt: at(20),
        events: [
          { type: EnumDeliveryEventType.ARRIVED_AT_PICKUP_LOCATION, occurredAt: at(20) },
          { type: EnumDeliveryEventType.PICKED_UP, occurredAt: at(26) },
        ],
      }

      const record = waitRecordOf([delHandOverNoSecondArrival, delNormal], 15)
      // Both deliveries reached PICKED_UP, so orderCount is 2
      expect(record.orderCount).toBe(2)
      // Only delNormal has a valid arrival for the final rider, so waitSamples is 1
      expect(record.waitSamples).toBe(1)
      expect(record.averageWaitMinutes).toBe(6)
    })

    test('a delivery with arrival at exactly the pickup time is included in waitSamples with 0 wait minutes (AC-3)', () => {
      const delExact: WaitRecordDelivery = {
        id: 'del-exact',
        createdAt: at(0),
        readyAt: at(15),
        foodReadyAt: at(15),
        events: [
          { type: EnumDeliveryEventType.ARRIVED_AT_PICKUP_LOCATION, occurredAt: at(25) },
          { type: EnumDeliveryEventType.PICKED_UP, occurredAt: at(25) },
        ],
      }

      const record = waitRecordOf([delExact], 15)
      expect(record.orderCount).toBe(1)
      expect(record.waitSamples).toBe(1)
      expect(record.averageWaitMinutes).toBe(0)
    })

    test('averageWaitMinutes is the mean rounded to one decimal place', () => {
      // 3 orders with waits: 4.1 min, 5.2 min, 6.4 min -> sum = 15.7 -> mean = 5.2333 -> 5.2
      const makeOrder = (id: string, waitMinutes: number): WaitRecordDelivery => ({
        id,
        createdAt: at(0),
        readyAt: at(10),
        foodReadyAt: at(10),
        events: [
          { type: EnumDeliveryEventType.ARRIVED_AT_PICKUP_LOCATION, occurredAt: at(10) },
          { type: EnumDeliveryEventType.PICKED_UP, occurredAt: new Date(at(10).getTime() + waitMinutes * 60_000) },
        ],
      })

      const record = waitRecordOf(
        [makeOrder('d1', 4.1), makeOrder('d2', 5.2), makeOrder('d3', 6.4)],
        15
      )
      expect(record.waitSamples).toBe(3)
      expect(record.averageWaitMinutes).toBe(5.2)
    })

    test('averageWaitMinutes is null when there are no wait samples', () => {
      const delWithoutArrival: WaitRecordDelivery = {
        id: 'del-1',
        createdAt: at(0),
        readyAt: at(20),
        foodReadyAt: null,
        events: [
          { type: EnumDeliveryEventType.PICKED_UP, occurredAt: at(30) },
        ],
      }
      const record = waitRecordOf([delWithoutArrival], 15)
      expect(record.orderCount).toBe(1)
      expect(record.waitSamples).toBe(0)
      expect(record.averageWaitMinutes).toBeNull()
    })
  })

  describe('waitRecordOf: late delivery share (AC-4)', () => {
    test('counts delivery as late if it has a READY_DELAYED event', () => {
      const delDelayed: WaitRecordDelivery = {
        id: 'del-delayed',
        createdAt: at(0),
        readyAt: at(25),
        foodReadyAt: at(20), // foodReadyAt <= readyAt, but marked delayed by restaurant
        events: [
          { type: EnumDeliveryEventType.READY_DELAYED, occurredAt: at(10) },
          { type: EnumDeliveryEventType.ARRIVED_AT_PICKUP_LOCATION, occurredAt: at(20) },
          { type: EnumDeliveryEventType.PICKED_UP, occurredAt: at(25) },
        ],
      }
      const record = waitRecordOf([delDelayed], 15)
      expect(record.lateShare).toBe(1)
    })

    test('counts delivery as late if foodReadyAt is strictly later than readyAt', () => {
      const delLateFood: WaitRecordDelivery = {
        id: 'del-late-food',
        createdAt: at(0),
        readyAt: at(20),
        foodReadyAt: new Date(at(20).getTime() + 1), // 1 millisecond late
        events: [
          { type: EnumDeliveryEventType.ARRIVED_AT_PICKUP_LOCATION, occurredAt: at(20) },
          { type: EnumDeliveryEventType.PICKED_UP, occurredAt: at(25) },
        ],
      }
      const record = waitRecordOf([delLateFood], 15)
      expect(record.lateShare).toBe(1)
    })

    test('does NOT count delivery as late when foodReadyAt equals readyAt exactly', () => {
      const delOnTime: WaitRecordDelivery = {
        id: 'del-on-time',
        createdAt: at(0),
        readyAt: at(20),
        foodReadyAt: at(20),
        events: [
          { type: EnumDeliveryEventType.ARRIVED_AT_PICKUP_LOCATION, occurredAt: at(20) },
          { type: EnumDeliveryEventType.PICKED_UP, occurredAt: at(25) },
        ],
      }
      const record = waitRecordOf([delOnTime], 15)
      expect(record.lateShare).toBe(0)
    })

    test('does NOT count delivery as late when foodReadyAt is earlier than readyAt', () => {
      const delEarly: WaitRecordDelivery = {
        id: 'del-early',
        createdAt: at(0),
        readyAt: at(20),
        foodReadyAt: at(15),
        events: [
          { type: EnumDeliveryEventType.ARRIVED_AT_PICKUP_LOCATION, occurredAt: at(15) },
          { type: EnumDeliveryEventType.PICKED_UP, occurredAt: at(20) },
        ],
      }
      const record = waitRecordOf([delEarly], 15)
      expect(record.lateShare).toBe(0)
    })

    test('computes lateShare as fraction of late deliveries over orderCount', () => {
      // 1 on-time, 1 delayed event, 1 late foodReadyAt, 1 on-time without foodReadyAt
      const deliveries: WaitRecordDelivery[] = [
        {
          id: 'd1',
          createdAt: at(0),
          readyAt: at(20),
          foodReadyAt: at(20),
          events: [
            { type: EnumDeliveryEventType.ARRIVED_AT_PICKUP_LOCATION, occurredAt: at(20) },
            { type: EnumDeliveryEventType.PICKED_UP, occurredAt: at(25) },
          ],
        },
        {
          id: 'd2',
          createdAt: at(0),
          readyAt: at(20),
          foodReadyAt: null,
          events: [
            { type: EnumDeliveryEventType.READY_DELAYED, occurredAt: at(10) },
            { type: EnumDeliveryEventType.ARRIVED_AT_PICKUP_LOCATION, occurredAt: at(20) },
            { type: EnumDeliveryEventType.PICKED_UP, occurredAt: at(25) },
          ],
        },
        {
          id: 'd3',
          createdAt: at(0),
          readyAt: at(20),
          foodReadyAt: at(30), // late
          events: [
            { type: EnumDeliveryEventType.ARRIVED_AT_PICKUP_LOCATION, occurredAt: at(20) },
            { type: EnumDeliveryEventType.PICKED_UP, occurredAt: at(35) },
          ],
        },
        {
          id: 'd4',
          createdAt: at(0),
          readyAt: at(20),
          foodReadyAt: null,
          events: [
            { type: EnumDeliveryEventType.ARRIVED_AT_PICKUP_LOCATION, occurredAt: at(20) },
            { type: EnumDeliveryEventType.PICKED_UP, occurredAt: at(25) },
          ],
        },
      ]

      const record = waitRecordOf(deliveries, 20)
      expect(record.orderCount).toBe(4)
      expect(record.lateShare).toBe(0.5) // 2 / 4 = 0.5
    })

    test('lateShare is null when orderCount is 0', () => {
      const record = waitRecordOf([], 15)
      expect(record.orderCount).toBe(0)
      expect(record.lateShare).toBeNull()
    })
  })

  describe('waitRecordOf: real prep time and median calculation (AC-5)', () => {
    test('measures real prep time as foodReadyAt minus createdAt in minutes', () => {
      const deliveries: WaitRecordDelivery[] = [
        {
          id: 'd1',
          createdAt: at(0),
          readyAt: at(15),
          foodReadyAt: at(18), // prep = 18 min
          events: [
            { type: EnumDeliveryEventType.ARRIVED_AT_PICKUP_LOCATION, occurredAt: at(20) },
            { type: EnumDeliveryEventType.PICKED_UP, occurredAt: at(25) },
          ],
        },
        {
          id: 'd2',
          createdAt: at(0),
          readyAt: at(20),
          foodReadyAt: null, // no foodReadyAt, excluded from prep
          events: [
            { type: EnumDeliveryEventType.ARRIVED_AT_PICKUP_LOCATION, occurredAt: at(20) },
            { type: EnumDeliveryEventType.PICKED_UP, occurredAt: at(25) },
          ],
        },
      ]

      const record = waitRecordOf(deliveries, 15)
      expect(record.prepSamples).toBe(1)
      expect(record.medianPrepMinutes).toBe(18)
    })

    test('median with an odd count picks the exact middle value', () => {
      const makePrepOrder = (id: string, prepMin: number): WaitRecordDelivery => ({
        id,
        createdAt: at(0),
        readyAt: at(30),
        foodReadyAt: at(prepMin),
        events: [
          { type: EnumDeliveryEventType.ARRIVED_AT_PICKUP_LOCATION, occurredAt: at(30) },
          { type: EnumDeliveryEventType.PICKED_UP, occurredAt: at(35) },
        ],
      })

      // preps: 12, 15, 30 -> median = 15
      const deliveries = [
        makePrepOrder('d1', 30),
        makePrepOrder('d2', 12),
        makePrepOrder('d3', 15),
      ]
      const record = waitRecordOf(deliveries, 15)
      expect(record.prepSamples).toBe(3)
      expect(record.medianPrepMinutes).toBe(15)
    })

    test('median with an even count computes the mean of the two middle values and rounds with Math.round', () => {
      const makePrepOrder = (id: string, prepMin: number): WaitRecordDelivery => ({
        id,
        createdAt: at(0),
        readyAt: at(30),
        foodReadyAt: at(prepMin),
        events: [
          { type: EnumDeliveryEventType.ARRIVED_AT_PICKUP_LOCATION, occurredAt: at(30) },
          { type: EnumDeliveryEventType.PICKED_UP, occurredAt: at(35) },
        ],
      })

      // Case A: 10, 14, 18, 22 -> middle two: 14, 18 -> mean = 16
      const deliveriesA = [
        makePrepOrder('d1', 22),
        makePrepOrder('d2', 10),
        makePrepOrder('d3', 18),
        makePrepOrder('d4', 14),
      ]
      expect(waitRecordOf(deliveriesA, 15).medianPrepMinutes).toBe(16)

      // Case B: 10, 15 -> mean = 12.5 -> Math.round(12.5) = 13
      const deliveriesB = [
        makePrepOrder('d1', 10),
        makePrepOrder('d2', 15),
      ]
      expect(waitRecordOf(deliveriesB, 15).medianPrepMinutes).toBe(13)
    })

    test('medianPrepMinutes is null when there are no prep samples', () => {
      const delWithoutFoodReady: WaitRecordDelivery = {
        id: 'd1',
        createdAt: at(0),
        readyAt: at(20),
        foodReadyAt: null,
        events: [
          { type: EnumDeliveryEventType.ARRIVED_AT_PICKUP_LOCATION, occurredAt: at(20) },
          { type: EnumDeliveryEventType.PICKED_UP, occurredAt: at(25) },
        ],
      }
      const record = waitRecordOf([delWithoutFoodReady], 15)
      expect(record.prepSamples).toBe(0)
      expect(record.medianPrepMinutes).toBeNull()
    })
  })

  describe('waitRecordOf: excluding negative prep times (row 244)', () => {
    // Helper for a completed delivery with a given prep offset in minutes (negative means foodReadyAt < createdAt).
    const makeDeliveryWithPrep = (id: string, prepMinutes: number): WaitRecordDelivery => ({
      id,
      createdAt: at(0),
      readyAt: at(30),
      foodReadyAt: at(prepMinutes),
      events: [
        { type: EnumDeliveryEventType.ARRIVED_AT_PICKUP_LOCATION, occurredAt: at(30) },
        { type: EnumDeliveryEventType.PICKED_UP, occurredAt: at(35) },
      ],
    })

    test('leaves out a delivery whose foodReadyAt is 12 minutes before createdAt from prepSamples and medianPrepMinutes', () => {
      // Three good deliveries (10, 20, 30 min -> median 20) plus one negative (-12 min).
      // Dropping it gives prepSamples = 3 and median = 20; keeping or clamping it to 0 would give 4 and 15.
      const deliveries = [
        makeDeliveryWithPrep('d-bad', -12),
        makeDeliveryWithPrep('d-1', 10),
        makeDeliveryWithPrep('d-2', 20),
        makeDeliveryWithPrep('d-3', 30),
      ]

      const record = waitRecordOf(deliveries, 15)
      expect(record.orderCount).toBe(4)
      expect(record.prepSamples).toBe(3)
      expect(record.medianPrepMinutes).toBe(20)
    })

    test('leaves out a split leg whose foodReadyAt is a few milliseconds before createdAt (review ruling)', () => {
      // SplitRequestService.confirm captures `now` before the transaction and writes it as foodReadyAt,
      // while the leg's createdAt is stamped a few milliseconds later when the row is inserted.
      const splitLeg: WaitRecordDelivery = {
        id: 'd-split-leg',
        createdAt: at(0),
        readyAt: at(0),
        foodReadyAt: new Date(at(0).getTime() - 3),
        events: [
          { type: EnumDeliveryEventType.ARRIVED_AT_PICKUP_LOCATION, occurredAt: at(5) },
          { type: EnumDeliveryEventType.PICKED_UP, occurredAt: at(8) },
        ],
      }

      // Three good deliveries (12, 20, 30 min -> median 20); keeping the -3 ms split leg would shift median to 16.
      const deliveries = [
        splitLeg,
        makeDeliveryWithPrep('d-1', 12),
        makeDeliveryWithPrep('d-2', 20),
        makeDeliveryWithPrep('d-3', 30),
      ]

      const record = waitRecordOf(deliveries, 15)
      expect(record.orderCount).toBe(4)
      expect(record.prepSamples).toBe(3)
      expect(record.medianPrepMinutes).toBe(20)
    })

    test('leaves out a delivery whose foodReadyAt is 1 millisecond before createdAt (boundary below zero)', () => {
      const oneMsEarly: WaitRecordDelivery = {
        id: 'd-1ms-early',
        createdAt: at(0),
        readyAt: at(15),
        foodReadyAt: new Date(at(0).getTime() - 1),
        events: [
          { type: EnumDeliveryEventType.ARRIVED_AT_PICKUP_LOCATION, occurredAt: at(15) },
          { type: EnumDeliveryEventType.PICKED_UP, occurredAt: at(20) },
        ],
      }

      // Good deliveries: 10, 20 -> median 15; keeping the -1 ms sample would give median 10.
      const record = waitRecordOf(
        [oneMsEarly, makeDeliveryWithPrep('d-1', 10), makeDeliveryWithPrep('d-2', 20)],
        15
      )
      expect(record.prepSamples).toBe(2)
      expect(record.medianPrepMinutes).toBe(15)
    })

    test('returns prepSamples 0 and medianPrepMinutes strictly null when all samples are negative', () => {
      // A -3 ms split leg alone would yield Math.round(-0.00005) === -0 if not filtered out.
      const splitLeg: WaitRecordDelivery = {
        id: 'd-split-only',
        createdAt: at(0),
        readyAt: at(0),
        foodReadyAt: new Date(at(0).getTime() - 3),
        events: [
          { type: EnumDeliveryEventType.ARRIVED_AT_PICKUP_LOCATION, occurredAt: at(5) },
          { type: EnumDeliveryEventType.PICKED_UP, occurredAt: at(10) },
        ],
      }

      const splitOnlyRecord = waitRecordOf([splitLeg], 15)
      expect(splitOnlyRecord.orderCount).toBe(1)
      expect(splitOnlyRecord.prepSamples).toBe(0)
      expect(splitOnlyRecord.medianPrepMinutes).toBeNull()
      expect(Object.is(splitOnlyRecord.medianPrepMinutes, null)).toBe(true)

      const multipleNegativeRecord = waitRecordOf([makeDeliveryWithPrep('d-neg', -12), splitLeg], 15)
      expect(multipleNegativeRecord.orderCount).toBe(2)
      expect(multipleNegativeRecord.prepSamples).toBe(0)
      expect(multipleNegativeRecord.medianPrepMinutes).toBeNull()
      expect(Object.is(multipleNegativeRecord.medianPrepMinutes, null)).toBe(true)
    })

    test('keeps a delivery whose foodReadyAt equals createdAt (prep time of exactly 0 minutes)', () => {
      const zeroPrep = makeDeliveryWithPrep('d-zero', 0)

      // Alone: counted as 1 sample with 0 median minutes (not dropped to null, not -0).
      const singleRecord = waitRecordOf([zeroPrep], 15)
      expect(singleRecord.prepSamples).toBe(1)
      expect(singleRecord.medianPrepMinutes).toBe(0)
      expect(Object.is(singleRecord.medianPrepMinutes, 0)).toBe(true)

      // Alongside 10 and 20 min: keeping 0 gives [0, 10, 20] -> median 10; dropping it (> 0) would give 15.
      const combinedRecord = waitRecordOf(
        [zeroPrep, makeDeliveryWithPrep('d-1', 10), makeDeliveryWithPrep('d-2', 20)],
        15
      )
      expect(combinedRecord.prepSamples).toBe(3)
      expect(combinedRecord.medianPrepMinutes).toBe(10)
    })

    test('still counts a dropped negative-prep delivery in orderCount, lateShare, and waitSamples', () => {
      // Negative prep (-12 min), marked delayed by READY_DELAYED, with a 10 min wait.
      const droppedLateDelivery: WaitRecordDelivery = {
        id: 'd-neg-late',
        createdAt: at(0),
        readyAt: at(15),
        foodReadyAt: at(-12),
        events: [
          { type: EnumDeliveryEventType.READY_DELAYED, occurredAt: at(5) },
          { type: EnumDeliveryEventType.ARRIVED_AT_PICKUP_LOCATION, occurredAt: at(15) },
          { type: EnumDeliveryEventType.PICKED_UP, occurredAt: at(25) },
        ],
      }
      // Normal on-time delivery: prep 18 min, wait 4 min.
      const onTimeDelivery: WaitRecordDelivery = {
        id: 'd-on-time',
        createdAt: at(0),
        readyAt: at(20),
        foodReadyAt: at(18),
        events: [
          { type: EnumDeliveryEventType.ARRIVED_AT_PICKUP_LOCATION, occurredAt: at(20) },
          { type: EnumDeliveryEventType.PICKED_UP, occurredAt: at(24) },
        ],
      }

      const recordWhenDroppedIsLate = waitRecordOf([droppedLateDelivery, onTimeDelivery], 15)
      expect(recordWhenDroppedIsLate.orderCount).toBe(2)
      expect(recordWhenDroppedIsLate.lateShare).toBe(0.5) // 1 of 2 is late
      expect(recordWhenDroppedIsLate.waitSamples).toBe(2)
      expect(recordWhenDroppedIsLate.averageWaitMinutes).toBe(7) // (10 + 4) / 2
      expect(recordWhenDroppedIsLate.prepSamples).toBe(1)
      expect(recordWhenDroppedIsLate.medianPrepMinutes).toBe(18)

      // Also check a non-late split leg alongside a late normal delivery: still counted in orderCount and lateShare denominator.
      const droppedNotLateSplitLeg: WaitRecordDelivery = {
        id: 'd-split-not-late',
        createdAt: at(0),
        readyAt: at(15),
        foodReadyAt: new Date(at(0).getTime() - 3),
        events: [
          { type: EnumDeliveryEventType.ARRIVED_AT_PICKUP_LOCATION, occurredAt: at(15) },
          { type: EnumDeliveryEventType.PICKED_UP, occurredAt: at(15) },
        ],
      }
      const normalLateDelivery: WaitRecordDelivery = {
        id: 'd-normal-late',
        createdAt: at(0),
        readyAt: at(15),
        foodReadyAt: at(25), // foodReadyAt > readyAt -> late, prep = 25 min
        events: [
          { type: EnumDeliveryEventType.ARRIVED_AT_PICKUP_LOCATION, occurredAt: at(15) },
          { type: EnumDeliveryEventType.PICKED_UP, occurredAt: at(25) },
        ],
      }

      const recordWhenDroppedIsNotLate = waitRecordOf([droppedNotLateSplitLeg, normalLateDelivery], 15)
      expect(recordWhenDroppedIsNotLate.orderCount).toBe(2)
      expect(recordWhenDroppedIsNotLate.lateShare).toBe(0.5) // 1 of 2 is late
      expect(recordWhenDroppedIsNotLate.waitSamples).toBe(2)
      expect(recordWhenDroppedIsNotLate.averageWaitMinutes).toBe(5) // (0 + 10) / 2
      expect(recordWhenDroppedIsNotLate.prepSamples).toBe(1)
      expect(recordWhenDroppedIsNotLate.medianPrepMinutes).toBe(25)
    })
  })

  describe('waitRecordOf: privacy and rider field exclusion (AC-6, Value 5)', () => {
    test('carries usualPrepMinutes and contains no rider field in the result', () => {
      const record = waitRecordOf([], 25)
      expect(record.usualPrepMinutes).toBe(25)

      // Ensure no courier/rider property exists on the record
      const keys = Object.keys(record)
      expect(keys.some((k) => /courier|rider/i.test(k))).toBe(false)
      expect(record).toEqual({
        orderCount: 0,
        waitSamples: 0,
        averageWaitMinutes: null,
        lateShare: null,
        prepSamples: 0,
        medianPrepMinutes: null,
        usualPrepMinutes: 25,
      })
    })
  })
})

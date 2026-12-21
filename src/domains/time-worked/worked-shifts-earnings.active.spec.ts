import {
  EnumCourierCompensationReason,
  EnumCourierStatus,
  EnumCourierStatusChangeCause,
  EnumDeliveryEventType,
  EnumDeliveryStatus,
} from '@prisma/types'
import {
  EnumJobEndLabel,
  WorkedShiftsInput,
  buildWorkedShifts,
  endLabelOf,
  jobMoneyCents,
  pairJobs,
  pickupWaitSecondsOf,
} from './worked-shifts'
import { summarisePeriod } from './period-figures'

describe('Worked Shifts - Earnings & History (Spec 0042 AC-2, AC-4, AC-8, decisions 75.23, 75.31, 75.33)', () => {
  const courierId = 'courier-test-1'
  const timezone = 'Europe/Athens'
  const currencyCode = 'EUR'

  function makeDate(isoAthens: string): Date {
    return new Date(isoAthens)
  }

  describe('Item 2: AC-4 - Pickup wait pairing and timing', () => {
    test('pickupWaitSecondsOf returns whole seconds between arrivedAt and pickedUpAt, never below 0, and null without both', () => {
      // Normal: 10:00:00 to 10:02:15 -> 135 seconds
      const t1 = makeDate('2026-11-20T10:00:00.000Z').getTime()
      const t2 = makeDate('2026-11-20T10:02:15.000Z').getTime()
      expect(pickupWaitSecondsOf({ arrivedAt: t1, pickedUpAt: t2 })).toBe(135)

      // Null when either is missing:
      expect(pickupWaitSecondsOf({ arrivedAt: t1, pickedUpAt: null })).toBeNull()
      expect(pickupWaitSecondsOf({ arrivedAt: null, pickedUpAt: t2 })).toBeNull()
      expect(pickupWaitSecondsOf({ arrivedAt: null, pickedUpAt: null })).toBeNull()

      // Never below 0 if clock skew occurred
      expect(pickupWaitSecondsOf({ arrivedAt: t2, pickedUpAt: t1 })).toBe(0)
    })

    test('pairJobs pairs by createdAt order and times wait by occurredAt', () => {
      // Arrival tapped at 10:00:00 (occurredAt) but received at 10:05:00 (createdAt)
      // Pickup tapped at 10:04:00 (occurredAt) and received at 10:06:00 (createdAt)
      // Pickup wait should be 10:04:00 - 10:00:00 = 240 seconds (4 minutes)
      const events = [
        {
          id: 'ev-1',
          deliveryId: 'del-1',
          type: EnumDeliveryEventType.ACCEPTED,
          oldStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
          courierId,
          occurredAt: makeDate('2026-11-20T09:50:00.000Z'),
          createdAt: makeDate('2026-11-20T09:50:00.000Z'),
        },
        {
          id: 'ev-2',
          deliveryId: 'del-1',
          type: EnumDeliveryEventType.ARRIVED_AT_PICKUP_LOCATION,
          oldStatus: EnumDeliveryStatus.DISPATCHED,
          courierId: null,
          occurredAt: makeDate('2026-11-20T10:00:00.000Z'),
          createdAt: makeDate('2026-11-20T10:05:00.000Z'),
        },
        {
          id: 'ev-3',
          deliveryId: 'del-1',
          type: EnumDeliveryEventType.PICKED_UP,
          oldStatus: EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION,
          courierId: null,
          occurredAt: makeDate('2026-11-20T10:04:00.000Z'),
          createdAt: makeDate('2026-11-20T10:06:00.000Z'),
        },
        {
          id: 'ev-4',
          deliveryId: 'del-1',
          type: EnumDeliveryEventType.DROPPED_OFF,
          oldStatus: EnumDeliveryStatus.ON_THE_WAY,
          courierId: null,
          occurredAt: makeDate('2026-11-20T10:30:00.000Z'),
          createdAt: makeDate('2026-11-20T10:30:00.000Z'),
        },
      ]

      const deliveries = [
        {
          id: 'del-1',
          status: EnumDeliveryStatus.DROPPED_OFF,
          courierId,
          totalCompensation: 500,
          tips: 0,
          pickupName: 'Taverna',
        },
      ]

      const jobs = pairJobs(courierId, events, deliveries, null)
      expect(jobs).toHaveLength(1)
      const job = jobs[0]!
      expect(job.arrivedAt).toBe(makeDate('2026-11-20T10:00:00.000Z').getTime())
      expect(job.pickedUpAt).toBe(makeDate('2026-11-20T10:04:00.000Z').getTime())
      expect(pickupWaitSecondsOf(job)).toBe(240)
    })

    test('a job with two successful ARRIVED_AT_PICKUP_LOCATION events inside it and then a PICKED_UP: wait runs from the FIRST arrival occurredAt (AC-4)', () => {
      // First arrival tapped at 10:10:00 (occurredAt)
      // Second arrival tapped at 10:15:00 (occurredAt)
      // Pickup tapped at 10:20:00 (occurredAt)
      // Wait must run from first arrival (10:10:00) to pickup (10:20:00) = 600s, NOT from second (10:15:00 = 300s)
      const events = [
        {
          id: 'ev-1',
          deliveryId: 'del-1',
          type: EnumDeliveryEventType.ACCEPTED,
          oldStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
          courierId,
          occurredAt: makeDate('2026-11-20T10:00:00.000Z'),
          createdAt: makeDate('2026-11-20T10:00:00.000Z'),
        },
        {
          id: 'ev-2',
          deliveryId: 'del-1',
          type: EnumDeliveryEventType.ARRIVED_AT_PICKUP_LOCATION,
          oldStatus: EnumDeliveryStatus.DISPATCHED,
          courierId: null,
          occurredAt: makeDate('2026-11-20T10:10:00.000Z'),
          createdAt: makeDate('2026-11-20T10:10:00.000Z'),
        },
        {
          id: 'ev-3',
          deliveryId: 'del-1',
          type: EnumDeliveryEventType.ARRIVED_AT_PICKUP_LOCATION,
          oldStatus: EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION,
          courierId: null,
          occurredAt: makeDate('2026-11-20T10:15:00.000Z'),
          createdAt: makeDate('2026-11-20T10:15:00.000Z'),
        },
        {
          id: 'ev-4',
          deliveryId: 'del-1',
          type: EnumDeliveryEventType.PICKED_UP,
          oldStatus: EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION,
          courierId: null,
          occurredAt: makeDate('2026-11-20T10:20:00.000Z'),
          createdAt: makeDate('2026-11-20T10:20:00.000Z'),
        },
        {
          id: 'ev-5',
          deliveryId: 'del-1',
          type: EnumDeliveryEventType.DROPPED_OFF,
          oldStatus: EnumDeliveryStatus.ON_THE_WAY,
          courierId: null,
          occurredAt: makeDate('2026-11-20T10:30:00.000Z'),
          createdAt: makeDate('2026-11-20T10:30:00.000Z'),
        },
      ]

      const deliveries = [
        {
          id: 'del-1',
          status: EnumDeliveryStatus.DROPPED_OFF,
          courierId,
          totalCompensation: 500,
          tips: 0,
          pickupName: 'Taverna',
        },
      ]

      const jobs = pairJobs(courierId, events, deliveries, null)
      expect(jobs).toHaveLength(1)
      const job = jobs[0]!
      expect(job.arrivedAt).toBe(makeDate('2026-11-20T10:10:00.000Z').getTime())
      expect(job.pickedUpAt).toBe(makeDate('2026-11-20T10:20:00.000Z').getTime())
      expect(pickupWaitSecondsOf(job)).toBe(600)

      // Also through buildWorkedShifts:
      const result = buildWorkedShifts({
        courierId,
        now: makeDate('2026-11-20T12:00:00.000Z'),
        windowStart: makeDate('2026-11-20T00:00:00.000Z'),
        windowEnd: makeDate('2026-11-20T23:59:59.000Z'),
        rangeStart: makeDate('2026-11-20T00:00:00.000Z'),
        rangeEnd: makeDate('2026-11-20T23:59:59.000Z'),
        statusAtWindowStart: EnumCourierStatus.ONLINE,
        statusChanges: [],
        events,
        deliveries,
        compensations: [],
        deliveriesWithAnyJob: new Set(['del-1']),
        recordedFrom: null,
        shiftBreakMinutes: 30,
        currencyCode,
        timezone,
      })
      expect(result.shifts).toHaveLength(1)
      expect(result.shifts[0]!.jobs).toHaveLength(1)
      expect(result.shifts[0]!.jobs[0]!.pickupWaitSeconds).toBe(600)
    })

    test('an arrival received after the job ended is outside it (arrivedAt remains null)', () => {
      // The job ends at 10:30:00 (DROPPED_OFF, createdAt 10:30:00).
      // A delayed ARRIVED_AT_PICKUP_LOCATION event arrives with createdAt 10:35:00.
      const events = [
        {
          id: 'ev-1',
          deliveryId: 'del-1',
          type: EnumDeliveryEventType.ACCEPTED,
          oldStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
          courierId,
          occurredAt: makeDate('2026-11-20T10:00:00.000Z'),
          createdAt: makeDate('2026-11-20T10:00:00.000Z'),
        },
        {
          id: 'ev-2',
          deliveryId: 'del-1',
          type: EnumDeliveryEventType.DROPPED_OFF,
          oldStatus: EnumDeliveryStatus.ON_THE_WAY,
          courierId: null,
          occurredAt: makeDate('2026-11-20T10:30:00.000Z'),
          createdAt: makeDate('2026-11-20T10:30:00.000Z'),
        },
        {
          id: 'ev-3',
          deliveryId: 'del-1',
          type: EnumDeliveryEventType.ARRIVED_AT_PICKUP_LOCATION,
          oldStatus: EnumDeliveryStatus.DISPATCHED,
          courierId: null,
          occurredAt: makeDate('2026-11-20T10:10:00.000Z'),
          createdAt: makeDate('2026-11-20T10:35:00.000Z'), // received after DROPPED_OFF
        },
      ]

      const deliveries = [
        {
          id: 'del-1',
          status: EnumDeliveryStatus.DROPPED_OFF,
          courierId,
          totalCompensation: 500,
          tips: 0,
          pickupName: 'Taverna',
        },
      ]

      const jobs = pairJobs(courierId, events, deliveries, null)
      expect(jobs).toHaveLength(1)
      expect(jobs[0]!.arrivedAt).toBeNull()
      expect(jobs[0]!.pickedUpAt).toBeNull()
      expect(pickupWaitSecondsOf(jobs[0]!)).toBeNull()
    })

    test('a job moved up to recordedFrom keeps its wait only when both taps are at or after recordedFrom', () => {
      const recordedFrom = makeDate('2026-11-20T10:00:00.000Z')

      // Case A: accept at 09:30, arrival at 09:45 (< recordedFrom), pickup at 10:05 (>= recordedFrom)
      // -> arrivedAt is before recordedFrom -> wait must be cleared to null
      const eventsA = [
        {
          id: 'ev-1',
          deliveryId: 'del-A',
          type: EnumDeliveryEventType.ACCEPTED,
          oldStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
          courierId,
          occurredAt: makeDate('2026-11-20T09:30:00.000Z'),
          createdAt: makeDate('2026-11-20T09:30:00.000Z'),
        },
        {
          id: 'ev-2',
          deliveryId: 'del-A',
          type: EnumDeliveryEventType.ARRIVED_AT_PICKUP_LOCATION,
          oldStatus: EnumDeliveryStatus.DISPATCHED,
          courierId: null,
          occurredAt: makeDate('2026-11-20T09:45:00.000Z'),
          createdAt: makeDate('2026-11-20T09:45:00.000Z'),
        },
        {
          id: 'ev-3',
          deliveryId: 'del-A',
          type: EnumDeliveryEventType.PICKED_UP,
          oldStatus: EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION,
          courierId: null,
          occurredAt: makeDate('2026-11-20T10:05:00.000Z'),
          createdAt: makeDate('2026-11-20T10:05:00.000Z'),
        },
        {
          id: 'ev-4',
          deliveryId: 'del-A',
          type: EnumDeliveryEventType.DROPPED_OFF,
          oldStatus: EnumDeliveryStatus.ON_THE_WAY,
          courierId: null,
          occurredAt: makeDate('2026-11-20T10:30:00.000Z'),
          createdAt: makeDate('2026-11-20T10:30:00.000Z'),
        },
      ]

      const deliveriesA = [
        {
          id: 'del-A',
          status: EnumDeliveryStatus.DROPPED_OFF,
          courierId,
          totalCompensation: 500,
          tips: 0,
          pickupName: 'Taverna',
        },
      ]

      const jobsA = pairJobs(courierId, eventsA, deliveriesA, recordedFrom)
      expect(jobsA).toHaveLength(1)
      expect(jobsA[0]!.start).toBe(recordedFrom.getTime())
      expect(jobsA[0]!.arrivedAt).toBeNull() // Cleared because < recordedFrom
      expect(jobsA[0]!.pickedUpAt).toBe(makeDate('2026-11-20T10:05:00.000Z').getTime())
      expect(pickupWaitSecondsOf(jobsA[0]!)).toBeNull()

      // Case B: accept at 09:30, arrival at 10:05 (>= recordedFrom), pickup at 10:15 (>= recordedFrom)
      // -> both taps >= recordedFrom -> wait is kept!
      const eventsB = [
        {
          id: 'ev-1',
          deliveryId: 'del-B',
          type: EnumDeliveryEventType.ACCEPTED,
          oldStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
          courierId,
          occurredAt: makeDate('2026-11-20T09:30:00.000Z'),
          createdAt: makeDate('2026-11-20T09:30:00.000Z'),
        },
        {
          id: 'ev-2',
          deliveryId: 'del-B',
          type: EnumDeliveryEventType.ARRIVED_AT_PICKUP_LOCATION,
          oldStatus: EnumDeliveryStatus.DISPATCHED,
          courierId: null,
          occurredAt: makeDate('2026-11-20T10:05:00.000Z'),
          createdAt: makeDate('2026-11-20T10:05:00.000Z'),
        },
        {
          id: 'ev-3',
          deliveryId: 'del-B',
          type: EnumDeliveryEventType.PICKED_UP,
          oldStatus: EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION,
          courierId: null,
          occurredAt: makeDate('2026-11-20T10:15:00.000Z'),
          createdAt: makeDate('2026-11-20T10:15:00.000Z'),
        },
        {
          id: 'ev-4',
          deliveryId: 'del-B',
          type: EnumDeliveryEventType.DROPPED_OFF,
          oldStatus: EnumDeliveryStatus.ON_THE_WAY,
          courierId: null,
          occurredAt: makeDate('2026-11-20T10:30:00.000Z'),
          createdAt: makeDate('2026-11-20T10:30:00.000Z'),
        },
      ]

      const deliveriesB = [
        {
          id: 'del-B',
          status: EnumDeliveryStatus.DROPPED_OFF,
          courierId,
          totalCompensation: 500,
          tips: 0,
          pickupName: 'Taverna',
        },
      ]

      const jobsB = pairJobs(courierId, eventsB, deliveriesB, recordedFrom)
      expect(jobsB).toHaveLength(1)
      expect(jobsB[0]!.arrivedAt).toBe(makeDate('2026-11-20T10:05:00.000Z').getTime())
      expect(jobsB[0]!.pickedUpAt).toBe(makeDate('2026-11-20T10:15:00.000Z').getTime())
      expect(pickupWaitSecondsOf(jobsB[0]!)).toBe(600) // 10 minutes
    })
  })

  describe('Item 3: AC-8, decision 75.23, row 299 - endLabelOf for every label', () => {
    test('returns null for this rider drop off', () => {
      expect(
        endLabelOf({
          end: 1000,
          endEventType: EnumDeliveryEventType.DROPPED_OFF,
          droppedOff: true,
          cancelledAfterPickup: false,
          acceptCreatedAt: 500,
          endCreatedAt: 1000,
        })
      ).toBeNull()
    })

    test('returns IN_PROGRESS while job is held (end is null)', () => {
      expect(
        endLabelOf({
          end: null,
          endEventType: null,
          droppedOff: false,
          cancelledAfterPickup: false,
          acceptCreatedAt: 500,
          endCreatedAt: null,
        })
      ).toBe(EnumJobEndLabel.IN_PROGRESS)
    })

    test('returns CANCELLED_AFTER_PICKUP when cancelledAfterPickup is true (even over a closing ACCEPTED) or on FOOD_RETURNED / FOOD_NOT_RETURNED', () => {
      // 1. CANCELED from PICKED_UP
      expect(
        endLabelOf({
          end: 1000,
          endEventType: EnumDeliveryEventType.CANCELED,
          droppedOff: false,
          cancelledAfterPickup: true,
          acceptCreatedAt: 500,
          endCreatedAt: 1000,
        })
      ).toBe(EnumJobEndLabel.CANCELLED_AFTER_PICKUP)

      // 2. cancelledAfterPickup wins over a closing ACCEPTED (both later accept and own accept timestamp)
      expect(
        endLabelOf({
          end: 1000,
          endEventType: EnumDeliveryEventType.ACCEPTED,
          droppedOff: false,
          cancelledAfterPickup: true,
          acceptCreatedAt: 500,
          endCreatedAt: 1000,
        })
      ).toBe(EnumJobEndLabel.CANCELLED_AFTER_PICKUP)

      expect(
        endLabelOf({
          end: 500,
          endEventType: EnumDeliveryEventType.ACCEPTED,
          droppedOff: false,
          cancelledAfterPickup: true,
          acceptCreatedAt: 500,
          endCreatedAt: 500,
        })
      ).toBe(EnumJobEndLabel.CANCELLED_AFTER_PICKUP)

      // 3. FOOD_RETURNED / FOOD_NOT_RETURNED
      expect(
        endLabelOf({
          end: 1000,
          endEventType: EnumDeliveryEventType.FOOD_RETURNED,
          droppedOff: false,
          cancelledAfterPickup: false,
          acceptCreatedAt: 500,
          endCreatedAt: 1000,
        })
      ).toBe(EnumJobEndLabel.CANCELLED_AFTER_PICKUP)

      expect(
        endLabelOf({
          end: 1000,
          endEventType: EnumDeliveryEventType.FOOD_NOT_RETURNED,
          droppedOff: false,
          cancelledAfterPickup: false,
          acceptCreatedAt: 500,
          endCreatedAt: 1000,
        })
      ).toBe(EnumJobEndLabel.CANCELLED_AFTER_PICKUP)
    })

    test('returns CANCELLED for CANCELED before pickup', () => {
      expect(
        endLabelOf({
          end: 1000,
          endEventType: EnumDeliveryEventType.CANCELED,
          droppedOff: false,
          cancelledAfterPickup: false,
          acceptCreatedAt: 500,
          endCreatedAt: 1000,
        })
      ).toBe(EnumJobEndLabel.CANCELLED)
    })

    test('returns REMOVED for REMOVAL_APPROVED', () => {
      expect(
        endLabelOf({
          end: 1000,
          endEventType: EnumDeliveryEventType.REMOVAL_APPROVED,
          droppedOff: false,
          cancelledAfterPickup: false,
          acceptCreatedAt: 500,
          endCreatedAt: 1000,
        })
      ).toBe(EnumJobEndLabel.REMOVED)
    })

    test('returns HANDED_BACK for HANDED_BACK', () => {
      expect(
        endLabelOf({
          end: 1000,
          endEventType: EnumDeliveryEventType.HANDED_BACK,
          droppedOff: false,
          cancelledAfterPickup: false,
          acceptCreatedAt: 500,
          endCreatedAt: 1000,
        })
      ).toBe(EnumJobEndLabel.HANDED_BACK)
    })

    test('returns BACK_TO_WAITING for RETURNED_TO_WAITING (dispatch stop) and WAIT_UNDISPATCHED (long wait)', () => {
      for (const endEventType of [EnumDeliveryEventType.RETURNED_TO_WAITING, EnumDeliveryEventType.WAIT_UNDISPATCHED]) {
        expect(
          endLabelOf({
            end: 1000,
            endEventType,
            droppedOff: false,
            cancelledAfterPickup: false,
            acceptCreatedAt: 500,
            endCreatedAt: 1000,
          })
        ).toBe(EnumJobEndLabel.BACK_TO_WAITING)
      }
    })

    test('returns REASSIGNED only for admin REASSIGNED or another rider ACCEPTED (endCreatedAt !== acceptCreatedAt)', () => {
      for (const endEventType of [EnumDeliveryEventType.REASSIGNED, EnumDeliveryEventType.ACCEPTED]) {
        expect(
          endLabelOf({
            end: 1000,
            endEventType,
            droppedOff: false,
            cancelledAfterPickup: false,
            acceptCreatedAt: 500,
            endCreatedAt: 1000,
          })
        ).toBe(EnumJobEndLabel.REASSIGNED)
      }
    })

    test('returns ENDED when the closing ACCEPTED is the job own accept (endCreatedAt === acceptCreatedAt)', () => {
      expect(
        endLabelOf({
          end: 500,
          endEventType: EnumDeliveryEventType.ACCEPTED,
          droppedOff: false,
          cancelledAfterPickup: false,
          acceptCreatedAt: 500,
          endCreatedAt: 500,
        })
      ).toBe(EnumJobEndLabel.ENDED)
    })

    test('returns FAILED for FAILED', () => {
      expect(
        endLabelOf({
          end: 1000,
          endEventType: EnumDeliveryEventType.FAILED,
          droppedOff: false,
          cancelledAfterPickup: false,
          acceptCreatedAt: 500,
          endCreatedAt: 1000,
        })
      ).toBe(EnumJobEndLabel.FAILED)
    })

    test('returns ENDED for any non-end last event (pay event, arrival, review, CREATED)', () => {
      for (const endEventType of [
        EnumDeliveryEventType.COURIER_PAID_FOR_CANCELLATION,
        EnumDeliveryEventType.ARRIVED_AT_PICKUP_LOCATION,
        EnumDeliveryEventType.CREATED,
      ]) {
        expect(
          endLabelOf({
            end: 1000,
            endEventType,
            droppedOff: false,
            cancelledAfterPickup: false,
            acceptCreatedAt: 500,
            endCreatedAt: 1000,
          })
        ).toBe(EnumJobEndLabel.ENDED)
      }
    })

    test('pairJobs correctly marks cancelledAfterPickup when CANCELED occurs after PICKED_UP, and when a new ACCEPTED ends the return trip', () => {
      const events = [
        {
          id: 'ev-1',
          deliveryId: 'del-trip',
          type: EnumDeliveryEventType.ACCEPTED,
          oldStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
          courierId,
          occurredAt: makeDate('2026-11-20T10:00:00.000Z'),
          createdAt: makeDate('2026-11-20T10:00:00.000Z'),
        },
        {
          id: 'ev-2',
          deliveryId: 'del-trip',
          type: EnumDeliveryEventType.PICKED_UP,
          oldStatus: EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION,
          courierId: null,
          occurredAt: makeDate('2026-11-20T10:10:00.000Z'),
          createdAt: makeDate('2026-11-20T10:10:00.000Z'),
        },
        {
          id: 'ev-3',
          deliveryId: 'del-trip',
          type: EnumDeliveryEventType.CANCELED,
          oldStatus: EnumDeliveryStatus.ON_THE_WAY, // PICKED_UP status
          courierId: null,
          occurredAt: makeDate('2026-11-20T10:15:00.000Z'),
          createdAt: makeDate('2026-11-20T10:15:00.000Z'),
        },
        {
          id: 'ev-4',
          deliveryId: 'del-trip',
          type: EnumDeliveryEventType.ACCEPTED, // e.g. Reoffered or reaccepted
          oldStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
          courierId: 'courier-other',
          occurredAt: makeDate('2026-11-20T10:25:00.000Z'),
          createdAt: makeDate('2026-11-20T10:25:00.000Z'),
        },
      ]

      const deliveries = [
        {
          id: 'del-trip',
          status: EnumDeliveryStatus.ASSIGNING_COURIER,
          courierId: 'courier-other',
          totalCompensation: 500,
          tips: 0,
          pickupName: 'Taverna',
        },
      ]

      const jobs = pairJobs(courierId, events, deliveries, null)
      expect(jobs).toHaveLength(1)
      expect(jobs[0]!.cancelledAfterPickup).toBe(true)
      expect(endLabelOf(jobs[0]!)).toBe(EnumJobEndLabel.CANCELLED_AFTER_PICKUP)
    })
  })

  describe('Item 4: AC-2, AC-8 - Day job rows, noJobMoneyCents invariant, accept day rule, and addedLater', () => {
    test('a day job rows plus its noJobMoneyCents equal its moneyCents, and jobsInNoShift accepted that day are included', () => {
      // Setup a day with:
      // - One shift (10:00 to 14:00 Athens) holding one job (del-1, accept 10:30, dropped off, pay 600, tip 100) -> 700 cents
      // - One zero-length job while Offline (not in recorded shift: del-2, accept 15:00, pay 400) -> 400 cents
      // - One unlinked compensation with no delivery at all (review adjustment: 250 cents) -> noJobMoneyCents = 250
      // Expected:
      // day.moneyCents = 700 + 400 + 250 = 1350
      // shift jobs money (700) + jobsInNoShift money (400) + day.noJobMoneyCents (250) = 1350!
      const statusChanges = [
        {
          id: 'sc-1',
          courierId,
          createdAt: makeDate('2026-11-20T08:00:00.000Z'), // 10:00 Athens
          fromStatus: EnumCourierStatus.OFFLINE,
          toStatus: EnumCourierStatus.ONLINE,
          cause: EnumCourierStatusChangeCause.RIDER,
          adminUserId: null,
        },
        {
          id: 'sc-2',
          courierId,
          createdAt: makeDate('2026-11-20T12:00:00.000Z'), // 14:00 Athens
          fromStatus: EnumCourierStatus.ONLINE,
          toStatus: EnumCourierStatus.OFFLINE,
          cause: EnumCourierStatusChangeCause.RIDER,
          adminUserId: null,
        },
      ]

      const events = [
        // Job 1 (in shift)
        {
          id: 'ev-1',
          deliveryId: 'del-1',
          type: EnumDeliveryEventType.ACCEPTED,
          oldStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
          courierId,
          occurredAt: makeDate('2026-11-20T08:30:00.000Z'),
          createdAt: makeDate('2026-11-20T08:30:00.000Z'),
        },
        {
          id: 'ev-2',
          deliveryId: 'del-1',
          type: EnumDeliveryEventType.DROPPED_OFF,
          oldStatus: EnumDeliveryStatus.ON_THE_WAY,
          courierId: null,
          occurredAt: makeDate('2026-11-20T09:00:00.000Z'),
          createdAt: makeDate('2026-11-20T09:00:00.000Z'),
        },
        // Job 2 (zero-length job while Offline: start === end at 06:00 UTC = 08:00 Athens, before shift started at 08:00 UTC)
        {
          id: 'ev-3',
          deliveryId: 'del-2',
          type: EnumDeliveryEventType.ACCEPTED,
          oldStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
          courierId,
          occurredAt: makeDate('2026-11-20T06:00:00.000Z'),
          createdAt: makeDate('2026-11-20T06:00:00.000Z'),
        },
        {
          id: 'ev-4',
          deliveryId: 'del-2',
          type: EnumDeliveryEventType.DROPPED_OFF,
          oldStatus: EnumDeliveryStatus.ON_THE_WAY,
          courierId: null,
          occurredAt: makeDate('2026-11-20T06:00:00.000Z'),
          createdAt: makeDate('2026-11-20T06:00:00.000Z'),
        },
      ]

      const deliveries = [
        {
          id: 'del-1',
          status: EnumDeliveryStatus.DROPPED_OFF,
          courierId,
          totalCompensation: 600,
          tips: 100,
          pickupName: 'Restaurant 1',
        },
        {
          id: 'del-2',
          status: EnumDeliveryStatus.DROPPED_OFF,
          courierId,
          totalCompensation: 400,
          tips: 0,
          pickupName: 'Restaurant 2',
        },
      ]

      const compensations = [
        // Pure unlinked compensation (not tied to any delivery)
        {
          id: 'comp-unlinked-1',
          courierId,
          deliveryId: 'del-no-job-at-all',
          amount: 250,
          currencyCode,
          reason: EnumCourierCompensationReason.REVIEW,
          waitMinutes: null,
          settledAt: null,
          createdAt: makeDate('2026-11-20T14:00:00.000Z'),
        },
      ]

      const input: WorkedShiftsInput = {
        courierId,
        windowStart: makeDate('2026-11-19T22:00:00.000Z'),
        windowEnd: makeDate('2026-11-20T22:00:00.000Z'),
        rangeStart: makeDate('2026-11-19T22:00:00.000Z'), // 2026-11-20 00:00 Athens
        rangeEnd: makeDate('2026-11-20T22:00:00.000Z'), // 2026-11-21 00:00 Athens
        statusAtWindowStart: EnumCourierStatus.OFFLINE,
        statusChanges,
        events,
        deliveries,
        compensations,
        deliveriesWithAnyJob: new Set(['del-1', 'del-2']),
        now: makeDate('2026-11-21T10:00:00.000Z'),
        recordedFrom: makeDate('2026-01-01T00:00:00.000Z'),
        shiftBreakMinutes: 30,
        currencyCode,
        timezone,
      }

      const result = buildWorkedShifts(input)

      expect(result.days).toHaveLength(1)
      const day = result.days[0]!
      expect(day.date).toBe('2026-11-20')

      // Check shift jobs
      const shiftJobs = result.shifts.flatMap((s) => s.jobs)
      expect(shiftJobs).toHaveLength(1)
      expect(shiftJobs[0]!.deliveryId).toBe('del-1')
      const shiftJobMoney = jobMoneyCents(shiftJobs[0]!)
      expect(shiftJobMoney).toBe(700)

      // Check jobsInNoShift
      expect(result.jobsInNoShift).toHaveLength(1)
      expect(result.jobsInNoShift[0]!.deliveryId).toBe('del-2')
      const noShiftJobMoney = jobMoneyCents(result.jobsInNoShift[0]!)
      expect(noShiftJobMoney).toBe(400)

      // Check noJobMoneyCents
      expect(day.noJobMoneyCents).toBe(250)

      // Invariant: shift jobs + jobsInNoShift + noJobMoneyCents === day.moneyCents
      const totalDayJobRowsMoney = shiftJobMoney + noShiftJobMoney
      expect(totalDayJobRowsMoney + day.noJobMoneyCents).toBe(day.moneyCents)
      expect(day.moneyCents).toBe(1350)
    })

    test('a job accepted at 23:50 Athens and dropped off after midnight counts on the accept day (AC-2)', () => {
      // 23:50 Athens is 21:50 UTC (UTC+2 in November).
      // Dropoff at 00:20 Athens next day (22:20 UTC).
      const statusChanges = [
        {
          id: 'sc-1',
          courierId,
          createdAt: makeDate('2026-11-19T21:00:00.000Z'), // 23:00 Athens
          fromStatus: EnumCourierStatus.OFFLINE,
          toStatus: EnumCourierStatus.ONLINE,
          cause: EnumCourierStatusChangeCause.RIDER,
          adminUserId: null,
        },
        {
          id: 'sc-2',
          courierId,
          createdAt: makeDate('2026-11-19T23:00:00.000Z'), // 01:00 Athens next day
          fromStatus: EnumCourierStatus.ONLINE,
          toStatus: EnumCourierStatus.OFFLINE,
          cause: EnumCourierStatusChangeCause.RIDER,
          adminUserId: null,
        },
      ]

      const events = [
        {
          id: 'ev-1',
          deliveryId: 'del-midnight',
          type: EnumDeliveryEventType.ACCEPTED,
          oldStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
          courierId,
          occurredAt: makeDate('2026-11-19T21:50:00.000Z'), // 23:50 Athens on 2026-11-19
          createdAt: makeDate('2026-11-19T21:50:00.000Z'),
        },
        {
          id: 'ev-2',
          deliveryId: 'del-midnight',
          type: EnumDeliveryEventType.DROPPED_OFF,
          oldStatus: EnumDeliveryStatus.ON_THE_WAY,
          courierId: null,
          occurredAt: makeDate('2026-11-19T22:20:00.000Z'), // 00:20 Athens on 2026-11-20
          createdAt: makeDate('2026-11-19T22:20:00.000Z'),
        },
      ]

      const deliveries = [
        {
          id: 'del-midnight',
          status: EnumDeliveryStatus.DROPPED_OFF,
          courierId,
          totalCompensation: 850,
          tips: 50,
          pickupName: 'Late Night Diner',
        },
      ]

      const input: WorkedShiftsInput = {
        courierId,
        windowStart: makeDate('2026-11-18T22:00:00.000Z'),
        windowEnd: makeDate('2026-11-20T22:00:00.000Z'),
        rangeStart: makeDate('2026-11-18T22:00:00.000Z'), // 2026-11-19 00:00 Athens
        rangeEnd: makeDate('2026-11-20T22:00:00.000Z'), // 2026-11-21 00:00 Athens
        statusAtWindowStart: EnumCourierStatus.OFFLINE,
        statusChanges,
        events,
        deliveries,
        compensations: [],
        deliveriesWithAnyJob: new Set(['del-midnight']),
        now: makeDate('2026-11-21T10:00:00.000Z'),
        recordedFrom: makeDate('2026-01-01T00:00:00.000Z'),
        shiftBreakMinutes: 30,
        currencyCode,
        timezone,
      }

      const result = buildWorkedShifts(input)

      // Money must be on 2026-11-19 (the accept day), NOT 2026-11-20!
      const day19 = result.days.find((d) => d.date === '2026-11-19')
      const day20 = result.days.find((d) => d.date === '2026-11-20')

      expect(day19).toBeDefined()
      expect(day19!.moneyCents).toBe(900) // 850 + 50

      expect(day20).toBeDefined()
      expect(day20!.moneyCents).toBe(0)
    })

    test('"added later" is true only for a compensation written after the shift ended, false while open, false for job in no shift (AC-2)', () => {
      // Shift 1: ended at 12:00 UTC (14:00 Athens).
      // Comp 1: written at 11:30 UTC (during shift) -> addedLater = false
      // Comp 2: written at 13:00 UTC (after shift ended) -> addedLater = true
      // Shift 2: open (endedAt is null)
      // Comp 3: written while shift is open -> addedLater = false
      // Job in no shift (del-no-shift)
      // Comp 4: compensation for job in no shift -> addedLater = false
      const statusChanges = [
        // Closed shift
        {
          id: 'sc-1',
          courierId,
          createdAt: makeDate('2026-11-20T08:00:00.000Z'),
          fromStatus: EnumCourierStatus.OFFLINE,
          toStatus: EnumCourierStatus.ONLINE,
          cause: EnumCourierStatusChangeCause.RIDER,
          adminUserId: null,
        },
        {
          id: 'sc-2',
          courierId,
          createdAt: makeDate('2026-11-20T12:00:00.000Z'), // Shift ended
          fromStatus: EnumCourierStatus.ONLINE,
          toStatus: EnumCourierStatus.OFFLINE,
          cause: EnumCourierStatusChangeCause.RIDER,
          adminUserId: null,
        },
        // Open shift
        {
          id: 'sc-3',
          courierId,
          createdAt: makeDate('2026-11-20T14:00:00.000Z'),
          fromStatus: EnumCourierStatus.OFFLINE,
          toStatus: EnumCourierStatus.ONLINE,
          cause: EnumCourierStatusChangeCause.RIDER,
          adminUserId: null,
        },
      ]

      const events = [
        // del-closed in Shift 1
        {
          id: 'ev-1',
          deliveryId: 'del-closed',
          type: EnumDeliveryEventType.ACCEPTED,
          oldStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
          courierId,
          occurredAt: makeDate('2026-11-20T09:00:00.000Z'),
          createdAt: makeDate('2026-11-20T09:00:00.000Z'),
        },
        {
          id: 'ev-2',
          deliveryId: 'del-closed',
          type: EnumDeliveryEventType.DROPPED_OFF,
          oldStatus: EnumDeliveryStatus.ON_THE_WAY,
          courierId: null,
          occurredAt: makeDate('2026-11-20T09:30:00.000Z'),
          createdAt: makeDate('2026-11-20T09:30:00.000Z'),
        },
        // del-open in Shift 2
        {
          id: 'ev-3',
          deliveryId: 'del-open',
          type: EnumDeliveryEventType.ACCEPTED,
          oldStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
          courierId,
          occurredAt: makeDate('2026-11-20T14:30:00.000Z'),
          createdAt: makeDate('2026-11-20T14:30:00.000Z'),
        },
        // del-noshift (zero-length job while offline between shifts: start === end at 13:00)
        {
          id: 'ev-4',
          deliveryId: 'del-noshift',
          type: EnumDeliveryEventType.ACCEPTED,
          oldStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
          courierId,
          occurredAt: makeDate('2026-11-20T13:00:00.000Z'),
          createdAt: makeDate('2026-11-20T13:00:00.000Z'),
        },
        {
          id: 'ev-5',
          deliveryId: 'del-noshift',
          type: EnumDeliveryEventType.DROPPED_OFF,
          oldStatus: EnumDeliveryStatus.ON_THE_WAY,
          courierId: null,
          occurredAt: makeDate('2026-11-20T13:00:00.000Z'),
          createdAt: makeDate('2026-11-20T13:00:00.000Z'),
        },
      ]

      const deliveries = [
        {
          id: 'del-closed',
          status: EnumDeliveryStatus.DROPPED_OFF,
          courierId,
          totalCompensation: 500,
          tips: 0,
          pickupName: 'Taverna',
        },
        {
          id: 'del-open',
          status: EnumDeliveryStatus.ACCEPTED,
          courierId,
          totalCompensation: 500,
          tips: 0,
          pickupName: 'Taverna',
        },
        {
          id: 'del-noshift',
          status: EnumDeliveryStatus.DROPPED_OFF,
          courierId,
          totalCompensation: 500,
          tips: 0,
          pickupName: 'Taverna',
        },
      ]

      const compensations = [
        // Comp 1: written at 11:30 (< shift endedAt 12:00) -> addedLater = false
        {
          id: 'comp-during-shift',
          courierId,
          deliveryId: 'del-closed',
          amount: 100,
          currencyCode,
          reason: EnumCourierCompensationReason.WAITING,
          waitMinutes: 10,
          settledAt: null,
          createdAt: makeDate('2026-11-20T11:30:00.000Z'),
        },
        // Comp 2: written at 13:00 (> shift endedAt 12:00) -> addedLater = true
        {
          id: 'comp-after-shift',
          courierId,
          deliveryId: 'del-closed',
          amount: 200,
          currencyCode,
          reason: EnumCourierCompensationReason.REVIEW,
          waitMinutes: null,
          settledAt: null,
          createdAt: makeDate('2026-11-20T13:00:00.000Z'),
        },
        // Comp 3: written while shift is open -> addedLater = false
        {
          id: 'comp-open-shift',
          courierId,
          deliveryId: 'del-open',
          amount: 150,
          currencyCode,
          reason: EnumCourierCompensationReason.WAITING,
          waitMinutes: 15,
          settledAt: null,
          createdAt: makeDate('2026-11-20T15:00:00.000Z'),
        },
        // Comp 4: for job in no shift -> addedLater = false
        {
          id: 'comp-noshift',
          courierId,
          deliveryId: 'del-noshift',
          amount: 300,
          currencyCode,
          reason: EnumCourierCompensationReason.REVIEW,
          waitMinutes: null,
          settledAt: null,
          createdAt: makeDate('2026-11-20T16:00:00.000Z'),
        },
      ]

      const input: WorkedShiftsInput = {
        courierId,
        windowStart: makeDate('2026-11-19T22:00:00.000Z'),
        windowEnd: makeDate('2026-11-20T18:00:00.000Z'),
        rangeStart: makeDate('2026-11-19T22:00:00.000Z'),
        rangeEnd: makeDate('2026-11-20T18:00:00.000Z'),
        statusAtWindowStart: EnumCourierStatus.OFFLINE,
        statusChanges,
        events,
        deliveries,
        compensations,
        deliveriesWithAnyJob: new Set(['del-closed', 'del-open', 'del-noshift']),
        now: makeDate('2026-11-20T18:00:00.000Z'),
        recordedFrom: makeDate('2026-01-01T00:00:00.000Z'),
        shiftBreakMinutes: 30,
        currencyCode,
        timezone,
      }

      const result = buildWorkedShifts(input)

      // Closed shift jobs
      const closedShift = result.shifts[0]!
      const closedJob = closedShift.jobs[0]!
      const comp1 = closedJob.compensations.find((c) => c.id === 'comp-during-shift')!
      const comp2 = closedJob.compensations.find((c) => c.id === 'comp-after-shift')!
      expect(comp1.addedLater).toBe(false)
      expect(comp2.addedLater).toBe(true)

      // Open shift jobs
      const openShift = result.shifts[1]!
      const openJob = openShift.jobs[0]!
      const comp3 = openJob.compensations.find((c) => c.id === 'comp-open-shift')!
      expect(comp3.addedLater).toBe(false)

      // Job in no shift
      expect(result.jobsInNoShift).toHaveLength(1)
      const noShiftJob = result.jobsInNoShift[0]!
      const comp4 = noShiftJob.compensations.find((c) => c.id === 'comp-noshift')!
      expect(comp4.addedLater).toBe(false)
    })
  })

  describe('Spec 0055 (AC-3): pay parity between admin-finished and rider-finished deliveries', () => {
    test('buildWorkedShifts and summarisePeriod give identical pay (totalCompensation + tips on accept day), droppedOff true and job duration for an admin finish from PICKED_UP as for a rider finish', () => {
      // Both deliveries are accepted at 21:45 UTC on 2026-12-01 (23:45 Athens time, 2026-12-01)
      // and delivered at 22:15 UTC (00:15 Athens time, 2026-12-02) to verify money stays on the accept day.
      // Admin recorded the finish 2 hours later (createdAt = 00:15 UTC), with deliveredAt (occurredAt) = 22:15 UTC.
      const acceptAt = makeDate('2026-12-01T21:45:00.000Z')
      const pickupAt = makeDate('2026-12-01T21:55:00.000Z')
      const deliveredAt = makeDate('2026-12-01T22:15:00.000Z')
      const adminRecordedAt = makeDate('2026-12-02T00:15:00.000Z')

      const sharedStatusChanges = [
        {
          id: 'sc-1',
          fromStatus: EnumCourierStatus.OFFLINE,
          toStatus: EnumCourierStatus.ONLINE,
          cause: EnumCourierStatusChangeCause.RIDER,
          adminUserId: null,
          createdAt: makeDate('2026-12-01T21:30:00.000Z'),
        },
        {
          id: 'sc-2',
          fromStatus: EnumCourierStatus.ONLINE,
          toStatus: EnumCourierStatus.OFFLINE,
          cause: EnumCourierStatusChangeCause.ADMIN,
          adminUserId: 'admin-1',
          createdAt: makeDate('2026-12-01T22:30:00.000Z'),
        },
      ]

      const makeInput = (
        deliveryId: string,
        dropOffEvent: { oldStatus: EnumDeliveryStatus; occurredAt: Date; createdAt: Date },
        extraEvents: Array<{
          id: string
          deliveryId: string
          type: EnumDeliveryEventType
          oldStatus: EnumDeliveryStatus
          courierId: string | null
          occurredAt: Date
          createdAt: Date
        }> = []
      ): WorkedShiftsInput => ({
        courierId,
        windowStart: makeDate('2026-12-01T20:00:00.000Z'),
        windowEnd: makeDate('2026-12-02T02:00:00.000Z'),
        rangeStart: makeDate('2026-11-30T22:00:00.000Z'),
        rangeEnd: makeDate('2026-12-02T22:00:00.000Z'),
        statusAtWindowStart: EnumCourierStatus.OFFLINE,
        statusChanges: sharedStatusChanges,
        events: [
          {
            id: 'ev-accept',
            deliveryId,
            type: EnumDeliveryEventType.ACCEPTED,
            oldStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
            courierId,
            occurredAt: acceptAt,
            createdAt: acceptAt,
          },
          {
            id: 'ev-pickup',
            deliveryId,
            type: EnumDeliveryEventType.PICKED_UP,
            oldStatus: EnumDeliveryStatus.DISPATCHED,
            courierId,
            occurredAt: pickupAt,
            createdAt: pickupAt,
          },
          ...extraEvents,
          {
            id: 'ev-dropoff',
            deliveryId,
            type: EnumDeliveryEventType.DROPPED_OFF,
            oldStatus: dropOffEvent.oldStatus,
            courierId: null,
            occurredAt: dropOffEvent.occurredAt,
            createdAt: dropOffEvent.createdAt,
          },
        ],
        deliveries: [
          {
            id: deliveryId,
            status: EnumDeliveryStatus.DROPPED_OFF,
            courierId,
            totalCompensation: 650,
            tips: 150,
            pickupName: 'Volos Grill',
            paidKm: 2.4,
          },
        ],
        // No CourierCompensation row is written for an admin finish (AC-3).
        compensations: [],
        deliveriesWithAnyJob: new Set([deliveryId]),
        now: makeDate('2026-12-02T02:00:00.000Z'),
        recordedFrom: makeDate('2026-01-01T00:00:00.000Z'),
        shiftBreakMinutes: 30,
        currencyCode,
        timezone,
      })

      // Rider path: arrived at drop off, then swiped delivered at deliveredAt
      const riderResult = buildWorkedShifts(
        makeInput(
          'del-rider-finish',
          {
            oldStatus: EnumDeliveryStatus.COURIER_ARRIVED_AT_DROPOFF_LOCATION,
            occurredAt: deliveredAt,
            createdAt: deliveredAt,
          },
          [
            {
              id: 'ev-arrived-dropoff',
              deliveryId: 'del-rider-finish',
              type: EnumDeliveryEventType.ARRIVED_AT_DROPOFF_LOCATION,
              oldStatus: EnumDeliveryStatus.PICKED_UP,
              courierId: null,
              occurredAt: makeDate('2026-12-01T22:13:00.000Z'),
              createdAt: makeDate('2026-12-01T22:13:00.000Z'),
            },
          ]
        )
      )

      // Admin path: straight from PICKED_UP to DROPPED_OFF, recorded 2 hours later with occurredAt = deliveredAt
      const adminResult = buildWorkedShifts(
        makeInput('del-admin-finish', {
          oldStatus: EnumDeliveryStatus.PICKED_UP,
          occurredAt: deliveredAt,
          createdAt: adminRecordedAt,
        })
      )

      const riderJobs = [...riderResult.shifts.flatMap((s) => s.jobs), ...riderResult.jobsInNoShift]
      const adminJobs = [...adminResult.shifts.flatMap((s) => s.jobs), ...adminResult.jobsInNoShift]
      expect(riderJobs).toHaveLength(1)
      expect(adminJobs).toHaveLength(1)

      // Both jobs are marked droppedOff with the exact same money (650 + 150 = 800) and end time (deliveredAt, not adminRecordedAt)
      expect(adminJobs[0]!.droppedOff).toBe(true)
      expect(adminJobs[0]!.droppedOff).toBe(riderJobs[0]!.droppedOff)
      expect(adminJobs[0]!.deliveryMoneyCents).toBe(800)
      expect(adminJobs[0]!.deliveryMoneyCents).toBe(riderJobs[0]!.deliveryMoneyCents)
      expect(adminJobs[0]!.endedAt).toEqual(deliveredAt)
      expect(adminJobs[0]!.endedAt).toEqual(riderJobs[0]!.endedAt)
      expect(adminJobs[0]!.compensations).toEqual([])

      // Money counts on the accept day in Athens time (2026-12-01), while job time splits across Athens midnight
      // (15 min on Dec 1 + 15 min on Dec 2 = 30 min total, not stretched to 00:15 UTC when admin recorded it)
      const riderAcceptDay = riderResult.days.find((d) => d.date === '2026-12-01')!
      const adminAcceptDay = adminResult.days.find((d) => d.date === '2026-12-01')!
      const riderNextDay = riderResult.days.find((d) => d.date === '2026-12-02')!
      const adminNextDay = adminResult.days.find((d) => d.date === '2026-12-02')!
      expect(adminAcceptDay.moneyCents).toBe(800)
      expect(adminAcceptDay.moneyCents).toBe(riderAcceptDay.moneyCents)
      expect(adminNextDay.moneyCents).toBe(0)
      expect(adminAcceptDay.jobSeconds).toBe(900)
      expect(adminAcceptDay.jobSeconds).toBe(riderAcceptDay.jobSeconds)
      expect(adminNextDay.jobSeconds).toBe(900)
      expect(adminNextDay.jobSeconds).toBe(riderNextDay.jobSeconds)

      // summarisePeriod gives the exact same summary figures (1800s total job time, 800c money, 1 drop off)
      const riderSummary = summarisePeriod(riderJobs, riderResult.days)
      const adminSummary = summarisePeriod(adminJobs, adminResult.days)
      expect(adminSummary).toEqual(riderSummary)
      expect(adminSummary.moneyCents).toBe(800)
      expect(adminSummary.jobSeconds).toBe(1800)
      expect(adminSummary.dropOffCount).toBe(1)
    })
  })

  describe('Row 299: endLabelOf through pairJobs, recordedFrom clamp, and unchanged figures', () => {
    const ev = (
      id: string,
      deliveryId: string,
      type: EnumDeliveryEventType,
      iso: string,
      extra: {
        courierId?: string | null
        oldStatus?: EnumDeliveryStatus
        createdAt?: Date
      } = {}
    ) => ({
      id,
      deliveryId,
      type,
      oldStatus: extra.oldStatus ?? EnumDeliveryStatus.ACCEPTED,
      courierId: extra.courierId === undefined ? courierId : extra.courierId,
      occurredAt: makeDate(iso),
      createdAt: extra.createdAt ?? makeDate(iso),
    })

    const del = (id: string, status: EnumDeliveryStatus, holder: string | null = null) => ({
      id,
      status,
      courierId: holder,
      totalCompensation: 500,
      tips: 0,
      pickupName: `Shop ${id}`,
    })

    test('pairJobs + endLabelOf: every row of the closing-events table from real event rows', () => {
      const deliveries = [
        del('d-drop', EnumDeliveryStatus.DROPPED_OFF, courierId),
        del('d-cancel-before', EnumDeliveryStatus.CANCELED, courierId),
        del('d-cancel-food-ret', EnumDeliveryStatus.CANCELED, courierId),
        del('d-cancel-food-not-ret', EnumDeliveryStatus.CANCELED, courierId),
        del('d-cancel-then-accept', EnumDeliveryStatus.ACCEPTED, 'courier-other'),
        del('d-cancel-no-return', EnumDeliveryStatus.CANCELED, null),
        del('d-removed', EnumDeliveryStatus.ASSIGNING_COURIER, null),
        del('d-handed-back', EnumDeliveryStatus.ASSIGNING_COURIER, null),
        del('d-reassigned', EnumDeliveryStatus.ACCEPTED, 'courier-other'),
        del('d-stop', EnumDeliveryStatus.ASSIGNING_COURIER, null),
        del('d-long-wait', EnumDeliveryStatus.ASSIGNING_COURIER, null),
        del('d-other-accept', EnumDeliveryStatus.ACCEPTED, 'courier-other'),
        del('d-failed', EnumDeliveryStatus.FAILED, courierId),
        del('d-own-accept-only', EnumDeliveryStatus.CANCELED, null),
        del('d-non-end-last', EnumDeliveryStatus.CANCELED, null),
        del('d-still-held', EnumDeliveryStatus.DISPATCHED, courierId),
      ]

      const events = [
        // 1. DROPPED_OFF -> null
        ev('e1a', 'd-drop', EnumDeliveryEventType.ACCEPTED, '2026-11-20T08:00:00Z'),
        ev('e1b', 'd-drop', EnumDeliveryEventType.DROPPED_OFF, '2026-11-20T08:20:00Z', { courierId: null }),
        // 2. CANCELED before pickup -> CANCELLED
        ev('e2a', 'd-cancel-before', EnumDeliveryEventType.ACCEPTED, '2026-11-20T08:30:00Z'),
        ev('e2b', 'd-cancel-before', EnumDeliveryEventType.CANCELED, '2026-11-20T08:35:00Z', {
          courierId: null,
          oldStatus: EnumDeliveryStatus.ACCEPTED,
        }),
        // 3a. CANCELED after pickup + FOOD_RETURNED -> CANCELLED_AFTER_PICKUP
        ev('e3a', 'd-cancel-food-ret', EnumDeliveryEventType.ACCEPTED, '2026-11-20T08:40:00Z'),
        ev('e3b', 'd-cancel-food-ret', EnumDeliveryEventType.CANCELED, '2026-11-20T08:45:00Z', {
          courierId: null,
          oldStatus: EnumDeliveryStatus.PICKED_UP,
        }),
        ev('e3c', 'd-cancel-food-ret', EnumDeliveryEventType.FOOD_RETURNED, '2026-11-20T08:50:00Z', {
          courierId: null,
        }),
        // 3b. CANCELED after pickup + FOOD_NOT_RETURNED -> CANCELLED_AFTER_PICKUP
        ev('e4a', 'd-cancel-food-not-ret', EnumDeliveryEventType.ACCEPTED, '2026-11-20T08:55:00Z'),
        ev('e4b', 'd-cancel-food-not-ret', EnumDeliveryEventType.CANCELED, '2026-11-20T09:00:00Z', {
          courierId: null,
          oldStatus: EnumDeliveryStatus.ON_THE_WAY,
        }),
        ev('e4c', 'd-cancel-food-not-ret', EnumDeliveryEventType.FOOD_NOT_RETURNED, '2026-11-20T09:05:00Z', {
          courierId: null,
        }),
        // 3c. CANCELED after pickup + another ACCEPTED -> CANCELLED_AFTER_PICKUP wins over ACCEPTED
        ev('e5a', 'd-cancel-then-accept', EnumDeliveryEventType.ACCEPTED, '2026-11-20T09:10:00Z'),
        ev('e5b', 'd-cancel-then-accept', EnumDeliveryEventType.CANCELED, '2026-11-20T09:15:00Z', {
          courierId: null,
          oldStatus: EnumDeliveryStatus.PICKED_UP,
        }),
        ev('e5c', 'd-cancel-then-accept', EnumDeliveryEventType.ACCEPTED, '2026-11-20T09:20:00Z', {
          courierId: 'courier-other',
        }),
        // 3d. CANCELED after pickup + no return answer -> CANCELLED_AFTER_PICKUP
        ev('e6a', 'd-cancel-no-return', EnumDeliveryEventType.ACCEPTED, '2026-11-20T09:25:00Z'),
        ev('e6b', 'd-cancel-no-return', EnumDeliveryEventType.CANCELED, '2026-11-20T09:30:00Z', {
          courierId: null,
          oldStatus: EnumDeliveryStatus.PICKED_UP,
        }),
        // 4. REMOVAL_APPROVED -> REMOVED
        ev('e7a', 'd-removed', EnumDeliveryEventType.ACCEPTED, '2026-11-20T09:35:00Z'),
        ev('e7b', 'd-removed', EnumDeliveryEventType.REMOVAL_APPROVED, '2026-11-20T09:40:00Z'),
        // 5. HANDED_BACK -> HANDED_BACK
        ev('e8a', 'd-handed-back', EnumDeliveryEventType.ACCEPTED, '2026-11-20T09:45:00Z'),
        ev('e8b', 'd-handed-back', EnumDeliveryEventType.HANDED_BACK, '2026-11-20T09:50:00Z'),
        // 6. REASSIGNED -> REASSIGNED
        ev('e9a', 'd-reassigned', EnumDeliveryEventType.ACCEPTED, '2026-11-20T09:55:00Z'),
        ev('e9b', 'd-reassigned', EnumDeliveryEventType.REASSIGNED, '2026-11-20T10:00:00Z'),
        // 7. RETURNED_TO_WAITING -> BACK_TO_WAITING
        ev('e10a', 'd-stop', EnumDeliveryEventType.ACCEPTED, '2026-11-20T10:05:00Z'),
        ev('e10b', 'd-stop', EnumDeliveryEventType.RETURNED_TO_WAITING, '2026-11-20T10:15:00Z'),
        // 8. WAIT_UNDISPATCHED -> BACK_TO_WAITING
        ev('e11a', 'd-long-wait', EnumDeliveryEventType.ACCEPTED, '2026-11-20T10:20:00Z'),
        ev('e11b', 'd-long-wait', EnumDeliveryEventType.WAIT_UNDISPATCHED, '2026-11-20T10:35:00Z'),
        // 9. Another rider ACCEPTED -> REASSIGNED
        ev('e12a', 'd-other-accept', EnumDeliveryEventType.ACCEPTED, '2026-11-20T10:40:00Z'),
        ev('e12b', 'd-other-accept', EnumDeliveryEventType.ACCEPTED, '2026-11-20T10:50:00Z', {
          courierId: 'courier-other',
        }),
        // 10. FAILED -> FAILED
        ev('e13a', 'd-failed', EnumDeliveryEventType.ACCEPTED, '2026-11-20T10:55:00Z'),
        ev('e13b', 'd-failed', EnumDeliveryEventType.FAILED, '2026-11-20T11:05:00Z', { courierId: null }),
        // 11. No end on record, last event is the job's own accept -> ENDED (and endCreatedAt === acceptCreatedAt)
        ev('e14a', 'd-own-accept-only', EnumDeliveryEventType.ACCEPTED, '2026-11-20T11:10:00Z'),
        // 12. No end on record, last event is a non-end event (a pay event) -> ENDED
        ev('e15a', 'd-non-end-last', EnumDeliveryEventType.ACCEPTED, '2026-11-20T11:15:00Z'),
        ev('e15b', 'd-non-end-last', EnumDeliveryEventType.COURIER_PAID_FOR_CANCELLATION, '2026-11-20T11:25:00Z'),
        // 13. Still held -> IN_PROGRESS
        ev('e16a', 'd-still-held', EnumDeliveryEventType.ACCEPTED, '2026-11-20T11:30:00Z'),
      ]

      const paired = pairJobs(courierId, events, deliveries, null)
      const labelById = Object.fromEntries(paired.map((job) => [job.deliveryId, endLabelOf(job)]))

      expect(labelById).toEqual({
        'd-drop': null,
        'd-cancel-before': EnumJobEndLabel.CANCELLED,
        'd-cancel-food-ret': EnumJobEndLabel.CANCELLED_AFTER_PICKUP,
        'd-cancel-food-not-ret': EnumJobEndLabel.CANCELLED_AFTER_PICKUP,
        'd-cancel-then-accept': EnumJobEndLabel.CANCELLED_AFTER_PICKUP,
        'd-cancel-no-return': EnumJobEndLabel.CANCELLED_AFTER_PICKUP,
        'd-removed': EnumJobEndLabel.REMOVED,
        'd-handed-back': EnumJobEndLabel.HANDED_BACK,
        'd-reassigned': EnumJobEndLabel.REASSIGNED,
        'd-stop': EnumJobEndLabel.BACK_TO_WAITING,
        'd-long-wait': EnumJobEndLabel.BACK_TO_WAITING,
        'd-other-accept': EnumJobEndLabel.REASSIGNED,
        'd-failed': EnumJobEndLabel.FAILED,
        'd-own-accept-only': EnumJobEndLabel.ENDED,
        'd-non-end-last': EnumJobEndLabel.ENDED,
        'd-still-held': EnumJobEndLabel.IN_PROGRESS,
      })

      // Own-accept-only job closes on its own accept event (same start and end, same createdAt).
      const ownOnly = paired.find((j) => j.deliveryId === 'd-own-accept-only')!
      expect(ownOnly.endEventType).toBe(EnumDeliveryEventType.ACCEPTED)
      expect(ownOnly.endCreatedAt).toBe(ownOnly.acceptCreatedAt)
      expect(ownOnly.end).toBe(ownOnly.start)
    })

    test('recordedFrom clamp does not turn ENDED into REASSIGNED, nor another rider accept into ENDED', () => {
      const recordedFrom = makeDate('2026-11-20T10:00:00Z')
      const deliveries = [
        // Own accept received before recordedFrom (clock skew: occurredAt at floor): still ENDED, never REASSIGNED.
        del('d-clamped-own', EnumDeliveryStatus.CANCELED, null),
        // Accept before recordedFrom, closed by a non-end event after recordedFrom: clamped start, still ENDED.
        del('d-clamped-non-end', EnumDeliveryStatus.CANCELED, null),
        // Accept before recordedFrom, closed by another rider's accept after recordedFrom: clamped start, still REASSIGNED.
        del('d-clamped-other', EnumDeliveryStatus.ACCEPTED, 'courier-other'),
        // Another rider accepted with occurredAt earlier than this rider's accept (clock skew): end === start, but
        // different createdAt, so it must still read REASSIGNED rather than ENDED.
        del('d-skew-other', EnumDeliveryStatus.ACCEPTED, 'courier-other'),
      ]

      const events = [
        ev('c1', 'd-clamped-own', EnumDeliveryEventType.ACCEPTED, '2026-11-20T10:00:00Z', {
          createdAt: makeDate('2026-11-20T09:55:00Z'),
        }),
        ev('c2a', 'd-clamped-non-end', EnumDeliveryEventType.ACCEPTED, '2026-11-20T09:50:00Z'),
        ev('c2b', 'd-clamped-non-end', EnumDeliveryEventType.COURIER_PAID_FOR_CANCELLATION, '2026-11-20T10:10:00Z'),
        ev('c3a', 'd-clamped-other', EnumDeliveryEventType.ACCEPTED, '2026-11-20T09:50:00Z'),
        ev('c3b', 'd-clamped-other', EnumDeliveryEventType.ACCEPTED, '2026-11-20T10:10:00Z', {
          courierId: 'courier-other',
        }),
        ev('c4a', 'd-skew-other', EnumDeliveryEventType.ACCEPTED, '2026-11-20T10:20:00Z'),
        ev('c4b', 'd-skew-other', EnumDeliveryEventType.ACCEPTED, '2026-11-20T10:15:00Z', {
          courierId: 'courier-other',
          createdAt: makeDate('2026-11-20T10:25:00Z'),
        }),
      ]

      const paired = pairJobs(courierId, events, deliveries, recordedFrom)
      const byId = new Map(paired.map((job) => [job.deliveryId, job]))

      expect(endLabelOf(byId.get('d-clamped-own')!)).toBe(EnumJobEndLabel.ENDED)
      expect(endLabelOf(byId.get('d-clamped-non-end')!)).toBe(EnumJobEndLabel.ENDED)
      expect(byId.get('d-clamped-non-end')!.start).toBe(recordedFrom.getTime())
      expect(endLabelOf(byId.get('d-clamped-other')!)).toBe(EnumJobEndLabel.REASSIGNED)
      expect(byId.get('d-clamped-other')!.start).toBe(recordedFrom.getTime())
      expect(endLabelOf(byId.get('d-skew-other')!)).toBe(EnumJobEndLabel.REASSIGNED)
      expect(byId.get('d-skew-other')!.end).toBe(byId.get('d-skew-other')!.start)
    })

    test('figures are unchanged for a day with a drop off, a stop return, a long wait and an own-accept-only job', () => {
      // One 4-hour shift (10:00 to 14:00 Athens = 08:00 to 12:00 UTC) holding four jobs:
      //  - del-delivered: 30 min (1800s), 5 min pickup wait (300s), 3.0 km, pay 500 + tips 100 = 600c
      //  - del-stop: 15 min (900s), RETURNED_TO_WAITING -> BACK_TO_WAITING, dispatch stop pay 150c
      //  - del-long-wait: 20 min (1200s), WAIT_UNDISPATCHED -> BACK_TO_WAITING, 10 min paid wait (600s) + 200c
      //  - del-own-accept-only: 0 min (0s), only event is own accept -> ENDED, 0c
      const statusChanges = [
        {
          id: 'sc-fig-1',
          courierId,
          createdAt: makeDate('2026-11-20T08:00:00Z'),
          fromStatus: EnumCourierStatus.OFFLINE,
          toStatus: EnumCourierStatus.ONLINE,
          cause: EnumCourierStatusChangeCause.RIDER,
          adminUserId: null,
        },
        {
          id: 'sc-fig-2',
          courierId,
          createdAt: makeDate('2026-11-20T12:00:00Z'),
          fromStatus: EnumCourierStatus.ONLINE,
          toStatus: EnumCourierStatus.OFFLINE,
          cause: EnumCourierStatusChangeCause.RIDER,
          adminUserId: null,
        },
      ]

      const events = [
        ev('f1a', 'del-delivered', EnumDeliveryEventType.ACCEPTED, '2026-11-20T08:10:00Z'),
        ev('f1b', 'del-delivered', EnumDeliveryEventType.ARRIVED_AT_PICKUP_LOCATION, '2026-11-20T08:15:00Z', {
          courierId: null,
        }),
        ev('f1c', 'del-delivered', EnumDeliveryEventType.PICKED_UP, '2026-11-20T08:20:00Z', { courierId: null }),
        ev('f1d', 'del-delivered', EnumDeliveryEventType.DROPPED_OFF, '2026-11-20T08:40:00Z', { courierId: null }),
        ev('f2a', 'del-stop', EnumDeliveryEventType.ACCEPTED, '2026-11-20T09:00:00Z'),
        ev('f2b', 'del-stop', EnumDeliveryEventType.RETURNED_TO_WAITING, '2026-11-20T09:15:00Z'),
        ev('f3a', 'del-long-wait', EnumDeliveryEventType.ACCEPTED, '2026-11-20T09:30:00Z'),
        ev('f3b', 'del-long-wait', EnumDeliveryEventType.ARRIVED_AT_PICKUP_LOCATION, '2026-11-20T09:35:00Z', {
          courierId: null,
        }),
        ev('f3c', 'del-long-wait', EnumDeliveryEventType.WAIT_UNDISPATCHED, '2026-11-20T09:50:00Z'),
        ev('f4a', 'del-own-accept-only', EnumDeliveryEventType.ACCEPTED, '2026-11-20T10:30:00Z'),
      ]

      const deliveries = [
        {
          id: 'del-delivered',
          status: EnumDeliveryStatus.DROPPED_OFF,
          courierId,
          totalCompensation: 500,
          tips: 100,
          pickupName: 'Taverna',
          paidKm: 3.0,
        },
        {
          id: 'del-stop',
          status: EnumDeliveryStatus.ASSIGNING_COURIER,
          courierId: null,
          totalCompensation: 400,
          tips: 0,
          pickupName: 'Stop Shop',
          paidKm: 2.0,
        },
        {
          id: 'del-long-wait',
          status: EnumDeliveryStatus.ASSIGNING_COURIER,
          courierId: null,
          totalCompensation: 450,
          tips: 0,
          pickupName: 'Slow Kitchen',
          paidKm: 1.5,
        },
        {
          id: 'del-own-accept-only',
          status: EnumDeliveryStatus.CANCELED,
          courierId: null,
          totalCompensation: 300,
          tips: 0,
          pickupName: 'Quiet Cafe',
          paidKm: 4.0,
        },
      ]

      const compensations = [
        {
          id: 'comp-stop',
          courierId,
          deliveryId: 'del-stop',
          amount: 150,
          currencyCode,
          reason: EnumCourierCompensationReason.DISPATCH_STOP,
          waitMinutes: null,
          settledAt: null,
          createdAt: makeDate('2026-11-20T09:15:05Z'),
        },
        {
          id: 'comp-wait',
          courierId,
          deliveryId: 'del-long-wait',
          amount: 200,
          currencyCode,
          reason: EnumCourierCompensationReason.WAITING,
          waitMinutes: 10,
          settledAt: null,
          createdAt: makeDate('2026-11-20T09:50:05Z'),
        },
      ]

      const result = buildWorkedShifts({
        courierId,
        now: makeDate('2026-11-20T15:00:00Z'),
        windowStart: makeDate('2026-11-19T22:00:00Z'),
        windowEnd: makeDate('2026-11-20T22:00:00Z'),
        rangeStart: makeDate('2026-11-19T22:00:00Z'),
        rangeEnd: makeDate('2026-11-20T22:00:00Z'),
        statusAtWindowStart: EnumCourierStatus.OFFLINE,
        statusChanges,
        events,
        deliveries,
        compensations,
        deliveriesWithAnyJob: new Set(deliveries.map((d) => d.id)),
        recordedFrom: makeDate('2026-01-01T00:00:00Z'),
        shiftBreakMinutes: 30,
        currencyCode,
        timezone,
      })

      expect(result.shifts).toHaveLength(1)
      const jobs = result.shifts[0]!.jobs
      expect(jobs).toHaveLength(4)

      const minutesOf = (j: (typeof jobs)[number]) =>
        Math.round(((j.endedAt?.getTime() ?? 0) - j.acceptedAt.getTime()) / 60000)

      expect(
        jobs.map((j) => ({
          id: j.deliveryId,
          endLabel: j.endLabel,
          minutes: minutesOf(j),
          money: jobMoneyCents(j),
          pickupWaitSeconds: j.pickupWaitSeconds,
          paidWaitSeconds: j.paidWaitSeconds,
        }))
      ).toEqual([
        {
          id: 'del-delivered',
          endLabel: null,
          minutes: 30,
          money: 600,
          pickupWaitSeconds: 300,
          paidWaitSeconds: 0,
        },
        {
          id: 'del-stop',
          endLabel: EnumJobEndLabel.BACK_TO_WAITING,
          minutes: 15,
          money: 150,
          pickupWaitSeconds: null,
          paidWaitSeconds: 0,
        },
        {
          id: 'del-long-wait',
          endLabel: EnumJobEndLabel.BACK_TO_WAITING,
          minutes: 20,
          money: 200,
          pickupWaitSeconds: null,
          paidWaitSeconds: 600,
        },
        {
          id: 'del-own-accept-only',
          endLabel: EnumJobEndLabel.ENDED,
          minutes: 0,
          money: 0,
          pickupWaitSeconds: null,
          paidWaitSeconds: 0,
        },
      ])

      // Pin the day's sums and period figures: changing the labels must not move any number.
      expect(result.days).toHaveLength(1)
      const day = result.days[0]!
      expect(day.workSeconds).toBe(14400)
      expect(day.jobSeconds).toBe(3300)
      expect(day.paidWaitSeconds).toBe(600)
      expect(day.unpaidSeconds).toBe(10500)
      expect(day.moneyCents).toBe(950)
      expect(day.unlinkedMoneyCents).toBe(0)
      expect(day.noJobMoneyCents).toBe(0)
      expect(day.centsPerHour).toBe(238)

      const summary = summarisePeriod(jobs, result.days)
      expect(summary).toEqual({
        workSeconds: 14400,
        jobSeconds: 3300,
        paidWaitSeconds: 600,
        unpaidSeconds: 10500,
        moneyCents: 950,
        unlinkedMoneyCents: 0,
        noJobMoneyCents: 0,
        centsPerHour: 238,
        activeCentsPerHour: 877,
        paidKm: 3.0,
        centsPerPaidKm: 200,
        medianPickupWaitSeconds: 300,
        pickupWaitCount: 1,
        dropOffCount: 1,
      })
    })
  })
})

import { EnumDeliveryStatus, EnumDeliveryEventType } from '@prisma/types'
import { STATE_MACHINE, DELIVERY_ONGOING_STATUSES, DELIVERY_PICKED_UP_STATUSES } from './stateMachine'

describe('stateMachine', () => {
  // Test Plan Case 1: Equivalence between DELIVERY_ONGOING_STATUSES and REASSIGNED transition in STATE_MACHINE
  test('allows REASSIGNED transition to ASSIGNING_COURIER if and only if status is in DELIVERY_ONGOING_STATUSES', () => {
    const allStatuses = Object.values(EnumDeliveryStatus)

    for (const status of allStatuses) {
      const transition = STATE_MACHINE[status]?.on?.[EnumDeliveryEventType.REASSIGNED]
      const isOngoing = DELIVERY_ONGOING_STATUSES.includes(status)

      if (isOngoing) {
        // Ongoing status must transition to ASSIGNING_COURIER on REASSIGNED
        expect(transition).toBe(EnumDeliveryStatus.ASSIGNING_COURIER)
      } else {
        // Non-ongoing status must NOT have a REASSIGNED transition
        expect(transition).toBeUndefined()
      }
    }
  })

  // Test Plan Case 2: Terminal statuses remain terminal
  test('ensures terminal statuses DROPPED_OFF and FAILED have empty transition maps', () => {
    // DROPPED_OFF is terminal and should accept no new event transitions
    expect(STATE_MACHINE[EnumDeliveryStatus.DROPPED_OFF].on).toEqual({})

    // FAILED is terminal and should accept no new event transitions
    expect(STATE_MACHINE[EnumDeliveryStatus.FAILED].on).toEqual({})
  })

  // Test Plan Case 3: Specific non-ongoing statuses have no REASSIGNED transition
  test('explicitly verifies CREATED, ASSIGNING_COURIER, and CANCELED have no REASSIGNED transition', () => {
    expect(STATE_MACHINE[EnumDeliveryStatus.CREATED].on[EnumDeliveryEventType.REASSIGNED]).toBeUndefined()
    expect(STATE_MACHINE[EnumDeliveryStatus.ASSIGNING_COURIER].on[EnumDeliveryEventType.REASSIGNED]).toBeUndefined()
    expect(STATE_MACHINE[EnumDeliveryStatus.CANCELED].on[EnumDeliveryEventType.REASSIGNED]).toBeUndefined()
  })

  // Test Plan Case 4: Scope row 62 - Busy riders get no second offer: shared definition pinning
  test('pins DELIVERY_ONGOING_STATUSES to exactly the six active statuses against EnumDeliveryStatus', () => {
    const expectedOngoingStatuses: EnumDeliveryStatus[] = [
      EnumDeliveryStatus.ACCEPTED,
      EnumDeliveryStatus.DISPATCHED,
      EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION,
      EnumDeliveryStatus.PICKED_UP,
      EnumDeliveryStatus.ON_THE_WAY,
      EnumDeliveryStatus.COURIER_ARRIVED_AT_DROPOFF_LOCATION,
    ]

    const expectedNonOngoingStatuses: EnumDeliveryStatus[] = [
      EnumDeliveryStatus.CREATED,
      EnumDeliveryStatus.ASSIGNING_COURIER,
      EnumDeliveryStatus.DROPPED_OFF,
      EnumDeliveryStatus.CANCELED,
      EnumDeliveryStatus.FAILED,
    ]

    // 1. Must contain exactly the 6 active statuses
    expect([...DELIVERY_ONGOING_STATUSES].sort()).toEqual([...expectedOngoingStatuses].sort())
    expect(DELIVERY_ONGOING_STATUSES).toHaveLength(6)

    // 2. Finished, cancelled, and pre-assignment statuses must not be present
    for (const nonOngoingStatus of expectedNonOngoingStatuses) {
      expect(DELIVERY_ONGOING_STATUSES).not.toContain(nonOngoingStatus)
    }

    // 3. Complete partition of EnumDeliveryStatus: every status is accounted for with no overlap
    const allEnumStatuses = Object.values(EnumDeliveryStatus)
    const combined = [...expectedOngoingStatuses, ...expectedNonOngoingStatuses]
    expect(allEnumStatuses.sort()).toEqual(combined.sort())
  })

  // Test Plan Case 5: Spec 0002 offer expiry self-transitions in ASSIGNING_COURIER
  test('keeps delivery in ASSIGNING_COURIER on OFFERED, OFFER_EXPIRED, and NO_COURIER_AVAILABLE', () => {
    const offerEvents = [
      EnumDeliveryEventType.OFFERED,
      EnumDeliveryEventType.OFFER_EXPIRED,
      EnumDeliveryEventType.NO_COURIER_AVAILABLE,
    ]

    for (const eventType of offerEvents) {
      // 1. Transition within ASSIGNING_COURIER stays in ASSIGNING_COURIER
      expect(STATE_MACHINE[EnumDeliveryStatus.ASSIGNING_COURIER].on[eventType]).toBe(
        EnumDeliveryStatus.ASSIGNING_COURIER
      )

      // 2. No other status allows these events
      for (const status of Object.values(EnumDeliveryStatus)) {
        if (status !== EnumDeliveryStatus.ASSIGNING_COURIER) {
          expect(STATE_MACHINE[status].on[eventType]).toBeUndefined()
        }
      }
    }
  })

  // Spec 0014: Dispatch stop - RETURNED_TO_WAITING before pickup
  test('allows RETURNED_TO_WAITING transition to ASSIGNING_COURIER from ACCEPTED, DISPATCHED, COURIER_ARRIVED_AT_PICKUP_LOCATION, and from nowhere else', () => {
    const allowedStatuses: EnumDeliveryStatus[] = [
      EnumDeliveryStatus.ACCEPTED,
      EnumDeliveryStatus.DISPATCHED,
      EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION,
    ]

    for (const status of Object.values(EnumDeliveryStatus)) {
      const transition = STATE_MACHINE[status]?.on?.[EnumDeliveryEventType.RETURNED_TO_WAITING]
      if (allowedStatuses.includes(status)) {
        expect(transition).toBe(EnumDeliveryStatus.ASSIGNING_COURIER)
      } else {
        expect(transition).toBeUndefined()
      }
    }
  })

  // Spec 0020: Auto accept and hand back - HANDED_BACK from ACCEPTED and DISPATCHED to ASSIGNING_COURIER (AC-6)
  test('allows HANDED_BACK transition to ASSIGNING_COURIER from ACCEPTED and DISPATCHED, and from nowhere else', () => {
    const allowedStatuses: EnumDeliveryStatus[] = [
      EnumDeliveryStatus.ACCEPTED,
      EnumDeliveryStatus.DISPATCHED,
    ]

    for (const status of Object.values(EnumDeliveryStatus)) {
      const transition = STATE_MACHINE[status]?.on?.[EnumDeliveryEventType.HANDED_BACK]
      if (allowedStatuses.includes(status)) {
        expect(transition).toBe(EnumDeliveryStatus.ASSIGNING_COURIER)
      } else {
        expect(transition).toBeUndefined()
      }
    }
  })

  // Spec 0055 (AC-1, AC-6): DROPPED_OFF is legal from PICKED_UP, ON_THE_WAY and COURIER_ARRIVED_AT_DROPOFF_LOCATION,
  // and STATE_MACHINE equals the previous table plus that single PICKED_UP -> DROPPED_OFF line.
  test('allows DROPPED_OFF from DELIVERY_PICKED_UP_STATUSES (including PICKED_UP) and from nowhere else (Spec 0055, AC-1, AC-6)', () => {
    expect([...DELIVERY_PICKED_UP_STATUSES].sort()).toEqual(
      [
        EnumDeliveryStatus.PICKED_UP,
        EnumDeliveryStatus.ON_THE_WAY,
        EnumDeliveryStatus.COURIER_ARRIVED_AT_DROPOFF_LOCATION,
      ].sort()
    )

    for (const status of Object.values(EnumDeliveryStatus)) {
      const transition = STATE_MACHINE[status]?.on?.[EnumDeliveryEventType.DROPPED_OFF]
      if (DELIVERY_PICKED_UP_STATUSES.includes(status)) {
        expect(transition).toBe(EnumDeliveryStatus.DROPPED_OFF)
      } else {
        expect(transition).toBeUndefined()
      }
    }
  })

  // Spec 0058 (AC-1, AC-10): OFFER_WITHDRAWN is legal only in ASSIGNING_COURIER -> ASSIGNING_COURIER.
  test('allows OFFER_WITHDRAWN self-transition in ASSIGNING_COURIER and from nowhere else (Spec 0058)', () => {
    expect(STATE_MACHINE[EnumDeliveryStatus.ASSIGNING_COURIER].on[EnumDeliveryEventType.OFFER_WITHDRAWN]).toBe(
      EnumDeliveryStatus.ASSIGNING_COURIER
    )

    for (const status of Object.values(EnumDeliveryStatus)) {
      if (status !== EnumDeliveryStatus.ASSIGNING_COURIER) {
        expect(STATE_MACHINE[status].on[EnumDeliveryEventType.OFFER_WITHDRAWN]).toBeUndefined()
      }
    }
  })

  test('STATE_MACHINE equals the previous table plus exactly ASSIGNING_COURIER -> OFFER_WITHDRAWN -> ASSIGNING_COURIER (Spec 0058)', () => {
    // Full snapshot of STATE_MACHINE so any unintended added or removed line anywhere in the table fails this test.
    expect(STATE_MACHINE).toEqual({
      [EnumDeliveryStatus.CREATED]: {
        on: {
          [EnumDeliveryEventType.CREATED]: EnumDeliveryStatus.ASSIGNING_COURIER,
          [EnumDeliveryEventType.CANCELED]: EnumDeliveryStatus.CANCELED,
          [EnumDeliveryEventType.FAILED]: EnumDeliveryStatus.FAILED,
        },
      },
      [EnumDeliveryStatus.ASSIGNING_COURIER]: {
        on: {
          [EnumDeliveryEventType.DISPATCHED]: EnumDeliveryStatus.DISPATCHED,
          [EnumDeliveryEventType.ACCEPTED]: EnumDeliveryStatus.ACCEPTED,
          [EnumDeliveryEventType.REJECTED]: EnumDeliveryStatus.ASSIGNING_COURIER,
          [EnumDeliveryEventType.OFFERED]: EnumDeliveryStatus.ASSIGNING_COURIER,
          [EnumDeliveryEventType.OFFER_EXPIRED]: EnumDeliveryStatus.ASSIGNING_COURIER,
          [EnumDeliveryEventType.OFFER_WITHDRAWN]: EnumDeliveryStatus.ASSIGNING_COURIER,
          [EnumDeliveryEventType.NO_COURIER_AVAILABLE]: EnumDeliveryStatus.ASSIGNING_COURIER,
          [EnumDeliveryEventType.CANCELED]: EnumDeliveryStatus.CANCELED,
          [EnumDeliveryEventType.FAILED]: EnumDeliveryStatus.FAILED,
        },
      },
      [EnumDeliveryStatus.ACCEPTED]: {
        on: {
          [EnumDeliveryEventType.DISPATCHED]: EnumDeliveryStatus.DISPATCHED,
          [EnumDeliveryEventType.PICKED_UP]: EnumDeliveryStatus.PICKED_UP,
          [EnumDeliveryEventType.CANCELED]: EnumDeliveryStatus.CANCELED,
          [EnumDeliveryEventType.FAILED]: EnumDeliveryStatus.FAILED,
          [EnumDeliveryEventType.REASSIGNED]: EnumDeliveryStatus.ASSIGNING_COURIER,
          [EnumDeliveryEventType.RETURNED_TO_WAITING]: EnumDeliveryStatus.ASSIGNING_COURIER,
          [EnumDeliveryEventType.HANDED_BACK]: EnumDeliveryStatus.ASSIGNING_COURIER,
          [EnumDeliveryEventType.REMOVAL_APPROVED]: EnumDeliveryStatus.ASSIGNING_COURIER,
        },
      },
      [EnumDeliveryStatus.DISPATCHED]: {
        on: {
          [EnumDeliveryEventType.PICKED_UP]: EnumDeliveryStatus.PICKED_UP,
          [EnumDeliveryEventType.CANCELED]: EnumDeliveryStatus.CANCELED,
          [EnumDeliveryEventType.FAILED]: EnumDeliveryStatus.FAILED,
          [EnumDeliveryEventType.ARRIVED_AT_PICKUP_LOCATION]: EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION,
          [EnumDeliveryEventType.REASSIGNED]: EnumDeliveryStatus.ASSIGNING_COURIER,
          [EnumDeliveryEventType.RETURNED_TO_WAITING]: EnumDeliveryStatus.ASSIGNING_COURIER,
          [EnumDeliveryEventType.HANDED_BACK]: EnumDeliveryStatus.ASSIGNING_COURIER,
          [EnumDeliveryEventType.REMOVAL_APPROVED]: EnumDeliveryStatus.ASSIGNING_COURIER,
        },
      },
      [EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION]: {
        on: {
          [EnumDeliveryEventType.WAIT_UNDISPATCHED]: EnumDeliveryStatus.ASSIGNING_COURIER,
          [EnumDeliveryEventType.REMOVAL_APPROVED]: EnumDeliveryStatus.ASSIGNING_COURIER,
          [EnumDeliveryEventType.PICKED_UP]: EnumDeliveryStatus.PICKED_UP,
          [EnumDeliveryEventType.CANCELED]: EnumDeliveryStatus.CANCELED,
          [EnumDeliveryEventType.FAILED]: EnumDeliveryStatus.FAILED,
          [EnumDeliveryEventType.REASSIGNED]: EnumDeliveryStatus.ASSIGNING_COURIER,
          [EnumDeliveryEventType.RETURNED_TO_WAITING]: EnumDeliveryStatus.ASSIGNING_COURIER,
        },
      },
      [EnumDeliveryStatus.PICKED_UP]: {
        on: {
          [EnumDeliveryEventType.ON_THE_WAY]: EnumDeliveryStatus.ON_THE_WAY,
          [EnumDeliveryEventType.DROPPED_OFF]: EnumDeliveryStatus.DROPPED_OFF,
          [EnumDeliveryEventType.CANCELED]: EnumDeliveryStatus.CANCELED,
          [EnumDeliveryEventType.FAILED]: EnumDeliveryStatus.FAILED,
          [EnumDeliveryEventType.ARRIVED_AT_DROPOFF_LOCATION]: EnumDeliveryStatus.COURIER_ARRIVED_AT_DROPOFF_LOCATION,
          [EnumDeliveryEventType.REASSIGNED]: EnumDeliveryStatus.ASSIGNING_COURIER,
        },
      },
      [EnumDeliveryStatus.ON_THE_WAY]: {
        on: {
          [EnumDeliveryEventType.DROPPED_OFF]: EnumDeliveryStatus.DROPPED_OFF,
          [EnumDeliveryEventType.CANCELED]: EnumDeliveryStatus.CANCELED,
          [EnumDeliveryEventType.FAILED]: EnumDeliveryStatus.FAILED,
          [EnumDeliveryEventType.ARRIVED_AT_DROPOFF_LOCATION]: EnumDeliveryStatus.COURIER_ARRIVED_AT_DROPOFF_LOCATION,
          [EnumDeliveryEventType.REASSIGNED]: EnumDeliveryStatus.ASSIGNING_COURIER,
        },
      },
      [EnumDeliveryStatus.COURIER_ARRIVED_AT_DROPOFF_LOCATION]: {
        on: {
          [EnumDeliveryEventType.DROPPED_OFF]: EnumDeliveryStatus.DROPPED_OFF,
          [EnumDeliveryEventType.CANCELED]: EnumDeliveryStatus.CANCELED,
          [EnumDeliveryEventType.FAILED]: EnumDeliveryStatus.FAILED,
          [EnumDeliveryEventType.REASSIGNED]: EnumDeliveryStatus.ASSIGNING_COURIER,
        },
      },
      [EnumDeliveryStatus.DROPPED_OFF]: { on: {} },
      [EnumDeliveryStatus.CANCELED]: {
        on: {
          [EnumDeliveryEventType.FAILED]: EnumDeliveryStatus.FAILED,
        },
      },
      [EnumDeliveryStatus.FAILED]: { on: {} },
    })
  })
})

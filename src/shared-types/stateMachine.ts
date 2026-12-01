import { EnumDeliveryEventType, EnumDeliveryStatus } from '@prisma/types'

export const STATE_MACHINE: Record<
  EnumDeliveryStatus,
  { on: Partial<Record<EnumDeliveryEventType, EnumDeliveryStatus>> }
> = {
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
      // Spec 0002: an offer going out, ending unanswered, or finding nobody leaves the delivery
      // looking for a rider. Only OFFER_EXPIRED starts matching again (see DeliveryEventService).
      [EnumDeliveryEventType.OFFERED]: EnumDeliveryStatus.ASSIGNING_COURIER,
      [EnumDeliveryEventType.OFFER_EXPIRED]: EnumDeliveryStatus.ASSIGNING_COURIER,
      // Spec 0058: an admin withdrew the open offer. Saved by DeliveryEventService itself (never a matching trigger); a
      // core change, in memory.md's ledger.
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
      [EnumDeliveryEventType.REASSIGNED]: EnumDeliveryStatus.ASSIGNING_COURIER, // admin reassignment — see delivery.domain.service.reassignDelivery
      [EnumDeliveryEventType.RETURNED_TO_WAITING]: EnumDeliveryStatus.ASSIGNING_COURIER, // dispatch stopped before pickup (spec 0014)
      [EnumDeliveryEventType.HANDED_BACK]: EnumDeliveryStatus.ASSIGNING_COURIER, // a rider's free hand back (spec 0020), recorded by handBack
      [EnumDeliveryEventType.REMOVAL_APPROVED]: EnumDeliveryStatus.ASSIGNING_COURIER, // a removal approved before pickup (spec 0035), written by its own path
    },
  },
  [EnumDeliveryStatus.DISPATCHED]: {
    on: {
      [EnumDeliveryEventType.PICKED_UP]: EnumDeliveryStatus.PICKED_UP,
      [EnumDeliveryEventType.CANCELED]: EnumDeliveryStatus.CANCELED,
      [EnumDeliveryEventType.FAILED]: EnumDeliveryStatus.FAILED,
      [EnumDeliveryEventType.ARRIVED_AT_PICKUP_LOCATION]: EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION,
      [EnumDeliveryEventType.REASSIGNED]: EnumDeliveryStatus.ASSIGNING_COURIER, // admin reassignment — see delivery.domain.service.reassignDelivery
      [EnumDeliveryEventType.RETURNED_TO_WAITING]: EnumDeliveryStatus.ASSIGNING_COURIER, // dispatch stopped before pickup (spec 0014)
      [EnumDeliveryEventType.HANDED_BACK]: EnumDeliveryStatus.ASSIGNING_COURIER, // a rider's free hand back (spec 0020), recorded by handBack
      [EnumDeliveryEventType.REMOVAL_APPROVED]: EnumDeliveryStatus.ASSIGNING_COURIER, // a removal approved before pickup (spec 0035), written by its own path
    },
  },
  [EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION]: {
    on: {
      [EnumDeliveryEventType.WAIT_UNDISPATCHED]: EnumDeliveryStatus.ASSIGNING_COURIER, // a rider left after waiting (spec 0033)
      [EnumDeliveryEventType.REMOVAL_APPROVED]: EnumDeliveryStatus.ASSIGNING_COURIER, // a removal approved before pickup (spec 0035), written by its own path
      [EnumDeliveryEventType.PICKED_UP]: EnumDeliveryStatus.PICKED_UP,
      [EnumDeliveryEventType.CANCELED]: EnumDeliveryStatus.CANCELED,
      [EnumDeliveryEventType.FAILED]: EnumDeliveryStatus.FAILED,
      [EnumDeliveryEventType.REASSIGNED]: EnumDeliveryStatus.ASSIGNING_COURIER, // admin reassignment — see delivery.domain.service.reassignDelivery
      [EnumDeliveryEventType.RETURNED_TO_WAITING]: EnumDeliveryStatus.ASSIGNING_COURIER, // dispatch stopped before pickup (spec 0014)
    },
  },
  [EnumDeliveryStatus.PICKED_UP]: {
    on: {
      [EnumDeliveryEventType.ON_THE_WAY]: EnumDeliveryStatus.ON_THE_WAY,
      // Spec 0055: an admin finishes a picked up delivery for a rider whose phone died (the finish-for-rider route
      // only; the rider's app always records an arrival first). A core change, in memory.md's ledger.
      [EnumDeliveryEventType.DROPPED_OFF]: EnumDeliveryStatus.DROPPED_OFF,
      [EnumDeliveryEventType.CANCELED]: EnumDeliveryStatus.CANCELED,
      [EnumDeliveryEventType.FAILED]: EnumDeliveryStatus.FAILED,
      [EnumDeliveryEventType.ARRIVED_AT_DROPOFF_LOCATION]: EnumDeliveryStatus.COURIER_ARRIVED_AT_DROPOFF_LOCATION,
      [EnumDeliveryEventType.REASSIGNED]: EnumDeliveryStatus.ASSIGNING_COURIER, // admin reassignment — see delivery.domain.service.reassignDelivery
    },
  },
  [EnumDeliveryStatus.ON_THE_WAY]: {
    on: {
      [EnumDeliveryEventType.DROPPED_OFF]: EnumDeliveryStatus.DROPPED_OFF,
      [EnumDeliveryEventType.CANCELED]: EnumDeliveryStatus.CANCELED,
      [EnumDeliveryEventType.FAILED]: EnumDeliveryStatus.FAILED,
      [EnumDeliveryEventType.ARRIVED_AT_DROPOFF_LOCATION]: EnumDeliveryStatus.COURIER_ARRIVED_AT_DROPOFF_LOCATION,
      [EnumDeliveryEventType.REASSIGNED]: EnumDeliveryStatus.ASSIGNING_COURIER, // admin reassignment — see delivery.domain.service.reassignDelivery
    },
  },
  [EnumDeliveryStatus.COURIER_ARRIVED_AT_DROPOFF_LOCATION]: {
    on: {
      [EnumDeliveryEventType.DROPPED_OFF]: EnumDeliveryStatus.DROPPED_OFF,
      [EnumDeliveryEventType.CANCELED]: EnumDeliveryStatus.CANCELED,
      [EnumDeliveryEventType.FAILED]: EnumDeliveryStatus.FAILED,
      [EnumDeliveryEventType.REASSIGNED]: EnumDeliveryStatus.ASSIGNING_COURIER, // admin reassignment — see delivery.domain.service.reassignDelivery
    },
  },
  [EnumDeliveryStatus.DROPPED_OFF]: { on: {} },
  [EnumDeliveryStatus.CANCELED]: {
    on: {
      [EnumDeliveryEventType.FAILED]: EnumDeliveryStatus.FAILED,
    },
  },
  [EnumDeliveryStatus.FAILED]: { on: {} },
}

export const STATUS_TO_HUMAN: Record<EnumDeliveryStatus, string> = {
  CREATED: 'created',
  ASSIGNING_COURIER: 'assigning_courier',
  ACCEPTED: 'accepted',
  DISPATCHED: 'dispatched',
  COURIER_ARRIVED_AT_PICKUP_LOCATION: 'courier_arrived_at_pickup_location',
  PICKED_UP: 'picked_up',
  ON_THE_WAY: 'on_the_way',
  COURIER_ARRIVED_AT_DROPOFF_LOCATION: 'courier_arrived_at_dropoff_location',
  DROPPED_OFF: 'dropped_off',
  CANCELED: 'canceled',
  FAILED: 'failed',
}

// Every status in which a rider is actively working a delivery, from accepting it until it
// ends. Three things read this one list: which deliveries an admin may reassign, which
// deliveries the courier app shows as in progress, and which riders the matchers treat as
// busy so they get no second offer (courier.repository.ts, scope row 62). Add a new active
// status here, never in a copy of the list.
export const DELIVERY_ONGOING_STATUSES: EnumDeliveryStatus[] = [
  EnumDeliveryStatus.ACCEPTED,
  EnumDeliveryStatus.DISPATCHED,
  EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION,
  EnumDeliveryStatus.PICKED_UP,
  EnumDeliveryStatus.ON_THE_WAY,
  EnumDeliveryStatus.COURIER_ARRIVED_AT_DROPOFF_LOCATION,
]

// The rider is carrying the food in these (spec 0015's cancelled jobs, spec 0035's approve).
export const DELIVERY_PICKED_UP_STATUSES: EnumDeliveryStatus[] = [
  EnumDeliveryStatus.PICKED_UP,
  EnumDeliveryStatus.ON_THE_WAY,
  EnumDeliveryStatus.COURIER_ARRIVED_AT_DROPOFF_LOCATION,
]

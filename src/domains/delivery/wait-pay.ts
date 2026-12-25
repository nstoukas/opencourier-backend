import { EnumDeliveryEventType } from '@prisma/types'
import { HAND_OVER_EVENTS } from 'src/domains/partner/wait-record'

// Spec 0033: the rule for restaurant delay pay, as plain functions so each part is tested on its own.
// Nothing is paid before the promised time, and the first free minutes after it are free; after
// that the rider is paid per minute and the restaurant pays all of it. A rider who arrives after
// those free minutes, to food already marked ready, kept nobody waiting and earns nothing.

const MINUTE_MS = 60_000

export type WaitEvent = {
  id: string
  type: EnumDeliveryEventType
  occurredAt: Date
  courierId: string | null
}

// A wait that is over, as the trail shows it: from which arrival to which end, and the split minutes to leave out.
export type EndedWait = {
  endEventId: string
  courierId: string | null
  arrivedAt: Date
  endedAt: Date
  excluded: TimeWindow[]
}

// A move that takes a rider off the delivery (spec 0035, AC-20). It can land after the wait already
// ended, which is why a move that closes no open arrival is not the end of a wait (below).
const MOVE_EVENTS: EnumDeliveryEventType[] = [
  EnumDeliveryEventType.REMOVAL_APPROVED,
  EnumDeliveryEventType.REASSIGNED,
  EnumDeliveryEventType.RETURNED_TO_WAITING,
]

// The events that end a wait: the rider took the food, left without it, or was moved off it.
export const WAIT_END_EVENTS: EnumDeliveryEventType[] = [
  EnumDeliveryEventType.PICKED_UP,
  EnumDeliveryEventType.WAIT_UNDISPATCHED,
  ...MOVE_EVENTS,
]

// Spec 0047 (cross check 2): from a split flag to its answer (or the rider leaving, or the request closing
// another way) the rider is paid the split wait instead, so those minutes are left out of this wait.
export const SPLIT_WINDOW_START: EnumDeliveryEventType[] = [EnumDeliveryEventType.SPLIT_REQUESTED]
export const SPLIT_WINDOW_END: EnumDeliveryEventType[] = [
  EnumDeliveryEventType.SPLIT_CONFIRMED,
  EnumDeliveryEventType.SPLIT_REFUSED,
  EnumDeliveryEventType.SPLIT_CLOSED,
]

export type TimeWindow = { from: Date; to: Date }

export type WaitTimes = {
  arrivedAt: Date
  promisedReadyAt: Date
  foodReadyAt: Date | null
  freeMinutes: number
}

// AC-2. When a wait starts earning, or null if it never does: the later of the arrival and the
// promise plus the free minutes, except for a late rider who found the food ready.
export function waitPaidFrom(times: WaitTimes): Date | null {
  const arrived = times.arrivedAt.getTime()
  const freeUntil = times.promisedReadyAt.getTime() + times.freeMinutes * MINUTE_MS
  const riderWasLate = arrived > freeUntil
  if (riderWasLate && times.foodReadyAt && times.foodReadyAt.getTime() <= arrived) return null
  return new Date(Math.max(arrived, freeUntil))
}

// AC-2. Whole minutes from when the wait starts earning to its end, rounded down, never below 0.
// Spec 0047 (cross check 2): `excluded` windows (a split flag to its answer) are taken out first.
export function paidWaitMinutes(input: WaitTimes & { endedAt: Date; excluded?: TimeWindow[] }): number {
  const paidFrom = waitPaidFrom(input)
  if (!paidFrom) return 0
  const from = paidFrom.getTime()
  const to = input.endedAt.getTime()
  let excludedMs = 0
  for (const window of input.excluded ?? []) {
    const overlap = Math.min(to, window.to.getTime()) - Math.max(from, window.from.getTime())
    if (overlap > 0) excludedMs += overlap
  }
  return Math.max(0, Math.floor((to - from - excludedMs) / MINUTE_MS))
}

// AC-6. When a rider may leave: the co-op's minutes after the first promise, so a delay tapped by
// the restaurant cannot push it back, or after they arrived if that was later: a rider who comes
// after the promised time still waits those minutes (decision 23.15).
export function waitLeaveFrom(promisedReadyAt: Date, arrivedAt: Date, leaveMinutes: number): Date {
  return new Date(Math.max(promisedReadyAt.getTime(), arrivedAt.getTime()) + leaveMinutes * MINUTE_MS)
}

// The co-op's settings the rider's job card needs. `payOn` is false with delay pay off or a rate of 0.
export type CourierWaitRules = {
  leaveMinutes: number
  freeMinutes: number
  payOn: boolean
  // Spec 0047 (AC-2): minutes after a split flag before the rider may leave. Optional: an older caller
  // that builds the rules by hand leaves the split's leave time unset.
  splitAnswerMinutes?: number
}

// Every wait in this delivery's history that has an arrival and an end, in time order, whether it earned pay or not. A
// delivery can change hands, so each end is matched with the last arrival since the previous end or hand over.
export function endedWaits(events: WaitEvent[]): EndedWait[] {
  const waits: EndedWait[] = []
  let arrivedAt: Date | null = null
  // Spec 0047 (cross check 2): the split windows seen so far, and one still open.
  const splitWindows: TimeWindow[] = []
  let splitFrom: Date | null = null
  for (const event of events) {
    if (SPLIT_WINDOW_START.includes(event.type)) {
      splitFrom = event.occurredAt
    } else if (SPLIT_WINDOW_END.includes(event.type)) {
      if (splitFrom) splitWindows.push({ from: splitFrom, to: event.occurredAt })
      splitFrom = null
    } else if (event.type === EnumDeliveryEventType.ARRIVED_AT_PICKUP_LOCATION) {
      arrivedAt = event.occurredAt
    } else if (WAIT_END_EVENTS.includes(event.type)) {
      if (arrivedAt) {
        const endedAt = event.occurredAt
        // `[...splitWindows]` copies the list, so a window added later never changes this wait.
        const excluded = splitFrom ? [...splitWindows, { from: splitFrom, to: endedAt }] : [...splitWindows]
        waits.push({ endEventId: event.id, courierId: event.courierId, arrivedAt, endedAt, excluded })
      }
      arrivedAt = null
    } else if (HAND_OVER_EVENTS.includes(event.type)) {
      arrivedAt = null
    }
  }
  return waits
}

// Spec 0047 (cross check 2), row 11 review: the split windows on a trail up to `endedAt`, a window still
// open counted up to it. What `isWaitPayOwed` leaves out before a wait ends, the same windows
// `endedWaits` leaves out after, so the stamp never promises a wait the trail cannot show.
export function splitWindowsUntil(events: WaitEvent[], endedAt: Date): TimeWindow[] {
  const windows: TimeWindow[] = []
  let splitFrom: Date | null = null
  for (const event of events) {
    if (event.occurredAt > endedAt) break
    if (SPLIT_WINDOW_START.includes(event.type)) splitFrom = event.occurredAt
    else if (SPLIT_WINDOW_END.includes(event.type)) {
      if (splitFrom) windows.push({ from: splitFrom, to: event.occurredAt })
      splitFrom = null
    }
  }
  if (splitFrom) windows.push({ from: splitFrom, to: endedAt })
  return windows
}

// Row 405: whether the trail shows the wait behind a mark made at `markedAt` whole, from its arrival to its end. Later
// events belong to a later wait. False means an event was never saved, so what was earned cannot be worked out.
// Spec 0035 (AC-20): a move with no arrival open is skipped. An admin reassign after a pickup ended
// nothing, and must not make the pickup's wait, which the sweep may still be retrying, look lost.
export function isMarkedWaitWhole(events: WaitEvent[], markedAt: Date): boolean {
  let arrivalOpen = false
  let newestEndHasArrival = false
  for (const event of events) {
    if (event.occurredAt > markedAt) break
    if (event.type === EnumDeliveryEventType.ARRIVED_AT_PICKUP_LOCATION) {
      arrivalOpen = true
    } else if (WAIT_END_EVENTS.includes(event.type)) {
      if (arrivalOpen || !MOVE_EVENTS.includes(event.type)) newestEndHasArrival = arrivalOpen
      arrivalOpen = false
    } else if (HAND_OVER_EVENTS.includes(event.type)) {
      arrivalOpen = false
    }
  }
  return newestEndHasArrival && !arrivalOpen
}

export function waitOfKey(deliveryId: string, endEventId: string): string {
  return `${deliveryId}:${endEventId}`
}

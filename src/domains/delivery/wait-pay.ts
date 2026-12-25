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

export type CompletedWait = {
  endEventId: string
  courierId: string | null
  minutes: number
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

// Every wait in this delivery's history that earned pay, in time order. A delivery can change hands,
// so each end is matched with the last arrival since the previous end or hand over.
export function completedWaits(
  events: WaitEvent[],
  promisedReadyAt: Date | null,
  foodReadyAt: Date | null,
  freeMinutes: number
): CompletedWait[] {
  if (!promisedReadyAt) return []
  const waits: CompletedWait[] = []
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
        const excluded = splitFrom ? [...splitWindows, { from: splitFrom, to: event.occurredAt }] : splitWindows
        const minutes = paidWaitMinutes({
          arrivedAt,
          promisedReadyAt,
          foodReadyAt,
          freeMinutes,
          endedAt: event.occurredAt,
          excluded,
        })
        if (minutes > 0) waits.push({ endEventId: event.id, courierId: event.courierId, minutes })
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
// `completedWaits` leaves out after, so the stamp never promises a wait the trail cannot show.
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

// The newest event on the trail that ended a wait, or null when there is none, and whether its arrival is on the trail
// too. `hasArrival` is false as well when a later arrival is still open: that wait's own end was never saved.
// Spec 0035 (AC-20): a move with no arrival open is skipped. An admin reassign after a pickup ended
// nothing, and must not make the pickup's wait, which the sweep may still be retrying, look lost.
function newestWaitEnd(events: WaitEvent[]): { eventId: string; hasArrival: boolean } | null {
  let arrivalOpen = false
  let newest: { eventId: string; hasArrival: boolean } | null = null
  for (const event of events) {
    if (event.type === EnumDeliveryEventType.ARRIVED_AT_PICKUP_LOCATION) {
      arrivalOpen = true
    } else if (WAIT_END_EVENTS.includes(event.type)) {
      if (arrivalOpen || !MOVE_EVENTS.includes(event.type)) newest = { eventId: event.id, hasArrival: arrivalOpen }
      arrivalOpen = false
    } else if (HAND_OVER_EVENTS.includes(event.type)) {
      arrivalOpen = false
    }
  }
  if (!newest) return null
  return { eventId: newest.eventId, hasArrival: newest.hasArrival && !arrivalOpen }
}

// Spec 0109 (AC-5): whether the trail shows the newest wait whole, from its arrival to its end. When it does and
// `latestCompletedWait` still answers null, that wait really earned 0 minutes.
export function isNewestWaitWhole(events: WaitEvent[]): boolean {
  return newestWaitEnd(events)?.hasArrival === true
}

// The wait closed by the newest end event on the trail, or null when the trail cannot show one: the
// end or its arrival was never saved, or it earned no minutes. A wait from earlier in the delivery's
// history is never returned, so it cannot be paid in place of the one that is owed.
export function latestCompletedWait(
  events: WaitEvent[],
  promisedReadyAt: Date | null,
  foodReadyAt: Date | null,
  freeMinutes: number
): CompletedWait | null {
  const newestEnd = newestWaitEnd(events)
  const waits = completedWaits(events, promisedReadyAt, foodReadyAt, freeMinutes)
  const last = waits[waits.length - 1]
  return last && last.endEventId === newestEnd?.eventId ? last : null
}

export function waitOfKey(deliveryId: string, endEventId: string): string {
  return `${deliveryId}:${endEventId}`
}

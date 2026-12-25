// Spec 0109: money that should be written and is not. Six kinds, one for each money step of the minute sweep.
export const OWED_MONEY_KINDS = ['CANCELLATION', 'WAIT', 'SPLIT_WAIT', 'REMOVAL', 'RETURN_TRIP', 'TAKEN_AWAY'] as const

// `(typeof LIST)[number]` makes a type of exactly the texts in the list above.
export type OwedMoneyKind = (typeof OWED_MONEY_KINDS)[number]

export type OwedMoneyItem = {
  kind: OwedMoneyKind
  deliveryId: string
  // When the money was earned: the moment whose rates it is paid at.
  earnedAt: Date
  // True: the rider's own pay is missing. False: the rider is paid, and an event, a charge or a settling is missing.
  riderOwed: boolean
  // The rider it is about. Null for a wait, because the order may be with another rider by now.
  courierId: string | null
  // The split or removal request it belongs to, and the admin who answered that request.
  requestId: string | null
  adminUserId: string | null
}

const HOUR_MS = 60 * 60 * 1000
const DAY_MS = 24 * HOUR_MS

// The minute sweep retries for the first day; the hourly check goes on from there, up to 30 days.
export const OWED_MONEY_RETRY_DAYS = 30

// The dispatch board shows nothing earned before this moment: the test orders of the first months were never paid under
// these rules (spec 0109, AC-11). Midnight UTC, so 02:00 in Volos.
export const OWED_MONEY_SHOWN_FROM = new Date('2026-12-01T00:00:00Z')

export function oneDayBefore(now: Date): Date {
  return new Date(now.getTime() - DAY_MS)
}

export function oldestRetried(now: Date): Date {
  return new Date(now.getTime() - OWED_MONEY_RETRY_DAYS * DAY_MS)
}

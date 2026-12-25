import { INSTANCE_TIMEZONE } from 'src/constants'
import { dayjs } from 'src/core/utils/time'

// Spec 0111 (row 415): what holds on one date of a weekly slot. Pure rules and words, no database.

// How far ahead a date can be changed, today included.
const SHIFT_DATE_DAYS_AHEAD = 365
export const SHIFT_DATE_NOTE_MAX = 100

export const SHIFT_DATE_SENTENCES = {
  closed: 'This shift is closed on that date.',
  changed: 'This date just changed. Look again.',
  reopenTooLate: 'A rider is still booked and was told they can drop until the start, so this date stays closed.',
  outOfRange: 'Pick a date from today to a year ahead.',
  closedWithLimit: 'A closed shift takes no rider limit.',
  nothingChanged: 'Close the shift, change its riders or add a note.',
  noteTooLong: 'The note can have up to 100 characters.',
  minimumAboveLimit: "The minimum can't be above the rider limit.",
}

// What an admin sets on one date. `riderCap` null means the slot's own limit (or closed).
export interface DateChangeValues {
  closed: boolean
  riderCap: number | null
  note: string | null
}

export interface DateRules {
  closed: boolean
  riderCap: number
  minRiders: number | null
}

// The only place a date's limit is worked out (the spec's invariant): never read `slot.riderCap` for a date.
export function dateRules(
  slot: { riderCap: number; minRiders: number | null },
  change: { closed: boolean; riderCap: number | null } | null | undefined
): DateRules {
  if (change?.closed) return { closed: true, riderCap: 0, minRiders: null }
  const riderCap = change?.riderCap ?? slot.riderCap
  // AC-8: a date that takes fewer riders than the minimum needs only as many as it takes.
  return { closed: false, riderCap, minRiders: slot.minRiders === null ? null : Math.min(slot.minRiders, riderCap) }
}

export function placesFree(riderCap: number, placesTaken: number): number {
  return Math.max(0, riderCap - placesTaken)
}

// A real calendar date, YYYY-MM-DD, from today to 365 days ahead in Athens (AC-10).
export function isChangeableDate(date: string, now: Date): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false
  // JavaScript rolls 2026-02-30 over to 2 March, so a date that reads back differently is not a real one.
  const parsed = new Date(`${date}T00:00:00.000Z`)
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) return false
  const today = dayjs(now).tz(INSTANCE_TIMEZONE).startOf('day')
  // Dates written YYYY-MM-DD compare correctly as text.
  return (
    date >= today.format('YYYY-MM-DD') && date <= today.add(SHIFT_DATE_DAYS_AHEAD, 'day').format('YYYY-MM-DD')
  )
}

export function sameDateValues(a: DateChangeValues, b: DateChangeValues): boolean {
  return a.closed === b.closed && a.riderCap === b.riderCap && a.note === b.note
}

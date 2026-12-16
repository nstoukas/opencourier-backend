import { athensMonthsBefore } from 'src/domains/privacy/erasable-deliveries'

// Spec 0078 (AC-9): what an admin reads for days so old that their status changes are gone (400). Zero hours would be a
// lie: the rider may well have worked.
export const TIME_WORKED_NOT_KEPT_MESSAGE = 'The hours of these days are no longer kept. Choose later days.'

// The moment before which work records, status changes among them, are deleted. The nightly job and time worked both
// ask here, so the hours are refused from the very moment their record may be gone.
export function recordsCutoff(now: Date, years: number): Date {
  return athensMonthsBefore(now, years * 12)
}

// "Recorded from": the later of the oldest status change and that cutoff. The oldest change alone would lie, because each
// rider's newest change before the cutoff is kept, however old. Null when nothing was ever recorded.
export function laterOfOldestAndCutoff(oldestChange: Date | null, cutoff: Date): Date | null {
  if (oldestChange === null) return null
  return oldestChange < cutoff ? cutoff : oldestChange
}

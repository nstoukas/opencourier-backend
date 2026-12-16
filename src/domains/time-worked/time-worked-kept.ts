import { INSTANCE_TIMEZONE } from 'src/constants'
import { dayjs } from 'src/core/utils/time'
import { athensMonthsBefore } from 'src/domains/privacy/erasable-deliveries'

// Spec 0078 (AC-9): what an admin reads for days so old that their status changes are gone (400). Zero hours would be a
// lie: the rider may well have worked.
export const TIME_WORKED_NOT_KEPT_MESSAGE = 'The hours of these days are no longer kept. Choose later days.'

// The moment before which work records, status changes among them, are deleted. The nightly job and time worked both
// ask here, so the hours are refused from the very moment their record may be gone. Time worked also looks at the latest
// moment the job ever applied (`getRecordsErasedBefore`): a longer period set later brings nothing back.
export function recordsCutoff(now: Date, years: number): Date {
  return athensMonthsBefore(now, years * 12)
}

// "Recorded from": the later of the oldest status change and that cutoff. The oldest change alone would lie, because each
// rider's newest change before the cutoff is kept, however old. Null when nothing was ever recorded.
export function laterOfOldestAndCutoff(oldestChange: Date | null, cutoff: Date): Date | null {
  if (oldestChange === null) return null
  return oldestChange < cutoff ? cutoff : oldestChange
}

// The first day (YYYY-MM-DD, Athens) whose records are all kept: the day of that moment itself has lost its morning, so
// it starts the day after, unless the moment is a midnight.
export function firstKeptDay(keptSince: Date): string {
  const at = dayjs(keptSince).tz(INSTANCE_TIMEZONE)
  const date = at.format('YYYY-MM-DD')
  return at.format('HH:mm:ss.SSS') === '00:00:00.000' ? date : dayjs.utc(date).add(1, 'day').format('YYYY-MM-DD')
}

// The first month (YYYY-MM) whose days are all kept.
export function firstKeptMonth(keptFrom: string): string {
  const month = keptFrom.slice(0, 7)
  return keptFrom.endsWith('-01') ? month : dayjs.utc(`${month}-01`).add(1, 'month').format('YYYY-MM')
}

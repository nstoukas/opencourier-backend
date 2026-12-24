import { BadRequestException } from '@nestjs/common'
import dayjs from 'dayjs'
import timezone from 'dayjs/plugin/timezone'
import utc from 'dayjs/plugin/utc'
import { INSTANCE_TIMEZONE } from 'src/constants'
import type { AdminHistoryCursor } from 'src/persistence/repositories/delivery-event.repository'

dayjs.extend(utc)
dayjs.extend(timezone)

// Spec 0107 (AC-10): what the History page sends, turned into moments. Pure, so each rule can be tested on its own.

// "2026-12-24", and a day that exists: 30 February parses to 2 March, which no longer reads the same.
function isRealDay(day: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(day) && dayjs.utc(day).format('YYYY-MM-DD') === day
}

// Whole Athens days, both included: from the start of `from` up to the start of the day after `to`. The next day is
// found on the calendar first, so the 23 and 25 hour days of a clock change come out right. Either may be left out.
export function historyRange(from?: string, to?: string): { from?: Date; before?: Date } {
  for (const day of [from, to]) {
    if (day !== undefined && !isRealDay(day)) {
      throw new BadRequestException('from and to must be days written as YYYY-MM-DD.')
    }
  }
  // Written this way, days compare in order as plain text.
  if (from && to && from > to) throw new BadRequestException('from must be on or before to.')
  const startOf = (day: string) => dayjs.tz(day, INSTANCE_TIMEZONE).toDate()
  return {
    from: from ? startOf(from) : undefined,
    before: to ? startOf(dayjs.utc(to).add(1, 'day').format('YYYY-MM-DD')) : undefined,
  }
}

// The place after a line, as text: its saved time and its id.
export function cursorOf(line: AdminHistoryCursor): string {
  return `${line.createdAt.toISOString()}_${line.id}`
}

export function readCursor(sent?: string): AdminHistoryCursor | undefined {
  if (sent === undefined) return undefined
  // `match` answers null when the text does not fit; `[, time, id]` skips the whole match and takes the two groups.
  const [, time, id] = sent.match(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)_([A-Za-z0-9-]+)$/) ?? []
  const createdAt = new Date(time ?? '')
  if (!id || Number.isNaN(createdAt.getTime())) throw new BadRequestException('cursor is not one this route gave.')
  return { createdAt, id }
}

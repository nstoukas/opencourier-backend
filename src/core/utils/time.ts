import dayjs from 'dayjs'
import dayjsTimezone from 'dayjs/plugin/timezone'
import dayjsUtc from 'dayjs/plugin/utc'
import dayjsWeekday from 'dayjs/plugin/weekday'

dayjs.extend(dayjsUtc)
dayjs.extend(dayjsTimezone)
dayjs.extend(dayjsWeekday)

export { dayjs }

export function addMinutes(dateTime: Date, minutes: number): Date {
  const date = dayjs(dateTime).add(minutes, 'minutes')

  return date.toDate()
}

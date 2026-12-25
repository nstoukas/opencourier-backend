import { EnumDeliveryEventType as T } from '@prisma/types'
import { isMarkedWaitWhole } from './wait-pay'

// Spec 0109 (AC-5), row 405: a mark is cleared only when the wait behind it has its arrival and its end on record.
const minute = (i: number) => new Date(Date.UTC(2026, 11, 20, 10, i))
const trail = (...types: T[]) =>
  types.map((type, i) => ({ id: `evt-${i}`, type, occurredAt: minute(i), courierId: 'c-1' }))

describe('isMarkedWaitWhole (spec 0109, AC-5)', () => {
  // The mark is at the last event's minute.
  test.each([
    ['arrival then pickup', [T.ARRIVED_AT_PICKUP_LOCATION, T.PICKED_UP], true],
    ['no arrival saved', [T.PICKED_UP], false],
    ['no end saved', [T.ARRIVED_AT_PICKUP_LOCATION], false],
    [
      'a pickup with no arrival after an earlier rider handed the order back',
      [T.ARRIVED_AT_PICKUP_LOCATION, T.HANDED_BACK, T.PICKED_UP],
      false,
    ],
    [
      'a later arrival, before the mark, whose end was never saved',
      [T.ARRIVED_AT_PICKUP_LOCATION, T.PICKED_UP, T.ARRIVED_AT_PICKUP_LOCATION],
      false,
    ],
  ])('AC-5: %s', (_name, types, whole) => {
    expect(isMarkedWaitWhole(trail(...types), minute(types.length - 1))).toBe(whole)
  })

  test('AC-5: nothing on record', () => {
    expect(isMarkedWaitWhole([], minute(0))).toBe(false)
  })

  test('row 405: a rider who arrived after the mark does not make the marked wait look lost', () => {
    const events = trail(T.ARRIVED_AT_PICKUP_LOCATION, T.WAIT_UNDISPATCHED, T.ARRIVED_AT_PICKUP_LOCATION)
    expect(isMarkedWaitWhole(events, minute(1))).toBe(true)
  })

  test('row 405: a wait that ended after the mark does not stand in for a marked one whose end is missing', () => {
    // The mark is at minute 1; the only whole wait on record ran from minute 2 to minute 3.
    const events = trail(T.ARRIVED_AT_PICKUP_LOCATION, T.HANDED_BACK, T.ARRIVED_AT_PICKUP_LOCATION, T.PICKED_UP)
    expect(isMarkedWaitWhole(events, minute(1))).toBe(false)
  })
})

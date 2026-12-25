import { EnumDeliveryEventType as T } from '@prisma/types'
import { isNewestWaitWhole } from './wait-pay'

// Spec 0109 (AC-5): a marked wait with 0 paid minutes is cleared only when its arrival and its end are both on record.
const trail = (...types: T[]) =>
  types.map((type, i) => ({
    id: `evt-${i}`,
    type,
    occurredAt: new Date(Date.UTC(2026, 11, 20, 10, i)),
    courierId: 'c-1',
  }))

describe('isNewestWaitWhole (spec 0109, AC-5)', () => {
  test.each([
    ['arrival then pickup', [T.ARRIVED_AT_PICKUP_LOCATION, T.PICKED_UP], true],
    ['no arrival saved', [T.PICKED_UP], false],
    ['no end saved', [T.ARRIVED_AT_PICKUP_LOCATION], false],
    [
      'a later arrival whose end was never saved',
      [T.ARRIVED_AT_PICKUP_LOCATION, T.PICKED_UP, T.ARRIVED_AT_PICKUP_LOCATION],
      false,
    ],
    ['nothing on record', [], false],
  ])('AC-5: %s', (_name, types, whole) => {
    expect(isNewestWaitWhole(trail(...types))).toBe(whole)
  })
})

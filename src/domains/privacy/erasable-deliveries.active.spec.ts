import { EnumDeliveryEventType, EnumDeliveryStatus } from '@prisma/types'
import { PARTNER_ENDED_STATUSES } from 'src/domains/delivery/ready-signals'
import { STATE_MACHINE } from 'src/shared-types/stateMachine'
import { athensMonthsBefore, endedBefore, ENDING_EVENTS, ERASABLE_NOW, WAITING_ON_A_CASE } from './erasable-deliveries'
import { addDelivery, addEvent, FakeDatabase } from './privacy-fixtures.spec'

const CUTOFF = new Date('2026-06-16T01:40:00Z')
const BEFORE = new Date(CUTOFF.getTime() - 1)
const AFTER = CUTOFF

describe('The age of a delivery: calendar months in Athens (spec 0078, AC-1)', () => {
  // [now, months, the moment a delivery must have ended before], all in UTC.
  test.each([
    ['both in summer time', '2026-09-10T17:00:00Z', 3, '2026-06-10T17:00:00.000Z'],
    // 20:00 in Athens is 18:00 UTC in winter and 17:00 UTC in summer: the clock on the wall counts.
    ['now in winter time, the cutoff in summer time', '2026-12-10T18:00:00Z', 6, '2026-06-10T17:00:00.000Z'],
    ['now in summer time, the cutoff in winter time', '2026-08-10T17:00:00Z', 6, '2026-02-10T18:00:00.000Z'],
    ['a month too short for the day ends on its last day', '2026-08-31T09:00:00Z', 6, '2026-02-28T10:00:00.000Z'],
    ['the same, in a leap year', '2028-08-31T09:00:00Z', 6, '2028-02-29T10:00:00.000Z'],
    // 22:30 UTC on 30 June is 01:30 on 1 July in Athens, so the day counted from is Athens' own.
    ['late evening UTC is already the next day in Athens', '2026-06-30T22:30:00Z', 3, '2026-03-31T22:30:00.000Z'],
    ['across a new year', '2026-02-15T10:00:00Z', 36, '2023-02-15T10:00:00.000Z'],
  ])('%s', (_label, now, months, expected) => {
    expect(athensMonthsBefore(new Date(now), months).toISOString()).toBe(expected)
  })
})

describe('Which deliveries may be erased (spec 0078, AC-1, AC-3)', () => {
  let db: FakeDatabase
  const erasable = (id: string) => db.matches('delivery', db.get('delivery', id), ERASABLE_NOW as never)
  const waiting = (id: string) => db.matches('delivery', db.get('delivery', id), WAITING_ON_A_CASE as never)
  const old = (id: string) => db.matches('delivery', db.get('delivery', id), endedBefore(CUTOFF) as never)

  beforeEach(() => {
    db = new FakeDatabase()
  })

  test('every status a delivery can never leave is ended, and no status on the way is', () => {
    for (const status of Object.values(EnumDeliveryStatus)) {
      db = new FakeDatabase()
      addDelivery(db, 'd', BEFORE, { status })
      const moves = Object.keys(STATE_MACHINE[status].on)
      // A cancelled delivery can only still become FAILED, which is ended too.
      const ended = moves.length === 0 || status === EnumDeliveryStatus.CANCELED
      expect(`${status} ${erasable('d')}`).toBe(`${status} ${ended}`)
    }
  })

  test('one already erased is not erased again, and does not wait', () => {
    addDelivery(db, 'd', BEFORE, { customerErasedAt: BEFORE })
    db.add('complaint', { id: 'c', deliveryId: 'd', status: 'OPEN' })
    expect(erasable('d')).toBe(false)
    expect(waiting('d')).toBe(false)
  })

  // Every way a case is open, and every way the same case is closed.
  const CASES: [string, string, Record<string, unknown>[], Record<string, unknown>[]][] = [
    [
      'a complaint',
      'complaint',
      [{ status: 'OPEN' }, { status: 'AWAITING_REPLY' }],
      [{ status: 'DECIDED' }, { status: 'WITHDRAWN' }],
    ],
    ['a review request', 'reviewRequest', [{ status: 'OPEN' }], [{ status: 'ANSWERED' }, { status: 'WITHDRAWN' }]],
    [
      'a removal request',
      'deliveryRemovalRequest',
      [{ status: 'OPEN' }],
      [{ status: 'APPROVED' }, { status: 'DECLINED' }, { status: 'WITHDRAWN' }, { status: 'CLOSED' }],
    ],
    [
      'a split request',
      'splitRequest',
      [{ status: 'OPEN' }],
      [{ status: 'CONFIRMED' }, { status: 'REFUSED' }, { status: 'LEFT' }, { status: 'VOID' }],
    ],
    ['a rider problem report', 'deliveryIssue', [{ handledAt: null }], [{ handledAt: BEFORE }]],
    ['a product report', 'productReport', [{ resolvedAt: null }], [{ resolvedAt: BEFORE }]],
    ['an SOS', 'sosIncident', [{ closedAt: null }], [{ closedAt: BEFORE }]],
  ]

  describe.each(CASES)('%s', (_name, table, open, closed) => {
    test.each(open)('open (%o) holds the delivery back, and it counts as waiting', (state) => {
      addDelivery(db, 'd', BEFORE)
      db.add(table, { id: 'case', deliveryId: 'd', ...state })
      expect(erasable('d')).toBe(false)
      expect(waiting('d')).toBe(true)
    })

    test.each(closed)('closed (%o) does not', (state) => {
      addDelivery(db, 'd', BEFORE)
      db.add(table, { id: 'case', deliveryId: 'd', ...state })
      expect(erasable('d')).toBe(true)
      expect(waiting('d')).toBe(false)
    })
  })

  test("one open case among closed ones is enough, and another delivery's case is not", () => {
    addDelivery(db, 'd', BEFORE)
    addDelivery(db, 'other', BEFORE)
    db.add('complaint', { id: 'c1', deliveryId: 'd', status: 'DECIDED' })
    db.add('complaint', { id: 'c2', deliveryId: 'd', status: 'OPEN' })
    expect(erasable('d')).toBe(false)
    expect(erasable('other')).toBe(true)
  })

  describe('when a delivery ended', () => {
    test('its ending event a moment before the cutoff is old enough; at the cutoff it is not', () => {
      addDelivery(db, 'before', BEFORE)
      addDelivery(db, 'at', AFTER)
      expect(old('before')).toBe(true)
      expect(old('at')).toBe(false)
    })

    test('the newest ending event counts', () => {
      addDelivery(db, 'd', BEFORE)
      addEvent(db, 'again', 'd', AFTER, { newStatus: 'CANCELED' })
      expect(old('d')).toBe(false)
    })

    test('a later event that ended nothing does not keep the customer longer', () => {
      addDelivery(db, 'd', BEFORE)
      addEvent(db, 'review', 'd', AFTER, { newStatus: null })
      addEvent(db, 'failed-tap', 'd', AFTER, { newStatus: 'DROPPED_OFF', transitionSuccessful: false })
      expect(old('d')).toBe(true)
    })

    // Row 328: read from the state machine, so a new way of ending a delivery cannot be left out of the list.
    const ENDING_TYPES = new Set<EnumDeliveryEventType>(
      Object.values(EnumDeliveryStatus).flatMap((from) =>
        Object.entries(STATE_MACHINE[from].on)
          .filter(([, to]) => to !== from && PARTNER_ENDED_STATUSES.includes(to as EnumDeliveryStatus))
          .map(([type]) => type as EnumDeliveryEventType)
      )
    )

    test('the ending types are exactly those by which the state machine moves a delivery into an ended status', () => {
      const listed = (ENDING_EVENTS.type as { in: EnumDeliveryEventType[] }).in
      expect([...listed].sort()).toEqual([...ENDING_TYPES].sort())
    })

    test.each(Object.values(EnumDeliveryEventType))(
      '%s recorded later with an ended status restarts the period only if it ends deliveries (row 328)',
      (type) => {
        for (const newStatus of PARTNER_ENDED_STATUSES) {
          db = new FakeDatabase()
          addDelivery(db, 'd', BEFORE, { status: newStatus })
          addEvent(db, 'later', 'd', AFTER, { type, newStatus })
          expect(`${newStatus} ${old('d')}`).toBe(`${newStatus} ${!ENDING_TYPES.has(type)}`)
        }
      }
    )

    test('the event wins over cancelledAt and updatedAt, whichever way they differ', () => {
      addDelivery(db, 'old', BEFORE, { cancelledAt: AFTER, updatedAt: AFTER })
      addDelivery(db, 'new', AFTER, { cancelledAt: BEFORE, updatedAt: BEFORE })
      expect(old('old')).toBe(true)
      expect(old('new')).toBe(false)
    })

    test('with no ending event cancelledAt counts, and updatedAt only when that is empty too', () => {
      const none = { withEndingEvent: false }
      addDelivery(db, 'cancelled-old', BEFORE, { cancelledAt: BEFORE, updatedAt: AFTER }, none)
      addDelivery(db, 'cancelled-new', BEFORE, { cancelledAt: AFTER, updatedAt: BEFORE }, none)
      addDelivery(db, 'updated-old', BEFORE, { updatedAt: BEFORE }, none)
      addDelivery(db, 'updated-new', BEFORE, { updatedAt: AFTER }, none)
      expect(['cancelled-old', 'cancelled-new', 'updated-old', 'updated-new'].map(old)).toEqual([
        true,
        false,
        true,
        false,
      ])
    })
  })
})

import { EnumDataRequestOutcome, EnumDataRequestRefusalReason, EnumDataRequestSubjectKind } from '@prisma/types'
import { dueAtOf, namesOnePerson, outcomeFits, receivedAtOf } from './data-request-rules'

// Spec 0078, AC-13 and AC-20: the rules of a request with no database. Written from the spec's AC and its Value
// sourcing row "Request | due date | receivedAt plus one calendar month, Athens".

const NOW = new Date('2026-12-17T08:00:00Z')

describe('the day a request arrived (AC-13)', () => {
  test('is the start of that day in Athens', () => {
    // Athens is UTC+2 in December, UTC+3 in summer.
    expect(receivedAtOf('2026-12-15', NOW)).toEqual(new Date('2026-12-14T22:00:00Z'))
    expect(receivedAtOf('2026-07-15', NOW)).toEqual(new Date('2026-07-14T21:00:00Z'))
  })

  test("today counts as Athens's today, not the server's UTC day", () => {
    // 23:30 UTC on the 16th is already 01:30 on the 17th in Athens.
    const lateNight = new Date('2026-12-16T23:30:00Z')
    expect(receivedAtOf('2026-12-17', lateNight)).not.toBeNull()
    expect(receivedAtOf('2026-12-18', lateNight)).toBeNull()
  })

  test.each([
    ['a day still to come', '2026-12-18'],
    ['no such day', '2026-02-30'],
    ['no such month', '2026-13-01'],
    ['a day not written as YYYY-MM-DD', '2026-1-5'],
    ['a date with a time', '2026-12-15T10:00'],
    ['words', 'yesterday'],
    ['nothing', ''],
  ])('is refused when it is %s', (_label, day) => {
    expect(receivedAtOf(day, NOW)).toBeNull()
  })
})

describe('the due day: one calendar month after arrival, the whole day, Athens (AC-13)', () => {
  const due = (day: string) => {
    const receivedAt = receivedAtOf(day, new Date('2030-01-01T00:00:00Z'))
    if (!receivedAt) throw new Error(`${day} is no real day`)
    return dueAtOf(receivedAt)
  }

  test('16 December is answered until the end of 16 January, Athens time', () => {
    expect(due('2026-12-16')).toEqual(new Date('2027-01-16T21:59:59.999Z'))
  })

  test('31 January becomes the end of 28 February, and of 29 February in a leap year', () => {
    expect(due('2026-01-31')).toEqual(new Date('2026-02-28T21:59:59.999Z'))
    expect(due('2028-01-31')).toEqual(new Date('2028-02-29T21:59:59.999Z'))
  })

  test('a summer day ends at midnight Athens summer time (UTC+3)', () => {
    expect(due('2026-06-16')).toEqual(new Date('2026-07-16T20:59:59.999Z'))
  })

  test('a request arriving in winter and due in summer ends at summer midnight', () => {
    // Clocks go forward on 29 March 2026.
    expect(due('2026-03-20')).toEqual(new Date('2026-04-20T20:59:59.999Z'))
  })
})

describe('who a request is about (AC-13)', () => {
  const { CUSTOMER, RIDER, RESTAURANT } = EnumDataRequestSubjectKind

  test('exactly the one field that fits the kind of person', () => {
    expect(namesOnePerson({ subjectKind: CUSTOMER, phone: '6912345678' })).toBe(true)
    expect(namesOnePerson({ subjectKind: RIDER, courierId: 'rider-1' })).toBe(true)
    expect(namesOnePerson({ subjectKind: RESTAURANT, partnerId: 'partner-1' })).toBe(true)
  })

  test.each([
    ['a customer with no phone', { subjectKind: CUSTOMER }],
    ['a customer who also names a rider', { subjectKind: CUSTOMER, phone: '6912345678', courierId: 'rider-1' }],
    ['a customer who also names a restaurant', { subjectKind: CUSTOMER, phone: '6912345678', partnerId: 'p-1' }],
    ['a rider with no id', { subjectKind: RIDER }],
    ['a rider given as a phone', { subjectKind: RIDER, phone: '6912345678' }],
    ['a rider who also names a restaurant', { subjectKind: RIDER, courierId: 'rider-1', partnerId: 'p-1' }],
    ['a restaurant given as a rider', { subjectKind: RESTAURANT, courierId: 'rider-1' }],
    ['a restaurant with an empty id', { subjectKind: RESTAURANT, partnerId: '' }],
  ])('refuses %s', (_label, subject) => {
    expect(namesOnePerson(subject)).toBe(false)
  })
})

describe('how a request ended, and why (AC-20)', () => {
  const { DONE, PARTLY_DONE, NOTHING_FOUND, REFUSED, WITHDRAWN } = EnumDataRequestOutcome

  test('a refusal needs its reason', () => {
    for (const reason of Object.values(EnumDataRequestRefusalReason)) expect(outcomeFits(REFUSED, reason)).toBe(true)
    expect(outcomeFits(REFUSED, null)).toBe(false)
  })

  test('every other outcome carries no reason', () => {
    for (const outcome of [DONE, PARTLY_DONE, NOTHING_FOUND, WITHDRAWN]) {
      expect(outcomeFits(outcome, null)).toBe(true)
      expect(outcomeFits(outcome, EnumDataRequestRefusalReason.KEPT_BY_LAW)).toBe(false)
    }
  })
})

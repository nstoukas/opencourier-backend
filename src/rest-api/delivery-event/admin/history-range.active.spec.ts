import { BadRequestException } from '@nestjs/common'
import { cursorOf, historyRange, readCursor } from './history-range'

// Spec 0107 (AC-10): the days and the cursor the History page sends, turned into moments.

const HOUR = 3_600_000

describe('historyRange (Spec 0107): whole Athens days, both included', () => {
  test.each([
    // [what, day, its first moment, the first moment after it, its length in hours]
    ['winter', '2026-12-24', '2026-12-23T22:00:00.000Z', '2026-12-24T22:00:00.000Z', 24],
    ['summer', '2026-07-15', '2026-07-14T21:00:00.000Z', '2026-07-15T21:00:00.000Z', 24],
    ['the day clocks go forward', '2026-03-29', '2026-03-28T22:00:00.000Z', '2026-03-29T21:00:00.000Z', 23],
    ['the day clocks go back', '2026-10-25', '2026-10-24T21:00:00.000Z', '2026-10-25T22:00:00.000Z', 25],
    ['the last day of a year', '2026-12-31', '2026-12-30T22:00:00.000Z', '2026-12-31T22:00:00.000Z', 24],
    ['a leap day', '2028-02-29', '2028-02-28T22:00:00.000Z', '2028-02-29T22:00:00.000Z', 24],
  ])('%s', (_what, day, from, before, hours) => {
    const range = historyRange(day, day)
    expect(range).toEqual({ from: new Date(from), before: new Date(before) })
    expect((Number(range.before) - Number(range.from)) / HOUR).toBe(hours)
  })

  test('two days across both clock changes', () => {
    expect(historyRange('2026-03-28', '2026-10-26')).toEqual({
      from: new Date('2026-03-27T22:00:00.000Z'),
      before: new Date('2026-10-26T22:00:00.000Z'),
    })
  })

  test('either day may be left out', () => {
    expect(historyRange()).toEqual({ from: undefined, before: undefined })
    expect(historyRange('2026-12-24')).toEqual({ from: new Date('2026-12-23T22:00:00.000Z'), before: undefined })
    expect(historyRange(undefined, '2026-12-24')).toEqual({
      from: undefined,
      before: new Date('2026-12-24T22:00:00.000Z'),
    })
  })

  test.each([
    '2026-02-30',
    '2027-02-29',
    '2026-13-01',
    '2026-00-10',
    '2026-12-24T10:00:00Z',
    '24/12/2026',
    '2026-1-1',
    'today',
    ' 2026-12-24',
  ])('%p is refused as from and as to', (day) => {
    expect(() => historyRange(day)).toThrow(BadRequestException)
    expect(() => historyRange(undefined, day)).toThrow(BadRequestException)
  })

  test('from after to is refused', () => {
    expect(() => historyRange('2026-12-25', '2026-12-24')).toThrow(BadRequestException)
  })
})

describe('the cursor (Spec 0107)', () => {
  const line = { createdAt: new Date('2026-12-24T10:00:00.123Z'), id: 'cmy1ou71z0000np4yi8m9vymb' }

  test('is `<createdAt as ISO>_<id>`, and reads back as the same line', () => {
    expect(cursorOf(line)).toBe('2026-12-24T10:00:00.123Z_cmy1ou71z0000np4yi8m9vymb')
    expect(readCursor(cursorOf(line))).toEqual(line)
  })

  test('none sent is the first page', () => {
    expect(readCursor()).toBeUndefined()
  })

  test.each([
    'nonsense',
    '2026-12-24T10:00:00.123Z',
    '2026-12-24T10:00:00.123Z_',
    '2026-13-45T10:00:00.123Z_abc',
    '2026-12-24_abc',
    "2026-12-24T10:00:00.123Z_a'b",
    '_abc',
  ])('%p is refused', (sent) => {
    expect(() => readCursor(sent)).toThrow(BadRequestException)
  })
})

import { etaAfterDelay, etaFrom, readRouteMinutes, usableRouteMinutes } from './dropoff-eta'

// Row 242 (decisions run9.49 to run9.51): the delivery's estimated delivery time (`dropoffEta`) kept current.
// Before pickup it is the ready time plus the route minutes; from pickup on, the pickup moment plus them.
// These are the plain functions that rule is written in, and the one helper that reads the route minutes.
describe('dropoff-eta (row 242)', () => {
  const MINUTE = 60 * 1000
  const T = new Date('2026-12-13T12:00:00.000Z')
  const at = (minutes: number) => new Date(T.getTime() + minutes * MINUTE)

  describe('usableRouteMinutes', () => {
    test.each([
      ['NaN', Number.NaN],
      ['Infinity', Number.POSITIVE_INFINITY],
      ['-Infinity', Number.NEGATIVE_INFINITY],
      ['a string', '12'],
      ['null', null],
      ['undefined', undefined],
      ['an object', { duration: 12 }],
    ])('%s is not a usable number of route minutes (null)', (_label, value) => {
      expect(usableRouteMinutes(value)).toBeNull()
    })

    test('0 is usable and stays 0 (a pickup next door), never treated as missing', () => {
      expect(usableRouteMinutes(0)).toBe(0)
    })

    test('a finite number is answered as it is', () => {
      expect(usableRouteMinutes(12)).toBe(12)
      expect(usableRouteMinutes(7.5)).toBe(7.5)
    })
  })

  describe('etaFrom', () => {
    test('is the start plus the route minutes, in minutes (not seconds)', () => {
      expect(etaFrom(T, 12)).toEqual(at(12))
    })

    test('0 route minutes gives the start itself, not null', () => {
      expect(etaFrom(T, 0)).toEqual(T)
    })

    test('no route minutes gives null', () => {
      expect(etaFrom(T, null)).toBeNull()
    })

    test('answers a new Date, never the start object itself', () => {
      const result = etaFrom(T, 0)
      expect(result).not.toBe(T)
    })
  })

  describe('etaAfterDelay', () => {
    test('with route minutes: the new ready time plus them (not the old estimate moved)', () => {
      // Old estimate 12:30; the kitchen moved its ready time to 12:20; the route takes 12 minutes.
      expect(etaAfterDelay(at(30), at(20), 10, 12)).toEqual(at(32))
    })

    test('with route minutes, an estimate that was null is filled', () => {
      expect(etaAfterDelay(null, at(20), 10, 12)).toEqual(at(32))
    })

    test('a late kitchen: the estimate follows the new ready time, not the old estimate plus the minutes', () => {
      // The ready time had passed (11:50), so the delay counts from now: 12:00 + 5 = 12:05. Old estimate 12:02.
      // The estimate is 12:05 + 12 = 12:17, never 12:02 + 5 = 12:07.
      expect(etaAfterDelay(at(2), at(5), 5, 12)).toEqual(at(17))
    })

    test('without route minutes: the old estimate moved by the same minutes', () => {
      expect(etaAfterDelay(at(30), at(20), 10, null)).toEqual(at(40))
    })

    test('without route minutes and no old estimate: still null', () => {
      expect(etaAfterDelay(null, at(20), 10, null)).toBeNull()
    })
  })

  describe('readRouteMinutes (the one helper, rulings of run9.51)', () => {
    const logger = () => ({ warn: jest.fn() })

    test('reads the quote by its id and answers its minutes', async () => {
      const source = { findRouteMinutes: jest.fn().mockResolvedValue(14) }
      const log = logger()

      await expect(readRouteMinutes(source, 'quote-1', log)).resolves.toBe(14)
      expect(source.findRouteMinutes).toHaveBeenCalledTimes(1)
      expect(source.findRouteMinutes).toHaveBeenCalledWith('quote-1')
      expect(log.warn).not.toHaveBeenCalled()
    })

    test.each([
      ['null', null],
      ['undefined', undefined],
      ['an empty id', ''],
    ])('no quote id (%s): null, and nothing is read', async (_label, id) => {
      const source = { findRouteMinutes: jest.fn().mockResolvedValue(14) }
      await expect(readRouteMinutes(source, id as any, logger())).resolves.toBeNull()
      expect(source.findRouteMinutes).not.toHaveBeenCalled()
    })

    test('an unknown quote (the read answers null): null, no warning', async () => {
      const source = { findRouteMinutes: jest.fn().mockResolvedValue(null) }
      const log = logger()
      await expect(readRouteMinutes(source, 'quote-gone', log)).resolves.toBeNull()
      expect(log.warn).not.toHaveBeenCalled()
    })

    test('a read that answers something that is not a finite number gives null', async () => {
      const source = { findRouteMinutes: jest.fn().mockResolvedValue(Number.NaN) }
      await expect(readRouteMinutes(source, 'quote-1', logger())).resolves.toBeNull()
    })

    test('a read that throws: logged as a warning naming the quote, answers null, never throws', async () => {
      const source = { findRouteMinutes: jest.fn().mockRejectedValue(new Error('connection reset')) }
      const log = logger()

      await expect(readRouteMinutes(source, 'quote-9', log)).resolves.toBeNull()
      expect(log.warn).toHaveBeenCalledTimes(1)
      expect(log.warn.mock.calls[0][0]).toContain('quote-9')
      expect(log.warn.mock.calls[0][0]).toContain('connection reset')
    })
  })
})

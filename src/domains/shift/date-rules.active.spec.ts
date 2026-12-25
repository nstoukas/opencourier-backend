import {
  DateChangeValues,
  SHIFT_DATE_NOTE_MAX,
  SHIFT_DATE_SENTENCES,
  dateRules,
  isChangeableDate,
  placesFree,
  sameDateValues,
} from './date-rules'

// Spec 0111 (row 415): pure rules for one date of a weekly slot, tested with fixed clocks so results never depend on
// today's date or the machine's time zone.
describe('shift date rules (spec 0111)', () => {
  describe('dateRules (AC-4, AC-8, AC-23)', () => {
    it('follows the slot when there is no change (null or undefined)', () => {
      expect(dateRules({ riderCap: 6, minRiders: 3 }, null)).toEqual({ closed: false, riderCap: 6, minRiders: 3 })
      expect(dateRules({ riderCap: 6, minRiders: null }, undefined)).toEqual({
        closed: false,
        riderCap: 6,
        minRiders: null,
      })
    })

    it('returns closed with riderCap 0 and minRiders null when the date is closed (AC-4, AC-23)', () => {
      expect(dateRules({ riderCap: 6, minRiders: 3 }, { closed: true, riderCap: null })).toEqual({
        closed: true,
        riderCap: 0,
        minRiders: null,
      })
    })

    it('lowers minRiders to the date limit when the date takes fewer riders than the slot minimum (AC-8)', () => {
      expect(dateRules({ riderCap: 6, minRiders: 4 }, { closed: false, riderCap: 2 })).toEqual({
        closed: false,
        riderCap: 2,
        minRiders: 2,
      })
    })

    it('keeps the slot minimum when the date limit is at or above it', () => {
      expect(dateRules({ riderCap: 6, minRiders: 4 }, { closed: false, riderCap: 4 })).toEqual({
        closed: false,
        riderCap: 4,
        minRiders: 4,
      })
      expect(dateRules({ riderCap: 6, minRiders: 4 }, { closed: false, riderCap: 8 })).toEqual({
        closed: false,
        riderCap: 8,
        minRiders: 4,
      })
    })

    it('uses the slot limit and minimum for an open change with riderCap null (a note alone)', () => {
      expect(dateRules({ riderCap: 6, minRiders: 3 }, { closed: false, riderCap: null })).toEqual({
        closed: false,
        riderCap: 6,
        minRiders: 3,
      })
    })

    it('keeps minRiders null when the slot has no minimum, even with a custom date limit', () => {
      expect(dateRules({ riderCap: 6, minRiders: null }, { closed: false, riderCap: 2 })).toEqual({
        closed: false,
        riderCap: 2,
        minRiders: null,
      })
    })
  })

  describe('placesFree (AC-2, AC-16)', () => {
    it('subtracts places taken from riderCap and never goes below 0', () => {
      expect(placesFree(6, 0)).toBe(6)
      expect(placesFree(6, 2)).toBe(4)
      expect(placesFree(2, 2)).toBe(0)
      // 4 booked with limit lowered to 2: 0 free, never -2 (AC-16).
      expect(placesFree(2, 4)).toBe(0)
      // Closed shift with booked riders: 0 free.
      expect(placesFree(0, 3)).toBe(0)
    })
  })

  describe('isChangeableDate (AC-10)', () => {
    // 2026-12-25 12:00 Athens (UTC+2 in winter). 2027 is not a leap year, so +365 days is 2027-12-25.
    const now = new Date('2026-12-25T10:00:00.000Z')

    it('accepts today and day 365 ahead, and refuses yesterday and day 366', () => {
      expect(isChangeableDate('2026-12-25', now)).toBe(true)
      expect(isChangeableDate('2027-12-25', now)).toBe(true)
      expect(isChangeableDate('2026-12-24', now)).toBe(false)
      expect(isChangeableDate('2027-12-26', now)).toBe(false)
    })

    it('decides today by Athens time near midnight in winter (UTC+2)', () => {
      // 21:59:59.999 UTC on 25 Dec is 23:59:59.999 Athens on 25 Dec.
      const beforeMidnight = new Date('2026-12-25T21:59:59.999Z')
      expect(isChangeableDate('2026-12-25', beforeMidnight)).toBe(true)
      expect(isChangeableDate('2027-12-25', beforeMidnight)).toBe(true)
      expect(isChangeableDate('2027-12-26', beforeMidnight)).toBe(false)

      // 22:00:00.000 UTC on 25 Dec is 00:00:00.000 Athens on 26 Dec.
      const atMidnight = new Date('2026-12-25T22:00:00.000Z')
      expect(isChangeableDate('2026-12-25', atMidnight)).toBe(false)
      expect(isChangeableDate('2026-12-26', atMidnight)).toBe(true)
      expect(isChangeableDate('2027-12-26', atMidnight)).toBe(true)
      expect(isChangeableDate('2027-12-27', atMidnight)).toBe(false)
    })

    it('decides today by Athens time near midnight in summer (UTC+3)', () => {
      // 20:59:59.999 UTC on 15 Jul is 23:59:59.999 Athens on 15 Jul.
      const beforeMidnight = new Date('2026-07-15T20:59:59.999Z')
      expect(isChangeableDate('2026-07-15', beforeMidnight)).toBe(true)
      expect(isChangeableDate('2027-07-15', beforeMidnight)).toBe(true)
      expect(isChangeableDate('2027-07-16', beforeMidnight)).toBe(false)

      // 21:00:00.000 UTC on 15 Jul is 00:00:00.000 Athens on 16 Jul.
      const atMidnight = new Date('2026-07-15T21:00:00.000Z')
      expect(isChangeableDate('2026-07-15', atMidnight)).toBe(false)
      expect(isChangeableDate('2026-07-16', atMidnight)).toBe(true)
      expect(isChangeableDate('2027-07-16', atMidnight)).toBe(true)
      expect(isChangeableDate('2027-07-17', atMidnight)).toBe(false)
    })

    it('handles leap years accurately: 365 days from 2027-06-01 is 2028-05-31 (2028 has Feb 29)', () => {
      const mid2027 = new Date('2027-06-01T10:00:00.000Z')
      expect(isChangeableDate('2028-02-29', mid2027)).toBe(true)
      expect(isChangeableDate('2028-05-31', mid2027)).toBe(true)
      expect(isChangeableDate('2028-06-01', mid2027)).toBe(false)
    })

    it.each([
      ['30 February (rolls over in JS Date)', '2027-02-30'],
      ['29 February in a non-leap year', '2027-02-29'],
      ['month 13', '2027-13-01'],
      ['day 00', '2027-01-00'],
      ['31 April', '2027-04-31'],
      ['unpadded month/day', '2027-1-5'],
      ['plain words', 'tomorrow'],
      ['empty string', ''],
    ])('refuses %s (%s)', (_label, badDate) => {
      expect(isChangeableDate(badDate, now)).toBe(false)
    })
  })

  describe('sameDateValues', () => {
    const base: DateChangeValues = { closed: false, riderCap: 4, note: 'Busy evening' }

    it('returns true only when closed, riderCap and note all match', () => {
      expect(sameDateValues(base, { ...base })).toBe(true)
      expect(sameDateValues(base, { ...base, closed: true })).toBe(false)
      expect(sameDateValues(base, { ...base, riderCap: null })).toBe(false)
      expect(sameDateValues(base, { ...base, riderCap: 5 })).toBe(false)
      expect(sameDateValues(base, { ...base, note: null })).toBe(false)
      expect(sameDateValues(base, { ...base, note: 'Other' })).toBe(false)
    })
  })

  describe('constants and sentences', () => {
    it('keeps the spec sentences and note limit', () => {
      expect(SHIFT_DATE_NOTE_MAX).toBe(100)
      expect(SHIFT_DATE_SENTENCES).toEqual({
        closed: 'This shift is closed on that date.',
        changed: 'This date just changed. Look again.',
        reopenTooLate: 'A rider is still booked and was told they can drop until the start, so this date stays closed.',
        outOfRange: 'Pick a date from today to a year ahead.',
        closedWithLimit: 'A closed shift takes no rider limit.',
        nothingChanged: 'Close the shift, change its riders or add a note.',
        noteTooLong: 'The note can have up to 100 characters.',
        minimumAboveLimit: "The minimum can't be above the rider limit.",
      })
    })
  })
})

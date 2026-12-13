import { EnumDispatchStopReason } from '@prisma/types'
import {
  athensToUtc,
  reasonWords,
  dayWords,
  clock,
  effectiveEnd,
  restaurantStoppedMessage,
  riderStoppedMessage,
  restaurantNextMessage,
  riderNextMessage,
  adminRefusedMessage,
  storedReasonText,
  stoppedSentence,
  nextSentence,
  DISPATCH_STOP_REASON_TEXT_MAX,
  DISPATCH_STOP_REASON_TEXT_LENGTH_MESSAGE,
} from './dispatch-stop-time'
import { BadRequestException } from '@nestjs/common'

describe('dispatch-stop-time (Spec 0014, AC-1, AC-2, AC-6, AC-7)', () => {
  describe('athensToUtc', () => {
    test('summer conversion: 12:00 Athens in July (UTC+3) is 09:00Z', () => {
      const utc = athensToUtc({ date: '2026-07-15', time: '12:00' })
      expect(utc).not.toBeNull()
      expect(utc?.toISOString()).toBe('2026-07-15T09:00:00.000Z')
    })

    test('winter conversion: 12:00 Athens in January (UTC+2) is 10:00Z', () => {
      const utc = athensToUtc({ date: '2026-01-15', time: '12:00' })
      expect(utc).not.toBeNull()
      expect(utc?.toISOString()).toBe('2026-01-15T10:00:00.000Z')
    })

    test('skipped spring hour: 2027-03-28 03:30 does not exist in Athens and returns null', () => {
      // European daylight saving time in 2027 begins Sunday 2027-03-28 at 03:00 (clocks jump to 04:00)
      const utc = athensToUtc({ date: '2027-03-28', time: '03:30' })
      expect(utc).toBeNull()
    })

    test('repeated autumn hour: 2026-10-25 03:30 resolves to its second occurrence (winter time, UTC+2)', () => {
      // Clocks fall back from 04:00 to 03:00 on Sunday 2026-10-25.
      // Decision 29.5: dayjs timezone resolves repeated hour to second occurrence (UTC+2), so 03:30 is 01:30Z.
      const utc = athensToUtc({ date: '2026-10-25', time: '03:30' })
      expect(utc).not.toBeNull()
      expect(utc?.toISOString()).toBe('2026-10-25T01:30:00.000Z')
    })

    test('invalid date or time text returns null', () => {
      expect(athensToUtc({ date: '2026-7-15', time: '12:00' })).toBeNull()
      expect(athensToUtc({ date: '2026-07-15', time: '9:00' })).toBeNull()
      expect(athensToUtc({ date: 'not-a-date', time: '12:00' })).toBeNull()
      expect(athensToUtc({ date: '2026-07-15', time: '25:00' })).toBeNull()
      expect(athensToUtc({ date: '2026-07-15', time: '12:60' })).toBeNull()
      expect(athensToUtc({ date: '2026-02-30', time: '12:00' })).toBeNull()
    })
  })

  describe('reasonWords', () => {
    test('translates enum values to lower case words for sentences', () => {
      expect(reasonWords(EnumDispatchStopReason.HEAT)).toBe('heat')
      expect(reasonWords(EnumDispatchStopReason.STORM)).toBe('storm')
      expect(reasonWords(EnumDispatchStopReason.OTHER)).toBe('other reasons')
    })
  })

  describe('Messages and effectiveEnd', () => {
    // 2026-07-15 12:00 Athens is 09:00Z
    const nowToday = new Date('2026-07-15T09:00:00.000Z')
    // 2026-07-15 17:00 Athens is 14:00Z
    const endsToday17 = new Date('2026-07-15T14:00:00.000Z')
    // 2026-07-16 09:00 Athens is 06:00Z
    const endsTomorrow09 = new Date('2026-07-16T06:00:00.000Z')

    test('same-day end formats as "until 17:00"', () => {
      const stop = {
        reason: EnumDispatchStopReason.HEAT,
        startsAt: nowToday,
        endsAt: endsToday17,
        endedAt: null,
      }
      expect(restaurantStoppedMessage(stop, nowToday)).toBe('Delivery is stopped until 17:00 (heat).')
      expect(riderStoppedMessage(stop, nowToday)).toBe('Dispatch is stopped until 17:00 (heat).')
      expect(adminRefusedMessage(stop, nowToday)).toBe('Dispatch is stopped until 17:00.')
    })

    test('next-day end formats as "until 09:00 tomorrow"', () => {
      const stop = {
        reason: EnumDispatchStopReason.STORM,
        startsAt: nowToday,
        endsAt: endsTomorrow09,
        endedAt: null,
      }
      expect(restaurantStoppedMessage(stop, nowToday)).toBe('Delivery is stopped until 09:00 tomorrow (storm).')
      expect(riderStoppedMessage(stop, nowToday)).toBe('Dispatch is stopped until 09:00 tomorrow (storm).')
      expect(adminRefusedMessage(stop, nowToday)).toBe('Dispatch is stopped until 09:00 tomorrow.')
    })

    test('no end formats as "until dispatch restarts" / "until the co-op restarts it"', () => {
      const stop = {
        reason: EnumDispatchStopReason.STORM,
        startsAt: nowToday,
        endsAt: null,
        endedAt: null,
      }
      expect(restaurantStoppedMessage(stop, nowToday)).toBe('Delivery is stopped until dispatch restarts (storm).')
      expect(riderStoppedMessage(stop, nowToday)).toBe('Dispatch is stopped until the co-op restarts it (storm).')
      expect(adminRefusedMessage(stop, nowToday)).toBe('Dispatch is stopped until it is restarted.')
    })

    test('upcoming stop formats as "today 12:00 to 17:00"', () => {
      // 08:00 Athens is 05:00Z
      const nowEarlier = new Date('2026-07-15T05:00:00.000Z')
      const stop = {
        reason: EnumDispatchStopReason.HEAT,
        startsAt: nowToday, // 12:00 Athens
        endsAt: endsToday17, // 17:00 Athens
        endedAt: null,
      }
      expect(restaurantNextMessage(stop, nowEarlier)).toBe('Delivery stops today 12:00 to 17:00 (heat).')
      expect(riderNextMessage(stop, nowEarlier)).toBe('Dispatch stops today 12:00 to 17:00 (heat).')
    })

    test('a restart (endedAt) overrides planned endsAt as the effective end', () => {
      // Restarted at 15:30 Athens (12:30Z) instead of planned 17:00
      const restartedAt = new Date('2026-07-15T12:30:00.000Z')
      const stop = {
        reason: EnumDispatchStopReason.OTHER,
        startsAt: nowToday,
        endsAt: endsToday17,
        endedAt: restartedAt,
      }
      expect(effectiveEnd(stop)).toBe(restartedAt)
      expect(restaurantStoppedMessage(stop, nowToday)).toBe('Delivery is stopped until 15:30 (other reasons).')
      expect(riderStoppedMessage(stop, nowToday)).toBe('Dispatch is stopped until 15:30 (other reasons).')
      expect(adminRefusedMessage(stop, nowToday)).toBe('Dispatch is stopped until 15:30.')
    })
  })

  // Row 263: a stop can carry the admin's own short words, which reach riders and restaurants with the
  // stop's sentence (scope row 263, review of 2026-12-13 and its Rulings).
  describe('storedReasonText (Row 263)', () => {
    test('trims both ends and folds line breaks, tabs and runs of spaces into one space', () => {
      expect(storedReasonText('  road closed  ')).toBe('road closed')
      expect(storedReasonText('a\n b   c')).toBe('a b c')
      expect(storedReasonText('Road closed\r\nat the port\t\tnear Argonafton')).toBe(
        'Road closed at the port near Argonafton'
      )
    })

    test('empty, spaces only, line breaks only, null and undefined all store null (none written)', () => {
      expect(storedReasonText('')).toBeNull()
      expect(storedReasonText('    ')).toBeNull()
      expect(storedReasonText('\n\n \t')).toBeNull()
      expect(storedReasonText(null)).toBeNull()
      expect(storedReasonText(undefined)).toBeNull()
    })

    test("keeps the admin's words as written (case and Greek untouched)", () => {
      expect(storedReasonText('Κλειστός δρόμος στο λιμάνι')).toBe('Κλειστός δρόμος στο λιμάνι')
      expect(storedReasonText('ROAD Closed')).toBe('ROAD Closed')
    })

    test('the limit is 140, the column size', () => {
      expect(DISPATCH_STOP_REASON_TEXT_MAX).toBe(140)
    })

    test('140 characters pass; 141 are refused with a 400 carrying the coded sentence', () => {
      const exactly140 = 'x'.repeat(140)
      expect(storedReasonText(exactly140)).toBe(exactly140)

      const tooLong = 'x'.repeat(141)
      expect(() => storedReasonText(tooLong)).toThrow(BadRequestException)
      expect(() => storedReasonText(tooLong)).toThrow(DISPATCH_STOP_REASON_TEXT_LENGTH_MESSAGE)
      expect(DISPATCH_STOP_REASON_TEXT_LENGTH_MESSAGE).toBe('Write the reason in 140 characters or fewer.')
    })

    test('the length is counted after trimming and folding, so spaces the banner never shows do not count', () => {
      // 140 visible characters with padding and a doubled inner space: 150 sent, 140 stored.
      const padded = `   ${'a'.repeat(70)}  ${'b'.repeat(69)}     `
      expect(storedReasonText(padded)).toBe(`${'a'.repeat(70)} ${'b'.repeat(69)}`)
      expect(storedReasonText(padded)?.length).toBe(140)
    })
  })

  describe('stop sentences carry the written reason (Row 263)', () => {
    // 2026-07-15 12:00 Athens is 09:00Z
    const now = new Date('2026-07-15T09:00:00.000Z')
    // 2026-07-15 18:00 Athens is 15:00Z
    const until18 = new Date('2026-07-15T15:00:00.000Z')
    const base = { reason: EnumDispatchStopReason.OTHER, startsAt: now, endsAt: until18, endedAt: null }

    describe.each(['RIDER', 'RESTAURANT'] as const)('stoppedSentence for %s', (audience) => {
      test.each([
        { label: 'with an end', endsAt: until18, code: `DISPATCH_STOPPED_${audience}` },
        { label: 'open (no end)', endsAt: null, code: `DISPATCH_STOPPED_${audience}_OPEN` },
      ])(
        '$label: keeps the code and old params, adds params.reasonText, message ends with ": words"',
        ({ endsAt, code }) => {
          const without = stoppedSentence(audience, { ...base, endsAt, reasonText: null }, now)
          const withText = stoppedSentence(audience, { ...base, endsAt, reasonText: 'road closed' }, now)

          expect(withText.code).toBe(code)
          expect(without.code).toBe(code)
          expect(withText.params).toEqual({ ...without.params, reasonText: 'road closed' })
          // Ruling: the sentence's closing full stop becomes a colon, then the admin's words.
          expect(withText.message).toBe(`${without.message.replace(/\.$/, '')}: road closed`)
          expect(withText.message).not.toContain('). road closed')
        }
      )
    })

    test('a stop with no written reason (null, absent, spaces) gives exactly the old sentence', () => {
      for (const audience of ['RIDER', 'RESTAURANT'] as const) {
        const expected = stoppedSentence(audience, base, now)
        expect(expected.params).not.toHaveProperty('reasonText')
        expect(stoppedSentence(audience, { ...base, reasonText: null }, now)).toEqual(expected)
        expect(stoppedSentence(audience, { ...base, reasonText: '   ' }, now)).toEqual(expected)
      }
      expect(stoppedSentence('RESTAURANT', base, now)).toEqual({
        code: 'DISPATCH_STOPPED_RESTAURANT',
        params: { reason: EnumDispatchStopReason.OTHER, until: until18.toISOString() },
        message: 'Delivery is stopped until 18:00 (other reasons).',
      })
    })

    test('the English message reads "... (other reasons): road closed" (review ruling on the join)', () => {
      expect(stoppedSentence('RESTAURANT', { ...base, reasonText: 'road closed' }, now)).toEqual({
        code: 'DISPATCH_STOPPED_RESTAURANT',
        params: { reason: EnumDispatchStopReason.OTHER, until: until18.toISOString(), reasonText: 'road closed' },
        message: 'Delivery is stopped until 18:00 (other reasons): road closed',
      })
      expect(stoppedSentence('RIDER', { ...base, endsAt: null, reasonText: 'Κλειστός δρόμος' }, now)).toEqual({
        code: 'DISPATCH_STOPPED_RIDER_OPEN',
        params: { reason: EnumDispatchStopReason.OTHER, reasonText: 'Κλειστός δρόμος' },
        message: 'Dispatch is stopped until the co-op restarts it (other reasons): Κλειστός δρόμος',
      })
    })

    describe.each(['RIDER', 'RESTAURANT'] as const)('nextSentence for %s', (audience) => {
      // 08:00 Athens is 05:00Z; the stop starts 12:00 Athens.
      const earlier = new Date('2026-07-15T05:00:00.000Z')
      const nextDay = new Date('2026-07-16T06:00:00.000Z') // 09:00 Athens tomorrow
      test.each([
        { label: 'same day', endsAt: until18, code: `DISPATCH_STOPS_${audience}_SAME_DAY` },
        { label: 'ends another day', endsAt: nextDay, code: `DISPATCH_STOPS_${audience}` },
        { label: 'open (no end)', endsAt: null, code: `DISPATCH_STOPS_${audience}_OPEN` },
      ])(
        '$label: keeps the code and old params, adds params.reasonText, message ends with ": words"',
        ({ endsAt, code }) => {
          const stop = { reason: EnumDispatchStopReason.HEAT, startsAt: now, endsAt, endedAt: null }
          const without = nextSentence(audience, { ...stop, reasonText: null }, earlier)
          const withText = nextSentence(audience, { ...stop, reasonText: '41 degrees today' }, earlier)

          expect(without.code).toBe(code)
          expect(without.params).not.toHaveProperty('reasonText')
          expect(nextSentence(audience, stop, earlier)).toEqual(without)
          expect(withText.code).toBe(code)
          expect(withText.params).toEqual({ ...without.params, reasonText: '41 degrees today' })
          expect(withText.message).toBe(`${without.message.replace(/\.$/, '')}: 41 degrees today`)
        }
      )
    })
  })
})

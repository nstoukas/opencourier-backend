import { translate } from 'src/localization/translate'
import { DETAIL_MARKERS, NoticeMarkerValues, allMarkers, approvalRefusal, fillMarkers } from './notice-markers'

// Spec 0078 (AC-23): markers show the live setting, worded per language; approval is refused, naming the marker.
// The expected words below are written out from the spec and its verify steps, not read from the code.
describe('privacy notice markers (spec 0078, AC-23)', () => {
  // A full set of live values. `Partial` lets one test change only what it cares about.
  function values(
    periods: Partial<NoticeMarkerValues['periods']> = {},
    details: Partial<NoticeMarkerValues['details']> = {}
  ): NoticeMarkerValues {
    return {
      periods: {
        customerDetailsRetentionMonths: 6,
        unusedQuoteRetentionDays: 7,
        caseTextRetentionMonths: 24,
        offerComparisonRetentionMonths: 24,
        recordsRetentionYears: 5,
        livePositionRetentionMinutes: 60,
        chatRetentionDays: 90,
        addressNoteRetentionDays: 182,
        savedCustomerRetentionMonths: 12,
        sosLocationRetentionDays: 30,
        ...periods,
      },
      details: {
        privacyControllerName: 'Coop',
        privacyControllerAddress: 'Volos',
        privacyEmail: 'privacy@coop.gr',
        privacyPhone: '+302421012345',
        ...details,
      },
    }
  }

  describe('the words for a period', () => {
    test.each([
      ['customerDetailsRetentionMonths', 1, 'el', '1 μήνα'],
      ['customerDetailsRetentionMonths', 12, 'el', '12 μήνες'],
      ['customerDetailsRetentionMonths', 1, 'en', '1 month'],
      ['customerDetailsRetentionMonths', 12, 'en', '12 months'],
      ['recordsRetentionYears', 1, 'el', '1 χρόνο'],
      ['recordsRetentionYears', 5, 'el', '5 χρόνια'],
      ['recordsRetentionYears', 1, 'en', '1 year'],
      ['livePositionRetentionMinutes', 60, 'el', '60 λεπτά'],
      ['livePositionRetentionMinutes', 60, 'en', '60 minutes'],
      ['unusedQuoteRetentionDays', 1, 'el', '1 ημέρα'],
      ['unusedQuoteRetentionDays', 7, 'el', '7 ημέρες'],
      ['unusedQuoteRetentionDays', 1, 'en', '1 day'],
    ] as const)('{{%s}} = %i in %s reads "%s"', (marker, amount, language, expected) => {
      expect(fillMarkers(`{{${marker}}}`, values({ [marker]: amount }), language)).toBe(expected)
    })

    test('the Greek singular for months is the accusative, never the nominative «μήνας»', () => {
      const text = fillMarkers(
        'μετά από {{customerDetailsRetentionMonths}}',
        values({ customerDetailsRetentionMonths: 1 }),
        'el'
      )
      expect(text).toBe('μετά από 1 μήνα')
      expect(text).not.toContain('μήνας')
    })

    test('a marker is filled everywhere it appears, and the text around it is left alone', () => {
      expect(fillMarkers('A {{privacyEmail}} B {{privacyEmail}} C', values(), 'en')).toBe(
        'A privacy@coop.gr B privacy@coop.gr C'
      )
    })
  })

  // Row 402: whole hours from two up read as hours, so the notice never says "1440 minutes".
  describe('a long period in minutes reads as hours (row 402)', () => {
    test.each([
      [1440, '24 ώρες', '24 hours'],
      [120, '2 ώρες', '2 hours'],
      [180, '3 ώρες', '3 hours'],
      [60, '60 λεπτά', '60 minutes'],
      [90, '90 λεπτά', '90 minutes'],
      [150, '150 λεπτά', '150 minutes'],
    ])('%i minutes reads "%s" and "%s"', (amount, greek, english) => {
      const live = values({ livePositionRetentionMinutes: amount })
      expect(fillMarkers('{{livePositionRetentionMinutes}}', live, 'el')).toBe(greek)
      expect(fillMarkers('{{livePositionRetentionMinutes}}', live, 'en')).toBe(english)
    })

    test('days, months and years of 120 or more keep their own unit', () => {
      const live = values({ addressNoteRetentionDays: 120, caseTextRetentionMonths: 120, recordsRetentionYears: 120 })
      expect(
        fillMarkers('{{addressNoteRetentionDays}}, {{caseTextRetentionMonths}}, {{recordsRetentionYears}}', live, 'en')
      ).toBe('120 days, 120 months, 120 years')
    })
  })

  describe('the co-op details', () => {
    test('show the live setting, trimmed, the same in both languages', () => {
      const live = values({}, { privacyEmail: '  help@coop.gr ' })
      expect(fillMarkers('{{privacyEmail}}', live, 'el')).toBe('help@coop.gr')
      expect(fillMarkers('{{privacyEmail}}', live, 'en')).toBe('help@coop.gr')
    })

    test('a detail that is still empty, and a name that is no marker, stay as written in a draft', () => {
      const live = values({}, { privacyPhone: '' })
      expect(fillMarkers('Call {{privacyPhone}} or {{nope}}', live, 'en')).toBe('Call {{privacyPhone}} or {{nope}}')
    })
  })

  describe('the list the admin editor shows', () => {
    test('holds every period and the four details, each worded in both languages', () => {
      const markers = allMarkers(values({ customerDetailsRetentionMonths: 1 }))
      const months = markers.find((marker) => marker.name === 'customerDetailsRetentionMonths')
      expect(months).toEqual({ name: 'customerDetailsRetentionMonths', el: '1 μήνα', en: '1 month' })
      for (const detail of DETAIL_MARKERS) expect(markers.map((marker) => marker.name)).toContain(detail)
      expect(markers.find((marker) => marker.name === 'privacyEmail')?.el).toBe('privacy@coop.gr')
    })

    test('shows an empty detail as empty', () => {
      const markers = allMarkers(values({}, { privacyEmail: '' }))
      expect(markers.find((marker) => marker.name === 'privacyEmail')).toEqual({ name: 'privacyEmail', el: '', en: '' })
    })
  })

  describe('refusing an approval, naming the marker', () => {
    test('a text with known markers and every setting filled can be approved', () => {
      expect(
        approvalRefusal('Κείμενο {{privacyEmail}}', 'Text {{customerDetailsRetentionMonths}}', values())
      ).toBeNull()
    })

    test('an empty privacyEmail blocks approval, by name', () => {
      const refusal = approvalRefusal('{{privacyEmail}}', 'Write to {{privacyEmail}}', values({}, { privacyEmail: '' }))
      expect(refusal?.code).toBe('NOTICE_MARKER_EMPTY')
      expect(refusal?.params).toEqual({ marker: 'privacyEmail' })
      expect(refusal?.message).toContain('privacyEmail')
    })

    // Row 402: the menu says Settings, so the refusal does too, the same words in the message and both languages.
    test('the empty marker refusal sends the reader to Settings', () => {
      const refusal = approvalRefusal('x', '{{privacyEmail}}', values({}, { privacyEmail: '' }))
      expect(refusal?.message).toBe('The marker privacyEmail has no value yet. Fill it in under Settings first.')
      expect(translate('en', 'server.error.NOTICE_MARKER_EMPTY', { marker: 'privacyEmail' })).toBe(refusal?.message)
      expect(translate('el', 'server.error.NOTICE_MARKER_EMPTY', { marker: 'privacyEmail' })).toBe(
        'Το πεδίο privacyEmail δεν έχει ακόμη τιμή. Συμπληρώστε το πρώτα στις Ρυθμίσεις.'
      )
    })

    test('a detail that is only spaces counts as empty', () => {
      const refusal = approvalRefusal('x', '{{privacyPhone}}', values({}, { privacyPhone: '   ' }))
      expect(refusal?.params).toEqual({ marker: 'privacyPhone' })
    })

    test('a marker that does not exist, such as a typo, is refused by name', () => {
      const refusal = approvalRefusal('Γράψτε {{privacyEmial}}', 'Write', values())
      expect(refusal?.code).toBe('NOTICE_MARKER_UNKNOWN')
      expect(refusal?.params).toEqual({ marker: 'privacyEmial' })
      expect(refusal?.message).toContain('privacyEmial')
    })

    test('a marker only the English text holds is checked too', () => {
      expect(approvalRefusal('x', '{{nope}}', values())?.params).toEqual({ marker: 'nope' })
    })

    test('a blank Greek text, or a blank English text (even only spaces), is refused', () => {
      expect(approvalRefusal('', 'Text', values())?.code).toBe('NOTICE_GREEK_BLANK')
      expect(approvalRefusal('Κείμενο', '  \n ', values())?.code).toBe('NOTICE_ENGLISH_BLANK')
    })

    test('the first thing wrong is reported: a blank language before a marker', () => {
      expect(approvalRefusal('', '{{nope}}', values())?.code).toBe('NOTICE_GREEK_BLANK')
    })

    test('an unknown marker is reported before an empty one', () => {
      const refusal = approvalRefusal('{{privacyEmail}} {{nope}}', 'x', values({}, { privacyEmail: '' }))
      expect(refusal?.code).toBe('NOTICE_MARKER_UNKNOWN')
    })

    test('"__proto__" and "constructor" are no markers', () => {
      expect(approvalRefusal('{{constructor}}', 'x', values())?.code).toBe('NOTICE_MARKER_UNKNOWN')
      expect(approvalRefusal('{{toString}}', 'x', values())?.code).toBe('NOTICE_MARKER_UNKNOWN')
    })
  })
})

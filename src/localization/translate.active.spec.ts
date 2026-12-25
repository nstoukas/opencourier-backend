// Spec 0054 (row 47), AC-3: language format helpers and server translator.
// Tests the server's formatting rules:
// - money: integer cents with currency code ("3,50 €" in Greek, "€3.50" in English)
// - decimal: language's decimal mark ("1,2" in Greek, "1.2" in English)
// - clock: ISO timestamp formatted in Europe/Athens (HH:mm)
// - list: joined with language's conjunction ("και" in Greek, "and" in English)
// - day/when: relative time formatting on Athens time
// - $t(...): nested key lookup
// - languageOf: safe fallback to 'el'
import { isLanguage, languageOf, renderEventMessage, translate } from './translate'

describe('translate and formatting helpers (Spec 0054, AC-3)', () => {
  describe('languageOf and isLanguage', () => {
    test('languageOf returns valid languages directly', () => {
      expect(languageOf('el')).toBe('el')
      expect(languageOf('en')).toBe('en')
    })

    test('languageOf falls back to el for null, undefined, or unsupported strings', () => {
      expect(languageOf(null)).toBe('el')
      expect(languageOf(undefined)).toBe('el')
      expect(languageOf('fr')).toBe('el')
      expect(languageOf('')).toBe('el')
    })

    test('isLanguage recognizes valid Language values', () => {
      expect(isLanguage('el')).toBe(true)
      expect(isLanguage('en')).toBe(true)
      expect(isLanguage('de')).toBe(false)
      expect(isLanguage(null)).toBe(false)
    })
  })

  describe('formatters', () => {
    test('money format: integer cents formatted as language-appropriate currency string', () => {
      // 350 cents = 3.50 EUR, formatted via COURIER_PAID_FOR_RETURN_TRIP
      const greekMoney = translate('el', 'server.event.COURIER_PAID_FOR_RETURN_TRIP', {
        courierId: 'c-1',
        amount: 350,
        currency: 'EUR',
      })
      expect(greekMoney).toContain('3,50\u00A0€')
    })

    test('decimal format: numbers formatted with language decimal mark', () => {
      const greekDecimal = translate('el', 'server.eventPart.ADD_ON_FIGURES', {
        extraKm: 1.5,
        extraMinutes: 4,
      })
      expect(greekDecimal).toContain('1,5 χλμ.')

      const englishDecimal = translate('en', 'server.eventPart.ADD_ON_FIGURES', {
        extraKm: 1.5,
        extraMinutes: 4,
      })
      expect(englishDecimal).toContain('1.5 km')
    })

    test('clock format: formats UTC ISO string as HH:mm in Europe/Athens timezone', () => {
      // 08:15 UTC = 10:15 in Europe/Athens (+2 in winter)
      const greekClock = translate('el', 'server.event.FOOD_READY', { at: '2026-11-20T08:15:00.000Z' })
      expect(greekClock).toBe('Το φαγητό ήταν έτοιμο στις 10:15')

      const englishClock = translate('en', 'server.event.FOOD_READY', { at: '2026-11-20T08:15:00.000Z' })
      expect(englishClock).toBe('Food ready at 10:15')
    })

    test('list format: joins parts with language-specific conjunction', () => {
      const parts = [
        { part: 'BOX' as const, params: { size: 'SMALL' } },
        { part: 'BOX' as const, params: { size: 'MEDIUM' } },
        { part: 'BOX' as const, params: { size: 'LARGE' } },
      ]

      const greekList = translate('el', 'server.event.SPLIT_REQUESTED', {
        count: 3,
        sizes: parts,
        splitId: 'split-1',
      })
      expect(greekList).toContain('Μικρό, Μεσαίο και Μεγάλο')

      const englishList = translate('en', 'server.event.SPLIT_REQUESTED', {
        count: 3,
        sizes: parts,
        splitId: 'split-1',
      })
      expect(englishList).toContain('Small, Medium and Large')
    })

    test('comma format: joins parts with comma and space', () => {
      const parts = [
        { part: 'STOP_PICKUP' as const, params: { shortId: '10' } },
        { part: 'STOP_DROPOFF' as const, params: { shortId: '10' } },
      ]

      const text = translate('en', 'server.eventPart.STACK_PAIRED', {
        otherDeliveryId: 'del-2',
        stops: parts,
      })
      expect(text).toContain('pickup 10, drop off 10')
    })

    test('nested key lookup $t(...) replaces nested translation keys', () => {
      const greek = translate('el', 'server.event.BOX_SIZE_ASSUMED', { size: 'LARGE', units: 50 })
      expect(greek).toContain('Μεγάλο')

      const english = translate('en', 'server.event.BOX_SIZE_ASSUMED', { size: 'LARGE', units: 50 })
      expect(english).toContain('Large')
    })
  })

  describe('renderEventMessage', () => {
    // Row 255: the three cancellation lines word who cancelled in both languages; no raw RESTAURANT, CUSTOMER or COOP.
    test('words cancelledBy in the cancellation lines, in English and Greek (row 255)', () => {
      expect(renderEventMessage('en', 'CANCELED_BY_ADMIN', { cancelledBy: 'COOP' })).toBe(
        'order canceled by admin (cancelled by: the co-op)'
      )
      expect(renderEventMessage('el', 'CANCELED_BY_ADMIN', { cancelledBy: 'COOP' })).toBe(
        'Ο διαχειριστής ακύρωσε την παραγγελία (ακύρωση από: τον συνεταιρισμό)'
      )
      const elPartner = renderEventMessage('el', 'CANCELED_BY_PARTNER', {
        deliveryId: 'del-1',
        partnerId: 'partner-1',
        cancelledBy: 'CUSTOMER',
      })
      expect(elPartner).toBe('Η παραγγελία del-1 ακυρώθηκε από το κατάστημα partner-1 (ακύρωση από: τον πελάτη)')
      const pay = { courierId: 'c-1', amount: 350, currency: 'EUR', policy: 'FULL_COMPENSATION', cancelledBy: 'RESTAURANT' }
      for (const language of ['en', 'el'] as const) {
        const line = renderEventMessage(language, 'CANCELLATION_PAY', pay)
        expect(line).not.toMatch(/RESTAURANT|CUSTOMER|COOP/)
      }
      expect(renderEventMessage('el', 'CANCELLATION_PAY', pay)).toContain('για ακύρωση από το κατάστημα')
    })

    test('renders event code with params in requested language', () => {
      const enMsg = renderEventMessage('en', 'FOOD_READY', { at: '2026-11-20T10:00:00.000Z' })
      expect(enMsg).toBe('Food ready at 12:00')

      const elMsg = renderEventMessage('el', 'FOOD_READY', { at: '2026-11-20T10:00:00.000Z' })
      expect(elMsg).toBe('Το φαγητό ήταν έτοιμο στις 12:00')
    })

    test('renders ACCEPTED_TOGETHER_AUTOMATICALLY in English and Greek (decision 128.2)', () => {
      const enMsg = renderEventMessage('en', 'ACCEPTED_TOGETHER_AUTOMATICALLY', {
        courierId: 'c-1',
        deliveryId: 'del-1',
        otherDeliveryId: 'del-2',
      })
      expect(enMsg).toBe(
        'Courier c-1 accepted delivery del-1, offered together with delivery del-2 (accepted automatically)'
      )

      const elMsg = renderEventMessage('el', 'ACCEPTED_TOGETHER_AUTOMATICALLY', {
        courierId: 'c-1',
        deliveryId: 'del-1',
        otherDeliveryId: 'del-2',
      })
      expect(elMsg).toBe(
        'Ο διανομέας c-1 αποδέχτηκε την παραγγελία del-1, που προτάθηκε μαζί με την παραγγελία del-2 (αυτόματη αποδοχή)'
      )
    })

    test('renders TIP_CHANGED_BY_RESTAURANT in English and Greek with real amounts (Row 160, clause 4)', () => {
      // English shows raw cents and currency code
      const enMsg = renderEventMessage('en', 'TIP_CHANGED_BY_RESTAURANT', {
        oldTip: 150,
        newTip: 0,
        currency: 'EUR',
      })
      expect(enMsg).toBe('Tip changed by the restaurant from 150 to 0 EUR (cents)')

      // Greek formats amounts with money format (e.g. 1,50 € and 0,00 €)
      const elMsg = renderEventMessage('el', 'TIP_CHANGED_BY_RESTAURANT', {
        oldTip: 150,
        newTip: 0,
        currency: 'EUR',
      })
      expect(elMsg).toBe('Το κατάστημα άλλαξε το φιλοδώρημα από 1,50\u00A0€ σε 0,00\u00A0€')

      // Also verify when raising tip from 0 to 250 cents
      const enMsgRaised = renderEventMessage('en', 'TIP_CHANGED_BY_RESTAURANT', {
        oldTip: 0,
        newTip: 250,
        currency: 'EUR',
      })
      expect(enMsgRaised).toBe('Tip changed by the restaurant from 0 to 250 EUR (cents)')

      const elMsgRaised = renderEventMessage('el', 'TIP_CHANGED_BY_RESTAURANT', {
        oldTip: 0,
        newTip: 250,
        currency: 'EUR',
      })
      expect(elMsgRaised).toBe('Το κατάστημα άλλαξε το φιλοδώρημα από 0,00\u00A0€ σε 2,50\u00A0€')

      // And via translate directly
      const enDirect = translate('en', 'server.event.TIP_CHANGED_BY_RESTAURANT', {
        oldTip: 100,
        newTip: 200,
        currency: 'EUR',
      })
      expect(enDirect).toBe('Tip changed by the restaurant from 100 to 200 EUR (cents)')

      const elDirect = translate('el', 'server.event.TIP_CHANGED_BY_RESTAURANT', {
        oldTip: 100,
        newTip: 200,
        currency: 'EUR',
      })
      expect(elDirect).toBe('Το κατάστημα άλλαξε το φιλοδώρημα από 1,00\u00A0€ σε 2,00\u00A0€')
    })
  })
  // Row 262: the no rider record while riders are skipped for the order names each one and until when, on Athens time.
  describe('NO_COURIER_AVAILABLE_SKIPPING and SKIPPED_UNTIL (row 262)', () => {
    // 12:20 UTC on 13 Dec = 14:20 in Europe/Athens (+2 in winter).
    const one = [{ part: 'SKIPPED_UNTIL' as const, params: { courierId: 'c-1', until: '2026-12-13T12:20:00.000Z' } }]
    const three = [
      { part: 'SKIPPED_UNTIL' as const, params: { courierId: 'c-1', until: '2026-12-13T12:20:00.000Z' } },
      { part: 'SKIPPED_UNTIL' as const, params: { courierId: 'c-2', until: '2026-12-13T12:30:00.000Z' } },
      { part: 'SKIPPED_UNTIL' as const, params: { courierId: 'c-3', until: '2026-12-13T12:40:00.000Z' } },
    ]

    test('one skipped rider, in English and Greek, the time on Athens time', () => {
      expect(renderEventMessage('en', 'NO_COURIER_AVAILABLE_SKIPPING', { skipped: one })).toBe(
        'No other rider free; not offered again to courier c-1 until 14:20. It is matched again when a rider is free or that time passes'
      )
      expect(renderEventMessage('el', 'NO_COURIER_AVAILABLE_SKIPPING', { skipped: one })).toBe(
        'Κανένας άλλος διανομέας διαθέσιμος· δεν προτείνεται ξανά στον διανομέα c-1 έως τις 14:20. Θα προταθεί ξανά μόλις βρεθεί διανομέας ή περάσει αυτή η ώρα'
      )
    })

    test('three skipped riders joined by the list word, each with their own time', () => {
      expect(renderEventMessage('en', 'NO_COURIER_AVAILABLE_SKIPPING', { skipped: three })).toBe(
        'No other rider free; not offered again to courier c-1 until 14:20, courier c-2 until 14:30 and courier c-3 until 14:40. It is matched again when a rider is free or that time passes'
      )
      expect(renderEventMessage('el', 'NO_COURIER_AVAILABLE_SKIPPING', { skipped: three })).toBe(
        'Κανένας άλλος διανομέας διαθέσιμος· δεν προτείνεται ξανά στον διανομέα c-1 έως τις 14:20, στον διανομέα c-2 έως τις 14:30 και στον διανομέα c-3 έως τις 14:40. Θα προταθεί ξανά μόλις βρεθεί διανομέας ή περάσει αυτή η ώρα'
      )
    })

    test('the plain NO_COURIER_AVAILABLE sentence is unchanged', () => {
      expect(renderEventMessage('en', 'NO_COURIER_AVAILABLE', {})).toBe(
        'No rider free; the delivery waits and is matched again when one is'
      )
    })
  })

  // Row 369: the words for a rider left out for good, and the board's two waiting lines.
  describe('row 369 sentences', () => {
    const forGood = { part: 'SKIPPED_FOR_GOOD' as const, params: { courierId: 'c-1' } }
    const timed = { part: 'SKIPPED_UNTIL' as const, params: { courierId: 'c-2', until: '2026-12-13T12:30:00.000Z' } }

    test('only withdrawn riders, in English and Greek, with no time', () => {
      expect(renderEventMessage('en', 'NO_COURIER_AVAILABLE_WITHDRAWN', { skipped: [forGood] })).toBe(
        'No other rider free; not offered again to courier c-1 (offer withdrawn). It is matched again when another rider is free'
      )
      expect(renderEventMessage('el', 'NO_COURIER_AVAILABLE_WITHDRAWN', { skipped: [forGood] })).toBe(
        'Κανένας άλλος διανομέας διαθέσιμος· δεν προτείνεται ξανά στον διανομέα c-1 (η πρόταση αποσύρθηκε). Θα προταθεί ξανά μόλις βρεθεί άλλος διανομέας'
      )
    })

    test('a timed and a withdrawn rider together', () => {
      expect(renderEventMessage('en', 'NO_COURIER_AVAILABLE_SKIPPING', { skipped: [timed, forGood] })).toBe(
        'No other rider free; not offered again to courier c-2 until 14:30 and courier c-1 (offer withdrawn). It is matched again when a rider is free or that time passes'
      )
    })

    test.each([
      ['en', 'NO_COURIER_ACCEPTED', 'No rider yet'],
      ['el', 'NO_COURIER_ACCEPTED', 'Χωρίς διανομέα ακόμα'],
      ['en', 'WAITING_DISPATCH_STOPPED', 'Waiting, dispatch is stopped'],
      ['el', 'WAITING_DISPATCH_STOPPED', 'Περιμένει, οι διανομές έχουν σταματήσει'],
    ] as const)('the board line in %s for %s', (language, code, words) => {
      expect(translate(language, `server.board.${code}`)).toBe(words)
    })

    // Spec 0109 (AC-13): the four money sentences, word for word as the spec's table has them.
    test.each([
      ['en', 'PAY_OWED', 'Pay still owed to the rider. The app keeps trying.'],
      ['el', 'PAY_OWED', 'Οφείλεται ακόμα αμοιβή στον διανομέα. Η εφαρμογή συνεχίζει να προσπαθεί.'],
      ['en', 'PAY_OWED_STOPPED', 'Pay still owed to the rider. The app stopped trying, it needs fixing by hand.'],
      [
        'el',
        'PAY_OWED_STOPPED',
        'Οφείλεται ακόμα αμοιβή στον διανομέα. Η εφαρμογή σταμάτησε να προσπαθεί, χρειάζεται διόρθωση με το χέρι.',
      ],
      ['en', 'MONEY_RECORDS_UNFINISHED', 'Payment records unfinished. The app keeps trying.'],
      [
        'el',
        'MONEY_RECORDS_UNFINISHED',
        'Οι εγγραφές πληρωμής δεν έχουν ολοκληρωθεί. Η εφαρμογή συνεχίζει να προσπαθεί.',
      ],
      [
        'en',
        'MONEY_RECORDS_UNFINISHED_STOPPED',
        'Payment records unfinished. The app stopped trying, they need fixing by hand.',
      ],
      [
        'el',
        'MONEY_RECORDS_UNFINISHED_STOPPED',
        'Οι εγγραφές πληρωμής δεν έχουν ολοκληρωθεί. Η εφαρμογή σταμάτησε να προσπαθεί, χρειάζεται διόρθωση με το χέρι.',
      ],
    ] as const)('AC-13: the money row in %s for %s', (language, code, words) => {
      expect(translate(language, `server.board.${code}`)).toBe(words)
    })
  })
})

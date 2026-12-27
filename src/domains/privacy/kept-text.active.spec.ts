import { createHash, createHmac } from 'crypto'
import {
  COUNTRY_CODE_PREFIXES,
  DATE_RULE_FOUND,
  DATE_RULE_NOT_FOUND,
  EMAIL_BOUNDARY_SHOULD_MATCH,
  EMAIL_BOUNDARY_SHOULD_NOT_MATCH,
  EMAIL_SHOULD_MATCH,
  EMAIL_SHOULD_NOT_MATCH,
  GREEK_MOBILE_SHOULD_MATCH,
  LONG_REPEATED_PIECES,
  PATTERN_LINE_FOUND,
  PATTERN_LINE_NOT_FOUND,
  PREVIOUS_SEVEN_WAYS,
  SPEC_0115_FOUND,
  SPEC_0115_NOT_FOUND,
} from 'src/persistence/repositories/cleaned-copy-patterns.spec'
import {
  CUSTOMER_SOURCES,
  CustomerRow,
  EMAIL_PATTERN,
  GREEK_MOBILE_PATTERN,
  KEPT_TYPED_TEXT,
  knownCustomers,
  namesACustomer,
  textCode,
} from './kept-text'

// Spec 0078 (row 46 slice 5), AC-27, the operator's decision of 18 December (clause C): what counts as a customer in the
// text the cleaned copy keeps (order references, item names, bill and payment references), and what that text becomes.
// Written from the operator's rule, not from the code. Counts: a known customer's phone of ten digits or more, with or
// without the country code and with separators, also beside another number; a Greek mobile in the ways people write
// one, even when nobody is known; an email address; a known customer's full name; and, on a delivery's own references,
// one word of 3 letters or more of THAT delivery's customer. Does not count: an order number beside a date, an 8 digit
// number, ten digits inside a longer number or an id or a decimal, joining words, a dish sharing a word with a name,
// another customer's first name alone, and a code already made. Pure functions, so no database here.

const MARIA: CustomerRow = { name: 'Μαρία Παπαδοπούλου', phone: '+306912345678' }
const JOHN: CustomerRow = { name: 'John Smith', phone: '2421012345' }
const known = knownCustomers([MARIA, JOHN])
const nobodyKnown = knownCustomers([])
const SECRET = Buffer.from('01'.repeat(32), 'hex')
const OTHER_SECRET = Buffer.from('02'.repeat(32), 'hex')

// Independent reference HMAC computed directly with Node crypto (never by calling textCode).
function expectedRefCode(text: string, secret: Buffer = SECRET): string {
  const hex = createHmac('sha256', secret).update(`Ref:${text}`, 'utf8').digest('hex').slice(0, 8)
  return `Ref ${hex}`
}

describe('Which kept texts are searched (clause C, spec 0113)', () => {
  test('exactly the texts a person or another system types (twenty-six), in this order', () => {
    expect(KEPT_TYPED_TEXT.map(({ table, column, param }) => [table, column, param].filter(Boolean).join('.'))).toEqual(
      [
        'Delivery.orderReference',
        'Delivery.externalId',
        'Delivery.externalStoreId',
        'Delivery.idempotencyKey',
        'Delivery.pickupBusinessName',
        'ProductReport.itemName',
        'DeliveryEvent.messageParams.itemName',
        'PartnerBill.reference',
        'Payout.description',
        'Payout.statementDescriptor',
        'Refund.description',
        'ShiftDateChange.note',
        'ShiftSlotChange.before.note',
        'ShiftSlotChange.after.note',
        'SettingChange.oldValue.note',
        'SettingChange.newValue.note',
        'RemovalReason.label',
        'RemovalReason.labelEl',
        'DeliveryRemovalRequest.label',
        'DeliveryRemovalRequest.labelEl',
        'DeliveryEvent.messageParams.label',
        'DeliveryEvent.messageParams.labelEl',
        'SettingChange.oldValue.label',
        'SettingChange.oldValue.labelEl',
        'SettingChange.newValue.label',
        'SettingChange.newValue.labelEl',
      ]
    )
  })

  test('the customers come from deliveries, quotes, saved customers and open data requests', () => {
    expect(CUSTOMER_SOURCES.map(({ table }) => table)).toEqual([
      'Delivery',
      'DeliveryQuote',
      'SavedCustomer',
      'DataRequest',
    ])
    // A data request knows a phone only.
    expect(CUSTOMER_SOURCES.find(({ table }) => table === 'DataRequest')?.name).toBeUndefined()
  })

  test('only the four references on the delivery itself use its own customer; an item name, bill reference, shift note or removal label does not', () => {
    const own = KEPT_TYPED_TEXT.filter((text) => text.onItsDelivery).map((text) => text.column)
    expect(own).toEqual(['orderReference', 'externalId', 'externalStoreId', 'idempotencyKey'])
  })

  test('only Delivery.pickupBusinessName keeps a text matching a restaurant name', () => {
    const stays = KEPT_TYPED_TEXT.filter((text) => text.restaurantNamesStay).map(({ table, column, param }) =>
      [table, column, param].filter(Boolean).join('.')
    )
    expect(stays).toEqual(['Delivery.pickupBusinessName'])
  })
})

describe('The code a text becomes (clause C1, spec 0116)', () => {
  test.each(['Μαρία 6912345678', 'Eleni Papadaki', 'kitchen@example.gr'])(
    '"%s" becomes "Ref " plus 8 hex characters of HMAC-SHA256 over "Ref:" and the text, not plain SHA-256',
    (text) => {
      const code = textCode(text, SECRET)
      expect(code).toMatch(/^Ref [0-9a-f]{8}$/)
      expect(code).toBe(expectedRefCode(text, SECRET))
      const plainHash = createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 8)
      expect(code).not.toBe(`Ref ${plainHash}`)
      expect(textCode(text, OTHER_SECRET)).not.toBe(code)
    }
  )

  test('the same text with the same secret always gets the same code, and another text another code', () => {
    expect(textCode('Eleni #12', SECRET)).toBe(textCode('Eleni #12', SECRET))
    expect(textCode('Eleni #12', SECRET)).not.toBe(textCode('Eleni #13', SECRET))
  })

  test('a code already made names nobody, so a second run replaces nothing more, also when the customer is called "Test Ref"', () => {
    const withTestRef = knownCustomers([MARIA, { name: 'Test Ref', phone: null }])
    expect(namesACustomer('Ref 1a2b3c4d', 'Μαρία Παπαδοπούλου', known)).toBe(false)
    expect(namesACustomer('Ref 1a2b3c4d', 'Test Ref', withTestRef)).toBe(false)
    expect(namesACustomer(textCode('Ref 12', SECRET), 'Test Ref', withTestRef)).toBe(false)
    expect(
      namesACustomer(
        textCode('Eleni Papadaki', SECRET),
        'Eleni Papadaki',
        knownCustomers([{ name: 'Eleni Papadaki', phone: null }])
      )
    ).toBe(false)
  })

  test('"Ref 12" and non-code lookalikes on a "Test Ref" customer order still name the customer', () => {
    const withTestRef = knownCustomers([{ name: 'Test Ref', phone: null }])
    for (const text of [
      'Ref 12',
      'Ref 1a2b3c4g',
      'Ref 1a2b3c4',
      'Ref 1a2b3c4d5',
      'Ref 1A2B3C4D',
      'Ref 1a2b3c4d extra',
    ]) {
      expect(namesACustomer(text, 'Test Ref', withTestRef)).toBe(true)
    }
  })
})

describe("A known customer's phone (clause C4)", () => {
  test.each([
    ['without the country code', '6912345678'],
    ['with +30', '+306912345678'],
    ['with spaces', '+30 691 234 5678'],
    ['with 0030', '0030 6912345678'],
    ['with dashes', '691-234-5678'],
    ['with brackets and dots', '(691) 234.5678'],
    ['inside a sentence', 'Order for 691 234 5678 please'],
    ['beside an order number', '1042 691 234 5678'],
    ['beside an order number, written together', '1042 6912345678'],
    ['after a hash and a number', '#1042/6912345678'],
  ])('is found %s: "%s"', (_name, text) => {
    expect(namesACustomer(text, null, known)).toBe(true)
  })

  test("another known customer's landline is found too, spaced or not", () => {
    expect(namesACustomer('2421012345', null, known)).toBe(true)
    expect(namesACustomer('24210 12345', null, known)).toBe(true)
  })

  test.each(['123456 24210 99999', '123456-24210-99999', '24210 99999 123456', '24210-99999 123456'])(
    'a known landline beside a number of 5 digits or more, written with separators: "%s"',
    (text) => {
      const withLandline = knownCustomers([{ name: null, phone: '2421099999' }])
      expect(namesACustomer(text, null, withLandline)).toBe(true)
    }
  )

  test('a phone with another country code is the same phone (the last ten digits)', () => {
    expect(namesACustomer('+1 691 234 5678', null, known)).toBe(true)
  })

  test('a landline nobody knows is not found', () => {
    expect(namesACustomer('2421098765', null, known)).toBe(false)
  })
})

describe('A Greek mobile, nobody known (clause C4, spec 0115)', () => {
  const WAYS = PREVIOUS_SEVEN_WAYS

  test.each(WAYS)('"%s" is found (AC-3)', (text) => {
    expect(namesACustomer(text, null, nobodyKnown)).toBe(true)
  })

  test.each(COUNTRY_CODE_PREFIXES)(
    'with the prefix "%s" it is found, in each of the seven previous ways (AC-3)',
    (prefix) => {
      for (const way of WAYS) expect(namesACustomer(`${prefix}${way}`, null, nobodyKnown)).toBe(true)
    }
  )

  test('every text the shared list expects to be found is found (AC-3, AC-4)', () => {
    const pattern = new RegExp(GREEK_MOBILE_PATTERN)
    for (const text of GREEK_MOBILE_SHOULD_MATCH) {
      expect(namesACustomer(text, null, nobodyKnown)).toBe(true)
      expect(pattern.test(text)).toBe(true)
    }
  })

  test('beside an order number, or in a sentence', () => {
    expect(namesACustomer('1042 698 765 4321', null, nobodyKnown)).toBe(true)
    expect(namesACustomer('tip for 698 7654321 please', null, nobodyKnown)).toBe(true)
  })

  test('the database is asked the very same pattern (clause C6)', () => {
    const pattern = new RegExp(GREEK_MOBILE_PATTERN)
    for (const way of WAYS) expect(pattern.test(way)).toBe(true)
    expect(pattern.test('#6912 18/12/26')).toBe(false)
  })

  test('a Greek mobile touching the raised dot (U+0387) or an accented Greek capital (U+0386, U+0388, U+038F) is found, while one touching a Latin letter or a digit on either side is not', () => {
    const pattern = new RegExp(GREEK_MOBILE_PATTERN)
    for (const text of [
      '\u03876912345678',
      'Παραγγελία\u03876912345678',
      '6912345678\u0387',
      '\u03866912345678',
      '\u03886912345678',
      '6912345678\u0386',
      '6912345678\u038f',
    ]) {
      expect(namesACustomer(text, null, nobodyKnown)).toBe(true)
      expect(pattern.test(text)).toBe(true)
    }
    for (const text of ['a6912345678', 'Z6912345678', '6912345678a', '6912345678Z', '16912345678', '69123456780']) {
      expect(namesACustomer(text, null, nobodyKnown)).toBe(false)
      expect(pattern.test(text)).toBe(false)
    }
  })

  // Spec 0115 (AC-1): every text of the *Found* table, alone and inside a sentence, with nobody known.
  test.each(SPEC_0115_FOUND)('spec 0115 Found: %j is found alone and inside a sentence (AC-1)', (text) => {
    expect(namesACustomer(text, null, nobodyKnown)).toBe(true)
    expect(namesACustomer(`Order ${text} please`, null, nobodyKnown)).toBe(true)
  })

  // Spec 0115 (AC-1): every *Found* way that starts with 6 or a bracket (and has no country code yet) after each prefix.
  const FOUND_WITHOUT_COUNTRY_CODE = SPEC_0115_FOUND.filter((text) => /^[6(]/.test(text))

  test.each(COUNTRY_CODE_PREFIXES)(
    'spec 0115 Found: each way starting with 6 or "(" is also found after "%s" (AC-1)',
    (prefix) => {
      for (const text of FOUND_WITHOUT_COUNTRY_CODE) {
        const prefixed = `${prefix}${text}`
        expect(namesACustomer(prefixed, null, nobodyKnown)).toBe(true)
        expect(namesACustomer(`Call ${prefixed} now`, null, nobodyKnown)).toBe(true)
      }
    }
  )

  // Spec 0115 (AC-2): every text of the *Not found* table, alone and inside a sentence, with nobody known.
  test.each(SPEC_0115_NOT_FOUND)('spec 0115 Not found: %j is not found alone or inside a sentence (AC-2)', (text) => {
    expect(namesACustomer(text, null, nobodyKnown)).toBe(false)
    expect(namesACustomer(`Order ${text} please`, null, nobodyKnown)).toBe(false)
  })

  // Spec 0115 (AC-1, AC-2): the 4-2-2-2 date rule in both orders (day-month-year and year-month-day) and at its edges.
  test('the 4-2-2-2 date rule keeps real dates in either order (any year) and finds day 00 or 32 and month 00 or 13', () => {
    for (const text of DATE_RULE_NOT_FOUND) {
      expect(namesACustomer(text, null, nobodyKnown)).toBe(false)
      expect(namesACustomer(`Order ${text} please`, null, nobodyKnown)).toBe(false)
    }
    for (const text of DATE_RULE_FOUND) {
      expect(namesACustomer(text, null, nobodyKnown)).toBe(true)
      expect(namesACustomer(`Order ${text} please`, null, nobodyKnown)).toBe(true)
      for (const prefix of COUNTRY_CODE_PREFIXES) {
        expect(namesACustomer(`${prefix}${text}`, null, nobodyKnown)).toBe(true)
      }
    }
  })

  // Spec 0115 (AC-1, AC-3): each individual line and character class of GREEK_MOBILE_PATTERN, alone and in a sentence.
  test.each(PATTERN_LINE_FOUND)(
    'spec 0115 pinned way: %j is found alone and inside a sentence (AC-1, AC-3)',
    (text) => {
      expect(namesACustomer(text, null, nobodyKnown)).toBe(true)
      expect(namesACustomer(`Order ${text} please`, null, nobodyKnown)).toBe(true)
    }
  )

  // Spec 0115 (AC-2): signs kept out of SEPARATOR and SPACE_OR_DASH, alone and in a sentence.
  test.each(PATTERN_LINE_NOT_FOUND)(
    'spec 0115 pinned exclusion: %j is not found alone or inside a sentence (AC-2)',
    (text) => {
      expect(namesACustomer(text, null, nobodyKnown)).toBe(false)
      expect(namesACustomer(`Order ${text} please`, null, nobodyKnown)).toBe(false)
    }
  )
})

describe('An email address (clause C4)', () => {
  test.each(['kitchen@example.gr', 'Orders.Nosh+12@mail.example.co.uk', 'for kitchen@example.gr please'])(
    'is found in "%s" with nobody known',
    (text) => {
      expect(namesACustomer(text, null, nobodyKnown)).toBe(true)
    }
  )

  test.each(['ring @ the door', '@example.gr', 'someone@localhost', 'N-1042'])('"%s" is not an address', (text) => {
    expect(namesACustomer(text, null, nobodyKnown)).toBe(false)
  })

  test('the database is asked the very same pattern (clause C6)', () => {
    const pattern = new RegExp(EMAIL_PATTERN, 'i')
    expect(pattern.test('kitchen@example.gr')).toBe(true)
    expect(pattern.test('ring @ the door')).toBe(false)
  })

  // Row 429 (2a): the optimised EMAIL_PATTERN must match the exact same texts as the older pattern.
  describe('agrees with the older email pattern on every boundary and character class (row 429)', () => {
    const olderPattern = new RegExp('[a-z0-9._%+-]+@[a-z0-9.-]+[.][a-z]{2,}', 'i')
    const currentPattern = new RegExp(EMAIL_PATTERN, 'i')

    test.each([...EMAIL_SHOULD_MATCH, ...EMAIL_BOUNDARY_SHOULD_MATCH])(
      'finds %j (EMAIL_PATTERN, older pattern and namesACustomer all say true)',
      (text) => {
        expect(olderPattern.test(text)).toBe(true)
        expect(currentPattern.test(text)).toBe(true)
        expect(namesACustomer(text, null, nobodyKnown)).toBe(true)
      }
    )

    test.each([...EMAIL_SHOULD_NOT_MATCH, ...EMAIL_BOUNDARY_SHOULD_NOT_MATCH])(
      'does not find %j (EMAIL_PATTERN agrees with the older pattern)',
      (text) => {
        expect(olderPattern.test(text)).toBe(false)
        expect(currentPattern.test(text)).toBe(false)
      }
    )

    test.each(EMAIL_BOUNDARY_SHOULD_NOT_MATCH)('namesACustomer says false for non-email %j', (text) => {
      expect(namesACustomer(text, null, nobodyKnown)).toBe(false)
    })
  })
})

describe('What does not count (clause C5)', () => {
  test.each(['#6912 18/12/26', '6912 18-12-26', '69 18-12-2026', '6912 18.12.2026'])(
    'an order number beside a date: "%s"',
    (text) => {
      expect(namesACustomer(text, null, known)).toBe(false)
      expect(namesACustomer(text, null, nobodyKnown)).toBe(false)
    }
  )

  test.each(['N-1042', '#1042', 'Order 1042', '2026-12-18', '18/12/2026', '18.12.2026 10:30', 'T-12 B-7'])(
    'the ordinary order number or date "%s"',
    (text) => {
      expect(namesACustomer(text, null, known)).toBe(false)
    }
  )

  test('an 8 digit number equal to a known 8 digit phone', () => {
    const shortPhone = knownCustomers([{ name: null, phone: '21012345' }])
    expect(namesACustomer('21012345', null, shortPhone)).toBe(false)
    expect(namesACustomer('ref 2101 2345', null, shortPhone)).toBe(false)
  })

  test.each([
    ['inside a longer number', '16912345678'],
    ['inside an 11 digit number', '69123456789'],
    ['five digits either side', '123456912345678123'],
    ['inside a long number', '99991234567890123456'],
    ['inside an id', 'ck6912345678ab'],
    ['as the decimals of a number', '39.6912345678'],
    ['as a decimal with a dot', '69.12345678'],
  ])('a Greek mobile\'s ten digits %s is not one, with nobody known: "%s"', (_name, text) => {
    expect(namesACustomer(text, null, nobodyKnown)).toBe(false)
  })

  // A known customer's own ten digits count wherever they stand: a till may build its key from them, and a chance match costs only a code.
  test.each([
    ['inside an id', 'ck6912345678ab'],
    ['after a decimal point', '39.6912345678'],
  ])('ten digits of a known customer %s are found: "%s"', (_name, text) => {
    expect(namesACustomer(text, null, known)).toBe(true)
  })

  test.each(['του', 'της', 'και', 'the', 'and', 'Άννα του Νίκου'])(
    'a joining word shared with a name: "%s" on a delivery of Άννα του Νίκου',
    (text) => {
      const own = 'Άννα του Νίκου'
      // Άννα and Νίκου are names; the words that only join them are not.
      expect(namesACustomer(text === own ? 'του' : text, own, nobodyKnown)).toBe(false)
    }
  )

  test('a joining word is not a name, but the name beside it still is', () => {
    expect(namesACustomer('Νίκου #12', 'Άννα του Νίκου', nobodyKnown)).toBe(true)
    expect(namesACustomer('Άννα #12', 'Άννα του Νίκου', nobodyKnown)).toBe(true)
  })

  test("a dish that shares one word with the customer's name, on an item (no own customer)", () => {
    const margarita = knownCustomers([{ name: 'Μαργαρίτα Κώστα', phone: null }])
    expect(namesACustomer('Πίτσα Μαργαρίτα', null, margarita)).toBe(false)
    expect(namesACustomer('Μαργαρίτα Κώστα', null, margarita)).toBe(true)
  })

  test("another customer's first name alone, or a last name alone, on a text about nobody", () => {
    expect(namesACustomer('Μαρία', null, known)).toBe(false)
    expect(namesACustomer('Παπαδοπούλου', null, known)).toBe(false)
    expect(namesACustomer('John', null, known)).toBe(false)
  })

  test("another customer's first name alone on a text about a different delivery", () => {
    expect(namesACustomer('Μαρία', 'Ελένη Κωστά', known)).toBe(false)
  })

  test('words are not cut in the middle of another word', () => {
    expect(namesACustomer('ΜαρίαΠαπαδοπούλου', null, known)).toBe(false)
  })

  test('an empty text', () => {
    expect(namesACustomer('', 'Μαρία Παπαδοπούλου', known)).toBe(false)
  })
})

describe("A known customer's full name (clause C4)", () => {
  test.each([
    ['as written', 'Μαρία Παπαδοπούλου'],
    ['in capitals, with no accents', 'ΜΑΡΙΑ ΠΑΠΑΔΟΠΟΥΛΟΥ'],
    ['with the accents left out', 'Μαρια Παπαδοπουλου'],
    ['with punctuation between', 'μαρία, παπαδοπούλου!'],
    ['inside a longer text', 'Order #5 for Μαρία Παπαδοπούλου, door 3'],
    ['at the very end', 'for Μαρία Παπαδοπούλου'],
    ['a Latin name in any case', 'JOHN SMITH'],
    ['a Latin name with punctuation', 'john-smith'],
  ])('is found %s: "%s"', (_name, text) => {
    expect(namesACustomer(text, null, known)).toBe(true)
  })

  test('a name of three words is found as a whole', () => {
    const long = knownCustomers([{ name: 'Anna Maria Kosta', phone: null }])
    expect(namesACustomer('for ANNA maria, kosta', null, long)).toBe(true)
  })

  test('a customer with one word for a name is not a full name: it is found only beside their own delivery', () => {
    const single = knownCustomers([{ name: 'Μαρία', phone: null }])
    expect(namesACustomer('Μαρία', null, single)).toBe(false)
    expect(namesACustomer('Μαρία', 'Μαρία', single)).toBe(true)
  })
})

describe("On a delivery's own references, any word of its own customer (clause C4)", () => {
  test("a single word of 3 letters or more of the delivery's own customer counts", () => {
    expect(namesACustomer('Μαρία #12', 'Μαρία Παπαδοπούλου', nobodyKnown)).toBe(true)
    expect(namesACustomer('Παπαδοπούλου 12', 'Μαρία Παπαδοπούλου', nobodyKnown)).toBe(true)
    expect(namesACustomer('ΜΑΡΙΑ', 'Μαρία Παπαδοπούλου', nobodyKnown)).toBe(true)
  })

  test('a word of 2 letters does not', () => {
    expect(namesACustomer('Λι 12', 'Γιώργος Λι', nobodyKnown)).toBe(false)
    expect(namesACustomer('Γιώργος', 'Γιώργος Λι', nobodyKnown)).toBe(true)
  })

  test('a delivery with no name on it has no own customer', () => {
    expect(namesACustomer('Μαρία', '', nobodyKnown)).toBe(false)
    expect(namesACustomer('Μαρία', null, nobodyKnown)).toBe(false)
  })
})

describe('Very long text answers quickly (clause C)', () => {
  // Generous: this fails only if the time grows with the square of the text, not for a slow machine.
  const LIMIT_MS = 15_000

  test('thousands of short number groups', () => {
    const text = Array.from({ length: 20_000 }, (_, i) => String(i % 97)).join(' ')
    const started = Date.now()
    const answer = namesACustomer(text, 'Μαρία Παπαδοπούλου', known)
    expect(Date.now() - started).toBeLessThan(LIMIT_MS)
    expect(typeof answer).toBe('boolean')
  })

  test('thousands of words, with a thousand known customers', () => {
    const many = knownCustomers(
      Array.from({ length: 1000 }, (_, i) => ({ name: `Name${i} Surname${i}`, phone: `69${String(10000000 + i)}` }))
    )
    const text = Array.from({ length: 30_000 }, (_, i) => `word${i % 500}`).join(' ')
    const started = Date.now()
    const answer = namesACustomer(text, 'Μαρία Παπαδοπούλου', many)
    expect(Date.now() - started).toBeLessThan(LIMIT_MS)
    expect(answer).toBe(false)
  })

  test('a very long run of digits, and a very long run of digit groups', () => {
    const started = Date.now()
    namesACustomer('9'.repeat(100_000), null, known)
    namesACustomer('69 '.repeat(30_000), null, known)
    namesACustomer('6 '.repeat(50_000) + '6912', null, nobodyKnown)
    expect(Date.now() - started).toBeLessThan(LIMIT_MS)
  })

  // Spec 0115 (AC-7): 100,000 repeats of each short piece answer in under 2 seconds in JavaScript.
  test.each(LONG_REPEATED_PIECES)(
    '100,000 repeats of $piece answer in under 2 seconds in JavaScript (spec 0115, AC-7)',
    ({ piece, matches }) => {
      const pattern = new RegExp(GREEK_MOBILE_PATTERN)
      const text = piece.repeat(100_000)
      const started = Date.now()
      const matched = pattern.test(text)
      const elapsedMs = Date.now() - started
      expect(elapsedMs).toBeLessThan(2_000)
      expect(matched).toBe(matches)
    }
  )

  // Row 429 (2b): 100,000 characters with no space took ~5 seconds with the older email pattern and ~1 ms now.
  // A 1,000 ms limit still passes comfortably on a machine six times slower, and fails immediately on the older pattern.
  describe('email search on 100,000 characters with no space (row 429)', () => {
    const EMAIL_LONG_TEXT_LIMIT_MS = 1_000
    const emailPattern = new RegExp(EMAIL_PATTERN, 'i')

    test('100,000 characters with no space and no address answers false quickly', () => {
      const letters = 'a'.repeat(100_000)
      const pluses = '+'.repeat(100_000)

      const started = Date.now()
      expect(emailPattern.test(letters)).toBe(false)
      expect(emailPattern.test(pluses)).toBe(false)
      expect(namesACustomer(letters, null, nobodyKnown)).toBe(false)
      expect(namesACustomer(pluses, null, nobodyKnown)).toBe(false)
      expect(Date.now() - started).toBeLessThan(EMAIL_LONG_TEXT_LIMIT_MS)
    })

    test('100,000 characters followed by a real address at the end still finds it quickly', () => {
      const separated = `${'a'.repeat(100_000)} eleni@example.gr`
      const glued = `${'a'.repeat(100_000)}@example.gr`

      const started = Date.now()
      expect(emailPattern.test(separated)).toBe(true)
      expect(emailPattern.test(glued)).toBe(true)
      expect(namesACustomer(separated, null, nobodyKnown)).toBe(true)
      expect(namesACustomer(glued, null, nobodyKnown)).toBe(true)
      expect(Date.now() - started).toBeLessThan(EMAIL_LONG_TEXT_LIMIT_MS)
    })
  })
})

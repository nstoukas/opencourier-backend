import { nationalDigits, normalisePhone, withoutExtraZero } from './phone'

describe('normalisePhone (AC-4)', () => {
  it('normalises Greek mobile numbers in different formats to E.164 (+30...)', () => {
    expect(normalisePhone('6912345678')).toBe('+306912345678')
    expect(normalisePhone('+30 691 234 5678')).toBe('+306912345678')
    expect(normalisePhone('0030 6912345678')).toBe('+306912345678')
  })

  it('accepts a Greek landline and normalises it to E.164', () => {
    expect(normalisePhone('2421012345')).toBe('+302421012345')
  })

  it('accepts a foreign phone number with country code and normalises it to E.164', () => {
    expect(normalisePhone('+44 20 7946 0958')).toBe('+442079460958')
  })

  // Row 296 (f): foreign phone spellings with optional (0), 00-prefix, and E.164 produce the same stored phone.
  it('normalises French spellings with (0), 0033, and +33 to the same E.164 number', () => {
    expect(normalisePhone('+33 (0)6 12 34 56 78')).toBe('+33612345678')
    expect(normalisePhone('0033612345678')).toBe('+33612345678')
    expect(normalisePhone('+33612345678')).toBe('+33612345678')
  })

  // Row 296, agy's review: Italy keeps its leading 0, so "+39 06" and "+39 6" are two different numbers; Cyprus and
  // some German landlines are shorter than nine digits.
  it.each([
    ['+39 06 1234 5678', '+390612345678'],
    ['0039 06 1234 5678', '+390612345678'],
    ['+39 6 1234 5678', '+39612345678'],
    ['+357 99 123456', '+35799123456'],
    ['0035799123456', '+35799123456'],
    ['+49 (0)30 123456', '+4930123456'],
    ['0049 30 123456', '+4930123456'],
  ])('normalises %j to %s', (input, stored) => {
    expect(normalisePhone(input)).toBe(stored)
  })

  it('returns null for impossible phone numbers or invalid input', () => {
    expect(normalisePhone('123')).toBeNull()
    expect(normalisePhone('abc')).toBeNull()
    expect(normalisePhone('')).toBeNull()
  })
})

describe('nationalDigits (spec 0078 AC-14, row 296)', () => {
  it('returns the national number without country code or trunk zero (9 digits for France, 10 for Greece)', () => {
    expect(nationalDigits('+33612345678')).toBe('612345678')
    expect(nationalDigits('+33 (0)6 12 34 56 78')).toBe('612345678')
    expect(nationalDigits('+306912345678')).toBe('6912345678')
    expect(nationalDigits('+447612345678')).toBe('7612345678')
  })

  it("keeps Italy's leading 0, and is as short as the country's number is", () => {
    expect(nationalDigits('+390612345678')).toBe('0612345678')
    expect(nationalDigits('+35799123456')).toBe('99123456')
    expect(nationalDigits('+4930123456')).toBe('30123456')
  })

  it('falls back to digits only when the input cannot be parsed as a phone', () => {
    expect(nationalDigits('123-456')).toBe('123456')
  })
})

// Row 384: a Greek number written with a 0 before it, "+30 (0)691…", cannot be dialled.
describe('the extra 0 of a Greek number (row 384)', () => {
  it.each([
    '+30 (0)691 234 5678',
    '+30 ( 0 ) 691 234 5678',
    '+30(0)6912345678',
    '+30 0691 234 5678',
    '+30-(0)-691-234-5678',
    '+30.0.691.234.5678',
    '  +30 (0)691 234 5678  ',
    '0030 (0)691 234 5678',
    '00 30 (0)691 234 5678',
  ])('stores %j as +306912345678', (typed) => {
    expect(normalisePhone(typed)).toBe('+306912345678')
  })

  it('drops it from a landline too', () => {
    expect(normalisePhone('+30 (0)24210 12345')).toBe('+302421012345')
  })

  // Greek numbers never start with 0 after +30, so none of these can be dialled as written. Stored with the 0 they
  // would reach the rider as a call button that fails.
  it.each(['(+30) (0)691 234 5678', '0691 234 5678', '+30 (0)691/234/5678'])(
    'never stores %j with a 0 after +30: it is fixed or refused',
    (typed) => {
      expect([null, '+306912345678']).toContain(normalisePhone(typed))
    }
  )

  it('keeps the spaces and brackets around the 0, for a number shown as typed', () => {
    expect(withoutExtraZero('+30 (0)24210 12345')).toBe('+30 24210 12345')
    expect(withoutExtraZero('0030 (0) 24210-12345')).toBe('0030 24210-12345')
  })

  it.each([
    // Countries that write such a 0 are the library's business, and Italy's 0 is part of the number.
    '+39 06 1234 5678',
    '+33 (0)6 12 34 56 78',
    '+44 (0)20 7946 0958',
    '+306912345678',
    '2421012345',
    // Not a whole Greek number after the 0: left for the check that follows to judge.
    '+30 (0)691 234 567',
    'no phone',
    '',
  ])('leaves %j as it is', (typed) => {
    expect(withoutExtraZero(typed)).toBe(typed)
  })

  it("keeps Italy's 0 and reads a French (0) through the library", () => {
    expect(normalisePhone('+39 06 1234 5678')).toBe('+390612345678')
    expect(normalisePhone('+33 (0)6 12 34 56 78')).toBe('+33612345678')
  })

  it('drops the 0 with text typed after the number', () => {
    expect(normalisePhone('+30 069 1234 5678 x')).toBe('+306912345678')
  })

  // A request body can hold this much; a pattern that tries every split of the spaces would take seconds.
  it('answers a very long hostile text quickly', () => {
    const hostile = '+300' + ' '.repeat(100_000) + 'x'
    const started = Date.now()

    normalisePhone(hostile)

    expect(Date.now() - started).toBeLessThan(500)
  })
})

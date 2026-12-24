import {
  DISPATCH_PHONE_NUMBER_REFUSAL,
  normalizeDispatchPhoneNumber,
} from './dispatch-phone-number'

describe('normalizeDispatchPhoneNumber (row 72, decision 72.1)', () => {
  describe('punctuation and whitespace stripping', () => {
    it('removes spaces, dashes, dots and brackets', () => {
      expect(normalizeDispatchPhoneNumber('+30 24210 12345')).toBe('+302421012345')
      expect(normalizeDispatchPhoneNumber('(+30) 24210-12.345')).toBe('+302421012345')
      expect(normalizeDispatchPhoneNumber('24210-12345')).toBe('2421012345')
      expect(normalizeDispatchPhoneNumber('242.10.12345')).toBe('2421012345')
      expect(normalizeDispatchPhoneNumber('(24210) 12345')).toBe('2421012345')
      expect(normalizeDispatchPhoneNumber(' (024210) 12-34.56 ')).toBe('024210123456')
    })
  })

  describe('clearing the setting with empty or whitespace string', () => {
    it('returns empty string "" for empty text and whitespace-only text', () => {
      expect(normalizeDispatchPhoneNumber('')).toBe('')
      expect(normalizeDispatchPhoneNumber(' ')).toBe('')
      expect(normalizeDispatchPhoneNumber('   ')).toBe('')
      expect(normalizeDispatchPhoneNumber('\t\n ')).toBe('')
      // Strip characters alone leave an empty string
      expect(normalizeDispatchPhoneNumber(' - . () ')).toBe('')
    })
  })

  describe('rejecting invalid phone numbers with null', () => {
    it('rejects strings containing letters', () => {
      expect(normalizeDispatchPhoneNumber('call me')).toBeNull()
      expect(normalizeDispatchPhoneNumber('123a456')).toBeNull()
      expect(normalizeDispatchPhoneNumber('+30dispatch')).toBeNull()
      expect(normalizeDispatchPhoneNumber('phone')).toBeNull()
    })

    it('rejects a "+" not at the start', () => {
      expect(normalizeDispatchPhoneNumber('123+456')).toBeNull()
      expect(normalizeDispatchPhoneNumber('12345+')).toBeNull()
      expect(normalizeDispatchPhoneNumber('++12345')).toBeNull()
    })

    it('rejects numbers under 3 digits', () => {
      expect(normalizeDispatchPhoneNumber('1')).toBeNull()
      expect(normalizeDispatchPhoneNumber('12')).toBeNull()
      expect(normalizeDispatchPhoneNumber('+1')).toBeNull()
      expect(normalizeDispatchPhoneNumber('+12')).toBeNull()
    })

    it('rejects numbers over 15 digits', () => {
      expect(normalizeDispatchPhoneNumber('1234567890123456')).toBeNull()
      expect(normalizeDispatchPhoneNumber('+1234567890123456')).toBeNull()
    })

    it('rejects characters not on the strip list', () => {
      expect(normalizeDispatchPhoneNumber('123#456')).toBeNull()
      expect(normalizeDispatchPhoneNumber('123*456')).toBeNull()
      expect(normalizeDispatchPhoneNumber('123/456')).toBeNull()
      expect(normalizeDispatchPhoneNumber('@12345')).toBeNull()
    })
  })

  describe('boundary valid lengths', () => {
    it('accepts numbers with 3 digits (minimum allowed)', () => {
      expect(normalizeDispatchPhoneNumber('100')).toBe('100')
      expect(normalizeDispatchPhoneNumber('+123')).toBe('+123')
    })

    it('accepts numbers with 15 digits (maximum allowed)', () => {
      expect(normalizeDispatchPhoneNumber('123456789012345')).toBe('123456789012345')
      expect(normalizeDispatchPhoneNumber('+123456789012345')).toBe('+123456789012345')
    })
  })

  it('exports DISPATCH_PHONE_NUMBER_REFUSAL with the expected refusal explanation', () => {
    expect(DISPATCH_PHONE_NUMBER_REFUSAL).toBe(
      'dispatchPhoneNumber must be a phone number: digits, optionally starting with +, for example +30 24210 12345'
    )
  })
})

// Row 349: a Greek number written with a 0 before it can't be dialled so. The same samples stand in the backend, adminweb
// and the rider app, because each has its own copy of the rule.
describe('normalizeDispatchPhoneNumber: a Greek number with an extra 0 (row 349)', () => {
  it.each([
    ['+30 (0)691 234 5678', '+306912345678'],
    ['+30 0691 234 5678', '+306912345678'],
    ['+3006912345678', '+306912345678'],
    ['(+30) (0) 24210-12.345', '+302421012345'],
  ])('%s is kept as %s', (typed, kept) => {
    expect(normalizeDispatchPhoneNumber(typed)).toBe(kept)
  })

  it.each([
    ['one digit short', '+30 (0)691 234 567'],
    ['one digit long', '+30 (0)691 234 56789'],
    ['two extra zeros', '+30 00 691 234 5678'],
    ['still a 0 after the extra one', '+30 (0)091 234 5678'],
    ['short', '+30 0112 3456'],
  ])('refuses any other +30 0…: %s (%s)', (_what, typed) => {
    expect(normalizeDispatchPhoneNumber(typed)).toBeNull()
  })

  it.each([
    ['Italian, which keeps its 0', '+39 06 6982 1234', '+390669821234'],
    ['French with a 0', '+33 (0)6 12 34 56 78', '+330612345678'],
    ['American, 300 inside', '+1 300 555 0199', '+13005550199'],
    ['Greek without the extra 0', '+30 691 234 5678', '+306912345678'],
    ['Greek with a 0 further in', '+30 690 000 0000', '+306900000000'],
  ])('%s stays as typed: %s', (_what, typed, kept) => {
    expect(normalizeDispatchPhoneNumber(typed)).toBe(kept)
  })

  // The dispatch number may be written without a country code; the rule is only about +30.
  it.each([
    ['3001234567', '3001234567'],
    ['0030 24210 12345', '00302421012345'],
    ['24210 12345', '2421012345'],
  ])('without a +, %s stays as typed', (typed, kept) => {
    expect(normalizeDispatchPhoneNumber(typed)).toBe(kept)
  })
})

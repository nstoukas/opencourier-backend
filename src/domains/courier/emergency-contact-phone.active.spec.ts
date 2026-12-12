import {
  EMERGENCY_PHONE_NOT_INTERNATIONAL_MESSAGE,
  normalizeEmergencyContactPhone,
} from './emergency-contact-phone'

// Row 227: the rider's emergency contact must be a callable international number (+ and country code,
// 7 to 15 digits after +), or blank to clear it. Formatting characters are stripped before saving.
describe('normalizeEmergencyContactPhone (row 227)', () => {
  describe('compacting valid international numbers', () => {
    it('strips spaces, dashes, dots and brackets before saving', () => {
      expect(normalizeEmergencyContactPhone(' +30 691 234 5678 ')).toBe('+306912345678')
      expect(normalizeEmergencyContactPhone('(+30) 691-234.5678')).toBe('+306912345678')
      expect(normalizeEmergencyContactPhone('+306912345678')).toBe('+306912345678')
      expect(normalizeEmergencyContactPhone('+1 (212) 555-0199')).toBe('+12125550199')
    })
  })

  describe('clearing the contact with empty or blank text', () => {
    it('returns empty string "" for empty text and spaces-only text', () => {
      expect(normalizeEmergencyContactPhone('')).toBe('')
      expect(normalizeEmergencyContactPhone(' ')).toBe('')
      expect(normalizeEmergencyContactPhone('   ')).toBe('')
      expect(normalizeEmergencyContactPhone('\t\n ')).toBe('')
      // Only punctuation from the strip list leaves nothing behind, so it also clears.
      expect(normalizeEmergencyContactPhone(' - . () ')).toBe('')
    })
  })

  describe('refusing numbers that are not valid international numbers', () => {
    it('refuses short uncallable numbers like "123"', () => {
      expect(normalizeEmergencyContactPhone('123')).toBeNull()
    })

    it('refuses numbers without a leading + (never assumes a country code)', () => {
      expect(normalizeEmergencyContactPhone('6912345678')).toBeNull()
      expect(normalizeEmergencyContactPhone('30 691 234 5678')).toBeNull()
    })

    it('refuses numbers starting with 00 instead of + (never guesses or rewrites 00)', () => {
      expect(normalizeEmergencyContactPhone('0030 6912345678')).toBeNull()
      expect(normalizeEmergencyContactPhone('00306912345678')).toBeNull()
    })

    it('refuses a country code starting with 0', () => {
      expect(normalizeEmergencyContactPhone('+0123456789')).toBeNull()
      expect(normalizeEmergencyContactPhone('+030 691 234 5678')).toBeNull()
    })

    it('refuses letters anywhere in the number', () => {
      expect(normalizeEmergencyContactPhone('+30 69x 234 5678')).toBeNull()
      expect(normalizeEmergencyContactPhone('+3069x')).toBeNull()
      expect(normalizeEmergencyContactPhone('call me')).toBeNull()
    })

    it('refuses misplaced or repeated + signs and other non-strip symbols', () => {
      expect(normalizeEmergencyContactPhone('+')).toBeNull()
      expect(normalizeEmergencyContactPhone('++306912345678')).toBeNull()
      expect(normalizeEmergencyContactPhone('30+6912345678')).toBeNull()
      expect(normalizeEmergencyContactPhone('+306912345678+')).toBeNull()
      expect(normalizeEmergencyContactPhone('+30#6912345678')).toBeNull()
      expect(normalizeEmergencyContactPhone('+30/6912345678')).toBeNull()
    })
  })

  describe('length boundaries (E.164: 7 to 15 digits after +)', () => {
    it('refuses 6 digits after + (one below minimum)', () => {
      expect(normalizeEmergencyContactPhone('+123456')).toBeNull()
    })

    it('accepts 7 digits after + (minimum allowed)', () => {
      expect(normalizeEmergencyContactPhone('+1234567')).toBe('+1234567')
      // Later digits may be 0; only the first digit after + cannot be 0.
      expect(normalizeEmergencyContactPhone('+1000000')).toBe('+1000000')
    })

    it('accepts 15 digits after + (maximum allowed)', () => {
      expect(normalizeEmergencyContactPhone('+123456789012345')).toBe('+123456789012345')
    })

    it('refuses 16 digits after + (one above maximum)', () => {
      expect(normalizeEmergencyContactPhone('+1234567890123456')).toBeNull()
    })
  })

  it('exports the exact English refusal sentence', () => {
    expect(EMERGENCY_PHONE_NOT_INTERNATIONAL_MESSAGE).toBe(
      'Write the number with + and the country code, for example +30 691 234 5678.'
    )
  })
})

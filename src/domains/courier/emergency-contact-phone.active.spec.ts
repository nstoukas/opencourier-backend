import {
  EMERGENCY_PHONE_NOT_INTERNATIONAL_MESSAGE,
  dialableEmergencyPhone,
  emergencyPhoneEdit,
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

// Row 269: what an admin's edit of the rider page does to the emergency phone. Only a changed number is checked;
// one sent back as stored (or not sent at all) is never refused, even an old one that is not international
// (decision run8.21). "Unchanged" compares both sides with spaces, dashes, dots and brackets taken out (the review's ruling).
describe('emergencyPhoneEdit (row 269)', () => {
  describe('unchanged: never refused', () => {
    test.each([
      ['not sent, over an old "123"', undefined, '123'],
      ['not sent, over nothing', undefined, null],
      ['not sent, over a good number', undefined, '+306912345678'],
      ['the stored old "123" sent back', '123', '123'],
      ['the stored local number sent back', '6912345678', '6912345678'],
      ['the stored old "123" with spaces around it', '  123 ', '123'],
      ['the stored local number typed with spaces', '691 234 5678', '6912345678'],
      ['the stored local number typed with dashes, dots and brackets', '(691) 234-56.78', '6912345678'],
      ['a good stored number typed with its spaces', '+30 691 234 5678', '+306912345678'],
      ['null over nothing', null, null],
      ['blank over nothing', '   ', null],
    ])('%s', (_name, typed, stored) => {
      expect(emergencyPhoneEdit(typed as string | null | undefined, stored as string | null)).toEqual({
        kind: 'unchanged',
      })
    })

    // The ruling: an old stored number may itself hold spaces or brackets (the admin route stored what was typed),
    // so both sides are stripped before they are compared.
    test.each([
      ['(691) 234 5678', '691 2345678'],
      ['691 234 5678', '6912345678'],
      ['691-234-5678', '691.234.5678'],
      ['12 3', '123'],
      ['+30 (691) 234 5678', '+306912345678'],
    ])('stored %p, typed %p: the same number once both sides are stripped', (stored, typed) => {
      expect(emergencyPhoneEdit(typed, stored)).toEqual({ kind: 'unchanged' })
    })
  })

  describe('refused: a changed number that is not international', () => {
    test.each([
      ['"123" over nothing', '123', null],
      ['"123" over another old number', '123', '456'],
      ['a local number over a good one', '6912345678', '+306912345678'],
      ['00 instead of +', '0030 6912345678', '+306922222222'],
      ['a country code starting with 0', '+0123456789', null],
      ['letters', '+30 69x 234 5678', null],
      ['too short', '+123456', null],
      ['too long', '+1234567890123456', null],
    ])('%s', (_name, typed, stored) => {
      expect(emergencyPhoneEdit(typed, stored)).toEqual({ kind: 'refused' })
    })
  })

  describe('set: the number to store', () => {
    test('a good new number is stored compact, as it will be dialled', () => {
      expect(emergencyPhoneEdit('+30 691 234 5678', null)).toEqual({ kind: 'set', phone: '+306912345678' })
      expect(emergencyPhoneEdit('(+30) 691-234.5678', '123')).toEqual({ kind: 'set', phone: '+306912345678' })
      expect(emergencyPhoneEdit(' +1 (212) 555-0199 ', '+306912345678')).toEqual({ kind: 'set', phone: '+12125550199' })
    })

    test('the stored local digits with + and the country code added are a change, and good', () => {
      expect(emergencyPhoneEdit('+30 6912345678', '6912345678')).toEqual({ kind: 'set', phone: '+306912345678' })
    })

    test('null, empty or blank over a stored number clears it (null, never "")', () => {
      expect(emergencyPhoneEdit(null, '123')).toEqual({ kind: 'set', phone: null })
      expect(emergencyPhoneEdit('', '+306912345678')).toEqual({ kind: 'set', phone: null })
      expect(emergencyPhoneEdit('   ', '123')).toEqual({ kind: 'set', phone: null })
    })
  })
})

// Row 349: a Greek number written with a 0 before it can't be dialled so. The same samples stand in the backend, adminweb
// and the rider app, because each has its own copy of the rule.
describe('normalizeEmergencyContactPhone: a Greek number with an extra 0 (row 349)', () => {
  test.each([
    ['+30 (0)691 234 5678', '+306912345678'],
    ['+30 0691 234 5678', '+306912345678'],
    ['+3006912345678', '+306912345678'],
    ['(+30) (0) 24210-12.345', '+302421012345'],
  ])('%s is kept as %s', (typed, kept) => {
    expect(normalizeEmergencyContactPhone(typed)).toBe(kept)
  })

  test.each([
    ['one digit short', '+30 (0)691 234 567'],
    ['one digit long', '+30 (0)691 234 56789'],
    ['two extra zeros', '+30 00 691 234 5678'],
    ['still a 0 after the extra one', '+30 (0)091 234 5678'],
    ['short', '+30 0112 3456'],
  ])('refuses any other +30 0…: %s (%s)', (_what, typed) => {
    expect(normalizeEmergencyContactPhone(typed)).toBeNull()
  })

  test.each([
    ['Italian, which keeps its 0', '+39 06 6982 1234', '+390669821234'],
    ['French with a 0', '+33 (0)6 12 34 56 78', '+330612345678'],
    ['American, 300 inside', '+1 300 555 0199', '+13005550199'],
    ['Greek without the extra 0', '+30 691 234 5678', '+306912345678'],
    ['Greek with a 0 further in', '+30 690 000 0000', '+306900000000'],
  ])('%s stays as typed: %s', (_what, typed, kept) => {
    expect(normalizeEmergencyContactPhone(typed)).toBe(kept)
  })
})

describe("emergencyPhoneEdit: the admin's edit, with an extra 0 (row 349)", () => {
  test.each([['+30 (0)691 234 5678'], ['+3006912345678'], [' +30 0691-234-5678 ']])(
    'the stored number typed as %p is no change',
    (typed) => {
      expect(emergencyPhoneEdit(typed, '+306912345678')).toEqual({ kind: 'unchanged' })
    }
  )

  test('over another number, or nothing, it is stored without the 0', () => {
    expect(emergencyPhoneEdit('+30 (0)691 234 5678', '+306922222222')).toEqual({ kind: 'set', phone: '+306912345678' })
    expect(emergencyPhoneEdit('+30 (0)691 234 5678', null)).toEqual({ kind: 'set', phone: '+306912345678' })
  })

  test('a number already stored with the extra 0 is corrected when typed right, and never refused when sent back', () => {
    expect(emergencyPhoneEdit('+30 691 234 5678', '+3006912345678')).toEqual({ kind: 'set', phone: '+306912345678' })
    expect(emergencyPhoneEdit('+3006912345678', '+3006912345678')).toEqual({ kind: 'unchanged' })
  })

  test('any other +30 0… is refused', () => {
    expect(emergencyPhoneEdit('+30 (0)691 234 567', '+306912345678')).toEqual({ kind: 'refused' })
  })
})

// Row 349's review: numbers saved before the rule are read without the extra 0, since this is what gets dialled in an SOS.
describe('dialableEmergencyPhone: a stored number as it is shown and dialled (row 349)', () => {
  test('a Greek number saved with the extra 0 comes out without it', () => {
    expect(dialableEmergencyPhone('+3006912345678')).toBe('+306912345678')
  })

  test.each([['+306912345678'], ['+390669821234'], ['123'], ['6912345678'], ['691 234 5678'], ['+300691'], [''], [null]])(
    'any other comes out as stored: %p',
    (stored) => {
      expect(dialableEmergencyPhone(stored)).toBe(stored)
    }
  )
})

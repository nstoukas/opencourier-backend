import {
  EnumComplaintAbout,
  EnumComplaintCategory,
  EnumComplaintFiledBy,
  EnumComplaintFinding,
  EnumComplaintStatus,
  EnumDeliveryStatus,
} from '@prisma/types'
import {
  ABOUT_ALLOWED_FOR,
  COMPLAINT_CATEGORIES,
  COMPLAINT_FINDINGS,
  COMPLAINT_OPEN_STATUSES,
  COMPLAINT_TEXT_MAX,
  RESTAURANT_COMPLAINT_STATUSES,
  categoryFits,
  cleanText,
  isComplaintFinding,
  openForKey,
  readNote,
  startingStatus,
} from './complaint-rules'

describe('ComplaintRules (Spec 0052, AC-1, AC-3, AC-5, cross check 6)', () => {
  describe('COMPLAINT_CATEGORIES & categoryFits (AC-1)', () => {
    it('defines the exact category list for RESTAURANT', () => {
      expect(COMPLAINT_CATEGORIES[EnumComplaintAbout.RESTAURANT]).toEqual([
        EnumComplaintCategory.LONG_WAIT,
        EnumComplaintCategory.FOOD_NOT_READY,
        EnumComplaintCategory.UNSAFE_PACKAGING,
        EnumComplaintCategory.RUDE_STAFF,
        EnumComplaintCategory.OTHER,
      ])
    })

    it('defines the exact category list for CUSTOMER', () => {
      expect(COMPLAINT_CATEGORIES[EnumComplaintAbout.CUSTOMER]).toEqual([
        EnumComplaintCategory.ABUSE_OR_THREAT,
        EnumComplaintCategory.UNSAFE_ADDRESS,
        EnumComplaintCategory.NOT_ANSWERING,
        EnumComplaintCategory.OTHER,
      ])
    })

    it('defines the exact category list for RIDER', () => {
      expect(COMPLAINT_CATEGORIES[EnumComplaintAbout.RIDER]).toEqual([
        EnumComplaintCategory.LATE,
        EnumComplaintCategory.RUDE,
        EnumComplaintCategory.FOOD_DAMAGED,
        EnumComplaintCategory.OTHER,
      ])
    })

    it('accepts valid category combinations', () => {
      expect(categoryFits(EnumComplaintAbout.RESTAURANT, EnumComplaintCategory.LONG_WAIT)).toBe(true)
      expect(categoryFits(EnumComplaintAbout.CUSTOMER, EnumComplaintCategory.ABUSE_OR_THREAT)).toBe(true)
      expect(categoryFits(EnumComplaintAbout.RIDER, EnumComplaintCategory.LATE)).toBe(true)
      // OTHER is valid for all three
      expect(categoryFits(EnumComplaintAbout.RESTAURANT, EnumComplaintCategory.OTHER)).toBe(true)
      expect(categoryFits(EnumComplaintAbout.CUSTOMER, EnumComplaintCategory.OTHER)).toBe(true)
      expect(categoryFits(EnumComplaintAbout.RIDER, EnumComplaintCategory.OTHER)).toBe(true)
    })

    it('rejects mismatched categories across about targets', () => {
      // Long wait is restaurant only, cannot be applied to rider or customer
      expect(categoryFits(EnumComplaintAbout.RIDER, EnumComplaintCategory.LONG_WAIT)).toBe(false)
      expect(categoryFits(EnumComplaintAbout.CUSTOMER, EnumComplaintCategory.LONG_WAIT)).toBe(false)
      // Late is rider only
      expect(categoryFits(EnumComplaintAbout.RESTAURANT, EnumComplaintCategory.LATE)).toBe(false)
      // Abuse or threat is customer only
      expect(categoryFits(EnumComplaintAbout.RESTAURANT, EnumComplaintCategory.ABUSE_OR_THREAT)).toBe(false)
      expect(categoryFits(EnumComplaintAbout.RIDER, EnumComplaintCategory.ABUSE_OR_THREAT)).toBe(false)
    })
  })

  describe('ABOUT_ALLOWED_FOR (AC-1, AC-3)', () => {
    it('allows rider to complain about RESTAURANT and CUSTOMER only', () => {
      expect(ABOUT_ALLOWED_FOR[EnumComplaintFiledBy.RIDER]).toEqual([
        EnumComplaintAbout.RESTAURANT,
        EnumComplaintAbout.CUSTOMER,
      ])
    })

    it('allows restaurant to complain about RIDER only', () => {
      expect(ABOUT_ALLOWED_FOR[EnumComplaintFiledBy.RESTAURANT]).toEqual([
        EnumComplaintAbout.RIDER,
      ])
    })

    it('allows admin to complain about RIDER only', () => {
      expect(ABOUT_ALLOWED_FOR[EnumComplaintFiledBy.ADMIN]).toEqual([
        EnumComplaintAbout.RIDER,
      ])
    })
  })

  describe('startingStatus (AC-1, AC-3, cross check 6)', () => {
    it('starts at AWAITING_REPLY when about RIDER', () => {
      expect(startingStatus(EnumComplaintAbout.RIDER)).toBe(EnumComplaintStatus.AWAITING_REPLY)
    })

    it('starts at OPEN when about RESTAURANT or CUSTOMER', () => {
      expect(startingStatus(EnumComplaintAbout.RESTAURANT)).toBe(EnumComplaintStatus.OPEN)
      expect(startingStatus(EnumComplaintAbout.CUSTOMER)).toBe(EnumComplaintStatus.OPEN)
    })
  })

  describe('COMPLAINT_OPEN_STATUSES & RESTAURANT_COMPLAINT_STATUSES (AC-3, AC-5)', () => {
    it('treats OPEN and AWAITING_REPLY as open statuses', () => {
      expect(COMPLAINT_OPEN_STATUSES).toEqual([
        EnumComplaintStatus.OPEN,
        EnumComplaintStatus.AWAITING_REPLY,
      ])
    })

    it('allows restaurants to file only on DROPPED_OFF or CANCELED deliveries', () => {
      expect(RESTAURANT_COMPLAINT_STATUSES).toEqual([
        EnumDeliveryStatus.DROPPED_OFF,
        EnumDeliveryStatus.CANCELED,
      ])
    })
  })

  describe('openForKey (cross check 6 & decision 83.1)', () => {
    it('formats key as <kind>:<id>:<deliveryId>:<about>', () => {
      const key = openForKey(
        { kind: 'RIDER', id: 'courier-123' },
        'del-456',
        EnumComplaintAbout.RESTAURANT
      )
      expect(key).toBe('RIDER:courier-123:del-456:RESTAURANT')
    })

    it('distinguishes restaurant and customer complaints on the same delivery for a rider', () => {
      const restaurantKey = openForKey(
        { kind: 'RIDER', id: 'courier-1' },
        'del-1',
        EnumComplaintAbout.RESTAURANT
      )
      const customerKey = openForKey(
        { kind: 'RIDER', id: 'courier-1' },
        'del-1',
        EnumComplaintAbout.CUSTOMER
      )
      expect(restaurantKey).not.toEqual(customerKey)
    })
  })

  describe('cleanText (AC-1, AC-2, AC-5)', () => {
    it('returns trimmed string for valid text between 1 and 1000 chars', () => {
      expect(cleanText('  Valid complaint text  ')).toBe('Valid complaint text')
      expect(cleanText('x')).toBe('x')
      expect(cleanText('a'.repeat(COMPLAINT_TEXT_MAX))).toBe('a'.repeat(COMPLAINT_TEXT_MAX))
    })

    it('returns null for empty string or whitespace only', () => {
      expect(cleanText('')).toBeNull()
      expect(cleanText('   ')).toBeNull()
      expect(cleanText('\n\t  \n')).toBeNull()
    })

    it('returns null if trimmed text exceeds 1000 characters', () => {
      const tooLong = 'a'.repeat(1001)
      expect(cleanText(tooLong)).toBeNull()
      expect(cleanText(`  ${tooLong}  `)).toBeNull()
    })
  })
  // Spec 0075 (row 267), AC-1, AC-2: a decision's coded finding and its note.
  describe('COMPLAINT_FINDINGS & isComplaintFinding (spec 0075, AC-1, AC-2)', () => {
    it('lists exactly the three findings: no fault, upheld, unclear', () => {
      expect([...COMPLAINT_FINDINGS].sort()).toEqual(['NO_FAULT', 'UNCLEAR', 'UPHELD'])
      expect(Object.values(EnumComplaintFinding).sort()).toEqual(['NO_FAULT', 'UNCLEAR', 'UPHELD'])
    })

    it.each(['NO_FAULT', 'UPHELD', 'UNCLEAR'])('accepts %s', (value) => {
      expect(isComplaintFinding(value)).toBe(true)
    })

    it.each([
      ['missing', undefined],
      ['null', null],
      ['an empty string', ''],
      ['an unknown code', 'BOGUS'],
      ['a lower case code', 'upheld'],
      ['a code with spaces around it', ' UPHELD '],
      ['a number', 5],
      ['an array holding a finding', ['UPHELD']],
      ['an object', { finding: 'UPHELD' }],
      ['a boolean', true],
    ])('refuses %s', (_label, value) => {
      expect(isComplaintFinding(value)).toBe(false)
    })
  })

  describe('readNote (spec 0075, AC-2)', () => {
    it('tells blank (no note) apart from too long', () => {
      expect(readNote(undefined)).toEqual({ tooLong: false, note: null })
      expect(readNote(null)).toEqual({ tooLong: false, note: null })
      expect(readNote('')).toEqual({ tooLong: false, note: null })
      expect(readNote('  \n\t ')).toEqual({ tooLong: false, note: null })
      expect(readNote('a'.repeat(COMPLAINT_TEXT_MAX + 1))).toEqual({ tooLong: true })
    })

    it('trims the note and keeps 1 to 1000 characters', () => {
      expect(readNote('  Rider was on time.  ')).toEqual({ tooLong: false, note: 'Rider was on time.' })
      expect(readNote('x')).toEqual({ tooLong: false, note: 'x' })
      expect(readNote('a'.repeat(COMPLAINT_TEXT_MAX))).toEqual({ tooLong: false, note: 'a'.repeat(COMPLAINT_TEXT_MAX) })
    })

    it('measures the length after trimming', () => {
      // 1000 characters with spaces around them is a fine note, not a too long one.
      const padded = `   ${'a'.repeat(COMPLAINT_TEXT_MAX)}   `
      expect(readNote(padded)).toEqual({ tooLong: false, note: 'a'.repeat(COMPLAINT_TEXT_MAX) })
      expect(readNote(`  ${'a'.repeat(COMPLAINT_TEXT_MAX + 1)}  `)).toEqual({ tooLong: true })
    })
  })
})

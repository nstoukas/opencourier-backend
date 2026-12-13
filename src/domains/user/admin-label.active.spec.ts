import { BadRequestException } from '@nestjs/common'
import {
  ADMIN_DISPLAY_NAME_LENGTH_MESSAGE,
  ADMIN_DISPLAY_NAME_MAX,
  ADMIN_LABEL_SELECT,
  adminLabel,
  displayNameOf,
  storedDisplayName,
  withDisplayName,
} from './admin-label'
import { adminLabel as adminLabelFromBilling } from 'src/domains/partner-billing/billing-month'

// Row 268: the one rule for naming an admin, and how their display name is stored.
// Review ruling (binding value 1): wherever one label names an admin it reads "Name (login)", the login alone when
// there is no name, so every line stays tied to one account whatever the name becomes.
describe('admin-label (row 268)', () => {
  describe('adminLabel: "Name (login)", else the login alone', () => {
    test('a name set: the name, then the email in brackets', () => {
      expect(adminLabel({ id: 'u-1', email: 'maria@coop.gr', username: 'maria', displayName: 'Maria' })).toBe(
        'Maria (maria@coop.gr)'
      )
    })

    test('a name set and no email: the name, then the username in brackets', () => {
      expect(adminLabel({ id: 'u-1', email: null, username: 'maria', displayName: 'Maria' })).toBe('Maria (maria)')
    })

    test('a name set and neither email nor username: the name, then the id in brackets', () => {
      expect(adminLabel({ id: 'u-1', email: null, username: null, displayName: 'Maria' })).toBe('Maria (u-1)')
    })

    test('the name never stands alone: a name copying a colleague still shows whose account acted', () => {
      const label = adminLabel({ id: 'u-2', email: 'babis@coop.gr', username: 'babis', displayName: 'Maria' })
      expect(label).not.toBe('Maria')
      expect(label).toContain('babis@coop.gr')
    })

    test('no name: the login alone, email first (the spec 0036 rule)', () => {
      expect(adminLabel({ id: 'u-1', email: 'maria@coop.gr', username: 'maria', displayName: null })).toBe(
        'maria@coop.gr'
      )
      expect(adminLabel({ id: 'u-2', email: null, username: 'adminuser', displayName: null })).toBe('adminuser')
      expect(adminLabel({ id: 'u-3', email: null, username: null, displayName: null })).toBe('u-3')
    })

    test('a caller with only the login fields (displayName left out) gets the login', () => {
      expect(adminLabel({ id: 'u-1', email: 'maria@coop.gr', username: 'maria' })).toBe('maria@coop.gr')
    })

    test('a name of only spaces counts as not set: the login alone, no empty brackets', () => {
      expect(adminLabel({ id: 'u-1', email: 'maria@coop.gr', username: 'maria', displayName: '   ' })).toBe(
        'maria@coop.gr'
      )
      expect(adminLabel({ id: 'u-1', email: 'maria@coop.gr', username: 'maria', displayName: '' })).toBe(
        'maria@coop.gr'
      )
    })

    test('a name with spaces at its ends is shown trimmed', () => {
      expect(adminLabel({ id: 'u-1', email: 'maria@coop.gr', username: null, displayName: '  Maria  ' })).toBe(
        'Maria (maria@coop.gr)'
      )
    })

    test('an empty email falls through to the username', () => {
      expect(adminLabel({ id: 'u-1', email: '', username: 'maria', displayName: null })).toBe('maria')
      expect(adminLabel({ id: 'u-1', email: '', username: 'maria', displayName: 'Maria' })).toBe('Maria (maria)')
    })

    test('billing-month still exports the same rule, so the stored bill labels follow it', () => {
      expect(adminLabelFromBilling).toBe(adminLabel)
    })
  })

  describe('withDisplayName: the same shape for a place that picks its own login', () => {
    test('a name and a login: "Name (login)"', () => {
      expect(withDisplayName({ displayName: 'Elena' }, 'elena_disp')).toBe('Elena (elena_disp)')
    })

    test('no name: the login alone', () => {
      expect(withDisplayName({ displayName: null }, 'elena_disp')).toBe('elena_disp')
      expect(withDisplayName({}, 'elena_disp')).toBe('elena_disp')
      expect(withDisplayName({ displayName: '  ' }, 'elena_disp')).toBe('elena_disp')
    })

    test('a name and no login: the name; neither: null', () => {
      expect(withDisplayName({ displayName: 'Elena' }, null)).toBe('Elena')
      expect(withDisplayName({ displayName: null }, null)).toBeNull()
    })
  })

  describe('displayNameOf: the name an answer sends beside a login field', () => {
    test('the name trimmed, or null when not set, only spaces, or no user', () => {
      expect(displayNameOf({ displayName: ' Maria ' })).toBe('Maria')
      expect(displayNameOf({ displayName: null })).toBeNull()
      expect(displayNameOf({ displayName: '   ' })).toBeNull()
      expect(displayNameOf({})).toBeNull()
      expect(displayNameOf(null)).toBeNull()
      expect(displayNameOf(undefined)).toBeNull()
    })
  })

  describe('ADMIN_LABEL_SELECT: what every query naming an admin reads', () => {
    test('selects the display name along with the three login fields', () => {
      expect(ADMIN_LABEL_SELECT).toEqual({ id: true, email: true, username: true, displayName: true })
    })
  })

  describe('storedDisplayName: what is stored from what was sent', () => {
    test('trims the ends', () => {
      expect(storedDisplayName('  Maria  ')).toBe('Maria')
    })

    test('folds line breaks, tabs and runs of spaces inside to one space (review ruling, as row 263)', () => {
      expect(storedDisplayName('Maria\nPapadopoulou')).toBe('Maria Papadopoulou')
      expect(storedDisplayName('Maria \r\n\t  Papa')).toBe('Maria Papa')
      expect(storedDisplayName('Maria    Papa')).toBe('Maria Papa')
    })

    test('an empty name, only spaces, or null is stored as null (the login shows alone again)', () => {
      expect(storedDisplayName('')).toBeNull()
      expect(storedDisplayName('  \n\t ')).toBeNull()
      expect(storedDisplayName(null)).toBeNull()
    })

    test('60 characters are stored; 61 are refused with a 400 and the coded sentence', () => {
      expect(ADMIN_DISPLAY_NAME_MAX).toBe(60)
      const sixty = 'm'.repeat(60)
      expect(storedDisplayName(sixty)).toBe(sixty)

      const tooLong = () => storedDisplayName('m'.repeat(61))
      expect(tooLong).toThrow(BadRequestException)
      expect(tooLong).toThrow(ADMIN_DISPLAY_NAME_LENGTH_MESSAGE)
    })

    test('the limit counts the name as stored, after folding and trimming', () => {
      const name = `  ${'a'.repeat(30)}\n\n\n${'b'.repeat(29)}  `
      expect(storedDisplayName(name)).toBe(`${'a'.repeat(30)} ${'b'.repeat(29)}`)
    })
  })
})

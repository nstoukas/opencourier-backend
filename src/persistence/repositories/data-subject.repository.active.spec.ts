import { Prisma } from '@prisma/types'
import { addDelivery, FakeDatabase } from 'src/domains/privacy/privacy-fixtures.spec'
import { normalisePhone } from 'src/utils/phone'
import { DataSubjectRepository } from './data-subject.repository'

// Spec 0078 (row 46 slice 5, AC-28; row 296, AC-14, AC-18, AC-19, AC-20): finding a customer across Greek and foreign
// phone spellings, deleting saved customers, and erasing a rider or restaurant immediately (either in its own
// transaction or inside a caller's transaction).
const NOW = new Date('2026-12-18T10:00:00Z')
const DAY_MS = 24 * 60 * 60 * 1000
const ERASED_EARLIER = new Date('2026-06-01T00:00:00Z')

describe('DataSubjectRepository (spec 0078, AC-14, AC-18, AC-19, AC-28)', () => {
  let db: FakeDatabase
  let repository: DataSubjectRepository

  beforeEach(() => {
    db = new FakeDatabase()
    repository = new DataSubjectRepository(db.prisma)
  })

  test('deleteSavedCustomer answers true when it deleted one, false when it was gone, and deletes only that one', async () => {
    db.add('savedCustomer', { id: 'sc-1', partnerId: 'p-1' })
    db.add('savedCustomer', { id: 'sc-2', partnerId: 'p-1' })

    expect(await repository.deleteSavedCustomer('sc-1')).toBe(true)
    expect(await repository.deleteSavedCustomer('sc-1')).toBe(false)
    expect(db.has('savedCustomer', 'sc-2')).toBe(true)
  })

  // Row 296 (f): foreign phone spellings with an optional (0) and Greek spellings find the same customer; another
  // country's number ending in the same digits and another French number are not found.
  describe('findCustomer (AC-14, row 296)', () => {
    const FRENCH_SPELLINGS = ['+33 (0)6 12 34 56 78', '0033612345678', '+33612345678'] as const
    const GREEK_SPELLINGS = ['6912345678', '+30 691 234 5678', '0030 6912345678'] as const
    // Valid UK mobile whose last 9 digits (612345678) match the French number's national digits.
    const UK_SAME_LAST_DIGITS = '+44 7612 345678'
    const OTHER_FRENCH = '+33 6 99 88 77 66'
    // Valid US number whose last 10 digits match the Greek number.
    const US_SAME_LAST_DIGITS = '+1 691 234 5678'

    beforeEach(() => {
      FRENCH_SPELLINGS.forEach((phone, i) => {
        addDelivery(db, `fr-d-${i}`, NOW, { dropoffPhoneNumber: phone })
        db.get('deliveryQuote', `quote-fr-d-${i}`).dropoffPhoneNumber = phone
      })
      db.add('savedCustomer', { id: 'sc-fr', partnerId: 'partner-1', phone: '+33612345678' })

      GREEK_SPELLINGS.forEach((phone, i) => {
        addDelivery(db, `gr-d-${i}`, NOW, { dropoffPhoneNumber: phone })
        db.get('deliveryQuote', `quote-gr-d-${i}`).dropoffPhoneNumber = phone
      })
      db.add('savedCustomer', { id: 'sc-gr', partnerId: 'partner-1', phone: '+306912345678' })

      // Distractors: another country with the same last digits, and another French number.
      addDelivery(db, 'uk-d', NOW, { dropoffPhoneNumber: UK_SAME_LAST_DIGITS })
      db.get('deliveryQuote', 'quote-uk-d').dropoffPhoneNumber = UK_SAME_LAST_DIGITS
      db.add('savedCustomer', { id: 'sc-uk', partnerId: 'partner-1', phone: '+447612345678' })

      addDelivery(db, 'fr-other-d', NOW, { dropoffPhoneNumber: OTHER_FRENCH })
      db.get('deliveryQuote', 'quote-fr-other-d').dropoffPhoneNumber = OTHER_FRENCH
      db.add('savedCustomer', { id: 'sc-fr-other', partnerId: 'partner-1', phone: '+33699887766' })

      addDelivery(db, 'us-d', NOW, { dropoffPhoneNumber: US_SAME_LAST_DIGITS })
      db.get('deliveryQuote', 'quote-us-d').dropoffPhoneNumber = US_SAME_LAST_DIGITS
      db.add('savedCustomer', { id: 'sc-us', partnerId: 'partner-1', phone: '+16912345678' })
    })

    test.each(FRENCH_SPELLINGS)(
      'searching by %j finds all three French spellings, and skips the UK number with the same last digits and another French number',
      async (input) => {
        const stored = normalisePhone(input)
        expect(stored).toBe('+33612345678')

        const match = await repository.findCustomer(stored!)

        expect(match.deliveryIds.sort()).toEqual(['fr-d-0', 'fr-d-1', 'fr-d-2'])
        expect(match.quoteIds.sort()).toEqual(['quote-fr-d-0', 'quote-fr-d-1', 'quote-fr-d-2'])
        expect(match.savedCustomers.map((row) => row.id)).toEqual(['sc-fr'])
      }
    )

    test.each(GREEK_SPELLINGS)(
      'searching by Greek spelling %j finds all usual Greek spellings and skips the US number with the same last digits',
      async (input) => {
        const stored = normalisePhone(input)
        expect(stored).toBe('+306912345678')

        const match = await repository.findCustomer(stored!)

        expect(match.deliveryIds.sort()).toEqual(['gr-d-0', 'gr-d-1', 'gr-d-2'])
        expect(match.quoteIds.sort()).toEqual(['quote-gr-d-0', 'quote-gr-d-1', 'quote-gr-d-2'])
        expect(match.savedCustomers.map((row) => row.id)).toEqual(['sc-gr'])
      }
    )

    // Agy's review, gap 5: a country that keeps the leading 0 (Italy), and numbers shorter than nine digits (a Cypriot
    // one, a German landline). `sameEnd` is another person's number that ends in the very same digits, so it passes the
    // first search in the database; `nearMiss` differs by one digit, or by the 0.
    describe.each([
      {
        country: 'an Italian landline',
        stored: '+390612345678',
        spellings: ['+39 06 1234 5678', '0039 06 1234 5678', '+390612345678'],
        sameEnd: '+49 30 0612345678',
        nearMiss: ['+39 06 1234 5679', '+39 6 1234 5678'],
      },
      {
        country: 'a Cypriot mobile',
        stored: '+35799123456',
        spellings: ['+357 99 123456', '00357 99123456', '+35799123456'],
        sameEnd: '+30 2199123456',
        nearMiss: ['+357 99 123457'],
      },
      {
        country: 'a German landline',
        stored: '+4930123456',
        spellings: ['+49 (0)30 123456', '0049 30 123456', '+4930123456'],
        sameEnd: '+30 2130123456',
        nearMiss: ['+49 (0)30 123457', '+49 (0)40 123456'],
      },
    ])('$country', ({ stored, spellings, sameEnd, nearMiss }) => {
      beforeEach(() => {
        const add = (id: string, phone: string) => {
          addDelivery(db, id, NOW, { dropoffPhoneNumber: phone })
          db.get('deliveryQuote', `quote-${id}`).dropoffPhoneNumber = phone
          db.add('savedCustomer', { id: `sc-${id}`, partnerId: 'partner-1', phone: normalisePhone(phone) })
        }
        spellings.forEach((phone, i) => add(`own-${i}`, phone))
        for (const [i, phone] of [sameEnd, ...nearMiss].entries()) add(`else-${i}`, phone)
      })

      test.each(spellings)('searching by %j finds every usual spelling, and nobody else', async (input) => {
        expect(normalisePhone(input)).toBe(stored)

        const match = await repository.findCustomer(normalisePhone(input) ?? '')

        expect(match.deliveryIds.sort()).toEqual(['own-0', 'own-1', 'own-2'])
        expect(match.quoteIds.sort()).toEqual(['quote-own-0', 'quote-own-1', 'quote-own-2'])
        expect(match.savedCustomers.map((row) => row.id)).toEqual(['sc-own-0', 'sc-own-1', 'sc-own-2'])
      })

      test('a near miss is a real number of somebody else, and finds only that person', async () => {
        for (const [i, phone] of [sameEnd, ...nearMiss].entries()) {
          const other = normalisePhone(phone)
          expect(other).not.toBeNull()
          expect(other).not.toBe(stored)
          expect((await repository.findCustomer(other ?? '')).deliveryIds).toEqual([`else-${i}`])
        }
      })
    })
  })

  describe('eraseRiderNow', () => {
    const addRider = (
      id: string,
      deactivatedAt: Date | null,
      extra: {
        personalErasedAt?: Date | null
        emergencyContactName?: string | null
        emergencyContactPhone?: string | null
        currentLocation?: string | null
        currentLocationAt?: Date | null
      } = {}
    ) => {
      db.add('user', {
        id: `user-${id}`,
        role: ['COURIER'],
        email: 'a@b.gr',
        username: id,
        password: 'hash',
        credentialsChangedAt: null,
      })
      db.add('courier', {
        id,
        userId: `user-${id}`,
        deactivatedAt,
        personalErasedAt: null,
        emergencyContactName: null,
        emergencyContactPhone: null,
        currentLocation: null,
        currentLocationAt: null,
        ...extra,
      })
    }

    test("'MISSING' for a rider that is not there", async () => {
      expect(await repository.eraseRiderNow('nobody', NOW)).toBe('MISSING')
    })

    test("'ACTIVE' for a rider who has not been deactivated: nothing is erased", async () => {
      addRider('r-1', null, { emergencyContactName: 'Maria', emergencyContactPhone: '+306922222222' })
      expect(await repository.eraseRiderNow('r-1', NOW)).toBe('ACTIVE')
      expect(db.get('user', 'user-r-1').email).toBe('a@b.gr')
      expect(db.get('courier', 'r-1').emergencyContactName).toBe('Maria')
    })

    test('a deactivated rider whose name is still there is erased and reports nameGone: false', async () => {
      addRider('r-1', new Date(NOW.getTime() - DAY_MS))

      const answer = await repository.eraseRiderNow('r-1', NOW)

      expect(answer).toMatchObject({ counts: { login: 1 }, nameGone: false })
      expect(db.get('user', 'user-r-1').email).toBeNull()
    })

    // Row 296 (b): a rider whose name was already erased for good still loses anything left and reports nameGone: true.
    test('a deactivated rider whose name was already erased reports nameGone: true and still erases what is left', async () => {
      addRider('r-1', new Date(NOW.getTime() - DAY_MS), { personalErasedAt: ERASED_EARLIER })
      db.add('chatThread', { id: 'thread-r-1', courierId: 'r-1', partnerId: null })

      const answer = await repository.eraseRiderNow('r-1', NOW)

      expect(answer).toMatchObject({ counts: { chatThreads: 1, login: 1 }, nameGone: true })
      expect(db.has('chatThread', 'thread-r-1')).toBe(false)
      expect(db.get('user', 'user-r-1').email).toBeNull()
    })

    // Row 296 (g): an emergency contact typed in after deactivation goes with the erase, along with any member-only rows.
    test('clears an emergency contact typed in after deactivation, plus past emergency contact edits, tokens, settings and position', async () => {
      addRider('r-1', new Date(NOW.getTime() - DAY_MS), {
        emergencyContactName: 'Maria After',
        emergencyContactPhone: '+306922222222',
        currentLocation: 'POINT(22.94 39.36)',
        currentLocationAt: NOW,
      })
      addRider('r-2', new Date(NOW.getTime() - DAY_MS), {
        emergencyContactName: 'Other Contact',
        emergencyContactPhone: '+306933333333',
      })
      db.add('courierDevice', { id: 'dev-r-1', courierId: 'r-1', token: 'tok-1' })
      db.add('courierSetting', { id: 'set-r-1', courierId: 'r-1', preferredAreas: ['Κέντρο'] })
      db.add('courierAccountChange', {
        id: 'chg-ec',
        courierId: 'r-1',
        kind: 'FIELD_EDITED',
        field: 'emergencyContactName',
        oldValue: null,
        newValue: 'Maria After',
        reason: 'Typed after deactivation',
      })

      await repository.eraseRiderNow('r-1', NOW)

      expect(db.get('courier', 'r-1')).toMatchObject({
        emergencyContactName: null,
        emergencyContactPhone: null,
        currentLocation: null,
        currentLocationAt: null,
      })
      expect(db.has('courierDevice', 'dev-r-1')).toBe(false)
      expect(db.has('courierSetting', 'set-r-1')).toBe(false)
      expect(db.get('courierAccountChange', 'chg-ec')).toMatchObject({
        oldValue: null,
        newValue: null,
        reason: null,
      })
      // Another rider's emergency contact stays untouched.
      expect(db.get('courier', 'r-2')).toMatchObject({
        emergencyContactName: 'Other Contact',
        emergencyContactPhone: '+306933333333',
      })
    })

    // Row 296 (a): uses the caller's transaction client when given, and opens its own when omitted.
    test('runs on the caller transaction client without opening a second transaction when outer is passed', async () => {
      addRider('r-1', new Date(NOW.getTime() - DAY_MS))
      const outerTx = db.prisma as unknown as Prisma.TransactionClient
      // A plain prisma whose $transaction would fail if called: proves outerTx was used directly.
      const plainPrisma = {
        $transaction: jest.fn().mockRejectedValue(new Error('must not open a new transaction')),
      }
      const repoWithGuardedPrisma = new DataSubjectRepository(plainPrisma as never)

      const answer = await repoWithGuardedPrisma.eraseRiderNow('r-1', NOW, outerTx)

      expect(plainPrisma.$transaction).not.toHaveBeenCalled()
      expect(answer).toMatchObject({ counts: { login: 1 }, nameGone: false })
      expect(db.get('user', 'user-r-1').email).toBeNull()
    })
  })

  describe('eraseRestaurantNow', () => {
    const addRestaurant = (
      id: string,
      disabledAt: Date | null,
      extra: { personalErasedAt?: Date | null } = {}
    ) => {
      db.add('user', {
        id: `user-${id}`,
        role: ['PARTNER'],
        email: 'a@b.gr',
        username: null,
        password: 'hash',
        credentialsChangedAt: null,
      })
      db.add('partner', {
        id,
        userId: `user-${id}`,
        disabledAt,
        personalErasedAt: null,
        phoneNumber: '+30',
        webhookUrl: 'https://x.example',
        ...extra,
      })
    }

    test("'MISSING' for a restaurant that is not there", async () => {
      expect(await repository.eraseRestaurantNow('nobody', NOW)).toBe('MISSING')
    })

    test("'OPEN' for one not disabled: nothing is erased", async () => {
      addRestaurant('p-1', null)
      expect(await repository.eraseRestaurantNow('p-1', NOW)).toBe('OPEN')
      expect(db.get('partner', 'p-1').webhookUrl).toBe('https://x.example')
    })

    test('a disabled restaurant whose name is still there is erased and reports nameGone: false', async () => {
      addRestaurant('p-1', new Date(NOW.getTime() - DAY_MS))

      expect(await repository.eraseRestaurantNow('p-1', NOW)).toMatchObject({
        counts: { login: 1 },
        nameGone: false,
      })
      expect(db.get('partner', 'p-1')).toMatchObject({ phoneNumber: null, webhookUrl: null })
    })

    // Row 296 (b): a disabled restaurant whose name was already erased reports nameGone: true.
    test('a disabled restaurant whose name was already erased reports nameGone: true and still erases what is left', async () => {
      addRestaurant('p-1', new Date(NOW.getTime() - DAY_MS), { personalErasedAt: ERASED_EARLIER })
      db.add('savedCustomer', { id: 'sc-p-1', partnerId: 'p-1', phone: '+306912345678' })

      expect(await repository.eraseRestaurantNow('p-1', NOW)).toMatchObject({
        counts: { savedCustomers: 1, login: 1 },
        nameGone: true,
      })
      expect(db.has('savedCustomer', 'sc-p-1')).toBe(false)
    })

    // Row 296 (a): uses the caller's transaction client when given.
    test('runs on the caller transaction client without opening a second transaction when outer is passed', async () => {
      addRestaurant('p-1', new Date(NOW.getTime() - DAY_MS))
      const outerTx = db.prisma as unknown as Prisma.TransactionClient
      const plainPrisma = {
        $transaction: jest.fn().mockRejectedValue(new Error('must not open a new transaction')),
      }
      const repoWithGuardedPrisma = new DataSubjectRepository(plainPrisma as never)

      const answer = await repoWithGuardedPrisma.eraseRestaurantNow('p-1', NOW, outerTx)

      expect(plainPrisma.$transaction).not.toHaveBeenCalled()
      expect(answer).toMatchObject({ counts: { login: 1 }, nameGone: false })
      expect(db.get('partner', 'p-1')).toMatchObject({ phoneNumber: null, webhookUrl: null })
    })
  })

  // Row 384: numbers written with the extra 0 before the rule are still the same person's.
  describe('a number stored with the extra 0 (row 384)', () => {
    test("an order and its quote that hold it as typed are found", async () => {
      addDelivery(db, 'd-0', NOW, { dropoffPhoneNumber: '+30 (0)691 234 5678' })
      db.get('deliveryQuote', 'quote-d-0').dropoffPhoneNumber = '+30 (0)691 234 5678'

      const match = await repository.findCustomer('+306912345678')

      expect(match.deliveryIds).toEqual(['d-0'])
      expect(match.quoteIds).toEqual(['quote-d-0'])
    })

    // Before this row, normalisePhone stored "+30 (0)691 234 5678" as "+3006912345678", so such saved customers exist.
    // The same typing now gives "+306912345678", and a request or an erasure must still reach that row.
    test('a saved customer stored by the old rule, with the 0 kept, is found', async () => {
      db.add('savedCustomer', { id: 'sc-old', partnerId: 'partner-1', phone: '+3006912345678' })

      const stored = normalisePhone('+30 (0)691 234 5678') ?? ''
      const match = await repository.findCustomer(stored)

      expect(match.savedCustomers.map((row) => row.id)).toEqual(['sc-old'])
    })

    test("both stored forms of one Greek number are found together, and nobody else's", async () => {
      db.add('savedCustomer', { id: 'sc-new', partnerId: 'partner-1', phone: '+306912345678' })
      db.add('savedCustomer', { id: 'sc-old', partnerId: 'partner-2', phone: '+3006912345678' })
      db.add('savedCustomer', { id: 'sc-else', partnerId: 'partner-1', phone: '+306912345679' })
      db.add('savedCustomer', { id: 'sc-else-old', partnerId: 'partner-1', phone: '+3006912345679' })

      const match = await repository.findCustomer('+306912345678')

      expect(match.savedCustomers.map((row) => row.id)).toEqual(['sc-new', 'sc-old'])
    })

    test('a foreign number finds no row that has a 0 put after its code', async () => {
      db.add('savedCustomer', { id: 'sc-fr', partnerId: 'partner-1', phone: '+33612345678' })
      db.add('savedCustomer', { id: 'sc-fr-0', partnerId: 'partner-1', phone: '+330612345678' })
      db.add('savedCustomer', { id: 'sc-gr', partnerId: 'partner-1', phone: '+300612345678' })
      const match = await repository.findCustomer('+33612345678')

      expect(match.savedCustomers.map((row) => row.id)).toEqual(['sc-fr'])
    })
  })
})

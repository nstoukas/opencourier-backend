import { createHash, createHmac } from 'crypto'
import { Prisma } from '@prisma/types'
import { renderEventMessage } from 'src/localization/translate'
import { EventMessageParams } from 'src/shared-types/event-messages'
import {
  adminCode,
  cleanedEventText,
  columnsUnder,
  columnsWithoutRule,
  ERASED_MARKERS,
  formerRiderName,
  PICKUP_ADDRESS_COLUMNS,
  tablesUnder,
} from './cleaned-copy'

// Spec 0078 (AC-27, AC-29, Value sourcing "a former rider's number", decisions 46.65 & 46.66):
// rules for turning a restored throwaway database into the 5-year cleaned copy.

const SECRET = Buffer.from('01'.repeat(32), 'hex')
const OTHER_SECRET = Buffer.from('02'.repeat(32), 'hex')

// Independent reference HMAC computed directly with Node crypto (never by calling the code under test).
function expectedAdminCode(label: string, secret: Buffer = SECRET): string {
  const hex = createHmac('sha256', secret).update(`Admin:${label}`, 'utf8').digest('hex').slice(0, 8)
  return `Admin ${hex}`
}

// Written out from spec 0078 and decision 46.65 (not read from CLEANED_COPY_RULES), so dropping a column from both
// the register and the rules still fails here.
const EXPECTED_DELETED_TABLES: Prisma.ModelName[] = [
  'ChatMessage',
  'Comment',
  'CourierDevice',
  'CourierLogin',
  'CourierSetting',
  'LocationNote',
  'LocationNoteFlag',
  'SavedCustomer',
  'SosLocationPoint',
]

const EXPECTED_CLEARED_COLUMNS: Partial<Record<Prisma.ModelName, string[]>> = {
  User: ['apiKeyHash', 'email', 'password', 'username'],
  Courier: [
    'currentLocation',
    'currentLocationAt',
    'emergencyContactName',
    'emergencyContactPhone',
    'phoneNumber',
    'stripeAccountId',
  ],
  CourierAccountChange: ['newValue', 'oldValue', 'reason'],
  Partner: ['disabledReason', 'phoneNumber', 'webhookPreviousSecretEncrypted', 'webhookSecretEncrypted', 'webhookUrl'],
  PartnerAvailabilityChange: ['reason'],
  Delivery: [
    'customerNotes',
    'dropoffBusinessName',
    'dropoffCorrectedLatitude',
    'dropoffCorrectedLongitude',
    'dropoffDoorbell',
    'dropoffFloor',
    'dropoffName',
    'dropoffNotes',
    'dropoffPhoneNumber',
    'dropoffSellerNotes',
    'dropoffVerification',
    'externalUserInfo',
    'imageData',
    'imageName',
    'imageType',
    'orderItems',
    'pickupName',
    'pickupNotes',
    'pickupPhoneNumber',
    'pickupVerification',
    'returnVerification',
    'undeliverableReason',
  ],
  DeliveryQuote: ['dropoffName', 'dropoffPhoneNumber', 'pickupName', 'pickupPhoneNumber'],
  OfferReason: ['candidates'],
  Complaint: ['outcome', 'photoKey', 'riderReply', 'text', 'withdrawnReason'],
  ReviewRequest: ['answer', 'note'],
  DeliveryRemovalRequest: ['decisionNote', 'note'],
  DeliveryIssue: ['note'],
  ProductReport: ['note', 'resolution'],
  SplitRequest: ['adminNote'],
  SosIncident: ['note'],
  CourierCompensation: ['message'],
  PartnerBill: ['undoReason'],
  PartnerCharge: ['waiveReason'],
  Transfer: ['destination', 'destinationPayment'],
  StripePaymentData: ['paymentMethodId'],
  DispatchStop: ['reasonText'],
  DataRequest: ['phone'],
}

describe('Cleaned copy rules (spec 0078, AC-27 and AC-29)', () => {
  describe('register and rule coverage (AC-29)', () => {
    test("today's real personal data register and cleaned copy rules match with nothing missing or unknown", () => {
      expect(columnsWithoutRule()).toEqual({ missing: [], unknown: [] })
    })

    test('reports a personal column in the register that has no cleaned copy rule', () => {
      const register = {
        Partner: { RESTAURANT: ['name', 'taxId'], RECORD: ['id'] },
        Delivery: { CUSTOMER: ['dropoffName', 'nickname'], PERSON_ID: ['courierId'] },
      }
      const rules = {
        Partner: { name: 'KEEP' as const },
        Delivery: { dropoffName: 'CLEAR' as const },
      }

      expect(columnsWithoutRule(register, rules)).toEqual({
        missing: ['Delivery.nickname', 'Partner.taxId'],
        unknown: [],
      })
    })

    test('reports a rule that names no personal column in the register (absent or under RECORD / PERSON_ID)', () => {
      const register = {
        Partner: { RESTAURANT: ['name'], RECORD: ['id'], PERSON_ID: ['userId'] },
      }
      const rules = {
        Partner: {
          name: 'KEEP' as const,
          ghostColumn: 'CLEAR' as const,
          id: 'CLEAR' as const,
          userId: 'CLEAR' as const,
        },
      }

      expect(columnsWithoutRule(register, rules)).toEqual({
        missing: [],
        unknown: ['Partner.ghostColumn', 'Partner.id', 'Partner.userId'],
      })
    })
  })

  describe('what is erased and what is kept (AC-27, decision 46.65)', () => {
    test('deletes every row of tables holding messages, notes, SOS trails, saved customers, devices, preferences and comments', () => {
      expect(tablesUnder('ROWS_DELETED').sort()).toEqual([...EXPECTED_DELETED_TABLES].sort())
    })

    test('clears customer details, free text, positions, logins, phones, emails and payment accounts', () => {
      const expectedTables = (Object.keys(EXPECTED_CLEARED_COLUMNS) as Prisma.ModelName[]).sort()
      expect(tablesUnder('CLEAR').sort()).toEqual(expectedTables)
      for (const table of expectedTables) {
        expect(columnsUnder(table, 'CLEAR').sort()).toEqual(EXPECTED_CLEARED_COLUMNS[table])
      }
    })

    test('makes customer addresses area-only while protecting restaurant pickup addresses', () => {
      expect(tablesUnder('AREA_ONLY')).toEqual(['Location'])
      expect(columnsUnder('Location', 'AREA_ONLY').sort()).toEqual([
        'addressLine1',
        'addressLine2',
        'formattedAddress',
        'houseNumber',
        'latitude',
        'longitude',
        'street',
        'zipCode',
      ])
      expect(PICKUP_ADDRESS_COLUMNS).toEqual([
        ['Partner', 'pickupLocationId'],
        ['Delivery', 'pickupLocationId'],
        ['DeliveryQuote', 'pickupLocationId'],
      ])
    })

    test('renames former riders, codes admin labels, cleans event text, refolds search copies, and keeps restaurant names', () => {
      expect(tablesUnder('FORMER_RIDER_NAME')).toEqual(['Courier'])
      expect(columnsUnder('Courier', 'FORMER_RIDER_NAME').sort()).toEqual(['firstName', 'lastName'])

      expect(tablesUnder('ADMIN_CODE').sort()).toEqual(['PartnerBill', 'PartnerCharge', 'User'])
      expect(columnsUnder('User', 'ADMIN_CODE')).toEqual(['displayName'])
      expect(columnsUnder('PartnerBill', 'ADMIN_CODE').sort()).toEqual(['billedByLabel', 'undoneByLabel'])
      expect(columnsUnder('PartnerCharge', 'ADMIN_CODE')).toEqual(['waivedByLabel'])

      expect(tablesUnder('EVENT_TEXT')).toEqual(['DeliveryEvent'])
      expect(columnsUnder('DeliveryEvent', 'EVENT_TEXT').sort()).toEqual(['message', 'messageParams'])

      expect(tablesUnder('REFOLDED').sort()).toEqual(['Courier', 'Delivery'])
      expect(columnsUnder('Courier', 'REFOLDED')).toEqual(['searchFold'])
      expect(columnsUnder('Delivery', 'REFOLDED')).toEqual(['searchFold'])

      expect(tablesUnder('KEEP').sort()).toEqual(['Delivery', 'DeliveryQuote', 'OfferReason', 'Partner'])
      expect(columnsUnder('Partner', 'KEEP').sort()).toEqual(['logo', 'name'])
      expect(columnsUnder('Delivery', 'KEEP').sort()).toEqual(['dropoffLocationId', 'pickupBusinessName'])
      expect(columnsUnder('DeliveryQuote', 'KEEP')).toEqual(['dropoffLocationId'])
      expect(columnsUnder('OfferReason', 'KEEP')).toEqual(['values'])
    })

    test('sets erased date markers on deliveries and all seven case tables', () => {
      expect(ERASED_MARKERS).toEqual({
        Delivery: 'customerErasedAt',
        Complaint: 'textErasedAt',
        ReviewRequest: 'textErasedAt',
        DeliveryRemovalRequest: 'textErasedAt',
        DeliveryIssue: 'textErasedAt',
        ProductReport: 'textErasedAt',
        SplitRequest: 'textErasedAt',
        SosIncident: 'textErasedAt',
      })
    })
  })

  describe('former rider code (Value sourcing: a former rider’s number)', () => {
    test('produces "Former rider " plus the first 8 hex characters of SHA-256 of the rider id', () => {
      // Precomputed SHA-256 literals: sha256("courier-left-1") starts with 36aab3a6, sha256("courier-left-2") with e167c051.
      expect(formerRiderName('courier-left-1')).toBe('Former rider 36aab3a6')
      expect(formerRiderName('courier-left-2')).toBe('Former rider e167c051')
      expect(formerRiderName('courier-left-1')).toBe('Former rider 36aab3a6')
    })
  })

  describe('admin code (AC-27, decision 46.66, spec 0116)', () => {
    test('produces "Admin " plus the first 8 hex characters of HMAC-SHA256 over "Admin:" and the label, not plain SHA-256', () => {
      const maria = expectedAdminCode('Maria (maria@coop.gr)')
      const kostas = expectedAdminCode('Kostas (kostas@coop.gr)')
      const mariaAdmin = expectedAdminCode('Maria Admin')

      expect(adminCode('Maria (maria@coop.gr)', SECRET)).toBe(maria)
      expect(adminCode('Kostas (kostas@coop.gr)', SECRET)).toBe(kostas)
      expect(adminCode('Maria Admin', SECRET)).toBe(mariaAdmin)
      // Same label with the same secret always produces the same code.
      expect(adminCode('Maria (maria@coop.gr)', SECRET)).toBe(maria)
      // Another secret produces another code.
      expect(adminCode('Maria (maria@coop.gr)', OTHER_SECRET)).not.toBe(maria)
      // Never equals the plain SHA-256 hash of the label.
      const plainHash = createHash('sha256').update('Maria (maria@coop.gr)', 'utf8').digest('hex').slice(0, 8)
      expect(maria).not.toBe(`Admin ${plainHash}`)
    })

    test('leaves an existing admin code unchanged on a second run', () => {
      expect(adminCode('Admin 556d124e', SECRET)).toBe('Admin 556d124e')
      expect(adminCode('Admin 0000ffff', SECRET)).toBe('Admin 0000ffff')
    })

    test('still hashes strings that only resemble an admin code', () => {
      expect(adminCode('Admin 556D124E', SECRET)).not.toBe('Admin 556D124E')
      expect(adminCode('Admin 1234', SECRET)).not.toBe('Admin 1234')
      expect(adminCode('Admin 556d124e extra', SECRET)).not.toBe('Admin 556d124e extra')
    })
  })

  describe('event text cleaning (AC-27)', () => {
    test('clears a note and codes an admin while keeping amounts, codes and other params', () => {
      const params: EventMessageParams = {
        admin: 'Maria (maria@coop.gr)',
        courierId: 'rider-7',
        note: 'Customer Eleni called from 6912345678',
      }
      const cleaned = cleanedEventText('OFFER_WITHDRAWN_BY_ADMIN_WITH_REASON', params, 'old sentence', SECRET)
      const mariaCode = expectedAdminCode('Maria (maria@coop.gr)')

      expect(cleaned).not.toBeNull()
      expect(cleaned?.messageParams).toEqual({
        admin: mariaCode,
        courierId: 'rider-7',
        note: '',
        noteErased: true,
      })
      expect(cleaned?.message).toBe(
        renderEventMessage('en', 'OFFER_WITHDRAWN_BY_ADMIN_WITH_REASON', cleaned!.messageParams!)
      )
      expect(cleaned?.message).toContain(mariaCode)
      expect(cleaned?.message).toContain('(text erased)')
      expect(cleaned?.message).not.toContain('maria@coop.gr')
      expect(cleaned?.message).not.toContain('Eleni')
    })

    test('keeps pay amounts and policy on a reassigned event while erasing its note', () => {
      const params: EventMessageParams = {
        droppedCourierId: 'rider-1',
        newCourierId: 'rider-2',
        policy: 'FULL_COMPENSATION',
        amount: 350,
        currency: 'EUR',
        note: 'Flat tyre near Iasonos 12',
        awardId: 'award-9',
      }
      const cleaned = cleanedEventText('REASSIGNED_WITH_NOTE', params, 'old sentence', SECRET)

      expect(cleaned?.messageParams).toEqual({
        droppedCourierId: 'rider-1',
        newCourierId: 'rider-2',
        policy: 'FULL_COMPENSATION',
        amount: 350,
        currency: 'EUR',
        note: '',
        noteErased: true,
        awardId: 'award-9',
      })
      expect(cleaned?.message).toContain('350')
      expect(cleaned?.message).toContain('award-9')
      expect(cleaned?.message).not.toContain('Iasonos')
    })

    test('clears from and to on a moved pin event and sets pointErased while keeping metres and outcome', () => {
      const params: EventMessageParams = {
        metres: 120,
        from: '39.361234, 22.944321',
        to: '39.365678, 22.948765',
        outcome: 'UPDATED',
      }
      const cleaned = cleanedEventText('DROPOFF_MOVED_BY_RIDER', params, 'old sentence', SECRET)

      expect(cleaned?.messageParams).toEqual({
        metres: 120,
        from: '',
        to: '',
        pointErased: true,
        outcome: 'UPDATED',
      })
      expect(cleaned?.message).toContain('120 m')
      expect(cleaned?.message).not.toMatch(/39\.36|22\.94/)
    })

    // Spec 0110 (AC-11, bug 1): the four correction codes use `from` and `to` for who cancelled, not a customer's door.
    test.each<{
      code: string
      params: EventMessageParams
      expectedKept: EventMessageParams
      fromWord: string
      toWord: string
      note: string
    }>([
      {
        code: 'CANCELLATION_CORRECTED',
        params: { from: 'UNKNOWN', to: 'RESTAURANT', note: 'Customer Eleni called' },
        expectedKept: { from: 'UNKNOWN', to: 'RESTAURANT' },
        fromWord: 'not recorded',
        toWord: 'the restaurant',
        note: 'Customer Eleni called',
      },
      {
        code: 'CANCELLATION_CORRECTED_CHARGE_ADDED',
        params: {
          from: 'COOP',
          to: 'RESTAURANT',
          amount: 480,
          currency: 'EUR',
          chargeId: 'ch-1',
          note: 'Store closed early',
        },
        expectedKept: { from: 'COOP', to: 'RESTAURANT', amount: 480, currency: 'EUR', chargeId: 'ch-1' },
        fromWord: 'the co-op',
        toWord: 'the restaurant',
        note: 'Store closed early',
      },
      {
        code: 'CANCELLATION_CORRECTED_CHARGE_WAIVED',
        params: {
          from: 'RESTAURANT',
          to: 'CUSTOMER',
          amount: 420,
          currency: 'EUR',
          chargeId: 'ch-2',
          note: 'Customer called to cancel',
        },
        expectedKept: { from: 'RESTAURANT', to: 'CUSTOMER', amount: 420, currency: 'EUR', chargeId: 'ch-2' },
        fromWord: 'the restaurant',
        toWord: 'the customer',
        note: 'Customer called to cancel',
      },
      {
        code: 'CANCELLATION_CORRECTED_CHARGE_PUT_BACK',
        params: {
          from: 'CUSTOMER',
          to: 'RESTAURANT',
          amount: 390,
          currency: 'EUR',
          chargeId: 'ch-3',
          note: 'Wrong correction',
        },
        expectedKept: { from: 'CUSTOMER', to: 'RESTAURANT', amount: 390, currency: 'EUR', chargeId: 'ch-3' },
        fromWord: 'the customer',
        toWord: 'the restaurant',
        note: 'Wrong correction',
      },
    ])(
      '$code erases its note while keeping from, to and charge fields, with no pointErased and both sides in words',
      ({ code, params, expectedKept, fromWord, toWord, note }) => {
        const cleaned = cleanedEventText(code, params, 'old sentence', SECRET)

        expect(cleaned).not.toBeNull()
        expect(cleaned?.messageParams).toEqual({ ...expectedKept, note: '', noteErased: true })
        expect(cleaned?.messageParams).not.toHaveProperty('pointErased')
        expect(cleaned?.message).toBe(renderEventMessage('en', code, cleaned!.messageParams!))
        expect(cleaned?.message).toContain(fromWord)
        expect(cleaned?.message).toContain(toWord)
        expect(cleaned?.message).toContain('(text erased)')
        expect(cleaned?.message).not.toContain(note)
        expect(cleaned?.message).not.toContain('server.enum')
        expect(cleaned?.message).not.toContain('(erased)')
      }
    )

    test.each<[string, EventMessageParams]>([
      ['CANCELLATION_CORRECTED', { from: 'UNKNOWN', to: 'RESTAURANT', note: '', noteErased: true }],
      [
        'CANCELLATION_CORRECTED_CHARGE_ADDED',
        { from: 'COOP', to: 'RESTAURANT', amount: 480, currency: 'EUR', chargeId: 'ch-1', note: '', noteErased: true },
      ],
      [
        'CANCELLATION_CORRECTED_CHARGE_WAIVED',
        {
          from: 'RESTAURANT',
          to: 'CUSTOMER',
          amount: 420,
          currency: 'EUR',
          chargeId: 'ch-2',
          note: '',
          noteErased: true,
        },
      ],
      [
        'CANCELLATION_CORRECTED_CHARGE_PUT_BACK',
        {
          from: 'CUSTOMER',
          to: 'RESTAURANT',
          amount: 390,
          currency: 'EUR',
          chargeId: 'ch-3',
          note: '',
          noteErased: true,
        },
      ],
    ])('%s whose note is already erased is left alone (returns null)', (code, params) => {
      expect(cleanedEventText(code, params, 'already clean', SECRET)).toBeNull()
    })

    test.each<[string, EventMessageParams]>([
      [
        'DROPOFF_MOVED_BY_RIDER',
        { metres: 120, from: '39.361234, 22.944321', to: '39.365678, 22.948765', outcome: 'UPDATED' },
      ],
      [
        'DROPOFF_MOVED_BY_RESTAURANT',
        { metres: 85, from: '39.361234, 22.944321', to: '39.365678, 22.948765' },
      ],
      ['REASSIGNED_WITH_NOTE', { from: '39.361234, 22.944321', to: '39.365678, 22.948765' }],
    ])('both pin move codes and any other code (%s) still lose from and to with pointErased', (code, params) => {
      const cleaned = cleanedEventText(code, params, 'old sentence', SECRET)

      expect(cleaned?.messageParams).toMatchObject({ from: '', to: '', pointErased: true })
      expect(cleaned?.message).not.toMatch(/39\.36|22\.94/)
    })

    test.each([
      ['only from', { metres: 120, from: '39.361234, 22.944321', to: '' }],
      ['only to', { metres: 120, from: '', to: '39.365678, 22.948765' }],
    ])('a moved pin event holding %s is still cleaned, with pointErased', (_name, params) => {
      const cleaned = cleanedEventText('DROPOFF_MOVED_BY_RIDER', params as EventMessageParams, 'old sentence', SECRET)

      expect(cleaned?.messageParams).toEqual({ metres: 120, from: '', to: '', pointErased: true })
      expect(cleaned?.message).not.toMatch(/39\.36|22\.94/)
    })

    test.each([
      ['a number as note', { note: 5 }, { note: '', noteErased: true }],
      ['zero as note', { note: 0 }, { note: '', noteErased: true }],
      ['an object as note', { note: { text: 'side door' } }, { note: '', noteErased: true }],
      ['a number as from', { from: 39.36, to: '' }, { from: '', to: '', pointErased: true }],
      ['an object as to', { from: '', to: { lat: 39.36 } }, { from: '', to: '', pointErased: true }],
    ])('cleans %s too (clause F)', (_name, params, expected) => {
      const cleaned = cleanedEventText(
        'REASSIGNED_WITH_NOTE',
        params as unknown as EventMessageParams,
        'old sentence',
        SECRET
      )

      expect(cleaned?.messageParams).toMatchObject(expected)
      expect(JSON.stringify(cleaned?.messageParams)).not.toMatch(/side door|39\.36/)
    })

    test.each([
      ['a number', 12, 'Admin '],
      ['an object', { name: 'Maria' }, 'Admin '],
    ])('turns an admin that is %s into a code (clause F)', (_name, admin, prefix) => {
      const cleaned = cleanedEventText(
        'OFFER_WITHDRAWN_BY_ADMIN',
        { admin } as unknown as EventMessageParams,
        'old',
        SECRET
      )

      expect(String(cleaned?.messageParams?.admin)).toMatch(new RegExp(`^${prefix}[0-9a-f]{8}$`))
    })

    test('an admin that is already a code is left, also when it is the only thing in the event', () => {
      expect(cleanedEventText('OFFER_WITHDRAWN_BY_ADMIN', { admin: 'Admin 0a1b2c3d' }, 'old', SECRET)).toBeNull()
    })

    test('an event with an empty code loses its sentence like one with no code, and one already empty is skipped (clause F)', () => {
      expect(cleanedEventText('', null, 'Delivered to Eleni at Iasonos 12', SECRET)).toEqual({
        messageParams: null,
        message: '',
      })
      expect(cleanedEventText('', { note: 'x' }, 'Delivered to Eleni', SECRET)).toEqual({
        messageParams: { note: 'x' },
        message: '',
      })
      expect(cleanedEventText('', null, '', SECRET)).toBeNull()
      expect(cleanedEventText('', null, null, SECRET)).toBeNull()
    })

    test('clears the sentence of an older event with no messageCode, and skips one already empty', () => {
      expect(cleanedEventText(null, null, 'Delivered to Eleni at Iasonos 12', SECRET)).toEqual({
        messageParams: null,
        message: '',
      })
      expect(cleanedEventText(null, null, '', SECRET)).toBeNull()
      expect(cleanedEventText(null, null, null, SECRET)).toBeNull()
    })

    test('returns null without rewriting an event that holds nothing personal or is already cleaned', () => {
      const cleanPay: EventMessageParams = {
        courierId: 'rider-1',
        amount: 350,
        currency: 'EUR',
        policy: 'FULL_COMPENSATION',
        cancelledBy: 'PARTNER',
      }
      expect(cleanedEventText('CANCELLATION_PAY', cleanPay, 'Paid', SECRET)).toBeNull()

      const alreadyCleaned: EventMessageParams = {
        admin: 'Admin 556d124e',
        courierId: 'rider-7',
        note: '',
        noteErased: true,
      }
      expect(cleanedEventText('OFFER_WITHDRAWN_BY_ADMIN_WITH_REASON', alreadyCleaned, 'Already clean', SECRET)).toBeNull()
    })
  })
})

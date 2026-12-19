import { EnumCountryCode } from '@prisma/types'
import { PartnerEntity } from 'src/domains/partner/entities/partner.entity'
import { PartnerAdminDto } from './partner.admin.dto'
import { PartnerApiKeyAdminDto, PartnerRotatePasswordAdminDto } from './partner-api-key.admin.dto'

describe('PartnerAdminDto', () => {
  const createdAt = new Date('2026-07-01T10:00:00Z')
  const updatedAt = new Date('2026-07-01T11:00:00Z')

  test('13a. hydrated PartnerEntity populates email and pickupAddress DTO fields without exposing credentials', () => {
    const hydratedEntity = new PartnerEntity({
      id: 'partner-100',
      name: 'Taverna Volos',
      logo: 'https://example.com/logo.png',
      phoneNumber: '+302421000000',
      webhookUrl: 'https://example.com/webhook',
      usualPrepMinutes: 15,
      busyExtraMinutes: null,
      pausedUntil: null,
      disabledAt: null,
      disabledReason: null,
      userId: 'user-200',
      pickupLocationId: 'loc-300',
      createdAt,
      updatedAt,
      user: { email: 'taverna@volos.gr', apiKeyCreatedAt: null, apiKeyRemovedByResetAt: null },
      pickupLocation: {
        id: 'loc-300',
        addressLine1: null,
        addressLine2: null,
        city: 'Volos',
        state: 'Magnesia',
        street: 'Iasonos',
        zipCode: '38221',
        countryCode: EnumCountryCode.GR,
        stateCode: 'Magnesia',
        houseNumber: '12',
        longitude: 22.944,
        latitude: 39.362,
        formattedAddress: 'Iasonos 12, Volos',
        area: null,
        createdAt,
        updatedAt,
      },
    })

    const dto = new PartnerAdminDto(hydratedEntity)

    expect(dto.id).toBe('partner-100')
    expect(dto.name).toBe('Taverna Volos')
    expect(dto.phoneNumber).toBe('+302421000000')
    expect(dto.logo).toBe('https://example.com/logo.png')
    expect(dto.webhookUrl).toBe('https://example.com/webhook')
    expect(dto.userId).toBe('user-200')
    expect(dto.email).toBe('taverna@volos.gr')

    // Mapped nested LocationAdminDto assertion (spec 0072: area is a drop off name, not a pickup address field)
    expect(dto.pickupAddress).toEqual(
      expect.objectContaining({
        id: 'loc-300',
        city: 'Volos',
        street: 'Iasonos',
        houseNumber: '12',
        zipCode: '38221',
        countryCode: EnumCountryCode.GR,
        latitude: 39.362,
        longitude: 22.944,
        formattedAddress: 'Iasonos 12, Volos',
      }),
    )
    expect('area' in dto.pickupAddress!).toBe(false)

    // Verify sensitive keys are strictly absent from DTO (AC-5)
    const keys = Object.keys(dto)
    expect(keys).not.toContain('password')
    expect(keys).not.toContain('apiKey')
    expect(keys).not.toContain('apiKeyHash')
    expect(keys).not.toContain('hashedPassword')
  })

  test('13b. non-hydrated PartnerEntity sets email and pickupAddress to null (no undefined/crash)', () => {
    const nonHydratedEntity = new PartnerEntity({
      id: 'partner-101',
      name: 'Taverna Without Relations',
      logo: null,
      phoneNumber: null,
      webhookUrl: null,
      usualPrepMinutes: 15,
      busyExtraMinutes: null,
      pausedUntil: null,
      disabledAt: null,
      disabledReason: null,
      userId: null,
      pickupLocationId: null,
      createdAt,
      updatedAt,
      user: undefined,
      pickupLocation: undefined,
    })

    const dto = new PartnerAdminDto(nonHydratedEntity)

    expect(dto.id).toBe('partner-101')
    expect(dto.name).toBe('Taverna Without Relations')
    // email and pickupAddress must default to null rather than undefined
    expect(dto.email).toBeNull()
    expect(dto.pickupAddress).toBeNull()
    expect(dto.apiKeyCreatedAt).toBeNull()
    expect(dto.apiKeyRemovedByResetAt).toBeNull()
  })

  describe('Spec 0037: apiKeyCreatedAt and admin key DTOs (AC-5)', () => {
    test('PartnerAdminDto.apiKeyCreatedAt reflects userApiKeyCreatedAt when present', () => {
      const keyDate = new Date('2026-11-18T10:00:00Z')
      const entityWithKey = new PartnerEntity({
        id: 'partner-key-test',
        name: 'Keyed Restaurant',
        logo: null,
        phoneNumber: null,
        webhookUrl: null,
        usualPrepMinutes: 15,
        busyExtraMinutes: null,
        pausedUntil: null,
        disabledAt: null,
        disabledReason: null,
        userId: 'user-with-key',
        pickupLocationId: null,
        createdAt,
        updatedAt,
        user: { email: 'keyed@volos.gr', apiKeyCreatedAt: keyDate, apiKeyRemovedByResetAt: null },
      })

      const dto = new PartnerAdminDto(entityWithKey)

      expect(dto.apiKeyCreatedAt).toEqual(keyDate)
      expect(Object.keys(dto)).not.toContain('apiKeyHash')
      expect(Object.keys(dto)).not.toContain('apiKey')
    })

    test('PartnerAdminDto.apiKeyCreatedAt is null when user has null apiKeyCreatedAt', () => {
      const entityWithoutKey = new PartnerEntity({
        id: 'partner-nokey-test',
        name: 'Unkeyed Restaurant',
        logo: null,
        phoneNumber: null,
        webhookUrl: null,
        usualPrepMinutes: 15,
        busyExtraMinutes: null,
        pausedUntil: null,
        disabledAt: null,
        disabledReason: null,
        userId: 'user-without-key',
        pickupLocationId: null,
        createdAt,
        updatedAt,
        user: { email: 'unkeyed@volos.gr', apiKeyCreatedAt: null, apiKeyRemovedByResetAt: null },
      })

      const dto = new PartnerAdminDto(entityWithoutKey)

      expect(dto.apiKeyCreatedAt).toBeNull()
    })

    test('PartnerApiKeyAdminDto carries plain apiKey and apiKeyCreatedAt', () => {
      const keyDate = new Date('2026-11-18T10:00:00Z')
      const dto = new PartnerApiKeyAdminDto('ock_test_key_123', keyDate)

      expect(dto.apiKey).toBe('ock_test_key_123')
      expect(dto.apiKeyCreatedAt).toBe(keyDate)
      expect(Object.keys(dto)).not.toContain('apiKeyHash')
    })

    test('PartnerRotatePasswordAdminDto carries apiKey (string or null)', () => {
      const dtoWithKey = new PartnerRotatePasswordAdminDto('ock_rotated_key_456')
      expect(dtoWithKey.apiKey).toBe('ock_rotated_key_456')

      const dtoWithoutKey = new PartnerRotatePasswordAdminDto(null)
      expect(dtoWithoutKey.apiKey).toBeNull()
    })

    describe('Row 162: apiKeyRemovedByResetAt on PartnerAdminDto', () => {
      test('Clause 1: PartnerAdminDto.apiKeyRemovedByResetAt reflects userApiKeyRemovedByResetAt when reset removed the key', () => {
        const resetDate = new Date('2026-11-25T14:05:00Z')
        const entity = new PartnerEntity({
          id: 'partner-reset-test',
          name: 'Reset Restaurant',
          logo: null,
          phoneNumber: null,
          webhookUrl: null,
          usualPrepMinutes: 15,
          busyExtraMinutes: null,
          pausedUntil: null,
          disabledAt: null,
          disabledReason: null,
          userId: 'user-reset',
          pickupLocationId: null,
          createdAt,
          updatedAt,
          user: { email: 'reset@volos.gr', apiKeyCreatedAt: null, apiKeyRemovedByResetAt: resetDate },
        })

        const dto = new PartnerAdminDto(entity)

        expect(dto.apiKeyRemovedByResetAt).toEqual(resetDate)
        expect(dto.apiKeyCreatedAt).toBeNull()
        expect(Object.keys(dto)).not.toContain('apiKeyHash')
        expect(Object.keys(dto)).not.toContain('apiKey')
      })

      test('Clause 2: PartnerAdminDto.apiKeyRemovedByResetAt is null when restaurant has a key, never had one, or admin made/replaced/removed it', () => {
        const entityWithKey = new PartnerEntity({
          id: 'partner-key-test',
          name: 'Keyed Restaurant',
          logo: null,
          phoneNumber: null,
          webhookUrl: null,
          usualPrepMinutes: 15,
          busyExtraMinutes: null,
          pausedUntil: null,
          disabledAt: null,
          disabledReason: null,
          userId: 'user-key',
          pickupLocationId: null,
          createdAt,
          updatedAt,
          user: { email: 'keyed@volos.gr', apiKeyCreatedAt: new Date('2026-11-25T15:00:00Z'), apiKeyRemovedByResetAt: null },
        })

        const dto = new PartnerAdminDto(entityWithKey)

        expect(dto.apiKeyRemovedByResetAt).toBeNull()
        expect(dto.apiKeyCreatedAt).toEqual(new Date('2026-11-25T15:00:00Z'))
      })

      test('Clause 2: PartnerAdminDto.apiKeyRemovedByResetAt is null when PartnerEntity is non-hydrated (user relation undefined)', () => {
        const nonHydratedEntity = new PartnerEntity({
          id: 'partner-nonhydrated',
          name: 'Non Hydrated Restaurant',
          logo: null,
          phoneNumber: null,
          webhookUrl: null,
          usualPrepMinutes: 15,
          busyExtraMinutes: null,
          pausedUntil: null,
          disabledAt: null,
          disabledReason: null,
          userId: null,
          pickupLocationId: null,
          createdAt,
          updatedAt,
          user: undefined,
        })

        const dto = new PartnerAdminDto(nonHydratedEntity)

        expect(dto.apiKeyRemovedByResetAt).toBeNull()
      })
    })
  })

  // Spec 0023, AC-9: the admin restaurant DTO carries the usual prep time.
  test('carries usualPrepMinutes, 0 included', () => {
    const base = { id: 'p', name: 'n', logo: null, phoneNumber: null, webhookUrl: null, userId: null, pickupLocationId: null, busyExtraMinutes: null, pausedUntil: null, disabledAt: null, disabledReason: null, createdAt, updatedAt }
    expect(new PartnerAdminDto(new PartnerEntity({ ...base, usualPrepMinutes: 25 })).usualPrepMinutes).toBe(25)
    expect(new PartnerAdminDto(new PartnerEntity({ ...base, usualPrepMinutes: 0 })).usualPrepMinutes).toBe(0)
  })

  // Spec 0029, AC-7: PartnerAdminDto carries all six availability fields built by availabilityOf(partner, now)
  describe('availability (spec 0029, AC-7)', () => {
    const basePartner = {
      id: 'partner-100',
      name: 'To Steki',
      logo: null,
      phoneNumber: null,
      webhookUrl: null,
      usualPrepMinutes: 15,
      busyExtraMinutes: null,
      pausedUntil: null,
      disabledAt: null,
      disabledReason: null,
      userId: null,
      pickupLocationId: null,
      createdAt,
      updatedAt,
    }

    test('carries all six availability fields when restaurant is in normal state', () => {
      const partner = new PartnerEntity({
        ...basePartner,
        busyExtraMinutes: 15,
      })
      const now = new Date('2026-11-09T12:00:00Z')
      const dto = new PartnerAdminDto(partner, now)

      expect(dto.availability).toBeDefined()
      expect(dto.availability).toMatchObject({
        busyExtraMinutes: 15,
        pausedUntil: null,
        disabledAt: null,
        disabledReason: null,
        acceptingOrders: true,
        notAcceptingReason: null,
      })
      // Assert exact keys to ensure all 6 fields are present
      expect(dto.availability).toHaveProperty('busyExtraMinutes', 15)
      expect(dto.availability).toHaveProperty('pausedUntil', null)
      expect(dto.availability).toHaveProperty('disabledAt', null)
      expect(dto.availability).toHaveProperty('disabledReason', null)
      expect(dto.availability).toHaveProperty('acceptingOrders', true)
      expect(dto.availability).toHaveProperty('notAcceptingReason', null)
    })

    test('an expired pause reads pausedUntil null with acceptingOrders true', () => {
      const expiredPauseTime = new Date('2026-11-09T11:45:00Z') // 15 min before now
      const now = new Date('2026-11-09T12:00:00Z')

      const partner = new PartnerEntity({
        ...basePartner,
        pausedUntil: expiredPauseTime,
      })

      const dto = new PartnerAdminDto(partner, now)

      expect(dto.availability.pausedUntil).toBeNull()
      expect(dto.availability.acceptingOrders).toBe(true)
      expect(dto.availability.notAcceptingReason).toBeNull()
    })

    test('an active pause reads pausedUntil as date with acceptingOrders false and formatted refusal reason', () => {
      const activePauseTime = new Date('2026-11-09T12:30:00Z') // 30 min ahead
      const now = new Date('2026-11-09T12:00:00Z')

      const partner = new PartnerEntity({
        ...basePartner,
        pausedUntil: activePauseTime,
      })

      const dto = new PartnerAdminDto(partner, now)

      expect(dto.availability.pausedUntil).toEqual(activePauseTime)
      expect(dto.availability.acceptingOrders).toBe(false)
      expect(dto.availability.notAcceptingReason).toContain('Ordering is paused until')
    })

    test('disabled restaurant carries disabledAt, reason, and acceptingOrders false', () => {
      const disabledAt = new Date('2026-11-09T10:00:00Z')
      const now = new Date('2026-11-09T12:00:00Z')

      const partner = new PartnerEntity({
        ...basePartner,
        disabledAt,
        disabledReason: 'Health inspection pending',
      })

      const dto = new PartnerAdminDto(partner, now)

      expect(dto.availability.disabledAt).toEqual(disabledAt)
      expect(dto.availability.disabledReason).toBe('Health inspection pending')
      expect(dto.availability.acceptingOrders).toBe(false)
      expect(dto.availability.notAcceptingReason).toBe(
        'The co-op has disabled this restaurant: Health inspection pending'
      )
    })
  })

  // Row 297 (i): admin answer carries personalErasedAt so the page hides actions the server would refuse.
  describe('personalErasedAt (row 297)', () => {
    const basePartner = {
      id: 'partner-297',
      name: 'Πρώην κατάστημα',
      logo: null,
      phoneNumber: null,
      webhookUrl: null,
      usualPrepMinutes: 15,
      busyExtraMinutes: null,
      pausedUntil: null,
      disabledAt: new Date('2026-10-01T10:00:00Z'),
      disabledReason: null,
      userId: null,
      pickupLocationId: null,
      createdAt,
      updatedAt,
    }

    test('carries personalErasedAt as a Date when the restaurant name was erased', () => {
      const erasedAt = new Date('2026-12-01T02:40:00Z')
      const dto = new PartnerAdminDto(new PartnerEntity({ ...basePartner, personalErasedAt: erasedAt }))

      expect(dto.personalErasedAt).toEqual(erasedAt)
    })

    test('carries personalErasedAt as null when the restaurant name has not been erased', () => {
      const dto = new PartnerAdminDto(new PartnerEntity({ ...basePartner, personalErasedAt: null }))

      expect(dto.personalErasedAt).toBeNull()
    })
  })
})

import { ConflictException, Logger, UnprocessableEntityException } from '@nestjs/common'
import { EnumCountryCode, EnumUserRole } from '@prisma/types'
import { codeForSentence } from 'src/localization/error-sentences'
import { RESTAURANT_ERASED_SENTENCE } from 'src/domains/partner/partner-availability'
import { PartnerAdminRestApiService } from './partner.admin.rest-api.service'
import { PartnerDomainService } from 'src/domains/partner/partner.domain.service'
import { LocationDomainService } from 'src/domains/location/location.domain.service'
import { UserDomainService } from 'src/domains/user/user.domain.service'
import { PasswordService } from 'src/domains/auth/password.service'
import { hashApiKey } from 'src/domains/auth/api-key'
import { PartnerEntity } from 'src/domains/partner/entities/partner.entity'
import { LocationEntity } from 'src/domains/location/entities/location.entity'
import { UserEntity } from 'src/domains/user/entities/user.entity'
import { PickupAddressAdminInput } from './queries/pickup-address.admin.input'
import * as errors from 'src/errors'
import { PartnerWebhookAdminService } from './partner-webhook.admin.service'
import { makeKey, secretService } from 'src/services/partner-webhooks/partner-webhook-fixtures.spec'

describe('PartnerAdminRestApiService', () => {
  let service: PartnerAdminRestApiService
  let mockPartnerDomainService: jest.Mocked<PartnerDomainService>
  let mockLocationDomainService: jest.Mocked<LocationDomainService>
  let mockUserDomainService: jest.Mocked<UserDomainService>
  let mockPasswordService: jest.Mocked<PasswordService>
  let loggerLogSpy: jest.SpyInstance

  // Helper object representing a standard mock partner domain entity
  const mockPartnerEntity = new PartnerEntity({
    id: 'partner-100',
    name: 'Taverna Volos',
    logo: null,
    phoneNumber: '+302421000000',
    webhookUrl: null,
    usualPrepMinutes: 15,
    busyExtraMinutes: null,
    pausedUntil: null,
    disabledAt: null,
    disabledReason: null,
    userId: 'user-200',
    pickupLocationId: 'loc-300',
    createdAt: new Date('2026-07-01T10:00:00Z'),
    updatedAt: new Date('2026-07-01T10:00:00Z'),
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
      createdAt: new Date('2026-07-01T10:00:00Z'),
      updatedAt: new Date('2026-07-01T10:00:00Z'),
    },
  })

  // Helper object representing a created location entity
  const mockCreatedLocation = new LocationEntity({
    id: 'loc-new',
    addressLine1: null,
    addressLine2: null,
    city: 'Volos',
    state: 'Magnesia',
    street: 'Ermou',
    zipCode: '38221',
    countryCode: EnumCountryCode.GR,
    stateCode: 'Magnesia',
    houseNumber: '5',
    longitude: 22.945,
    latitude: 39.363,
    formattedAddress: 'Ermou 5, Volos',
    area: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  })

  // Helper object representing the existing location entity for mockPartnerEntity (Row 150)
  const mockCurrentLocation = new LocationEntity({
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
    createdAt: new Date('2026-07-01T10:00:00Z'),
    updatedAt: new Date('2026-07-01T10:00:00Z'),
  })

  beforeEach(() => {
    // Inject mock domain and auth services into PartnerAdminRestApiService
    mockPartnerDomainService = {
      getByIdOrThrow: jest.fn(),
      getMany: jest.fn(),
      createWithLogin: jest.fn(),
      update: jest.fn(),
    } as unknown as jest.Mocked<PartnerDomainService>

    mockLocationDomainService = {
      create: jest.fn().mockResolvedValue(mockCreatedLocation),
      update: jest.fn(),
      getById: jest.fn().mockResolvedValue(mockCurrentLocation),
    } as unknown as jest.Mocked<LocationDomainService>

    mockUserDomainService = {
      findUserWithEmail: jest.fn(),
      findUserWithEmailIgnoringCase: jest.fn(),
      findById: jest.fn(),
      replaceApiKeyHash: jest.fn(),
      removeApiKey: jest.fn(),
      setPasswordAndReplaceApiKey: jest.fn(),
    } as unknown as jest.Mocked<UserDomainService>

    mockPasswordService = {
      hash: jest.fn().mockResolvedValue('hashed!password123'),
    } as unknown as jest.Mocked<PasswordService>

    service = new PartnerAdminRestApiService(
      mockPartnerDomainService,
      mockLocationDomainService,
      mockUserDomainService,
      mockPasswordService,
      // Spec 0079: the real address check; no key, so no secret is made in these tests.
      new PartnerWebhookAdminService({} as any, {} as any, { isUsable: () => false } as any, {} as any)
    )

    loggerLogSpy = jest.spyOn((service as any).logger, 'log').mockImplementation(() => {})
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  describe('createRestaurant', () => {
    test('1. throws UserExistsException when email is taken and skips partner/location creation', async () => {
      // Mock userDomainService finding an existing user with the requested email
      mockUserDomainService.findUserWithEmail.mockResolvedValue({ id: 'user-existing' } as UserEntity)

      const input = {
        name: 'Taverna Volos',
        email: 'taverna@volos.gr',
        password: 'securepassword123',
      }

      const promise = service.createRestaurant(input)
      await expect(promise).rejects.toThrow(errors.UserExistsException)
      await expect(promise).rejects.toThrow('A partner with this email already exists')

      // Ensure domain creation steps were never reached
      expect(mockLocationDomainService.create).not.toHaveBeenCalled()
      expect(mockPartnerDomainService.createWithLogin).not.toHaveBeenCalled()
    })

    test('2. normalizes email case/whitespace and passes hashed password (never plaintext) to createWithLogin', async () => {
      mockUserDomainService.findUserWithEmail.mockResolvedValue(undefined)
      mockPartnerDomainService.createWithLogin.mockResolvedValue(mockPartnerEntity)

      const input = {
        name: '  Taverna Volos  ',
        email: '  Taverna@Volos.GR  ',
        password: 'mySecretPassword123',
      }

      await service.createRestaurant(input)

      // Verify email was trimmed and lowercased
      expect(mockUserDomainService.findUserWithEmail).toHaveBeenCalledWith('taverna@volos.gr')
      // Verify password hashing was called with original plaintext
      expect(mockPasswordService.hash).toHaveBeenCalledWith('mySecretPassword123')

      // Assert createWithLogin received normalized email and hash, no apiKey (AC-8), and plaintext password appears nowhere
      expect(mockPartnerDomainService.createWithLogin).toHaveBeenCalledWith({
        name: 'Taverna Volos',
        phoneNumber: null,
        pickupLocationId: null,
        login: {
          email: 'taverna@volos.gr',
          hashedPassword: 'hashed!password123',
        },
      })
    })

    test('3. creates location first when pickupAddress provided and links its ID, or uses null when omitted', async () => {
      mockUserDomainService.findUserWithEmail.mockResolvedValue(undefined)
      mockLocationDomainService.create.mockResolvedValue(mockCreatedLocation)
      mockPartnerDomainService.createWithLogin.mockResolvedValue(mockPartnerEntity)

      const inputWithAddress = {
        name: 'Taverna Volos',
        email: 'taverna@volos.gr',
        password: 'securepassword123',
        pickupAddress: {
          street: 'Ermou',
          houseNumber: '5',
          city: 'Volos',
          state: 'Magnesia',
          zipCode: '38221',
          countryCode: EnumCountryCode.GR,
          latitude: 39.363,
          longitude: 22.945,
          formattedAddress: 'Ermou 5, Volos',
        },
      }

      await service.createRestaurant(inputWithAddress)

      expect(mockLocationDomainService.create).toHaveBeenCalledWith({
        street: 'Ermou',
        houseNumber: '5',
        city: 'Volos',
        state: 'Magnesia',
        stateCode: 'Magnesia',
        zipCode: '38221',
        countryCode: EnumCountryCode.GR,
        latitude: 39.363,
        longitude: 22.945,
        formattedAddress: 'Ermou 5, Volos',
      })
      // Spec 0072 invariant: ILocationCreate never accepts area (only LocationRepository.setArea writes it).
      const createdLocationInput = mockLocationDomainService.create.mock.calls[0]?.[0] as unknown as Record<string, unknown>
      expect('area' in createdLocationInput).toBe(false)

      expect(mockPartnerDomainService.createWithLogin).toHaveBeenCalledWith(
        expect.objectContaining({
          pickupLocationId: 'loc-new',
        })
      )

      // Test without pickupAddress
      mockLocationDomainService.create.mockClear()
      mockPartnerDomainService.createWithLogin.mockClear()

      const inputWithoutAddress = {
        name: 'Taverna Volos',
        email: 'taverna2@volos.gr',
        password: 'securepassword123',
      }

      await service.createRestaurant(inputWithoutAddress)

      expect(mockLocationDomainService.create).not.toHaveBeenCalled()
      expect(mockPartnerDomainService.createWithLogin).toHaveBeenCalledWith(
        expect.objectContaining({
          pickupLocationId: null,
        })
      )
    })
  })

  describe('updateRestaurant', () => {
    test('4. creates a new location and repoints partner when pickup address changes, never updating old location in place (Row 150)', async () => {
      mockPartnerDomainService.getByIdOrThrow.mockResolvedValue(mockPartnerEntity)
      mockLocationDomainService.getById.mockResolvedValue(mockCurrentLocation)
      mockLocationDomainService.create.mockResolvedValue(mockCreatedLocation)
      mockPartnerDomainService.update.mockResolvedValue(mockPartnerEntity)

      const updateInput = {
        name: 'Taverna Volos Updated',
        pickupAddress: {
          street: 'Iasonos Updated',
          city: 'Volos',
          countryCode: EnumCountryCode.GR,
          latitude: 39.362,
          longitude: 22.944,
        },
      }

      await service.updateRestaurant('partner-100', updateInput, 'admin-1')

      // Row 302: no Location row is made outside the restaurant's own transaction, and the old row is never updated in place.
      expect(mockLocationDomainService.create).not.toHaveBeenCalled()
      expect(mockLocationDomainService.update).not.toHaveBeenCalled()
      // Partner is updated with the changed fields and the new pickup address payload for the repository transaction.
      expect(mockPartnerDomainService.update).toHaveBeenCalledWith(
        'partner-100',
        { name: 'Taverna Volos Updated' },
        expect.objectContaining({
          street: 'Iasonos Updated',
          city: 'Volos',
          countryCode: EnumCountryCode.GR,
          latitude: 39.362,
          longitude: 22.944,
        })
      )
    })

    test('5. creates new location when existing pickupLocationId is null and includes new ID in partner update', async () => {
      const partnerWithoutLocation = new PartnerEntity({
        ...mockPartnerEntity,
        pickupLocationId: null,
        pickupLocation: null,
      })

      mockPartnerDomainService.getByIdOrThrow.mockResolvedValue(partnerWithoutLocation)
      mockPartnerDomainService.update.mockResolvedValue(mockPartnerEntity)

      const updateInput = {
        pickupAddress: {
          street: 'Ermou',
          houseNumber: '5',
          city: 'Volos',
          countryCode: EnumCountryCode.GR,
          latitude: 39.363,
          longitude: 22.945,
        },
      }

      await service.updateRestaurant('partner-100', updateInput, 'admin-1')

      expect(mockLocationDomainService.create).not.toHaveBeenCalled()
      expect(mockLocationDomainService.update).not.toHaveBeenCalled()
      expect(mockPartnerDomainService.update).toHaveBeenCalledWith(
        'partner-100',
        {},
        expect.objectContaining({
          street: 'Ermou',
          houseNumber: '5',
          city: 'Volos',
          countryCode: EnumCountryCode.GR,
          latitude: 39.363,
          longitude: 22.945,
        })
      )
    })

    test('6. location creation payload has no streetAddress property and propagates street field correctly (Row 150)', async () => {
      mockPartnerDomainService.getByIdOrThrow.mockResolvedValue(mockPartnerEntity)
      mockLocationDomainService.getById.mockResolvedValue(mockCurrentLocation)
      mockPartnerDomainService.update.mockResolvedValue(mockPartnerEntity)

      const updateInput = {
        name: 'Taverna Volos Updated',
        pickupAddress: {
          street: 'Iasonos Changed',
          city: 'Volos',
          countryCode: EnumCountryCode.GR,
          latitude: 39.362,
          longitude: 22.944,
        },
      }

      await service.updateRestaurant('partner-100', updateInput, 'admin-1')

      // Row 150 & Row 302: old location is never updated, and new location payload goes into partner update's transaction
      expect(mockLocationDomainService.update).not.toHaveBeenCalled()
      expect(mockLocationDomainService.create).not.toHaveBeenCalled()
      expect(mockPartnerDomainService.update).toHaveBeenCalledTimes(1)
      const createPayload = mockPartnerDomainService.update.mock.calls[0]?.[2] as unknown as Record<string, unknown>
      // Verify streetAddress key is completely undefined / omitted and street is passed through
      expect('streetAddress' in createPayload).toBe(false)
      // Spec 0072 invariant: pickup location creation never sends an area key.
      expect('area' in createPayload).toBe(false)
      expect(createPayload.street).toBe(updateInput.pickupAddress.street)
    })

    test('6b. keeps existing location row and skips partner update when pickup address and point are unchanged (Row 150)', async () => {
      mockPartnerDomainService.getByIdOrThrow.mockResolvedValue(mockPartnerEntity)
      mockLocationDomainService.getById.mockResolvedValue(mockCurrentLocation)

      // Identical fields to mockCurrentLocation
      const updateInputSameAddress = {
        pickupAddress: {
          street: 'Iasonos',
          houseNumber: '12',
          city: 'Volos',
          state: 'Magnesia',
          zipCode: '38221',
          countryCode: EnumCountryCode.GR,
          latitude: 39.362,
          longitude: 22.944,
          formattedAddress: 'Iasonos 12, Volos',
        },
      }

      const { partner: result } = await service.updateRestaurant('partner-100', updateInputSameAddress, 'admin-1')

      // Row 150: unchanged pickup address keeps the row: no create, no update in place
      expect(mockLocationDomainService.create).not.toHaveBeenCalled()
      expect(mockLocationDomainService.update).not.toHaveBeenCalled()
      // Partner pickupLocationId is unchanged, so partnerDomainService.update is NOT called
      expect(mockPartnerDomainService.update).not.toHaveBeenCalled()
      // Returns fresh partner entity via getByIdOrThrow
      expect(result).toBe(mockPartnerEntity)
      expect(mockPartnerDomainService.getByIdOrThrow).toHaveBeenCalledTimes(2)
    })

    test('6c. recomputes formattedAddress on new location creation when formattedAddress is omitted (Row 150)', async () => {
      mockPartnerDomainService.getByIdOrThrow.mockResolvedValue(mockPartnerEntity)
      mockLocationDomainService.getById.mockResolvedValue(mockCurrentLocation)
      mockLocationDomainService.create.mockResolvedValue(mockCreatedLocation)
      mockPartnerDomainService.update.mockResolvedValue(mockPartnerEntity)

      const updateInput = {
        pickupAddress: {
          street: 'Ermou',
          houseNumber: '45',
          city: 'Volos',
          countryCode: EnumCountryCode.GR,
          latitude: 39.363,
          longitude: 22.945,
        },
      }

      await service.updateRestaurant('partner-100', updateInput, 'admin-1')

      expect(mockLocationDomainService.update).not.toHaveBeenCalled()
      expect(mockLocationDomainService.create).not.toHaveBeenCalled()
      expect(mockPartnerDomainService.update).toHaveBeenCalledTimes(1)
      const createPayload = mockPartnerDomainService.update.mock.calls[0]?.[2] as unknown as Record<string, unknown>
      expect(createPayload.formattedAddress).toBe('Ermou 45, Volos, GR')
      expect(createPayload.formattedAddress).not.toBe('Iasonos 12, Volos')
    })

    test('6f. creates a new location and repoints partner when only map coordinates change (Row 150)', async () => {
      mockPartnerDomainService.getByIdOrThrow.mockResolvedValue(mockPartnerEntity)
      mockLocationDomainService.getById.mockResolvedValue(mockCurrentLocation)
      mockPartnerDomainService.update.mockResolvedValue(mockPartnerEntity)

      const updateInputOnlyCoordChange = {
        pickupAddress: {
          street: 'Iasonos',
          houseNumber: '12',
          city: 'Volos',
          state: 'Magnesia',
          zipCode: '38221',
          countryCode: EnumCountryCode.GR,
          latitude: 39.37,
          longitude: 22.944,
          formattedAddress: 'Iasonos 12, Volos',
        },
      }

      await service.updateRestaurant('partner-100', updateInputOnlyCoordChange, 'admin-1')

      expect(mockLocationDomainService.create).not.toHaveBeenCalled()
      expect(mockLocationDomainService.update).not.toHaveBeenCalled()
      expect(mockPartnerDomainService.update).toHaveBeenCalledWith(
        'partner-100',
        {},
        expect.objectContaining({
          latitude: 39.37,
          longitude: 22.944,
        })
      )
    })

    test('6g. creates a new location when partner pickupLocationId points to a missing location row (Row 150)', async () => {
      mockPartnerDomainService.getByIdOrThrow.mockResolvedValue(mockPartnerEntity)
      mockLocationDomainService.getById.mockResolvedValue(null)
      mockPartnerDomainService.update.mockResolvedValue(mockPartnerEntity)

      const updateInput = {
        pickupAddress: {
          street: 'Iasonos',
          houseNumber: '12',
          city: 'Volos',
          state: 'Magnesia',
          zipCode: '38221',
          countryCode: EnumCountryCode.GR,
          latitude: 39.362,
          longitude: 22.944,
          formattedAddress: 'Iasonos 12, Volos',
        },
      }

      await service.updateRestaurant('partner-100', updateInput, 'admin-1')

      expect(mockLocationDomainService.create).not.toHaveBeenCalled()
      expect(mockLocationDomainService.update).not.toHaveBeenCalled()
      expect(mockPartnerDomainService.update).toHaveBeenCalledWith(
        'partner-100',
        {},
        expect.objectContaining({
          street: 'Iasonos',
          houseNumber: '12',
          city: 'Volos',
        })
      )
    })

    test('6h. matches null and undefined fields without creating an unnecessary location row (Row 150)', async () => {
      const locationWithNulls = new LocationEntity({
        ...mockCurrentLocation,
        houseNumber: null,
        state: null,
        zipCode: null,
        formattedAddress: 'Iasonos, Volos',
        area: null,
      })
      mockPartnerDomainService.getByIdOrThrow.mockResolvedValue(mockPartnerEntity)
      mockLocationDomainService.getById.mockResolvedValue(locationWithNulls)

      // Input leaves out houseNumber, state, zipCode (undefined in JS)
      const updateInputUndefinedFields = {
        pickupAddress: {
          street: 'Iasonos',
          city: 'Volos',
          countryCode: EnumCountryCode.GR,
          latitude: 39.362,
          longitude: 22.944,
          formattedAddress: 'Iasonos, Volos',
        },
      }

      await service.updateRestaurant('partner-100', updateInputUndefinedFields, 'admin-1')

      // null and undefined match via (saved ?? null) === (sent ?? null), no new row created
      expect(mockLocationDomainService.create).not.toHaveBeenCalled()
      expect(mockLocationDomainService.update).not.toHaveBeenCalled()
      expect(mockPartnerDomainService.update).not.toHaveBeenCalled()
    })

    test('6i. keeps existing location row when coordinates differ only by float rounding in the last digits (Row 150)', async () => {
      // Live check on dev: database returned 39.36020438104467 and input sent 39.360204381044674 (< 1e-9 degrees)
      const locationWithFloatPrecision = new LocationEntity({
        ...mockCurrentLocation,
        latitude: 39.36020438104467,
        longitude: 22.94400000000001,
      })
      mockPartnerDomainService.getByIdOrThrow.mockResolvedValue(mockPartnerEntity)
      mockLocationDomainService.getById.mockResolvedValue(locationWithFloatPrecision)

      const updateInputRoundedCoords = {
        pickupAddress: {
          street: 'Iasonos',
          houseNumber: '12',
          city: 'Volos',
          state: 'Magnesia',
          zipCode: '38221',
          countryCode: EnumCountryCode.GR,
          latitude: 39.360204381044674, // differs by ~4e-15 degrees
          longitude: 22.94400000000003, // differs by ~2e-14 degrees
          formattedAddress: 'Iasonos 12, Volos',
        },
      }

      const { partner: result } = await service.updateRestaurant('partner-100', updateInputRoundedCoords, 'admin-1')

      // Unchanged pickup point within rounding tolerance keeps the row: no create, no update in place, no partner update
      expect(mockLocationDomainService.create).not.toHaveBeenCalled()
      expect(mockLocationDomainService.update).not.toHaveBeenCalled()
      expect(mockPartnerDomainService.update).not.toHaveBeenCalled()
      expect(result).toBe(mockPartnerEntity)
    })

    test('6j. creates a new location when point moved by more than SAME_POINT_DEGREES (Row 150)', async () => {
      mockPartnerDomainService.getByIdOrThrow.mockResolvedValue(mockPartnerEntity)
      mockLocationDomainService.getById.mockResolvedValue(mockCurrentLocation)
      mockLocationDomainService.create.mockResolvedValue(mockCreatedLocation)
      mockPartnerDomainService.update.mockResolvedValue(mockPartnerEntity)

      // Moved by 0.0001 degrees (~11 meters), well beyond SAME_POINT_DEGREES (1e-9 degrees)
      const updateInputMovedPoint = {
        pickupAddress: {
          street: 'Iasonos',
          houseNumber: '12',
          city: 'Volos',
          state: 'Magnesia',
          zipCode: '38221',
          countryCode: EnumCountryCode.GR,
          latitude: 39.3621, // moved by 0.0001 degrees
          longitude: 22.944,
          formattedAddress: 'Iasonos 12, Volos',
        },
      }

      await service.updateRestaurant('partner-100', updateInputMovedPoint, 'admin-1')

      // New point passes a new pickup payload into the transaction; old location is never updated
      expect(mockLocationDomainService.create).not.toHaveBeenCalled()
      expect(mockLocationDomainService.update).not.toHaveBeenCalled()
      expect(mockPartnerDomainService.update).toHaveBeenCalledWith(
        'partner-100',
        {},
        expect.objectContaining({
          latitude: 39.3621,
          longitude: 22.944,
        })
      )
    })

    test('6k. creates a new location when latitude or longitude is missing (Row 150)', async () => {
      mockPartnerDomainService.getByIdOrThrow.mockResolvedValue(mockPartnerEntity)
      mockLocationDomainService.getById.mockResolvedValue(mockCurrentLocation)
      mockPartnerDomainService.update.mockResolvedValue(mockPartnerEntity)

      // Missing latitude (undefined)
      const updateInputMissingLat = {
        pickupAddress: {
          street: 'Iasonos',
          houseNumber: '12',
          city: 'Volos',
          state: 'Magnesia',
          zipCode: '38221',
          countryCode: EnumCountryCode.GR,
          longitude: 22.944,
          formattedAddress: 'Iasonos 12, Volos',
        } as unknown as PickupAddressAdminInput,
      }

      await service.updateRestaurant('partner-100', updateInputMissingLat, 'admin-1')

      // A missing coordinate is never 'the same', so a new pickup payload is sent to the transaction
      expect(mockLocationDomainService.create).not.toHaveBeenCalled()
      expect(mockLocationDomainService.update).not.toHaveBeenCalled()
      expect(mockPartnerDomainService.update).toHaveBeenCalledWith(
        'partner-100',
        {},
        expect.objectContaining({
          longitude: 22.944,
        })
      )
    })

    test('6l. creates a new location when longitude is missing (Row 150)', async () => {
      mockPartnerDomainService.getByIdOrThrow.mockResolvedValue(mockPartnerEntity)
      mockLocationDomainService.getById.mockResolvedValue(mockCurrentLocation)
      mockPartnerDomainService.update.mockResolvedValue(mockPartnerEntity)

      // Missing longitude (undefined)
      const updateInputMissingLng = {
        pickupAddress: {
          street: 'Iasonos',
          houseNumber: '12',
          city: 'Volos',
          state: 'Magnesia',
          zipCode: '38221',
          countryCode: EnumCountryCode.GR,
          latitude: 39.362,
          formattedAddress: 'Iasonos 12, Volos',
        } as unknown as PickupAddressAdminInput,
      }

      await service.updateRestaurant('partner-100', updateInputMissingLng, 'admin-1')

      // A missing coordinate is never 'the same', so a new pickup payload is sent to the transaction
      expect(mockLocationDomainService.create).not.toHaveBeenCalled()
      expect(mockLocationDomainService.update).not.toHaveBeenCalled()
      expect(mockPartnerDomainService.update).toHaveBeenCalledWith(
        'partner-100',
        {},
        expect.objectContaining({
          latitude: 39.362,
        })
      )
    })

    test('6m. creates a new location when coordinates move just over SAME_POINT_DEGREES threshold (Row 150)', async () => {
      mockPartnerDomainService.getByIdOrThrow.mockResolvedValue(mockPartnerEntity)
      mockLocationDomainService.getById.mockResolvedValue(mockCurrentLocation)
      mockPartnerDomainService.update.mockResolvedValue(mockPartnerEntity)

      // Moved by 2e-9 degrees, which exceeds SAME_POINT_DEGREES (1e-9 degrees)
      const updateInputSlightlyOverThreshold = {
        pickupAddress: {
          street: 'Iasonos',
          houseNumber: '12',
          city: 'Volos',
          state: 'Magnesia',
          zipCode: '38221',
          countryCode: EnumCountryCode.GR,
          latitude: 39.362 + 2e-9,
          longitude: 22.944,
          formattedAddress: 'Iasonos 12, Volos',
        },
      }

      await service.updateRestaurant('partner-100', updateInputSlightlyOverThreshold, 'admin-1')

      expect(mockLocationDomainService.create).not.toHaveBeenCalled()
      expect(mockLocationDomainService.update).not.toHaveBeenCalled()
      expect(mockPartnerDomainService.update).toHaveBeenCalledWith(
        'partner-100',
        {},
        expect.objectContaining({
          latitude: 39.362 + 2e-9,
          longitude: 22.944,
        })
      )
    })

    test('6d. updates only scalar fields when no pickupAddress is provided and skips location service', async () => {
      mockPartnerDomainService.getByIdOrThrow.mockResolvedValue(mockPartnerEntity)
      mockPartnerDomainService.update.mockResolvedValue(mockPartnerEntity)

      const updateInput = {
        name: 'New Restaurant Name',
      }

      await service.updateRestaurant('partner-100', updateInput, 'admin-1')

      expect(mockLocationDomainService.create).not.toHaveBeenCalled()
      expect(mockLocationDomainService.update).not.toHaveBeenCalled()
      expect(mockPartnerDomainService.update).toHaveBeenCalledWith(
        'partner-100',
        { name: 'New Restaurant Name' },
        null
      )
    })

    test('6e. propagates nullable fields (e.g. phoneNumber: null) to partnerDomainService.update', async () => {
      mockPartnerDomainService.getByIdOrThrow.mockResolvedValue(mockPartnerEntity)
      mockPartnerDomainService.update.mockResolvedValue(mockPartnerEntity)

      const updateInput = {
        phoneNumber: null,
      }

      await service.updateRestaurant('partner-100', updateInput, 'admin-1')

      expect(mockPartnerDomainService.update).toHaveBeenCalledWith(
        'partner-100',
        { phoneNumber: null },
        null
      )
    })
  })

  // Spec 0023, AC-9: the usual prep time a representative sets.
  describe('usualPrepMinutes (spec 0023, AC-9)', () => {
    const createInput = { name: 'Taverna Volos', email: 'taverna@volos.gr', password: 'securepassword123' }

    test('create passes the usual prep time it was given', async () => {
      mockUserDomainService.findUserWithEmail.mockResolvedValue(undefined)
      mockPartnerDomainService.createWithLogin.mockResolvedValue(mockPartnerEntity)

      await service.createRestaurant({ ...createInput, usualPrepMinutes: 20 })

      expect(mockPartnerDomainService.createWithLogin).toHaveBeenCalledWith(
        expect.objectContaining({ usualPrepMinutes: 20 })
      )
    })

    test('create passes 0 as 0 (Now is a real usual time)', async () => {
      mockUserDomainService.findUserWithEmail.mockResolvedValue(undefined)
      mockPartnerDomainService.createWithLogin.mockResolvedValue(mockPartnerEntity)

      await service.createRestaurant({ ...createInput, usualPrepMinutes: 0 })

      expect(mockPartnerDomainService.createWithLogin.mock.calls[0]?.[0].usualPrepMinutes).toBe(0)
    })

    test('create without it passes no value, so the column default applies', async () => {
      mockUserDomainService.findUserWithEmail.mockResolvedValue(undefined)
      mockPartnerDomainService.createWithLogin.mockResolvedValue(mockPartnerEntity)

      await service.createRestaurant(createInput)

      expect(mockPartnerDomainService.createWithLogin.mock.calls[0]?.[0].usualPrepMinutes).toBeUndefined()
    })

    test('update writes the usual prep time it was given, 0 included', async () => {
      mockPartnerDomainService.getByIdOrThrow.mockResolvedValue(mockPartnerEntity)
      mockPartnerDomainService.update.mockResolvedValue(mockPartnerEntity)

      await service.updateRestaurant('partner-100', { usualPrepMinutes: 0 }, 'admin-1')

      expect(mockPartnerDomainService.update).toHaveBeenCalledWith('partner-100', { usualPrepMinutes: 0 }, null)
    })

    test('update without it leaves it alone', async () => {
      mockPartnerDomainService.getByIdOrThrow.mockResolvedValue(mockPartnerEntity)
      mockPartnerDomainService.update.mockResolvedValue(mockPartnerEntity)

      await service.updateRestaurant('partner-100', { name: 'Renamed' }, 'admin-1')

      expect(mockPartnerDomainService.update).toHaveBeenCalledWith('partner-100', { name: 'Renamed' }, null)
      expect(mockPartnerDomainService.update.mock.calls[0]?.[1]).not.toHaveProperty('usualPrepMinutes')
    })

    test('create with usualPrepMinutes null passes undefined to the repository (column default applies) and does not throw', async () => {
      mockUserDomainService.findUserWithEmail.mockResolvedValue(undefined)
      mockPartnerDomainService.createWithLogin.mockResolvedValue(mockPartnerEntity)

      await expect(service.createRestaurant({ ...createInput, usualPrepMinutes: null as any })).resolves.toBe(
        mockPartnerEntity
      )

      expect(mockPartnerDomainService.createWithLogin).toHaveBeenCalledTimes(1)
      expect(mockPartnerDomainService.createWithLogin.mock.calls[0]?.[0].usualPrepMinutes).toBeUndefined()
    })

    test('update with usualPrepMinutes null leaves usualPrepMinutes out of the update data', async () => {
      mockPartnerDomainService.getByIdOrThrow.mockResolvedValue(mockPartnerEntity)
      mockPartnerDomainService.update.mockResolvedValue(mockPartnerEntity)

      await service.updateRestaurant('partner-100', { name: 'Renamed', usualPrepMinutes: null as any }, 'admin-1')

      expect(mockPartnerDomainService.update).toHaveBeenCalledWith('partner-100', { name: 'Renamed' }, null)
      expect(mockPartnerDomainService.update.mock.calls[0]?.[1]).not.toHaveProperty('usualPrepMinutes')
    })

    test('update with only usualPrepMinutes null leaves update data empty and skips update call', async () => {
      mockPartnerDomainService.getByIdOrThrow.mockResolvedValue(mockPartnerEntity)

      const { partner: result } = await service.updateRestaurant('partner-100', { usualPrepMinutes: null as any }, 'admin-1')

      expect(mockPartnerDomainService.update).not.toHaveBeenCalled()
      expect(result).toBe(mockPartnerEntity)
    })
  })

  describe('rotatePassword (Spec 0037, AC-1, AC-11, AC-12)', () => {
    const mockUser = new UserEntity({
      id: 'user-200',
      email: 'taverna@volos.gr',
      password: 'old-hashed-password',
      role: [EnumUserRole.PARTNER],
      username: null,
      apiKeyHash: 'existing-hash',
      apiKeyCreatedAt: new Date('2026-07-01T10:00:00Z'),
      apiKeyRemovedByResetAt: null,
      credentialsChangedAt: null,
      language: 'el',
      createdAt: new Date('2026-07-01T10:00:00Z'),
      updatedAt: new Date('2026-07-01T10:00:00Z'),
    })

    test('replaces key when restaurant had one: returns new plain key, calls setPasswordAndReplaceApiKey, and logs replacement (AC-1, AC-12)', async () => {
      mockPartnerDomainService.getByIdOrThrow.mockResolvedValue(mockPartnerEntity)
      mockUserDomainService.findById.mockResolvedValue(mockUser)
      mockUserDomainService.setPasswordAndReplaceApiKey.mockResolvedValue({ apiKeyReplaced: true })

      const before = new Date()
      const returnedKey = await service.rotatePassword('partner-100', 'newSuperSecret888', 'admin-user-77')
      const after = new Date()

      expect(mockUserDomainService.findById).toHaveBeenCalledWith('user-200')
      expect(mockPasswordService.hash).toHaveBeenCalledWith('newSuperSecret888')
      expect(mockUserDomainService.setPasswordAndReplaceApiKey).toHaveBeenCalledWith(
        { partnerId: 'partner-100', userId: 'user-200', hadEmail: true },
        'hashed!password123',
        expect.any(Date),
        hashApiKey(returnedKey!)
      )

      const setCall = mockUserDomainService.setPasswordAndReplaceApiKey.mock.calls[0]
      const passedHash = setCall?.[3]
      expect(passedHash).toBe(hashApiKey(returnedKey!))
      expect(passedHash).not.toBe(returnedKey)
      const credentialsChangedAt = setCall?.[2] as Date
      expect(credentialsChangedAt.getTime()).toBeGreaterThanOrEqual(before.getTime())
      expect(credentialsChangedAt.getTime()).toBeLessThanOrEqual(after.getTime())

      // Returns the newly generated plain key (which starts with ock_)
      expect(typeof returnedKey).toBe('string')
      expect(returnedKey).toMatch(/^ock_[A-Za-z0-9_-]{43}$/)

      // AC-12: "Admin <id> set a new password for partner <id> and replaced its API key"
      expect(loggerLogSpy).toHaveBeenCalledWith(
        'Admin admin-user-77 set a new password for partner partner-100 and replaced its API key'
      )
      const loggedText = loggerLogSpy.mock.calls.map((c) => c.join(' ')).join(' ')
      expect(loggedText).not.toContain('newSuperSecret888')
      expect(loggedText).not.toContain('hashed!password123')
      expect(loggedText).not.toContain(returnedKey!)
    })

    test('when restaurant had no key: returns null and logs password change only (AC-1, AC-12)', async () => {
      mockPartnerDomainService.getByIdOrThrow.mockResolvedValue(mockPartnerEntity)
      mockUserDomainService.findById.mockResolvedValue(mockUser)
      mockUserDomainService.setPasswordAndReplaceApiKey.mockResolvedValue({ apiKeyReplaced: false })

      const returnedKey = await service.rotatePassword('partner-100', 'newSuperSecret888', 'admin-user-77')

      expect(returnedKey).toBeNull()
      // AC-12: without key replaced suffix
      expect(loggerLogSpy).toHaveBeenCalledWith('Admin admin-user-77 set a new password for partner partner-100')
    })

    test('throws ForbiddenException "This login also belongs to an admin." when login user has ADMIN role (AC-11)', async () => {
      mockPartnerDomainService.getByIdOrThrow.mockResolvedValue(mockPartnerEntity)
      const adminPartnerUser = new UserEntity({
        id: 'user-200',
        email: 'taverna-admin@volos.gr',
        password: 'admin-hashed-pw',
        role: [EnumUserRole.PARTNER, EnumUserRole.ADMIN],
        username: null,
        apiKeyHash: 'hash-abc',
        apiKeyCreatedAt: new Date('2026-07-01T10:00:00Z'),
        apiKeyRemovedByResetAt: null,
        credentialsChangedAt: null,
        language: 'el',
        createdAt: new Date('2026-07-01T10:00:00Z'),
        updatedAt: new Date('2026-07-01T10:00:00Z'),
      })
      mockUserDomainService.findById.mockResolvedValue(adminPartnerUser)

      const call = service.rotatePassword('partner-100', 'newSuperSecret888', 'admin-user-77')

      await expect(call).rejects.toThrow(errors.ForbiddenException)
      await expect(call).rejects.toThrow('This login also belongs to an admin.')

      // Nothing updated, hashed, or logged
      expect(mockPasswordService.hash).not.toHaveBeenCalled()
      expect(mockUserDomainService.setPasswordAndReplaceApiKey).not.toHaveBeenCalled()
      expect(loggerLogSpy).not.toHaveBeenCalled()
    })

    test('throws NotFoundException when partner has no userId (AC-11)', async () => {
      const partnerWithoutUser = new PartnerEntity({
        ...mockPartnerEntity,
        userId: null,
      })
      mockPartnerDomainService.getByIdOrThrow.mockResolvedValue(partnerWithoutUser)

      await expect(service.rotatePassword('partner-100', 'anotherPassword', 'admin-user-77')).rejects.toThrow(
        errors.NotFoundException
      )
      await expect(service.rotatePassword('partner-100', 'anotherPassword', 'admin-user-77')).rejects.toThrow(
        'This partner has no login user'
      )
      expect(mockUserDomainService.findById).not.toHaveBeenCalled()
      expect(mockUserDomainService.setPasswordAndReplaceApiKey).not.toHaveBeenCalled()
      expect(loggerLogSpy).not.toHaveBeenCalled()
    })
  })

  describe('createApiKey (Spec 0037, AC-3, AC-11, AC-12)', () => {
    const mockUser = new UserEntity({
      id: 'user-200',
      email: 'taverna@volos.gr',
      password: 'hashed-password',
      role: [EnumUserRole.PARTNER],
      username: null,
      apiKeyHash: null,
      apiKeyCreatedAt: null,
      apiKeyRemovedByResetAt: null,
      credentialsChangedAt: null,
      language: 'el',
      createdAt: new Date('2026-07-01T10:00:00Z'),
      updatedAt: new Date('2026-07-01T10:00:00Z'),
    })

    test('creates new key when restaurant had no key before: logs made sentence and returns plain key once (AC-3, AC-12)', async () => {
      mockPartnerDomainService.getByIdOrThrow.mockResolvedValue(mockPartnerEntity)
      mockUserDomainService.findById.mockResolvedValue(mockUser)
      mockUserDomainService.replaceApiKeyHash.mockResolvedValue({ replaced: false })

      const before = new Date()
      const result = await service.createApiKey('partner-100', 'admin-user-77')
      const after = new Date()

      expect(mockUserDomainService.replaceApiKeyHash).toHaveBeenCalledWith(
        { partnerId: 'partner-100', userId: 'user-200', hadEmail: true },
        hashApiKey(result.apiKey),
        expect.any(Date)
      )
      const replaceCall = mockUserDomainService.replaceApiKeyHash.mock.calls[0]
      const passedHash = replaceCall?.[1]
      expect(passedHash).toBe(hashApiKey(result.apiKey))
      expect(passedHash).not.toBe(result.apiKey)
      expect(result.apiKey).toMatch(/^ock_[A-Za-z0-9_-]{43}$/)
      expect(result.apiKeyCreatedAt.getTime()).toBeGreaterThanOrEqual(before.getTime())
      expect(result.apiKeyCreatedAt.getTime()).toBeLessThanOrEqual(after.getTime())

      // AC-12: "Admin <id> made a new API key for partner <id>" (no key before)
      expect(loggerLogSpy).toHaveBeenCalledWith('Admin admin-user-77 made a new API key for partner partner-100')
      const loggedText = loggerLogSpy.mock.calls.map((c) => c.join(' ')).join(' ')
      expect(loggedText).not.toContain(result.apiKey)
    })

    test('replaces key when restaurant had a key before: logs replaced sentence (AC-3, AC-12)', async () => {
      mockPartnerDomainService.getByIdOrThrow.mockResolvedValue(mockPartnerEntity)
      mockUserDomainService.findById.mockResolvedValue(mockUser)
      mockUserDomainService.replaceApiKeyHash.mockResolvedValue({ replaced: true })

      const result = await service.createApiKey('partner-100', 'admin-user-77')

      expect(mockUserDomainService.replaceApiKeyHash).toHaveBeenCalledWith(
        { partnerId: 'partner-100', userId: 'user-200', hadEmail: true },
        hashApiKey(result.apiKey),
        expect.any(Date)
      )
      const replaceCall = mockUserDomainService.replaceApiKeyHash.mock.calls[0]
      const passedHash = replaceCall?.[1]
      expect(passedHash).toBe(hashApiKey(result.apiKey))
      expect(passedHash).not.toBe(result.apiKey)

      expect(result.apiKey).toMatch(/^ock_[A-Za-z0-9_-]{43}$/)
      // AC-12: "Admin <id> replaced the API key of partner <id>" (a key before)
      expect(loggerLogSpy).toHaveBeenCalledWith('Admin admin-user-77 replaced the API key of partner partner-100')
    })

    test('throws 403 ForbiddenException when login user has ADMIN role (AC-11)', async () => {
      mockPartnerDomainService.getByIdOrThrow.mockResolvedValue(mockPartnerEntity)
      const adminPartnerUser = new UserEntity({
        id: 'user-200',
        email: 'taverna-admin@volos.gr',
        password: 'admin-hashed-pw',
        role: [EnumUserRole.PARTNER, EnumUserRole.ADMIN],
        username: null,
        apiKeyHash: null,
        apiKeyCreatedAt: null,
        apiKeyRemovedByResetAt: null,
        credentialsChangedAt: null,
        language: 'el',
        createdAt: new Date('2026-07-01T10:00:00Z'),
        updatedAt: new Date('2026-07-01T10:00:00Z'),
      })
      mockUserDomainService.findById.mockResolvedValue(adminPartnerUser)

      const call = service.createApiKey('partner-100', 'admin-user-77')

      await expect(call).rejects.toThrow(errors.ForbiddenException)
      await expect(call).rejects.toThrow('This login also belongs to an admin.')
      expect(mockUserDomainService.replaceApiKeyHash).not.toHaveBeenCalled()
      expect(loggerLogSpy).not.toHaveBeenCalled()
    })

    test('throws 404 NotFoundException when partner has no userId (AC-11)', async () => {
      const partnerWithoutUser = new PartnerEntity({
        ...mockPartnerEntity,
        userId: null,
      })
      mockPartnerDomainService.getByIdOrThrow.mockResolvedValue(partnerWithoutUser)

      await expect(service.createApiKey('partner-100', 'admin-user-77')).rejects.toThrow(errors.NotFoundException)
      expect(mockUserDomainService.replaceApiKeyHash).not.toHaveBeenCalled()
    })
  })

  describe('removeApiKey (Spec 0037, AC-4, AC-11, AC-12)', () => {
    test('removes key and logs removal sentence when there was a key (AC-4, AC-12)', async () => {
      mockPartnerDomainService.getByIdOrThrow.mockResolvedValue(mockPartnerEntity)
      mockUserDomainService.removeApiKey.mockResolvedValue({ removed: true })

      await service.removeApiKey('partner-100', 'admin-user-77')

      expect(mockUserDomainService.removeApiKey).toHaveBeenCalledWith('user-200')
      // AC-12: "Admin <id> removed the API key of partner <id>" (only when there was one)
      expect(loggerLogSpy).toHaveBeenCalledWith('Admin admin-user-77 removed the API key of partner partner-100')
    })

    test('logs nothing when there was no key to remove (AC-12)', async () => {
      mockPartnerDomainService.getByIdOrThrow.mockResolvedValue(mockPartnerEntity)
      mockUserDomainService.removeApiKey.mockResolvedValue({ removed: false })

      await service.removeApiKey('partner-100', 'admin-user-77')

      expect(mockUserDomainService.removeApiKey).toHaveBeenCalledWith('user-200')
      // AC-12: a removal with no key logs nothing
      expect(loggerLogSpy).not.toHaveBeenCalled()
    })

    test('allows removing key even when partner user has ADMIN role (AC-11)', async () => {
      // Removing a key signs nobody out and must always be allowed, even for a login that also has ADMIN role
      const adminPartnerUser = new UserEntity({
        id: 'user-200',
        email: 'taverna-admin@volos.gr',
        password: 'hash',
        role: [EnumUserRole.PARTNER, EnumUserRole.ADMIN],
        username: null,
        apiKeyHash: 'hash-abc',
        apiKeyCreatedAt: new Date('2026-07-01T10:00:00Z'),
        apiKeyRemovedByResetAt: null,
        credentialsChangedAt: null,
        language: 'el',
        createdAt: new Date('2026-07-01T10:00:00Z'),
        updatedAt: new Date('2026-07-01T10:00:00Z'),
      })
      mockPartnerDomainService.getByIdOrThrow.mockResolvedValue(mockPartnerEntity)
      mockUserDomainService.findById.mockResolvedValue(adminPartnerUser)
      mockUserDomainService.removeApiKey.mockResolvedValue({ removed: true })

      await service.removeApiKey('partner-100', 'admin-user-77')

      expect(mockUserDomainService.removeApiKey).toHaveBeenCalledWith('user-200')
      expect(loggerLogSpy).toHaveBeenCalledWith('Admin admin-user-77 removed the API key of partner partner-100')
    })

    test('throws 404 NotFoundException when partner has no userId (AC-11)', async () => {
      const partnerWithoutUser = new PartnerEntity({
        ...mockPartnerEntity,
        userId: null,
      })
      mockPartnerDomainService.getByIdOrThrow.mockResolvedValue(partnerWithoutUser)

      await expect(service.removeApiKey('partner-100', 'admin-user-77')).rejects.toThrow(errors.NotFoundException)
      expect(mockUserDomainService.removeApiKey).not.toHaveBeenCalled()
    })
  })

  // Row 291 review fixes (spec 0079): the webhook address is checked before any pickup Location is made, its log lines are
  // written only after the restaurant's row is saved, and the pickup rule of row 150 lives in pickupLocationIdAfterEdit.
  describe('updateRestaurant after the row 291 review', () => {
    const changedPickup = {
      street: 'Ermou',
      houseNumber: '5',
      city: 'Volos',
      countryCode: EnumCountryCode.GR,
      latitude: 39.363,
      longitude: 22.945,
    }
    const samePickup = {
      street: 'Iasonos',
      houseNumber: '12',
      city: 'Volos',
      state: 'Magnesia',
      zipCode: '38221',
      countryCode: EnumCountryCode.GR,
      latitude: 39.362,
      longitude: 22.944,
      formattedAddress: 'Iasonos 12, Volos',
    }
    let logged: string[]

    // The same service, with a usable key, so a first address also makes a secret (and its log line).
    const signingService = () =>
      new PartnerAdminRestApiService(
        mockPartnerDomainService,
        mockLocationDomainService,
        mockUserDomainService,
        mockPasswordService,
        new PartnerWebhookAdminService({} as any, {} as any, secretService(makeKey()), {} as any)
      )

    beforeEach(() => {
      logged = []
      for (const level of ['log', 'warn', 'error'] as const) {
        jest.spyOn(Logger.prototype, level).mockImplementation(((line: unknown) => void logged.push(String(line))) as never)
      }
      mockPartnerDomainService.getByIdOrThrow.mockResolvedValue(mockPartnerEntity)
      mockLocationDomainService.getById.mockResolvedValue(mockCurrentLocation)
      mockLocationDomainService.create.mockResolvedValue(mockCreatedLocation)
    })

    test('a changed pickup address with a refused webhook address: 422, no Location made, the restaurant not updated', async () => {
      const refusal = service.updateRestaurant(
        'partner-100',
        { pickupAddress: changedPickup, webhookUrl: 'https://user:pass@own.example/hook' },
        'admin-1'
      )

      await expect(refusal).rejects.toBeInstanceOf(UnprocessableEntityException)
      await expect(refusal).rejects.toMatchObject({ status: 422 })
      expect(mockLocationDomainService.create).not.toHaveBeenCalled()
      expect(mockPartnerDomainService.update).not.toHaveBeenCalled()
    })

    test('a save that throws leaves no line saying the address was set or a secret made', async () => {
      mockPartnerDomainService.update.mockRejectedValue(new Error('database away'))

      await expect(
        signingService().updateRestaurant('partner-100', { webhookUrl: 'https://own.example/hook?token=T0KEN' }, 'admin-1')
      ).rejects.toThrow('database away')

      expect(mockPartnerDomainService.update).toHaveBeenCalledTimes(1)
      expect(logged.join('\n')).not.toMatch(/webhook address|webhook secret/)
    })

    test('a save that succeeds logs both lines, by ids only', async () => {
      mockPartnerDomainService.update.mockResolvedValue(mockPartnerEntity)

      const { newWebhookSecret } = await signingService().updateRestaurant(
        'partner-100',
        { webhookUrl: 'https://own.example/hook?token=T0KEN' },
        'admin-1'
      )

      expect(newWebhookSecret).toMatch(/^whsec_/)
      const all = logged.join('\n')
      expect(all).toContain('Admin admin-1 set a new webhook address for partner partner-100')
      expect(all).toContain('Admin admin-1 made a webhook secret for partner partner-100')
      for (const never of ['T0KEN', 'own.example', newWebhookSecret!]) expect(all).not.toContain(never)
    })

    describe('newPickupOf (row 150, moved into the write transaction by row 302)', () => {
      const newPickupOf = (partner: PartnerEntity, pickupAddress: PickupAddressAdminInput | undefined) =>
        (service as any).newPickupOf(partner, pickupAddress)

      test('an unchanged address answers null and makes no Location', async () => {
        await expect(newPickupOf(mockPartnerEntity, samePickup as PickupAddressAdminInput)).resolves.toBeNull()
        expect(mockLocationDomainService.create).not.toHaveBeenCalled()
      })

      test('a changed address answers the Location payload without creating a row outside the transaction', async () => {
        await expect(newPickupOf(mockPartnerEntity, changedPickup as PickupAddressAdminInput)).resolves.toEqual(
          expect.objectContaining({
            street: 'Ermou',
            houseNumber: '5',
            city: 'Volos',
            countryCode: EnumCountryCode.GR,
            latitude: 39.363,
            longitude: 22.945,
          })
        )
        expect(mockLocationDomainService.create).not.toHaveBeenCalled()
      })

      test('no current Location (none set, or its row is gone) answers the Location payload', async () => {
        const without = new PartnerEntity({ ...mockPartnerEntity, pickupLocationId: null, pickupLocation: null })
        await expect(newPickupOf(without, samePickup as PickupAddressAdminInput)).resolves.toEqual(
          expect.objectContaining({ street: 'Iasonos', city: 'Volos' })
        )
        mockLocationDomainService.getById.mockResolvedValue(null)
        await expect(newPickupOf(mockPartnerEntity, samePickup as PickupAddressAdminInput)).resolves.toEqual(
          expect.objectContaining({ street: 'Iasonos', city: 'Volos' })
        )
        expect(mockLocationDomainService.create).not.toHaveBeenCalled()
      })

      test('no pickupAddress answers null and reads nothing', async () => {
        await expect(newPickupOf(mockPartnerEntity, undefined)).resolves.toBeNull()
        expect(mockLocationDomainService.getById).not.toHaveBeenCalled()
        expect(mockLocationDomainService.create).not.toHaveBeenCalled()
      })
    })
  })

  // Row 296 (c), spec 0078 (AC-19): a restaurant whose name was erased for good cannot be edited, given an API key,
  // or given a new password: 409 with code RESTAURANT_ERASED and its sentence, and nothing is written.
  describe('fully erased restaurant refusals (spec 0078 AC-19, row 296)', () => {
    const erasedPartner = new PartnerEntity({
      ...mockPartnerEntity,
      name: 'Πρώην κατάστημα',
      disabledAt: new Date('2021-06-01T10:00:00Z'),
      personalErasedAt: new Date('2026-06-02T02:40:00Z'),
    })

    const expectErasedConflict = async (call: Promise<unknown>) => {
      let caught: unknown
      try {
        await call
      } catch (err) {
        caught = err
      }
      expect(caught).toBeInstanceOf(ConflictException)
      expect((caught as ConflictException).message).toBe(RESTAURANT_ERASED_SENTENCE)
      expect(codeForSentence((caught as ConflictException).message)).toBe('RESTAURANT_ERASED')
    }

    test('updateRestaurant refuses a fully erased restaurant with 409 RESTAURANT_ERASED and writes nothing', async () => {
      mockPartnerDomainService.getByIdOrThrow.mockResolvedValue(erasedPartner)

      await expectErasedConflict(
        service.updateRestaurant('partner-100', {
          name: 'Back From The Dead',
          pickupAddress: {
            street: 'Ermou',
            city: 'Volos',
            countryCode: EnumCountryCode.GR,
            latitude: 39.363,
            longitude: 22.945,
          },
        }, 'admin-1')
      )

      expect(mockLocationDomainService.create).not.toHaveBeenCalled()
      expect(mockLocationDomainService.update).not.toHaveBeenCalled()
      expect(mockPartnerDomainService.update).not.toHaveBeenCalled()
    })

    test('createApiKey refuses a fully erased restaurant with 409 RESTAURANT_ERASED and writes nothing', async () => {
      mockPartnerDomainService.getByIdOrThrow.mockResolvedValue(erasedPartner)

      await expectErasedConflict(service.createApiKey('partner-100', 'admin-user-77'))

      expect(mockUserDomainService.findById).not.toHaveBeenCalled()
      expect(mockUserDomainService.replaceApiKeyHash).not.toHaveBeenCalled()
      expect(loggerLogSpy).not.toHaveBeenCalled()
    })

    test('rotatePassword refuses a fully erased restaurant with 409 RESTAURANT_ERASED and writes nothing', async () => {
      mockPartnerDomainService.getByIdOrThrow.mockResolvedValue(erasedPartner)

      await expectErasedConflict(service.rotatePassword('partner-100', 'newSecretPassword123', 'admin-user-77'))

      expect(mockUserDomainService.findById).not.toHaveBeenCalled()
      expect(mockPasswordService.hash).not.toHaveBeenCalled()
      expect(mockUserDomainService.setPasswordAndReplaceApiKey).not.toHaveBeenCalled()
      expect(loggerLogSpy).not.toHaveBeenCalled()
    })

    test('a disabled restaurant whose name is still there (personalErasedAt null) can still be edited', async () => {
      const disabledButNotErased = new PartnerEntity({
        ...mockPartnerEntity,
        disabledAt: new Date('2026-10-01T10:00:00Z'),
        personalErasedAt: null,
      })
      mockPartnerDomainService.getByIdOrThrow.mockResolvedValue(disabledButNotErased)
      mockPartnerDomainService.update.mockResolvedValue(disabledButNotErased)

      await service.updateRestaurant('partner-100', { name: 'Taverna Volos Renamed' }, 'admin-1')

      expect(mockPartnerDomainService.update).toHaveBeenCalledWith(
        'partner-100',
        { name: 'Taverna Volos Renamed' },
        null
      )
    })

    test('row 302: when an erase lands between read and write, propagates 409 RESTAURANT_ERASED with no Location created and no webhook log line', async () => {
      const logged: string[] = []
      for (const level of ['log', 'warn', 'error'] as const) {
        jest
          .spyOn(Logger.prototype, level)
          .mockImplementation(((line: unknown) => void logged.push(String(line))) as never)
      }
      const signingService = new PartnerAdminRestApiService(
        mockPartnerDomainService,
        mockLocationDomainService,
        mockUserDomainService,
        mockPasswordService,
        new PartnerWebhookAdminService({} as any, {} as any, secretService(makeKey()), {} as any)
      )
      mockPartnerDomainService.getByIdOrThrow.mockResolvedValue(mockPartnerEntity)
      mockLocationDomainService.getById.mockResolvedValue(mockCurrentLocation)
      // Simulate the repository's guarded write refusing because personalErasedAt was set meanwhile.
      mockPartnerDomainService.update.mockRejectedValue(new ConflictException(RESTAURANT_ERASED_SENTENCE))

      await expectErasedConflict(
        signingService.updateRestaurant(
          'partner-100',
          {
            name: 'Typed During Erase',
            webhookUrl: 'https://own.example/hook',
            pickupAddress: {
              street: 'Ermou',
              houseNumber: '5',
              city: 'Volos',
              countryCode: EnumCountryCode.GR,
              latitude: 39.363,
              longitude: 22.945,
            },
          },
          'admin-1'
        )
      )

      expect(mockLocationDomainService.create).not.toHaveBeenCalled()
      expect(mockLocationDomainService.update).not.toHaveBeenCalled()
      expect(logged).toEqual([])
    })
  })

  // Row 297: a restaurant with an erased login needs a free email; one that still has its login ignores any email sent.
  describe('newLoginEmail (spec 0078, AC-19, row 297)', () => {
    const partnerWithoutLoginEmail = new PartnerEntity({
      ...mockPartnerEntity,
      user: { email: null, apiKeyCreatedAt: null, apiKeyRemovedByResetAt: null },
    })

    test('returns null and never looks up the email when the restaurant still has its login', async () => {
      mockUserDomainService.findUserWithEmailIgnoringCase.mockResolvedValue({ id: 'other-user' } as UserEntity)

      const result = await service.newLoginEmail(mockPartnerEntity, 'taken@volos.gr')

      expect(result).toBeNull()
      expect(mockUserDomainService.findUserWithEmailIgnoringCase).not.toHaveBeenCalled()
    })

    test('trims, lowercases and checks a free email when the restaurant login has no email', async () => {
      mockUserDomainService.findUserWithEmailIgnoringCase.mockResolvedValue(undefined)

      const result = await service.newLoginEmail(partnerWithoutLoginEmail, '  Back.Again@Volos.GR ')

      expect(mockUserDomainService.findUserWithEmailIgnoringCase).toHaveBeenCalledWith('back.again@volos.gr')
      expect(result).toBe('back.again@volos.gr')
    })

    test('throws CourierEmailTakenException (409) when another login has the email in any spelling', async () => {
      mockUserDomainService.findUserWithEmailIgnoringCase.mockResolvedValue({ id: 'other-user' } as UserEntity)

      await expect(service.newLoginEmail(partnerWithoutLoginEmail, 'TAKEN@volos.gr')).rejects.toBeInstanceOf(
        errors.CourierEmailTakenException
      )
      expect(mockUserDomainService.findUserWithEmailIgnoringCase).toHaveBeenCalledWith('taken@volos.gr')
    })

    test.each([undefined, '', '   '])(
      'returns null without looking up when login has no email and %p is sent',
      async (email) => {
        const result = await service.newLoginEmail(partnerWithoutLoginEmail, email)

        expect(result).toBeNull()
        expect(mockUserDomainService.findUserWithEmailIgnoringCase).not.toHaveBeenCalled()
      }
    )
  })
})

import { HttpService } from '@nestjs/axios'
import { Logger } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { EnumDeliverableAction, EnumDeliveryStatus, EnumUndeliverableAction } from '@prisma/types'
import { GEOCODER_URL } from 'src/constants'
import { GeocoderService, REVERSE_TIMEOUT_MS } from 'src/services/geocoder/geocoder.service'
import { LocationRepository } from 'src/persistence/repositories/location.repository'
import { DeliveryPartnerRestApiService } from './delivery.partner.rest-api.service'
import { DeliveryQuotePartnerRestApiService } from 'src/rest-api/delivery-quote/partner/delivery-quote.partner.rest-api.service'

// Spec 0072 (AC-1, AC-2, AC-3): delivery creation looks up drop off area before the delivery exists;
// a 2 s timeout still creates the delivery; a restaurant's moved point makes a new row without copying
// `area` and looks it up once after the write has landed; quotes never look up.
describe('DeliveryPartnerRestApiService — drop off area lookup on create and moved point (Spec 0072 AC-1, AC-2, AC-3)', () => {
  const partnerId = 'partner-volos'
  const advanceTimersByTimeAsync = (ms: number) =>
    (jest as unknown as { advanceTimersByTimeAsync(ms: number): Promise<void> }).advanceTimersByTimeAsync(ms)

  let mockDeliveryQuoteDomainService: any
  let mockDeliveryDomainService: any
  let mockPartnerDomainService: any
  let mockLocationDomainService: any
  let mockCourierDomainService: any
  let mockQuoteToDeliveryConversionService: any
  let mockDispatchStopRepository: any
  let mockConfigDomainService: any
  let mockDeliveryEventService: any
  let mockGeocoderService: { nameDropoffArea: jest.Mock }

  function buildService(geocoder: GeocoderService = mockGeocoderService as unknown as GeocoderService) {
    return new DeliveryPartnerRestApiService(
      mockDeliveryQuoteDomainService,
      mockDeliveryDomainService,
      mockPartnerDomainService,
      mockLocationDomainService,
      mockCourierDomainService,
      mockQuoteToDeliveryConversionService,
      mockDispatchStopRepository,
      mockConfigDomainService,
      mockDeliveryEventService,
      {} as any,
      geocoder
    )
  }

  const createInput = () =>
    ({
      quoteId: 'quote-1',
      pickupName: 'Kitchen',
      pickupPhoneNumber: '+302421011111',
      pickupBusinessName: 'Volos Kitchen',
      pickupAddress: { street: 'Iasonos', city: 'Volos', countryCode: 'GR', zipCode: '38221' },
      pickupLatitude: 39.36,
      pickupLongitude: 22.94,
      dropoffName: 'Customer',
      dropoffPhoneNumber: '+306900000001',
      dropoffAddress: { street: 'Κουμουνδούρου 20', city: 'Δήμος Βόλου', countryCode: 'GR', zipCode: '38221' },
      dropoffLatitude: 39.365,
      dropoffLongitude: 22.952,
      deliverableAction: EnumDeliverableAction.MEET_AT_DOOR,
      undeliverableAction: EnumUndeliverableAction.RETURN,
      orderItems: [],
      orderReference: 'ORD-236',
      orderTotalValue: 1200,
      requiresDropoffSignature: false,
      requiresId: false,
      idempotencyKey: 'idem-236',
    } as any)

  beforeEach(() => {
    mockPartnerDomainService = {
      getById: jest.fn().mockResolvedValue({ id: partnerId, isDisabled: false, pausedUntil: null }),
    }
    mockDispatchStopRepository = {
      findOn: jest.fn().mockResolvedValue(null),
    }
    mockDeliveryQuoteDomainService = {
      getByIdOrThrow: jest.fn().mockResolvedValue({
        id: 'quote-1',
        expiresAt: new Date(Date.now() + 600_000),
        pickupLocationId: 'loc-pickup',
        dropoffLocationId: 'loc-dropoff',
        dropoffEta: new Date(Date.now() + 1200_000),
        currency: 'EUR',
        quote: 300,
      }),
    }
    mockDeliveryDomainService = {
      getByDeliveryQuoteId: jest.fn().mockResolvedValue(null),
      getByIdOrThrow: jest.fn(),
      create: jest.fn().mockResolvedValue({ id: 'del-created-1' }),
      boxSizeConfirmFor: jest.fn().mockReturnValue(null),
    }
    mockLocationDomainService = {
      getByIds: jest.fn().mockResolvedValue([
        { id: 'loc-pickup', latitude: 39.36, longitude: 22.94, area: null },
        { id: 'loc-dropoff', latitude: 39.365, longitude: 22.952, area: null },
      ]),
      getById: jest.fn(),
      findOrCreate: jest
        .fn()
        .mockResolvedValueOnce({ id: 'loc-pickup', latitude: 39.36, longitude: 22.94, area: null })
        .mockResolvedValueOnce({ id: 'loc-dropoff', latitude: 39.365, longitude: 22.952, area: null }),
      create: jest.fn().mockResolvedValue({ id: 'loc-moved-new' }),
      deleteIfUnused: jest.fn().mockResolvedValue(true),
    }
    mockCourierDomainService = { getByIdWithSettings: jest.fn() }
    mockQuoteToDeliveryConversionService = {
      isValidDeliveryLocationDrift: jest.fn().mockResolvedValue(true),
    }
    mockConfigDomainService = {
      instanceConfig: { getRestaurantHistoryDays: jest.fn().mockResolvedValue(30) },
    }
    mockDeliveryEventService = {
      writeWithEvents: jest.fn().mockResolvedValue(true),
      notifyJobEdited: jest.fn().mockResolvedValue(undefined),
    }
    mockGeocoderService = {
      nameDropoffArea: jest.fn().mockResolvedValue(undefined),
    }
  })

  afterEach(() => {
    jest.useRealTimers()
    jest.restoreAllMocks()
  })

  describe('partner create (AC-1, AC-2)', () => {
    test('looks up the drop off location area before creating the delivery so the first offer has it', async () => {
      const order: string[] = []
      mockGeocoderService.nameDropoffArea.mockImplementation(async () => {
        order.push('nameDropoffArea')
      })
      mockDeliveryDomainService.create.mockImplementation(async () => {
        order.push('delivery.create')
        return { id: 'del-created-1' }
      })

      const service = buildService()
      const created = await service.create(partnerId, createInput())

      expect(created).toEqual({ id: 'del-created-1' })
      expect(mockGeocoderService.nameDropoffArea).toHaveBeenCalledTimes(1)
      expect(mockGeocoderService.nameDropoffArea).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'loc-dropoff', area: null, latitude: 39.365, longitude: 22.952 })
      )
      expect(order).toEqual(['nameDropoffArea', 'delivery.create'])
    })

    test('when the map hangs past 2 seconds (fake timers), the delivery is still created and area stays empty', async () => {
      jest.useFakeTimers()
      const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
      const mockLocationRepo = { setArea: jest.fn().mockResolvedValue(true) }
      const mockHttp = {
        axiosRef: {
          get: jest.fn((_url: string, options: { signal: AbortSignal }) => {
            return new Promise((_resolve, reject) => {
              options.signal.addEventListener('abort', () => {
                reject(Object.assign(new Error('canceled'), { name: 'CanceledError', code: 'ERR_CANCELED' }))
              })
            })
          }),
        },
      } as unknown as HttpService
      const configService = {
        get: jest.fn((key: string) => (key === GEOCODER_URL ? 'http://geocoder.local:8080' : undefined)),
      } as unknown as ConfigService
      const realGeocoder = new GeocoderService(
        mockHttp,
        configService,
        mockLocationRepo as unknown as LocationRepository
      )

      const service = buildService(realGeocoder)
      const pending = service.create(partnerId, createInput())

      await advanceTimersByTimeAsync(REVERSE_TIMEOUT_MS)
      const delivery = await pending

      expect(delivery).toEqual({ id: 'del-created-1' })
      expect(mockLocationRepo.setArea).not.toHaveBeenCalled()
      expect(warnSpy).toHaveBeenCalledTimes(1)
      expect(String(warnSpy.mock.calls[0]?.[0])).toContain('loc-dropoff')
      expect(String(warnSpy.mock.calls[0]?.[0])).not.toContain('39.365')
      expect(String(warnSpy.mock.calls[0]?.[0])).not.toContain('22.952')
    })
  })

  describe('moved drop off point on restaurant edit (AC-3)', () => {
    const existingDelivery = {
      id: 'del-edit-1',
      partnerId,
      status: EnumDeliveryStatus.ASSIGNING_COURIER,
      createdAt: new Date(),
      dropoffLocationId: 'loc-old',
      deliveryQuoteId: 'quote-1',
      courierId: null,
      matchedCourierId: null,
      tips: 0,
      currencyCode: 'EUR',
      legCount: null,
      orderReference: 'ORD-236',
    }

    const oldLocation = {
      id: 'loc-old',
      area: 'Νεάπολη',
      addressLine1: 'Κουμουνδούρου 20',
      addressLine2: null,
      city: 'Δήμος Βόλου',
      state: 'Magnesia',
      street: 'Κουμουνδούρου 20',
      zipCode: '38221',
      countryCode: 'GR',
      stateCode: null,
      houseNumber: '20',
      formattedAddress: 'Κουμουνδούρου 20, Δήμος Βόλου',
      latitude: 39.365,
      longitude: 22.952,
    }

    const movedLocation = {
      ...oldLocation,
      id: 'loc-moved-new',
      area: null,
      latitude: 39.366,
      longitude: 22.953,
    }

    beforeEach(() => {
      mockDeliveryDomainService.getByIdOrThrow.mockResolvedValue(existingDelivery)
      mockLocationDomainService.getById.mockImplementation(async (id: string) => {
        if (id === 'loc-old' || id === 'loc-dropoff') return oldLocation
        if (id === 'loc-moved-new') return movedLocation
        return null
      })
    })

    test('copies the address without copying old area, and looks up the new row once after the write landed', async () => {
      // Simulate a retry on the first attempt before landing on the second: lookup must still run once, after landing.
      mockDeliveryEventService.writeWithEvents
        .mockResolvedValueOnce(false)
        .mockResolvedValueOnce(true)

      const service = buildService()
      await service.update('del-edit-1', partnerId, {
        dropoffLatitude: 39.366,
        dropoffLongitude: 22.953,
      } as any)

      // The new Location row was created once with the new coordinates and NO `area` property.
      expect(mockLocationDomainService.create).toHaveBeenCalledTimes(1)
      const createdRowArgs = mockLocationDomainService.create.mock.calls[0][0]
      expect(createdRowArgs).not.toHaveProperty('area')
      expect(createdRowArgs.latitude).toBe(39.366)
      expect(createdRowArgs.longitude).toBe(22.953)

      // Lookup ran once on the new row after the write landed, outside the retry loop.
      expect(mockGeocoderService.nameDropoffArea).toHaveBeenCalledTimes(1)
      expect(mockGeocoderService.nameDropoffArea).toHaveBeenCalledWith(movedLocation)
      expect(mockLocationDomainService.deleteIfUnused).not.toHaveBeenCalled()
    })

    test('does not look up the copied row when the edit never lands (and cleans up the unused row)', async () => {
      mockDeliveryEventService.writeWithEvents.mockResolvedValue(false)

      const service = buildService()
      await expect(
        service.update('del-edit-1', partnerId, {
          dropoffLatitude: 39.366,
          dropoffLongitude: 22.953,
        } as any)
      ).rejects.toThrow()

      expect(mockLocationDomainService.deleteIfUnused).toHaveBeenCalledWith('loc-moved-new')
      expect(mockGeocoderService.nameDropoffArea).not.toHaveBeenCalled()
    })

    test('does not look up when the edit does not move the point', async () => {
      const service = buildService()
      await service.update('del-edit-1', partnerId, {
        dropoffNotes: 'Ring twice',
      } as any)

      expect(mockLocationDomainService.create).not.toHaveBeenCalled()
      expect(mockGeocoderService.nameDropoffArea).not.toHaveBeenCalled()
    })
  })

  describe('quotes never look up the drop off area (AC-1)', () => {
    test('DeliveryQuotePartnerRestApiService does not inject GeocoderService and makes no geocoder call on create', async () => {
      // Check constructor metadata so adding GeocoderService to the quote path fails this test.
      const paramTypes: unknown[] =
        Reflect.getMetadata('design:paramtypes', DeliveryQuotePartnerRestApiService) ?? []
      expect(paramTypes).not.toContain(GeocoderService)

      const quoteService = new DeliveryQuotePartnerRestApiService(
        { create: jest.fn().mockResolvedValue({ id: 'quote-new' }) } as any,
        { getById: jest.fn().mockResolvedValue({ id: partnerId, isDisabled: false, pausedUntil: null }) } as any,
        {
          findOrCreate: jest.fn().mockResolvedValue({ id: 'loc-q', latitude: 39.365, longitude: 22.952, area: null }),
        } as any,
        { findCourierForDelivery: jest.fn().mockResolvedValue({ id: 'c-1' }) } as any,
        {
          instanceConfig: {
            getDetails: jest.fn().mockResolvedValue({ region: null }),
            getCourierMatcherType: jest.fn().mockResolvedValue('NEAREST_COURIER'),
            getMaxAssignmentDistance: jest.fn().mockResolvedValue(20),
          },
        } as any,
        { findOn: jest.fn().mockResolvedValue(null) } as any
      )

      const result = await quoteService.create(partnerId, {
        pickupAddress: { street: 'Iasonos', city: 'Volos', countryCode: 'GR', zipCode: '38221' },
        pickupLatitude: 39.36,
        pickupLongitude: 22.94,
        dropoffAddress: { street: 'Κουμουνδούρου 20', city: 'Δήμος Βόλου', countryCode: 'GR', zipCode: '38221' },
        dropoffLatitude: 39.365,
        dropoffLongitude: 22.952,
      } as any)

      expect(result.deliveryQuote).toEqual({ id: 'quote-new' })
    })
  })
})

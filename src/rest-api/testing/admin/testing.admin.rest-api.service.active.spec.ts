import { EnumDeliverableAction, EnumUndeliverableAction } from '@prisma/types'
import { GeocoderService } from 'src/services/geocoder/geocoder.service'
import { TestingAdminRestApiService } from './testing.admin.rest-api.service'

// Spec 0072 (AC-1): the admin testing creation path looks up the drop off point's neighbourhood
// when creating a delivery, and never during quote creation.
describe('TestingAdminRestApiService — drop off area lookup (Spec 0072 AC-1)', () => {
  let service: TestingAdminRestApiService
  let mockDeliveryDomainService: any
  let mockDeliveryQuoteDomainService: any
  let mockPartnerDomainService: any
  let mockLocationDomainService: any
  let mockConfigDomainService: any
  let mockCourierMatcherService: any
  let mockGeocoderService: { nameDropoffArea: jest.Mock }

  const dropoffLocation = { id: 'loc-test-drop', area: null, latitude: 39.365, longitude: 22.952 }
  const quote = {
    id: 'quote-test-1',
    partnerId: 'partner-1',
    pickupLocationId: 'loc-test-pick',
    dropoffLocationId: 'loc-test-drop',
    dropoffEta: new Date('2026-12-12T12:00:00Z'),
    currency: 'EUR',
  } as any

  const input = {
    partnerId: 'partner-1',
    pickupName: 'Test Kitchen',
    pickupPhoneNumber: '+302421000001',
    pickupBusinessName: 'Test Kitchen',
    pickupAddress: { street: 'Iasonos', city: 'Volos', countryCode: 'GR', zipCode: '38221' },
    pickupLatitude: 39.36,
    pickupLongitude: 22.94,
    dropoffName: 'Test Customer',
    dropoffPhoneNumber: '+306900000002',
    dropoffAddress: { street: 'Κουμουνδούρου 20', city: 'Δήμος Βόλου', countryCode: 'GR', zipCode: '38221' },
    dropoffLatitude: 39.365,
    dropoffLongitude: 22.952,
    deliverableAction: EnumDeliverableAction.MEET_AT_DOOR,
    undeliverableAction: EnumUndeliverableAction.RETURN,
  } as any

  beforeEach(() => {
    mockDeliveryDomainService = {
      getByDeliveryQuoteId: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue({ id: 'del-test-1' }),
    }
    mockDeliveryQuoteDomainService = {
      getById: jest.fn().mockResolvedValue(quote),
      create: jest.fn().mockResolvedValue(quote),
    }
    mockPartnerDomainService = {
      getById: jest.fn().mockResolvedValue({ id: 'partner-1' }),
    }
    mockLocationDomainService = {
      getById: jest.fn().mockResolvedValue(dropoffLocation),
      findOrCreate: jest
        .fn()
        .mockResolvedValueOnce({ id: 'loc-test-pick', area: null, latitude: 39.36, longitude: 22.94 })
        .mockResolvedValueOnce(dropoffLocation),
    }
    mockConfigDomainService = {}
    mockCourierMatcherService = {
      temporarilySetStaticMatcher: jest.fn((_type, fn) => fn()),
    }
    mockGeocoderService = {
      nameDropoffArea: jest.fn().mockResolvedValue(undefined),
    }

    service = new TestingAdminRestApiService(
      mockDeliveryDomainService,
      mockDeliveryQuoteDomainService,
      mockPartnerDomainService,
      mockLocationDomainService,
      mockConfigDomainService,
      mockCourierMatcherService,
      mockGeocoderService as unknown as GeocoderService
    )
  })

  test('createTestDeliveryFromQuote looks up the drop off location area before creating the delivery', async () => {
    const order: string[] = []
    mockGeocoderService.nameDropoffArea.mockImplementation(async () => {
      order.push('nameDropoffArea')
    })
    mockDeliveryDomainService.create.mockImplementation(async () => {
      order.push('delivery.create')
      return { id: 'del-test-1' }
    })

    const delivery = await service.createTestDeliveryFromQuote(quote, input)

    expect(delivery).toEqual({ id: 'del-test-1' })
    expect(mockLocationDomainService.getById).toHaveBeenCalledWith('loc-test-drop')
    expect(mockGeocoderService.nameDropoffArea).toHaveBeenCalledTimes(1)
    expect(mockGeocoderService.nameDropoffArea).toHaveBeenCalledWith(dropoffLocation)
    expect(order).toEqual(['nameDropoffArea', 'delivery.create'])
  })

  test('createTestDeliveryQuote never calls nameDropoffArea (quotes never look up)', async () => {
    await service.createTestDeliveryQuote('partner-1', input)

    expect(mockGeocoderService.nameDropoffArea).not.toHaveBeenCalled()
  })
})

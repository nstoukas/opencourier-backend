import { EnumDeliveryStatus } from '@prisma/types'
import { EnumAddOnMoment } from 'src/shared-types/stacking'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { CourierDomainService } from 'src/domains/courier/courier.domain.service'
import { PartnerEntity } from 'src/domains/partner/entities/partner.entity'
import {
  DeliveryQuoteCreationFailureReason,
  DeliveryQuotePartnerRestApiService,
} from 'src/rest-api/delivery-quote/partner/delivery-quote.partner.rest-api.service'
import { DeliveryMatchingService } from 'src/services/delivery-matching/delivery-matching.service'
import { OsrmRoutingService } from 'src/services/osrm/osrm-routing.service'
import { TimeWorkedService } from 'src/services/time-worked/time-worked.service'
import { TwoOrderService } from 'src/services/two-order/two-order.service'
import { EnumCourierMatcherType } from 'src/shared-types/courier-matching'
import { CourierSeniorityMatcherService } from './courier-seniority-matcher.service'
import { FairnessCourierMatcherService } from './fairness-courier-matcher.service'
import { NearestCourierMatcherService } from './nearest-courier-matcher.service'
import { StaticCourierMatcherService } from './static-courier-matcher.service'

// Spec 0066 (row 209), AC-1 & AC-3, decision 209.3:
// - Every automatic matcher (nearest with/without offer timing, fairness, seniority) and TwoOrderService
//   passes positionMaxAgeMinutes from the setting, falling back to 0 when reading the setting throws.
// - Partner quotes run through the nearest matcher, so they skip stale riders too.
// - STATIC does not read positionMaxAgeMinutes.
// - DeliveryMatchingService.countLeftOutForPosition passes the same filters as the matchers and returns 0 on error.
describe('Stale position age across matchers, add-ons, quotes, and left-out count (Spec 0066, AC-1 & AC-3)', () => {
  const pickupLocation = { latitude: 39.3621, longitude: 22.9421 }
  const dropoffLocation = { latitude: 39.3701, longitude: 22.9501 }

  afterEach(() => {
    jest.restoreAllMocks()
  })

  describe('NearestCourierMatcherService (AC-1)', () => {
    const build = (offerTimingEnabled: boolean, maxAgeMock: jest.Mock) => {
      const instanceConfig = {
        getMaxAssignmentDistanceInKM: jest.fn().mockResolvedValue(20),
        getOfferTimingEnabled: jest.fn().mockResolvedValue(offerTimingEnabled),
        getOfferTimingCandidates: jest.fn().mockResolvedValue(5),
        getPositionMaxAgeMinutes: maxAgeMock,
      }
      const courierDomainService = {
        getNearestAvailableCourier: jest.fn().mockResolvedValue(null),
        getNearestAvailableCandidates: jest.fn().mockResolvedValue([]),
      }
      const service = new NearestCourierMatcherService(
        courierDomainService as unknown as CourierDomainService,
        { instanceConfig } as unknown as ConfigDomainService,
        { getRoute: jest.fn() } as unknown as OsrmRoutingService
      )
      return { service, courierDomainService }
    }

    it('passes positionMaxAgeMinutes to getNearestAvailableCourier when offerTimingEnabled is false', async () => {
      const { service, courierDomainService } = build(false, jest.fn().mockResolvedValue(10))

      await service.findCourierForDelivery({
        pickupLocation,
        dropoffLocation,
        rejectedCourierIds: ['c-skip'],
        boxUnits: 30,
        deliveryId: 'del-1',
      })

      expect(courierDomainService.getNearestAvailableCourier).toHaveBeenCalledWith({
        location: pickupLocation,
        maxDistanceInKM: 20,
        excludeCourierIds: ['c-skip'],
        boxUnits: 30,
        siblingOfDeliveryId: 'del-1',
        positionMaxAgeMinutes: 10,
      })
    })

    it('passes 0 when getPositionMaxAgeMinutes throws (offerTimingEnabled = false)', async () => {
      const { service, courierDomainService } = build(false, jest.fn().mockRejectedValue(new Error('DB down')))

      await service.findCourierForDelivery({ pickupLocation, dropoffLocation, rejectedCourierIds: [] })

      expect(courierDomainService.getNearestAvailableCourier).toHaveBeenCalledWith(
        expect.objectContaining({ positionMaxAgeMinutes: 0 })
      )
    })

    it('passes positionMaxAgeMinutes to getNearestAvailableCandidates when offerTimingEnabled is true', async () => {
      const { service, courierDomainService } = build(true, jest.fn().mockResolvedValue(15))

      await service.findCourierForDelivery({
        pickupLocation,
        dropoffLocation,
        rejectedCourierIds: ['c-skip'],
        boxUnits: 25,
        deliveryId: 'del-2',
      })

      expect(courierDomainService.getNearestAvailableCandidates).toHaveBeenCalledWith(
        {
          location: pickupLocation,
          maxDistanceInKM: 20,
          excludeCourierIds: ['c-skip'],
          boxUnits: 25,
          siblingOfDeliveryId: 'del-2',
          positionMaxAgeMinutes: 15,
        },
        5
      )
    })

    it('passes 0 when getPositionMaxAgeMinutes throws (offerTimingEnabled = true)', async () => {
      const { service, courierDomainService } = build(true, jest.fn().mockRejectedValue(new Error('DB down')))

      await service.findCourierForDelivery({ pickupLocation, dropoffLocation, rejectedCourierIds: [] })

      expect(courierDomainService.getNearestAvailableCandidates).toHaveBeenCalledWith(
        expect.objectContaining({ positionMaxAgeMinutes: 0 }),
        5
      )
    })
  })

  describe('FairnessCourierMatcherService (AC-1)', () => {
    const build = (maxAgeMock: jest.Mock) => {
      const instanceConfig = {
        getMaxAssignmentDistanceInKM: jest.fn().mockResolvedValue(15),
        getFairnessCandidateLimit: jest.fn().mockResolvedValue(8),
        getFairnessMinOnlineMinutes: jest.fn().mockResolvedValue(30),
        getFairnessWeightRoadTime: jest.fn().mockResolvedValue(50),
        getFairnessWeightEarnings: jest.fn().mockResolvedValue(30),
        getFairnessWeightWaiting: jest.fn().mockResolvedValue(20),
        getShiftsEnabled: jest.fn().mockResolvedValue(false),
        getFairnessWeightShift: jest.fn().mockResolvedValue(0),
        getPositionMaxAgeMinutes: maxAgeMock,
      }
      const courierDomainService = {
        getNearestAvailableCandidates: jest.fn().mockResolvedValue([]),
      }
      const service = new FairnessCourierMatcherService(
        courierDomainService as unknown as CourierDomainService,
        { instanceConfig } as unknown as ConfigDomainService,
        { getRoute: jest.fn() } as unknown as OsrmRoutingService,
        { todayForFairness: jest.fn().mockResolvedValue(new Map()) } as unknown as TimeWorkedService
      )
      return { service, courierDomainService }
    }

    it('passes positionMaxAgeMinutes to getNearestAvailableCandidates', async () => {
      const { service, courierDomainService } = build(jest.fn().mockResolvedValue(12))

      await service.findCourierForDelivery({
        pickupLocation,
        dropoffLocation,
        rejectedCourierIds: ['c-1'],
        boxUnits: 40,
        deliveryId: 'del-fair-1',
      })

      expect(courierDomainService.getNearestAvailableCandidates).toHaveBeenCalledWith(
        expect.objectContaining({
          location: pickupLocation,
          maxDistanceInKM: 15,
          excludeCourierIds: ['c-1'],
          boxUnits: 40,
          siblingOfDeliveryId: 'del-fair-1',
          positionMaxAgeMinutes: 12,
        }),
        200
      )
    })

    it('passes 0 when getPositionMaxAgeMinutes throws', async () => {
      const { service, courierDomainService } = build(jest.fn().mockRejectedValue(new Error('Config unreadable')))

      await service.findCourierForDelivery({ pickupLocation, dropoffLocation, rejectedCourierIds: [] })

      expect(courierDomainService.getNearestAvailableCandidates).toHaveBeenCalledWith(
        expect.objectContaining({ positionMaxAgeMinutes: 0 }),
        200
      )
    })
  })

  describe('CourierSeniorityMatcherService (AC-1)', () => {
    const build = (maxAgeMock: jest.Mock) => {
      const instanceConfig = {
        getMaxAssignmentDistanceInKM: jest.fn().mockResolvedValue(10),
        getPositionMaxAgeMinutes: maxAgeMock,
      }
      const courierDomainService = {
        getMostSeniorAvailableCourier: jest.fn().mockResolvedValue(null),
      }
      const service = new CourierSeniorityMatcherService(
        courierDomainService as unknown as CourierDomainService,
        { instanceConfig } as unknown as ConfigDomainService
      )
      return { service, courierDomainService }
    }

    it('passes positionMaxAgeMinutes to getMostSeniorAvailableCourier', async () => {
      const { service, courierDomainService } = build(jest.fn().mockResolvedValue(20))

      await service.findCourierForDelivery({
        pickupLocation,
        dropoffLocation,
        rejectedCourierIds: ['c-2'],
        boxUnits: 50,
        deliveryId: 'del-sen-1',
      })

      expect(courierDomainService.getMostSeniorAvailableCourier).toHaveBeenCalledWith({
        location: pickupLocation,
        maxDistanceInKM: 10,
        excludeCourierIds: ['c-2'],
        boxUnits: 50,
        siblingOfDeliveryId: 'del-sen-1',
        positionMaxAgeMinutes: 20,
      })
    })

    it('passes 0 when getPositionMaxAgeMinutes throws', async () => {
      const { service, courierDomainService } = build(jest.fn().mockRejectedValue(new Error('DB error')))

      await service.findCourierForDelivery({ pickupLocation, dropoffLocation, rejectedCourierIds: [] })

      expect(courierDomainService.getMostSeniorAvailableCourier).toHaveBeenCalledWith(
        expect.objectContaining({ positionMaxAgeMinutes: 0 })
      )
    })
  })

  describe('TwoOrderService.findAddOn (AC-1)', () => {
    const build = (maxAgeMock: jest.Mock) => {
      const mockConfig = {
        instanceConfig: {
          getAddOnOffersEnabled: jest.fn().mockResolvedValue(true),
          getTwoOrderPolicy: jest.fn().mockResolvedValue('WHENEVER_FITS'),
          getCourierMatcherTypeSetting: jest.fn().mockResolvedValue(EnumCourierMatcherType.FAIRNESS),
          getAddOnMoment: jest.fn().mockResolvedValue(EnumAddOnMoment.BEFORE_PICKUP),
          getTwoOrderDelayLimitMinutes: jest.fn().mockResolvedValue(10),
          getMaxAssignmentDistanceInKM: jest.fn().mockResolvedValue(8),
          getPositionMaxAgeMinutes: maxAgeMock,
        },
      }
      const mockCourierRepo = { findAddOnCandidates: jest.fn().mockResolvedValue([]) }
      const mockDeliveryRepo = {
        findByIdOrThrowWithLocations: jest.fn().mockResolvedValue({
          id: 'del-addon-1',
          partnerId: 'partner-1',
          pickupLocationId: 'loc-p',
          dropoffLocationId: 'loc-d',
          boxUnits: 35,
          pickupLocation,
          dropoffLocation,
        }),
      }
      const service = new TwoOrderService(
        mockConfig as any,
        mockDeliveryRepo as any,
        { findLatestOfTypes: jest.fn(), findWithdrawnCourierIds: jest.fn().mockResolvedValue([]) } as any,
        mockCourierRepo as any,
        { membersStillCounting: jest.fn().mockResolvedValue(['c-skip']) } as any,
        { getTable: jest.fn() } as any
      )
      const delivery = {
        id: 'del-addon-1',
        partnerId: 'partner-1',
        pickupLocationId: 'loc-p',
        dropoffLocationId: 'loc-d',
        boxUnits: 35,
        status: EnumDeliveryStatus.ASSIGNING_COURIER,
      } as any
      return { service, mockCourierRepo, delivery }
    }

    it('passes positionMaxAgeMinutes to courierRepository.findAddOnCandidates', async () => {
      const { service, mockCourierRepo, delivery } = build(jest.fn().mockResolvedValue(10))

      await service.findAddOn(delivery, false, async () => true)

      expect(mockCourierRepo.findAddOnCandidates).toHaveBeenCalledWith(
        expect.objectContaining({
          location: pickupLocation,
          maxDistanceInKM: 8,
          excludeCourierIds: ['c-skip'],
          boxUnits: 35,
          siblingOfDeliveryId: 'del-addon-1',
          positionMaxAgeMinutes: 10,
        }),
        5,
        expect.any(Array)
      )
    })

    it('passes 0 when getPositionMaxAgeMinutes throws', async () => {
      const { service, mockCourierRepo, delivery } = build(jest.fn().mockRejectedValue(new Error('Config timeout')))

      await service.findAddOn(delivery, false, async () => true)

      expect(mockCourierRepo.findAddOnCandidates).toHaveBeenCalledWith(
        expect.objectContaining({ positionMaxAgeMinutes: 0 }),
        5,
        expect.any(Array)
      )
    })
  })

  describe('Partner quote path uses nearest matcher with positionMaxAgeMinutes (AC-1)', () => {
    it('passes positionMaxAgeMinutes through NearestCourierMatcherService and answers NO_AVAILABLE_COURIERS when only stale riders exist', async () => {
      const courierDomainService = {
        getNearestAvailableCourier: jest.fn().mockResolvedValue(null),
        getNearestAvailableCandidates: jest.fn(),
      }
      const instanceConfig = {
        getDetails: jest.fn().mockResolvedValue({}),
        getMaxAssignmentDistanceInKM: jest.fn().mockResolvedValue(20),
        getOfferTimingEnabled: jest.fn().mockResolvedValue(false),
        getOfferTimingCandidates: jest.fn().mockResolvedValue(5),
        getPositionMaxAgeMinutes: jest.fn().mockResolvedValue(10),
      }
      const nearestMatcher = new NearestCourierMatcherService(
        courierDomainService as unknown as CourierDomainService,
        { instanceConfig } as unknown as ConfigDomainService,
        { getRoute: jest.fn() } as unknown as OsrmRoutingService
      )
      // Minimal CourierMatcherService wrapper that delegates NEAREST_COURIER to the real NearestCourierMatcherService.
      const courierMatcherService = {
        findCourierForDelivery: jest.fn().mockImplementation((input, forcedType) => {
          expect(forcedType).toBe(EnumCourierMatcherType.NEAREST_COURIER)
          return nearestMatcher.findCourierForDelivery(input)
        }),
      }
      const quoteService = new DeliveryQuotePartnerRestApiService(
        { create: jest.fn() } as any,
        {
          getById: jest.fn().mockResolvedValue(
            new PartnerEntity({
              id: 'partner-1',
              name: 'To Steki',
              logo: null,
              phoneNumber: '+302421012345',
              webhookUrl: null,
              usualPrepMinutes: 15,
              busyExtraMinutes: null,
              pausedUntil: null,
              disabledAt: null,
              disabledReason: null,
              userId: 'user-1',
              pickupLocationId: 'loc-1',
              createdAt: new Date('2026-07-01T10:00:00Z'),
              updatedAt: new Date('2026-07-01T10:00:00Z'),
            })
          ),
        } as any,
        {
          findOrCreate: jest
            .fn()
            .mockResolvedValueOnce({ id: 'loc-p', ...pickupLocation })
            .mockResolvedValueOnce({ id: 'loc-d', ...dropoffLocation }),
        } as any,
        courierMatcherService as any,
        { instanceConfig } as any,
        { findOn: jest.fn().mockResolvedValue(null) } as any
      )

      const response = await quoteService.create('partner-1', {
        pickupAddress: { street: 'Iasonos 1', city: 'Volos' },
        pickupLatitude: pickupLocation.latitude,
        pickupLongitude: pickupLocation.longitude,
        dropoffAddress: { street: 'Dimitriadis 2', city: 'Volos' },
        dropoffLatitude: dropoffLocation.latitude,
        dropoffLongitude: dropoffLocation.longitude,
        pickupPhoneNumber: '+302421012345',
        dropoffPhoneNumber: '+306912345678',
      } as any)

      expect(courierDomainService.getNearestAvailableCourier).toHaveBeenCalledWith(
        expect.objectContaining({
          location: pickupLocation,
          maxDistanceInKM: 20,
          positionMaxAgeMinutes: 10,
        })
      )
      expect(response).toEqual({
        deliveryQuote: null,
        failureReason: DeliveryQuoteCreationFailureReason.NO_AVAILABLE_COURIERS,
      })
    })

    it('creates a quote when positionMaxAgeMinutes is 0 (off) so a stale rider in range is still found', async () => {
      // Simulate a rider whose position is stale: found only when positionMaxAgeMinutes is 0 (off).
      const courierDomainService = {
        getNearestAvailableCourier: jest.fn().mockImplementation(async (args: { positionMaxAgeMinutes?: number }) => {
          if (args.positionMaxAgeMinutes && args.positionMaxAgeMinutes > 0) return null
          return {
            courier: { id: 'courier-stale-1', userId: 'user-stale-1' },
            distance: 450,
            courierLocation: pickupLocation,
            pickupLocation,
          }
        }),
        getNearestAvailableCandidates: jest.fn(),
      }
      const instanceConfig = {
        getDetails: jest.fn().mockResolvedValue({}),
        getMaxAssignmentDistanceInKM: jest.fn().mockResolvedValue(20),
        getOfferTimingEnabled: jest.fn().mockResolvedValue(false),
        getOfferTimingCandidates: jest.fn().mockResolvedValue(5),
        getPositionMaxAgeMinutes: jest.fn().mockResolvedValue(0),
      }
      const nearestMatcher = new NearestCourierMatcherService(
        courierDomainService as unknown as CourierDomainService,
        { instanceConfig } as unknown as ConfigDomainService,
        { getRoute: jest.fn() } as unknown as OsrmRoutingService
      )
      const courierMatcherService = {
        findCourierForDelivery: jest.fn().mockImplementation((input, forcedType) => {
          expect(forcedType).toBe(EnumCourierMatcherType.NEAREST_COURIER)
          return nearestMatcher.findCourierForDelivery(input)
        }),
      }
      const createdQuote = { id: 'quote-stale-ok-1' }
      const deliveryQuoteDomainService = {
        create: jest.fn().mockResolvedValue(createdQuote),
      }
      const quoteService = new DeliveryQuotePartnerRestApiService(
        deliveryQuoteDomainService as any,
        {
          getById: jest.fn().mockResolvedValue(
            new PartnerEntity({
              id: 'partner-1',
              name: 'To Steki',
              logo: null,
              phoneNumber: '+302421012345',
              webhookUrl: null,
              usualPrepMinutes: 15,
              busyExtraMinutes: null,
              pausedUntil: null,
              disabledAt: null,
              disabledReason: null,
              userId: 'user-1',
              pickupLocationId: 'loc-1',
              createdAt: new Date('2026-07-01T10:00:00Z'),
              updatedAt: new Date('2026-07-01T10:00:00Z'),
            })
          ),
        } as any,
        {
          findOrCreate: jest
            .fn()
            .mockResolvedValueOnce({ id: 'loc-p', ...pickupLocation })
            .mockResolvedValueOnce({ id: 'loc-d', ...dropoffLocation }),
        } as any,
        courierMatcherService as any,
        { instanceConfig } as any,
        { findOn: jest.fn().mockResolvedValue(null) } as any
      )

      const response = await quoteService.create('partner-1', {
        pickupAddress: { street: 'Iasonos 1', city: 'Volos' },
        pickupLatitude: pickupLocation.latitude,
        pickupLongitude: pickupLocation.longitude,
        dropoffAddress: { street: 'Dimitriadis 2', city: 'Volos' },
        dropoffLatitude: dropoffLocation.latitude,
        dropoffLongitude: dropoffLocation.longitude,
        pickupPhoneNumber: '+302421012345',
        dropoffPhoneNumber: '+306912345678',
      } as any)

      expect(courierDomainService.getNearestAvailableCourier).toHaveBeenCalledWith(
        expect.objectContaining({
          location: pickupLocation,
          maxDistanceInKM: 20,
          positionMaxAgeMinutes: 0,
        })
      )
      expect(deliveryQuoteDomainService.create).toHaveBeenCalledTimes(1)
      expect(response).toEqual({
        deliveryQuote: createdQuote,
      })
    })
  })

  describe('StaticCourierMatcherService is unchanged (AC-1)', () => {
    it('picks the configured test courier without reading positionMaxAgeMinutes', async () => {
      const staticMatcher = new StaticCourierMatcherService()

      const result = await staticMatcher.findCourierForDelivery({
        pickupLocation,
        dropoffLocation,
        rejectedCourierIds: [],
      })

      expect(result?.courierId).toBe('testing-courier')
      expect(result?.reason?.strategy).toBe(EnumCourierMatcherType.STATIC)
    })
  })

  describe('DeliveryMatchingService.countLeftOutForPosition (AC-3, decision 209.3)', () => {
    const buildMatching = (overrides?: {
      maxAge?: jest.Mock
      maxDistance?: jest.Mock
      delivery?: jest.Mock
      location?: jest.Mock
      skipped?: jest.Mock
      repoCount?: jest.Mock
    }) => {
      const courierRepository = {
        countLeftOutForPosition: overrides?.repoCount ?? jest.fn().mockResolvedValue(2),
      }
      const deliveryRepository = {
        findByIdOrThrow:
          overrides?.delivery ??
          jest.fn().mockResolvedValue({
            id: 'del-count-1',
            pickupLocationId: 'loc-pickup-1',
            boxUnits: 45,
          }),
      }
      const locationDomainService = {
        getByIdOrThrow: overrides?.location ?? jest.fn().mockResolvedValue(pickupLocation),
      }
      const cacheService = {
        // getRejectedCourierIds reads active members from the sorted set via membersStillCounting.
        membersStillCounting: overrides?.skipped ?? jest.fn().mockResolvedValue(['courier-skip-a|tag-1']),
      }
      const configDomainService = {
        instanceConfig: {
          getPositionMaxAgeMinutes: overrides?.maxAge ?? jest.fn().mockResolvedValue(10),
          getMaxAssignmentDistanceInKM: overrides?.maxDistance ?? jest.fn().mockResolvedValue(12),
        },
      }
      const service = new DeliveryMatchingService(
        {} as any,
        locationDomainService as any,
        {} as any,
        deliveryRepository as any,
        cacheService as any,
        courierRepository as any,
        configDomainService as any,
        { findWithdrawnCourierIds: jest.fn().mockResolvedValue([]) } as any // deliveryEventRepository (spec 0069: the withdrawn riders)
      )
      return { service, courierRepository, deliveryRepository, locationDomainService }
    }

    it('builds the same arguments the matchers use and returns the repository count', async () => {
      const { service, courierRepository } = buildMatching()

      const count = await service.countLeftOutForPosition('del-count-1')

      expect(count).toBe(2)
      expect(courierRepository.countLeftOutForPosition).toHaveBeenCalledWith({
        location: { latitude: pickupLocation.latitude, longitude: pickupLocation.longitude },
        maxDistanceInKM: 12,
        excludeCourierIds: ['courier-skip-a'],
        boxUnits: 45,
        siblingOfDeliveryId: 'del-count-1',
        positionMaxAgeMinutes: 10,
      })
    })

    it('returns 0 without reading delivery, location, or repository when setting is 0', async () => {
      const { service, courierRepository, deliveryRepository, locationDomainService } = buildMatching({
        maxAge: jest.fn().mockResolvedValue(0),
      })

      const count = await service.countLeftOutForPosition('del-count-1')

      expect(count).toBe(0)
      expect(deliveryRepository.findByIdOrThrow).not.toHaveBeenCalled()
      expect(locationDomainService.getByIdOrThrow).not.toHaveBeenCalled()
      expect(courierRepository.countLeftOutForPosition).not.toHaveBeenCalled()
    })

    it('returns 0 without throwing when reading the setting throws', async () => {
      const { service, courierRepository } = buildMatching({
        maxAge: jest.fn().mockRejectedValue(new Error('Config unavailable')),
      })

      await expect(service.countLeftOutForPosition('del-count-1')).resolves.toBe(0)
      expect(courierRepository.countLeftOutForPosition).not.toHaveBeenCalled()
    })

    it('returns 0 and logs a warning when the delivery, location, or count query throws', async () => {
      const { service } = buildMatching({
        repoCount: jest.fn().mockRejectedValue(new Error('PostGIS failure')),
      })
      const warnSpy = jest.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined)

      await expect(service.countLeftOutForPosition('del-count-1')).resolves.toBe(0)
      expect(warnSpy).toHaveBeenCalledTimes(1)
      expect(warnSpy.mock.calls[0]?.[0]).toContain('del-count-1')
    })
  })
})

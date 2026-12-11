import { Logger } from '@nestjs/common'
import {
  EnumCourierStatus,
  EnumDeliveryEventSource,
  EnumDeliveryEventType,
  EnumDeliveryStatus,
  EnumEventActor,
} from '@prisma/types'
import { EnumCourierMatcherType } from 'src/shared-types'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { CourierDomainService } from 'src/domains/courier/courier.domain.service'
import { DeliveryDomainService } from 'src/domains/delivery/delivery.domain.service'
import { DeliveryEntity } from 'src/domains/delivery/entities/delivery.entity'
import { DeliveryWithLocationsEntity } from 'src/domains/delivery/entities/delivery-with-locations.entity'
import { LocationDomainService } from 'src/domains/location/location.domain.service'
import { CourierRepository } from 'src/persistence/repositories/courier.repository'
import { DeliveryEventRepository } from 'src/persistence/repositories/delivery-event.repository'
import { DeliveryRepository } from 'src/persistence/repositories/delivery.repository'
import { CacheService } from 'src/services/cache/cache.service'
import { CourierMatcherService } from 'src/services/courier-matcher/courier-matcher.service'
import { StaticCourierMatcherService } from 'src/services/courier-matcher/static-courier-matcher.service'
import { DeliveryEventService } from 'src/services/delivery-event/delivery-event.service'
import { OsrmRoutingService } from 'src/services/osrm/osrm-routing.service'
import { TwoOrderService } from 'src/services/two-order/two-order.service'
import { EnumAddOnMoment, EnumTwoOrderPolicy } from 'src/shared-types/stacking'
import { DeliveryMatchingService } from './delivery-matching.service'
import { excludedCourierIds } from './excluded-couriers'

// Spec 0069 (row 220), AC-1:
// Once an admin withdraws an offer from a rider, automatic matching (single, stack, add-on,
// left-out count, STATIC) never offers that delivery to that rider again for the order's life.
// Read from the delivery's event trail so it survives Redis restarts and Redis outages; a trail
// read failure fails closed so the backstop retries. Admin hand offers and reassignments remain allowed.
describe('Spec 0069 AC-1: Lasting withdraw exclusion across all automatic matching paths', () => {
  const pickupLoc = { id: 'loc-p', latitude: 39.365, longitude: 22.945 }
  const dropoffLoc = { id: 'loc-d', latitude: 39.372, longitude: 22.955 }
  const riderLoc = { latitude: 39.362, longitude: 22.942 }

  describe('excludedCourierIds helper', () => {
    it('returns the deduplicated union of skip list and withdrawn trail, and keeps withdrawn separate', async () => {
      const cacheService = {
        membersStillCounting: jest.fn().mockResolvedValue(['rider-declined|tag1', 'rider-both|tag2']),
      } as unknown as CacheService
      const deliveryEventRepository = {
        findWithdrawnCourierIds: jest.fn().mockResolvedValue(['rider-both', 'rider-withdrawn']),
      } as unknown as DeliveryEventRepository
      const logger = { warn: jest.fn() } as unknown as Logger

      const result = await excludedCourierIds(cacheService, deliveryEventRepository, 'del-1', logger)

      expect(deliveryEventRepository.findWithdrawnCourierIds).toHaveBeenCalledWith('del-1')
      expect(result.withdrawn).toEqual(['rider-both', 'rider-withdrawn'])
      expect(result.all).toHaveLength(3)
      expect(new Set(result.all)).toEqual(new Set(['rider-declined', 'rider-both', 'rider-withdrawn']))
      expect(logger.warn).not.toHaveBeenCalled()
    })

    it('keeps withdrawn riders excluded and logs a warning when Redis (skip list read) is down', async () => {
      // Spec 0069 value sourcing & review ruling: orders keep moving during a Redis outage,
      // while riders named by a successful OFFER_WITHDRAWN stay excluded.
      const cacheService = {
        membersStillCounting: jest.fn().mockRejectedValue(new Error('ECONNREFUSED Redis')),
      } as unknown as CacheService
      const deliveryEventRepository = {
        findWithdrawnCourierIds: jest.fn().mockResolvedValue(['rider-withdrawn']),
      } as unknown as DeliveryEventRepository
      const logger = { warn: jest.fn() } as unknown as Logger

      const result = await excludedCourierIds(cacheService, deliveryEventRepository, 'del-redis-down', logger)

      expect(result).toEqual({ all: ['rider-withdrawn'], withdrawn: ['rider-withdrawn'] })
      expect(logger.warn).toHaveBeenCalledTimes(1)
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('del-redis-down'))
    })

    it('rejects (fails closed) when the event trail cannot be read', async () => {
      const cacheService = {
        membersStillCounting: jest.fn().mockResolvedValue(['rider-declined']),
      } as unknown as CacheService
      const deliveryEventRepository = {
        findWithdrawnCourierIds: jest.fn().mockRejectedValue(new Error('DB connection lost')),
      } as unknown as DeliveryEventRepository
      const logger = { warn: jest.fn() } as unknown as Logger

      await expect(excludedCourierIds(cacheService, deliveryEventRepository, 'del-db-down', logger)).rejects.toThrow(
        'DB connection lost'
      )
      // Must not even consult Redis after the trail read fails.
      expect(cacheService.membersStillCounting).not.toHaveBeenCalled()
    })
  })

  describe('DeliveryEventRepository.findWithdrawnCourierIds', () => {
    it('queries only successful OFFER_WITHDRAWN rows with non-null distinct courierId for this delivery', async () => {
      const findMany = jest.fn().mockResolvedValue([
        { courierId: 'rider-A' },
        { courierId: null }, // defensive filter check
        { courierId: 'rider-B' },
      ])
      const prisma = { deliveryEvent: { findMany } } as any
      const repo = new DeliveryEventRepository(prisma)

      const ids = await repo.findWithdrawnCourierIds('del-42')

      expect(findMany).toHaveBeenCalledWith({
        where: {
          deliveryId: 'del-42',
          type: EnumDeliveryEventType.OFFER_WITHDRAWN,
          transitionSuccessful: true,
          courierId: { not: null },
        },
        select: { courierId: true },
        distinct: ['courierId'],
      })
      expect(ids).toEqual(['rider-A', 'rider-B'])
    })

    it('returns an empty array when the delivery has no withdrawn offers', async () => {
      const findMany = jest.fn().mockResolvedValue([])
      const repo = new DeliveryEventRepository({ deliveryEvent: { findMany } } as any)

      await expect(repo.findWithdrawnCourierIds('del-clean')).resolves.toEqual([])
    })
  })

  describe('DeliveryMatchingService call sites (single offer & left-out count)', () => {
    const dummyDelivery = {
      id: 'del-match-1',
      partnerId: 'partner-1',
      courierId: null,
      matchedCourierId: null,
      pickupLocationId: 'loc-p',
      dropoffLocationId: 'loc-d',
      boxUnits: 25,
    }

    const buildMatchingService = (overrides?: {
      skipList?: string[] | Error
      withdrawn?: string[] | Error
      positionMaxAgeMinutes?: number
    }) => {
      const mockCourierDomainService = {
        getByIdOrThrow: jest.fn().mockImplementation(async (id: string) => ({ id, status: EnumCourierStatus.ONLINE })),
      } as unknown as jest.Mocked<CourierDomainService>
      const mockLocationDomainService = {
        getByIdOrThrow: jest.fn().mockImplementation(async (id: string) => (id === 'loc-p' ? pickupLoc : dropoffLoc)),
      } as unknown as jest.Mocked<LocationDomainService>
      const mockCourierMatcherService = {
        findCourierForDelivery: jest.fn(),
      } as unknown as jest.Mocked<CourierMatcherService>
      const mockDeliveryRepository = {
        findByIdOrThrow: jest.fn().mockResolvedValue(dummyDelivery as any),
      } as unknown as jest.Mocked<DeliveryRepository>
      const mockCacheService = {
        membersStillCounting:
          overrides?.skipList instanceof Error
            ? jest.fn().mockRejectedValue(overrides.skipList)
            : jest.fn().mockResolvedValue(overrides?.skipList ?? []),
      } as unknown as jest.Mocked<CacheService>
      const mockCourierRepository = {
        countLeftOutForPosition: jest.fn().mockResolvedValue(2),
      } as unknown as jest.Mocked<CourierRepository>
      const mockConfigDomainService = {
        instanceConfig: {
          getPositionMaxAgeMinutes: jest.fn().mockResolvedValue(overrides?.positionMaxAgeMinutes ?? 10),
          getMaxAssignmentDistanceInKM: jest.fn().mockResolvedValue(20),
        },
      } as unknown as ConfigDomainService
      const mockDeliveryEventRepository = {
        findWithdrawnCourierIds:
          overrides?.withdrawn instanceof Error
            ? jest.fn().mockRejectedValue(overrides.withdrawn)
            : jest.fn().mockResolvedValue(overrides?.withdrawn ?? []),
      } as unknown as jest.Mocked<DeliveryEventRepository>

      const service = new DeliveryMatchingService(
        mockCourierDomainService,
        mockLocationDomainService,
        mockCourierMatcherService,
        mockDeliveryRepository,
        mockCacheService,
        mockCourierRepository,
        mockConfigDomainService,
        mockDeliveryEventRepository
      )

      return {
        service,
        mockCourierMatcherService,
        mockCourierRepository,
        mockDeliveryEventRepository,
      }
    }

    it('passes the union as rejectedCourierIds and trail riders as withdrawnCourierIds even when skip list is empty', async () => {
      // Simulates matching after offerSkipMinutes elapsed or after a Redis restart: skip list is empty,
      // but rider-A is still in the trail from OFFER_WITHDRAWN.
      const { service, mockCourierMatcherService } = buildMatchingService({
        skipList: [],
        withdrawn: ['rider-A'],
      })

      mockCourierMatcherService.findCourierForDelivery.mockImplementation(async (input) => {
        // Nearest ranking would pick rider-A first unless excluded.
        const freeRiders = ['rider-A', 'rider-B'].filter((id) => !input.rejectedCourierIds.includes(id))
        return freeRiders[0] ? { courierId: freeRiders[0], distance: 300 } : null
      })

      const match = await service.findCourierForDelivery('del-match-1')

      expect(mockCourierMatcherService.findCourierForDelivery).toHaveBeenCalledWith(
        expect.objectContaining({
          deliveryId: 'del-match-1',
          rejectedCourierIds: ['rider-A'],
          withdrawnCourierIds: ['rider-A'],
        })
      )
      expect(match?.courier.id).toBe('rider-B')
    })

    it('still excludes withdrawn riders during a Redis outage (skip list throws)', async () => {
      const { service, mockCourierMatcherService } = buildMatchingService({
        skipList: new Error('Redis unreachable'),
        withdrawn: ['rider-A'],
      })
      mockCourierMatcherService.findCourierForDelivery.mockResolvedValueOnce(null)

      const match = await service.findCourierForDelivery('del-match-1')

      expect(mockCourierMatcherService.findCourierForDelivery).toHaveBeenCalledWith(
        expect.objectContaining({
          rejectedCourierIds: ['rider-A'],
          withdrawnCourierIds: ['rider-A'],
        })
      )
      expect(match).toBeUndefined()
    })

    it('makes no matcher call and rejects when the trail read fails', async () => {
      const { service, mockCourierMatcherService } = buildMatchingService({
        skipList: ['rider-declined'],
        withdrawn: new Error('Trail query failed'),
      })

      await expect(service.findCourierForDelivery('del-match-1')).rejects.toThrow('Trail query failed')
      expect(mockCourierMatcherService.findCourierForDelivery).not.toHaveBeenCalled()
    })

    it('countLeftOutForPosition excludes withdrawn riders even when the skip list is empty', async () => {
      const { service, mockCourierRepository } = buildMatchingService({
        skipList: ['rider-declined'],
        withdrawn: ['rider-withdrawn'],
        positionMaxAgeMinutes: 10,
      })

      const count = await service.countLeftOutForPosition('del-match-1')

      expect(count).toBe(2)
      expect(mockCourierRepository.countLeftOutForPosition).toHaveBeenCalledWith(
        expect.objectContaining({
          excludeCourierIds: expect.arrayContaining(['rider-declined', 'rider-withdrawn']),
        })
      )
    })

    it('countLeftOutForPosition excludes withdrawn riders when Redis is down and returns 0 when trail fails', async () => {
      const redisDown = buildMatchingService({
        skipList: new Error('Redis down'),
        withdrawn: ['rider-withdrawn'],
      })
      await redisDown.service.countLeftOutForPosition('del-match-1')
      expect(redisDown.mockCourierRepository.countLeftOutForPosition).toHaveBeenCalledWith(
        expect.objectContaining({ excludeCourierIds: ['rider-withdrawn'] })
      )

      const trailDown = buildMatchingService({
        withdrawn: new Error('DB down'),
      })
      await expect(trailDown.service.countLeftOutForPosition('del-match-1')).resolves.toBe(0)
      expect(trailDown.mockCourierRepository.countLeftOutForPosition).not.toHaveBeenCalled()
    })
  })

  describe('TwoOrderService call sites (stack pairing & add-on)', () => {
    const makeDelivery = (id: string): DeliveryEntity =>
      new DeliveryEntity({
        id,
        partnerId: 'partner-1',
        pickupLocationId: 'loc-p',
        dropoffLocationId: 'loc-d',
        status: EnumDeliveryStatus.ASSIGNING_COURIER,
        boxUnits: 30,
        orderReference: `ref-${id}`,
        legCount: null,
        foodReadyAt: null,
        readyAt: null,
      } as any)

    const makeDeliveryWithLocs = (id: string, extra: Record<string, unknown> = {}): DeliveryWithLocationsEntity =>
      new DeliveryWithLocationsEntity({
        id,
        partnerId: 'partner-1',
        pickupLocationId: 'loc-p',
        dropoffLocationId: 'loc-d',
        pickupLocation: pickupLoc,
        dropoffLocation: dropoffLoc,
        status: EnumDeliveryStatus.ASSIGNING_COURIER,
        boxUnits: 30,
        orderReference: `ref-${id}`,
        foodReadyAt: null,
        readyAt: null,
        ...extra,
      } as any)

    it('findStackPartner skips a candidate delivery the rider was withdrawn from even when the skip list is empty', async () => {
      const first = makeDelivery('del-first')
      const withdrawnCand = makeDelivery('del-withdrawn-cand')
      const cleanCand = makeDelivery('del-clean-cand')

      const mockConfigService = {
        instanceConfig: {
          getStackingEnabled: jest.fn().mockResolvedValue(true),
          getTwoOrderPolicy: jest.fn().mockResolvedValue(EnumTwoOrderPolicy.WHENEVER_FITS),
          getTwoOrderDelayLimitMinutes: jest.fn().mockResolvedValue(10),
          getMaxAssignmentDistance: jest.fn().mockResolvedValue(5),
        },
      }
      const mockDeliveryRepo = {
        findStackPartnerCandidates: jest.fn().mockResolvedValue([withdrawnCand, cleanCand]),
        findByIdOrThrowWithLocations: jest.fn().mockImplementation(async (id: string) => makeDeliveryWithLocs(id)),
      }
      const mockDeliveryEventRepo = {
        findLatestOfTypes: jest.fn(),
        // Rider A was withdrawn from withdrawnCand, never from cleanCand.
        findWithdrawnCourierIds: jest
          .fn()
          .mockImplementation(async (id: string) => (id === 'del-withdrawn-cand' ? ['rider-A'] : [])),
      }
      const mockCourierRepo = {
        heldDeliveryCount: jest.fn().mockResolvedValue(0),
        heldBoxUnits: jest.fn().mockResolvedValue(0),
        getCurrentLocation: jest.fn().mockResolvedValue(riderLoc),
      }
      const mockCacheService = {
        get: jest.fn().mockResolvedValue(null),
        // Redis skip list is empty (skip window expired or Redis flushed).
        membersStillCounting: jest.fn().mockResolvedValue([]),
      }
      const mockOsrmService = {
        getDurationMatrix: jest.fn().mockResolvedValue([
          [0, 60, 70, 150, 180],
          [60, 0, 20, 100, 140],
          [70, 20, 0, 120, 110],
          [150, 100, 120, 0, 80],
          [180, 140, 110, 80, 0],
        ]),
      }

      const service = new TwoOrderService(
        mockConfigService as unknown as ConfigDomainService,
        mockDeliveryRepo as unknown as DeliveryRepository,
        mockDeliveryEventRepo as unknown as DeliveryEventRepository,
        mockCourierRepo as unknown as CourierRepository,
        mockCacheService as unknown as CacheService,
        mockOsrmService as unknown as OsrmRoutingService
      )

      const plan = await service.findStackPartner(first, 'rider-A', async () => true)

      expect(plan).not.toBeNull()
      expect(plan?.partner.id).toBe('del-clean-cand')
      expect(mockDeliveryEventRepo.findWithdrawnCourierIds).toHaveBeenCalledWith('del-withdrawn-cand')
      expect(mockDeliveryEventRepo.findWithdrawnCourierIds).toHaveBeenCalledWith('del-clean-cand')
    })

    it('findStackPartner returns null when the only candidate has a trail read failure (fails closed)', async () => {
      const first = makeDelivery('del-first')
      const cand = makeDelivery('del-cand')

      const service = new TwoOrderService(
        {
          instanceConfig: {
            getStackingEnabled: jest.fn().mockResolvedValue(true),
            getTwoOrderPolicy: jest.fn().mockResolvedValue(EnumTwoOrderPolicy.WHENEVER_FITS),
            getTwoOrderDelayLimitMinutes: jest.fn().mockResolvedValue(10),
            getMaxAssignmentDistance: jest.fn().mockResolvedValue(5),
          },
        } as unknown as ConfigDomainService,
        {
          findStackPartnerCandidates: jest.fn().mockResolvedValue([cand]),
          findByIdOrThrowWithLocations: jest.fn().mockImplementation(async (id: string) => makeDeliveryWithLocs(id)),
        } as unknown as DeliveryRepository,
        {
          findLatestOfTypes: jest.fn(),
          findWithdrawnCourierIds: jest.fn().mockRejectedValue(new Error('DB trail error')),
        } as unknown as DeliveryEventRepository,
        {
          heldDeliveryCount: jest.fn().mockResolvedValue(0),
          heldBoxUnits: jest.fn().mockResolvedValue(0),
          getCurrentLocation: jest.fn().mockResolvedValue(riderLoc),
        } as unknown as CourierRepository,
        {
          get: jest.fn().mockResolvedValue(null),
          membersStillCounting: jest.fn().mockResolvedValue([]),
        } as unknown as CacheService,
        { getDurationMatrix: jest.fn() } as unknown as OsrmRoutingService
      )

      const plan = await service.findStackPartner(first, 'rider-A', async () => true)

      expect(plan).toBeNull()
    })

    it('findAddOn passes withdrawn riders in excludeCourierIds even when skip list is empty or Redis is down', async () => {
      const delivery = makeDelivery('del-addon-1')
      const mockCourierRepo = {
        findAddOnCandidates: jest.fn().mockResolvedValue([]),
      }
      const mockDeliveryEventRepo = {
        findWithdrawnCourierIds: jest.fn().mockResolvedValue(['rider-withdrawn']),
      }
      const mockCacheService = {
        membersStillCounting: jest.fn().mockRejectedValue(new Error('Redis down')),
      }
      const service = new TwoOrderService(
        {
          instanceConfig: {
            getAddOnOffersEnabled: jest.fn().mockResolvedValue(true),
            getTwoOrderPolicy: jest.fn().mockResolvedValue(EnumTwoOrderPolicy.WHENEVER_FITS),
            getTwoOrderDelayLimitMinutes: jest.fn().mockResolvedValue(10),
            getAddOnMoment: jest.fn().mockResolvedValue(EnumAddOnMoment.BEFORE_PICKUP),
            getMaxAssignmentDistanceInKM: jest.fn().mockResolvedValue(5),
            getPositionMaxAgeMinutes: jest.fn().mockResolvedValue(0),
            getCourierMatcherTypeSetting: jest.fn().mockResolvedValue(EnumCourierMatcherType.FAIRNESS),
          },
        } as unknown as ConfigDomainService,
        {
          findByIdOrThrowWithLocations: jest.fn().mockResolvedValue(makeDeliveryWithLocs('del-addon-1')),
        } as unknown as DeliveryRepository,
        mockDeliveryEventRepo as unknown as DeliveryEventRepository,
        mockCourierRepo as unknown as CourierRepository,
        mockCacheService as unknown as CacheService,
        { getDurationAndDistanceMatrix: jest.fn() } as unknown as OsrmRoutingService
      )

      await service.findAddOn(delivery, true, async () => true)

      expect(mockDeliveryEventRepo.findWithdrawnCourierIds).toHaveBeenCalledWith('del-addon-1')
      expect(mockCourierRepo.findAddOnCandidates).toHaveBeenCalledWith(
        expect.objectContaining({
          excludeCourierIds: ['rider-withdrawn'],
        }),
        5,
        expect.any(Array)
      )
    })

    it('findAddOn returns null and never queries candidates when trail read fails', async () => {
      const delivery = makeDelivery('del-addon-fail')
      const mockCourierRepo = { findAddOnCandidates: jest.fn() }
      const service = new TwoOrderService(
        {
          instanceConfig: {
            getAddOnOffersEnabled: jest.fn().mockResolvedValue(true),
            getTwoOrderPolicy: jest.fn().mockResolvedValue(EnumTwoOrderPolicy.WHENEVER_FITS),
            getTwoOrderDelayLimitMinutes: jest.fn().mockResolvedValue(10),
            getAddOnMoment: jest.fn().mockResolvedValue(EnumAddOnMoment.BEFORE_PICKUP),
            getMaxAssignmentDistanceInKM: jest.fn().mockResolvedValue(5),
            getPositionMaxAgeMinutes: jest.fn().mockResolvedValue(0),
            getCourierMatcherTypeSetting: jest.fn().mockResolvedValue(EnumCourierMatcherType.FAIRNESS),
          },
        } as unknown as ConfigDomainService,
        {
          findByIdOrThrowWithLocations: jest.fn().mockResolvedValue(makeDeliveryWithLocs('del-addon-fail')),
        } as unknown as DeliveryRepository,
        {
          findWithdrawnCourierIds: jest.fn().mockRejectedValue(new Error('Trail read failed')),
        } as unknown as DeliveryEventRepository,
        mockCourierRepo as unknown as CourierRepository,
        { membersStillCounting: jest.fn().mockResolvedValue([]) } as unknown as CacheService,
        { getDurationAndDistanceMatrix: jest.fn() } as unknown as OsrmRoutingService
      )

      await expect(service.findAddOn(delivery, true, async () => true)).resolves.toBeNull()
      expect(mockCourierRepo.findAddOnCandidates).not.toHaveBeenCalled()
    })
  })

  describe('StaticCourierMatcherService honours withdrawnCourierIds (AC-1)', () => {
    const matcher = new StaticCourierMatcherService()
    const testRiderId = StaticCourierMatcherService.getStaticCourierId()
    const baseInput = {
      deliveryId: 'del-static',
      pickupLocation: pickupLoc,
      dropoffLocation: dropoffLoc,
    }

    it('returns null when its test rider (testing-courier) is in withdrawnCourierIds', async () => {
      const result = await matcher.findCourierForDelivery({
        ...baseInput,
        rejectedCourierIds: [testRiderId],
        withdrawnCourierIds: [testRiderId],
      })

      expect(result).toBeNull()
    })

    it('still returns its test rider when they are only on rejectedCourierIds (skip list / decline), not withdrawn', async () => {
      const result = await matcher.findCourierForDelivery({
        ...baseInput,
        rejectedCourierIds: [testRiderId],
        withdrawnCourierIds: [],
      })

      expect(result).toMatchObject({
        courierId: testRiderId,
        distance: 1,
      })
    })

    it('still returns its test rider when another rider was withdrawn', async () => {
      const result = await matcher.findCourierForDelivery({
        ...baseInput,
        rejectedCourierIds: ['other-rider'],
        withdrawnCourierIds: ['other-rider'],
      })

      expect(result).toMatchObject({
        courierId: testRiderId,
        distance: 1,
      })
    })
  })

  describe('offerOrWait fails closed and arms backstop retry when trail read throws (AC-1)', () => {
    it('makes no offer and schedules no-courier retry when findCourierForDelivery rejects on trail read error', async () => {
      const scheduleNoCourierRetry = jest.fn().mockResolvedValue(undefined)
      const deliveryRepository = {
        updateIfMatches: jest.fn(),
      }
      const deliveryMatchingService = {
        findCourierForDelivery: jest.fn().mockRejectedValue(new Error('DB trail read failed')),
      }
      const dispatchStopRepository = {
        findOn: jest.fn().mockResolvedValue(null),
      }
      // Minimal DeliveryEventService with only the collaborators offerOrWait exercises.
      const eventService = Object.create(DeliveryEventService.prototype)
      eventService.logger = { error: jest.fn(), log: jest.fn(), warn: jest.fn(), debug: jest.fn() }
      eventService.dispatchStopRepository = dispatchStopRepository
      eventService.deliveryMatchingService = deliveryMatchingService
      eventService.deliveryRepository = deliveryRepository
      eventService.scheduleNoCourierRetry = scheduleNoCourierRetry

      await eventService.offerOrWait('del-trail-err')

      expect(deliveryRepository.updateIfMatches).not.toHaveBeenCalled()
      expect(scheduleNoCourierRetry).toHaveBeenCalledWith('del-trail-err')
    })
  })

  describe('Admin hand offer and reassign to a withdrawn rider remain allowed (AC-1)', () => {
    it('allows an admin hand offer (ACCEPTED) to a rider previously withdrawn, without clearing the trail', async () => {
      const delivery = {
        id: 'del-hand-1',
        status: EnumDeliveryStatus.ASSIGNING_COURIER,
        matchedCourierId: null,
        courierId: null,
        boxUnits: 25,
      }
      const deliveryEventService = {
        refuseIfCourierDeactivated: jest.fn().mockResolvedValue(undefined),
        refuseIfCourierOffline: jest.fn().mockResolvedValue(undefined),
        refuseIfCourierInSos: jest.fn().mockResolvedValue(undefined),
        refuseIfCourierHoldsSiblingLeg: jest.fn().mockResolvedValue(undefined),
        refuseIfCourierHoldsTwo: jest.fn().mockResolvedValue(undefined),
        offerDeliveryToCourierAsAdmin: jest.fn().mockResolvedValue({ heldUnits: 0, deliveryUnits: 25 }),
      }
      const deliveryDomainService = Object.create(DeliveryDomainService.prototype)
      deliveryDomainService.deliveryEventService = deliveryEventService
      deliveryDomainService.getByIdOrThrow = jest.fn().mockResolvedValue(delivery)
      deliveryDomainService.refuseBoxOverCapacityUnlessConfirmed = jest.fn().mockResolvedValue(undefined)
      deliveryDomainService.logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() }

      await deliveryDomainService.submitDeliveryEvent(
        {
          deliveryId: 'del-hand-1',
          eventType: EnumDeliveryEventType.ACCEPTED,
          courierId: 'rider-previously-withdrawn',
        },
        'Admin override',
        { id: 'admin-1', email: 'a@coop.gr', username: 'admin' }
      )

      expect(deliveryEventService.offerDeliveryToCourierAsAdmin).toHaveBeenCalledWith(
        'del-hand-1',
        'rider-previously-withdrawn',
        'Admin override',
        false,
        'admin-1'
      )
    })

    it('allows an admin reassign to a rider previously withdrawn without consulting excludedCourierIds', async () => {
      const delivery = {
        id: 'del-reassign-1',
        status: EnumDeliveryStatus.ACCEPTED,
        courierId: 'rider-old',
        boxUnits: 25,
        totalCompensation: 300,
        currencyCode: 'EUR',
      }
      const deliveryEventService = {
        refuseIfDispatchStopped: jest.fn().mockResolvedValue(undefined),
        refuseIfCourierDeactivated: jest.fn().mockResolvedValue(undefined),
        refuseIfCourierOffline: jest.fn().mockResolvedValue(undefined),
        refuseIfCourierInSos: jest.fn().mockResolvedValue(undefined),
        refuseIfCourierHoldsSiblingLeg: jest.fn().mockResolvedValue(undefined),
        refuseIfCourierHoldsTwo: jest.fn().mockResolvedValue(undefined),
        processDeliveryEvent: jest.fn().mockResolvedValue(undefined),
        hasSuccessfulReassignedWithMessage: jest.fn().mockResolvedValue(true),
      }
      const deliveryRepository = {
        findByIdOrThrow: jest.fn().mockResolvedValue(delivery),
      }
      const courierRepository = {
        findByIdOrThrow: jest.fn().mockResolvedValue({ id: 'rider-withdrawn-before', status: EnumCourierStatus.ONLINE }),
      }
      const deliveryDomainService = Object.create(DeliveryDomainService.prototype)
      deliveryDomainService.deliveryEventService = deliveryEventService
      deliveryDomainService.deliveryRepository = deliveryRepository
      deliveryDomainService.courierRepository = courierRepository
      deliveryDomainService.refuseBoxOverCapacityUnlessConfirmed = jest.fn().mockResolvedValue(null)
      deliveryDomainService.addCourierToRejectedList = jest.fn().mockResolvedValue({ key: 'k', member: 'm' })
      deliveryDomainService.configDomainService = {
        instanceConfig: {
          getReassignmentPayoutDefaultPolicy: jest.fn().mockResolvedValue('FULL_COMPENSATION'),
          getReassignmentPayoutPolicies: jest.fn().mockResolvedValue({ FULL_COMPENSATION: 100 }),
        },
      }
      deliveryDomainService.courierCompensationRepository = {
        create: jest.fn().mockResolvedValue({ id: 'comp-1', amount: 300 }),
      }
      deliveryDomainService.logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() }

      await deliveryDomainService.reassignDelivery(
        'del-reassign-1',
        'rider-withdrawn-before',
        'FULL_COMPENSATION',
        'Nearest rider back online',
        { admin: { id: 'admin-1', email: 'a@coop.gr', username: 'admin' } }
      )

      expect(deliveryEventService.processDeliveryEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          deliveryId: 'del-reassign-1',
          type: EnumDeliveryEventType.REASSIGNED,
          droppedCourierId: 'rider-old',
          courierId: 'rider-withdrawn-before',
          source: EnumDeliveryEventSource.OPENCOURIER,
        })
      )
    })
  })
})

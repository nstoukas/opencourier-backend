import { ConfigService } from '@nestjs/config'
import { EnumDeliveryEventType, EnumDeliveryStatus } from '@prisma/types'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { DeliveryEntity } from 'src/domains/delivery/entities/delivery.entity'
import { DeliveryNotFoundException, DeliveryOfferAlreadyMatchedException } from 'src/errors'
import { BullMQService } from 'src/integrations/bullMQ/bullMQ.service'
import { CourierCompensationRepository } from 'src/persistence/repositories/courier-compensation.repository'
import { CourierRepository } from 'src/persistence/repositories/courier.repository'
import { DeliveryEventRepository } from 'src/persistence/repositories/delivery-event.repository'
import { DeliveryRepository } from 'src/persistence/repositories/delivery.repository'
import { DispatchStopRepository } from 'src/persistence/repositories/dispatch-stop.repository'
import { OfferReasonRepository } from 'src/persistence/repositories/offer-reason.repository'
import { PartnerChargeRepository } from 'src/persistence/repositories/partner-charge.repository'
import { RemovalRequestRepository } from 'src/persistence/repositories/removal-request.repository'
import { CacheService } from 'src/services/cache/cache.service'
import { DeliveryCalculationService } from 'src/services/delivery-calculation/delivery-calculation.service'
import { DeliveryMatchingService } from 'src/services/delivery-matching/delivery-matching.service'
import { OsrmRoutingService } from 'src/services/osrm/osrm-routing.service'
import { PartnerWebhookService } from 'src/services/partner-webhooks/partner-webhooks.service'
import { OfferPushService } from 'src/services/pushNotification/offer-push.service'
import { TaskBusScheduler } from 'src/services/taskBus/models/TaskBusScheduler'
import { TaskBusService } from 'src/services/taskBus/taskBus.service'
import { WebsocketDispatcher } from 'src/services/websocket/models/WebsocketDispatcher'
import { EnumCourierMatcherType } from 'src/shared-types/courier-matching'
import { DeliveryEventService, noCourierRetryJobIdPrefix } from './delivery-event.service'

// Scope row 203 (GA): when offerToNextCourier throws DeliveryOfferAlreadyMatchedException,
// matchWaitingDeliveries moves on to the next waiting delivery quietly (no error log) and
// handleNoCourierRetryJob stops quietly (no error log, no retry job re-armed).
// Any other error is handled as before, and offerWaitingDeliveryNow still answers its 400.
describe('Row 203: matchWaitingDeliveries and handleNoCourierRetryJob stay quiet when already offered', () => {
  const retrySeconds = 30

  let service: DeliveryEventService
  let eventLoggerErrorSpy: jest.SpyInstance

  let mockConfigService: { get: jest.Mock }
  let mockWebsocketDispatcher: {
    sendOfferToCourier: jest.Mock
    sendOfferEnded: jest.Mock
  }
  let mockCourierRepository: {
    findById: jest.Mock
    findByIdOrThrow: jest.Mock
    hasActiveSos: jest.Mock
    clearLocationIfOfflineAndFree: jest.Mock
  }
  let mockDeliveryRepository: {
    findById: jest.Mock
    findByIdOrThrow: jest.Mock
    update: jest.Mock
    updateIfMatches: jest.Mock
    claimOfferWithinBox: jest.Mock
    findLateOffers: jest.Mock
    findWaitingForCourier: jest.Mock
    findIdsWaitingForCourierOldestFirst: jest.Mock
  }
  let mockDeliveryEventRepository: {
    create: jest.Mock
    findLatestOfTypes: jest.Mock
    findNewestCreatedAtByDelivery: jest.Mock
  }
  let mockTaskScheduler: { schedule: jest.Mock }
  let mockTaskBusService: { registerTaskHandler: jest.Mock; scheduleTask: jest.Mock }
  let mockPartnerWebhookService: {
    sendWebhookForEvent: jest.Mock
    sendDeliveryUpdatePartnerWebhook: jest.Mock
  }
  let mockDeliveryMatchingService: { findCourierForDelivery: jest.Mock }
  let mockDeliveryCalculationService: { calculateDeliveryAmountsForMatchedCourier: jest.Mock }
  let mockBullMQService: {
    addJob: jest.Mock
    addRepeatableJob: jest.Mock
    removeDelayedJobsWithIdPrefix: jest.Mock
    findPendingJobIds: jest.Mock
  }
  let mockConfigDomainService: {
    instanceConfig: {
      getOfferExpiryEnabled: jest.Mock
      getOfferTimingEnabled: jest.Mock
      getOfferExpirySeconds: jest.Mock
      getNoCourierRetrySeconds: jest.Mock
      getAddOnOffersEnabled: jest.Mock
    }
  }
  let mockCacheService: { getOrDefault: jest.Mock; save: jest.Mock }
  let mockOfferPushService: { newOffer: jest.Mock; offerEnded: jest.Mock }
  let mockDispatchStopRepository: { findOn: jest.Mock }
  let mockOsrmRoutingService: { getRoute: jest.Mock }
  let mockCourierCompensationRepository: Record<string, jest.Mock>
  let mockPartnerChargeRepository: Record<string, jest.Mock>
  let mockRemovalRequestRepository: { closeOpenForDelivery: jest.Mock }
  let mockOfferReasonRepository: { create: jest.Mock }

  const matchReason = { strategy: EnumCourierMatcherType.NEAREST_COURIER, values: {} }

  const makeDelivery = (id: string, overrides: Partial<DeliveryEntity> = {}): DeliveryEntity =>
    new DeliveryEntity({
      id,
      partnerId: 'partner-1',
      pickupLocationId: 'loc-pickup-1',
      dropoffLocationId: `loc-dropoff-${id}`,
      status: EnumDeliveryStatus.ASSIGNING_COURIER,
      matchedCourierId: null,
      courierId: null,
      offeredAt: null,
      offerExpiresAt: null,
      totalCost: 500,
      totalCompensation: 400,
      fee: 100,
      feePercentage: 20,
      currencyCode: 'EUR',
      createdAt: new Date('2026-12-03T11:00:00.000Z'),
      updatedAt: new Date('2026-12-03T11:00:00.000Z'),
      ...overrides,
    } as any)

  beforeEach(() => {
    mockConfigService = { get: jest.fn() }
    mockWebsocketDispatcher = {
      sendOfferToCourier: jest.fn().mockResolvedValue(undefined),
      sendOfferEnded: jest.fn().mockResolvedValue(undefined),
    }
    mockCourierRepository = {
      findById: jest.fn().mockImplementation((id: string) => Promise.resolve({ id, userId: `user-${id}` })),
      findByIdOrThrow: jest.fn().mockImplementation((id: string) => Promise.resolve({ id, userId: `user-${id}` })),
      hasActiveSos: jest.fn().mockResolvedValue(false),
      clearLocationIfOfflineAndFree: jest.fn().mockResolvedValue(undefined),
    }
    mockDeliveryRepository = {
      findById: jest.fn().mockImplementation((id: string) => Promise.resolve(makeDelivery(id))),
      findByIdOrThrow: jest.fn().mockImplementation((id: string) => Promise.resolve(makeDelivery(id))),
      update: jest.fn(),
      updateIfMatches: jest.fn().mockResolvedValue(true),
      claimOfferWithinBox: jest.fn().mockResolvedValue('CLAIMED'),
      findLateOffers: jest.fn().mockResolvedValue([]),
      findWaitingForCourier: jest.fn().mockResolvedValue([]),
      findIdsWaitingForCourierOldestFirst: jest.fn().mockResolvedValue([]),
    }
    mockDeliveryEventRepository = {
      create: jest.fn().mockImplementation((event) => Promise.resolve({ id: 'evt-1', ...event })),
      findLatestOfTypes: jest.fn().mockResolvedValue(null),
      findNewestCreatedAtByDelivery: jest.fn().mockResolvedValue(new Map<string, Date>()),
    }
    mockTaskScheduler = { schedule: jest.fn().mockResolvedValue(undefined) }
    mockTaskBusService = {
      registerTaskHandler: jest.fn(),
      scheduleTask: jest.fn().mockResolvedValue(undefined),
    }
    mockPartnerWebhookService = {
      sendWebhookForEvent: jest.fn().mockResolvedValue(undefined),
      sendDeliveryUpdatePartnerWebhook: jest.fn().mockResolvedValue(undefined),
    }
    mockDeliveryMatchingService = {
      findCourierForDelivery: jest.fn(),
    }
    mockDeliveryCalculationService = {
      calculateDeliveryAmountsForMatchedCourier: jest.fn().mockResolvedValue({
        totalCost: 500,
        totalCompensation: 400,
        fee: 100,
        feePercentage: 20,
      }),
    }
    mockBullMQService = {
      addJob: jest.fn().mockResolvedValue(undefined),
      addRepeatableJob: jest.fn().mockResolvedValue(undefined),
      removeDelayedJobsWithIdPrefix: jest.fn().mockResolvedValue(undefined),
      findPendingJobIds: jest.fn().mockResolvedValue([]),
    }
    mockConfigDomainService = {
      instanceConfig: {
        getOfferExpiryEnabled: jest.fn().mockResolvedValue(false),
        getOfferTimingEnabled: jest.fn().mockResolvedValue(false),
        getOfferExpirySeconds: jest.fn().mockResolvedValue(60),
        getNoCourierRetrySeconds: jest.fn().mockResolvedValue(retrySeconds),
        getAddOnOffersEnabled: jest.fn().mockResolvedValue(false),
      },
    }
    mockCacheService = {
      getOrDefault: jest.fn().mockResolvedValue([]),
      save: jest.fn().mockResolvedValue(undefined),
    }
    mockOfferPushService = {
      newOffer: jest.fn().mockResolvedValue(undefined),
      offerEnded: jest.fn().mockResolvedValue(undefined),
    }
    mockDispatchStopRepository = {
      findOn: jest.fn().mockResolvedValue(null),
    }
    mockOsrmRoutingService = { getRoute: jest.fn() }
    mockCourierCompensationRepository = {}
    mockPartnerChargeRepository = {}
    mockRemovalRequestRepository = {
      closeOpenForDelivery: jest.fn().mockResolvedValue(undefined),
    }
    mockOfferReasonRepository = {
      create: jest.fn().mockResolvedValue(undefined),
    }

    service = new DeliveryEventService(
      mockConfigService as unknown as ConfigService,
      mockWebsocketDispatcher as unknown as WebsocketDispatcher,
      mockCourierRepository as unknown as CourierRepository,
      mockDeliveryRepository as unknown as DeliveryRepository,
      mockDeliveryEventRepository as unknown as DeliveryEventRepository,
      mockTaskScheduler as unknown as TaskBusScheduler,
      mockTaskBusService as unknown as TaskBusService,
      mockPartnerWebhookService as unknown as PartnerWebhookService,
      mockDeliveryMatchingService as unknown as DeliveryMatchingService,
      mockDeliveryCalculationService as unknown as DeliveryCalculationService,
      mockBullMQService as unknown as BullMQService,
      mockConfigDomainService as unknown as ConfigDomainService,
      mockCacheService as unknown as CacheService,
      mockOfferPushService as unknown as OfferPushService,
      mockDispatchStopRepository as unknown as DispatchStopRepository,
      mockOsrmRoutingService as unknown as OsrmRoutingService,
      mockCourierCompensationRepository as unknown as CourierCompensationRepository,
      mockPartnerChargeRepository as unknown as PartnerChargeRepository,
      mockRemovalRequestRepository as unknown as RemovalRequestRepository,
      mockOfferReasonRepository as unknown as OfferReasonRepository
    )

    // Spy on the private NestJS Logger instance so tests assert error logging directly.
    eventLoggerErrorSpy = jest.spyOn((service as any).logger, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  // ---------------------------------------------------------------------------
  // 1. matchWaitingDeliveries
  // ---------------------------------------------------------------------------
  describe('matchWaitingDeliveries', () => {
    it('moves on to the next waiting delivery without logging an error when the first was already offered', async () => {
      mockDeliveryRepository.findIdsWaitingForCourierOldestFirst.mockResolvedValueOnce([
        'del-already-offered',
        'del-next',
        'del-third',
      ])

      mockDeliveryMatchingService.findCourierForDelivery
        .mockRejectedValueOnce(
          new DeliveryOfferAlreadyMatchedException('Delivery del-already-offered is already offered to courier-1')
        )
        .mockResolvedValueOnce({
          courier: { id: 'courier-2', userId: 'user-courier-2' },
          delivery: makeDelivery('del-next'),
          reason: matchReason,
        })

      await expect(service.matchWaitingDeliveries()).resolves.toBeUndefined()

      expect(eventLoggerErrorSpy).not.toHaveBeenCalled()
      // Continued past del-already-offered, offered del-next, and stopped (one offer per rider coming free).
      expect(mockDeliveryMatchingService.findCourierForDelivery).toHaveBeenCalledTimes(2)
      expect(mockDeliveryMatchingService.findCourierForDelivery).toHaveBeenNthCalledWith(1, 'del-already-offered')
      expect(mockDeliveryMatchingService.findCourierForDelivery).toHaveBeenNthCalledWith(2, 'del-next')
      expect(mockDeliveryEventRepository.create).toHaveBeenCalledTimes(1)
      expect(mockDeliveryEventRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          deliveryId: 'del-next',
          type: EnumDeliveryEventType.OFFERED,
        })
      )
      expect(mockBullMQService.addJob).not.toHaveBeenCalled()
    })

    it('finishes quietly with no error log when every waiting delivery was already held or offered', async () => {
      mockDeliveryRepository.findIdsWaitingForCourierOldestFirst.mockResolvedValueOnce([
        'del-offered',
        'del-accepted',
      ])

      mockDeliveryMatchingService.findCourierForDelivery
        .mockRejectedValueOnce(
          new DeliveryOfferAlreadyMatchedException('Delivery del-offered is already offered to courier-1')
        )
        .mockRejectedValueOnce(
          new DeliveryOfferAlreadyMatchedException('Delivery del-accepted already matched to courier courier-2')
        )

      await expect(service.matchWaitingDeliveries()).resolves.toBeUndefined()

      expect(mockDeliveryMatchingService.findCourierForDelivery).toHaveBeenCalledTimes(2)
      expect(eventLoggerErrorSpy).not.toHaveBeenCalled()
      expect(mockDeliveryEventRepository.create).not.toHaveBeenCalled()
      expect(mockBullMQService.addJob).not.toHaveBeenCalled()
    })

    it('still logs an error and moves on when offering a waiting delivery fails with a plain Error', async () => {
      mockDeliveryRepository.findIdsWaitingForCourierOldestFirst.mockResolvedValueOnce(['del-err', 'del-ok'])

      mockDeliveryMatchingService.findCourierForDelivery
        .mockRejectedValueOnce(new Error('Database connection lost'))
        .mockResolvedValueOnce({
          courier: { id: 'courier-1', userId: 'user-courier-1' },
          delivery: makeDelivery('del-ok'),
          reason: matchReason,
        })

      await expect(service.matchWaitingDeliveries()).resolves.toBeUndefined()

      expect(eventLoggerErrorSpy).toHaveBeenCalledTimes(1)
      expect(eventLoggerErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining('Offering waiting delivery del-err failed'),
        expect.anything()
      )
      expect(mockDeliveryEventRepository.create).toHaveBeenCalledTimes(1)
      expect(mockDeliveryEventRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          deliveryId: 'del-ok',
          type: EnumDeliveryEventType.OFFERED,
        })
      )
    })

    it('still logs an error when offering a waiting delivery fails with another ApiException (DeliveryNotFoundException)', async () => {
      mockDeliveryRepository.findIdsWaitingForCourierOldestFirst.mockResolvedValueOnce(['del-missing'])

      mockDeliveryMatchingService.findCourierForDelivery.mockRejectedValueOnce(
        new DeliveryNotFoundException('Delivery del-missing not found')
      )

      await expect(service.matchWaitingDeliveries()).resolves.toBeUndefined()

      expect(eventLoggerErrorSpy).toHaveBeenCalledTimes(1)
      expect(eventLoggerErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining('Offering waiting delivery del-missing failed'),
        expect.anything()
      )
      expect(mockDeliveryEventRepository.create).not.toHaveBeenCalled()
    })

    it('happy path: offers the oldest waiting delivery, records OFFERED, and stops after one offer', async () => {
      mockDeliveryRepository.findIdsWaitingForCourierOldestFirst.mockResolvedValueOnce(['del-oldest', 'del-newer'])

      mockDeliveryMatchingService.findCourierForDelivery.mockResolvedValueOnce({
        courier: { id: 'courier-1', userId: 'user-courier-1' },
        delivery: makeDelivery('del-oldest'),
        reason: matchReason,
      })

      await expect(service.matchWaitingDeliveries()).resolves.toBeUndefined()

      expect(eventLoggerErrorSpy).not.toHaveBeenCalled()
      expect(mockDeliveryMatchingService.findCourierForDelivery).toHaveBeenCalledTimes(1)
      expect(mockDeliveryMatchingService.findCourierForDelivery).toHaveBeenCalledWith('del-oldest')
      expect(mockDeliveryEventRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          deliveryId: 'del-oldest',
          type: EnumDeliveryEventType.OFFERED,
        })
      )
    })
  })

  // ---------------------------------------------------------------------------
  // 2. handleNoCourierRetryJob
  // ---------------------------------------------------------------------------
  describe('handleNoCourierRetryJob', () => {
    it('stops quietly with no error log and no retry job when the order was offered between pre-check and matcher', async () => {
      // Pre-check sees the delivery still waiting, then another path offers it before the matcher reads.
      mockDeliveryRepository.findById.mockResolvedValueOnce(makeDelivery('del-race-offered'))
      mockDeliveryMatchingService.findCourierForDelivery.mockRejectedValueOnce(
        new DeliveryOfferAlreadyMatchedException('Delivery del-race-offered is already offered to courier-1')
      )

      await expect(service.handleNoCourierRetryJob({ deliveryId: 'del-race-offered' })).resolves.toBeUndefined()

      expect(eventLoggerErrorSpy).not.toHaveBeenCalled()
      expect(mockBullMQService.addJob).not.toHaveBeenCalled()
      expect(mockBullMQService.removeDelayedJobsWithIdPrefix).not.toHaveBeenCalled()
      expect(mockDeliveryEventRepository.create).not.toHaveBeenCalled()
      expect(mockDeliveryRepository.claimOfferWithinBox).not.toHaveBeenCalled()
      expect(mockDeliveryRepository.update).not.toHaveBeenCalled()
      expect(mockDeliveryRepository.updateIfMatches).not.toHaveBeenCalled()
    })

    it('stops quietly with no error log and no retry job when the order was taken (matched to courier) between pre-check and matcher', async () => {
      mockDeliveryRepository.findById.mockResolvedValueOnce(makeDelivery('del-race-held'))
      mockDeliveryMatchingService.findCourierForDelivery.mockRejectedValueOnce(
        new DeliveryOfferAlreadyMatchedException('Delivery del-race-held already matched to courier courier-2')
      )

      await expect(service.handleNoCourierRetryJob({ deliveryId: 'del-race-held' })).resolves.toBeUndefined()

      expect(eventLoggerErrorSpy).not.toHaveBeenCalled()
      expect(mockBullMQService.addJob).not.toHaveBeenCalled()
      expect(mockBullMQService.removeDelayedJobsWithIdPrefix).not.toHaveBeenCalled()
      expect(mockDeliveryEventRepository.create).not.toHaveBeenCalled()
    })

    it('still logs an error and re-arms the retry job when the matcher fails with a plain Error', async () => {
      mockDeliveryRepository.findById.mockResolvedValueOnce(makeDelivery('del-retry-err'))
      mockDeliveryMatchingService.findCourierForDelivery.mockRejectedValueOnce(new Error('Transient database error'))

      await expect(service.handleNoCourierRetryJob({ deliveryId: 'del-retry-err' })).resolves.toBeUndefined()

      expect(eventLoggerErrorSpy).toHaveBeenCalledTimes(1)
      expect(eventLoggerErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining('Retrying delivery del-retry-err failed'),
        expect.anything()
      )
      expect(mockBullMQService.removeDelayedJobsWithIdPrefix).toHaveBeenCalledWith(
        noCourierRetryJobIdPrefix('del-retry-err')
      )
      expect(mockBullMQService.addJob).toHaveBeenCalledTimes(1)
      expect(mockBullMQService.addJob).toHaveBeenCalledWith(
        'no-courier-retry',
        { deliveryId: 'del-retry-err' },
        {
          delay: retrySeconds * 1000,
          jobId: expect.stringMatching(/^no-courier-retry-del-retry-err-\d+$/),
        }
      )
      expect(mockDeliveryEventRepository.create).not.toHaveBeenCalled()
    })

    it('still logs an error and re-arms the retry job when the matcher fails with another ApiException (DeliveryNotFoundException)', async () => {
      mockDeliveryRepository.findById.mockResolvedValueOnce(makeDelivery('del-retry-missing'))
      mockDeliveryMatchingService.findCourierForDelivery.mockRejectedValueOnce(
        new DeliveryNotFoundException('Delivery del-retry-missing not found')
      )

      await expect(service.handleNoCourierRetryJob({ deliveryId: 'del-retry-missing' })).resolves.toBeUndefined()

      expect(eventLoggerErrorSpy).toHaveBeenCalledTimes(1)
      expect(eventLoggerErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining('Retrying delivery del-retry-missing failed'),
        expect.anything()
      )
      expect(mockBullMQService.removeDelayedJobsWithIdPrefix).toHaveBeenCalledWith(
        noCourierRetryJobIdPrefix('del-retry-missing')
      )
      expect(mockBullMQService.addJob).toHaveBeenCalledTimes(1)
      expect(mockBullMQService.addJob).toHaveBeenCalledWith(
        'no-courier-retry',
        { deliveryId: 'del-retry-missing' },
        {
          delay: retrySeconds * 1000,
          jobId: expect.stringMatching(/^no-courier-retry-del-retry-missing-\d+$/),
        }
      )
    })

    it('happy path: offers the delivery, records OFFERED, and schedules no further retry when a rider is now free', async () => {
      mockDeliveryRepository.findById.mockResolvedValueOnce(makeDelivery('del-retry-free'))
      mockDeliveryMatchingService.findCourierForDelivery.mockResolvedValueOnce({
        courier: { id: 'courier-1', userId: 'user-courier-1' },
        delivery: makeDelivery('del-retry-free'),
        reason: matchReason,
      })

      await expect(service.handleNoCourierRetryJob({ deliveryId: 'del-retry-free' })).resolves.toBeUndefined()

      expect(eventLoggerErrorSpy).not.toHaveBeenCalled()
      expect(mockDeliveryEventRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          deliveryId: 'del-retry-free',
          type: EnumDeliveryEventType.OFFERED,
        })
      )
      expect(mockBullMQService.addJob).not.toHaveBeenCalled()
    })

    it('re-arms the retry job quietly without a new event when still no rider is free', async () => {
      mockDeliveryRepository.findById.mockResolvedValueOnce(makeDelivery('del-still-none'))
      mockDeliveryMatchingService.findCourierForDelivery.mockResolvedValueOnce(undefined)

      await expect(service.handleNoCourierRetryJob({ deliveryId: 'del-still-none' })).resolves.toBeUndefined()

      expect(eventLoggerErrorSpy).not.toHaveBeenCalled()
      expect(mockDeliveryEventRepository.create).not.toHaveBeenCalled()
      expect(mockBullMQService.addJob).toHaveBeenCalledWith(
        'no-courier-retry',
        { deliveryId: 'del-still-none' },
        {
          delay: retrySeconds * 1000,
          jobId: expect.stringMatching(/^no-courier-retry-del-still-none-\d+$/),
        }
      )
    })
  })

  // ---------------------------------------------------------------------------
  // 3. offerWaitingDeliveryNow (admin "offer now" still answers 400)
  // ---------------------------------------------------------------------------
  describe('offerWaitingDeliveryNow (admin offer now)', () => {
    it('still throws DeliveryOfferAlreadyMatchedException (HTTP 400) when the order is already offered', async () => {
      mockDeliveryMatchingService.findCourierForDelivery.mockRejectedValueOnce(
        new DeliveryOfferAlreadyMatchedException('Delivery del-admin-offered is already offered to courier-1')
      )

      let caught: unknown
      try {
        await service.offerWaitingDeliveryNow('del-admin-offered')
      } catch (error) {
        caught = error
      }

      expect(caught).toBeInstanceOf(DeliveryOfferAlreadyMatchedException)
      expect((caught as DeliveryOfferAlreadyMatchedException).getStatus()).toBe(400)
      expect(mockDeliveryEventRepository.create).not.toHaveBeenCalled()
      expect(mockBullMQService.addJob).not.toHaveBeenCalled()
    })

    it('happy path: claims the offer, records OFFERED, and returns the matched rider and delivery', async () => {
      const offeredDelivery = makeDelivery('del-admin-now', { matchedCourierId: 'courier-1' })
      mockDeliveryMatchingService.findCourierForDelivery.mockResolvedValueOnce({
        courier: { id: 'courier-1', userId: 'user-courier-1' },
        delivery: makeDelivery('del-admin-now'),
        reason: matchReason,
      })
      // offerToNextCourier reads the delivery once after claiming, and offerWaitingDeliveryNow reads it again to return it.
      mockDeliveryRepository.findByIdOrThrow.mockResolvedValue(offeredDelivery)

      const result = await service.offerWaitingDeliveryNow('del-admin-now')

      expect(result).toEqual({
        courier: { id: 'courier-1', userId: 'user-courier-1' },
        delivery: offeredDelivery,
      })
      expect(mockDeliveryEventRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          deliveryId: 'del-admin-now',
          type: EnumDeliveryEventType.OFFERED,
        })
      )
      expect(eventLoggerErrorSpy).not.toHaveBeenCalled()
    })
  })
})

import { ConfigService } from '@nestjs/config'
import { EnumDeliveryEventType, EnumDeliveryStatus } from '@prisma/types'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { EnumCourierMatcherType } from 'src/shared-types/courier-matching'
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
import { LivePositionEraserService } from 'src/domains/privacy/live-position-eraser.service'
import { WaitingOrderSweepService } from 'src/services/waiting-order-sweep/waiting-order-sweep.service'
import { WebsocketDispatcher } from 'src/services/websocket/models/WebsocketDispatcher'
import { DeliveryEventService, noCourierRetryJobIdPrefix } from './delivery-event.service'

// Scope row 200 (decision 195.3): An order already offered (e.g. as the second order of a stack)
// or already held by a rider is not offered again.
// When offerOrWait catches DeliveryOfferAlreadyMatchedException, it returns quietly:
// no error log, no no-courier-retry job, no DeliveryEvent saved, nothing written.
// Any other error still logs an error and schedules the no-courier-retry job as before.
describe('Row 200: DeliveryEventService.offerOrWait on already-matched orders', () => {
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
    findWithdrawnCourierIds: jest.Mock
    create: jest.Mock
    findLatestOfTypes: jest.Mock
    findNewestCreatedAtByDelivery: jest.Mock
  }
  let mockTaskScheduler: { schedule: jest.Mock }
  let mockTaskBusService: { registerTaskHandler: jest.Mock; scheduleTask: jest.Mock }
  let mockPartnerWebhookService: {
    sendWebhookForEvent: jest.Mock
    recordStatusChange: jest.Mock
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
  let mockCacheService: { getOrDefault: jest.Mock; save: jest.Mock; membersWithEndsStillCounting: jest.Mock }
  let mockOfferPushService: { newOffer: jest.Mock; offerEnded: jest.Mock }
  let mockDispatchStopRepository: { findOn: jest.Mock }
  let mockOsrmRoutingService: { getRoute: jest.Mock }
  let mockCourierCompensationRepository: Record<string, jest.Mock>
  let mockPartnerChargeRepository: Record<string, jest.Mock>
  let mockRemovalRequestRepository: { closeOpenForDelivery: jest.Mock }
  let mockOfferReasonRepository: { create: jest.Mock }

  const matchReason = { strategy: EnumCourierMatcherType.NEAREST_COURIER, values: {} }

  const makeDelivery = (id: string): DeliveryEntity =>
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
      // Row 369: the no rider record reads who the offer was withdrawn from.
      findWithdrawnCourierIds: jest.fn().mockResolvedValue([]),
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
      recordStatusChange: jest.fn().mockResolvedValue(undefined),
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
      // Row 262: the no rider record reads the skip list with each entry's end; nobody is skipped here.
      membersWithEndsStillCounting: jest.fn().mockResolvedValue([]),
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

    // Spy on the private NestJS Logger instance to assert error logs directly.
    eventLoggerErrorSpy = jest.spyOn((service as any).logger, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  describe('1. Already offered or held (DeliveryOfferAlreadyMatchedException)', () => {
    it('returns quietly when the matcher throws "already offered": no error log, no retry job, no event saved', async () => {
      mockDeliveryMatchingService.findCourierForDelivery.mockRejectedValueOnce(
        new DeliveryOfferAlreadyMatchedException('Delivery del-already-offered is already offered to courier-1')
      )

      await expect(service.offerOrWait('del-already-offered')).resolves.toBeUndefined()

      expect(eventLoggerErrorSpy).not.toHaveBeenCalled()
      expect(mockBullMQService.addJob).not.toHaveBeenCalled()
      expect(mockBullMQService.removeDelayedJobsWithIdPrefix).not.toHaveBeenCalled()
      expect(mockDeliveryEventRepository.create).not.toHaveBeenCalled()
      expect(mockDeliveryEventRepository.findLatestOfTypes).not.toHaveBeenCalled()
      expect(mockDeliveryRepository.claimOfferWithinBox).not.toHaveBeenCalled()
      expect(mockDeliveryRepository.update).not.toHaveBeenCalled()
      expect(mockDeliveryRepository.updateIfMatches).not.toHaveBeenCalled()
    })

    it('returns quietly when the matcher throws "already matched to courier": no error log, no retry job, no event saved', async () => {
      mockDeliveryMatchingService.findCourierForDelivery.mockRejectedValueOnce(
        new DeliveryOfferAlreadyMatchedException('Delivery del-already-held already matched to courier courier-2')
      )

      await expect(service.offerOrWait('del-already-held')).resolves.toBeUndefined()

      expect(eventLoggerErrorSpy).not.toHaveBeenCalled()
      expect(mockBullMQService.addJob).not.toHaveBeenCalled()
      expect(mockBullMQService.removeDelayedJobsWithIdPrefix).not.toHaveBeenCalled()
      expect(mockDeliveryEventRepository.create).not.toHaveBeenCalled()
      expect(mockDeliveryEventRepository.findLatestOfTypes).not.toHaveBeenCalled()
      expect(mockDeliveryRepository.claimOfferWithinBox).not.toHaveBeenCalled()
      expect(mockDeliveryRepository.update).not.toHaveBeenCalled()
      expect(mockDeliveryRepository.updateIfMatches).not.toHaveBeenCalled()
    })
  })

  describe('2. Other matcher failures still log an error and schedule a retry', () => {
    it('logs an error and schedules a no-courier-retry job when the matcher throws a plain Error', async () => {
      mockDeliveryMatchingService.findCourierForDelivery.mockRejectedValueOnce(new Error('Database connection lost'))

      await expect(service.offerOrWait('del-err-plain')).resolves.toBeUndefined()

      expect(eventLoggerErrorSpy).toHaveBeenCalledTimes(1)
      expect(eventLoggerErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining('Offering delivery del-err-plain failed'),
        expect.anything()
      )
      expect(mockBullMQService.removeDelayedJobsWithIdPrefix).toHaveBeenCalledWith(
        noCourierRetryJobIdPrefix('del-err-plain')
      )
      expect(mockBullMQService.addJob).toHaveBeenCalledTimes(1)
      expect(mockBullMQService.addJob).toHaveBeenCalledWith(
        'no-courier-retry',
        { deliveryId: 'del-err-plain' },
        {
          delay: retrySeconds * 1000,
          jobId: expect.stringMatching(/^no-courier-retry-del-err-plain-\d+$/),
        }
      )
      expect(mockDeliveryEventRepository.create).not.toHaveBeenCalled()
    })

    it('logs an error and schedules a no-courier-retry job when the matcher throws another ApiException (DeliveryNotFoundException)', async () => {
      mockDeliveryMatchingService.findCourierForDelivery.mockRejectedValueOnce(
        new DeliveryNotFoundException('Delivery del-missing not found')
      )

      await expect(service.offerOrWait('del-missing')).resolves.toBeUndefined()

      expect(eventLoggerErrorSpy).toHaveBeenCalledTimes(1)
      expect(eventLoggerErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining('Offering delivery del-missing failed'),
        expect.anything()
      )
      expect(mockBullMQService.removeDelayedJobsWithIdPrefix).toHaveBeenCalledWith(
        noCourierRetryJobIdPrefix('del-missing')
      )
      expect(mockBullMQService.addJob).toHaveBeenCalledTimes(1)
      expect(mockBullMQService.addJob).toHaveBeenCalledWith(
        'no-courier-retry',
        { deliveryId: 'del-missing' },
        {
          delay: retrySeconds * 1000,
          jobId: expect.stringMatching(/^no-courier-retry-del-missing-\d+$/),
        }
      )
      expect(mockDeliveryEventRepository.create).not.toHaveBeenCalled()
    })
  })

  describe('Happy paths of offerOrWait (unchanged behavior)', () => {
    it('records a NO_COURIER_AVAILABLE DeliveryEvent and schedules a retry when no rider is free', async () => {
      mockDeliveryMatchingService.findCourierForDelivery.mockResolvedValueOnce(undefined)

      await expect(service.offerOrWait('del-wait')).resolves.toBeUndefined()

      expect(eventLoggerErrorSpy).not.toHaveBeenCalled()
      expect(mockDeliveryEventRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          deliveryId: 'del-wait',
          type: EnumDeliveryEventType.NO_COURIER_AVAILABLE,
        })
      )
      expect(mockBullMQService.addJob).toHaveBeenCalledWith(
        'no-courier-retry',
        { deliveryId: 'del-wait' },
        {
          delay: retrySeconds * 1000,
          jobId: expect.stringMatching(/^no-courier-retry-del-wait-\d+$/),
        }
      )
    })

    it('claims the offer, records an OFFERED DeliveryEvent, and schedules no retry when a rider is free', async () => {
      const delivery = makeDelivery('del-free')
      mockDeliveryMatchingService.findCourierForDelivery.mockResolvedValueOnce({
        courier: { id: 'courier-1', userId: 'user-courier-1' },
        delivery,
        reason: matchReason,
      })

      await expect(service.offerOrWait('del-free')).resolves.toBeUndefined()

      expect(eventLoggerErrorSpy).not.toHaveBeenCalled()
      expect(mockDeliveryEventRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          deliveryId: 'del-free',
          type: EnumDeliveryEventType.OFFERED,
        })
      )
      expect(mockBullMQService.addJob).not.toHaveBeenCalled()
    })
  })

  describe('3. Loop callers with a stacked pair (WaitingOrderSweepService and matchAllWaitingDeliveriesAfterStop)', () => {
    it('waiting order sweep finishes cleanly, logs no error, arms no retry for the second order, and reports both in its count', async () => {
      // Wire the real WaitingOrderSweepService to the real DeliveryEventService so the sweep loop
      // runs through DeliveryEventService.offerOrWait rather than a mock.
      const sweepService = new WaitingOrderSweepService(
        mockDeliveryRepository as unknown as DeliveryRepository,
        mockDeliveryEventRepository as unknown as DeliveryEventRepository,
        mockDispatchStopRepository as unknown as DispatchStopRepository,
        service,
        mockConfigDomainService as unknown as ConfigDomainService,
        mockBullMQService as unknown as BullMQService,
        mockTaskBusService as unknown as TaskBusService,
        { eraseStale: jest.fn().mockResolvedValue(undefined) } as unknown as LivePositionEraserService
      )
      const sweepLoggerLogSpy = jest.spyOn((sweepService as any).logger, 'log').mockImplementation(() => {})
      const sweepLoggerErrorSpy = jest.spyOn((sweepService as any).logger, 'error').mockImplementation(() => {})

      const fixedNow = new Date('2026-12-03T12:00:00.000Z')
      const t1 = new Date(fixedNow.getTime() - (2 * retrySeconds + 30) * 1000)
      const t2 = new Date(fixedNow.getTime() - (2 * retrySeconds + 15) * 1000)

      mockDeliveryRepository.findWaitingForCourier.mockResolvedValueOnce([
        { id: 'del-stack-1', createdAt: t1 },
        { id: 'del-stack-2', createdAt: t2 },
      ])
      mockDeliveryEventRepository.findNewestCreatedAtByDelivery.mockResolvedValueOnce(
        new Map([
          ['del-stack-1', t1],
          ['del-stack-2', t2],
        ])
      )
      mockBullMQService.findPendingJobIds.mockResolvedValueOnce([])

      // Track which deliveries have been offered. Claiming del-stack-1 marks del-stack-2 offered
      // to the same rider, simulating a stacked offer made during the first iteration of the sweep.
      const offeredTo = new Map<string, string>()
      mockDeliveryRepository.claimOfferWithinBox.mockImplementation(async (deliveryId: string, courierId: string) => {
        offeredTo.set(deliveryId, courierId)
        if (deliveryId === 'del-stack-1') {
          offeredTo.set('del-stack-2', courierId)
        }
        return 'CLAIMED'
      })
      mockDeliveryMatchingService.findCourierForDelivery.mockImplementation(async (deliveryId: string) => {
        const alreadyOfferedCourier = offeredTo.get(deliveryId)
        if (alreadyOfferedCourier) {
          throw new DeliveryOfferAlreadyMatchedException(
            `Delivery ${deliveryId} is already offered to ${alreadyOfferedCourier}`
          )
        }
        return {
          courier: { id: 'courier-1', userId: 'user-courier-1' },
          delivery: makeDelivery(deliveryId),
          reason: matchReason,
        }
      })

      await expect(sweepService.sweep(fixedNow)).resolves.toBeUndefined()

      expect(mockDeliveryMatchingService.findCourierForDelivery).toHaveBeenCalledTimes(2)
      expect(mockDeliveryMatchingService.findCourierForDelivery).toHaveBeenNthCalledWith(1, 'del-stack-1')
      expect(mockDeliveryMatchingService.findCourierForDelivery).toHaveBeenNthCalledWith(2, 'del-stack-2')

      // Neither service logs an error for the second order.
      expect(eventLoggerErrorSpy).not.toHaveBeenCalled()
      expect(sweepLoggerErrorSpy).not.toHaveBeenCalled()

      // No stray no-courier-retry job is armed for del-stack-2 (or del-stack-1).
      expect(mockBullMQService.addJob).not.toHaveBeenCalled()

      // Only the OFFERED event for del-stack-1 was written; nothing written for del-stack-2.
      expect(mockDeliveryEventRepository.create).toHaveBeenCalledTimes(1)
      expect(mockDeliveryEventRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          deliveryId: 'del-stack-1',
          type: EnumDeliveryEventType.OFFERED,
        })
      )

      // The sweep summary still counts both waiting candidates it processed, as before.
      expect(sweepLoggerLogSpy).toHaveBeenCalledWith('Waiting order sweep: late offers 0, orders with no retry timer 2')
    })

    it('waiting order sweep still logs an error and arms a retry when the second order hits a real matcher error', async () => {
      const sweepService = new WaitingOrderSweepService(
        mockDeliveryRepository as unknown as DeliveryRepository,
        mockDeliveryEventRepository as unknown as DeliveryEventRepository,
        mockDispatchStopRepository as unknown as DispatchStopRepository,
        service,
        mockConfigDomainService as unknown as ConfigDomainService,
        mockBullMQService as unknown as BullMQService,
        mockTaskBusService as unknown as TaskBusService,
        { eraseStale: jest.fn().mockResolvedValue(undefined) } as unknown as LivePositionEraserService
      )
      const sweepLoggerLogSpy = jest.spyOn((sweepService as any).logger, 'log').mockImplementation(() => {})

      const fixedNow = new Date('2026-12-03T12:00:00.000Z')
      const t1 = new Date(fixedNow.getTime() - (2 * retrySeconds + 30) * 1000)
      const t2 = new Date(fixedNow.getTime() - (2 * retrySeconds + 15) * 1000)

      mockDeliveryRepository.findWaitingForCourier.mockResolvedValueOnce([
        { id: 'del-sweep-1', createdAt: t1 },
        { id: 'del-sweep-2', createdAt: t2 },
      ])
      mockDeliveryEventRepository.findNewestCreatedAtByDelivery.mockResolvedValueOnce(
        new Map([
          ['del-sweep-1', t1],
          ['del-sweep-2', t2],
        ])
      )
      mockBullMQService.findPendingJobIds.mockResolvedValueOnce([])

      mockDeliveryMatchingService.findCourierForDelivery
        .mockResolvedValueOnce({
          courier: { id: 'courier-1', userId: 'user-courier-1' },
          delivery: makeDelivery('del-sweep-1'),
          reason: matchReason,
        })
        .mockRejectedValueOnce(new Error('Transient database error'))

      await expect(sweepService.sweep(fixedNow)).resolves.toBeUndefined()

      expect(eventLoggerErrorSpy).toHaveBeenCalledTimes(1)
      expect(eventLoggerErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining('Offering delivery del-sweep-2 failed'),
        expect.anything()
      )
      expect(mockBullMQService.addJob).toHaveBeenCalledTimes(1)
      expect(mockBullMQService.addJob).toHaveBeenCalledWith(
        'no-courier-retry',
        { deliveryId: 'del-sweep-2' },
        {
          delay: retrySeconds * 1000,
          jobId: expect.stringMatching(/^no-courier-retry-del-sweep-2-\d+$/),
        }
      )
      expect(sweepLoggerLogSpy).toHaveBeenCalledWith('Waiting order sweep: late offers 0, orders with no retry timer 2')
    })

    it('matchAllWaitingDeliveriesAfterStop returns quietly for a second order already offered with the first', async () => {
      mockDeliveryRepository.findIdsWaitingForCourierOldestFirst.mockResolvedValueOnce(['del-stop-1', 'del-stop-2'])

      const offeredTo = new Map<string, string>()
      mockDeliveryRepository.claimOfferWithinBox.mockImplementation(async (deliveryId: string, courierId: string) => {
        offeredTo.set(deliveryId, courierId)
        if (deliveryId === 'del-stop-1') {
          offeredTo.set('del-stop-2', courierId)
        }
        return 'CLAIMED'
      })
      mockDeliveryMatchingService.findCourierForDelivery.mockImplementation(async (deliveryId: string) => {
        const alreadyOfferedCourier = offeredTo.get(deliveryId)
        if (alreadyOfferedCourier) {
          throw new DeliveryOfferAlreadyMatchedException(
            `Delivery ${deliveryId} is already offered to ${alreadyOfferedCourier}`
          )
        }
        return {
          courier: { id: 'courier-1', userId: 'user-courier-1' },
          delivery: makeDelivery(deliveryId),
          reason: matchReason,
        }
      })

      await expect(service.matchAllWaitingDeliveriesAfterStop()).resolves.toBeUndefined()

      expect(mockDeliveryMatchingService.findCourierForDelivery).toHaveBeenCalledTimes(2)
      expect(eventLoggerErrorSpy).not.toHaveBeenCalled()
      expect(mockBullMQService.addJob).not.toHaveBeenCalled()
      expect(mockDeliveryEventRepository.create).toHaveBeenCalledTimes(1)
      expect(mockDeliveryEventRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          deliveryId: 'del-stop-1',
          type: EnumDeliveryEventType.OFFERED,
        })
      )
    })
  })
})

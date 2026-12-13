import { ConfigService } from '@nestjs/config'
import {
  EnumCourierStatus,
  EnumDeliveryEventSource,
  EnumDeliveryEventType,
  EnumDeliveryStatus,
  EnumEventActor,
} from '@prisma/types'
import { DeliveryEventService } from './delivery-event.service'
import { WebsocketDispatcher } from '../websocket/models/WebsocketDispatcher'
import { CourierRepository } from 'src/persistence/repositories/courier.repository'
import { DeliveryRepository } from 'src/persistence/repositories/delivery.repository'
import { DeliveryEventRepository } from 'src/persistence/repositories/delivery-event.repository'
import { TaskBusScheduler } from '../taskBus/models/TaskBusScheduler'
import { TaskBusService } from '../taskBus/taskBus.service'
import { PartnerWebhookService } from '../partner-webhooks/partner-webhooks.service'
import { DeliveryMatchingService } from '../delivery-matching/delivery-matching.service'
import { DeliveryCalculationService } from '../delivery-calculation/delivery-calculation.service'
import { BullMQService } from 'src/integrations/bullMQ/bullMQ.service'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { CacheService } from '../cache/cache.service'
import { OfferPushService } from '../pushNotification/offer-push.service'
import { DispatchStopRepository } from 'src/persistence/repositories/dispatch-stop.repository'
import { CourierCompensationRepository } from 'src/persistence/repositories/courier-compensation.repository'
import { PartnerChargeRepository } from 'src/persistence/repositories/partner-charge.repository'
import { CantUpdateDeliveryStatusError } from 'src/errors'
import { DeliveryEntity } from 'src/domains/delivery/entities/delivery.entity'
import { DEFAULT_HAND_BACK_SECONDS } from 'src/constants'

describe('DeliveryEventService - Hand Back & Auto Accept (Spec 0020 AC-2, AC-6, AC-7)', () => {
  let service: DeliveryEventService

  let mockConfigService: any
  let mockWebsocketDispatcher: any
  let mockCourierRepository: any
  let mockDeliveryRepository: any
  const fakeTx = {} as any
  let mockDeliveryEventRepository: any
  let mockTaskScheduler: any
  let mockTaskBusService: any
  let mockPartnerWebhookService: any
  let mockDeliveryMatchingService: any
  let mockDeliveryCalculationService: any
  let mockBullMQService: any
  let mockConfigDomainService: any
  let mockCacheService: any
  let mockOfferPushService: any
  let mockDispatchStopRepository: any
  let mockCourierCompensationRepository: any
  let mockPartnerChargeRepository: any

  const deliveryId = 'del-hb-100'
  const courierId = 'courier-hb-1'
  const partnerId = 'partner-hb-1'

  beforeEach(() => {
    mockConfigService = { get: jest.fn() }
    mockWebsocketDispatcher = {
      dispatchDeliveryStatusUpdate: jest.fn(),
      dispatchDeliveryStatusUpdated: jest.fn(),
      dispatchNewDeliveryOffer: jest.fn(),
      sendOfferEnded: jest.fn().mockResolvedValue(undefined),
      dispatchDeliveryUpdate: jest.fn(),
      sendOfferToCourier: jest.fn().mockResolvedValue(undefined),
    }
    mockCourierRepository = {
      findById: jest.fn().mockImplementation((id: string) =>
        Promise.resolve({ id, userId: `user-${id}`, status: EnumCourierStatus.ONLINE })
      ),
      findByIdOrThrow: jest.fn().mockImplementation((id: string) =>
        Promise.resolve({ id, userId: `user-${id}`, status: EnumCourierStatus.ONLINE })
      ),
      updateById: jest.fn().mockResolvedValue(undefined),
    }
    mockDeliveryRepository = {
      findById: jest.fn().mockImplementation((id: string) =>
        Promise.resolve({
          id,
          status: EnumDeliveryStatus.ASSIGNING_COURIER,
          partnerId,
          matchedCourierId: null,
          courierId: null,
        })
      ),
      findByIdOrThrow: jest.fn().mockImplementation((id: string) =>
        Promise.resolve({
          id,
          status: EnumDeliveryStatus.ASSIGNING_COURIER,
          partnerId,
          matchedCourierId: null,
          courierId: null,
        })
      ),
      update: jest.fn().mockImplementation((id: string, data: any) =>
        Promise.resolve(
          new DeliveryEntity({
            id,
            partnerId,
            status: data.status ?? EnumDeliveryStatus.ASSIGNING_COURIER,
            courierId: data.courierId ?? null,
            matchedCourierId: data.matchedCourierId ?? null,
            acceptedAt: data.acceptedAt ?? null,
            handBackUntil: data.handBackUntil ?? null,
            createdAt: new Date(),
            updatedAt: new Date(),
          } as any)
        )
      ),
      updateIfMatches: jest.fn().mockResolvedValue(true),
      inTransaction: jest.fn(async (work: any) => work(fakeTx)),
      findIdsWaitingForCourierOldestFirst: jest.fn().mockResolvedValue([]),
    }
    mockDeliveryEventRepository = {
      create: jest.fn().mockImplementation((event) => Promise.resolve({ id: 'evt-hb-1', ...event })),
      findLatestOfTypes: jest.fn().mockResolvedValue(null),
    }
    mockTaskScheduler = { schedule: jest.fn().mockResolvedValue(undefined) }
    mockTaskBusService = { registerTaskHandler: jest.fn(), scheduleTask: jest.fn().mockResolvedValue(undefined) }
    mockPartnerWebhookService = {
      sendWebhookForEvent: jest.fn().mockResolvedValue(undefined),
      sendDeliveryUpdatePartnerWebhook: jest.fn().mockResolvedValue(undefined),
    }
    mockDeliveryMatchingService = { findCourierForDelivery: jest.fn().mockResolvedValue(null) }
    mockDeliveryCalculationService = {
      calculateDeliveryAmountsForMatchedCourier: jest.fn().mockResolvedValue({
        totalCost: 1000,
        totalCompensation: 800,
        fee: 200,
        feePercentage: 20,
      }),
    }
    mockBullMQService = {
      addJob: jest.fn().mockResolvedValue(undefined),
      addRepeatableJob: jest.fn(),
      removeDelayedJobsWithIdPrefix: jest.fn().mockResolvedValue(undefined),
    }
    mockConfigDomainService = {
      instanceConfig: {
        getHandBackSeconds: jest.fn().mockResolvedValue(60),
        getOfferExpiryEnabled: jest.fn().mockResolvedValue(false),
        getOfferTimingEnabled: jest.fn().mockResolvedValue(false),
        getOfferExpirySeconds: jest.fn().mockResolvedValue(60),
        getNoCourierRetrySeconds: jest.fn().mockResolvedValue(60),
        getCancellationPayoutPolicy: jest.fn().mockResolvedValue('FULL_COMPENSATION'),
        getOfferSkipMinutes: jest.fn().mockResolvedValue(20),
      },
    }
    mockCacheService = {
      getOrDefault: jest.fn().mockResolvedValue([]),
      save: jest.fn().mockResolvedValue(undefined),
      delete: jest.fn().mockResolvedValue(undefined),
      addWithOwnExpiry: jest.fn().mockResolvedValue(undefined),
      removeMember: jest.fn().mockResolvedValue(undefined),
      membersStillCounting: jest.fn().mockResolvedValue([]),
    }
    mockOfferPushService = {
      newOffer: jest.fn().mockResolvedValue(undefined),
      offerEnded: jest.fn().mockResolvedValue(undefined),
      jobCancelled: jest.fn().mockResolvedValue(undefined),
    }
    mockDispatchStopRepository = {
      findOn: jest.fn().mockResolvedValue(null),
    }
    mockCourierCompensationRepository = {
      create: jest.fn().mockResolvedValue({ id: 'comp-1' }),
    }
    mockPartnerChargeRepository = {
      create: jest.fn().mockResolvedValue({ id: 'charge-1' }),
    }

    service = new DeliveryEventService(
      mockConfigService,
      mockWebsocketDispatcher,
      mockCourierRepository,
      mockDeliveryRepository,
      mockDeliveryEventRepository,
      mockTaskScheduler,
      mockTaskBusService,
      mockPartnerWebhookService,
      mockDeliveryMatchingService,
      mockDeliveryCalculationService,
      mockBullMQService,
      mockConfigDomainService,
      mockCacheService,
      mockOfferPushService,
      mockDispatchStopRepository,
      { getRoute: jest.fn() } as any,
      mockCourierCompensationRepository,
      mockPartnerChargeRepository,
      { closeOpenForDelivery: jest.fn().mockResolvedValue(undefined) } as any
    )
  })

  describe('ACCEPTED branch: acceptedAt and handBackUntil (Spec 0020 AC-2)', () => {
    it('writes acceptedAt and handBackUntil = acceptedAt + handBackSeconds inside conditional write', async () => {
      mockDeliveryRepository.findByIdOrThrow.mockResolvedValue({
        id: deliveryId,
        status: EnumDeliveryStatus.ASSIGNING_COURIER,
        partnerId,
        courierId: null,
      } as any)
      mockDeliveryRepository.findById.mockResolvedValue({
        id: deliveryId,
        status: EnumDeliveryStatus.ASSIGNING_COURIER,
        partnerId,
        courierId: null,
      } as any)
      mockConfigDomainService.instanceConfig.getHandBackSeconds.mockResolvedValue(120)

      await service.processDeliveryEvent({
        deliveryId,
        type: EnumDeliveryEventType.ACCEPTED,
        actor: EnumEventActor.COURIER,
        courierId,
        source: EnumDeliveryEventSource.OPENCOURIER,
      })

      // Must be written in updateIfMatches
      expect(mockDeliveryRepository.updateIfMatches).toHaveBeenCalledWith(
        deliveryId,
        { status: EnumDeliveryStatus.ASSIGNING_COURIER },
        expect.objectContaining({
          status: EnumDeliveryStatus.ACCEPTED,
          courierId,
          offerExpiresAt: null,
          acceptedAt: expect.any(Date),
          handBackUntil: expect.any(Date),
        })
      )

      const lastCall = mockDeliveryRepository.updateIfMatches.mock.calls[0]
      const updateData = lastCall[2]
      const acceptedAt = updateData.acceptedAt as Date
      const handBackUntil = updateData.handBackUntil as Date

      expect(handBackUntil.getTime() - acceptedAt.getTime()).toBe(120 * 1000)
    })

    it('acceptedAt is taken after getHandBackSeconds resolves so a slow read does not shorten the window', async () => {
      jest.useFakeTimers()
      try {
        const initialTime = new Date('2026-11-02T12:00:00.000Z')
        jest.setSystemTime(initialTime)
        const readDelayMs = 5000 // 5 seconds simulated latency on config read
        const handBackSeconds = 60

        mockDeliveryRepository.findByIdOrThrow.mockResolvedValue({
          id: deliveryId,
          status: EnumDeliveryStatus.ASSIGNING_COURIER,
          partnerId,
          courierId: null,
        } as any)
        mockDeliveryRepository.findById.mockResolvedValue({
          id: deliveryId,
          status: EnumDeliveryStatus.ASSIGNING_COURIER,
          partnerId,
          courierId: null,
        } as any)

        // The mocked read advances the fake clock
        mockConfigDomainService.instanceConfig.getHandBackSeconds.mockImplementation(async () => {
          jest.advanceTimersByTime(readDelayMs)
          return handBackSeconds
        })

        await service.processDeliveryEvent({
          deliveryId,
          type: EnumDeliveryEventType.ACCEPTED,
          actor: EnumEventActor.COURIER,
          courierId,
          source: EnumDeliveryEventSource.OPENCOURIER,
        })

        const lastCall = mockDeliveryRepository.updateIfMatches.mock.calls[0]
        const updateData = lastCall[2]
        const acceptedAt = updateData.acceptedAt as Date
        const handBackUntil = updateData.handBackUntil as Date

        const timeAfterRead = new Date(initialTime.getTime() + readDelayMs)
        expect(acceptedAt.getTime()).toBe(timeAfterRead.getTime())
        expect(handBackUntil.getTime()).toBe(timeAfterRead.getTime() + handBackSeconds * 1000)
      } finally {
        jest.useRealTimers()
      }
    })

    it('sets handBackUntil null when handBackSeconds setting is 0 (hand back switched off)', async () => {
      mockDeliveryRepository.findByIdOrThrow.mockResolvedValue({
        id: deliveryId,
        status: EnumDeliveryStatus.ASSIGNING_COURIER,
        partnerId,
        courierId: null,
      } as any)
      mockDeliveryRepository.findById.mockResolvedValue({
        id: deliveryId,
        status: EnumDeliveryStatus.ASSIGNING_COURIER,
        partnerId,
        courierId: null,
      } as any)
      mockConfigDomainService.instanceConfig.getHandBackSeconds.mockResolvedValue(0)

      await service.processDeliveryEvent({
        deliveryId,
        type: EnumDeliveryEventType.ACCEPTED,
        actor: EnumEventActor.COURIER,
        courierId,
        source: EnumDeliveryEventSource.OPENCOURIER,
      })

      expect(mockDeliveryRepository.updateIfMatches).toHaveBeenCalledWith(
        deliveryId,
        { status: EnumDeliveryStatus.ASSIGNING_COURIER },
        expect.objectContaining({
          status: EnumDeliveryStatus.ACCEPTED,
          courierId,
          acceptedAt: expect.any(Date),
          handBackUntil: null,
        })
      )
    })

    it('when getHandBackSeconds throws, still accepts with default 60 seconds and logs warning', async () => {
      const warnSpy = jest.spyOn(service['logger'], 'warn').mockImplementation()
      mockDeliveryRepository.findByIdOrThrow.mockResolvedValue({
        id: deliveryId,
        status: EnumDeliveryStatus.ASSIGNING_COURIER,
        partnerId,
        courierId: null,
      } as any)
      mockDeliveryRepository.findById.mockResolvedValue({
        id: deliveryId,
        status: EnumDeliveryStatus.ASSIGNING_COURIER,
        partnerId,
        courierId: null,
      } as any)
      mockConfigDomainService.instanceConfig.getHandBackSeconds.mockRejectedValue(
        new Error('Redis connection down')
      )

      await service.processDeliveryEvent({
        deliveryId,
        type: EnumDeliveryEventType.ACCEPTED,
        actor: EnumEventActor.COURIER,
        courierId,
        source: EnumDeliveryEventSource.OPENCOURIER,
      })

      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining(`Could not read handBackSeconds while accepting ${deliveryId}`)
      )

      expect(mockDeliveryRepository.updateIfMatches).toHaveBeenCalledWith(
        deliveryId,
        { status: EnumDeliveryStatus.ASSIGNING_COURIER },
        expect.objectContaining({
          status: EnumDeliveryStatus.ACCEPTED,
          courierId,
          acceptedAt: expect.any(Date),
          handBackUntil: expect.any(Date),
        })
      )

      const lastCall = mockDeliveryRepository.updateIfMatches.mock.calls[0]
      const updateData = lastCall[2]
      const acceptedAt = updateData.acceptedAt as Date
      const handBackUntil = updateData.handBackUntil as Date

      // Default 60 seconds
      expect(handBackUntil.getTime() - acceptedAt.getTime()).toBe(DEFAULT_HAND_BACK_SECONDS * 1000)

      warnSpy.mockRestore()
    })
  })

  describe('Clearing acceptedAt and handBackUntil (Spec 0020 AC-2)', () => {
    it('REASSIGNED event nulls acceptedAt and handBackUntil in conditional write', async () => {
      mockDeliveryRepository.findByIdOrThrow.mockResolvedValue({
        id: deliveryId,
        status: EnumDeliveryStatus.ACCEPTED,
        partnerId,
        courierId,
      } as any)
      mockDeliveryRepository.findById.mockResolvedValue({
        id: deliveryId,
        status: EnumDeliveryStatus.ACCEPTED,
        partnerId,
        courierId,
      } as any)

      await service.processDeliveryEvent({
        deliveryId,
        type: EnumDeliveryEventType.REASSIGNED,
        actor: EnumEventActor.ADMIN,
        courierId: 'courier-new-1',
        droppedCourierId: courierId,
        source: EnumDeliveryEventSource.OPENCOURIER,
      })

      expect(mockDeliveryRepository.updateIfMatches).toHaveBeenCalledWith(
        deliveryId,
        { status: EnumDeliveryStatus.ACCEPTED, courierId },
        expect.objectContaining({
          status: EnumDeliveryStatus.ASSIGNING_COURIER,
          courierId: null,
          matchedCourierId: 'courier-new-1',
          acceptedAt: null,
          arrivedAtPickupAt: null,
          handBackUntil: null,
        }),
        fakeTx
      )
    })

    it('cancelDelivery nulls acceptedAt and handBackUntil in conditional write', async () => {
      mockDeliveryRepository.findByIdOrThrow.mockResolvedValue({
        id: deliveryId,
        status: EnumDeliveryStatus.ACCEPTED,
        partnerId,
        courierId,
        totalCost: 1000,
        totalCompensation: 800,
      } as any)
      mockDeliveryRepository.findById.mockResolvedValue({
        id: deliveryId,
        status: EnumDeliveryStatus.ACCEPTED,
        partnerId,
        courierId,
        totalCost: 1000,
        totalCompensation: 800,
      } as any)

      await service.processDeliveryEvent({
        deliveryId,
        type: EnumDeliveryEventType.CANCELED,
        actor: EnumEventActor.PARTNER,
        source: EnumDeliveryEventSource.PARTNER_APP,
      })

      expect(mockDeliveryRepository.updateIfMatches).toHaveBeenCalledWith(
        deliveryId,
        { status: EnumDeliveryStatus.ACCEPTED, courierId },
        expect.objectContaining({
          status: EnumDeliveryStatus.CANCELED,
          acceptedAt: null,
          arrivedAtPickupAt: null,
          handBackUntil: null,
        })
      )
    })
  })

  describe('DeliveryEventService.handBack (Spec 0020 AC-6, AC-7)', () => {
    it('successful handBack: skip list first, ONE updateIfMatches, HANDED_BACK event, notifies partner and rider, offerOrWait runs, no compensation, no charge', async () => {
      const callOrder: string[] = []
      mockCacheService.addWithOwnExpiry.mockImplementation(async () => {
        callOrder.push('cacheService.addWithOwnExpiry')
      })
      mockDeliveryRepository.updateIfMatches.mockImplementation(async () => {
        callOrder.push('updateIfMatches')
        return true
      })
      mockDeliveryRepository.findByIdOrThrow.mockResolvedValue({
        id: deliveryId,
        status: EnumDeliveryStatus.ASSIGNING_COURIER,
        partnerId,
        courierId: null,
      } as any)

      const result = await service.handBack(deliveryId, courierId, EnumDeliveryStatus.ACCEPTED)

      expect(result).toBe(true)

      // 1. Rider goes on skip list BEFORE conditional write
      expect(callOrder[0]).toBe('cacheService.addWithOwnExpiry')
      expect(callOrder[1]).toBe('updateIfMatches')

      // 2. ONE updateIfMatches conditioned on { status: oldStatus, courierId } inside the transaction
      expect(mockDeliveryRepository.updateIfMatches).toHaveBeenCalledWith(
        deliveryId,
        { status: EnumDeliveryStatus.ACCEPTED, courierId },
        {
          status: EnumDeliveryStatus.ASSIGNING_COURIER,
          courierId: null,
          matchedCourierId: null,
          offeredAt: null,
          offerExpiresAt: null,
          acceptedAt: null,
          arrivedAtPickupAt: null,
          handBackUntil: null,
        },
        fakeTx
      )
      expect(mockDeliveryRepository.update).not.toHaveBeenCalled()

      // 3. HANDED_BACK event saved with transitionSuccessful true, courierId, COURIER actor, oldStatus and ASSIGNING_COURIER in the same tx
      expect(mockDeliveryEventRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          deliveryId,
          type: EnumDeliveryEventType.HANDED_BACK,
          actor: EnumEventActor.COURIER,
          courierId,
          transitionSuccessful: true,
          oldStatus: EnumDeliveryStatus.ACCEPTED,
          newStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
          message: 'Handed back within the free window',
        }),
        fakeTx
      )

      // 4. Partner and rider notified
      expect(mockWebsocketDispatcher.dispatchDeliveryStatusUpdated).toHaveBeenCalled()

      // 5. offerOrWait runs (straight back to matching)
      expect(mockDeliveryMatchingService.findCourierForDelivery).toHaveBeenCalled()

      // 6. AC-7: No compensation and no partner charge created
      expect(mockCourierCompensationRepository.create).not.toHaveBeenCalled()
      expect(mockPartnerChargeRepository.create).not.toHaveBeenCalled()
    })

    it('when offerOrWait throws (for example recordNoCourierAvailable rejects), handBack still returns true, logs the error, and the HANDED_BACK event was saved', async () => {
      const errorSpy = jest.spyOn(service['logger'], 'error').mockImplementation()
      mockDeliveryRepository.updateIfMatches.mockResolvedValue(true)
      mockDeliveryRepository.findByIdOrThrow.mockResolvedValue({
        id: deliveryId,
        status: EnumDeliveryStatus.ASSIGNING_COURIER,
        partnerId,
        courierId: null,
      } as any)

      // Cause offerOrWait to throw: no courier free -> recordNoCourierAvailable rejects
      mockDeliveryMatchingService.findCourierForDelivery.mockResolvedValue(null)
      jest
        .spyOn(service as any, 'recordNoCourierAvailable')
        .mockRejectedValue(new Error('DB failure recording no courier available'))

      const result = await service.handBack(deliveryId, courierId, EnumDeliveryStatus.ACCEPTED)

      // 1. handBack still returns true (the hand back is done, never answers 500)
      expect(result).toBe(true)

      // 2. The matching failure is logged
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining(`Could not start matching after delivery ${deliveryId} was handed back`)
      )

      // 3. The HANDED_BACK event was saved in the transaction
      expect(mockDeliveryEventRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          deliveryId,
          type: EnumDeliveryEventType.HANDED_BACK,
          courierId,
          transitionSuccessful: true,
          oldStatus: EnumDeliveryStatus.ACCEPTED,
          newStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
          message: 'Handed back within the free window',
        }),
        fakeTx
      )

      errorSpy.mockRestore()
    })

    it('skip list cache failure is logged and hand back still proceeds', async () => {
      const errorSpy = jest.spyOn(service['logger'], 'error').mockImplementation()
      mockCacheService.addWithOwnExpiry.mockRejectedValue(new Error('Redis timeout'))
      mockDeliveryRepository.updateIfMatches.mockResolvedValue(true)

      const result = await service.handBack(deliveryId, courierId, EnumDeliveryStatus.DISPATCHED)

      expect(result).toBe(true)
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining(`Could not put rider ${courierId} on the skip list`)
      )
      expect(mockDeliveryRepository.updateIfMatches).toHaveBeenCalled()

      errorSpy.mockRestore()
    })

    it('missed write (lost race): removes skip list entry, saves failed HANDED_BACK event, notifies nobody, offerOrWait does not run, returns false', async () => {
      mockCacheService.getOrDefault.mockResolvedValue([])
      mockDeliveryRepository.updateIfMatches.mockResolvedValue(false) // lost race (e.g. cancelled)

      const result = await service.handBack(deliveryId, courierId, EnumDeliveryStatus.ACCEPTED)

      expect(result).toBe(false)

      // Skip list entry removed using the exact claim this call wrote
      const claim = mockCacheService.addWithOwnExpiry.mock.calls[0][1]
      expect(claim).toMatch(new RegExp(`^${courierId}\\|`))
      expect(mockCacheService.removeMember).toHaveBeenCalledWith(
        expect.stringContaining(deliveryId),
        claim
      )

      // Failed HANDED_BACK event saved
      expect(mockDeliveryEventRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          deliveryId,
          type: EnumDeliveryEventType.HANDED_BACK,
          actor: EnumEventActor.COURIER,
          courierId,
          transitionSuccessful: false,
          oldStatus: EnumDeliveryStatus.ACCEPTED,
          newStatus: EnumDeliveryStatus.ACCEPTED,
          message: 'Hand back refused: the order changed first',
        })
      )

      // Tells nobody
      expect(mockWebsocketDispatcher.dispatchDeliveryStatusUpdated).not.toHaveBeenCalled()

      // offerOrWait does not run
      expect(mockDeliveryMatchingService.findCourierForDelivery).not.toHaveBeenCalled()

      // No compensation or charge
      expect(mockCourierCompensationRepository.create).not.toHaveBeenCalled()
      expect(mockPartnerChargeRepository.create).not.toHaveBeenCalled()
    })
  })

  describe('processDeliveryEvent with HANDED_BACK event (Spec 0020 AC-6)', () => {
    it('is refused like RETURNED_TO_WAITING: records a failed transition and does NOT change status', async () => {
      mockDeliveryRepository.findByIdOrThrow.mockResolvedValue({
        id: deliveryId,
        status: EnumDeliveryStatus.ACCEPTED,
        courierId,
        partnerId,
      } as any)
      mockDeliveryRepository.findById.mockResolvedValue({
        id: deliveryId,
        status: EnumDeliveryStatus.ACCEPTED,
        courierId,
        partnerId,
      } as any)

      await service.processDeliveryEvent({
        deliveryId,
        type: EnumDeliveryEventType.HANDED_BACK,
        actor: EnumEventActor.COURIER,
        courierId,
        source: EnumDeliveryEventSource.OPENCOURIER,
      })

      // Recorded as failed transition in delivery event repository (refused like RETURNED_TO_WAITING)
      expect(mockDeliveryEventRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          deliveryId,
          type: EnumDeliveryEventType.HANDED_BACK,
          transitionSuccessful: false,
          message: 'HANDED_BACK is recorded by a rider hand back only',
        })
      )

      // Never updates status through processDeliveryEvent
      expect(mockDeliveryRepository.update).not.toHaveBeenCalled()
      expect(mockDeliveryRepository.updateIfMatches).not.toHaveBeenCalled()
    })
  })
  // Scope row 262: after a hand back, with nobody else free, the no rider record says the rider is skipped and until when.
  // The skip list is an in-memory stand-in for the Redis sorted set (member -> end), written by the real
  // addCourierToRejectedList inside handBack and read by the real getSkippedCouriersWithEnds; the event table is an
  // in-memory list that findLatestOfTypes reads newest first, as the repository does.
  describe('Row 262: the no rider record after a hand back names the skipped rider and until when', () => {
    // 13 Dec 2026 12:00 UTC = 14:00 in Athens; offerSkipMinutes 20 in the mock, so the skip ends 14:20.
    const T0 = Date.UTC(2026, 11, 13, 12, 0, 0)
    const SKIP_END = T0 + 20 * 60 * 1000
    let skipSet: Map<string, Map<string, number>>
    let savedEvents: any[]

    const noCourierRecords = () =>
      mockDeliveryEventRepository.create.mock.calls
        .map((call: any[]) => call[0])
        .filter((row: any) => row.type === EnumDeliveryEventType.NO_COURIER_AVAILABLE)

    beforeEach(() => {
      jest.spyOn(Date, 'now').mockReturnValue(T0)
      skipSet = new Map()
      savedEvents = []
      mockCacheService.addWithOwnExpiry.mockImplementation(
        async (key: string, member: string, _nowMs: number, endsAtMs: number) => {
          if (!skipSet.has(key)) skipSet.set(key, new Map())
          skipSet.get(key)!.set(member, endsAtMs)
        }
      )
      mockCacheService.removeMember.mockImplementation(async (key: string, member: string) => {
        skipSet.get(key)?.delete(member)
      })
      mockCacheService.membersStillCounting.mockImplementation(async (key: string, nowMs: number) =>
        [...(skipSet.get(key) ?? new Map()).entries()].filter(([, end]) => end > nowMs).map(([member]) => member)
      )
      mockCacheService.membersWithEndsStillCounting = jest.fn(async (key: string, nowMs: number) =>
        [...(skipSet.get(key) ?? new Map<string, number>()).entries()]
          .filter(([, end]) => end > nowMs)
          .map(([member, endsAtMs]) => ({ member, endsAtMs }))
      )
      mockDeliveryEventRepository.create.mockImplementation(async (row: any) => {
        const saved = { id: `evt-${savedEvents.length + 1}`, seq: savedEvents.length, ...row }
        savedEvents.push(saved)
        return saved
      })
      mockDeliveryEventRepository.findLatestOfTypes.mockImplementation(
        async (id: string, types: EnumDeliveryEventType[]) =>
          [...savedEvents].reverse().find((row) => row.deliveryId === id && types.includes(row.type)) ?? null
      )
      mockDeliveryRepository.updateIfMatches.mockResolvedValue(true)
      mockDeliveryMatchingService.findCourierForDelivery.mockResolvedValue(null)
    })

    afterEach(() => {
      jest.restoreAllMocks()
    })

    it('Done when: the record is NO_COURIER_AVAILABLE with code NO_COURIER_AVAILABLE_SKIPPING and one SKIPPED_UNTIL part, the rider and the end of their skip', async () => {
      const result = await service.handBack(deliveryId, courierId, EnumDeliveryStatus.ACCEPTED)
      expect(result).toBe(true)

      const records = noCourierRecords()
      expect(records).toHaveLength(1)
      // Still a DeliveryEvent of the same type (value 1), by the system, waiting status unchanged.
      expect(records[0]).toEqual(
        expect.objectContaining({
          deliveryId,
          type: EnumDeliveryEventType.NO_COURIER_AVAILABLE,
          actor: EnumEventActor.SYSTEM,
          transitionSuccessful: true,
          oldStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
          newStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
          messageCode: 'NO_COURIER_AVAILABLE_SKIPPING',
          messageParams: {
            skipped: [
              { part: 'SKIPPED_UNTIL', params: { courierId, until: new Date(SKIP_END).toISOString() } },
            ],
          },
          // The English text kept on the row says it in words, on Athens time.
          message: `No other rider free; not offered again to courier ${courierId} until 14:20. It is matched again when a rider is free or that time passes`,
        })
      )
    })

    it('with nobody on the skip list, the record keeps the plain NO_COURIER_AVAILABLE code and carries no skipped param', async () => {
      // The hand back's own skip list write fails, so nobody is skipped.
      jest.spyOn(service['logger'], 'error').mockImplementation()
      mockCacheService.addWithOwnExpiry.mockRejectedValue(new Error('Redis timeout'))

      await service.handBack(deliveryId, courierId, EnumDeliveryStatus.ACCEPTED)

      const records = noCourierRecords()
      expect(records).toHaveLength(1)
      expect(records[0].messageCode).toBe('NO_COURIER_AVAILABLE')
      expect(records[0].messageParams ?? {}).not.toHaveProperty('skipped')
      expect(records[0].message).toBe('No rider free; the delivery waits and is matched again when one is')
    })

    it('a skip list that cannot be read: the plain record is still written, nothing propagates, the failure is logged', async () => {
      const errorSpy = jest.spyOn(service['logger'], 'error').mockImplementation()
      mockCacheService.membersWithEndsStillCounting.mockRejectedValue(new Error('Command timed out'))

      const result = await service.handBack(deliveryId, courierId, EnumDeliveryStatus.ACCEPTED)

      expect(result).toBe(true)
      const records = noCourierRecords()
      expect(records).toHaveLength(1)
      expect(records[0].messageCode).toBe('NO_COURIER_AVAILABLE')
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining(`Could not read the skip list of delivery ${deliveryId}`)
      )
      // The matching step did not fail as a whole.
      expect(errorSpy).not.toHaveBeenCalledWith(expect.stringContaining('Could not start matching after delivery'))
    })

    it('the left out count (spec 0066) stays on the record beside the skipped riders', async () => {
      mockDeliveryMatchingService.countLeftOutForPosition = jest.fn().mockResolvedValue(2)

      await service.handBack(deliveryId, courierId, EnumDeliveryStatus.ACCEPTED)

      const records = noCourierRecords()
      expect(records).toHaveLength(1)
      expect(records[0].messageCode).toBe('NO_COURIER_AVAILABLE_SKIPPING')
      expect(records[0].messageParams).toEqual({
        leftOutNoRecentPosition: 2,
        skipped: [{ part: 'SKIPPED_UNTIL', params: { courierId, until: new Date(SKIP_END).toISOString() } }],
      })
    })

    it('when the order is offered again is unchanged: the backstop retry is set noCourierRetrySeconds ahead, not at the skip end', async () => {
      await service.handBack(deliveryId, courierId, EnumDeliveryStatus.ACCEPTED)

      expect(noCourierRecords()[0].messageCode).toBe('NO_COURIER_AVAILABLE_SKIPPING')
      const retries = mockBullMQService.addJob.mock.calls.filter((call: any[]) => call[0] === 'no-courier-retry')
      expect(retries).toHaveLength(1)
      expect(retries[0][1]).toEqual({ deliveryId })
      // getNoCourierRetrySeconds is 60 in the mock.
      expect(retries[0][2]).toEqual(expect.objectContaining({ delay: 60 * 1000 }))
      // Matching itself ran as before.
      expect(mockDeliveryMatchingService.findCourierForDelivery).toHaveBeenCalled()
    })

    it('one record per waiting spell: with a no rider record already newest, a skip writes no second one', async () => {
      savedEvents.push({
        id: 'evt-old',
        deliveryId,
        type: EnumDeliveryEventType.NO_COURIER_AVAILABLE,
        messageCode: 'NO_COURIER_AVAILABLE',
      })

      await service.handBack(deliveryId, courierId, EnumDeliveryStatus.ACCEPTED)

      expect(noCourierRecords()).toHaveLength(0)
      // The backstop retry is still set.
      expect(mockBullMQService.addJob).toHaveBeenCalledWith('no-courier-retry', { deliveryId }, expect.anything())
    })

    // Review ruling (delivery-event.service.ts:3106-3111): a hand back after an admin's reassignment. The waiting spell
    // before it had a no rider record; the reassignment must leave an OFFERED newer than it, or the new rider's hand back
    // writes nothing and the trail keeps the old "no rider free".
    it('a hand back after a reassignment writes a new record with the skip (the spell before it had a plain one)', async () => {
      const newCourierId = 'courier-reassigned-2'
      // An earlier spell: nobody was free, then rider courier-hb-1 got the order and accepted.
      savedEvents.push({
        id: 'evt-old',
        deliveryId,
        type: EnumDeliveryEventType.NO_COURIER_AVAILABLE,
        messageCode: 'NO_COURIER_AVAILABLE',
      })
      // What the reassignment's follow up calls that this file's shared mocks lack (each never throws in the app).
      mockOfferPushService.jobTakenAway = jest.fn()
      mockDeliveryEventRepository.findLatestAddOnJoinOf = jest.fn().mockResolvedValue(null)
      mockCourierRepository.clearLocationIfOfflineAndFree = jest.fn().mockResolvedValue(undefined)
      const held = { id: deliveryId, status: EnumDeliveryStatus.ACCEPTED, partnerId, courierId }
      mockDeliveryRepository.findByIdOrThrow.mockResolvedValue(held as any)
      mockDeliveryRepository.findById.mockResolvedValue(held as any)

      // The admin reassigns it to newCourierId, through the real REASSIGNED path.
      await service.processDeliveryEvent({
        deliveryId,
        type: EnumDeliveryEventType.REASSIGNED,
        actor: EnumEventActor.ADMIN,
        courierId: newCourierId,
        droppedCourierId: courierId,
        source: EnumDeliveryEventSource.OPENCOURIER,
      })
      expect(savedEvents.some((row) => row.type === EnumDeliveryEventType.REASSIGNED && row.transitionSuccessful)).toBe(
        true
      )

      // The new rider accepted (not one of the two types the spell reads) and now hands it back; nobody else is free.
      const waiting = { id: deliveryId, status: EnumDeliveryStatus.ASSIGNING_COURIER, partnerId, courierId: null }
      mockDeliveryRepository.findByIdOrThrow.mockResolvedValue(waiting as any)
      mockDeliveryRepository.findById.mockResolvedValue(waiting as any)
      const result = await service.handBack(deliveryId, newCourierId, EnumDeliveryStatus.ACCEPTED)
      expect(result).toBe(true)

      const records = noCourierRecords()
      expect(records).toHaveLength(1)
      expect(records[0].messageCode).toBe('NO_COURIER_AVAILABLE_SKIPPING')
      expect(records[0].messageParams.skipped).toEqual([
        { part: 'SKIPPED_UNTIL', params: { courierId: newCourierId, until: new Date(SKIP_END).toISOString() } },
      ])
    })
  })
})

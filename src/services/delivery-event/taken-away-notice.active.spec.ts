import { ConfigService } from '@nestjs/config'
import {
  EnumCourierStatus,
  EnumDeliveryEventSource,
  EnumDeliveryEventType,
  EnumDeliveryStatus,
  EnumDispatchStopReason,
  EnumEventActor,
} from '@prisma/types'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { DeliveryEntity } from 'src/domains/delivery/entities/delivery.entity'
import { eventText } from 'src/domains/delivery-event/event-text'
import { BullMQService } from 'src/integrations/bullMQ/bullMQ.service'
import { CourierCompensationRepository } from 'src/persistence/repositories/courier-compensation.repository'
import { CourierDeviceRepository } from 'src/persistence/repositories/courier-device.repository'
import { CourierRepository } from 'src/persistence/repositories/courier.repository'
import { DeliveryEventRepository } from 'src/persistence/repositories/delivery-event.repository'
import { DeliveryRepository } from 'src/persistence/repositories/delivery.repository'
import { CacheService } from '../cache/cache.service'
import { DeliveryCalculationService } from '../delivery-calculation/delivery-calculation.service'
import { DeliveryMatchingService } from '../delivery-matching/delivery-matching.service'
import { OsrmRoutingService } from '../osrm/osrm-routing.service'
import { PartnerWebhookService } from '../partner-webhooks/partner-webhooks.service'
import { OfferPushService } from '../pushNotification/offer-push.service'
import { PushNotificationService } from '../pushNotification/pushNotification.service'
import { TaskBusScheduler } from '../taskBus/models/TaskBusScheduler'
import { TaskBusService } from '../taskBus/taskBus.service'
import { WebsocketDispatcher } from '../websocket/models/WebsocketDispatcher'
import { DeliveryEventService } from './delivery-event.service'

// Spec 0070 (AC-1, AC-9) & review ruling (fd88f8c):
// - Reassign commits REASSIGNED for the dropped rider (never the new rider) and pushes JOB_TAKEN_AWAY('REASSIGNED').
// - Dispatch stop return commits RETURNED_TO_WAITING and pushes JOB_TAKEN_AWAY('DISPATCH_STOP') even if follow-up read throws.
// - Uncommitted / failed acts never push and never appear in findTakenAwayFromCourier.
describe('DeliveryEventService taken-away notice & push triggers (Spec 0070 AC-1, AC-9)', () => {
  const deliveryId = 'del-0070-1'
  const droppedRiderId = 'courier-0070-dropped'
  const newRiderId = 'courier-0070-new'
  const partnerId = 'partner-0070-1'
  const adminUserId = 'admin-0070-1'

  interface StoredEvent {
    id: string
    deliveryId: string
    type: EnumDeliveryEventType
    courierId: string | null
    transitionSuccessful: boolean
    occurredAt: Date
    oldStatus: EnumDeliveryStatus | null
    newStatus: EnumDeliveryStatus | null
    messageParams: Record<string, unknown> | null
    delivery: {
      orderReference: string | null
      pickupBusinessName: string | null
      pickupName: string
      currencyCode: string
    }
  }

  let storedEvents: StoredEvent[]
  let deliveryEventRepository: DeliveryEventRepository
  let deliveryRepository: any
  let courierRepository: any
  let websocketDispatcher: any
  let partnerWebhookService: any
  let offerPushService: any
  let courierCompensationRepository: any
  let service: DeliveryEventService

  const makeDelivery = (overrides: Partial<any> = {}): DeliveryEntity =>
    new DeliveryEntity({
      id: deliveryId,
      partnerId,
      status: EnumDeliveryStatus.ACCEPTED,
      courierId: droppedRiderId,
      matchedCourierId: null,
      offeredAt: null,
      offerExpiresAt: null,
      offerGroupId: null,
      stopSequence: null,
      promisedReadyAt: null,
      readyAt: null,
      foodReadyAt: null,
      arrivedAtPickupAt: null,
      undispatchedAt: null,
      waitPayOwedAt: null,
      totalCost: 600,
      totalCompensation: 450,
      fee: 150,
      feePercentage: 25,
      currencyCode: 'EUR',
      updatedAt: new Date(),
      ...overrides,
    } as any)

  // Builds a stateful fake Prisma client for DeliveryEventRepository so we can verify both
  // what DeliveryEventService writes and what findTakenAwayFromCourier reads back.
  const makeEventRepo = () => {
    const createImpl = jest.fn(async ({ data }: { data: any }) => {
      const row: StoredEvent = {
        id: data.id ?? `evt-${storedEvents.length + 1}`,
        deliveryId: data.deliveryId,
        type: data.type,
        courierId: data.courierId ?? null,
        transitionSuccessful: data.transitionSuccessful,
        occurredAt: data.occurredAt ?? new Date(),
        oldStatus: data.oldStatus ?? null,
        newStatus: data.newStatus ?? null,
        messageParams: data.messageParams ?? null,
        delivery: {
          orderReference: 'ORD-70',
          pickupBusinessName: 'Volos Diner',
          pickupName: 'Volos Diner',
          currencyCode: 'EUR',
        },
      }
      storedEvents.push(row)
      return row
    })

    const fakePrisma = {
      deliveryEvent: {
        create: createImpl,
        findUnique: jest.fn(async ({ where }: { where: { id: string } }) =>
          storedEvents.find((e) => e.id === where.id) ?? null
        ),
        findFirst: jest.fn().mockResolvedValue(null),
        findMany: jest.fn(async ({ where }: { where: any }) =>
          storedEvents.filter((row) => {
            if (where.courierId !== undefined && row.courierId !== where.courierId) return false
            if (where.transitionSuccessful !== undefined && row.transitionSuccessful !== where.transitionSuccessful) {
              return false
            }
            if (Array.isArray(where.type?.in) && !where.type.in.includes(row.type)) return false
            if (where.occurredAt?.gte && row.occurredAt.getTime() < where.occurredAt.gte.getTime()) return false
            return true
          })
        ),
      },
    }

    return { repo: new DeliveryEventRepository(fakePrisma as any), fakePrisma }
  }

  const createService = (pushService: OfferPushService) =>
    new DeliveryEventService(
      { get: jest.fn() } as unknown as ConfigService,
      websocketDispatcher as unknown as WebsocketDispatcher,
      courierRepository as unknown as CourierRepository,
      deliveryRepository as unknown as DeliveryRepository,
      deliveryEventRepository,
      { scheduleTask: jest.fn() } as unknown as TaskBusScheduler,
      { registerTaskHandler: jest.fn() } as unknown as TaskBusService,
      partnerWebhookService as unknown as PartnerWebhookService,
      { findCourierForDelivery: jest.fn().mockResolvedValue(null) } as unknown as DeliveryMatchingService,
      {
        calculateDeliveryAmountsForMatchedCourier: jest.fn().mockResolvedValue({
          totalCost: 600,
          totalCompensation: 450,
          fee: 150,
          feePercentage: 25,
        }),
      } as unknown as DeliveryCalculationService,
      {
        addJob: jest.fn().mockResolvedValue(undefined),
        removeDelayedJobsWithIdPrefix: jest.fn().mockResolvedValue(undefined),
      } as unknown as BullMQService,
      {
        instanceConfig: {
          getOfferExpiryEnabled: jest.fn().mockResolvedValue(false),
          getOfferExpirySeconds: jest.fn().mockResolvedValue(60),
          getOfferSkipMinutes: jest.fn().mockResolvedValue(20),
          getOfferTimingEnabled: jest.fn().mockResolvedValue(false),
          getNoCourierRetrySeconds: jest.fn().mockResolvedValue(30),
          getWaitPayEnabled: jest.fn().mockResolvedValue(false),
        },
      } as unknown as ConfigDomainService,
      {
        get: jest.fn().mockResolvedValue(null),
        getOrDefault: jest.fn().mockResolvedValue([]),
        save: jest.fn().mockResolvedValue(undefined),
        delete: jest.fn().mockResolvedValue(undefined),
        addWithOwnExpiry: jest.fn().mockResolvedValue(undefined),
        removeMember: jest.fn().mockResolvedValue(undefined),
        membersStillCounting: jest.fn().mockResolvedValue([]),
      } as unknown as CacheService,
      pushService,
      { findOn: jest.fn().mockResolvedValue(null) } as any,
      { getRoute: jest.fn() } as any,
      courierCompensationRepository as unknown as CourierCompensationRepository,
      { create: jest.fn(), findByWaitOf: jest.fn().mockResolvedValue(null) } as any,
      { closeOpenForDelivery: jest.fn().mockResolvedValue(undefined) } as any,
      { create: jest.fn().mockResolvedValue({ id: 'reason-1' }) } as any
    )

  beforeEach(() => {
    storedEvents = []
    const { repo, fakePrisma } = makeEventRepo()
    deliveryEventRepository = repo

    deliveryRepository = {
      findById: jest.fn(async () => makeDelivery()),
      findByIdOrThrow: jest.fn(async () => makeDelivery()),
      inTransaction: jest.fn(async (work: (tx: any) => Promise<any>) => work(fakePrisma)),
      updateIfMatches: jest.fn().mockResolvedValue(true),
      update: jest.fn(),
      settleStopSequence: jest.fn().mockResolvedValue(0),
      findOpenOffersForCourier: jest.fn().mockResolvedValue([]),
    }

    courierRepository = {
      findById: jest.fn(async (id: string) => ({
        id,
        userId: `user-${id}`,
        status: EnumCourierStatus.ONLINE,
        deactivatedAt: null,
      })),
      findByIdOrThrow: jest.fn(async (id: string) => ({
        id,
        userId: `user-${id}`,
        status: EnumCourierStatus.ONLINE,
        deactivatedAt: null,
      })),
      clearLocationIfOfflineAndFree: jest.fn().mockResolvedValue(undefined),
    }

    websocketDispatcher = {
      dispatchDeliveryStatusUpdated: jest.fn().mockResolvedValue(undefined),
      sendOfferToCourier: jest.fn().mockResolvedValue(undefined),
      sendOfferEnded: jest.fn().mockResolvedValue(undefined),
    }

    partnerWebhookService = {
      sendDeliveryUpdatePartnerWebhook: jest.fn().mockResolvedValue(undefined),
    }

    offerPushService = {
      newOffer: jest.fn(),
      offerEnded: jest.fn(),
      jobCancelled: jest.fn(),
      jobTakenAway: jest.fn(),
    }

    courierCompensationRepository = {
      create: jest.fn().mockResolvedValue({ id: 'comp-stop-1' }),
    }

    service = createService(offerPushService as unknown as OfferPushService)
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  describe('Reassign (processDeliveryEvent -> followUpReassigned)', () => {
    test('records REASSIGNED for the dropped rider (not the new rider) and calls jobTakenAway(droppedRider, deliveryId, REASSIGNED)', async () => {
      const beforeMove = makeDelivery({ status: EnumDeliveryStatus.PICKED_UP, courierId: droppedRiderId })
      const afterMove = makeDelivery({
        status: EnumDeliveryStatus.ASSIGNING_COURIER,
        courierId: null,
        matchedCourierId: newRiderId,
      })
      deliveryRepository.findByIdOrThrow
        .mockResolvedValueOnce(beforeMove)
        .mockResolvedValueOnce(afterMove)

      await service.processDeliveryEvent({
        deliveryId,
        type: EnumDeliveryEventType.REASSIGNED,
        actor: EnumEventActor.ADMIN,
        source: EnumDeliveryEventSource.OPENCOURIER,
        courierId: newRiderId,
        droppedCourierId: droppedRiderId,
        adminUserId,
        message: 'Reassigned to closer rider',
        messageCode: 'REASSIGNED',
        messageParams: { awardId: 'comp-reassign-70' },
      })

      // Push targets the dropped rider with kind REASSIGNED, never the new rider.
      expect(offerPushService.jobTakenAway).toHaveBeenCalledTimes(1)
      expect(offerPushService.jobTakenAway).toHaveBeenCalledWith(droppedRiderId, deliveryId, 'REASSIGNED')

      // Trail check (AC-1): findTakenAwayFromCourier lists this row for the dropped rider and NOT the new rider.
      const since = new Date(Date.now() - 60_000)
      const forDropped = await deliveryEventRepository.findTakenAwayFromCourier(droppedRiderId, since)
      const forNew = await deliveryEventRepository.findTakenAwayFromCourier(newRiderId, since)
      expect(forDropped).toHaveLength(1)
      expect(forDropped[0]!.type).toBe(EnumDeliveryEventType.REASSIGNED)
      expect(forDropped[0]!.oldStatus).toBe(EnumDeliveryStatus.PICKED_UP)
      expect(forNew).toHaveLength(0)
    })

    test('still calls jobTakenAway(droppedRider, deliveryId, REASSIGNED) even if followUpReassigned delivery read throws', async () => {
      jest.spyOn((service as any).logger, 'error').mockImplementation(() => undefined)
      deliveryRepository.findByIdOrThrow
        .mockResolvedValueOnce(makeDelivery({ status: EnumDeliveryStatus.ACCEPTED, courierId: droppedRiderId }))
        // Second read inside followUpReassigned throws.
        .mockRejectedValueOnce(new Error('DB hiccup on post-commit read'))

      await service.processDeliveryEvent({
        deliveryId,
        type: EnumDeliveryEventType.REASSIGNED,
        actor: EnumEventActor.ADMIN,
        source: EnumDeliveryEventSource.OPENCOURIER,
        courierId: newRiderId,
        droppedCourierId: droppedRiderId,
        adminUserId,
      })

      expect(offerPushService.jobTakenAway).toHaveBeenCalledTimes(1)
      expect(offerPushService.jobTakenAway).toHaveBeenCalledWith(droppedRiderId, deliveryId, 'REASSIGNED')
    })

    test('does NOT call jobTakenAway and lists nothing when Reassign loses its race (updateIfMatches returns false)', async () => {
      deliveryRepository.findByIdOrThrow.mockResolvedValueOnce(
        makeDelivery({ status: EnumDeliveryStatus.ACCEPTED, courierId: droppedRiderId })
      )
      deliveryRepository.updateIfMatches.mockResolvedValueOnce(false)

      await service.processDeliveryEvent({
        deliveryId,
        type: EnumDeliveryEventType.REASSIGNED,
        actor: EnumEventActor.ADMIN,
        source: EnumDeliveryEventSource.OPENCOURIER,
        courierId: newRiderId,
        droppedCourierId: droppedRiderId,
        adminUserId,
      })

      expect(offerPushService.jobTakenAway).not.toHaveBeenCalled()
      // Failed REASSIGNED event was saved for audit, but findTakenAwayFromCourier must exclude it.
      expect(storedEvents.some((e) => e.type === EnumDeliveryEventType.REASSIGNED && !e.transitionSuccessful)).toBe(true)
      const listed = await deliveryEventRepository.findTakenAwayFromCourier(droppedRiderId, new Date(Date.now() - 60_000))
      expect(listed).toEqual([])
    })

    test('a failing push never makes processDeliveryEvent(REASSIGNED) throw (real OfferPushService)', async () => {
      const failingPush = new OfferPushService(
        {
          isEnabled: jest.fn().mockReturnValue(true),
          sendData: jest.fn().mockRejectedValue(new Error('FCM down')),
        } as unknown as PushNotificationService,
        {
          findTokensForCourier: jest.fn().mockResolvedValue(['tok-1']),
          deleteByTokens: jest.fn(),
        } as unknown as CourierDeviceRepository,
        deliveryRepository,
        { addJob: jest.fn() } as unknown as BullMQService,
        { registerTaskHandler: jest.fn() } as unknown as TaskBusService,
        courierRepository,
        { getRoute: jest.fn() } as unknown as OsrmRoutingService
      )
      jest.spyOn((failingPush as any).logger, 'error').mockImplementation(() => undefined)
      const serviceWithRealPush = createService(failingPush)

      deliveryRepository.findByIdOrThrow
        .mockResolvedValueOnce(makeDelivery({ status: EnumDeliveryStatus.ACCEPTED, courierId: droppedRiderId }))
        .mockResolvedValueOnce(
          makeDelivery({ status: EnumDeliveryStatus.ASSIGNING_COURIER, courierId: null, matchedCourierId: newRiderId })
        )

      await expect(
        serviceWithRealPush.processDeliveryEvent({
          deliveryId,
          type: EnumDeliveryEventType.REASSIGNED,
          actor: EnumEventActor.ADMIN,
          source: EnumDeliveryEventSource.OPENCOURIER,
          courierId: newRiderId,
          droppedCourierId: droppedRiderId,
          adminUserId,
        })
      ).resolves.toBeUndefined()

      // Let the fire-and-forget push settle without any unhandled rejection.
      await new Promise((resolve) => setImmediate(resolve))
    })
  })

  describe('Dispatch stop return (returnToWaitingForDispatchStop)', () => {
    const stopText = eventText('DISPATCH_STOP_RETURNED', { reason: EnumDispatchStopReason.HEAT })
    const stopPayout = {
      menu: { FULL_COMPENSATION: 100 },
      defaultPolicy: 'FULL_COMPENSATION',
      message: 'Dispatch stopped (heat): delivery returned to waiting',
    }

    test('writes RETURNED_TO_WAITING + pay record and calls jobTakenAway(courierId, deliveryId, DISPATCH_STOP)', async () => {
      const result = await service.returnToWaitingForDispatchStop(
        deliveryId,
        droppedRiderId,
        EnumEventActor.ADMIN,
        stopText,
        stopPayout
      )

      expect(result.returned).toBe(true)
      expect(offerPushService.jobTakenAway).toHaveBeenCalledTimes(1)
      expect(offerPushService.jobTakenAway).toHaveBeenCalledWith(droppedRiderId, deliveryId, 'DISPATCH_STOP')

      // Verify both RETURNED_TO_WAITING and COURIER_PAID_FOR_DISPATCH_STOP DeliveryEvents were emitted.
      expect(storedEvents.some((e) => e.type === EnumDeliveryEventType.RETURNED_TO_WAITING && e.transitionSuccessful)).toBe(true)
      expect(
        storedEvents.some((e) => e.type === EnumDeliveryEventType.COURIER_PAID_FOR_DISPATCH_STOP && e.transitionSuccessful)
      ).toBe(true)

      const listed = await deliveryEventRepository.findTakenAwayFromCourier(droppedRiderId, new Date(Date.now() - 60_000))
      expect(listed).toHaveLength(1)
      expect(listed[0]!.type).toBe(EnumDeliveryEventType.RETURNED_TO_WAITING)
    })

    // Review ruling (fd88f8c): jobTakenAway sits outside the post-commit try/catch, so a failed delivery read never skips it.
    test('STILL calls jobTakenAway(DISPATCH_STOP) when the post-commit follow-up delivery read throws', async () => {
      jest.spyOn((service as any).logger, 'error').mockImplementation(() => undefined)
      deliveryRepository.findById.mockResolvedValueOnce(
        makeDelivery({ status: EnumDeliveryStatus.ACCEPTED, courierId: droppedRiderId })
      )
      // Simulate the post-commit findByIdOrThrow failing inside the notification try block.
      deliveryRepository.findByIdOrThrow.mockRejectedValueOnce(new Error('DB connection dropped after commit'))

      const result = await service.returnToWaitingForDispatchStop(
        deliveryId,
        droppedRiderId,
        EnumEventActor.ADMIN,
        stopText,
        stopPayout
      )

      expect(result.returned).toBe(true)
      expect(offerPushService.jobTakenAway).toHaveBeenCalledTimes(1)
      expect(offerPushService.jobTakenAway).toHaveBeenCalledWith(droppedRiderId, deliveryId, 'DISPATCH_STOP')
    })

    test('STILL calls jobTakenAway(DISPATCH_STOP) when notifyPartner or notifyCourier throws inside the follow-up try', async () => {
      jest.spyOn((service as any).logger, 'error').mockImplementation(() => undefined)
      partnerWebhookService.sendDeliveryUpdatePartnerWebhook.mockRejectedValueOnce(new Error('Webhook timeout'))

      const result = await service.returnToWaitingForDispatchStop(
        deliveryId,
        droppedRiderId,
        EnumEventActor.ADMIN,
        stopText,
        stopPayout
      )

      expect(result.returned).toBe(true)
      expect(offerPushService.jobTakenAway).toHaveBeenCalledTimes(1)
      expect(offerPushService.jobTakenAway).toHaveBeenCalledWith(droppedRiderId, deliveryId, 'DISPATCH_STOP')
    })

    test('does NOT call jobTakenAway when written is false (conditional write missed) or delivery is already picked up', async () => {
      // Case 1: conditional write misses (rider picked up meanwhile).
      deliveryRepository.updateIfMatches.mockResolvedValueOnce(false)
      const missedResult = await service.returnToWaitingForDispatchStop(
        deliveryId,
        droppedRiderId,
        EnumEventActor.ADMIN,
        stopText,
        stopPayout
      )
      expect(missedResult).toEqual({ returned: false })
      expect(offerPushService.jobTakenAway).not.toHaveBeenCalled()

      // Case 2: delivery already PICKED_UP on initial read.
      deliveryRepository.findById.mockResolvedValueOnce(
        makeDelivery({ status: EnumDeliveryStatus.PICKED_UP, courierId: droppedRiderId })
      )
      const alreadyPickedUp = await service.returnToWaitingForDispatchStop(
        deliveryId,
        droppedRiderId,
        EnumEventActor.ADMIN,
        stopText,
        stopPayout
      )
      expect(alreadyPickedUp).toEqual({ returned: false })
      expect(offerPushService.jobTakenAway).not.toHaveBeenCalled()
    })

    test('a failing push never makes returnToWaitingForDispatchStop throw (real OfferPushService)', async () => {
      const failingPush = new OfferPushService(
        {
          isEnabled: jest.fn().mockReturnValue(true),
          sendData: jest.fn().mockRejectedValue(new Error('FCM down')),
        } as unknown as PushNotificationService,
        {
          findTokensForCourier: jest.fn().mockResolvedValue(['tok-1']),
          deleteByTokens: jest.fn(),
        } as unknown as CourierDeviceRepository,
        deliveryRepository,
        { addJob: jest.fn() } as unknown as BullMQService,
        { registerTaskHandler: jest.fn() } as unknown as TaskBusService,
        courierRepository,
        { getRoute: jest.fn() } as unknown as OsrmRoutingService
      )
      jest.spyOn((failingPush as any).logger, 'error').mockImplementation(() => undefined)
      const serviceWithRealPush = createService(failingPush)

      const res = await serviceWithRealPush.returnToWaitingForDispatchStop(
        deliveryId,
        droppedRiderId,
        EnumEventActor.ADMIN,
        stopText,
        stopPayout
      )

      expect(res.returned).toBe(true)
      await new Promise((resolve) => setImmediate(resolve))
    })
  })
})

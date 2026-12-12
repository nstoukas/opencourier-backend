import { ConfigService } from '@nestjs/config'
import {
  EnumCourierStatus,
  EnumDeliveryEventSource,
  EnumDeliveryEventType,
  EnumDeliveryStatus,
  EnumEventActor,
  Prisma,
} from '@prisma/types'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { DeliveryEntity } from 'src/domains/delivery/entities/delivery.entity'
import { eventText } from 'src/domains/delivery-event/event-text'
import { adminOfferReason } from 'src/domains/matching/offer-reason'
import { BullMQService } from 'src/integrations/bullMQ/bullMQ.service'
import { CourierCompensationRepository } from 'src/persistence/repositories/courier-compensation.repository'
import { CourierRepository } from 'src/persistence/repositories/courier.repository'
import { DeliveryEventRepository } from 'src/persistence/repositories/delivery-event.repository'
import { DeliveryRepository } from 'src/persistence/repositories/delivery.repository'
import { CacheService } from '../cache/cache.service'
import { DeliveryCalculationService } from '../delivery-calculation/delivery-calculation.service'
import { DeliveryMatchingService } from '../delivery-matching/delivery-matching.service'
import { PartnerWebhookService } from '../partner-webhooks/partner-webhooks.service'
import { OfferPushService } from '../pushNotification/offer-push.service'
import { TaskBusScheduler } from '../taskBus/models/TaskBusScheduler'
import { TaskBusService } from '../taskBus/taskBus.service'
import { WebsocketDispatcher } from '../websocket/models/WebsocketDispatcher'
import { DeliveryEventService } from './delivery-event.service'

// Spec 0064 (row 205): The give back and REASSIGNED saved with their events through writeWithEvent.
// Covers AC-1 to AC-7 here (AC-8 lives in delivery.domain.service.active.spec.ts).
const CUID_PATTERN = /^c[a-z0-9]{24}$/

describe('Spec 0064: Give back and REASSIGNED saved with their events (AC-1 to AC-7)', () => {
  const deliveryId = 'del-0064-1'
  const secondDeliveryId = 'del-0064-2'
  const droppedRiderId = 'courier-0064-dropped'
  const newRiderId = 'courier-0064-new'
  const partnerId = 'partner-0064-1'
  const adminUserId = 'admin-0064-1'
  const offerGroupId = 'grp-0064-1'
  const offeredAt = new Date('2026-12-03T11:50:00.000Z')
  const offerExpiresAt = new Date('2026-12-03T11:51:00.000Z')
  // Safely in the past so wait pay (after 5 free minutes) is owed when leaving COURIER_ARRIVED_AT_PICKUP_LOCATION.
  const arrivedAt = new Date(Date.now() - 20 * 60_000)
  const promisedReadyAt = new Date(Date.now() - 20 * 60_000)

  let txCounter: number
  let createdTxs: Array<{ txId: number }>
  let order: string[]

  let deliveryRepository: any
  let deliveryEventRepository: any
  let courierRepository: any
  let cacheService: any
  let websocketDispatcher: any
  let offerPushService: any
  let partnerWebhookService: any
  let deliveryMatchingService: any
  let deliveryCalculationService: any
  let bullMQService: any
  let configDomainService: any
  let dispatchStopRepository: any
  let removalRequestRepository: any
  let courierCompensationRepository: any
  let partnerChargeRepository: any
  let offerReasonRepository: any

  let service: DeliveryEventService

  const makeDelivery = (id: string, overrides: Partial<any> = {}): DeliveryEntity =>
    new DeliveryEntity({
      id,
      partnerId,
      status: EnumDeliveryStatus.ASSIGNING_COURIER,
      matchedCourierId: droppedRiderId,
      courierId: droppedRiderId,
      offeredAt,
      offerExpiresAt,
      offerGroupId: null,
      stopSequence: null,
      promisedReadyAt,
      readyAt: promisedReadyAt,
      foodReadyAt: null,
      arrivedAtPickupAt: null,
      undispatchedAt: null,
      waitPayOwedAt: null,
      totalCost: 600,
      totalCompensation: 500,
      fee: 100,
      feePercentage: 20,
      currencyCode: 'EUR',
      updatedAt: new Date(),
      ...overrides,
    } as any)

  // Simulates a DB transaction whose writes run on a fake tx and then throws as if the DB reply was lost after commit.
  const mockCommitThenThrow = (error: Error) => {
    deliveryRepository.inTransaction.mockImplementationOnce(async (work: (tx: unknown) => Promise<unknown>) => {
      const tx = { txId: ++txCounter }
      createdTxs.push(tx)
      order.push(`tx:${tx.txId}:start`)
      await work(tx)
      order.push(`tx:${tx.txId}:commit-lost-reply`)
      throw error
    })
    deliveryEventRepository.existsById.mockResolvedValueOnce(true)
  }

  beforeEach(() => {
    txCounter = 0
    createdTxs = []
    order = []

    deliveryRepository = {
      findById: jest.fn(async (id: string) =>
        makeDelivery(id, { status: EnumDeliveryStatus.ASSIGNING_COURIER, courierId: null, matchedCourierId: null })
      ),
      findByIdOrThrow: jest.fn(async (id: string) =>
        makeDelivery(id, { status: EnumDeliveryStatus.ASSIGNING_COURIER, courierId: null, matchedCourierId: newRiderId })
      ),
      // Each transaction gets a unique token object so tests prove updateIfMatches and event create used the same tx.
      inTransaction: jest.fn(async (work: (tx: unknown) => Promise<unknown>) => {
        const tx = { txId: ++txCounter }
        createdTxs.push(tx)
        order.push(`tx:${tx.txId}:start`)
        try {
          const result = await work(tx)
          order.push(`tx:${tx.txId}:commit`)
          return result
        } catch (err) {
          order.push(`tx:${tx.txId}:abort`)
          throw err
        }
      }),
      update: jest.fn(),
      updateIfMatches: jest.fn(async (id: string, _where: unknown, _data: unknown, tx?: { txId?: number }) => {
        order.push(`updateIfMatches:${id}:tx=${tx?.txId ?? 'none'}`)
        return true
      }),
      findTakenNotAccepted: jest.fn().mockResolvedValue([]),
      settleStopSequence: jest.fn(async (groupId: string) => {
        order.push(`settleStopSequence:${groupId}`)
        return 1
      }),
      findIdsWaitingForCourierOldestFirst: jest.fn().mockResolvedValue([]),
      findOpenOffersForCourier: jest.fn().mockResolvedValue([]),
      findLatestNoCourierAvailableAt: jest.fn().mockResolvedValue(new Map()),
      holdsSiblingLeg: jest.fn().mockResolvedValue(false),
    }

    deliveryEventRepository = {
      create: jest.fn(async (row: Record<string, unknown>, tx?: { txId?: number }) => {
        order.push(`eventCreate:${row.deliveryId}:${row.type}:tx=${tx?.txId ?? 'none'}`)
        return { id: row.id ?? `evt-${order.length}`, ...row }
      }),
      existsById: jest.fn().mockResolvedValue(false),
      findLatestOfTypes: jest.fn().mockResolvedValue(null),
      findLatestAddOnJoinOf: jest.fn().mockResolvedValue(null),
      findWaitEvents: jest.fn().mockResolvedValue([]),
      findWaitPaidMessages: jest.fn().mockResolvedValue([]),
      hasSuccessfulReassignedWithMessage: jest.fn().mockResolvedValue(false),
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
      hasActiveSos: jest.fn().mockResolvedValue(false),
      isDeactivatedWaitingForLock: jest.fn().mockResolvedValue(false),
      clearLocationIfOfflineAndFree: jest.fn(async () => {
        order.push('afterEventSaved:clearLocationIfOfflineAndFree')
      }),
    }

    cacheService = {
      get: jest.fn().mockResolvedValue(null),
      getOrDefault: jest.fn().mockResolvedValue([]),
      save: jest.fn().mockResolvedValue(undefined),
      delete: jest.fn().mockResolvedValue(undefined),
      addWithOwnExpiry: jest.fn().mockResolvedValue(undefined),
      removeMember: jest.fn().mockResolvedValue(undefined),
      membersStillCounting: jest.fn().mockResolvedValue([]),
    }

    websocketDispatcher = {
      dispatchDeliveryStatusUpdated: jest.fn((userId: string) => {
        order.push(`notifyCourier:${userId}`)
      }),
      sendOfferToCourier: jest.fn(async (userId: string) => {
        order.push(`sendOfferSocket:${userId}`)
      }),
      sendOfferEnded: jest.fn().mockResolvedValue(undefined),
    }

    offerPushService = {
      newOffer: jest.fn((riderId: string, delId: string) => {
        order.push(`offerPush:${riderId}:${delId}`)
      }),
      jobTakenAway: jest.fn(),
      offerEnded: jest.fn(),
    }

    partnerWebhookService = {
      sendDeliveryUpdatePartnerWebhook: jest.fn(async (payload: any) => {
        order.push(`notifyPartner:${payload?.deliveryId}:${payload?.event?.type}`)
      }),
    }

    deliveryMatchingService = {
      findCourierForDelivery: jest.fn(async (delId: string) => {
        order.push(`match:${delId}`)
        return null
      }),
    }

    deliveryCalculationService = {
      calculateDeliveryAmountsForMatchedCourier: jest.fn().mockResolvedValue({
        totalCost: 750,
        totalCompensation: 550,
        fee: 200,
        feePercentage: 25,
      }),
    }

    bullMQService = {
      addJob: jest.fn().mockResolvedValue(undefined),
      removeDelayedJobsWithIdPrefix: jest.fn().mockResolvedValue(undefined),
    }

    configDomainService = {
      instanceConfig: {
        getOfferExpiryEnabled: jest.fn().mockResolvedValue(false),
        getOfferExpirySeconds: jest.fn().mockResolvedValue(60),
        getOfferSkipMinutes: jest.fn().mockResolvedValue(20),
        getOfferTimingEnabled: jest.fn().mockResolvedValue(false),
        getNoCourierRetrySeconds: jest.fn().mockResolvedValue(30),
        getStackPairBlockMinutes: jest.fn().mockResolvedValue(20),
        getWaitPayEnabled: jest.fn().mockResolvedValue(true),
        getWaitPayCentsPerMinute: jest.fn().mockResolvedValue(20),
        getWaitPayFreeMinutes: jest.fn().mockResolvedValue(5),
        getWaitPayStepMinutes: jest.fn().mockResolvedValue(5),
        getWaitPayStepAmount: jest.fn().mockResolvedValue(100),
      },
    }

    dispatchStopRepository = {
      findOn: jest.fn().mockResolvedValue(null),
    }

    removalRequestRepository = {
      closeOpenForDelivery: jest.fn(async (delId: string) => {
        order.push(`afterEventSaved:closeOpenForDelivery:${delId}`)
      }),
    }

    courierCompensationRepository = {
      create: jest.fn().mockResolvedValue({ id: 'comp-wait-1' }),
      findByWaitOf: jest.fn().mockResolvedValue(null),
      findWaitAwards: jest.fn().mockResolvedValue([]),
    }

    partnerChargeRepository = {
      create: jest.fn().mockResolvedValue({ id: 'charge-wait-1' }),
      findByWaitOf: jest.fn().mockResolvedValue(null),
    }

    offerReasonRepository = {
      create: jest.fn(async (eventId: string, delId: string, riderId: string) => {
        order.push(`offerReason:${eventId}:${delId}:${riderId}`)
        return { id: 'reason-1' }
      }),
    }

    service = new DeliveryEventService(
      { get: jest.fn() } as unknown as ConfigService,
      websocketDispatcher as unknown as WebsocketDispatcher,
      courierRepository as unknown as CourierRepository,
      deliveryRepository as unknown as DeliveryRepository,
      deliveryEventRepository as unknown as DeliveryEventRepository,
      { scheduleTask: jest.fn() } as unknown as TaskBusScheduler,
      { registerTaskHandler: jest.fn() } as unknown as TaskBusService,
      partnerWebhookService as unknown as PartnerWebhookService,
      deliveryMatchingService as unknown as DeliveryMatchingService,
      deliveryCalculationService as unknown as DeliveryCalculationService,
      bullMQService as unknown as BullMQService,
      configDomainService as unknown as ConfigDomainService,
      cacheService as unknown as CacheService,
      offerPushService as unknown as OfferPushService,
      dispatchStopRepository,
      { getRoute: jest.fn() } as any,
      courierCompensationRepository as unknown as CourierCompensationRepository,
      partnerChargeRepository,
      removalRequestRepository,
      offerReasonRepository
    )
  })

  // =========================================================================
  // AC-1: Give back uses writeWithEvent (one transaction, exact fields, no processDeliveryEvent)
  // =========================================================================
  describe('AC-1: Give back writes its clear and OFFER_EXPIRED row in one writeWithEvent transaction', () => {
    test('clears all six fields and saves OFFER_EXPIRED row in the same transaction without calling processDeliveryEvent or a second status write', async () => {
      const taken = makeDelivery(deliveryId, {
        status: EnumDeliveryStatus.ASSIGNING_COURIER,
        courierId: droppedRiderId,
        offerGroupId: null,
      })
      deliveryRepository.findTakenNotAccepted.mockResolvedValueOnce([taken])
      dispatchStopRepository.findOn.mockResolvedValueOnce({ id: 'stop-1' })

      const processSpy = jest.spyOn(service, 'processDeliveryEvent')
      const expectedText = eventText('ACCEPT_GIVEN_BACK', { courierId: droppedRiderId, reason: 'STOPPED' })

      const completed = await service.completeTakenAccepts(new Date('2026-12-03T12:00:00.000Z'))

      expect(completed).toBe(0)
      expect(processSpy).not.toHaveBeenCalled()
      // Exactly one transaction and one conditional write; no plain update or second status write.
      expect(deliveryRepository.inTransaction).toHaveBeenCalledTimes(1)
      expect(deliveryRepository.updateIfMatches).toHaveBeenCalledTimes(1)
      expect(deliveryRepository.update).not.toHaveBeenCalled()

      const tx = createdTxs[0]
      expect(deliveryRepository.updateIfMatches).toHaveBeenCalledWith(
        deliveryId,
        { status: EnumDeliveryStatus.ASSIGNING_COURIER, courierId: droppedRiderId },
        {
          courierId: null,
          matchedCourierId: null,
          offeredAt: null,
          offerExpiresAt: null,
          offerGroupId: null,
          stopSequence: Prisma.DbNull,
        },
        tx
      )

      expect(deliveryEventRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          id: expect.stringMatching(CUID_PATTERN),
          deliveryId,
          type: EnumDeliveryEventType.OFFER_EXPIRED,
          actor: EnumEventActor.SYSTEM,
          eventSource: EnumDeliveryEventSource.OPENCOURIER,
          courierId: droppedRiderId,
          message: expectedText.message,
          messageCode: 'ACCEPT_GIVEN_BACK',
          messageParams: { courierId: droppedRiderId, reason: 'STOPPED' },
          oldStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
          newStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
          transitionSuccessful: true,
        }),
        tx
      )

      // Nothing runs inside the transaction other than the clear and its event row.
      expect(order.slice(0, 4)).toEqual([
        'tx:1:start',
        `updateIfMatches:${deliveryId}:tx=1`,
        `eventCreate:${deliveryId}:OFFER_EXPIRED:tx=1`,
        'tx:1:commit',
      ])
    })
  })

  // =========================================================================
  // AC-2: Give back post-commit follow-up order, guards, and no unwanted side effects
  // =========================================================================
  describe('AC-2: Give back post-commit follow-ups, order, and guards', () => {
    test('runs afterEventSaved, warning log, settleStackStops (when offerGroupId set), offerOrWait, then ensureBackstopIfStillWaiting; no partner webhook, no rider notice, no skip list', async () => {
      const taken = makeDelivery(deliveryId, {
        status: EnumDeliveryStatus.ASSIGNING_COURIER,
        courierId: droppedRiderId,
        offerGroupId,
      })
      deliveryRepository.findTakenNotAccepted.mockResolvedValueOnce([taken])
      dispatchStopRepository.findOn.mockResolvedValueOnce({ id: 'stop-1' })

      const warnSpy = jest.spyOn((service as any).logger, 'warn').mockImplementation((...args: unknown[]) => {
        if (String(args[0]).includes('not completed')) order.push('warn:giveBack')
      })
      const offerOrWaitSpy = jest.spyOn(service, 'offerOrWait').mockImplementation(async (id: string) => {
        order.push(`offerOrWait:${id}`)
      })
      const backstopSpy = jest
        .spyOn(service as any, 'ensureBackstopIfStillWaiting')
        .mockImplementation(async (...args: unknown[]) => {
          order.push(`ensureBackstop:${String(args[0])}`)
        })

      await service.completeTakenAccepts(new Date('2026-12-03T12:00:00.000Z'))

      expect(order).toEqual([
        'tx:1:start',
        `updateIfMatches:${deliveryId}:tx=1`,
        `eventCreate:${deliveryId}:OFFER_EXPIRED:tx=1`,
        'tx:1:commit',
        `afterEventSaved:closeOpenForDelivery:${deliveryId}`,
        'afterEventSaved:clearLocationIfOfflineAndFree',
        'warn:giveBack',
        `settleStopSequence:${offerGroupId}`,
        `offerOrWait:${deliveryId}`,
        `ensureBackstop:${deliveryId}`,
      ])

      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining(`Accept of delivery ${deliveryId}`))
      expect(deliveryRepository.settleStopSequence).toHaveBeenCalledWith(offerGroupId)
      expect(offerOrWaitSpy).toHaveBeenCalledWith(deliveryId)
      expect(backstopSpy).toHaveBeenCalledWith(deliveryId)

      // No restaurant webhook, no rider notice, and never skip lists the rider (decision 172.4).
      expect(partnerWebhookService.sendDeliveryUpdatePartnerWebhook).not.toHaveBeenCalled()
      expect(websocketDispatcher.dispatchDeliveryStatusUpdated).not.toHaveBeenCalled()
      expect(websocketDispatcher.sendOfferEnded).not.toHaveBeenCalled()
      expect(offerPushService.offerEnded).not.toHaveBeenCalled()
      expect(cacheService.addWithOwnExpiry).not.toHaveBeenCalled()
      expect(cacheService.save).not.toHaveBeenCalled()
    })

    test('does not call settleStopSequence when the taken row had offerGroupId null', async () => {
      const taken = makeDelivery(deliveryId, {
        status: EnumDeliveryStatus.ASSIGNING_COURIER,
        courierId: droppedRiderId,
        offerGroupId: null,
      })
      deliveryRepository.findTakenNotAccepted.mockResolvedValueOnce([taken])
      courierRepository.hasActiveSos.mockResolvedValueOnce(true)

      const offerOrWaitSpy = jest.spyOn(service, 'offerOrWait').mockResolvedValueOnce(undefined)
      const backstopSpy = jest.spyOn(service as any, 'ensureBackstopIfStillWaiting').mockResolvedValueOnce(undefined)

      await service.completeTakenAccepts(new Date('2026-12-03T12:00:00.000Z'))

      expect(deliveryRepository.settleStopSequence).not.toHaveBeenCalled()
      expect(offerOrWaitSpy).toHaveBeenCalledWith(deliveryId)
      expect(backstopSpy).toHaveBeenCalledWith(deliveryId)
    })

    test('skips offerOrWait and backstop when the delivery is no longer ASSIGNING_COURIER (e.g. CANCELED)', async () => {
      const taken = makeDelivery(deliveryId, {
        status: EnumDeliveryStatus.ASSIGNING_COURIER,
        courierId: droppedRiderId,
        offerGroupId,
      })
      deliveryRepository.findTakenNotAccepted.mockResolvedValueOnce([taken])
      courierRepository.hasActiveSos.mockResolvedValueOnce(true)
      // Delivery was cancelled between commit and follow-up.
      deliveryRepository.findById.mockResolvedValueOnce(
        makeDelivery(deliveryId, { status: EnumDeliveryStatus.CANCELED, courierId: null, matchedCourierId: null })
      )

      const offerOrWaitSpy = jest.spyOn(service, 'offerOrWait')
      const backstopSpy = jest.spyOn(service as any, 'ensureBackstopIfStillWaiting')

      await service.completeTakenAccepts(new Date('2026-12-03T12:00:00.000Z'))

      expect(deliveryRepository.settleStopSequence).toHaveBeenCalledWith(offerGroupId)
      expect(offerOrWaitSpy).not.toHaveBeenCalled()
      expect(backstopSpy).not.toHaveBeenCalled()
    })

    test('a throwing offerOrWait is caught and logged, backstop still runs, and the loop continues to the next order', async () => {
      const taken1 = makeDelivery(deliveryId, {
        status: EnumDeliveryStatus.ASSIGNING_COURIER,
        courierId: droppedRiderId,
        offerGroupId: null,
      })
      const taken2 = makeDelivery(secondDeliveryId, {
        status: EnumDeliveryStatus.ASSIGNING_COURIER,
        courierId: newRiderId,
        offerGroupId: null,
      })
      deliveryRepository.findTakenNotAccepted.mockResolvedValueOnce([taken1, taken2])
      // Row 1 gives back (SOS); row 2 completes normally.
      courierRepository.hasActiveSos.mockResolvedValueOnce(true).mockResolvedValueOnce(false)
      deliveryRepository.findById
        // Row 1 isStillLookingForRider
        .mockResolvedValueOnce(
          makeDelivery(deliveryId, { status: EnumDeliveryStatus.ASSIGNING_COURIER, courierId: null, matchedCourierId: null })
        )
        // Row 2 reread before ACCEPTED, then after ACCEPTED
        .mockResolvedValueOnce(makeDelivery(secondDeliveryId, { status: EnumDeliveryStatus.ASSIGNING_COURIER, courierId: newRiderId }))
        .mockResolvedValueOnce(makeDelivery(secondDeliveryId, { status: EnumDeliveryStatus.ACCEPTED, courierId: newRiderId }))

      const errorSpy = jest.spyOn((service as any).logger, 'error').mockImplementation(() => {})
      const offerOrWaitSpy = jest.spyOn(service, 'offerOrWait').mockRejectedValueOnce(new Error('Matcher crashed'))
      const backstopSpy = jest.spyOn(service as any, 'ensureBackstopIfStillWaiting').mockResolvedValueOnce(undefined)
      const processSpy = jest.spyOn(service, 'processDeliveryEvent').mockResolvedValueOnce(undefined)

      const completed = await service.completeTakenAccepts(new Date('2026-12-03T12:00:00.000Z'))

      expect(offerOrWaitSpy).toHaveBeenCalledWith(deliveryId)
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining(`Matching after the give back of delivery ${deliveryId} failed`),
        expect.anything()
      )
      expect(backstopSpy).toHaveBeenCalledWith(deliveryId)
      // Loop kept going and completed row 2.
      expect(completed).toBe(1)
      expect(processSpy).toHaveBeenCalledWith(
        expect.objectContaining({ deliveryId: secondDeliveryId, type: EnumDeliveryEventType.ACCEPTED })
      )
    })
  })

  // =========================================================================
  // AC-3: Give back lost race, insert throws not committed, and commit then throw
  // =========================================================================
  describe('AC-3: Give back lost race, rollback throw, and committed lost reply', () => {
    test('write matched nothing: writes no event row and runs no follow-up', async () => {
      const taken = makeDelivery(deliveryId, {
        status: EnumDeliveryStatus.ASSIGNING_COURIER,
        courierId: droppedRiderId,
        offerGroupId,
      })
      deliveryRepository.findTakenNotAccepted.mockResolvedValueOnce([taken])
      dispatchStopRepository.findOn.mockResolvedValueOnce({ id: 'stop-1' })
      deliveryRepository.updateIfMatches.mockResolvedValueOnce(false)

      const offerOrWaitSpy = jest.spyOn(service, 'offerOrWait')
      const backstopSpy = jest.spyOn(service as any, 'ensureBackstopIfStillWaiting')

      const completed = await service.completeTakenAccepts(new Date('2026-12-03T12:00:00.000Z'))

      expect(completed).toBe(0)
      expect(deliveryEventRepository.create).not.toHaveBeenCalled()
      expect(removalRequestRepository.closeOpenForDelivery).not.toHaveBeenCalled()
      expect(deliveryRepository.settleStopSequence).not.toHaveBeenCalled()
      expect(offerOrWaitSpy).not.toHaveBeenCalled()
      expect(backstopSpy).not.toHaveBeenCalled()
    })

    test('event insert throws and lookup finds nothing: no follow-up runs, loop logs and continues to next order', async () => {
      const taken1 = makeDelivery(deliveryId, {
        status: EnumDeliveryStatus.ASSIGNING_COURIER,
        courierId: droppedRiderId,
        offerGroupId,
      })
      const taken2 = makeDelivery(secondDeliveryId, {
        status: EnumDeliveryStatus.ASSIGNING_COURIER,
        courierId: newRiderId,
        offerGroupId: null,
      })
      deliveryRepository.findTakenNotAccepted.mockResolvedValueOnce([taken1, taken2])
      // Row 1 gives back (SOS) and fails on event insert; row 2 completes.
      courierRepository.hasActiveSos.mockResolvedValueOnce(true).mockResolvedValueOnce(false)
      deliveryEventRepository.create.mockRejectedValueOnce(new Error('DB write error'))
      deliveryEventRepository.existsById.mockResolvedValue(false)
      deliveryRepository.findById
        .mockResolvedValueOnce(makeDelivery(secondDeliveryId, { status: EnumDeliveryStatus.ASSIGNING_COURIER, courierId: newRiderId }))
        .mockResolvedValueOnce(makeDelivery(secondDeliveryId, { status: EnumDeliveryStatus.ACCEPTED, courierId: newRiderId }))

      const errorSpy = jest.spyOn((service as any).logger, 'error').mockImplementation(() => {})
      const offerOrWaitSpy = jest.spyOn(service, 'offerOrWait')
      const backstopSpy = jest.spyOn(service as any, 'ensureBackstopIfStillWaiting')
      const processSpy = jest.spyOn(service, 'processDeliveryEvent').mockResolvedValueOnce(undefined)

      const completed = await service.completeTakenAccepts(new Date('2026-12-03T12:00:00.000Z'))

      expect(deliveryRepository.settleStopSequence).not.toHaveBeenCalled()
      expect(offerOrWaitSpy).not.toHaveBeenCalled()
      expect(backstopSpy).not.toHaveBeenCalled()
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining(`Could not complete the accept of delivery ${deliveryId}`)
      )
      expect(completed).toBe(1)
      expect(processSpy).toHaveBeenCalledWith(
        expect.objectContaining({ deliveryId: secondDeliveryId, type: EnumDeliveryEventType.ACCEPTED })
      )
    })

    test('commit then throw with row found by existsById: follow-ups run as after a normal commit', async () => {
      const taken = makeDelivery(deliveryId, {
        status: EnumDeliveryStatus.ASSIGNING_COURIER,
        courierId: droppedRiderId,
        offerGroupId,
      })
      deliveryRepository.findTakenNotAccepted.mockResolvedValueOnce([taken])
      courierRepository.hasActiveSos.mockResolvedValueOnce(true)
      mockCommitThenThrow(new Error('Connection reset after commit'))

      const warnSpy = jest.spyOn((service as any).logger, 'warn').mockImplementation(() => {})
      const offerOrWaitSpy = jest.spyOn(service, 'offerOrWait').mockResolvedValueOnce(undefined)
      const backstopSpy = jest.spyOn(service as any, 'ensureBackstopIfStillWaiting').mockResolvedValueOnce(undefined)

      await service.completeTakenAccepts(new Date('2026-12-03T12:00:00.000Z'))

      const createdRowId = deliveryEventRepository.create.mock.calls[0][0].id
      expect(createdRowId).toMatch(CUID_PATTERN)
      expect(deliveryEventRepository.existsById).toHaveBeenCalledWith(createdRowId)
      // AC-2 / agy gap 4: the give-back warning still logs after a committed lost reply.
      expect(warnSpy).toHaveBeenCalledWith(
        `Accept of delivery ${deliveryId} by courier ${droppedRiderId} not completed (SOS); the order waits for a rider again`
      )
      expect(removalRequestRepository.closeOpenForDelivery).toHaveBeenCalledWith(deliveryId)
      expect(deliveryRepository.settleStopSequence).toHaveBeenCalledWith(offerGroupId)
      expect(offerOrWaitSpy).toHaveBeenCalledWith(deliveryId)
      expect(backstopSpy).toHaveBeenCalledWith(deliveryId)
    })
  })

  // =========================================================================
  // AC-4: REASSIGNED single write through writeWithEvent, droppedCourierId, waitPayOwedAt, exact row
  // =========================================================================
  describe('AC-4: REASSIGNED single conditional write and event row in one transaction', () => {
    test('writes status, moved fields, amounts, and waitPayOwedAt (equal to offeredAt) in ONE updateIfMatches and saves REASSIGNED row in the same transaction', async () => {
      const arrivedDelivery = makeDelivery(deliveryId, {
        status: EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION,
        courierId: droppedRiderId,
        matchedCourierId: null,
        offerGroupId,
        arrivedAtPickupAt: arrivedAt,
        promisedReadyAt,
      })
      const afterReassign = makeDelivery(deliveryId, {
        status: EnumDeliveryStatus.ASSIGNING_COURIER,
        courierId: null,
        matchedCourierId: newRiderId,
      })
      deliveryRepository.findByIdOrThrow
        .mockResolvedValueOnce(arrivedDelivery)
        .mockResolvedValueOnce(afterReassign)

      const awardMessage = 'Admin reassigned delivery (award comp-64)'

      await service.processDeliveryEvent({
        deliveryId,
        type: EnumDeliveryEventType.REASSIGNED,
        actor: EnumEventActor.ADMIN,
        source: EnumDeliveryEventSource.OPENCOURIER,
        courierId: newRiderId,
        droppedCourierId: droppedRiderId,
        adminUserId,
        message: awardMessage,
      })

      // Exactly ONE transaction and ONE conditional write (no second write!).
      expect(deliveryRepository.inTransaction).toHaveBeenCalledTimes(1)
      expect(deliveryRepository.updateIfMatches).toHaveBeenCalledTimes(1)
      expect(deliveryRepository.update).not.toHaveBeenCalled()

      const tx = createdTxs[0]
      expect(deliveryRepository.updateIfMatches).toHaveBeenCalledWith(
        deliveryId,
        { status: EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION, courierId: droppedRiderId },
        {
          status: EnumDeliveryStatus.ASSIGNING_COURIER,
          courierId: null,
          matchedCourierId: newRiderId,
          offeredAt: expect.any(Date),
          offerExpiresAt: null,
          offerGroupId: null,
          stopSequence: Prisma.DbNull,
          acceptedAt: null,
          handBackUntil: null,
          arrivedAtPickupAt: null,
          totalCost: 750,
          totalCompensation: 550,
          fee: 200,
          feePercentage: 25,
          waitPayOwedAt: expect.any(Date),
        },
        tx
      )

      // offeredAt and waitPayOwedAt come from the same single `new Date()`.
      const writeData = deliveryRepository.updateIfMatches.mock.calls[0][2]
      expect(writeData.offeredAt).toBe(writeData.waitPayOwedAt)
      expect(writeData.offeredAt.getTime()).toBe(writeData.waitPayOwedAt.getTime())

      // First event row is REASSIGNED inside the exact same transaction.
      expect(deliveryEventRepository.create).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          id: expect.stringMatching(CUID_PATTERN),
          deliveryId,
          type: EnumDeliveryEventType.REASSIGNED,
          actor: EnumEventActor.ADMIN,
          eventSource: EnumDeliveryEventSource.OPENCOURIER,
          courierId: droppedRiderId,
          occurredAt: expect.any(Date),
          message: awardMessage,
          oldStatus: EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION,
          newStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
          transitionSuccessful: true,
        }),
        tx
      )
    })

    test('omits waitPayOwedAt from the single write when no wait is owed (e.g. from DISPATCHED)', async () => {
      const dispatchedDelivery = makeDelivery(deliveryId, {
        status: EnumDeliveryStatus.DISPATCHED,
        courierId: droppedRiderId,
        matchedCourierId: null,
        arrivedAtPickupAt: arrivedAt,
        promisedReadyAt,
      })
      const afterReassign = makeDelivery(deliveryId, {
        status: EnumDeliveryStatus.ASSIGNING_COURIER,
        courierId: null,
        matchedCourierId: newRiderId,
      })
      deliveryRepository.findByIdOrThrow
        .mockResolvedValueOnce(dispatchedDelivery)
        .mockResolvedValueOnce(afterReassign)

      const settleWaitSpy = jest.spyOn(service, 'settleWaitPay')

      await service.processDeliveryEvent({
        deliveryId,
        type: EnumDeliveryEventType.REASSIGNED,
        actor: EnumEventActor.ADMIN,
        source: EnumDeliveryEventSource.OPENCOURIER,
        courierId: newRiderId,
        droppedCourierId: droppedRiderId,
        adminUserId,
      })

      expect(deliveryRepository.updateIfMatches).toHaveBeenCalledTimes(1)
      const writeData = deliveryRepository.updateIfMatches.mock.calls[0][2]
      expect(writeData.status).toBe(EnumDeliveryStatus.ASSIGNING_COURIER)
      expect(writeData.offeredAt).toBeInstanceOf(Date)
      expect('waitPayOwedAt' in writeData).toBe(false)
      expect(settleWaitSpy).not.toHaveBeenCalled()
    })

    test('where uses the event droppedCourierId, NOT dbDelivery.courierId, when the two differ (cross check 2)', async () => {
      // Between reassignDelivery reading courier-awarded and processDeliveryEvent reading the row,
      // another rider took the delivery: dbDelivery.courierId differs from event.droppedCourierId.
      const deliveryHeldByOther = makeDelivery(deliveryId, {
        status: EnumDeliveryStatus.PICKED_UP,
        courierId: 'courier-someone-else',
        matchedCourierId: null,
      })
      deliveryRepository.findByIdOrThrow.mockResolvedValueOnce(deliveryHeldByOther)
      // Conditional write on courier-awarded misses because courier-someone-else holds the row.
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

      expect(deliveryRepository.updateIfMatches).toHaveBeenCalledWith(
        deliveryId,
        { status: EnumDeliveryStatus.PICKED_UP, courierId: droppedRiderId },
        expect.any(Object),
        createdTxs[0]
      )
      // Must NOT have used dbDelivery.courierId ('courier-someone-else').
      expect(deliveryRepository.updateIfMatches.mock.calls[0][1].courierId).toBe(droppedRiderId)
      expect(deliveryRepository.updateIfMatches.mock.calls[0][1].courierId).not.toBe('courier-someone-else')

      // Miss records a failed REASSIGNED row with the awarded rider and runs no follow-up.
      expect(deliveryEventRepository.create).toHaveBeenCalledTimes(1)
      expect(deliveryEventRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          deliveryId,
          type: EnumDeliveryEventType.REASSIGNED,
          courierId: droppedRiderId,
          transitionSuccessful: false,
          oldStatus: EnumDeliveryStatus.PICKED_UP,
          newStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
        })
      )
      expect(websocketDispatcher.sendOfferToCourier).not.toHaveBeenCalled()
      expect(offerPushService.newOffer).not.toHaveBeenCalled()
    })

    test('refuses a REASSIGNED event with missing droppedCourierId before any write and saves a failed row', async () => {
      deliveryRepository.findByIdOrThrow.mockResolvedValueOnce(
        makeDelivery(deliveryId, { status: EnumDeliveryStatus.ACCEPTED, courierId: droppedRiderId })
      )

      await service.processDeliveryEvent({
        deliveryId,
        type: EnumDeliveryEventType.REASSIGNED,
        actor: EnumEventActor.ADMIN,
        source: EnumDeliveryEventSource.OPENCOURIER,
        courierId: newRiderId,
      } as any)

      expect(deliveryRepository.inTransaction).not.toHaveBeenCalled()
      expect(deliveryRepository.updateIfMatches).not.toHaveBeenCalled()
      expect(courierRepository.findByIdOrThrow).not.toHaveBeenCalled()
      expect(deliveryEventRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          deliveryId,
          type: EnumDeliveryEventType.REASSIGNED,
          transitionSuccessful: false,
          oldStatus: EnumDeliveryStatus.ACCEPTED,
          newStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
        })
      )
    })

    // Fable minor 3 / AC-8: pin that the REASSIGNED row written inside writeWithEvent's transaction
    // carries the exact message, messageCode, and messageParams built with eventText (including awardId)
    // just like reassignDelivery does, because hasSuccessfulReassignedWithMessage searches by exact message.
    test.each([
      {
        label: 'REASSIGNED (no note)',
        buildText: () =>
          eventText('REASSIGNED', {
            droppedCourierId: droppedRiderId,
            newCourierId: newRiderId,
            policy: 'FULL_COMPENSATION',
            amount: 500,
            currency: 'EUR',
            awardId: 'comp-64-link',
          }),
      },
      {
        label: 'REASSIGNED_WITH_NOTE',
        buildText: () =>
          eventText('REASSIGNED_WITH_NOTE', {
            droppedCourierId: droppedRiderId,
            newCourierId: newRiderId,
            policy: 'FULL_COMPENSATION',
            amount: 500,
            currency: 'EUR',
            note: 'Flat tyre',
            awardId: 'comp-64-note-link',
          }),
      },
    ])(
      'REASSIGNED row created inside the transaction carries exact message, messageCode, and messageParams for $label',
      async ({ buildText }) => {
        const before = makeDelivery(deliveryId, {
          status: EnumDeliveryStatus.PICKED_UP,
          courierId: droppedRiderId,
          matchedCourierId: null,
        })
        const after = makeDelivery(deliveryId, {
          status: EnumDeliveryStatus.ASSIGNING_COURIER,
          courierId: null,
          matchedCourierId: newRiderId,
        })
        deliveryRepository.findByIdOrThrow.mockResolvedValueOnce(before).mockResolvedValueOnce(after)

        const reassignedText = buildText()

        await service.processDeliveryEvent({
          deliveryId,
          type: EnumDeliveryEventType.REASSIGNED,
          actor: EnumEventActor.ADMIN,
          source: EnumDeliveryEventSource.OPENCOURIER,
          courierId: newRiderId,
          droppedCourierId: droppedRiderId,
          adminUserId,
          ...reassignedText,
        })

        // Inspect the exact object passed to deliveryEventRepository.create inside writeWithEvent's transaction.
        const [createdRow, createdTx] = deliveryEventRepository.create.mock.calls[0]
        expect(createdTx).toBe(createdTxs[0])
        expect(createdRow.type).toBe(EnumDeliveryEventType.REASSIGNED)
        expect(createdRow.transitionSuccessful).toBe(true)
        expect(createdRow.message).toBe(reassignedText.message)
        expect(createdRow.messageCode).toBe(reassignedText.messageCode)
        expect(createdRow.messageParams).toEqual(reassignedText.messageParams)
      }
    )
  })

  // =========================================================================
  // AC-5: REASSIGNED post-commit follow-up order, guards, re-read failure, moved-on delivery
  // =========================================================================
  describe('AC-5: REASSIGNED follow-up order, error isolation, re-read failure, and moved-on delivery', () => {
    const setupArrivedReassign = () => {
      const arrivedDelivery = makeDelivery(deliveryId, {
        status: EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION,
        courierId: droppedRiderId,
        matchedCourierId: null,
        offerGroupId,
        arrivedAtPickupAt: arrivedAt,
        promisedReadyAt,
      })
      const afterReassign = makeDelivery(deliveryId, {
        status: EnumDeliveryStatus.ASSIGNING_COURIER,
        courierId: null,
        matchedCourierId: newRiderId,
      })
      deliveryRepository.findByIdOrThrow
        .mockResolvedValueOnce(arrivedDelivery)
        .mockImplementationOnce(async () => {
          order.push(`reread:${deliveryId}`)
          return afterReassign
        })
      return { arrivedDelivery, afterReassign }
    }

    const reassignEvent = () => ({
      deliveryId,
      type: EnumDeliveryEventType.REASSIGNED as typeof EnumDeliveryEventType.REASSIGNED,
      actor: EnumEventActor.ADMIN,
      source: EnumDeliveryEventSource.OPENCOURIER,
      courierId: newRiderId,
      droppedCourierId: droppedRiderId,
      adminUserId,
      message: 'Admin reassigned delivery (award comp-64)',
    })

    test('runs all follow-ups in AC-5 order after commit and saves no failed row', async () => {
      setupArrivedReassign()
      jest.spyOn(service, 'settleWaitPay').mockImplementation(async (id: string) => {
        order.push(`settleWaitPay:${id}`)
      })

      await service.processDeliveryEvent(reassignEvent())

      expect(order).toEqual([
        'tx:1:start',
        `updateIfMatches:${deliveryId}:tx=1`,
        `eventCreate:${deliveryId}:REASSIGNED:tx=1`,
        'tx:1:commit',
        `afterEventSaved:closeOpenForDelivery:${deliveryId}`,
        'afterEventSaved:clearLocationIfOfflineAndFree',
        `settleStopSequence:${offerGroupId}`,
        `settleWaitPay:${deliveryId}`,
        `reread:${deliveryId}`,
        `notifyPartner:${deliveryId}:REASSIGNED`,
        `notifyCourier:user-${droppedRiderId}`,
        `eventCreate:${deliveryId}:OFFERED:tx=none`,
        `afterEventSaved:closeOpenForDelivery:${deliveryId}`,
        'afterEventSaved:clearLocationIfOfflineAndFree',
        expect.stringMatching(new RegExp(`^offerReason:.*:${deliveryId}:${newRiderId}$`)),
        `sendOfferSocket:user-${newRiderId}`,
        `offerPush:${newRiderId}:${deliveryId}`,
      ])

      // Verify notifyPartner received REASSIGNED from old status to ASSIGNING_COURIER.
      expect(partnerWebhookService.sendDeliveryUpdatePartnerWebhook).toHaveBeenCalledWith(
        expect.objectContaining({
          deliveryId,
          status: EnumDeliveryStatus.ASSIGNING_COURIER,
          oldStatus: EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION,
          event: expect.objectContaining({ type: EnumDeliveryEventType.REASSIGNED, deliveryId }),
        })
      )
      // Verify OFFERED row and its admin offer reason.
      expect(deliveryEventRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          deliveryId,
          type: EnumDeliveryEventType.OFFERED,
          actor: EnumEventActor.ADMIN,
          courierId: newRiderId,
          transitionSuccessful: true,
        })
      )
      expect(offerReasonRepository.create).toHaveBeenCalledWith(
        expect.any(String),
        deliveryId,
        newRiderId,
        { ...adminOfferReason(adminUserId), leftOutNoRecentPosition: 0 }
      )
      // No failed REASSIGNED row anywhere.
      const failedReassignRows = deliveryEventRepository.create.mock.calls.filter(
        ([row]: [any]) => row.type === EnumDeliveryEventType.REASSIGNED && row.transitionSuccessful === false
      )
      expect(failedReassignRows).toHaveLength(0)
    })

    test.each([
      'settleStopSequence',
      'settleWaitPay',
      'notifyPartner',
      'notifyCourier',
      'saveOfferedEvent',
      'sendOfferToRider',
    ] as const)('when %s throws, no failed REASSIGNED row is saved and later follow-ups still run', async (failingStep) => {
      setupArrivedReassign()
      const settleWaitSpy = jest.spyOn(service, 'settleWaitPay').mockResolvedValue(undefined)

      if (failingStep === 'settleStopSequence') {
        deliveryRepository.settleStopSequence.mockRejectedValueOnce(new Error('stop settle boom'))
      } else if (failingStep === 'settleWaitPay') {
        // Real settleWaitPay catches its own errors; let findById show waitPayOwedAt set and fail on findWaitAwards.
        settleWaitSpy.mockRestore()
        deliveryRepository.findById.mockResolvedValue(
          makeDelivery(deliveryId, {
            status: EnumDeliveryStatus.ASSIGNING_COURIER,
            courierId: null,
            matchedCourierId: newRiderId,
            waitPayOwedAt: new Date(),
          })
        )
        courierCompensationRepository.findWaitAwards.mockRejectedValueOnce(new Error('wait pay awards boom'))
      } else if (failingStep === 'notifyPartner') {
        partnerWebhookService.sendDeliveryUpdatePartnerWebhook.mockRejectedValueOnce(new Error('webhook boom'))
      } else if (failingStep === 'notifyCourier') {
        websocketDispatcher.dispatchDeliveryStatusUpdated.mockImplementationOnce(() => {
          throw new Error('dropped rider socket boom')
        })
      } else if (failingStep === 'saveOfferedEvent') {
        // 1st create is REASSIGNED (succeeds inside tx); 2nd create is OFFERED (throws).
        deliveryEventRepository.create
          .mockImplementationOnce(async (row: any) => ({ id: row.id, ...row }))
          .mockRejectedValueOnce(new Error('offered row insert boom'))
      } else if (failingStep === 'sendOfferToRider') {
        websocketDispatcher.sendOfferToCourier.mockRejectedValueOnce(new Error('new rider socket boom'))
      }

      await expect(service.processDeliveryEvent(reassignEvent())).resolves.toBeUndefined()

      // Never a failed REASSIGNED row after a committed reassignment.
      const failedReassignRows = deliveryEventRepository.create.mock.calls.filter(
        ([row]: [any]) => row.type === EnumDeliveryEventType.REASSIGNED && row.transitionSuccessful === false
      )
      expect(failedReassignRows).toHaveLength(0)

      // Later steps still ran.
      // Fable minor 2 / agy gap 4: assert partner webhook and dropped rider status notice after earlier failures too.
      if (failingStep !== 'notifyPartner') {
        expect(partnerWebhookService.sendDeliveryUpdatePartnerWebhook).toHaveBeenCalledWith(
          expect.objectContaining({
            deliveryId,
            status: EnumDeliveryStatus.ASSIGNING_COURIER,
            oldStatus: EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION,
            event: expect.objectContaining({ type: EnumDeliveryEventType.REASSIGNED, deliveryId }),
          })
        )
      }
      if (failingStep !== 'notifyCourier') {
        expect(websocketDispatcher.dispatchDeliveryStatusUpdated).toHaveBeenCalledWith(
          `user-${droppedRiderId}`,
          EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION,
          EnumDeliveryStatus.ASSIGNING_COURIER,
          expect.objectContaining({ id: deliveryId })
        )
      }
      if (failingStep !== 'saveOfferedEvent') {
        expect(deliveryEventRepository.create).toHaveBeenCalledWith(
          expect.objectContaining({ deliveryId, type: EnumDeliveryEventType.OFFERED, courierId: newRiderId })
        )
      }
      if (failingStep !== 'sendOfferToRider') {
        expect(websocketDispatcher.sendOfferToCourier).toHaveBeenCalledWith(`user-${newRiderId}`, expect.anything())
      }
      // Push always runs (even when socket throws, via sendOfferToRider's finally; and even when saveOfferedEvent throws).
      expect(offerPushService.newOffer).toHaveBeenCalledWith(newRiderId, deliveryId)
    })

    // agy gap 4: when the delivery read again has no partnerId, skip notifyPartner while everything else still runs.
    test('when the delivery read again has partnerId null: skips partner webhook, but dropped rider notice, OFFERED row, socket offer, and push all still go', async () => {
      const before = makeDelivery(deliveryId, {
        partnerId: null,
        status: EnumDeliveryStatus.ACCEPTED,
        courierId: droppedRiderId,
        matchedCourierId: null,
      })
      const after = makeDelivery(deliveryId, {
        partnerId: null,
        status: EnumDeliveryStatus.ASSIGNING_COURIER,
        courierId: null,
        matchedCourierId: newRiderId,
      })
      deliveryRepository.findByIdOrThrow.mockResolvedValueOnce(before).mockResolvedValueOnce(after)

      await service.processDeliveryEvent(reassignEvent())

      expect(partnerWebhookService.sendDeliveryUpdatePartnerWebhook).not.toHaveBeenCalled()
      expect(websocketDispatcher.dispatchDeliveryStatusUpdated).toHaveBeenCalledWith(
        `user-${droppedRiderId}`,
        EnumDeliveryStatus.ACCEPTED,
        EnumDeliveryStatus.ASSIGNING_COURIER,
        expect.objectContaining({ id: deliveryId })
      )
      expect(deliveryEventRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          deliveryId,
          type: EnumDeliveryEventType.OFFERED,
          actor: EnumEventActor.ADMIN,
          courierId: newRiderId,
        })
      )
      expect(websocketDispatcher.sendOfferToCourier).toHaveBeenCalledWith(
        `user-${newRiderId}`,
        expect.objectContaining({ id: deliveryId })
      )
      expect(offerPushService.newOffer).toHaveBeenCalledWith(newRiderId, deliveryId)

      const failedReassignRows = deliveryEventRepository.create.mock.calls.filter(
        ([row]: [any]) => row.type === EnumDeliveryEventType.REASSIGNED && row.transitionSuccessful === false
      )
      expect(failedReassignRows).toHaveLength(0)
    })

    test('when the post-commit re-read fails: notices and socket offer are skipped, OFFERED row is still saved, and offerPushService.newOffer(newRiderId, deliveryId) is still called', async () => {
      const arrivedDelivery = makeDelivery(deliveryId, {
        status: EnumDeliveryStatus.ACCEPTED,
        courierId: droppedRiderId,
        matchedCourierId: null,
      })
      deliveryRepository.findByIdOrThrow
        .mockResolvedValueOnce(arrivedDelivery)
        .mockRejectedValueOnce(new Error('DB hiccup on post-commit reread'))

      const errorSpy = jest.spyOn((service as any).logger, 'error').mockImplementation(() => {})

      await expect(service.processDeliveryEvent(reassignEvent())).resolves.toBeUndefined()

      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining(`Could not read delivery ${deliveryId} after its reassignment`)
      )
      expect(partnerWebhookService.sendDeliveryUpdatePartnerWebhook).not.toHaveBeenCalled()
      expect(websocketDispatcher.dispatchDeliveryStatusUpdated).not.toHaveBeenCalled()
      expect(websocketDispatcher.sendOfferToCourier).not.toHaveBeenCalled()

      // OFFERED row and push by ids still run.
      expect(deliveryEventRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          deliveryId,
          type: EnumDeliveryEventType.OFFERED,
          actor: EnumEventActor.ADMIN,
          courierId: newRiderId,
        })
      )
      expect(offerPushService.newOffer).toHaveBeenCalledWith(newRiderId, deliveryId)

      const failedReassignRows = deliveryEventRepository.create.mock.calls.filter(
        ([row]: [any]) => row.type === EnumDeliveryEventType.REASSIGNED && row.transitionSuccessful === false
      )
      expect(failedReassignRows).toHaveLength(0)
    })

    // agy gap 2: the fallback offerPushService.newOffer call when re-read fails is guarded by its own try/catch.
    test('when the post-commit re-read fails AND offerPushService.newOffer throws: followUpReassigned does not throw, no failed REASSIGNED row is saved, and the error is logged', async () => {
      const before = makeDelivery(deliveryId, {
        status: EnumDeliveryStatus.ACCEPTED,
        courierId: droppedRiderId,
        matchedCourierId: null,
      })
      deliveryRepository.findByIdOrThrow
        .mockResolvedValueOnce(before)
        .mockRejectedValueOnce(new Error('DB hiccup on post-commit reread'))
      offerPushService.newOffer.mockImplementationOnce(() => {
        throw new Error('Firebase push threw synchronously')
      })

      const errorSpy = jest.spyOn((service as any).logger, 'error').mockImplementation(() => {})

      await expect(service.processDeliveryEvent(reassignEvent())).resolves.toBeUndefined()

      expect(offerPushService.newOffer).toHaveBeenCalledWith(newRiderId, deliveryId)
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining(`Could not push the offer of delivery ${deliveryId}`)
      )
      // OFFERED row was still saved before the push fallback ran.
      expect(deliveryEventRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          deliveryId,
          type: EnumDeliveryEventType.OFFERED,
          actor: EnumEventActor.ADMIN,
          courierId: newRiderId,
        })
      )
      // An unguarded throw out of followUpReassigned would land in processDeliveryEvent's catch and save a failed row.
      const failedReassignRows = deliveryEventRepository.create.mock.calls.filter(
        ([row]: [any]) => row.type === EnumDeliveryEventType.REASSIGNED && row.transitionSuccessful === false
      )
      expect(failedReassignRows).toHaveLength(0)
    })

    test.each([
      {
        label: 'delivery was CANCELED before re-read',
        rereadOverrides: { status: EnumDeliveryStatus.CANCELED, courierId: null, matchedCourierId: null },
      },
      {
        label: 'delivery matchedCourierId changed to another rider before re-read',
        rereadOverrides: { status: EnumDeliveryStatus.ASSIGNING_COURIER, courierId: null, matchedCourierId: 'courier-other' },
      },
      {
        // Review of row 205 (commit 173cbbd): acceptDelivery sets courierId before ACCEPTED lands.
        label: 'delivery is ASSIGNING_COURIER with matchedCourierId the new rider but courierId already set to the new rider (offer already taken)',
        rereadOverrides: { status: EnumDeliveryStatus.ASSIGNING_COURIER, courierId: newRiderId, matchedCourierId: newRiderId },
      },
    ])('when $label: no socket offer and no push are sent, but partner notice, dropped rider notice, and OFFERED row still go', async ({
      rereadOverrides,
    }) => {
      const before = makeDelivery(deliveryId, {
        status: EnumDeliveryStatus.ACCEPTED,
        courierId: droppedRiderId,
        matchedCourierId: null,
      })
      deliveryRepository.findByIdOrThrow
        .mockResolvedValueOnce(before)
        .mockResolvedValueOnce(makeDelivery(deliveryId, rereadOverrides))

      await service.processDeliveryEvent(reassignEvent())

      // Notices and OFFERED still go.
      expect(partnerWebhookService.sendDeliveryUpdatePartnerWebhook).toHaveBeenCalledWith(
        expect.objectContaining({
          deliveryId,
          status: EnumDeliveryStatus.ASSIGNING_COURIER,
          oldStatus: EnumDeliveryStatus.ACCEPTED,
          event: expect.objectContaining({ type: EnumDeliveryEventType.REASSIGNED, deliveryId }),
        })
      )
      expect(websocketDispatcher.dispatchDeliveryStatusUpdated).toHaveBeenCalledWith(
        `user-${droppedRiderId}`,
        EnumDeliveryStatus.ACCEPTED,
        EnumDeliveryStatus.ASSIGNING_COURIER,
        expect.objectContaining({ id: deliveryId })
      )
      expect(deliveryEventRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({ deliveryId, type: EnumDeliveryEventType.OFFERED, courierId: newRiderId })
      )

      // Offer is NOT sent over socket or push.
      expect(websocketDispatcher.sendOfferToCourier).not.toHaveBeenCalled()
      expect(offerPushService.newOffer).not.toHaveBeenCalled()
    })
  })

  // =========================================================================
  // AC-6: REASSIGNED write matched nothing
  // =========================================================================
  describe('AC-6: REASSIGNED write matching nothing', () => {
    test('saves a failed REASSIGNED row via processDeliveryEvent catch and runs no follow-up', async () => {
      const before = makeDelivery(deliveryId, {
        status: EnumDeliveryStatus.PICKED_UP,
        courierId: droppedRiderId,
        offerGroupId,
      })
      deliveryRepository.findByIdOrThrow.mockResolvedValueOnce(before)
      deliveryRepository.updateIfMatches.mockResolvedValueOnce(false)

      const settleWaitSpy = jest.spyOn(service, 'settleWaitPay')

      await service.processDeliveryEvent({
        deliveryId,
        type: EnumDeliveryEventType.REASSIGNED,
        actor: EnumEventActor.ADMIN,
        source: EnumDeliveryEventSource.OPENCOURIER,
        courierId: newRiderId,
        droppedCourierId: droppedRiderId,
        adminUserId,
      })

      // Only one event row created: the failed REASSIGNED row (no successful row inside tx, no OFFERED row).
      expect(deliveryEventRepository.create).toHaveBeenCalledTimes(1)
      expect(deliveryEventRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          deliveryId,
          type: EnumDeliveryEventType.REASSIGNED,
          courierId: droppedRiderId,
          transitionSuccessful: false,
          oldStatus: EnumDeliveryStatus.PICKED_UP,
          newStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
          messageCode: 'TRANSITION_FAILED',
        })
      )

      // No follow-up ran.
      expect(deliveryRepository.settleStopSequence).not.toHaveBeenCalled()
      expect(settleWaitSpy).not.toHaveBeenCalled()
      expect(partnerWebhookService.sendDeliveryUpdatePartnerWebhook).not.toHaveBeenCalled()
      expect(websocketDispatcher.dispatchDeliveryStatusUpdated).not.toHaveBeenCalled()
      expect(websocketDispatcher.sendOfferToCourier).not.toHaveBeenCalled()
      expect(offerPushService.newOffer).not.toHaveBeenCalled()
    })
  })

  // =========================================================================
  // AC-7: REASSIGNED transaction throws (not committed vs committed)
  // =========================================================================
  describe('AC-7: REASSIGNED transaction throwing (not committed vs committed lost reply)', () => {
    test('event insert throws and lookup finds nothing: failed REASSIGNED row saved and no follow-up runs', async () => {
      const before = makeDelivery(deliveryId, {
        status: EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION,
        courierId: droppedRiderId,
        offerGroupId,
        arrivedAtPickupAt: arrivedAt,
        promisedReadyAt,
      })
      deliveryRepository.findByIdOrThrow.mockResolvedValueOnce(before)
      // 1st create (inside tx) rejects; 2nd create (failed row in catch) succeeds.
      deliveryEventRepository.create
        .mockRejectedValueOnce(new Error('DB insert failed'))
        .mockImplementationOnce(async (row: any) => ({ id: 'evt-failed', ...row }))
      deliveryEventRepository.existsById.mockResolvedValue(false)

      const settleWaitSpy = jest.spyOn(service, 'settleWaitPay')

      await service.processDeliveryEvent({
        deliveryId,
        type: EnumDeliveryEventType.REASSIGNED,
        actor: EnumEventActor.ADMIN,
        source: EnumDeliveryEventSource.OPENCOURIER,
        courierId: newRiderId,
        droppedCourierId: droppedRiderId,
        adminUserId,
      })

      expect(deliveryEventRepository.create).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          deliveryId,
          type: EnumDeliveryEventType.REASSIGNED,
          courierId: droppedRiderId,
          transitionSuccessful: false,
          oldStatus: EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION,
          newStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
        })
      )
      expect(deliveryRepository.settleStopSequence).not.toHaveBeenCalled()
      expect(settleWaitSpy).not.toHaveBeenCalled()
      expect(partnerWebhookService.sendDeliveryUpdatePartnerWebhook).not.toHaveBeenCalled()
      expect(websocketDispatcher.dispatchDeliveryStatusUpdated).not.toHaveBeenCalled()
      expect(websocketDispatcher.sendOfferToCourier).not.toHaveBeenCalled()
      expect(offerPushService.newOffer).not.toHaveBeenCalled()
    })

    test('commit then throw with lookup finding the row: follow-ups run and no failed REASSIGNED row is saved', async () => {
      const before = makeDelivery(deliveryId, {
        status: EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION,
        courierId: droppedRiderId,
        offerGroupId,
        arrivedAtPickupAt: arrivedAt,
        promisedReadyAt,
      })
      const after = makeDelivery(deliveryId, {
        status: EnumDeliveryStatus.ASSIGNING_COURIER,
        courierId: null,
        matchedCourierId: newRiderId,
      })
      deliveryRepository.findByIdOrThrow.mockResolvedValueOnce(before).mockResolvedValueOnce(after)
      mockCommitThenThrow(new Error('Socket dropped after commit'))

      const settleWaitSpy = jest.spyOn(service, 'settleWaitPay').mockResolvedValueOnce(undefined)

      await service.processDeliveryEvent({
        deliveryId,
        type: EnumDeliveryEventType.REASSIGNED,
        actor: EnumEventActor.ADMIN,
        source: EnumDeliveryEventSource.OPENCOURIER,
        courierId: newRiderId,
        droppedCourierId: droppedRiderId,
        adminUserId,
      })

      const createdRowId = deliveryEventRepository.create.mock.calls[0][0].id
      expect(createdRowId).toMatch(CUID_PATTERN)
      expect(deliveryEventRepository.existsById).toHaveBeenCalledWith(createdRowId)

      // Follow-ups all ran.
      expect(removalRequestRepository.closeOpenForDelivery).toHaveBeenCalledWith(deliveryId)
      expect(deliveryRepository.settleStopSequence).toHaveBeenCalledWith(offerGroupId)
      expect(settleWaitSpy).toHaveBeenCalledWith(deliveryId)
      expect(partnerWebhookService.sendDeliveryUpdatePartnerWebhook).toHaveBeenCalled()
      expect(websocketDispatcher.dispatchDeliveryStatusUpdated).toHaveBeenCalledWith(
        `user-${droppedRiderId}`,
        EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION,
        EnumDeliveryStatus.ASSIGNING_COURIER,
        expect.objectContaining({ id: deliveryId })
      )
      expect(deliveryEventRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({ deliveryId, type: EnumDeliveryEventType.OFFERED, courierId: newRiderId })
      )
      expect(websocketDispatcher.sendOfferToCourier).toHaveBeenCalledWith(`user-${newRiderId}`, expect.anything())
      expect(offerPushService.newOffer).toHaveBeenCalledWith(newRiderId, deliveryId)

      // No failed REASSIGNED row saved.
      const failedReassignRows = deliveryEventRepository.create.mock.calls.filter(
        ([row]: [any]) => row.type === EnumDeliveryEventType.REASSIGNED && row.transitionSuccessful === false
      )
      expect(failedReassignRows).toHaveLength(0)
    })
  })
})

import { ConflictException } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { EventEmitter2 } from '@nestjs/event-emitter'
import {
  EnumDeliveryEventSource,
  EnumDeliveryEventType,
  EnumDeliveryStatus,
  EnumDispatchStopReason,
  EnumEventActor,
  Prisma,
} from '@prisma/types'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { DeliveryDomainService } from 'src/domains/delivery/delivery.domain.service'
import { DeliveryEntity } from 'src/domains/delivery/entities/delivery.entity'
import { eventText } from 'src/domains/delivery-event/event-text'
import { OfferHasEndedException } from 'src/errors'
import { BullMQService } from 'src/integrations/bullMQ/bullMQ.service'
import { CourierCompensationRepository } from 'src/persistence/repositories/courier-compensation.repository'
import { CourierRepository } from 'src/persistence/repositories/courier.repository'
import { DeliveryEventRepository } from 'src/persistence/repositories/delivery-event.repository'
import { DeliveryRepository } from 'src/persistence/repositories/delivery.repository'
import { CacheHelpers } from '../cache/cache.helpers'
import { CacheService } from '../cache/cache.service'
import { DeliveryCalculationService } from '../delivery-calculation/delivery-calculation.service'
import { DeliveryMatchingService } from '../delivery-matching/delivery-matching.service'
import { PartnerWebhookService } from '../partner-webhooks/partner-webhooks.service'
import { OfferPushService } from '../pushNotification/offer-push.service'
import { TaskBusScheduler } from '../taskBus/models/TaskBusScheduler'
import { TaskBusService } from '../taskBus/taskBus.service'
import { WebsocketDispatcher } from '../websocket/models/WebsocketDispatcher'
import { DeliveryEventService, offerEndedOutcome } from './delivery-event.service'

// Spec 0062 (row 201): An act's conditional write and its DeliveryEvent row are saved in one transaction.
// NOTE: A mocked transaction cannot prove a PostgreSQL rollback; these tests pin that both writes use the
// exact same `tx` object inside `inTransaction`, that nothing slow runs inside the transaction, that follow-ups
// run in AC-3 order only after the commit, and that an insert throw rejects the act with no follow-up run.
// Actual database rollback is verified live against PostgreSQL.
describe('Spec 0062: Act conditional write and event saved in one transaction (AC-1 to AC-10)', () => {
  const deliveryId = 'del-0062-1'
  const secondDeliveryId = 'del-0062-2'
  const courierId = 'courier-0062-1'
  const partnerId = 'partner-0062-1'
  const offerGroupId = 'grp-0062-1'
  const offeredAt = new Date('2026-12-03T11:59:00.000Z')
  const offerExpiresAt = new Date('2026-12-03T11:59:20.000Z')
  // Safely in the past relative to wall-clock `new Date()` so wait pay (after 5 free minutes) is always owed.
  const arrivedAt = new Date(Date.now() - 20 * 60_000)
  const promisedReadyAt = new Date(Date.now() - 20 * 60_000)
  const leaveOccurredAt = new Date(Date.now())

  let txCounter: number
  let createdTxs: Array<{ txId: number }>
  let order: string[]
  let skipSet: Map<string, Set<string>>

  let deliveryRepository: any
  let deliveryEventRepository: any
  let courierRepository: any
  let cacheService: any
  let websocketDispatcher: any
  let offerPushService: any
  let partnerWebhookService: any
  let deliveryMatchingService: any
  let bullMQService: any
  let configDomainService: any
  let dispatchStopRepository: any
  let removalRequestRepository: any
  let courierCompensationRepository: any
  let partnerChargeRepository: any

  let eventService: DeliveryEventService
  let domainService: DeliveryDomainService

  const makeDelivery = (id: string, overrides: Partial<any> = {}): DeliveryEntity =>
    new DeliveryEntity({
      id,
      partnerId,
      status: EnumDeliveryStatus.ASSIGNING_COURIER,
      matchedCourierId: courierId,
      courierId: null,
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
      totalCompensation: 500,
      currencyCode: 'EUR',
      updatedAt: new Date('2026-12-03T11:59:30.000Z'),
      ...overrides,
    } as any)

  beforeEach(() => {
    txCounter = 0
    createdTxs = []
    order = []
    skipSet = new Map()

    deliveryRepository = {
      findById: jest.fn(async (id: string) => makeDelivery(id)),
      findByIdOrThrow: jest.fn(async (id: string) => makeDelivery(id)),
      // Each transaction gets a unique token object so tests can prove updateIfMatches and create
      // received the exact same `tx` (and that stacked orders get two distinct transactions).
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
      updateIfMatches: jest.fn(async (id: string, _where: unknown, _data: unknown, tx?: { txId?: number }) => {
        order.push(`updateIfMatches:${id}:tx=${tx?.txId ?? 'none'}`)
        return true
      }),
      isRiderOnDelivery: jest.fn().mockResolvedValue(true),
      findOpenGroupMembers: jest.fn().mockResolvedValue([]),
      releaseOpenGroupPartners: jest.fn(async () => {
        order.push('releaseOpenGroupPartners')
        return 1
      }),
      findTakenNotAccepted: jest.fn().mockResolvedValue([]),
      settleStopSequence: jest.fn().mockResolvedValue(0),
      findIdsWaitingForCourierOldestFirst: jest.fn().mockResolvedValue([]),
      findOpenOffersForCourier: jest.fn().mockResolvedValue([]),
      findLatestNoCourierAvailableAt: jest.fn().mockResolvedValue(new Map()),
      holdsSiblingLeg: jest.fn().mockResolvedValue(false),
    }

    deliveryEventRepository = {
      create: jest.fn(async (row: Record<string, unknown>, tx?: { txId?: number }) => {
        order.push(`eventCreate:${row.deliveryId}:${row.type}:tx=${tx?.txId ?? 'none'}`)
        return { id: `evt-${order.length}`, ...row }
      }),
      // Spec 0063: default false ("transaction did not commit") so rollback tests rethrow without noisy lookup errors.
      existsById: jest.fn().mockResolvedValue(false),
      findLatestOfTypes: jest.fn().mockResolvedValue(null),
      findLatestAddOnJoinOf: jest.fn().mockResolvedValue(null),
      findWaitEvents: jest.fn().mockResolvedValue([]),
      findWaitPaidMessages: jest.fn().mockResolvedValue([]),
      hasSuccessfulReassignedWithMessage: jest.fn().mockResolvedValue(false),
    }

    courierRepository = {
      findById: jest.fn(async (id: string) => ({ id, userId: `user-${id}` })),
      findByIdOrThrow: jest.fn(async (id: string) => ({ id, userId: `user-${id}` })),
      hasActiveSos: jest.fn().mockResolvedValue(false),
      isDeactivatedWaitingForLock: jest.fn().mockResolvedValue(false),
      clearLocationIfOfflineAndFree: jest.fn(async () => {
        order.push('afterEventSaved:clearLocationIfOfflineAndFree')
      }),
    }

    cacheService = {
      getOrDefault: jest.fn().mockResolvedValue([]),
      save: jest.fn(async (key: string) => {
        order.push(`cacheSave:${key}`)
      }),
      delete: jest.fn().mockResolvedValue(undefined),
      addWithOwnExpiry: jest.fn(async (key: string, member: string) => {
        order.push(`skipAdd:${key}`)
        const set = skipSet.get(key) ?? new Set<string>()
        set.add(member)
        skipSet.set(key, set)
      }),
      removeMember: jest.fn(async (key: string, member: string) => {
        order.push(`skipUndo:${key}`)
        skipSet.get(key)?.delete(member)
      }),
      membersStillCounting: jest.fn(async (key: string) => [...(skipSet.get(key) ?? [])]),
    }

    websocketDispatcher = {
      sendOfferToCourier: jest.fn().mockResolvedValue(undefined),
      sendOfferEnded: jest.fn(async (_userId: string, msg: { deliveryId: string }) => {
        order.push(`sendOfferEnded:${msg.deliveryId}`)
      }),
      dispatchDeliveryStatusUpdated: jest.fn(async () => {
        order.push('dispatchDeliveryStatusUpdated')
      }),
    }

    offerPushService = {
      newOffer: jest.fn(),
      jobTakenAway: jest.fn(),
      offerEnded: jest.fn((_courierId: string, msg: { deliveryId: string }) => {
        order.push(`pushOfferEnded:${msg.deliveryId}`)
      }),
      jobCancelled: jest.fn(),
    }

    partnerWebhookService = {
      sendDeliveryUpdatePartnerWebhook: jest.fn(async (payload: { deliveryId: string; event: { type: string } }) => {
        order.push(`notifyPartner:${payload.deliveryId}:${payload.event.type}`)
      }),
    }

    deliveryMatchingService = {
      findCourierForDelivery: jest.fn(async (id: string) => {
        order.push(`findCourierForDelivery:${id}`)
        return undefined
      }),
    }

    bullMQService = {
      addJob: jest.fn(async (name: string, payload: { deliveryId?: string }) => {
        order.push(`bullmqAdd:${name}:${payload?.deliveryId ?? ''}`)
      }),
      removeDelayedJobsWithIdPrefix: jest.fn().mockResolvedValue([]),
    }

    configDomainService = {
      instanceConfig: {
        getOfferExpiryEnabled: jest.fn().mockResolvedValue(true),
        getOfferTimingEnabled: jest.fn().mockResolvedValue(false),
        getOfferExpirySeconds: jest.fn().mockResolvedValue(20),
        getNoCourierRetrySeconds: jest.fn().mockResolvedValue(30),
        getOfferSkipMinutes: jest.fn().mockResolvedValue(20),
        getStackPairBlockMinutes: jest.fn().mockResolvedValue(20),
        getHandBackSeconds: jest.fn().mockResolvedValue(60),
        getWaitPayEnabled: jest.fn().mockResolvedValue(true),
        getWaitLimitMinutes: jest.fn().mockResolvedValue(10),
        getWaitPayFreeMinutes: jest.fn().mockResolvedValue(5),
        getWaitPayCentsPerMinute: jest.fn().mockResolvedValue(10),
        getAddOnOffersEnabled: jest.fn().mockResolvedValue(false),
        getStackingEnabled: jest.fn().mockResolvedValue(false),
      },
    }

    dispatchStopRepository = {
      findOn: jest.fn().mockResolvedValue(null),
    }

    removalRequestRepository = {
      closeOpenForDelivery: jest.fn(async (id: string) => {
        order.push(`afterEventSaved:closeOpenForDelivery:${id}`)
      }),
    }

    courierCompensationRepository = {
      findWaitAwards: jest.fn().mockResolvedValue([]),
      create: jest.fn(async (input: Record<string, unknown>) => ({ id: 'comp-wait-1', ...input })),
    }

    partnerChargeRepository = {
      createWaitChargeOnce: jest.fn().mockResolvedValue({ id: 'charge-wait-1' }),
    }

    eventService = new DeliveryEventService(
      { get: jest.fn() } as unknown as ConfigService,
      websocketDispatcher as WebsocketDispatcher,
      courierRepository as CourierRepository,
      deliveryRepository as DeliveryRepository,
      deliveryEventRepository as DeliveryEventRepository,
      { scheduleTask: jest.fn() } as unknown as TaskBusScheduler,
      { registerTaskHandler: jest.fn() } as unknown as TaskBusService,
      partnerWebhookService as PartnerWebhookService,
      deliveryMatchingService as DeliveryMatchingService,
      {
        calculateDeliveryAmountsForMatchedCourier: jest
          .fn()
          .mockResolvedValue({ totalCost: 600, totalCompensation: 500, fee: 100, feePercentage: 20 }),
      } as unknown as DeliveryCalculationService,
      bullMQService as BullMQService,
      configDomainService as ConfigDomainService,
      cacheService as CacheService,
      offerPushService as OfferPushService,
      dispatchStopRepository,
      { getRoute: jest.fn() } as any,
      courierCompensationRepository as CourierCompensationRepository,
      partnerChargeRepository,
      removalRequestRepository
    )

    domainService = new DeliveryDomainService(
      deliveryRepository as DeliveryRepository,
      { emit: jest.fn() } as unknown as EventEmitter2,
      cacheService as CacheService,
      eventService,
      courierRepository as CourierRepository,
      courierCompensationRepository as CourierCompensationRepository,
      configDomainService as ConfigDomainService,
      { findById: jest.fn().mockResolvedValue(null) } as any
    )
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  // =========================================================================
  // Core helper: offerEndedOutcome & writeWithEvent (AC-1, AC-2, AC-3, AC-4, AC-8)
  // =========================================================================
  describe('offerEndedOutcome & writeWithEvent primitives', () => {
    test.each([
      EnumDeliveryEventType.REJECTED,
      EnumDeliveryEventType.OFFER_EXPIRED,
      EnumDeliveryEventType.OFFER_WITHDRAWN,
    ])('offerEndedOutcome(%s) gives transitionSuccessful true and ASSIGNING_COURIER -> ASSIGNING_COURIER', (type) => {
      expect(offerEndedOutcome(type)).toEqual({
        transitionSuccessful: true,
        oldStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
        newStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
      })
    })

    test('writeWithEvent passes the same tx to updateIfMatches and event create, and runs afterEventSaved only after commit', async () => {
      const event = {
        deliveryId,
        type: EnumDeliveryEventType.HANDED_BACK,
        actor: EnumEventActor.COURIER,
        source: EnumDeliveryEventSource.OPENCOURIER,
        courierId,
        ...eventText('HANDED_BACK', {}),
      }

      const matched = await eventService.writeWithEvent(
        deliveryId,
        { status: EnumDeliveryStatus.ACCEPTED, courierId },
        { status: EnumDeliveryStatus.ASSIGNING_COURIER, courierId: null },
        event,
        {
          transitionSuccessful: true,
          oldStatus: EnumDeliveryStatus.ACCEPTED,
          newStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
        }
      )

      expect(matched).toBe(true)
      expect(createdTxs).toHaveLength(1)
      const tx = createdTxs[0]!

      // Both statements received the exact same transaction client object.
      expect(deliveryRepository.updateIfMatches.mock.calls[0]![3]).toBe(tx)
      expect(deliveryEventRepository.create.mock.calls[0]![1]).toBe(tx)

      // afterEventSaved runs strictly AFTER the transaction commits, never before or inside it.
      const commitIdx = order.indexOf('tx:1:commit')
      const closeIdx = order.indexOf(`afterEventSaved:closeOpenForDelivery:${deliveryId}`)
      const clearLocIdx = order.indexOf('afterEventSaved:clearLocationIfOfflineAndFree')
      expect(commitIdx).toBeGreaterThan(-1)
      expect(closeIdx).toBeGreaterThan(commitIdx)
      expect(clearLocIdx).toBeGreaterThan(commitIdx)
    })

    test('writeWithEvent when event insert throws inside mocked tx (rollback verified live): rethrows and never runs afterEventSaved', async () => {
      const insertErr = new Error('DeliveryEvent insert failed')
      deliveryEventRepository.create.mockRejectedValueOnce(insertErr)

      const event = {
        deliveryId,
        type: EnumDeliveryEventType.HANDED_BACK,
        actor: EnumEventActor.COURIER,
        source: EnumDeliveryEventSource.OPENCOURIER,
        courierId,
        ...eventText('HANDED_BACK', {}),
      }

      await expect(
        eventService.writeWithEvent(
          deliveryId,
          { status: EnumDeliveryStatus.ACCEPTED, courierId },
          { status: EnumDeliveryStatus.ASSIGNING_COURIER, courierId: null },
          event,
          {
            transitionSuccessful: true,
            oldStatus: EnumDeliveryStatus.ACCEPTED,
            newStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
          }
        )
      ).rejects.toBe(insertErr)

      expect(removalRequestRepository.closeOpenForDelivery).not.toHaveBeenCalled()
      expect(courierRepository.clearLocationIfOfflineAndFree).not.toHaveBeenCalled()
    })

    test('writeWithEvent when updateIfMatches returns false (lost race): skips event insert and afterEventSaved', async () => {
      deliveryRepository.updateIfMatches.mockResolvedValueOnce(false)

      const event = {
        deliveryId,
        type: EnumDeliveryEventType.HANDED_BACK,
        actor: EnumEventActor.COURIER,
        source: EnumDeliveryEventSource.OPENCOURIER,
        courierId,
        ...eventText('HANDED_BACK', {}),
      }

      const matched = await eventService.writeWithEvent(
        deliveryId,
        { status: EnumDeliveryStatus.ACCEPTED, courierId },
        { status: EnumDeliveryStatus.ASSIGNING_COURIER, courierId: null },
        event,
        {
          transitionSuccessful: true,
          oldStatus: EnumDeliveryStatus.ACCEPTED,
          newStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
        }
      )

      expect(matched).toBe(false)
      expect(deliveryEventRepository.create).not.toHaveBeenCalled()
      expect(removalRequestRepository.closeOpenForDelivery).not.toHaveBeenCalled()
      expect(courierRepository.clearLocationIfOfflineAndFree).not.toHaveBeenCalled()
    })
  })

  // =========================================================================
  // All 8 acts: happy path (same tx, exact row fields, AC-3 follow-up order)
  //             and event insert failure inside mocked tx (AC-4)
  // =========================================================================
  describe('Act 1: single decline (DeliveryDomainService.rejectDelivery)', () => {
    test('happy path: same tx for clear and REJECTED row, exact row fields, no processDeliveryEvent, AC-3 order (tx -> afterEventSaved -> notifyPartner -> offerOrWait)', async () => {
      const processSpy = jest.spyOn(eventService, 'processDeliveryEvent')
      const offerOrWaitSpy = jest.spyOn(eventService, 'offerOrWait').mockImplementation(async (id) => {
        order.push(`offerOrWait:${id}`)
      })

      await domainService.rejectDelivery(deliveryId, courierId)

      expect(createdTxs).toHaveLength(1)
      const tx = createdTxs[0]!

      // Exactly one conditional write (no second same-status write from processDeliveryEvent).
      expect(processSpy).not.toHaveBeenCalled()
      expect(deliveryRepository.updateIfMatches).toHaveBeenCalledTimes(1)
      expect(deliveryRepository.updateIfMatches.mock.calls[0]![3]).toBe(tx)

      // Exact REJECTED row saved through the SAME tx (REJECTED does not write the courierId column).
      expect(deliveryEventRepository.create).toHaveBeenCalledTimes(1)
      const [row, eventTx] = deliveryEventRepository.create.mock.calls[0]!
      expect(eventTx).toBe(tx)
      expect(row).toEqual({
        id: expect.stringMatching(/^c[a-z0-9]{24}$/),
        deliveryId,
        type: EnumDeliveryEventType.REJECTED,
        actor: EnumEventActor.COURIER,
        eventSource: EnumDeliveryEventSource.OPENCOURIER,
        message: `Courier ${courierId} rejected delivery ${deliveryId}`,
        messageCode: 'REJECTED',
        messageParams: { courierId, deliveryId },
        oldStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
        newStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
        transitionSuccessful: true,
      })
      expect(row).not.toHaveProperty('courierId')

      // AC-3 order: tx commit -> afterEventSaved -> notifyPartner -> offerOrWait.
      const commitIdx = order.indexOf('tx:1:commit')
      const afterIdx = order.indexOf(`afterEventSaved:closeOpenForDelivery:${deliveryId}`)
      const partnerIdx = order.indexOf(`notifyPartner:${deliveryId}:REJECTED`)
      const matchIdx = order.indexOf(`offerOrWait:${deliveryId}`)
      expect(commitIdx).toBeGreaterThan(-1)
      expect(afterIdx).toBeGreaterThan(commitIdx)
      expect(partnerIdx).toBeGreaterThan(afterIdx)
      expect(matchIdx).toBeGreaterThan(partnerIdx)
      expect(offerOrWaitSpy).toHaveBeenCalledWith(deliveryId)
    })

    test('event insert throws inside mocked tx (rollback verified live): rejects, runs no follow-up, takes back skip entry', async () => {
      const insertErr = new Error('REJECTED insert failed')
      deliveryEventRepository.create.mockRejectedValueOnce(insertErr)
      const offerOrWaitSpy = jest.spyOn(eventService, 'offerOrWait')

      await expect(domainService.rejectDelivery(deliveryId, courierId)).rejects.toBe(insertErr)

      expect(removalRequestRepository.closeOpenForDelivery).not.toHaveBeenCalled()
      expect(partnerWebhookService.sendDeliveryUpdatePartnerWebhook).not.toHaveBeenCalled()
      expect(offerOrWaitSpy).not.toHaveBeenCalled()
      expect(skipSet.get(CacheHelpers.getDeliveryRejectedCouriersKey(deliveryId))?.size ?? 0).toBe(0)
    })

    test('AC-3: when offerOrWait throws after decline commit, rejectDelivery still succeeds with no failed row written', async () => {
      const errorSpy = jest.spyOn((eventService as any).logger, 'error').mockImplementation(() => {})
      jest.spyOn(eventService, 'offerOrWait').mockRejectedValueOnce(new Error('Matcher crashed'))

      await expect(domainService.rejectDelivery(deliveryId, courierId)).resolves.toMatchObject({ id: deliveryId })

      // Only the one successful REJECTED row exists; no failed row was written.
      expect(deliveryEventRepository.create).toHaveBeenCalledTimes(1)
      expect(deliveryEventRepository.create.mock.calls[0]![0]).toMatchObject({
        type: EnumDeliveryEventType.REJECTED,
        transitionSuccessful: true,
      })
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining(`Matching after the decline of delivery ${deliveryId} failed`),
        expect.anything()
      )
    })

    test('AC-2/AC-3: when partnerWebhookService rejects, offerOrWait still runs and decline resolves with no failed row', async () => {
      const errorSpy = jest.spyOn((eventService as any).logger, 'error').mockImplementation(() => {})
      partnerWebhookService.sendDeliveryUpdatePartnerWebhook.mockRejectedValueOnce(new Error('Webhook timeout'))
      const offerOrWaitSpy = jest.spyOn(eventService, 'offerOrWait').mockResolvedValueOnce(undefined)

      await expect(domainService.rejectDelivery(deliveryId, courierId)).resolves.toMatchObject({ id: deliveryId })

      expect(partnerWebhookService.sendDeliveryUpdatePartnerWebhook).toHaveBeenCalledTimes(1)
      expect(offerOrWaitSpy).toHaveBeenCalledWith(deliveryId)
      expect(deliveryEventRepository.create).toHaveBeenCalledTimes(1)
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining(`Error sending event notification for delivery ${deliveryId} to partner ${partnerId}`)
      )
    })

    test('AC-3: when delivery reads CANCELED at follow-up, skips notifyPartner, offerOrWait, NO_COURIER_AVAILABLE and no-courier-retry', async () => {
      deliveryRepository.findById.mockResolvedValueOnce(makeDelivery(deliveryId, { status: EnumDeliveryStatus.CANCELED }))
      const offerOrWaitSpy = jest.spyOn(eventService, 'offerOrWait')

      await expect(domainService.rejectDelivery(deliveryId, courierId)).resolves.toMatchObject({ id: deliveryId })

      // Only the committed REJECTED row was written; no NO_COURIER_AVAILABLE row, no webhook, no matching, no retry job.
      expect(deliveryEventRepository.create).toHaveBeenCalledTimes(1)
      expect(deliveryEventRepository.create.mock.calls[0]![0]).toMatchObject({
        deliveryId,
        type: EnumDeliveryEventType.REJECTED,
        transitionSuccessful: true,
      })
      expect(partnerWebhookService.sendDeliveryUpdatePartnerWebhook).not.toHaveBeenCalled()
      expect(offerOrWaitSpy).not.toHaveBeenCalled()
      expect(deliveryMatchingService.findCourierForDelivery).not.toHaveBeenCalled()
      expect(bullMQService.addJob).not.toHaveBeenCalled()
    })

    test('AC-3: when delivery still reads ASSIGNING_COURIER at follow-up, sends notifyPartner and runs matching (offerOrWait)', async () => {
      deliveryRepository.findById.mockResolvedValueOnce(
        makeDelivery(deliveryId, { status: EnumDeliveryStatus.ASSIGNING_COURIER, matchedCourierId: null })
      )
      const offerOrWaitSpy = jest.spyOn(eventService, 'offerOrWait')

      await expect(domainService.rejectDelivery(deliveryId, courierId)).resolves.toMatchObject({ id: deliveryId })

      expect(partnerWebhookService.sendDeliveryUpdatePartnerWebhook).toHaveBeenCalledTimes(1)
      expect(offerOrWaitSpy).toHaveBeenCalledWith(deliveryId)
      expect(deliveryMatchingService.findCourierForDelivery).toHaveBeenCalledWith(deliveryId)
      expect(bullMQService.addJob).toHaveBeenCalledWith(
        'no-courier-retry',
        expect.objectContaining({ deliveryId }),
        expect.anything()
      )
    })

    test('AC-3: when findById rejects at decline follow-up, logs the read error and still runs notifyPartner and offerOrWait', async () => {
      const errorSpy = jest.spyOn((eventService as any).logger, 'error').mockImplementation(() => {})
      deliveryRepository.findById.mockRejectedValueOnce(new Error('DB connection blip during follow-up read'))
      const offerOrWaitSpy = jest.spyOn(eventService, 'offerOrWait')

      await expect(domainService.rejectDelivery(deliveryId, courierId)).resolves.toMatchObject({ id: deliveryId })

      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining(`Could not read delivery ${deliveryId} before matching it again`)
      )
      expect(partnerWebhookService.sendDeliveryUpdatePartnerWebhook).toHaveBeenCalledTimes(1)
      expect(offerOrWaitSpy).toHaveBeenCalledWith(deliveryId)
      expect(deliveryMatchingService.findCourierForDelivery).toHaveBeenCalledWith(deliveryId)
    })

    test('AC-8: lost race writes nothing in the transaction, saves no row, and throws OfferHasEndedException', async () => {
      deliveryRepository.updateIfMatches.mockResolvedValueOnce(false)
      const offerOrWaitSpy = jest.spyOn(eventService, 'offerOrWait')

      await expect(domainService.rejectDelivery(deliveryId, courierId)).rejects.toThrow(OfferHasEndedException)

      expect(deliveryEventRepository.create).not.toHaveBeenCalled()
      expect(partnerWebhookService.sendDeliveryUpdatePartnerWebhook).not.toHaveBeenCalled()
      expect(offerOrWaitSpy).not.toHaveBeenCalled()
    })
  })

  describe('Act 2: stack decline (DeliveryEventService.declineStack)', () => {
    const seedStack = (): [DeliveryEntity, DeliveryEntity] => {
      const del1 = makeDelivery(deliveryId, { offerGroupId, stopSequence: 1 })
      const del2 = makeDelivery(secondDeliveryId, { offerGroupId, stopSequence: 2 })
      deliveryRepository.findOpenGroupMembers.mockResolvedValueOnce([del1, del2])
      return [del1, del2]
    }

    test('happy path: each order gets its own tx (write + REJECTED in same tx), then blockStackPair, then per-order notifyPartner and offerOrWait (AC-1, AC-2, AC-3)', async () => {
      const [del1] = seedStack()
      const processSpy = jest.spyOn(eventService, 'processDeliveryEvent')
      jest.spyOn(eventService, 'offerOrWait').mockImplementation(async (id) => {
        order.push(`offerOrWait:${id}`)
      })

      await eventService.declineStack(del1, courierId)

      expect(processSpy).not.toHaveBeenCalled()
      expect(createdTxs).toHaveLength(2)
      const [tx1, tx2] = createdTxs
      expect(tx1).not.toBe(tx2)

      // Order 1 write and event share tx1; order 2 write and event share tx2.
      expect(deliveryRepository.updateIfMatches).toHaveBeenCalledTimes(2)
      expect(deliveryRepository.updateIfMatches.mock.calls[0]![0]).toBe(deliveryId)
      expect(deliveryRepository.updateIfMatches.mock.calls[0]![3]).toBe(tx1)
      expect(deliveryRepository.updateIfMatches.mock.calls[1]![0]).toBe(secondDeliveryId)
      expect(deliveryRepository.updateIfMatches.mock.calls[1]![3]).toBe(tx2)

      expect(deliveryEventRepository.create).toHaveBeenCalledTimes(2)
      expect(deliveryEventRepository.create.mock.calls[0]![1]).toBe(tx1)
      expect(deliveryEventRepository.create.mock.calls[0]![0]).toEqual({
        id: expect.stringMatching(/^c[a-z0-9]{24}$/),
        deliveryId,
        type: EnumDeliveryEventType.REJECTED,
        actor: EnumEventActor.COURIER,
        eventSource: EnumDeliveryEventSource.OPENCOURIER,
        message: `Courier ${courierId} rejected delivery ${deliveryId}, offered together with delivery ${secondDeliveryId}`,
        messageCode: 'REJECTED_TOGETHER',
        messageParams: { courierId, deliveryId, otherDeliveryId: secondDeliveryId },
        oldStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
        newStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
        transitionSuccessful: true,
      })
      expect(deliveryEventRepository.create.mock.calls[1]![1]).toBe(tx2)
      expect(deliveryEventRepository.create.mock.calls[1]![0]).toEqual({
        id: expect.stringMatching(/^c[a-z0-9]{24}$/),
        deliveryId: secondDeliveryId,
        type: EnumDeliveryEventType.REJECTED,
        actor: EnumEventActor.COURIER,
        eventSource: EnumDeliveryEventSource.OPENCOURIER,
        message: `Courier ${courierId} rejected delivery ${secondDeliveryId}, offered together with delivery ${deliveryId}`,
        messageCode: 'REJECTED_TOGETHER',
        messageParams: { courierId, deliveryId: secondDeliveryId, otherDeliveryId: deliveryId },
        oldStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
        newStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
        transitionSuccessful: true,
      })

      // AC-3 ordering: tx1 commit -> order 1 afterEventSaved -> tx2 start -> tx2 commit -> order 2 afterEventSaved -> blockStackPair -> order 1 notifyPartner -> order 1 offerOrWait -> order 2 notifyPartner -> order 2 offerOrWait.
      const tx1Commit = order.indexOf('tx:1:commit')
      const after1 = order.indexOf(`afterEventSaved:closeOpenForDelivery:${deliveryId}`)
      const tx2Start = order.indexOf('tx:2:start')
      const tx2Commit = order.indexOf('tx:2:commit')
      const after2 = order.indexOf(`afterEventSaved:closeOpenForDelivery:${secondDeliveryId}`)
      const blockIdx = order.findIndex((s) => s.startsWith('cacheSave:stack-pair-block-'))
      const p1 = order.indexOf(`notifyPartner:${deliveryId}:REJECTED`)
      const m1 = order.indexOf(`offerOrWait:${deliveryId}`)
      const p2 = order.indexOf(`notifyPartner:${secondDeliveryId}:REJECTED`)
      const m2 = order.indexOf(`offerOrWait:${secondDeliveryId}`)
      expect(tx1Commit).toBeGreaterThan(-1)
      expect(after1).toBeGreaterThan(tx1Commit)
      expect(tx2Start).toBeGreaterThan(after1)
      expect(tx2Commit).toBeGreaterThan(tx2Start)
      expect(after2).toBeGreaterThan(tx2Commit)
      expect(blockIdx).toBeGreaterThan(after2)
      expect(p1).toBeGreaterThan(blockIdx)
      expect(m1).toBeGreaterThan(p1)
      expect(p2).toBeGreaterThan(m1)
      expect(m2).toBeGreaterThan(p2)
    })

    test('AC-4: when event insert throws on a 1-member stack inside mocked tx (rollback verified live), rejects, runs no follow-up, takes back skip entry', async () => {
      const del1 = makeDelivery(deliveryId, { offerGroupId })
      deliveryRepository.findOpenGroupMembers.mockResolvedValueOnce([del1])
      const insertErr = new Error('Stack REJECTED insert failed')
      deliveryEventRepository.create.mockRejectedValueOnce(insertErr)
      const offerOrWaitSpy = jest.spyOn(eventService, 'offerOrWait')

      await expect(eventService.declineStack(del1, courierId)).rejects.toBe(insertErr)

      expect(removalRequestRepository.closeOpenForDelivery).not.toHaveBeenCalled()
      expect(partnerWebhookService.sendDeliveryUpdatePartnerWebhook).not.toHaveBeenCalled()
      expect(offerOrWaitSpy).not.toHaveBeenCalled()
      expect(skipSet.get(CacheHelpers.getDeliveryRejectedCouriersKey(deliveryId))?.size ?? 0).toBe(0)
    })

    test('AC-6: when second order write throws and first order was tapped, first order follow-up runs, no pair block, error logged, and call resolves', async () => {
      const [del1] = seedStack()
      const errorSpy = jest.spyOn((eventService as any).logger, 'error').mockImplementation(() => {})
      const secondErr = new Error('DB timeout on second stack order')
      deliveryRepository.updateIfMatches
        .mockResolvedValueOnce(true)
        .mockRejectedValueOnce(secondErr)
      const offerOrWaitSpy = jest.spyOn(eventService, 'offerOrWait').mockResolvedValue(undefined)

      await expect(eventService.declineStack(del1, courierId)).resolves.toBeUndefined()

      // First order got its full follow-up; second did not.
      expect(partnerWebhookService.sendDeliveryUpdatePartnerWebhook).toHaveBeenCalledTimes(1)
      expect(partnerWebhookService.sendDeliveryUpdatePartnerWebhook).toHaveBeenCalledWith(
        expect.objectContaining({ deliveryId })
      )
      expect(offerOrWaitSpy).toHaveBeenCalledTimes(1)
      expect(offerOrWaitSpy).toHaveBeenCalledWith(deliveryId)
      // Only 1 ended, so pair is not blocked.
      expect(cacheService.save).not.toHaveBeenCalled()
      // Second order's skip entry taken back; failure logged.
      expect(skipSet.get(CacheHelpers.getDeliveryRejectedCouriersKey(secondDeliveryId))?.size ?? 0).toBe(0)
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining(`The stack decline could not end delivery ${secondDeliveryId}`)
      )
    })

    test('AC-6: when second order event insert throws and second order was tapped, first order follow-up still runs, second skip entry is taken back, and second order error is rethrown', async () => {
      const [, del2] = seedStack()
      const secondErr = new Error('Event insert failed on tapped second order')
      deliveryEventRepository.create
        .mockResolvedValueOnce({ id: 'evt-1' })
        .mockRejectedValueOnce(secondErr)
      const offerOrWaitSpy = jest.spyOn(eventService, 'offerOrWait').mockResolvedValue(undefined)

      await expect(eventService.declineStack(del2, courierId)).rejects.toBe(secondErr)

      // First order still ended and got its follow-up before the tapped order's error was rethrown.
      expect(partnerWebhookService.sendDeliveryUpdatePartnerWebhook).toHaveBeenCalledTimes(1)
      expect(partnerWebhookService.sendDeliveryUpdatePartnerWebhook).toHaveBeenCalledWith(
        expect.objectContaining({ deliveryId })
      )
      expect(offerOrWaitSpy).toHaveBeenCalledTimes(1)
      expect(offerOrWaitSpy).toHaveBeenCalledWith(deliveryId)
      // Second order's event insert rolled back -> rider still on delivery -> second skip entry taken back, first kept.
      expect(deliveryRepository.isRiderOnDelivery).toHaveBeenCalledWith(secondDeliveryId, courierId)
      expect(skipSet.get(CacheHelpers.getDeliveryRejectedCouriersKey(secondDeliveryId))?.size ?? 0).toBe(0)
      expect(skipSet.get(CacheHelpers.getDeliveryRejectedCouriersKey(deliveryId))?.size ?? 0).toBe(1)
    })

    test('AC-6: when tapped delivery misses (write returns false) while the other throws, logs the other failure before throwing OfferHasEndedException', async () => {
      const [del1] = seedStack()
      const errorSpy = jest.spyOn((eventService as any).logger, 'error').mockImplementation(() => {})
      const secondErr = new Error('DB timeout on partner stack order')
      deliveryRepository.updateIfMatches
        .mockResolvedValueOnce(false)
        .mockRejectedValueOnce(secondErr)
      const offerOrWaitSpy = jest.spyOn(eventService, 'offerOrWait')

      await expect(eventService.declineStack(del1, courierId)).rejects.toThrow(OfferHasEndedException)

      // Partner failure MUST be logged even though the tapped delivery missed and threw OfferHasEndedException.
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining(`The stack decline could not end delivery ${secondDeliveryId}; its own expiry ends it`)
      )
      expect(partnerWebhookService.sendDeliveryUpdatePartnerWebhook).not.toHaveBeenCalled()
      expect(offerOrWaitSpy).not.toHaveBeenCalled()
      expect(cacheService.save).not.toHaveBeenCalled()
      expect(skipSet.get(CacheHelpers.getDeliveryRejectedCouriersKey(deliveryId))?.size ?? 0).toBe(0)
      expect(skipSet.get(CacheHelpers.getDeliveryRejectedCouriersKey(secondDeliveryId))?.size ?? 0).toBe(0)
    })

    test('AC-6: when both stack orders throw, logs the non-tapped failure and rethrows the tapped error', async () => {
      const [del1] = seedStack()
      const errorSpy = jest.spyOn((eventService as any).logger, 'error').mockImplementation(() => {})
      const firstErr = new Error('DB timeout on tapped first order')
      const secondErr = new Error('DB timeout on other second order')
      deliveryRepository.updateIfMatches
        .mockRejectedValueOnce(firstErr)
        .mockRejectedValueOnce(secondErr)
      const offerOrWaitSpy = jest.spyOn(eventService, 'offerOrWait')

      await expect(eventService.declineStack(del1, courierId)).rejects.toBe(firstErr)

      // The other delivery's failure is logged; the tapped delivery's own error is rethrown instead of logged here.
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining(`The stack decline could not end delivery ${secondDeliveryId}; its own expiry ends it`)
      )
      expect(errorSpy).not.toHaveBeenCalledWith(
        expect.stringContaining(`The stack decline could not end delivery ${deliveryId}; its own expiry ends it`)
      )
      expect(partnerWebhookService.sendDeliveryUpdatePartnerWebhook).not.toHaveBeenCalled()
      expect(offerOrWaitSpy).not.toHaveBeenCalled()
      expect(skipSet.get(CacheHelpers.getDeliveryRejectedCouriersKey(deliveryId))?.size ?? 0).toBe(0)
      expect(skipSet.get(CacheHelpers.getDeliveryRejectedCouriersKey(secondDeliveryId))?.size ?? 0).toBe(0)
    })

    test('AC-3: stack decline skips notifyPartner, offerOrWait, NO_COURIER_AVAILABLE and no-courier-retry for a member reading CANCELED at follow-up, while still matching an ASSIGNING_COURIER member', async () => {
      const [del1] = seedStack()
      deliveryRepository.findById.mockImplementation(async (id: string) =>
        id === deliveryId
          ? makeDelivery(deliveryId, { status: EnumDeliveryStatus.CANCELED })
          : makeDelivery(secondDeliveryId, { status: EnumDeliveryStatus.ASSIGNING_COURIER, matchedCourierId: null })
      )
      const offerOrWaitSpy = jest.spyOn(eventService, 'offerOrWait')

      await eventService.declineStack(del1, courierId)

      // CANCELED first member: no webhook, no offerOrWait, no NO_COURIER_AVAILABLE row, no retry job.
      expect(partnerWebhookService.sendDeliveryUpdatePartnerWebhook).toHaveBeenCalledTimes(1)
      expect(partnerWebhookService.sendDeliveryUpdatePartnerWebhook).toHaveBeenCalledWith(
        expect.objectContaining({ deliveryId: secondDeliveryId })
      )
      expect(offerOrWaitSpy).toHaveBeenCalledTimes(1)
      expect(offerOrWaitSpy).toHaveBeenCalledWith(secondDeliveryId)
      expect(deliveryMatchingService.findCourierForDelivery).toHaveBeenCalledTimes(1)
      expect(deliveryMatchingService.findCourierForDelivery).toHaveBeenCalledWith(secondDeliveryId)

      const noCourierRows = deliveryEventRepository.create.mock.calls
        .map((c: any[]) => c[0])
        .filter((r: any) => r.type === EnumDeliveryEventType.NO_COURIER_AVAILABLE)
      expect(noCourierRows).toHaveLength(1)
      expect(noCourierRows[0].deliveryId).toBe(secondDeliveryId)

      expect(bullMQService.addJob).toHaveBeenCalledTimes(1)
      expect(bullMQService.addJob).toHaveBeenCalledWith(
        'no-courier-retry',
        expect.objectContaining({ deliveryId: secondDeliveryId }),
        expect.anything()
      )
    })

    test('AC-3: stack decline when findById rejects at follow-up logs read error and still runs notifyPartner and offerOrWait', async () => {
      const [del1] = seedStack()
      const errorSpy = jest.spyOn((eventService as any).logger, 'error').mockImplementation(() => {})
      deliveryRepository.findById.mockRejectedValue(new Error('DB read failed at stack follow-up'))
      const offerOrWaitSpy = jest.spyOn(eventService, 'offerOrWait')

      await eventService.declineStack(del1, courierId)

      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining(`Could not read delivery ${deliveryId} before matching it again`)
      )
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining(`Could not read delivery ${secondDeliveryId} before matching it again`)
      )
      expect(partnerWebhookService.sendDeliveryUpdatePartnerWebhook).toHaveBeenCalledTimes(2)
      expect(offerOrWaitSpy).toHaveBeenCalledWith(deliveryId)
      expect(offerOrWaitSpy).toHaveBeenCalledWith(secondDeliveryId)
    })

    test('AC-6: when first order write throws and first order was tapped, does NOT abort early — second order still ends and gets follow-up before first error is rethrown', async () => {
      const [del1] = seedStack()
      const firstErr = new Error('DB timeout on first stack order')
      deliveryRepository.updateIfMatches
        .mockRejectedValueOnce(firstErr)
        .mockResolvedValueOnce(true)
      const offerOrWaitSpy = jest.spyOn(eventService, 'offerOrWait').mockResolvedValue(undefined)

      await expect(eventService.declineStack(del1, courierId)).rejects.toBe(firstErr)

      // Both orders were attempted (did not rethrow immediately on the first failure).
      expect(deliveryRepository.updateIfMatches).toHaveBeenCalledTimes(2)
      // Second order ended and received its REJECTED event and follow-up.
      expect(deliveryEventRepository.create).toHaveBeenCalledTimes(1)
      expect(deliveryEventRepository.create.mock.calls[0]![0]).toMatchObject({
        deliveryId: secondDeliveryId,
        type: EnumDeliveryEventType.REJECTED,
      })
      expect(partnerWebhookService.sendDeliveryUpdatePartnerWebhook).toHaveBeenCalledTimes(1)
      expect(partnerWebhookService.sendDeliveryUpdatePartnerWebhook).toHaveBeenCalledWith(
        expect.objectContaining({ deliveryId: secondDeliveryId })
      )
      expect(offerOrWaitSpy).toHaveBeenCalledTimes(1)
      expect(offerOrWaitSpy).toHaveBeenCalledWith(secondDeliveryId)
    })

    test('AC-8: lost race on all stack members writes no event row and throws OfferHasEndedException', async () => {
      const [del1] = seedStack()
      deliveryRepository.updateIfMatches.mockResolvedValue(false)

      await expect(eventService.declineStack(del1, courierId)).rejects.toThrow(OfferHasEndedException)

      expect(deliveryEventRepository.create).not.toHaveBeenCalled()
    })
  })

  describe('Act 3: offer end (DeliveryEventService.handleOfferExpiryJob / endOffer)', () => {
    test('happy path (single): same tx for clear and OFFER_EXPIRED row, exact fields, no processDeliveryEvent, no notifyPartner, AC-3 order (tx -> afterEventSaved -> rider notice -> offerOrWait -> backstop)', async () => {
      const processSpy = jest.spyOn(eventService, 'processDeliveryEvent')
      const waitingAfter = makeDelivery(deliveryId, { matchedCourierId: null, offeredAt: null, offerExpiresAt: null })
      deliveryRepository.findById
        .mockResolvedValueOnce(makeDelivery(deliveryId))
        .mockResolvedValue(waitingAfter)
      jest.spyOn(eventService, 'offerOrWait').mockImplementation(async (id) => {
        order.push(`offerOrWait:${id}`)
      })

      await eventService.handleOfferExpiryJob({
        deliveryId,
        courierId,
        offeredAt: offeredAt.toISOString(),
      })

      expect(processSpy).not.toHaveBeenCalled()
      expect(createdTxs).toHaveLength(1)
      const tx = createdTxs[0]!

      // Exactly one conditional write (no second same-status write).
      expect(deliveryRepository.updateIfMatches).toHaveBeenCalledTimes(1)
      expect(deliveryRepository.updateIfMatches.mock.calls[0]![3]).toBe(tx)

      // Exact OFFER_EXPIRED row through the same tx.
      expect(deliveryEventRepository.create).toHaveBeenCalledTimes(1)
      const [row, eventTx] = deliveryEventRepository.create.mock.calls[0]!
      expect(eventTx).toBe(tx)
      expect(row).toEqual({
        id: expect.stringMatching(/^c[a-z0-9]{24}$/),
        deliveryId,
        type: EnumDeliveryEventType.OFFER_EXPIRED,
        actor: EnumEventActor.SYSTEM,
        eventSource: EnumDeliveryEventSource.OPENCOURIER,
        courierId,
        message: 'Offer expired after 20 s',
        messageCode: 'OFFER_EXPIRED_AFTER',
        messageParams: { seconds: 20 },
        oldStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
        newStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
        transitionSuccessful: true,
      })

      // OFFER_EXPIRED is never sent to restaurants.
      expect(partnerWebhookService.sendDeliveryUpdatePartnerWebhook).not.toHaveBeenCalled()

      // AC-3 order: tx commit -> afterEventSaved -> rider notice -> offerOrWait -> ensureBackstopIfStillWaiting.
      const commitIdx = order.indexOf('tx:1:commit')
      const afterIdx = order.indexOf(`afterEventSaved:closeOpenForDelivery:${deliveryId}`)
      const riderIdx = order.indexOf(`sendOfferEnded:${deliveryId}`)
      const matchIdx = order.indexOf(`offerOrWait:${deliveryId}`)
      const backstopIdx = order.indexOf(`bullmqAdd:no-courier-retry:${deliveryId}`)
      expect(commitIdx).toBeGreaterThan(-1)
      expect(afterIdx).toBeGreaterThan(commitIdx)
      expect(riderIdx).toBeGreaterThan(afterIdx)
      expect(matchIdx).toBeGreaterThan(riderIdx)
      expect(backstopIdx).toBeGreaterThan(matchIdx)
    })

    test('happy path (stack): two separate txs, then blockStackPair, then per-order follow-ups (AC-1, AC-3)', async () => {
      const del1 = makeDelivery(deliveryId, { offerGroupId })
      const del2 = makeDelivery(secondDeliveryId, { offerGroupId })
      deliveryRepository.findById.mockImplementation(async (id: string) =>
        id === deliveryId ? del1 : id === secondDeliveryId ? del2 : null
      )
      deliveryRepository.findOpenGroupMembers.mockResolvedValueOnce([del1, del2])
      jest.spyOn(eventService, 'offerOrWait').mockImplementation(async (id) => {
        order.push(`offerOrWait:${id}`)
      })

      await eventService.handleOfferExpiryJob({
        deliveryId,
        courierId,
        offeredAt: offeredAt.toISOString(),
      })

      expect(createdTxs).toHaveLength(2)
      expect(deliveryRepository.updateIfMatches.mock.calls[0]![3]).toBe(createdTxs[0])
      expect(deliveryEventRepository.create.mock.calls[0]![1]).toBe(createdTxs[0])
      expect(deliveryRepository.updateIfMatches.mock.calls[1]![3]).toBe(createdTxs[1])
      expect(deliveryEventRepository.create.mock.calls[1]![1]).toBe(createdTxs[1])

      // Stack variant text on both rows.
      expect(deliveryEventRepository.create.mock.calls[0]![0]).toMatchObject({
        deliveryId,
        messageCode: 'OFFER_EXPIRED_AFTER_STACK',
        message: 'Offer expired after 20 s (one of two orders offered together)',
      })
      expect(deliveryEventRepository.create.mock.calls[1]![0]).toMatchObject({
        deliveryId: secondDeliveryId,
        messageCode: 'OFFER_EXPIRED_AFTER_STACK',
      })

      // AC-3 ordering: tx1 commit -> order 1 afterEventSaved -> tx2 start -> tx2 commit -> order 2 afterEventSaved -> blockStackPair -> per-order follow-ups.
      const tx1Commit = order.indexOf('tx:1:commit')
      const after1 = order.indexOf(`afterEventSaved:closeOpenForDelivery:${deliveryId}`)
      const tx2Start = order.indexOf('tx:2:start')
      const tx2Commit = order.indexOf('tx:2:commit')
      const after2 = order.indexOf(`afterEventSaved:closeOpenForDelivery:${secondDeliveryId}`)
      const blockIdx = order.findIndex((s) => s.startsWith('cacheSave:stack-pair-block-'))
      const r1 = order.indexOf(`sendOfferEnded:${deliveryId}`)
      const m1 = order.indexOf(`offerOrWait:${deliveryId}`)
      const r2 = order.indexOf(`sendOfferEnded:${secondDeliveryId}`)
      expect(tx1Commit).toBeGreaterThan(-1)
      expect(after1).toBeGreaterThan(tx1Commit)
      expect(tx2Start).toBeGreaterThan(after1)
      expect(tx2Commit).toBeGreaterThan(tx2Start)
      expect(after2).toBeGreaterThan(tx2Commit)
      expect(blockIdx).toBeGreaterThan(after2)
      expect(r1).toBeGreaterThan(blockIdx)
      expect(m1).toBeGreaterThan(r1)
      expect(r2).toBeGreaterThan(m1)
    })

    test('AC-3: offer expiry whose delivery reads CANCELED at follow-up still sends the rider offer-ended notice, then skips notifyPartner, offerOrWait, NO_COURIER_AVAILABLE and no-courier-retry', async () => {
      // First two reads load the open offer (job check + stack check); third read is followUpEndedOffer's isStillLookingForRider.
      deliveryRepository.findById
        .mockResolvedValueOnce(makeDelivery(deliveryId))
        .mockResolvedValueOnce(makeDelivery(deliveryId))
        .mockResolvedValueOnce(makeDelivery(deliveryId, { status: EnumDeliveryStatus.CANCELED }))
      const offerOrWaitSpy = jest.spyOn(eventService, 'offerOrWait')

      await eventService.handleOfferExpiryJob({
        deliveryId,
        courierId,
        offeredAt: offeredAt.toISOString(),
      })

      // Rider's notice still went out first.
      expect(websocketDispatcher.sendOfferEnded).toHaveBeenCalledTimes(1)
      expect(offerPushService.offerEnded).toHaveBeenCalledTimes(1)

      // Only the committed OFFER_EXPIRED row was saved; no restaurant notice, no matching, no NO_COURIER_AVAILABLE, no retry job.
      expect(deliveryEventRepository.create).toHaveBeenCalledTimes(1)
      expect(deliveryEventRepository.create.mock.calls[0]![0]).toMatchObject({
        deliveryId,
        type: EnumDeliveryEventType.OFFER_EXPIRED,
        transitionSuccessful: true,
      })
      expect(partnerWebhookService.sendDeliveryUpdatePartnerWebhook).not.toHaveBeenCalled()
      expect(offerOrWaitSpy).not.toHaveBeenCalled()
      expect(deliveryMatchingService.findCourierForDelivery).not.toHaveBeenCalled()
      expect(bullMQService.addJob).not.toHaveBeenCalled()
    })

    test('AC-3: offer expiry whose delivery still reads ASSIGNING_COURIER at follow-up runs matching (offerOrWait) and backstop', async () => {
      const waitingAfter = makeDelivery(deliveryId, {
        status: EnumDeliveryStatus.ASSIGNING_COURIER,
        matchedCourierId: null,
        offeredAt: null,
        offerExpiresAt: null,
      })
      deliveryRepository.findById
        .mockResolvedValueOnce(makeDelivery(deliveryId))
        .mockResolvedValue(waitingAfter)
      const offerOrWaitSpy = jest.spyOn(eventService, 'offerOrWait')

      await eventService.handleOfferExpiryJob({
        deliveryId,
        courierId,
        offeredAt: offeredAt.toISOString(),
      })

      expect(websocketDispatcher.sendOfferEnded).toHaveBeenCalledTimes(1)
      expect(partnerWebhookService.sendDeliveryUpdatePartnerWebhook).not.toHaveBeenCalled()
      expect(offerOrWaitSpy).toHaveBeenCalledWith(deliveryId)
      expect(deliveryMatchingService.findCourierForDelivery).toHaveBeenCalledWith(deliveryId)
      expect(bullMQService.addJob).toHaveBeenCalledWith(
        'no-courier-retry',
        expect.objectContaining({ deliveryId }),
        expect.anything()
      )
    })

    test('AC-3: offer expiry when findById rejects at follow-up logs read error, sends rider notice, and still runs offerOrWait', async () => {
      const errorSpy = jest.spyOn((eventService as any).logger, 'error').mockImplementation(() => {})
      const waitingAfter = makeDelivery(deliveryId, {
        status: EnumDeliveryStatus.ASSIGNING_COURIER,
        matchedCourierId: null,
        offeredAt: null,
        offerExpiresAt: null,
      })
      // First two reads load the open offer (job check + stack check); third read is followUpEndedOffer's isStillLookingForRider.
      deliveryRepository.findById
        .mockResolvedValueOnce(makeDelivery(deliveryId))
        .mockResolvedValueOnce(makeDelivery(deliveryId))
        .mockRejectedValueOnce(new Error('DB read failed before matching'))
        .mockResolvedValue(waitingAfter)
      const offerOrWaitSpy = jest.spyOn(eventService, 'offerOrWait')

      await eventService.handleOfferExpiryJob({
        deliveryId,
        courierId,
        offeredAt: offeredAt.toISOString(),
      })

      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining(`Could not read delivery ${deliveryId} before matching it again`)
      )
      expect(websocketDispatcher.sendOfferEnded).toHaveBeenCalledTimes(1)
      expect(offerOrWaitSpy).toHaveBeenCalledWith(deliveryId)
      expect(deliveryMatchingService.findCourierForDelivery).toHaveBeenCalledWith(deliveryId)
    })

    test('AC-4: event insert throws inside mocked tx (rollback verified live): rejects, runs no follow-up, takes back skip entry', async () => {
      const insertErr = new Error('OFFER_EXPIRED insert failed')
      deliveryEventRepository.create.mockRejectedValueOnce(insertErr)
      const offerOrWaitSpy = jest.spyOn(eventService, 'offerOrWait')

      await expect(
        eventService.handleOfferExpiryJob({
          deliveryId,
          courierId,
          offeredAt: offeredAt.toISOString(),
        })
      ).rejects.toBe(insertErr)

      expect(removalRequestRepository.closeOpenForDelivery).not.toHaveBeenCalled()
      expect(websocketDispatcher.sendOfferEnded).not.toHaveBeenCalled()
      expect(offerOrWaitSpy).not.toHaveBeenCalled()
      expect(bullMQService.addJob).not.toHaveBeenCalled()
      expect(skipSet.get(CacheHelpers.getDeliveryRejectedCouriersKey(deliveryId))?.size ?? 0).toBe(0)
    })

    test('AC-8: lost race writes no event row and runs no follow-up', async () => {
      deliveryRepository.updateIfMatches.mockResolvedValueOnce(false)

      await eventService.handleOfferExpiryJob({
        deliveryId,
        courierId,
        offeredAt: offeredAt.toISOString(),
      })

      expect(deliveryEventRepository.create).not.toHaveBeenCalled()
      expect(websocketDispatcher.sendOfferEnded).not.toHaveBeenCalled()
    })
  })

  describe('Act 4: admin withdraw (DeliveryEventService.withdrawOfferAsAdmin)', () => {
    test('happy path: same tx for clear and OFFER_WITHDRAWN row, exact fields, no notifyPartner, AC-3 follow-up order', async () => {
      const grouped = makeDelivery(deliveryId, { offerGroupId })
      const waitingAfter = makeDelivery(deliveryId, {
        matchedCourierId: null,
        offeredAt: null,
        offerExpiresAt: null,
        offerGroupId: null,
      })
      deliveryRepository.findById.mockResolvedValueOnce(grouped).mockResolvedValue(waitingAfter)
      jest.spyOn(eventService, 'offerOrWait').mockImplementation(async (id) => {
        order.push(`offerOrWait:${id}`)
      })

      await eventService.withdrawOfferAsAdmin({
        deliveryId,
        courierId,
        offeredAt,
        admin: 'admin@coop.gr',
        note: 'Phone died',
      })

      expect(createdTxs).toHaveLength(1)
      const tx = createdTxs[0]!

      expect(deliveryRepository.updateIfMatches).toHaveBeenCalledTimes(1)
      expect(deliveryRepository.updateIfMatches.mock.calls[0]![3]).toBe(tx)

      expect(deliveryEventRepository.create).toHaveBeenCalledTimes(1)
      const [row, eventTx] = deliveryEventRepository.create.mock.calls[0]!
      expect(eventTx).toBe(tx)
      expect(row).toEqual({
        id: expect.stringMatching(/^c[a-z0-9]{24}$/),
        deliveryId,
        type: EnumDeliveryEventType.OFFER_WITHDRAWN,
        actor: EnumEventActor.ADMIN,
        eventSource: EnumDeliveryEventSource.OPENCOURIER,
        courierId,
        message: `Admin admin@coop.gr withdrew the offer to courier ${courierId}: Phone died`,
        messageCode: 'OFFER_WITHDRAWN_BY_ADMIN_WITH_REASON',
        messageParams: { admin: 'admin@coop.gr', courierId, note: 'Phone died' },
        oldStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
        newStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
        transitionSuccessful: true,
      })

      expect(partnerWebhookService.sendDeliveryUpdatePartnerWebhook).not.toHaveBeenCalled()

      // AC-3 order: tx commit -> afterEventSaved -> stack partner release -> rider notice -> offerOrWait -> backstop.
      const commitIdx = order.indexOf('tx:1:commit')
      const afterIdx = order.indexOf(`afterEventSaved:closeOpenForDelivery:${deliveryId}`)
      const releaseIdx = order.indexOf('releaseOpenGroupPartners')
      const riderIdx = order.indexOf(`sendOfferEnded:${deliveryId}`)
      const matchIdx = order.indexOf(`offerOrWait:${deliveryId}`)
      const backstopIdx = order.indexOf(`bullmqAdd:no-courier-retry:${deliveryId}`)
      expect(commitIdx).toBeLessThan(afterIdx)
      expect(afterIdx).toBeLessThan(releaseIdx)
      expect(releaseIdx).toBeLessThan(riderIdx)
      expect(riderIdx).toBeLessThan(matchIdx)
      expect(matchIdx).toBeLessThan(backstopIdx)
    })

    test('AC-4: event insert throws inside mocked tx (rollback verified live): rejects, runs no follow-up, takes back skip entry', async () => {
      const grouped = makeDelivery(deliveryId, { offerGroupId })
      deliveryRepository.findById.mockResolvedValueOnce(grouped)
      const insertErr = new Error('OFFER_WITHDRAWN insert failed')
      deliveryEventRepository.create.mockRejectedValueOnce(insertErr)
      const offerOrWaitSpy = jest.spyOn(eventService, 'offerOrWait')

      await expect(
        eventService.withdrawOfferAsAdmin({
          deliveryId,
          courierId,
          offeredAt,
          admin: 'admin@coop.gr',
          note: null,
        })
      ).rejects.toBe(insertErr)

      expect(removalRequestRepository.closeOpenForDelivery).not.toHaveBeenCalled()
      expect(deliveryRepository.releaseOpenGroupPartners).not.toHaveBeenCalled()
      expect(websocketDispatcher.sendOfferEnded).not.toHaveBeenCalled()
      expect(offerOrWaitSpy).not.toHaveBeenCalled()
      expect(bullMQService.addJob).not.toHaveBeenCalled()
      expect(skipSet.get(CacheHelpers.getDeliveryRejectedCouriersKey(deliveryId))?.size ?? 0).toBe(0)
    })

    test('AC-8: lost race writes no event row and throws ConflictException', async () => {
      deliveryRepository.updateIfMatches.mockResolvedValueOnce(false)

      await expect(
        eventService.withdrawOfferAsAdmin({
          deliveryId,
          courierId,
          offeredAt,
          admin: 'admin@coop.gr',
          note: null,
        })
      ).rejects.toThrow(ConflictException)

      expect(deliveryEventRepository.create).not.toHaveBeenCalled()
    })
  })

  describe('Act 5: hand back (DeliveryEventService.handBack)', () => {
    test('happy path: same tx for clear and HANDED_BACK row, exact fields, AC-3 order (tx -> afterEventSaved -> notices -> offerOrWait)', async () => {
      jest.spyOn(eventService, 'offerOrWait').mockImplementation(async (id) => {
        order.push(`offerOrWait:${id}`)
      })

      const ok = await eventService.handBack(deliveryId, courierId, EnumDeliveryStatus.ACCEPTED)

      expect(ok).toBe(true)
      expect(createdTxs).toHaveLength(1)
      const tx = createdTxs[0]!

      expect(deliveryRepository.updateIfMatches.mock.calls[0]![3]).toBe(tx)
      expect(deliveryEventRepository.create).toHaveBeenCalledTimes(1)
      const [row, eventTx] = deliveryEventRepository.create.mock.calls[0]!
      expect(eventTx).toBe(tx)
      expect(row).toEqual({
        id: expect.stringMatching(/^c[a-z0-9]{24}$/),
        deliveryId,
        type: EnumDeliveryEventType.HANDED_BACK,
        actor: EnumEventActor.COURIER,
        eventSource: EnumDeliveryEventSource.OPENCOURIER,
        courierId,
        message: 'Handed back within the free window',
        messageCode: 'HANDED_BACK',
        messageParams: {},
        oldStatus: EnumDeliveryStatus.ACCEPTED,
        newStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
        transitionSuccessful: true,
      })

      const commitIdx = order.indexOf('tx:1:commit')
      const afterIdx = order.indexOf(`afterEventSaved:closeOpenForDelivery:${deliveryId}`)
      const partnerIdx = order.indexOf(`notifyPartner:${deliveryId}:HANDED_BACK`)
      const matchIdx = order.indexOf(`offerOrWait:${deliveryId}`)
      expect(commitIdx).toBeLessThan(afterIdx)
      expect(afterIdx).toBeLessThan(partnerIdx)
      expect(partnerIdx).toBeLessThan(matchIdx)
    })

    test('AC-4: event insert throws inside mocked tx (rollback verified live): rejects, runs no follow-up, takes back skip entry', async () => {
      const insertErr = new Error('HANDED_BACK insert failed')
      deliveryEventRepository.create.mockRejectedValueOnce(insertErr)
      const offerOrWaitSpy = jest.spyOn(eventService, 'offerOrWait')

      await expect(eventService.handBack(deliveryId, courierId, EnumDeliveryStatus.ACCEPTED)).rejects.toBe(insertErr)

      expect(removalRequestRepository.closeOpenForDelivery).not.toHaveBeenCalled()
      expect(partnerWebhookService.sendDeliveryUpdatePartnerWebhook).not.toHaveBeenCalled()
      expect(websocketDispatcher.dispatchDeliveryStatusUpdated).not.toHaveBeenCalled()
      expect(offerOrWaitSpy).not.toHaveBeenCalled()
      expect(skipSet.get(CacheHelpers.getDeliveryRejectedCouriersKey(deliveryId))?.size ?? 0).toBe(0)
    })

    test('AC-8: lost race writes nothing inside tx and still saves the refused HANDED_BACK failed row outside tx', async () => {
      deliveryRepository.updateIfMatches.mockResolvedValueOnce(false)

      const ok = await eventService.handBack(deliveryId, courierId, EnumDeliveryStatus.ACCEPTED)

      expect(ok).toBe(false)
      expect(deliveryEventRepository.create).toHaveBeenCalledTimes(1)
      const [row, txArg] = deliveryEventRepository.create.mock.calls[0]!
      // Refused row is written via saveDeliveryEvent (outside the transaction, so no tx arg).
      expect(txArg).toBeUndefined()
      expect(row).toMatchObject({
        deliveryId,
        type: EnumDeliveryEventType.HANDED_BACK,
        courierId,
        transitionSuccessful: false,
        oldStatus: EnumDeliveryStatus.ACCEPTED,
        newStatus: EnumDeliveryStatus.ACCEPTED,
        messageCode: 'HAND_BACK_REFUSED',
        message: 'Hand back refused: the order changed first',
      })
    })
  })

  describe('Act 6: leave wait (DeliveryEventService.leaveWait)', () => {
    const arrivedDelivery = () =>
      makeDelivery(deliveryId, {
        status: EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION,
        courierId,
        matchedCourierId: null,
        arrivedAtPickupAt: arrivedAt,
        promisedReadyAt,
      })

    test('happy path with wait pay owed (AC-1, AC-2, AC-3, AC-7): waitPayOwedAt write and WAIT_UNDISPATCHED row share the same tx, then afterEventSaved -> settleWaitPay -> notices -> offerOrWait', async () => {
      const settleSpy = jest.spyOn(eventService, 'settleWaitPay').mockImplementation(async (id) => {
        order.push(`settleWaitPay:${id}`)
      })
      jest.spyOn(eventService, 'offerOrWait').mockImplementation(async (id) => {
        order.push(`offerOrWait:${id}`)
      })

      const ok = await eventService.leaveWait(arrivedDelivery(), courierId, leaveOccurredAt)

      expect(ok).toBe(true)
      expect(createdTxs).toHaveLength(1)
      const tx = createdTxs[0]!

      // Conditional write stamps waitPayOwedAt through tx.
      expect(deliveryRepository.updateIfMatches).toHaveBeenCalledWith(
        deliveryId,
        { status: EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION, courierId },
        expect.objectContaining({
          status: EnumDeliveryStatus.ASSIGNING_COURIER,
          courierId: null,
          undispatchedAt: leaveOccurredAt,
          waitPayOwedAt: expect.any(Date),
        }),
        tx
      )

      // WAIT_UNDISPATCHED row saved through the SAME tx with occurredAt.
      expect(deliveryEventRepository.create).toHaveBeenCalledTimes(1)
      const [row, eventTx] = deliveryEventRepository.create.mock.calls[0]!
      expect(eventTx).toBe(tx)
      expect(row).toEqual({
        id: expect.stringMatching(/^c[a-z0-9]{24}$/),
        deliveryId,
        type: EnumDeliveryEventType.WAIT_UNDISPATCHED,
        actor: EnumEventActor.COURIER,
        eventSource: EnumDeliveryEventSource.OPENCOURIER,
        courierId,
        occurredAt: leaveOccurredAt,
        message: 'Left the restaurant after waiting past the limit',
        messageCode: 'LEFT_AFTER_WAIT',
        messageParams: {},
        oldStatus: EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION,
        newStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
        transitionSuccessful: true,
      })

      // AC-3 order: tx commit -> afterEventSaved -> settleWaitPay -> notices -> offerOrWait.
      const commitIdx = order.indexOf('tx:1:commit')
      const afterIdx = order.indexOf(`afterEventSaved:closeOpenForDelivery:${deliveryId}`)
      const settleIdx = order.indexOf(`settleWaitPay:${deliveryId}`)
      const partnerIdx = order.indexOf(`notifyPartner:${deliveryId}:WAIT_UNDISPATCHED`)
      const matchIdx = order.indexOf(`offerOrWait:${deliveryId}`)
      expect(commitIdx).toBeLessThan(afterIdx)
      expect(afterIdx).toBeLessThan(settleIdx)
      expect(settleIdx).toBeLessThan(partnerIdx)
      expect(partnerIdx).toBeLessThan(matchIdx)
      expect(settleSpy).toHaveBeenCalledWith(deliveryId)
    })

    test('AC-4: event insert throws inside mocked tx (rollback verified live): rejects, runs no settleWaitPay or follow-up, takes back skip entry', async () => {
      const insertErr = new Error('WAIT_UNDISPATCHED insert failed')
      deliveryEventRepository.create.mockRejectedValueOnce(insertErr)
      const settleSpy = jest.spyOn(eventService, 'settleWaitPay')
      const offerOrWaitSpy = jest.spyOn(eventService, 'offerOrWait')

      await expect(eventService.leaveWait(arrivedDelivery(), courierId, leaveOccurredAt)).rejects.toBe(insertErr)

      expect(removalRequestRepository.closeOpenForDelivery).not.toHaveBeenCalled()
      expect(settleSpy).not.toHaveBeenCalled()
      expect(partnerWebhookService.sendDeliveryUpdatePartnerWebhook).not.toHaveBeenCalled()
      expect(websocketDispatcher.dispatchDeliveryStatusUpdated).not.toHaveBeenCalled()
      expect(offerOrWaitSpy).not.toHaveBeenCalled()
      expect(skipSet.get(CacheHelpers.getDeliveryRejectedCouriersKey(deliveryId))?.size ?? 0).toBe(0)
    })

    test('AC-8: lost race writes nothing inside tx and still saves the refused WAIT_UNDISPATCHED failed row outside tx', async () => {
      deliveryRepository.updateIfMatches.mockResolvedValueOnce(false)
      const settleSpy = jest.spyOn(eventService, 'settleWaitPay')

      const ok = await eventService.leaveWait(arrivedDelivery(), courierId, leaveOccurredAt)

      expect(ok).toBe(false)
      expect(settleSpy).not.toHaveBeenCalled()
      expect(deliveryEventRepository.create).toHaveBeenCalledTimes(1)
      const [row, txArg] = deliveryEventRepository.create.mock.calls[0]!
      expect(txArg).toBeUndefined()
      expect(row).toMatchObject({
        deliveryId,
        type: EnumDeliveryEventType.WAIT_UNDISPATCHED,
        courierId,
        occurredAt: leaveOccurredAt,
        transitionSuccessful: false,
        oldStatus: EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION,
        newStatus: EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION,
        messageCode: 'LEAVE_REFUSED',
        message: 'Leaving refused: the order changed first',
      })
    })
  })

  describe('Act 7: removal before pickup (DeliveryEventService.removeRiderBeforePickup)', () => {
    const arrivedDelivery = () =>
      makeDelivery(deliveryId, {
        status: EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION,
        courierId,
        matchedCourierId: null,
        arrivedAtPickupAt: arrivedAt,
        promisedReadyAt,
      })

    test('happy path with wait pay owed: waitPayOwedAt write and REMOVAL_APPROVED row share the same tx, then afterEventSaved -> settleWaitPay', async () => {
      const settleSpy = jest.spyOn(eventService, 'settleWaitPay').mockImplementation(async (id) => {
        order.push(`settleWaitPay:${id}`)
      })

      const event = await eventService.removeRiderBeforePickup(arrivedDelivery(), courierId, 'Flat tyre', 'Σκασμένο λάστιχο')

      expect(event).not.toBeNull()
      expect(createdTxs).toHaveLength(1)
      const tx = createdTxs[0]!

      expect(deliveryRepository.updateIfMatches).toHaveBeenCalledWith(
        deliveryId,
        { status: EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION, courierId },
        expect.objectContaining({
          status: EnumDeliveryStatus.ASSIGNING_COURIER,
          courierId: null,
          undispatchedAt: expect.any(Date),
          waitPayOwedAt: expect.any(Date),
        }),
        tx
      )

      expect(deliveryEventRepository.create).toHaveBeenCalledTimes(1)
      const [row, eventTx] = deliveryEventRepository.create.mock.calls[0]!
      expect(eventTx).toBe(tx)
      expect(row).toEqual({
        id: expect.stringMatching(/^c[a-z0-9]{24}$/),
        deliveryId,
        type: EnumDeliveryEventType.REMOVAL_APPROVED,
        actor: EnumEventActor.ADMIN,
        eventSource: EnumDeliveryEventSource.OPENCOURIER,
        courierId,
        occurredAt: expect.any(Date),
        message: 'Removal approved: Flat tyre',
        messageCode: 'REMOVAL_APPROVED',
        messageParams: { label: 'Flat tyre', labelEl: 'Σκασμένο λάστιχο' },
        oldStatus: EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION,
        newStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
        transitionSuccessful: true,
      })

      const commitIdx = order.indexOf('tx:1:commit')
      const afterIdx = order.indexOf(`afterEventSaved:closeOpenForDelivery:${deliveryId}`)
      const settleIdx = order.indexOf(`settleWaitPay:${deliveryId}`)
      expect(commitIdx).toBeLessThan(afterIdx)
      expect(afterIdx).toBeLessThan(settleIdx)
      expect(settleSpy).toHaveBeenCalledWith(deliveryId)
    })

    test('AC-4: event insert throws inside mocked tx (rollback verified live): rejects, runs no settleWaitPay or afterEventSaved, takes back skip entry', async () => {
      const insertErr = new Error('REMOVAL_APPROVED insert failed')
      deliveryEventRepository.create.mockRejectedValueOnce(insertErr)
      const settleSpy = jest.spyOn(eventService, 'settleWaitPay')

      await expect(eventService.removeRiderBeforePickup(arrivedDelivery(), courierId, 'Flat tyre')).rejects.toBe(
        insertErr
      )

      expect(removalRequestRepository.closeOpenForDelivery).not.toHaveBeenCalled()
      expect(settleSpy).not.toHaveBeenCalled()
      expect(skipSet.get(CacheHelpers.getDeliveryRejectedCouriersKey(deliveryId))?.size ?? 0).toBe(0)
    })

    test('AC-8: lost race writes no event row and returns null', async () => {
      deliveryRepository.updateIfMatches.mockResolvedValueOnce(false)

      const event = await eventService.removeRiderBeforePickup(arrivedDelivery(), courierId, 'Flat tyre')

      expect(event).toBeNull()
      expect(deliveryEventRepository.create).not.toHaveBeenCalled()
    })
  })

  describe('Act 8: dispatch stop return (DeliveryEventService.returnToWaitingForDispatchStop)', () => {
    const arrivedDelivery = () =>
      makeDelivery(deliveryId, {
        status: EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION,
        courierId,
        matchedCourierId: null,
        arrivedAtPickupAt: arrivedAt,
        promisedReadyAt,
      })

    test('happy path with wait pay owed: waitPayOwedAt write and RETURNED_TO_WAITING row share the same tx, then afterEventSaved -> settleWaitPay -> notices', async () => {
      deliveryRepository.findById.mockResolvedValueOnce(arrivedDelivery())
      const settleSpy = jest.spyOn(eventService, 'settleWaitPay').mockImplementation(async (id) => {
        order.push(`settleWaitPay:${id}`)
      })

      const res = await eventService.returnToWaitingForDispatchStop(
        deliveryId,
        courierId,
        EnumEventActor.ADMIN,
        eventText('DISPATCH_STOP_RETURNED', { reason: EnumDispatchStopReason.HEAT })
      )

      expect(res).toEqual({ returned: true, payoutFailed: true, totalCompensation: 500, currencyCode: 'EUR' })
      expect(createdTxs).toHaveLength(1)
      const tx = createdTxs[0]!

      expect(deliveryRepository.updateIfMatches).toHaveBeenCalledWith(
        deliveryId,
        { status: EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION, courierId },
        expect.objectContaining({
          status: EnumDeliveryStatus.ASSIGNING_COURIER,
          courierId: null,
          waitPayOwedAt: expect.any(Date),
        }),
        tx
      )

      expect(deliveryEventRepository.create).toHaveBeenCalledTimes(1)
      const [row, eventTx] = deliveryEventRepository.create.mock.calls[0]!
      expect(eventTx).toBe(tx)
      expect(row).toEqual({
        id: expect.stringMatching(/^c[a-z0-9]{24}$/),
        deliveryId,
        type: EnumDeliveryEventType.RETURNED_TO_WAITING,
        actor: EnumEventActor.ADMIN,
        eventSource: EnumDeliveryEventSource.OPENCOURIER,
        courierId,
        occurredAt: expect.any(Date),
        message: 'Dispatch stopped (heat)',
        messageCode: 'DISPATCH_STOP_RETURNED',
        messageParams: { reason: EnumDispatchStopReason.HEAT },
        oldStatus: EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION,
        newStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
        transitionSuccessful: true,
      })

      const commitIdx = order.indexOf('tx:1:commit')
      const afterIdx = order.indexOf(`afterEventSaved:closeOpenForDelivery:${deliveryId}`)
      const settleIdx = order.indexOf(`settleWaitPay:${deliveryId}`)
      const partnerIdx = order.indexOf(`notifyPartner:${deliveryId}:RETURNED_TO_WAITING`)
      const riderIdx = order.indexOf('dispatchDeliveryStatusUpdated')
      expect(commitIdx).toBeLessThan(afterIdx)
      expect(afterIdx).toBeLessThan(settleIdx)
      expect(settleIdx).toBeLessThan(partnerIdx)
      expect(partnerIdx).toBeLessThan(riderIdx)
      expect(settleSpy).toHaveBeenCalledWith(deliveryId)
    })

    test('AC-4: event insert throws inside mocked tx (rollback verified live): rejects and runs no settleWaitPay or notices', async () => {
      deliveryRepository.findById.mockResolvedValueOnce(arrivedDelivery())
      const insertErr = new Error('RETURNED_TO_WAITING insert failed')
      deliveryEventRepository.create.mockRejectedValueOnce(insertErr)
      const settleSpy = jest.spyOn(eventService, 'settleWaitPay')

      await expect(
        eventService.returnToWaitingForDispatchStop(
          deliveryId,
          courierId,
          EnumEventActor.ADMIN,
          eventText('DISPATCH_STOP_RETURNED', { reason: EnumDispatchStopReason.HEAT })
        )
      ).rejects.toBe(insertErr)

      expect(removalRequestRepository.closeOpenForDelivery).not.toHaveBeenCalled()
      expect(settleSpy).not.toHaveBeenCalled()
      expect(partnerWebhookService.sendDeliveryUpdatePartnerWebhook).not.toHaveBeenCalled()
      expect(websocketDispatcher.dispatchDeliveryStatusUpdated).not.toHaveBeenCalled()
    })

    test('AC-8: lost race writes no event row and returns { returned: false }', async () => {
      deliveryRepository.findById.mockResolvedValueOnce(arrivedDelivery())
      deliveryRepository.updateIfMatches.mockResolvedValueOnce(false)

      const res = await eventService.returnToWaitingForDispatchStop(
        deliveryId,
        courierId,
        EnumEventActor.ADMIN,
        eventText('DISPATCH_STOP_RETURNED', { reason: EnumDispatchStopReason.HEAT })
      )

      expect(res).toEqual({ returned: false })
      expect(deliveryEventRepository.create).not.toHaveBeenCalled()
    })
  })

  // =========================================================================
  // AC-9: Row 196's updated error line in both helpers
  // =========================================================================
  describe('AC-9: Row 196 error line when rider is off the delivery after a thrown write', () => {
    const expectedNewPhrase =
      'may have landed (its record is then on the trail and the sweeps finish its matching and any wait pay)'

    test('DeliveryDomainService.undoOwnSkipListEntryAfterThrownWrite logs the new line and never says "with no event"', async () => {
      const errorSpy = jest.spyOn((domainService as any).logger, 'error').mockImplementation(() => {})
      deliveryRepository.updateIfMatches.mockRejectedValueOnce(new Error('Lost reply on decline'))
      deliveryRepository.isRiderOnDelivery.mockResolvedValueOnce(false)

      await expect(domainService.rejectDelivery(deliveryId, courierId)).rejects.toThrow('Lost reply on decline')

      const logged = errorSpy.mock.calls.map((c) => String(c[0]))
      expect(logged.some((line) => line.includes(expectedNewPhrase))).toBe(true)
      expect(logged.some((line) => line.includes('with no event'))).toBe(false)
    })

    test('DeliveryEventService.undoSkipListEntryAfterThrownWrite logs the new line and never says "with no event"', async () => {
      const errorSpy = jest.spyOn((eventService as any).logger, 'error').mockImplementation(() => {})
      deliveryRepository.updateIfMatches.mockRejectedValueOnce(new Error('Lost reply on hand back'))
      deliveryRepository.isRiderOnDelivery.mockResolvedValueOnce(false)

      await expect(eventService.handBack(deliveryId, courierId, EnumDeliveryStatus.ACCEPTED)).rejects.toThrow(
        'Lost reply on hand back'
      )

      const logged = errorSpy.mock.calls.map((c) => String(c[0]))
      expect(logged.some((line) => line.includes(expectedNewPhrase))).toBe(true)
      expect(logged.some((line) => line.includes('with no event'))).toBe(false)
    })
  })

  // =========================================================================
  // AC-10: completeTakenAccepts moved onto writeWithEvent in spec 0064 (AC-1);
  //        processDeliveryEvent still treats REJECTED & OFFER_EXPIRED as matching triggers.
  // =========================================================================
  describe('AC-10: processDeliveryEvent unchanged for remaining callers', () => {
    test('completeTakenAccepts give-back now goes through writeWithEvent (spec 0064 AC-1)', async () => {
      const taken = makeDelivery(deliveryId, {
        status: EnumDeliveryStatus.ASSIGNING_COURIER,
        courierId,
        offerGroupId,
      })
      deliveryRepository.findTakenNotAccepted.mockResolvedValueOnce([taken])
      dispatchStopRepository.findOn.mockResolvedValueOnce({ id: 'stop-1' })
      deliveryRepository.updateIfMatches.mockResolvedValueOnce(true)
      const processSpy = jest.spyOn(eventService, 'processDeliveryEvent').mockResolvedValueOnce(undefined)
      jest.spyOn(eventService as any, 'ensureBackstopIfStillWaiting').mockResolvedValueOnce(undefined)

      await eventService.completeTakenAccepts(new Date('2026-12-03T12:00:00.000Z'))

      expect(processSpy).not.toHaveBeenCalled()
      expect(deliveryRepository.inTransaction).toHaveBeenCalledTimes(1)
      expect(deliveryRepository.updateIfMatches).toHaveBeenCalledWith(
        deliveryId,
        { status: EnumDeliveryStatus.ASSIGNING_COURIER, courierId },
        {
          courierId: null,
          matchedCourierId: null,
          offeredAt: null,
          offerExpiresAt: null,
          offerGroupId: null,
          stopSequence: Prisma.DbNull,
        },
        createdTxs[0]
      )
      expect(deliveryEventRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          deliveryId,
          type: EnumDeliveryEventType.OFFER_EXPIRED,
          actor: EnumEventActor.SYSTEM,
          courierId,
          messageCode: 'ACCEPT_GIVEN_BACK',
          oldStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
          newStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
          transitionSuccessful: true,
        }),
        createdTxs[0]
      )
    })

    test.each([EnumDeliveryEventType.REJECTED, EnumDeliveryEventType.OFFER_EXPIRED])(
      'processDeliveryEvent still triggers offerOrWait for %s (remains in MATCHING_TRIGGERS)',
      async (type) => {
        const waiting = makeDelivery(deliveryId, {
          status: EnumDeliveryStatus.ASSIGNING_COURIER,
          matchedCourierId: null,
          courierId: null,
        })
        deliveryRepository.findByIdOrThrow.mockResolvedValue(waiting)
        const offerOrWaitSpy = jest.spyOn(eventService, 'offerOrWait').mockResolvedValueOnce(undefined)

        await eventService.processDeliveryEvent({
          deliveryId,
          type,
          actor: type === EnumDeliveryEventType.REJECTED ? EnumEventActor.COURIER : EnumEventActor.SYSTEM,
          source: EnumDeliveryEventSource.OPENCOURIER,
          courierId,
        } as any)

        expect(deliveryEventRepository.create).toHaveBeenCalledWith(
          expect.objectContaining({
            deliveryId,
            type,
            transitionSuccessful: true,
            oldStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
            newStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
          })
        )
        expect(offerOrWaitSpy).toHaveBeenCalledWith(deliveryId)
      }
    )
  })
})

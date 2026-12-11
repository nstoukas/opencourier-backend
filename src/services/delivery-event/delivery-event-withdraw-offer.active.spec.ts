import { ConflictException, Logger } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { EventEmitter2 } from '@nestjs/event-emitter'
import {
  EnumCourierStatus,
  EnumDeliveryEventSource,
  EnumDeliveryEventType,
  EnumDeliveryStatus,
  EnumEventActor,
  Prisma,
} from '@prisma/types'
import { DeliveryEventService } from './delivery-event.service'
import { DeliveryDomainService } from 'src/domains/delivery/delivery.domain.service'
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
import { CacheHelpers } from '../cache/cache.helpers'
import { OfferPushService } from '../pushNotification/offer-push.service'
import { CourierCompensationRepository } from 'src/persistence/repositories/courier-compensation.repository'
import {
  ApiException,
  DeliveryNotFoundException,
  ErrorCode,
  OFFER_NOT_OPEN_SENTENCE,
  OfferHasEndedException,
} from 'src/errors'
import { STACK_CHANGED_SENTENCE } from 'src/domains/delivery/stack'
import { DeliveryEntity } from 'src/domains/delivery/entities/delivery.entity'

// Spec 0058 (row 186, decisions 186.1 & 186.2): An admin withdraws an open offer.
// Covers AC-1 through AC-8, DeliveryDomainService.withdrawOffer, processDeliveryEvent ignoring OFFER_WITHDRAWN,
// and submitDeliveryEvent falling to default for OFFER_WITHDRAWN.
describe('Admin withdraw offer (Spec 0058, AC-1 to AC-8)', () => {
  const nowMs = Date.parse('2026-12-01T18:30:00.000Z')
  const offeredAt = new Date('2026-12-01T18:25:00.000Z')
  const offerExpiresAt = new Date('2026-12-01T18:26:00.000Z')
  const deliveryId = 'del-withdraw-1'
  const partnerDeliveryId = 'del-withdraw-2'
  const heldDeliveryId = 'del-held-job-1'
  const courierA = 'courier-dead-phone'
  const courierB = 'courier-next-free'
  const admin = { id: 'admin-1', email: 'nikos@coop.gr', username: 'nikos-ops' }

  // Small in-memory Delivery row used by our stateful repository fake so conditional writes behave like Prisma.
  interface StoredDelivery {
    id: string
    partnerId: string | null
    status: EnumDeliveryStatus
    matchedCourierId: string | null
    courierId: string | null
    offeredAt: Date | null
    offerExpiresAt: Date | null
    offerGroupId: string | null
    stopSequence: unknown
    boxUnits: number
    totalCompensation: number
    currencyCode: string
    createdAt: Date
  }

  let deliveries: Map<string, StoredDelivery>
  let savedEvents: Array<Record<string, unknown>>
  let skipSet: Map<string, Set<string>>
  let errorLogs: string[]

  let deliveryRepository: any
  const fakeTx = {} as any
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

  let eventService: DeliveryEventService
  let domainService: DeliveryDomainService

  const makeDelivery = (id: string, overrides: Partial<StoredDelivery> = {}): StoredDelivery => ({
    id,
    partnerId: 'partner-volos-1',
    status: EnumDeliveryStatus.ASSIGNING_COURIER,
    matchedCourierId: courierA,
    courierId: null,
    offeredAt,
    offerExpiresAt,
    offerGroupId: null,
    stopSequence: null,
    boxUnits: 30,
    totalCompensation: 450,
    currencyCode: 'EUR',
    createdAt: new Date('2026-12-01T18:20:00.000Z'),
    ...overrides,
  })

  // Mirrors Prisma's `where` matching on the fields relevant to offers and accepts (`null` means SQL IS NULL).
  const matchesWhere = (row: StoredDelivery, where: Record<string, unknown>): boolean => {
    for (const [key, expected] of Object.entries(where)) {
      if (expected === undefined) continue
      const actual = (row as unknown as Record<string, unknown>)[key]
      if (expected instanceof Date) {
        if (!(actual instanceof Date) || actual.getTime() !== expected.getTime()) return false
      } else if (expected === null) {
        if (actual !== null) return false
      } else if (typeof expected === 'object' && expected !== null && 'lte' in expected) {
        const limit = (expected as { lte: Date }).lte
        if (!(actual instanceof Date) || actual.getTime() > limit.getTime()) return false
      } else if (actual !== expected) {
        return false
      }
    }
    return true
  }

  beforeEach(() => {
    jest.spyOn(Date, 'now').mockReturnValue(nowMs)
    errorLogs = []
    for (const method of ['log', 'warn', 'error', 'debug'] as const) {
      jest.spyOn(Logger.prototype, method).mockImplementation((...args: unknown[]) => {
        if (method === 'error') {
          errorLogs.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '))
        }
      })
    }

    deliveries = new Map([[deliveryId, makeDelivery(deliveryId)]])
    savedEvents = []
    skipSet = new Map()

    deliveryRepository = {
      findById: jest.fn(async (id: string) => {
        const row = deliveries.get(id)
        return row ? new DeliveryEntity(row as any) : null
      }),
      findByIdOrThrow: jest.fn(async (id: string) => {
        const row = deliveries.get(id)
        if (!row) throw new DeliveryNotFoundException('Delivery not found')
        return new DeliveryEntity(row as any)
      }),
      update: jest.fn(async (id: string, data: Record<string, unknown>) => {
        const row = deliveries.get(id)!
        const updated = { ...row, ...data }
        deliveries.set(id, updated)
        return new DeliveryEntity(updated as any)
      }),
      updateIfMatches: jest.fn(async (id: string, where: Record<string, unknown>, data: Record<string, unknown>) => {
        const row = deliveries.get(id)
        if (!row || !matchesWhere(row, where)) return false
        const next: StoredDelivery = {
          ...row,
          ...(data as Partial<StoredDelivery>),
          stopSequence: data.stopSequence === Prisma.DbNull ? null : (data.stopSequence ?? row.stopSequence),
        }
        deliveries.set(id, next)
        return true
      }),
      inTransaction: jest.fn(async (work: (tx: unknown) => Promise<unknown>) => {
        const snapshot = new Map(deliveries)
        try {
          return await work(fakeTx)
        } catch (error) {
          deliveries = snapshot
          throw error
        }
      }),
      isRiderOnDelivery: jest.fn(async (id: string, cId: string) => {
        const row = deliveries.get(id)
        return Boolean(row && (row.matchedCourierId === cId || row.courierId === cId))
      }),
      claimOfferWithinBox: jest.fn(
        async (id: string, _courierId: string, where: Record<string, unknown>, data: Record<string, unknown>) => {
          const row = deliveries.get(id)
          if (!row || !matchesWhere(row, where)) return 'NOT_WAITING'
          deliveries.set(id, { ...row, ...(data as Partial<StoredDelivery>) })
          return 'CLAIMED'
        }
      ),
      findOpenGroupMembers: jest.fn(async (groupId: string, cId: string, at: Date | null) => {
        const matches: DeliveryEntity[] = []
        for (const row of deliveries.values()) {
          const sameAt = at === null ? row.offeredAt === null : row.offeredAt?.getTime() === at.getTime()
          if (
            row.status === EnumDeliveryStatus.ASSIGNING_COURIER &&
            row.offerGroupId === groupId &&
            row.matchedCourierId === cId &&
            row.courierId === null &&
            sameAt
          ) {
            matches.push(new DeliveryEntity(row as any))
          }
        }
        return matches
      }),
      releaseOpenGroupPartners: jest.fn(async (groupId: string, exceptId: string) => {
        let count = 0
        for (const [id, row] of deliveries.entries()) {
          if (
            id !== exceptId &&
            row.status === EnumDeliveryStatus.ASSIGNING_COURIER &&
            row.offerGroupId === groupId &&
            row.courierId === null
          ) {
            deliveries.set(id, { ...row, offerGroupId: null, stopSequence: null })
            count++
          }
        }
        return count
      }),
      takeOfferGroup: jest.fn(async (groupId: string, cId: string, at: Date | null) => {
        const members = [...deliveries.values()].filter((row) => {
          const sameAt = at === null ? row.offeredAt === null : row.offeredAt?.getTime() === at.getTime()
          return (
            row.status === EnumDeliveryStatus.ASSIGNING_COURIER &&
            row.offerGroupId === groupId &&
            row.matchedCourierId === cId &&
            row.courierId === null &&
            sameAt
          )
        })
        // Stack take requires BOTH orders still in the group (spec 0048 AC-5).
        if (members.length !== 2) return false
        for (const row of members) {
          deliveries.set(row.id, { ...row, courierId: cId, offerExpiresAt: null })
        }
        return true
      }),
      findTakenGroupMembers: jest.fn().mockResolvedValue([]),
      findIdsWaitingForCourierOldestFirst: jest.fn().mockResolvedValue([]),
      findOpenOffersForCourier: jest.fn().mockResolvedValue([]),
      findLatestNoCourierAvailableAt: jest.fn().mockResolvedValue(new Map()),
      holdsSiblingLeg: jest.fn().mockResolvedValue(false),
    }

    deliveryEventRepository = {
      create: jest.fn(async (data: Record<string, unknown>) => {
        const row = { id: `evt-${savedEvents.length + 1}`, ...data }
        savedEvents.push(row)
        return row
      }),
      // Spec 0063: default false ("not committed") so rolled-back transaction tests rethrow cleanly.
      existsById: jest.fn().mockResolvedValue(false),
      findLatestOfTypes: jest.fn().mockResolvedValue(null),
      findManyByDeliveryId: jest.fn(async () => [...savedEvents]),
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
      changeStatus: jest.fn(),
      updateById: jest.fn(),
    }

    cacheService = {
      getOrDefault: jest.fn().mockResolvedValue([]),
      save: jest.fn().mockResolvedValue(undefined),
      delete: jest.fn().mockResolvedValue(undefined),
      addWithOwnExpiry: jest.fn(async (key: string, member: string) => {
        const set = skipSet.get(key) ?? new Set<string>()
        set.add(member)
        skipSet.set(key, set)
      }),
      removeMember: jest.fn(async (key: string, member: string) => {
        skipSet.get(key)?.delete(member)
      }),
      membersStillCounting: jest.fn(async (key: string) => [...(skipSet.get(key) ?? [])]),
    }

    websocketDispatcher = {
      sendOfferToCourier: jest.fn().mockResolvedValue(undefined),
      sendOfferEnded: jest.fn().mockResolvedValue(undefined),
      dispatchDeliveryStatusUpdated: jest.fn().mockResolvedValue(undefined),
    }

    offerPushService = {
      newOffer: jest.fn(),
      offerEnded: jest.fn(),
    }

    partnerWebhookService = {
      sendDeliveryUpdatePartnerWebhook: jest.fn().mockResolvedValue(undefined),
    }

    deliveryMatchingService = {
      findCourierForDelivery: jest.fn().mockResolvedValue(undefined),
    }

    deliveryCalculationService = {
      calculateDeliveryAmountsForMatchedCourier: jest.fn().mockResolvedValue({
        totalCost: 600,
        totalCompensation: 450,
        fee: 150,
        feePercentage: 25,
      }),
    }

    bullMQService = {
      addJob: jest.fn().mockResolvedValue(undefined),
      removeDelayedJobsWithIdPrefix: jest.fn().mockResolvedValue([]),
    }

    configDomainService = {
      instanceConfig: {
        getOfferExpiryEnabled: jest.fn().mockResolvedValue(true),
        getOfferTimingEnabled: jest.fn().mockResolvedValue(false),
        getOfferExpirySeconds: jest.fn().mockResolvedValue(60),
        getNoCourierRetrySeconds: jest.fn().mockResolvedValue(30),
        getOfferSkipMinutes: jest.fn().mockResolvedValue(20),
        getStackPairBlockMinutes: jest.fn().mockResolvedValue(20),
        getHandBackSeconds: jest.fn().mockResolvedValue(60),
        getAddOnOffersEnabled: jest.fn().mockResolvedValue(false),
        getStackingEnabled: jest.fn().mockResolvedValue(false),
      },
    }

    dispatchStopRepository = {
      findOn: jest.fn().mockResolvedValue(null),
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
      deliveryCalculationService as DeliveryCalculationService,
      bullMQService as BullMQService,
      configDomainService as ConfigDomainService,
      cacheService as CacheService,
      offerPushService as OfferPushService,
      dispatchStopRepository,
      { getRoute: jest.fn() } as any,
      {} as any,
      {} as any,
      { closeOpenForDelivery: jest.fn().mockResolvedValue(undefined) } as any
    )

    domainService = new DeliveryDomainService(
      deliveryRepository as DeliveryRepository,
      { emit: jest.fn() } as unknown as EventEmitter2,
      cacheService as CacheService,
      eventService,
      courierRepository as CourierRepository,
      { create: jest.fn() } as unknown as CourierCompensationRepository,
      configDomainService as ConfigDomainService,
      { findById: jest.fn().mockResolvedValue(null) } as any
    )
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  // =========================================================================
  // AC-1: Withdraw any open offer (matcher, hand offer, add on), clear offer
  // fields via conditional write, save OFFER_WITHDRAWN directly (not via
  // processDeliveryEvent), with courierId and message with/without reason.
  // =========================================================================
  describe('AC-1: withdrawing matcher, hand, and add-on offers', () => {
    test('withdraws a matcher offer with a reason: clears offer fields conditionally, keeps ASSIGNING_COURIER, saves one successful OFFER_WITHDRAWN via saveDeliveryEvent (never processDeliveryEvent)', async () => {
      const processSpy = jest.spyOn(eventService, 'processDeliveryEvent')

      await eventService.withdrawOfferAsAdmin({
        deliveryId,
        courierId: courierA,
        offeredAt,
        admin: 'nikos@coop.gr',
        note: 'Phone died',
      })

      // Conditional write checked the exact offer and cleared every offer field without changing status, in the tx
      expect(deliveryRepository.updateIfMatches).toHaveBeenCalledTimes(1)
      expect(deliveryRepository.updateIfMatches).toHaveBeenCalledWith(
        deliveryId,
        {
          status: EnumDeliveryStatus.ASSIGNING_COURIER,
          matchedCourierId: courierA,
          offeredAt,
          courierId: null,
        },
        {
          matchedCourierId: null,
          offeredAt: null,
          offerExpiresAt: null,
          offerGroupId: null,
          stopSequence: Prisma.DbNull,
        },
        fakeTx
      )

      const after = deliveries.get(deliveryId)!
      expect(after.status).toBe(EnumDeliveryStatus.ASSIGNING_COURIER)
      expect(after.matchedCourierId).toBeNull()
      expect(after.offeredAt).toBeNull()
      expect(after.offerExpiresAt).toBeNull()
      expect(after.offerGroupId).toBeNull()
      expect(after.stopSequence).toBeNull()

      // Never went through processDeliveryEvent or stack partner release (this is a single offer)
      expect(processSpy).not.toHaveBeenCalled()
      expect(deliveryRepository.releaseOpenGroupPartners).not.toHaveBeenCalled()

      // Exactly one successful OFFER_WITHDRAWN row with actor ADMIN, courierId = rider, and reason as `note`
      const withdrawnRows = savedEvents.filter((e) => e.type === EnumDeliveryEventType.OFFER_WITHDRAWN)
      expect(withdrawnRows).toHaveLength(1)
      expect(withdrawnRows[0]).toMatchObject({
        deliveryId,
        type: EnumDeliveryEventType.OFFER_WITHDRAWN,
        actor: EnumEventActor.ADMIN,
        eventSource: EnumDeliveryEventSource.OPENCOURIER,
        courierId: courierA,
        oldStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
        newStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
        transitionSuccessful: true,
        messageCode: 'OFFER_WITHDRAWN_BY_ADMIN_WITH_REASON',
        messageParams: { admin: 'nikos@coop.gr', courierId: courierA, note: 'Phone died' },
        message: `Admin nikos@coop.gr withdrew the offer to courier ${courierA}: Phone died`,
      })
    })

    test('withdraws a hand offer (offerExpiresAt: null) with no reason and uses OFFER_WITHDRAWN_BY_ADMIN', async () => {
      deliveries.set(deliveryId, makeDelivery(deliveryId, { offerExpiresAt: null }))
      const processSpy = jest.spyOn(eventService, 'processDeliveryEvent')

      await eventService.withdrawOfferAsAdmin({
        deliveryId,
        courierId: courierA,
        offeredAt,
        admin: 'nikos@coop.gr',
        note: null,
      })

      expect(deliveries.get(deliveryId)!.matchedCourierId).toBeNull()
      expect(deliveries.get(deliveryId)!.status).toBe(EnumDeliveryStatus.ASSIGNING_COURIER)
      expect(processSpy).not.toHaveBeenCalled()

      const withdrawnRows = savedEvents.filter((e) => e.type === EnumDeliveryEventType.OFFER_WITHDRAWN)
      expect(withdrawnRows).toHaveLength(1)
      expect(withdrawnRows[0]).toMatchObject({
        deliveryId,
        type: EnumDeliveryEventType.OFFER_WITHDRAWN,
        actor: EnumEventActor.ADMIN,
        courierId: courierA,
        oldStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
        newStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
        transitionSuccessful: true,
        messageCode: 'OFFER_WITHDRAWN_BY_ADMIN',
        messageParams: { admin: 'nikos@coop.gr', courierId: courierA },
        message: `Admin nikos@coop.gr withdrew the offer to courier ${courierA}`,
      })
    })

    test('withdraws an add-on offer: clears only the add-on delivery and leaves the rider held job untouched', async () => {
      // Rider already holds heldDeliveryId (ACCEPTED); deliveryId is offered to them as an add-on with stopSequence.
      const heldJob = makeDelivery(heldDeliveryId, {
        status: EnumDeliveryStatus.ACCEPTED,
        matchedCourierId: courierA,
        courierId: courierA,
        offerExpiresAt: null,
      })
      const addOnOffer = makeDelivery(deliveryId, {
        offerGroupId: null,
        stopSequence: [
          { kind: 'PICKUP', deliveryId: heldDeliveryId },
          { kind: 'PICKUP', deliveryId },
        ],
      })
      deliveries.set(heldDeliveryId, heldJob)
      deliveries.set(deliveryId, addOnOffer)

      await eventService.withdrawOfferAsAdmin({
        deliveryId,
        courierId: courierA,
        offeredAt,
        admin: 'nikos@coop.gr',
        note: 'Too far',
      })

      // Add-on cleared
      expect(deliveries.get(deliveryId)!.matchedCourierId).toBeNull()
      expect(deliveries.get(deliveryId)!.stopSequence).toBeNull()
      // Rider's held job untouched
      expect(deliveries.get(heldDeliveryId)).toEqual(heldJob)
      expect(deliveryRepository.updateIfMatches).toHaveBeenCalledTimes(1)
      expect(deliveryRepository.updateIfMatches.mock.calls[0][0]).toBe(deliveryId)
    })

    test('if a matcher offers the order to another rider between the clear and the save, OFFER_WITHDRAWN is still saved as a success and nothing is offered twice', async () => {
      const processSpy = jest.spyOn(eventService, 'processDeliveryEvent')
      const anotherOfferedAt = new Date('2026-12-01T18:30:01.000Z')

      // Simulate another matcher claiming the delivery right after the clear (while notifying the old rider).
      websocketDispatcher.sendOfferEnded.mockImplementationOnce(async () => {
        const current = deliveries.get(deliveryId)!
        deliveries.set(deliveryId, {
          ...current,
          matchedCourierId: courierB,
          offeredAt: anotherOfferedAt,
          offerExpiresAt: new Date('2026-12-01T18:31:01.000Z'),
        })
      })
      // If matching runs afterward, a free rider is available — claimOfferWithinBox must see it is already offered.
      deliveryMatchingService.findCourierForDelivery.mockResolvedValueOnce({
        courier: { id: 'courier-third', userId: 'user-courier-third' },
        delivery: deliveries.get(deliveryId),
        pickupLocation: {},
        travelSeconds: null,
      })

      await eventService.withdrawOfferAsAdmin({
        deliveryId,
        courierId: courierA,
        offeredAt,
        admin: 'nikos@coop.gr',
        note: null,
      })

      // OFFER_WITHDRAWN was still saved as a successful row (never a failed row)
      expect(processSpy).not.toHaveBeenCalled()
      const withdrawnRows = savedEvents.filter((e) => e.type === EnumDeliveryEventType.OFFER_WITHDRAWN)
      expect(withdrawnRows).toHaveLength(1)
      expect(withdrawnRows[0]).toMatchObject({
        transitionSuccessful: true,
        courierId: courierA,
        oldStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
        newStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
      })

      // The order stays offered to courierB (never overwritten by a second offer)
      expect(deliveries.get(deliveryId)!.matchedCourierId).toBe(courierB)
      expect(websocketDispatcher.sendOfferToCourier).not.toHaveBeenCalled()
    })

    test('a single offer (no offerGroupId) never calls releaseOpenGroupPartners', async () => {
      deliveries.set(deliveryId, makeDelivery(deliveryId, { offerGroupId: null }))

      await eventService.withdrawOfferAsAdmin({
        deliveryId,
        courierId: courierA,
        offeredAt,
        admin: 'nikos@coop.gr',
        note: null,
      })

      expect(deliveryRepository.releaseOpenGroupPartners).not.toHaveBeenCalled()
    })
  })

  // =========================================================================
  // AC-2: Rider put on this delivery's skip list for offerSkipMinutes; no
  // REJECTED event; no stack pair block; skip list failure logged & ignored.
  // =========================================================================
  describe('AC-2: skip list entry, no REJECTED, no pair block, failure tolerance', () => {
    test('puts the rider on this delivery skip list using current offerSkipMinutes, writes no REJECTED and no pair block', async () => {
      // Non-default 15 minutes proves it reads offerSkipMinutes (15 * 60 = 900 s -> 900_000 ms)
      configDomainService.instanceConfig.getOfferSkipMinutes.mockResolvedValueOnce(15)

      await eventService.withdrawOfferAsAdmin({
        deliveryId,
        courierId: courierA,
        offeredAt,
        admin: 'nikos@coop.gr',
        note: null,
      })

      const expectedKey = CacheHelpers.getDeliveryRejectedCouriersKey(deliveryId)
      expect(cacheService.addWithOwnExpiry).toHaveBeenCalledTimes(1)
      expect(cacheService.addWithOwnExpiry).toHaveBeenCalledWith(
        expectedKey,
        expect.stringMatching(new RegExp(`^${courierA}\\|`)),
        nowMs,
        nowMs + 15 * 60 * 1000
      )

      // No REJECTED event and no stack pair block saved
      expect(savedEvents.some((e) => e.type === EnumDeliveryEventType.REJECTED)).toBe(false)
      expect(cacheService.save).not.toHaveBeenCalled()
      // Nothing about the rider's status changed
      expect(courierRepository.changeStatus).not.toHaveBeenCalled()
      expect(courierRepository.updateById).not.toHaveBeenCalled()
    })

    test('if the skip list write fails, logs the error and the withdraw still lands', async () => {
      cacheService.addWithOwnExpiry.mockRejectedValueOnce(new Error('Redis down'))

      await expect(
        eventService.withdrawOfferAsAdmin({
          deliveryId,
          courierId: courierA,
          offeredAt,
          admin: 'nikos@coop.gr',
          note: 'Dead battery',
        })
      ).resolves.toBeUndefined()

      expect(errorLogs.some((line) => line.includes(courierA) && line.includes(deliveryId))).toBe(true)
      expect(deliveries.get(deliveryId)!.matchedCourierId).toBeNull()
      expect(savedEvents.filter((e) => e.type === EnumDeliveryEventType.OFFER_WITHDRAWN)).toHaveLength(1)
      expect(websocketDispatcher.sendOfferEnded).toHaveBeenCalledTimes(1)
      expect(deliveryMatchingService.findCourierForDelivery).toHaveBeenCalledWith(deliveryId)
    })
  })

  // =========================================================================
  // AC-3: offerOrWait runs right after saveDeliveryEvent, then backstop;
  // with dispatch stop on, nothing is offered and backstop is armed.
  // =========================================================================
  describe('AC-3: matching runs after save and backstop retry is armed', () => {
    test('runs offerOrWait right after saving OFFER_WITHDRAWN and offers the next free rider (no backstop armed)', async () => {
      const callOrder: string[] = []
      const origUpdateIfMatches = deliveryRepository.updateIfMatches
      deliveryRepository.updateIfMatches = jest.fn(async (...args: unknown[]) => {
        callOrder.push('clearOffer')
        return origUpdateIfMatches(...args)
      })
      const origCreate = deliveryEventRepository.create
      deliveryEventRepository.create = jest.fn(async (data: Record<string, unknown>, tx?: unknown) => {
        callOrder.push(`saveEvent:${data.type}`)
        return origCreate(data, tx)
      })
      deliveryMatchingService.findCourierForDelivery.mockImplementationOnce(async () => {
        callOrder.push('findCourierForDelivery')
        return {
          courier: { id: courierB, userId: `user-${courierB}` },
          delivery: new DeliveryEntity(deliveries.get(deliveryId) as any),
          pickupLocation: {},
          travelSeconds: null,
        }
      })

      await eventService.withdrawOfferAsAdmin({
        deliveryId,
        courierId: courierA,
        offeredAt,
        admin: 'nikos@coop.gr',
        note: null,
      })

      // Order: clear -> save OFFER_WITHDRAWN -> match next rider -> save OFFERED
      expect(callOrder.slice(0, 3)).toEqual(['clearOffer', 'saveEvent:OFFER_WITHDRAWN', 'findCourierForDelivery'])
      expect(deliveries.get(deliveryId)!.matchedCourierId).toBe(courierB)
      expect(websocketDispatcher.sendOfferToCourier).toHaveBeenCalledTimes(1)
      // Offered to courierB, so no backstop retry is needed
      const backstopCalls = bullMQService.addJob.mock.calls.filter((c: unknown[]) => c[0] === 'no-courier-retry')
      expect(backstopCalls).toHaveLength(0)
    })

    test('when nobody is free after withdraw, records NO_COURIER_AVAILABLE and arms the backstop retry', async () => {
      deliveryMatchingService.findCourierForDelivery.mockResolvedValueOnce(undefined)

      await eventService.withdrawOfferAsAdmin({
        deliveryId,
        courierId: courierA,
        offeredAt,
        admin: 'nikos@coop.gr',
        note: null,
      })

      expect(savedEvents.some((e) => e.type === EnumDeliveryEventType.NO_COURIER_AVAILABLE)).toBe(true)
      const backstopCalls = bullMQService.addJob.mock.calls.filter((c: unknown[]) => c[0] === 'no-courier-retry')
      expect(backstopCalls.length).toBeGreaterThanOrEqual(1)
      expect(backstopCalls[0][1]).toEqual({ deliveryId })
    })

    test('while a dispatch stop is on, withdraws cleanly, offers nobody, and arms the backstop retry', async () => {
      dispatchStopRepository.findOn.mockResolvedValue({
        id: 'stop-1',
        reason: 'HEAT',
        startsAt: new Date('2026-12-01T18:00:00.000Z'),
        endsAt: new Date('2026-12-01T20:00:00.000Z'),
      })

      await eventService.withdrawOfferAsAdmin({
        deliveryId,
        courierId: courierA,
        offeredAt,
        admin: 'nikos@coop.gr',
        note: null,
      })

      // Offer was cleared and OFFER_WITHDRAWN was recorded
      expect(deliveries.get(deliveryId)!.matchedCourierId).toBeNull()
      expect(savedEvents.filter((e) => e.type === EnumDeliveryEventType.OFFER_WITHDRAWN)).toHaveLength(1)
      // Nobody was offered and no NO_COURIER_AVAILABLE was written
      expect(deliveryMatchingService.findCourierForDelivery).not.toHaveBeenCalled()
      expect(savedEvents.some((e) => e.type === EnumDeliveryEventType.NO_COURIER_AVAILABLE)).toBe(false)
      // Backstop retry is armed by ensureBackstopIfStillWaiting
      const backstopCalls = bullMQService.addJob.mock.calls.filter((c: unknown[]) => c[0] === 'no-courier-retry')
      expect(backstopCalls).toHaveLength(1)
      expect(backstopCalls[0][1]).toEqual({ deliveryId })
    })
  })

  // =========================================================================
  // AC-4: Rider's phones receive OFFER_ENDED with reason WITHDRAWN and the
  // ended offer's offeredAt (both socket and push).
  // =========================================================================
  describe('AC-4: rider phones get OFFER_ENDED with reason WITHDRAWN', () => {
    test('sends OFFER_ENDED with reason WITHDRAWN and ISO offeredAt via both socket and push', async () => {
      await eventService.withdrawOfferAsAdmin({
        deliveryId,
        courierId: courierA,
        offeredAt,
        admin: 'nikos@coop.gr',
        note: null,
      })

      const expectedPayload = {
        deliveryId,
        reason: 'WITHDRAWN',
        offeredAt: offeredAt.toISOString(),
      }
      expect(websocketDispatcher.sendOfferEnded).toHaveBeenCalledTimes(1)
      expect(websocketDispatcher.sendOfferEnded).toHaveBeenCalledWith(`user-${courierA}`, expectedPayload)
      expect(offerPushService.offerEnded).toHaveBeenCalledTimes(1)
      expect(offerPushService.offerEnded).toHaveBeenCalledWith(courierA, expectedPayload)
    })

    test('sends OFFER_ENDED with offeredAt: null when withdrawing an untimed offer', async () => {
      deliveries.set(deliveryId, makeDelivery(deliveryId, { offeredAt: null, offerExpiresAt: null }))

      await eventService.withdrawOfferAsAdmin({
        deliveryId,
        courierId: courierA,
        offeredAt: null,
        admin: 'nikos@coop.gr',
        note: null,
      })

      const expectedPayload = {
        deliveryId,
        reason: 'WITHDRAWN',
        offeredAt: null,
      }
      expect(websocketDispatcher.sendOfferEnded).toHaveBeenCalledWith(`user-${courierA}`, expectedPayload)
      expect(offerPushService.offerEnded).toHaveBeenCalledWith(courierA, expectedPayload)
    })

    test('if telling the rider fails, logs the error and still saves OFFER_WITHDRAWN and runs matching', async () => {
      websocketDispatcher.sendOfferEnded.mockRejectedValueOnce(new Error('Socket broken'))

      await expect(
        eventService.withdrawOfferAsAdmin({
          deliveryId,
          courierId: courierA,
          offeredAt,
          admin: 'nikos@coop.gr',
          note: null,
        })
      ).resolves.toBeUndefined()

      expect(errorLogs.some((line) => line.includes(courierA) && line.includes(deliveryId))).toBe(true)
      expect(offerPushService.offerEnded).toHaveBeenCalledTimes(1)
      expect(savedEvents.filter((e) => e.type === EnumDeliveryEventType.OFFER_WITHDRAWN)).toHaveLength(1)
      expect(deliveryMatchingService.findCourierForDelivery).toHaveBeenCalledWith(deliveryId)
    })

    test('if courierRepository.findById throws, logs the error, still saves OFFER_WITHDRAWN, runs matching, arms the backstop, and resolves', async () => {
      courierRepository.findById.mockRejectedValueOnce(new Error('Courier lookup failed'))

      await expect(
        eventService.withdrawOfferAsAdmin({
          deliveryId,
          courierId: courierA,
          offeredAt,
          admin: 'nikos@coop.gr',
          note: null,
        })
      ).resolves.toBeUndefined()

      expect(errorLogs.some((line) => line.includes(courierA) && line.includes(deliveryId))).toBe(true)
      expect(savedEvents.filter((e) => e.type === EnumDeliveryEventType.OFFER_WITHDRAWN)).toHaveLength(1)
      expect(deliveryMatchingService.findCourierForDelivery).toHaveBeenCalledWith(deliveryId)
      const backstopCalls = bullMQService.addJob.mock.calls.filter((c: unknown[]) => c[0] === 'no-courier-retry')
      expect(backstopCalls.length).toBeGreaterThanOrEqual(1)
      expect(backstopCalls[0][1]).toEqual({ deliveryId })
    })

    // Spec 0062 (AC-4): OFFER_WITHDRAWN is saved inside the same transaction as the clear, so a failed event
    // insert rejects the withdraw, runs no follow-up (no rider notice, no offerOrWait, no backstop), and takes
    // back the skip entry when the rider is still on the delivery.
    test('if the OFFER_WITHDRAWN event insert throws, the withdraw rejects, runs no follow-up, and takes back the skip entry (spec 0062 AC-4)', async () => {
      deliveryEventRepository.create.mockRejectedValueOnce(new Error('Event insert failed'))
      const offerOrWaitSpy = jest.spyOn(eventService, 'offerOrWait')

      await expect(
        eventService.withdrawOfferAsAdmin({
          deliveryId,
          courierId: courierA,
          offeredAt,
          admin: 'nikos@coop.gr',
          note: 'Phone died',
        })
      ).rejects.toThrow('Event insert failed')

      expect(offerOrWaitSpy).not.toHaveBeenCalled()
      expect(websocketDispatcher.sendOfferEnded).not.toHaveBeenCalled()
      expect(deliveryMatchingService.findCourierForDelivery).not.toHaveBeenCalled()
      const backstopCalls = bullMQService.addJob.mock.calls.filter((c: unknown[]) => c[0] === 'no-courier-retry')
      expect(backstopCalls).toHaveLength(0)
      const expectedKey = CacheHelpers.getDeliveryRejectedCouriersKey(deliveryId)
      expect(skipSet.get(expectedKey)?.size ?? 0).toBe(0)
    })

    test('if offerOrWait throws, logs the error, still arms the backstop, and resolves', async () => {
      jest.spyOn(eventService, 'offerOrWait').mockRejectedValueOnce(new Error('Matcher crashed'))

      await expect(
        eventService.withdrawOfferAsAdmin({
          deliveryId,
          courierId: courierA,
          offeredAt,
          admin: 'nikos@coop.gr',
          note: null,
        })
      ).resolves.toBeUndefined()

      expect(errorLogs.some((line) => line.includes(deliveryId))).toBe(true)
      expect(savedEvents.filter((e) => e.type === EnumDeliveryEventType.OFFER_WITHDRAWN)).toHaveLength(1)
      const backstopCalls = bullMQService.addJob.mock.calls.filter((c: unknown[]) => c[0] === 'no-courier-retry')
      expect(backstopCalls).toHaveLength(1)
      expect(backstopCalls[0][1]).toEqual({ deliveryId })
    })
  })

  // =========================================================================
  // AC-5: On a stack, only this delivery ends; partner is released to stay
  // offered alone with its own deadline and can be accepted alone.
  // =========================================================================
  describe('AC-5: stack partner stays offered alone', () => {
    const offerGroupId = 'grp-stack-58'

    beforeEach(() => {
      deliveries.set(
        deliveryId,
        makeDelivery(deliveryId, {
          offerGroupId,
          stopSequence: [{ kind: 'PICKUP', deliveryId }],
        })
      )
      deliveries.set(
        partnerDeliveryId,
        makeDelivery(partnerDeliveryId, {
          offerGroupId,
          stopSequence: [{ kind: 'PICKUP', deliveryId: partnerDeliveryId }],
        })
      )
    })

    test('clears ONLY this delivery, calls releaseOpenGroupPartners for the partner, and does NOT end or skip-list the partner', async () => {
      await eventService.withdrawOfferAsAdmin({
        deliveryId,
        courierId: courierA,
        offeredAt,
        admin: 'nikos@coop.gr',
        note: null,
      })

      // Only the withdrawn delivery was cleared (never endOffer on the whole stack)
      expect(deliveryRepository.updateIfMatches).toHaveBeenCalledTimes(1)
      expect(deliveryRepository.updateIfMatches.mock.calls[0][0]).toBe(deliveryId)
      expect(deliveryRepository.findOpenGroupMembers).not.toHaveBeenCalled()

      // Partner was released from the group, and stays offered alone to courierA with its deadline
      expect(deliveryRepository.releaseOpenGroupPartners).toHaveBeenCalledTimes(1)
      expect(deliveryRepository.releaseOpenGroupPartners).toHaveBeenCalledWith(offerGroupId, deliveryId)

      const partner = deliveries.get(partnerDeliveryId)!
      expect(partner.status).toBe(EnumDeliveryStatus.ASSIGNING_COURIER)
      expect(partner.matchedCourierId).toBe(courierA)
      expect(partner.offeredAt).toEqual(offeredAt)
      expect(partner.offerExpiresAt).toEqual(offerExpiresAt)
      expect(partner.offerGroupId).toBeNull()
      expect(partner.stopSequence).toBeNull()

      // Rider is skip-listed ONLY for the withdrawn delivery, never the partner; no pair block
      expect(cacheService.addWithOwnExpiry).toHaveBeenCalledTimes(1)
      expect(cacheService.addWithOwnExpiry.mock.calls[0][0]).toBe(CacheHelpers.getDeliveryRejectedCouriersKey(deliveryId))
      expect(cacheService.save).not.toHaveBeenCalled()

      // OFFER_ENDED and OFFER_WITHDRAWN sent ONLY for deliveryId, never partnerDeliveryId
      expect(websocketDispatcher.sendOfferEnded).toHaveBeenCalledTimes(1)
      expect(websocketDispatcher.sendOfferEnded.mock.calls[0][1].deliveryId).toBe(deliveryId)
      expect(savedEvents.filter((e) => e.deliveryId === partnerDeliveryId)).toHaveLength(0)
      expect(savedEvents.some((e) => e.type === EnumDeliveryEventType.OFFER_EXPIRED)).toBe(false)
    })

    test('after withdrawing one order of a stack, the rider can accept the surviving partner alone', async () => {
      await eventService.withdrawOfferAsAdmin({
        deliveryId,
        courierId: courierA,
        offeredAt,
        admin: 'nikos@coop.gr',
        note: null,
      })

      // Partner now has offerGroupId: null and is still offered to courierA -> single accept succeeds
      await domainService.acceptDelivery(partnerDeliveryId, courierA)

      const acceptedPartner = deliveries.get(partnerDeliveryId)!
      expect(acceptedPartner.status).toBe(EnumDeliveryStatus.ACCEPTED)
      expect(acceptedPartner.courierId).toBe(courierA)
      expect(deliveryRepository.takeOfferGroup).not.toHaveBeenCalled()
    })
  })

  // =========================================================================
  // AC-6: Stale / mismatched offer checks -> 409 OFFER_NOT_OPEN, nothing
  // changes, no event saved, no skip entry left behind. Null offeredAt matches
  // null on both sides only.
  // =========================================================================
  describe('AC-6: stale and mismatch guards (409 OFFER_NOT_OPEN)', () => {
    test('throws 404 DeliveryNotFoundException (ApiException with code DELIVERY_NOT_FOUND) when delivery does not exist', async () => {
      // Must be the project's ApiException 404 (skipped by ErrorLoggingInterceptor), not Nest's NotFoundException.
      const err = await eventService
        .withdrawOfferAsAdmin({
          deliveryId: 'del-missing',
          courierId: courierA,
          offeredAt,
          admin: 'nikos@coop.gr',
          note: null,
        })
        .catch((e) => e)

      expect(err).toBeInstanceOf(DeliveryNotFoundException)
      expect(err).toBeInstanceOf(ApiException)
      expect(err.code).toBe(ErrorCode.DELIVERY_NOT_FOUND)
      expect(err.getStatus()).toBe(404)
      expect(deliveryRepository.updateIfMatches).not.toHaveBeenCalled()
      expect(cacheService.addWithOwnExpiry).not.toHaveBeenCalled()
      expect(savedEvents).toHaveLength(0)
    })

    test('a delivery in ASSIGNING_COURIER with courierId set answers 409 OFFER_NOT_OPEN before touching the skip list or clearing the offer', async () => {
      // An accept has already taken the row (`courierId` set) while status is still ASSIGNING_COURIER.
      deliveries.set(deliveryId, makeDelivery(deliveryId, { courierId: courierA }))

      const call = eventService.withdrawOfferAsAdmin({
        deliveryId,
        courierId: courierA,
        offeredAt,
        admin: 'nikos@coop.gr',
        note: null,
      })

      await expect(call).rejects.toThrow(ConflictException)
      await expect(call).rejects.toThrow(OFFER_NOT_OPEN_SENTENCE)
      expect(cacheService.addWithOwnExpiry).not.toHaveBeenCalled()
      expect(deliveryRepository.updateIfMatches).not.toHaveBeenCalled()
      expect(savedEvents).toHaveLength(0)
    })

    test.each([
      ['wrong offeredAt', makeDelivery(deliveryId), { courierId: courierA, offeredAt: new Date('2026-12-01T18:25:01.000Z') }],
      ['sent null offeredAt vs timed offer', makeDelivery(deliveryId), { courierId: courierA, offeredAt: null }],
      ['sent timed offeredAt vs null offer', makeDelivery(deliveryId, { offeredAt: null }), { courierId: courierA, offeredAt }],
      ['wrong rider', makeDelivery(deliveryId, { matchedCourierId: courierB }), { courierId: courierA, offeredAt }],
      ['no open offer', makeDelivery(deliveryId, { matchedCourierId: null, offeredAt: null }), { courierId: courierA, offeredAt }],
      ['held delivery in ASSIGNING_COURIER (accept in flight)', makeDelivery(deliveryId, { courierId: courierA }), { courierId: courierA, offeredAt }],
      ['accepted delivery', makeDelivery(deliveryId, { status: EnumDeliveryStatus.ACCEPTED, courierId: courierA }), { courierId: courierA, offeredAt }],
      ['created delivery', makeDelivery(deliveryId, { status: EnumDeliveryStatus.CREATED }), { courierId: courierA, offeredAt }],
      ['canceled delivery', makeDelivery(deliveryId, { status: EnumDeliveryStatus.CANCELED }), { courierId: courierA, offeredAt }],
      ['dropped off delivery', makeDelivery(deliveryId, { status: EnumDeliveryStatus.DROPPED_OFF, courierId: courierA }), { courierId: courierA, offeredAt }],
    ])('refuses %s with 409 OFFER_NOT_OPEN and writes nothing', async (_label, stored, req) => {
      deliveries.set(deliveryId, stored)

      const call = eventService.withdrawOfferAsAdmin({
        deliveryId,
        courierId: req.courierId,
        offeredAt: req.offeredAt,
        admin: 'nikos@coop.gr',
        note: null,
      })

      await expect(call).rejects.toThrow(ConflictException)
      await expect(call).rejects.toThrow(OFFER_NOT_OPEN_SENTENCE)
      expect(deliveryRepository.updateIfMatches).not.toHaveBeenCalled()
      expect(cacheService.addWithOwnExpiry).not.toHaveBeenCalled()
      expect(savedEvents).toHaveLength(0)
      expect(websocketDispatcher.sendOfferEnded).not.toHaveBeenCalled()
      expect(deliveryMatchingService.findCourierForDelivery).not.toHaveBeenCalled()
    })

    test('offeredAt null on BOTH sides matches and withdraws cleanly', async () => {
      deliveries.set(deliveryId, makeDelivery(deliveryId, { offeredAt: null, offerExpiresAt: null }))

      await eventService.withdrawOfferAsAdmin({
        deliveryId,
        courierId: courierA,
        offeredAt: null,
        admin: 'nikos@coop.gr',
        note: null,
      })

      expect(deliveryRepository.updateIfMatches).toHaveBeenCalledWith(
        deliveryId,
        {
          status: EnumDeliveryStatus.ASSIGNING_COURIER,
          matchedCourierId: courierA,
          offeredAt: null,
          courierId: null,
        },
        expect.objectContaining({ matchedCourierId: null, offeredAt: null }),
        fakeTx
      )
      expect(savedEvents.filter((e) => e.type === EnumDeliveryEventType.OFFER_WITHDRAWN)).toHaveLength(1)
    })

    test('if the conditional write loses (returns false), answers 409 OFFER_NOT_OPEN, removes the skip entry it added, and writes no event', async () => {
      deliveryRepository.updateIfMatches.mockResolvedValueOnce(false)

      const call = eventService.withdrawOfferAsAdmin({
        deliveryId,
        courierId: courierA,
        offeredAt,
        admin: 'nikos@coop.gr',
        note: null,
      })

      await expect(call).rejects.toThrow(ConflictException)
      await expect(call).rejects.toThrow(OFFER_NOT_OPEN_SENTENCE)

      // Skip list entry added before the write is rolled back using its exact claim
      const expectedKey = CacheHelpers.getDeliveryRejectedCouriersKey(deliveryId)
      const claim = cacheService.addWithOwnExpiry.mock.calls[0][1]
      expect(claim).toMatch(new RegExp(`^${courierA}\\|`))
      expect(cacheService.removeMember).toHaveBeenCalledWith(expectedKey, claim)
      expect(skipSet.get(expectedKey)?.size ?? 0).toBe(0)

      // No side effects after a lost clear
      expect(deliveryRepository.releaseOpenGroupPartners).not.toHaveBeenCalled()
      expect(websocketDispatcher.sendOfferEnded).not.toHaveBeenCalled()
      expect(offerPushService.offerEnded).not.toHaveBeenCalled()
      expect(savedEvents).toHaveLength(0)
      expect(deliveryMatchingService.findCourierForDelivery).not.toHaveBeenCalled()
    })

    test('if offeredAt changes between the read and the conditional write, the write loses with 409 OFFER_NOT_OPEN', async () => {
      // Simulate the offer being replaced with a newer offeredAt right before updateIfMatches runs
      const origAdd = cacheService.addWithOwnExpiry
      cacheService.addWithOwnExpiry = jest.fn(async (...args: unknown[]) => {
        const res = await origAdd(...args)
        const row = deliveries.get(deliveryId)!
        deliveries.set(deliveryId, { ...row, offeredAt: new Date('2026-12-01T18:29:59.000Z') })
        return res
      })

      const call = eventService.withdrawOfferAsAdmin({
        deliveryId,
        courierId: courierA,
        offeredAt,
        admin: 'nikos@coop.gr',
        note: null,
      })

      await expect(call).rejects.toThrow(ConflictException)
      await expect(call).rejects.toThrow(OFFER_NOT_OPEN_SENTENCE)
      expect(savedEvents).toHaveLength(0)
      expect(cacheService.removeMember).toHaveBeenCalledTimes(1)
    })
  })

  // =========================================================================
  // AC-7: Race between rider accept and admin withdraw — exactly one wins.
  // =========================================================================
  describe('AC-7: race with rider accept', () => {
    test('when the rider accept lands between withdraw read and clear, withdraw loses with 409 OFFER_NOT_OPEN and leaves no skip entry or event', async () => {
      // Simulate rider accepting right after the withdraw read (during the skip list write, before updateIfMatches).
      const origAdd = cacheService.addWithOwnExpiry
      cacheService.addWithOwnExpiry = jest.fn(async (...args: unknown[]) => {
        const res = await origAdd(...args)
        await domainService.acceptDelivery(deliveryId, courierA)
        return res
      })

      const call = eventService.withdrawOfferAsAdmin({
        deliveryId,
        courierId: courierA,
        offeredAt,
        admin: 'nikos@coop.gr',
        note: null,
      })

      await expect(call).rejects.toThrow(ConflictException)
      await expect(call).rejects.toThrow(OFFER_NOT_OPEN_SENTENCE)

      // Accept won: delivery is ACCEPTED by courierA
      expect(deliveries.get(deliveryId)!.status).toBe(EnumDeliveryStatus.ACCEPTED)
      expect(deliveries.get(deliveryId)!.courierId).toBe(courierA)

      // Withdraw left no OFFER_WITHDRAWN event and rolled back its exact skip list claim
      expect(savedEvents.some((e) => e.type === EnumDeliveryEventType.OFFER_WITHDRAWN)).toBe(false)
      const claim = cacheService.addWithOwnExpiry.mock.calls[0][1]
      expect(claim).toMatch(new RegExp(`^${courierA}\\|`))
      expect(cacheService.removeMember).toHaveBeenCalledWith(
        CacheHelpers.getDeliveryRejectedCouriersKey(deliveryId),
        claim
      )
    })

    test('if an accept takes the offer (sets courierId while still ASSIGNING_COURIER) between read and clear, withdraw loses with 409 OFFER_NOT_OPEN and leaves courierId intact', async () => {
      // Simulate the first write of acceptDelivery setting courierId while status is still ASSIGNING_COURIER.
      const origAdd = cacheService.addWithOwnExpiry
      cacheService.addWithOwnExpiry = jest.fn(async (...args: unknown[]) => {
        const res = await origAdd(...args)
        const row = deliveries.get(deliveryId)!
        deliveries.set(deliveryId, { ...row, courierId: courierA })
        return res
      })

      const call = eventService.withdrawOfferAsAdmin({
        deliveryId,
        courierId: courierA,
        offeredAt,
        admin: 'nikos@coop.gr',
        note: null,
      })

      await expect(call).rejects.toThrow(ConflictException)
      await expect(call).rejects.toThrow(OFFER_NOT_OPEN_SENTENCE)
      expect(deliveries.get(deliveryId)!.courierId).toBe(courierA)
      expect(deliveries.get(deliveryId)!.matchedCourierId).toBe(courierA)
      expect(savedEvents).toHaveLength(0)
      expect(cacheService.removeMember).toHaveBeenCalledTimes(1)
    })

    test('when the withdraw lands first, a subsequent rider accept is refused with OfferHasEndedException', async () => {
      await eventService.withdrawOfferAsAdmin({
        deliveryId,
        courierId: courierA,
        offeredAt,
        admin: 'nikos@coop.gr',
        note: null,
      })

      await expect(domainService.acceptDelivery(deliveryId, courierA)).rejects.toThrow(OfferHasEndedException)
      expect(deliveries.get(deliveryId)!.status).toBe(EnumDeliveryStatus.ASSIGNING_COURIER)
      expect(deliveries.get(deliveryId)!.courierId).toBeNull()
    })

    test('on a stack, accepting the pair via the partner before release is refused with STACK_CHANGED', async () => {
      const offerGroupId = 'grp-race-58'
      deliveries.set(deliveryId, makeDelivery(deliveryId, { offerGroupId }))
      deliveries.set(partnerDeliveryId, makeDelivery(partnerDeliveryId, { offerGroupId }))

      // Rider reads partner while it still carries offerGroupId (entering acceptStack); before takeOfferGroup runs,
      // the real admin withdraw ends deliveryId and releases partnerDeliveryId, so takeOfferGroup fails with STACK_CHANGED.
      const origTake = deliveryRepository.takeOfferGroup
      deliveryRepository.takeOfferGroup = jest.fn(async (gId: string, cId: string, at: Date | null) => {
        await eventService.withdrawOfferAsAdmin({
          deliveryId,
          courierId: courierA,
          offeredAt,
          admin: 'nikos@coop.gr',
          note: null,
        })
        return origTake(gId, cId, at)
      })

      const call = domainService.acceptDelivery(partnerDeliveryId, courierA)
      await expect(call).rejects.toThrow(ConflictException)
      await expect(call).rejects.toThrow(STACK_CHANGED_SENTENCE)

      // Withdraw landed on deliveryId, while the partner remains offered alone (not accepted)
      expect(deliveries.get(deliveryId)!.matchedCourierId).toBeNull()
      expect(savedEvents.filter((e) => e.type === EnumDeliveryEventType.OFFER_WITHDRAWN)).toHaveLength(1)
      expect(deliveries.get(partnerDeliveryId)).toMatchObject({
        status: EnumDeliveryStatus.ASSIGNING_COURIER,
        matchedCourierId: courierA,
        courierId: null,
        offerGroupId: null,
      })
    })
  })

  // =========================================================================
  // AC-8: OFFER_WITHDRAWN is in EVENTS_NOT_SENT_TO_PARTNERS (no webhook).
  // =========================================================================
  describe('AC-8: partners never receive OFFER_WITHDRAWN as a webhook', () => {
    test('withdrawOfferAsAdmin does not send any partner webhook', async () => {
      await eventService.withdrawOfferAsAdmin({
        deliveryId,
        courierId: courierA,
        offeredAt,
        admin: 'nikos@coop.gr',
        note: null,
      })

      expect(partnerWebhookService.sendDeliveryUpdatePartnerWebhook).not.toHaveBeenCalled()
    })

    test('notifyPartner skips OFFER_WITHDRAWN because it is in EVENTS_NOT_SENT_TO_PARTNERS (while still sending REJECTED)', async () => {
      // Directly exercises the EVENTS_NOT_SENT_TO_PARTNERS guard in notifyPartner
      await (eventService as any).notifyPartner(
        'partner-volos-1',
        EnumDeliveryStatus.ASSIGNING_COURIER,
        EnumDeliveryStatus.ASSIGNING_COURIER,
        {
          deliveryId,
          type: EnumDeliveryEventType.OFFER_WITHDRAWN,
          actor: EnumEventActor.ADMIN,
          source: EnumDeliveryEventSource.OPENCOURIER,
          courierId: courierA,
        }
      )
      expect(partnerWebhookService.sendDeliveryUpdatePartnerWebhook).not.toHaveBeenCalled()

      // Sanity check: a non-excluded event still fires the webhook through the same method
      await (eventService as any).notifyPartner(
        'partner-volos-1',
        EnumDeliveryStatus.ASSIGNING_COURIER,
        EnumDeliveryStatus.ASSIGNING_COURIER,
        {
          deliveryId,
          type: EnumDeliveryEventType.REJECTED,
          actor: EnumEventActor.COURIER,
          source: EnumDeliveryEventSource.OPENCOURIER,
          courierId: courierA,
        }
      )
      expect(partnerWebhookService.sendDeliveryUpdatePartnerWebhook).toHaveBeenCalledTimes(1)
    })
  })

  // =========================================================================
  // OFFER_WITHDRAWN is NOT a matching trigger (ignored by processDeliveryEvent)
  // and falls to default in submitDeliveryEvent.
  // =========================================================================
  describe('OFFER_WITHDRAWN is not a matching trigger and not handled by submitDeliveryEvent', () => {
    test('processDeliveryEvent with OFFER_WITHDRAWN in ASSIGNING_COURIER is ignored (no update, no event, no matching)', async () => {
      const warnSpy = jest.spyOn((eventService as any).logger, 'warn')

      await eventService.processDeliveryEvent({
        deliveryId,
        type: EnumDeliveryEventType.OFFER_WITHDRAWN,
        actor: EnumEventActor.ADMIN,
        source: EnumDeliveryEventSource.OPENCOURIER,
        courierId: courierA,
      })

      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('OFFER_WITHDRAWN'))
      expect(deliveryRepository.updateIfMatches).not.toHaveBeenCalled()
      expect(savedEvents).toHaveLength(0)
      expect(deliveryMatchingService.findCourierForDelivery).not.toHaveBeenCalled()
    })

    test('submitDeliveryEvent with OFFER_WITHDRAWN falls to the default branch and writes nothing', async () => {
      const processSpy = jest.spyOn(eventService, 'processDeliveryEvent')

      const result = await domainService.submitDeliveryEvent({
        deliveryId,
        eventType: EnumDeliveryEventType.OFFER_WITHDRAWN,
      })

      expect(result.id).toBe(deliveryId)
      expect(processSpy).not.toHaveBeenCalled()
      expect(deliveryRepository.updateIfMatches).not.toHaveBeenCalled()
      expect(savedEvents).toHaveLength(0)
    })
  })

  // =========================================================================
  // DeliveryDomainService.withdrawOffer: adminLabel fallback, empty reason as
  // none, and returning the refreshed delivery.
  // =========================================================================
  describe('DeliveryDomainService.withdrawOffer', () => {
    test('names the admin via adminLabel (email -> username -> id) and returns the re-read delivery', async () => {
      const result = await domainService.withdrawOffer(
        deliveryId,
        { courierId: courierA, offeredAt, reason: 'Phone died' },
        admin
      )

      expect(result.delivery.id).toBe(deliveryId)
      expect(result.delivery.matchedCourierId).toBeNull()
      expect(savedEvents[0]).toMatchObject({
        type: EnumDeliveryEventType.OFFER_WITHDRAWN,
        messageCode: 'OFFER_WITHDRAWN_BY_ADMIN_WITH_REASON',
        messageParams: { admin: 'nikos@coop.gr', courierId: courierA, note: 'Phone died' },
      })

      // Fallback to username when email is null
      deliveries.set(deliveryId, makeDelivery(deliveryId))
      savedEvents = []
      await domainService.withdrawOffer(
        deliveryId,
        { courierId: courierA, offeredAt },
        { id: 'admin-2', email: null, username: 'ops-user' }
      )
      expect(savedEvents[0]).toMatchObject({
        messageCode: 'OFFER_WITHDRAWN_BY_ADMIN',
        messageParams: { admin: 'ops-user', courierId: courierA },
      })

      // Fallback to id when both email and username are null
      deliveries.set(deliveryId, makeDelivery(deliveryId))
      savedEvents = []
      await domainService.withdrawOffer(
        deliveryId,
        { courierId: courierA, offeredAt },
        { id: 'admin-3', email: null, username: null }
      )
      expect(savedEvents[0]).toMatchObject({
        messageCode: 'OFFER_WITHDRAWN_BY_ADMIN',
        messageParams: { admin: 'admin-3', courierId: courierA },
      })
    })

    test.each(['', '   ', undefined, null])(
      'treats empty or whitespace-only reason %j as note null (OFFER_WITHDRAWN_BY_ADMIN)',
      async (reason) => {
        const withdrawSpy = jest.spyOn(eventService, 'withdrawOfferAsAdmin')

        await domainService.withdrawOffer(deliveryId, { courierId: courierA, offeredAt, reason }, admin)

        expect(withdrawSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            deliveryId,
            courierId: courierA,
            offeredAt,
            note: null,
          })
        )
        const withdrawnRows = savedEvents.filter((e) => e.type === EnumDeliveryEventType.OFFER_WITHDRAWN)
        expect(withdrawnRows).toHaveLength(1)
        expect(withdrawnRows[0]).toMatchObject({
          messageCode: 'OFFER_WITHDRAWN_BY_ADMIN',
          messageParams: { admin: 'nikos@coop.gr', courierId: courierA },
        })
      }
    )

    test('trims surrounding whitespace from reason ("  x  " sends note "x")', async () => {
      const withdrawSpy = jest.spyOn(eventService, 'withdrawOfferAsAdmin')

      await domainService.withdrawOffer(deliveryId, { courierId: courierA, offeredAt, reason: '  x  ' }, admin)

      expect(withdrawSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          deliveryId,
          courierId: courierA,
          offeredAt,
          note: 'x',
        })
      )
      const withdrawnRows = savedEvents.filter((e) => e.type === EnumDeliveryEventType.OFFER_WITHDRAWN)
      expect(withdrawnRows).toHaveLength(1)
      expect(withdrawnRows[0]).toMatchObject({
        messageCode: 'OFFER_WITHDRAWN_BY_ADMIN_WITH_REASON',
        messageParams: { admin: 'nikos@coop.gr', courierId: courierA, note: 'x' },
      })
    })
  })
})

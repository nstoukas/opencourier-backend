import { ConflictException } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { EventEmitter2 } from '@nestjs/event-emitter'
import { EnumDeliveryEventType, EnumDeliveryStatus, Prisma } from '@prisma/types'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { DeliveryDomainService } from 'src/domains/delivery/delivery.domain.service'
import { DeliveryEntity } from 'src/domains/delivery/entities/delivery.entity'
import { OfferHasEndedException } from 'src/errors'
import { BullMQService } from 'src/integrations/bullMQ/bullMQ.service'
import { CourierCompensationRepository } from 'src/persistence/repositories/courier-compensation.repository'
import { CourierRepository } from 'src/persistence/repositories/courier.repository'
import { DeliveryEventRepository } from 'src/persistence/repositories/delivery-event.repository'
import { DeliveryRepository } from 'src/persistence/repositories/delivery.repository'
import { CacheHelpers } from '../cache/cache.helpers'
import { CacheService } from '../cache/cache.service'
import { addCourierToRejectedList, getRejectedCourierIds } from '../cache/rejected-couriers'
import { DeliveryCalculationService } from '../delivery-calculation/delivery-calculation.service'
import { DeliveryMatchingService } from '../delivery-matching/delivery-matching.service'
import { PartnerWebhookService } from '../partner-webhooks/partner-webhooks.service'
import { OfferPushService } from '../pushNotification/offer-push.service'
import { TaskBusScheduler } from '../taskBus/models/TaskBusScheduler'
import { TaskBusService } from '../taskBus/taskBus.service'
import { WebsocketDispatcher } from '../websocket/models/WebsocketDispatcher'
import { DeliveryEventService } from './delivery-event.service'

// In-memory fake CacheService storing sorted-set members and their end timestamps (ms),
// so tests check the real member claim and its full offerSkipMinutes expiry.
interface InMemorySkipListCache {
  addWithOwnExpiry: jest.Mock<Promise<void>, [string, string, number, number]>
  removeMember: jest.Mock<Promise<void>, [string, string]>
  membersStillCounting: jest.Mock<Promise<string[]>, [string, number]>
  getOrDefault: jest.Mock
  save: jest.Mock
  delete: jest.Mock
  rawMembersFor: (key: string) => string[]
  scoreFor: (key: string, member: string) => number | undefined
}

function createInMemorySkipListCache(): InMemorySkipListCache {
  const sets = new Map<string, Map<string, number>>()

  const addWithOwnExpiry = jest.fn(
    async (key: string, member: string, nowMs: number, endsAtMs: number): Promise<void> => {
      const entries = sets.get(key) ?? new Map<string, number>()
      for (const [m, score] of entries.entries()) {
        if (score <= nowMs) entries.delete(m)
      }
      entries.set(member, endsAtMs)
      sets.set(key, entries)
    }
  )

  const removeMember = jest.fn(async (key: string, member: string): Promise<void> => {
    sets.get(key)?.delete(member)
  })

  const membersStillCounting = jest.fn(async (key: string, nowMs: number): Promise<string[]> => {
    const entries = sets.get(key)
    if (!entries) return []
    const alive: string[] = []
    for (const [m, score] of entries.entries()) {
      if (score > nowMs) alive.push(m)
    }
    return alive
  })

  return {
    addWithOwnExpiry,
    removeMember,
    membersStillCounting,
    getOrDefault: jest.fn().mockResolvedValue([]),
    save: jest.fn().mockResolvedValue(undefined),
    delete: jest.fn().mockResolvedValue(undefined),
    rawMembersFor: (key: string) => [...(sets.get(key)?.keys() ?? [])],
    scoreFor: (key: string, member: string) => sets.get(key)?.get(member),
  }
}

interface StoredDelivery {
  id: string
  partnerId: string
  status: EnumDeliveryStatus
  courierId: string | null
  matchedCourierId: string | null
  offeredAt: Date | null
  offerExpiresAt: Date | null
  offerGroupId: string | null
  stopSequence: unknown
  acceptedAt: Date | null
  handBackUntil: Date | null
  arrivedAtPickupAt: Date | null
  undispatchedAt: Date | null
  totalCompensation: number
  currencyCode: string
}

function matchesCondition(row: StoredDelivery, where: Record<string, unknown>): boolean {
  for (const [k, expected] of Object.entries(where)) {
    const actual = (row as unknown as Record<string, unknown>)[k]
    if (expected instanceof Date) {
      if (!(actual instanceof Date) || actual.getTime() !== expected.getTime()) return false
    } else if (expected && typeof expected === 'object' && 'lte' in expected) {
      const bound = (expected as { lte: Date }).lte
      if (!(actual instanceof Date) || actual.getTime() > bound.getTime()) return false
    } else if (actual !== expected) {
      return false
    }
  }
  return true
}

// Scope row 196: A write that throws after it committed keeps the skip entry.
// At all six places where spec 0060 (AC-4) takes back a skip entry after a thrown conditional write:
// - landed (isRiderOnDelivery resolves false): entry stays for full offerSkipMinutes, error logged naming act & courier, original error rethrown;
// - not landed (isRiderOnDelivery resolves true): entry taken back via takeBackSkipListEntry with that act's claim, original error rethrown;
// - read rejects (isRiderOnDelivery rejects): entry taken back (decision 196.1), original error rethrown (not read's error);
// - no throw (winning or lost write): isRiderOnDelivery is never called, and a lost write still takes back its claim as before.
describe('Row 196: thrown conditional write keeps skip entry when write landed, takes back when it did not', () => {
  const deliveryId = 'del-row196'
  const courierA = 'courier-row196-A'
  const skipKey = CacheHelpers.getDeliveryRejectedCouriersKey(deliveryId)
  // Use a non-default skip time (15 min) to verify the entry keeps the full co-op offerSkipMinutes.
  const offerSkipMinutes = 15
  const baseNowMs = new Date('2026-12-02T12:00:00.000Z').getTime()
  const expectedSkipEndsAtMs = baseNowMs + offerSkipMinutes * 60_000
  const offeredAt = new Date('2026-12-02T11:59:30.000Z')
  // Safely in the past relative to wall-clock `new Date()` so expiry's `offerExpiresAt <= now` guard matches.
  const offerExpiresAt = new Date('2026-12-02T11:59:50.000Z')

  let dateNowSpy: jest.SpyInstance
  let fakeCache: InMemorySkipListCache
  let deliveries: Map<string, StoredDelivery>
  let savedEvents: Array<Record<string, unknown>>
  let deliveryRepository: any
  let deliveryEventRepository: any
  let courierRepository: any
  let compensationRepository: any
  let configDomainService: any
  let eventService: DeliveryEventService
  let domainService: DeliveryDomainService

  function seedOpenOffer(id = deliveryId, overrides: Partial<StoredDelivery> = {}): StoredDelivery {
    const row: StoredDelivery = {
      id,
      partnerId: 'partner-1',
      status: EnumDeliveryStatus.ASSIGNING_COURIER,
      courierId: null,
      matchedCourierId: courierA,
      offeredAt,
      offerExpiresAt,
      offerGroupId: null,
      stopSequence: null,
      acceptedAt: null,
      handBackUntil: null,
      arrivedAtPickupAt: null,
      undispatchedAt: null,
      totalCompensation: 500,
      currencyCode: 'EUR',
      ...overrides,
    }
    deliveries.set(id, row)
    return row
  }

  function seedHeldDelivery(status: EnumDeliveryStatus, id = deliveryId): DeliveryEntity {
    const row = seedOpenOffer(id, {
      status,
      courierId: courierA,
      matchedCourierId: null,
      offeredAt: null,
      offerExpiresAt: null,
    })
    return new DeliveryEntity(row as any)
  }

  beforeEach(() => {
    dateNowSpy = jest.spyOn(Date, 'now').mockReturnValue(baseNowMs)
    fakeCache = createInMemorySkipListCache()
    deliveries = new Map()
    savedEvents = []
    seedOpenOffer()

    deliveryRepository = {
      findById: jest.fn(async (id: string) => {
        const row = deliveries.get(id)
        return row ? new DeliveryEntity(row as any) : null
      }),
      findByIdOrThrow: jest.fn(async (id: string) => {
        const row = deliveries.get(id)
        if (!row) throw new Error(`Delivery ${id} not found`)
        return new DeliveryEntity(row as any)
      }),
      updateIfMatches: jest.fn(async (id: string, where: Record<string, unknown>, data: Record<string, unknown>) => {
        const row = deliveries.get(id)
        if (!row || !matchesCondition(row, where)) return false
        const next: StoredDelivery = { ...row }
        for (const [k, v] of Object.entries(data)) {
          ;(next as unknown as Record<string, unknown>)[k] = v === Prisma.DbNull ? null : v
        }
        deliveries.set(id, next)
        return true
      }),
      inTransaction: jest.fn(async (work: any) => work({})),
      isRiderOnDelivery: jest.fn(async (id: string, courierId: string) => {
        const row = deliveries.get(id)
        if (!row) return false
        return row.matchedCourierId === courierId || row.courierId === courierId
      }),
      findOpenGroupMembers: jest.fn().mockResolvedValue([]),
      releaseOpenGroupPartners: jest.fn().mockResolvedValue(0),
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
      // Spec 0063: default false ("event row not committed") so these tests exercise row 196's fallback catch path.
      existsById: jest.fn().mockResolvedValue(false),
      findLatestOfTypes: jest.fn().mockResolvedValue(null),
      hasSuccessfulReassignedWithMessage: jest.fn().mockResolvedValue(false),
      findLatestAddOnJoinOf: jest.fn().mockResolvedValue(null),
      hasSuccessfulEvent: jest.fn().mockResolvedValue(false),
    }

    courierRepository = {
      findById: jest.fn(async (id: string) => ({ id, userId: `user-${id}` })),
      findByIdOrThrow: jest.fn(async (id: string) => ({ id, userId: `user-${id}` })),
      hasActiveSos: jest.fn().mockResolvedValue(false),
      isDeactivatedWaitingForLock: jest.fn().mockResolvedValue(false),
      clearLocationIfOfflineAndFree: jest.fn().mockResolvedValue(undefined),
      liveDeliveryCount: jest.fn().mockResolvedValue(0),
      heldBoxUnits: jest.fn().mockResolvedValue(0),
    }

    compensationRepository = {
      create: jest.fn().mockResolvedValue({ id: 'comp-1' }),
      deleteById: jest.fn().mockResolvedValue(undefined),
    }

    configDomainService = {
      instanceConfig: {
        getOfferExpiryEnabled: jest.fn().mockResolvedValue(true),
        getOfferTimingEnabled: jest.fn().mockResolvedValue(false),
        getOfferExpirySeconds: jest.fn().mockResolvedValue(20),
        getNoCourierRetrySeconds: jest.fn().mockResolvedValue(30),
        getOfferSkipMinutes: jest.fn().mockResolvedValue(offerSkipMinutes),
        getStackPairBlockMinutes: jest.fn().mockResolvedValue(20),
        getHandBackSeconds: jest.fn().mockResolvedValue(60),
        getWaitPayEnabled: jest.fn().mockResolvedValue(false),
        getWaitLimitMinutes: jest.fn().mockResolvedValue(10),
        getWaitPayFreeMinutes: jest.fn().mockResolvedValue(5),
        getWaitPayCentsPerMinute: jest.fn().mockResolvedValue(10),
        getReassignmentPayoutPolicies: jest.fn().mockResolvedValue({ FULL_COMPENSATION: 100 }),
        getReassignmentPayoutDefaultPolicy: jest.fn().mockResolvedValue('FULL_COMPENSATION'),
        getAddOnOffersEnabled: jest.fn().mockResolvedValue(false),
        getStackingEnabled: jest.fn().mockResolvedValue(false),
      },
    }

    eventService = new DeliveryEventService(
      { get: jest.fn() } as unknown as ConfigService,
      {
        sendOfferToCourier: jest.fn().mockResolvedValue(undefined),
        sendOfferEnded: jest.fn().mockResolvedValue(undefined),
        dispatchDeliveryStatusUpdated: jest.fn().mockResolvedValue(undefined),
      } as unknown as WebsocketDispatcher,
      courierRepository as CourierRepository,
      deliveryRepository as DeliveryRepository,
      deliveryEventRepository as DeliveryEventRepository,
      { scheduleTask: jest.fn() } as unknown as TaskBusScheduler,
      { registerTaskHandler: jest.fn() } as unknown as TaskBusService,
      { sendDeliveryUpdatePartnerWebhook: jest.fn().mockResolvedValue(undefined) } as unknown as PartnerWebhookService,
      {
        findCourierForDelivery: jest.fn().mockResolvedValue(undefined),
        matchDeliveryToCourier: jest.fn().mockResolvedValue(undefined),
      } as unknown as DeliveryMatchingService,
      {
        calculateDeliveryAmountsForMatchedCourier: jest
          .fn()
          .mockResolvedValue({ totalCost: 600, totalCompensation: 500, fee: 100, feePercentage: 20 }),
      } as unknown as DeliveryCalculationService,
      {
        addJob: jest.fn().mockResolvedValue(undefined),
        removeDelayedJobsWithIdPrefix: jest.fn().mockResolvedValue([]),
      } as unknown as BullMQService,
      configDomainService as ConfigDomainService,
      fakeCache as unknown as CacheService,
      {
        newOffer: jest.fn().mockResolvedValue(undefined),
        offerEnded: jest.fn().mockResolvedValue(undefined),
        jobCancelled: jest.fn().mockResolvedValue(undefined),
      } as unknown as OfferPushService,
      { findOn: jest.fn().mockResolvedValue(null) } as any,
      { getRoute: jest.fn() } as any,
      compensationRepository as CourierCompensationRepository,
      { create: jest.fn().mockResolvedValue({ id: 'charge-1' }) } as any,
      { closeOpenForDelivery: jest.fn().mockResolvedValue(undefined) } as any
    )

    domainService = new DeliveryDomainService(
      deliveryRepository as DeliveryRepository,
      { emit: jest.fn() } as unknown as EventEmitter2,
      fakeCache as unknown as CacheService,
      eventService,
      courierRepository as CourierRepository,
      compensationRepository as CourierCompensationRepository,
      configDomainService as ConfigDomainService,
      { findById: jest.fn().mockResolvedValue(null) } as any
    )
  })

  afterEach(() => {
    dateNowSpy.mockRestore()
    jest.restoreAllMocks()
  })

  // =========================================================================
  // Site 1: Single decline — DeliveryDomainService.rejectDelivery
  // =========================================================================
  describe('Site 1: single decline (DeliveryDomainService.rejectDelivery)', () => {
    test('landed (isRiderOnDelivery resolves false): keeps skip entry for full offerSkipMinutes, logs act and courier, rethrows original error', async () => {
      const errorSpy = jest.spyOn((domainService as any).logger, 'error').mockImplementation(() => {})
      const writeErr = new Error('Connection dropped after commit on rejectDelivery')
      deliveryRepository.updateIfMatches.mockRejectedValueOnce(writeErr)
      deliveryRepository.isRiderOnDelivery.mockResolvedValueOnce(false)

      await expect(domainService.rejectDelivery(deliveryId, courierA)).rejects.toBe(writeErr)

      expect(deliveryRepository.isRiderOnDelivery).toHaveBeenCalledTimes(1)
      expect(deliveryRepository.isRiderOnDelivery).toHaveBeenCalledWith(deliveryId, courierA)
      expect(fakeCache.removeMember).not.toHaveBeenCalled()

      const claim = fakeCache.addWithOwnExpiry.mock.calls[0]![1]
      expect(fakeCache.rawMembersFor(skipKey)).toEqual([claim])
      expect(fakeCache.scoreFor(skipKey, claim)).toBe(expectedSkipEndsAtMs)
      expect(await getRejectedCourierIds(fakeCache as unknown as CacheService, deliveryId)).toEqual([courierA])

      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('decline'))
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining(courierA))
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining(deliveryId))
    })

    test('not landed (isRiderOnDelivery resolves true): takes back this act claim (keeping any prior entry), rethrows original error', async () => {
      const errorSpy = jest.spyOn((domainService as any).logger, 'error').mockImplementation(() => {})
      const priorClaim = await addCourierToRejectedList(
        fakeCache as unknown as CacheService,
        deliveryId,
        courierA,
        offerSkipMinutes * 60
      )
      fakeCache.addWithOwnExpiry.mockClear()

      const writeErr = new Error('DB deadlock before commit on rejectDelivery')
      deliveryRepository.updateIfMatches.mockRejectedValueOnce(writeErr)
      deliveryRepository.isRiderOnDelivery.mockResolvedValueOnce(true)

      await expect(domainService.rejectDelivery(deliveryId, courierA)).rejects.toBe(writeErr)

      expect(deliveryRepository.isRiderOnDelivery).toHaveBeenCalledTimes(1)
      expect(deliveryRepository.isRiderOnDelivery).toHaveBeenCalledWith(deliveryId, courierA)

      const declineClaim = fakeCache.addWithOwnExpiry.mock.calls[0]![1]
      expect(declineClaim).not.toBe(priorClaim)
      expect(fakeCache.removeMember).toHaveBeenCalledTimes(1)
      expect(fakeCache.removeMember).toHaveBeenCalledWith(skipKey, declineClaim)
      expect(fakeCache.rawMembersFor(skipKey)).toEqual([priorClaim])
      expect(errorSpy).not.toHaveBeenCalled()
    })

    test('read rejects (isRiderOnDelivery rejects): takes back claim and rethrows original write error, not read error', async () => {
      const errorSpy = jest.spyOn((domainService as any).logger, 'error').mockImplementation(() => {})
      const writeErr = new Error('Original write error on rejectDelivery')
      const readErr = new Error('DB still unreachable during isRiderOnDelivery')
      deliveryRepository.updateIfMatches.mockRejectedValueOnce(writeErr)
      deliveryRepository.isRiderOnDelivery.mockRejectedValueOnce(readErr)

      await expect(domainService.rejectDelivery(deliveryId, courierA)).rejects.toBe(writeErr)

      expect(deliveryRepository.isRiderOnDelivery).toHaveBeenCalledTimes(1)
      expect(deliveryRepository.isRiderOnDelivery).toHaveBeenCalledWith(deliveryId, courierA)

      const claim = fakeCache.addWithOwnExpiry.mock.calls[0]![1]
      expect(fakeCache.removeMember).toHaveBeenCalledTimes(1)
      expect(fakeCache.removeMember).toHaveBeenCalledWith(skipKey, claim)
      expect(fakeCache.rawMembersFor(skipKey)).toEqual([])
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining(`Could not read delivery ${deliveryId}`))
    })

    test('no throw (lost write): does not call isRiderOnDelivery, takes back claim, throws OfferHasEndedException', async () => {
      deliveryRepository.updateIfMatches.mockResolvedValueOnce(false)

      await expect(domainService.rejectDelivery(deliveryId, courierA)).rejects.toThrow(OfferHasEndedException)

      expect(deliveryRepository.isRiderOnDelivery).not.toHaveBeenCalled()
      const claim = fakeCache.addWithOwnExpiry.mock.calls[0]![1]
      expect(fakeCache.removeMember).toHaveBeenCalledTimes(1)
      expect(fakeCache.removeMember).toHaveBeenCalledWith(skipKey, claim)
      expect(fakeCache.rawMembersFor(skipKey)).toEqual([])
    })

    test('no throw (winning write): does not call isRiderOnDelivery, keeps entry and emits REJECTED', async () => {
      await domainService.rejectDelivery(deliveryId, courierA)

      expect(deliveryRepository.isRiderOnDelivery).not.toHaveBeenCalled()
      expect(fakeCache.removeMember).not.toHaveBeenCalled()
      const claim = fakeCache.addWithOwnExpiry.mock.calls[0]![1]
      expect(fakeCache.rawMembersFor(skipKey)).toEqual([claim])
      expect(savedEvents.filter((e) => e.type === EnumDeliveryEventType.REJECTED)).toHaveLength(1)
    })
  })

  // =========================================================================
  // Site 2: endOneOffer — reached through handleOfferExpiryJob & withdrawOfferAsAdmin
  // =========================================================================
  describe('Site 2: endOneOffer (DeliveryEventService.handleOfferExpiryJob and withdrawOfferAsAdmin)', () => {
    const expiryPayload = {
      deliveryId,
      courierId: courierA,
      offeredAt: offeredAt.toISOString(),
    }

    test('handleOfferExpiryJob — landed (isRiderOnDelivery resolves false): keeps entry for full offerSkipMinutes, logs act and courier, rethrows original error', async () => {
      const errorSpy = jest.spyOn((eventService as any).logger, 'error').mockImplementation(() => {})
      const writeErr = new Error('Connection dropped after commit on offer expiry')
      deliveryRepository.updateIfMatches.mockRejectedValueOnce(writeErr)
      deliveryRepository.isRiderOnDelivery.mockResolvedValueOnce(false)

      await expect(eventService.handleOfferExpiryJob(expiryPayload)).rejects.toBe(writeErr)

      expect(deliveryRepository.isRiderOnDelivery).toHaveBeenCalledTimes(1)
      expect(deliveryRepository.isRiderOnDelivery).toHaveBeenCalledWith(deliveryId, courierA)
      expect(fakeCache.removeMember).not.toHaveBeenCalled()

      const claim = fakeCache.addWithOwnExpiry.mock.calls[0]![1]
      expect(fakeCache.rawMembersFor(skipKey)).toEqual([claim])
      expect(fakeCache.scoreFor(skipKey, claim)).toBe(expectedSkipEndsAtMs)
      expect(await getRejectedCourierIds(fakeCache as unknown as CacheService, deliveryId)).toEqual([courierA])

      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('offer end'))
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining(courierA))
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining(deliveryId))
    })

    test('handleOfferExpiryJob — not landed (isRiderOnDelivery resolves true): takes back claim and rethrows original error', async () => {
      const errorSpy = jest.spyOn((eventService as any).logger, 'error').mockImplementation(() => {})
      const writeErr = new Error('DB deadlock on offer expiry')
      deliveryRepository.updateIfMatches.mockRejectedValueOnce(writeErr)
      deliveryRepository.isRiderOnDelivery.mockResolvedValueOnce(true)

      await expect(eventService.handleOfferExpiryJob(expiryPayload)).rejects.toBe(writeErr)

      expect(deliveryRepository.isRiderOnDelivery).toHaveBeenCalledTimes(1)
      expect(deliveryRepository.isRiderOnDelivery).toHaveBeenCalledWith(deliveryId, courierA)

      const claim = fakeCache.addWithOwnExpiry.mock.calls[0]![1]
      expect(fakeCache.removeMember).toHaveBeenCalledTimes(1)
      expect(fakeCache.removeMember).toHaveBeenCalledWith(skipKey, claim)
      expect(fakeCache.rawMembersFor(skipKey)).toEqual([])
      expect(errorSpy).not.toHaveBeenCalled()
    })

    test('handleOfferExpiryJob — read rejects: takes back claim and rethrows original write error, not read error', async () => {
      const errorSpy = jest.spyOn((eventService as any).logger, 'error').mockImplementation(() => {})
      const writeErr = new Error('Original write error on offer expiry')
      const readErr = new Error('Read timeout during offer expiry catch')
      deliveryRepository.updateIfMatches.mockRejectedValueOnce(writeErr)
      deliveryRepository.isRiderOnDelivery.mockRejectedValueOnce(readErr)

      await expect(eventService.handleOfferExpiryJob(expiryPayload)).rejects.toBe(writeErr)

      expect(deliveryRepository.isRiderOnDelivery).toHaveBeenCalledTimes(1)
      expect(deliveryRepository.isRiderOnDelivery).toHaveBeenCalledWith(deliveryId, courierA)

      const claim = fakeCache.addWithOwnExpiry.mock.calls[0]![1]
      expect(fakeCache.removeMember).toHaveBeenCalledTimes(1)
      expect(fakeCache.removeMember).toHaveBeenCalledWith(skipKey, claim)
      expect(fakeCache.rawMembersFor(skipKey)).toEqual([])
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining(`Could not read delivery ${deliveryId}`))
    })

    test('handleOfferExpiryJob — no throw (lost write): never calls isRiderOnDelivery, takes back claim', async () => {
      deliveryRepository.updateIfMatches.mockResolvedValueOnce(false)

      await expect(eventService.handleOfferExpiryJob(expiryPayload)).resolves.toBeUndefined()

      expect(deliveryRepository.isRiderOnDelivery).not.toHaveBeenCalled()
      const claim = fakeCache.addWithOwnExpiry.mock.calls[0]![1]
      expect(fakeCache.removeMember).toHaveBeenCalledTimes(1)
      expect(fakeCache.removeMember).toHaveBeenCalledWith(skipKey, claim)
      expect(fakeCache.rawMembersFor(skipKey)).toEqual([])
    })

    test('handleOfferExpiryJob — no throw (winning write): never calls isRiderOnDelivery, keeps entry and emits OFFER_EXPIRED', async () => {
      await expect(eventService.handleOfferExpiryJob(expiryPayload)).resolves.toBeUndefined()

      expect(deliveryRepository.isRiderOnDelivery).not.toHaveBeenCalled()
      expect(fakeCache.removeMember).not.toHaveBeenCalled()
      const claim = fakeCache.addWithOwnExpiry.mock.calls[0]![1]
      expect(fakeCache.rawMembersFor(skipKey)).toEqual([claim])
      expect(savedEvents.filter((e) => e.type === EnumDeliveryEventType.OFFER_EXPIRED)).toHaveLength(1)
    })

    test('withdrawOfferAsAdmin — landed keeps entry with act/courier log; not landed takes back; lost write skips re-read', async () => {
      const withdrawArgs = {
        deliveryId,
        courierId: courierA,
        offeredAt,
        admin: 'nikos@coop.gr',
        note: null,
      }

      // 1. Landed
      const errorSpy = jest.spyOn((eventService as any).logger, 'error').mockImplementation(() => {})
      const landedErr = new Error('Connection reset after commit on withdraw')
      deliveryRepository.updateIfMatches.mockRejectedValueOnce(landedErr)
      deliveryRepository.isRiderOnDelivery.mockResolvedValueOnce(false)

      await expect(eventService.withdrawOfferAsAdmin(withdrawArgs)).rejects.toBe(landedErr)
      expect(deliveryRepository.isRiderOnDelivery).toHaveBeenCalledWith(deliveryId, courierA)
      expect(fakeCache.removeMember).not.toHaveBeenCalled()
      const landedClaim = fakeCache.addWithOwnExpiry.mock.calls[0]![1]
      expect(fakeCache.scoreFor(skipKey, landedClaim)).toBe(expectedSkipEndsAtMs)
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('offer end'))
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining(courierA))

      // 2. Not landed
      deliveryRepository.isRiderOnDelivery.mockClear()
      const notLandedErr = new Error('Lock timeout before commit on withdraw')
      deliveryRepository.updateIfMatches.mockRejectedValueOnce(notLandedErr)
      deliveryRepository.isRiderOnDelivery.mockResolvedValueOnce(true)

      await expect(eventService.withdrawOfferAsAdmin(withdrawArgs)).rejects.toBe(notLandedErr)
      expect(deliveryRepository.isRiderOnDelivery).toHaveBeenCalledWith(deliveryId, courierA)
      const notLandedClaim = fakeCache.addWithOwnExpiry.mock.calls[1]![1]
      expect(fakeCache.removeMember).toHaveBeenCalledTimes(1)
      expect(fakeCache.removeMember).toHaveBeenCalledWith(skipKey, notLandedClaim)

      // 3. No throw — lost write
      deliveryRepository.isRiderOnDelivery.mockClear()
      fakeCache.removeMember.mockClear()
      deliveryRepository.updateIfMatches.mockResolvedValueOnce(false)

      await expect(eventService.withdrawOfferAsAdmin(withdrawArgs)).rejects.toThrow(ConflictException)
      expect(deliveryRepository.isRiderOnDelivery).not.toHaveBeenCalled()
      const lostClaim = fakeCache.addWithOwnExpiry.mock.calls[2]![1]
      expect(fakeCache.removeMember).toHaveBeenCalledWith(skipKey, lostClaim)
    })
  })

  // =========================================================================
  // Site 3: Stack decline — DeliveryEventService.declineStack
  // =========================================================================
  describe('Site 3: stack decline (DeliveryEventService.declineStack)', () => {
    const stackGroupId = 'grp-row196'
    const member1Id = 'del-stack-row196-1'
    const member2Id = 'del-stack-row196-2'
    const skipKey1 = CacheHelpers.getDeliveryRejectedCouriersKey(member1Id)
    const skipKey2 = CacheHelpers.getDeliveryRejectedCouriersKey(member2Id)

    function seedOpenStack(): [DeliveryEntity, DeliveryEntity] {
      const row1 = seedOpenOffer(member1Id, { offerGroupId: stackGroupId, stopSequence: 1 })
      const row2 = seedOpenOffer(member2Id, { offerGroupId: stackGroupId, stopSequence: 2 })
      const entity1 = new DeliveryEntity(row1 as any)
      const entity2 = new DeliveryEntity(row2 as any)
      deliveryRepository.findOpenGroupMembers.mockResolvedValue([entity1, entity2])
      return [entity1, entity2]
    }

    function failOnlyMember2Write(err: Error): void {
      const baseUpdate = deliveryRepository.updateIfMatches.getMockImplementation()!
      deliveryRepository.updateIfMatches.mockImplementation(
        async (id: string, where: Record<string, unknown>, data: Record<string, unknown>) => {
          if (id === member2Id) throw err
          return baseUpdate(id, where, data)
        }
      )
    }

    // Spec 0062 (AC-6): when the tapped member1 succeeded and member2 threw, declineStack resolves and logs
    // member2's failure (and still checks isRiderOnDelivery with member2Id, not outer member1Id). When member2
    // itself was tapped, it rethrows member2's original write error.
    test('landed (isRiderOnDelivery resolves false for throwing member): checks member id (not outer delivery id), keeps both entries for full offerSkipMinutes, logs act and courier, and resolves when tapped member succeeded (spec 0062 AC-6)', async () => {
      const [member1] = seedOpenStack()
      const errorSpy = jest.spyOn((eventService as any).logger, 'error').mockImplementation(() => {})
      const writeErr = new Error('Connection dropped after commit on stack member 2')
      failOnlyMember2Write(writeErr)
      deliveryRepository.isRiderOnDelivery.mockResolvedValueOnce(false)

      // Call declineStack with member1, while member2's write throws — proves member.id is passed to isRiderOnDelivery.
      await expect(eventService.declineStack(member1, courierA)).resolves.toBeUndefined()

      expect(deliveryRepository.isRiderOnDelivery).toHaveBeenCalledTimes(1)
      expect(deliveryRepository.isRiderOnDelivery).toHaveBeenCalledWith(member2Id, courierA)
      expect(fakeCache.removeMember).not.toHaveBeenCalled()

      const member1Claim = fakeCache.addWithOwnExpiry.mock.calls[0]![1]
      const member2Claim = fakeCache.addWithOwnExpiry.mock.calls[1]![1]
      expect(fakeCache.rawMembersFor(skipKey1)).toEqual([member1Claim])
      expect(fakeCache.rawMembersFor(skipKey2)).toEqual([member2Claim])
      expect(fakeCache.scoreFor(skipKey2, member2Claim)).toBe(expectedSkipEndsAtMs)
      expect(await getRejectedCourierIds(fakeCache as unknown as CacheService, member2Id)).toEqual([courierA])

      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('stack decline'))
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining(courierA))
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining(member2Id))
    })

    test('not landed (isRiderOnDelivery resolves true for throwing member) when tapped member succeeded: checks member id, takes back only throwing member claim, keeps succeeded member entry, and resolves (spec 0062 AC-6)', async () => {
      const [member1] = seedOpenStack()
      const errorSpy = jest.spyOn((eventService as any).logger, 'error').mockImplementation(() => {})
      const writeErr = new Error('DB deadlock on stack member 2')
      failOnlyMember2Write(writeErr)
      deliveryRepository.isRiderOnDelivery.mockResolvedValueOnce(true)

      await expect(eventService.declineStack(member1, courierA)).resolves.toBeUndefined()

      expect(deliveryRepository.isRiderOnDelivery).toHaveBeenCalledTimes(1)
      expect(deliveryRepository.isRiderOnDelivery).toHaveBeenCalledWith(member2Id, courierA)

      const member1Claim = fakeCache.addWithOwnExpiry.mock.calls[0]![1]
      const member2Claim = fakeCache.addWithOwnExpiry.mock.calls[1]![1]
      expect(fakeCache.removeMember).toHaveBeenCalledTimes(1)
      expect(fakeCache.removeMember).toHaveBeenCalledWith(skipKey2, member2Claim)
      expect(fakeCache.rawMembersFor(skipKey2)).toEqual([])
      expect(fakeCache.rawMembersFor(skipKey1)).toEqual([member1Claim])
      // Row 196's "off the delivery" error is NOT logged because rider is still on; AC-6 logs the unended stack member.
      expect(errorSpy).not.toHaveBeenCalledWith(expect.stringContaining('is off the delivery'))
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining(`The stack decline could not end delivery ${member2Id}`))
    })

    test('not landed (isRiderOnDelivery resolves true for throwing member) when tapped member threw: checks member id, takes back only throwing member claim, keeps succeeded member entry, and rethrows tapped member error (spec 0062 AC-6)', async () => {
      const [, member2] = seedOpenStack()
      const errorSpy = jest.spyOn((eventService as any).logger, 'error').mockImplementation(() => {})
      const writeErr = new Error('DB deadlock on tapped stack member 2')
      failOnlyMember2Write(writeErr)
      deliveryRepository.isRiderOnDelivery.mockResolvedValueOnce(true)

      await expect(eventService.declineStack(member2, courierA)).rejects.toBe(writeErr)

      expect(deliveryRepository.isRiderOnDelivery).toHaveBeenCalledTimes(1)
      expect(deliveryRepository.isRiderOnDelivery).toHaveBeenCalledWith(member2Id, courierA)

      const member1Claim = fakeCache.addWithOwnExpiry.mock.calls[0]![1]
      const member2Claim = fakeCache.addWithOwnExpiry.mock.calls[1]![1]
      expect(fakeCache.removeMember).toHaveBeenCalledTimes(1)
      expect(fakeCache.removeMember).toHaveBeenCalledWith(skipKey2, member2Claim)
      expect(fakeCache.rawMembersFor(skipKey2)).toEqual([])
      expect(fakeCache.rawMembersFor(skipKey1)).toEqual([member1Claim])
      expect(errorSpy).not.toHaveBeenCalledWith(expect.stringContaining('is off the delivery'))
      // Tapped member's error is rethrown directly to the rider, not logged as a background stack failure.
      expect(errorSpy).not.toHaveBeenCalledWith(
        expect.stringContaining(`The stack decline could not end delivery ${member2Id}`)
      )
    })

    test('read rejects (isRiderOnDelivery rejects): takes back throwing member claim and rethrows original write error when tapped member threw (spec 0062 AC-6)', async () => {
      const [, member2] = seedOpenStack()
      const errorSpy = jest.spyOn((eventService as any).logger, 'error').mockImplementation(() => {})
      const writeErr = new Error('Original write error on stack member 2')
      const readErr = new Error('Read failed after stack member 2 write error')
      failOnlyMember2Write(writeErr)
      deliveryRepository.isRiderOnDelivery.mockRejectedValueOnce(readErr)

      // Tapped member2 is the one that threw, so declineStack rethrows writeErr (not readErr).
      await expect(eventService.declineStack(member2, courierA)).rejects.toBe(writeErr)

      expect(deliveryRepository.isRiderOnDelivery).toHaveBeenCalledTimes(1)
      expect(deliveryRepository.isRiderOnDelivery).toHaveBeenCalledWith(member2Id, courierA)

      const member1Claim = fakeCache.addWithOwnExpiry.mock.calls[0]![1]
      const member2Claim = fakeCache.addWithOwnExpiry.mock.calls[1]![1]
      expect(fakeCache.removeMember).toHaveBeenCalledTimes(1)
      expect(fakeCache.removeMember).toHaveBeenCalledWith(skipKey2, member2Claim)
      expect(fakeCache.rawMembersFor(skipKey2)).toEqual([])
      expect(fakeCache.rawMembersFor(skipKey1)).toEqual([member1Claim])
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining(`Could not read delivery ${member2Id}`))
    })

    test('no throw (lost write on member 2): never calls isRiderOnDelivery, takes back member 2 claim and keeps member 1 entry', async () => {
      const [member1] = seedOpenStack()
      const baseUpdate = deliveryRepository.updateIfMatches.getMockImplementation()!
      deliveryRepository.updateIfMatches.mockImplementation(
        async (id: string, where: Record<string, unknown>, data: Record<string, unknown>) => {
          if (id === member2Id) return false
          return baseUpdate(id, where, data)
        }
      )

      await eventService.declineStack(member1, courierA)

      expect(deliveryRepository.isRiderOnDelivery).not.toHaveBeenCalled()
      const member1Claim = fakeCache.addWithOwnExpiry.mock.calls[0]![1]
      const member2Claim = fakeCache.addWithOwnExpiry.mock.calls[1]![1]
      expect(fakeCache.removeMember).toHaveBeenCalledTimes(1)
      expect(fakeCache.removeMember).toHaveBeenCalledWith(skipKey2, member2Claim)
      expect(fakeCache.rawMembersFor(skipKey2)).toEqual([])
      expect(fakeCache.rawMembersFor(skipKey1)).toEqual([member1Claim])
    })

    test('no throw (winning writes for both members): never calls isRiderOnDelivery, keeps both entries and emits REJECTED for both', async () => {
      const [member1] = seedOpenStack()

      await eventService.declineStack(member1, courierA)

      expect(deliveryRepository.isRiderOnDelivery).not.toHaveBeenCalled()
      expect(fakeCache.removeMember).not.toHaveBeenCalled()
      expect(fakeCache.rawMembersFor(skipKey1)).toHaveLength(1)
      expect(fakeCache.rawMembersFor(skipKey2)).toHaveLength(1)
      expect(savedEvents.filter((e) => e.type === EnumDeliveryEventType.REJECTED)).toHaveLength(2)
    })
  })

  // =========================================================================
  // Site 4: handBack — DeliveryEventService.handBack
  // =========================================================================
  describe('Site 4: handBack (DeliveryEventService.handBack)', () => {
    beforeEach(() => {
      seedHeldDelivery(EnumDeliveryStatus.ACCEPTED)
    })

    test('landed (isRiderOnDelivery resolves false): keeps skip entry for full offerSkipMinutes, logs act and courier, rethrows original error', async () => {
      const errorSpy = jest.spyOn((eventService as any).logger, 'error').mockImplementation(() => {})
      const writeErr = new Error('Connection dropped after commit on handBack')
      deliveryRepository.updateIfMatches.mockRejectedValueOnce(writeErr)
      deliveryRepository.isRiderOnDelivery.mockResolvedValueOnce(false)

      await expect(eventService.handBack(deliveryId, courierA, EnumDeliveryStatus.ACCEPTED)).rejects.toBe(writeErr)

      expect(deliveryRepository.isRiderOnDelivery).toHaveBeenCalledTimes(1)
      expect(deliveryRepository.isRiderOnDelivery).toHaveBeenCalledWith(deliveryId, courierA)
      expect(fakeCache.removeMember).not.toHaveBeenCalled()

      const claim = fakeCache.addWithOwnExpiry.mock.calls[0]![1]
      expect(fakeCache.rawMembersFor(skipKey)).toEqual([claim])
      expect(fakeCache.scoreFor(skipKey, claim)).toBe(expectedSkipEndsAtMs)
      expect(await getRejectedCourierIds(fakeCache as unknown as CacheService, deliveryId)).toEqual([courierA])

      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('hand back'))
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining(courierA))
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining(deliveryId))
    })

    test('not landed (isRiderOnDelivery resolves true): takes back claim and rethrows original error', async () => {
      const errorSpy = jest.spyOn((eventService as any).logger, 'error').mockImplementation(() => {})
      const writeErr = new Error('DB deadlock on handBack')
      deliveryRepository.updateIfMatches.mockRejectedValueOnce(writeErr)
      deliveryRepository.isRiderOnDelivery.mockResolvedValueOnce(true)

      await expect(eventService.handBack(deliveryId, courierA, EnumDeliveryStatus.ACCEPTED)).rejects.toBe(writeErr)

      expect(deliveryRepository.isRiderOnDelivery).toHaveBeenCalledTimes(1)
      expect(deliveryRepository.isRiderOnDelivery).toHaveBeenCalledWith(deliveryId, courierA)

      const claim = fakeCache.addWithOwnExpiry.mock.calls[0]![1]
      expect(fakeCache.removeMember).toHaveBeenCalledTimes(1)
      expect(fakeCache.removeMember).toHaveBeenCalledWith(skipKey, claim)
      expect(fakeCache.rawMembersFor(skipKey)).toEqual([])
      expect(errorSpy).not.toHaveBeenCalled()
    })

    test('read rejects (isRiderOnDelivery rejects): takes back claim and rethrows original write error, not read error', async () => {
      const errorSpy = jest.spyOn((eventService as any).logger, 'error').mockImplementation(() => {})
      const writeErr = new Error('Original write error on handBack')
      const readErr = new Error('Read failed after handBack write error')
      deliveryRepository.updateIfMatches.mockRejectedValueOnce(writeErr)
      deliveryRepository.isRiderOnDelivery.mockRejectedValueOnce(readErr)

      await expect(eventService.handBack(deliveryId, courierA, EnumDeliveryStatus.ACCEPTED)).rejects.toBe(writeErr)

      expect(deliveryRepository.isRiderOnDelivery).toHaveBeenCalledTimes(1)
      expect(deliveryRepository.isRiderOnDelivery).toHaveBeenCalledWith(deliveryId, courierA)

      const claim = fakeCache.addWithOwnExpiry.mock.calls[0]![1]
      expect(fakeCache.removeMember).toHaveBeenCalledTimes(1)
      expect(fakeCache.removeMember).toHaveBeenCalledWith(skipKey, claim)
      expect(fakeCache.rawMembersFor(skipKey)).toEqual([])
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining(`Could not read delivery ${deliveryId}`))
    })

    test('no throw (lost write): returns false, never calls isRiderOnDelivery, takes back claim', async () => {
      deliveryRepository.updateIfMatches.mockResolvedValueOnce(false)

      await expect(eventService.handBack(deliveryId, courierA, EnumDeliveryStatus.ACCEPTED)).resolves.toBe(false)

      expect(deliveryRepository.isRiderOnDelivery).not.toHaveBeenCalled()
      const claim = fakeCache.addWithOwnExpiry.mock.calls[0]![1]
      expect(fakeCache.removeMember).toHaveBeenCalledTimes(1)
      expect(fakeCache.removeMember).toHaveBeenCalledWith(skipKey, claim)
      expect(fakeCache.rawMembersFor(skipKey)).toEqual([])
    })

    test('no throw (winning write): returns true, never calls isRiderOnDelivery, keeps entry and emits HANDED_BACK', async () => {
      await expect(eventService.handBack(deliveryId, courierA, EnumDeliveryStatus.ACCEPTED)).resolves.toBe(true)

      expect(deliveryRepository.isRiderOnDelivery).not.toHaveBeenCalled()
      expect(fakeCache.removeMember).not.toHaveBeenCalled()
      const claim = fakeCache.addWithOwnExpiry.mock.calls[0]![1]
      expect(fakeCache.rawMembersFor(skipKey)).toEqual([claim])
      expect(
        savedEvents.filter((e) => e.type === EnumDeliveryEventType.HANDED_BACK && e.transitionSuccessful === true)
      ).toHaveLength(1)
    })
  })

  // =========================================================================
  // Site 5: leaveWait — DeliveryEventService.leaveWait
  // =========================================================================
  describe('Site 5: leaveWait (DeliveryEventService.leaveWait)', () => {
    const occurredAt = new Date(baseNowMs)
    let heldDelivery: DeliveryEntity

    beforeEach(() => {
      heldDelivery = seedHeldDelivery(EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION)
    })

    test('landed (isRiderOnDelivery resolves false): keeps skip entry for full offerSkipMinutes, logs act and courier, rethrows original error', async () => {
      const errorSpy = jest.spyOn((eventService as any).logger, 'error').mockImplementation(() => {})
      const writeErr = new Error('Connection dropped after commit on leaveWait')
      deliveryRepository.updateIfMatches.mockRejectedValueOnce(writeErr)
      deliveryRepository.isRiderOnDelivery.mockResolvedValueOnce(false)

      await expect(eventService.leaveWait(heldDelivery, courierA, occurredAt)).rejects.toBe(writeErr)

      expect(deliveryRepository.isRiderOnDelivery).toHaveBeenCalledTimes(1)
      expect(deliveryRepository.isRiderOnDelivery).toHaveBeenCalledWith(deliveryId, courierA)
      expect(fakeCache.removeMember).not.toHaveBeenCalled()

      const claim = fakeCache.addWithOwnExpiry.mock.calls[0]![1]
      expect(fakeCache.rawMembersFor(skipKey)).toEqual([claim])
      expect(fakeCache.scoreFor(skipKey, claim)).toBe(expectedSkipEndsAtMs)
      expect(await getRejectedCourierIds(fakeCache as unknown as CacheService, deliveryId)).toEqual([courierA])

      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('leave wait'))
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining(courierA))
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining(deliveryId))
    })

    test('not landed (isRiderOnDelivery resolves true): takes back claim and rethrows original error', async () => {
      const errorSpy = jest.spyOn((eventService as any).logger, 'error').mockImplementation(() => {})
      const writeErr = new Error('DB deadlock on leaveWait')
      deliveryRepository.updateIfMatches.mockRejectedValueOnce(writeErr)
      deliveryRepository.isRiderOnDelivery.mockResolvedValueOnce(true)

      await expect(eventService.leaveWait(heldDelivery, courierA, occurredAt)).rejects.toBe(writeErr)

      expect(deliveryRepository.isRiderOnDelivery).toHaveBeenCalledTimes(1)
      expect(deliveryRepository.isRiderOnDelivery).toHaveBeenCalledWith(deliveryId, courierA)

      const claim = fakeCache.addWithOwnExpiry.mock.calls[0]![1]
      expect(fakeCache.removeMember).toHaveBeenCalledTimes(1)
      expect(fakeCache.removeMember).toHaveBeenCalledWith(skipKey, claim)
      expect(fakeCache.rawMembersFor(skipKey)).toEqual([])
      expect(errorSpy).not.toHaveBeenCalled()
    })

    test('read rejects (isRiderOnDelivery rejects): takes back claim and rethrows original write error, not read error', async () => {
      const errorSpy = jest.spyOn((eventService as any).logger, 'error').mockImplementation(() => {})
      const writeErr = new Error('Original write error on leaveWait')
      const readErr = new Error('Read failed after leaveWait write error')
      deliveryRepository.updateIfMatches.mockRejectedValueOnce(writeErr)
      deliveryRepository.isRiderOnDelivery.mockRejectedValueOnce(readErr)

      await expect(eventService.leaveWait(heldDelivery, courierA, occurredAt)).rejects.toBe(writeErr)

      expect(deliveryRepository.isRiderOnDelivery).toHaveBeenCalledTimes(1)
      expect(deliveryRepository.isRiderOnDelivery).toHaveBeenCalledWith(deliveryId, courierA)

      const claim = fakeCache.addWithOwnExpiry.mock.calls[0]![1]
      expect(fakeCache.removeMember).toHaveBeenCalledTimes(1)
      expect(fakeCache.removeMember).toHaveBeenCalledWith(skipKey, claim)
      expect(fakeCache.rawMembersFor(skipKey)).toEqual([])
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining(`Could not read delivery ${deliveryId}`))
    })

    test('no throw (lost write): returns false, never calls isRiderOnDelivery, takes back claim', async () => {
      deliveryRepository.updateIfMatches.mockResolvedValueOnce(false)

      await expect(eventService.leaveWait(heldDelivery, courierA, occurredAt)).resolves.toBe(false)

      expect(deliveryRepository.isRiderOnDelivery).not.toHaveBeenCalled()
      const claim = fakeCache.addWithOwnExpiry.mock.calls[0]![1]
      expect(fakeCache.removeMember).toHaveBeenCalledTimes(1)
      expect(fakeCache.removeMember).toHaveBeenCalledWith(skipKey, claim)
      expect(fakeCache.rawMembersFor(skipKey)).toEqual([])
    })

    test('no throw (winning write): returns true, never calls isRiderOnDelivery, keeps entry and emits WAIT_UNDISPATCHED', async () => {
      await expect(eventService.leaveWait(heldDelivery, courierA, occurredAt)).resolves.toBe(true)

      expect(deliveryRepository.isRiderOnDelivery).not.toHaveBeenCalled()
      expect(fakeCache.removeMember).not.toHaveBeenCalled()
      const claim = fakeCache.addWithOwnExpiry.mock.calls[0]![1]
      expect(fakeCache.rawMembersFor(skipKey)).toEqual([claim])
      expect(
        savedEvents.filter((e) => e.type === EnumDeliveryEventType.WAIT_UNDISPATCHED && e.transitionSuccessful === true)
      ).toHaveLength(1)
    })
  })

  // =========================================================================
  // Site 6: removeRiderBeforePickup — DeliveryEventService.removeRiderBeforePickup
  // =========================================================================
  describe('Site 6: removeRiderBeforePickup (DeliveryEventService.removeRiderBeforePickup)', () => {
    let heldDelivery: DeliveryEntity

    beforeEach(() => {
      heldDelivery = seedHeldDelivery(EnumDeliveryStatus.ACCEPTED)
    })

    test('landed (isRiderOnDelivery resolves false): keeps skip entry for full offerSkipMinutes, logs act and courier, rethrows original error', async () => {
      const errorSpy = jest.spyOn((eventService as any).logger, 'error').mockImplementation(() => {})
      const writeErr = new Error('Connection dropped after commit on removeRiderBeforePickup')
      deliveryRepository.updateIfMatches.mockRejectedValueOnce(writeErr)
      deliveryRepository.isRiderOnDelivery.mockResolvedValueOnce(false)

      await expect(eventService.removeRiderBeforePickup(heldDelivery, courierA, 'Flat tyre')).rejects.toBe(writeErr)

      expect(deliveryRepository.isRiderOnDelivery).toHaveBeenCalledTimes(1)
      expect(deliveryRepository.isRiderOnDelivery).toHaveBeenCalledWith(deliveryId, courierA)
      expect(fakeCache.removeMember).not.toHaveBeenCalled()

      const claim = fakeCache.addWithOwnExpiry.mock.calls[0]![1]
      expect(fakeCache.rawMembersFor(skipKey)).toEqual([claim])
      expect(fakeCache.scoreFor(skipKey, claim)).toBe(expectedSkipEndsAtMs)
      expect(await getRejectedCourierIds(fakeCache as unknown as CacheService, deliveryId)).toEqual([courierA])

      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('removal'))
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining(courierA))
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining(deliveryId))
    })

    test('not landed (isRiderOnDelivery resolves true): takes back claim and rethrows original error', async () => {
      const errorSpy = jest.spyOn((eventService as any).logger, 'error').mockImplementation(() => {})
      const writeErr = new Error('DB deadlock on removeRiderBeforePickup')
      deliveryRepository.updateIfMatches.mockRejectedValueOnce(writeErr)
      deliveryRepository.isRiderOnDelivery.mockResolvedValueOnce(true)

      await expect(eventService.removeRiderBeforePickup(heldDelivery, courierA, 'Flat tyre')).rejects.toBe(writeErr)

      expect(deliveryRepository.isRiderOnDelivery).toHaveBeenCalledTimes(1)
      expect(deliveryRepository.isRiderOnDelivery).toHaveBeenCalledWith(deliveryId, courierA)

      const claim = fakeCache.addWithOwnExpiry.mock.calls[0]![1]
      expect(fakeCache.removeMember).toHaveBeenCalledTimes(1)
      expect(fakeCache.removeMember).toHaveBeenCalledWith(skipKey, claim)
      expect(fakeCache.rawMembersFor(skipKey)).toEqual([])
      expect(errorSpy).not.toHaveBeenCalled()
    })

    test('read rejects (isRiderOnDelivery rejects): takes back claim and rethrows original write error, not read error', async () => {
      const errorSpy = jest.spyOn((eventService as any).logger, 'error').mockImplementation(() => {})
      const writeErr = new Error('Original write error on removeRiderBeforePickup')
      const readErr = new Error('Read failed after removeRiderBeforePickup write error')
      deliveryRepository.updateIfMatches.mockRejectedValueOnce(writeErr)
      deliveryRepository.isRiderOnDelivery.mockRejectedValueOnce(readErr)

      await expect(eventService.removeRiderBeforePickup(heldDelivery, courierA, 'Flat tyre')).rejects.toBe(writeErr)

      expect(deliveryRepository.isRiderOnDelivery).toHaveBeenCalledTimes(1)
      expect(deliveryRepository.isRiderOnDelivery).toHaveBeenCalledWith(deliveryId, courierA)

      const claim = fakeCache.addWithOwnExpiry.mock.calls[0]![1]
      expect(fakeCache.removeMember).toHaveBeenCalledTimes(1)
      expect(fakeCache.removeMember).toHaveBeenCalledWith(skipKey, claim)
      expect(fakeCache.rawMembersFor(skipKey)).toEqual([])
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining(`Could not read delivery ${deliveryId}`))
    })

    test('no throw (lost write): returns null, never calls isRiderOnDelivery, takes back claim', async () => {
      deliveryRepository.updateIfMatches.mockResolvedValueOnce(false)

      await expect(eventService.removeRiderBeforePickup(heldDelivery, courierA, 'Flat tyre')).resolves.toBeNull()

      expect(deliveryRepository.isRiderOnDelivery).not.toHaveBeenCalled()
      const claim = fakeCache.addWithOwnExpiry.mock.calls[0]![1]
      expect(fakeCache.removeMember).toHaveBeenCalledTimes(1)
      expect(fakeCache.removeMember).toHaveBeenCalledWith(skipKey, claim)
      expect(fakeCache.rawMembersFor(skipKey)).toEqual([])
    })

    test('no throw (winning write): returns REMOVAL_APPROVED event, never calls isRiderOnDelivery, keeps entry', async () => {
      const event = await eventService.removeRiderBeforePickup(heldDelivery, courierA, 'Flat tyre')

      expect(event?.type).toBe(EnumDeliveryEventType.REMOVAL_APPROVED)
      expect(deliveryRepository.isRiderOnDelivery).not.toHaveBeenCalled()
      expect(fakeCache.removeMember).not.toHaveBeenCalled()
      const claim = fakeCache.addWithOwnExpiry.mock.calls[0]![1]
      expect(fakeCache.rawMembersFor(skipKey)).toEqual([claim])
      expect(
        savedEvents.filter((e) => e.type === EnumDeliveryEventType.REMOVAL_APPROVED && e.transitionSuccessful === true)
      ).toHaveLength(1)
    })
  })

  // =========================================================================
  // Edge cases shared by both helpers
  // =========================================================================
  describe('Edge cases: skipped claim and failed take-back', () => {
    test('when skip-list add failed (claim is null) and write throws, neither isRiderOnDelivery nor removeMember is called and original error is rethrown', async () => {
      jest.spyOn((domainService as any).logger, 'error').mockImplementation(() => {})
      fakeCache.addWithOwnExpiry.mockRejectedValueOnce(new Error('Redis down during add'))
      const writeErr = new Error('DB down on rejectDelivery')
      deliveryRepository.updateIfMatches.mockRejectedValueOnce(writeErr)

      await expect(domainService.rejectDelivery(deliveryId, courierA)).rejects.toBe(writeErr)

      expect(deliveryRepository.isRiderOnDelivery).not.toHaveBeenCalled()
      expect(fakeCache.removeMember).not.toHaveBeenCalled()
    })

    test('when not landed (isRiderOnDelivery resolves true) and removeMember rejects, undo failure is logged and original write error is still rethrown', async () => {
      const errorSpy = jest.spyOn((eventService as any).logger, 'error').mockImplementation(() => {})
      const writeErr = new Error('DB down on handBack')
      deliveryRepository.updateIfMatches.mockRejectedValueOnce(writeErr)
      deliveryRepository.isRiderOnDelivery.mockResolvedValueOnce(true)
      fakeCache.removeMember.mockRejectedValueOnce(new Error('Redis down during take-back'))

      await expect(eventService.handBack(deliveryId, courierA, EnumDeliveryStatus.ACCEPTED)).rejects.toBe(writeErr)

      expect(deliveryRepository.isRiderOnDelivery).toHaveBeenCalledWith(deliveryId, courierA)
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining(`Could not take courier ${courierA} back off the skip list of ${deliveryId}`)
      )
    })
  })
})

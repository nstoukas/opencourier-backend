import * as fs from 'fs'
import * as path from 'path'
import { ConflictException } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { EventEmitter2 } from '@nestjs/event-emitter'
import {
  EnumDeliveryEventSource,
  EnumDeliveryEventType,
  EnumDeliveryStatus,
  EnumEventActor,
  Prisma,
} from '@prisma/types'
import { DeliveryDomainService } from 'src/domains/delivery/delivery.domain.service'
import { DeliveryEntity } from 'src/domains/delivery/entities/delivery.entity'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { BullMQService } from 'src/integrations/bullMQ/bullMQ.service'
import { CourierCompensationRepository } from 'src/persistence/repositories/courier-compensation.repository'
import { CourierRepository } from 'src/persistence/repositories/courier.repository'
import { DeliveryEventRepository } from 'src/persistence/repositories/delivery-event.repository'
import { DeliveryRepository } from 'src/persistence/repositories/delivery.repository'
import { CantUpdateDeliveryStatusError, OfferHasEndedException } from 'src/errors'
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

// In-memory fake CacheService that stores sorted-set members and their end timestamps (ms),
// mirroring the Redis Lua script semantics without mocks hiding member names.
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
  // key -> Map<member, endsAtMs>
  const sets = new Map<string, Map<string, number>>()

  const addWithOwnExpiry = jest.fn(
    async (key: string, member: string, nowMs: number, endsAtMs: number): Promise<void> => {
      const entries = sets.get(key) ?? new Map<string, number>()
      // Mirror ZREMRANGEBYSCORE KEYS[1] -inf now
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

function listNonTestTsFiles(dir: string): string[] {
  const out: string[] = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      out.push(...listNonTestTsFiles(full))
    } else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.spec.ts')) {
      out.push(full)
    }
  }
  return out
}

// Spec 0060 (row 189): A withdraw or expiry racing a decline keeps the winner's skip entry.
// Covers AC-2, AC-4, AC-5, AC-6, AC-7 with a shared in-memory delivery store and fake sorted-set cache.
describe('Spec 0060: Skip list entry survives races, thrown writes clean up, and no bare-id removal remains', () => {
  const deliveryId = 'del-race-0060'
  const courierA = 'courier-A'
  const courierB = 'courier-B'
  const skipKey = CacheHelpers.getDeliveryRejectedCouriersKey(deliveryId)
  const baseNowMs = new Date('2026-12-02T12:00:00.000Z').getTime()
  const offeredAt = new Date('2026-12-02T11:59:30.000Z')
  const offerExpiresAt = new Date('2026-12-02T11:59:50.000Z') // already past baseNowMs so expiry can run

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

  function seedOpenOffer(): void {
    deliveries.set(deliveryId, {
      id: deliveryId,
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
    })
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
      // Row 196: re-read after a thrown conditional write checks whether the rider is still on the delivery.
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
      // Spec 0063: default false ("not committed") so thrown-write tests exercise the rollback catch path cleanly.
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
        getOfferSkipMinutes: jest.fn().mockResolvedValue(20),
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
    jest.restoreAllMocks()
  })

  // =========================================================================
  // AC-2 & AC-6: Service pair races with shared in-memory fake CacheService
  // =========================================================================
  describe('AC-2 & AC-6: service pair races (withdraw vs decline, expiry vs decline)', () => {
    test('(a) withdraw racing decline where decline wins: rider stays skipped, only decline claim remains, REJECTED written and no OFFER_WITHDRAWN', async () => {
      // Interleave deterministically: pause withdraw right after it adds its skip entry,
      // let the rider's decline add its own entry and WIN updateIfMatches, then let withdraw lose and undo.
      const winnerNowMs = baseNowMs + 1_000
      const baseAdd = fakeCache.addWithOwnExpiry.getMockImplementation()!
      let withdrawAdded = false
      fakeCache.addWithOwnExpiry.mockImplementation(async (key, member, nowMs, endsAtMs) => {
        await baseAdd(key, member, nowMs, endsAtMs)
        if (!withdrawAdded) {
          withdrawAdded = true
          // Advance the clock so the winner's skip score is distinct from the loser's add time.
          dateNowSpy.mockReturnValue(winnerNowMs)
          // Decline runs and wins the conditional write while withdraw is in flight
          await domainService.rejectDelivery(deliveryId, courierA)
        }
      })

      await expect(
        eventService.withdrawOfferAsAdmin({
          deliveryId,
          courierId: courierA,
          offeredAt,
          admin: 'nikos@coop.gr',
          note: null,
        })
      ).rejects.toThrow(ConflictException)

      // Both acts added their own distinct claims
      expect(fakeCache.addWithOwnExpiry).toHaveBeenCalledTimes(2)
      const withdrawClaim = fakeCache.addWithOwnExpiry.mock.calls[0]![1]
      const declineClaim = fakeCache.addWithOwnExpiry.mock.calls[1]![1]
      expect(withdrawClaim).not.toBe(declineClaim)

      // Rider is STILL skipped via the winning decline's entry for the full offerSkipMinutes (20 min)
      expect(await getRejectedCourierIds(fakeCache as unknown as CacheService, deliveryId)).toEqual([courierA])
      // Withdraw took back ONLY its own claim (catches a bug that removes bare courierId instead of the claim!)
      expect(fakeCache.rawMembersFor(skipKey)).toEqual([declineClaim])
      expect(fakeCache.scoreFor(skipKey, declineClaim)).toBe(winnerNowMs + 20 * 60_000)
      expect(fakeCache.scoreFor(skipKey, withdrawClaim)).toBeUndefined()

      // AC-6: Audit trail has REJECTED from the winner and NO OFFER_WITHDRAWN from the loser
      expect(savedEvents.filter((e) => e.type === EnumDeliveryEventType.REJECTED)).toHaveLength(1)
      expect(savedEvents.filter((e) => e.type === EnumDeliveryEventType.OFFER_WITHDRAWN)).toHaveLength(0)
    })

    test('(a-reverse) withdraw racing decline where withdraw wins: rider stays skipped, only withdraw claim remains, OFFER_WITHDRAWN written and no REJECTED', async () => {
      const winnerNowMs = baseNowMs + 1_000
      const baseAdd = fakeCache.addWithOwnExpiry.getMockImplementation()!
      let declineAdded = false
      fakeCache.addWithOwnExpiry.mockImplementation(async (key, member, nowMs, endsAtMs) => {
        await baseAdd(key, member, nowMs, endsAtMs)
        if (!declineAdded) {
          declineAdded = true
          dateNowSpy.mockReturnValue(winnerNowMs)
          // Withdraw runs and wins while decline is between skip-list add and conditional write
          await eventService.withdrawOfferAsAdmin({
            deliveryId,
            courierId: courierA,
            offeredAt,
            admin: 'nikos@coop.gr',
            note: 'No signal',
          })
        }
      })

      await expect(domainService.rejectDelivery(deliveryId, courierA)).rejects.toThrow(OfferHasEndedException)

      const declineClaim = fakeCache.addWithOwnExpiry.mock.calls[0]![1]
      const withdrawClaim = fakeCache.addWithOwnExpiry.mock.calls[1]![1]
      expect(declineClaim).not.toBe(withdrawClaim)

      // Rider stays skipped via withdraw's claim for the full offerSkipMinutes (20 min), and decline's own claim is gone
      expect(await getRejectedCourierIds(fakeCache as unknown as CacheService, deliveryId)).toEqual([courierA])
      expect(fakeCache.rawMembersFor(skipKey)).toEqual([withdrawClaim])
      expect(fakeCache.scoreFor(skipKey, withdrawClaim)).toBe(winnerNowMs + 20 * 60_000)
      expect(fakeCache.scoreFor(skipKey, declineClaim)).toBeUndefined()

      // AC-6: OFFER_WITHDRAWN written, no REJECTED
      expect(savedEvents.filter((e) => e.type === EnumDeliveryEventType.OFFER_WITHDRAWN)).toHaveLength(1)
      expect(savedEvents.filter((e) => e.type === EnumDeliveryEventType.REJECTED)).toHaveLength(0)
    })

    test('(b) expiry racing decline where decline wins: rider stays skipped, only decline claim remains, REJECTED written and no OFFER_EXPIRED', async () => {
      const winnerNowMs = baseNowMs + 1_000
      const baseAdd = fakeCache.addWithOwnExpiry.getMockImplementation()!
      let expiryAdded = false
      fakeCache.addWithOwnExpiry.mockImplementation(async (key, member, nowMs, endsAtMs) => {
        await baseAdd(key, member, nowMs, endsAtMs)
        if (!expiryAdded) {
          expiryAdded = true
          dateNowSpy.mockReturnValue(winnerNowMs)
          // Decline lands and wins before expiry's updateIfMatches runs
          await domainService.rejectDelivery(deliveryId, courierA)
        }
      })

      await eventService.handleOfferExpiryJob({
        deliveryId,
        courierId: courierA,
        offeredAt: offeredAt.toISOString(),
      })

      expect(fakeCache.addWithOwnExpiry).toHaveBeenCalledTimes(2)
      const expiryClaim = fakeCache.addWithOwnExpiry.mock.calls[0]![1]
      const declineClaim = fakeCache.addWithOwnExpiry.mock.calls[1]![1]
      expect(expiryClaim).not.toBe(declineClaim)

      // Rider is STILL skipped for the full offerSkipMinutes (20 min), and only the decline's entry remains
      expect(await getRejectedCourierIds(fakeCache as unknown as CacheService, deliveryId)).toEqual([courierA])
      expect(fakeCache.rawMembersFor(skipKey)).toEqual([declineClaim])
      expect(fakeCache.scoreFor(skipKey, declineClaim)).toBe(winnerNowMs + 20 * 60_000)
      expect(fakeCache.scoreFor(skipKey, expiryClaim)).toBeUndefined()

      // AC-6: REJECTED written, no OFFER_EXPIRED
      expect(savedEvents.filter((e) => e.type === EnumDeliveryEventType.REJECTED)).toHaveLength(1)
      expect(savedEvents.filter((e) => e.type === EnumDeliveryEventType.OFFER_EXPIRED)).toHaveLength(0)
    })

    test('(b-reverse) expiry racing decline where expiry wins: rider stays skipped, only expiry claim remains, OFFER_EXPIRED written and no REJECTED', async () => {
      const winnerNowMs = baseNowMs + 1_000
      const baseAdd = fakeCache.addWithOwnExpiry.getMockImplementation()!
      let declineAdded = false
      fakeCache.addWithOwnExpiry.mockImplementation(async (key, member, nowMs, endsAtMs) => {
        await baseAdd(key, member, nowMs, endsAtMs)
        if (!declineAdded) {
          declineAdded = true
          dateNowSpy.mockReturnValue(winnerNowMs)
          // Expiry job runs and wins the conditional write while decline is in flight
          await eventService.handleOfferExpiryJob({
            deliveryId,
            courierId: courierA,
            offeredAt: offeredAt.toISOString(),
          })
        }
      })

      await expect(domainService.rejectDelivery(deliveryId, courierA)).rejects.toThrow(OfferHasEndedException)

      expect(fakeCache.addWithOwnExpiry).toHaveBeenCalledTimes(2)
      const declineClaim = fakeCache.addWithOwnExpiry.mock.calls[0]![1]
      const expiryClaim = fakeCache.addWithOwnExpiry.mock.calls[1]![1]
      expect(declineClaim).not.toBe(expiryClaim)

      // Rider is STILL skipped for the full offerSkipMinutes (20 min), and only the expiry's entry remains
      expect(await getRejectedCourierIds(fakeCache as unknown as CacheService, deliveryId)).toEqual([courierA])
      expect(fakeCache.rawMembersFor(skipKey)).toEqual([expiryClaim])
      expect(fakeCache.scoreFor(skipKey, expiryClaim)).toBe(winnerNowMs + 20 * 60_000)
      expect(fakeCache.scoreFor(skipKey, declineClaim)).toBeUndefined()

      // AC-6: OFFER_EXPIRED written, no REJECTED
      expect(savedEvents.filter((e) => e.type === EnumDeliveryEventType.OFFER_EXPIRED)).toHaveLength(1)
      expect(savedEvents.filter((e) => e.type === EnumDeliveryEventType.REJECTED)).toHaveLength(0)
    })
  })

  // =========================================================================
  // AC-2 & AC-4: declineStack per-member skip list take-back on lost or thrown writes
  // =========================================================================
  describe('AC-2 & AC-4: declineStack takes back only failed/lost member claims and keeps succeeded members', () => {
    const stackGroupId = 'grp-stack-0060'
    const member1Id = 'del-stack-1'
    const member2Id = 'del-stack-2'
    const skipKey1 = CacheHelpers.getDeliveryRejectedCouriersKey(member1Id)
    const skipKey2 = CacheHelpers.getDeliveryRejectedCouriersKey(member2Id)

    function seedOpenStack(): [DeliveryEntity, DeliveryEntity] {
      const makeMember = (id: string, stopSequence: number): StoredDelivery => ({
        id,
        partnerId: 'partner-1',
        status: EnumDeliveryStatus.ASSIGNING_COURIER,
        courierId: null,
        matchedCourierId: courierA,
        offeredAt,
        offerExpiresAt,
        offerGroupId: stackGroupId,
        stopSequence,
        acceptedAt: null,
        handBackUntil: null,
        arrivedAtPickupAt: null,
        undispatchedAt: null,
        totalCompensation: 500,
        currencyCode: 'EUR',
      })
      const row1 = makeMember(member1Id, 1)
      const row2 = makeMember(member2Id, 2)
      deliveries.set(member1Id, row1)
      deliveries.set(member2Id, row2)
      const entity1 = new DeliveryEntity(row1 as any)
      const entity2 = new DeliveryEntity(row2 as any)
      deliveryRepository.findOpenGroupMembers.mockResolvedValue([entity1, entity2])
      return [entity1, entity2]
    }

    test('(a & c) when one member conditional write returns false (racing withdraw won it), takes back only that member claim, keeps the other act entry, and keeps the succeeded member entry', async () => {
      const [member1] = seedOpenStack()
      const winnerNowMs = baseNowMs + 1_000

      // Interleave on member2's skip-list add: an admin withdraws member2 before declineStack's
      // updateIfMatches runs on member2, so member2's write returns false while member1's succeeded.
      const baseAdd = fakeCache.addWithOwnExpiry.getMockImplementation()!
      let member2DeclineAdded = false
      fakeCache.addWithOwnExpiry.mockImplementation(async (key, member, nowMs, endsAtMs) => {
        await baseAdd(key, member, nowMs, endsAtMs)
        if (key === skipKey2 && !member2DeclineAdded) {
          member2DeclineAdded = true
          dateNowSpy.mockReturnValue(winnerNowMs)
          await eventService.withdrawOfferAsAdmin({
            deliveryId: member2Id,
            courierId: courierA,
            offeredAt,
            admin: 'nikos@coop.gr',
            note: 'Withdrawn during stack decline',
          })
        }
      })

      await eventService.declineStack(member1, courierA)

      // Three adds total: member1 (decline), member2 (decline), member2 (withdraw)
      expect(fakeCache.addWithOwnExpiry).toHaveBeenCalledTimes(3)
      const member1Claim = fakeCache.addWithOwnExpiry.mock.calls[0]![1]
      const member2DeclineClaim = fakeCache.addWithOwnExpiry.mock.calls[1]![1]
      const member2WithdrawClaim = fakeCache.addWithOwnExpiry.mock.calls[2]![1]
      expect(member2DeclineClaim).not.toBe(member2WithdrawClaim)

      // (a) Lost member2: ONLY declineStack's own claim was taken back; withdraw's entry stays for full 20 min
      expect(fakeCache.removeMember).toHaveBeenCalledTimes(1)
      expect(fakeCache.removeMember).toHaveBeenCalledWith(skipKey2, member2DeclineClaim)
      expect(fakeCache.rawMembersFor(skipKey2)).toEqual([member2WithdrawClaim])
      expect(fakeCache.scoreFor(skipKey2, member2WithdrawClaim)).toBe(winnerNowMs + 20 * 60_000)
      expect(await getRejectedCourierIds(fakeCache as unknown as CacheService, member2Id)).toEqual([courierA])

      // (c) Succeeded member1: keeps its own skip entry for full 20 min
      expect(fakeCache.rawMembersFor(skipKey1)).toEqual([member1Claim])
      expect(fakeCache.scoreFor(skipKey1, member1Claim)).toBe(baseNowMs + 20 * 60_000)
      expect(await getRejectedCourierIds(fakeCache as unknown as CacheService, member1Id)).toEqual([courierA])

      // Audit events: REJECTED for member1 only, OFFER_WITHDRAWN for member2 only
      expect(
        savedEvents.filter((e) => e.deliveryId === member1Id && e.type === EnumDeliveryEventType.REJECTED)
      ).toHaveLength(1)
      expect(
        savedEvents.filter((e) => e.deliveryId === member2Id && e.type === EnumDeliveryEventType.REJECTED)
      ).toHaveLength(0)
      expect(
        savedEvents.filter((e) => e.deliveryId === member2Id && e.type === EnumDeliveryEventType.OFFER_WITHDRAWN)
      ).toHaveLength(1)
    })

    test('(a & c) when the declined delivery itself loses its conditional write (no other skip entry), takes back its claim, keeps the partner entry, and throws OfferHasEndedException', async () => {
      const [member1] = seedOpenStack()

      // Simulate member1 already accepted/ended elsewhere (no skip entry written for it) before updateIfMatches
      const baseUpdate = deliveryRepository.updateIfMatches.getMockImplementation()!
      deliveryRepository.updateIfMatches.mockImplementation(
        async (id: string, where: Record<string, unknown>, data: Record<string, unknown>) => {
          if (id === member1Id) return false
          return baseUpdate(id, where, data)
        }
      )

      await expect(eventService.declineStack(member1, courierA)).rejects.toThrow(OfferHasEndedException)

      const member1Claim = fakeCache.addWithOwnExpiry.mock.calls[0]![1]
      const member2Claim = fakeCache.addWithOwnExpiry.mock.calls[1]![1]

      // member1 lost its write -> its own claim is taken back, leaving skipKey1 empty
      expect(fakeCache.removeMember).toHaveBeenCalledTimes(1)
      expect(fakeCache.removeMember).toHaveBeenCalledWith(skipKey1, member1Claim)
      expect(fakeCache.rawMembersFor(skipKey1)).toEqual([])
      expect(await getRejectedCourierIds(fakeCache as unknown as CacheService, member1Id)).toEqual([])

      // member2 succeeded -> keeps its entry and emits REJECTED
      expect(fakeCache.rawMembersFor(skipKey2)).toEqual([member2Claim])
      expect(fakeCache.scoreFor(skipKey2, member2Claim)).toBe(baseNowMs + 20 * 60_000)
      expect(await getRejectedCourierIds(fakeCache as unknown as CacheService, member2Id)).toEqual([courierA])
      expect(
        savedEvents.filter((e) => e.deliveryId === member2Id && e.type === EnumDeliveryEventType.REJECTED)
      ).toHaveLength(1)
    })

    // Spec 0062 (AC-6): when the second member throws while the tapped member succeeded, declineStack takes back
    // only the thrown member's claim, runs the succeeded member's follow-up, logs the failure, and resolves (error
    // is rethrown only when the tapped delivery itself did not end).
    test('(b & c) when the non-tapped second member write throws, takes back only its claim (keeping prior and succeeded entries), logs, and resolves (spec 0062 AC-6)', async () => {
      const [member1] = seedOpenStack()
      const errorSpy = jest.spyOn((eventService as any).logger, 'error').mockImplementation(() => {})

      // Earlier act already wrote a skip entry for courierA on member2
      const priorMember2Claim = await addCourierToRejectedList(
        fakeCache as unknown as CacheService,
        member2Id,
        courierA,
        1200
      )
      fakeCache.addWithOwnExpiry.mockClear()

      const dbErr = new Error('DB deadlock during declineStack')
      const baseUpdate = deliveryRepository.updateIfMatches.getMockImplementation()!
      deliveryRepository.updateIfMatches.mockImplementation(
        async (id: string, where: Record<string, unknown>, data: Record<string, unknown>) => {
          if (id === member2Id) throw dbErr
          return baseUpdate(id, where, data)
        }
      )

      // Tapped member1 succeeded, so declineStack resolves and logs member2's failure
      await expect(eventService.declineStack(member1, courierA)).resolves.toBeUndefined()

      expect(fakeCache.addWithOwnExpiry).toHaveBeenCalledTimes(2)
      const member1Claim = fakeCache.addWithOwnExpiry.mock.calls[0]![1]
      const member2DeclineClaim = fakeCache.addWithOwnExpiry.mock.calls[1]![1]
      expect(member2DeclineClaim).not.toBe(priorMember2Claim)

      // (b) Thrown member2: only its own claim is taken back; prior entry stays intact
      expect(fakeCache.removeMember).toHaveBeenCalledTimes(1)
      expect(fakeCache.removeMember).toHaveBeenCalledWith(skipKey2, member2DeclineClaim)
      expect(fakeCache.rawMembersFor(skipKey2)).toEqual([priorMember2Claim])
      expect(await getRejectedCourierIds(fakeCache as unknown as CacheService, member2Id)).toEqual([courierA])

      // (c) Succeeded member1: keeps its skip entry and got its REJECTED row
      expect(fakeCache.rawMembersFor(skipKey1)).toEqual([member1Claim])
      expect(fakeCache.scoreFor(skipKey1, member1Claim)).toBe(baseNowMs + 20 * 60_000)
      expect(await getRejectedCourierIds(fakeCache as unknown as CacheService, member1Id)).toEqual([courierA])
      expect(
        savedEvents.filter((e) => e.deliveryId === member1Id && e.type === EnumDeliveryEventType.REJECTED)
      ).toHaveLength(1)
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining(`The stack decline could not end delivery ${member2Id}`))
    })

    // Spec 0062 (AC-6): when the tapped first member's write throws, declineStack takes back its claim,
    // still ends and follows up the second member, and then rethrows the tapped member's error.
    test('(b) when the tapped first member conditional write throws, takes back its claim, still ends member2, and rethrows the tapped error (spec 0062 AC-6)', async () => {
      const [member1] = seedOpenStack()
      const dbErr = new Error('DB connection lost during declineStack')
      const baseUpdate = deliveryRepository.updateIfMatches.getMockImplementation()!
      deliveryRepository.updateIfMatches.mockImplementation(
        async (id: string, where: Record<string, unknown>, data: Record<string, unknown>) => {
          if (id === member1Id) throw dbErr
          return baseUpdate(id, where, data)
        }
      )

      await expect(eventService.declineStack(member1, courierA)).rejects.toBe(dbErr)

      expect(fakeCache.addWithOwnExpiry).toHaveBeenCalledTimes(2)
      const member1Claim = fakeCache.addWithOwnExpiry.mock.calls[0]![1]
      const member2Claim = fakeCache.addWithOwnExpiry.mock.calls[1]![1]
      expect(fakeCache.removeMember).toHaveBeenCalledTimes(1)
      expect(fakeCache.removeMember).toHaveBeenCalledWith(skipKey1, member1Claim)
      expect(fakeCache.rawMembersFor(skipKey1)).toEqual([])
      expect(await getRejectedCourierIds(fakeCache as unknown as CacheService, member1Id)).toEqual([])
      // Member2 still ended, kept its skip entry, and saved its REJECTED row
      expect(fakeCache.rawMembersFor(skipKey2)).toEqual([member2Claim])
      expect(
        savedEvents.filter((e) => e.deliveryId === member2Id && e.type === EnumDeliveryEventType.REJECTED)
      ).toHaveLength(1)
    })
  })

  // =========================================================================
  // AC-4: Thrown conditional writes in handBack, leaveWait, removeRiderBeforePickup;
  //       and reassignDelivery claim take-back under its current undo conditions only.
  // =========================================================================
  describe('AC-4: thrown conditional writes take back only their own claim and rethrow', () => {
    test('handBack: when updateIfMatches throws, takes back its claim (keeping any other entry) and rethrows the same error', async () => {
      const otherClaim = await addCourierToRejectedList(
        fakeCache as unknown as CacheService,
        deliveryId,
        courierA,
        1200
      )
      fakeCache.addWithOwnExpiry.mockClear()

      const dbErr = new Error('DB deadlock during handBack')
      deliveryRepository.updateIfMatches.mockRejectedValueOnce(dbErr)

      await expect(eventService.handBack(deliveryId, courierA, EnumDeliveryStatus.ACCEPTED)).rejects.toBe(dbErr)

      // handBack added its own claim and removed ONLY that claim when updateIfMatches threw
      expect(fakeCache.addWithOwnExpiry).toHaveBeenCalledTimes(1)
      const handBackClaim = fakeCache.addWithOwnExpiry.mock.calls[0]![1]
      expect(handBackClaim).not.toBe(otherClaim)
      expect(fakeCache.removeMember).toHaveBeenCalledWith(skipKey, handBackClaim)
      expect(fakeCache.rawMembersFor(skipKey)).toEqual([otherClaim])
    })

    test('handBack: with no prior entry, a thrown updateIfMatches leaves the rider unskipped and rethrows', async () => {
      const dbErr = new Error('DB timeout on handBack')
      deliveryRepository.updateIfMatches.mockRejectedValueOnce(dbErr)

      await expect(eventService.handBack(deliveryId, courierA, EnumDeliveryStatus.ACCEPTED)).rejects.toBe(dbErr)

      expect(await getRejectedCourierIds(fakeCache as unknown as CacheService, deliveryId)).toEqual([])
      expect(fakeCache.rawMembersFor(skipKey)).toEqual([])
    })

    test('leaveWait: when updateIfMatches throws, takes back its claim (leaving no stale entry) and rethrows the same error', async () => {
      const dbErr = new Error('DB timeout on leaveWait')
      deliveryRepository.updateIfMatches.mockRejectedValueOnce(dbErr)

      const delivery = new DeliveryEntity({
        ...deliveries.get(deliveryId)!,
        status: EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION,
        courierId: courierA,
      } as any)

      await expect(eventService.leaveWait(delivery, courierA, new Date(baseNowMs))).rejects.toBe(dbErr)

      const leaveClaim = fakeCache.addWithOwnExpiry.mock.calls[0]![1]
      expect(fakeCache.removeMember).toHaveBeenCalledWith(skipKey, leaveClaim)
      expect(await getRejectedCourierIds(fakeCache as unknown as CacheService, deliveryId)).toEqual([])
    })

    test('removeRiderBeforePickup: when updateIfMatches throws, takes back its claim (leaving no stale entry) and rethrows the same error', async () => {
      const dbErr = new Error('DB timeout on removeRiderBeforePickup')
      deliveryRepository.updateIfMatches.mockRejectedValueOnce(dbErr)

      const delivery = new DeliveryEntity({
        ...deliveries.get(deliveryId)!,
        status: EnumDeliveryStatus.ACCEPTED,
        courierId: courierA,
      } as any)

      await expect(eventService.removeRiderBeforePickup(delivery, courierA, 'Flat tyre')).rejects.toBe(dbErr)

      const removalClaim = fakeCache.addWithOwnExpiry.mock.calls[0]![1]
      expect(fakeCache.removeMember).toHaveBeenCalledWith(skipKey, removalClaim)
      expect(await getRejectedCourierIds(fakeCache as unknown as CacheService, deliveryId)).toEqual([])
    })

    test('reassignDelivery: passes its claim to takeBackSkipListEntry when reassignment does not take effect, and keeps any prior entry', async () => {
      jest.spyOn((domainService as any).logger, 'error').mockImplementation(() => {})

      const priorClaim = await addCourierToRejectedList(
        fakeCache as unknown as CacheService,
        deliveryId,
        courierA,
        1200
      )
      fakeCache.addWithOwnExpiry.mockClear()

      // Seed a PICKED_UP delivery held by courierA; reload shows it never moved
      deliveries.set(deliveryId, {
        ...deliveries.get(deliveryId)!,
        status: EnumDeliveryStatus.PICKED_UP,
        courierId: courierA,
        matchedCourierId: null,
      })
      jest.spyOn(eventService, 'processDeliveryEvent').mockResolvedValueOnce(undefined)
      deliveryEventRepository.hasSuccessfulReassignedWithMessage.mockResolvedValueOnce(false)

      await expect(domainService.reassignDelivery(deliveryId, courierB)).rejects.toThrow(CantUpdateDeliveryStatusError)

      const reassignClaim = fakeCache.addWithOwnExpiry.mock.calls[0]![1]
      expect(reassignClaim).not.toBe(priorClaim)
      expect(fakeCache.removeMember).toHaveBeenCalledTimes(1)
      expect(fakeCache.removeMember).toHaveBeenCalledWith(skipKey, reassignClaim)
      // Prior entry stays intact; only reassign's own claim was taken back
      expect(fakeCache.rawMembersFor(skipKey)).toEqual([priorClaim])
    })

    test('reassignDelivery: does NOT undo its skip entry when processDeliveryEvent throws (outcome unknown, unchanged rule)', async () => {
      jest.spyOn((domainService as any).logger, 'error').mockImplementation(() => {})

      deliveries.set(deliveryId, {
        ...deliveries.get(deliveryId)!,
        status: EnumDeliveryStatus.PICKED_UP,
        courierId: courierA,
        matchedCourierId: null,
      })
      jest.spyOn(eventService, 'processDeliveryEvent').mockRejectedValueOnce(new Error('Event pipeline crashed'))

      await expect(domainService.reassignDelivery(deliveryId, courierB)).rejects.toThrow('Event pipeline crashed')

      expect(fakeCache.addWithOwnExpiry).toHaveBeenCalledTimes(1)
      expect(fakeCache.removeMember).not.toHaveBeenCalled()
      expect(compensationRepository.deleteById).not.toHaveBeenCalled()
      expect(await getRejectedCourierIds(fakeCache as unknown as CacheService, deliveryId)).toEqual([courierA])
    })
  })

  // =========================================================================
  // AC-5: No code in src removes a skip list entry by bare courier id
  // =========================================================================
  describe('AC-5: source guard — no removeCourierFromRejectedList or bare courier-id removal anywhere in src', () => {
    const srcRoot = path.resolve(__dirname, '../..')

    test('no non-test file in src references removeCourierFromRejectedList', () => {
      const offenders: string[] = []
      for (const file of listNonTestTsFiles(srcRoot)) {
        const text = fs.readFileSync(file, 'utf8')
        if (text.includes('removeCourierFromRejectedList')) {
          offenders.push(path.relative(srcRoot, file))
        }
      }
      expect(offenders).toEqual([])
    })

    test('only CacheService and takeBackSkipListEntry call removeMember, and no skip-list undo passes a bare courierId', () => {
      const badRemoveMemberCallers: string[] = []
      const bareCourierIdRemovals: string[] = []

      for (const file of listNonTestTsFiles(srcRoot)) {
        const rel = path.relative(srcRoot, file).replace(/\\/g, '/')
        const text = fs.readFileSync(file, 'utf8')

        // Only CacheService defines removeMember, and only rejected-couriers.ts calls it for skip lists.
        if (
          text.includes('removeMember(') &&
          rel !== 'services/cache/cache.service.ts' &&
          rel !== 'services/cache/rejected-couriers.ts'
        ) {
          badRemoveMemberCallers.push(rel)
        }

        // Catch any call passing courierId / droppedCourierId to a skip-list undo/take-back helper.
        const barePattern =
          /\b(?:takeBackSkipListEntry|undoSkipListEntry|undoOwnSkipListEntry)\s*\([^)]*\b(?:courierId|droppedCourierId)\b[^)]*\)/g
        const matches = text.match(barePattern)
        if (matches) {
          bareCourierIdRemovals.push(`${rel}: ${matches.join('; ')}`)
        }
      }

      expect(badRemoveMemberCallers).toEqual([])
      expect(bareCourierIdRemovals).toEqual([])
    })
  })

  // =========================================================================
  // AC-7: Redis down on add — decline logs & goes through; reassign rolls back award & rethrows
  // =========================================================================
  describe('AC-7: Redis down on add', () => {
    test('rejectDelivery: logs error, still clears the offer and emits REJECTED, and never calls removeMember', async () => {
      const errorSpy = jest.spyOn((domainService as any).logger, 'error').mockImplementation(() => {})
      fakeCache.addWithOwnExpiry.mockRejectedValueOnce(new Error('Redis ECONNREFUSED'))

      await expect(domainService.rejectDelivery(deliveryId, courierA)).resolves.toMatchObject({ id: deliveryId })

      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining(`Could not add courier ${courierA} to the skip list of ${deliveryId}`)
      )
      expect(deliveries.get(deliveryId)!.matchedCourierId).toBeNull()
      expect(savedEvents.filter((e) => e.type === EnumDeliveryEventType.REJECTED)).toHaveLength(1)
      expect(fakeCache.removeMember).not.toHaveBeenCalled()
    })

    test('reassignDelivery: rolls back compensation award, does not call removeMember or emit event, and rethrows', async () => {
      jest.spyOn((domainService as any).logger, 'error').mockImplementation(() => {})
      const processSpy = jest.spyOn(eventService, 'processDeliveryEvent')

      deliveries.set(deliveryId, {
        ...deliveries.get(deliveryId)!,
        status: EnumDeliveryStatus.PICKED_UP,
        courierId: courierA,
        matchedCourierId: null,
      })

      fakeCache.addWithOwnExpiry.mockRejectedValueOnce(new Error('Redis ECONNREFUSED'))

      await expect(domainService.reassignDelivery(deliveryId, courierB)).rejects.toThrow('Redis ECONNREFUSED')

      expect(compensationRepository.create).toHaveBeenCalledTimes(1)
      expect(compensationRepository.deleteById).toHaveBeenCalledWith('comp-1')
      expect(fakeCache.removeMember).not.toHaveBeenCalled()
      expect(processSpy).not.toHaveBeenCalled()
    })
  })
})

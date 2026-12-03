import { ConfigService } from '@nestjs/config'
import { EventEmitter2 } from '@nestjs/event-emitter'
import { Queue } from 'bullmq'
import { Redis } from 'ioredis'
import { EnumDeliveryEventType, EnumDeliveryStatus, Prisma } from '@prisma/types'
import { REDIS_REQUEST_WAIT_MS } from 'src/constants'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { DeliveryDomainService } from 'src/domains/delivery/delivery.domain.service'
import { DeliveryEntity } from 'src/domains/delivery/entities/delivery.entity'
import { BullMQService } from 'src/integrations/bullMQ/bullMQ.service'
import { CourierCompensationRepository } from 'src/persistence/repositories/courier-compensation.repository'
import { CourierRepository } from 'src/persistence/repositories/courier.repository'
import { DeliveryEventRepository } from 'src/persistence/repositories/delivery-event.repository'
import { DeliveryRepository } from 'src/persistence/repositories/delivery.repository'
import { CacheService } from '../cache/cache.service'
import { getRejectedCourierIds } from '../cache/rejected-couriers'
import { DeliveryCalculationService } from '../delivery-calculation/delivery-calculation.service'
import { DeliveryMatchingService } from '../delivery-matching/delivery-matching.service'
import { PartnerWebhookService } from '../partner-webhooks/partner-webhooks.service'
import { OfferPushService } from '../pushNotification/offer-push.service'
import { RedisClient } from '../redis/models/RedisClient'
import { boundRedisCommands, REDIS_COMMAND_TIMED_OUT } from '../redis/redis-command-bound'
import { TaskBusScheduler } from '../taskBus/models/TaskBusScheduler'
import { TaskBusService } from '../taskBus/taskBus.service'
import { WebsocketDispatcher } from '../websocket/models/WebsocketDispatcher'
import { DeliveryEventService } from './delivery-event.service'

// Creates a real ioredis client disconnected in 'reconnecting' state that never opens a socket,
// so any command sits in its offline queue until ioredis's commandTimeout (or the breaker) rejects it.
function createHangingRedisClient(): Redis {
  const client = new Redis({
    lazyConnect: true,
    retryStrategy: () => null,
    enableOfflineQueue: true,
  })
  ;(client as unknown as { connect: jest.Mock }).connect = jest.fn().mockResolvedValue(undefined)
  // ioredis initializes `condition` in connect() before queuing offline commands.
  ;(client as unknown as { condition: { select: number; subscriber: boolean } }).condition = {
    select: 0,
    subscriber: false,
  }
  ;(client as unknown as { status: Redis['status'] }).status = 'reconnecting'
  return client
}

interface StoredDeliveryRow {
  id: string
  partnerId: string
  status: EnumDeliveryStatus
  courierId: string | null
  matchedCourierId: string | null
  offeredAt: Date | null
  offerExpiresAt: Date | null
  offerGroupId: string | null
  stopSequence: unknown
  totalCompensation: number
  currencyCode: string
}

// Flushes pending Promise microtasks so async steps between fake timer ticks can run.
async function flushMicrotasks(turns = 25): Promise<void> {
  for (let i = 0; i < turns; i++) {
    await Promise.resolve()
  }
}

// Spec 0061 (AC-1, AC-2, AC-8): When Redis is unreachable (cache and queue commands never answer),
// a rider's decline finishes within the bound (fake timers), saves its REJECTED event, and opens
// both breakers so subsequent commands fail immediately without waiting again.
describe('Spec 0061: Rider decline and cache guards with hanging Redis (AC-1, AC-2, AC-8)', () => {
  const courierId = 'courier-1'
  const offeredAt = new Date('2026-12-03T11:59:00.000Z')
  const offerExpiresAt = new Date('2026-12-03T12:01:00.000Z')

  let cacheRedis: Redis
  let queueRedis: Redis
  let cacheOriginalSendSpy: jest.SpyInstance
  let queueOriginalSendSpy: jest.SpyInstance
  let cacheService: CacheService
  let bullMQService: BullMQService
  let deliveries: Map<string, StoredDeliveryRow>
  let savedEvents: Array<Record<string, unknown>>
  let eventService: DeliveryEventService
  let domainService: DeliveryDomainService

  function seedOffer(deliveryId: string): void {
    deliveries.set(deliveryId, {
      id: deliveryId,
      partnerId: 'partner-1',
      status: EnumDeliveryStatus.ASSIGNING_COURIER,
      courierId: null,
      matchedCourierId: courierId,
      offeredAt,
      offerExpiresAt,
      offerGroupId: null,
      stopSequence: null,
      totalCompensation: 500,
      currencyCode: 'EUR',
    })
  }

  beforeEach(async () => {
    jest.useFakeTimers()
    jest.setSystemTime(new Date('2026-12-03T12:00:00.000Z'))

    cacheRedis = createHangingRedisClient()
    queueRedis = createHangingRedisClient()

    // Spy on the original sendCommand BEFORE boundRedisCommands wraps it, so we can verify
    // that commands after the breaker opens never reach the underlying ioredis sendCommand.
    cacheOriginalSendSpy = jest.spyOn(cacheRedis, 'sendCommand')
    queueOriginalSendSpy = jest.spyOn(queueRedis, 'sendCommand')

    boundRedisCommands(cacheRedis, 'cache', () => Date.now())
    cacheService = new CacheService(cacheRedis as unknown as RedisClient)

    // Minimal Queue whose operations send real commands through queueRedis, bounded via onModuleInit.
    const fakeQueue = {
      client: Promise.resolve(queueRedis),
      getJobs: jest.fn(async () => {
        await queueRedis.lrange('bull:message-bus:delayed', 0, -1)
        return []
      }),
      add: jest.fn(async (name: string) => {
        await queueRedis.eval('return 1', 0, name)
        return { id: name }
      }),
    }
    bullMQService = new BullMQService(fakeQueue as unknown as Queue)
    bullMQService.onModuleInit()
    // Let onModuleInit's queue.client.then(...) attach boundRedisCommands(queueRedis, 'queue').
    await Promise.resolve()

    deliveries = new Map()
    savedEvents = []
    seedOffer('del-hang-1')
    seedOffer('del-hang-2')

    const deliveryRepository = {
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
        if (!row) return false
        for (const [key, expected] of Object.entries(where)) {
          const actual = (row as unknown as Record<string, unknown>)[key]
          if (expected instanceof Date) {
            if (!(actual instanceof Date) || actual.getTime() !== expected.getTime()) return false
          } else if (actual !== expected) {
            return false
          }
        }
        const updated: StoredDeliveryRow = { ...row }
        for (const [key, value] of Object.entries(data)) {
          ;(updated as unknown as Record<string, unknown>)[key] = value === Prisma.DbNull ? null : value
        }
        deliveries.set(id, updated)
        return true
      }),
      inTransaction: jest.fn(async (work: (tx: unknown) => Promise<unknown>) => work({})),
      findOpenGroupMembers: jest.fn().mockResolvedValue([]),
      releaseOpenGroupPartners: jest.fn().mockResolvedValue(0),
      findIdsWaitingForCourierOldestFirst: jest.fn().mockResolvedValue([]),
      findOpenOffersForCourier: jest.fn().mockResolvedValue([]),
      findLatestNoCourierAvailableAt: jest.fn().mockResolvedValue(new Map()),
      holdsSiblingLeg: jest.fn().mockResolvedValue(false),
    }

    const deliveryEventRepository = {
      create: jest.fn(async (data: Record<string, unknown>) => {
        const row = { id: `evt-${savedEvents.length + 1}`, ...data }
        savedEvents.push(row)
        return row
      }),
      findLatestOfTypes: jest.fn().mockResolvedValue(null),
      hasSuccessfulReassignedWithMessage: jest.fn().mockResolvedValue(false),
      findLatestAddOnJoinOf: jest.fn().mockResolvedValue(null),
      hasSuccessfulEvent: jest.fn().mockResolvedValue(false),
    }

    const courierRepository = {
      findById: jest.fn(async (id: string) => ({ id, userId: `user-${id}` })),
      findByIdOrThrow: jest.fn(async (id: string) => ({ id, userId: `user-${id}` })),
      hasActiveSos: jest.fn().mockResolvedValue(false),
    }

    const configDomainService = {
      instanceConfig: {
        getOfferExpiryEnabled: jest.fn().mockResolvedValue(true),
        getOfferTimingEnabled: jest.fn().mockResolvedValue(false),
        getOfferExpirySeconds: jest.fn().mockResolvedValue(20),
        getNoCourierRetrySeconds: jest.fn().mockResolvedValue(30),
        getOfferSkipMinutes: jest.fn().mockResolvedValue(20),
        getStackPairBlockMinutes: jest.fn().mockResolvedValue(20),
        getHandBackSeconds: jest.fn().mockResolvedValue(60),
        getAddOnOffersEnabled: jest.fn().mockResolvedValue(false),
        getStackingEnabled: jest.fn().mockResolvedValue(false),
      },
    }

    // Matching reads the skip list from the real CacheService (mirroring DeliveryMatchingService).
    const deliveryMatchingService = {
      findCourierForDelivery: jest.fn(async (deliveryId: string) => {
        await getRejectedCourierIds(cacheService, deliveryId)
        return undefined
      }),
      matchDeliveryToCourier: jest.fn().mockResolvedValue(undefined),
    }

    eventService = new DeliveryEventService(
      { get: jest.fn() } as unknown as ConfigService,
      {
        sendOfferToCourier: jest.fn().mockResolvedValue(undefined),
        sendOfferEnded: jest.fn().mockResolvedValue(undefined),
        dispatchDeliveryStatusUpdated: jest.fn().mockResolvedValue(undefined),
      } as unknown as WebsocketDispatcher,
      courierRepository as unknown as CourierRepository,
      deliveryRepository as unknown as DeliveryRepository,
      deliveryEventRepository as unknown as DeliveryEventRepository,
      { scheduleTask: jest.fn() } as unknown as TaskBusScheduler,
      { registerTaskHandler: jest.fn() } as unknown as TaskBusService,
      { sendDeliveryUpdatePartnerWebhook: jest.fn().mockResolvedValue(undefined) } as unknown as PartnerWebhookService,
      deliveryMatchingService as unknown as DeliveryMatchingService,
      {
        calculateDeliveryAmountsForMatchedCourier: jest
          .fn()
          .mockResolvedValue({ totalCost: 600, totalCompensation: 500, fee: 100, feePercentage: 20 }),
      } as unknown as DeliveryCalculationService,
      bullMQService,
      configDomainService as unknown as ConfigDomainService,
      cacheService,
      {
        newOffer: jest.fn().mockResolvedValue(undefined),
        offerEnded: jest.fn().mockResolvedValue(undefined),
        jobCancelled: jest.fn().mockResolvedValue(undefined),
      } as unknown as OfferPushService,
      { findOn: jest.fn().mockResolvedValue(null) } as any,
      { getRoute: jest.fn() } as any,
      { create: jest.fn() } as unknown as CourierCompensationRepository,
      { create: jest.fn() } as any,
      { closeOpenForDelivery: jest.fn().mockResolvedValue(undefined) } as any
    )

    domainService = new DeliveryDomainService(
      deliveryRepository as unknown as DeliveryRepository,
      { emit: jest.fn() } as unknown as EventEmitter2,
      cacheService,
      eventService,
      courierRepository as unknown as CourierRepository,
      { create: jest.fn() } as unknown as CourierCompensationRepository,
      configDomainService as unknown as ConfigDomainService,
      { findById: jest.fn().mockResolvedValue(null) } as any
    )

    // Silence expected error logs during the simulated Redis outage.
    jest.spyOn((eventService as any).logger, 'error').mockImplementation(() => {})
    jest.spyOn((eventService as any).logger, 'log').mockImplementation(() => {})
    jest.spyOn((domainService as any).logger, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    cacheRedis.disconnect()
    queueRedis.disconnect()
    jest.useRealTimers()
    jest.restoreAllMocks()
  })

  it('saves the REJECTED event and returns within the bound when both cache and queue never answer, then fails the next decline at once', async () => {
    let settled = false
    const firstDecline = domainService.rejectDelivery('del-hang-1', courierId).then((res) => {
      settled = true
      return res
    })

    // Let rejectDelivery reach the first cache command (addCourierToRejectedList).
    await flushMicrotasks()

    // Step 1 (2000 ms): cache addCourierToRejectedList times out and opens the cache breaker;
    // then getRejectedCourierIds fails at once (0 ms), and queue removeDelayedJobsWithIdPrefix waits on queueRedis.
    jest.advanceTimersByTime(REDIS_REQUEST_WAIT_MS)
    await flushMicrotasks()
    expect(settled).toBe(false)

    // Step 2 (another 2000 ms, total 4000 ms <= 5000 ms AC-1): queue removeDelayedJobsWithIdPrefix times out
    // and opens the queue breaker, so queue addJob fails at once (0 ms) and rejectDelivery resolves.
    jest.advanceTimersByTime(REDIS_REQUEST_WAIT_MS)
    await flushMicrotasks()
    await firstDecline

    expect(settled).toBe(true)
    // Each client sent only ONE command to the underlying sendCommand before its breaker opened;
    // the second cache call (getRejectedCourierIds) and second queue call (addJob) failed at once.
    expect(cacheOriginalSendSpy).toHaveBeenCalledTimes(1)
    expect(queueOriginalSendSpy).toHaveBeenCalledTimes(1)

    // The decline itself landed in the database and saved a successful REJECTED event.
    expect(deliveries.get('del-hang-1')?.matchedCourierId).toBeNull()
    expect(savedEvents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          deliveryId: 'del-hang-1',
          type: EnumDeliveryEventType.REJECTED,
          messageCode: 'REJECTED',
          messageParams: { courierId, deliveryId: 'del-hang-1' },
          newStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
          transitionSuccessful: true,
        }),
      ])
    )

    // A second decline while Redis is still down completes immediately with 0 ms elapsed
    // and never touches the original sendCommand on either client.
    const startSecond = Date.now()
    await domainService.rejectDelivery('del-hang-2', courierId)
    expect(Date.now() - startSecond).toBe(0)
    expect(cacheOriginalSendSpy).toHaveBeenCalledTimes(1)
    expect(queueOriginalSendSpy).toHaveBeenCalledTimes(1)
    expect(savedEvents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          deliveryId: 'del-hang-2',
          type: EnumDeliveryEventType.REJECTED,
          messageCode: 'REJECTED',
          messageParams: { courierId, deliveryId: 'del-hang-2' },
          newStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
          transitionSuccessful: true,
        }),
      ])
    )
  })

  it('cache guards (setIfAbsent, increment, take) fail closed with "Command timed out" instead of letting a request through', async () => {
    const setGuard = cacheService.setIfAbsent('password-reset-wait:u1', true, 60).catch((err: unknown) => err)
    await flushMicrotasks()
    jest.advanceTimersByTime(REDIS_REQUEST_WAIT_MS)
    await flushMicrotasks()
    const setErr = await setGuard
    expect(setErr).toBeInstanceOf(Error)
    expect((setErr as Error).message).toBe(REDIS_COMMAND_TIMED_OUT)

    // With the breaker now open, increment and take also reject immediately rather than resolving.
    await expect(cacheService.increment('password-reset-count:u1', 3600)).rejects.toThrow(REDIS_COMMAND_TIMED_OUT)
    await expect(cacheService.take('password-reset-code:u1')).rejects.toThrow(REDIS_COMMAND_TIMED_OUT)
  })
})

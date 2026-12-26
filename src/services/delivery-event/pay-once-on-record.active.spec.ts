import { ConfigService } from '@nestjs/config'
import { EventEmitter2 } from '@nestjs/event-emitter'
import {
  CourierCompensation,
  DispatchStop,
  EnumCourierCompensationReason,
  EnumDeliveryEventSource,
  EnumDeliveryEventType,
  EnumDeliveryStatus,
  EnumDispatchStopReason,
  EnumEventActor,
} from '@prisma/types'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { DeliveryDomainService } from 'src/domains/delivery/delivery.domain.service'
import { DeliveryEntity } from 'src/domains/delivery/entities/delivery.entity'
import { eventText } from 'src/domains/delivery-event/event-text'
import { CantUpdateDeliveryStatusError } from 'src/errors'
import { BullMQService } from 'src/integrations/bullMQ/bullMQ.service'
import { CourierCompensationRepository } from 'src/persistence/repositories/courier-compensation.repository'
import { CourierRepository } from 'src/persistence/repositories/courier.repository'
import { DeliveryEventRepository } from 'src/persistence/repositories/delivery-event.repository'
import { DeliveryRepository } from 'src/persistence/repositories/delivery.repository'
import { CacheService } from '../cache/cache.service'
import { DeliveryCalculationService } from '../delivery-calculation/delivery-calculation.service'
import { DeliveryMatchingService } from '../delivery-matching/delivery-matching.service'
import { DispatchStopService } from '../dispatch-stop/dispatch-stop.service'
import { PartnerWebhookService } from '../partner-webhooks/partner-webhooks.service'
import { OfferPushService } from '../pushNotification/offer-push.service'
import { TaskBusScheduler } from '../taskBus/models/TaskBusScheduler'
import { TaskBusService } from '../taskBus/taskBus.service'
import { WebsocketDispatcher } from '../websocket/models/WebsocketDispatcher'
import { DeliveryEventService } from './delivery-event.service'

// Spec 0068 (row 218): A payout for a job taken away is on the record, and one delivery pays once.
// Covers AC-1 (dispatch stop payout + record in one tx), AC-2 (reassign pay record with move),
// AC-3 (settle only same rider's eligible rows at drop off), AC-7 (guard never throws, PAY_SETTLE_FAILED),
// AC-8 (broken payout setting or failed payout write still returns job), and processDeliveryEvent refusal
// of the three pay event types.

const CUID_PATTERN = /^c[a-z0-9]{24}$/

interface StoredEventRow {
  id: string
  deliveryId: string
  type: EnumDeliveryEventType
  actor: EnumEventActor
  courierId: string | null
  oldStatus: EnumDeliveryStatus | null
  newStatus: EnumDeliveryStatus | null
  transitionSuccessful: boolean
  message: string | null
  messageCode: string | null
  messageParams: Record<string, unknown> | null
  tx: unknown
}

describe('Spec 0068: Pay once on record (AC-1, AC-2, AC-3, AC-7, AC-8)', () => {
  const deliveryId = 'del-0068-1'
  const secondLegId = 'del-0068-leg-2'
  const riderA = 'courier-0068-A'
  const riderB = 'courier-0068-B'
  const partnerId = 'partner-0068-1'
  const adminUserId = 'admin-0068-1'

  let deliveryState: Map<string, any>
  let compensationRows: CourierCompensation[]
  let eventRows: StoredEventRow[]
  let txLog: Array<{ txId: number; event: string }>
  let nextTxId: number
  // Tracks which tx object is currently active inside an open transaction callback.
  let activeTx: unknown | null

  let prismaMock: any
  let compensationRepo: CourierCompensationRepository
  let deliveryEventRepo: DeliveryEventRepository
  let deliveryRepo: any
  let courierRepo: any
  let configDomainService: any
  let dispatchStopRepo: any
  let websocketDispatcher: any
  let partnerWebhookService: any
  let offerPushService: any
  let bullMQService: any
  let cacheService: any
  let removalRequestRepo: any

  let eventService: DeliveryEventService
  let dispatchStopService: DispatchStopService
  let domainService: DeliveryDomainService

  const makeDelivery = (id: string, overrides: Partial<any> = {}) =>
    new DeliveryEntity({
      id,
      partnerId,
      status: EnumDeliveryStatus.ACCEPTED,
      courierId: riderA,
      matchedCourierId: null,
      offeredAt: null,
      offerExpiresAt: null,
      offerGroupId: null,
      stopSequence: null,
      acceptedAt: new Date('2026-12-12T10:00:00.000Z'),
      arrivedAtPickupAt: null,
      promisedReadyAt: null,
      readyAt: null,
      foodReadyAt: null,
      undispatchedAt: null,
      waitPayOwedAt: null,
      totalCompensation: 650,
      currencyCode: 'EUR',
      createdAt: new Date('2026-12-12T09:50:00.000Z'),
      updatedAt: new Date('2026-12-12T10:00:00.000Z'),
      ...overrides,
    } as any)

  const makeStop = (overrides: Partial<DispatchStop> = {}): DispatchStop => ({
    id: 'stop-0068-1',
    reason: EnumDispatchStopReason.HEAT,
    reasonText: null,
    startsAt: new Date('2026-12-12T10:05:00.000Z'),
    endsAt: null,
    startedAt: null,
    endedAt: null,
    cancelledAt: null,
    createdByUserId: adminUserId,
    createdAt: new Date('2026-12-12T10:05:00.000Z'),
    endedByUserId: null,
    cancelledByUserId: null,
    endWorkDoneAt: null,
    ...overrides,
  })

  const seedCompensation = (overrides: Partial<CourierCompensation> = {}): CourierCompensation => {
    const row: CourierCompensation = {
      id: `comp-${compensationRows.length + 1}`,
      amount: 650,
      currencyCode: 'EUR',
      reason: EnumCourierCompensationReason.DISPATCH_STOP,
      policy: 'FULL_COMPENSATION',
      message: 'Dispatch stopped (heat): delivery returned to waiting',
      courierId: riderA,
      deliveryId,
      cancellationOf: null,
      waitOf: null,
      removalOf: null,
      returnOf: null,
      reviewOf: null,
      splitWaitOf: null,
      waitMinutes: null,
      stopReturnOf: null,
      settledAt: null,
      createdAt: new Date('2026-12-12T10:06:00.000Z'),
      ...overrides,
    }
    compensationRows.push(row)
    return row
  }

  // Builds a stateful transaction client that stages writes and only commits them when the tx callback resolves.
  const makePrismaClient = (txTag?: { txId: number }) => {
    const stagedCompCreates: CourierCompensation[] = []
    const stagedSettles: Array<{ id: string; at: Date }> = []
    const stagedEvents: StoredEventRow[] = []

    const client = {
      txTag,
      courierCompensation: {
        create: jest.fn(async ({ data }: { data: any }) => {
          const row: CourierCompensation = {
            id: data.id ?? `comp-auto-${compensationRows.length + stagedCompCreates.length + 1}`,
            amount: data.amount,
            currencyCode: data.currencyCode,
            reason: data.reason,
            policy: data.policy ?? null,
            message: data.message,
            courierId: data.courierId,
            deliveryId: data.deliveryId,
            cancellationOf: data.cancellationOf ?? null,
            waitOf: data.waitOf ?? null,
            removalOf: data.removalOf ?? null,
            returnOf: data.returnOf ?? null,
            reviewOf: data.reviewOf ?? null,
            splitWaitOf: data.splitWaitOf ?? null,
            waitMinutes: data.waitMinutes ?? null,
            stopReturnOf: data.stopReturnOf ?? null,
            settledAt: null,
            createdAt: new Date('2026-12-12T10:10:00.000Z'),
          }
          if (txTag) {
            txLog.push({ txId: txTag.txId, event: `comp.create:${row.reason}` })
            stagedCompCreates.push(row)
          } else {
            compensationRows.push(row)
          }
          return row
        }),
        delete: jest.fn(async ({ where }: { where: { id: string } }) => {
          const idx = compensationRows.findIndex((r) => r.id === where.id)
          if (idx >= 0) compensationRows.splice(idx, 1)
          return { id: where.id }
        }),
        // Filters strictly by every Prisma `where` clause so omitting `courierId` leaks other riders' rows.
        findMany: jest.fn(async ({ where }: { where: any }) => {
          return compensationRows
            .filter((row) => {
              if (where.deliveryId !== undefined && row.deliveryId !== where.deliveryId) return false
              if (where.courierId !== undefined && row.courierId !== where.courierId) return false
              if (where.settledAt === null && row.settledAt !== null) return false
              if (where.reason?.in && !where.reason.in.includes(row.reason)) return false
              return true
            })
            .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id))
        }),
        updateMany: jest.fn(async ({ where, data }: { where: any; data: { settledAt: Date } }) => {
          const target = compensationRows.find(
            (r) =>
              r.id === where.id &&
              (where.settledAt === null ? r.settledAt === null : true) &&
              !stagedSettles.some((s) => s.id === r.id)
          )
          if (!target) return { count: 0 }
          if (txTag) {
            txLog.push({ txId: txTag.txId, event: `comp.settle:${target.id}` })
            stagedSettles.push({ id: target.id, at: data.settledAt })
          } else {
            target.settledAt = data.settledAt
          }
          return { count: 1 }
        }),
      },
      deliveryEvent: {
        create: jest.fn(async ({ data }: { data: any }) => {
          const row: StoredEventRow = {
            id: data.id ?? `evt-auto-${eventRows.length + stagedEvents.length + 1}`,
            deliveryId: data.deliveryId,
            type: data.type,
            actor: data.actor,
            courierId: data.courierId ?? null,
            oldStatus: data.oldStatus ?? null,
            newStatus: data.newStatus ?? null,
            transitionSuccessful: data.transitionSuccessful,
            message: data.message ?? null,
            messageCode: data.messageCode ?? null,
            messageParams: data.messageParams ?? null,
            tx: txTag ?? null,
          }
          if (txTag) {
            txLog.push({ txId: txTag.txId, event: `event.create:${row.type}` })
            stagedEvents.push(row)
          } else {
            eventRows.push(row)
          }
          return row
        }),
        findMany: jest.fn(async ({ where }: { where: any }) => {
          return eventRows.filter(
            (row) =>
              (where.deliveryId === undefined || row.deliveryId === where.deliveryId) &&
              (where.type === undefined || row.type === where.type) &&
              (where.transitionSuccessful === undefined || row.transitionSuccessful === where.transitionSuccessful)
          )
        }),
        findUnique: jest.fn(async ({ where }: { where: { id: string } }) => {
          return eventRows.find((r) => r.id === where.id) ?? null
        }),
        findFirst: jest.fn(async ({ where }: { where: any }) => {
          return (
            eventRows.find(
              (row) =>
                (where.deliveryId === undefined || row.deliveryId === where.deliveryId) &&
                (where.type === undefined || row.type === where.type) &&
                (where.transitionSuccessful === undefined || row.transitionSuccessful === where.transitionSuccessful) &&
                (where.message === undefined || row.message === where.message)
            ) ?? null
          )
        }),
      },
      commit() {
        for (const r of stagedCompCreates) compensationRows.push(r)
        for (const s of stagedSettles) {
          const found = compensationRows.find((r) => r.id === s.id)
          if (found) found.settledAt = s.at
        }
        for (const e of stagedEvents) eventRows.push(e)
      },
    }
    return client
  }

  beforeEach(() => {
    deliveryState = new Map([[deliveryId, makeDelivery(deliveryId)]])
    compensationRows = []
    eventRows = []
    txLog = []
    nextTxId = 0
    activeTx = null

    prismaMock = makePrismaClient()
    // Wire the REAL repositories on top of the stateful Prisma fake so repository filters and tx propagation are tested.
    compensationRepo = new CourierCompensationRepository(prismaMock as any)
    deliveryEventRepo = new DeliveryEventRepository(prismaMock as any)

    deliveryRepo = {
      findById: jest.fn(async (id: string) => deliveryState.get(id) ?? null),
      findByIdOrThrow: jest.fn(async (id: string) => {
        const d = deliveryState.get(id)
        if (!d) throw new Error(`Missing delivery ${id}`)
        return d
      }),
      findByIdOrThrowWithLocations: jest.fn(async (id: string) => deliveryState.get(id)),
      findAllOpenOffers: jest.fn().mockResolvedValue([]),
      findAllHeldBeforePickup: jest.fn(async () =>
        [...deliveryState.values()].filter(
          (d) =>
            d.courierId !== null &&
            [
              EnumDeliveryStatus.ACCEPTED,
              EnumDeliveryStatus.DISPATCHED,
              EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION,
            ].includes(d.status)
        )
      ),
      holdsSiblingLeg: jest.fn().mockResolvedValue(false),
      sumActiveBoxUnitsForCourier: jest.fn().mockResolvedValue(0),
      findIdsWaitingForCourierOldestFirst: jest.fn().mockResolvedValue([]),
      findOpenGroupMembers: jest.fn().mockResolvedValue([]),
      releaseOpenGroupPartners: jest.fn().mockResolvedValue(0),
      settleStopSequence: jest.fn().mockResolvedValue(0),
      isRiderOnDelivery: jest.fn(async (id: string, cid: string) => {
        const d = deliveryState.get(id)
        return Boolean(d && (d.courierId === cid || d.matchedCourierId === cid))
      }),
      inTransaction: jest.fn(async (work: (tx: any) => Promise<any>) => {
        const txId = ++nextTxId
        const txClient = makePrismaClient({ txId })
        const snapshot = new Map([...deliveryState.entries()].map(([k, v]) => [k, { ...v }]))
        txLog.push({ txId, event: 'begin' })
        activeTx = txClient
        try {
          const res = await work(txClient)
          txClient.commit()
          txLog.push({ txId, event: 'commit' })
          return res
        } catch (err) {
          // Roll back delivery state on transaction failure, just as Postgres does.
          deliveryState = snapshot
          txLog.push({ txId, event: 'rollback' })
          throw err
        } finally {
          activeTx = null
        }
      }),
      updateIfMatches: jest.fn(async (id: string, where: Record<string, any>, data: Record<string, any>, tx?: any) => {
        const current = deliveryState.get(id)
        if (!current) return false
        for (const [k, v] of Object.entries(where)) {
          if (current[k] !== v) return false
        }
        if (tx?.txTag) txLog.push({ txId: tx.txTag.txId, event: `delivery.update:${data.status ?? current.status}` })
        deliveryState.set(id, new DeliveryEntity({ ...current, ...data }))
        return true
      }),
      update: jest.fn(async (id: string, data: Record<string, any>) => {
        const current = deliveryState.get(id)
        const updated = new DeliveryEntity({ ...current, ...data })
        deliveryState.set(id, updated)
        return updated
      }),
    }

    courierRepo = {
      findById: jest.fn(async (id: string) => ({
        id,
        userId: `user-${id}`,
        status: 'ONLINE',
        deactivatedAt: null,
      })),
      findByIdOrThrow: jest.fn(async (id: string) => ({
        id,
        userId: `user-${id}`,
        status: 'ONLINE',
        deactivatedAt: null,
      })),
      hasActiveSos: jest.fn().mockResolvedValue(false),
      isDeactivatedWaitingForLock: jest.fn().mockResolvedValue(false),
      heldBoxUnits: jest.fn().mockResolvedValue(0),
      clearLocationIfOfflineAndFree: jest.fn().mockResolvedValue(undefined),
      liveDeliveryCount: jest.fn().mockResolvedValue(0),
      findCourierIdsByStatus: jest.fn().mockResolvedValue([]),
    }

    configDomainService = {
      instanceConfig: {
        getOfferExpiryEnabled: jest.fn().mockResolvedValue(false),
        getOfferTimingEnabled: jest.fn().mockResolvedValue(false),
        getOfferExpirySeconds: jest.fn().mockResolvedValue(60),
        getNoCourierRetrySeconds: jest.fn().mockResolvedValue(60),
        getOfferSkipMinutes: jest.fn().mockResolvedValue(20),
        getStackingEnabled: jest.fn().mockResolvedValue(false),
        getReassignmentPayoutPolicies: jest.fn().mockResolvedValue({
          FULL_COMPENSATION: 100,
          HALF_COMPENSATION: 50,
          NO_COMPENSATION: 0,
        }),
        getReassignmentPayoutDefaultPolicy: jest.fn().mockResolvedValue('FULL_COMPENSATION'),
        getCancellationPayoutPolicy: jest.fn().mockResolvedValue('NO_COMPENSATION'),
      },
    }

    dispatchStopRepo = {
      findOn: jest.fn().mockResolvedValue(null),
      markStarted: jest.fn().mockResolvedValue(true),
      markEndWorkDone: jest.fn().mockResolvedValue(true),
    }

    websocketDispatcher = {
      dispatchDeliveryStatusUpdated: jest.fn().mockResolvedValue(undefined),
      dispatchNewDeliveryOffer: jest.fn().mockResolvedValue(undefined),
      sendOfferToCourier: jest.fn().mockResolvedValue(undefined),
      sendOfferEnded: jest.fn().mockResolvedValue(undefined),
      dispatchDeliveryUpdate: jest.fn().mockResolvedValue(undefined),
    }

    partnerWebhookService = {
      recordStatusChange: jest.fn().mockResolvedValue(undefined),
    }

    offerPushService = {
      newOffer: jest.fn().mockResolvedValue(undefined),
      jobTakenAway: jest.fn(),
      offerEnded: jest.fn().mockResolvedValue(undefined),
      jobCancelled: jest.fn().mockResolvedValue(undefined),
    }

    bullMQService = {
      addJob: jest.fn().mockResolvedValue(undefined),
      addRepeatableJob: jest.fn().mockResolvedValue(undefined),
      removeDelayedJobsWithIdPrefix: jest.fn().mockResolvedValue(undefined),
    }

    cacheService = {
      getOrDefault: jest.fn().mockResolvedValue([]),
      save: jest.fn().mockResolvedValue(undefined),
      addWithOwnExpiry: jest.fn().mockResolvedValue(undefined),
      removeMember: jest.fn().mockResolvedValue(undefined),
      membersStillCounting: jest.fn().mockResolvedValue([]),
    }

    removalRequestRepo = {
      closeOpenForDelivery: jest.fn().mockResolvedValue(undefined),
    }

    eventService = new DeliveryEventService(
      { get: jest.fn() } as unknown as ConfigService,
      websocketDispatcher as WebsocketDispatcher,
      courierRepo as CourierRepository,
      deliveryRepo as DeliveryRepository,
      deliveryEventRepo,
      { scheduleTask: jest.fn() } as unknown as TaskBusScheduler,
      { registerTaskHandler: jest.fn(), scheduleTask: jest.fn() } as unknown as TaskBusService,
      partnerWebhookService as PartnerWebhookService,
      { findCourierForDelivery: jest.fn().mockResolvedValue(null) } as unknown as DeliveryMatchingService,
      {
        calculateDeliveryAmountsForMatchedCourier: jest
          .fn()
          .mockResolvedValue({ totalCost: 800, totalCompensation: 650, fee: 150, feePercentage: 19 }),
      } as unknown as DeliveryCalculationService,
      bullMQService as BullMQService,
      configDomainService as ConfigDomainService,
      cacheService as CacheService,
      offerPushService as OfferPushService,
      dispatchStopRepo,
      { getRoute: jest.fn() } as any,
      compensationRepo,
      { deleteUnbilledSplitLegCharge: jest.fn().mockResolvedValue({ removed: null, kept: null }) } as any,
      removalRequestRepo
    )

    dispatchStopService = new DispatchStopService(
      dispatchStopRepo,
      deliveryRepo,
      eventService,
      configDomainService,
      bullMQService,
      { registerTaskHandler: jest.fn() } as unknown as TaskBusService,
      { stopped: jest.fn().mockResolvedValue(0), restarted: jest.fn().mockResolvedValue(0) } as any
    )

    domainService = new DeliveryDomainService(
      deliveryRepo,
      { emit: jest.fn() } as unknown as EventEmitter2,
      cacheService as CacheService,
      eventService,
      courierRepo,
      compensationRepo,
      configDomainService,
      { findById: jest.fn().mockResolvedValue(null) } as any
    )
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  // =========================================================================
  // writeWithEvents: new alsoInTransaction step
  // =========================================================================
  describe('DeliveryEventService.writeWithEvents (alsoInTransaction)', () => {
    test('runs alsoInTransaction inside the same tx after event rows with rowIds in order when matched, and skips it when unmatched', async () => {
      const seenCalls: Array<{ tx: unknown; rowIds: string[] }> = []

      const matched = await eventService.writeWithEvents(
        deliveryId,
        { status: EnumDeliveryStatus.ACCEPTED, courierId: riderA },
        { status: EnumDeliveryStatus.ASSIGNING_COURIER, courierId: null },
        [
          {
            event: {
              deliveryId,
              type: EnumDeliveryEventType.RETURNED_TO_WAITING,
              actor: EnumEventActor.ADMIN,
              source: EnumDeliveryEventSource.OPENCOURIER,
              courierId: riderA,
              ...eventText('DISPATCH_STOP_RETURNED', { reason: EnumDispatchStopReason.HEAT }),
            },
            outcome: {
              transitionSuccessful: true,
              oldStatus: EnumDeliveryStatus.ACCEPTED,
              newStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
            },
          },
        ],
        async (tx, rowIds) => {
          expect(tx).toBe(activeTx)
          seenCalls.push({ tx, rowIds })
        }
      )

      expect(matched).toBe(true)
      expect(seenCalls).toHaveLength(1)
      expect(seenCalls[0]!.rowIds).toEqual([eventRows[0]!.id])
      expect(seenCalls[0]!.rowIds[0]).toMatch(CUID_PATTERN)

      // Now delivery is ASSIGNING_COURIER, so a second write requiring ACCEPTED misses and never calls alsoInTransaction.
      const missed = await eventService.writeWithEvents(
        deliveryId,
        { status: EnumDeliveryStatus.ACCEPTED, courierId: riderA },
        { status: EnumDeliveryStatus.ASSIGNING_COURIER, courierId: null },
        [
          {
            event: {
              deliveryId,
              type: EnumDeliveryEventType.RETURNED_TO_WAITING,
              actor: EnumEventActor.ADMIN,
              source: EnumDeliveryEventSource.OPENCOURIER,
              courierId: riderA,
              ...eventText('DISPATCH_STOP_RETURNED', { reason: EnumDispatchStopReason.HEAT }),
            },
            outcome: {
              transitionSuccessful: true,
              oldStatus: EnumDeliveryStatus.ACCEPTED,
              newStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
            },
          },
        ],
        async () => {
          seenCalls.push({ tx: 'should-not-run', rowIds: [] })
        }
      )

      expect(missed).toBe(false)
      expect(seenCalls).toHaveLength(1)
    })

    // Spec 0068 review: passing alsoInTransaction with an empty records list is a caller bug —
    // writeWithEvents must throw instead of silently skipping the in-transaction step and writing the delivery.
    test('throws and writes nothing when alsoInTransaction is passed with no event records', async () => {
      const step = jest.fn(async () => undefined)

      await expect(
        eventService.writeWithEvents(
          deliveryId,
          { status: EnumDeliveryStatus.ACCEPTED, courierId: riderA },
          { status: EnumDeliveryStatus.ASSIGNING_COURIER, courierId: null },
          [],
          step
        )
      ).rejects.toThrow('writeWithEvents: an in transaction step needs at least one event record')

      expect(step).not.toHaveBeenCalled()
      expect(deliveryRepo.updateIfMatches).not.toHaveBeenCalled()
      expect(deliveryRepo.inTransaction).not.toHaveBeenCalled()
      expect(deliveryState.get(deliveryId).status).toBe(EnumDeliveryStatus.ACCEPTED)
      expect(deliveryState.get(deliveryId).courierId).toBe(riderA)
      expect(eventRows).toHaveLength(0)
      expect(compensationRows).toHaveLength(0)
    })
  })

  // =========================================================================
  // AC-1: Dispatch stop return writes DISPATCH_STOP payout + record in one tx
  // =========================================================================
  describe('AC-1: Dispatch stop payout row and pay record commit together with the return', () => {
    test('stop startWork saves delivery return, RETURNED_TO_WAITING, DISPATCH_STOP payout (stopReturnOf = return row id) and COURIER_PAID_FOR_DISPATCH_STOP in ONE transaction; a second run pays nothing more', async () => {
      const createSpy = jest.spyOn(compensationRepo, 'create')
      const stop = makeStop()

      await dispatchStopService.startWork(stop, EnumEventActor.ADMIN)

      // Delivery is back to waiting with no rider
      expect(deliveryState.get(deliveryId).status).toBe(EnumDeliveryStatus.ASSIGNING_COURIER)
      expect(deliveryState.get(deliveryId).courierId).toBeNull()

      // Exactly one RETURNED_TO_WAITING and one COURIER_PAID_FOR_DISPATCH_STOP, sharing the same tx
      const returnEvent = eventRows.find((e) => e.type === EnumDeliveryEventType.RETURNED_TO_WAITING)
      const paidEvent = eventRows.find((e) => e.type === EnumDeliveryEventType.COURIER_PAID_FOR_DISPATCH_STOP)
      expect(returnEvent).toBeDefined()
      expect(paidEvent).toBeDefined()
      expect(returnEvent!.tx).toEqual({ txId: 1 })
      expect(paidEvent!.tx).toEqual({ txId: 1 })

      // Exactly one DISPATCH_STOP payout row, written inside tx 1 (BEFORE commit), linked via stopReturnOf
      expect(compensationRows).toHaveLength(1)
      const payout = compensationRows[0]!
      expect(payout.id).toMatch(CUID_PATTERN)
      expect(payout.reason).toBe(EnumCourierCompensationReason.DISPATCH_STOP)
      expect(payout.amount).toBe(650)
      expect(payout.currencyCode).toBe('EUR')
      expect(payout.policy).toBe('FULL_COMPENSATION')
      expect(payout.courierId).toBe(riderA)
      expect(payout.deliveryId).toBe(deliveryId)
      expect(payout.stopReturnOf).toBe(returnEvent!.id)
      expect(payout.settledAt).toBeNull()
      expect(payout.message).toBe('Dispatch stopped (heat): delivery returned to waiting')

      // Bug (d) guard: compensationRepo.create MUST receive the open tx (not default prisma outside the tx)
      // and execute strictly between tx begin and tx commit.
      expect(createSpy).toHaveBeenCalledTimes(1)
      expect((createSpy.mock.calls[0]![1] as any)?.txTag).toEqual({ txId: 1 })
      const tx1Events = txLog.filter((entry) => entry.txId === 1).map((entry) => entry.event)
      expect(tx1Events).toEqual([
        'begin',
        'delivery.update:ASSIGNING_COURIER',
        'event.create:RETURNED_TO_WAITING',
        'comp.create:DISPATCH_STOP',
        'event.create:COURIER_PAID_FOR_DISPATCH_STOP',
        'commit',
      ])

      // Pay record keeps courierId (eventRow allow list), equal old/new status, and full messageParams
      expect(paidEvent).toMatchObject({
        deliveryId,
        type: EnumDeliveryEventType.COURIER_PAID_FOR_DISPATCH_STOP,
        actor: EnumEventActor.ADMIN,
        courierId: riderA,
        oldStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
        newStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
        transitionSuccessful: true,
        messageCode: 'COURIER_PAID_FOR_DISPATCH_STOP',
        messageParams: {
          courierId: riderA,
          amount: 650,
          currency: 'EUR',
          policy: 'FULL_COMPENSATION',
          awardId: payout.id,
        },
      })

      // Running startWork a second time (even if startedAt were still null) finds nothing to return and pays nothing more.
      await dispatchStopService.startWork(makeStop(), EnumEventActor.SYSTEM)
      expect(compensationRows).toHaveLength(1)
      expect(eventRows).toHaveLength(2)
    })

    test('pickup wins the race against the stop: updateIfMatches misses, so no return event, no payout row, and no pay event are saved', async () => {
      // Delivery looks ACCEPTED on read, then moves to PICKED_UP before the conditional write lands.
      deliveryRepo.updateIfMatches.mockImplementationOnce(async () => {
        deliveryState.set(deliveryId, makeDelivery(deliveryId, { status: EnumDeliveryStatus.PICKED_UP }))
        return false
      })

      const res = await eventService.returnToWaitingForDispatchStop(
        deliveryId,
        riderA,
        EnumEventActor.ADMIN,
        eventText('DISPATCH_STOP_RETURNED', { reason: EnumDispatchStopReason.STORM }),
        {
          menu: { FULL_COMPENSATION: 100 },
          defaultPolicy: 'FULL_COMPENSATION',
          message: 'Dispatch stopped (storm): delivery returned to waiting',
        }
      )

      expect(res).toEqual({ returned: false })
      expect(compensationRows).toHaveLength(0)
      expect(eventRows).toHaveLength(0)
      expect(deliveryState.get(deliveryId).status).toBe(EnumDeliveryStatus.PICKED_UP)
    })
  })

  // =========================================================================
  // AC-2: Admin Reassign saves COURIER_PAID_FOR_REASSIGNMENT with the move
  // =========================================================================
  describe('AC-2: Admin Reassign pay record commits with the REASSIGNED move', () => {
    test('happy path: reassignDelivery writes the REASSIGNED and COURIER_PAID_FOR_REASSIGNMENT records in the same transaction as the move', async () => {
      await domainService.reassignDelivery(
        deliveryId,
        riderB,
        'HALF_COMPENSATION',
        'Closer rider',
        { admin: { id: adminUserId, email: 'ops@coop.gr', username: 'ops' } }
      )

      // Award row exists for the dropped rider (50% of 650 = 325)
      expect(compensationRows).toHaveLength(1)
      const award = compensationRows[0]!
      expect(award.reason).toBe(EnumCourierCompensationReason.REASSIGNMENT)
      expect(award.courierId).toBe(riderA)
      expect(award.amount).toBe(325)
      expect(award.policy).toBe('HALF_COMPENSATION')

      // Both REASSIGNED and COURIER_PAID_FOR_REASSIGNMENT committed in the same transaction as the move
      const reassignedEvent = eventRows.find((e) => e.type === EnumDeliveryEventType.REASSIGNED)
      const paidEvent = eventRows.find((e) => e.type === EnumDeliveryEventType.COURIER_PAID_FOR_REASSIGNMENT)
      expect(reassignedEvent).toBeDefined()
      expect(paidEvent).toBeDefined()
      expect(reassignedEvent!.tx).toEqual({ txId: 1 })
      expect(paidEvent!.tx).toEqual({ txId: 1 })
      expect(paidEvent).toMatchObject({
        deliveryId,
        type: EnumDeliveryEventType.COURIER_PAID_FOR_REASSIGNMENT,
        actor: EnumEventActor.ADMIN,
        courierId: riderA,
        oldStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
        newStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
        transitionSuccessful: true,
        messageCode: 'COURIER_PAID_FOR_REASSIGNMENT',
        messageParams: {
          courierId: riderA,
          amount: 325,
          currency: 'EUR',
          policy: 'HALF_COMPENSATION',
          awardId: award.id,
        },
      })
    })

    test('move misses (race): neither REASSIGNED nor COURIER_PAID_FOR_REASSIGNMENT is saved, and the award row is rolled back', async () => {
      // Simulate the rider picking up between reassignDelivery's read and the conditional write.
      deliveryRepo.updateIfMatches.mockResolvedValueOnce(false)
      jest.spyOn((domainService as any).logger, 'error').mockImplementation(() => {})

      await expect(
        domainService.reassignDelivery(
          deliveryId,
          riderB,
          'FULL_COMPENSATION',
          'Too late',
          { admin: { id: adminUserId, email: 'ops@coop.gr', username: 'ops' } }
        )
      ).rejects.toThrow(CantUpdateDeliveryStatusError)

      expect(eventRows.filter((e) => e.type === EnumDeliveryEventType.REASSIGNED && e.transitionSuccessful)).toEqual([])
      expect(eventRows.filter((e) => e.type === EnumDeliveryEventType.COURIER_PAID_FOR_REASSIGNMENT)).toEqual([])
      // Award row was rolled back (deleted) by reassignDelivery
      expect(compensationRows).toHaveLength(0)
    })
  })

  // =========================================================================
  // AC-3: Settling at drop off (same rider only, standing Reassign only)
  // =========================================================================
  describe('AC-3: Settling at drop off settles only the same rider and only eligible payouts', () => {
    test('rider A loses delivery to a stop, takes it back, and drops it off: settles A stop payout with COURIER_PAY_SETTLED (actor SYSTEM) in one tx', async () => {
      const stopAward = seedCompensation({
        id: 'comp-stop-A',
        courierId: riderA,
        deliveryId,
        amount: 650,
        reason: EnumCourierCompensationReason.DISPATCH_STOP,
      })
      deliveryState.set(
        deliveryId,
        makeDelivery(deliveryId, {
          status: EnumDeliveryStatus.COURIER_ARRIVED_AT_DROPOFF_LOCATION,
          courierId: riderA,
        })
      )

      await eventService.processDeliveryEvent({
        deliveryId,
        type: EnumDeliveryEventType.DROPPED_OFF,
        actor: EnumEventActor.COURIER,
        source: EnumDeliveryEventSource.OPENCOURIER,
        deliveredData: {},
      })

      expect(deliveryState.get(deliveryId).status).toBe(EnumDeliveryStatus.DROPPED_OFF)
      expect(stopAward.settledAt).toBeInstanceOf(Date)

      const settledEvents = eventRows.filter((e) => e.type === EnumDeliveryEventType.COURIER_PAY_SETTLED)
      expect(settledEvents).toHaveLength(1)
      expect(settledEvents[0]).toMatchObject({
        deliveryId,
        type: EnumDeliveryEventType.COURIER_PAY_SETTLED,
        actor: EnumEventActor.SYSTEM,
        courierId: riderA,
        oldStatus: EnumDeliveryStatus.DROPPED_OFF,
        newStatus: EnumDeliveryStatus.DROPPED_OFF,
        transitionSuccessful: true,
        messageCode: 'COURIER_PAY_SETTLED',
        messageParams: {
          courierId: riderA,
          amount: 650,
          currency: 'EUR',
          awardId: 'comp-stop-A',
        },
      })
      // Settling mark and COURIER_PAY_SETTLED record committed in the same transaction
      const settleTxId = (settledEvents[0]!.tx as any)?.txId
      expect(settleTxId).toBeDefined()
      expect(txLog.filter((entry) => entry.txId === settleTxId).map((e) => e.event)).toEqual([
        'begin',
        'comp.settle:comp-stop-A',
        'event.create:COURIER_PAY_SETTLED',
        'commit',
      ])
    })

    test('admin finish for rider (DROPPED_OFF actor ADMIN) also settles that rider payout with COURIER_PAY_SETTLED actor SYSTEM', async () => {
      const stopAward = seedCompensation({
        id: 'comp-stop-admin-finish',
        courierId: riderA,
        deliveryId,
        amount: 650,
        reason: EnumCourierCompensationReason.DISPATCH_STOP,
      })
      deliveryState.set(
        deliveryId,
        makeDelivery(deliveryId, {
          status: EnumDeliveryStatus.PICKED_UP,
          courierId: riderA,
        })
      )

      await eventService.processDeliveryEvent({
        deliveryId,
        type: EnumDeliveryEventType.DROPPED_OFF,
        actor: EnumEventActor.ADMIN,
        source: EnumDeliveryEventSource.OPENCOURIER,
        deliveredData: {},
      })

      expect(stopAward.settledAt).toBeInstanceOf(Date)
      const settled = eventRows.find((e) => e.type === EnumDeliveryEventType.COURIER_PAY_SETTLED)
      expect(settled).toMatchObject({
        actor: EnumEventActor.SYSTEM,
        courierId: riderA,
      })
    })

    test('another rider delivers (stop took from A, B delivers): A payout stays unsettled and untouched', async () => {
      const awardA = seedCompensation({
        id: 'comp-stop-riderA',
        courierId: riderA,
        deliveryId,
        amount: 650,
        reason: EnumCourierCompensationReason.DISPATCH_STOP,
      })
      deliveryState.set(
        deliveryId,
        makeDelivery(deliveryId, {
          status: EnumDeliveryStatus.ON_THE_WAY,
          courierId: riderB,
        })
      )

      await eventService.processDeliveryEvent({
        deliveryId,
        type: EnumDeliveryEventType.DROPPED_OFF,
        actor: EnumEventActor.COURIER,
        source: EnumDeliveryEventSource.OPENCOURIER,
        deliveredData: {},
      })

      expect(awardA.settledAt).toBeNull()
      expect(eventRows.filter((e) => e.type === EnumDeliveryEventType.COURIER_PAY_SETTLED)).toEqual([])
    })

    test('reassigned A -> B -> A and A delivers: settles A standing REASSIGNMENT payout and leaves B untouched', async () => {
      const awardA = seedCompensation({
        id: 'comp-reassign-A',
        courierId: riderA,
        deliveryId,
        amount: 650,
        reason: EnumCourierCompensationReason.REASSIGNMENT,
      })
      const awardB = seedCompensation({
        id: 'comp-reassign-B',
        courierId: riderB,
        deliveryId,
        amount: 650,
        reason: EnumCourierCompensationReason.REASSIGNMENT,
      })
      // Both REASSIGNED events succeeded on the trail
      eventRows.push(
        {
          id: 'evt-reassigned-A',
          deliveryId,
          type: EnumDeliveryEventType.REASSIGNED,
          actor: EnumEventActor.ADMIN,
          courierId: riderB,
          oldStatus: EnumDeliveryStatus.ACCEPTED,
          newStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
          transitionSuccessful: true,
          message: 'reassigned (award comp-reassign-A)',
          messageCode: 'REASSIGNED_WITH_NOTE',
          messageParams: { awardId: 'comp-reassign-A' },
          tx: null,
        },
        {
          id: 'evt-reassigned-B',
          deliveryId,
          type: EnumDeliveryEventType.REASSIGNED,
          actor: EnumEventActor.ADMIN,
          courierId: riderA,
          oldStatus: EnumDeliveryStatus.ACCEPTED,
          newStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
          transitionSuccessful: true,
          message: 'reassigned (award comp-reassign-B)',
          messageCode: 'REASSIGNED_WITH_NOTE',
          messageParams: { awardId: 'comp-reassign-B' },
          tx: null,
        }
      )

      const count = await eventService.settlePayoutsAtDropOff(deliveryId, riderA)

      expect(count).toBe(1)
      expect(awardA.settledAt).toBeInstanceOf(Date)
      expect(awardB.settledAt).toBeNull()
      const settled = eventRows.filter((e) => e.type === EnumDeliveryEventType.COURIER_PAY_SETTLED)
      expect(settled).toHaveLength(1)
      expect(settled[0]!.messageParams).toMatchObject({ awardId: 'comp-reassign-A', courierId: riderA })
    })

    test('a REASSIGNMENT row without a successful REASSIGNED event naming it (e.g. award being rolled back) is NOT settled', async () => {
      const rollingBackAward = seedCompensation({
        id: 'comp-rolling-back',
        courierId: riderA,
        deliveryId,
        amount: 650,
        reason: EnumCourierCompensationReason.REASSIGNMENT,
      })
      // Only a FAILED REASSIGNED row exists (or none at all) — not a successful one.
      eventRows.push({
        id: 'evt-reassigned-failed',
        deliveryId,
        type: EnumDeliveryEventType.REASSIGNED,
        actor: EnumEventActor.ADMIN,
        courierId: riderB,
        oldStatus: EnumDeliveryStatus.PICKED_UP,
        newStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
        transitionSuccessful: false,
        message: 'failed (award comp-rolling-back)',
        messageCode: 'REASSIGNED_WITH_NOTE',
        messageParams: { awardId: 'comp-rolling-back' },
        tx: null,
      })

      const count = await eventService.settlePayoutsAtDropOff(deliveryId, riderA)

      expect(count).toBe(0)
      expect(rollingBackAward.settledAt).toBeNull()
      expect(eventRows.filter((e) => e.type === EnumDeliveryEventType.COURIER_PAY_SETTLED)).toEqual([])
    })

    test('two stops on the same delivery then delivered by the same rider: settles BOTH payouts with two COURIER_PAY_SETTLED events', async () => {
      const stop1 = seedCompensation({
        id: 'comp-stop-1',
        courierId: riderA,
        deliveryId,
        amount: 650,
        reason: EnumCourierCompensationReason.DISPATCH_STOP,
        createdAt: new Date('2026-12-12T10:05:00.000Z'),
      })
      const stop2 = seedCompensation({
        id: 'comp-stop-2',
        courierId: riderA,
        deliveryId,
        amount: 650,
        reason: EnumCourierCompensationReason.DISPATCH_STOP,
        createdAt: new Date('2026-12-12T11:05:00.000Z'),
      })

      const count = await eventService.settlePayoutsAtDropOff(deliveryId, riderA)

      expect(count).toBe(2)
      expect(stop1.settledAt).toBeInstanceOf(Date)
      expect(stop2.settledAt).toBeInstanceOf(Date)
      const settled = eventRows.filter((e) => e.type === EnumDeliveryEventType.COURIER_PAY_SETTLED)
      expect(settled.map((e) => e.messageParams?.awardId)).toEqual(['comp-stop-1', 'comp-stop-2'])
    })

    test('cancel after taking the delivery back settles nothing', async () => {
      const stopAward = seedCompensation({
        id: 'comp-stop-before-cancel',
        courierId: riderA,
        deliveryId,
        amount: 650,
        reason: EnumCourierCompensationReason.DISPATCH_STOP,
      })
      deliveryState.set(
        deliveryId,
        makeDelivery(deliveryId, {
          status: EnumDeliveryStatus.ACCEPTED,
          courierId: riderA,
        })
      )
      // Avoid unrelated cancellation settlement mocks failing this check
      jest.spyOn(eventService, 'settleCancellation').mockResolvedValue(undefined)

      await eventService.processDeliveryEvent({
        deliveryId,
        type: EnumDeliveryEventType.CANCELED,
        actor: EnumEventActor.PARTNER,
        source: EnumDeliveryEventSource.PARTNER_APP,
      })

      expect(stopAward.settledAt).toBeNull()
      expect(eventRows.filter((e) => e.type === EnumDeliveryEventType.COURIER_PAY_SETTLED)).toEqual([])
    })

    test('another leg drop off settles nothing on the first leg', async () => {
      const leg1Award = seedCompensation({
        id: 'comp-leg-1',
        courierId: riderA,
        deliveryId,
        amount: 650,
        reason: EnumCourierCompensationReason.DISPATCH_STOP,
      })
      deliveryState.set(
        secondLegId,
        makeDelivery(secondLegId, {
          status: EnumDeliveryStatus.ON_THE_WAY,
          courierId: riderA,
          orderReference: 'ORD-MULTI-1',
        })
      )

      await eventService.processDeliveryEvent({
        deliveryId: secondLegId,
        type: EnumDeliveryEventType.DROPPED_OFF,
        actor: EnumEventActor.COURIER,
        source: EnumDeliveryEventSource.OPENCOURIER,
        deliveredData: {},
      })

      expect(leg1Award.settledAt).toBeNull()
      expect(eventRows.filter((e) => e.type === EnumDeliveryEventType.COURIER_PAY_SETTLED)).toEqual([])
    })

    test('other compensation reasons (WAITING, CANCELLATION, REMOVAL, RETURN_TRIP, REVIEW) are never settled', async () => {
      const otherReasons = [
        EnumCourierCompensationReason.WAITING,
        EnumCourierCompensationReason.CANCELLATION,
        EnumCourierCompensationReason.REMOVAL,
        EnumCourierCompensationReason.RETURN_TRIP,
        EnumCourierCompensationReason.REVIEW,
      ]
      const rows = otherReasons.map((reason) => seedCompensation({ courierId: riderA, deliveryId, reason, amount: 200 }))

      const count = await eventService.settlePayoutsAtDropOff(deliveryId, riderA)

      expect(count).toBe(0)
      for (const row of rows) expect(row.settledAt).toBeNull()
      expect(eventRows.filter((e) => e.type === EnumDeliveryEventType.COURIER_PAY_SETTLED)).toEqual([])
    })

    test('running settlePayoutsAtDropOff a second time settles nothing and emits no duplicate COURIER_PAY_SETTLED', async () => {
      seedCompensation({
        id: 'comp-once',
        courierId: riderA,
        deliveryId,
        amount: 650,
        reason: EnumCourierCompensationReason.DISPATCH_STOP,
      })

      expect(await eventService.settlePayoutsAtDropOff(deliveryId, riderA)).toBe(1)
      expect(await eventService.settlePayoutsAtDropOff(deliveryId, riderA)).toBe(0)
      expect(eventRows.filter((e) => e.type === EnumDeliveryEventType.COURIER_PAY_SETTLED)).toHaveLength(1)
    })

    test('if markSettled returns false (concurrent settle won the conditional write), no COURIER_PAY_SETTLED is saved', async () => {
      seedCompensation({
        id: 'comp-raced',
        courierId: riderA,
        deliveryId,
        amount: 650,
        reason: EnumCourierCompensationReason.DISPATCH_STOP,
      })
      jest.spyOn(compensationRepo, 'markSettled').mockResolvedValueOnce(false)

      const count = await eventService.settlePayoutsAtDropOff(deliveryId, riderA)

      expect(count).toBe(0)
      expect(eventRows.filter((e) => e.type === EnumDeliveryEventType.COURIER_PAY_SETTLED)).toEqual([])
    })

    // Spec 0068 (AC-3): all settledAt marks and COURIER_PAY_SETTLED records commit together in one transaction.
    test('settlePayoutsAtDropOff rolls back the first row settledAt and record when the second row record fails', async () => {
      const stop1 = seedCompensation({
        id: 'comp-rollback-1',
        courierId: riderA,
        deliveryId,
        amount: 650,
        reason: EnumCourierCompensationReason.DISPATCH_STOP,
        createdAt: new Date('2026-12-12T10:05:00.000Z'),
      })
      const stop2 = seedCompensation({
        id: 'comp-rollback-2',
        courierId: riderA,
        deliveryId,
        amount: 650,
        reason: EnumCourierCompensationReason.DISPATCH_STOP,
        createdAt: new Date('2026-12-12T11:05:00.000Z'),
      })

      // Let the first COURIER_PAY_SETTLED record succeed inside the tx, then fail on the second one.
      const originalCreate = deliveryEventRepo.create.bind(deliveryEventRepo)
      let settledRecordCalls = 0
      jest.spyOn(deliveryEventRepo, 'create').mockImplementation(async (data, tx) => {
        if (data.type === EnumDeliveryEventType.COURIER_PAY_SETTLED) {
          settledRecordCalls += 1
          if (settledRecordCalls === 2) {
            throw new Error('DB failure on second COURIER_PAY_SETTLED record')
          }
        }
        return originalCreate(data, tx)
      })

      await expect(eventService.settlePayoutsAtDropOff(deliveryId, riderA)).rejects.toThrow(
        'DB failure on second COURIER_PAY_SETTLED record'
      )

      // Both payouts must remain unsettled and no COURIER_PAY_SETTLED record may be committed.
      expect(stop1.settledAt).toBeNull()
      expect(stop2.settledAt).toBeNull()
      expect(eventRows.filter((e) => e.type === EnumDeliveryEventType.COURIER_PAY_SETTLED)).toEqual([])
      expect(txLog.filter((entry) => entry.txId === 1).map((entry) => entry.event)).toContain('rollback')

      // Once the DB recovers, a retry settles both rows cleanly.
      const count = await eventService.settlePayoutsAtDropOff(deliveryId, riderA)
      expect(count).toBe(2)
      expect(stop1.settledAt).toBeInstanceOf(Date)
      expect(stop2.settledAt).toBeInstanceOf(Date)
      expect(eventRows.filter((e) => e.type === EnumDeliveryEventType.COURIER_PAY_SETTLED)).toHaveLength(2)
    })
  })

  // =========================================================================
  // AC-7: Guard never throws into drop off and logs PAY_SETTLE_FAILED
  // =========================================================================
  describe('AC-7: settlePayoutsAtDropOffGuarded never breaks drop off and logs PAY_SETTLE_FAILED', () => {
    test('when settling throws during DROPPED_OFF, the drop off stands, matching still runs, and one PAY_SETTLE_FAILED line names delivery, rider and unsettled rows', async () => {
      seedCompensation({
        id: 'comp-unsettled-1',
        courierId: riderA,
        deliveryId,
        amount: 650,
        reason: EnumCourierCompensationReason.DISPATCH_STOP,
      })
      seedCompensation({
        id: 'comp-unsettled-2',
        courierId: riderA,
        deliveryId,
        amount: 325,
        reason: EnumCourierCompensationReason.DISPATCH_STOP,
      })
      deliveryState.set(
        deliveryId,
        makeDelivery(deliveryId, {
          status: EnumDeliveryStatus.ON_THE_WAY,
          courierId: riderA,
        })
      )
      jest.spyOn(eventService, 'settlePayoutsAtDropOff').mockRejectedValueOnce(new Error('DB write timeout'))
      const matchSpy = jest.spyOn(eventService, 'matchWaitingDeliveries').mockResolvedValue(undefined)
      const errorSpy = jest.spyOn((eventService as any).logger, 'error').mockImplementation(() => {})

      await expect(
        eventService.processDeliveryEvent({
          deliveryId,
          type: EnumDeliveryEventType.DROPPED_OFF,
          actor: EnumEventActor.COURIER,
          source: EnumDeliveryEventSource.OPENCOURIER,
          deliveredData: {},
        })
      ).resolves.toBeUndefined()

      expect(deliveryState.get(deliveryId).status).toBe(EnumDeliveryStatus.DROPPED_OFF)
      expect(matchSpy).toHaveBeenCalledTimes(1)
      expect(errorSpy).toHaveBeenCalledTimes(1)
      const logged = String(errorSpy.mock.calls[0]![0])
      expect(logged).toContain('PAY_SETTLE_FAILED')
      expect(logged).toContain(`deliveryId=${deliveryId}`)
      expect(logged).toContain(`courierId=${riderA}`)
      expect(logged).toContain('comp-unsettled-1:650')
      expect(logged).toContain('comp-unsettled-2:325')
    })

    test('even if the fallback read inside the guard throws, it still resolves and logs PAY_SETTLE_FAILED with delivery and rider', async () => {
      jest.spyOn(eventService, 'settlePayoutsAtDropOff').mockRejectedValueOnce(new Error('Tx failed'))
      jest.spyOn(compensationRepo, 'findUnsettledTakenAwayPayouts').mockRejectedValueOnce(new Error('Read failed'))
      const errorSpy = jest.spyOn((eventService as any).logger, 'error').mockImplementation(() => {})

      await expect(eventService.settlePayoutsAtDropOffGuarded(deliveryId, riderA)).resolves.toBeUndefined()

      expect(errorSpy).toHaveBeenCalledTimes(1)
      expect(String(errorSpy.mock.calls[0]![0])).toContain(
        `PAY_SETTLE_FAILED deliveryId=${deliveryId} courierId=${riderA} unsettled=unknown`
      )
    })
  })

  // =========================================================================
  // AC-8: Broken payout setting or failed payout write still returns the job
  // =========================================================================
  describe('AC-8: Dispatch stop safety first — broken payout setting or failed payout write still returns the job', () => {
    test('broken default payout policy (not in menu): still returns delivery to waiting, saves no payout row or pay event, reports payoutFailed and logs DISPATCH_STOP_PAYOUT_FAILED', async () => {
      configDomainService.instanceConfig.getReassignmentPayoutDefaultPolicy.mockResolvedValue('NONEXISTENT_POLICY')
      const eventErrorSpy = jest.spyOn((eventService as any).logger, 'error').mockImplementation(() => {})
      const stopErrorSpy = jest.spyOn((dispatchStopService as any).logger, 'error').mockImplementation(() => {})

      await dispatchStopService.startWork(makeStop(), EnumEventActor.ADMIN)

      expect(deliveryState.get(deliveryId).status).toBe(EnumDeliveryStatus.ASSIGNING_COURIER)
      expect(deliveryState.get(deliveryId).courierId).toBeNull()
      expect(compensationRows).toHaveLength(0)
      expect(eventRows.map((e) => e.type)).toEqual([EnumDeliveryEventType.RETURNED_TO_WAITING])
      expect(eventErrorSpy).toHaveBeenCalledWith(expect.stringContaining(`delivery ${deliveryId} could not be worked out`))
      expect(stopErrorSpy).toHaveBeenCalledWith(expect.stringContaining('DISPATCH_STOP_PAYOUT_FAILED'))
      expect(stopErrorSpy).toHaveBeenCalledWith(expect.stringContaining(deliveryId))
      expect(stopErrorSpy).toHaveBeenCalledWith(expect.stringContaining(riderA))
    })

    test('unreadable payout settings (config throws): warns first, still returns the delivery without payout, and logs DISPATCH_STOP_PAYOUT_FAILED with totalCompensation and currencyCode', async () => {
      configDomainService.instanceConfig.getReassignmentPayoutPolicies.mockRejectedValueOnce(new Error('Config DB down'))
      const stopWarnSpy = jest.spyOn((dispatchStopService as any).logger, 'warn').mockImplementation(() => {})
      const stopErrorSpy = jest.spyOn((dispatchStopService as any).logger, 'error').mockImplementation(() => {})

      await dispatchStopService.startWork(makeStop(), EnumEventActor.ADMIN)

      expect(deliveryState.get(deliveryId).status).toBe(EnumDeliveryStatus.ASSIGNING_COURIER)
      expect(deliveryState.get(deliveryId).courierId).toBeNull()
      expect(compensationRows).toHaveLength(0)
      expect(eventRows.map((e) => e.type)).toEqual([EnumDeliveryEventType.RETURNED_TO_WAITING])
      expect(stopWarnSpy).toHaveBeenCalledTimes(1)
      expect(stopWarnSpy).toHaveBeenCalledWith(
        expect.stringContaining(`The payout rules could not be read for delivery ${deliveryId}`)
      )
      expect(stopErrorSpy).toHaveBeenCalledTimes(1)
      expect(stopErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          `DISPATCH_STOP_PAYOUT_FAILED {"deliveryId":"${deliveryId}","droppedCourierId":"${riderA}","totalCompensation":650,"weatherFee":null,"currencyCode":"EUR"}`
        )
      )
      expect(stopWarnSpy.mock.invocationCallOrder[0]!).toBeLessThan(stopErrorSpy.mock.invocationCallOrder[0]!)
    })

    // Spec 0068 review (AC-8): if the payout rules cannot be read AND the pickup wins the race,
    // no job was taken away so DISPATCH_STOP_PAYOUT_FAILED must NOT be logged.
    test('unreadable payout settings when pickup wins the race (returned false): warns only and logs NO DISPATCH_STOP_PAYOUT_FAILED line', async () => {
      configDomainService.instanceConfig.getReassignmentPayoutPolicies.mockRejectedValueOnce(new Error('Config DB down'))
      // Simulate the rider picking up between findAllHeldBeforePickup and updateIfMatches.
      deliveryRepo.updateIfMatches.mockImplementationOnce(async () => {
        deliveryState.set(deliveryId, makeDelivery(deliveryId, { status: EnumDeliveryStatus.PICKED_UP }))
        return false
      })
      const stopWarnSpy = jest.spyOn((dispatchStopService as any).logger, 'warn').mockImplementation(() => {})
      const stopErrorSpy = jest.spyOn((dispatchStopService as any).logger, 'error').mockImplementation(() => {})

      await dispatchStopService.startWork(makeStop(), EnumEventActor.ADMIN)

      expect(deliveryState.get(deliveryId).status).toBe(EnumDeliveryStatus.PICKED_UP)
      expect(compensationRows).toHaveLength(0)
      expect(eventRows).toHaveLength(0)
      expect(stopWarnSpy).toHaveBeenCalledTimes(1)
      expect(stopWarnSpy).toHaveBeenCalledWith(
        expect.stringContaining(`The payout rules could not be read for delivery ${deliveryId}`)
      )
      expect(stopErrorSpy).not.toHaveBeenCalled()
    })

    test('failed payout row write inside the return transaction: retries the return ONCE without payout, delivery returns to waiting, no payout row or pay event, payoutFailed true, DISPATCH_STOP_PAYOUT_FAILED logged', async () => {
      jest.spyOn(compensationRepo, 'create').mockRejectedValueOnce(new Error('Constraint / write failure on payout'))
      const eventErrorSpy = jest.spyOn((eventService as any).logger, 'error').mockImplementation(() => {})
      const stopErrorSpy = jest.spyOn((dispatchStopService as any).logger, 'error').mockImplementation(() => {})

      await dispatchStopService.startWork(makeStop(), EnumEventActor.ADMIN)

      // First tx rolled back; second tx committed the return without payout
      expect(deliveryRepo.inTransaction).toHaveBeenCalledTimes(2)
      expect(deliveryState.get(deliveryId).status).toBe(EnumDeliveryStatus.ASSIGNING_COURIER)
      expect(deliveryState.get(deliveryId).courierId).toBeNull()
      expect(compensationRows).toHaveLength(0)
      expect(eventRows.map((e) => e.type)).toEqual([EnumDeliveryEventType.RETURNED_TO_WAITING])
      expect(eventErrorSpy).toHaveBeenCalledWith(expect.stringContaining('returning it without the payout'))
      expect(stopErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          `DISPATCH_STOP_PAYOUT_FAILED {"deliveryId":"${deliveryId}","droppedCourierId":"${riderA}","totalCompensation":650,"weatherFee":0,"currencyCode":"EUR"}`
        )
      )
    })

    // Spec 0068 (AC-8): failure on the COURIER_PAID_FOR_DISPATCH_STOP record write inside the payout step
    // must roll back the compensation row and still retry the return once without payout.
    test('failed COURIER_PAID_FOR_DISPATCH_STOP record write inside the payout step: rolls back payout row, retries return once unpaid, and logs DISPATCH_STOP_PAYOUT_FAILED', async () => {
      const originalCreate = deliveryEventRepo.create.bind(deliveryEventRepo)
      jest.spyOn(deliveryEventRepo, 'create').mockImplementation(async (data, tx) => {
        if (data.type === EnumDeliveryEventType.COURIER_PAID_FOR_DISPATCH_STOP) {
          throw new Error('Write failure on COURIER_PAID_FOR_DISPATCH_STOP record')
        }
        return originalCreate(data, tx)
      })
      const eventErrorSpy = jest.spyOn((eventService as any).logger, 'error').mockImplementation(() => {})
      const stopErrorSpy = jest.spyOn((dispatchStopService as any).logger, 'error').mockImplementation(() => {})

      await dispatchStopService.startWork(makeStop(), EnumEventActor.ADMIN)

      expect(deliveryRepo.inTransaction).toHaveBeenCalledTimes(2)
      expect(deliveryState.get(deliveryId).status).toBe(EnumDeliveryStatus.ASSIGNING_COURIER)
      expect(deliveryState.get(deliveryId).courierId).toBeNull()
      // Compensation row from tx 1 was rolled back when the pay record failed.
      expect(compensationRows).toHaveLength(0)
      expect(eventRows.map((e) => e.type)).toEqual([EnumDeliveryEventType.RETURNED_TO_WAITING])
      expect(eventErrorSpy).toHaveBeenCalledWith(expect.stringContaining('returning it without the payout'))
      expect(stopErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          `DISPATCH_STOP_PAYOUT_FAILED {"deliveryId":"${deliveryId}","droppedCourierId":"${riderA}","totalCompensation":650,"weatherFee":0,"currencyCode":"EUR"}`
        )
      )
    })

    // Spec 0068 review (AC-8 / value 4): a failure BEFORE the payout step (updateIfMatches throws, not committed)
    // is NOT a payout error — it must be thrown on so the stop's next tick retries the paid return, never stripped unpaid.
    test('failed return write (updateIfMatches throws before payout step, not committed): throws on and does NOT run the unpaid retry', async () => {
      deliveryRepo.updateIfMatches.mockRejectedValueOnce(new Error('DB connection blip during updateIfMatches'))
      const eventErrorSpy = jest.spyOn((eventService as any).logger, 'error').mockImplementation(() => {})

      await expect(
        eventService.returnToWaitingForDispatchStop(
          deliveryId,
          riderA,
          EnumEventActor.ADMIN,
          eventText('DISPATCH_STOP_RETURNED', { reason: EnumDispatchStopReason.HEAT }),
          {
            menu: { FULL_COMPENSATION: 100 },
            defaultPolicy: 'FULL_COMPENSATION',
            message: 'Dispatch stopped (heat): delivery returned to waiting',
          }
        )
      ).rejects.toThrow('DB connection blip during updateIfMatches')

      expect(deliveryRepo.inTransaction).toHaveBeenCalledTimes(1)
      expect(deliveryState.get(deliveryId).status).toBe(EnumDeliveryStatus.ACCEPTED)
      expect(deliveryState.get(deliveryId).courierId).toBe(riderA)
      expect(compensationRows).toHaveLength(0)
      expect(eventRows).toHaveLength(0)
      expect(eventErrorSpy).not.toHaveBeenCalledWith(expect.stringContaining('returning it without the payout'))
    })

    // Spec 0068 review (AC-8 / value 4): same when the RETURNED_TO_WAITING insert itself throws before the payout step.
    test('failed RETURNED_TO_WAITING insert before payout step (not committed): throws on and does NOT run the unpaid retry', async () => {
      const originalCreate = deliveryEventRepo.create.bind(deliveryEventRepo)
      jest.spyOn(deliveryEventRepo, 'create').mockImplementationOnce(async (data, tx) => {
        if (data.type === EnumDeliveryEventType.RETURNED_TO_WAITING) {
          throw new Error('DB deadlock during RETURNED_TO_WAITING insert')
        }
        return originalCreate(data, tx)
      })
      const eventErrorSpy = jest.spyOn((eventService as any).logger, 'error').mockImplementation(() => {})

      await expect(
        eventService.returnToWaitingForDispatchStop(
          deliveryId,
          riderA,
          EnumEventActor.ADMIN,
          eventText('DISPATCH_STOP_RETURNED', { reason: EnumDispatchStopReason.HEAT }),
          {
            menu: { FULL_COMPENSATION: 100 },
            defaultPolicy: 'FULL_COMPENSATION',
            message: 'Dispatch stopped (heat): delivery returned to waiting',
          }
        )
      ).rejects.toThrow('DB deadlock during RETURNED_TO_WAITING insert')

      expect(deliveryRepo.inTransaction).toHaveBeenCalledTimes(1)
      expect(deliveryState.get(deliveryId).status).toBe(EnumDeliveryStatus.ACCEPTED)
      expect(deliveryState.get(deliveryId).courierId).toBe(riderA)
      expect(compensationRows).toHaveLength(0)
      expect(eventRows).toHaveLength(0)
      expect(eventErrorSpy).not.toHaveBeenCalledWith(expect.stringContaining('returning it without the payout'))
    })
  })

  // =========================================================================
  // Event route refusal of TAKEN_AWAY_PAY_EVENT_TYPES
  // =========================================================================
  describe('processDeliveryEvent refuses direct submission of the three pay event types', () => {
    test.each([
      EnumDeliveryEventType.COURIER_PAID_FOR_DISPATCH_STOP,
      EnumDeliveryEventType.COURIER_PAID_FOR_REASSIGNMENT,
      EnumDeliveryEventType.COURIER_PAY_SETTLED,
    ])('refuses %s as a failed transition naming the refusal reason and leaves delivery status unchanged', async (type) => {
      const errorSpy = jest.spyOn((eventService as any).logger, 'error').mockImplementation(() => {})

      await eventService.processDeliveryEvent({
        deliveryId,
        type,
        actor: EnumEventActor.ADMIN,
        source: EnumDeliveryEventSource.OPENCOURIER,
        courierId: riderA,
      } as any)

      expect(deliveryState.get(deliveryId).status).toBe(EnumDeliveryStatus.ACCEPTED)
      expect(deliveryRepo.updateIfMatches).not.toHaveBeenCalled()
      expect(deliveryRepo.update).not.toHaveBeenCalled()
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining(`${type} is recorded with the act that paid it only`),
        expect.anything()
      )
      // Recorded only as a failed transition (never a successful pay event)
      const failed = eventRows.find((e) => e.type === type)
      expect(failed).toMatchObject({
        type,
        courierId: riderA,
        transitionSuccessful: false,
        oldStatus: EnumDeliveryStatus.ACCEPTED,
        messageCode: 'TRANSITION_FAILED',
        messageParams: { note: `${type} is recorded with the act that paid it only` },
      })
    })
  })
})

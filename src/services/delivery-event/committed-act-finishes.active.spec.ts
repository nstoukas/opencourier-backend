import { ConfigService } from '@nestjs/config'
import { EventEmitter2 } from '@nestjs/event-emitter'
import {
  DeliveryRemovalRequest,
  DispatchStop,
  EnumCourierCompensationReason,
  EnumDeliveryEventSource,
  EnumDeliveryEventType,
  EnumDeliveryStatus,
  EnumDispatchStopReason,
  EnumEventActor,
  EnumRemovalRequestStatus,
} from '@prisma/types'
import { COMMIT_LOOKUP_GAP_MS, COMMIT_LOOKUP_TRIES, COMMIT_LOOKUP_WAIT_MS } from 'src/constants'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { DeliveryDomainService } from 'src/domains/delivery/delivery.domain.service'
import { DeliveryEntity } from 'src/domains/delivery/entities/delivery.entity'
import { eventText } from 'src/domains/delivery-event/event-text'
import { BullMQService } from 'src/integrations/bullMQ/bullMQ.service'
import { CourierCompensationRepository } from 'src/persistence/repositories/courier-compensation.repository'
import { CourierRepository } from 'src/persistence/repositories/courier.repository'
import { DeliveryEventRepository } from 'src/persistence/repositories/delivery-event.repository'
import { DeliveryRepository } from 'src/persistence/repositories/delivery.repository'
import { CacheHelpers } from '../cache/cache.helpers'
import { CacheService } from '../cache/cache.service'
import { DeliveryCalculationService } from '../delivery-calculation/delivery-calculation.service'
import { DeliveryMatchingService } from '../delivery-matching/delivery-matching.service'
import { DispatchStopService } from '../dispatch-stop/dispatch-stop.service'
import { PartnerWebhookService } from '../partner-webhooks/partner-webhooks.service'
import { OfferPushService } from '../pushNotification/offer-push.service'
import { RemovalRequestService } from '../removal-request/removal-request.service'
import { TaskBusScheduler } from '../taskBus/models/TaskBusScheduler'
import { TaskBusService } from '../taskBus/taskBus.service'
import { WebsocketDispatcher } from '../websocket/models/WebsocketDispatcher'
import { DeliveryEventService } from './delivery-event.service'

// Spec 0063 (row 204): An act whose transaction committed despite a lost reply finishes its work.
// NOTE: A lost database reply after commit cannot be triggered on dev without changing code; these tests
// simulate "commits then throws" by mocking `deliveryRepository.inTransaction` to run its callback with a
// fake `tx` and then reject, while `deliveryEventRepository.existsById` resolves `true` (AC-6).
const CUID_PATTERN = /^c[a-z0-9]{24}$/

describe('Spec 0063: Committed act finishes its work after a lost reply (AC-1 to AC-6)', () => {
  const deliveryId = 'del-0063-1'
  const secondDeliveryId = 'del-0063-2'
  const courierId = 'courier-0063-1'
  const partnerId = 'partner-0063-1'
  const adminUserId = 'admin-0063-1'
  const offerGroupId = 'grp-0063-1'
  const requestId = 'req-0063-1'
  const offeredAt = new Date('2026-12-03T11:59:00.000Z')
  const offerExpiresAt = new Date('2026-12-03T11:59:20.000Z')
  // Safely in the past so wait pay (after 5 free minutes) is always owed on arrived deliveries.
  const arrivedAt = new Date(Date.now() - 20 * 60_000)
  const promisedReadyAt = new Date(Date.now() - 20 * 60_000)
  const leaveOccurredAt = new Date(Date.now())

  let skipSet: Map<string, Set<string>>
  let storedRequest: DeliveryRemovalRequest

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
  let removalRequestService: RemovalRequestService
  let dispatchStopService: DispatchStopService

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

  const makeRemovalRequest = (overrides: Partial<DeliveryRemovalRequest> = {}): DeliveryRemovalRequest => ({
    id: requestId,
    deliveryId,
    courierId,
    reasonId: 'reason-flat-tyre',
    label: 'Flat tyre',
    labelEl: 'Σκασμένο λάστιχο',
    paidToRider: true,
    chargedToRestaurant: false,
    note: 'Rear tyre punctured',
    status: EnumRemovalRequestStatus.OPEN,
    openFor: deliveryId,
    textErasedAt: null,
    createdAt: new Date('2026-12-03T11:50:00.000Z'),
    decidedAt: null,
    decidedByUserId: null,
    decisionNote: null,
    payAmount: null,
    payPolicy: null,
    afterPickup: false,
    settledAt: null,
    ...overrides,
  })

  // Helper for AC-6: simulates a database transaction that runs its statements (so updateIfMatches and
  // deliveryEventRepository.create execute with a fake tx) and then throws as if the reply was lost after commit.
  const mockCommitThenThrow = (error: Error) => {
    deliveryRepository.inTransaction.mockImplementation(async (work: (tx: unknown) => Promise<unknown>) => {
      const fakeTx = { txTag: 'committed-then-lost-reply' }
      await work(fakeTx)
      throw error
    })
    deliveryEventRepository.existsById.mockResolvedValue(true)
  }

  // Helper for rollback / not-committed: inTransaction runs its work and rejects, and existsById answers false.
  const mockThrowNotCommitted = (error: Error) => {
    deliveryRepository.inTransaction.mockImplementation(async (work: (tx: unknown) => Promise<unknown>) => {
      const fakeTx = { txTag: 'rolled-back' }
      await work(fakeTx)
      throw error
    })
    deliveryEventRepository.existsById.mockResolvedValue(false)
  }

  beforeEach(() => {
    skipSet = new Map()
    storedRequest = makeRemovalRequest()

    deliveryRepository = {
      findById: jest.fn(async (id: string) => makeDelivery(id)),
      findByIdOrThrow: jest.fn(async (id: string) => makeDelivery(id)),
      inTransaction: jest.fn(async (work: (tx: unknown) => Promise<unknown>) => work({ txTag: 'normal' })),
      updateIfMatches: jest.fn().mockResolvedValue(true),
      isRiderOnDelivery: jest.fn().mockResolvedValue(true),
      findOpenGroupMembers: jest.fn().mockResolvedValue([]),
      releaseOpenGroupPartners: jest.fn().mockResolvedValue(1),
      findTakenNotAccepted: jest.fn().mockResolvedValue([]),
      settleStopSequence: jest.fn().mockResolvedValue(0),
      findIdsWaitingForCourierOldestFirst: jest.fn().mockResolvedValue([]),
      findOpenOffersForCourier: jest.fn().mockResolvedValue([]),
      findLatestNoCourierAvailableAt: jest.fn().mockResolvedValue(new Map()),
      holdsSiblingLeg: jest.fn().mockResolvedValue(false),
      findAllHeldBeforePickup: jest.fn().mockResolvedValue([]),
    }

    deliveryEventRepository = {
      create: jest.fn(async (row: Record<string, unknown>) => ({ id: 'engine-made-id', ...row })),
      existsById: jest.fn().mockResolvedValue(false),
      findLatestOfTypes: jest.fn().mockResolvedValue(null),
      findLatestAddOnJoinOf: jest.fn().mockResolvedValue(null),
      findWaitEvents: jest.fn().mockResolvedValue([]),
      findWaitPaidMessages: jest.fn().mockResolvedValue([]),
      findMessagesOfType: jest.fn().mockResolvedValue([]),
      hasSuccessfulReassignedWithMessage: jest.fn().mockResolvedValue(false),
      hasSuccessfulRemovalApprovedSince: jest.fn().mockResolvedValue(false),
    }

    courierRepository = {
      findById: jest.fn(async (id: string) => ({ id, userId: `user-${id}` })),
      findByIdOrThrow: jest.fn(async (id: string) => ({ id, userId: `user-${id}` })),
      hasActiveSos: jest.fn().mockResolvedValue(false),
      isDeactivatedWaitingForLock: jest.fn().mockResolvedValue(false),
      clearLocationIfOfflineAndFree: jest.fn().mockResolvedValue(undefined),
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
      sendRemovalRequestDecided: jest.fn().mockResolvedValue(undefined),
    }

    offerPushService = {
      newOffer: jest.fn(),
      jobTakenAway: jest.fn(),
      offerEnded: jest.fn(),
      jobCancelled: jest.fn(),
      removalRequestDecided: jest.fn(),
    }

    partnerWebhookService = {
      sendDeliveryUpdatePartnerWebhook: jest.fn().mockResolvedValue(undefined),
    }

    deliveryMatchingService = {
      findCourierForDelivery: jest.fn().mockResolvedValue(undefined),
    }

    bullMQService = {
      addJob: jest.fn().mockResolvedValue(undefined),
      addRepeatableJob: jest.fn().mockResolvedValue(undefined),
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
        getReassignmentPayoutPolicies: jest.fn().mockResolvedValue({ FULL_COMPENSATION: 100 }),
        getReassignmentPayoutDefaultPolicy: jest.fn().mockResolvedValue('FULL_COMPENSATION'),
        getCancellationPayoutPolicy: jest.fn().mockResolvedValue('FULL_COMPENSATION'),
      },
    }

    dispatchStopRepository = {
      findOn: jest.fn().mockResolvedValue(null),
      markStarted: jest.fn().mockResolvedValue(true),
    }

    // Stateful fake so RemovalRequestService.approve -> settleRemoval sees the claimed APPROVED request.
    removalRequestRepository = {
      findById: jest.fn(async (id: string) => (id === storedRequest.id ? storedRequest : null)),
      updateIfOpen: jest.fn(async (id: string, data: Partial<DeliveryRemovalRequest>) => {
        if (id !== storedRequest.id || storedRequest.status !== EnumRemovalRequestStatus.OPEN) return false
        storedRequest = { ...storedRequest, ...data }
        return true
      }),
      updateIfApproved: jest.fn(async (id: string, data: Partial<DeliveryRemovalRequest>) => {
        if (id !== storedRequest.id || storedRequest.status !== EnumRemovalRequestStatus.APPROVED) return false
        storedRequest = { ...storedRequest, ...data }
        return true
      }),
      closeOpenForDelivery: jest.fn().mockResolvedValue(undefined),
      closeIfOpen: jest.fn().mockResolvedValue(true),
      markSettled: jest.fn(async (id: string) => {
        if (id === storedRequest.id) storedRequest = { ...storedRequest, settledAt: new Date() }
      }),
    }

    courierCompensationRepository = {
      create: jest.fn(async (input: Record<string, unknown>) => ({ id: 'comp-dispatch-stop-1', ...input })),
      findWaitAwards: jest.fn().mockResolvedValue([]),
    }

    partnerChargeRepository = {
      createWaitChargeOnce: jest.fn().mockResolvedValue({ id: 'charge-wait-1' }),
      createRemovalChargeOnce: jest.fn().mockResolvedValue({ id: 'charge-removal-1' }),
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

    removalRequestService = new RemovalRequestService(
      removalRequestRepository,
      deliveryRepository,
      deliveryEventRepository,
      eventService,
      configDomainService
    )

    dispatchStopService = new DispatchStopService(
      dispatchStopRepository,
      deliveryRepository,
      eventService,
      configDomainService,
      bullMQService,
      { registerTaskHandler: jest.fn() } as unknown as TaskBusService,
      // Row 207: the riders' notice, not what this file tests.
      { stopped: jest.fn().mockResolvedValue(0), restarted: jest.fn().mockResolvedValue(0) } as any
    )
  })

  afterEach(() => {
    jest.useRealTimers()
    jest.restoreAllMocks()
  })

  // Spec 0063: flush resolved promise callbacks so sequential setTimeout chains under fake timers can advance.
  const flushMicrotasks = async () => {
    for (let i = 0; i < 10; i++) {
      await Promise.resolve()
    }
  }

  // Advances fake timers in discrete steps, flushing microtasks after each step so retries and timeouts progress.
  const advanceFakeClock = async (steps: number, msPerStep: number) => {
    await flushMicrotasks()
    for (let i = 0; i < steps; i++) {
      jest.advanceTimersByTime(msPerStep)
      await flushMicrotasks()
    }
  }

  // =========================================================================
  // Core writeWithEvent & eventRowCommitted behaviour (AC-1, AC-2, AC-3, AC-5)
  // =========================================================================
  describe('writeWithEvent commit lookup, retries, timeout, and non-writeWithEvent rows', () => {
    const sampleEvent = () => ({
      deliveryId,
      type: EnumDeliveryEventType.HANDED_BACK,
      actor: EnumEventActor.COURIER,
      source: EnumDeliveryEventSource.OPENCOURIER,
      courierId,
      ...eventText('HANDED_BACK', {}),
    })

    const sampleOutcome = {
      transitionSuccessful: true,
      oldStatus: EnumDeliveryStatus.ACCEPTED,
      newStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
    }

    test('AC-1 & AC-2: commits-then-throws passes the same cuid id to create and existsById, logs warning, runs afterEventSaved, returns true', async () => {
      const warnSpy = jest.spyOn((eventService as any).logger, 'warn').mockImplementation(() => {})
      const lostReplyErr = new Error('Connection terminated unexpectedly')
      mockCommitThenThrow(lostReplyErr)

      const result = await eventService.writeWithEvent(
        deliveryId,
        { status: EnumDeliveryStatus.ACCEPTED, courierId },
        { status: EnumDeliveryStatus.ASSIGNING_COURIER, courierId: null },
        sampleEvent(),
        sampleOutcome
      )

      expect(result).toBe(true)

      // Both create and existsById received the exact same cuid generated before the transaction.
      expect(deliveryEventRepository.create).toHaveBeenCalledTimes(1)
      const createdId = deliveryEventRepository.create.mock.calls[0]![0].id
      expect(createdId).toMatch(CUID_PATTERN)
      expect(deliveryEventRepository.existsById).toHaveBeenCalledTimes(1)
      expect(deliveryEventRepository.existsById).toHaveBeenCalledWith(createdId)

      // Logs one warning naming delivery, event type, and the swallowed transaction error.
      expect(warnSpy).toHaveBeenCalledTimes(1)
      const warnMsg = String(warnSpy.mock.calls[0]![0])
      expect(warnMsg).toContain(deliveryId)
      expect(warnMsg).toContain(EnumDeliveryEventType.HANDED_BACK)
      expect(warnMsg).toContain('Connection terminated unexpectedly')

      // afterEventSaved ran as on a normal commit.
      expect(removalRequestRepository.closeOpenForDelivery).toHaveBeenCalledWith(deliveryId)
      expect(courierRepository.clearLocationIfOfflineAndFree).toHaveBeenCalledTimes(1)
    })

    test('AC-2: true on the third try counts as committed (false -> throw -> true)', async () => {
      jest.useFakeTimers()
      const warnSpy = jest.spyOn((eventService as any).logger, 'warn').mockImplementation(() => {})
      const errorSpy = jest.spyOn((eventService as any).logger, 'error').mockImplementation(() => {})
      const txErr = new Error('Socket hang up')

      deliveryRepository.inTransaction.mockImplementationOnce(async (work: (tx: unknown) => Promise<unknown>) => {
        await work({ txTag: 'commit-visible-on-3rd-try' })
        throw txErr
      })
      deliveryEventRepository.existsById
        .mockResolvedValueOnce(false)
        .mockRejectedValueOnce(new Error('DB still reconnecting'))
        .mockResolvedValueOnce(true)

      const promise = eventService.writeWithEvent(
        deliveryId,
        { status: EnumDeliveryStatus.ACCEPTED, courierId },
        { status: EnumDeliveryStatus.ASSIGNING_COURIER, courierId: null },
        sampleEvent(),
        sampleOutcome
      )

      // Advance past the two 300 ms retry gaps between tries 1->2 and 2->3.
      await advanceFakeClock(2, COMMIT_LOOKUP_GAP_MS)
      const result = await promise

      expect(result).toBe(true)
      const createdId = deliveryEventRepository.create.mock.calls[0]![0].id
      expect(createdId).toMatch(CUID_PATTERN)
      expect(deliveryEventRepository.existsById).toHaveBeenCalledTimes(3)
      expect(deliveryEventRepository.existsById).toHaveBeenNthCalledWith(1, createdId)
      expect(deliveryEventRepository.existsById).toHaveBeenNthCalledWith(2, createdId)
      expect(deliveryEventRepository.existsById).toHaveBeenNthCalledWith(3, createdId)

      // The failed 2nd try logged its error, and the 3rd try's success logged the warning and ran afterEventSaved.
      expect(errorSpy).toHaveBeenCalledTimes(1)
      expect(String(errorSpy.mock.calls[0]![0])).toContain(`try 2 of ${COMMIT_LOOKUP_TRIES}`)
      expect(warnSpy).toHaveBeenCalledTimes(1)
      expect(removalRequestRepository.closeOpenForDelivery).toHaveBeenCalledWith(deliveryId)
    })

    test('AC-2 & AC-3: makes exactly 3 tries (COMMIT_LOOKUP_TRIES) and no more, then rethrows the original error', async () => {
      jest.useFakeTimers()
      const warnSpy = jest.spyOn((eventService as any).logger, 'warn').mockImplementation(() => {})
      const txErr = new Error('Transaction rolled back')
      mockThrowNotCommitted(txErr)

      let caught: unknown
      const promise = eventService
        .writeWithEvent(
          deliveryId,
          { status: EnumDeliveryStatus.ACCEPTED, courierId },
          { status: EnumDeliveryStatus.ASSIGNING_COURIER, courierId: null },
          sampleEvent(),
          sampleOutcome
        )
        .catch((err) => {
          caught = err
        })

      await advanceFakeClock(6, COMMIT_LOOKUP_GAP_MS)
      await promise

      expect(caught).toBe(txErr)
      expect(deliveryEventRepository.existsById).toHaveBeenCalledTimes(COMMIT_LOOKUP_TRIES)
      expect(warnSpy).not.toHaveBeenCalled()
      expect(removalRequestRepository.closeOpenForDelivery).not.toHaveBeenCalled()
    })

    test('AC-3: when existsById throws on every try, logs each lookup failure and rethrows the ORIGINAL transaction error, never the lookup error', async () => {
      jest.useFakeTimers()
      const errorSpy = jest.spyOn((eventService as any).logger, 'error').mockImplementation(() => {})
      const txErr = new Error('Original transaction error')
      const lookupErr = new Error('Database unreachable during lookup')

      deliveryRepository.inTransaction.mockRejectedValueOnce(txErr)
      deliveryEventRepository.existsById.mockRejectedValue(lookupErr)

      let caught: unknown
      const promise = eventService
        .writeWithEvent(
          deliveryId,
          { status: EnumDeliveryStatus.ACCEPTED, courierId },
          { status: EnumDeliveryStatus.ASSIGNING_COURIER, courierId: null },
          sampleEvent(),
          sampleOutcome
        )
        .catch((err) => {
          caught = err
        })

      await advanceFakeClock(5, COMMIT_LOOKUP_GAP_MS)
      await promise

      expect(caught).toBe(txErr)
      expect(caught).not.toBe(lookupErr)
      expect(deliveryEventRepository.existsById).toHaveBeenCalledTimes(COMMIT_LOOKUP_TRIES)
      expect(errorSpy).toHaveBeenCalledTimes(COMMIT_LOOKUP_TRIES)
      expect(String(errorSpy.mock.calls[0]![0])).toContain('try 1 of 3')
      expect(String(errorSpy.mock.calls[1]![0])).toContain('try 2 of 3')
      expect(String(errorSpy.mock.calls[2]![0])).toContain('try 3 of 3')
      expect(removalRequestRepository.closeOpenForDelivery).not.toHaveBeenCalled()
    })

    test('AC-2 & AC-3: when existsById never settles (hangs), each try times out after COMMIT_LOOKUP_WAIT_MS and rethrows the original error', async () => {
      jest.useFakeTimers()
      const errorSpy = jest.spyOn((eventService as any).logger, 'error').mockImplementation(() => {})
      const txErr = new Error('Original write error before hung lookup')

      deliveryRepository.inTransaction.mockRejectedValueOnce(txErr)
      // A promise that never resolves or rejects — only the COMMIT_LOOKUP_WAIT_MS timer can end each try.
      deliveryEventRepository.existsById.mockImplementation(() => new Promise(() => {}))

      let settled = false
      let caught: unknown
      const promise = eventService
        .writeWithEvent(
          deliveryId,
          { status: EnumDeliveryStatus.ACCEPTED, courierId },
          { status: EnumDeliveryStatus.ASSIGNING_COURIER, courierId: null },
          sampleEvent(),
          sampleOutcome
        )
        .then(
          () => {
            settled = true
          },
          (err) => {
            settled = true
            caught = err
          }
        )

      // Step through each of the 3 tries (3000 ms timeout) and the 2 gaps (300 ms between tries).
      await flushMicrotasks()
      for (let attempt = 1; attempt <= COMMIT_LOOKUP_TRIES; attempt++) {
        if (attempt > 1) {
          jest.advanceTimersByTime(COMMIT_LOOKUP_GAP_MS)
          await flushMicrotasks()
        }
        jest.advanceTimersByTime(COMMIT_LOOKUP_WAIT_MS)
        await flushMicrotasks()
      }

      // Check settled BEFORE awaiting promise: if the timeout guard is removed, promise never settles
      // and this assertion fails immediately instead of waiting for Jest's test timeout.
      expect(settled).toBe(true)
      await promise
      expect(caught).toBe(txErr)
      expect(deliveryEventRepository.existsById).toHaveBeenCalledTimes(COMMIT_LOOKUP_TRIES)
      expect(errorSpy).toHaveBeenCalledTimes(COMMIT_LOOKUP_TRIES)
      expect(String(errorSpy.mock.calls[0]![0])).toContain('timed out')
      expect(removalRequestRepository.closeOpenForDelivery).not.toHaveBeenCalled()
    })

    test('AC-2 & AC-6: when existsById answers undefined (e.g. an old mock), rethrows the original error and does not treat it as committed', async () => {
      jest.useFakeTimers()
      const warnSpy = jest.spyOn((eventService as any).logger, 'warn').mockImplementation(() => {})
      const txErr = new Error('Transaction failed with undefined lookup')

      deliveryRepository.inTransaction.mockRejectedValueOnce(txErr)
      deliveryEventRepository.existsById.mockResolvedValue(undefined)

      let caught: unknown
      const promise = eventService
        .writeWithEvent(
          deliveryId,
          { status: EnumDeliveryStatus.ACCEPTED, courierId },
          { status: EnumDeliveryStatus.ASSIGNING_COURIER, courierId: null },
          sampleEvent(),
          sampleOutcome
        )
        .catch((err) => {
          caught = err
        })

      await advanceFakeClock(5, COMMIT_LOOKUP_GAP_MS)
      await promise

      expect(caught).toBe(txErr)
      expect(deliveryEventRepository.existsById).toHaveBeenCalledTimes(COMMIT_LOOKUP_TRIES)
      expect(warnSpy).not.toHaveBeenCalled()
      expect(removalRequestRepository.closeOpenForDelivery).not.toHaveBeenCalled()
    })

    test.each([
      ['a row object', { id: 'c123456789012345678901234' }],
      ['the string "true"', 'true'],
      ['the number 1', 1],
    ])(
      'AC-2: only strict boolean true counts — when existsById returns truthy non-boolean (%s), rethrows the original error',
      async (_label, nonBooleanValue) => {
        jest.useFakeTimers()
        const warnSpy = jest.spyOn((eventService as any).logger, 'warn').mockImplementation(() => {})
        const txErr = new Error('Transaction failed with non-boolean lookup result')

        deliveryRepository.inTransaction.mockRejectedValueOnce(txErr)
        deliveryEventRepository.existsById.mockResolvedValue(nonBooleanValue)

        let caught: unknown
        const promise = eventService
          .writeWithEvent(
            deliveryId,
            { status: EnumDeliveryStatus.ACCEPTED, courierId },
            { status: EnumDeliveryStatus.ASSIGNING_COURIER, courierId: null },
            sampleEvent(),
            sampleOutcome
          )
          .catch((err) => {
            caught = err
          })

        await advanceFakeClock(5, COMMIT_LOOKUP_GAP_MS)
        await promise

        expect(caught).toBe(txErr)
        expect(deliveryEventRepository.existsById).toHaveBeenCalledTimes(COMMIT_LOOKUP_TRIES)
        expect(warnSpy).not.toHaveBeenCalled()
        expect(removalRequestRepository.closeOpenForDelivery).not.toHaveBeenCalled()
      }
    )

    test('AC-1 & AC-5: rows written by saveDeliveryEvent (failed handBack row, processDeliveryEvent) carry NO id property', async () => {
      // 1. Failed row saved by saveDeliveryEvent when handBack loses a race.
      deliveryRepository.updateIfMatches.mockResolvedValueOnce(false)
      const ok = await eventService.handBack(deliveryId, courierId, EnumDeliveryStatus.ACCEPTED)
      expect(ok).toBe(false)
      expect(deliveryEventRepository.create).toHaveBeenCalledTimes(1)
      const failedRow = deliveryEventRepository.create.mock.calls[0]![0]
      expect(failedRow).toMatchObject({
        deliveryId,
        type: EnumDeliveryEventType.HANDED_BACK,
        transitionSuccessful: false,
      })
      expect(failedRow).not.toHaveProperty('id')

      // 2. Normal state-machine transition row saved by processDeliveryEvent -> saveDeliveryEvent.
      deliveryEventRepository.create.mockClear()
      deliveryRepository.findByIdOrThrow.mockResolvedValueOnce(
        makeDelivery(deliveryId, { status: EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION, courierId })
      )
      deliveryRepository.updateIfMatches.mockResolvedValueOnce(true)
      await eventService.processDeliveryEvent({
        deliveryId,
        type: EnumDeliveryEventType.PICKED_UP,
        actor: EnumEventActor.COURIER,
        source: EnumDeliveryEventSource.OPENCOURIER,
        courierId,
      })
      expect(deliveryEventRepository.create).toHaveBeenCalledTimes(1)
      const transitionRow = deliveryEventRepository.create.mock.calls[0]![0]
      expect(transitionRow).toMatchObject({
        deliveryId,
        type: EnumDeliveryEventType.PICKED_UP,
        transitionSuccessful: true,
      })
      expect(transitionRow).not.toHaveProperty('id')
    })
  })

  // =========================================================================
  // All 8 acts of spec 0062 / spec 0063 (AC-4, AC-6)
  // =========================================================================
  describe('Act 1: single decline (DeliveryDomainService.rejectDelivery)', () => {
    test('commits then throws: finishes like happy path (afterEventSaved, notifyPartner, offerOrWait), keeps skip entry, skips catch, logs warning', async () => {
      const warnSpy = jest.spyOn((eventService as any).logger, 'warn').mockImplementation(() => {})
      const offerOrWaitSpy = jest.spyOn(eventService, 'offerOrWait').mockResolvedValue(undefined)
      const lostReplyErr = new Error('Connection reset after decline commit')
      mockCommitThenThrow(lostReplyErr)

      const result = await domainService.rejectDelivery(deliveryId, courierId)

      expect(result).toMatchObject({ id: deliveryId })
      const createdId = deliveryEventRepository.create.mock.calls[0]![0].id
      expect(createdId).toMatch(CUID_PATTERN)
      expect(deliveryEventRepository.existsById).toHaveBeenCalledWith(createdId)

      // Warning logged; afterEventSaved + partner webhook + matching ran.
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining(`The REJECTED write on delivery ${deliveryId} committed though its answer was lost`)
      )
      expect(removalRequestRepository.closeOpenForDelivery).toHaveBeenCalledWith(deliveryId)
      expect(partnerWebhookService.sendDeliveryUpdatePartnerWebhook).toHaveBeenCalledWith(
        expect.objectContaining({ deliveryId, event: expect.objectContaining({ type: EnumDeliveryEventType.REJECTED }) })
      )
      expect(offerOrWaitSpy).toHaveBeenCalledWith(deliveryId)

      // Skip entry stays; catch helper did not run.
      expect(skipSet.get(CacheHelpers.getDeliveryRejectedCouriersKey(deliveryId))?.size).toBe(1)
      expect(cacheService.removeMember).not.toHaveBeenCalled()
      expect(deliveryRepository.isRiderOnDelivery).not.toHaveBeenCalled()
    })

    test('not committed (existsById false): rethrows original error, runs catch (takes back skip entry), no follow-ups', async () => {
      const offerOrWaitSpy = jest.spyOn(eventService, 'offerOrWait')
      const err = new Error('Decline rolled back')
      mockThrowNotCommitted(err)

      await expect(domainService.rejectDelivery(deliveryId, courierId)).rejects.toBe(err)

      expect(deliveryRepository.isRiderOnDelivery).toHaveBeenCalledWith(deliveryId, courierId)
      expect(skipSet.get(CacheHelpers.getDeliveryRejectedCouriersKey(deliveryId))?.size ?? 0).toBe(0)
      expect(removalRequestRepository.closeOpenForDelivery).not.toHaveBeenCalled()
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

    test('commits then throws on both orders: finishes like happy path (pair block, notifyPartner, offerOrWait for both), keeps skip entries, skips catch, logs warnings', async () => {
      const [del1] = seedStack()
      const warnSpy = jest.spyOn((eventService as any).logger, 'warn').mockImplementation(() => {})
      const errorSpy = jest.spyOn((eventService as any).logger, 'error').mockImplementation(() => {})
      const offerOrWaitSpy = jest.spyOn(eventService, 'offerOrWait').mockResolvedValue(undefined)
      mockCommitThenThrow(new Error('Connection reset after stack commit'))

      await expect(eventService.declineStack(del1, courierId)).resolves.toBeUndefined()

      expect(deliveryEventRepository.create).toHaveBeenCalledTimes(2)
      const id1 = deliveryEventRepository.create.mock.calls[0]![0].id
      const id2 = deliveryEventRepository.create.mock.calls[1]![0].id
      expect(id1).toMatch(CUID_PATTERN)
      expect(id2).toMatch(CUID_PATTERN)
      expect(id1).not.toBe(id2)
      expect(deliveryEventRepository.existsById).toHaveBeenNthCalledWith(1, id1)
      expect(deliveryEventRepository.existsById).toHaveBeenNthCalledWith(2, id2)

      // Warnings logged for both; no stack failure errors logged.
      expect(warnSpy).toHaveBeenCalledTimes(2)
      expect(errorSpy).not.toHaveBeenCalled()

      // Full happy-path follow-ups: afterEventSaved, pair block, partner webhook, offerOrWait for both.
      expect(removalRequestRepository.closeOpenForDelivery).toHaveBeenCalledWith(deliveryId)
      expect(removalRequestRepository.closeOpenForDelivery).toHaveBeenCalledWith(secondDeliveryId)
      expect(cacheService.save).toHaveBeenCalledWith(
        expect.stringMatching(/^stack-pair-block-/),
        expect.anything(),
        expect.anything()
      )
      expect(partnerWebhookService.sendDeliveryUpdatePartnerWebhook).toHaveBeenCalledTimes(2)
      expect(offerOrWaitSpy).toHaveBeenCalledWith(deliveryId)
      expect(offerOrWaitSpy).toHaveBeenCalledWith(secondDeliveryId)

      // Both skip entries kept; catch did not run.
      expect(skipSet.get(CacheHelpers.getDeliveryRejectedCouriersKey(deliveryId))?.size).toBe(1)
      expect(skipSet.get(CacheHelpers.getDeliveryRejectedCouriersKey(secondDeliveryId))?.size).toBe(1)
      expect(cacheService.removeMember).not.toHaveBeenCalled()
      expect(deliveryRepository.isRiderOnDelivery).not.toHaveBeenCalled()
    })

    test('not committed (existsById false): rethrows tapped order error, takes back skip entries, no follow-ups', async () => {
      const [del1] = seedStack()
      const err = new Error('Stack decline rolled back')
      mockThrowNotCommitted(err)
      const offerOrWaitSpy = jest.spyOn(eventService, 'offerOrWait')

      await expect(eventService.declineStack(del1, courierId)).rejects.toBe(err)

      expect(deliveryRepository.isRiderOnDelivery).toHaveBeenCalledWith(deliveryId, courierId)
      expect(skipSet.get(CacheHelpers.getDeliveryRejectedCouriersKey(deliveryId))?.size ?? 0).toBe(0)
      expect(skipSet.get(CacheHelpers.getDeliveryRejectedCouriersKey(secondDeliveryId))?.size ?? 0).toBe(0)
      expect(cacheService.save).not.toHaveBeenCalled()
      expect(offerOrWaitSpy).not.toHaveBeenCalled()
    })
  })

  describe('Act 3: offer expiry (DeliveryEventService.handleOfferExpiryJob -> endOffer)', () => {
    test('commits then throws: finishes like happy path (afterEventSaved, rider notice, offerOrWait, backstop), keeps skip entry, skips catch, logs warning', async () => {
      const warnSpy = jest.spyOn((eventService as any).logger, 'warn').mockImplementation(() => {})
      const waitingAfter = makeDelivery(deliveryId, { matchedCourierId: null, offeredAt: null, offerExpiresAt: null })
      deliveryRepository.findById.mockResolvedValueOnce(makeDelivery(deliveryId)).mockResolvedValue(waitingAfter)
      const offerOrWaitSpy = jest.spyOn(eventService, 'offerOrWait').mockResolvedValue(undefined)
      mockCommitThenThrow(new Error('Connection reset after expiry commit'))

      await eventService.handleOfferExpiryJob({
        deliveryId,
        courierId,
        offeredAt: offeredAt.toISOString(),
      })

      const createdId = deliveryEventRepository.create.mock.calls[0]![0].id
      expect(createdId).toMatch(CUID_PATTERN)
      expect(deliveryEventRepository.existsById).toHaveBeenCalledWith(createdId)

      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining(`The OFFER_EXPIRED write on delivery ${deliveryId} committed though its answer was lost`)
      )
      expect(removalRequestRepository.closeOpenForDelivery).toHaveBeenCalledWith(deliveryId)
      expect(websocketDispatcher.sendOfferEnded).toHaveBeenCalledTimes(1)
      expect(offerPushService.offerEnded).toHaveBeenCalledTimes(1)
      expect(offerOrWaitSpy).toHaveBeenCalledWith(deliveryId)
      expect(bullMQService.addJob).toHaveBeenCalledWith(
        'no-courier-retry',
        expect.objectContaining({ deliveryId }),
        expect.anything()
      )

      expect(skipSet.get(CacheHelpers.getDeliveryRejectedCouriersKey(deliveryId))?.size).toBe(1)
      expect(cacheService.removeMember).not.toHaveBeenCalled()
      expect(deliveryRepository.isRiderOnDelivery).not.toHaveBeenCalled()
    })

    test('not committed (existsById false): rethrows original error, takes back skip entry, no rider notice or matching', async () => {
      const err = new Error('Expiry rolled back')
      mockThrowNotCommitted(err)
      const offerOrWaitSpy = jest.spyOn(eventService, 'offerOrWait')

      await expect(
        eventService.handleOfferExpiryJob({
          deliveryId,
          courierId,
          offeredAt: offeredAt.toISOString(),
        })
      ).rejects.toBe(err)

      expect(deliveryRepository.isRiderOnDelivery).toHaveBeenCalledWith(deliveryId, courierId)
      expect(skipSet.get(CacheHelpers.getDeliveryRejectedCouriersKey(deliveryId))?.size ?? 0).toBe(0)
      expect(websocketDispatcher.sendOfferEnded).not.toHaveBeenCalled()
      expect(offerOrWaitSpy).not.toHaveBeenCalled()
      expect(bullMQService.addJob).not.toHaveBeenCalled()
    })
  })

  describe('Act 4: admin withdraw (DeliveryEventService.withdrawOfferAsAdmin)', () => {
    test('commits then throws: finishes like happy path (afterEventSaved, partner release, rider notice, offerOrWait, backstop), keeps skip entry, skips catch, logs warning', async () => {
      const warnSpy = jest.spyOn((eventService as any).logger, 'warn').mockImplementation(() => {})
      const grouped = makeDelivery(deliveryId, { offerGroupId })
      const waitingAfter = makeDelivery(deliveryId, {
        matchedCourierId: null,
        offeredAt: null,
        offerExpiresAt: null,
        offerGroupId: null,
      })
      deliveryRepository.findById.mockResolvedValueOnce(grouped).mockResolvedValue(waitingAfter)
      const offerOrWaitSpy = jest.spyOn(eventService, 'offerOrWait').mockResolvedValue(undefined)
      mockCommitThenThrow(new Error('Connection reset after withdraw commit'))

      await eventService.withdrawOfferAsAdmin({
        deliveryId,
        courierId,
        offeredAt,
        admin: 'admin@coop.gr',
        note: 'Phone died',
      })

      const createdId = deliveryEventRepository.create.mock.calls[0]![0].id
      expect(createdId).toMatch(CUID_PATTERN)
      expect(deliveryEventRepository.existsById).toHaveBeenCalledWith(createdId)

      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          `The OFFER_WITHDRAWN write on delivery ${deliveryId} committed though its answer was lost`
        )
      )
      expect(removalRequestRepository.closeOpenForDelivery).toHaveBeenCalledWith(deliveryId)
      expect(deliveryRepository.releaseOpenGroupPartners).toHaveBeenCalledWith(offerGroupId, deliveryId)
      expect(websocketDispatcher.sendOfferEnded).toHaveBeenCalledTimes(1)
      expect(offerPushService.offerEnded).toHaveBeenCalledTimes(1)
      expect(offerOrWaitSpy).toHaveBeenCalledWith(deliveryId)
      expect(bullMQService.addJob).toHaveBeenCalledWith(
        'no-courier-retry',
        expect.objectContaining({ deliveryId }),
        expect.anything()
      )

      expect(skipSet.get(CacheHelpers.getDeliveryRejectedCouriersKey(deliveryId))?.size).toBe(1)
      expect(cacheService.removeMember).not.toHaveBeenCalled()
      expect(deliveryRepository.isRiderOnDelivery).not.toHaveBeenCalled()
    })

    test('not committed (existsById false): rethrows original error, takes back skip entry, no follow-ups', async () => {
      deliveryRepository.findById.mockResolvedValueOnce(makeDelivery(deliveryId, { offerGroupId }))
      const err = new Error('Withdraw rolled back')
      mockThrowNotCommitted(err)
      const offerOrWaitSpy = jest.spyOn(eventService, 'offerOrWait')

      await expect(
        eventService.withdrawOfferAsAdmin({
          deliveryId,
          courierId,
          offeredAt,
          admin: 'admin@coop.gr',
          note: null,
        })
      ).rejects.toBe(err)

      expect(deliveryRepository.isRiderOnDelivery).toHaveBeenCalledWith(deliveryId, courierId)
      expect(skipSet.get(CacheHelpers.getDeliveryRejectedCouriersKey(deliveryId))?.size ?? 0).toBe(0)
      expect(deliveryRepository.releaseOpenGroupPartners).not.toHaveBeenCalled()
      expect(websocketDispatcher.sendOfferEnded).not.toHaveBeenCalled()
      expect(offerOrWaitSpy).not.toHaveBeenCalled()
    })
  })

  describe('Act 5: hand back (DeliveryEventService.handBack)', () => {
    test('commits then throws: returns true, finishes like happy path (afterEventSaved, partner/rider notices, offerOrWait), keeps skip entry, skips catch, logs warning', async () => {
      const warnSpy = jest.spyOn((eventService as any).logger, 'warn').mockImplementation(() => {})
      const offerOrWaitSpy = jest.spyOn(eventService, 'offerOrWait').mockResolvedValue(undefined)
      mockCommitThenThrow(new Error('Connection reset after hand back commit'))

      const ok = await eventService.handBack(deliveryId, courierId, EnumDeliveryStatus.ACCEPTED)

      expect(ok).toBe(true)
      const createdId = deliveryEventRepository.create.mock.calls[0]![0].id
      expect(createdId).toMatch(CUID_PATTERN)
      expect(deliveryEventRepository.existsById).toHaveBeenCalledWith(createdId)

      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining(`The HANDED_BACK write on delivery ${deliveryId} committed though its answer was lost`)
      )
      expect(removalRequestRepository.closeOpenForDelivery).toHaveBeenCalledWith(deliveryId)
      expect(partnerWebhookService.sendDeliveryUpdatePartnerWebhook).toHaveBeenCalledWith(
        expect.objectContaining({
          deliveryId,
          event: expect.objectContaining({ type: EnumDeliveryEventType.HANDED_BACK }),
        })
      )
      expect(websocketDispatcher.dispatchDeliveryStatusUpdated).toHaveBeenCalledTimes(1)
      expect(offerOrWaitSpy).toHaveBeenCalledWith(deliveryId)

      expect(skipSet.get(CacheHelpers.getDeliveryRejectedCouriersKey(deliveryId))?.size).toBe(1)
      expect(cacheService.removeMember).not.toHaveBeenCalled()
      expect(deliveryRepository.isRiderOnDelivery).not.toHaveBeenCalled()
    })

    test('not committed (existsById false): rethrows original error, takes back skip entry, no notices or matching', async () => {
      const err = new Error('Hand back rolled back')
      mockThrowNotCommitted(err)
      const offerOrWaitSpy = jest.spyOn(eventService, 'offerOrWait')

      await expect(eventService.handBack(deliveryId, courierId, EnumDeliveryStatus.ACCEPTED)).rejects.toBe(err)

      expect(deliveryRepository.isRiderOnDelivery).toHaveBeenCalledWith(deliveryId, courierId)
      expect(skipSet.get(CacheHelpers.getDeliveryRejectedCouriersKey(deliveryId))?.size ?? 0).toBe(0)
      expect(removalRequestRepository.closeOpenForDelivery).not.toHaveBeenCalled()
      expect(partnerWebhookService.sendDeliveryUpdatePartnerWebhook).not.toHaveBeenCalled()
      expect(websocketDispatcher.dispatchDeliveryStatusUpdated).not.toHaveBeenCalled()
      expect(offerOrWaitSpy).not.toHaveBeenCalled()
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

    test('commits then throws: returns true, settles wait pay inline, sends notices, runs offerOrWait, keeps skip entry, skips catch, logs warning', async () => {
      const warnSpy = jest.spyOn((eventService as any).logger, 'warn').mockImplementation(() => {})
      const settleSpy = jest.spyOn(eventService, 'settleWaitPay').mockResolvedValue(undefined)
      const offerOrWaitSpy = jest.spyOn(eventService, 'offerOrWait').mockResolvedValue(undefined)
      mockCommitThenThrow(new Error('Connection reset after leaveWait commit'))

      const ok = await eventService.leaveWait(arrivedDelivery(), courierId, leaveOccurredAt)

      expect(ok).toBe(true)
      const createdId = deliveryEventRepository.create.mock.calls[0]![0].id
      expect(createdId).toMatch(CUID_PATTERN)
      expect(deliveryEventRepository.existsById).toHaveBeenCalledWith(createdId)

      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          `The WAIT_UNDISPATCHED write on delivery ${deliveryId} committed though its answer was lost`
        )
      )
      expect(removalRequestRepository.closeOpenForDelivery).toHaveBeenCalledWith(deliveryId)
      expect(settleSpy).toHaveBeenCalledWith(deliveryId)
      expect(partnerWebhookService.sendDeliveryUpdatePartnerWebhook).toHaveBeenCalledWith(
        expect.objectContaining({
          deliveryId,
          event: expect.objectContaining({ type: EnumDeliveryEventType.WAIT_UNDISPATCHED }),
        })
      )
      expect(websocketDispatcher.dispatchDeliveryStatusUpdated).toHaveBeenCalledTimes(1)
      expect(offerOrWaitSpy).toHaveBeenCalledWith(deliveryId)

      expect(skipSet.get(CacheHelpers.getDeliveryRejectedCouriersKey(deliveryId))?.size).toBe(1)
      expect(cacheService.removeMember).not.toHaveBeenCalled()
      expect(deliveryRepository.isRiderOnDelivery).not.toHaveBeenCalled()
    })

    test('not committed (existsById false): rethrows original error, takes back skip entry, no settleWaitPay or follow-ups', async () => {
      const err = new Error('Leave wait rolled back')
      mockThrowNotCommitted(err)
      const settleSpy = jest.spyOn(eventService, 'settleWaitPay')
      const offerOrWaitSpy = jest.spyOn(eventService, 'offerOrWait')

      await expect(eventService.leaveWait(arrivedDelivery(), courierId, leaveOccurredAt)).rejects.toBe(err)

      expect(deliveryRepository.isRiderOnDelivery).toHaveBeenCalledWith(deliveryId, courierId)
      expect(skipSet.get(CacheHelpers.getDeliveryRejectedCouriersKey(deliveryId))?.size ?? 0).toBe(0)
      expect(settleSpy).not.toHaveBeenCalled()
      expect(partnerWebhookService.sendDeliveryUpdatePartnerWebhook).not.toHaveBeenCalled()
      expect(offerOrWaitSpy).not.toHaveBeenCalled()
    })
  })

  describe('Act 7: removal before pickup (removeRiderBeforePickup through RemovalRequestService.approve)', () => {
    const arrivedDelivery = () =>
      makeDelivery(deliveryId, {
        status: EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION,
        courierId,
        matchedCourierId: null,
        arrivedAtPickupAt: arrivedAt,
        promisedReadyAt,
      })

    test('commits then throws: approve succeeds, settles wait pay and removal pay, sends notices, offers again, keeps skip entry, never reopens request', async () => {
      const delivery = arrivedDelivery()
      deliveryRepository.findById.mockResolvedValue(delivery)
      deliveryRepository.findByIdOrThrow.mockResolvedValue(delivery)

      const warnSpy = jest.spyOn((eventService as any).logger, 'warn').mockImplementation(() => {})
      const settleWaitSpy = jest.spyOn(eventService, 'settleWaitPay').mockResolvedValue(undefined)
      const offerOrWaitSpy = jest.spyOn(eventService, 'offerOrWait').mockResolvedValue(undefined)
      mockCommitThenThrow(new Error('Connection reset after removal commit'))

      const result = await removalRequestService.approve(requestId, adminUserId, false)

      expect(result).toEqual({
        status: EnumRemovalRequestStatus.APPROVED,
        deliveryStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
      })

      // First deliveryEventRepository.create call is REMOVAL_APPROVED inside writeWithEvent.
      const removalRow = deliveryEventRepository.create.mock.calls[0]![0]
      expect(removalRow.type).toBe(EnumDeliveryEventType.REMOVAL_APPROVED)
      expect(removalRow.id).toMatch(CUID_PATTERN)
      expect(deliveryEventRepository.existsById).toHaveBeenCalledWith(removalRow.id)

      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          `The REMOVAL_APPROVED write on delivery ${deliveryId} committed though its answer was lost`
        )
      )

      // afterEventSaved, inline wait pay, removal pay row + COURIER_PAID_FOR_REMOVAL event, notices, matching.
      expect(removalRequestRepository.closeOpenForDelivery).toHaveBeenCalledWith(deliveryId)
      expect(settleWaitSpy).toHaveBeenCalledWith(deliveryId)
      expect(courierCompensationRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          deliveryId,
          courierId,
          amount: 500,
          removalOf: requestId,
        }),
        { txTag: 'committed-then-lost-reply' }
      )
      expect(deliveryEventRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          deliveryId,
          type: EnumDeliveryEventType.COURIER_PAID_FOR_REMOVAL,
          courierId,
        }),
        { txTag: 'committed-then-lost-reply' }
      )
      expect(removalRequestRepository.markSettled).toHaveBeenCalledWith(requestId)
      expect(websocketDispatcher.sendRemovalRequestDecided).toHaveBeenCalledWith(
        `user-${courierId}`,
        expect.objectContaining({ outcome: 'APPROVED', paid: true, payAmount: 500 })
      )
      expect(offerPushService.removalRequestDecided).toHaveBeenCalledWith(
        courierId,
        expect.objectContaining({ outcome: 'APPROVED', paid: true, payAmount: 500 })
      )
      expect(partnerWebhookService.sendDeliveryUpdatePartnerWebhook).toHaveBeenCalledTimes(1)
      expect(websocketDispatcher.dispatchDeliveryStatusUpdated).toHaveBeenCalledTimes(1)
      expect(offerOrWaitSpy).toHaveBeenCalledWith(deliveryId)

      // Skip entry kept; neither removeRiderBeforePickup's catch nor approve's reopen ran.
      expect(skipSet.get(CacheHelpers.getDeliveryRejectedCouriersKey(deliveryId))?.size).toBe(1)
      expect(cacheService.removeMember).not.toHaveBeenCalled()
      expect(deliveryRepository.isRiderOnDelivery).not.toHaveBeenCalled()
      expect(removalRequestRepository.updateIfApproved).not.toHaveBeenCalled()
    })

    test('not committed (existsById false): rethrows original error, takes back skip entry, reopens request, no pay or notices', async () => {
      const delivery = arrivedDelivery()
      deliveryRepository.findById.mockResolvedValue(delivery)
      deliveryRepository.findByIdOrThrow.mockResolvedValue(delivery)
      const err = new Error('Removal rolled back')
      mockThrowNotCommitted(err)
      const settleWaitSpy = jest.spyOn(eventService, 'settleWaitPay')
      const offerOrWaitSpy = jest.spyOn(eventService, 'offerOrWait')

      await expect(removalRequestService.approve(requestId, adminUserId, false)).rejects.toBe(err)

      expect(deliveryRepository.isRiderOnDelivery).toHaveBeenCalledWith(deliveryId, courierId)
      expect(skipSet.get(CacheHelpers.getDeliveryRejectedCouriersKey(deliveryId))?.size ?? 0).toBe(0)
      // Approval catch reopened the request so the admin can approve again.
      expect(removalRequestRepository.updateIfApproved).toHaveBeenCalledWith(
        requestId,
        expect.objectContaining({ status: EnumRemovalRequestStatus.OPEN, openFor: deliveryId })
      )
      expect(settleWaitSpy).not.toHaveBeenCalled()
      expect(courierCompensationRepository.create).not.toHaveBeenCalled()
      expect(deliveryEventRepository.create).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: EnumDeliveryEventType.COURIER_PAID_FOR_REMOVAL }),
        expect.anything()
      )
      expect(websocketDispatcher.sendRemovalRequestDecided).not.toHaveBeenCalled()
      expect(offerOrWaitSpy).not.toHaveBeenCalled()
    })
  })

  describe('Act 8: dispatch stop return (returnToWaitingForDispatchStop through DispatchStopService.startWork)', () => {
    const arrivedDelivery = () =>
      makeDelivery(deliveryId, {
        status: EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION,
        courierId,
        matchedCourierId: null,
        arrivedAtPickupAt: arrivedAt,
        promisedReadyAt,
      })

    const makeStop = (): DispatchStop => ({
      id: 'stop-0063-1',
      reason: EnumDispatchStopReason.HEAT,
      reasonText: null,
      startsAt: new Date(),
      endsAt: null,
      startedAt: null,
      endedAt: null,
      cancelledAt: null,
      createdByUserId: adminUserId,
      createdAt: new Date(),
      endedByUserId: null,
      cancelledByUserId: null,
      endWorkDoneAt: null,
    })

    test('commits then throws: returnToWaitingForDispatchStop answers returned and DispatchStopService writes the rider return pay row', async () => {
      const delivery = arrivedDelivery()
      deliveryRepository.findAllHeldBeforePickup.mockResolvedValueOnce([delivery])
      deliveryRepository.findById.mockResolvedValue(delivery)
      deliveryRepository.findByIdOrThrow.mockResolvedValue(delivery)

      const warnSpy = jest.spyOn((eventService as any).logger, 'warn').mockImplementation(() => {})
      const stopErrorSpy = jest.spyOn((dispatchStopService as any).logger, 'error').mockImplementation(() => {})
      const settleWaitSpy = jest.spyOn(eventService, 'settleWaitPay').mockResolvedValue(undefined)
      jest.spyOn(eventService, 'endAllOpenOffersForDispatchStop').mockResolvedValue(0)
      mockCommitThenThrow(new Error('Connection reset after dispatch stop return commit'))

      await dispatchStopService.startWork(makeStop(), EnumEventActor.ADMIN)

      const createdId = deliveryEventRepository.create.mock.calls[0]![0].id
      expect(createdId).toMatch(CUID_PATTERN)
      expect(deliveryEventRepository.existsById).toHaveBeenCalledWith(createdId)

      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          `The RETURNED_TO_WAITING write on delivery ${deliveryId} committed though its answer was lost`
        )
      )
      // DispatchStopService's catch did not fire.
      expect(stopErrorSpy).not.toHaveBeenCalled()

      // afterEventSaved, wait pay, partner/rider notices, AND the dispatch stop's return pay row + pay record were all written.
      expect(removalRequestRepository.closeOpenForDelivery).toHaveBeenCalledWith(deliveryId)
      expect(settleWaitSpy).toHaveBeenCalledWith(deliveryId)
      expect(partnerWebhookService.sendDeliveryUpdatePartnerWebhook).toHaveBeenCalledWith(
        expect.objectContaining({
          deliveryId,
          event: expect.objectContaining({ type: EnumDeliveryEventType.RETURNED_TO_WAITING }),
        })
      )
      expect(websocketDispatcher.dispatchDeliveryStatusUpdated).toHaveBeenCalledTimes(1)
      // Spec 0068 (AC-1): payout row and its COURIER_PAID_FOR_DISPATCH_STOP record commit inside the return's transaction.
      expect(courierCompensationRepository.create).toHaveBeenCalledWith(
        {
          id: expect.stringMatching(CUID_PATTERN),
          amount: 500,
          currencyCode: 'EUR',
          reason: EnumCourierCompensationReason.DISPATCH_STOP,
          policy: 'FULL_COMPENSATION',
          message: 'Dispatch stopped (heat): delivery returned to waiting',
          courierId,
          deliveryId,
          stopReturnOf: createdId,
        },
        { txTag: 'committed-then-lost-reply' }
      )
      const createdAwardId = courierCompensationRepository.create.mock.calls[0]![0].id
      expect(deliveryEventRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          deliveryId,
          type: EnumDeliveryEventType.COURIER_PAID_FOR_DISPATCH_STOP,
          courierId,
          oldStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
          newStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
          transitionSuccessful: true,
          messageCode: 'COURIER_PAID_FOR_DISPATCH_STOP',
          messageParams: {
            courierId,
            amount: 500,
            currency: 'EUR',
            policy: 'FULL_COMPENSATION',
            awardId: createdAwardId,
          },
        }),
        { txTag: 'committed-then-lost-reply' }
      )
      expect(dispatchStopRepository.markStarted).toHaveBeenCalledWith('stop-0063-1', expect.any(Date))
    })

    test('not committed (existsById false): returnToWaitingForDispatchStop throws, DispatchStopService logs error and writes NO return pay row outside the rolled-back tx', async () => {
      const delivery = arrivedDelivery()
      deliveryRepository.findAllHeldBeforePickup.mockResolvedValueOnce([delivery])
      deliveryRepository.findById.mockResolvedValue(delivery)

      const stopErrorSpy = jest.spyOn((dispatchStopService as any).logger, 'error').mockImplementation(() => {})
      const settleWaitSpy = jest.spyOn(eventService, 'settleWaitPay')
      jest.spyOn(eventService, 'endAllOpenOffersForDispatchStop').mockResolvedValue(0)
      mockThrowNotCommitted(new Error('Dispatch stop return rolled back'))

      await dispatchStopService.startWork(makeStop(), EnumEventActor.ADMIN)

      expect(stopErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining(`Returning delivery ${deliveryId} to waiting failed`)
      )
      // Spec 0068 (AC-1, AC-8): the payout write only ran inside the first rolled-back transaction (never committed and
      // never called outside a tx), and the AC-8 retry without payout also rolled back without writing a payout.
      expect(deliveryRepository.inTransaction).toHaveBeenCalledTimes(2)
      expect(courierCompensationRepository.create).toHaveBeenCalledTimes(1)
      expect(courierCompensationRepository.create.mock.calls[0]![1]).toEqual({ txTag: 'rolled-back' })
      expect(settleWaitSpy).not.toHaveBeenCalled()
      expect(removalRequestRepository.closeOpenForDelivery).not.toHaveBeenCalled()
      expect(partnerWebhookService.sendDeliveryUpdatePartnerWebhook).not.toHaveBeenCalled()
      expect(websocketDispatcher.dispatchDeliveryStatusUpdated).not.toHaveBeenCalled()
    })
  })
})

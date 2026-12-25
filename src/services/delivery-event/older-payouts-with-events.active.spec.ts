import { ConfigService } from '@nestjs/config'
import {
  DeliveryRemovalRequest,
  EnumCancelledBy,
  EnumCourierCompensationReason,
  EnumDeliveryEventSource,
  EnumDeliveryEventType,
  EnumDeliveryStatus,
  EnumEventActor,
  EnumFoodOutcome,
  EnumRemovalRequestStatus,
  EnumSplitRequestStatus,
} from '@prisma/types'
import { PrismaClientKnownRequestError } from '@prisma/client/runtime/library'
import { roundMoney } from 'src/core/utils/money'
import { DeliveryEntity } from 'src/domains/delivery/entities/delivery.entity'
import { waitOfKey } from 'src/domains/delivery/wait-pay'
import { DeliveryEventService } from './delivery-event.service'

// Scope row 265 (GA: rider pay, follow-up to spec 0068):
// The five older payout paths (cancellation, wait, split wait, removal, return trip) each commit their
// CourierCompensation row and their COURIER_PAID_FOR_* DeliveryEvent together in one transaction via
// savePayoutWithRecord, choose the event id first so a lost reply that committed finishes as a success
// (spec 0063), and handle P2002 duplicates without paying twice or writing a duplicate event.
const CUID_PATTERN = /^c[a-z0-9]{24}$/

describe('Row 265: Older payouts saved with their events in one transaction', () => {
  const deliveryId = 'del-row265-1'
  const courierId = 'courier-row265-1'
  const partnerId = 'partner-row265-1'
  const removalRequestId = 'rem-row265-1'
  const splitRequestId = 'split-row265-1'

  const promisedReadyAt = new Date('2026-12-13T10:00:00.000Z')
  const arrivedAt = new Date('2026-12-13T09:58:00.000Z')
  // Wait from 10:05 (promised + 5 free min) to 10:17 = 12 paid minutes.
  const pickedUpAt = new Date('2026-12-13T10:17:00.000Z')
  const waitOwedAt = new Date('2026-12-13T10:17:00.000Z')
  const splitFlaggedAt = new Date('2026-12-13T11:00:00.000Z')
  // Split wait: 6 whole minutes (no free minutes).
  const splitClosedAt = new Date('2026-12-13T11:06:30.000Z')

  // Real Prisma P2002 error recognised by isUniqueConstraintError in prisma.util.ts.
  const makeUniqueError = (field: string) =>
    new PrismaClientKnownRequestError(`Unique constraint failed on (${field})`, {
      code: 'P2002',
      clientVersion: '5.3.1',
      meta: { target: [field] },
    })

  let txCounter: number
  let createdTxs: Array<{ txId: number }>
  let order: string[]
  let savedWaitPaidMessages: string[]

  let deliveryRepository: any
  let deliveryEventRepository: any
  let courierRepository: any
  let courierCompensationRepository: any
  let partnerChargeRepository: any
  let removalRequestRepository: any
  let splitRequestRepository: any
  let instanceConfig: any
  let service: DeliveryEventService

  const makeDelivery = (overrides: Partial<any> = {}): DeliveryEntity =>
    new DeliveryEntity({
      id: deliveryId,
      status: EnumDeliveryStatus.CANCELED,
      courierId,
      partnerId,
      totalCompensation: 277,
      totalCost: 500,
      currencyCode: 'EUR',
      cancelledBy: EnumCancelledBy.CUSTOMER,
      cancelledFromStatus: EnumDeliveryStatus.ACCEPTED,
      cancelledAt: new Date('2026-12-13T10:05:00.000Z'),
      cancellationPayoutPolicy: 'QUARTER_COMPENSATION',
      promisedReadyAt,
      readyAt: promisedReadyAt,
      foodReadyAt: null,
      arrivedAtPickupAt: arrivedAt,
      waitPayOwedAt: waitOwedAt,
      foodOutcome: EnumFoodOutcome.RETURNED,
      foodOutcomeAt: new Date('2026-12-13T10:30:00.000Z'),
      ...overrides,
    } as any)

  const makeRemovalRequest = (overrides: Partial<DeliveryRemovalRequest> = {}): DeliveryRemovalRequest => ({
    id: removalRequestId,
    deliveryId,
    courierId,
    reasonId: 'reason-1',
    label: 'Moped breakdown',
    labelEl: 'Βλάβη μοτοποδηλάτου',
    paidToRider: true,
    chargedToRestaurant: false,
    note: 'Flat tyre',
    status: EnumRemovalRequestStatus.APPROVED,
    openFor: null,
    textErasedAt: null,
    createdAt: new Date('2026-12-13T10:00:00.000Z'),
    decidedAt: new Date('2026-12-13T10:01:00.000Z'),
    decidedByUserId: 'admin-1',
    decisionNote: null,
    payAmount: 350,
    payPolicy: 'FULL_COMPENSATION',
    afterPickup: false,
    settledAt: null,
    ...overrides,
  })

  const makeSplitRequest = (overrides: Partial<any> = {}) => ({
    id: splitRequestId,
    deliveryId,
    courierId,
    status: EnumSplitRequestStatus.CONFIRMED,
    createdAt: splitFlaggedAt,
    answeredAt: splitClosedAt,
    waitOwedAt: splitClosedAt,
    ...overrides,
  })

  // Simulates a database transaction that commits its writes and then drops the reply before the caller sees OK.
  const mockCommitThenThrow = (error: Error) => {
    deliveryRepository.inTransaction.mockImplementation(async (work: (tx: unknown) => Promise<unknown>) => {
      const tx = { txId: ++txCounter }
      createdTxs.push(tx)
      order.push(`tx:${tx.txId}:start`)
      await work(tx)
      order.push(`tx:${tx.txId}:lost-reply`)
      throw error
    })
    deliveryEventRepository.existsById.mockResolvedValue(true)
  }

  // Simulates a database transaction that throws and did NOT commit (existsById answers false).
  const mockThrowNotCommitted = (error: Error) => {
    deliveryRepository.inTransaction.mockImplementation(async (work: (tx: unknown) => Promise<unknown>) => {
      const tx = { txId: ++txCounter }
      createdTxs.push(tx)
      order.push(`tx:${tx.txId}:start`)
      await work(tx)
      order.push(`tx:${tx.txId}:abort`)
      throw error
    })
    deliveryEventRepository.existsById.mockResolvedValue(false)
  }

  beforeEach(() => {
    txCounter = 0
    createdTxs = []
    order = []
    savedWaitPaidMessages = []

    deliveryRepository = {
      findById: jest.fn().mockResolvedValue(makeDelivery()),
      findByIdOrThrow: jest.fn().mockResolvedValue(makeDelivery()),
      findByIdOrThrowWithQuote: jest.fn().mockResolvedValue({
        delivery: makeDelivery({ status: EnumDeliveryStatus.CANCELED, foodOutcome: EnumFoodOutcome.RETURNED }),
        quote: { distanceFee: 350 },
      }),
      updateIfMatches: jest.fn().mockResolvedValue(true),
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
    }

    deliveryEventRepository = {
      create: jest.fn(async (row: any, tx?: { txId?: number }) => {
        order.push(`eventCreate:${row.type}:tx=${tx?.txId ?? 'none'}`)
        if (row.type === EnumDeliveryEventType.COURIER_PAID_FOR_WAIT && row.message) {
          savedWaitPaidMessages.push(row.message)
        }
        return { id: row.id ?? `evt-${order.length}`, ...row }
      }),
      existsById: jest.fn().mockResolvedValue(false),
      findLatestOfTypes: jest.fn().mockResolvedValue(null),
      findMessagesOfType: jest.fn().mockResolvedValue([]),
      findWaitEvents: jest.fn().mockResolvedValue([
        {
          id: 'evt-arr-1',
          type: EnumDeliveryEventType.ARRIVED_AT_PICKUP_LOCATION,
          occurredAt: arrivedAt,
          courierId,
        },
        {
          id: 'evt-pickup-1',
          type: EnumDeliveryEventType.PICKED_UP,
          occurredAt: pickedUpAt,
          courierId,
        },
      ]),
      findWaitPaidMessages: jest.fn(async () => [...savedWaitPaidMessages]),
    }

    courierRepository = {
      findById: jest.fn().mockResolvedValue({ id: courierId, userId: 'user-row265-1' }),
      findByIdOrThrow: jest.fn().mockResolvedValue({ id: courierId, userId: 'user-row265-1' }),
      clearLocationIfOfflineAndFree: jest.fn(async () => {
        order.push('afterEventSaved:clearLocationIfOfflineAndFree')
      }),
    }

    courierCompensationRepository = {
      create: jest.fn(async (input: any, tx?: { txId?: number }) => {
        order.push(`compCreate:${input.reason}:tx=${tx?.txId ?? 'none'}`)
        return { id: 'comp-row265-1', ...input }
      }),
      findCancellationAward: jest.fn().mockResolvedValue(null),
      findWaitAwards: jest.fn().mockResolvedValue([]),
      findSplitWaitPay: jest.fn().mockResolvedValue(null),
      findReturnTripAward: jest.fn().mockResolvedValue(null),
    }

    partnerChargeRepository = {
      createOnce: jest.fn(async (input: any) => ({ id: 'charge-cancel-1', ...input })),
      createWaitChargeOnce: jest.fn(async (input: any) => {
        order.push('partnerCharge:wait')
        return { id: 'charge-wait-1', ...input }
      }),
      createSplitWaitChargeOnce: jest.fn(async (input: any) => {
        order.push('partnerCharge:splitWait')
        return { id: 'charge-split-1', ...input }
      }),
      createRemovalChargeOnce: jest.fn(async (input: any) => {
        order.push('partnerCharge:removal')
        return { id: 'charge-rem-1', ...input }
      }),
      findByDeliveryId: jest.fn().mockResolvedValue(null),
    }

    removalRequestRepository = {
      findById: jest.fn().mockResolvedValue(makeRemovalRequest()),
      findApprovedAfterPickup: jest.fn().mockResolvedValue(null),
      markSettled: jest.fn(async () => {
        order.push('removal:markSettled')
      }),
      closeOpenForDelivery: jest.fn().mockResolvedValue(undefined),
    }

    splitRequestRepository = {
      findById: jest.fn().mockResolvedValue(makeSplitRequest()),
      clearWaitOwed: jest.fn(async () => {
        order.push('split:clearWaitOwed')
      }),
      findOpenForDelivery: jest.fn().mockResolvedValue(null),
    }

    instanceConfig = {
      getReassignmentPayoutPolicies: jest.fn().mockResolvedValue({
        FULL_COMPENSATION: 100,
        HALF_COMPENSATION: 50,
        QUARTER_COMPENSATION: 25,
      }),
      getCancellationPayoutPolicy: jest.fn().mockResolvedValue('FULL_COMPENSATION'),
      getWaitPayEnabled: jest.fn().mockResolvedValue(true),
      getWaitPayFreeMinutes: jest.fn().mockResolvedValue(5),
      getWaitPayCentsPerMinute: jest.fn().mockResolvedValue(15),
      getReturnTripPayPercent: jest.fn().mockResolvedValue(75),
    }

    service = new DeliveryEventService(
      { get: jest.fn() } as unknown as ConfigService,
      {
        sendOfferToCourier: jest.fn(),
        sendOfferEnded: jest.fn(),
        dispatchDeliveryStatusUpdated: jest.fn(),
      } as any,
      courierRepository,
      deliveryRepository,
      deliveryEventRepository,
      { scheduleTask: jest.fn() } as any,
      { registerTaskHandler: jest.fn() } as any,
      { recordStatusChange: jest.fn() } as any,
      { findCourierForDelivery: jest.fn() } as any,
      { calculateDeliveryAmountsForMatchedCourier: jest.fn() } as any,
      { addJob: jest.fn(), removeDelayedJobsWithIdPrefix: jest.fn() } as any,
      { instanceConfig } as any,
      { getOrDefault: jest.fn().mockResolvedValue([]), save: jest.fn() } as any,
      { newOffer: jest.fn(), offerEnded: jest.fn(), jobCancelled: jest.fn() } as any,
      { findOn: jest.fn().mockResolvedValue(null) } as any,
      { getRoute: jest.fn() } as any,
      courierCompensationRepository,
      partnerChargeRepository,
      removalRequestRepository,
      undefined,
      splitRequestRepository
    )
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  // =========================================================================
  // Path 1: Cancellation pay (awardCancellationPay via settleCancellation)
  // =========================================================================
  describe('Path 1: Cancellation pay (awardCancellationPay)', () => {
    it('commits payout row and COURIER_PAID_FOR_CANCELLATION event in one tx with exact amount, running afterEventSaved once after commit', async () => {
      // 277 * 25% = 69.25 -> 69 cents (QUARTER_COMPENSATION recorded on delivery)
      const afterSpy = jest.spyOn(service as any, 'afterEventSaved')

      await service.settleCancellation(deliveryId)

      expect(createdTxs).toHaveLength(1)
      const tx = createdTxs[0]!

      expect(courierCompensationRepository.create).toHaveBeenCalledTimes(1)
      expect(courierCompensationRepository.create).toHaveBeenCalledWith(
        {
          amount: 69,
          currencyCode: 'EUR',
          reason: EnumCourierCompensationReason.CANCELLATION,
          policy: 'QUARTER_COMPENSATION',
          message: 'Paid for a job cancelled by CUSTOMER',
          courierId,
          deliveryId,
          cancellationOf: deliveryId,
        },
        tx
      )

      expect(deliveryEventRepository.create).toHaveBeenCalledTimes(1)
      const [eventRow, eventTx] = deliveryEventRepository.create.mock.calls[0]!
      expect(eventTx).toBe(tx)
      expect(eventRow.id).toMatch(CUID_PATTERN)
      expect(eventRow).toMatchObject({
        deliveryId,
        type: EnumDeliveryEventType.COURIER_PAID_FOR_CANCELLATION,
        actor: EnumEventActor.SYSTEM,
        eventSource: EnumDeliveryEventSource.OPENCOURIER,
        courierId,
        oldStatus: EnumDeliveryStatus.CANCELED,
        newStatus: EnumDeliveryStatus.CANCELED,
        transitionSuccessful: true,
        messageCode: 'CANCELLATION_PAY',
        messageParams: expect.objectContaining({
          courierId,
          amount: 69,
          currency: 'EUR',
          policy: 'QUARTER_COMPENSATION',
        }),
      })
      expect(eventRow.message).toContain('69 EUR')

      // afterEventSaved runs strictly after commit, once.
      expect(afterSpy).toHaveBeenCalledTimes(1)
      expect(order.indexOf('tx:1:commit')).toBeGreaterThan(-1)
      expect(order.indexOf('afterEventSaved:clearLocationIfOfflineAndFree')).toBeGreaterThan(
        order.indexOf('tx:1:commit')
      )
    })

    it('event insert throws inside tx: aborts, runs no afterEventSaved, logs CANCELLATION_PAYOUT_FAILED, leaves after-pickup removal unsettled', async () => {
      const errorSpy = jest.spyOn((service as any).logger, 'error').mockImplementation(() => {})
      const afterSpy = jest.spyOn(service as any, 'afterEventSaved')
      removalRequestRepository.findApprovedAfterPickup.mockResolvedValue(
        makeRemovalRequest({ afterPickup: true, payAmount: 420, payPolicy: 'HALF_COMPENSATION' })
      )
      deliveryEventRepository.create.mockRejectedValueOnce(new Error('event insert failed'))

      await service.settleCancellation(deliveryId)

      expect(order).toContain('tx:1:abort')
      expect(afterSpy).not.toHaveBeenCalled()
      expect(removalRequestRepository.markSettled).not.toHaveBeenCalled()
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining('CANCELLATION_PAYOUT_FAILED'),
        expect.anything()
      )
    })

    it('duplicate (P2002) when existing row already has its event: writes no second event', async () => {
      const afterSpy = jest.spyOn(service as any, 'afterEventSaved')
      courierCompensationRepository.create.mockRejectedValueOnce(makeUniqueError('cancellationOf'))
      courierCompensationRepository.findCancellationAward
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({
          id: 'comp-existing',
          amount: 69,
          currencyCode: 'EUR',
          policy: 'QUARTER_COMPENSATION',
          courierId,
        })
      deliveryEventRepository.findLatestOfTypes.mockResolvedValueOnce({
        id: 'evt-existing',
        type: EnumDeliveryEventType.COURIER_PAID_FOR_CANCELLATION,
      })

      await service.settleCancellation(deliveryId)

      expect(deliveryEventRepository.existsById).not.toHaveBeenCalled()
      expect(deliveryEventRepository.create).not.toHaveBeenCalled()
      expect(afterSpy).not.toHaveBeenCalled()
    })

    it('duplicate (P2002) for an older row saved without its event: writes exactly one event with the stored row amount', async () => {
      courierCompensationRepository.create.mockRejectedValueOnce(makeUniqueError('cancellationOf'))
      courierCompensationRepository.findCancellationAward
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({
          id: 'comp-legacy',
          amount: 139,
          currencyCode: 'EUR',
          policy: 'HALF_COMPENSATION',
          courierId,
        })
      deliveryEventRepository.findLatestOfTypes.mockResolvedValueOnce(null)

      await service.settleCancellation(deliveryId)

      expect(deliveryEventRepository.create).toHaveBeenCalledTimes(1)
      expect(deliveryEventRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          deliveryId,
          type: EnumDeliveryEventType.COURIER_PAID_FOR_CANCELLATION,
          courierId,
          messageParams: expect.objectContaining({
            amount: 139,
            policy: 'HALF_COMPENSATION',
          }),
        })
      )
    })

    it('lost reply that committed (existsById true): runs afterEventSaved once, logs warn, no _FAILED, and finishes removal settlement', async () => {
      const warnSpy = jest.spyOn((service as any).logger, 'warn').mockImplementation(() => {})
      const errorSpy = jest.spyOn((service as any).logger, 'error').mockImplementation(() => {})
      const afterSpy = jest.spyOn(service as any, 'afterEventSaved')
      removalRequestRepository.findApprovedAfterPickup.mockResolvedValue(
        makeRemovalRequest({ afterPickup: true, payAmount: 420, payPolicy: 'HALF_COMPENSATION' })
      )
      mockCommitThenThrow(new Error('socket dropped after commit'))

      await service.settleCancellation(deliveryId)

      const recordId = deliveryEventRepository.create.mock.calls[0]![0].id
      expect(deliveryEventRepository.existsById).toHaveBeenCalledWith(recordId)
      expect(afterSpy).toHaveBeenCalledTimes(1)
      // One pay act, one event: the follow up must not write a second.
      expect(deliveryEventRepository.create).toHaveBeenCalledTimes(1)
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('committed though its answer was lost'))
      expect(errorSpy).not.toHaveBeenCalled()
      expect(removalRequestRepository.markSettled).toHaveBeenCalledWith(removalRequestId)
    })

    it('lost reply that did NOT commit (existsById false): no afterEventSaved, logs CANCELLATION_PAYOUT_FAILED, leaves removal unsettled', async () => {
      const errorSpy = jest.spyOn((service as any).logger, 'error').mockImplementation(() => {})
      const afterSpy = jest.spyOn(service as any, 'afterEventSaved')
      removalRequestRepository.findApprovedAfterPickup.mockResolvedValue(
        makeRemovalRequest({ afterPickup: true, payAmount: 420, payPolicy: 'HALF_COMPENSATION' })
      )
      mockThrowNotCommitted(new Error('connection reset before commit'))

      await service.settleCancellation(deliveryId)

      expect(afterSpy).not.toHaveBeenCalled()
      expect(removalRequestRepository.markSettled).not.toHaveBeenCalled()
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining('CANCELLATION_PAYOUT_FAILED'),
        expect.anything()
      )
    })
  })

  // =========================================================================
  // Path 2: Wait pay (settleWaitPay)
  // =========================================================================
  describe('Path 2: Wait pay (settleWaitPay)', () => {
    const expectedWaitOf = waitOfKey(deliveryId, 'evt-pickup-1')

    beforeEach(() => {
      deliveryRepository.findById.mockResolvedValue(
        makeDelivery({ status: EnumDeliveryStatus.PICKED_UP, waitPayOwedAt: waitOwedAt })
      )
    })

    it('commits payout row and COURIER_PAID_FOR_WAIT event in one tx (12 min * 15 cents = 180), then charges restaurant and clears stamp', async () => {
      const afterSpy = jest.spyOn(service as any, 'afterEventSaved')

      await service.settleWaitPay(deliveryId)

      expect(createdTxs).toHaveLength(1)
      const tx = createdTxs[0]!

      expect(courierCompensationRepository.create).toHaveBeenCalledTimes(1)
      expect(courierCompensationRepository.create).toHaveBeenCalledWith(
        {
          amount: 180,
          currencyCode: 'EUR',
          reason: EnumCourierCompensationReason.WAITING,
          policy: 'WAIT_PAY',
          message: 'Waited 12 min at 15 cents a minute',
          waitMinutes: 12,
          courierId,
          deliveryId,
          waitOf: expectedWaitOf,
        },
        tx
      )

      expect(deliveryEventRepository.create).toHaveBeenCalledTimes(1)
      const [eventRow, eventTx] = deliveryEventRepository.create.mock.calls[0]!
      expect(eventTx).toBe(tx)
      expect(eventRow.id).toMatch(CUID_PATTERN)
      expect(eventRow).toMatchObject({
        deliveryId,
        type: EnumDeliveryEventType.COURIER_PAID_FOR_WAIT,
        actor: EnumEventActor.SYSTEM,
        courierId,
        oldStatus: EnumDeliveryStatus.PICKED_UP,
        newStatus: EnumDeliveryStatus.PICKED_UP,
        transitionSuccessful: true,
        messageParams: expect.objectContaining({
          courierId,
          amount: 180,
          currency: 'EUR',
          minutes: 12,
          centsPerMinute: 15,
          waitOf: expectedWaitOf,
        }),
      })

      expect(afterSpy).toHaveBeenCalledTimes(1)
      expect(partnerChargeRepository.createWaitChargeOnce).toHaveBeenCalledWith(
        expect.objectContaining({ amount: 180, waitMinutes: 12, waitOf: expectedWaitOf })
      )
      expect(deliveryRepository.updateIfMatches).toHaveBeenCalledWith(
        deliveryId,
        { waitPayOwedAt: waitOwedAt },
        { waitPayOwedAt: null }
      )
    })

    it('event insert throws inside tx: aborts, runs no afterEventSaved, writes no charge, keeps waitPayOwedAt, logs WAIT_PAY_SETTLE_FAILED', async () => {
      const errorSpy = jest.spyOn((service as any).logger, 'error').mockImplementation(() => {})
      const afterSpy = jest.spyOn(service as any, 'afterEventSaved')
      deliveryEventRepository.create.mockRejectedValueOnce(new Error('event insert failed'))

      await service.settleWaitPay(deliveryId)

      expect(order).toContain('tx:1:abort')
      expect(afterSpy).not.toHaveBeenCalled()
      expect(partnerChargeRepository.createWaitChargeOnce).not.toHaveBeenCalled()
      expect(deliveryRepository.updateIfMatches).not.toHaveBeenCalled()
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining('WAIT_PAY_SETTLE_FAILED'),
        expect.anything()
      )
    })

    it('duplicate (P2002) when existing row already has its event: writes no second event, still writes charge and clears stamp', async () => {
      const existingAward = {
        id: 'comp-wait-existing',
        amount: 180,
        currencyCode: 'EUR',
        waitMinutes: 12,
        courierId,
        deliveryId,
        waitOf: expectedWaitOf,
        message: 'Waited 12 min at 15 cents a minute',
      }
      courierCompensationRepository.create.mockRejectedValueOnce(makeUniqueError('waitOf'))
      courierCompensationRepository.findWaitAwards
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([existingAward])
      deliveryEventRepository.findWaitPaidMessages.mockResolvedValueOnce([
        `Courier ${courierId} paid 180 EUR (cents); wait ${expectedWaitOf}`,
      ])

      await service.settleWaitPay(deliveryId)

      expect(deliveryEventRepository.existsById).not.toHaveBeenCalled()
      expect(deliveryEventRepository.create).not.toHaveBeenCalled()
      expect(partnerChargeRepository.createWaitChargeOnce).toHaveBeenCalledWith(
        expect.objectContaining({ amount: 180, waitMinutes: 12, waitOf: expectedWaitOf })
      )
      expect(deliveryRepository.updateIfMatches).toHaveBeenCalledWith(
        deliveryId,
        { waitPayOwedAt: waitOwedAt },
        { waitPayOwedAt: null }
      )
    })

    it('duplicate (P2002) for an older row saved without its event: writes exactly one event using the stored award amount', async () => {
      // Stored award was paid at an earlier rate (12 min * 10 cents = 120) while current rate is 15.
      const legacyAward = {
        id: 'comp-wait-legacy',
        amount: 120,
        currencyCode: 'EUR',
        waitMinutes: 12,
        courierId,
        deliveryId,
        waitOf: expectedWaitOf,
        message: 'Waited 12 min at 10 cents a minute',
      }
      courierCompensationRepository.create.mockRejectedValueOnce(makeUniqueError('waitOf'))
      courierCompensationRepository.findWaitAwards
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([legacyAward])
      deliveryEventRepository.findWaitPaidMessages.mockResolvedValueOnce([])

      await service.settleWaitPay(deliveryId)

      expect(deliveryEventRepository.create).toHaveBeenCalledTimes(1)
      expect(deliveryEventRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          type: EnumDeliveryEventType.COURIER_PAID_FOR_WAIT,
          courierId,
          messageParams: expect.objectContaining({
            amount: 120,
            minutes: 12,
            centsPerMinute: 10,
            waitOf: expectedWaitOf,
          }),
        })
      )
      expect(partnerChargeRepository.createWaitChargeOnce).toHaveBeenCalledWith(
        expect.objectContaining({ amount: 120, waitMinutes: 12, waitOf: expectedWaitOf })
      )
    })

    it('lost reply that committed (existsById true): runs afterEventSaved once, still writes restaurant charge and clears stamp', async () => {
      const errorSpy = jest.spyOn((service as any).logger, 'error').mockImplementation(() => {})
      const afterSpy = jest.spyOn(service as any, 'afterEventSaved')
      mockCommitThenThrow(new Error('reply dropped after commit'))

      await service.settleWaitPay(deliveryId)

      const recordId = deliveryEventRepository.create.mock.calls[0]![0].id
      expect(deliveryEventRepository.existsById).toHaveBeenCalledWith(recordId)
      expect(afterSpy).toHaveBeenCalledTimes(1)
      // One pay act, one event: the follow up must not write a second.
      expect(deliveryEventRepository.create).toHaveBeenCalledTimes(1)
      expect(errorSpy).not.toHaveBeenCalled()
      // Caller goes on to write the restaurant charge and clear waitPayOwedAt.
      expect(partnerChargeRepository.createWaitChargeOnce).toHaveBeenCalledWith(
        expect.objectContaining({ amount: 180, waitMinutes: 12, waitOf: expectedWaitOf })
      )
      expect(deliveryRepository.updateIfMatches).toHaveBeenCalledWith(
        deliveryId,
        { waitPayOwedAt: waitOwedAt },
        { waitPayOwedAt: null }
      )
    })

    it('lost reply that did NOT commit (existsById false): no afterEventSaved, no charge, waitPayOwedAt stays, logs WAIT_PAY_SETTLE_FAILED', async () => {
      const errorSpy = jest.spyOn((service as any).logger, 'error').mockImplementation(() => {})
      const afterSpy = jest.spyOn(service as any, 'afterEventSaved')
      mockThrowNotCommitted(new Error('db unreachable'))

      await service.settleWaitPay(deliveryId)

      expect(afterSpy).not.toHaveBeenCalled()
      expect(partnerChargeRepository.createWaitChargeOnce).not.toHaveBeenCalled()
      expect(deliveryRepository.updateIfMatches).not.toHaveBeenCalled()
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining('WAIT_PAY_SETTLE_FAILED'),
        expect.anything()
      )
    })
  })

  // =========================================================================
  // Path 3: Split wait pay (settleSplitWait)
  // =========================================================================
  describe('Path 3: Split wait pay (settleSplitWait)', () => {
    beforeEach(() => {
      instanceConfig.getWaitPayCentsPerMinute.mockResolvedValue(20)
      deliveryRepository.findByIdOrThrow.mockResolvedValue(
        makeDelivery({ status: EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION })
      )
    })

    it('commits payout row and COURIER_PAID_FOR_WAIT event in one tx (6 min * 20 cents = 120), then charges restaurant and clears stamp', async () => {
      const afterSpy = jest.spyOn(service as any, 'afterEventSaved')

      await service.settleSplitWait(splitRequestId)

      expect(createdTxs).toHaveLength(1)
      const tx = createdTxs[0]!

      expect(courierCompensationRepository.create).toHaveBeenCalledTimes(1)
      expect(courierCompensationRepository.create).toHaveBeenCalledWith(
        {
          amount: 120,
          currencyCode: 'EUR',
          reason: EnumCourierCompensationReason.WAITING,
          policy: 'SPLIT_WAIT',
          message: 'Waited 6 min while dispatch split the order, at 20 cents a minute',
          waitMinutes: 6,
          courierId,
          deliveryId,
          splitWaitOf: splitRequestId,
        },
        tx
      )

      expect(deliveryEventRepository.create).toHaveBeenCalledTimes(1)
      const [eventRow, eventTx] = deliveryEventRepository.create.mock.calls[0]!
      expect(eventTx).toBe(tx)
      expect(eventRow.id).toMatch(CUID_PATTERN)
      expect(eventRow).toMatchObject({
        deliveryId,
        type: EnumDeliveryEventType.COURIER_PAID_FOR_WAIT,
        actor: EnumEventActor.SYSTEM,
        courierId,
        oldStatus: EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION,
        newStatus: EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION,
        transitionSuccessful: true,
        messageCode: 'COURIER_PAID_FOR_SPLIT_WAIT',
        messageParams: expect.objectContaining({
          courierId,
          amount: 120,
          currency: 'EUR',
          minutes: 6,
          centsPerMinute: 20,
          splitId: splitRequestId,
        }),
      })

      expect(afterSpy).toHaveBeenCalledTimes(1)
      expect(partnerChargeRepository.createSplitWaitChargeOnce).toHaveBeenCalledWith(
        expect.objectContaining({ amount: 120, waitMinutes: 6, splitWaitOf: splitRequestId })
      )
      expect(splitRequestRepository.clearWaitOwed).toHaveBeenCalledWith(splitRequestId, splitClosedAt)
    })

    it('event insert throws inside tx: aborts, runs no afterEventSaved, writes no charge, keeps waitOwedAt, logs SPLIT_WAIT_PAY_FAILED', async () => {
      const errorSpy = jest.spyOn((service as any).logger, 'error').mockImplementation(() => {})
      const afterSpy = jest.spyOn(service as any, 'afterEventSaved')
      deliveryEventRepository.create.mockRejectedValueOnce(new Error('event insert failed'))

      await service.settleSplitWait(splitRequestId)

      expect(order).toContain('tx:1:abort')
      expect(afterSpy).not.toHaveBeenCalled()
      expect(partnerChargeRepository.createSplitWaitChargeOnce).not.toHaveBeenCalled()
      expect(splitRequestRepository.clearWaitOwed).not.toHaveBeenCalled()
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('SPLIT_WAIT_PAY_FAILED'))
    })

    it('duplicate (P2002) when existing row already has its event: writes no second event, still writes charge and clears stamp', async () => {
      courierCompensationRepository.create.mockRejectedValueOnce(makeUniqueError('splitWaitOf'))
      courierCompensationRepository.findSplitWaitPay.mockResolvedValueOnce({
        id: 'comp-split-existing',
        amount: 120,
        currencyCode: 'EUR',
        waitMinutes: 6,
        courierId,
        deliveryId,
        splitWaitOf: splitRequestId,
      })
      deliveryEventRepository.findWaitPaidMessages.mockResolvedValueOnce([
        `Courier ${courierId} paid 120 EUR (cents); split ${splitRequestId}`,
      ])

      await service.settleSplitWait(splitRequestId)

      expect(deliveryEventRepository.existsById).not.toHaveBeenCalled()
      expect(deliveryEventRepository.create).not.toHaveBeenCalled()
      expect(partnerChargeRepository.createSplitWaitChargeOnce).toHaveBeenCalledWith(
        expect.objectContaining({ amount: 120, waitMinutes: 6, splitWaitOf: splitRequestId })
      )
      expect(splitRequestRepository.clearWaitOwed).toHaveBeenCalledWith(splitRequestId, splitClosedAt)
    })

    it('duplicate (P2002) for an older row saved without its event: writes exactly one event using the stored award amount', async () => {
      // Stored award was 6 min * 10 cents = 60 while current rate is 20.
      courierCompensationRepository.create.mockRejectedValueOnce(makeUniqueError('splitWaitOf'))
      courierCompensationRepository.findSplitWaitPay.mockResolvedValueOnce({
        id: 'comp-split-legacy',
        amount: 60,
        currencyCode: 'EUR',
        waitMinutes: 6,
        courierId,
        deliveryId,
        splitWaitOf: splitRequestId,
      })
      deliveryEventRepository.findWaitPaidMessages.mockResolvedValueOnce([])

      await service.settleSplitWait(splitRequestId)

      expect(deliveryEventRepository.create).toHaveBeenCalledTimes(1)
      expect(deliveryEventRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          type: EnumDeliveryEventType.COURIER_PAID_FOR_WAIT,
          courierId,
          messageCode: 'COURIER_PAID_FOR_SPLIT_WAIT',
          messageParams: expect.objectContaining({
            amount: 60,
            minutes: 6,
            centsPerMinute: 10,
            splitId: splitRequestId,
          }),
        })
      )
      expect(partnerChargeRepository.createSplitWaitChargeOnce).toHaveBeenCalledWith(
        expect.objectContaining({ amount: 60, waitMinutes: 6, splitWaitOf: splitRequestId })
      )
    })

    it('lost reply that committed (existsById true): runs afterEventSaved once, still writes restaurant charge and clears stamp', async () => {
      const errorSpy = jest.spyOn((service as any).logger, 'error').mockImplementation(() => {})
      const afterSpy = jest.spyOn(service as any, 'afterEventSaved')
      mockCommitThenThrow(new Error('connection dropped after commit'))

      await service.settleSplitWait(splitRequestId)

      const recordId = deliveryEventRepository.create.mock.calls[0]![0].id
      expect(deliveryEventRepository.existsById).toHaveBeenCalledWith(recordId)
      expect(afterSpy).toHaveBeenCalledTimes(1)
      // One pay act, one event: the follow up must not write a second.
      expect(deliveryEventRepository.create).toHaveBeenCalledTimes(1)
      expect(errorSpy).not.toHaveBeenCalled()
      expect(partnerChargeRepository.createSplitWaitChargeOnce).toHaveBeenCalledWith(
        expect.objectContaining({ amount: 120, waitMinutes: 6, splitWaitOf: splitRequestId })
      )
      expect(splitRequestRepository.clearWaitOwed).toHaveBeenCalledWith(splitRequestId, splitClosedAt)
    })

    it('lost reply that did NOT commit (existsById false): no afterEventSaved, no charge, waitOwedAt stays, logs SPLIT_WAIT_PAY_FAILED', async () => {
      const errorSpy = jest.spyOn((service as any).logger, 'error').mockImplementation(() => {})
      const afterSpy = jest.spyOn(service as any, 'afterEventSaved')
      mockThrowNotCommitted(new Error('db unreachable'))

      await service.settleSplitWait(splitRequestId)

      expect(afterSpy).not.toHaveBeenCalled()
      expect(partnerChargeRepository.createSplitWaitChargeOnce).not.toHaveBeenCalled()
      expect(splitRequestRepository.clearWaitOwed).not.toHaveBeenCalled()
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('SPLIT_WAIT_PAY_FAILED'))
    })
  })

  // =========================================================================
  // Path 4: Removal pay before pickup (payRiderForRemoval via settleRemoval)
  // =========================================================================
  describe('Path 4: Removal pay before pickup (payRiderForRemoval)', () => {
    beforeEach(() => {
      deliveryRepository.findById.mockResolvedValue(
        makeDelivery({ status: EnumDeliveryStatus.ASSIGNING_COURIER })
      )
    })

    it('commits payout row and COURIER_PAID_FOR_REMOVAL event in one tx with request payAmount/payPolicy, running afterEventSaved once', async () => {
      const afterSpy = jest.spyOn(service as any, 'afterEventSaved')

      await service.settleRemoval(removalRequestId)

      expect(createdTxs).toHaveLength(1)
      const tx = createdTxs[0]!

      expect(courierCompensationRepository.create).toHaveBeenCalledTimes(1)
      expect(courierCompensationRepository.create).toHaveBeenCalledWith(
        {
          amount: 350,
          currencyCode: 'EUR',
          reason: EnumCourierCompensationReason.REMOVAL,
          policy: 'FULL_COMPENSATION',
          message: 'Paid for coming off a delivery: Moped breakdown',
          courierId,
          deliveryId,
          removalOf: removalRequestId,
        },
        tx
      )

      expect(deliveryEventRepository.create).toHaveBeenCalledTimes(1)
      const [eventRow, eventTx] = deliveryEventRepository.create.mock.calls[0]!
      expect(eventTx).toBe(tx)
      expect(eventRow.id).toMatch(CUID_PATTERN)
      expect(eventRow).toMatchObject({
        deliveryId,
        type: EnumDeliveryEventType.COURIER_PAID_FOR_REMOVAL,
        actor: EnumEventActor.SYSTEM,
        courierId,
        oldStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
        newStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
        transitionSuccessful: true,
        messageCode: 'COURIER_PAID_FOR_REMOVAL',
        messageParams: expect.objectContaining({
          courierId,
          amount: 350,
          currency: 'EUR',
          policy: 'FULL_COMPENSATION',
          requestId: removalRequestId,
        }),
      })

      expect(afterSpy).toHaveBeenCalledTimes(1)
      expect(removalRequestRepository.markSettled).toHaveBeenCalledWith(removalRequestId)
    })

    it('falls back to amount 0 and policy REMOVAL when payAmount and payPolicy are null', async () => {
      removalRequestRepository.findById.mockResolvedValue(
        makeRemovalRequest({ payAmount: null, payPolicy: null })
      )

      await service.settleRemoval(removalRequestId)

      expect(courierCompensationRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({ amount: 0, policy: 'REMOVAL', removalOf: removalRequestId }),
        createdTxs[0]
      )
      expect(deliveryEventRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          type: EnumDeliveryEventType.COURIER_PAID_FOR_REMOVAL,
          messageParams: expect.objectContaining({ amount: 0, requestId: removalRequestId }),
        }),
        createdTxs[0]
      )
    })

    it('event insert throws inside tx: aborts, runs no afterEventSaved, leaves request unsettled, logs REMOVAL_SETTLE_FAILED', async () => {
      const errorSpy = jest.spyOn((service as any).logger, 'error').mockImplementation(() => {})
      const afterSpy = jest.spyOn(service as any, 'afterEventSaved')
      deliveryEventRepository.create.mockRejectedValueOnce(new Error('event insert failed'))

      await service.settleRemoval(removalRequestId)

      expect(order).toContain('tx:1:abort')
      expect(afterSpy).not.toHaveBeenCalled()
      expect(removalRequestRepository.markSettled).not.toHaveBeenCalled()
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining('REMOVAL_SETTLE_FAILED'),
        expect.anything()
      )
    })

    it('duplicate (P2002) when existing row already has its event: writes no second event and marks settled', async () => {
      courierCompensationRepository.create.mockRejectedValueOnce(makeUniqueError('removalOf'))
      deliveryEventRepository.findMessagesOfType.mockResolvedValueOnce([
        `Courier ${courierId} paid 350 EUR (cents); removal ${removalRequestId}`,
      ])

      await service.settleRemoval(removalRequestId)

      expect(deliveryEventRepository.existsById).not.toHaveBeenCalled()
      expect(deliveryEventRepository.create).not.toHaveBeenCalled()
      expect(removalRequestRepository.markSettled).toHaveBeenCalledWith(removalRequestId)
    })

    it('duplicate (P2002) for an older row saved without its event: writes exactly one COURIER_PAID_FOR_REMOVAL event', async () => {
      courierCompensationRepository.create.mockRejectedValueOnce(makeUniqueError('removalOf'))
      deliveryEventRepository.findMessagesOfType.mockResolvedValueOnce([])

      await service.settleRemoval(removalRequestId)

      expect(deliveryEventRepository.create).toHaveBeenCalledTimes(1)
      expect(deliveryEventRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          deliveryId,
          type: EnumDeliveryEventType.COURIER_PAID_FOR_REMOVAL,
          courierId,
          messageParams: expect.objectContaining({
            amount: 350,
            requestId: removalRequestId,
          }),
        })
      )
      expect(removalRequestRepository.markSettled).toHaveBeenCalledWith(removalRequestId)
    })

    it('lost reply that committed (existsById true): runs afterEventSaved once, writes removal charge if charged, and marks settled', async () => {
      const errorSpy = jest.spyOn((service as any).logger, 'error').mockImplementation(() => {})
      const afterSpy = jest.spyOn(service as any, 'afterEventSaved')
      removalRequestRepository.findById.mockResolvedValue(
        makeRemovalRequest({ chargedToRestaurant: true, payAmount: 350 })
      )
      mockCommitThenThrow(new Error('reply dropped after commit'))

      await service.settleRemoval(removalRequestId)

      const recordId = deliveryEventRepository.create.mock.calls[0]![0].id
      expect(deliveryEventRepository.existsById).toHaveBeenCalledWith(recordId)
      expect(errorSpy).not.toHaveBeenCalled()
      // One afterEventSaved for COURIER_PAID_FOR_REMOVAL, plus one for PARTNER_CHARGED_FOR_REMOVAL.
      expect(
        afterSpy.mock.calls.filter((call) => (call[0] as any).type === EnumDeliveryEventType.COURIER_PAID_FOR_REMOVAL)
      ).toHaveLength(1)
      // One pay act, one pay event (plus PARTNER_CHARGED_FOR_REMOVAL): the follow up must not write a second.
      expect(
        deliveryEventRepository.create.mock.calls.filter(
          (call: any[]) => call[0].type === EnumDeliveryEventType.COURIER_PAID_FOR_REMOVAL
        )
      ).toHaveLength(1)
      expect(deliveryEventRepository.create).toHaveBeenCalledTimes(2)
      expect(partnerChargeRepository.createRemovalChargeOnce).toHaveBeenCalledWith(
        expect.objectContaining({ amount: 350, removalOf: removalRequestId })
      )
      expect(removalRequestRepository.markSettled).toHaveBeenCalledWith(removalRequestId)
    })

    it('lost reply that did NOT commit (existsById false): no afterEventSaved, no markSettled, logs REMOVAL_SETTLE_FAILED', async () => {
      const errorSpy = jest.spyOn((service as any).logger, 'error').mockImplementation(() => {})
      const afterSpy = jest.spyOn(service as any, 'afterEventSaved')
      mockThrowNotCommitted(new Error('db unreachable'))

      await service.settleRemoval(removalRequestId)

      expect(afterSpy).not.toHaveBeenCalled()
      expect(removalRequestRepository.markSettled).not.toHaveBeenCalled()
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining('REMOVAL_SETTLE_FAILED'),
        expect.anything()
      )
    })
  })

  // =========================================================================
  // Path 5: Return trip pay (settleReturnTrip)
  // =========================================================================
  describe('Path 5: Return trip pay (settleReturnTrip)', () => {
    it('commits payout row and COURIER_PAID_FOR_RETURN_TRIP event in one tx with roundMoney(distanceFee * percent / 100), running afterEventSaved once', async () => {
      // 350 * 75 / 100 = 262.5 -> 263 cents
      const expectedAmount = roundMoney((350 * 75) / 100)
      const afterSpy = jest.spyOn(service as any, 'afterEventSaved')

      await service.settleReturnTrip(deliveryId)

      expect(createdTxs).toHaveLength(1)
      const tx = createdTxs[0]!

      expect(courierCompensationRepository.create).toHaveBeenCalledTimes(1)
      expect(courierCompensationRepository.create).toHaveBeenCalledWith(
        {
          amount: expectedAmount,
          currencyCode: 'EUR',
          reason: EnumCourierCompensationReason.RETURN_TRIP,
          policy: 'RETURN_TRIP',
          message: 'The trip back to the restaurant, at 75% of the distance fee',
          courierId,
          deliveryId,
          returnOf: deliveryId,
        },
        tx
      )

      expect(deliveryEventRepository.create).toHaveBeenCalledTimes(1)
      const [eventRow, eventTx] = deliveryEventRepository.create.mock.calls[0]!
      expect(eventTx).toBe(tx)
      expect(eventRow.id).toMatch(CUID_PATTERN)
      expect(eventRow).toMatchObject({
        deliveryId,
        type: EnumDeliveryEventType.COURIER_PAID_FOR_RETURN_TRIP,
        actor: EnumEventActor.SYSTEM,
        courierId,
        oldStatus: EnumDeliveryStatus.CANCELED,
        newStatus: EnumDeliveryStatus.CANCELED,
        transitionSuccessful: true,
        messageCode: 'COURIER_PAID_FOR_RETURN_TRIP',
        messageParams: expect.objectContaining({
          courierId,
          amount: expectedAmount,
          currency: 'EUR',
        }),
      })

      expect(afterSpy).toHaveBeenCalledTimes(1)
      expect(order.indexOf('afterEventSaved:clearLocationIfOfflineAndFree')).toBeGreaterThan(
        order.indexOf('tx:1:commit')
      )
    })

    it('event insert throws inside tx: aborts, runs no afterEventSaved, logs RETURN_TRIP_SETTLE_FAILED', async () => {
      const errorSpy = jest.spyOn((service as any).logger, 'error').mockImplementation(() => {})
      const afterSpy = jest.spyOn(service as any, 'afterEventSaved')
      deliveryEventRepository.create.mockRejectedValueOnce(new Error('event insert failed'))

      await service.settleReturnTrip(deliveryId)

      expect(order).toContain('tx:1:abort')
      expect(afterSpy).not.toHaveBeenCalled()
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining('RETURN_TRIP_SETTLE_FAILED'),
        expect.anything()
      )
    })

    it('duplicate (P2002) when existing row already has its event: writes no second event', async () => {
      const afterSpy = jest.spyOn(service as any, 'afterEventSaved')
      courierCompensationRepository.create.mockRejectedValueOnce(makeUniqueError('returnOf'))
      courierCompensationRepository.findReturnTripAward
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({
          id: 'comp-ret-existing',
          amount: 263,
          currencyCode: 'EUR',
          courierId,
        })
      deliveryEventRepository.findLatestOfTypes.mockResolvedValueOnce({
        id: 'evt-ret-existing',
        type: EnumDeliveryEventType.COURIER_PAID_FOR_RETURN_TRIP,
      })

      await service.settleReturnTrip(deliveryId)

      expect(deliveryEventRepository.existsById).not.toHaveBeenCalled()
      expect(deliveryEventRepository.create).not.toHaveBeenCalled()
      expect(afterSpy).not.toHaveBeenCalled()
    })

    it('duplicate (P2002) for an older row saved without its event: writes exactly one event using the stored award amount', async () => {
      courierCompensationRepository.create.mockRejectedValueOnce(makeUniqueError('returnOf'))
      courierCompensationRepository.findReturnTripAward
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({
          id: 'comp-ret-legacy',
          amount: 175,
          currencyCode: 'EUR',
          courierId,
        })
      deliveryEventRepository.findLatestOfTypes.mockResolvedValueOnce(null)

      await service.settleReturnTrip(deliveryId)

      expect(deliveryEventRepository.create).toHaveBeenCalledTimes(1)
      expect(deliveryEventRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          deliveryId,
          type: EnumDeliveryEventType.COURIER_PAID_FOR_RETURN_TRIP,
          courierId,
          messageParams: expect.objectContaining({
            amount: 175,
            currency: 'EUR',
          }),
        })
      )
    })

    it('lost reply that committed (existsById true): runs afterEventSaved once, logs warn, no _FAILED and no duplicate event', async () => {
      const warnSpy = jest.spyOn((service as any).logger, 'warn').mockImplementation(() => {})
      const errorSpy = jest.spyOn((service as any).logger, 'error').mockImplementation(() => {})
      const afterSpy = jest.spyOn(service as any, 'afterEventSaved')
      mockCommitThenThrow(new Error('reply dropped after commit'))

      await service.settleReturnTrip(deliveryId)

      const recordId = deliveryEventRepository.create.mock.calls[0]![0].id
      expect(deliveryEventRepository.existsById).toHaveBeenCalledWith(recordId)
      expect(afterSpy).toHaveBeenCalledTimes(1)
      expect(deliveryEventRepository.create).toHaveBeenCalledTimes(1)
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('committed though its answer was lost'))
      expect(errorSpy).not.toHaveBeenCalled()
    })

    it('lost reply that did NOT commit (existsById false): no afterEventSaved, logs RETURN_TRIP_SETTLE_FAILED', async () => {
      const errorSpy = jest.spyOn((service as any).logger, 'error').mockImplementation(() => {})
      const afterSpy = jest.spyOn(service as any, 'afterEventSaved')
      mockThrowNotCommitted(new Error('db unreachable'))

      await service.settleReturnTrip(deliveryId)

      expect(afterSpy).not.toHaveBeenCalled()
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining('RETURN_TRIP_SETTLE_FAILED'),
        expect.anything()
      )
    })
  })
})

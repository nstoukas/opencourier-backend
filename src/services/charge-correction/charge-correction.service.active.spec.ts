import { BadRequestException, ConflictException, Logger } from '@nestjs/common'
import {
  EnumCancelledBy,
  EnumChargeWaivedCause,
  EnumDeliveryEventSource,
  EnumDeliveryEventType,
  EnumDeliveryStatus,
  EnumEventActor,
  EnumPartnerChargeReason,
  EnumQuoteSource,
  PartnerCharge,
  Prisma,
} from '@prisma/types'
import { DeliveryDomainService } from 'src/domains/delivery/delivery.domain.service'
import { DeliveryEntity } from 'src/domains/delivery/entities/delivery.entity'
import { ChargeEffect } from 'src/domains/partner-billing/charge-correction'
import { translate } from 'src/localization/translate'
import { DeliveryEventRepository } from 'src/persistence/repositories/delivery-event.repository'
import { DeliveryQuoteRepository } from 'src/persistence/repositories/delivery-quote.repository'
import { DeliveryRepository } from 'src/persistence/repositories/delivery.repository'
import { PartnerChargeRepository } from 'src/persistence/repositories/partner-charge.repository'
import { RemovalRequestRepository } from 'src/persistence/repositories/removal-request.repository'
import { DeliveryEventService } from 'src/services/delivery-event/delivery-event.service'
import { BilledChargeLine, PartnerBillingService } from 'src/services/partner-billing/partner-billing.service'
import { ChargeCorrectionService } from './charge-correction.service'

// Spec 0110 (AC-1 to AC-7, AC-9, AC-10): ChargeCorrectionService behaviour, preview/POST agreement
// across the entire AC-2 table, exact 409 error precedence, 30-day clocks, event payload contracts,
// log privacy, and submit-event refusal.

const NOW = new Date('2026-12-25T12:00:00.000Z')
const DAY_MS = 24 * 60 * 60 * 1000
const THIRTY_DAYS_MS = 30 * DAY_MS

const msBefore = (ms: number) => new Date(NOW.getTime() - ms)
const daysBefore = (days: number) => msBefore(days * DAY_MS)

const ADMIN = {
  id: 'admin-1',
  displayName: 'Eleni Papadopoulou',
  email: 'eleni@coop.gr',
  username: 'eleni',
}

function makeDelivery(overrides: Partial<DeliveryEntity> = {}): DeliveryEntity {
  return {
    id: 'del-1',
    status: EnumDeliveryStatus.CANCELED,
    cancelledBy: EnumCancelledBy.RESTAURANT,
    cancelledFromStatus: EnumDeliveryStatus.PICKED_UP,
    cancelledAt: daysBefore(5),
    partnerId: 'partner-1',
    deliveryQuoteId: 'quote-1',
    totalCost: 420,
    currencyCode: 'EUR',
    ...overrides,
  } as unknown as DeliveryEntity
}

function makeCharge(overrides: Partial<PartnerCharge> = {}): PartnerCharge {
  return {
    id: 'charge-1',
    partnerId: 'partner-1',
    deliveryId: 'del-1',
    amount: 420,
    currencyCode: 'EUR',
    reason: EnumPartnerChargeReason.CANCELLATION,
    cancellationOf: 'del-1',
    waitOf: null,
    removalOf: null,
    splitLegOf: null,
    splitWaitOf: null,
    waitMinutes: null,
    billId: null,
    invoicedAt: null,
    waivedAt: null,
    waivedCause: null,
    waivedByUserId: null,
    waivedByLabel: null,
    waiveReason: null,
    createdAt: daysBefore(5),
    ...overrides,
  }
}

function makeLine(overrides: Partial<BilledChargeLine> = {}): BilledChargeLine {
  return {
    id: 'charge-1',
    deliveryId: 'del-1',
    reason: EnumPartnerChargeReason.CANCELLATION,
    amount: 420,
    currencyCode: 'EUR',
    createdAt: daysBefore(5),
    happenedAt: daysBefore(5),
    waitMinutes: null,
    removalLabel: null,
    removalLabelEl: null,
    splitWait: false,
    orderReference: 'ORD-1',
    billId: null,
    bill: null,
    waivedAt: NOW,
    waivedCause: EnumChargeWaivedCause.ADMIN,
    waivedByLabel: 'Eleni Papadopoulou (eleni@coop.gr)',
    waiveReason: 'Restaurant not at fault',
    putBackRefusal: null,
    ...overrides,
  }
}

async function expectConflictCode(promise: Promise<unknown>, expectedCode: string): Promise<void> {
  try {
    await promise
    fail(`Expected ConflictException with code ${expectedCode}, but call succeeded`)
  } catch (err) {
    expect(err).toBeInstanceOf(ConflictException)
    const body = (err as ConflictException).getResponse() as { code?: string; statusCode?: number; message?: string }
    expect(body.statusCode).toBe(409)
    expect(body.code).toBe(expectedCode)
    expect(body.message).toBe(translate('en', `server.error.${expectedCode}`))
  }
}

describe('ChargeCorrectionService (Spec 0110, AC-1 to AC-7, AC-9, AC-10)', () => {
  let service: ChargeCorrectionService
  let mockTx: { delivery: { updateMany: jest.Mock } }
  let mockDeliveryRepo: jest.Mocked<DeliveryRepository>
  let mockChargeRepo: jest.Mocked<PartnerChargeRepository>
  let mockRemovalRepo: jest.Mocked<RemovalRequestRepository>
  let mockEventService: jest.Mocked<DeliveryEventService>
  let mockBillingService: jest.Mocked<PartnerBillingService>
  let mockQuoteRepo: jest.Mocked<DeliveryQuoteRepository>
  let mockDeliveryEventRepo: jest.Mocked<DeliveryEventRepository>
  let loggedLines: string[]

  beforeEach(() => {
    jest.useFakeTimers()
    jest.setSystemTime(NOW)

    loggedLines = []
    jest.spyOn(Logger.prototype, 'log').mockImplementation((msg: unknown) => {
      loggedLines.push(String(msg))
    })

    mockTx = {
      delivery: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    }

    mockDeliveryRepo = {
      findByIdOrThrow: jest.fn(),
      inTransaction: jest.fn((work: (tx: Prisma.TransactionClient) => Promise<unknown>) =>
        work(mockTx as unknown as Prisma.TransactionClient)
      ),
    } as unknown as jest.Mocked<DeliveryRepository>

    mockChargeRepo = {
      findByDeliveryId: jest.fn(),
      findWithCancelOrThrow: jest.fn(),
      findCancellationChargeWithBill: jest.fn(),
      waiveIfUnbilled: jest.fn().mockResolvedValue(true),
      putBackIfWaived: jest.fn().mockResolvedValue(true),
      createCancellationCharge: jest.fn(),
    } as unknown as jest.Mocked<PartnerChargeRepository>

    mockRemovalRepo = {
      wasCancelledByRemoval: jest.fn().mockResolvedValue(false),
    } as unknown as jest.Mocked<RemovalRequestRepository>

    mockEventService = {
      // Runs the in-transaction callback just like the real writeWithEvents does when the conditional write matches.
      writeWithEvents: jest.fn(
        async (
          _id,
          _where,
          _data,
          _records,
          alsoInTx?: (tx: Prisma.TransactionClient, rowIds: string[]) => Promise<void>
        ) => {
          if (alsoInTx) await alsoInTx(mockTx as unknown as Prisma.TransactionClient, ['evt-1'])
          return true
        }
      ),
      saveStatuslessRecordInTransaction: jest.fn().mockResolvedValue(undefined),
    } as unknown as jest.Mocked<DeliveryEventService>

    mockBillingService = {
      getChargeLine: jest.fn().mockResolvedValue(makeLine()),
    } as unknown as jest.Mocked<PartnerBillingService>

    mockQuoteRepo = {
      findByIdOrThrow: jest.fn().mockResolvedValue({
        id: 'quote-1',
        weatherFee: 0,
        source: EnumQuoteSource.PARTNER,
      }),
    } as unknown as jest.Mocked<DeliveryQuoteRepository>

    // Spec 0112: ChargeCorrectionService checks COURIER_PAID_FOR_CANCELLATION to know whether the rider was paid with
    // the harsh weather supplement. Default is no pay record yet.
    mockDeliveryEventRepo = {
      findLatestOfTypes: jest.fn().mockResolvedValue(null),
    } as unknown as jest.Mocked<DeliveryEventRepository>

    service = new ChargeCorrectionService(
      mockDeliveryRepo,
      mockChargeRepo,
      mockRemovalRepo,
      mockEventService,
      mockBillingService,
      mockQuoteRepo,
      mockDeliveryEventRepo
    )
  })

  afterEach(() => {
    jest.useRealTimers()
    jest.restoreAllMocks()
  })

  describe('AC-2 & AC-5: GET preview and POST agree for every line of the AC-2 table and edge cases', () => {
    const OPEN_BILL = {
      id: 'bill-42',
      reference: 'INV-42',
      createdAt: daysBefore(2),
      month: '2026-12',
      partnerId: 'partner-1',
    }

    interface TableCase {
      name: string
      delivery: Partial<DeliveryEntity>
      charge: (PartnerCharge & { bill?: typeof OPEN_BILL | null }) | null
      to: EnumCancelledBy
      expectedEffect: ChargeEffect
      expectedAmount: number | null
      expectedCurrency: string | null
      expectedRefusal: string | null
      expectedMessageCode?: string
    }

    const AC2_CASES: TableCase[] = [
      {
        name: 'away from RESTAURANT, counting unbilled charge -> WAIVED',
        delivery: { cancelledBy: EnumCancelledBy.RESTAURANT },
        charge: { ...makeCharge({ id: 'ch-1', amount: 420 }), bill: null },
        to: EnumCancelledBy.CUSTOMER,
        expectedEffect: 'WAIVED',
        expectedAmount: 420,
        expectedCurrency: 'EUR',
        expectedRefusal: null,
        expectedMessageCode: 'CANCELLATION_CORRECTED_CHARGE_WAIVED',
      },
      {
        name: 'away from RESTAURANT, charge on open bill -> WAIVED refused CHARGE_ON_BILL',
        delivery: { cancelledBy: EnumCancelledBy.RESTAURANT },
        charge: { ...makeCharge({ id: 'ch-bill', amount: 420, billId: 'bill-42' }), bill: OPEN_BILL },
        to: EnumCancelledBy.COOP,
        expectedEffect: 'WAIVED',
        expectedAmount: 420,
        expectedCurrency: 'EUR',
        expectedRefusal: 'CHARGE_ON_BILL',
      },
      {
        name: 'away from RESTAURANT, no charge -> NONE',
        delivery: { cancelledBy: EnumCancelledBy.RESTAURANT },
        charge: null,
        to: EnumCancelledBy.CUSTOMER,
        expectedEffect: 'NONE',
        expectedAmount: null,
        expectedCurrency: null,
        expectedRefusal: null,
        expectedMessageCode: 'CANCELLATION_CORRECTED',
      },
      {
        name: 'away from RESTAURANT, already waived -> NONE',
        delivery: { cancelledBy: EnumCancelledBy.RESTAURANT },
        charge: {
          ...makeCharge({ waivedAt: daysBefore(1), waivedCause: EnumChargeWaivedCause.ADMIN }),
          bill: null,
        },
        to: EnumCancelledBy.COOP,
        expectedEffect: 'NONE',
        expectedAmount: null,
        expectedCurrency: null,
        expectedRefusal: null,
        expectedMessageCode: 'CANCELLATION_CORRECTED',
      },
      {
        name: 'to RESTAURANT, no charge -> ADDED (delivery.totalCost)',
        delivery: { cancelledBy: EnumCancelledBy.COOP, totalCost: 560, currencyCode: 'EUR' },
        charge: null,
        to: EnumCancelledBy.RESTAURANT,
        expectedEffect: 'ADDED',
        expectedAmount: 560,
        expectedCurrency: 'EUR',
        expectedRefusal: null,
        expectedMessageCode: 'CANCELLATION_CORRECTED_CHARGE_ADDED',
      },
      {
        name: 'to RESTAURANT, no charge, null totalCost -> ADDED with amount 0',
        delivery: { cancelledBy: EnumCancelledBy.CUSTOMER, totalCost: null, currencyCode: 'EUR' },
        charge: null,
        to: EnumCancelledBy.RESTAURANT,
        expectedEffect: 'ADDED',
        expectedAmount: 0,
        expectedCurrency: 'EUR',
        expectedRefusal: null,
        expectedMessageCode: 'CANCELLATION_CORRECTED_CHARGE_ADDED',
      },
      {
        name: 'to RESTAURANT, waived by CORRECTION -> PUT_BACK',
        delivery: { cancelledBy: EnumCancelledBy.CUSTOMER },
        charge: {
          ...makeCharge({
            id: 'ch-putback',
            amount: 390,
            waivedAt: daysBefore(2),
            waivedCause: EnumChargeWaivedCause.CORRECTION,
          }),
          bill: null,
        },
        to: EnumCancelledBy.RESTAURANT,
        expectedEffect: 'PUT_BACK',
        expectedAmount: 390,
        expectedCurrency: 'EUR',
        expectedRefusal: null,
        expectedMessageCode: 'CANCELLATION_CORRECTED_CHARGE_PUT_BACK',
      },
      {
        name: 'to RESTAURANT, waived by ADMIN -> NONE (stays waived)',
        delivery: { cancelledBy: EnumCancelledBy.CUSTOMER },
        charge: {
          ...makeCharge({ waivedAt: daysBefore(2), waivedCause: EnumChargeWaivedCause.ADMIN }),
          bill: null,
        },
        to: EnumCancelledBy.RESTAURANT,
        expectedEffect: 'NONE',
        expectedAmount: null,
        expectedCurrency: null,
        expectedRefusal: null,
        expectedMessageCode: 'CANCELLATION_CORRECTED',
      },
      {
        name: 'between CUSTOMER and COOP -> NONE',
        delivery: { cancelledBy: EnumCancelledBy.CUSTOMER },
        charge: null,
        to: EnumCancelledBy.COOP,
        expectedEffect: 'NONE',
        expectedAmount: null,
        expectedCurrency: null,
        expectedRefusal: null,
        expectedMessageCode: 'CANCELLATION_CORRECTED',
      },
      {
        name: 'to RESTAURANT, cancelled before a rider accepted -> NONE',
        delivery: {
          cancelledBy: EnumCancelledBy.CUSTOMER,
          cancelledFromStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
        },
        charge: null,
        to: EnumCancelledBy.RESTAURANT,
        expectedEffect: 'NONE',
        expectedAmount: null,
        expectedCurrency: null,
        expectedRefusal: null,
        expectedMessageCode: 'CANCELLATION_CORRECTED',
      },
      {
        name: 'to RESTAURANT, order with no restaurant (partnerId null) -> NONE',
        delivery: { cancelledBy: EnumCancelledBy.COOP, partnerId: null },
        charge: null,
        to: EnumCancelledBy.RESTAURANT,
        expectedEffect: 'NONE',
        expectedAmount: null,
        expectedCurrency: null,
        expectedRefusal: null,
        expectedMessageCode: 'CANCELLATION_CORRECTED',
      },
      {
        name: 'to RESTAURANT, old order with no cancelledAt and null cancelledBy -> NONE',
        delivery: { status: EnumDeliveryStatus.CANCELED, cancelledBy: null, cancelledAt: null },
        charge: null,
        to: EnumCancelledBy.RESTAURANT,
        expectedEffect: 'NONE',
        expectedAmount: null,
        expectedCurrency: null,
        expectedRefusal: null,
        expectedMessageCode: 'CANCELLATION_CORRECTED',
      },
    ]

    it.each(AC2_CASES)('$name', async (tc) => {
      const delivery = makeDelivery(tc.delivery)
      mockDeliveryRepo.findByIdOrThrow.mockResolvedValue(delivery)
      mockChargeRepo.findCancellationChargeWithBill.mockResolvedValue(tc.charge as any)
      mockChargeRepo.findByDeliveryId.mockResolvedValue(tc.charge)

      // 1. GET preview
      const preview = await service.previewCorrection(delivery.id)
      expect(preview.blocked).toBeNull()
      expect(preview.cancelledBy).toBe(delivery.cancelledBy)
      const choice = preview.choices.find((c) => c.cancelledBy === tc.to)
      expect(choice).toEqual({
        cancelledBy: tc.to,
        chargeEffect: tc.expectedEffect,
        amount: tc.expectedAmount,
        currencyCode: tc.expectedCurrency,
        refusal: tc.expectedRefusal,
      })
      if (tc.charge?.bill) {
        expect(preview.bill).toEqual(tc.charge.bill)
      } else {
        expect(preview.bill).toBeNull()
      }

      // 2. POST using the exact previewed choice
      const postPromise = service.correct(
        delivery.id,
        { from: delivery.cancelledBy, to: tc.to, chargeEffect: choice!.chargeEffect, reason: 'Dispatch verified call' },
        ADMIN
      )

      if (tc.expectedRefusal) {
        await expectConflictCode(postPromise, tc.expectedRefusal)
        expect(mockEventService.writeWithEvents).not.toHaveBeenCalled()
      } else {
        const result = await postPromise
        expect(result).toEqual({ cancelledBy: tc.to, chargeEffect: tc.expectedEffect })

        // Exactly one writeWithEvents call with one CANCELLATION_CORRECTED event, touching only cancelledBy.
        expect(mockEventService.writeWithEvents).toHaveBeenCalledTimes(1)
        const [, where, data, records] = mockEventService.writeWithEvents.mock.calls[0]!
        expect(where).toEqual({ cancelledBy: delivery.cancelledBy })
        expect(data).toEqual({ cancelledBy: tc.to }) // Never touches status or any other column
        expect(records).toHaveLength(1)
        const savedEvent = records[0]!.event
        expect(savedEvent.type).toBe(EnumDeliveryEventType.CANCELLATION_CORRECTED)
        expect(savedEvent.actor).toBe(EnumEventActor.ADMIN)
        expect(savedEvent.source).toBe(EnumDeliveryEventSource.OPENCOURIER)
        expect(savedEvent.messageCode).toBe(tc.expectedMessageCode)
        expect(records[0]!.outcome).toEqual({ transitionSuccessful: true }) // null oldStatus and newStatus

        const expectedFrom = delivery.cancelledBy ?? 'UNKNOWN'
        if (tc.expectedEffect === 'NONE') {
          expect(savedEvent.messageParams).toEqual({
            from: expectedFrom,
            to: tc.to,
            note: 'Dispatch verified call',
          })
        } else {
          expect(savedEvent.messageParams).toEqual({
            from: expectedFrom,
            to: tc.to,
            amount: tc.expectedAmount,
            currency: tc.expectedCurrency,
            chargeId: tc.charge ? tc.charge.id : expect.any(String),
            note: 'Dispatch verified call',
          })
        }
      }
    })
  })

  describe('AC-1: old orders, FAILED status after cancel, and from === to', () => {
    it('preview returns all 3 choices when cancelledBy is null (old order with no recorded value)', async () => {
      mockDeliveryRepo.findByIdOrThrow.mockResolvedValue(
        makeDelivery({ status: EnumDeliveryStatus.CANCELED, cancelledBy: null, cancelledAt: null })
      )
      mockChargeRepo.findCancellationChargeWithBill.mockResolvedValue(null)

      const preview = await service.previewCorrection('del-1')
      expect(preview.cancelledBy).toBeNull()
      expect(preview.choices.map((c) => c.cancelledBy).sort()).toEqual(['COOP', 'CUSTOMER', 'RESTAURANT'])
    })

    it('allows correcting an order whose status became FAILED after being cancelled (cancelledAt set)', async () => {
      mockDeliveryRepo.findByIdOrThrow.mockResolvedValue(
        makeDelivery({
          status: EnumDeliveryStatus.FAILED,
          cancelledBy: EnumCancelledBy.COOP,
          cancelledAt: daysBefore(2),
        })
      )
      mockChargeRepo.findByDeliveryId.mockResolvedValue(null)

      const res = await service.correct(
        'del-1',
        { from: EnumCancelledBy.COOP, to: EnumCancelledBy.CUSTOMER, chargeEffect: 'NONE', reason: 'Customer refused' },
        ADMIN
      )
      expect(res).toEqual({ cancelledBy: EnumCancelledBy.CUSTOMER, chargeEffect: 'NONE' })
    })

    it('throws 400 BadRequestException when from and to are equal', async () => {
      await expect(
        service.correct(
          'del-1',
          { from: EnumCancelledBy.RESTAURANT, to: EnumCancelledBy.RESTAURANT, chargeEffect: 'NONE', reason: 'Oops' },
          ADMIN
        )
      ).rejects.toBeInstanceOf(BadRequestException)
      expect(mockDeliveryRepo.findByIdOrThrow).not.toHaveBeenCalled()
    })
  })

  describe('AC-3: 30-day boundaries through ChargeCorrectionService with fake clock', () => {
    it('ADDED: exactly 30 days from cancelledAt succeeds; 1 second past throws CORRECTION_TOO_LATE with no event', async () => {
      const exact = makeDelivery({ cancelledBy: EnumCancelledBy.COOP, cancelledAt: msBefore(THIRTY_DAYS_MS) })
      mockDeliveryRepo.findByIdOrThrow.mockResolvedValueOnce(exact)
      mockChargeRepo.findByDeliveryId.mockResolvedValue(null)

      await expect(
        service.correct(
          'del-1',
          { from: EnumCancelledBy.COOP, to: EnumCancelledBy.RESTAURANT, chargeEffect: 'ADDED', reason: 'On day 30' },
          ADMIN
        )
      ).resolves.toEqual({ cancelledBy: EnumCancelledBy.RESTAURANT, chargeEffect: 'ADDED' })
      expect(mockChargeRepo.createCancellationCharge).toHaveBeenCalledTimes(1)

      mockEventService.writeWithEvents.mockClear()
      const past = makeDelivery({ cancelledBy: EnumCancelledBy.COOP, cancelledAt: msBefore(THIRTY_DAYS_MS + 1000) })
      mockDeliveryRepo.findByIdOrThrow.mockResolvedValueOnce(past)

      await expectConflictCode(
        service.correct(
          'del-1',
          { from: EnumCancelledBy.COOP, to: EnumCancelledBy.RESTAURANT, chargeEffect: 'ADDED', reason: '1s late' },
          ADMIN
        ),
        'CORRECTION_TOO_LATE'
      )
      expect(mockEventService.writeWithEvents).not.toHaveBeenCalled()
    })

    it('PUT_BACK: corrected away on day 29 and back on day 31 succeeds; 30d + 1s after waivedAt fails', async () => {
      const delivery = makeDelivery({ cancelledBy: EnumCancelledBy.CUSTOMER, cancelledAt: daysBefore(31) })
      const chargeDay2 = makeCharge({
        id: 'ch-1',
        waivedAt: daysBefore(2),
        waivedCause: EnumChargeWaivedCause.CORRECTION,
      })
      mockDeliveryRepo.findByIdOrThrow.mockResolvedValue(delivery)
      mockChargeRepo.findByDeliveryId.mockResolvedValue(chargeDay2)

      await expect(
        service.correct(
          'del-1',
          {
            from: EnumCancelledBy.CUSTOMER,
            to: EnumCancelledBy.RESTAURANT,
            chargeEffect: 'PUT_BACK',
            reason: 'Undoing wrong correction',
          },
          ADMIN
        )
      ).resolves.toEqual({ cancelledBy: EnumCancelledBy.RESTAURANT, chargeEffect: 'PUT_BACK' })

      mockEventService.writeWithEvents.mockClear()
      const chargeTooOld = makeCharge({
        id: 'ch-1',
        waivedAt: msBefore(THIRTY_DAYS_MS + 1000),
        waivedCause: EnumChargeWaivedCause.CORRECTION,
      })
      mockChargeRepo.findByDeliveryId.mockResolvedValue(chargeTooOld)

      await expectConflictCode(
        service.correct(
          'del-1',
          {
            from: EnumCancelledBy.CUSTOMER,
            to: EnumCancelledBy.RESTAURANT,
            chargeEffect: 'PUT_BACK',
            reason: 'Too late',
          },
          ADMIN
        ),
        'CORRECTION_TOO_LATE'
      )
      expect(mockEventService.writeWithEvents).not.toHaveBeenCalled()
    })
  })

  describe('AC-4: approved removal after pickup', () => {
    it('preview returns blocked CORRECTION_OF_REMOVAL with empty choices and null bill; POST throws 409', async () => {
      mockDeliveryRepo.findByIdOrThrow.mockResolvedValue(makeDelivery({ cancelledBy: EnumCancelledBy.COOP }))
      mockRemovalRepo.wasCancelledByRemoval.mockResolvedValue(true)

      const preview = await service.previewCorrection('del-1')
      expect(preview).toEqual({
        cancelledBy: EnumCancelledBy.COOP,
        blocked: 'CORRECTION_OF_REMOVAL',
        choices: [],
        bill: null,
      })

      await expectConflictCode(
        service.correct(
          'del-1',
          { from: EnumCancelledBy.COOP, to: EnumCancelledBy.RESTAURANT, chargeEffect: 'ADDED', reason: 'Try' },
          ADMIN
        ),
        'CORRECTION_OF_REMOVAL'
      )
      expect(mockEventService.writeWithEvents).not.toHaveBeenCalled()
    })
  })

  describe('Order in which 409 correction codes are checked (spec API surface)', () => {
    // Spec order: CORRECTION_NOT_CANCELLED -> CORRECTION_OF_REMOVAL -> CORRECTION_CHANGED -> CHARGE_ON_BILL -> CORRECTION_TOO_LATE

    it('CORRECTION_NOT_CANCELLED wins over CORRECTION_OF_REMOVAL, CORRECTION_CHANGED, CHARGE_ON_BILL, CORRECTION_TOO_LATE', async () => {
      mockDeliveryRepo.findByIdOrThrow.mockResolvedValue(
        makeDelivery({ status: EnumDeliveryStatus.PICKED_UP, cancelledAt: null, cancelledBy: null })
      )
      mockRemovalRepo.wasCancelledByRemoval.mockResolvedValue(true)

      await expectConflictCode(service.previewCorrection('del-1'), 'CORRECTION_NOT_CANCELLED')
      await expectConflictCode(
        service.correct(
          'del-1',
          { from: EnumCancelledBy.RESTAURANT, to: EnumCancelledBy.COOP, chargeEffect: 'WAIVED', reason: 'r' },
          ADMIN
        ),
        'CORRECTION_NOT_CANCELLED'
      )
    })

    it('CORRECTION_OF_REMOVAL wins over CORRECTION_CHANGED, CHARGE_ON_BILL and CORRECTION_TOO_LATE', async () => {
      mockDeliveryRepo.findByIdOrThrow.mockResolvedValue(
        makeDelivery({ cancelledBy: EnumCancelledBy.RESTAURANT, cancelledAt: daysBefore(40) })
      )
      mockRemovalRepo.wasCancelledByRemoval.mockResolvedValue(true)
      mockChargeRepo.findByDeliveryId.mockResolvedValue(makeCharge({ billId: 'bill-1' }))

      await expectConflictCode(
        service.correct(
          'del-1',
          // Stale `from` and stale `chargeEffect` too — CORRECTION_OF_REMOVAL still comes first.
          { from: EnumCancelledBy.CUSTOMER, to: EnumCancelledBy.COOP, chargeEffect: 'NONE', reason: 'r' },
          ADMIN
        ),
        'CORRECTION_OF_REMOVAL'
      )
    })

    it('CORRECTION_CHANGED (stale from or stale chargeEffect) wins over CHARGE_ON_BILL and CORRECTION_TOO_LATE', async () => {
      // Stale `from` + charge on bill -> CORRECTION_CHANGED
      mockDeliveryRepo.findByIdOrThrow.mockResolvedValue(makeDelivery({ cancelledBy: EnumCancelledBy.RESTAURANT }))
      mockChargeRepo.findByDeliveryId.mockResolvedValue(makeCharge({ billId: 'bill-1' }))

      await expectConflictCode(
        service.correct(
          'del-1',
          { from: EnumCancelledBy.COOP, to: EnumCancelledBy.CUSTOMER, chargeEffect: 'WAIVED', reason: 'r' },
          ADMIN
        ),
        'CORRECTION_CHANGED'
      )

      // Matching `from`, stale `chargeEffect` + charge on bill -> CORRECTION_CHANGED
      await expectConflictCode(
        service.correct(
          'del-1',
          { from: EnumCancelledBy.RESTAURANT, to: EnumCancelledBy.CUSTOMER, chargeEffect: 'NONE', reason: 'r' },
          ADMIN
        ),
        'CORRECTION_CHANGED'
      )

      // Matching `from`, stale `chargeEffect` + past 30 days -> CORRECTION_CHANGED
      mockDeliveryRepo.findByIdOrThrow.mockResolvedValue(
        makeDelivery({ cancelledBy: EnumCancelledBy.COOP, cancelledAt: daysBefore(45) })
      )
      mockChargeRepo.findByDeliveryId.mockResolvedValue(null)
      await expectConflictCode(
        service.correct(
          'del-1',
          { from: EnumCancelledBy.COOP, to: EnumCancelledBy.RESTAURANT, chargeEffect: 'NONE', reason: 'r' },
          ADMIN
        ),
        'CORRECTION_CHANGED'
      )
    })

    it('CHARGE_ON_BILL fires when from and chargeEffect match and charge is billed (or invoicedAt set)', async () => {
      mockDeliveryRepo.findByIdOrThrow.mockResolvedValue(makeDelivery({ cancelledBy: EnumCancelledBy.RESTAURANT }))
      mockChargeRepo.findByDeliveryId.mockResolvedValue(makeCharge({ invoicedAt: daysBefore(1) }))

      await expectConflictCode(
        service.correct(
          'del-1',
          { from: EnumCancelledBy.RESTAURANT, to: EnumCancelledBy.CUSTOMER, chargeEffect: 'WAIVED', reason: 'r' },
          ADMIN
        ),
        'CHARGE_ON_BILL'
      )
    })
  })

  describe('AC-6 & AC-9: waive', () => {
    it.each([
      EnumPartnerChargeReason.CANCELLATION,
      EnumPartnerChargeReason.WAITING,
      EnumPartnerChargeReason.REMOVAL,
      EnumPartnerChargeReason.SPLIT_LEG,
    ])(
      'waives a %s charge, saves exactly one PARTNER_CHARGE_WAIVED event, and returns the charge line',
      async (reason) => {
        const charge = makeCharge({ id: `ch-${reason}`, reason, amount: 315, currencyCode: 'EUR' })
        mockChargeRepo.findWithCancelOrThrow.mockResolvedValue({ ...charge, delivery: { cancelledBy: null } })
        const expectedLine = makeLine({ id: charge.id, reason, amount: 315 })
        mockBillingService.getChargeLine.mockResolvedValue(expectedLine)

        const result = await service.waive(charge.id, 'Co-op absorbed the cost', ADMIN)

        expect(result).toEqual(expectedLine)
        expect(mockChargeRepo.waiveIfUnbilled).toHaveBeenCalledWith(
          charge.id,
          {
            cause: EnumChargeWaivedCause.ADMIN,
            waivedByUserId: 'admin-1',
            waivedByLabel: 'Eleni Papadopoulou (eleni@coop.gr)',
            reason: 'Co-op absorbed the cost',
          },
          mockTx
        )
        expect(mockEventService.saveStatuslessRecordInTransaction).toHaveBeenCalledTimes(1)
        const savedEvent = mockEventService.saveStatuslessRecordInTransaction.mock.calls[0]![0]
        expect(savedEvent).toMatchObject({
          deliveryId: 'del-1',
          type: EnumDeliveryEventType.PARTNER_CHARGE_WAIVED,
          actor: EnumEventActor.ADMIN,
          source: EnumDeliveryEventSource.OPENCOURIER,
          messageCode: 'PARTNER_CHARGE_WAIVED',
          messageParams: {
            chargeReason: reason,
            amount: 315,
            currency: 'EUR',
            chargeId: charge.id,
            note: 'Co-op absorbed the cost',
          },
        })
      }
    )

    it.each([
      ['billId set', { billId: 'bill-1', invoicedAt: null, waivedAt: null }, 'CHARGE_ON_BILL'],
      ['invoicedAt set', { billId: null, invoicedAt: daysBefore(1), waivedAt: null }, 'CHARGE_ON_BILL'],
      ['already waived', { billId: null, invoicedAt: null, waivedAt: daysBefore(1) }, 'CHARGE_ALREADY_WAIVED'],
    ])('refuses with %s when conditional update matches 0 rows, saving no event', async (_label, state, code) => {
      const charge = { ...makeCharge(state), delivery: { cancelledBy: EnumCancelledBy.RESTAURANT } }
      mockChargeRepo.findWithCancelOrThrow.mockResolvedValue(charge)
      mockChargeRepo.waiveIfUnbilled.mockResolvedValue(false)

      await expectConflictCode(service.waive('charge-1', 'Secret reason text', ADMIN), code)
      expect(mockEventService.saveStatuslessRecordInTransaction).not.toHaveBeenCalled()
    })
  })

  describe('AC-7 & AC-9: putBack', () => {
    it('puts back a waived CANCELLATION charge when cancelledBy is RESTAURANT within 30 days (exact boundary allowed)', async () => {
      const waivedAt = msBefore(THIRTY_DAYS_MS)
      const charge = makeCharge({
        id: 'ch-1',
        reason: EnumPartnerChargeReason.CANCELLATION,
        amount: 420,
        waivedAt,
        waivedCause: EnumChargeWaivedCause.ADMIN,
      })
      mockChargeRepo.findWithCancelOrThrow.mockResolvedValue({
        ...charge,
        delivery: { cancelledBy: EnumCancelledBy.RESTAURANT },
      })

      await service.putBack('ch-1', 'Waived by mistake', ADMIN)

      // Delivery row locked first because it is a CANCELLATION charge.
      expect(mockTx.delivery.updateMany).toHaveBeenCalledWith({
        where: { id: 'del-1', cancelledBy: EnumCancelledBy.RESTAURANT },
        data: { cancelledBy: EnumCancelledBy.RESTAURANT },
      })
      expect(mockChargeRepo.putBackIfWaived).toHaveBeenCalledWith('ch-1', waivedAt, mockTx)
      expect(mockEventService.saveStatuslessRecordInTransaction).toHaveBeenCalledTimes(1)
      const savedEvent = mockEventService.saveStatuslessRecordInTransaction.mock.calls[0]![0]
      expect(savedEvent).toMatchObject({
        deliveryId: 'del-1',
        type: EnumDeliveryEventType.PARTNER_CHARGE_PUT_BACK,
        actor: EnumEventActor.ADMIN,
        source: EnumDeliveryEventSource.OPENCOURIER,
        messageCode: 'PARTNER_CHARGE_PUT_BACK',
        messageParams: {
          chargeReason: EnumPartnerChargeReason.CANCELLATION,
          amount: 420,
          currency: 'EUR',
          chargeId: 'ch-1',
          note: 'Waived by mistake',
        },
      })
    })

    it('puts back a waived WAITING charge without requiring cancelledBy === RESTAURANT', async () => {
      const waivedAt = daysBefore(3)
      const charge = makeCharge({
        id: 'ch-wait',
        reason: EnumPartnerChargeReason.WAITING,
        amount: 150,
        waivedAt,
        waivedCause: EnumChargeWaivedCause.ADMIN,
      })
      mockChargeRepo.findWithCancelOrThrow.mockResolvedValue({
        ...charge,
        delivery: { cancelledBy: EnumCancelledBy.CUSTOMER },
      })

      await service.putBack('ch-wait', 'Wait was confirmed', ADMIN)

      expect(mockTx.delivery.updateMany).not.toHaveBeenCalled()
      expect(mockChargeRepo.putBackIfWaived).toHaveBeenCalledWith('ch-wait', waivedAt, mockTx)
      expect(mockEventService.saveStatuslessRecordInTransaction).toHaveBeenCalledTimes(1)
    })

    it('refuses putBack 1 second past 30 days with CHARGE_PUT_BACK_TOO_LATE and saves no event', async () => {
      const charge = makeCharge({
        reason: EnumPartnerChargeReason.WAITING,
        waivedAt: msBefore(THIRTY_DAYS_MS + 1000),
      })
      mockChargeRepo.findWithCancelOrThrow.mockResolvedValue({ ...charge, delivery: { cancelledBy: null } })

      await expectConflictCode(service.putBack('charge-1', 'Too late', ADMIN), 'CHARGE_PUT_BACK_TOO_LATE')
      expect(mockDeliveryRepo.inTransaction).not.toHaveBeenCalled()
      expect(mockEventService.saveStatuslessRecordInTransaction).not.toHaveBeenCalled()
    })

    it('refuses putBack on a charge that is not waived (CHARGE_NOT_WAIVED)', async () => {
      mockChargeRepo.findWithCancelOrThrow.mockResolvedValue({
        ...makeCharge({ waivedAt: null }),
        delivery: { cancelledBy: EnumCancelledBy.RESTAURANT },
      })

      await expectConflictCode(service.putBack('charge-1', 'Oops', ADMIN), 'CHARGE_NOT_WAIVED')
      expect(mockEventService.saveStatuslessRecordInTransaction).not.toHaveBeenCalled()
    })

    it('refuses putBack on a CANCELLATION charge when cancelledBy is not RESTAURANT (CHARGE_FOLLOWS_CANCELLATION)', async () => {
      mockChargeRepo.findWithCancelOrThrow.mockResolvedValue({
        ...makeCharge({ reason: EnumPartnerChargeReason.CANCELLATION, waivedAt: daysBefore(1) }),
        delivery: { cancelledBy: EnumCancelledBy.CUSTOMER },
      })

      await expectConflictCode(service.putBack('charge-1', 'Oops', ADMIN), 'CHARGE_FOLLOWS_CANCELLATION')
      expect(mockEventService.saveStatuslessRecordInTransaction).not.toHaveBeenCalled()
    })
  })

  describe('Security model: log lines carry ids only, never the written reason', () => {
    const SECRET_REASON = 'Owner Nikos yelled on the phone about the delayed order'

    it('never logs the reason on correct, waive, or putBack', async () => {
      mockDeliveryRepo.findByIdOrThrow.mockResolvedValue(makeDelivery({ cancelledBy: EnumCancelledBy.COOP }))
      mockChargeRepo.findByDeliveryId.mockResolvedValue(null)
      await service.correct(
        'del-1',
        { from: EnumCancelledBy.COOP, to: EnumCancelledBy.CUSTOMER, chargeEffect: 'NONE', reason: SECRET_REASON },
        ADMIN
      )

      mockChargeRepo.findWithCancelOrThrow.mockResolvedValue({
        ...makeCharge({ reason: EnumPartnerChargeReason.WAITING }),
        delivery: { cancelledBy: null },
      })
      await service.waive('charge-1', SECRET_REASON, ADMIN)

      mockChargeRepo.findWithCancelOrThrow.mockResolvedValue({
        ...makeCharge({ reason: EnumPartnerChargeReason.WAITING, waivedAt: daysBefore(1) }),
        delivery: { cancelledBy: null },
      })
      await service.putBack('charge-1', SECRET_REASON, ADMIN)

      expect(loggedLines).toHaveLength(3)
      expect(loggedLines.join('\n')).not.toContain(SECRET_REASON)
    })
  })

  describe('AC-9: generic submit-event refuses the three new event types with 400', () => {
    it.each([
      EnumDeliveryEventType.CANCELLATION_CORRECTED,
      EnumDeliveryEventType.PARTNER_CHARGE_WAIVED,
      EnumDeliveryEventType.PARTNER_CHARGE_PUT_BACK,
    ])('DeliveryDomainService.submitDeliveryEvent refuses %s with 400 BadRequestException', async (type) => {
      const deliveryRepository = { findByIdOrThrow: jest.fn().mockResolvedValue(makeDelivery()) }
      const eventService = { processDeliveryEvent: jest.fn() }
      const domain = new DeliveryDomainService(
        deliveryRepository as any,
        {} as any,
        {} as any,
        eventService as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any
      )

      await expect(domain.submitDeliveryEvent({ deliveryId: 'del-1', eventType: type } as any)).rejects.toBeInstanceOf(
        BadRequestException
      )
      expect(eventService.processDeliveryEvent).not.toHaveBeenCalled()
    })
  })

  describe('AC-9 & Localization: English and Greek sentences render for all codes', () => {
    const ERROR_CODES = [
      'CORRECTION_NOT_CANCELLED',
      'CORRECTION_OF_REMOVAL',
      'CORRECTION_CHANGED',
      'CORRECTION_TOO_LATE',
      'CHARGE_ON_BILL',
      'CHARGE_ALREADY_WAIVED',
      'CHARGE_NOT_WAIVED',
      'CHARGE_PUT_BACK_TOO_LATE',
      'CHARGE_FOLLOWS_CANCELLATION',
      'CHARGES_WAIVED',
    ]

    it.each(ERROR_CODES)('error code %s has distinct non-empty English and Greek text', (code) => {
      const en = translate('en', `server.error.${code}`)
      const el = translate('el', `server.error.${code}`)
      expect(en).not.toBe(`server.error.${code}`)
      expect(el).not.toBe(`server.error.${code}`)
      expect(en.length).toBeGreaterThan(5)
      expect(el.length).toBeGreaterThan(5)
    })
  })

  describe('Spec 0112: harsh weather supplement in cancellation corrections', () => {
    it.each([
      ['paid event has no weatherCents field', { amount: 500, currency: 'EUR', policy: 'FULL_COMPENSATION' }],
      [
        'paid event has weatherCents: 0',
        { amount: 500, currency: 'EUR', policy: 'FULL_COMPENSATION', weatherCents: 0 },
      ],
      ['paid event has null messageParams', null],
    ])(
      'ADDED when rider was paid without the supplement (%s): preview, saved charge and event all agree on 550 (650 - 100)',
      async (_label, messageParams) => {
        const delivery = makeDelivery({
          id: 'del-ws-add-without',
          deliveryQuoteId: 'quote-ws-1',
          cancelledBy: EnumCancelledBy.CUSTOMER,
          cancelledFromStatus: EnumDeliveryStatus.PICKED_UP,
          totalCost: 650,
          currencyCode: 'EUR',
        })
        mockDeliveryRepo.findByIdOrThrow.mockResolvedValue(delivery)
        mockChargeRepo.findCancellationChargeWithBill.mockResolvedValue(null)
        mockChargeRepo.findByDeliveryId.mockResolvedValue(null)
        mockQuoteRepo.findByIdOrThrow.mockResolvedValue({
          id: 'quote-ws-1',
          weatherFee: 100,
          source: EnumQuoteSource.PARTNER,
        } as any)
        mockDeliveryEventRepo.findLatestOfTypes.mockResolvedValue({
          id: 'evt-paid-without',
          type: EnumDeliveryEventType.COURIER_PAID_FOR_CANCELLATION,
          messageParams,
        } as any)

        // 1. Preview shows the supplement-free amount (550).
        const preview = await service.previewCorrection(delivery.id)
        const restaurantChoice = preview.choices.find((c) => c.cancelledBy === EnumCancelledBy.RESTAURANT)
        expect(restaurantChoice).toEqual({
          cancelledBy: EnumCancelledBy.RESTAURANT,
          chargeEffect: 'ADDED',
          amount: 550,
          currencyCode: 'EUR',
          refusal: null,
        })
        expect(mockQuoteRepo.findByIdOrThrow).toHaveBeenCalledWith('quote-ws-1')
        expect(mockDeliveryEventRepo.findLatestOfTypes).toHaveBeenCalledWith('del-ws-add-without', [
          EnumDeliveryEventType.COURIER_PAID_FOR_CANCELLATION,
        ])

        // 2. Confirming writes the PartnerCharge with 550 and emits an event naming 550.
        const result = await service.correct(
          delivery.id,
          {
            from: EnumCancelledBy.CUSTOMER,
            to: EnumCancelledBy.RESTAURANT,
            chargeEffect: 'ADDED',
            reason: 'Kitchen actually cancelled',
          },
          ADMIN
        )
        expect(result).toEqual({ cancelledBy: EnumCancelledBy.RESTAURANT, chargeEffect: 'ADDED' })

        expect(mockChargeRepo.createCancellationCharge).toHaveBeenCalledWith(
          expect.objectContaining({
            partnerId: 'partner-1',
            deliveryId: 'del-ws-add-without',
            amount: 550,
            currencyCode: 'EUR',
            reason: EnumPartnerChargeReason.CANCELLATION,
          }),
          mockTx
        )

        const [, , , records] = mockEventService.writeWithEvents.mock.calls[0]!
        const savedEvent = records[0]!.event
        expect(savedEvent.type).toBe(EnumDeliveryEventType.CANCELLATION_CORRECTED)
        expect(savedEvent.messageCode).toBe('CANCELLATION_CORRECTED_CHARGE_ADDED')
        expect(savedEvent.messageParams).toMatchObject({
          from: 'CUSTOMER',
          to: 'RESTAURANT',
          amount: 550,
          currency: 'EUR',
          note: 'Kitchen actually cancelled',
        })
        expect(savedEvent.message).toContain('550 EUR (cents)')
      }
    )

    it.each([
      ['full supplement paid (weatherCents: 100)', { amount: 600, currency: 'EUR', weatherCents: 100 }],
      ['partial supplement paid (weatherCents: 50)', { amount: 300, currency: 'EUR', weatherCents: 50 }],
      ['no pay record yet (null)', undefined],
    ])('ADDED when %s: preview, saved charge and event all agree on full 650', async (_label, messageParams) => {
      const delivery = makeDelivery({
        id: 'del-ws-add-full',
        deliveryQuoteId: 'quote-ws-1',
        cancelledBy: EnumCancelledBy.CUSTOMER,
        cancelledFromStatus: EnumDeliveryStatus.PICKED_UP,
        totalCost: 650,
        currencyCode: 'EUR',
      })
      mockDeliveryRepo.findByIdOrThrow.mockResolvedValue(delivery)
      mockChargeRepo.findCancellationChargeWithBill.mockResolvedValue(null)
      mockChargeRepo.findByDeliveryId.mockResolvedValue(null)
      mockQuoteRepo.findByIdOrThrow.mockResolvedValue({
        id: 'quote-ws-1',
        weatherFee: 100,
        source: EnumQuoteSource.PARTNER,
      } as any)
      mockDeliveryEventRepo.findLatestOfTypes.mockResolvedValue(
        messageParams === undefined
          ? null
          : ({
              id: 'evt-paid-with',
              type: EnumDeliveryEventType.COURIER_PAID_FOR_CANCELLATION,
              messageParams,
            } as any)
      )

      // 1. Preview shows the full price (650).
      const preview = await service.previewCorrection(delivery.id)
      const restaurantChoice = preview.choices.find((c) => c.cancelledBy === EnumCancelledBy.RESTAURANT)
      expect(restaurantChoice).toEqual({
        cancelledBy: EnumCancelledBy.RESTAURANT,
        chargeEffect: 'ADDED',
        amount: 650,
        currencyCode: 'EUR',
        refusal: null,
      })
      expect(mockDeliveryEventRepo.findLatestOfTypes).toHaveBeenCalledWith('del-ws-add-full', [
        EnumDeliveryEventType.COURIER_PAID_FOR_CANCELLATION,
      ])

      // 2. Confirming writes the PartnerCharge with 650 and emits an event naming 650.
      const result = await service.correct(
        delivery.id,
        {
          from: EnumCancelledBy.CUSTOMER,
          to: EnumCancelledBy.RESTAURANT,
          chargeEffect: 'ADDED',
          reason: 'Restaurant cancelled after rider accepted',
        },
        ADMIN
      )
      expect(result).toEqual({ cancelledBy: EnumCancelledBy.RESTAURANT, chargeEffect: 'ADDED' })

      expect(mockChargeRepo.createCancellationCharge).toHaveBeenCalledWith(
        expect.objectContaining({
          partnerId: 'partner-1',
          deliveryId: 'del-ws-add-full',
          amount: 650,
          currencyCode: 'EUR',
          reason: EnumPartnerChargeReason.CANCELLATION,
        }),
        mockTx
      )

      const [, , , records] = mockEventService.writeWithEvents.mock.calls[0]!
      const savedEvent = records[0]!.event
      expect(savedEvent.type).toBe(EnumDeliveryEventType.CANCELLATION_CORRECTED)
      expect(savedEvent.messageCode).toBe('CANCELLATION_CORRECTED_CHARGE_ADDED')
      expect(savedEvent.messageParams).toMatchObject({
        from: 'CUSTOMER',
        to: 'RESTAURANT',
        amount: 650,
        currency: 'EUR',
        note: 'Restaurant cancelled after rider accepted',
      })
      expect(savedEvent.message).toContain('650 EUR (cents)')
    })

    it('fails closed when reading COURIER_PAID_FOR_CANCELLATION fails: neither preview nor correct guesses an amount', async () => {
      const delivery = makeDelivery({
        id: 'del-ws-event-err',
        deliveryQuoteId: 'quote-ws-1',
        cancelledBy: EnumCancelledBy.CUSTOMER,
        totalCost: 650,
      })
      mockDeliveryRepo.findByIdOrThrow.mockResolvedValue(delivery)
      mockChargeRepo.findCancellationChargeWithBill.mockResolvedValue(null)
      mockChargeRepo.findByDeliveryId.mockResolvedValue(null)
      mockQuoteRepo.findByIdOrThrow.mockResolvedValue({
        id: 'quote-ws-1',
        weatherFee: 100,
        source: EnumQuoteSource.PARTNER,
      } as any)
      mockDeliveryEventRepo.findLatestOfTypes.mockRejectedValue(new Error('Event lookup failed'))

      await expect(service.previewCorrection(delivery.id)).rejects.toThrow('Event lookup failed')
      await expect(
        service.correct(
          delivery.id,
          { from: EnumCancelledBy.CUSTOMER, to: EnumCancelledBy.RESTAURANT, chargeEffect: 'ADDED', reason: 'Retry' },
          ADMIN
        )
      ).rejects.toThrow('Event lookup failed')
      expect(mockEventService.writeWithEvents).not.toHaveBeenCalled()
      expect(mockChargeRepo.createCancellationCharge).not.toHaveBeenCalled()
    })

    it('WAIVED and PUT_BACK keep the charge own amount (650) even when the quote has a 100 supplement', async () => {
      mockQuoteRepo.findByIdOrThrow.mockResolvedValue({
        id: 'quote-ws-2',
        weatherFee: 100,
        source: EnumQuoteSource.PARTNER,
      } as any)

      // 1. RESTAURANT -> CUSTOMER waives the existing 650 charge and names 650 in preview and event.
      const deliveryWaive = makeDelivery({
        id: 'del-ws-waive',
        deliveryQuoteId: 'quote-ws-2',
        cancelledBy: EnumCancelledBy.RESTAURANT,
        totalCost: 650,
      })
      const existingCharge = makeCharge({ id: 'ch-ws-650', deliveryId: 'del-ws-waive', amount: 650 })
      mockDeliveryRepo.findByIdOrThrow.mockResolvedValue(deliveryWaive)
      mockChargeRepo.findCancellationChargeWithBill.mockResolvedValue({ ...existingCharge, bill: null } as any)
      mockChargeRepo.findByDeliveryId.mockResolvedValue(existingCharge)

      const waivePreview = await service.previewCorrection(deliveryWaive.id)
      expect(waivePreview.choices.find((c) => c.cancelledBy === EnumCancelledBy.CUSTOMER)).toEqual({
        cancelledBy: EnumCancelledBy.CUSTOMER,
        chargeEffect: 'WAIVED',
        amount: 650,
        currencyCode: 'EUR',
        refusal: null,
      })

      await service.correct(
        deliveryWaive.id,
        { from: EnumCancelledBy.RESTAURANT, to: EnumCancelledBy.CUSTOMER, chargeEffect: 'WAIVED', reason: 'Customer' },
        ADMIN
      )
      const waiveEvent = mockEventService.writeWithEvents.mock.calls[0]![3][0]!.event
      expect(waiveEvent.messageCode).toBe('CANCELLATION_CORRECTED_CHARGE_WAIVED')
      expect(waiveEvent.messageParams).toMatchObject({ amount: 650, chargeId: 'ch-ws-650' })

      // 2. CUSTOMER -> RESTAURANT puts back the same 650 charge and names 650 in preview and event.
      mockEventService.writeWithEvents.mockClear()
      const deliveryPutBack = makeDelivery({
        id: 'del-ws-waive',
        deliveryQuoteId: 'quote-ws-2',
        cancelledBy: EnumCancelledBy.CUSTOMER,
        totalCost: 650,
      })
      const waivedCharge = makeCharge({
        id: 'ch-ws-650',
        deliveryId: 'del-ws-waive',
        amount: 650,
        waivedAt: daysBefore(1),
        waivedCause: EnumChargeWaivedCause.CORRECTION,
      })
      mockDeliveryRepo.findByIdOrThrow.mockResolvedValue(deliveryPutBack)
      mockChargeRepo.findCancellationChargeWithBill.mockResolvedValue({ ...waivedCharge, bill: null } as any)
      mockChargeRepo.findByDeliveryId.mockResolvedValue(waivedCharge)

      const putBackPreview = await service.previewCorrection(deliveryPutBack.id)
      expect(putBackPreview.choices.find((c) => c.cancelledBy === EnumCancelledBy.RESTAURANT)).toEqual({
        cancelledBy: EnumCancelledBy.RESTAURANT,
        chargeEffect: 'PUT_BACK',
        amount: 650,
        currencyCode: 'EUR',
        refusal: null,
      })

      await service.correct(
        deliveryPutBack.id,
        { from: EnumCancelledBy.CUSTOMER, to: EnumCancelledBy.RESTAURANT, chargeEffect: 'PUT_BACK', reason: 'Back' },
        ADMIN
      )
      const putBackEvent = mockEventService.writeWithEvents.mock.calls[0]![3][0]!.event
      expect(putBackEvent.messageCode).toBe('CANCELLATION_CORRECTED_CHARGE_PUT_BACK')
      expect(putBackEvent.messageParams).toMatchObject({ amount: 650, chargeId: 'ch-ws-650' })
    })

    it('fails closed when the quote cannot be read: neither preview nor correct guesses a charge amount', async () => {
      const delivery = makeDelivery({
        id: 'del-ws-missing-quote',
        deliveryQuoteId: 'quote-missing',
        cancelledBy: EnumCancelledBy.CUSTOMER,
        totalCost: 650,
      })
      mockDeliveryRepo.findByIdOrThrow.mockResolvedValue(delivery)
      mockChargeRepo.findCancellationChargeWithBill.mockResolvedValue(null)
      mockChargeRepo.findByDeliveryId.mockResolvedValue(null)
      mockQuoteRepo.findByIdOrThrow.mockRejectedValue(new Error('Quote lookup failed'))

      await expect(service.previewCorrection(delivery.id)).rejects.toThrow('Quote lookup failed')
      await expect(
        service.correct(
          delivery.id,
          { from: EnumCancelledBy.CUSTOMER, to: EnumCancelledBy.RESTAURANT, chargeEffect: 'ADDED', reason: 'Retry' },
          ADMIN
        )
      ).rejects.toThrow('Quote lookup failed')
      expect(mockEventService.writeWithEvents).not.toHaveBeenCalled()
      expect(mockChargeRepo.createCancellationCharge).not.toHaveBeenCalled()
    })
  })
})

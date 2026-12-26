import { ConflictException, Logger } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import {
  EnumCancelledBy,
  EnumChargeWaivedCause,
  EnumCourierCompensationReason,
  EnumDeliveryEventType,
  EnumDeliveryStatus,
  EnumEventActor,
  EnumHarshWeather,
  EnumPartnerChargeReason,
  EnumRemovalRequestStatus,
} from '@prisma/types'
import { BullMQService } from 'src/integrations/bullMQ/bullMQ.service'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { CaseTextErasureRepository } from 'src/persistence/repositories/case-text-erasure.repository'
import { CourierCompensationRepository } from 'src/persistence/repositories/courier-compensation.repository'
import { CourierRepository } from 'src/persistence/repositories/courier.repository'
import { DeliveryEventRepository } from 'src/persistence/repositories/delivery-event.repository'
import { DeliveryQuoteRepository } from 'src/persistence/repositories/delivery-quote.repository'
import { DeliveryRepository } from 'src/persistence/repositories/delivery.repository'
import { PartnerBillingRepository } from 'src/persistence/repositories/partner-billing.repository'
import {
  PartnerChargeRepository,
  lockIfCancelledByRestaurant,
} from 'src/persistence/repositories/partner-charge.repository'
import { RemovalRequestRepository } from 'src/persistence/repositories/removal-request.repository'
import { freshDatabase, waitForLockWaiter } from 'src/persistence/test-database.spec'
import {
  NOW,
  addBill,
  addCompensation,
  addDelivery,
  addEvent,
  addQuote,
  addRemovalRequest,
  addRestaurant,
  addRider,
  addUser,
  addWeatherSupplement,
  daysAgo,
} from 'src/persistence/test-rows.spec'
import { runAsAdmin } from 'src/services/acting-admin/acting-admin'
import { CacheService } from 'src/services/cache/cache.service'
import { DeliveryCalculationService } from 'src/services/delivery-calculation/delivery-calculation.service'
import { DeliveryEventService } from 'src/services/delivery-event/delivery-event.service'
import { DeliveryMatchingService } from 'src/services/delivery-matching/delivery-matching.service'
import { PartnerBillingService } from 'src/services/partner-billing/partner-billing.service'
import { PartnerWebhookService } from 'src/services/partner-webhooks/partner-webhooks.service'
import { OfferPushService } from 'src/services/pushNotification/offer-push.service'
import { TaskBusScheduler } from 'src/services/taskBus/models/TaskBusScheduler'
import { TaskBusService } from 'src/services/taskBus/taskBus.service'
import { WebsocketDispatcher } from 'src/services/websocket/models/WebsocketDispatcher'
import { PartnerChargesWaivedException } from 'src/errors'
import { DELIVERY_ONGOING_STATUSES } from 'src/shared-types/index'
import { ChargeCorrectionService } from './charge-correction.service'

// Spec 0110 (AC-1 to AC-10, AC-12, AC-13, AC-18): real Postgres tests for end-to-end persistence,
// genuine overlapping transaction races (two open transactions where one blocks on Postgres row locks),
// full transaction rollback on charge failure, the DB CHECK constraint, and rider pay immutability.

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function expectConflictCode(promise: Promise<unknown>, expectedCode: string): Promise<void> {
  try {
    await promise
    fail(`Expected ConflictException(${expectedCode}), but resolved`)
  } catch (err) {
    expect(err).toBeInstanceOf(ConflictException)
    const body = (err as ConflictException).getResponse() as { code?: string }
    expect(body.code).toBe(expectedCode)
  }
}

describe('Spec 0110 charge correction & waiver on real Postgres', () => {
  const database = freshDatabase()

  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => {})
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {})
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  // Wires real repositories and real services to this test's isolated Postgres database.
  function buildServices() {
    const { prisma } = database
    const deliveryRepository = new DeliveryRepository(prisma)
    const deliveryQuoteRepository = new DeliveryQuoteRepository(prisma)
    const deliveryEventRepository = new DeliveryEventRepository(prisma)
    const courierRepository = new CourierRepository(prisma)
    const courierCompensationRepository = new CourierCompensationRepository(prisma)
    const partnerChargeRepository = new PartnerChargeRepository(prisma)
    const partnerBillingRepository = new PartnerBillingRepository(prisma)
    const removalRequestRepository = new RemovalRequestRepository(prisma)

    const deliveryEventService = new DeliveryEventService(
      { get: jest.fn() } as unknown as ConfigService,
      {} as unknown as WebsocketDispatcher,
      courierRepository,
      deliveryRepository,
      deliveryEventRepository,
      { scheduleTask: jest.fn() } as unknown as TaskBusScheduler,
      { registerTaskHandler: jest.fn() } as unknown as TaskBusService,
      { recordStatusChange: jest.fn().mockResolvedValue(undefined) } as unknown as PartnerWebhookService,
      {} as unknown as DeliveryMatchingService,
      {} as unknown as DeliveryCalculationService,
      { addJob: jest.fn(), addRepeatableJob: jest.fn() } as unknown as BullMQService,
      {
        instanceConfig: {
          // Record<policyKey, percent>, the shape resolveCancellationPayout reads.
          getReassignmentPayoutPolicies: jest.fn().mockResolvedValue({ FULL_COMPENSATION: 100 }),
          getCancellationPayoutPolicy: jest.fn().mockResolvedValue('FULL_COMPENSATION'),
        },
      } as unknown as ConfigDomainService,
      { getOrDefault: jest.fn().mockResolvedValue([]), save: jest.fn() } as unknown as CacheService,
      {} as unknown as OfferPushService,
      { findOn: jest.fn().mockResolvedValue(null) } as any,
      { getRoute: jest.fn() } as any,
      courierCompensationRepository,
      partnerChargeRepository,
      removalRequestRepository,
      undefined,
      undefined,
      undefined,
      undefined,
      deliveryQuoteRepository
    )

    const partnerBillingService = new PartnerBillingService(partnerBillingRepository)
    const chargeCorrectionService = new ChargeCorrectionService(
      deliveryRepository,
      partnerChargeRepository,
      removalRequestRepository,
      deliveryEventService,
      partnerBillingService,
      deliveryQuoteRepository,
      deliveryEventRepository
    )

    return {
      prisma,
      deliveryRepository,
      deliveryQuoteRepository,
      deliveryEventRepository,
      courierCompensationRepository,
      partnerChargeRepository,
      partnerBillingRepository,
      removalRequestRepository,
      deliveryEventService,
      partnerBillingService,
      chargeCorrectionService,
    }
  }

  async function addAdminUser(email = 'admin1@coop.gr', displayName = 'Eleni') {
    const user = await addUser(database.prisma, { role: ['ADMIN'], email, displayName })
    return { id: user.id, email: user.email, username: user.username, displayName: user.displayName }
  }

  describe('End-to-end flows and invariants (AC-1, AC-2, AC-4, AC-6, AC-7, AC-9, AC-10)', () => {
    it('COOP -> RESTAURANT 5 days later: creates charge, saves 1 event with adminUserId, leaves CourierCompensation byte-for-byte identical', async () => {
      const { prisma, chargeCorrectionService, deliveryEventRepository } = buildServices()
      const admin = await addAdminUser('eleni@coop.gr', 'Eleni')
      const rider = await addRider(prisma)
      const delivery = await addDelivery(prisma, {
        status: EnumDeliveryStatus.CANCELED,
        cancelledBy: EnumCancelledBy.COOP,
        cancelledFromStatus: EnumDeliveryStatus.PICKED_UP,
        cancelledAt: new Date(Date.now() - 5 * 24 * 60 * 60 * 1000),
        courierId: rider.id,
        totalCost: 480,
        currencyCode: 'EUR',
      })
      const originalEvent = await addEvent(prisma, {
        deliveryId: delivery.id,
        type: EnumDeliveryEventType.CANCELED,
        actor: EnumEventActor.ADMIN,
        oldStatus: EnumDeliveryStatus.PICKED_UP,
        newStatus: EnumDeliveryStatus.CANCELED,
        message: 'Original cancel by co-op',
      })
      const compBefore = await addCompensation(prisma, {
        deliveryId: delivery.id,
        courierId: rider.id,
        amount: 350,
        currencyCode: 'EUR',
        reason: EnumCourierCompensationReason.CANCELLATION,
        cancellationOf: delivery.id,
      })

      const result = await runAsAdmin(admin.id, () =>
        chargeCorrectionService.correct(
          delivery.id,
          {
            from: EnumCancelledBy.COOP,
            to: EnumCancelledBy.RESTAURANT,
            chargeEffect: 'ADDED',
            reason: 'Store closed early',
          },
          admin
        )
      )

      expect(result).toEqual({ cancelledBy: EnumCancelledBy.RESTAURANT, chargeEffect: 'ADDED' })

      const updatedDelivery = await prisma.delivery.findUniqueOrThrow({ where: { id: delivery.id } })
      expect(updatedDelivery.cancelledBy).toBe(EnumCancelledBy.RESTAURANT)
      expect(updatedDelivery.status).toBe(EnumDeliveryStatus.CANCELED)

      const charges = await prisma.partnerCharge.findMany({ where: { deliveryId: delivery.id } })
      expect(charges).toHaveLength(1)
      expect(charges[0]).toMatchObject({
        partnerId: delivery.partnerId,
        deliveryId: delivery.id,
        cancellationOf: delivery.id,
        amount: 480,
        currencyCode: 'EUR',
        reason: EnumPartnerChargeReason.CANCELLATION,
        waivedAt: null,
      })

      // Exactly one new event, with adminUserId and null statuses; original CANCELED event untouched.
      const events = await prisma.deliveryEvent.findMany({
        where: { deliveryId: delivery.id },
        orderBy: { createdAt: 'asc' },
      })
      expect(events).toHaveLength(2)
      expect(events[0]!.message).toBe(originalEvent.message)
      expect(events[1]).toMatchObject({
        type: EnumDeliveryEventType.CANCELLATION_CORRECTED,
        actor: EnumEventActor.ADMIN,
        adminUserId: admin.id,
        courierId: null,
        oldStatus: null,
        newStatus: null,
        messageCode: 'CANCELLATION_CORRECTED_CHARGE_ADDED',
        messageParams: {
          from: 'COOP',
          to: 'RESTAURANT',
          amount: 480,
          currency: 'EUR',
          chargeId: charges[0]!.id,
          note: 'Store closed early',
        },
      })

      // Appears in Admin History (spec 0107 / AC-9).
      const history = await deliveryEventRepository.findAdminHistory({ adminUserId: admin.id }, 10)
      expect(history.some((row) => row.id === events[1]!.id)).toBe(true)

      // Rider's compensation row is byte-for-byte identical (AC-10).
      const compAfter = await prisma.courierCompensation.findUniqueOrThrow({ where: { id: compBefore.id } })
      expect(compAfter).toEqual(compBefore)
    })

    it('corrected away and back reuses the same single PartnerCharge row in its original month; admin waiver stays waived across corrections (AC-2)', async () => {
      const { prisma, chargeCorrectionService } = buildServices()
      const admin = await addAdminUser()
      const delivery = await addDelivery(prisma, {
        status: EnumDeliveryStatus.CANCELED,
        cancelledBy: EnumCancelledBy.RESTAURANT,
        cancelledFromStatus: EnumDeliveryStatus.ACCEPTED,
        cancelledAt: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000),
        totalCost: 390,
      })
      const originalCreatedAt = new Date('2026-11-15T10:00:00.000Z')
      const charge = await prisma.partnerCharge.create({
        data: {
          partnerId: delivery.partnerId!,
          deliveryId: delivery.id,
          cancellationOf: delivery.id,
          amount: 390,
          currencyCode: 'EUR',
          reason: EnumPartnerChargeReason.CANCELLATION,
          createdAt: originalCreatedAt,
        },
      })

      // 1. Correct away: waived with cause CORRECTION
      await chargeCorrectionService.correct(
        delivery.id,
        { from: EnumCancelledBy.RESTAURANT, to: EnumCancelledBy.CUSTOMER, chargeEffect: 'WAIVED', reason: 'Away' },
        admin
      )
      const afterAway = await prisma.partnerCharge.findUniqueOrThrow({ where: { id: charge.id } })
      expect(afterAway.waivedAt).not.toBeNull()
      expect(afterAway.waivedCause).toBe(EnumChargeWaivedCause.CORRECTION)
      expect(afterAway.waivedByUserId).toBe(admin.id)
      expect(afterAway.waiveReason).toBe('Away')

      // 2. Correct back: same row counts again, original createdAt preserved, all 5 waiver columns cleared.
      await chargeCorrectionService.correct(
        delivery.id,
        { from: EnumCancelledBy.CUSTOMER, to: EnumCancelledBy.RESTAURANT, chargeEffect: 'PUT_BACK', reason: 'Back' },
        admin
      )
      const charges = await prisma.partnerCharge.findMany({ where: { deliveryId: delivery.id } })
      expect(charges).toHaveLength(1)
      expect(charges[0]!.id).toBe(charge.id)
      expect(charges[0]!.createdAt).toEqual(originalCreatedAt)
      expect(charges[0]!.waivedAt).toBeNull()
      expect(charges[0]!.waivedCause).toBeNull()
      expect(charges[0]!.waivedByUserId).toBeNull()
      expect(charges[0]!.waivedByLabel).toBeNull()
      expect(charges[0]!.waiveReason).toBeNull()

      // 3. Admin waives directly (cause ADMIN), then corrects away and back: stays waived!
      await chargeCorrectionService.waive(charge.id, 'Goodwill waiver', admin)
      await chargeCorrectionService.correct(
        delivery.id,
        { from: EnumCancelledBy.RESTAURANT, to: EnumCancelledBy.CUSTOMER, chargeEffect: 'NONE', reason: 'Customer' },
        admin
      )
      await chargeCorrectionService.correct(
        delivery.id,
        { from: EnumCancelledBy.CUSTOMER, to: EnumCancelledBy.RESTAURANT, chargeEffect: 'NONE', reason: 'Restaurant' },
        admin
      )
      const afterAdminWaive = await prisma.partnerCharge.findUniqueOrThrow({ where: { id: charge.id } })
      expect(afterAdminWaive.waivedAt).not.toBeNull()
      expect(afterAdminWaive.waivedCause).toBe(EnumChargeWaivedCause.ADMIN)
    })

    it('removal after pickup blocks correction (AC-4) while allowing REMOVAL charge waive (AC-6); removal before pickup allows correction', async () => {
      const { prisma, chargeCorrectionService } = buildServices()
      const admin = await addAdminUser()
      const delivery = await addDelivery(prisma, {
        status: EnumDeliveryStatus.CANCELED,
        cancelledBy: EnumCancelledBy.COOP,
        cancelledFromStatus: EnumDeliveryStatus.PICKED_UP,
        cancelledAt: new Date(Date.now() - 24 * 60 * 60 * 1000),
      })
      const removal = await addRemovalRequest(prisma, {
        deliveryId: delivery.id,
        status: EnumRemovalRequestStatus.APPROVED,
        afterPickup: true,
      })
      const removalCharge = await prisma.partnerCharge.create({
        data: {
          partnerId: delivery.partnerId!,
          deliveryId: delivery.id,
          removalOf: removal.id,
          amount: 420,
          currencyCode: 'EUR',
          reason: EnumPartnerChargeReason.REMOVAL,
        },
      })

      await expectConflictCode(
        chargeCorrectionService.correct(
          delivery.id,
          { from: EnumCancelledBy.COOP, to: EnumCancelledBy.RESTAURANT, chargeEffect: 'ADDED', reason: 'Try' },
          admin
        ),
        'CORRECTION_OF_REMOVAL'
      )

      // Waiving its REMOVAL charge still works.
      const waivedLine = await chargeCorrectionService.waive(removalCharge.id, 'Waive removal fee', admin)
      expect(waivedLine.waivedAt).not.toBeNull()
      expect(waivedLine.waiveReason).toBe('Waive removal fee')

      // An approved removal BEFORE pickup does NOT block correction.
      const beforePickupOrder = await addDelivery(prisma, {
        status: EnumDeliveryStatus.CANCELED,
        cancelledBy: EnumCancelledBy.COOP,
        cancelledFromStatus: EnumDeliveryStatus.ACCEPTED,
        cancelledAt: new Date(Date.now() - 24 * 60 * 60 * 1000),
      })
      await addRemovalRequest(prisma, {
        deliveryId: beforePickupOrder.id,
        status: EnumRemovalRequestStatus.APPROVED,
        afterPickup: false,
      })
      await expect(
        chargeCorrectionService.correct(
          beforePickupOrder.id,
          { from: EnumCancelledBy.COOP, to: EnumCancelledBy.CUSTOMER, chargeEffect: 'NONE', reason: 'Allowed' },
          admin
        )
      ).resolves.toEqual({ cancelledBy: EnumCancelledBy.CUSTOMER, chargeEffect: 'NONE' })
    })

    it('each leg of a 3-leg order is corrected independently, and customer-erased orders can be corrected (AC-1)', async () => {
      const { prisma, chargeCorrectionService } = buildServices()
      const admin = await addAdminUser()
      const partner = await addRestaurant(prisma)
      const cancelledAt = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000)
      const legs = await Promise.all(
        [1, 2, 3].map((legNumber) =>
          addDelivery(prisma, {
            partnerId: partner.id,
            orderReference: 'MULTI-3',
            legNumber,
            legCount: 3,
            status: EnumDeliveryStatus.CANCELED,
            cancelledBy: EnumCancelledBy.COOP,
            cancelledFromStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
            cancelledAt,
            // Customer already erased (AC-1).
            dropoffName: '',
            dropoffPhoneNumber: '',
            customerErasedAt: daysAgo(1),
          })
        )
      )

      await chargeCorrectionService.correct(
        legs[0]!.id,
        { from: EnumCancelledBy.COOP, to: EnumCancelledBy.CUSTOMER, chargeEffect: 'NONE', reason: 'Leg 1 only' },
        admin
      )

      const updated = await prisma.delivery.findMany({
        where: { id: { in: legs.map((l) => l.id) } },
        orderBy: { legNumber: 'asc' },
      })
      expect(updated.map((l) => l.cancelledBy)).toEqual([
        EnumCancelledBy.CUSTOMER,
        EnumCancelledBy.COOP,
        EnumCancelledBy.COOP,
      ])
    })

    it('findUnbilledWrittenBefore excludes waived charges (AC-12)', async () => {
      const { prisma, partnerBillingRepository } = buildServices()
      const partner = await addRestaurant(prisma)
      const d1 = await addDelivery(prisma, { partnerId: partner.id })
      const d2 = await addDelivery(prisma, { partnerId: partner.id })
      const novDate = new Date('2026-11-10T10:00:00.000Z')

      await prisma.partnerCharge.create({
        data: {
          partnerId: partner.id,
          deliveryId: d1.id,
          amount: 300,
          currencyCode: 'EUR',
          reason: EnumPartnerChargeReason.WAITING,
          createdAt: novDate,
        },
      })
      await prisma.partnerCharge.create({
        data: {
          partnerId: partner.id,
          deliveryId: d2.id,
          amount: 400,
          currencyCode: 'EUR',
          reason: EnumPartnerChargeReason.WAITING,
          createdAt: novDate,
          waivedAt: new Date('2026-11-11T10:00:00.000Z'),
          waivedCause: EnumChargeWaivedCause.ADMIN,
          waivedByLabel: 'Admin',
          waiveReason: 'Waived',
        },
      })

      const unbilled = await partnerBillingRepository.findUnbilledWrittenBefore(
        new Date('2026-12-01T00:00:00.000Z'),
        partner.id
      )
      expect(unbilled).toHaveLength(1)
      expect(unbilled[0]).toEqual(novDate)
    })

    it('waive refuses a charge with billId null and invoicedAt set with 409 CHARGE_ON_BILL, leaving the row unchanged and saving no event (AC-6)', async () => {
      const { prisma, chargeCorrectionService } = buildServices()
      const admin = await addAdminUser()
      const delivery = await addDelivery(prisma)
      const charge = await prisma.partnerCharge.create({
        data: {
          partnerId: delivery.partnerId!,
          deliveryId: delivery.id,
          amount: 320,
          currencyCode: 'EUR',
          reason: EnumPartnerChargeReason.WAITING,
          billId: null,
          invoicedAt: daysAgo(1),
        },
      })
      const before = await prisma.partnerCharge.findUniqueOrThrow({ where: { id: charge.id } })

      await expectConflictCode(
        chargeCorrectionService.waive(charge.id, 'Already on an invoice', admin),
        'CHARGE_ON_BILL'
      )

      const after = await prisma.partnerCharge.findUniqueOrThrow({ where: { id: charge.id } })
      expect(after).toEqual(before)
      expect(await prisma.deliveryEvent.count({ where: { deliveryId: delivery.id } })).toBe(0)
    })

    it('real waive and real put back save DeliveryEvent rows with null oldStatus and null newStatus (AC-9)', async () => {
      const { prisma, chargeCorrectionService } = buildServices()
      const admin = await addAdminUser('eleni@coop.gr', 'Eleni')
      const delivery = await addDelivery(prisma, {
        status: EnumDeliveryStatus.CANCELED,
        cancelledBy: EnumCancelledBy.RESTAURANT,
        cancelledAt: daysAgo(2),
      })
      const charge = await prisma.partnerCharge.create({
        data: {
          partnerId: delivery.partnerId!,
          deliveryId: delivery.id,
          amount: 350,
          currencyCode: 'EUR',
          reason: EnumPartnerChargeReason.WAITING,
        },
      })

      await runAsAdmin(admin.id, () => chargeCorrectionService.waive(charge.id, 'Goodwill waiver', admin))
      await runAsAdmin(admin.id, () => chargeCorrectionService.putBack(charge.id, 'Waived by mistake', admin))

      const events = await prisma.deliveryEvent.findMany({
        where: { deliveryId: delivery.id },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      })
      expect(events).toHaveLength(2)
      expect(events[0]).toMatchObject({
        type: EnumDeliveryEventType.PARTNER_CHARGE_WAIVED,
        actor: EnumEventActor.ADMIN,
        adminUserId: admin.id,
        courierId: null,
        oldStatus: null,
        newStatus: null,
        messageCode: 'PARTNER_CHARGE_WAIVED',
        messageParams: {
          chargeReason: EnumPartnerChargeReason.WAITING,
          amount: 350,
          currency: 'EUR',
          chargeId: charge.id,
          note: 'Goodwill waiver',
        },
      })
      expect(events[1]).toMatchObject({
        type: EnumDeliveryEventType.PARTNER_CHARGE_PUT_BACK,
        actor: EnumEventActor.ADMIN,
        adminUserId: admin.id,
        courierId: null,
        oldStatus: null,
        newStatus: null,
        messageCode: 'PARTNER_CHARGE_PUT_BACK',
        messageParams: {
          chargeReason: EnumPartnerChargeReason.WAITING,
          amount: 350,
          currency: 'EUR',
          chargeId: charge.id,
          note: 'Waived by mistake',
        },
      })
    })

    it('old order with cancelledBy null and cancelledAt null: preview offers all three with NONE, ADDED/wrong from/non-cancelled are refused, correcting from UNKNOWN succeeds with no charge (AC-1, AC-2, AC-3)', async () => {
      const { prisma, chargeCorrectionService } = buildServices()
      const admin = await addAdminUser('eleni@coop.gr', 'Eleni')
      // Cancelled before cancelledBy/cancelledAt were stored, older than 30 days, with ongoing cancelledFromStatus and totalCost.
      const oldOrder = await addDelivery(prisma, {
        status: EnumDeliveryStatus.CANCELED,
        cancelledBy: null,
        cancelledAt: null,
        cancelledFromStatus: EnumDeliveryStatus.PICKED_UP,
        totalCost: 480,
        currencyCode: 'EUR',
        createdAt: daysAgo(90),
      })

      // Preview offers all three choices with chargeEffect NONE and no refusal (AC-1, AC-2, AC-3).
      const preview = await chargeCorrectionService.previewCorrection(oldOrder.id)
      expect(preview).toEqual({
        cancelledBy: null,
        blocked: null,
        bill: null,
        choices: [
          {
            cancelledBy: EnumCancelledBy.RESTAURANT,
            chargeEffect: 'NONE',
            amount: null,
            currencyCode: null,
            refusal: null,
          },
          {
            cancelledBy: EnumCancelledBy.CUSTOMER,
            chargeEffect: 'NONE',
            amount: null,
            currencyCode: null,
            refusal: null,
          },
          { cancelledBy: EnumCancelledBy.COOP, chargeEffect: 'NONE', amount: null, currencyCode: null, refusal: null },
        ],
      })

      // Asking for ADDED is refused because an order with no cancelledAt touches no charge (AC-2, AC-5).
      await expectConflictCode(
        chargeCorrectionService.correct(
          oldOrder.id,
          { from: null, to: EnumCancelledBy.RESTAURANT, chargeEffect: 'ADDED', reason: 'Should refuse ADDED' },
          admin
        ),
        'CORRECTION_CHANGED'
      )

      // Naming a non-null `from` when cancelledBy is null is refused (AC-5).
      await expectConflictCode(
        chargeCorrectionService.correct(
          oldOrder.id,
          { from: EnumCancelledBy.COOP, to: EnumCancelledBy.RESTAURANT, chargeEffect: 'NONE', reason: 'Wrong from' },
          admin
        ),
        'CORRECTION_CHANGED'
      )
      expect((await prisma.delivery.findUniqueOrThrow({ where: { id: oldOrder.id } })).cancelledBy).toBeNull()
      expect(await prisma.partnerCharge.count({ where: { deliveryId: oldOrder.id } })).toBe(0)
      expect(await prisma.deliveryEvent.count({ where: { deliveryId: oldOrder.id } })).toBe(0)

      // Correcting from null (UNKNOWN) to RESTAURANT with NONE succeeds on real Postgres (WHERE cancelledBy IS NULL),
      // creates no charge, has no 30-day limit, and records `from: 'UNKNOWN'` on the event.
      const result = await runAsAdmin(admin.id, () =>
        chargeCorrectionService.correct(
          oldOrder.id,
          { from: null, to: EnumCancelledBy.RESTAURANT, chargeEffect: 'NONE', reason: 'Recorded from paper log' },
          admin
        )
      )
      expect(result).toEqual({ cancelledBy: EnumCancelledBy.RESTAURANT, chargeEffect: 'NONE' })

      const updated = await prisma.delivery.findUniqueOrThrow({ where: { id: oldOrder.id } })
      expect(updated.cancelledBy).toBe(EnumCancelledBy.RESTAURANT)
      expect(await prisma.partnerCharge.count({ where: { deliveryId: oldOrder.id } })).toBe(0)

      const events = await prisma.deliveryEvent.findMany({ where: { deliveryId: oldOrder.id } })
      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({
        type: EnumDeliveryEventType.CANCELLATION_CORRECTED,
        actor: EnumEventActor.ADMIN,
        adminUserId: admin.id,
        oldStatus: null,
        newStatus: null,
        messageCode: 'CANCELLATION_CORRECTED',
        messageParams: { from: 'UNKNOWN', to: 'RESTAURANT', note: 'Recorded from paper log' },
      })

      // By contrast, an order with neither status CANCELED nor cancelledAt set is not cancelled (AC-1).
      const notCancelled = await addDelivery(prisma, {
        status: EnumDeliveryStatus.FAILED,
        cancelledBy: null,
        cancelledAt: null,
      })
      await expectConflictCode(chargeCorrectionService.previewCorrection(notCancelled.id), 'CORRECTION_NOT_CANCELLED')
      await expectConflictCode(
        chargeCorrectionService.correct(
          notCancelled.id,
          { from: null, to: EnumCancelledBy.COOP, chargeEffect: 'NONE', reason: 'Not cancelled' },
          admin
        ),
        'CORRECTION_NOT_CANCELLED'
      )
    })

    it('after a real correct(), deliveryRepository.findCancelledJobsForCourier returns the corrected cancelledBy and the same rider pay (AC-17)', async () => {
      const { prisma, deliveryRepository, chargeCorrectionService } = buildServices()
      const admin = await addAdminUser()
      const rider = await addRider(prisma)
      const delivery = await addDelivery(prisma, {
        status: EnumDeliveryStatus.CANCELED,
        cancelledBy: EnumCancelledBy.COOP,
        cancelledFromStatus: EnumDeliveryStatus.PICKED_UP,
        cancelledAt: daysAgo(1),
        courierId: rider.id,
        totalCost: 480,
        currencyCode: 'EUR',
      })
      const comp = await addCompensation(prisma, {
        deliveryId: delivery.id,
        courierId: rider.id,
        amount: 350,
        currencyCode: 'EUR',
        reason: EnumCourierCompensationReason.CANCELLATION,
        cancellationOf: delivery.id,
      })

      const before = await deliveryRepository.findCancelledJobsForCourier(
        rider.id,
        daysAgo(7),
        DELIVERY_ONGOING_STATUSES
      )
      expect(before).toHaveLength(1)
      expect(before[0]!.cancelledBy).toBe(EnumCancelledBy.COOP)
      expect(before[0]!.courierCompensations).toHaveLength(1)
      expect(before[0]!.courierCompensations[0]!.amount).toBe(350)

      // Correct COOP -> RESTAURANT (adds a restaurant charge), then RESTAURANT -> CUSTOMER (waives it).
      await chargeCorrectionService.correct(
        delivery.id,
        { from: EnumCancelledBy.COOP, to: EnumCancelledBy.RESTAURANT, chargeEffect: 'ADDED', reason: 'Kitchen error' },
        admin
      )
      const afterToRestaurant = await deliveryRepository.findCancelledJobsForCourier(
        rider.id,
        daysAgo(7),
        DELIVERY_ONGOING_STATUSES
      )
      expect(afterToRestaurant).toHaveLength(1)
      expect(afterToRestaurant[0]!.id).toBe(delivery.id)
      expect(afterToRestaurant[0]!.cancelledBy).toBe(EnumCancelledBy.RESTAURANT)
      expect(afterToRestaurant[0]!.courierCompensations).toHaveLength(1)
      expect(afterToRestaurant[0]!.courierCompensations[0]!.id).toBe(comp.id)
      expect(afterToRestaurant[0]!.courierCompensations[0]!.amount).toBe(350)
      expect(afterToRestaurant[0]!.courierCompensations[0]!.currencyCode).toBe('EUR')

      await chargeCorrectionService.correct(
        delivery.id,
        { from: EnumCancelledBy.RESTAURANT, to: EnumCancelledBy.CUSTOMER, chargeEffect: 'WAIVED', reason: 'Customer' },
        admin
      )
      const afterToCustomer = await deliveryRepository.findCancelledJobsForCourier(
        rider.id,
        daysAgo(7),
        DELIVERY_ONGOING_STATUSES
      )
      expect(afterToCustomer).toHaveLength(1)
      expect(afterToCustomer[0]!.cancelledBy).toBe(EnumCancelledBy.CUSTOMER)
      expect(afterToCustomer[0]!.courierCompensations).toHaveLength(1)
      expect(afterToCustomer[0]!.courierCompensations[0]!.id).toBe(comp.id)
      expect(afterToCustomer[0]!.courierCompensations[0]!.amount).toBe(350)
    })

    it('a waived charge whose waiveReason was erased can still be put back (AC-7, AC-11)', async () => {
      const { prisma, chargeCorrectionService } = buildServices()
      const admin = await addAdminUser()
      const delivery = await addDelivery(prisma, {
        status: EnumDeliveryStatus.CANCELED,
        cancelledBy: EnumCancelledBy.RESTAURANT,
        cancelledFromStatus: EnumDeliveryStatus.PICKED_UP,
        cancelledAt: daysAgo(2),
      })
      const charge = await prisma.partnerCharge.create({
        data: {
          partnerId: delivery.partnerId!,
          deliveryId: delivery.id,
          cancellationOf: delivery.id,
          amount: 420,
          currencyCode: 'EUR',
          reason: EnumPartnerChargeReason.CANCELLATION,
        },
      })

      await chargeCorrectionService.waive(charge.id, 'Customer requested erasure later', admin)

      // Erase the waiveReason (as customer erasure does inside the 30-day put-back window).
      const erasureRepo = new CaseTextErasureRepository(prisma)
      const erasedCount = await erasureRepo.eraseWaiveReasons(new Date(Date.now() + 60_000), delivery.id)
      expect(erasedCount).toBe(1)

      const afterErase = await prisma.partnerCharge.findUniqueOrThrow({ where: { id: charge.id } })
      expect(afterErase.waiveReason).toBeNull()
      expect(afterErase.waivedAt).not.toBeNull()

      const restoredLine = await chargeCorrectionService.putBack(charge.id, 'Put back after text erasure', admin)
      expect(restoredLine.waivedAt).toBeNull()
      expect(restoredLine.waivedCause).toBeNull()
      expect(restoredLine.waivedByLabel).toBeNull()
      expect(restoredLine.waiveReason).toBeNull()
      expect(restoredLine.putBackRefusal).toBe('CHARGE_NOT_WAIVED')

      const stored = await prisma.partnerCharge.findUniqueOrThrow({ where: { id: charge.id } })
      expect(stored.waivedAt).toBeNull()
      expect(stored.waivedCause).toBeNull()
      expect(stored.waivedByUserId).toBeNull()
      expect(stored.waivedByLabel).toBeNull()
      expect(stored.waiveReason).toBeNull()
      expect(
        await prisma.deliveryEvent.count({
          where: { deliveryId: delivery.id, type: EnumDeliveryEventType.PARTNER_CHARGE_PUT_BACK },
        })
      ).toBe(1)
    })
  })

  describe('Real overlapping concurrency tests (AC-8)', () => {
    it('waive against bill (bill holds lock first): waive blocks on row lock and loses with 409 CHARGE_ON_BILL', async () => {
      const { prisma, chargeCorrectionService } = buildServices()
      const admin = await addAdminUser()
      const delivery = await addDelivery(prisma, {
        status: EnumDeliveryStatus.CANCELED,
        cancelledBy: EnumCancelledBy.RESTAURANT,
        cancelledAt: daysAgo(2),
      })
      const charge = await prisma.partnerCharge.create({
        data: {
          partnerId: delivery.partnerId!,
          deliveryId: delivery.id,
          cancellationOf: delivery.id,
          amount: 450,
          currencyCode: 'EUR',
          reason: EnumPartnerChargeReason.CANCELLATION,
        },
      })

      const locked = deferred()
      const release = deferred()
      // Tx 1 claims the charge onto a new bill and holds the row lock.
      const billTx = prisma.$transaction(
        async (tx) => {
          const bill = await tx.partnerBill.create({
            data: { partnerId: delivery.partnerId!, month: '2026-12', billedByLabel: 'Admin 1' },
          })
          await tx.partnerCharge.updateMany({
            where: { id: charge.id, billId: null, waivedAt: null },
            data: { billId: bill.id },
          })
          locked.resolve()
          await release.promise
          return bill
        },
        { timeout: 20000 }
      )
      await locked.promise

      let waiveFinished = false
      const waiveCall = chargeCorrectionService
        .waive(charge.id, 'Competing waive', admin)
        .finally(() => (waiveFinished = true))

      try {
        await waitForLockWaiter(prisma, () => waiveFinished)
      } finally {
        release.resolve()
      }

      const bill = await billTx
      await expectConflictCode(waiveCall, 'CHARGE_ON_BILL')

      const stored = await prisma.partnerCharge.findUniqueOrThrow({ where: { id: charge.id } })
      expect(stored.billId).toBe(bill.id)
      expect(stored.waivedAt).toBeNull()
      expect(
        await prisma.deliveryEvent.count({
          where: { deliveryId: delivery.id, type: EnumDeliveryEventType.PARTNER_CHARGE_WAIVED },
        })
      ).toBe(0)
    })

    it('waive against bill (waive holds lock first): createBill blocks on row lock, rolls back bill, throws 409 CHARGES_WAIVED', async () => {
      const { prisma, partnerChargeRepository, partnerBillingService } = buildServices()
      const admin = await addAdminUser()
      const delivery = await addDelivery(prisma, {
        status: EnumDeliveryStatus.CANCELED,
        cancelledBy: EnumCancelledBy.RESTAURANT,
        cancelledAt: new Date('2026-12-10T10:00:00.000Z'),
      })
      const charge = await prisma.partnerCharge.create({
        data: {
          partnerId: delivery.partnerId!,
          deliveryId: delivery.id,
          cancellationOf: delivery.id,
          amount: 450,
          currencyCode: 'EUR',
          reason: EnumPartnerChargeReason.CANCELLATION,
          createdAt: new Date('2026-12-10T10:00:00.000Z'),
        },
      })

      const locked = deferred()
      const release = deferred()
      // Tx 1 waives the charge and holds the row lock before committing.
      const waiveTx = prisma.$transaction(
        async (tx) => {
          const ok = await partnerChargeRepository.waiveIfUnbilled(
            charge.id,
            {
              cause: EnumChargeWaivedCause.ADMIN,
              waivedByUserId: admin.id,
              waivedByLabel: 'Eleni',
              reason: 'Waived first',
            },
            tx
          )
          expect(ok).toBe(true)
          locked.resolve()
          await release.promise
        },
        { timeout: 20000 }
      )
      await locked.promise

      let billFinished = false
      const billCall = partnerBillingService
        .createBill({ partnerId: delivery.partnerId!, month: '2026-12', chargeIds: [charge.id] }, admin)
        .finally(() => (billFinished = true))

      try {
        await waitForLockWaiter(prisma, () => billFinished)
      } finally {
        release.resolve()
        await waiveTx
      }

      try {
        await billCall
        fail('Expected PartnerChargesWaivedException')
      } catch (err) {
        expect(err).toBeInstanceOf(PartnerChargesWaivedException)
        const body = (err as PartnerChargesWaivedException).getResponse() as { code?: string; waived?: string[] }
        expect(body.code).toBe('CHARGES_WAIVED')
        expect(body.waived).toEqual([charge.id])
      }

      // Bill rolled back completely; charge stays waived with billId null.
      expect(await prisma.partnerBill.count({ where: { partnerId: delivery.partnerId! } })).toBe(0)
      const stored = await prisma.partnerCharge.findUniqueOrThrow({ where: { id: charge.id } })
      expect(stored.waivedAt).not.toBeNull()
      expect(stored.billId).toBeNull()
    })

    it('two waivers at once: second blocks on row lock and loses with 409 CHARGE_ALREADY_WAIVED', async () => {
      const { prisma, partnerChargeRepository, chargeCorrectionService, deliveryEventService } = buildServices()
      const admin1 = await addAdminUser('a1@coop.gr', 'Admin One')
      const admin2 = await addAdminUser('a2@coop.gr', 'Admin Two')
      const delivery = await addDelivery(prisma)
      const charge = await prisma.partnerCharge.create({
        data: {
          partnerId: delivery.partnerId!,
          deliveryId: delivery.id,
          amount: 200,
          currencyCode: 'EUR',
          reason: EnumPartnerChargeReason.WAITING,
        },
      })

      const locked = deferred()
      const release = deferred()
      const firstWaive = prisma.$transaction(
        async (tx) => {
          await partnerChargeRepository.waiveIfUnbilled(
            charge.id,
            {
              cause: EnumChargeWaivedCause.ADMIN,
              waivedByUserId: admin1.id,
              waivedByLabel: 'Admin One',
              reason: 'First',
            },
            tx
          )
          await deliveryEventService.saveStatuslessRecordInTransaction(
            {
              deliveryId: delivery.id,
              type: EnumDeliveryEventType.PARTNER_CHARGE_WAIVED,
              actor: EnumEventActor.ADMIN,
              source: 'OPENCOURIER',
              message: 'First waive',
            },
            tx
          )
          locked.resolve()
          await release.promise
        },
        { timeout: 20000 }
      )
      await locked.promise

      let secondFinished = false
      const secondWaive = chargeCorrectionService
        .waive(charge.id, 'Second', admin2)
        .finally(() => (secondFinished = true))

      try {
        await waitForLockWaiter(prisma, () => secondFinished)
      } finally {
        release.resolve()
        await firstWaive
      }

      await expectConflictCode(secondWaive, 'CHARGE_ALREADY_WAIVED')

      const stored = await prisma.partnerCharge.findUniqueOrThrow({ where: { id: charge.id } })
      expect(stored.waiveReason).toBe('First')
      expect(stored.waivedByUserId).toBe(admin1.id)
      expect(
        await prisma.deliveryEvent.count({
          where: { deliveryId: delivery.id, type: EnumDeliveryEventType.PARTNER_CHARGE_WAIVED },
        })
      ).toBe(1)
    })

    it('correction against waiver: waiver holds charge lock -> correction away blocks, gets 409 CORRECTION_CHANGED and rolls back', async () => {
      const { prisma, partnerChargeRepository, chargeCorrectionService } = buildServices()
      const admin1 = await addAdminUser('a1@coop.gr', 'Admin One')
      const admin2 = await addAdminUser('a2@coop.gr', 'Admin Two')
      const delivery = await addDelivery(prisma, {
        status: EnumDeliveryStatus.CANCELED,
        cancelledBy: EnumCancelledBy.RESTAURANT,
        cancelledFromStatus: EnumDeliveryStatus.PICKED_UP,
        cancelledAt: daysAgo(2),
      })
      const charge = await prisma.partnerCharge.create({
        data: {
          partnerId: delivery.partnerId!,
          deliveryId: delivery.id,
          cancellationOf: delivery.id,
          amount: 420,
          currencyCode: 'EUR',
          reason: EnumPartnerChargeReason.CANCELLATION,
        },
      })

      const locked = deferred()
      const release = deferred()
      const waiveTx = prisma.$transaction(
        async (tx) => {
          await partnerChargeRepository.waiveIfUnbilled(
            charge.id,
            {
              cause: EnumChargeWaivedCause.ADMIN,
              waivedByUserId: admin1.id,
              waivedByLabel: 'Admin One',
              reason: 'Admin waive',
            },
            tx
          )
          locked.resolve()
          await release.promise
        },
        { timeout: 20000 }
      )
      await locked.promise

      let corrFinished = false
      const corrCall = chargeCorrectionService
        .correct(
          delivery.id,
          {
            from: EnumCancelledBy.RESTAURANT,
            to: EnumCancelledBy.CUSTOMER,
            chargeEffect: 'WAIVED',
            reason: 'Competing correction',
          },
          admin2
        )
        .finally(() => (corrFinished = true))

      try {
        await waitForLockWaiter(prisma, () => corrFinished)
      } finally {
        release.resolve()
        await waiveTx
      }

      await expectConflictCode(corrCall, 'CORRECTION_CHANGED')

      // Delivery stayed RESTAURANT and no CANCELLATION_CORRECTED event was committed.
      const storedDelivery = await prisma.delivery.findUniqueOrThrow({ where: { id: delivery.id } })
      expect(storedDelivery.cancelledBy).toBe(EnumCancelledBy.RESTAURANT)
      const storedCharge = await prisma.partnerCharge.findUniqueOrThrow({ where: { id: charge.id } })
      expect(storedCharge.waivedCause).toBe(EnumChargeWaivedCause.ADMIN)
      expect(
        await prisma.deliveryEvent.count({
          where: { deliveryId: delivery.id, type: EnumDeliveryEventType.CANCELLATION_CORRECTED },
        })
      ).toBe(0)
    })

    it('correction against createBill: bill takes the charge after correct() passed its first check and before waiveIfUnbilled -> 409 CHARGE_ON_BILL, delivery, charge and events unchanged (AC-5, AC-8)', async () => {
      const { prisma, partnerChargeRepository, partnerBillingService, chargeCorrectionService } = buildServices()
      const admin1 = await addAdminUser('a1@coop.gr', 'Admin One')
      const admin2 = await addAdminUser('a2@coop.gr', 'Admin Two')
      const decDate = new Date('2026-12-10T10:00:00.000Z')
      const delivery = await addDelivery(prisma, {
        status: EnumDeliveryStatus.CANCELED,
        cancelledBy: EnumCancelledBy.RESTAURANT,
        cancelledFromStatus: EnumDeliveryStatus.PICKED_UP,
        cancelledAt: decDate,
      })
      const originalEvent = await addEvent(prisma, {
        deliveryId: delivery.id,
        type: EnumDeliveryEventType.CANCELED,
        actor: EnumEventActor.ADMIN,
        oldStatus: EnumDeliveryStatus.PICKED_UP,
        newStatus: EnumDeliveryStatus.CANCELED,
        message: 'Original cancel',
      })
      const charge = await prisma.partnerCharge.create({
        data: {
          partnerId: delivery.partnerId!,
          deliveryId: delivery.id,
          cancellationOf: delivery.id,
          amount: 450,
          currencyCode: 'EUR',
          reason: EnumPartnerChargeReason.CANCELLATION,
          createdAt: decDate,
        },
      })

      // Let correct() pass its pre-check and moveCharge's own read, then run real createBill right before
      // waiveIfUnbilled executes so Postgres sees the newly billed charge and moveCharge must roll everything back.
      const realWaive = partnerChargeRepository.waiveIfUnbilled.bind(partnerChargeRepository)
      let billedId: string | undefined
      jest.spyOn(partnerChargeRepository, 'waiveIfUnbilled').mockImplementationOnce(async (id, waiver, tx) => {
        const bill = await partnerBillingService.createBill(
          { partnerId: delivery.partnerId!, month: '2026-12', chargeIds: [charge.id] },
          admin1
        )
        billedId = bill.id
        return realWaive(id, waiver, tx)
      })

      await expectConflictCode(
        chargeCorrectionService.correct(
          delivery.id,
          {
            from: EnumCancelledBy.RESTAURANT,
            to: EnumCancelledBy.CUSTOMER,
            chargeEffect: 'WAIVED',
            reason: 'Not store',
          },
          admin2
        ),
        'CHARGE_ON_BILL'
      )

      expect(billedId).toBeDefined()
      const storedDelivery = await prisma.delivery.findUniqueOrThrow({ where: { id: delivery.id } })
      expect(storedDelivery.cancelledBy).toBe(EnumCancelledBy.RESTAURANT)

      const storedCharge = await prisma.partnerCharge.findUniqueOrThrow({ where: { id: charge.id } })
      expect(storedCharge.billId).toBe(billedId)
      expect(storedCharge.waivedAt).toBeNull()
      expect(storedCharge.waivedCause).toBeNull()
      expect(storedCharge.waivedByUserId).toBeNull()
      expect(storedCharge.waivedByLabel).toBeNull()
      expect(storedCharge.waiveReason).toBeNull()

      const events = await prisma.deliveryEvent.findMany({ where: { deliveryId: delivery.id } })
      expect(events).toHaveLength(1)
      expect(events[0]!.id).toBe(originalEvent.id)
    })

    it('correction landing between the sweep read and its createOnce: createOnce blocks on delivery lock and writes nothing', async () => {
      const { prisma, partnerChargeRepository } = buildServices()
      const delivery = await addDelivery(prisma, {
        status: EnumDeliveryStatus.CANCELED,
        cancelledBy: EnumCancelledBy.RESTAURANT,
        cancelledFromStatus: EnumDeliveryStatus.PICKED_UP,
        cancelledAt: daysAgo(1),
        totalCost: 500,
      })

      const locked = deferred()
      const release = deferred()
      // Correction holds the delivery row lock while updating cancelledBy to CUSTOMER.
      const correctionTx = prisma.$transaction(
        async (tx) => {
          await tx.delivery.updateMany({
            where: { id: delivery.id, cancelledBy: EnumCancelledBy.RESTAURANT },
            data: { cancelledBy: EnumCancelledBy.CUSTOMER },
          })
          locked.resolve()
          await release.promise
        },
        { timeout: 20000 }
      )
      await locked.promise

      let sweepFinished = false
      const sweepCall = partnerChargeRepository
        .createOnce({
          partnerId: delivery.partnerId!,
          deliveryId: delivery.id,
          amount: 500,
          currencyCode: 'EUR',
          reason: EnumPartnerChargeReason.CANCELLATION,
        })
        .finally(() => (sweepFinished = true))

      try {
        await waitForLockWaiter(prisma, () => sweepFinished)
      } finally {
        release.resolve()
        await correctionTx
      }

      expect(await sweepCall).toBeNull()
      expect(await prisma.partnerCharge.count({ where: { deliveryId: delivery.id } })).toBe(0)
    })

    it('sweep (settleCancellation) over a waived charge and a corrected order writes no new charge and still pays missing rider compensation (AC-8, AC-10)', async () => {
      const { prisma, deliveryRepository, deliveryEventService } = buildServices()
      const rider = await addRider(prisma)

      // Order 1: still RESTAURANT, charge already waived by ADMIN -> sweep writes no second charge.
      const orderWaived = await addDelivery(prisma, {
        status: EnumDeliveryStatus.CANCELED,
        cancelledBy: EnumCancelledBy.RESTAURANT,
        cancelledFromStatus: EnumDeliveryStatus.PICKED_UP,
        cancelledAt: new Date(Date.now() - 2 * 60 * 60 * 1000),
        courierId: rider.id,
        totalCost: 420,
        totalCompensation: 300,
        cancellationPayoutPolicy: 'FULL_COMPENSATION',
      })
      await prisma.partnerCharge.create({
        data: {
          partnerId: orderWaived.partnerId!,
          deliveryId: orderWaived.id,
          cancellationOf: orderWaived.id,
          amount: 420,
          currencyCode: 'EUR',
          reason: EnumPartnerChargeReason.CANCELLATION,
          waivedAt: new Date(Date.now() - 60 * 60 * 1000),
          waivedCause: EnumChargeWaivedCause.ADMIN,
          waivedByLabel: 'Admin',
          waiveReason: 'Waived',
        },
      })

      // Order 2: corrected away to CUSTOMER, no charge -> sweep writes no charge, STILL pays missing rider award!
      const orderCorrected = await addDelivery(prisma, {
        status: EnumDeliveryStatus.CANCELED,
        cancelledBy: EnumCancelledBy.CUSTOMER,
        cancelledFromStatus: EnumDeliveryStatus.PICKED_UP,
        cancelledAt: new Date(Date.now() - 2 * 60 * 60 * 1000),
        courierId: rider.id,
        totalCost: 420,
        totalCompensation: 310,
        cancellationPayoutPolicy: 'FULL_COMPENSATION',
      })

      // Run twice (simulating repeated sweep ticks over 2 days).
      await deliveryEventService.settleCancellation(orderWaived.id)
      await deliveryEventService.settleCancellation(orderWaived.id)
      await deliveryEventService.settleCancellation(orderCorrected.id)
      await deliveryEventService.settleCancellation(orderCorrected.id)

      // Order 1: still the single waived charge, untouched.
      const charges1 = await prisma.partnerCharge.findMany({ where: { deliveryId: orderWaived.id } })
      expect(charges1).toHaveLength(1)
      expect(charges1[0]!.waivedAt).not.toBeNull()

      // Order 2: no restaurant charge written, missing rider compensation paid once.
      expect(await prisma.partnerCharge.count({ where: { deliveryId: orderCorrected.id } })).toBe(0)
      const comps2 = await prisma.courierCompensation.findMany({ where: { deliveryId: orderCorrected.id } })
      expect(comps2).toHaveLength(1)
      expect(comps2[0]!.amount).toBe(310)
    })

    it('put back landing while a correction away with effect NONE waits for the lock -> correction answers 409 CORRECTION_CHANGED and rolls back', async () => {
      const { prisma, partnerChargeRepository, chargeCorrectionService } = buildServices()
      const admin = await addAdminUser()
      const delivery = await addDelivery(prisma, {
        status: EnumDeliveryStatus.CANCELED,
        cancelledBy: EnumCancelledBy.RESTAURANT,
        cancelledFromStatus: EnumDeliveryStatus.PICKED_UP,
        cancelledAt: daysAgo(2),
      })
      const waivedAt = daysAgo(1)
      const charge = await prisma.partnerCharge.create({
        data: {
          partnerId: delivery.partnerId!,
          deliveryId: delivery.id,
          cancellationOf: delivery.id,
          amount: 420,
          currencyCode: 'EUR',
          reason: EnumPartnerChargeReason.CANCELLATION,
          waivedAt,
          waivedCause: EnumChargeWaivedCause.ADMIN,
          waivedByLabel: 'Admin',
          waiveReason: 'Waived earlier',
        },
      })

      const locked = deferred()
      const release = deferred()
      // Tx 1 puts the waived charge back under the delivery's row lock, then pauses before commit.
      const putBackTx = prisma.$transaction(
        async (tx) => {
          expect(await lockIfCancelledByRestaurant(delivery.id, tx)).toBe(true)
          expect(await partnerChargeRepository.putBackIfWaived(charge.id, waivedAt, tx)).toBe(true)
          locked.resolve()
          await release.promise
        },
        { timeout: 20000 }
      )
      await locked.promise

      // Correction away reads the MVCC snapshot (waived charge -> plans NONE), then blocks on delivery row lock.
      let corrFinished = false
      const corrCall = chargeCorrectionService
        .correct(
          delivery.id,
          {
            from: EnumCancelledBy.RESTAURANT,
            to: EnumCancelledBy.CUSTOMER,
            chargeEffect: 'NONE',
            reason: 'Wrong party',
          },
          admin
        )
        .finally(() => (corrFinished = true))

      try {
        await waitForLockWaiter(prisma, () => corrFinished)
      } finally {
        release.resolve()
        await putBackTx
      }

      await expectConflictCode(corrCall, 'CORRECTION_CHANGED')

      // Everything from the correction rolled back: cancelledBy is still RESTAURANT, charge counts, 0 correction events.
      const storedDelivery = await prisma.delivery.findUniqueOrThrow({ where: { id: delivery.id } })
      expect(storedDelivery.cancelledBy).toBe(EnumCancelledBy.RESTAURANT)
      const storedCharge = await prisma.partnerCharge.findUniqueOrThrow({ where: { id: charge.id } })
      expect(storedCharge.waivedAt).toBeNull()
      expect(
        await prisma.deliveryEvent.count({
          where: { deliveryId: delivery.id, type: EnumDeliveryEventType.CANCELLATION_CORRECTED },
        })
      ).toBe(0)
    })

    it('sweep insert landing while a correction away with effect NONE waits for the lock -> correction answers 409 CORRECTION_CHANGED and rolls back', async () => {
      const { prisma, partnerChargeRepository, chargeCorrectionService } = buildServices()
      const admin = await addAdminUser()
      const delivery = await addDelivery(prisma, {
        status: EnumDeliveryStatus.CANCELED,
        cancelledBy: EnumCancelledBy.RESTAURANT,
        cancelledFromStatus: EnumDeliveryStatus.PICKED_UP,
        cancelledAt: daysAgo(1),
        totalCost: 420,
      })

      const locked = deferred()
      const release = deferred()
      // Tx 1 (the sweep) locks the delivery, inserts the cancellation charge, and holds the lock.
      const sweepTx = prisma.$transaction(
        async (tx) => {
          expect(await lockIfCancelledByRestaurant(delivery.id, tx)).toBe(true)
          await partnerChargeRepository.createCancellationCharge(
            {
              partnerId: delivery.partnerId!,
              deliveryId: delivery.id,
              amount: 420,
              currencyCode: 'EUR',
              reason: EnumPartnerChargeReason.CANCELLATION,
            },
            tx
          )
          locked.resolve()
          await release.promise
        },
        { timeout: 20000 }
      )
      await locked.promise

      // Correction away reads no charge yet (MVCC) -> plans NONE -> blocks on the delivery row lock.
      let corrFinished = false
      const corrCall = chargeCorrectionService
        .correct(
          delivery.id,
          { from: EnumCancelledBy.RESTAURANT, to: EnumCancelledBy.CUSTOMER, chargeEffect: 'NONE', reason: 'Not store' },
          admin
        )
        .finally(() => (corrFinished = true))

      try {
        await waitForLockWaiter(prisma, () => corrFinished)
      } finally {
        release.resolve()
        await sweepTx
      }

      await expectConflictCode(corrCall, 'CORRECTION_CHANGED')

      // Never left with a counting CANCELLATION charge while cancelledBy !== RESTAURANT.
      const storedDelivery = await prisma.delivery.findUniqueOrThrow({ where: { id: delivery.id } })
      expect(storedDelivery.cancelledBy).toBe(EnumCancelledBy.RESTAURANT)
      const storedCharge = await prisma.partnerCharge.findUniqueOrThrow({ where: { cancellationOf: delivery.id } })
      expect(storedCharge.waivedAt).toBeNull()
      expect(
        await prisma.deliveryEvent.count({
          where: { deliveryId: delivery.id, type: EnumDeliveryEventType.CANCELLATION_CORRECTED },
        })
      ).toBe(0)
    })

    it('two put backs of the same non-CANCELLATION charge at once: second blocks on charge lock, loses with 409 CHARGE_NOT_WAIVED, and exactly one event is saved', async () => {
      const { prisma, partnerChargeRepository, chargeCorrectionService, deliveryEventService } = buildServices()
      const admin1 = await addAdminUser('a1@coop.gr', 'Admin One')
      const admin2 = await addAdminUser('a2@coop.gr', 'Admin Two')
      const delivery = await addDelivery(prisma)
      const waivedAt = daysAgo(1)
      // Use WAITING (not CANCELLATION) so putBack takes no delivery lock and only putBackIfWaived guards the race.
      const charge = await prisma.partnerCharge.create({
        data: {
          partnerId: delivery.partnerId!,
          deliveryId: delivery.id,
          amount: 260,
          currencyCode: 'EUR',
          reason: EnumPartnerChargeReason.WAITING,
          waivedAt,
          waivedCause: EnumChargeWaivedCause.ADMIN,
          waivedByUserId: admin1.id,
          waivedByLabel: 'Admin One',
          waiveReason: 'Waived earlier',
        },
      })

      const locked = deferred()
      const release = deferred()
      const firstPutBack = prisma.$transaction(
        async (tx) => {
          expect(await partnerChargeRepository.putBackIfWaived(charge.id, waivedAt, tx)).toBe(true)
          await deliveryEventService.saveStatuslessRecordInTransaction(
            {
              deliveryId: delivery.id,
              type: EnumDeliveryEventType.PARTNER_CHARGE_PUT_BACK,
              actor: EnumEventActor.ADMIN,
              source: 'OPENCOURIER',
              message: 'First put back',
            },
            tx
          )
          locked.resolve()
          await release.promise
        },
        { timeout: 20000 }
      )
      await locked.promise

      let secondFinished = false
      const secondPutBack = chargeCorrectionService
        .putBack(charge.id, 'Second put back', admin2)
        .finally(() => (secondFinished = true))

      try {
        await waitForLockWaiter(prisma, () => secondFinished)
      } finally {
        release.resolve()
        await firstPutBack
      }

      await expectConflictCode(secondPutBack, 'CHARGE_NOT_WAIVED')

      const stored = await prisma.partnerCharge.findUniqueOrThrow({ where: { id: charge.id } })
      expect(stored.waivedAt).toBeNull()
      expect(
        await prisma.deliveryEvent.count({
          where: { deliveryId: delivery.id, type: EnumDeliveryEventType.PARTNER_CHARGE_PUT_BACK },
        })
      ).toBe(1)
    })

    it('put back of a waived CANCELLATION charge crossing a correction to CUSTOMER: put back waits on delivery lock, loses with 409 CHARGE_FOLLOWS_CANCELLATION, charge stays waived and no put back event is saved', async () => {
      const { prisma, chargeCorrectionService } = buildServices()
      const admin1 = await addAdminUser('a1@coop.gr', 'Admin One')
      const admin2 = await addAdminUser('a2@coop.gr', 'Admin Two')
      const delivery = await addDelivery(prisma, {
        status: EnumDeliveryStatus.CANCELED,
        cancelledBy: EnumCancelledBy.RESTAURANT,
        cancelledFromStatus: EnumDeliveryStatus.PICKED_UP,
        cancelledAt: daysAgo(2),
      })
      const waivedAt = daysAgo(1)
      const charge = await prisma.partnerCharge.create({
        data: {
          partnerId: delivery.partnerId!,
          deliveryId: delivery.id,
          cancellationOf: delivery.id,
          amount: 420,
          currencyCode: 'EUR',
          reason: EnumPartnerChargeReason.CANCELLATION,
          waivedAt,
          waivedCause: EnumChargeWaivedCause.ADMIN,
          waivedByUserId: admin1.id,
          waivedByLabel: 'Admin One',
          waiveReason: 'Waived earlier',
        },
      })

      const locked = deferred()
      const release = deferred()
      // Tx 1 (correction away from RESTAURANT) holds the delivery row lock without locking the already-waived charge.
      const correctionTx = prisma.$transaction(
        async (tx) => {
          const updated = await tx.delivery.updateMany({
            where: { id: delivery.id, cancelledBy: EnumCancelledBy.RESTAURANT },
            data: { cancelledBy: EnumCancelledBy.CUSTOMER },
          })
          expect(updated.count).toBe(1)
          locked.resolve()
          await release.promise
        },
        { timeout: 20000 }
      )
      await locked.promise

      // Put back reads RESTAURANT from the MVCC snapshot, then must wait on the delivery row lock held by correctionTx.
      let putBackFinished = false
      const putBackCall = chargeCorrectionService
        .putBack(charge.id, 'Competing put back', admin2)
        .finally(() => (putBackFinished = true))

      try {
        await waitForLockWaiter(prisma, () => putBackFinished)
      } finally {
        release.resolve()
        await correctionTx
      }

      await expectConflictCode(putBackCall, 'CHARGE_FOLLOWS_CANCELLATION')

      const storedDelivery = await prisma.delivery.findUniqueOrThrow({ where: { id: delivery.id } })
      expect(storedDelivery.cancelledBy).toBe(EnumCancelledBy.CUSTOMER)
      const storedCharge = await prisma.partnerCharge.findUniqueOrThrow({ where: { id: charge.id } })
      expect(storedCharge.waivedAt).toEqual(waivedAt)
      expect(storedCharge.waiveReason).toBe('Waived earlier')
      expect(
        await prisma.deliveryEvent.count({
          where: { deliveryId: delivery.id, type: EnumDeliveryEventType.PARTNER_CHARGE_PUT_BACK },
        })
      ).toBe(0)
    })
  })

  describe('Atomicity & database CHECK constraint (AC-2, AC-8, AC-9)', () => {
    it('all of a correction rolls back (delivery cancelledBy and DeliveryEvent) when its charge step fails', async () => {
      const { prisma, partnerChargeRepository, chargeCorrectionService } = buildServices()
      const admin = await addAdminUser()
      const delivery = await addDelivery(prisma, {
        status: EnumDeliveryStatus.CANCELED,
        cancelledBy: EnumCancelledBy.COOP,
        cancelledFromStatus: EnumDeliveryStatus.PICKED_UP,
        cancelledAt: new Date(Date.now() - 24 * 60 * 60 * 1000),
        totalCost: 500,
      })

      // The delivery write and event insert run first inside the transaction, then this throws.
      jest
        .spyOn(partnerChargeRepository, 'createCancellationCharge')
        .mockRejectedValueOnce(new Error('charge insert failed'))

      await expect(
        chargeCorrectionService.correct(
          delivery.id,
          { from: EnumCancelledBy.COOP, to: EnumCancelledBy.RESTAURANT, chargeEffect: 'ADDED', reason: 'Will fail' },
          admin
        )
      ).rejects.toThrow('charge insert failed')

      // Neither delivery.cancelledBy nor any event nor any charge was left behind.
      const stored = await prisma.delivery.findUniqueOrThrow({ where: { id: delivery.id } })
      expect(stored.cancelledBy).toBe(EnumCancelledBy.COOP)
      expect(await prisma.deliveryEvent.count({ where: { deliveryId: delivery.id } })).toBe(0)
      expect(await prisma.partnerCharge.count({ where: { deliveryId: delivery.id } })).toBe(0)
    })

    it('waive rolls back both the charge update and its PARTNER_CHARGE_WAIVED event when the transaction fails after saving the event (AC-9)', async () => {
      const { prisma, chargeCorrectionService, deliveryEventService } = buildServices()
      const admin = await addAdminUser()
      const delivery = await addDelivery(prisma)
      const charge = await prisma.partnerCharge.create({
        data: {
          partnerId: delivery.partnerId!,
          deliveryId: delivery.id,
          amount: 290,
          currencyCode: 'EUR',
          reason: EnumPartnerChargeReason.WAITING,
        },
      })
      const before = await prisma.partnerCharge.findUniqueOrThrow({ where: { id: charge.id } })

      // Call the real helper with the real tx so the event is actually written, then abort the transaction.
      const realSave = deliveryEventService.saveStatuslessRecordInTransaction.bind(deliveryEventService)
      jest
        .spyOn(deliveryEventService, 'saveStatuslessRecordInTransaction')
        .mockImplementationOnce(async (event, tx) => {
          await realSave(event, tx)
          throw new Error('waive tx failed after event')
        })

      await expect(chargeCorrectionService.waive(charge.id, 'Should roll back', admin)).rejects.toThrow(
        'waive tx failed after event'
      )

      const after = await prisma.partnerCharge.findUniqueOrThrow({ where: { id: charge.id } })
      expect(after).toEqual(before)
      expect(await prisma.deliveryEvent.count({ where: { deliveryId: delivery.id } })).toBe(0)
    })

    it('put back rolls back both the charge update and its PARTNER_CHARGE_PUT_BACK event when the transaction fails after saving the event (AC-9)', async () => {
      const { prisma, chargeCorrectionService, deliveryEventService } = buildServices()
      const admin = await addAdminUser()
      const delivery = await addDelivery(prisma)
      const charge = await prisma.partnerCharge.create({
        data: {
          partnerId: delivery.partnerId!,
          deliveryId: delivery.id,
          amount: 290,
          currencyCode: 'EUR',
          reason: EnumPartnerChargeReason.WAITING,
          waivedAt: daysAgo(1),
          waivedCause: EnumChargeWaivedCause.ADMIN,
          waivedByUserId: admin.id,
          waivedByLabel: 'Eleni',
          waiveReason: 'Waived earlier',
        },
      })
      const before = await prisma.partnerCharge.findUniqueOrThrow({ where: { id: charge.id } })

      // Call the real helper with the real tx so the event is actually written, then abort the transaction.
      const realSave = deliveryEventService.saveStatuslessRecordInTransaction.bind(deliveryEventService)
      jest
        .spyOn(deliveryEventService, 'saveStatuslessRecordInTransaction')
        .mockImplementationOnce(async (event, tx) => {
          await realSave(event, tx)
          throw new Error('put back tx failed after event')
        })

      await expect(chargeCorrectionService.putBack(charge.id, 'Should roll back', admin)).rejects.toThrow(
        'put back tx failed after event'
      )

      const after = await prisma.partnerCharge.findUniqueOrThrow({ where: { id: charge.id } })
      expect(after).toEqual(before)
      expect(await prisma.deliveryEvent.count({ where: { deliveryId: delivery.id } })).toBe(0)
    })

    it('database CHECK PartnerCharge_waived_is_not_billed refuses any charge with both waivedAt and billId', async () => {
      const { prisma } = buildServices()
      const delivery = await addDelivery(prisma)
      const bill = await addBill(prisma, { partnerId: delivery.partnerId! })

      // 1. Refuses INSERT with both billId and waivedAt set.
      await expect(
        prisma.partnerCharge.create({
          data: {
            partnerId: delivery.partnerId!,
            deliveryId: delivery.id,
            amount: 300,
            currencyCode: 'EUR',
            reason: EnumPartnerChargeReason.WAITING,
            billId: bill.id,
            waivedAt: NOW,
            waivedCause: EnumChargeWaivedCause.ADMIN,
            waivedByLabel: 'Admin',
            waiveReason: 'Impossible',
          },
        })
      ).rejects.toThrow(/PartnerCharge_waived_is_not_billed/)

      // 2. Refuses UPDATE setting waivedAt on an already billed charge.
      const billedCharge = await prisma.partnerCharge.create({
        data: {
          partnerId: delivery.partnerId!,
          deliveryId: delivery.id,
          amount: 300,
          currencyCode: 'EUR',
          reason: EnumPartnerChargeReason.WAITING,
          billId: bill.id,
        },
      })
      await expect(
        prisma.partnerCharge.update({
          where: { id: billedCharge.id },
          data: { waivedAt: NOW, waivedCause: EnumChargeWaivedCause.ADMIN },
        })
      ).rejects.toThrow(/PartnerCharge_waived_is_not_billed/)

      // 3. Refuses UPDATE setting billId on an already waived charge.
      const waivedCharge = await prisma.partnerCharge.create({
        data: {
          partnerId: delivery.partnerId!,
          deliveryId: delivery.id,
          amount: 300,
          currencyCode: 'EUR',
          reason: EnumPartnerChargeReason.WAITING,
          waivedAt: NOW,
          waivedCause: EnumChargeWaivedCause.ADMIN,
          waivedByLabel: 'Admin',
          waiveReason: 'Already waived',
        },
      })
      await expect(
        prisma.partnerCharge.update({
          where: { id: waivedCharge.id },
          data: { billId: bill.id },
        })
      ).rejects.toThrow(/PartnerCharge_waived_is_not_billed/)
    })
  })

  describe('AC-18 on real Postgres: deleteUnbilledSplitLegCharge', () => {
    it('deletes a waived split leg charge and returns it with waivedAt set, and deletes a counting one with waivedAt null', async () => {
      const { prisma, partnerChargeRepository } = buildServices()
      const legWaived = await addDelivery(prisma)
      const legCounting = await addDelivery(prisma)

      await prisma.partnerCharge.create({
        data: {
          partnerId: legWaived.partnerId!,
          deliveryId: legWaived.id,
          splitLegOf: legWaived.id,
          amount: 320,
          currencyCode: 'EUR',
          reason: EnumPartnerChargeReason.SPLIT_LEG,
          waivedAt: NOW,
          waivedCause: EnumChargeWaivedCause.ADMIN,
          waivedByLabel: 'Admin',
          waiveReason: 'Waived split leg',
        },
      })
      await prisma.partnerCharge.create({
        data: {
          partnerId: legCounting.partnerId!,
          deliveryId: legCounting.id,
          splitLegOf: legCounting.id,
          amount: 320,
          currencyCode: 'EUR',
          reason: EnumPartnerChargeReason.SPLIT_LEG,
        },
      })

      const resWaived = await prisma.$transaction((tx) =>
        partnerChargeRepository.deleteUnbilledSplitLegCharge(legWaived.id, tx)
      )
      expect(resWaived.kept).toBeNull()
      expect(resWaived.removed?.waivedAt).toEqual(NOW)
      expect(await prisma.partnerCharge.count({ where: { splitLegOf: legWaived.id } })).toBe(0)

      const resCounting = await prisma.$transaction((tx) =>
        partnerChargeRepository.deleteUnbilledSplitLegCharge(legCounting.id, tx)
      )
      expect(resCounting.kept).toBeNull()
      expect(resCounting.removed?.waivedAt).toBeNull()
      expect(await prisma.partnerCharge.count({ where: { splitLegOf: legCounting.id } })).toBe(0)
    })
  })

  describe('Spec 0112 on real Postgres: harsh weather supplement in cancellation corrections', () => {
    it('CUSTOMER -> RESTAURANT reads the real quote and leaves the 100 supplement out of the added charge (650 -> 550), while leaving rider pay untouched', async () => {
      const { prisma, chargeCorrectionService } = buildServices()
      const admin = await addAdminUser('eleni@coop.gr', 'Eleni')
      const rider = await addRider(prisma)

      // Spec worked example: base 200 + distance 300 = 500, 20% weather supplement = 100, co-op fee 50, price 650.
      const supplement = await addWeatherSupplement(prisma, {
        weather: EnumHarshWeather.RAIN,
        percent: 20,
      })
      const quote = await addQuote(prisma, {
        baseFee: 200,
        distanceFee: 300,
        weatherPercent: 20,
        weatherFee: 100,
        weatherSupplementId: supplement.id,
        quoteRangeFrom: 650,
        quoteRangeTo: 650,
      })
      const delivery = await addDelivery(prisma, {
        deliveryQuoteId: quote.id,
        status: EnumDeliveryStatus.CANCELED,
        cancelledBy: EnumCancelledBy.CUSTOMER,
        cancelledFromStatus: EnumDeliveryStatus.PICKED_UP,
        // Relative to the server clock so this test never expires as calendar dates advance.
        cancelledAt: new Date(Date.now() - 5 * 24 * 60 * 60 * 1000),
        courierId: rider.id,
        totalCompensation: 600,
        totalCost: 650,
        currencyCode: 'EUR',
      })
      // When the customer cancelled, the rider received normal pay only (500, no supplement) and its pay record.
      const compBefore = await addCompensation(prisma, {
        deliveryId: delivery.id,
        courierId: rider.id,
        amount: 500,
        currencyCode: 'EUR',
        reason: EnumCourierCompensationReason.CANCELLATION,
        cancellationOf: delivery.id,
      })
      await addEvent(prisma, {
        deliveryId: delivery.id,
        courierId: rider.id,
        type: EnumDeliveryEventType.COURIER_PAID_FOR_CANCELLATION,
        actor: EnumEventActor.SYSTEM,
        oldStatus: EnumDeliveryStatus.CANCELED,
        newStatus: EnumDeliveryStatus.CANCELED,
        messageCode: 'COURIER_PAID_FOR_CANCELLATION',
        messageParams: { amount: 500, currency: 'EUR', policy: 'FULL_COMPENSATION', weatherCents: 0 },
      })

      // 1. Preview shows 550 (650 minus the 100 supplement read from the real DeliveryQuote row).
      const preview = await chargeCorrectionService.previewCorrection(delivery.id)
      const restaurantChoice = preview.choices.find((c) => c.cancelledBy === EnumCancelledBy.RESTAURANT)
      expect(restaurantChoice).toEqual({
        cancelledBy: EnumCancelledBy.RESTAURANT,
        chargeEffect: 'ADDED',
        amount: 550,
        currencyCode: 'EUR',
        refusal: null,
      })

      // 2. Applying the correction writes a PartnerCharge of 550 and an event naming 550.
      const result = await runAsAdmin(admin.id, () =>
        chargeCorrectionService.correct(
          delivery.id,
          {
            from: EnumCancelledBy.CUSTOMER,
            to: EnumCancelledBy.RESTAURANT,
            chargeEffect: 'ADDED',
            reason: 'Restaurant cancelled after pickup',
          },
          admin
        )
      )
      expect(result).toEqual({ cancelledBy: EnumCancelledBy.RESTAURANT, chargeEffect: 'ADDED' })

      const charges = await prisma.partnerCharge.findMany({ where: { deliveryId: delivery.id } })
      expect(charges).toHaveLength(1)
      expect(charges[0]).toMatchObject({
        partnerId: delivery.partnerId,
        deliveryId: delivery.id,
        cancellationOf: delivery.id,
        amount: 550,
        currencyCode: 'EUR',
        reason: EnumPartnerChargeReason.CANCELLATION,
        waivedAt: null,
      })

      const correctionEvents = await prisma.deliveryEvent.findMany({
        where: { deliveryId: delivery.id, type: EnumDeliveryEventType.CANCELLATION_CORRECTED },
      })
      expect(correctionEvents).toHaveLength(1)
      expect(correctionEvents[0]).toMatchObject({
        type: EnumDeliveryEventType.CANCELLATION_CORRECTED,
        actor: EnumEventActor.ADMIN,
        adminUserId: admin.id,
        oldStatus: null,
        newStatus: null,
        messageCode: 'CANCELLATION_CORRECTED_CHARGE_ADDED',
        messageParams: {
          from: 'CUSTOMER',
          to: 'RESTAURANT',
          amount: 550,
          currency: 'EUR',
          chargeId: charges[0]!.id,
          note: 'Restaurant cancelled after pickup',
        },
      })
      expect(correctionEvents[0]!.message).toContain('550 EUR (cents)')

      // 3. Rider pay is never touched by a correction.
      const compsAfter = await prisma.courierCompensation.findMany({ where: { deliveryId: delivery.id } })
      expect(compsAfter).toEqual([compBefore])
    })

    it('CUSTOMER cancel whose pay has not been written yet, corrected to RESTAURANT, then real settleCancellation: rider gets 600, charge is 650, one charge only, and settling again changes nothing', async () => {
      const { prisma, chargeCorrectionService, deliveryEventService } = buildServices()
      const admin = await addAdminUser('eleni@coop.gr', 'Eleni')
      const rider = await addRider(prisma)

      // Spec worked example: base 200 + distance 300 = 500, 20% weather supplement = 100, co-op fee 50, price 650.
      const supplement = await addWeatherSupplement(prisma, {
        weather: EnumHarshWeather.RAIN,
        percent: 20,
      })
      const quote = await addQuote(prisma, {
        baseFee: 200,
        distanceFee: 300,
        weatherPercent: 20,
        weatherFee: 100,
        weatherSupplementId: supplement.id,
        quoteRangeFrom: 650,
        quoteRangeTo: 650,
      })
      // Inline pay failed at cancel time, so neither CourierCompensation nor COURIER_PAID_FOR_CANCELLATION exists yet.
      const delivery = await addDelivery(prisma, {
        deliveryQuoteId: quote.id,
        status: EnumDeliveryStatus.CANCELED,
        cancelledBy: EnumCancelledBy.CUSTOMER,
        cancelledFromStatus: EnumDeliveryStatus.PICKED_UP,
        cancelledAt: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000),
        cancellationPayoutPolicy: 'FULL_COMPENSATION',
        courierId: rider.id,
        totalCompensation: 600,
        totalCost: 650,
        currencyCode: 'EUR',
      })

      // 1. Preview shows full 650 because the rider has not been paid yet.
      const preview = await chargeCorrectionService.previewCorrection(delivery.id)
      expect(preview.choices.find((c) => c.cancelledBy === EnumCancelledBy.RESTAURANT)).toEqual({
        cancelledBy: EnumCancelledBy.RESTAURANT,
        chargeEffect: 'ADDED',
        amount: 650,
        currencyCode: 'EUR',
        refusal: null,
      })

      // 2. Correction to RESTAURANT writes one PartnerCharge of 650 and an event naming 650.
      const corrected = await runAsAdmin(admin.id, () =>
        chargeCorrectionService.correct(
          delivery.id,
          {
            from: EnumCancelledBy.CUSTOMER,
            to: EnumCancelledBy.RESTAURANT,
            chargeEffect: 'ADDED',
            reason: 'Restaurant cancelled, pay pending',
          },
          admin
        )
      )
      expect(corrected).toEqual({ cancelledBy: EnumCancelledBy.RESTAURANT, chargeEffect: 'ADDED' })

      const chargesAfterCorrect = await prisma.partnerCharge.findMany({ where: { deliveryId: delivery.id } })
      expect(chargesAfterCorrect).toHaveLength(1)
      expect(chargesAfterCorrect[0]).toMatchObject({
        amount: 650,
        reason: EnumPartnerChargeReason.CANCELLATION,
        cancellationOf: delivery.id,
        waivedAt: null,
      })
      const correctionEvent = await prisma.deliveryEvent.findFirstOrThrow({
        where: { deliveryId: delivery.id, type: EnumDeliveryEventType.CANCELLATION_CORRECTED },
      })
      expect(correctionEvent).toMatchObject({
        messageCode: 'CANCELLATION_CORRECTED_CHARGE_ADDED',
        messageParams: expect.objectContaining({ amount: 650, chargeId: chargesAfterCorrect[0]!.id }),
      })

      // 3. Real settleCancellation runs later (e.g. sweep): pays the rider 600 (with 100 weatherCents) and keeps the one 650 charge.
      await deliveryEventService.settleCancellation(delivery.id)

      const compsAfterSettle = await prisma.courierCompensation.findMany({ where: { deliveryId: delivery.id } })
      expect(compsAfterSettle).toHaveLength(1)
      expect(compsAfterSettle[0]).toMatchObject({
        deliveryId: delivery.id,
        courierId: rider.id,
        amount: 600,
        currencyCode: 'EUR',
        reason: EnumCourierCompensationReason.CANCELLATION,
        cancellationOf: delivery.id,
      })

      const paidEventsAfterSettle = await prisma.deliveryEvent.findMany({
        where: { deliveryId: delivery.id, type: EnumDeliveryEventType.COURIER_PAID_FOR_CANCELLATION },
      })
      expect(paidEventsAfterSettle).toHaveLength(1)
      expect(paidEventsAfterSettle[0]).toMatchObject({
        type: EnumDeliveryEventType.COURIER_PAID_FOR_CANCELLATION,
        messageParams: expect.objectContaining({ amount: 600, weatherCents: 100 }),
      })

      const chargesAfterSettle = await prisma.partnerCharge.findMany({ where: { deliveryId: delivery.id } })
      expect(chargesAfterSettle).toHaveLength(1)
      expect(chargesAfterSettle[0]!.amount).toBe(650)

      // 4. Settling again is completely idempotent: no row in any table changes.
      const eventsBeforeSecondSettle = await prisma.deliveryEvent.findMany({
        where: { deliveryId: delivery.id },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      })

      await deliveryEventService.settleCancellation(delivery.id)

      expect(await prisma.courierCompensation.findMany({ where: { deliveryId: delivery.id } })).toEqual(
        compsAfterSettle
      )
      expect(await prisma.partnerCharge.findMany({ where: { deliveryId: delivery.id } })).toEqual(chargesAfterSettle)
      expect(
        await prisma.deliveryEvent.findMany({
          where: { deliveryId: delivery.id },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        })
      ).toEqual(eventsBeforeSecondSettle)
    })

    it('CUSTOMER -> RESTAURANT when rider was already paid with part of the supplement (weatherCents > 0) charges full 650', async () => {
      const { prisma, chargeCorrectionService } = buildServices()
      const admin = await addAdminUser('maria@coop.gr', 'Maria')
      const rider = await addRider(prisma)

      const supplement = await addWeatherSupplement(prisma, {
        weather: EnumHarshWeather.WIND,
        percent: 20,
      })
      const quote = await addQuote(prisma, {
        baseFee: 200,
        distanceFee: 300,
        weatherPercent: 20,
        weatherFee: 100,
        weatherSupplementId: supplement.id,
        quoteRangeFrom: 650,
        quoteRangeTo: 650,
      })
      const delivery = await addDelivery(prisma, {
        deliveryQuoteId: quote.id,
        status: EnumDeliveryStatus.CANCELED,
        cancelledBy: EnumCancelledBy.CUSTOMER,
        cancelledFromStatus: EnumDeliveryStatus.PICKED_UP,
        cancelledAt: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000),
        courierId: rider.id,
        totalCompensation: 600,
        totalCost: 650,
        currencyCode: 'EUR',
      })
      await addCompensation(prisma, {
        deliveryId: delivery.id,
        courierId: rider.id,
        amount: 300,
        currencyCode: 'EUR',
        reason: EnumCourierCompensationReason.CANCELLATION,
        cancellationOf: delivery.id,
      })
      // 50% policy paid 50 cents of the 100-cent supplement; charge still keeps the full 650 price.
      await addEvent(prisma, {
        deliveryId: delivery.id,
        courierId: rider.id,
        type: EnumDeliveryEventType.COURIER_PAID_FOR_CANCELLATION,
        actor: EnumEventActor.SYSTEM,
        oldStatus: EnumDeliveryStatus.CANCELED,
        newStatus: EnumDeliveryStatus.CANCELED,
        messageCode: 'COURIER_PAID_FOR_CANCELLATION',
        messageParams: { amount: 300, currency: 'EUR', policy: 'HALF_COMPENSATION', weatherCents: 50 },
      })

      const preview = await chargeCorrectionService.previewCorrection(delivery.id)
      expect(preview.choices.find((c) => c.cancelledBy === EnumCancelledBy.RESTAURANT)?.amount).toBe(650)

      await runAsAdmin(admin.id, () =>
        chargeCorrectionService.correct(
          delivery.id,
          { from: EnumCancelledBy.CUSTOMER, to: EnumCancelledBy.RESTAURANT, chargeEffect: 'ADDED', reason: 'Rest' },
          admin
        )
      )

      const charges = await prisma.partnerCharge.findMany({ where: { deliveryId: delivery.id } })
      expect(charges).toHaveLength(1)
      expect(charges[0]!.amount).toBe(650)
      const correctionEvent = await prisma.deliveryEvent.findFirstOrThrow({
        where: { deliveryId: delivery.id, type: EnumDeliveryEventType.CANCELLATION_CORRECTED },
      })
      expect(correctionEvent.messageParams).toMatchObject({ amount: 650, chargeId: charges[0]!.id })
    })

    it('WAIVED and PUT_BACK on a real harsh weather quote keep the charge own amount (650) and leave rider pay untouched', async () => {
      const { prisma, chargeCorrectionService } = buildServices()
      const admin = await addAdminUser('nikos@coop.gr', 'Nikos')
      const rider = await addRider(prisma)

      const supplement = await addWeatherSupplement(prisma, {
        weather: EnumHarshWeather.WIND,
        percent: 20,
      })
      const quote = await addQuote(prisma, {
        baseFee: 200,
        distanceFee: 300,
        weatherPercent: 20,
        weatherFee: 100,
        weatherSupplementId: supplement.id,
        quoteRangeFrom: 650,
        quoteRangeTo: 650,
      })
      const delivery = await addDelivery(prisma, {
        deliveryQuoteId: quote.id,
        status: EnumDeliveryStatus.CANCELED,
        cancelledBy: EnumCancelledBy.RESTAURANT,
        cancelledFromStatus: EnumDeliveryStatus.ACCEPTED,
        cancelledAt: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000),
        courierId: rider.id,
        totalCompensation: 600,
        totalCost: 650,
        currencyCode: 'EUR',
      })
      // Restaurant originally cancelled, so charge was the full 650 and rider got 600.
      const charge = await prisma.partnerCharge.create({
        data: {
          partnerId: delivery.partnerId!,
          deliveryId: delivery.id,
          cancellationOf: delivery.id,
          amount: 650,
          currencyCode: 'EUR',
          reason: EnumPartnerChargeReason.CANCELLATION,
        },
      })
      const compBefore = await addCompensation(prisma, {
        deliveryId: delivery.id,
        courierId: rider.id,
        amount: 600,
        currencyCode: 'EUR',
        reason: EnumCourierCompensationReason.CANCELLATION,
        cancellationOf: delivery.id,
      })

      // 1. RESTAURANT -> CUSTOMER waives the 650 charge (not 550).
      const previewWaive = await chargeCorrectionService.previewCorrection(delivery.id)
      expect(previewWaive.choices.find((c) => c.cancelledBy === EnumCancelledBy.CUSTOMER)).toEqual({
        cancelledBy: EnumCancelledBy.CUSTOMER,
        chargeEffect: 'WAIVED',
        amount: 650,
        currencyCode: 'EUR',
        refusal: null,
      })
      await runAsAdmin(admin.id, () =>
        chargeCorrectionService.correct(
          delivery.id,
          {
            from: EnumCancelledBy.RESTAURANT,
            to: EnumCancelledBy.CUSTOMER,
            chargeEffect: 'WAIVED',
            reason: 'Customer',
          },
          admin
        )
      )

      // 2. CUSTOMER -> RESTAURANT puts back the same 650 charge (not 550).
      const previewPutBack = await chargeCorrectionService.previewCorrection(delivery.id)
      expect(previewPutBack.choices.find((c) => c.cancelledBy === EnumCancelledBy.RESTAURANT)).toEqual({
        cancelledBy: EnumCancelledBy.RESTAURANT,
        chargeEffect: 'PUT_BACK',
        amount: 650,
        currencyCode: 'EUR',
        refusal: null,
      })
      await runAsAdmin(admin.id, () =>
        chargeCorrectionService.correct(
          delivery.id,
          { from: EnumCancelledBy.CUSTOMER, to: EnumCancelledBy.RESTAURANT, chargeEffect: 'PUT_BACK', reason: 'Back' },
          admin
        )
      )

      const storedCharge = await prisma.partnerCharge.findUniqueOrThrow({ where: { id: charge.id } })
      expect(storedCharge.amount).toBe(650)
      expect(storedCharge.waivedAt).toBeNull()

      const events = await prisma.deliveryEvent.findMany({
        where: { deliveryId: delivery.id },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      })
      expect(events).toHaveLength(2)
      expect(events[0]).toMatchObject({
        messageCode: 'CANCELLATION_CORRECTED_CHARGE_WAIVED',
        messageParams: expect.objectContaining({ amount: 650, chargeId: charge.id }),
      })
      expect(events[1]).toMatchObject({
        messageCode: 'CANCELLATION_CORRECTED_CHARGE_PUT_BACK',
        messageParams: expect.objectContaining({ amount: 650, chargeId: charge.id }),
      })

      // Rider pay is still 600, byte-for-byte identical.
      const compsAfter = await prisma.courierCompensation.findMany({ where: { deliveryId: delivery.id } })
      expect(compsAfter).toEqual([compBefore])
    })

    it('order with no harsh weather supplement (weatherFee 0) charges full totalCost (550)', async () => {
      const { prisma, chargeCorrectionService } = buildServices()
      const admin = await addAdminUser()
      const quote = await addQuote(prisma, {
        baseFee: 200,
        distanceFee: 300,
        weatherPercent: 0,
        weatherFee: 0,
        weatherSupplementId: null,
        quoteRangeFrom: 550,
        quoteRangeTo: 550,
      })
      const delivery = await addDelivery(prisma, {
        deliveryQuoteId: quote.id,
        status: EnumDeliveryStatus.CANCELED,
        cancelledBy: EnumCancelledBy.COOP,
        cancelledFromStatus: EnumDeliveryStatus.ACCEPTED,
        cancelledAt: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000),
        totalCost: 550,
        currencyCode: 'EUR',
      })

      const preview = await chargeCorrectionService.previewCorrection(delivery.id)
      expect(preview.choices.find((c) => c.cancelledBy === EnumCancelledBy.RESTAURANT)?.amount).toBe(550)

      await chargeCorrectionService.correct(
        delivery.id,
        { from: EnumCancelledBy.COOP, to: EnumCancelledBy.RESTAURANT, chargeEffect: 'ADDED', reason: 'Kitchen closed' },
        admin
      )

      const charges = await prisma.partnerCharge.findMany({ where: { deliveryId: delivery.id } })
      expect(charges).toHaveLength(1)
      expect(charges[0]!.amount).toBe(550)
    })
  })
})

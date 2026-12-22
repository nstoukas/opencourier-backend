import { ConflictException, Logger } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { EventEmitter2 } from '@nestjs/event-emitter'
import {
  EnumCourierCompensationReason,
  EnumCourierStatus,
  EnumDeliveryEventType,
  EnumDeliveryStatus,
  EnumEventActor,
  EnumFoodOutcome,
  EnumRemovalRequestStatus,
} from '@prisma/types'
import { freshDatabase } from 'src/persistence/test-database.spec'
import { addDelivery, addEvent, addQuote, addRemovalRequest, addRider } from 'src/persistence/test-rows.spec'
import { DeliveryRepository } from 'src/persistence/repositories/delivery.repository'
import { DeliveryEventRepository } from 'src/persistence/repositories/delivery-event.repository'
import { CourierRepository } from 'src/persistence/repositories/courier.repository'
import { CourierCompensationRepository } from 'src/persistence/repositories/courier-compensation.repository'
import { RemovalRequestRepository } from 'src/persistence/repositories/removal-request.repository'
import { DeliveryDomainService } from './delivery.domain.service'
import { DeliveryEventService } from 'src/services/delivery-event/delivery-event.service'
import { CancelledJobsCourierService } from 'src/rest-api/delivery/courier/cancelled-jobs.courier.service'
import { CancellationSweepService } from 'src/services/cancellation/cancellation-sweep.service'
import { CacheService } from 'src/services/cache/cache.service'
import { ConfigDomainService } from '../config/config.domain.service'
import { WebsocketDispatcher } from 'src/services/websocket/models/WebsocketDispatcher'
import { OfferPushService } from 'src/services/pushNotification/offer-push.service'
import { TaskBusScheduler } from 'src/services/taskBus/models/TaskBusScheduler'
import { TaskBusService } from 'src/services/taskBus/taskBus.service'
import { PartnerWebhookService } from 'src/services/partner-webhooks/partner-webhooks.service'
import { DeliveryMatchingService } from 'src/services/delivery-matching/delivery-matching.service'
import { DeliveryCalculationService } from 'src/services/delivery-calculation/delivery-calculation.service'
import { BullMQService } from 'src/integrations/bullMQ/bullMQ.service'
import { FOOD_ALREADY_RECORDED_MESSAGE } from 'src/errors'

// Spec 0081 (AC-1, AC-3, AC-4, AC-8, edge cases): real Postgres tests for concurrent food-outcome
// races, the 40-day-old payout retry sweep, and afterEventSaved side effects (closing an open
// removal request and erasing an Offline free rider's position).
describe('Spec 0081 food-outcome races, sweep and after-save side effects on real Postgres', () => {
  const database = freshDatabase()

  const admin1 = { id: 'admin-db-1', email: 'nikos@coop.gr', username: 'nikos-dispatch' }
  const admin2 = { id: 'admin-db-2', email: 'eleni@coop.gr', username: 'eleni-dispatch' }

  // Wires the real repositories and real domain/event/courier/sweep services against this test's
  // fresh Postgres database, stubbing only non-DB collaborators (sockets, push, Redis, BullMQ).
  function buildServices(returnTripPayPercent = 50) {
    const { prisma } = database
    const deliveryRepository = new DeliveryRepository(prisma)
    const deliveryEventRepository = new DeliveryEventRepository(prisma)
    const courierRepository = new CourierRepository(prisma)
    const courierCompensationRepository = new CourierCompensationRepository(prisma)
    const removalRequestRepository = new RemovalRequestRepository(prisma)

    const bullMQService = {
      addJob: jest.fn(),
      addRepeatableJob: jest.fn().mockResolvedValue(undefined),
      removeDelayedJobsWithIdPrefix: jest.fn(),
    } as unknown as BullMQService
    const taskBusService = {
      registerTaskHandler: jest.fn(),
    } as unknown as TaskBusService

    const deliveryEventService = new DeliveryEventService(
      { get: jest.fn() } as unknown as ConfigService,
      { sendFoodOutcomeByDispatch: jest.fn().mockResolvedValue(undefined) } as unknown as WebsocketDispatcher,
      courierRepository,
      deliveryRepository,
      deliveryEventRepository,
      { scheduleTask: jest.fn() } as unknown as TaskBusScheduler,
      taskBusService,
      { recordStatusChange: jest.fn().mockResolvedValue(undefined) } as unknown as PartnerWebhookService,
      {} as unknown as DeliveryMatchingService,
      {} as unknown as DeliveryCalculationService,
      bullMQService,
      {
        instanceConfig: {
          getOfferExpiryEnabled: jest.fn().mockResolvedValue(false),
          getOfferTimingEnabled: jest.fn().mockResolvedValue(false),
          getReturnTripPayPercent: jest.fn(async () => returnTripPayPercent),
        },
      } as unknown as ConfigDomainService,
      { getOrDefault: jest.fn().mockResolvedValue([]), save: jest.fn() } as unknown as CacheService,
      { foodOutcomeByDispatch: jest.fn() } as unknown as OfferPushService,
      { findOn: jest.fn().mockResolvedValue(null) } as any,
      { getRoute: jest.fn() } as any,
      courierCompensationRepository,
      {} as any,
      removalRequestRepository
    )

    const domainService = new DeliveryDomainService(
      deliveryRepository,
      { emit: jest.fn() } as unknown as EventEmitter2,
      {} as unknown as CacheService,
      deliveryEventService,
      courierRepository,
      courierCompensationRepository,
      {} as unknown as ConfigDomainService,
      { findById: jest.fn().mockResolvedValue(null) } as any
    )

    const cancelledJobsService = new CancelledJobsCourierService(
      deliveryRepository,
      deliveryEventService,
      deliveryEventRepository,
      courierCompensationRepository
    )

    const sweepService = new CancellationSweepService(
      deliveryRepository,
      deliveryEventService,
      bullMQService,
      taskBusService,
      removalRequestRepository,
      { sweepApprovedUnsettled: jest.fn().mockResolvedValue(undefined) } as any
    )

    return {
      prisma,
      deliveryRepository,
      deliveryEventRepository,
      courierRepository,
      courierCompensationRepository,
      removalRequestRepository,
      deliveryEventService,
      domainService,
      cancelledJobsService,
      sweepService,
    }
  }

  // Creates a delivery cancelled after pickup with a quote distanceFee of 320 cents (50% = 160 cents).
  async function seedCancelledAfterPickup(options: {
    cancelledAt: Date
    foodOutcome?: EnumFoodOutcome | null
    riderStatus?: EnumCourierStatus
    riderPosition?: { latitude: number; longitude: number }
  }) {
    const { prisma } = database
    const rider = await addRider(prisma, {
      status: options.riderStatus ?? EnumCourierStatus.ONLINE,
      position: options.riderPosition,
      currentLocationAt: options.riderPosition ? new Date() : null,
    })
    const quote = await addQuote(prisma, { distanceFee: 320 })
    const delivery = await addDelivery(prisma, {
      status: EnumDeliveryStatus.CANCELED,
      courierId: rider.id,
      deliveryQuoteId: quote.id,
      cancelledAt: options.cancelledAt,
      cancelledFromStatus: EnumDeliveryStatus.PICKED_UP,
      foodOutcome: options.foodOutcome ?? null,
      foodOutcomeAt: options.foodOutcome ? options.cancelledAt : null,
    })
    await addEvent(prisma, {
      deliveryId: delivery.id,
      type: EnumDeliveryEventType.CANCELED,
      actor: EnumEventActor.PARTNER,
      courierId: rider.id,
      oldStatus: EnumDeliveryStatus.PICKED_UP,
      newStatus: EnumDeliveryStatus.CANCELED,
      transitionSuccessful: true,
      occurredAt: options.cancelledAt,
      createdAt: options.cancelledAt,
    })
    return { rider, delivery }
  }

  afterEach(() => {
    jest.restoreAllMocks()
  })

  describe('AC-8: concurrent races against real Postgres conditional writes', () => {
    test('rider and admin both recording RETURNED concurrently: one succeeds, one gets 409, one event, one return trip award', async () => {
      const { prisma, domainService, cancelledJobsService } = buildServices(50)
      const cancelledAt = new Date(Date.now() - 30 * 60 * 1000)
      const happenedAt = new Date(cancelledAt.getTime() + 10 * 60 * 1000)
      const { rider, delivery } = await seedCancelledAfterPickup({ cancelledAt })

      // Start both paths at the same instant over the same Postgres row.
      const results = await Promise.allSettled([
        cancelledJobsService.recordFoodOutcome(delivery.id, rider.id, {
          outcome: EnumFoodOutcome.RETURNED,
          note: 'Rider returned food',
        }),
        domainService.recordFoodOutcomeForRider(
          delivery.id,
          { outcome: EnumFoodOutcome.RETURNED, note: 'Admin recorded return', happenedAt },
          admin1
        ),
      ])

      const fulfilled = results.filter((r) => r.status === 'fulfilled')
      const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected')

      expect(fulfilled).toHaveLength(1)
      expect(rejected).toHaveLength(1)
      expect(rejected[0]!.reason).toBeInstanceOf(ConflictException)

      const updated = await prisma.delivery.findUniqueOrThrow({ where: { id: delivery.id } })
      expect(updated.foodOutcome).toBe(EnumFoodOutcome.RETURNED)

      const foodEvents = await prisma.deliveryEvent.findMany({
        where: {
          deliveryId: delivery.id,
          type: { in: [EnumDeliveryEventType.FOOD_RETURNED, EnumDeliveryEventType.FOOD_NOT_RETURNED] },
        },
      })
      expect(foodEvents).toHaveLength(1)
      expect(foodEvents[0]!.type).toBe(EnumDeliveryEventType.FOOD_RETURNED)

      const awards = await prisma.courierCompensation.findMany({
        where: { deliveryId: delivery.id, reason: EnumCourierCompensationReason.RETURN_TRIP },
      })
      expect(awards).toHaveLength(1)
      expect(awards[0]!.amount).toBe(160)
      expect(awards[0]!.returnOf).toBe(delivery.id)

      const paidEvents = await prisma.deliveryEvent.findMany({
        where: { deliveryId: delivery.id, type: EnumDeliveryEventType.COURIER_PAID_FOR_RETURN_TRIP },
      })
      expect(paidEvents).toHaveLength(1)
    })

    test('rider (NOT_RETURNED) and admin (RETURNED) racing concurrently: one succeeds, one gets 409, one event, and award only if RETURNED won', async () => {
      const { prisma, domainService, cancelledJobsService } = buildServices(50)
      const cancelledAt = new Date(Date.now() - 30 * 60 * 1000)
      const happenedAt = new Date(cancelledAt.getTime() + 10 * 60 * 1000)
      const { rider, delivery } = await seedCancelledAfterPickup({ cancelledAt })

      const results = await Promise.allSettled([
        cancelledJobsService.recordFoodOutcome(delivery.id, rider.id, {
          outcome: EnumFoodOutcome.NOT_RETURNED,
          note: 'Rider said restaurant discarded it',
        }),
        domainService.recordFoodOutcomeForRider(
          delivery.id,
          { outcome: EnumFoodOutcome.RETURNED, note: 'Admin recorded returned', happenedAt },
          admin1
        ),
      ])

      const fulfilled = results.filter((r) => r.status === 'fulfilled')
      const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected')

      expect(fulfilled).toHaveLength(1)
      expect(rejected).toHaveLength(1)
      expect(rejected[0]!.reason).toBeInstanceOf(ConflictException)

      const updated = await prisma.delivery.findUniqueOrThrow({ where: { id: delivery.id } })
      const foodEvents = await prisma.deliveryEvent.findMany({
        where: {
          deliveryId: delivery.id,
          type: { in: [EnumDeliveryEventType.FOOD_RETURNED, EnumDeliveryEventType.FOOD_NOT_RETURNED] },
        },
      })
      const awards = await prisma.courierCompensation.findMany({
        where: { deliveryId: delivery.id, reason: EnumCourierCompensationReason.RETURN_TRIP },
      })
      const paidEvents = await prisma.deliveryEvent.findMany({
        where: { deliveryId: delivery.id, type: EnumDeliveryEventType.COURIER_PAID_FOR_RETURN_TRIP },
      })

      expect(foodEvents).toHaveLength(1)
      if (updated.foodOutcome === EnumFoodOutcome.RETURNED) {
        expect(foodEvents[0]!.type).toBe(EnumDeliveryEventType.FOOD_RETURNED)
        expect(awards).toHaveLength(1)
        expect(awards[0]!.amount).toBe(160)
        expect(paidEvents).toHaveLength(1)
      } else {
        expect(updated.foodOutcome).toBe(EnumFoodOutcome.NOT_RETURNED)
        expect(foodEvents[0]!.type).toBe(EnumDeliveryEventType.FOOD_NOT_RETURNED)
        expect(awards).toHaveLength(0)
        expect(paidEvents).toHaveLength(0)
      }
    })

    test('two admins correcting NOT_RETURNED -> RETURNED concurrently: one succeeds, one gets 409 FOOD_ALREADY_RECORDED, one FOOD_RETURNED event, one award', async () => {
      const { prisma, domainService } = buildServices(50)
      const cancelledAt = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000)
      const { rider, delivery } = await seedCancelledAfterPickup({
        cancelledAt,
        foodOutcome: EnumFoodOutcome.NOT_RETURNED,
      })
      await addEvent(prisma, {
        deliveryId: delivery.id,
        type: EnumDeliveryEventType.FOOD_NOT_RETURNED,
        actor: EnumEventActor.COURIER,
        courierId: rider.id,
        oldStatus: EnumDeliveryStatus.CANCELED,
        newStatus: EnumDeliveryStatus.CANCELED,
        transitionSuccessful: true,
        occurredAt: cancelledAt,
        createdAt: cancelledAt,
      })

      const results = await Promise.allSettled([
        domainService.recordFoodOutcomeForRider(
          delivery.id,
          { outcome: EnumFoodOutcome.RETURNED, note: 'Admin 1 correction', replaces: 'NOT_RETURNED' },
          admin1
        ),
        domainService.recordFoodOutcomeForRider(
          delivery.id,
          { outcome: EnumFoodOutcome.RETURNED, note: 'Admin 2 correction', replaces: 'NOT_RETURNED' },
          admin2
        ),
      ])

      const fulfilled = results.filter((r) => r.status === 'fulfilled')
      const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected')

      expect(fulfilled).toHaveLength(1)
      expect(rejected).toHaveLength(1)
      expect(rejected[0]!.reason).toBeInstanceOf(ConflictException)
      expect((rejected[0]!.reason as ConflictException).message).toBe(FOOD_ALREADY_RECORDED_MESSAGE)

      const updated = await prisma.delivery.findUniqueOrThrow({ where: { id: delivery.id } })
      expect(updated.foodOutcome).toBe(EnumFoodOutcome.RETURNED)

      const returnedEvents = await prisma.deliveryEvent.findMany({
        where: { deliveryId: delivery.id, type: EnumDeliveryEventType.FOOD_RETURNED },
      })
      expect(returnedEvents).toHaveLength(1)

      const awards = await prisma.courierCompensation.findMany({
        where: { deliveryId: delivery.id, reason: EnumCourierCompensationReason.RETURN_TRIP },
      })
      expect(awards).toHaveLength(1)
      expect(awards[0]!.amount).toBe(160)

      const paidEvents = await prisma.deliveryEvent.findMany({
        where: { deliveryId: delivery.id, type: EnumDeliveryEventType.COURIER_PAID_FOR_RETURN_TRIP },
      })
      expect(paidEvents).toHaveLength(1)
    })
  })

  describe('AC-1, AC-3, AC-4: real CancellationSweepService retries a failed payout on a 40-day-old cancelled delivery', () => {
    test('finds the 40-day-old delivery by foodOutcomeAt, pays one row with one event, and a second sweep pays nothing', async () => {
      jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined)
      const { prisma, courierCompensationRepository, deliveryEventService, domainService, sweepService } =
        buildServices(50)

      const fortyDaysAgo = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000)
      const happenedAt = new Date(fortyDaysAgo.getTime() + 20 * 60 * 1000)
      const { rider, delivery } = await seedCancelledAfterPickup({ cancelledAt: fortyDaysAgo })

      // Make the inline payout fail once when the admin records RETURNED.
      jest
        .spyOn(courierCompensationRepository, 'create')
        .mockRejectedValueOnce(new Error('Transient payout write error'))

      const beforeRecord = Date.now()
      const recorded = await domainService.recordFoodOutcomeForRider(
        delivery.id,
        { outcome: EnumFoodOutcome.RETURNED, note: 'Recorded 40 days later', happenedAt },
        admin1
      )
      const afterRecord = Date.now()

      // AC-3: foodOutcomeAt is server now (not 40 days ago), and inline payout failure leaves 0 awards.
      expect(recorded.foodOutcome).toBe(EnumFoodOutcome.RETURNED)
      expect(recorded.foodOutcomeAt).not.toBeNull()
      expect(recorded.foodOutcomeAt!.getTime()).toBeGreaterThanOrEqual(beforeRecord - 1_000)
      expect(recorded.foodOutcomeAt!.getTime()).toBeLessThanOrEqual(afterRecord + 1_000)
      expect(
        await prisma.courierCompensation.count({
          where: { deliveryId: delivery.id, reason: EnumCourierCompensationReason.RETURN_TRIP },
        })
      ).toBe(0)

      // First sweep 2 minutes later (past the 1-minute inline margin, inside the 24-hour window).
      await sweepService.sweep(new Date(afterRecord + 2 * 60 * 1000))

      const awardsAfterFirst = await prisma.courierCompensation.findMany({
        where: { deliveryId: delivery.id, reason: EnumCourierCompensationReason.RETURN_TRIP },
      })
      expect(awardsAfterFirst).toHaveLength(1)
      expect(awardsAfterFirst[0]).toMatchObject({
        deliveryId: delivery.id,
        courierId: rider.id,
        amount: 160,
        reason: EnumCourierCompensationReason.RETURN_TRIP,
        returnOf: delivery.id,
      })

      const paidEventsAfterFirst = await prisma.deliveryEvent.findMany({
        where: { deliveryId: delivery.id, type: EnumDeliveryEventType.COURIER_PAID_FOR_RETURN_TRIP },
      })
      expect(paidEventsAfterFirst).toHaveLength(1)

      // Second sweep 3 minutes later: finds nothing and calls settleReturnTrip 0 times.
      const settleSpy = jest.spyOn(deliveryEventService, 'settleReturnTrip')
      await sweepService.sweep(new Date(afterRecord + 3 * 60 * 1000))

      expect(settleSpy).not.toHaveBeenCalled()
      expect(
        await prisma.courierCompensation.count({
          where: { deliveryId: delivery.id, reason: EnumCourierCompensationReason.RETURN_TRIP },
        })
      ).toBe(1)
      expect(
        await prisma.deliveryEvent.count({
          where: { deliveryId: delivery.id, type: EnumDeliveryEventType.COURIER_PAID_FOR_RETURN_TRIP },
        })
      ).toBe(1)
    })
  })

  describe('Spec 0081 edge cases: after-save work closes an open removal request and clears an Offline free rider position', () => {
    test('closes an open removal request on the delivery and clears the position of an Offline rider with no active job', async () => {
      const { prisma, domainService } = buildServices(50)
      const cancelledAt = new Date(Date.now() - 2 * 60 * 60 * 1000)

      // The cancelled delivery's rider is OFFLINE, holds no active delivery, and still has a stored position.
      const { rider, delivery } = await seedCancelledAfterPickup({
        cancelledAt,
        riderStatus: EnumCourierStatus.OFFLINE,
        riderPosition: { latitude: 39.3612, longitude: 22.9425 },
      })

      // An open removal request still attached to this delivery.
      const openRemoval = await addRemovalRequest(prisma, {
        deliveryId: delivery.id,
        courierId: rider.id,
        status: EnumRemovalRequestStatus.OPEN,
        openFor: delivery.id,
      })

      // A second OFFLINE rider who DOES hold an ongoing job must keep their stored position.
      const busyOfflineRider = await addRider(prisma, {
        status: EnumCourierStatus.OFFLINE,
        position: { latitude: 39.37, longitude: 22.95 },
        currentLocationAt: new Date(),
      })
      await addDelivery(prisma, {
        status: EnumDeliveryStatus.ACCEPTED,
        courierId: busyOfflineRider.id,
      })

      await domainService.recordFoodOutcomeForRider(
        delivery.id,
        { outcome: EnumFoodOutcome.NOT_RETURNED, note: 'Discarded per store' },
        admin1
      )

      // Open removal request is now closed.
      const removalAfter = await prisma.deliveryRemovalRequest.findUniqueOrThrow({
        where: { id: openRemoval.id },
      })
      expect(removalAfter.status).toBe(EnumRemovalRequestStatus.CLOSED)
      expect(removalAfter.openFor).toBeNull()

      // Free Offline rider's stored position is erased; busy Offline rider keeps theirs.
      const [freeRiderPos] = await prisma.$queryRaw<
        Array<{ locationCleared: boolean; currentLocationAt: Date | null }>
      >`
        SELECT "currentLocation" IS NULL AS "locationCleared", "currentLocationAt"
        FROM "Courier"
        WHERE "id" = ${rider.id}
      `
      expect(freeRiderPos).toEqual({ locationCleared: true, currentLocationAt: null })

      const [busyRiderPos] = await prisma.$queryRaw<
        Array<{ locationCleared: boolean; currentLocationAt: Date | null }>
      >`
        SELECT "currentLocation" IS NULL AS "locationCleared", "currentLocationAt"
        FROM "Courier"
        WHERE "id" = ${busyOfflineRider.id}
      `
      expect(busyRiderPos?.locationCleared).toBe(false)
      expect(busyRiderPos?.currentLocationAt).not.toBeNull()
    })
  })
})

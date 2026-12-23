import { ConfigService } from '@nestjs/config'
import { ConflictException, Logger } from '@nestjs/common'
import {
  EnumCourierCompensationReason,
  EnumDeliveryEventType,
  EnumDeliveryStatus,
  EnumEventActor,
  EnumFoodOutcome,
} from '@prisma/types'
import { pairJobs } from 'src/domains/time-worked/worked-shifts'
import { freshDatabase } from 'src/persistence/test-database.spec'
import { addDelivery, addEvent, addQuote, addRider } from 'src/persistence/test-rows.spec'
import { DeliveryRepository } from 'src/persistence/repositories/delivery.repository'
import { DeliveryEventRepository } from 'src/persistence/repositories/delivery-event.repository'
import { CourierRepository } from 'src/persistence/repositories/courier.repository'
import { CourierCompensationRepository } from 'src/persistence/repositories/courier-compensation.repository'
import { RemovalRequestRepository } from 'src/persistence/repositories/removal-request.repository'
import { DeliveryEventService } from 'src/services/delivery-event/delivery-event.service'
import { CancelledJobsCourierService } from './cancelled-jobs.courier.service'

// Spec 0106 on a real Postgres: the rider's food answer and its event are one transaction.
describe("Spec 0106: the rider's food answer on real Postgres", () => {
  const database = freshDatabase()

  // Real repositories and services; only what is not the database (sockets, push, queues) is a stand in.
  function buildServices() {
    const { prisma } = database
    const deliveryRepository = new DeliveryRepository(prisma)
    const deliveryEventRepository = new DeliveryEventRepository(prisma)
    const courierCompensationRepository = new CourierCompensationRepository(prisma)

    const deliveryEventService = new DeliveryEventService(
      { get: jest.fn() } as unknown as ConfigService,
      {} as any,
      new CourierRepository(prisma),
      deliveryRepository,
      deliveryEventRepository,
      { scheduleTask: jest.fn() } as any,
      { registerTaskHandler: jest.fn() } as any,
      { recordStatusChange: jest.fn().mockResolvedValue(undefined) } as any,
      {} as any,
      {} as any,
      { addJob: jest.fn() } as any,
      { instanceConfig: { getReturnTripPayPercent: jest.fn().mockResolvedValue(50) } } as any,
      { getOrDefault: jest.fn().mockResolvedValue([]), save: jest.fn() } as any,
      {} as any,
      { findOn: jest.fn().mockResolvedValue(null) } as any,
      { getRoute: jest.fn() } as any,
      courierCompensationRepository,
      {} as any,
      new RemovalRequestRepository(prisma)
    )
    const service = new CancelledJobsCourierService(
      deliveryRepository,
      deliveryEventService,
      deliveryEventRepository,
      courierCompensationRepository
    )
    return { deliveryRepository, deliveryEventRepository, courierCompensationRepository, deliveryEventService, service }
  }

  // A job cancelled with the food already picked up. The quote's distance fee is 320 cents, so a return trip is 160.
  async function seed(status: EnumDeliveryStatus = EnumDeliveryStatus.CANCELED) {
    const { prisma } = database
    const rider = await addRider(prisma)
    const quote = await addQuote(prisma, { distanceFee: 320 })
    const delivery = await addDelivery(prisma, {
      status,
      courierId: rider.id,
      deliveryQuoteId: quote.id,
      cancelledAt: new Date(Date.now() - 30 * 60 * 1000),
      cancelledFromStatus: EnumDeliveryStatus.PICKED_UP,
    })
    return { riderId: rider.id, deliveryId: delivery.id }
  }

  // Everything an answer can leave behind.
  async function stored(deliveryId: string) {
    const { prisma } = database
    const delivery = await prisma.delivery.findUniqueOrThrow({ where: { id: deliveryId } })
    return {
      outcome: delivery.foodOutcome,
      outcomeAt: delivery.foodOutcomeAt,
      events: await prisma.deliveryEvent.findMany({
        where: {
          deliveryId,
          type: { in: [EnumDeliveryEventType.FOOD_RETURNED, EnumDeliveryEventType.FOOD_NOT_RETURNED] },
        },
      }),
      awards: await prisma.courierCompensation.findMany({
        where: { deliveryId, reason: EnumCourierCompensationReason.RETURN_TRIP },
      }),
    }
  }

  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined)
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  it('stores no answer and pays nothing when the event row cannot be saved, then a second tap works (AC-1, AC-2)', async () => {
    const { service, deliveryEventRepository } = buildServices()
    const { riderId, deliveryId } = await seed()
    jest.spyOn(deliveryEventRepository, 'create').mockRejectedValueOnce(new Error('the event row is refused'))
    const tap = () => service.recordFoodOutcome(deliveryId, riderId, { outcome: EnumFoodOutcome.RETURNED })

    await expect(tap()).rejects.toThrow('the event row is refused')
    expect(await stored(deliveryId)).toEqual({ outcome: null, outcomeAt: null, events: [], awards: [] })

    await expect(tap()).resolves.toMatchObject({ foodOutcome: EnumFoodOutcome.RETURNED })
    const after = await stored(deliveryId)
    expect(after.outcome).toBe(EnumFoodOutcome.RETURNED)
    expect(after.events).toHaveLength(1)
    expect(after.awards).toHaveLength(1)
  })

  it('goes on as after a success when the commit landed but its answer was lost (AC-3)', async () => {
    const { service, deliveryRepository } = buildServices()
    const { riderId, deliveryId } = await seed()
    const commit = deliveryRepository.inTransaction.bind(deliveryRepository)
    jest.spyOn(deliveryRepository, 'inTransaction').mockImplementationOnce(async (work) => {
      await commit(work)
      throw new Error('the answer was lost')
    })

    const answer = await service.recordFoodOutcome(deliveryId, riderId, { outcome: EnumFoodOutcome.RETURNED })

    expect(answer.foodOutcome).toBe(EnumFoodOutcome.RETURNED)
    const after = await stored(deliveryId)
    expect(after.events).toHaveLength(1)
    expect(after.awards.map((award) => award.amount)).toEqual([160])
  })

  it.each([
    [EnumFoodOutcome.RETURNED, EnumFoodOutcome.RETURNED],
    [EnumFoodOutcome.RETURNED, EnumFoodOutcome.NOT_RETURNED],
  ])('two answers at once (%s, %s): one is stored with one event, the other gets the 409 (AC-4)', async (a, b) => {
    const { service } = buildServices()
    const { riderId, deliveryId } = await seed()

    const results = await Promise.allSettled(
      [a, b].map((outcome) => service.recordFoodOutcome(deliveryId, riderId, { outcome, note: 'Tap' }))
    )

    const refused = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected')
    expect(refused).toHaveLength(1)
    expect(refused[0]!.reason).toEqual(new ConflictException('The food outcome is already recorded.'))
    const after = await stored(deliveryId)
    expect(after.events.map((event) => event.type)).toEqual([`FOOD_${after.outcome}`])
    expect(after.awards).toHaveLength(after.outcome === EnumFoodOutcome.RETURNED ? 1 : 0)
  })

  it('a payout that fails leaves the saved answer, and settling again pays it once (AC-5)', async () => {
    const { service, courierCompensationRepository, deliveryEventService } = buildServices()
    const { riderId, deliveryId } = await seed()
    jest.spyOn(courierCompensationRepository, 'create').mockRejectedValueOnce(new Error('payout failed'))

    await service.recordFoodOutcome(deliveryId, riderId, { outcome: EnumFoodOutcome.RETURNED })
    expect((await stored(deliveryId)).events).toHaveLength(1)
    expect((await stored(deliveryId)).awards).toHaveLength(0)

    // What the minute sweep does for a miss.
    await deliveryEventService.settleReturnTrip(deliveryId)
    await deliveryEventService.settleReturnTrip(deliveryId)
    expect((await stored(deliveryId)).awards).toHaveLength(1)
  })

  it.each([EnumDeliveryStatus.CANCELED, EnumDeliveryStatus.FAILED])(
    'the event row names the rider, keeps the status %s and is stamped with the tap (AC-6, AC-7)',
    async (status) => {
      const { service } = buildServices()
      const { riderId, deliveryId } = await seed(status)

      const before = Date.now()
      await service.recordFoodOutcome(deliveryId, riderId, { outcome: EnumFoodOutcome.RETURNED })
      const after = Date.now()

      const { events, outcomeAt } = await stored(deliveryId)
      expect(events[0]).toMatchObject({
        actor: EnumEventActor.COURIER,
        courierId: riderId,
        message: 'Food returned to the restaurant',
        messageCode: 'FOOD_RETURNED',
        oldStatus: status,
        newStatus: status,
        transitionSuccessful: true,
      })
      for (const time of [outcomeAt!, events[0]!.occurredAt ?? events[0]!.createdAt]) {
        expect(time.getTime()).toBeGreaterThanOrEqual(before - 1000)
        expect(time.getTime()).toBeLessThanOrEqual(after + 1000)
      }
    }
  )

  // ---- AC-7: when the job ends ----

  const HOUR_MS = 60 * 60 * 1000

  // Yesterday evening's job, answered now: accepted and picked up, then cancelled 12 hours ago. The CANCELED event's time
  // is a minute before the delivery's cancelledAt, so a test can tell which of the two was used.
  async function seedLastNight({ withCancelEvent }: { withCancelEvent: boolean }) {
    const { prisma } = database
    const now = Date.now()
    const acceptedAt = new Date(now - 13 * HOUR_MS)
    const pickedUpAt = new Date(now - 12.5 * HOUR_MS)
    const canceledEventAt = new Date(now - 12 * HOUR_MS - 60 * 1000)
    const cancelledAt = new Date(now - 12 * HOUR_MS)

    const rider = await addRider(prisma)
    const delivery = await addDelivery(prisma, {
      status: EnumDeliveryStatus.CANCELED,
      courierId: rider.id,
      cancelledAt,
      cancelledFromStatus: EnumDeliveryStatus.PICKED_UP,
    })
    const step = { deliveryId: delivery.id }
    await addEvent(prisma, {
      ...step,
      type: EnumDeliveryEventType.ACCEPTED,
      courierId: rider.id,
      occurredAt: acceptedAt,
      createdAt: acceptedAt,
    })
    await addEvent(prisma, {
      ...step,
      type: EnumDeliveryEventType.PICKED_UP,
      occurredAt: pickedUpAt,
      createdAt: pickedUpAt,
    })
    if (withCancelEvent) {
      await addEvent(prisma, {
        ...step,
        type: EnumDeliveryEventType.CANCELED,
        oldStatus: EnumDeliveryStatus.PICKED_UP,
        occurredAt: canceledEventAt,
        createdAt: cancelledAt,
      })
      // A later cancel that did not take: only a successful one counts.
      await addEvent(prisma, {
        ...step,
        type: EnumDeliveryEventType.CANCELED,
        transitionSuccessful: false,
        occurredAt: new Date(now - HOUR_MS),
        createdAt: new Date(now - HOUR_MS),
      })
    }
    return { riderId: rider.id, deliveryId: delivery.id, acceptedAt, canceledEventAt, cancelledAt }
  }

  // The rider's job as time worked reads it: the stored successful events, through the real pairing.
  async function workedJob(riderId: string, deliveryId: string) {
    const { prisma } = database
    const events = await prisma.deliveryEvent.findMany({ where: { deliveryId, transitionSuccessful: true } })
    const delivery = await prisma.delivery.findUniqueOrThrow({ where: { id: deliveryId } })
    const jobs = pairJobs(riderId, events, [delivery], null)
    expect(jobs).toHaveLength(1)
    return jobs[0]!
  }

  it.each([
    ["the CANCELED event's time", true],
    ['cancelledAt, with no CANCELED event', false],
  ])(
    'Not returned answered the next morning: the event row and the job end at %s (AC-7)',
    async (_, withCancelEvent) => {
      const { service } = buildServices()
      const seeded = await seedLastNight({ withCancelEvent })
      const expected = withCancelEvent ? seeded.canceledEventAt : seeded.cancelledAt

      const before = Date.now()
      await service.recordFoodOutcome(seeded.deliveryId, seeded.riderId, {
        outcome: EnumFoodOutcome.NOT_RETURNED,
        note: 'Customer took it',
      })
      const after = Date.now()

      const { events, outcomeAt } = await stored(seeded.deliveryId)
      expect(events).toHaveLength(1)
      expect(events[0]!.occurredAt).toEqual(expected)
      // The answer itself, and the row, are still from this morning.
      for (const time of [outcomeAt!, events[0]!.createdAt]) {
        expect(time.getTime()).toBeGreaterThanOrEqual(before - 1000)
        expect(time.getTime()).toBeLessThanOrEqual(after + 1000)
      }

      const job = await workedJob(seeded.riderId, seeded.deliveryId)
      expect(job.start).toBe(seeded.acceptedAt.getTime())
      expect(job.end).toBe(expected.getTime())
      expect(job.cancelledAfterPickup).toBe(true)
    }
  )

  it.each([
    ['with', true],
    ['without', false],
  ])(
    'Returned answered the next morning, %s a CANCELED event: the job ends at the tap (AC-7)',
    async (_, withCancelEvent) => {
      const { service } = buildServices()
      const seeded = await seedLastNight({ withCancelEvent })

      const before = Date.now()
      await service.recordFoodOutcome(seeded.deliveryId, seeded.riderId, { outcome: EnumFoodOutcome.RETURNED })
      const after = Date.now()

      const { events } = await stored(seeded.deliveryId)
      const job = await workedJob(seeded.riderId, seeded.deliveryId)
      expect(job.end).toBe(events[0]!.occurredAt.getTime())
      expect(job.end).toBeGreaterThanOrEqual(before - 1000)
      expect(job.end).toBeLessThanOrEqual(after + 1000)
    }
  )

  it('saves a note holding a NUL and half an emoji without them (AC-9)', async () => {
    const { service } = buildServices()
    const { riderId, deliveryId } = await seed()

    await service.recordFoodOutcome(deliveryId, riderId, {
      outcome: EnumFoodOutcome.NOT_RETURNED,
      note: 'Gate\u0000 locked \uD83D',
    })

    const { outcome, events } = await stored(deliveryId)
    expect(outcome).toBe(EnumFoodOutcome.NOT_RETURNED)
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      message: 'Gate locked',
      messageCode: 'RIDER_NOTE',
      messageParams: { note: 'Gate locked' },
    })
  })
})

import { Logger } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import {
  EnumCourierCompensationReason,
  EnumDeliveryStatus,
  EnumDispatchStopReason,
  EnumHarshWeather,
} from '@prisma/types'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { BullMQService } from 'src/integrations/bullMQ/bullMQ.service'
import { CourierCompensationRepository } from 'src/persistence/repositories/courier-compensation.repository'
import { CourierRepository } from 'src/persistence/repositories/courier.repository'
import { DeliveryEventRepository } from 'src/persistence/repositories/delivery-event.repository'
import { DeliveryQuoteRepository } from 'src/persistence/repositories/delivery-quote.repository'
import { DeliveryRepository } from 'src/persistence/repositories/delivery.repository'
import { DispatchStopRepository } from 'src/persistence/repositories/dispatch-stop.repository'
import { PartnerChargeRepository } from 'src/persistence/repositories/partner-charge.repository'
import { RemovalRequestRepository } from 'src/persistence/repositories/removal-request.repository'
import { UserRepository } from 'src/persistence/repositories/user.repository'
import { WeatherSupplementRepository } from 'src/persistence/repositories/weather-supplement.repository'
import { freshDatabase } from 'src/persistence/test-database.spec'
import {
  addDelivery,
  addDispatchStop,
  addQuote,
  addRider,
  addUser,
  addWeatherSupplement,
  addWeatherSupplementEndChange,
} from 'src/persistence/test-rows.spec'
import { CacheService } from 'src/services/cache/cache.service'
import { DeliveryCalculationService } from 'src/services/delivery-calculation/delivery-calculation.service'
import { DeliveryEventService } from 'src/services/delivery-event/delivery-event.service'
import { DeliveryMatchingService } from 'src/services/delivery-matching/delivery-matching.service'
import { OsrmRoutingService } from 'src/services/osrm/osrm-routing.service'
import { PartnerWebhookService } from 'src/services/partner-webhooks/partner-webhooks.service'
import { OfferPushService } from 'src/services/pushNotification/offer-push.service'
import { TaskBusScheduler } from 'src/services/taskBus/models/TaskBusScheduler'
import { TaskBusService } from 'src/services/taskBus/taskBus.service'
import { WebsocketDispatcher } from 'src/services/websocket/models/WebsocketDispatcher'
import { DispatchStopNoticeService } from './dispatch-stop-notice.service'
import { DispatchStopService } from './dispatch-stop.service'

const MINUTE_MS = 60 * 1000
const HOUR_MS = 60 * MINUTE_MS

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

// Spec 0112 (AC-8): the harsh weather supplement and the dispatch stop do not affect each other.
// Starting and ending a dispatch stop on a real Postgres must leave any active WeatherSupplement row
// (and its end changes) byte-for-byte unchanged, and vice versa.
describe('Spec 0112 AC-8 on real Postgres: dispatch stop and harsh weather supplement do not affect each other', () => {
  const database = freshDatabase()

  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => {})
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {})
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  // Wires real repositories and real DispatchStopService + DeliveryEventService against Postgres; only outward
  // notices, BullMQ and matching after restart are stubbed.
  function buildServices() {
    const { prisma } = database
    const dispatchStopRepository = new DispatchStopRepository(prisma)
    const weatherSupplementRepository = new WeatherSupplementRepository(prisma)
    const deliveryRepository = new DeliveryRepository(prisma)
    const deliveryEventRepository = new DeliveryEventRepository(prisma)
    const deliveryQuoteRepository = new DeliveryQuoteRepository(prisma)
    const courierRepository = new CourierRepository(prisma)
    const courierCompensationRepository = new CourierCompensationRepository(prisma)
    const partnerChargeRepository = new PartnerChargeRepository(prisma)
    const removalRequestRepository = new RemovalRequestRepository(prisma)
    const userRepository = new UserRepository(prisma)

    const configDomainService = {
      instanceConfig: {
        getReassignmentPayoutPolicies: jest.fn().mockResolvedValue({ FULL_COMPENSATION: 100 }),
        getReassignmentPayoutDefaultPolicy: jest.fn().mockResolvedValue('FULL_COMPENSATION'),
        getWaitPayEnabled: jest.fn().mockResolvedValue(false),
      },
    } as unknown as ConfigDomainService

    const deliveryEventService = new DeliveryEventService(
      { get: jest.fn() } as unknown as ConfigService,
      {
        sendMessageToCourier: jest.fn().mockResolvedValue(undefined),
        sendMessageToAdmins: jest.fn().mockResolvedValue(undefined),
      } as unknown as WebsocketDispatcher,
      courierRepository,
      deliveryRepository,
      deliveryEventRepository,
      { scheduleTask: jest.fn(), cancelTask: jest.fn().mockResolvedValue(undefined) } as unknown as TaskBusScheduler,
      { registerTaskHandler: jest.fn() } as unknown as TaskBusService,
      { recordStatusChange: jest.fn().mockResolvedValue(undefined) } as unknown as PartnerWebhookService,
      {} as unknown as DeliveryMatchingService,
      {} as unknown as DeliveryCalculationService,
      { addJob: jest.fn(), addRepeatableJob: jest.fn(), removeJob: jest.fn() } as unknown as BullMQService,
      configDomainService,
      { getOrDefault: jest.fn().mockResolvedValue([]), save: jest.fn() } as unknown as CacheService,
      {} as unknown as OfferPushService,
      dispatchStopRepository,
      { getRoute: jest.fn() } as unknown as OsrmRoutingService,
      courierCompensationRepository,
      partnerChargeRepository,
      removalRequestRepository,
      undefined,
      undefined,
      undefined,
      undefined,
      deliveryQuoteRepository
    )

    // Stub only offerOrWait during endWork so matching after restart does not require full matcher/OSRM wiring.
    const offerOrWaitSpy = jest.spyOn(deliveryEventService, 'offerOrWait').mockResolvedValue(undefined)

    const dispatchStopNoticeService = {
      stopped: jest.fn().mockResolvedValue(0),
      restarted: jest.fn().mockResolvedValue(0),
    } as unknown as DispatchStopNoticeService

    const dispatchStopService = new DispatchStopService(
      dispatchStopRepository,
      deliveryRepository,
      deliveryEventService,
      configDomainService,
      { addRepeatableJob: jest.fn().mockResolvedValue(undefined) } as unknown as BullMQService,
      { registerTaskHandler: jest.fn() } as unknown as TaskBusService,
      dispatchStopNoticeService,
      userRepository
    )

    return {
      prisma,
      dispatchStopRepository,
      weatherSupplementRepository,
      dispatchStopService,
      offerOrWaitSpy,
    }
  }

  test('starting and ending a dispatch stop (stop now + restart) while a weather supplement is on leaves the supplement row byte-for-byte unchanged', async () => {
    const { prisma, weatherSupplementRepository, dispatchStopService, offerOrWaitSpy } = buildServices()
    const admin = await addUser(prisma, { role: ['ADMIN'], email: 'admin@coop.gr', displayName: 'Eleni' })
    const rider1 = await addRider(prisma)
    const rider2 = await addRider(prisma)

    // Active harsh weather supplement with a planned end and one prior end-change record.
    const supplementStartsAt = new Date(Date.now() - 30 * MINUTE_MS)
    const supplementEndsAt = new Date(Date.now() + 2 * HOUR_MS)
    const supplement = await addWeatherSupplement(prisma, {
      weather: EnumHarshWeather.RAIN,
      percent: 20,
      startsAt: supplementStartsAt,
      endsAt: supplementEndsAt,
      startedByUserId: admin.id,
      endedAt: null,
      endedByUserId: null,
    })
    await addWeatherSupplementEndChange(prisma, {
      weatherSupplementId: supplement.id,
      oldEndsAt: null,
      newEndsAt: supplementEndsAt,
      changedByUserId: admin.id,
      createdAt: new Date(Date.now() - 10 * MINUTE_MS),
    })

    // Seed real orders so startWork actually ends an open offer and returns a held order priced with the supplement.
    const heldQuote = await addQuote(prisma, {
      baseFee: 200,
      distanceFee: 300,
      weatherPercent: 20,
      weatherFee: 100,
      weatherSupplementId: supplement.id,
      quoteRangeFrom: 650,
      quoteRangeTo: 650,
    })
    const heldDelivery = await addDelivery(prisma, {
      deliveryQuoteId: heldQuote.id,
      status: EnumDeliveryStatus.ACCEPTED,
      courierId: rider1.id,
      totalCompensation: 600,
      totalCost: 650,
      currencyCode: 'EUR',
    })
    const offeredQuote = await addQuote(prisma, {
      baseFee: 200,
      distanceFee: 300,
      weatherPercent: 20,
      weatherFee: 100,
      weatherSupplementId: supplement.id,
      quoteRangeFrom: 650,
      quoteRangeTo: 650,
    })
    const offeredDelivery = await addDelivery(prisma, {
      deliveryQuoteId: offeredQuote.id,
      status: EnumDeliveryStatus.ASSIGNING_COURIER,
      matchedCourierId: rider2.id,
      offeredAt: new Date(Date.now() - 2 * MINUTE_MS),
      offerExpiresAt: new Date(Date.now() + 2 * MINUTE_MS),
      totalCompensation: 600,
      totalCost: 650,
      currencyCode: 'EUR',
    })

    // Snapshot every column of the WeatherSupplement row (and its endChanges) before the dispatch stop.
    const supplementBefore = await prisma.weatherSupplement.findUniqueOrThrow({
      where: { id: supplement.id },
      include: { endChanges: { orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] } },
    })

    // 1. Start a dispatch stop now.
    const startedStop = await dispatchStopService.create({ reason: EnumDispatchStopReason.STORM }, admin.id)
    expect(startedStop.startedAt).toBeInstanceOf(Date)
    expect(startedStop.endedAt).toBeNull()

    // Confirm startWork actually ran on Postgres: open offer ended, held order returned to waiting, rider paid normal 500.
    const offeredAfterStart = await prisma.delivery.findUniqueOrThrow({ where: { id: offeredDelivery.id } })
    expect(offeredAfterStart.matchedCourierId).toBeNull()
    const heldAfterStart = await prisma.delivery.findUniqueOrThrow({ where: { id: heldDelivery.id } })
    expect(heldAfterStart.status).toBe(EnumDeliveryStatus.ASSIGNING_COURIER)
    expect(heldAfterStart.courierId).toBeNull()
    const stopPayout = await prisma.courierCompensation.findFirstOrThrow({
      where: { deliveryId: heldDelivery.id, reason: EnumCourierCompensationReason.DISPATCH_STOP },
    })
    expect(stopPayout.amount).toBe(500)

    // WeatherSupplement row is byte-for-byte unchanged while the stop is on, and still reads as on.
    const supplementDuringStop = await prisma.weatherSupplement.findUniqueOrThrow({
      where: { id: supplement.id },
      include: { endChanges: { orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] } },
    })
    expect(supplementDuringStop).toEqual(supplementBefore)
    expect((await weatherSupplementRepository.findOn(new Date()))?.id).toBe(supplement.id)

    // 2. End (restart) the dispatch stop.
    const endedStop = await dispatchStopService.endOrCancel(startedStop.id, admin.id)
    expect(endedStop.endedAt).toBeInstanceOf(Date)
    expect(endedStop.endWorkDoneAt).toBeInstanceOf(Date)
    expect(offerOrWaitSpy).toHaveBeenCalled()

    // WeatherSupplement row is still byte-for-byte unchanged after the stop ended, and still reads as on.
    const supplementAfterEnd = await prisma.weatherSupplement.findUniqueOrThrow({
      where: { id: supplement.id },
      include: { endChanges: { orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] } },
    })
    expect(supplementAfterEnd).toEqual(supplementBefore)
    expect(await prisma.weatherSupplement.count()).toBe(1)
    expect((await weatherSupplementRepository.findOn(new Date()))?.id).toBe(supplement.id)
  })

  test('a scheduled dispatch stop starting and ending through tick() while a weather supplement is on leaves the supplement row byte-for-byte unchanged', async () => {
    const { prisma, weatherSupplementRepository, dispatchStopService } = buildServices()
    const admin = await addUser(prisma, { role: ['ADMIN'], email: 'admin2@coop.gr', displayName: 'Nikos' })

    const supplement = await addWeatherSupplement(prisma, {
      weather: EnumHarshWeather.WIND,
      percent: 15,
      startsAt: new Date(Date.now() - 2 * HOUR_MS),
      endsAt: null,
      startedByUserId: admin.id,
      endedAt: null,
      endedByUserId: null,
    })
    const supplementBefore = await prisma.weatherSupplement.findUniqueOrThrow({ where: { id: supplement.id } })

    // 1. Scheduled stop whose start time has just passed -> tick runs startWork.
    const startTime = new Date(Date.now() - 5 * MINUTE_MS)
    const endTime = new Date(Date.now() + 5 * MINUTE_MS)
    const stop = await addDispatchStop(prisma, {
      reason: EnumDispatchStopReason.HEAT,
      startsAt: startTime,
      endsAt: endTime,
      createdByUserId: admin.id,
      startedAt: null,
      endWorkDoneAt: null,
    })

    await dispatchStopService.tick(new Date())
    const stopAfterStart = await prisma.dispatchStop.findUniqueOrThrow({ where: { id: stop.id } })
    expect(stopAfterStart.startedAt).toBeInstanceOf(Date)
    expect(await prisma.weatherSupplement.findUniqueOrThrow({ where: { id: supplement.id } })).toEqual(supplementBefore)

    // 2. Move the stop's planned end into the past and run tick -> runs endWork.
    await prisma.dispatchStop.update({
      where: { id: stop.id },
      data: { endsAt: new Date(Date.now() - MINUTE_MS) },
    })
    await dispatchStopService.tick(new Date())

    const stopAfterEnd = await prisma.dispatchStop.findUniqueOrThrow({ where: { id: stop.id } })
    expect(stopAfterEnd.endWorkDoneAt).toBeInstanceOf(Date)
    expect(await prisma.weatherSupplement.findUniqueOrThrow({ where: { id: supplement.id } })).toEqual(supplementBefore)
    expect((await weatherSupplementRepository.findOn(new Date()))?.id).toBe(supplement.id)
  })

  test('switching a weather supplement on, moving its end and switching it off while a dispatch stop is active leaves the stop row byte-for-byte unchanged, and their advisory locks do not block each other', async () => {
    const { prisma, dispatchStopRepository, weatherSupplementRepository } = buildServices()
    const admin = await addUser(prisma, { role: ['ADMIN'], email: 'admin3@coop.gr', displayName: 'Maria' })

    const activeStop = await addDispatchStop(prisma, {
      reason: EnumDispatchStopReason.STORM,
      startsAt: new Date(Date.now() - 15 * MINUTE_MS),
      endsAt: new Date(Date.now() + HOUR_MS),
      startedAt: new Date(Date.now() - 15 * MINUTE_MS),
      createdByUserId: admin.id,
    })
    const stopBefore = await prisma.dispatchStop.findUniqueOrThrow({ where: { id: activeStop.id } })

    // Hold the dispatch-stop advisory lock while switching the weather supplement on: must not block.
    const lockHeld = deferred()
    const release = deferred()
    const stopLockTx = prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('dispatch-stop'))`
        lockHeld.resolve()
        await release.promise
      },
      { timeout: 20_000 }
    )
    await lockHeld.promise

    try {
      const created = await weatherSupplementRepository.switchOn(
        { weather: EnumHarshWeather.RAIN, endsAt: null, startedByUserId: admin.id },
        () => Promise.resolve(20)
      )
      if (typeof created === 'string') throw new Error(`Expected supplement to switch on, got ${created}`)

      const moved = await weatherSupplementRepository.changeEnd(
        created.id,
        new Date(Date.now() + 2 * HOUR_MS),
        admin.id
      )
      expect(typeof moved).not.toBe('string')

      const ended = await weatherSupplementRepository.switchOff(created.id, admin.id)
      expect(typeof ended).not.toBe('string')
    } finally {
      release.resolve()
      await stopLockTx
    }

    // The active dispatch stop row is byte-for-byte untouched and still on.
    expect(await prisma.dispatchStop.findUniqueOrThrow({ where: { id: activeStop.id } })).toEqual(stopBefore)
    expect((await dispatchStopRepository.findOn(new Date()))?.id).toBe(activeStop.id)
  })
})

import { Logger } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { EventEmitter2 } from '@nestjs/event-emitter'
import {
  BoxSize,
  EnumDeliveryEventSource,
  EnumDeliveryEventType,
  EnumDeliveryStatus,
  EnumEventActor,
  EnumHarshWeather,
} from '@prisma/types'
import { BullMQService } from 'src/integrations/bullMQ/bullMQ.service'
import { CourierCompensationRepository } from 'src/persistence/repositories/courier-compensation.repository'
import { CourierRepository } from 'src/persistence/repositories/courier.repository'
import { DeliveryEventRepository } from 'src/persistence/repositories/delivery-event.repository'
import { DeliveryQuoteRepository } from 'src/persistence/repositories/delivery-quote.repository'
import { DeliveryRepository } from 'src/persistence/repositories/delivery.repository'
import { PartnerRepository } from 'src/persistence/repositories/partner.repository'
import { RemovalRequestRepository } from 'src/persistence/repositories/removal-request.repository'
import { freshDatabase } from 'src/persistence/test-database.spec'
import { addLocation, addQuote, addRestaurant, addWeatherSupplement } from 'src/persistence/test-rows.spec'
import { CacheService } from 'src/services/cache/cache.service'
import { DeliveryCalculationService } from 'src/services/delivery-calculation/delivery-calculation.service'
import { DeliveryEventService } from 'src/services/delivery-event/delivery-event.service'
import { DeliveryMatchingService } from 'src/services/delivery-matching/delivery-matching.service'
import { PartnerWebhookService } from 'src/services/partner-webhooks/partner-webhooks.service'
import { OfferPushService } from 'src/services/pushNotification/offer-push.service'
import { TaskBusScheduler } from 'src/services/taskBus/models/TaskBusScheduler'
import { TaskBusService } from 'src/services/taskBus/taskBus.service'
import { WebsocketDispatcher } from 'src/services/websocket/models/WebsocketDispatcher'
import { ConfigDomainService } from '../config/config.domain.service'
import { DeliveryDomainService } from './delivery.domain.service'

// Spec 0112 (AC-14): an ordinary order priced in harsh weather and its WEATHER_SUPPLEMENT_ADDED event
// must be saved together in one Postgres transaction, or neither row may exist.
describe('Spec 0112 AC-14 on real Postgres: order and WEATHER_SUPPLEMENT_ADDED saved atomically', () => {
  const database = freshDatabase()

  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => {})
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {})
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  // Wires real repositories, real DeliveryEventService.saveRecordInTransaction, and real DeliveryDomainService.create
  // against this test's fresh Postgres database. Only the post-creation CREATED dispatch is stubbed out.
  function buildServices() {
    const { prisma } = database
    const deliveryRepository = new DeliveryRepository(prisma)
    const deliveryEventRepository = new DeliveryEventRepository(prisma)
    const deliveryQuoteRepository = new DeliveryQuoteRepository(prisma)
    const courierRepository = new CourierRepository(prisma)
    const courierCompensationRepository = new CourierCompensationRepository(prisma)
    const partnerRepository = new PartnerRepository(prisma)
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
      { instanceConfig: {} } as unknown as ConfigDomainService,
      { getOrDefault: jest.fn().mockResolvedValue([]), save: jest.fn() } as unknown as CacheService,
      {} as unknown as OfferPushService,
      { findOn: jest.fn().mockResolvedValue(null) } as any,
      { getRoute: jest.fn() } as any,
      courierCompensationRepository,
      {} as any,
      removalRequestRepository
    )

    // Keep saveRecordInTransaction real (writes into Postgres); stub only CREATED dispatch afterwards.
    const processDeliveryEventSpy = jest
      .spyOn(deliveryEventService, 'processDeliveryEvent')
      .mockResolvedValue(undefined as any)

    const configDomainService = {
      instanceConfig: {
        getBoxDefaultSize: jest.fn().mockResolvedValue(BoxSize.MEDIUM),
        getBoxUnitsSmall: jest.fn().mockResolvedValue(25),
        getBoxUnitsMedium: jest.fn().mockResolvedValue(50),
        getBoxUnitsLarge: jest.fn().mockResolvedValue(100),
      },
    } as unknown as ConfigDomainService

    const domainService = new DeliveryDomainService(
      deliveryRepository,
      { emit: jest.fn() } as unknown as EventEmitter2,
      {} as unknown as CacheService,
      deliveryEventService,
      courierRepository,
      courierCompensationRepository,
      configDomainService,
      partnerRepository,
      undefined,
      undefined,
      deliveryQuoteRepository
    )

    return { prisma, domainService, processDeliveryEventSpy }
  }

  // Builds a valid IDeliveryCreate input backed by real Partner, Location and DeliveryQuote rows.
  async function seedCreateInput(quoteFields: {
    weatherPercent: number
    weatherFee: number
    weatherSupplementId: string | null
  }) {
    const { prisma } = database
    const partner = await addRestaurant(prisma, { name: 'Volos Kitchen', usualPrepMinutes: 15 })
    const pickup = await addLocation(prisma)
    const dropoff = await addLocation(prisma)
    const quote = await addQuote(prisma, {
      partnerId: partner.id,
      pickupLocationId: pickup.id,
      dropoffLocationId: dropoff.id,
      baseFee: 200,
      distanceFee: 300,
      quoteRangeFrom: 550 + quoteFields.weatherFee,
      quoteRangeTo: 550 + quoteFields.weatherFee,
      ...quoteFields,
    })

    return {
      partnerId: partner.id,
      deliveryQuoteId: quote.id,
      pickupLocationId: pickup.id,
      dropoffLocationId: dropoff.id,
      pickupName: 'Volos Kitchen',
      pickupPhoneNumber: '+302421000000',
      pickupBusinessName: 'Volos Kitchen',
      dropoffName: 'Maria',
      dropoffPhoneNumber: '+306900000000',
      currencyCode: 'EUR',
      boxSize: BoxSize.MEDIUM,
      totalCompensation: 500 + quoteFields.weatherFee,
      totalCost: 550 + quoteFields.weatherFee,
    }
  }

  // Installs a real Postgres trigger that makes saving WEATHER_SUPPLEMENT_ADDED fail.
  // Checking EXISTS("Delivery") ensures the trigger only fires when the event insert sees the delivery row
  // inside the same transaction; if `tx` were dropped from the event write, Postgres hits the FK error instead.
  async function installFailingWeatherEventTrigger() {
    const { prisma } = database
    await prisma.$executeRawUnsafe(`
      CREATE OR REPLACE FUNCTION fail_weather_supplement_event() RETURNS trigger AS $$
      BEGIN
        IF NEW."type" = 'WEATHER_SUPPLEMENT_ADDED'
           AND EXISTS (SELECT 1 FROM "Delivery" WHERE "id" = NEW."deliveryId") THEN
          RAISE EXCEPTION 'SIMULATED_WEATHER_EVENT_FAILURE';
        END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;
    `)
    await prisma.$executeRawUnsafe(`
      CREATE TRIGGER trg_fail_weather_supplement_event
      BEFORE INSERT ON "DeliveryEvent"
      FOR EACH ROW
      EXECUTE FUNCTION fail_weather_supplement_event();
    `)
  }

  test('happy path: saves both the Delivery row and WEATHER_SUPPLEMENT_ADDED event in Postgres (fails if event write drops tx)', async () => {
    const { prisma, domainService, processDeliveryEventSpy } = buildServices()
    const supplement = await addWeatherSupplement(prisma, { weather: EnumHarshWeather.RAIN, percent: 20 })
    const input = await seedCreateInput({
      weatherPercent: 20,
      weatherFee: 100,
      weatherSupplementId: supplement.id,
    })

    const created = await domainService.create(input)

    // Both rows exist in Postgres.
    const deliveryRow = await prisma.delivery.findUnique({ where: { id: created.id } })
    expect(deliveryRow).not.toBeNull()
    expect(deliveryRow!.status).toBe(EnumDeliveryStatus.CREATED)

    const events = await prisma.deliveryEvent.findMany({ where: { deliveryId: created.id } })
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      deliveryId: created.id,
      type: EnumDeliveryEventType.WEATHER_SUPPLEMENT_ADDED,
      actor: EnumEventActor.SYSTEM,
      eventSource: EnumDeliveryEventSource.OPENCOURIER,
      oldStatus: EnumDeliveryStatus.CREATED,
      newStatus: EnumDeliveryStatus.CREATED,
      transitionSuccessful: true,
      messageCode: 'WEATHER_SUPPLEMENT_ADDED',
      messageParams: {
        percent: 20,
        amount: 100,
        currency: 'EUR',
        weather: EnumHarshWeather.RAIN,
      },
      message: 'Harsh weather supplement: 20%, €1.00 (rain)',
    })

    expect(processDeliveryEventSpy).toHaveBeenCalledTimes(1)
    expect(processDeliveryEventSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        deliveryId: created.id,
        type: EnumDeliveryEventType.CREATED,
      })
    )
  })

  test('rollback on failure: when saving WEATHER_SUPPLEMENT_ADDED fails, no Delivery row is left in Postgres (fails if either write drops tx)', async () => {
    const { prisma, domainService, processDeliveryEventSpy } = buildServices()
    const supplement = await addWeatherSupplement(prisma, { weather: EnumHarshWeather.WIND, percent: 20 })
    const input = await seedCreateInput({
      weatherPercent: 20,
      weatherFee: 100,
      weatherSupplementId: supplement.id,
    })

    await installFailingWeatherEventTrigger()

    await expect(domainService.create(input)).rejects.toThrow(/SIMULATED_WEATHER_EVENT_FAILURE/)

    // Neither the order nor the event may be left behind.
    expect(await prisma.delivery.count()).toBe(0)
    expect(await prisma.deliveryEvent.count()).toBe(0)
    expect(processDeliveryEventSpy).not.toHaveBeenCalled()
  })

  test('tiny order with percent > 0 and weatherFee 0 still writes WEATHER_SUPPLEMENT_ADDED atomically and rolls back on failure', async () => {
    const { prisma, domainService } = buildServices()
    const supplement = await addWeatherSupplement(prisma, { weather: EnumHarshWeather.HEAT, percent: 1 })

    // 1. Happy path: percent 1, amount 0 still writes the event.
    const inputOk = await seedCreateInput({
      weatherPercent: 1,
      weatherFee: 0,
      weatherSupplementId: supplement.id,
    })
    const created = await domainService.create(inputOk)
    const events = await prisma.deliveryEvent.findMany({ where: { deliveryId: created.id } })
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      type: EnumDeliveryEventType.WEATHER_SUPPLEMENT_ADDED,
      messageParams: { percent: 1, amount: 0, currency: 'EUR', weather: EnumHarshWeather.HEAT },
    })

    // 2. Failure path: with the failing trigger installed, a second order rolls back completely.
    await installFailingWeatherEventTrigger()
    const inputFail = await seedCreateInput({
      weatherPercent: 1,
      weatherFee: 0,
      weatherSupplementId: supplement.id,
    })
    await expect(domainService.create(inputFail)).rejects.toThrow(/SIMULATED_WEATHER_EVENT_FAILURE/)
    expect(await prisma.delivery.count()).toBe(1) // Only the first order exists.
  })

  test('order without harsh weather supplement creates the Delivery row and writes no WEATHER_SUPPLEMENT_ADDED event', async () => {
    const { prisma, domainService, processDeliveryEventSpy } = buildServices()
    const input = await seedCreateInput({
      weatherPercent: 0,
      weatherFee: 0,
      weatherSupplementId: null,
    })

    const created = await domainService.create(input)

    expect(await prisma.delivery.count({ where: { id: created.id } })).toBe(1)
    expect(
      await prisma.deliveryEvent.count({
        where: { deliveryId: created.id, type: EnumDeliveryEventType.WEATHER_SUPPLEMENT_ADDED },
      })
    ).toBe(0)
    expect(processDeliveryEventSpy).toHaveBeenCalledTimes(1)
  })
})

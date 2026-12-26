import { Logger } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import {
  BoxSize,
  EnumDeliveryEventSource,
  EnumDeliveryEventType,
  EnumDeliveryStatus,
  EnumEventActor,
  EnumHarshWeather,
  EnumPartnerChargeReason,
  EnumQuoteSource,
  EnumSplitRequestStatus,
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
import { SplitRequestRepository } from 'src/persistence/repositories/split-request.repository'
import { OsrmRoutingService } from 'src/services/osrm/osrm-routing.service'
import { freshDatabase } from 'src/persistence/test-database.spec'
import {
  NOW,
  addDelivery,
  addLocation,
  addQuote,
  addRestaurant,
  addRider,
  addSplitRequest,
  addUser,
  addWeatherSupplement,
} from 'src/persistence/test-rows.spec'
import { CacheService } from 'src/services/cache/cache.service'
import { DeliveryCalculationService } from 'src/services/delivery-calculation/delivery-calculation.service'
import { DeliveryEventService } from 'src/services/delivery-event/delivery-event.service'
import { DeliveryMatchingService } from 'src/services/delivery-matching/delivery-matching.service'
import { PartnerWebhookService } from 'src/services/partner-webhooks/partner-webhooks.service'
import { OfferPushService } from 'src/services/pushNotification/offer-push.service'
import { TaskBusScheduler } from 'src/services/taskBus/models/TaskBusScheduler'
import { TaskBusService } from 'src/services/taskBus/taskBus.service'
import { WebsocketDispatcher } from 'src/services/websocket/models/WebsocketDispatcher'
import { SplitRequestService } from './split-request.service'

// Spec 0112 (AC-12, AC-14): a split's new leg and its WEATHER_SUPPLEMENT_ADDED event must be saved together in one
// Postgres transaction, or neither row (nor its copied quote, split charge, or confirmed split request) may exist.
describe('Spec 0112 AC-14 on real Postgres: split leg and WEATHER_SUPPLEMENT_ADDED saved atomically', () => {
  const database = freshDatabase()

  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => {})
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {})
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  // Wires real repositories, real DeliveryEventService.saveRecordInTransaction, and real SplitRequestService.confirm
  // against this test's fresh Postgres database. Only post-commit dispatch/notifications are stubbed.
  function buildServices() {
    const { prisma } = database
    const splitRequestRepository = new SplitRequestRepository(prisma)
    const deliveryRepository = new DeliveryRepository(prisma)
    const deliveryEventRepository = new DeliveryEventRepository(prisma)
    const deliveryQuoteRepository = new DeliveryQuoteRepository(prisma)
    const courierRepository = new CourierRepository(prisma)
    const courierCompensationRepository = new CourierCompensationRepository(prisma)
    const partnerChargeRepository = new PartnerChargeRepository(prisma)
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
      { findOn: jest.fn().mockResolvedValue(null) } as unknown as DispatchStopRepository,
      { getRoute: jest.fn() } as unknown as OsrmRoutingService,
      courierCompensationRepository,
      partnerChargeRepository,
      removalRequestRepository,
      undefined,
      splitRequestRepository,
      undefined,
      undefined,
      deliveryQuoteRepository
    )

    // Keep saveRecordInTransaction real (writes into Postgres); stub only post-commit steps.
    jest.spyOn(deliveryEventService, 'splitWaitOwedAt').mockResolvedValue(null)
    jest.spyOn(deliveryEventService, 'recordSplitEvent').mockResolvedValue(undefined)
    jest.spyOn(deliveryEventService, 'recordBoxEvent').mockResolvedValue(undefined)
    jest.spyOn(deliveryEventService, 'settleSplitWait').mockResolvedValue(undefined)
    jest.spyOn(deliveryEventService, 'notifySplitDecided').mockResolvedValue(undefined)
    const processDeliveryEventSpy = jest
      .spyOn(deliveryEventService, 'processDeliveryEvent')
      .mockResolvedValue(undefined)

    const configDomainService = {
      instanceConfig: {
        getBoxUnitsSmall: jest.fn().mockResolvedValue(25),
        getBoxUnitsMedium: jest.fn().mockResolvedValue(50),
        getBoxUnitsLarge: jest.fn().mockResolvedValue(100),
        getQuoteExpirationMinutes: jest.fn().mockResolvedValue(15),
      },
    } as unknown as ConfigDomainService

    const splitRequestService = new SplitRequestService(
      splitRequestRepository,
      deliveryRepository,
      deliveryEventService,
      configDomainService,
      prisma
    )

    return { prisma, splitRequestService, processDeliveryEventSpy }
  }

  // Seeds an order at COURIER_ARRIVED_AT_PICKUP_LOCATION with an OPEN split request on real Postgres.
  async function seedSplitScenario(
    quoteFields: {
      weatherPercent: number
      weatherFee: number
      weatherSupplementId: string | null
    },
    proposedLegs: Array<{ boxSize: BoxSize }> = [{ boxSize: BoxSize.MEDIUM }, { boxSize: BoxSize.SMALL }]
  ) {
    const { prisma } = database
    const admin = await addUser(prisma, { role: ['ADMIN'], displayName: 'Eleni' })
    const rider = await addRider(prisma)
    const partner = await addRestaurant(prisma, { name: 'Volos Kitchen' })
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
    const delivery = await addDelivery(prisma, {
      partnerId: partner.id,
      deliveryQuoteId: quote.id,
      pickupLocationId: pickup.id,
      dropoffLocationId: dropoff.id,
      courierId: rider.id,
      status: EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION,
      boxSize: BoxSize.MEDIUM,
      boxUnits: 50,
      totalCompensation: 500 + quoteFields.weatherFee,
      totalCost: 550 + quoteFields.weatherFee,
      currencyCode: 'EUR',
    })
    const splitRequest = await addSplitRequest(prisma, {
      deliveryId: delivery.id,
      courierId: rider.id,
      status: EnumSplitRequestStatus.OPEN,
      proposedLegs,
    })

    return { admin, rider, partner, quote, delivery, splitRequest }
  }

  // Installs a real Postgres trigger that fails WEATHER_SUPPLEMENT_ADDED inserts once `failAfterCount` rows already
  // exist in DeliveryEvent. Checking EXISTS("Delivery") ensures the trigger only fires when the event insert runs
  // inside the same transaction as the new leg; dropping `tx` hits the FK constraint error instead.
  async function installFailingWeatherEventTrigger(failAfterCount = 0) {
    const { prisma } = database
    await prisma.$executeRawUnsafe(`
      CREATE OR REPLACE FUNCTION fail_split_weather_event() RETURNS trigger AS $$
      BEGIN
        IF NEW."type" = 'WEATHER_SUPPLEMENT_ADDED'
           AND EXISTS (SELECT 1 FROM "Delivery" WHERE "id" = NEW."deliveryId")
           AND (SELECT count(*) FROM "DeliveryEvent" WHERE "type" = 'WEATHER_SUPPLEMENT_ADDED') >= ${failAfterCount} THEN
          RAISE EXCEPTION 'SIMULATED_SPLIT_WEATHER_EVENT_FAILURE';
        END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;
    `)
    await prisma.$executeRawUnsafe(`
      CREATE TRIGGER trg_fail_split_weather_event
      BEFORE INSERT ON "DeliveryEvent"
      FOR EACH ROW
      EXECUTE FUNCTION fail_split_weather_event();
    `)
  }

  test('happy path: saves the new split leg, its copied quote, its charge and WEATHER_SUPPLEMENT_ADDED in Postgres (fails if tx is dropped)', async () => {
    const { prisma, splitRequestService, processDeliveryEventSpy } = buildServices()
    const supplement = await addWeatherSupplement(prisma, { weather: EnumHarshWeather.RAIN, percent: 20 })
    const { admin, delivery, splitRequest } = await seedSplitScenario({
      weatherPercent: 20,
      weatherFee: 100,
      weatherSupplementId: supplement.id,
    })

    await splitRequestService.confirm(admin, splitRequest.id, undefined, NOW)

    // Original leg kept as 1/2, new leg created as 2/2.
    const allDeliveries = await prisma.delivery.findMany({ orderBy: { legNumber: 'asc' } })
    expect(allDeliveries).toHaveLength(2)
    const newLeg = allDeliveries.find((d) => d.id !== delivery.id)
    if (!newLeg) throw new Error('Expected a newly created split leg')
    expect(newLeg).toMatchObject({
      status: EnumDeliveryStatus.CREATED,
      legNumber: 2,
      legCount: 2,
      boxSize: BoxSize.SMALL,
    })

    // Copied quote carries the supplement parts with 0 customer price (AC-12).
    const legQuote = await prisma.deliveryQuote.findUniqueOrThrow({ where: { id: newLeg.deliveryQuoteId } })
    expect(legQuote).toMatchObject({
      source: EnumQuoteSource.SPLIT,
      quote: 0,
      quoteRangeFrom: 0,
      quoteRangeTo: 0,
      baseFee: 200,
      distanceFee: 300,
      weatherPercent: 20,
      weatherFee: 100,
      weatherSupplementId: supplement.id,
    })

    // Restaurant split-leg charge includes the 100-cent supplement (500 + 100 = 600).
    const charges = await prisma.partnerCharge.findMany({ where: { deliveryId: newLeg.id } })
    expect(charges).toHaveLength(1)
    expect(charges[0]).toMatchObject({
      amount: 600,
      reason: EnumPartnerChargeReason.SPLIT_LEG,
      splitLegOf: newLeg.id,
    })

    // WEATHER_SUPPLEMENT_ADDED event is persisted on the new leg with the exact weather, percent and amount (AC-14).
    const events = await prisma.deliveryEvent.findMany({ where: { deliveryId: newLeg.id } })
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      deliveryId: newLeg.id,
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

    const storedSplit = await prisma.splitRequest.findUniqueOrThrow({ where: { id: splitRequest.id } })
    expect(storedSplit.status).toBe(EnumSplitRequestStatus.CONFIRMED)
    expect(processDeliveryEventSpy).toHaveBeenCalledWith(
      expect.objectContaining({ deliveryId: newLeg.id, type: EnumDeliveryEventType.CREATED })
    )
  })

  test('rollback on failure: when saving WEATHER_SUPPLEMENT_ADDED fails, no new leg, quote, charge or closed split is left in Postgres (fails if tx is dropped)', async () => {
    const { prisma, splitRequestService, processDeliveryEventSpy } = buildServices()
    const supplement = await addWeatherSupplement(prisma, { weather: EnumHarshWeather.WIND, percent: 20 })
    const { admin, delivery, splitRequest } = await seedSplitScenario({
      weatherPercent: 20,
      weatherFee: 100,
      weatherSupplementId: supplement.id,
    })

    await installFailingWeatherEventTrigger(0)

    await expect(splitRequestService.confirm(admin, splitRequest.id, undefined, NOW)).rejects.toThrow(
      /SIMULATED_SPLIT_WEATHER_EVENT_FAILURE/
    )

    // Everything rolled back: only the original delivery and original quote remain, split stays OPEN.
    expect(await prisma.delivery.count()).toBe(1)
    expect(await prisma.deliveryQuote.count()).toBe(1)
    expect(await prisma.partnerCharge.count()).toBe(0)
    expect(await prisma.deliveryEvent.count()).toBe(0)

    const storedOriginal = await prisma.delivery.findUniqueOrThrow({ where: { id: delivery.id } })
    expect(storedOriginal.legNumber).toBeNull()
    expect(storedOriginal.legCount).toBeNull()

    const storedSplit = await prisma.splitRequest.findUniqueOrThrow({ where: { id: splitRequest.id } })
    expect(storedSplit.status).toBe(EnumSplitRequestStatus.OPEN)
    expect(processDeliveryEventSpy).not.toHaveBeenCalled()
  })

  test('3-leg split rollback: if WEATHER_SUPPLEMENT_ADDED fails on the second new leg, neither new leg is left behind', async () => {
    const { prisma, splitRequestService } = buildServices()
    const supplement = await addWeatherSupplement(prisma, { weather: EnumHarshWeather.COLD_SNOW, percent: 15 })
    const { admin, splitRequest } = await seedSplitScenario(
      {
        weatherPercent: 15,
        weatherFee: 75,
        weatherSupplementId: supplement.id,
      },
      [{ boxSize: BoxSize.MEDIUM }, { boxSize: BoxSize.SMALL }, { boxSize: BoxSize.SMALL }]
    )

    // Let the first new leg's WEATHER_SUPPLEMENT_ADDED succeed, then fail on the second new leg.
    await installFailingWeatherEventTrigger(1)

    await expect(splitRequestService.confirm(admin, splitRequest.id, undefined, NOW)).rejects.toThrow(
      /SIMULATED_SPLIT_WEATHER_EVENT_FAILURE/
    )

    expect(await prisma.delivery.count()).toBe(1)
    expect(await prisma.deliveryQuote.count()).toBe(1)
    expect(await prisma.partnerCharge.count()).toBe(0)
    expect(await prisma.deliveryEvent.count()).toBe(0)
    expect((await prisma.splitRequest.findUniqueOrThrow({ where: { id: splitRequest.id } })).status).toBe(
      EnumSplitRequestStatus.OPEN
    )
  })

  test('split on a tiny order (percent > 0, weatherFee 0) writes WEATHER_SUPPLEMENT_ADDED atomically and rolls back on failure', async () => {
    const { prisma, splitRequestService } = buildServices()
    const supplement = await addWeatherSupplement(prisma, { weather: EnumHarshWeather.HEAT, percent: 1 })
    const okScenario = await seedSplitScenario({
      weatherPercent: 1,
      weatherFee: 0,
      weatherSupplementId: supplement.id,
    })

    await splitRequestService.confirm(okScenario.admin, okScenario.splitRequest.id, undefined, NOW)

    const newLeg = await prisma.delivery.findFirstOrThrow({ where: { id: { not: okScenario.delivery.id } } })
    const events = await prisma.deliveryEvent.findMany({ where: { deliveryId: newLeg.id } })
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      type: EnumDeliveryEventType.WEATHER_SUPPLEMENT_ADDED,
      messageParams: { percent: 1, amount: 0, currency: 'EUR', weather: EnumHarshWeather.HEAT },
    })

    // Second order with the failing trigger installed rolls back completely.
    await installFailingWeatherEventTrigger(1)
    const failScenario = await seedSplitScenario({
      weatherPercent: 1,
      weatherFee: 0,
      weatherSupplementId: supplement.id,
    })
    await expect(
      splitRequestService.confirm(failScenario.admin, failScenario.splitRequest.id, undefined, NOW)
    ).rejects.toThrow(/SIMULATED_SPLIT_WEATHER_EVENT_FAILURE/)

    // Only the 2 deliveries from okScenario and the 1 original delivery from failScenario exist.
    expect(await prisma.delivery.count()).toBe(3)
    expect((await prisma.splitRequest.findUniqueOrThrow({ where: { id: failScenario.splitRequest.id } })).status).toBe(
      EnumSplitRequestStatus.OPEN
    )
  })

  test('split on an order without harsh weather creates the new leg and writes no WEATHER_SUPPLEMENT_ADDED event', async () => {
    const { prisma, splitRequestService } = buildServices()
    const { admin, delivery, splitRequest } = await seedSplitScenario({
      weatherPercent: 0,
      weatherFee: 0,
      weatherSupplementId: null,
    })

    await splitRequestService.confirm(admin, splitRequest.id, undefined, NOW)

    const newLeg = await prisma.delivery.findFirstOrThrow({ where: { id: { not: delivery.id } } })
    expect(
      await prisma.deliveryEvent.count({
        where: { deliveryId: newLeg.id, type: EnumDeliveryEventType.WEATHER_SUPPLEMENT_ADDED },
      })
    ).toBe(0)
    const charge = await prisma.partnerCharge.findUniqueOrThrow({ where: { splitLegOf: newLeg.id } })
    expect(charge.amount).toBe(500)
  })
})

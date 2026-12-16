import { Logger } from '@nestjs/common'
import { HttpService } from '@nestjs/axios'
import { AxiosResponse } from 'axios'
import { EnumDeliveryEventType, EnumDeliveryStatus } from '@prisma/types'
import { PartnerWebhookService } from './partner-webhooks.service'
import { PartnerWebhookEventType } from './enums/partner-webhook-event-type.enum'
import { DeliveryRepository } from 'src/persistence/repositories/delivery.repository'
import { PartnerRepository } from 'src/persistence/repositories/partner.repository'
import { CourierRepository } from 'src/persistence/repositories/courier.repository'
import { CourierDomainService } from 'src/domains/courier/courier.domain.service'
import { LocationDomainService } from 'src/domains/location/location.domain.service'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { SplitRequestRepository } from 'src/persistence/repositories/split-request.repository'
import { PartnerChargeRepository } from 'src/persistence/repositories/partner-charge.repository'
import { DeliveryPartnerDto } from 'src/rest-api/delivery/partner/dtos/delivery.partner.dto'
import { DeliveryStatusUpdateEvent } from 'src/shared-types/index'
import { PrismaService } from 'src/services/prisma/prisma.service'

describe('PartnerWebhookService (Spec 0016 AC-12, Decision 31.18: webhook logs ids only)', () => {
  let service: PartnerWebhookService
  let partnerRepository: jest.Mocked<PartnerRepository>
  let deliveryRepository: jest.Mocked<DeliveryRepository>
  let courierDomainService: jest.Mocked<CourierDomainService>
  let httpService: { axiosRef: { post: jest.Mock } }

  let consoleLogSpy: jest.SpyInstance
  let loggerLogSpy: jest.SpyInstance
  let loggerErrorSpy: jest.SpyInstance
  let loggerWarnSpy: jest.SpyInstance

  const sampleDelivery = {
    id: 'del-100',
    partnerId: 'partner-200',
    courierId: 'courier-300',
    pickupLocationId: 'loc-pickup',
    dropoffLocationId: 'loc-dropoff',
    status: EnumDeliveryStatus.ACCEPTED,
    dropoffName: 'Eleni Papadopoulou',
    dropoffPhoneNumber: '+306912345678',
    dropoffFloor: '3rd Floor Apt 4B',
    dropoffDoorbell: 'Papadopoulou',
    dropoffNotes: 'Floor: 3rd Floor Apt 4B · Doorbell: Papadopoulou · Ring twice',
    dropoffSellerNotes: 'Ring twice',
  }

  const samplePartner = {
    id: 'partner-200',
    name: 'Nosh Grill House',
    webhookUrl: 'https://nosh.example.com/api/webhooks/delivery',
  }

  const sampleCourier = {
    id: 'courier-300',
    firstName: 'Alexandros',
    lastName: 'Courier',
    phoneNumber: '+306900000300',
  }

  const pickupPoint = { id: 'loc-pickup', street: 'Kartali 77', city: 'Volos' }
  const dropoffPoint = { id: 'loc-dropoff', street: 'Iasonos 123', city: 'Volos' }

  const sampleEvent: DeliveryStatusUpdateEvent = {
    deliveryId: 'del-100',
    oldStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
    status: EnumDeliveryStatus.ACCEPTED,
    event: {
      id: 'event-1',
      deliveryId: 'del-100',
      type: EnumDeliveryEventType.ACCEPTED,
      actor: 'COURIER',
      occurredAt: new Date('2026-11-02T03:00:00.000Z'),
      createdAt: new Date('2026-11-02T03:00:00.000Z'),
    } as any,
  }

  // Row 288: the reads the partner API's own answer is built from. No split and no charge on these orders.
  function newService(deliveries: DeliveryRepository, couriers: CourierDomainService) {
    return new PartnerWebhookService(
      partnerRepository,
      deliveries,
      httpService as unknown as HttpService,
      { getByIds: jest.fn().mockResolvedValue([pickupPoint, dropoffPoint]) } as unknown as LocationDomainService,
      couriers,
      { instanceConfig: { getRestaurantHistoryDays: async () => 30 } } as unknown as ConfigDomainService,
      { findOutcomesForDeliveries: jest.fn().mockResolvedValue(new Map()) } as unknown as SplitRequestRepository,
      {
        findCancellationChargesForPartner: jest.fn().mockResolvedValue(new Map()),
      } as unknown as PartnerChargeRepository
    )
  }

  // What GET /deliveries/:id answers for a delivery.
  function partnerAnswer(delivery: object) {
    return new DeliveryPartnerDto(delivery as any, {
      courierWithSettings: { courier: sampleCourier as any, courierSettings: null },
      pickupLocation: pickupPoint as any,
      dropoffLocation: dropoffPoint as any,
    })
  }

  beforeEach(() => {
    // Spy on console.log and Nest Logger methods to verify personal data is never printed
    consoleLogSpy = jest.spyOn(console, 'log').mockImplementation(() => {})
    loggerLogSpy = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => {})
    loggerErrorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {})
    loggerWarnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {})

    partnerRepository = {
      findById: jest.fn().mockResolvedValue(samplePartner),
    } as any

    deliveryRepository = {
      findByIdOrThrow: jest.fn().mockResolvedValue(sampleDelivery),
    } as any

    courierDomainService = {
      getByIdWithSettings: jest.fn().mockResolvedValue({ courier: sampleCourier, courierSettings: null }),
    } as any

    httpService = {
      axiosRef: {
        post: jest.fn().mockResolvedValue({
          status: 200,
          data: { received: true },
        } as AxiosResponse),
      },
    }

    service = newService(deliveryRepository, courierDomainService)
  })

  afterEach(() => {
    consoleLogSpy.mockRestore()
    loggerLogSpy.mockRestore()
    loggerErrorSpy.mockRestore()
    loggerWarnSpy.mockRestore()
  })

  // Helper to stringify all logged items across console and Nest logger for personal data audit
  function getAllLogs(): string {
    const allCalls = [
      ...consoleLogSpy.mock.calls,
      ...loggerLogSpy.mock.calls,
      ...loggerErrorSpy.mock.calls,
      ...loggerWarnSpy.mock.calls,
    ]
    return allCalls
      .flat()
      .map((arg) => (typeof arg === 'object' && arg !== null ? JSON.stringify(arg) : String(arg)))
      .join('\n')
  }

  describe('Happy path: delivery status change webhook', () => {
    test('sends the answer of the partner API to partner webhookUrl and logs partner id, delivery id and statuses only', async () => {
      await service.sendDeliveryUpdatePartnerWebhook(sampleEvent)

      // 1. POST sends the ids, the statuses and the partner API's own answer to partner's webhookUrl
      expect(httpService.axiosRef.post).toHaveBeenCalledTimes(1)
      expect(httpService.axiosRef.post).toHaveBeenCalledWith(
        samplePartner.webhookUrl,
        expect.objectContaining({
          eventType: PartnerWebhookEventType.DELIVERY_STATUS_CHANGED,
          event: EnumDeliveryEventType.ACCEPTED,
          deliveryId: 'del-100',
          partnerId: 'partner-200',
          oldStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
          newStatus: EnumDeliveryStatus.ACCEPTED,
          delivery: partnerAnswer(sampleDelivery),
          courier: partnerAnswer(sampleDelivery).courier,
        }),
        // The time limit of the post.
        { signal: expect.any(AbortSignal) }
      )

      // 2. What it logs names partner id, delivery id and the two statuses (and response status)
      const allLogs = getAllLogs()
      expect(allLogs).toContain('partner-200')
      expect(allLogs).toContain('del-100')
      expect(allLogs).toContain(EnumDeliveryStatus.ASSIGNING_COURIER)
      expect(allLogs).toContain(EnumDeliveryStatus.ACCEPTED)
      expect(allLogs).toContain('200')

      // 3. AC-12: Nothing it logs contains customer's name, phone, floor, doorbell or notes
      expect(allLogs).not.toContain(sampleDelivery.dropoffName)
      expect(allLogs).not.toContain(sampleDelivery.dropoffPhoneNumber)
      expect(allLogs).not.toContain(sampleDelivery.dropoffFloor)
      expect(allLogs).not.toContain(sampleDelivery.dropoffDoorbell)
      expect(allLogs).not.toContain('Ring twice')
      expect(allLogs).not.toContain('Floor: 3rd Floor Apt 4B')
    })

    test('omits courier lookup when delivery has no courierId and sends courier null in payload', async () => {
      deliveryRepository.findByIdOrThrow.mockResolvedValue({
        ...sampleDelivery,
        courierId: null,
      } as any)

      await service.sendDeliveryUpdatePartnerWebhook(sampleEvent)

      expect(courierDomainService.getByIdWithSettings).not.toHaveBeenCalled()
      expect(httpService.axiosRef.post).toHaveBeenCalledWith(
        samplePartner.webhookUrl,
        expect.objectContaining({
          courier: null,
        }),
        { signal: expect.any(AbortSignal) }
      )

      const allLogs = getAllLogs()
      expect(allLogs).not.toContain(sampleDelivery.dropoffName)
      expect(allLogs).not.toContain(sampleDelivery.dropoffPhoneNumber)
      expect(allLogs).not.toContain(sampleDelivery.dropoffFloor)
      expect(allLogs).not.toContain(sampleDelivery.dropoffDoorbell)
    })
  })

  describe('Edge and failure cases', () => {
    test('logs error and skips webhook POST when delivery has no partnerId', async () => {
      deliveryRepository.findByIdOrThrow.mockResolvedValue({
        ...sampleDelivery,
        partnerId: null,
      } as any)

      await service.sendDeliveryUpdatePartnerWebhook(sampleEvent)

      expect(loggerErrorSpy).toHaveBeenCalledWith(expect.stringContaining('Delivery del-100 has no partner'))
      expect(httpService.axiosRef.post).not.toHaveBeenCalled()

      const allLogs = getAllLogs()
      expect(allLogs).not.toContain(sampleDelivery.dropoffName)
      expect(allLogs).not.toContain(sampleDelivery.dropoffPhoneNumber)
      expect(allLogs).not.toContain(sampleDelivery.dropoffFloor)
      expect(allLogs).not.toContain(sampleDelivery.dropoffDoorbell)
    })

    test('logs error and skips webhook POST when partner is not found in database', async () => {
      partnerRepository.findById.mockResolvedValue(null)

      await service.sendDeliveryUpdatePartnerWebhook(sampleEvent)

      expect(loggerErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining('Partner partner-200 not found for delivery del-100')
      )
      expect(httpService.axiosRef.post).not.toHaveBeenCalled()

      const allLogs = getAllLogs()
      expect(allLogs).not.toContain(sampleDelivery.dropoffName)
      expect(allLogs).not.toContain(sampleDelivery.dropoffPhoneNumber)
    })

    test('logs error and skips webhook POST when partner has no webhookUrl', async () => {
      partnerRepository.findById.mockResolvedValue({
        ...samplePartner,
        webhookUrl: '',
      } as any)

      await service.sendDeliveryUpdatePartnerWebhook(sampleEvent)

      expect(loggerErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining('Partner partner-200 has no webhook URL')
      )
      expect(httpService.axiosRef.post).not.toHaveBeenCalled()

      const allLogs = getAllLogs()
      expect(allLogs).not.toContain(sampleDelivery.dropoffName)
      expect(allLogs).not.toContain(sampleDelivery.dropoffPhoneNumber)
    })
  })

  describe('Row 95: the pickup contact and the addresses stay out of the log too', () => {
    test('logs none of the recipient or pickup contact details, while the posted body carries them', async () => {
      const fullDelivery = {
        ...sampleDelivery,
        pickupName: 'Pantelis Pickupakis',
        pickupPhoneNumber: '+302421000952',
        pickupNotes: 'Ask for Stamatis at the till',
      }
      deliveryRepository.findByIdOrThrow.mockResolvedValue(fullDelivery as any)
      // console.warn and console.error too, in case a line moves there.
      const consoleWarnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {})
      const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {})

      try {
        await service.sendDeliveryUpdatePartnerWebhook(sampleEvent)

        // The restaurant still receives what its own page shows.
        expect(httpService.axiosRef.post).toHaveBeenCalledTimes(1)
        const body = httpService.axiosRef.post.mock.calls[0]![1]
        expect(body.delivery).toEqual(partnerAnswer(fullDelivery))
        expect(body.delivery.dropoff.dropoffName).toBe('Eleni Papadopoulou')
        expect(body.delivery.dropoff.street).toBe('Iasonos 123')

        const consoleWarnAndError = [...consoleWarnSpy.mock.calls, ...consoleErrorSpy.mock.calls]
          .flat()
          .map((arg) => (typeof arg === 'object' && arg !== null ? JSON.stringify(arg) : String(arg)))
        const allLogs = [getAllLogs(), ...consoleWarnAndError].join('\n')
        expect(allLogs).toContain('del-100')
        for (const detail of [
          fullDelivery.dropoffName,
          fullDelivery.dropoffPhoneNumber,
          fullDelivery.dropoffFloor,
          fullDelivery.dropoffDoorbell,
          'Ring twice',
          fullDelivery.pickupName,
          fullDelivery.pickupPhoneNumber,
          fullDelivery.pickupNotes,
          'Kartali 77',
          'Iasonos 123',
        ]) {
          expect(allLogs).not.toContain(detail)
        }
      } finally {
        consoleWarnSpy.mockRestore()
        consoleErrorSpy.mockRestore()
      }
    })
  })

  describe('Spec 0025 AC-7 (decision 98.3): the posted body carries no searchFold', () => {
    // The real repositories turn database rows into entities; only Prisma is faked. The rows carry
    // searchFold, as the trigger fills it.
    test('a delivery and a courier whose rows have searchFold are posted without the key', async () => {
      const deliveryRow = {
        ...sampleDelivery,
        orderReference: 'ORD-77',
        pickupBusinessName: 'Ψητοπωλείο',
        searchFold: 'ord-77\neleni papadopoulou\nψητοπωλειο',
      }
      const courierRow = {
        id: 'courier-300',
        firstName: 'Γιώργος',
        lastName: 'Παπαδόπουλος',
        phoneNumber: '+302421010009',
        searchFold: 'γιωργοσ\nπαπαδοπουλοσ\n+302421010009\n302421010009',
        settings: null,
      }
      const prisma = {
        delivery: { findUniqueOrThrow: jest.fn().mockResolvedValue(deliveryRow) },
        courier: { findUniqueOrThrow: jest.fn().mockResolvedValue(courierRow) },
      } as unknown as PrismaService

      const realService = newService(
        new DeliveryRepository(prisma),
        new CourierDomainService(new CourierRepository(prisma))
      )

      await realService.sendDeliveryUpdatePartnerWebhook(sampleEvent)

      expect(httpService.axiosRef.post).toHaveBeenCalledTimes(1)
      const body = httpService.axiosRef.post.mock.calls[0]![1]
      // The delivery and courier really went through (so the check below is not vacuous).
      expect(body.delivery.dropoff.dropoffName).toBe('Eleni Papadopoulou')
      expect(body.courier.firstName).toBe('Γιώργος')
      // What axios sends is the JSON of the body.
      const json = JSON.stringify(body)
      expect(json).not.toContain('searchFold')
      expect('searchFold' in body.delivery).toBe(false)
      expect('searchFold' in body.courier).toBe(false)
      expect(json).not.toContain('ψητοπωλειο')
      expect(json).not.toContain('γιωργοσ')
    })
  })
})

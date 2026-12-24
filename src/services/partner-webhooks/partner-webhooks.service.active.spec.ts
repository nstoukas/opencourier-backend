import { Logger } from '@nestjs/common'
import { HttpService } from '@nestjs/axios'
import { AxiosResponse } from 'axios'
import { EnumDeliveryEventType, EnumDeliveryStatus, PartnerWebhookMessage } from '@prisma/types'
import { PartnerWebhookService } from './partner-webhooks.service'
import { PartnerWebhookEventType } from './enums/partner-webhook-event-type.enum'
import { DeliveryRepository } from 'src/persistence/repositories/delivery.repository'
import { DeliveryEventRepository } from 'src/persistence/repositories/delivery-event.repository'
import { PartnerRepository } from 'src/persistence/repositories/partner.repository'
import { CourierRepository } from 'src/persistence/repositories/courier.repository'
import { PartnerWebhookMessageRepository } from 'src/persistence/repositories/partner-webhook-message.repository'
import { CourierDomainService } from 'src/domains/courier/courier.domain.service'
import { LocationDomainService } from 'src/domains/location/location.domain.service'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { PartnerWebhookTarget } from 'src/domains/partner/interfaces/IPartnerRepository'
import { SplitRequestRepository } from 'src/persistence/repositories/split-request.repository'
import { PartnerChargeRepository } from 'src/persistence/repositories/partner-charge.repository'
import { DeliveryPartnerDto } from 'src/rest-api/delivery/partner/dtos/delivery.partner.dto'
import { PrismaService } from 'src/services/prisma/prisma.service'
import { FakeOutbox, PostCall, secretService } from './partner-webhook-fixtures.spec'
import { PartnerWebhookPayloadService } from './partner-webhook-payload.service'
import { PartnerWebhookSenderService } from './partner-webhook-sender.service'

// Spec 0079: a status change no longer posts in the rider's step. PartnerWebhookService only writes the waiting row
// (and wakes the sender without waiting); PartnerWebhookSenderService posts it later. The checks of row 288 and spec
// 0016 on what is posted and what is logged now run through the sender, which is where the post happens.

const target = (webhookUrl: string | null): PartnerWebhookTarget => ({
  webhookUrl,
  webhookSecretEncrypted: null,
  webhookSecretCreatedAt: null,
  webhookPreviousSecretEncrypted: null,
  webhookPreviousSecretUntil: null,
})

describe('PartnerWebhookService.recordStatusChange (spec 0079, AC-1, AC-2)', () => {
  // The outbox's table in memory, behind the real repository, so the numbering is the repository's own.
  let rows: PartnerWebhookMessage[]
  let messageRepository: PartnerWebhookMessageRepository
  let findWebhookTarget: jest.Mock
  let wake: jest.Mock
  let service: PartnerWebhookService

  beforeEach(() => {
    rows = []
    const prisma = {
      partnerWebhookMessage: {
        aggregate: jest.fn(async ({ where }: { where: { deliveryId: string } }) => {
          const mine = rows.filter((row) => row.deliveryId === where.deliveryId).map((row) => row.sequence)
          return { _max: { sequence: mine.length > 0 ? Math.max(...mine) : null } }
        }),
        create: jest.fn(async ({ data }: { data: PartnerWebhookMessage }) => {
          const row = { ...data, id: `msg-${rows.length + 1}` }
          rows.push(row)
          return row
        }),
      },
    }
    messageRepository = new PartnerWebhookMessageRepository(prisma as unknown as PrismaService)
    findWebhookTarget = jest.fn().mockResolvedValue(target('https://own.example/hook'))
    wake = jest.fn()
    service = new PartnerWebhookService(
      { findWebhookTarget } as unknown as PartnerRepository,
      messageRepository,
      { wake } as unknown as PartnerWebhookSenderService
    )
  })

  const change = (overrides: Partial<Parameters<PartnerWebhookService['recordStatusChange']>[0]> = {}) => ({
    deliveryId: 'del-1',
    partnerId: 'partner-1',
    eventType: EnumDeliveryEventType.ACCEPTED,
    oldStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
    newStatus: EnumDeliveryStatus.ACCEPTED,
    ...overrides,
  })

  test('writes one waiting row with the event, the two statuses and when it happened, then wakes the sender', async () => {
    const tappedAt = new Date('2026-12-17T09:58:00Z')
    const before = Date.now()

    await service.recordStatusChange(change({ occurredAt: tappedAt }))

    expect(findWebhookTarget).toHaveBeenCalledWith('partner-1')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      deliveryId: 'del-1',
      partnerId: 'partner-1',
      sequence: 1,
      eventType: 'ACCEPTED',
      oldStatus: 'ASSIGNING_COURIER',
      newStatus: 'ACCEPTED',
      occurredAt: tappedAt,
    })
    expect(rows[0]!.nextTryAt.getTime()).toBeGreaterThanOrEqual(before)
    expect(rows[0]!.createdAt).toEqual(rows[0]!.nextTryAt)
    // No body is stored: it is built when sent.
    expect(Object.keys(rows[0]!).sort()).toEqual(
      ['createdAt', 'deliveryId', 'eventType', 'id', 'newStatus', 'nextTryAt', 'occurredAt', 'oldStatus', 'partnerId', 'sequence'].sort()
    )
    expect(wake).toHaveBeenCalledTimes(1)
  })

  test('an event with no time of its own is stamped now', async () => {
    const before = Date.now()
    await service.recordStatusChange(change())
    expect(rows[0]!.occurredAt.getTime()).toBeGreaterThanOrEqual(before)
    expect(rows[0]!.occurredAt).toEqual(rows[0]!.createdAt)
  })

  test.each([
    ['no webhook address', () => target(null)],
    ['an unknown restaurant', () => null],
  ])('%s: no row and no wake', async (_how, found) => {
    findWebhookTarget.mockResolvedValue(found())
    await service.recordStatusChange(change())
    expect(rows).toEqual([])
    expect(wake).not.toHaveBeenCalled()
  })

  test('rows of one order are numbered 1, 2, 3 as written; another order starts at 1', async () => {
    await service.recordStatusChange(change())
    await service.recordStatusChange(change({ eventType: EnumDeliveryEventType.PICKED_UP }))
    await service.recordStatusChange(change({ deliveryId: 'del-2' }))
    await service.recordStatusChange(change({ eventType: EnumDeliveryEventType.DROPPED_OFF }))

    expect(rows.map((row) => [row.deliveryId, row.sequence, row.eventType])).toEqual([
      ['del-1', 1, 'ACCEPTED'],
      ['del-1', 2, 'PICKED_UP'],
      ['del-2', 1, 'ACCEPTED'],
      ['del-1', 3, 'DROPPED_OFF'],
    ])
  })

  test('the address is read at each change: events before an address was added are never sent later', async () => {
    findWebhookTarget.mockResolvedValue(target(null))
    await service.recordStatusChange(change())
    await service.recordStatusChange(change({ eventType: EnumDeliveryEventType.PICKED_UP }))
    expect(rows).toEqual([])

    findWebhookTarget.mockResolvedValue(target('https://own.example/hook'))
    await service.recordStatusChange(change({ eventType: EnumDeliveryEventType.DROPPED_OFF }))

    expect(rows.map((row) => [row.sequence, row.eventType])).toEqual([[1, 'DROPPED_OFF']])
    expect(findWebhookTarget).toHaveBeenCalledTimes(3)
  })

  test('AC-1: returns once the row is written, without waiting for the sender, which may still be busy', async () => {
    // A sender whose run never ends: the step must not care.
    wake.mockImplementation(() => void new Promise(() => undefined))
    const started = Date.now()
    await service.recordStatusChange(change())
    expect(Date.now() - started).toBeLessThan(200)
    expect(wake).toHaveBeenCalledTimes(1)
  })

  test('AC-1: the service holds no way to post: it is built from the restaurant read, the outbox and the sender only', () => {
    const dependencies = (Reflect.getMetadata('design:paramtypes', PartnerWebhookService) as { name: string }[]).map(
      (type) => type.name
    )
    expect(dependencies).toEqual(['PartnerRepository', 'PartnerWebhookMessageRepository', 'PartnerWebhookSenderService'])
  })
})

describe('what is posted and what is logged (Spec 0016 AC-12, Decision 31.18, row 288; posted by the sender since spec 0079)', () => {
  let outbox: FakeOutbox
  let partnerRepository: { findWebhookTarget: jest.Mock }
  let deliveryRepository: { findByIdOrThrow: jest.Mock }
  let courierDomainService: { getByIdWithSettings: jest.Mock }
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

  const webhookUrl = 'https://nosh.example.com/api/webhooks/delivery'

  const sampleCourier = {
    id: 'courier-300',
    firstName: 'Alexandros',
    lastName: 'Courier',
    phoneNumber: '+306900000300',
  }

  const pickupPoint = { id: 'loc-pickup', street: 'Kartali 77', city: 'Volos' }
  const dropoffPoint = { id: 'loc-dropoff', street: 'Iasonos 123', city: 'Volos' }

  // The message as written when the rider accepted.
  const addMessage = () =>
    outbox.add({
      deliveryId: 'del-100',
      partnerId: 'partner-200',
      eventType: EnumDeliveryEventType.ACCEPTED,
      oldStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
      newStatus: EnumDeliveryStatus.ACCEPTED,
    })

  // Row 288: the reads the partner API's own answer is built from. No split and no charge on these orders.
  function newSender(deliveries: DeliveryRepository, couriers: CourierDomainService) {
    const payloads = new PartnerWebhookPayloadService(
      { getByIds: jest.fn().mockResolvedValue([pickupPoint, dropoffPoint]) } as unknown as LocationDomainService,
      couriers,
      { instanceConfig: { getRestaurantHistoryDays: async () => 30 } } as unknown as ConfigDomainService,
      { findOutcomesForDeliveries: jest.fn().mockResolvedValue(new Map()) } as unknown as SplitRequestRepository,
      {
        findCancellationChargesForPartner: jest.fn().mockResolvedValue(new Map()),
      } as unknown as PartnerChargeRepository,
      // Row 348: no order here was picked up before.
      // Row 387: and no rider ever accepted one; `hadRider` then comes from the rider on it now.
      {
        findPickedUpIds: jest.fn().mockResolvedValue(new Set()),
        hasSuccessfulEvent: jest.fn().mockResolvedValue(false),
      } as unknown as DeliveryEventRepository
    )
    return new PartnerWebhookSenderService(
      outbox.repository(),
      partnerRepository as unknown as PartnerRepository,
      deliveries,
      payloads,
      secretService(undefined),
      httpService as unknown as HttpService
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

  // The body the restaurant's system receives: the exact JSON text posted.
  const postedBody = () => JSON.parse((httpService.axiosRef.post.mock.calls[0] as PostCall)[1])

  beforeEach(() => {
    consoleLogSpy = jest.spyOn(console, 'log').mockImplementation(() => {})
    loggerLogSpy = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => {})
    loggerErrorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {})
    loggerWarnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {})

    outbox = new FakeOutbox()
    partnerRepository = { findWebhookTarget: jest.fn().mockResolvedValue(target(webhookUrl)) }
    deliveryRepository = { findByIdOrThrow: jest.fn().mockResolvedValue(sampleDelivery) }
    courierDomainService = {
      getByIdWithSettings: jest.fn().mockResolvedValue({ courier: sampleCourier, courierSettings: null }),
    }
    httpService = {
      axiosRef: {
        post: jest.fn().mockResolvedValue({ status: 200, data: { received: true } } as AxiosResponse),
      },
    }
  })

  afterEach(() => {
    consoleLogSpy.mockRestore()
    loggerLogSpy.mockRestore()
    loggerErrorSpy.mockRestore()
    loggerWarnSpy.mockRestore()
  })

  const sender = () =>
    newSender(deliveryRepository as unknown as DeliveryRepository, courierDomainService as unknown as CourierDomainService)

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
    test('posts the answer of the partner API to the webhookUrl and logs partner id, delivery id and the outcome only', async () => {
      const message = addMessage()

      await sender().run()

      // 1. POST sends the ids, the statuses and the partner API's own answer to partner's webhookUrl
      expect(httpService.axiosRef.post).toHaveBeenCalledTimes(1)
      expect(httpService.axiosRef.post.mock.calls[0]![0]).toBe(webhookUrl)
      const body = postedBody()
      expect(body).toEqual({
        eventType: PartnerWebhookEventType.DELIVERY_STATUS_CHANGED,
        event: EnumDeliveryEventType.ACCEPTED,
        deliveryId: 'del-100',
        partnerId: 'partner-200',
        oldStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
        newStatus: EnumDeliveryStatus.ACCEPTED,
        delivery: { ...JSON.parse(JSON.stringify(partnerAnswer(sampleDelivery))), hadRider: true },
        courier: JSON.parse(JSON.stringify(partnerAnswer(sampleDelivery).courier)),
        messageId: message.id,
        sequence: 1,
        occurredAt: message.occurredAt.toISOString(),
      })

      // 2. What it logs names the message, partner id and delivery id, and how it ended
      const allLogs = getAllLogs()
      expect(allLogs).toContain('partner-200')
      expect(allLogs).toContain('del-100')
      expect(allLogs).toContain('delivered')

      // 3. AC-12: Nothing it logs contains customer's name, phone, floor, doorbell or notes
      expect(allLogs).not.toContain(sampleDelivery.dropoffName)
      expect(allLogs).not.toContain(sampleDelivery.dropoffPhoneNumber)
      expect(allLogs).not.toContain(sampleDelivery.dropoffFloor)
      expect(allLogs).not.toContain(sampleDelivery.dropoffDoorbell)
      expect(allLogs).not.toContain('Ring twice')
      expect(allLogs).not.toContain('Floor: 3rd Floor Apt 4B')
    })

    test('omits courier lookup when delivery has no courierId and sends courier null in payload', async () => {
      deliveryRepository.findByIdOrThrow.mockResolvedValue({ ...sampleDelivery, courierId: null })
      addMessage()

      await sender().run()

      expect(courierDomainService.getByIdWithSettings).not.toHaveBeenCalled()
      expect(postedBody().courier).toBeNull()
      expect(postedBody().delivery.hadRider).toBe(false)

      const allLogs = getAllLogs()
      expect(allLogs).not.toContain(sampleDelivery.dropoffName)
      expect(allLogs).not.toContain(sampleDelivery.dropoffPhoneNumber)
      expect(allLogs).not.toContain(sampleDelivery.dropoffFloor)
      expect(allLogs).not.toContain(sampleDelivery.dropoffDoorbell)
    })
  })

  // Before spec 0079 these were checked when the step posted. A message row always names its restaurant now
  // (notifyPartner is only called with one), so "the delivery has no partner" has no row to send; what is left is a
  // restaurant that is gone or has no address when the message is tried.
  describe('Edge and failure cases', () => {
    test.each([
      ['the partner is not found in the database', null],
      ['the partner has no webhookUrl', target(null)],
      ['the partner has an empty webhookUrl', target('')],
    ])('%s: nothing is posted, the message is given up with "no address", and the log holds ids only', async (_how, found) => {
      partnerRepository.findWebhookTarget.mockResolvedValue(found)
      const message = addMessage()

      await sender().run()

      expect(httpService.axiosRef.post).not.toHaveBeenCalled()
      expect(outbox.get(message.id)).toMatchObject({ status: 'GIVEN_UP', lastAnswer: 'no address' })
      expect(loggerWarnSpy).toHaveBeenCalledWith(expect.stringContaining('partner partner-200'))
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
      deliveryRepository.findByIdOrThrow.mockResolvedValue(fullDelivery)
      // An answer that repeats the body, and a second message that fails: neither may reach a log.
      httpService.axiosRef.post
        .mockResolvedValueOnce({ status: 200, data: fullDelivery })
        .mockResolvedValueOnce({ status: 500, data: fullDelivery })
      const consoleWarnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {})
      const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {})
      addMessage()
      outbox.add({ deliveryId: 'del-101', partnerId: 'partner-200' })

      try {
        await sender().run()

        // The restaurant still receives what its own page shows.
        expect(httpService.axiosRef.post).toHaveBeenCalledTimes(2)
        const body = postedBody()
        expect(body.delivery).toEqual({ ...JSON.parse(JSON.stringify(partnerAnswer(fullDelivery))), hadRider: true })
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
          webhookUrl,
        ]) {
          expect(allLogs).not.toContain(detail)
          expect(JSON.stringify(outbox.rows)).not.toContain(detail)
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
      addMessage()

      await newSender(new DeliveryRepository(prisma), new CourierDomainService(new CourierRepository(prisma))).run()

      expect(httpService.axiosRef.post).toHaveBeenCalledTimes(1)
      const json = (httpService.axiosRef.post.mock.calls[0] as PostCall)[1]
      const body = JSON.parse(json)
      // The delivery and courier really went through (so the check below is not vacuous).
      expect(body.delivery.dropoff.dropoffName).toBe('Eleni Papadopoulou')
      expect(body.courier.firstName).toBe('Γιώργος')
      expect(json).not.toContain('searchFold')
      expect('searchFold' in body.delivery).toBe(false)
      expect('searchFold' in body.courier).toBe(false)
      expect(json).not.toContain('ψητοπωλειο')
      expect(json).not.toContain('γιωργοσ')
    })
  })
})

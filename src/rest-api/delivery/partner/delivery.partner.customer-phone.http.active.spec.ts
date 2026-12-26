import { INestApplication, ValidationPipe } from '@nestjs/common'
import { HttpAdapterHost } from '@nestjs/core'
import { Test } from '@nestjs/testing'
import { EnumCountryCode, EnumDeliverableAction, EnumDeliveryStatus } from '@prisma/types'
import request from 'supertest'
import { CUSTOMER_PHONE_SENTENCE } from 'src/domains/delivery/customer-phone'
import { HttpExceptionFilter } from 'src/filters/HttpExceptions.filter'
import { el } from 'src/localization/el'
import { en } from 'src/localization/en'
import { DeliveryEventRepository } from 'src/persistence/repositories/delivery-event.repository'
import { DeliveryQuoteRepository } from 'src/persistence/repositories/delivery-quote.repository'
import { PartnerChargeRepository } from 'src/persistence/repositories/partner-charge.repository'
import { SplitRequestRepository } from 'src/persistence/repositories/split-request.repository'
import { DeliveryEventService } from 'src/services/delivery-event/delivery-event.service'
import { DeliveryPartnerRestApiController } from './delivery.partner.rest-api.controller'
import { DeliveryPartnerRestApiService } from './delivery.partner.rest-api.service'

// Row 384, as the restaurant's app meets it: a real create request through the same input check and error filter as
// main.ts, with the real service behind them. Only the database side is replaced.
describe('Row 384: the customer phone on a new order', () => {
  let app: INestApplication
  const createDelivery = jest.fn()
  const writeWithEvents = jest.fn()
  const readQuote = jest.fn()
  const readPartner = jest.fn()
  const writeLocation = jest.fn()

  const stored = {
    id: 'del-384',
    partnerId: 'partner-384',
    status: EnumDeliveryStatus.ASSIGNING_COURIER,
    createdAt: new Date(),
    deliveryQuoteId: 'quote-384',
    dropoffLocationId: 'loc-dropoff',
    pickupNotes: 'Back door',
    dropoffNotes: 'Ring twice',
    dropoffSellerNotes: 'Ring twice',
    tips: 0,
    legCount: null,
    courierId: null,
  }

  const verification = {
    signature: false,
    signatureRequirement: { enabled: false, collectSignerName: false, collectSignerRelationship: false },
    barcodes: [],
    identification: { minAge: 18, noSobrietyCheck: true },
    picture: false,
  }
  const address = {
    streetAddress: 'Iasonos 10',
    city: 'Volos',
    state: 'Thessaly',
    zipCode: '38221',
    countryCode: EnumCountryCode.GR,
    houseNumber: '10',
  }
  const createBody = {
    quoteId: 'quote-384',
    pickupName: 'Nikos',
    pickupAddress: address,
    pickupPhoneNumber: '+302421012345',
    pickupBusinessName: 'Nosh',
    pickupLatitude: 39.362,
    pickupLongitude: 22.945,
    pickupNotes: 'Back door',
    pickupVerification: verification,
    dropoffName: 'Maria',
    dropoffAddress: address,
    dropoffPhoneNumber: '+306912345678',
    dropoffBusinessName: '',
    dropoffLatitude: 39.365,
    dropoffLongitude: 22.948,
    dropoffNotes: 'Ring twice',
    dropoffSellerNotes: 'Ring twice',
    dropoffVerification: verification,
    returnVerification: verification,
    orderItems: [{ name: 'Souvlaki pita', quantity: 2, size: 'MEDIUM' }],
    deliverableAction: EnumDeliverableAction.MEET_AT_DOOR,
    orderReference: 'ORD-384',
    orderTotalValue: 1250,
    tip: 0,
    requiresDropoffSignature: false,
    requiresId: false,
  }

  beforeAll(async () => {
    const quote = {
      id: 'quote-384',
      expiresAt: new Date(Date.now() + 60 * 60_000),
      pickupLocationId: 'loc-pickup',
      dropoffLocationId: 'loc-dropoff',
      currency: 'EUR',
      quote: 300,
    }
    const points = [
      { id: 'loc-pickup', latitude: 39.362, longitude: 22.945 },
      { id: 'loc-dropoff', latitude: 39.365, longitude: 22.948 },
    ]
    readQuote.mockImplementation(async () => quote)
    readPartner.mockImplementation(async () => ({ id: 'partner-384', disabledAt: null, pausedUntil: null }))
    writeLocation.mockImplementation(async () => points[1])
    // The real service, built by hand with only the methods a create and an edit call.
    const service = new DeliveryPartnerRestApiService(
      { getByIdOrThrow: readQuote } as any,
      {
        create: createDelivery,
        getByDeliveryQuoteId: async () => null,
        getByIdOrThrow: async () => stored,
        boxSizeConfirmFor: () => null,
      } as any,
      { getById: readPartner } as any,
      {
        getByIds: async () => points,
        getById: async () => points[1],
        findOrCreate: writeLocation,
      } as any,
      {} as any,
      { isValidDeliveryLocationDrift: async () => true } as any,
      { findOn: async () => null } as any,
      { instanceConfig: { getRestaurantHistoryDays: async () => 30 } } as any,
      { writeWithEvents, notifyJobEdited: async () => undefined } as any,
      {} as any
    )

    const moduleRef = await Test.createTestingModule({
      controllers: [DeliveryPartnerRestApiController],
      providers: [
        { provide: DeliveryPartnerRestApiService, useValue: service },
        { provide: DeliveryEventService, useValue: {} },
        { provide: SplitRequestRepository, useValue: {} },
        { provide: PartnerChargeRepository, useValue: { findCancellationChargesForPartner: async () => new Map() } },
        { provide: DeliveryEventRepository, useValue: { findPickedUpIds: async () => new Set() } },
        { provide: DeliveryQuoteRepository, useValue: { findWeatherFeesForRestaurant: async () => new Map() } },
      ],
    }).compile()

    app = moduleRef.createNestApplication()
    // @CurrentUserPartner() reads req.currentPartner, which AuthMiddleware sets in production.
    app.use((req: any, _res: any, next: () => void) => {
      req.currentPartner = { id: 'partner-384' }
      next()
    })
    app.useGlobalPipes(new ValidationPipe({ transform: true, transformOptions: { enableImplicitConversion: true } }))
    app.useGlobalFilters(new HttpExceptionFilter(app.get(HttpAdapterHost).httpAdapter))
    await app.init()
  })

  beforeEach(() => {
    createDelivery.mockReset().mockResolvedValue(stored)
    writeWithEvents.mockReset().mockResolvedValue(true)
    readQuote.mockClear()
    readPartner.mockClear()
    writeLocation.mockClear()
  })

  afterAll(async () => {
    await app?.close()
  })

  const CREATE = '/api/partner/v1/deliveries'
  const create = (dropoffPhoneNumber: string) =>
    request(app.getHttpServer())
      .post(CREATE)
      .send({ ...createBody, dropoffPhoneNumber })

  it.each([
    ['6912345678', '+306912345678'],
    ['691 234 5678', '+306912345678'],
    ['+30 691 234 5678', '+306912345678'],
    ['+30 (0)691 234 5678', '+306912345678'],
    ['0030 691-234-5678', '+306912345678'],
    ['2421012345', '+302421012345'],
    ['+39 06 1234 5678', '+390612345678'],
    ['+33 (0)6 12 34 56 78', '+33612345678'],
  ])('%j is accepted and stored as %j', async (typed, saved) => {
    const res = await create(typed)

    expect(res.status).toBe(201)
    expect(createDelivery).toHaveBeenCalledTimes(1)
    expect(createDelivery.mock.calls[0][0].dropoffPhoneNumber).toBe(saved)
  })

  it.each(['no phone', 'δεν έχει', '', '   ', '12', '123456', '6912', '+30 691'])(
    '%j answers 400 CUSTOMER_PHONE, before anything is read or written',
    async (typed) => {
      const res = await create(typed)

      expect(res.status).toBe(400)
      expect(res.body).toEqual({
        statusCode: 400,
        error: 'Bad Request',
        code: 'CUSTOMER_PHONE',
        message: "Write the customer's whole phone number. A number from another country needs its country code.",
      })
      expect(readQuote).not.toHaveBeenCalled()
      expect(readPartner).not.toHaveBeenCalled()
      expect(writeLocation).not.toHaveBeenCalled()
      expect(createDelivery).not.toHaveBeenCalled()
      expect(writeWithEvents).not.toHaveBeenCalled()
    }
  )

  // 90,000 spaces: just inside the size of body the server reads.
  it('answers a very long hostile phone quickly', async () => {
    const started = Date.now()

    const res = await create('+300' + ' '.repeat(90_000) + 'x')

    expect(Date.now() - started).toBeLessThan(1000)
    expect([201, 400]).toContain(res.status)
  })

  it('the refusal has English and Greek words', () => {
    expect(en.server.error.CUSTOMER_PHONE).toBe(CUSTOMER_PHONE_SENTENCE)
    expect(el.server.error.CUSTOMER_PHONE).toMatch(/[\u0370-\u03ff]/)
  })
})

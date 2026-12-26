import { INestApplication, ValidationPipe } from '@nestjs/common'
import { HttpAdapterHost } from '@nestjs/core'
import { Test } from '@nestjs/testing'
import { EnumCountryCode, EnumDeliverableAction, EnumDeliveryStatus } from '@prisma/types'
import request from 'supertest'
import { HttpExceptionFilter } from 'src/filters/HttpExceptions.filter'
import { DeliveryEventRepository } from 'src/persistence/repositories/delivery-event.repository'
import { DeliveryQuoteRepository } from 'src/persistence/repositories/delivery-quote.repository'
import { PartnerChargeRepository } from 'src/persistence/repositories/partner-charge.repository'
import { SplitRequestRepository } from 'src/persistence/repositories/split-request.repository'
import { DeliveryEventService } from 'src/services/delivery-event/delivery-event.service'
import { DeliveryPartnerRestApiController } from './delivery.partner.rest-api.controller'
import { DeliveryPartnerRestApiService } from './delivery.partner.rest-api.service'

// Row 281, as the restaurant's app meets it: a real request through the same input check and error filter as main.ts,
// with the real service behind them. Only the database side is replaced. The service tests cannot see two things that
// matter here: that the answer carries the code the app turns into Greek, and that the input check in front of the
// service leaves notes alone. A plain @MaxLength(255) there would answer first, in English and with no code.
describe('Row 281: note length on the partner delivery routes', () => {
  let app: INestApplication
  const createDelivery = jest.fn()
  const writeWithEvents = jest.fn()

  const stored = {
    id: 'del-281',
    partnerId: 'partner-281',
    status: EnumDeliveryStatus.ASSIGNING_COURIER,
    createdAt: new Date(),
    deliveryQuoteId: 'quote-281',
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
    quoteId: 'quote-281',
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
    orderReference: 'ORD-281',
    orderTotalValue: 1250,
    tip: 0,
    requiresDropoffSignature: false,
    requiresId: false,
  }

  beforeAll(async () => {
    const quote = {
      id: 'quote-281',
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
    // The real service, built by hand with only the methods a create and an edit call.
    const service = new DeliveryPartnerRestApiService(
      { getByIdOrThrow: async () => quote } as any,
      {
        create: createDelivery,
        getByDeliveryQuoteId: async () => null,
        getByIdOrThrow: async () => stored,
        boxSizeConfirmFor: () => null,
      } as any,
      { getById: async () => ({ id: 'partner-281', disabledAt: null, pausedUntil: null }) } as any,
      {
        getByIds: async () => points,
        getById: async () => points[1],
        findOrCreate: async () => points[1],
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
      req.currentPartner = { id: 'partner-281' }
      next()
    })
    app.useGlobalPipes(new ValidationPipe({ transform: true, transformOptions: { enableImplicitConversion: true } }))
    app.useGlobalFilters(new HttpExceptionFilter(app.get(HttpAdapterHost).httpAdapter))
    await app.init()
  })

  beforeEach(() => {
    createDelivery.mockReset().mockResolvedValue(stored)
    writeWithEvents.mockReset().mockResolvedValue(true)
  })

  afterAll(async () => {
    await app?.close()
  })

  const CREATE = '/api/partner/v1/deliveries'
  const EDIT = '/api/partner/v1/deliveries/del-281'
  const PICKUP = { code: 'PICKUP_NOTE_LENGTH', message: 'Write the pickup note in 255 characters or fewer.' }
  const DROPOFF = { code: 'DROPOFF_NOTE_LENGTH', message: 'Write the drop off note in 255 characters or fewer.' }

  it.each([
    ['create', 'pickupNotes', CREATE, createBody, PICKUP],
    ['create', 'dropoffNotes', CREATE, createBody, DROPOFF],
    ['create', 'dropoffSellerNotes', CREATE, createBody, DROPOFF],
    ['edit', 'pickupNotes', EDIT, {}, PICKUP],
    ['edit', 'dropoffNotes', EDIT, {}, DROPOFF],
  ])('%s with a 256 character %s answers 400 with its code and sentence, and writes nothing', async (_route, field, url, body, refusal) => {
    const res = await request(app.getHttpServer())
      .post(url)
      .send({ ...body, [field]: 'α'.repeat(256) })

    expect(res.status).toBe(400)
    expect(res.body).toEqual({ statusCode: 400, error: 'Bad Request', ...refusal })
    expect(createDelivery).not.toHaveBeenCalled()
    expect(writeWithEvents).not.toHaveBeenCalled()
  })

  it('a create with 255 emoji in each note is accepted and hands over every one of them', async () => {
    const note = '🔔'.repeat(255)
    const res = await request(app.getHttpServer())
      .post(CREATE)
      .send({ ...createBody, pickupNotes: note, dropoffNotes: note, dropoffSellerNotes: note })

    expect(res.status).toBe(201)
    expect(createDelivery).toHaveBeenCalledTimes(1)
    expect(createDelivery.mock.calls[0][0]).toMatchObject({
      pickupNotes: note,
      dropoffNotes: note,
      dropoffSellerNotes: note,
    })
  })

  it('an edit with 255 emoji in each note is accepted and hands over every one of them', async () => {
    const note = '🔔'.repeat(255)
    const res = await request(app.getHttpServer()).post(EDIT).send({ pickupNotes: note, dropoffNotes: note })

    expect(res.status).toBe(201)
    expect(writeWithEvents).toHaveBeenCalledTimes(1)
    expect(writeWithEvents.mock.calls[0][2]).toMatchObject({ pickupNotes: note, dropoffNotes: note })
  })

  // Row 401: a restaurant's own reference is at most 150 characters. Above that the input check answers 400.
  describe('Row 401: the length of the order reference', () => {
    it.each([
      ['create', CREATE, createBody],
      ['edit', EDIT, {}],
    ])('%s with 151 characters answers 400 and writes nothing', async (_route, url, body) => {
      const res = await request(app.getHttpServer())
        .post(url)
        .send({ ...body, orderReference: 'A'.repeat(151) })

      expect(res.status).toBe(400)
      expect(JSON.stringify(res.body.message)).toContain('orderReference must be shorter than or equal to 150 characters')
      expect(createDelivery).not.toHaveBeenCalled()
      expect(writeWithEvents).not.toHaveBeenCalled()
    })

    // The second is what a leg stores: 100 typed characters, a # and a quote id of 25.
    it.each([
      ['150 characters', 'A'.repeat(150)],
      ["a leg's stored reference", `${'A'.repeat(100)}#${'c'.repeat(25)}`],
    ])('create and edit take %s whole', async (_name, orderReference) => {
      const created = await request(app.getHttpServer()).post(CREATE).send({ ...createBody, orderReference })
      const edited = await request(app.getHttpServer()).post(EDIT).send({ orderReference })

      expect([created.status, edited.status]).toEqual([201, 201])
      expect(createDelivery.mock.calls[0][0]).toMatchObject({ orderReference })
      expect(writeWithEvents.mock.calls[0][2]).toMatchObject({ orderReference })
    })

    it.each([
      ['left out', { pickupNotes: 'Side door' }],
      ['empty', { orderReference: '' }],
    ])('an edit with the reference %s is still taken', async (_name, body) => {
      const res = await request(app.getHttpServer()).post(EDIT).send(body)

      expect(res.status).toBe(201)
      expect(writeWithEvents).toHaveBeenCalledTimes(1)
    })
  })
})

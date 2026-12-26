import { INestApplication, ValidationPipe } from '@nestjs/common'
import { HttpAdapterHost } from '@nestjs/core'
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger'
import { Test } from '@nestjs/testing'
import { EnumCountryCode, EnumDeliverableAction, EnumUndeliverableAction } from '@prisma/types'
import request from 'supertest'
import { LocationDomainService } from 'src/domains/location/location.domain.service'
import { HttpExceptionFilter } from 'src/filters/HttpExceptions.filter'
import { LocationRepository } from 'src/persistence/repositories/location.repository'
import { DeliveryEventRepository } from 'src/persistence/repositories/delivery-event.repository'
import { DeliveryQuoteRepository } from 'src/persistence/repositories/delivery-quote.repository'
import { PartnerChargeRepository } from 'src/persistence/repositories/partner-charge.repository'
import { SplitRequestRepository } from 'src/persistence/repositories/split-request.repository'
import { DeliveryEventService } from 'src/services/delivery-event/delivery-event.service'
import { DeliveryQuotePartnerRestApiController } from 'src/rest-api/delivery-quote/partner/delivery-quote.partner.rest-api.controller'
import { DeliveryQuotePartnerRestApiService } from 'src/rest-api/delivery-quote/partner/delivery-quote.partner.rest-api.service'
import { TestingAdminRestApiController } from 'src/rest-api/testing/admin/testing.admin.rest-api.controller'
import { TestingAdminRestApiService } from 'src/rest-api/testing/admin/testing.admin.rest-api.service'
import { DeliveryPartnerRestApiController } from './delivery.partner.rest-api.controller'
import { DeliveryPartnerRestApiService } from './delivery.partner.rest-api.service'

// Row 332: real HTTP requests through src/main.ts's global ValidationPipe and HttpExceptionFilter on all three
// address-accepting routes (partner quote, partner order create, admin test delivery create).
describe('Row 332: streetAddress validation, normalization, storage, and API docs across all three routes', () => {
  let app: INestApplication
  const createQuote = jest.fn()
  const createOrder = jest.fn()
  const createTestDelivery = jest.fn()

  const baseAddress = {
    streetAddress: 'Κοραή 5',
    city: 'Volos',
    state: 'Thessaly',
    zipCode: '38221',
    countryCode: EnumCountryCode.GR,
    houseNumber: '5',
  }

  const verification = {
    signature: false,
    signatureRequirement: { enabled: false, collectSignerName: false, collectSignerRelationship: false },
    barcodes: [],
    identification: { minAge: 18, noSobrietyCheck: true },
    picture: false,
  }

  const baseQuoteBody = {
    pickupAddress: baseAddress,
    dropoffAddress: baseAddress,
    pickupLatitude: 39.362,
    pickupLongitude: 22.945,
    dropoffLatitude: 39.365,
    dropoffLongitude: 22.948,
    orderTotalValue: 1250,
  }

  const baseOrderBody = {
    quoteId: 'quote-332',
    pickupName: 'Nikos',
    pickupAddress: baseAddress,
    pickupPhoneNumber: '+302421012345',
    pickupBusinessName: 'Nosh',
    pickupLatitude: 39.362,
    pickupLongitude: 22.945,
    pickupNotes: 'Back door',
    pickupVerification: verification,
    dropoffName: 'Maria',
    dropoffAddress: baseAddress,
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
    undeliverableAction: EnumUndeliverableAction.RETURN,
    orderReference: 'ORD-332',
    orderTotalValue: 1250,
    tip: 0,
    pickupReadyAt: new Date().toISOString(),
    pickupDeadlineAt: new Date(Date.now() + 15 * 60_000).toISOString(),
    dropoffReadyAt: new Date(Date.now() + 20 * 60_000).toISOString(),
    dropoffDeadlineAt: new Date(Date.now() + 45 * 60_000).toISOString(),
  }

  const baseAdminTestBody = {
    partnerId: 'partner-332',
    pickupName: 'Nikos',
    pickupAddress: baseAddress,
    pickupPhoneNumber: '+302421012345',
    pickupBusinessName: 'Nosh',
    pickupLatitude: 39.362,
    pickupLongitude: 22.945,
    pickupNotes: 'Back door',
    pickupVerification: verification,
    dropoffName: 'Maria',
    dropoffAddress: baseAddress,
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
    undeliverableAction: EnumUndeliverableAction.RETURN,
    orderReference: 'ORD-332',
    orderTotalValue: 1250,
    pickupReadyAt: new Date().toISOString(),
    pickupDeadlineAt: new Date(Date.now() + 15 * 60_000).toISOString(),
    dropoffReadyAt: new Date(Date.now() + 20 * 60_000).toISOString(),
    dropoffDeadlineAt: new Date(Date.now() + 45 * 60_000).toISOString(),
  }

  const QUOTE_URL = '/api/partner/v1/delivery-quotes'
  const ORDER_URL = '/api/partner/v1/deliveries'
  const ADMIN_TEST_URL = '/api/admin/v1/testing/create-test-delivery'

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [
        DeliveryQuotePartnerRestApiController,
        DeliveryPartnerRestApiController,
        TestingAdminRestApiController,
      ],
      providers: [
        { provide: DeliveryQuotePartnerRestApiService, useValue: { create: createQuote } },
        { provide: DeliveryPartnerRestApiService, useValue: { create: createOrder } },
        { provide: TestingAdminRestApiService, useValue: { createTestQuoteAndDelivery: createTestDelivery } },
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
      req.currentPartner = { id: 'partner-332' }
      next()
    })
    // Exact global ValidationPipe options from src/main.ts.
    app.useGlobalPipes(new ValidationPipe({ transform: true, transformOptions: { enableImplicitConversion: true } }))
    app.useGlobalFilters(new HttpExceptionFilter(app.get(HttpAdapterHost).httpAdapter))
    await app.init()
  })

  beforeEach(() => {
    createQuote.mockReset().mockResolvedValue({
      deliveryQuote: {
        id: 'quote-332',
        createdAt: new Date(),
        expiresAt: new Date(Date.now() + 60_000),
        currency: 'EUR',
        quote: 300,
        dropoffEta: new Date(),
        duration: 15,
        pickupLocationId: 'loc-p',
        dropoffLocationId: 'loc-d',
        partnerId: 'partner-332',
        distance: 2,
        distanceUnit: 'KM',
        baseFee: 200,
        distanceFee: 100,
      },
    })
    createOrder.mockReset().mockResolvedValue({ id: 'del-332' })
    createTestDelivery.mockReset().mockResolvedValue({ id: 'del-test-332' })
  })

  afterAll(async () => {
    await app?.close()
  })

  const ROUTES = [
    {
      name: 'partner quote (POST /api/partner/v1/delivery-quotes)',
      url: QUOTE_URL,
      body: baseQuoteBody,
      mock: createQuote,
      dtoFromCall: () => createQuote.mock.calls[0][1],
    },
    {
      name: 'partner order (POST /api/partner/v1/deliveries)',
      url: ORDER_URL,
      body: baseOrderBody,
      mock: createOrder,
      dtoFromCall: () => createOrder.mock.calls[0][1],
    },
    {
      name: 'admin test delivery (POST /api/admin/v1/testing/create-test-delivery)',
      url: ADMIN_TEST_URL,
      body: baseAdminTestBody,
      mock: createTestDelivery,
      dtoFromCall: () => createTestDelivery.mock.calls[0][0],
    },
  ] as const

  const BAD_VALUES: readonly [string, unknown][] = [
    ['number', 42],
    ['boolean true', true],
    ['object', { street: 'Κοραή 5' }],
    ['list with a number', ['Κοραή 5', 5]],
    ['list with boolean true', [true]],
    ['list with an object', [{ street: 'Κοραή 5' }]],
    ['nested list', [['Κοραή 5']]],
  ]

  describe.each(ROUTES)('$name', ({ url, body, mock, dtoFromCall }) => {
    it('keeps a street sent as text whole ("Κοραή 5", never "Κ") and stores it whole via LocationDomainService', async () => {
      const res = await request(app.getHttpServer())
        .post(url)
        .send({
          ...body,
          pickupAddress: { ...baseAddress, streetAddress: 'Κοραή 5' },
          dropoffAddress: { ...baseAddress, streetAddress: ['Κοραή 5', '2ος όροφος'] },
        })

      expect(res.status).toBe(201)
      expect(mock).toHaveBeenCalledTimes(1)
      const dto = dtoFromCall()
      expect(dto.pickupAddress.streetAddress).toEqual(['Κοραή 5'])
      expect(dto.dropoffAddress.streetAddress).toEqual(['Κοραή 5, 2ος όροφος'])

      // Pass the transformed address straight into LocationDomainService.findOrCreate to verify whole storage.
      const repo = {
        findByAddress: jest.fn().mockResolvedValue(null),
        claimForUse: jest.fn(),
        create: jest.fn().mockImplementation((input) => Promise.resolve({ id: 'loc-new', ...input })),
      }
      const locationService = new LocationDomainService(repo as unknown as LocationRepository)

      await locationService.findOrCreate({
        ...dto.pickupAddress,
        latitude: 39.362,
        longitude: 22.945,
      })
      expect(repo.findByAddress).toHaveBeenCalledWith(expect.objectContaining({ street: 'Κοραή 5' }))
      expect(repo.create).toHaveBeenCalledWith(expect.objectContaining({ street: 'Κοραή 5' }))

      await locationService.findOrCreate({
        ...dto.dropoffAddress,
        latitude: 39.365,
        longitude: 22.948,
      })
      expect(repo.findByAddress).toHaveBeenLastCalledWith(expect.objectContaining({ street: 'Κοραή 5, 2ος όροφος' }))
      expect(repo.create).toHaveBeenLastCalledWith(expect.objectContaining({ street: 'Κοραή 5, 2ος όροφος' }))
    })

    it.each([
      ['missing street', undefined],
      ['null', null],
      ['empty text', ''],
      ['empty list', []],
      ['only spaces', '   '],
      ['list of only spaces', [' ', '']],
    ])('stores %s as none (null) on both search and create', async (_label, sentStreet) => {
      const addressWithoutStreet: Record<string, unknown> = { ...baseAddress }
      if (sentStreet === undefined) {
        delete addressWithoutStreet.streetAddress
      } else {
        addressWithoutStreet.streetAddress = sentStreet
      }

      const res = await request(app.getHttpServer())
        .post(url)
        .send({ ...body, dropoffAddress: addressWithoutStreet })

      expect(res.status).toBe(201)
      expect(mock).toHaveBeenCalledTimes(1)
      const dto = dtoFromCall()
      expect(dto.dropoffAddress.streetAddress ?? []).toEqual([])

      const repo = {
        findByAddress: jest.fn().mockResolvedValue(null),
        claimForUse: jest.fn(),
        create: jest.fn().mockImplementation((input) => Promise.resolve({ id: 'loc-new', ...input })),
      }
      const locationService = new LocationDomainService(repo as unknown as LocationRepository)
      await locationService.findOrCreate({
        ...dto.dropoffAddress,
        latitude: 39.365,
        longitude: 22.948,
      })

      expect(repo.findByAddress).toHaveBeenCalledWith(expect.objectContaining({ street: null }))
      expect(repo.create).toHaveBeenCalledWith(expect.objectContaining({ street: null }))
    })

    it.each(BAD_VALUES)(
      'answers 400 with one plain sentence when dropoffAddress.streetAddress is %s, and calls no service',
      async (_label, badValue) => {
        const res = await request(app.getHttpServer())
          .post(url)
          .send({
            ...body,
            dropoffAddress: { ...baseAddress, streetAddress: badValue },
          })

        expect(res.status).toBe(400)
        expect(res.body.message).toBe('streetAddress must be sent as text, or as a list of texts')
        expect(mock).not.toHaveBeenCalled()
      }
    )

    it('answers 400 with one plain sentence when pickupAddress.streetAddress is invalid, and calls no service', async () => {
      const res = await request(app.getHttpServer())
        .post(url)
        .send({
          ...body,
          pickupAddress: { ...baseAddress, streetAddress: ['Κοραή', 5] },
        })

      expect(res.status).toBe(400)
      expect(res.body.message).toBe('streetAddress must be sent as text, or as a list of texts')
      expect(mock).not.toHaveBeenCalled()
    })

    const sendDropoffStreet = (streetAddress: unknown) =>
      request(app.getHttpServer())
        .post(url)
        .send({ ...body, dropoffAddress: { ...baseAddress, streetAddress } })

    it('takes a street of exactly 255 characters after joining', async () => {
      const res = await sendDropoffStreet(['α'.repeat(126), 'β'.repeat(127)])

      expect(res.status).toBe(201)
      expect(dtoFromCall().dropoffAddress.streetAddress[0]).toHaveLength(255)
    })

    it.each([
      ['one text', 'α'.repeat(256)],
      ['two lines that only together are too long', ['α'.repeat(127), 'β'.repeat(127)]],
    ])('answers 400 for a street of 256 characters (%s), and calls no service', async (_label, street) => {
      const res = await sendDropoffStreet(street)

      expect(res.status).toBe(400)
      expect(res.body.message).toBe('streetAddress must be 255 characters or fewer')
      expect(mock).not.toHaveBeenCalled()
    })

    it.each([
      ['tabs and line breaks', 'Κοραή\t\t5\r\nΒόλος\n', 'Κοραή 5 Βόλος'],
      ['the NUL character', 'Κοραή\u0000 5', 'Κοραή 5'],
      ['half of a cut emoji', 'Κοραή 5 \uD83D', 'Κοραή 5'],
      ['a whole emoji, which is kept', 'Κοραή 5 \uD83D\uDE00', 'Κοραή 5 \uD83D\uDE00'],
    ])('cleans a street with %s', async (_label, sent, stored) => {
      const res = await sendDropoffStreet(sent)

      expect(res.status).toBe(201)
      expect(dtoFromCall().dropoffAddress.streetAddress).toEqual([stored])
    })
  })

  describe('Swagger API docs for streetAddress', () => {
    // The document a partner reads, built by @nestjs/swagger from the controllers above.
    const schemaOf = (document: any, schema: { $ref?: string; allOf?: Array<{ $ref: string }> }) => {
      const ref = schema.$ref ?? schema.allOf?.[0]?.$ref
      return ref ? document.components.schemas[ref.split('/').pop() as string] : schema
    }

    it.each([
      ['partner order', ORDER_URL],
      ['partner quote', QUOTE_URL],
    ])("%s shows each address's own fields, with the street as optional text or list of texts", (_name, url) => {
      const document: any = SwaggerModule.createDocument(app, new DocumentBuilder().build())
      const bodySchema = schemaOf(document, document.paths[url].post.requestBody.content['application/json'].schema)

      for (const slot of ['pickupAddress', 'dropoffAddress']) {
        const address = schemaOf(document, bodySchema.properties[slot])

        expect(Object.keys(address.properties)).toEqual(
          expect.arrayContaining(['streetAddress', 'city', 'state', 'zipCode', 'countryCode', 'houseNumber'])
        )
        expect(address.required).not.toContain('streetAddress')
        expect(address.properties.streetAddress.oneOf).toEqual([
          { type: 'string' },
          { type: 'array', items: { type: 'string' } },
        ])
        expect(address.properties.streetAddress.description).toContain('255 characters at most')
      }
    })
  })
})

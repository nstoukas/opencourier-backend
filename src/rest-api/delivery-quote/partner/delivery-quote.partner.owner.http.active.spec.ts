import { INestApplication, ValidationPipe } from '@nestjs/common'
import { HttpAdapterHost } from '@nestjs/core'
import { Test } from '@nestjs/testing'
import { EnumCountryCode, EnumDeliverableAction, EnumDeliveryStatus, Prisma } from '@prisma/types'
import request from 'supertest'
import { DeliveryQuoteDomainService } from 'src/domains/delivery-quote/delivery-quote.domain.service'
import { HttpExceptionFilter } from 'src/filters/HttpExceptions.filter'
import { UnknownErrorsFilter } from 'src/filters/UnknownErrors.filter'
import { DeliveryQuoteRepository } from 'src/persistence/repositories/delivery-quote.repository'
import { DeliveryEventRepository } from 'src/persistence/repositories/delivery-event.repository'
import { PartnerChargeRepository } from 'src/persistence/repositories/partner-charge.repository'
import { SplitRequestRepository } from 'src/persistence/repositories/split-request.repository'
import { DeliveryPartnerRestApiController } from 'src/rest-api/delivery/partner/delivery.partner.rest-api.controller'
import { DeliveryPartnerRestApiService } from 'src/rest-api/delivery/partner/delivery.partner.rest-api.service'
import { DeliveryQuotePartnerRestApiController } from './delivery-quote.partner.rest-api.controller'
import { DeliveryQuotePartnerRestApiService } from './delivery-quote.partner.rest-api.service'

// Row 290: reading, or ordering from, another restaurant's price quote answers exactly as for a quote that does not
// exist. Real requests through main.ts's input check and error filters, down to the real quote repository. Only Prisma
// is replaced, by a stand in that searches with the whole `where` it is given and throws Prisma's own error.

type Row = Record<string, any>

const OWN = 'partner-own'
const OTHER = 'partner-other'
const HOUR_MS = 60 * 60_000

function quoteRow(id: string, overrides: Row = {}): Row {
  return {
    id,
    quote: 300,
    quoteRangeFrom: 300,
    quoteRangeTo: 300,
    feePercentage: 0,
    source: 'PARTNER',
    baseFee: 250,
    distanceFee: 50,
    currency: 'EUR',
    duration: 12,
    distance: 1.5,
    distanceUnit: 'KILOMETERS',
    pickupPhoneNumber: '+302421000001',
    pickupName: null,
    dropoffPhoneNumber: `+3069-${id}`,
    dropoffName: `Customer of ${id}`,
    expiresAt: new Date(Date.now() + HOUR_MS),
    pickupReadyAt: null,
    pickupDeadlineAt: null,
    dropoffReadyAt: null,
    dropoffEta: null,
    dropoffDeadlineAt: null,
    orderTotalValue: 1250,
    createdAt: new Date(),
    updatedAt: new Date(),
    pickupLocationId: 'loc-pickup',
    dropoffLocationId: 'loc-dropoff',
    partnerId: OWN,
    deliveryId: null,
    ...overrides,
  }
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
const orderBody = (quoteId: string, more: Row = {}) => ({
  quoteId,
  pickupName: 'Nikos',
  pickupAddress: address,
  pickupPhoneNumber: '+302421012345',
  pickupBusinessName: 'Nosh',
  pickupLatitude: 39.362,
  pickupLongitude: 22.945,
  pickupNotes: '',
  pickupVerification: verification,
  dropoffName: 'Maria',
  dropoffAddress: address,
  dropoffPhoneNumber: '+306912345678',
  dropoffBusinessName: '',
  dropoffLatitude: 39.365,
  dropoffLongitude: 22.948,
  dropoffNotes: '',
  dropoffSellerNotes: '',
  dropoffVerification: verification,
  returnVerification: verification,
  orderItems: [{ name: 'Souvlaki pita', quantity: 2, size: 'MEDIUM' }],
  deliverableAction: EnumDeliverableAction.MEET_AT_DOOR,
  orderReference: 'ORD-290',
  orderTotalValue: 1250,
  tip: 0,
  requiresDropoffSignature: false,
  requiresId: false,
  ...more,
})

describe("Row 290: a restaurant's price quotes are its own", () => {
  let app: INestApplication
  let quotes: Row[]
  // The deliveries made, each from one quote. `create` is the only write an order makes here.
  let deliveries: Row[]
  const createDelivery = jest.fn(async (data: Row) => {
    const made = {
      ...data,
      id: `del-${deliveries.length + 1}`,
      status: EnumDeliveryStatus.ASSIGNING_COURIER,
      createdAt: new Date(),
      courierId: null,
    }
    deliveries.push(made)
    return made
  })

  beforeAll(async () => {
    // Prisma's rule: every field of the `where` must match, and a field left undefined is not asked about.
    const findQuote = async ({ where }: { where: Row }) =>
      quotes.find((row) => Object.entries(where).every(([field, value]) => value === undefined || row[field] === value)) ??
      null
    const prisma = {
      deliveryQuote: {
        findUnique: findQuote,
        findUniqueOrThrow: async (args: { where: Row }) => {
          const row = await findQuote(args)
          if (!row) throw new Prisma.NotFoundError('No DeliveryQuote found', '5')
          return row
        },
      },
    }
    const quoteDomainService = new DeliveryQuoteDomainService(
      {} as any,
      new DeliveryQuoteRepository(prisma as any),
      {} as any
    )
    const points = [
      { id: 'loc-pickup', latitude: 39.362, longitude: 22.945 },
      { id: 'loc-dropoff', latitude: 39.365, longitude: 22.948 },
    ]
    const deliveryService = new DeliveryPartnerRestApiService(
      quoteDomainService,
      {
        create: createDelivery,
        getByDeliveryQuoteId: async (id: string) => deliveries.find((row) => row.deliveryQuoteId === id) ?? null,
        getOrderLegsOf: async (partnerId: string, reference: string) =>
          deliveries.filter((row) => row.partnerId === partnerId && row.orderReference === reference),
      } as any,
      { getById: async (id: string) => ({ id, disabledAt: null, pausedUntil: null }) } as any,
      { getByIds: async () => points, findOrCreate: async () => points[1] } as any,
      {} as any,
      { isValidDeliveryLocationDrift: async () => true } as any,
      { findOn: async () => null } as any,
      {} as any,
      {} as any,
      {} as any
    )
    const quoteService = Object.create(DeliveryQuotePartnerRestApiService.prototype)
    quoteService.deliveryQuoteDomainService = quoteDomainService

    const moduleRef = await Test.createTestingModule({
      controllers: [DeliveryQuotePartnerRestApiController, DeliveryPartnerRestApiController],
      providers: [
        { provide: DeliveryQuotePartnerRestApiService, useValue: quoteService },
        { provide: DeliveryPartnerRestApiService, useValue: deliveryService },
        { provide: SplitRequestRepository, useValue: {} },
        { provide: PartnerChargeRepository, useValue: { findCancellationChargesForPartner: async () => new Map() } },
        { provide: DeliveryEventRepository, useValue: { findPickedUpIds: async () => new Set() } },
        { provide: DeliveryQuoteRepository, useValue: { findWeatherFeesForRestaurant: async () => new Map() } },
      ],
    }).compile()
    app = moduleRef.createNestApplication()
    // @CurrentUserPartner() reads req.currentPartner, which AuthMiddleware sets in production.
    app.use((req: any, _res: any, next: () => void) => {
      req.currentPartner = { id: OWN }
      next()
    })
    app.useGlobalPipes(new ValidationPipe({ transform: true, transformOptions: { enableImplicitConversion: true } }))
    app.useGlobalFilters(new UnknownErrorsFilter(), new HttpExceptionFilter(app.get(HttpAdapterHost).httpAdapter))
    await app.init()
  })

  afterAll(async () => {
    await app?.close()
  })

  beforeEach(() => {
    createDelivery.mockClear()
    quotes = [
      quoteRow('own-quote'),
      quoteRow('own-quote-2'),
      quoteRow('own-expired', { expiresAt: new Date(Date.now() - HOUR_MS) }),
      quoteRow('own-used'),
      quoteRow('own-split', { source: 'SPLIT', quote: 0, quoteRangeFrom: 0, quoteRangeTo: 0 }),
      quoteRow('other-quote', { partnerId: OTHER }),
      quoteRow('other-expired', { partnerId: OTHER, expiresAt: new Date(Date.now() - HOUR_MS) }),
      quoteRow('other-used', { partnerId: OTHER }),
      quoteRow('other-split', { partnerId: OTHER, source: 'SPLIT' }),
      quoteRow('nobody-quote', { partnerId: null }),
    ]
    deliveries = [
      { id: 'del-own', partnerId: OWN, deliveryQuoteId: 'own-used', orderReference: 'ORD-OLD', legNumber: null, legCount: null },
      { id: 'del-split', partnerId: OWN, deliveryQuoteId: 'own-split', orderReference: 'ORD-SPLIT', legNumber: 2, legCount: 2 },
      { id: 'del-other', partnerId: OTHER, deliveryQuoteId: 'other-used', orderReference: 'ORD-X', legNumber: null, legCount: null },
    ]
  })

  const read = (id: string) => request(app.getHttpServer()).get(`/api/partner/v1/delivery-quotes/${id}`)
  const order = (id: string, more?: Row) =>
    request(app.getHttpServer()).post('/api/partner/v1/deliveries').send(orderBody(id, more))

  // Everything the caller receives but the clock: the status, the headers and the exact text of the body.
  function whole(res: request.Response) {
    const { date, ...headers } = res.headers
    return { status: res.status, headers, text: res.text }
  }

  const NOT_OURS = [
    ['a good one', 'other-quote'],
    ['an expired one', 'other-expired'],
    ['one already used', 'other-used'],
    ['one made for a split', 'other-split'],
    ['one that belongs to no restaurant', 'nobody-quote'],
  ]

  describe("another restaurant's quote", () => {
    test('an unknown quote answers a plain 404 on both routes', async () => {
      const body = { code: 'NOT_FOUND', message: 'Not found', statusCode: 404 }
      expect((await read('no-such-quote')).body).toEqual(body)
      const refused = await order('no-such-quote')
      expect(refused.status).toBe(404)
      expect(refused.body).toEqual(body)
    })

    test.each(NOT_OURS)('reading %s answers byte for byte like an unknown quote', async (_which, id) => {
      const unknown = whole(await read('no-such-quote'))
      const answer = whole(await read(id))

      expect(unknown.status).toBe(404)
      expect(answer).toEqual(unknown)
    })

    test.each(NOT_OURS)('ordering from %s answers byte for byte like an unknown quote, and makes nothing', async (_which, id) => {
      const unknown = whole(await order('no-such-quote'))
      const answer = whole(await order(id))

      expect(unknown.status).toBe(404)
      expect(answer).toEqual(unknown)
      expect(createDelivery).not.toHaveBeenCalled()
    })

    test('a leg of a multi leg order is refused the same way', async () => {
      const leg = { legNumber: 1, legCount: 2 }
      const unknown = whole(await order('no-such-quote', leg))

      expect(unknown.status).toBe(404)
      expect(whole(await order('other-quote', leg))).toEqual(unknown)
      expect(createDelivery).not.toHaveBeenCalled()
    })
  })

  describe("the restaurant's own quotes work as before", () => {
    test.each(['own-quote', 'own-expired', 'own-used', 'own-split'])('%s can be read', async (id) => {
      const res = await read(id)
      expect(res.status).toBe(200)
      expect(res.body).toMatchObject({ id, dropoffPhoneNumber: `+3069-${id}`, dropoffName: `Customer of ${id}` })
    })

    test('an order is made from one, for this restaurant', async () => {
      const res = await order('own-quote')

      expect(res.status).toBe(201)
      expect(res.body.quoteId).toBe('own-quote')
      expect(createDelivery).toHaveBeenCalledTimes(1)
      expect(createDelivery.mock.calls[0]![0]).toMatchObject({ partnerId: OWN, deliveryQuoteId: 'own-quote', totalCost: 300 })
    })

    test('an expired one says it has expired', async () => {
      const res = await order('own-expired')

      expect(res.status).toBe(400)
      expect(res.body).toMatchObject({ code: 'QUOTE_HAS_EXPIRED', message: 'Delivery quote has expired' })
      expect(createDelivery).not.toHaveBeenCalled()
    })

    test('one used twice says it is used the second time', async () => {
      expect((await order('own-quote')).status).toBe(201)
      const second = await order('own-quote')

      expect(second.status).toBe(400)
      expect(second.body).toMatchObject({ code: 'DELIVERY_FOR_QUOTE_EXISTS', message: 'Delivery for quote already exists' })
      expect(createDelivery).toHaveBeenCalledTimes(1)
    })

    test('a quote made for a split says it is used, because its leg exists', async () => {
      const res = await order('own-split')

      expect(res.status).toBe(400)
      expect(res.body.code).toBe('DELIVERY_FOR_QUOTE_EXISTS')
    })

    test('each leg of a multi leg order is made from its own quote', async () => {
      const first = await order('own-quote', { legNumber: 1, legCount: 2 })
      const second = await order('own-quote-2', { legNumber: 2, legCount: 2 })

      expect([first.status, second.status]).toEqual([201, 201])
      expect(createDelivery.mock.calls.map(([data]) => [data.deliveryQuoteId, data.legNumber, data.legCount])).toEqual([
        ['own-quote', 1, 2],
        ['own-quote-2', 2, 2],
      ])
    })
  })
})

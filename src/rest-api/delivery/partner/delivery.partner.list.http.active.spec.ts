import { ClassSerializerInterceptor, INestApplication, ValidationPipe } from '@nestjs/common'
import { HttpAdapterHost, Reflector } from '@nestjs/core'
import { Test } from '@nestjs/testing'
import {
  BoxSize,
  EnumCountryCode,
  EnumDeliverableAction,
  EnumDeliveryStatus,
} from '@prisma/types'
import request from 'supertest'
import { HttpExceptionFilter } from 'src/filters/HttpExceptions.filter'
import { DeliveryRepository } from 'src/persistence/repositories/delivery.repository'
import { DeliveryEventRepository } from 'src/persistence/repositories/delivery-event.repository'
import { DeliveryQuoteRepository } from 'src/persistence/repositories/delivery-quote.repository'
import { PartnerChargeRepository } from 'src/persistence/repositories/partner-charge.repository'
import { SplitRequestRepository } from 'src/persistence/repositories/split-request.repository'
import { createPaginator } from 'src/rest-api/Paginator'
import { DeliveryFindManyAdminArgs } from 'src/rest-api/delivery/admin/queries/delivery-find-many.admin.args'
import { DeliveryFindManyCourierArgs } from 'src/rest-api/delivery/courier/queries/delivery-find-many.courier.args'
import { DeliveryPartnerRestApiController } from './delivery.partner.rest-api.controller'
import { DeliveryPartnerRestApiService } from './delivery.partner.rest-api.service'

// Row 325: My Orders shows who each order is for, and one list answer holds at most 100 orders.
// Sends real HTTP requests through the exact ValidationPipe, serializer, and exception filter from src/main.ts,
// backed by the real controller, service, repository, and paginator. Only Prisma's database methods are faked.
describe('Row 325: GET /api/partner/v1/deliveries drop off shape and page size limit', () => {
  let app: INestApplication

  const PARTNER_ID = 'partner-nosh'
  const HISTORY_DAYS = 30
  const ERASED_AT = new Date('2026-12-20T03:00:00.000Z')
  const CREATED_AT = new Date('2026-12-22T12:00:00.000Z')

  const pickupLocation = {
    id: 'loc-pickup-1',
    addressLine1: 'Dimitriados 11',
    addressLine2: null,
    city: 'Volos',
    state: 'Thessaly',
    street: 'Dimitriados',
    zipCode: '38221',
    countryCode: EnumCountryCode.GR,
    stateCode: 'TH',
    houseNumber: '11',
    longitude: 22.944,
    latitude: 39.361,
    formattedAddress: 'Dimitriados 11, Volos 38221',
    area: 'Centre',
    isAreaOnly: false,
    createdAt: CREATED_AT,
    updatedAt: CREATED_AT,
  }

  const dropoffLocation = {
    id: 'loc-dropoff-1',
    addressLine1: '',
    addressLine2: '2nd building',
    city: 'Volos',
    state: 'Thessaly',
    street: 'Iasonos',
    zipCode: '38221',
    countryCode: EnumCountryCode.GR,
    stateCode: 'TH',
    houseNumber: '42',
    longitude: 22.9481,
    latitude: 39.3624,
    formattedAddress: 'Iasonos 42, Volos 38221',
    area: 'Agios Konstantinos',
    isAreaOnly: false,
    createdAt: CREATED_AT,
    updatedAt: CREATED_AT,
  }

  const erasedAreaLocation = {
    id: 'loc-erased-area',
    addressLine1: null,
    addressLine2: null,
    city: 'Volos',
    state: 'Thessaly',
    street: null,
    zipCode: null,
    countryCode: EnumCountryCode.GR,
    stateCode: 'TH',
    houseNumber: null,
    longitude: 22.95,
    latitude: 39.36,
    formattedAddress: null,
    area: 'Agios Konstantinos',
    isAreaOnly: true,
    createdAt: CREATED_AT,
    updatedAt: CREATED_AT,
  }

  function makeRow(overrides: Record<string, unknown> = {}) {
    return {
      id: 'del-active-1',
      partnerId: PARTNER_ID,
      courierId: null,
      matchedCourierId: null,
      deliveryQuoteId: 'quote-1',
      pickupLocationId: pickupLocation.id,
      dropoffLocationId: dropoffLocation.id,
      pickupLocation,
      dropoffLocation,
      pickupName: 'Nikos',
      pickupPhoneNumber: '+302421012345',
      pickupBusinessName: 'Nosh',
      pickupNotes: 'Side window',
      pickupReadyAt: CREATED_AT,
      pickupDeadlineAt: null,
      dropoffName: 'Maria Papadopoulou',
      dropoffPhoneNumber: '+306912345678',
      dropoffBusinessName: 'Bookshop',
      dropoffNotes: 'Ring the middle bell',
      dropoffSellerNotes: 'Ring the middle bell',
      dropoffFloor: '3rd',
      dropoffDoorbell: 'Papadopoulou',
      dropoffReadyAt: null,
      dropoffEta: null,
      dropoffDeadlineAt: null,
      readyAt: null,
      foodReadyAt: null,
      boxSize: BoxSize.MEDIUM,
      boxUnits: 50,
      boxSizeAssumed: false,
      legNumber: null,
      legCount: null,
      cancelledBy: null,
      cancelledFromStatus: null,
      cancelledAt: null,
      deliverableAction: EnumDeliverableAction.MEET_AT_DOOR,
      undeliverableAction: null,
      undeliverableReason: null,
      requiresId: false,
      orderReference: 'ORD-325',
      orderTotalValue: 1850,
      orderItems: [{ name: 'Souvlaki', quantity: 2 }],
      status: EnumDeliveryStatus.ACCEPTED,
      customerNotes: [],
      currencyCode: 'EUR',
      totalCost: 450,
      fee: 50,
      feePercentage: 11.1,
      pay: 400,
      tips: 100,
      totalCompensation: 500,
      idempotencyKey: 'idem-325',
      externalStoreId: 'store-1',
      externalUserInfo: null,
      externalId: 'ext-325',
      customerErasedAt: null,
      searchFold: 'ord-325 maria nosh',
      createdAt: CREATED_AT,
      updatedAt: CREATED_AT,
      ...overrides,
    }
  }

  const activeRow = makeRow()
  const erasedRow = makeRow({
    id: 'del-erased-2',
    dropoffLocationId: erasedAreaLocation.id,
    dropoffLocation: erasedAreaLocation,
    dropoffName: '',
    dropoffPhoneNumber: '',
    dropoffBusinessName: null,
    dropoffNotes: null,
    dropoffSellerNotes: null,
    dropoffFloor: null,
    dropoffDoorbell: null,
    customerErasedAt: ERASED_AT,
    status: EnumDeliveryStatus.DROPPED_OFF,
  })

  const prismaDeliveryCount = jest.fn()
  const prismaDeliveryFindMany = jest.fn()
  const prismaDeliveryFindUnique = jest.fn()
  const getRestaurantHistoryDays = jest.fn()
  const locationGetByIds = jest.fn()

  beforeAll(async () => {
    const repository = new DeliveryRepository({
      delivery: {
        count: prismaDeliveryCount,
        findMany: prismaDeliveryFindMany,
        findUnique: prismaDeliveryFindUnique,
      },
    } as any)

    // Real service backed by the real DeliveryRepository.findManyPaginated (which calls the real createPaginator).
    const service = new DeliveryPartnerRestApiService(
      {} as any,
      {
        getMany: (args: any, page?: number, perPage?: number) => repository.findManyPaginated(args, page, perPage),
        getById: (id: string) => repository.findById(id),
      } as any,
      {} as any,
      { getByIds: locationGetByIds } as any,
      { getByIdWithSettings: async () => null } as any,
      {} as any,
      {} as any,
      { instanceConfig: { getRestaurantHistoryDays } } as any,
      {} as any,
      {} as any
    )

    const moduleRef = await Test.createTestingModule({
      controllers: [DeliveryPartnerRestApiController],
      providers: [
        { provide: DeliveryPartnerRestApiService, useValue: service },
        { provide: SplitRequestRepository, useValue: { findOutcomesForDeliveries: async () => new Map() } },
        { provide: PartnerChargeRepository, useValue: { findCancellationChargesForPartner: async () => new Map() } },
        { provide: DeliveryEventRepository, useValue: { findPickedUpIds: async () => new Set(), hasSuccessfulEvent: async () => false } },
        { provide: DeliveryQuoteRepository, useValue: { findWeatherFeesForRestaurant: async () => new Map() } },
      ],
    }).compile()

    app = moduleRef.createNestApplication()
    // @CurrentUserPartner() reads req.currentPartner, which AuthMiddleware sets in production.
    app.use((req: any, _res: any, next: () => void) => {
      req.currentPartner = { id: PARTNER_ID }
      next()
    })
    // Exact ValidationPipe, serializer, and filter options from src/main.ts.
    app.useGlobalPipes(new ValidationPipe({ transform: true, transformOptions: { enableImplicitConversion: true } }))
    app.useGlobalInterceptors(new ClassSerializerInterceptor(app.get(Reflector)))
    app.useGlobalFilters(new HttpExceptionFilter(app.get(HttpAdapterHost).httpAdapter))
    await app.init()
  })

  beforeEach(() => {
    getRestaurantHistoryDays.mockReset().mockResolvedValue(HISTORY_DAYS)
    prismaDeliveryCount.mockReset().mockResolvedValue(2)
    prismaDeliveryFindMany.mockReset().mockResolvedValue([activeRow, erasedRow])
    prismaDeliveryFindUnique.mockReset().mockResolvedValue(activeRow)
    locationGetByIds.mockReset().mockResolvedValue([pickupLocation, dropoffLocation])
  })

  afterAll(async () => {
    await app?.close()
  })

  describe('drop off shape, erased customers, fields, and partner period filter', () => {
    it('carries each row dropoff in the exact same shape as GET /deliveries/:id, without pickup or rider pay', async () => {
      const [listRes, detailRes] = await Promise.all([
        request(app.getHttpServer()).get('/api/partner/v1/deliveries'),
        request(app.getHttpServer()).get(`/api/partner/v1/deliveries/${activeRow.id}`),
      ])

      expect(listRes.status).toBe(200)
      expect(detailRes.status).toBe(200)

      const listRow = listRes.body.data[0]
      expect(listRow.id).toBe(activeRow.id)
      // Drop off matches GET /deliveries/:id field-for-field.
      expect(listRow.dropoff).toBeDefined()
      expect(listRow.dropoff).toEqual(detailRes.body.dropoff)
      expect(listRow.dropoff).toMatchObject({
        id: dropoffLocation.id,
        street: 'Iasonos',
        houseNumber: '42',
        city: 'Volos',
        zipCode: '38221',
        formattedAddress: 'Iasonos 42, Volos 38221',
        latitude: 39.3624,
        longitude: 22.9481,
        dropoffName: 'Maria Papadopoulou',
        dropoffPhoneNumber: '+306912345678',
        dropoffBusinessName: 'Bookshop',
        dropoffNotes: 'Ring the middle bell',
        dropoffSellerNotes: 'Ring the middle bell',
        dropoffFloor: '3rd',
        dropoffDoorbell: 'Papadopoulou',
      })
      expect(listRow.customerErasedAt).toBeNull()

      // No pickup address, no rider pay, no internal fields, and no extra fields compared to GET /deliveries/:id.
      expect(listRow).not.toHaveProperty('pickup')
      expect(listRow).not.toHaveProperty('pay')
      expect(listRow).not.toHaveProperty('feePercentage')
      expect(listRow).not.toHaveProperty('searchFold')
      expect(listRow.courier).toBeNull()
      // Row 387: `hadRider` is one order's own answer only; lists do not carry it.
      expect(detailRes.body.hadRider).toBe(false)
      expect(listRow).not.toHaveProperty('hadRider')

      const expectedKeys = Object.keys(detailRes.body)
        .filter((key) => key !== 'pickup' && key !== 'hadRider')
        .sort()
      expect(Object.keys(listRow).sort()).toEqual(expectedKeys)
    })

    it('returns empty dropoffName and dropoffPhoneNumber with customerErasedAt for an erased customer row', async () => {
      const res = await request(app.getHttpServer()).get('/api/partner/v1/deliveries')

      expect(res.status).toBe(200)
      const erased = res.body.data[1]
      expect(erased.id).toBe(erasedRow.id)
      expect(erased.customerErasedAt).toBe(ERASED_AT.toISOString())
      expect(erased.dropoff).toBeDefined()
      // Ruling 325 B2: erased name and phone stay empty strings, never null.
      expect(erased.dropoff.dropoffName).toBe('')
      expect(erased.dropoff.dropoffPhoneNumber).toBe('')
      expect(erased.dropoff.street).toBeNull()
      expect(erased.dropoff.houseNumber).toBeNull()
      expect(erased.dropoff.city).toBe('Volos')
      expect(erased.dropoff.latitude).toBe(39.36)
      expect(erased.dropoff.longitude).toBe(22.95)
    })

    it('queries only this restaurant own orders within the configured history period or still open', async () => {
      const beforeCall = Date.now()
      const res = await request(app.getHttpServer()).get('/api/partner/v1/deliveries')
      const afterCall = Date.now()

      expect(res.status).toBe(200)
      expect(res.body.historyDays).toBe(HISTORY_DAYS)
      expect(prismaDeliveryFindMany).toHaveBeenCalledTimes(1)

      const { where } = prismaDeliveryFindMany.mock.calls[0][0]
      expect(where.partnerId).toBe(PARTNER_ID)
      expect(where.OR).toHaveLength(2)
      const cutoffMs = where.OR[0].createdAt.gte.getTime()
      const thirtyDaysMs = HISTORY_DAYS * 24 * 60 * 60 * 1000
      expect(cutoffMs).toBeGreaterThanOrEqual(beforeCall - thirtyDaysMs - 1000)
      expect(cutoffMs).toBeLessThanOrEqual(afterCall - thirtyDaysMs + 1000)
      expect(where.OR[1]).toEqual({
        status: {
          notIn: [EnumDeliveryStatus.DROPPED_OFF, EnumDeliveryStatus.CANCELED, EnumDeliveryStatus.FAILED],
        },
      })
    })
  })

  // Row 386: the list carries the outcome too, as the single order does, and never the time it was recorded.
  describe('picked up food in the list (row 386)', () => {
    it.each([null, 'RETURNED', 'NOT_RETURNED'])('answers foodOutcome %s and no time', async (foodOutcome) => {
      const row = makeRow({
        status: EnumDeliveryStatus.CANCELED,
        foodOutcome,
        foodOutcomeAt: foodOutcome ? new Date('2026-12-22T13:14:15.016Z') : null,
      })
      prismaDeliveryFindMany.mockResolvedValue([row, activeRow])
      prismaDeliveryFindUnique.mockResolvedValue(row)

      const list = await request(app.getHttpServer()).get('/api/partner/v1/deliveries')
      const detail = await request(app.getHttpServer()).get(`/api/partner/v1/deliveries/${row.id}`)

      expect(list.body.data[0].foodOutcome).toBe(foodOutcome)
      expect(detail.body.foodOutcome).toBe(foodOutcome)
      // An order never cancelled says null, with the key present.
      expect(list.body.data[1]).toHaveProperty('foodOutcome', null)
      for (const text of [list.text, detail.text]) {
        expect(text).not.toContain('foodOutcomeAt')
        expect(text).not.toContain('2026-12-22T13:14:15.016Z')
      }
    })
  })

  describe('page size limit over HTTP (ruling 325 B1)', () => {
    it.each([
      ['above max (101)', 'perPage=101'],
      ['zero (0)', 'perPage=0'],
      ['negative (-5)', 'perPage=-5'],
      ['empty (perPage=)', 'perPage='],
      ['not a number (abc)', 'perPage=abc'],
      ['decimal (2.5)', 'perPage=2.5'],
      ['array syntax (perPage[]=99999)', 'perPage[]=99999'],
    ])('refuses %s with 400 and reads nothing from the database', async (_label, query) => {
      const res = await request(app.getHttpServer()).get(`/api/partner/v1/deliveries?${query}`)

      expect(res.status).toBe(400)
      expect(getRestaurantHistoryDays).not.toHaveBeenCalled()
      expect(prismaDeliveryCount).not.toHaveBeenCalled()
      expect(prismaDeliveryFindMany).not.toHaveBeenCalled()
    })

    it.each([1, 100])('accepts perPage=%i at the boundary and passes it to the paginator', async (perPage) => {
      const res = await request(app.getHttpServer()).get(`/api/partner/v1/deliveries?perPage=${perPage}`)

      expect(res.status).toBe(200)
      expect(prismaDeliveryFindMany).toHaveBeenCalledWith(
        expect.objectContaining({
          take: perPage,
          skip: 0,
        })
      )
      expect(res.body.pagination).toMatchObject({
        perPage,
        currentPage: 1,
        totalItems: 2,
      })
    })

    it('defaults to 10 when neither page nor perPage is sent and returns the pagination block', async () => {
      prismaDeliveryCount.mockResolvedValue(25)
      prismaDeliveryFindMany.mockResolvedValue(
        Array.from({ length: 10 }, (_, index) => makeRow({ id: `del-${index + 1}` }))
      )

      const res = await request(app.getHttpServer()).get('/api/partner/v1/deliveries')

      expect(res.status).toBe(200)
      expect(prismaDeliveryFindMany).toHaveBeenCalledWith(
        expect.objectContaining({
          take: 10,
          skip: 0,
        })
      )
      expect(res.body.pagination).toEqual({
        totalItems: 25,
        currentItems: 10,
        totalPages: 3,
        currentPage: 1,
        perPage: 10,
        prevPage: null,
        nextPage: 2,
      })
    })

    it('still asks for 10 rows and returns the pagination block when page=0 is sent alone', async () => {
      prismaDeliveryCount.mockResolvedValue(15)
      prismaDeliveryFindMany.mockResolvedValue(
        Array.from({ length: 10 }, (_, index) => makeRow({ id: `del-${index + 1}` }))
      )

      const res = await request(app.getHttpServer()).get('/api/partner/v1/deliveries?page=0')

      expect(res.status).toBe(200)
      expect(prismaDeliveryFindMany).toHaveBeenCalledWith(
        expect.objectContaining({
          take: 10,
          skip: 0,
        })
      )
      expect(res.body.pagination).toEqual({
        totalItems: 15,
        currentItems: 10,
        totalPages: 2,
        currentPage: 1,
        perPage: 10,
        prevPage: null,
        nextPage: 2,
      })
    })
  })

  describe('admin and courier lists keep taking perPage above 100', () => {
    const pipe = new ValidationPipe({ transform: true, transformOptions: { enableImplicitConversion: true } })

    it('accepts perPage=250 on DeliveryFindManyAdminArgs and DeliveryFindManyCourierArgs', async () => {
      const adminArgs = await pipe.transform(
        { page: '1', perPage: '250' },
        { type: 'query', metatype: DeliveryFindManyAdminArgs }
      )
      expect(adminArgs).toBeInstanceOf(DeliveryFindManyAdminArgs)
      expect(adminArgs.perPage).toBe(250)

      const courierArgs = await pipe.transform(
        { page: '1', perPage: '250' },
        { type: 'query', metatype: DeliveryFindManyCourierArgs }
      )
      expect(courierArgs).toBeInstanceOf(DeliveryFindManyCourierArgs)
      expect(courierArgs.perPage).toBe(250)
    })

    it('shared createPaginator still passes perPage=250 through uncapped', async () => {
      const paginator = createPaginator()
      const findMany = jest.fn().mockResolvedValue([])
      const count = jest.fn().mockResolvedValue(0)

      const result = await paginator({ count, findMany }, { where: {} }, { page: 1, perPage: 250 })

      expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 250, skip: 0 }))
      expect(result.pagination?.perPage).toBe(250)
    })
  })
})

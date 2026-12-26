import {
  ConflictException,
  INestApplication,
  MiddlewareConsumer,
  Module,
  NestModule,
  ValidationPipe,
} from '@nestjs/common'
import { HttpAdapterHost } from '@nestjs/core'
import { Test } from '@nestjs/testing'
import {
  EnumComplaintAbout,
  EnumComplaintCategory,
  EnumComplaintFiledBy,
  EnumComplaintStatus,
  EnumDeliveryStatus,
  EnumProductReportKind,
  EnumProductReportSource,
  Prisma,
} from '@prisma/types'
import request from 'supertest'
import { HttpExceptionFilter } from 'src/filters/HttpExceptions.filter'
import { UnknownErrorsFilter } from 'src/filters/UnknownErrors.filter'
import { ResponseFormatMiddleware } from 'src/middleware/ResponseFormatMiddleware'
import { DeliveryRepository } from 'src/persistence/repositories/delivery.repository'
import { DeliveryEventRepository } from 'src/persistence/repositories/delivery-event.repository'
import { DeliveryQuoteRepository } from 'src/persistence/repositories/delivery-quote.repository'
import { PartnerChargeRepository } from 'src/persistence/repositories/partner-charge.repository'
import { SplitRequestRepository } from 'src/persistence/repositories/split-request.repository'
import { ComplaintPartnerRestApiController } from 'src/rest-api/complaint/partner/complaint.partner.rest-api.controller'
import { ComplaintService } from 'src/services/complaint/complaint.service'
import { DeliveryPartnerRestApiController } from './delivery.partner.rest-api.controller'
import { DeliveryPartnerRestApiService } from './delivery.partner.rest-api.service'

const DAY_MS = 24 * 60 * 60 * 1000

// Row 292 end-to-end HTTP checks: mounts the real partner delivery and complaint controllers,
// their real services, ValidationPipe, HttpExceptionFilter, UnknownErrorsFilter and
// ResponseFormatMiddleware (the same middleware AppModule mounts), with only the database side
// replaced. This proves code ORDER_OLDER_THAN_HISTORY and params { days, unit } survive both the
// filter and ResponseFormatMiddleware on every partner route that takes a delivery id.
describe('Row 292: ORDER_OLDER_THAN_HISTORY across every partner route through HttpExceptionFilter and ResponseFormatMiddleware', () => {
  let app: INestApplication
  let historyDays = 30

  const ownPartnerId = 'partner-own'
  const otherPartnerId = 'partner-other'
  const point = { id: 'loc-dropoff', latitude: 39.365, longitude: 22.948 }
  const pickupPoint = { id: 'loc-pickup', latitude: 39.362, longitude: 22.945 }

  // Five fixture orders so every test can hit the exact case it needs:
  // - del-own-old-ended: owned by this restaurant, ended 40 days ago (past 1, 7 and 30 day windows)
  // - del-other-old-ended: owned by another restaurant, ended 40 days ago (must look like an unknown id)
  // - del-own-open-ancient: owned by this restaurant, still open 100 days later (never refused for age)
  // - del-own-recent-ended: owned by this restaurant, ended 1 hour ago (happy path within history)
  // - del-own-recent-open: owned by this restaurant, still open 1 hour ago (happy path for mutating routes)
  const makeOrder = (id: string, partnerId: string, status: EnumDeliveryStatus, ageMs: number) => ({
    id,
    partnerId,
    status,
    createdAt: new Date(Date.now() - ageMs),
    updatedAt: new Date(Date.now() - ageMs),
    deliveryQuoteId: `quote-${id}`,
    pickupLocationId: pickupPoint.id,
    dropoffLocationId: point.id,
    pickupNotes: '',
    dropoffNotes: '',
    dropoffSellerNotes: '',
    tips: 0,
    legCount: null,
    courierId: 'courier-1',
    orderReference: `REF-${id}`,
  })

  const orders = [
    makeOrder('del-own-old-ended', ownPartnerId, EnumDeliveryStatus.DROPPED_OFF, 40 * DAY_MS),
    makeOrder('del-other-old-ended', otherPartnerId, EnumDeliveryStatus.DROPPED_OFF, 40 * DAY_MS),
    makeOrder('del-own-open-ancient', ownPartnerId, EnumDeliveryStatus.ASSIGNING_COURIER, 100 * DAY_MS),
    makeOrder('del-own-recent-ended', ownPartnerId, EnumDeliveryStatus.DROPPED_OFF, 60 * 60 * 1000),
    makeOrder('del-own-recent-open', ownPartnerId, EnumDeliveryStatus.ASSIGNING_COURIER, 60 * 60 * 1000),
  ]

  const sideEffect = jest.fn()

  beforeAll(async () => {
    const findOrder = async ({ where }: { where: { id: string } }) =>
      orders.find((order) => order.id === where.id) ?? null

    // Real DeliveryRepository backed by the tiny in-memory lookup above so findByIdOrThrow
    // throws a real Prisma.NotFoundError on unknown ids.
    const deliveryRepository = new DeliveryRepository({
      delivery: {
        findUnique: findOrder,
        findUniqueOrThrow: async (args: { where: { id: string } }) => {
          const found = await findOrder(args)
          if (!found) throw new Prisma.NotFoundError('No Delivery found', '5')
          return found
        },
      },
    } as any)

    const configDomainService = {
      instanceConfig: {
        getRestaurantHistoryDays: async () => historyDays,
      },
    } as any

    const partnerDeliveryService = new DeliveryPartnerRestApiService(
      { getByIdOrThrow: async () => ({ id: 'quote', dropoffLocationId: point.id }) } as any,
      {
        getById: (id: string) => deliveryRepository.findById(id),
        getByIdOrThrow: (id: string) => deliveryRepository.findByIdOrThrow(id),
        getOrderLegs: async (delivery: any) => ({ legs: [delivery], missingLegNumbers: [] }),
        boxSizeConfirmFor: () => null,
        cancelDelivery: async (id: string) => {
          sideEffect('cancel', id)
          return orders.find((o) => o.id === id)
        },
        delayReady: async (id: string) => {
          sideEffect('ready-delay', id)
          return orders.find((o) => o.id === id)
        },
        markFoodReady: async (id: string) => {
          sideEffect('food-ready', id)
          return orders.find((o) => o.id === id)
        },
      } as any,
      {} as any,
      {
        getById: async (id: string) => (id === pickupPoint.id ? pickupPoint : point),
        getByIds: async () => [pickupPoint, point],
      } as any,
      { getByIdWithSettings: async () => null } as any,
      {} as any,
      {} as any,
      configDomainService,
      {
        writeWithEvents: async (id: string) => {
          sideEffect('edit', id)
          return true
        },
        notifyJobEdited: async () => undefined,
      } as any,
      {
        // Matches ProductReportDomainService.refuseUnlessPartnerMayReport so open orders reach the 409 check.
        refuseUnlessPartnerMayReport: (status: EnumDeliveryStatus) => {
          if (status !== EnumDeliveryStatus.DROPPED_OFF) {
            throw new ConflictException('You can report this once the order is delivered.')
          }
        },
        report: async (delivery: { id: string }) => {
          sideEffect('report-product', delivery.id)
          return { id: 'rep-1' }
        },
        listForDeliveryFromPartner: async (id: string) => {
          sideEffect('list-product-reports', id)
          return []
        },
      } as any
    )

    const complaintService = new ComplaintService(
      {
        findDeliveryFacts: async (id: string) => {
          const found = orders.find((o) => o.id === id)
          if (!found) return null
          return {
            id: found.id,
            partnerId: found.partnerId,
            status: found.status,
            createdAt: found.createdAt,
            courierId: found.courierId,
          }
        },
        findRidersWhoAccepted: async () => ['courier-1'],
        create: async (input: { deliveryId: string }) => {
          sideEffect('file-complaint', input.deliveryId)
          return {
            id: 'comp-1',
            deliveryId: input.deliveryId,
            filedBy: EnumComplaintFiledBy.RESTAURANT,
            filerCourierId: null,
            filerPartnerId: ownPartnerId,
            filerAdminId: null,
            about: EnumComplaintAbout.RIDER,
            aboutCourierId: 'courier-1',
            category: EnumComplaintCategory.LATE,
            text: 'Rider was late.',
            status: EnumComplaintStatus.AWAITING_REPLY,
            replyText: null,
            repliedAt: null,
            repliedByAdminId: null,
            finding: null,
            outcomeNote: null,
            decidedAt: null,
            decidedByAdminId: null,
            withdrawnReason: null,
            withdrawnAt: null,
            withdrawnByAdminId: null,
            photoKey: null,
            textErasedAt: null,
            createdAt: new Date(),
            updatedAt: new Date(),
          }
        },
      } as any,
      configDomainService,
      { complaintNeedsReply: async () => undefined } as any,
      {} as any
    )

    // NestModule lets us mount ResponseFormatMiddleware with consumer.apply(...).forRoutes('*')
    // in the exact same way AppModule wires it in production.
    @Module({
      controllers: [DeliveryPartnerRestApiController, ComplaintPartnerRestApiController],
      providers: [
        { provide: DeliveryPartnerRestApiService, useValue: partnerDeliveryService },
        { provide: ComplaintService, useValue: complaintService },
        { provide: SplitRequestRepository, useValue: { findOutcomesForDeliveries: async () => new Map() } },
        { provide: PartnerChargeRepository, useValue: { findCancellationChargesForPartner: async () => new Map() } },
        { provide: DeliveryEventRepository, useValue: { findPickedUpIds: async () => new Set() } },
        { provide: DeliveryQuoteRepository, useValue: { findWeatherFeesForRestaurant: async () => new Map() } },
      ],
    })
    class PartnerOrderTooOldHttpTestModule implements NestModule {
      configure(consumer: MiddlewareConsumer) {
        consumer.apply(ResponseFormatMiddleware).forRoutes('*')
      }
    }

    const moduleRef = await Test.createTestingModule({
      imports: [PartnerOrderTooOldHttpTestModule],
    }).compile()

    app = moduleRef.createNestApplication()
    // @CurrentUserPartner() reads req.currentPartner, which AuthMiddleware attaches in production.
    app.use((req: any, _res: any, next: () => void) => {
      req.currentPartner = { id: ownPartnerId, userId: 'user-own' }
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
    historyDays = 30
    sideEffect.mockClear()
  })

  type RouteCase = {
    name: string
    send: (deliveryId: string) => Promise<request.Response>
  }

  // Every partner route that accepts a delivery id: delivery read, order legs, edit, cancel,
  // ready-delay, food-ready, product-reports (create and list), and filing a complaint.
  const allPartnerDeliveryRoutes: RouteCase[] = [
    {
      name: 'GET delivery',
      send: (id) => request(app.getHttpServer()).get(`/api/partner/v1/deliveries/${id}`),
    },
    {
      name: 'GET order-legs',
      send: (id) => request(app.getHttpServer()).get(`/api/partner/v1/deliveries/${id}/order-legs`),
    },
    {
      name: 'POST edit',
      send: (id) =>
        request(app.getHttpServer()).post(`/api/partner/v1/deliveries/${id}`).send({ dropoffNotes: 'Ring twice' }),
    },
    {
      name: 'POST cancel',
      send: (id) => request(app.getHttpServer()).post(`/api/partner/v1/deliveries/${id}/cancel`).send({}),
    },
    {
      name: 'POST ready-delay',
      send: (id) =>
        request(app.getHttpServer())
          .post(`/api/partner/v1/deliveries/${id}/ready-delay`)
          .send({ minutes: 10, expectedReadyAt: null }),
    },
    {
      name: 'POST food-ready',
      send: (id) => request(app.getHttpServer()).post(`/api/partner/v1/deliveries/${id}/food-ready`).send({}),
    },
    {
      name: 'POST product-reports',
      send: (id) =>
        request(app.getHttpServer())
          .post(`/api/partner/v1/deliveries/${id}/product-reports`)
          .send({ kind: EnumProductReportKind.MISSING_ITEM, itemName: 'Cola', note: 'Missing drink' }),
    },
    {
      name: 'GET product-reports',
      send: (id) => request(app.getHttpServer()).get(`/api/partner/v1/deliveries/${id}/product-reports`),
    },
    {
      name: 'POST complaints',
      send: (id) =>
        request(app.getHttpServer()).post('/api/partner/v1/complaints').send({
          deliveryId: id,
          category: EnumComplaintCategory.LATE,
          text: 'Rider arrived very late.',
        }),
    },
  ]

  // Everything on the wire except the server's clock header, for byte-for-byte comparisons.
  function wireSnapshot(res: request.Response) {
    const { date, ...headers } = res.headers
    return { status: res.status, headers, text: res.text, body: res.body }
  }

  describe.each([
    [1, 'ONE', 'This order is older than 1 day. The co-op can look it up for you.'],
    [7, 'MANY', 'This order is older than 7 days. The co-op can look it up for you.'],
    [30, 'MANY', 'This order is older than 30 days. The co-op can look it up for you.'],
  ] as const)('when restaurantHistoryDays is %i', (days, expectedUnit, expectedMessage) => {
    it.each(allPartnerDeliveryRoutes)(
      '$name refuses an own old ended order with HTTP 404, code ORDER_OLDER_THAN_HISTORY and params { days, unit }',
      async ({ send }) => {
        historyDays = days
        const res = await send('del-own-old-ended')

        expect(res.status).toBe(404)
        expect(res.body).toEqual({
          error: true,
          result: [
            {
              code: 'ORDER_OLDER_THAN_HISTORY',
              message: expectedMessage,
              statusCode: 404,
              params: { days, unit: expectedUnit },
            },
          ],
        })
        expect(sideEffect).not.toHaveBeenCalled()
      }
    )
  })

  it.each(allPartnerDeliveryRoutes)(
    "$name answers DELIVERY_NOT_FOUND with no params for an unknown order, and the exact same wire answer for another restaurant's old order (Row 290)",
    async ({ send }) => {
      const unknown = wireSnapshot(await send('del-does-not-exist'))
      const otherOld = wireSnapshot(await send('del-other-old-ended'))

      expect(unknown.status).toBe(404)
      expect(unknown.body).toEqual({
        error: true,
        result: [
          {
            code: 'DELIVERY_NOT_FOUND',
            message: 'Delivery not found',
            statusCode: 404,
          },
        ],
      })
      // No params key may appear on a plain not-found refusal.
      expect('params' in unknown.body.result[0]).toBe(false)

      // Another restaurant's old order must be indistinguishable from an unknown order.
      expect(otherOld).toEqual(unknown)
      expect(otherOld.text).not.toContain('ORDER_OLDER_THAN_HISTORY')
      expect(otherOld.text).not.toContain('older than')
      expect(sideEffect).not.toHaveBeenCalled()
    }
  )

  it.each(allPartnerDeliveryRoutes)(
    '$name does not refuse an own open order of any age (100 days old with a 1-day history setting)',
    async ({ name, send }) => {
      historyDays = 1
      const res = await send('del-own-open-ancient')

      // Never 404 / ORDER_OLDER_THAN_HISTORY for an open order.
      expect(res.status).not.toBe(404)
      expect(res.text).not.toContain('ORDER_OLDER_THAN_HISTORY')

      // Product reports and complaints require an ended order (409); every other route succeeds (2xx).
      if (name === 'POST product-reports' || name === 'POST complaints') {
        expect(res.status).toBe(409)
      } else {
        expect(res.status).toBeGreaterThanOrEqual(200)
        expect(res.status).toBeLessThan(300)
      }
    }
  )

  it('happy path: an own recent ended order within restaurantHistoryDays succeeds on read, order-legs, product-reports and complaints', async () => {
    historyDays = 30

    const readRes = await request(app.getHttpServer()).get('/api/partner/v1/deliveries/del-own-recent-ended')
    expect(readRes.status).toBe(200)
    expect(readRes.body.error).toBe(false)

    const legsRes = await request(app.getHttpServer()).get('/api/partner/v1/deliveries/del-own-recent-ended/order-legs')
    expect(legsRes.status).toBe(200)
    expect(legsRes.body.error).toBe(false)

    const listReportsRes = await request(app.getHttpServer()).get(
      '/api/partner/v1/deliveries/del-own-recent-ended/product-reports'
    )
    expect(listReportsRes.status).toBe(200)

    const createReportRes = await request(app.getHttpServer())
      .post('/api/partner/v1/deliveries/del-own-recent-ended/product-reports')
      .send({ kind: EnumProductReportKind.MISSING_ITEM, itemName: 'Cola', note: 'Missing drink' })
    expect(createReportRes.status).toBe(201)

    const complaintRes = await request(app.getHttpServer()).post('/api/partner/v1/complaints').send({
      deliveryId: 'del-own-recent-ended',
      category: EnumComplaintCategory.LATE,
      text: 'Rider arrived very late.',
    })
    expect(complaintRes.status).toBe(201)
  })
})

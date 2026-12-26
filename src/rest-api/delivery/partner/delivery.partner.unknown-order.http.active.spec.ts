import { INestApplication, ValidationPipe } from '@nestjs/common'
import { HttpAdapterHost } from '@nestjs/core'
import { Test } from '@nestjs/testing'
import { EnumDeliveryStatus, Prisma } from '@prisma/types'
import request from 'supertest'
import { HttpExceptionFilter } from 'src/filters/HttpExceptions.filter'
import { UnknownErrorsFilter } from 'src/filters/UnknownErrors.filter'
import { DeliveryRepository } from 'src/persistence/repositories/delivery.repository'
import { DeliveryEventRepository } from 'src/persistence/repositories/delivery-event.repository'
import { DeliveryQuoteRepository } from 'src/persistence/repositories/delivery-quote.repository'
import { PartnerChargeRepository } from 'src/persistence/repositories/partner-charge.repository'
import { SplitRequestRepository } from 'src/persistence/repositories/split-request.repository'
import { DeliveryPartnerRestApiController } from './delivery.partner.rest-api.controller'
import { DeliveryPartnerRestApiService } from './delivery.partner.rest-api.service'

// Row 290 review (L1): editing, cancelling, "later" and "food ready" on another restaurant's order answer exactly as on
// an order that does not exist, so no answer tells that the order is there. Real requests through main.ts's input check
// and error filters, down to the real delivery repository; only Prisma is replaced, and it throws its own error.
describe("another restaurant's order looks like an unknown one on every partner route that changes it", () => {
  let app: INestApplication
  const orders = ['own', 'other'].map((who) => ({
    id: `del-${who}`,
    partnerId: `partner-${who}`,
    status: EnumDeliveryStatus.ASSIGNING_COURIER,
    createdAt: new Date(),
    deliveryQuoteId: `quote-${who}`,
    dropoffLocationId: 'loc-dropoff',
    tips: 0,
    legCount: null,
    courierId: null,
  }))
  const acted = jest.fn()
  const act = (name: string) => async (id: string) => {
    acted(name, id)
    return orders.find((order) => order.id === id)
  }

  beforeAll(async () => {
    const find = async ({ where }: { where: { id: string } }) => orders.find((order) => order.id === where.id) ?? null
    const repository = new DeliveryRepository({
      delivery: {
        findUnique: find,
        findUniqueOrThrow: async (args: { where: { id: string } }) => {
          const order = await find(args)
          if (!order) throw new Prisma.NotFoundError('No Delivery found', '5')
          return order
        },
      },
    } as any)
    const point = { id: 'loc-dropoff', latitude: 39.365, longitude: 22.948 }
    const service = new DeliveryPartnerRestApiService(
      { getByIdOrThrow: async () => ({ id: 'quote', dropoffLocationId: point.id }) } as any,
      {
        getById: (id: string) => repository.findById(id),
        getByIdOrThrow: (id: string) => repository.findByIdOrThrow(id),
        boxSizeConfirmFor: () => null,
        cancelDelivery: act('cancel'),
        delayReady: act('ready-delay'),
        markFoodReady: act('food-ready'),
      } as any,
      {} as any,
      { getById: async () => point, getByIds: async () => [point] } as any,
      {} as any,
      {} as any,
      {} as any,
      { instanceConfig: { getRestaurantHistoryDays: async () => 30 } } as any,
      {
        writeWithEvents: async (id: string) => {
          acted('edit', id)
          return true
        },
        notifyJobEdited: async () => undefined,
      } as any,
      {} as any
    )
    const moduleRef = await Test.createTestingModule({
      controllers: [DeliveryPartnerRestApiController],
      providers: [
        { provide: DeliveryPartnerRestApiService, useValue: service },
        { provide: SplitRequestRepository, useValue: {} },
        { provide: PartnerChargeRepository, useValue: { findCancellationChargesForPartner: async () => new Map() } },
        { provide: DeliveryEventRepository, useValue: { findPickedUpIds: async () => new Set() } },
        { provide: DeliveryQuoteRepository, useValue: { findWeatherFeesForRestaurant: async () => new Map() } },
      ],
    }).compile()
    app = moduleRef.createNestApplication()
    // @CurrentUserPartner() reads req.currentPartner, which AuthMiddleware sets in production.
    app.use((req: any, _res: any, next: () => void) => {
      req.currentPartner = { id: 'partner-own' }
      next()
    })
    app.useGlobalPipes(new ValidationPipe({ transform: true, transformOptions: { enableImplicitConversion: true } }))
    app.useGlobalFilters(new UnknownErrorsFilter(), new HttpExceptionFilter(app.get(HttpAdapterHost).httpAdapter))
    await app.init()
  })

  afterAll(async () => {
    await app?.close()
  })

  beforeEach(() => acted.mockClear())

  // Everything the caller receives but the clock.
  async function send(id: string, route: string, body: object) {
    const res = await request(app.getHttpServer()).post(`/api/partner/v1/deliveries/${id}${route}`).send(body)
    const { date, ...headers } = res.headers
    return { status: res.status, headers, text: res.text }
  }

  test.each([
    ['edit', '', { dropoffNotes: 'Ring twice' }],
    ['cancel', '/cancel', {}],
    ['ready-delay', '/ready-delay', { minutes: 10, expectedReadyAt: null }],
    ['food-ready', '/food-ready', {}],
  ])('%s', async (name, route, body) => {
    const unknown = await send('del-nowhere', route, body)
    const other = await send('del-other', route, body)

    expect(unknown.status).toBe(404)
    expect(other).toEqual(unknown)
    expect(acted).not.toHaveBeenCalled()

    // The same request on its own order goes through, so the two refusals above are about whose order it is.
    expect((await send('del-own', route, body)).status).toBeLessThan(300)
    expect(acted).toHaveBeenCalledWith(name, 'del-own')
  })
})

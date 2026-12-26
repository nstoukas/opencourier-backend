import { ClassSerializerInterceptor, INestApplication, Logger, ValidationPipe } from '@nestjs/common'
import { HttpAdapterHost, Reflector } from '@nestjs/core'
import { Test } from '@nestjs/testing'
import request from 'supertest'
import { HttpExceptionFilter } from 'src/filters/HttpExceptions.filter'
import { HttpLoggerMiddleware } from 'src/middleware/HttpLoggingMiddleware'
import { QueryMiddleware } from 'src/middleware/QueryMiddleware'
import { DeliveryRepository } from 'src/persistence/repositories/delivery.repository'
import { DeliveryEventRepository } from 'src/persistence/repositories/delivery-event.repository'
import { DeliveryQuoteRepository } from 'src/persistence/repositories/delivery-quote.repository'
import { PartnerChargeRepository } from 'src/persistence/repositories/partner-charge.repository'
import { SplitRequestRepository } from 'src/persistence/repositories/split-request.repository'
import { DeliveryPartnerRestApiController } from './delivery.partner.rest-api.controller'
import { DeliveryPartnerRestApiService } from './delivery.partner.rest-api.service'

// Spec 0097 (AC-1, AC-3, AC-5, AC-7) over real HTTP: the request logger, the real QueryMiddleware (which turns "1e5"
// into a number), the ValidationPipe options of src/main.ts, and the real controller, service and repository. Only
// Prisma is faked.
describe('Spec 0097: GET /api/partner/v1/deliveries with state and search', () => {
  let app: INestApplication
  let service: DeliveryPartnerRestApiService
  let serviceList: jest.SpyInstance

  const PARTNER_ID = 'partner-nosh'
  const PATH = '/api/partner/v1/deliveries'

  const count = jest.fn()
  const findMany = jest.fn()

  beforeAll(async () => {
    const repository = new DeliveryRepository({ delivery: { count, findMany } } as any)
    service = new DeliveryPartnerRestApiService(
      {} as any,
      {
        getMany: (args: any, page?: number, perPage?: number) => repository.findManyPaginated(args, page, perPage),
        countOrders: (args: any) => repository.countOrders(args),
        getOrderReferences: (args: any) => repository.findOrderReferences(args),
      } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      { instanceConfig: { getRestaurantHistoryDays: async () => 30 } } as any,
      {} as any,
      {} as any
    )
    serviceList = jest.spyOn(service, 'getManyByPartnerId')

    const moduleRef = await Test.createTestingModule({
      controllers: [DeliveryPartnerRestApiController],
      providers: [
        { provide: DeliveryPartnerRestApiService, useValue: service },
        { provide: SplitRequestRepository, useValue: { findOutcomesForDeliveries: async () => new Map() } },
        { provide: PartnerChargeRepository, useValue: { findCancellationChargesForPartner: async () => new Map() } },
        { provide: DeliveryEventRepository, useValue: { findPickedUpIds: async () => new Set() } },
        { provide: DeliveryQuoteRepository, useValue: { findWeatherFeesForRestaurant: async () => new Map() } },
      ],
    }).compile()

    app = moduleRef.createNestApplication()
    const logger = new HttpLoggerMiddleware()
    const query = new QueryMiddleware()
    app.use((req: any, res: any, next: () => void) => logger.use(req, res, next))
    app.use((req: any, res: any, next: () => void) => query.use(req, res, next))
    app.use((req: any, _res: any, next: () => void) => {
      req.currentPartner = { id: PARTNER_ID }
      next()
    })
    app.useGlobalPipes(new ValidationPipe({ transform: true, transformOptions: { enableImplicitConversion: true } }))
    app.useGlobalInterceptors(new ClassSerializerInterceptor(app.get(Reflector)))
    app.useGlobalFilters(new HttpExceptionFilter(app.get(HttpAdapterHost).httpAdapter))
    await app.init()
  })

  beforeEach(() => {
    serviceList.mockClear()
    count.mockReset().mockResolvedValue(0)
    findMany.mockReset().mockResolvedValue([])
  })

  afterAll(async () => {
    await app?.close()
  })

  const get = (query: string) => request(app.getHttpServer()).get(query ? `${PATH}?${query}` : PATH)
  const filterOfOnlyCall = () => {
    expect(serviceList).toHaveBeenCalledTimes(1)
    return serviceList.mock.calls[0][3]
  }

  it.each([
    ['1e5', 'search=1e5', '1e5'],
    ['12.50', 'search=12.50', '12.50'],
    ['007', 'search=007', '007'],
    ['null', 'search=null', 'null'],
    ['false', 'search=false', 'false'],
    ['Greek', `search=${encodeURIComponent('Νίκος')}`, 'Νίκος'],
    ['%20', 'search=Maria%20P', 'Maria P'],
    ['+', 'search=Maria+P', 'Maria P'],
    ['a literal second ?', 'search=a?b', 'a?b'],
  ])('hands the service the text as typed: %s', async (_label, query, text) => {
    const res = await get(query)

    expect(res.status).toBe(200)
    expect(filterOfOnlyCall()).toStrictEqual({ search: text })
  })

  it('hands on the state together with the paging', async () => {
    const res = await get('state=ended&page=2&perPage=5&search=007')

    expect(res.status).toBe(200)
    expect(serviceList.mock.calls[0]).toStrictEqual([PARTNER_ID, 2, 5, { state: 'ended', search: '007' }])
  })

  it.each([
    ['state=null', 'state=null'],
    ['an unknown state', 'state=finished'],
    ['an empty state', 'state='],
    ['a NUL character', 'search=ab%00cd'],
    ['101 characters', `search=${'a'.repeat(101)}`],
    ['101 digits, which read as a number', `search=${'1'.repeat(101)}`],
  ])('answers 400 for %s and reads nothing', async (_label, query) => {
    const res = await get(query)

    expect(res.status).toBe(400)
    expect(serviceList).not.toHaveBeenCalled()
    expect(findMany).not.toHaveBeenCalled()
    expect(count).not.toHaveBeenCalled()
  })

  it('takes 100 characters', async () => {
    const res = await get(`search=${'1'.repeat(100)}`)

    expect(res.status).toBe(200)
    expect(filterOfOnlyCall()).toStrictEqual({ search: '1'.repeat(100) })
  })

  it.each(['', 'page=1', 'search=', 'search=%20%20'])(
    'without a tab or a search ("%s") reads once, the same where, and answers without counts',
    async (query) => {
      const res = await get(query)

      expect(res.status).toBe(200)
      // Three arguments, as before this row: no filter is passed at all.
      expect(serviceList.mock.calls[0]).toHaveLength(3)
      expect(Object.keys(res.body).sort()).toEqual(['data', 'historyDays', 'pagination'])
      expect(count).toHaveBeenCalledTimes(1)
      expect(findMany).toHaveBeenCalledTimes(1)
      const { where } = findMany.mock.calls[0][0]
      expect(Object.keys(where).sort()).toEqual(['OR', 'partnerId'])
      expect(where.partnerId).toBe(PARTNER_ID)
    }
  )

  it.each(['state=open', 'state=ended', 'search=maria'])('answers counts for %s', async (query) => {
    const res = await get(query)

    expect(res.status).toBe(200)
    expect(res.body.counts).toStrictEqual({ open: 0, ended: 0 })
    expect(res.body.historyDays).toBe(30)
  })

  it('logs the request without the searched text', async () => {
    const log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => {})
    try {
      await get('state=open&search=Papadopoulou')
      // The line is written when the response closes, which may be just after the client has it.
      await new Promise((resolve) => setTimeout(resolve, 20))

      const lines = log.mock.calls.map((call) => String(call[0])).filter((line) => line.includes(PATH))
      expect(lines).toHaveLength(1)
      expect(lines[0]).toContain('search=[redacted]')
      expect(lines[0]).not.toContain('Papadopoulou')
    } finally {
      log.mockRestore()
    }
  })
})

import { Controller, Get, INestApplication, Query, ValidationPipe } from '@nestjs/common'
import { HttpAdapterHost } from '@nestjs/core'
import { Test } from '@nestjs/testing'
import request from 'supertest'
import { CourierDomainService } from 'src/domains/courier/courier.domain.service'
import { DeliveryDomainService } from 'src/domains/delivery/delivery.domain.service'
import { LocationNoteDomainService } from 'src/domains/location-note/location-note.domain.service'
import { PartnerDomainService } from 'src/domains/partner/partner.domain.service'
import { SavedCustomerDomainService } from 'src/domains/saved-customer/saved-customer.domain.service'
import { HttpExceptionFilter } from 'src/filters/HttpExceptions.filter'
import { UnknownErrorsFilter } from 'src/filters/UnknownErrors.filter'
import { QueryMiddleware } from 'src/middleware/QueryMiddleware'
import { AddressNoteAdminRestApiController } from 'src/rest-api/address-note/admin/address-note.admin.rest-api.controller'
import { CourierAdminRestApiController } from 'src/rest-api/courier/admin/courier.admin.rest-api.controller'
import { DeliveryAdminRestApiController } from 'src/rest-api/delivery/admin/delivery.admin.rest-api.controller'
import { PartnerAdminRestApiController } from 'src/rest-api/partner/admin/partner.admin.rest-api.controller'
import { SavedCustomerAdminRestApiController } from 'src/rest-api/partner/admin/saved-customer.admin.rest-api.controller'
import { SavedCustomerPartnerRestApiController } from 'src/rest-api/partner/partner/saved-customer.partner.rest-api.controller'

// Row 354: every search box of the lists searches the text that was typed. Over real HTTP: the real QueryMiddleware (which
// reads the other fields as JSON), the ValidationPipe options and filters of src/main.ts, and the real controllers. The
// domain services are faked, and what reaches them is what is searched.

// Answers with the query the middleware left, for the fields that are not a search.
@Controller('echo')
class EchoController {
  @Get()
  echo(@Query() query: Record<string, unknown>) {
    return query
  }
}

const EMPTY_PAGE = { data: [], pagination: { page: 1, perPage: 10, total: 0 } }

const deliveries = {
  getMany: jest.fn(async (..._args: unknown[]) => EMPTY_PAGE),
  getOfferViews: async () => new Map(),
}
const couriers = {
  crossScriptMatches: async () => new Map(),
  getManyCouriers: jest.fn(async (..._args: unknown[]) => EMPTY_PAGE),
}
const partners = {
  getMany: jest.fn(async (..._args: unknown[]) => EMPTY_PAGE),
  getById: async () => ({ id: 'partner-1' }),
}
const notes = { adminSearch: jest.fn(async (..._args: unknown[]) => ({ data: [], total: 0 })) }
const customers = {
  list: jest.fn(async (..._args: unknown[]) => ({ items: [], total: 0 })),
}

// Each search box: its address, its field, and the call its text ends up in.
const BOXES: Array<[string, string, string, jest.Mock]> = [
  ['admin deliveries', '/api/admin/v1/deliveries', 'search', deliveries.getMany],
  ['admin riders', '/api/admin/v1/courier', 'search', couriers.getManyCouriers],
  ['admin restaurants', '/api/admin/v1/partner', 'search', partners.getMany],
  ['admin address notes', '/api/admin/v1/address-notes', 'search', notes.adminSearch],
  ["admin, a restaurant's saved customers", '/api/admin/v1/partners/partner-1/customers', 'q', customers.list],
  ['saved customers', '/api/partner/v1/customers', 'q', customers.list],
]

const PHONE = '+306912345678'
// What was typed, then what JSON would make of it.
const TYPED: Array<[string, string | null]> = [
  ['1e5', '100000'],
  ['12.50', '12.5'],
  ['007', null],
  ['null', null],
  ['true', null],
  ['[1', null],
  ['6912345678', null],
  [PHONE, null],
]

// Jest has `test.failing`; the installed types don't know it yet.
const failing = (test as unknown as { failing: typeof test }).failing

// Every text and number anywhere in what the service was given.
function valuesIn(value: unknown): unknown[] {
  return value !== null && typeof value === 'object' ? Object.values(value).flatMap(valuesIn) : [value]
}

describe('Row 354: a search finds exactly what was typed', () => {
  let app: INestApplication

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [
        EchoController,
        DeliveryAdminRestApiController,
        CourierAdminRestApiController,
        PartnerAdminRestApiController,
        AddressNoteAdminRestApiController,
        SavedCustomerAdminRestApiController,
        SavedCustomerPartnerRestApiController,
      ],
    })
      // Everything else these controllers ask for is not used by their lists.
      .useMocker((token) => {
        if (token === DeliveryDomainService) return deliveries
        if (token === CourierDomainService) return couriers
        if (token === PartnerDomainService) return partners
        if (token === LocationNoteDomainService) return notes
        if (token === SavedCustomerDomainService) return customers
        return {}
      })
      .compile()

    app = moduleRef.createNestApplication()
    const query = new QueryMiddleware()
    app.use((req: any, res: any, next: () => void) => query.use(req, res, next))
    app.use((req: any, _res: any, next: () => void) => {
      req.currentPartner = { id: 'partner-1' }
      next()
    })
    app.useGlobalPipes(new ValidationPipe({ transform: true, transformOptions: { enableImplicitConversion: true } }))
    app.useGlobalFilters(new UnknownErrorsFilter(), new HttpExceptionFilter(app.get(HttpAdapterHost).httpAdapter))
    await app.init()
  })
  beforeEach(() => jest.clearAllMocks())
  afterAll(async () => {
    await app?.close()
  })

  const get = (path: string, query: string) => request(app.getHttpServer()).get(`${path}?${query}`)

  describe.each(BOXES)('%s', (_name, path, field, service) => {
    test.each(TYPED)('searches %s as typed', async (typed, asJson) => {
      const res = await get(path, `${field}=${encodeURIComponent(typed)}&page=2`)

      expect(res.status).toBe(200)
      expect(service).toHaveBeenCalledTimes(1)
      const given = valuesIn(service.mock.calls[0])
      expect(given).toContain(typed)
      if (asJson) expect(given.map(String)).not.toContain(asJson)
      // The page next to it is still a number.
      expect(given).toContain(2)
    })

    test.each([
      ['sent twice', (name: string) => `${name}=ab&${name}=cd`],
      ['sent as a list', (name: string) => `${name}[]=ab`],
    ])('a search %s is refused, and nothing is searched', async (_what, query) => {
      const res = await get(path, query(field))

      expect(res.status).toBe(400)
      expect(service).not.toHaveBeenCalled()
    })

    test('a search sent with a key is no server error', async () => {
      const res = await get(path, `${field}[x]=1`)

      expect(res.status).toBeLessThan(500)
    })

    // A bug found writing this: the validation turns the object into the text "[object Object]" and searches for that.
    // `test.failing` passes while the bug is there. Once it is fixed Jest reports it, and this becomes a plain `test`.
    failing('a search sent with a key is refused, and nothing is searched', async () => {
      const res = await get(path, `${field}[x]=1`)

      expect(res.status).toBe(400)
      expect(service).not.toHaveBeenCalled()
    })
  })

  describe('the other fields are read as before', () => {
    test.each([
      ['numbers', 'page=2&perPage=50', { page: 2, perPage: 50 }],
      ['true, false and null', 'a=true&b=false&c=null', { a: true, b: false, c: null }],
      ['text that is no JSON', 'state=active&courierId=cm4abc', { state: 'active', courierId: 'cm4abc' }],
      ['a repeated field, value by value', 'ids=1&ids=two', { ids: [1, 'two'] }],
      [
        'orderBy, from what follows its = sign',
        `orderBy=${encodeURIComponent('orderBy={"createdAt":"desc"}')}`,
        { orderBy: { createdAt: 'desc' } },
      ],
      ['a field whose name only looks like a search', 'searchId=1e5', { searchId: 100000 }],
    ])('%s', async (_what, query, expected) => {
      const res = await get('/echo', query)

      expect(res.status).toBe(200)
      expect(res.body).toEqual(expected)
    })

    test('a filter and a page reach the list beside a search', async () => {
      await get('/api/admin/v1/deliveries', 'courierId=rider-1&search=1e5&page=3&perPage=7').expect(200)

      const [where, page, perPage] = deliveries.getMany.mock.calls[0] ?? []
      expect([page, perPage]).toEqual([3, 7])
      expect(valuesIn(where)).toEqual(expect.arrayContaining(['rider-1', '1e5']))
    })
  })
})

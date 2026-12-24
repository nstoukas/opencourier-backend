import 'reflect-metadata'
import { ClassSerializerInterceptor, INestApplication, ValidationPipe } from '@nestjs/common'
import { HttpService } from '@nestjs/axios'
import { ConfigService } from '@nestjs/config'
import { APP_GUARD, HttpAdapterHost, Reflector } from '@nestjs/core'
import { Test } from '@nestjs/testing'
import { ThrottlerModule } from '@nestjs/throttler'
import { EnumUserRole } from '@prisma/types'
import { NextFunction, Request, Response } from 'express'
import { sign, verify } from 'jsonwebtoken'
import request from 'supertest'
import { JWT_SECRET_KEY } from 'src/constants'
import { JwtStrategy } from 'src/domains/auth/jwt/jwt.strategy'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { InstanceConfigDomainService } from 'src/domains/config/instance-config.domain.service'
import { UserEntity } from 'src/domains/user/entities/user.entity'
import { HttpExceptionFilter } from 'src/filters/HttpExceptions.filter'
import { AuthHttpGuard } from 'src/guards/auth-http.guard'
import { RolesGuard } from 'src/guards/roles.guard'
import { AuthMiddleware } from 'src/middleware/AuthMiddleware'
import { UserRepository } from 'src/persistence/repositories/user.repository'
import { AdminRestApiModule } from 'src/rest-api/admin.rest-api.module'
import { GeocoderService } from 'src/services/geocoder/geocoder.service'
import { REQUEST_LIMIT_THROTTLERS } from 'src/services/request-limit/request-limit'
import { RequestLimitGuard } from 'src/services/request-limit/request-limit.guard'
import { AddressSearchPartnerRestApiModule } from '../partner/address-search.partner.rest-api.module'
import { AddressSearchAdminRestApiModule } from './address-search.admin.rest-api.module'

// Spec 0105, AC-1: GET /api/admin/v1/address-search, called over HTTP through the real module, AuthMiddleware,
// the app's guards (request limit, login, roles) and validation pipe. Only the address service and the user lookups
// are stubbed.

const ADMIN_PATH = '/api/admin/v1/address-search'
const PARTNER_PATH = '/api/partner/v1/address-search'
const SECRET = 'test-secret'

const user = (id: string, roles: EnumUserRole[]) =>
  new UserEntity({
    id,
    email: `${id}@coop.gr`,
    password: 'hashed',
    role: roles,
    username: id,
    apiKeyHash: null,
    apiKeyCreatedAt: null,
    apiKeyRemovedByResetAt: null,
    credentialsChangedAt: null,
    language: 'el',
    displayName: null,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt: new Date('2026-01-01T00:00:00Z'),
  })

const USERS = {
  admin: user('admin-1', [EnumUserRole.ADMIN]),
  otherAdmin: user('admin-2', [EnumUserRole.ADMIN]),
  courier: user('courier-1', [EnumUserRole.COURIER]),
  partner: user('partner-1', [EnumUserRole.PARTNER]),
  // One account that may call both routes, so a shared count between the two routes would show.
  both: user('both-1', [EnumUserRole.ADMIN, EnumUserRole.PARTNER]),
}
// The co-op's served area as the config holds it (row 385).
const REGION = { type: 'Polygon', coordinates: [[[22.88, 39.33], [23.02, 39.33], [23.02, 39.41], [22.88, 39.33]]] }

const byEmail = (email: string) => Object.values(USERS).find((u) => u.email === email) ?? null
const tokenFor = (who: keyof typeof USERS) => sign({ email: USERS[who].email }, SECRET)

const PLACES = [
  {
    place_id: 1,
    lat: '39.3621',
    lon: '22.9427',
    display_name: 'Κουμουνδούρου 20, Βόλος',
    address: { road: 'Κουμουνδούρου', house_number: '20', city: 'Δήμος Βόλου', postcode: '382 21' },
  },
]

describe('GET /api/admin/v1/address-search (spec 0105, AC-1)', () => {
  let app: INestApplication
  let search: jest.Mock

  // A new app for each test, so every test starts with an empty request count.
  beforeEach(async () => {
    search = jest.fn().mockResolvedValue(PLACES)
    const moduleRef = await Test.createTestingModule({
      imports: [
        ThrottlerModule.forRoot(REQUEST_LIMIT_THROTTLERS),
        AddressSearchAdminRestApiModule,
        AddressSearchPartnerRestApiModule,
      ],
      providers: [
        JwtStrategy,
        { provide: JWT_SECRET_KEY, useValue: SECRET },
        {
          provide: UserRepository,
          useValue: { findUserWithEmail: (email: string) => Promise.resolve(byEmail(email)) },
        },
        { provide: APP_GUARD, useClass: RequestLimitGuard },
        { provide: APP_GUARD, useClass: AuthHttpGuard },
        { provide: APP_GUARD, useClass: RolesGuard },
      ],
    })
      .overrideProvider(GeocoderService)
      .useValue({ search })
      // The config reads are stubbed too: in the app they come from the database (row 385).
      .overrideProvider(ConfigDomainService)
      .useValue({ instanceConfig: { getDetails: async () => ({ region: REGION }) } })
      .overrideProvider(InstanceConfigDomainService)
      .useValue({})
      .compile()
    app = moduleRef.createNestApplication()

    // The real AuthMiddleware sets req.currentUser from the token; only its database reads are stubbed.
    const auth = new AuthMiddleware(
      {
        // Reads the email out of the token. Signing again to compare would differ once the second ticks over.
        userForAuthorizationHeader: (header: string) => {
          const payload = verify(header.split(' ')[1] ?? '', SECRET) as { email: string }
          return Promise.resolve(byEmail(payload.email))
        },
      } as never,
      { getByUserId: () => Promise.resolve({ id: 'courier-row' }) } as never,
      { getByUserId: () => Promise.resolve({ id: 'partner-row' }) } as never
    )
    app.use((req: Request, res: Response, next: NextFunction) => void auth.use(req as never, res, next))
    app.useGlobalPipes(new ValidationPipe({ transform: true, transformOptions: { enableImplicitConversion: true } }))
    app.useGlobalInterceptors(new ClassSerializerInterceptor(app.get(Reflector)))
    app.useGlobalFilters(new HttpExceptionFilter(app.get(HttpAdapterHost).httpAdapter))
    await app.init()
  })

  afterEach(async () => {
    await app.close()
  })

  const get = (query: Record<string, string>, who: keyof typeof USERS | null = 'admin', path = ADMIN_PATH) => {
    const call = request(app.getHttpServer()).get(path).query(query)
    return who ? call.set('Authorization', `Bearer ${tokenFor(who)}`) : call
  }

  describe('who may search', () => {
    test('an admin gets 200 and the places exactly as the service gave them', async () => {
      const res = await get({ q: 'Κουμουνδούρου 20' })

      expect(res.status).toBe(200)
      expect(res.body).toEqual(PLACES)
      expect(search).toHaveBeenCalledTimes(1)
    })

    test('no place found is 200 with an empty list', async () => {
      search.mockResolvedValueOnce([])

      const res = await get({ q: 'xyz' })

      expect(res.status).toBe(200)
      expect(res.body).toEqual([])
    })

    test.each(['courier', 'partner'] as const)("a %s's token: 403, and the service is not asked", async (who) => {
      const res = await get({ q: 'Ιάσονος 5' }, who)

      expect(res.status).toBe(403)
      expect(search).not.toHaveBeenCalled()
    })

    test('no token: 401, and the service is not asked', async () => {
      const res = await get({ q: 'Ιάσονος 5' }, null)

      expect(res.status).toBe(401)
      expect(search).not.toHaveBeenCalled()
    })
  })

  describe('the same checks as the restaurants route (spec 0073)', () => {
    test.each<[string, Record<string, string>]>([
      ['q missing', {}],
      ['q empty', { q: '' }],
      ['q only spaces', { q: '    ' }],
      ['q of 201 characters', { q: 'a'.repeat(201) }],
      ['limit 0', { q: 'a', limit: '0' }],
      ['limit 5', { q: 'a', limit: '5' }],
      ['limit 11', { q: 'a', limit: '11' }],
      ['limit not a number', { q: 'a', limit: 'ten' }],
      ['limit empty', { q: 'a', limit: '' }],
    ])('%s: 400, and the service is not asked', async (_name, query) => {
      const res = await get(query)

      expect(res.status).toBe(400)
      expect(search).not.toHaveBeenCalled()
    })

    test('q of exactly 200 characters is accepted', async () => {
      const res = await get({ q: 'a'.repeat(200) })

      expect(res.status).toBe(200)
      expect(search).toHaveBeenCalledWith('a'.repeat(200), 10, REGION)
    })

    test('limit left out is 10', async () => {
      await get({ q: 'Ιάσονος 5' })

      expect(search).toHaveBeenCalledWith('Ιάσονος 5', 10, REGION)
    })

    test.each([1, 10])('limit %i reaches the service as a number', async (limit) => {
      const res = await get({ q: 'Ιάσονος 5', limit: String(limit) })

      expect(res.status).toBe(200)
      expect(search).toHaveBeenCalledWith('Ιάσονος 5', limit, REGION)
    })

    test('q is trimmed before the service is asked', async () => {
      await get({ q: '   Ιάσονος 5  ' })

      expect(search).toHaveBeenCalledWith('Ιάσονος 5', 10, REGION)
    })

    test('the address service down: 503 ADDRESS_SEARCH_UNAVAILABLE', async () => {
      // The real GeocoderService with no GEOCODER_URL set, which is how it refuses when there is no service to ask.
      const down = new GeocoderService({} as HttpService, { get: () => undefined } as unknown as ConfigService)
      search.mockImplementation((q: string, limit: number, region: unknown) => down.search(q, limit, region))

      const res = await get({ q: 'Ιάσονος 5' })

      expect(res.status).toBe(503)
      expect(res.body.code).toBe('ADDRESS_SEARCH_UNAVAILABLE')
    })
  })

  describe('20 a minute per admin, on this route alone', () => {
    const twenty = async (who: keyof typeof USERS, path = ADMIN_PATH) => {
      for (let i = 1; i <= 20; i++) {
        const res = await get({ q: 'a' }, who, path)
        expect(res.status).toBe(200)
      }
    }

    test('the 21st search is 429 and is not asked of the service; another admin still searches', async () => {
      await twenty('admin')

      const refused = await get({ q: 'a' }, 'admin')

      expect(refused.status).toBe(429)
      expect(search).toHaveBeenCalledTimes(20)
      expect((await get({ q: 'a' }, 'otherAdmin')).status).toBe(200)
    })

    test('searches on the partner route do not use up the admin route, nor the other way round', async () => {
      await twenty('both', PARTNER_PATH)
      expect((await get({ q: 'a' }, 'both', PARTNER_PATH)).status).toBe(429)

      await twenty('both', ADMIN_PATH)
      expect((await get({ q: 'a' }, 'both', ADMIN_PATH)).status).toBe(429)
    })
  })

  test('the module is registered in AdminRestApiModule', () => {
    // @Module stores its `imports` list as metadata on the class.
    const imports: unknown[] = Reflect.getMetadata('imports', AdminRestApiModule)

    expect(imports).toContain(AddressSearchAdminRestApiModule)
  })
})

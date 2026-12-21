import 'reflect-metadata'
import { INestApplication, ValidationPipe } from '@nestjs/common'
import { APP_GUARD, HttpAdapterHost } from '@nestjs/core'
import { Test } from '@nestjs/testing'
import { EnumUserRole, Prisma } from '@prisma/types'
import { NextFunction, Request, Response } from 'express'
import request from 'supertest'
import { ADMIN_API_V1_PREFIX } from 'src/constants'
import { PasswordService } from 'src/domains/auth/password.service'
import { LocationDomainService } from 'src/domains/location/location.domain.service'
import { PartnerEntity } from 'src/domains/partner/entities/partner.entity'
import {
  RESTAURANT_ERASED_SENTENCE,
  RESTAURANT_NEEDS_EMAIL_SENTENCE,
} from 'src/domains/partner/partner-availability'
import { PartnerAvailabilityDomainService } from 'src/domains/partner/partner-availability.domain.service'
import { PartnerDomainService } from 'src/domains/partner/partner.domain.service'
import { PartnerWaitRecordDomainService } from 'src/domains/partner/partner-wait-record.domain.service'
import { UserEntity } from 'src/domains/user/entities/user.entity'
import { UserDomainService } from 'src/domains/user/user.domain.service'
import * as errors from 'src/errors'
import { HttpExceptionFilter } from 'src/filters/HttpExceptions.filter'
import { RolesGuard } from 'src/guards/roles.guard'
import { PartnerAvailabilityChangeRepository } from 'src/persistence/repositories/partner-availability-change.repository'
import { PRISMA_UNIQUE_CONSTRAINT_ERROR } from 'src/prisma.util'
import { PrismaService } from 'src/services/prisma/prisma.service'
import { PartnerAdminRestApiController } from './partner.admin.rest-api.controller'
import { PartnerWebhookAdminService } from './partner-webhook.admin.service'
import { PartnerAdminRestApiService } from './partner.admin.rest-api.service'

type FakeUser = {
  id: string
  email: string | null
  username: string | null
  password: string | null
  role: EnumUserRole[]
  apiKeyHash: string | null
  apiKeyCreatedAt: Date | null
  apiKeyRemovedByResetAt: Date | null
  credentialsChangedAt: Date | null
}

type FakePartner = {
  id: string
  name: string
  logo: string | null
  phoneNumber: string | null
  webhookUrl: string | null
  usualPrepMinutes: number
  busyExtraMinutes: number | null
  pausedUntil: Date | null
  disabledAt: Date | null
  disabledReason: string | null
  personalErasedAt: Date | null
  userId: string | null
  pickupLocationId: string | null
  createdAt: Date
  updatedAt: Date
}

// Spec 0078 (AC-19), row 297: POST admin/v1/partner/:id/enable end-to-end over HTTP through the real ValidationPipe,
// RolesGuard, HttpExceptionFilter, controller, service, availability domain service and repository (with an in-memory
// Prisma stand-in, no real database).
describe('POST admin/v1/partner/:id/enable over HTTP (spec 0078 AC-19, row 297)', () => {
  const CREATED_AT = new Date('2026-07-01T10:00:00.000Z')
  const DISABLED_AT = new Date('2026-10-01T10:00:00.000Z')

  let app: INestApplication
  let availabilityService: PartnerAvailabilityDomainService
  let users: Map<string, FakeUser>
  let partners: Map<string, FakePartner>
  let changes: Array<Record<string, unknown>>
  let writeLog: string[]
  let lockLog: string[]
  let findUserWithEmailIgnoringCase: jest.Mock
  let raceErrorOnNextUserUpdate: Error | null

  // Builds a PartnerEntity with the same included user fields as the real repository.
  const partnerRowWithUser = (partner: FakePartner) => {
    const user = partner.userId ? users.get(partner.userId) ?? null : null
    return {
      ...partner,
      user: user
        ? {
            email: user.email,
            apiKeyCreatedAt: user.apiKeyCreatedAt,
            apiKeyRemovedByResetAt: user.apiKeyRemovedByResetAt,
          }
        : null,
      pickupLocation: null,
    }
  }

  const seedPartner = (
    id: string,
    partnerOverrides: Partial<FakePartner> = {},
    userOverrides: Partial<FakeUser> | null = {}
  ) => {
    const userId = userOverrides === null ? null : (userOverrides.id ?? `user-${id}`)
    if (userOverrides !== null && userId) {
      users.set(userId, {
        id: userId,
        email: `${id}@volos.gr`,
        username: null,
        password: 'hashed-password',
        role: [EnumUserRole.PARTNER],
        apiKeyHash: null,
        apiKeyCreatedAt: null,
        apiKeyRemovedByResetAt: null,
        credentialsChangedAt: null,
        ...userOverrides,
      })
    }
    partners.set(id, {
      id,
      name: 'Taverna Volos',
      logo: null,
      phoneNumber: '+302421012345',
      webhookUrl: null,
      usualPrepMinutes: 15,
      busyExtraMinutes: null,
      pausedUntil: null,
      disabledAt: DISABLED_AT,
      disabledReason: 'Closed for winter',
      personalErasedAt: null,
      userId,
      pickupLocationId: null,
      createdAt: CREATED_AT,
      updatedAt: CREATED_AT,
      ...partnerOverrides,
    })
  }

  beforeAll(async () => {
    users = new Map()
    partners = new Map()
    changes = []
    writeLog = []
    lockLog = []
    raceErrorOnNextUserUpdate = null

    // In-memory stand-in for PrismaService supporting the transaction steps inside PartnerAvailabilityChangeRepository.enable.
    const fakeTx = {
      $queryRaw: jest.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const sql = Prisma.sql(strings, ...values)
        lockLog.push(`${sql.sql} :: ${JSON.stringify(sql.values)}`)
        return [{ id: values[0] }]
      }),
      partner: {
        findUniqueOrThrow: jest.fn(async ({ where }: { where: { id: string } }) => {
          const row = partners.get(where.id)
          if (!row) throw new Prisma.NotFoundError('Partner not found', '5.3.1')
          return partnerRowWithUser(row)
        }),
        update: jest.fn(async ({ where, data }: { where: { id: string }; data: Partial<FakePartner> }) => {
          writeLog.push(`partner.update:${where.id}`)
          const row = partners.get(where.id)
          if (!row) throw new Prisma.NotFoundError('Partner not found', '5.3.1')
          Object.assign(row, data)
          return partnerRowWithUser(row)
        }),
      },
      user: {
        findUnique: jest.fn(async ({ where }: { where: { id: string } }) => {
          const user = users.get(where.id)
          return user ? { id: user.id, email: user.email, role: [...user.role] } : null
        }),
        update: jest.fn(async ({ where, data }: { where: { id: string }; data: Partial<FakeUser> }) => {
          if (raceErrorOnNextUserUpdate) {
            const err = raceErrorOnNextUserUpdate
            raceErrorOnNextUserUpdate = null
            throw err
          }
          writeLog.push(`user.update:${where.id}`)
          const user = users.get(where.id)
          if (!user) throw new Prisma.NotFoundError('User not found', '5.3.1')
          Object.assign(user, data)
          return { ...user }
        }),
      },
      partnerAvailabilityChange: {
        create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
          writeLog.push(`change.create:${String(data.partnerId)}`)
          changes.push({ ...data })
          return { id: `ch-${changes.length}`, ...data }
        }),
      },
      erasedRecord: {
        findFirst: jest.fn(async () => null),
        update: jest.fn(),
      },
      dataRequest: {
        findMany: jest.fn(async () => []),
        updateMany: jest.fn(async () => ({ count: 0 })),
      },
      dataRequestAction: {
        create: jest.fn(),
      },
    }

    const fakePrisma = {
      $transaction: jest.fn(async (work: (tx: typeof fakeTx) => Promise<unknown>) => work(fakeTx)),
    } as unknown as PrismaService

    findUserWithEmailIgnoringCase = jest.fn(async (email: string) => {
      const needle = email.toLowerCase()
      for (const user of users.values()) {
        if (user.email && user.email.toLowerCase() === needle) return user
      }
      return undefined
    })

    const partnerDomainService = {
      getByIdOrThrow: jest.fn(async (id: string) => {
        const row = partners.get(id)
        if (!row) throw new errors.NotFoundException('Partner not found')
        return new PartnerEntity(partnerRowWithUser(row))
      }),
    } as unknown as PartnerDomainService

    const userDomainService = {
      findUserWithEmailIgnoringCase,
    } as unknown as UserDomainService

    const changeRepository = new PartnerAvailabilityChangeRepository(fakePrisma)
    availabilityService = new PartnerAvailabilityDomainService(changeRepository)
    const partnerAdminService = new PartnerAdminRestApiService(
      partnerDomainService,
      {} as LocationDomainService,
      userDomainService,
      {} as PasswordService,
      {} as PartnerWebhookAdminService
    )

    const moduleRef = await Test.createTestingModule({
      controllers: [PartnerAdminRestApiController],
      providers: [
        { provide: PartnerDomainService, useValue: partnerDomainService },
        { provide: PartnerAdminRestApiService, useValue: partnerAdminService },
        { provide: PartnerWebhookAdminService, useValue: {} },
        { provide: PartnerAvailabilityDomainService, useValue: availabilityService },
        { provide: PartnerWaitRecordDomainService, useValue: { getWaitRecord: jest.fn() } },
        { provide: APP_GUARD, useClass: RolesGuard },
      ],
    }).compile()

    app = moduleRef.createNestApplication()
    // Test middleware standing in for AuthMiddleware so RolesGuard and @CurrentUser() see an authenticated user.
    app.use((req: Request & { currentUser?: UserEntity }, _res: Response, next: NextFunction) => {
      const role = req.header('x-test-role') as EnumUserRole | undefined
      if (role) {
        req.currentUser = new UserEntity({ id: 'admin-42', role: [role] } as never)
      }
      next()
    })
    // Same ValidationPipe options as main.ts.
    app.useGlobalPipes(new ValidationPipe({ transform: true, transformOptions: { enableImplicitConversion: true } }))
    const { httpAdapter } = app.get(HttpAdapterHost)
    app.useGlobalFilters(new HttpExceptionFilter(httpAdapter))
    await app.init()
  })

  beforeEach(() => {
    users.clear()
    partners.clear()
    changes = []
    writeLog = []
    lockLog = []
    raceErrorOnNextUserUpdate = null
    findUserWithEmailIgnoringCase.mockClear()
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  afterAll(async () => {
    await app.close()
  })

  const enableUrl = (id: string) => `/${ADMIN_API_V1_PREFIX}/partner/${id}/enable`

  describe('(a) erased login refused without a valid email; nothing written', () => {
    beforeEach(() => {
      seedPartner('partner-erased-login', {}, { email: null, password: null, username: null })
    })

    test('no body at all answers 400 RESTAURANT_NEEDS_EMAIL and leaves restaurant disabled', async () => {
      const res = await request(app.getHttpServer())
        .post(enableUrl('partner-erased-login'))
        .set('x-test-role', EnumUserRole.ADMIN)

      expect(res.status).toBe(400)
      expect(res.body).toMatchObject({
        statusCode: 400,
        code: 'RESTAURANT_NEEDS_EMAIL',
        message: RESTAURANT_NEEDS_EMAIL_SENTENCE,
      })
      expect(writeLog).toEqual([])
      expect(partners.get('partner-erased-login')?.disabledAt).toEqual(DISABLED_AT)
    })

    test.each([
      ['empty object', {}],
      ['empty string email', { email: '' }],
      ['blank spaces email', { email: '   ' }],
    ])('%s answers 400 RESTAURANT_NEEDS_EMAIL and writes nothing', async (_label, body) => {
      const res = await request(app.getHttpServer())
        .post(enableUrl('partner-erased-login'))
        .set('x-test-role', EnumUserRole.ADMIN)
        .send(body)

      expect(res.status).toBe(400)
      expect(res.body).toMatchObject({
        statusCode: 400,
        code: 'RESTAURANT_NEEDS_EMAIL',
        message: RESTAURANT_NEEDS_EMAIL_SENTENCE,
      })
      expect(writeLog).toEqual([])
      expect(partners.get('partner-erased-login')?.disabledAt).toEqual(DISABLED_AT)
    })

    test.each([
      ['not an email', { email: 'not-an-email' }],
      ['over 255 characters', { email: `${'a'.repeat(250)}@volos.gr` }],
    ])('%s answers 400 validation error and writes nothing', async (_label, body) => {
      const res = await request(app.getHttpServer())
        .post(enableUrl('partner-erased-login'))
        .set('x-test-role', EnumUserRole.ADMIN)
        .send(body)

      expect(res.status).toBe(400)
      expect(writeLog).toEqual([])
      expect(partners.get('partner-erased-login')?.disabledAt).toEqual(DISABLED_AT)
    })
  })

  describe('(b) & (f) erased login enabled with a new email', () => {
    test('trims, lowercases, clears password and API key made while email was null, sets credentialsChangedAt, returns email and logs ids only', async () => {
      const logSpy = jest.spyOn((availabilityService as any).logger, 'log').mockImplementation(() => {})
      // Password and API key created while the login had no email (review ruling 1).
      seedPartner(
        'partner-returning',
        {},
        {
          email: null,
          username: 'stale-username',
          password: 'password-made-while-erased',
          apiKeyHash: 'key-hash-made-while-erased',
          apiKeyCreatedAt: new Date('2026-11-01T08:00:00.000Z'),
          credentialsChangedAt: null,
        }
      )

      const before = Date.now()
      const res = await request(app.getHttpServer())
        .post(enableUrl('partner-returning'))
        .set('x-test-role', EnumUserRole.ADMIN)
        .send({ email: '  Back.Kitchen@Volos.GR  ' })

      expect(res.status).toBe(200)
      expect(res.body.email).toBe('back.kitchen@volos.gr')
      expect(res.body.apiKeyCreatedAt).toBeNull()
      expect(res.body.personalErasedAt).toBeNull()
      expect(res.body.availability.disabledAt).toBeNull()

      // Stored user got the normalized email, a fresh credentialsChangedAt, and had password, username and API key cleared.
      const savedUser = users.get('user-partner-returning')
      expect(savedUser).toMatchObject({
        email: 'back.kitchen@volos.gr',
        username: null,
        password: null,
        apiKeyHash: null,
        apiKeyCreatedAt: null,
      })
      expect(savedUser?.credentialsChangedAt).toBeInstanceOf(Date)
      expect(savedUser!.credentialsChangedAt!.getTime()).toBeGreaterThanOrEqual(before)

      // Partner row locked FOR UPDATE before the writes, and user updated before partner.
      expect(lockLog[0]).toContain('FROM "Partner"')
      expect(lockLog[0]).toContain('FOR UPDATE')
      expect(writeLog).toEqual([
        'user.update:user-partner-returning',
        'partner.update:partner-returning',
        'change.create:partner-returning',
      ])

      // One log line with ids only; no email in any log line or availability change record.
      expect(logSpy).toHaveBeenCalledTimes(1)
      const logLine = String(logSpy.mock.calls[0]?.[0] ?? '')
      expect(logLine).toContain('admin-42')
      expect(logLine).toContain('partner-returning')
      expect(logLine).not.toContain('back.kitchen@volos.gr')
      expect(logLine).not.toContain('@')
      expect(JSON.stringify(changes)).not.toContain('back.kitchen@volos.gr')
    })
  })

  describe('(c) taken email and concurrent race answer 409 COURIER_EMAIL_TAKEN', () => {
    beforeEach(() => {
      seedPartner('partner-existing', {}, { email: 'existing@volos.gr' })
      seedPartner('partner-erased-login', {}, { email: null, password: null })
    })

    test('another login using the email in any spelling answers 409 COURIER_EMAIL_TAKEN and writes nothing', async () => {
      const res = await request(app.getHttpServer())
        .post(enableUrl('partner-erased-login'))
        .set('x-test-role', EnumUserRole.ADMIN)
        .send({ email: '  EXISTING@Volos.GR ' })

      expect(res.status).toBe(409)
      expect(res.body).toEqual({
        code: 'COURIER_EMAIL_TAKEN',
        message: errors.COURIER_EMAIL_TAKEN_MESSAGE,
        statusCode: 409,
      })
      expect(writeLog).toEqual([])
      expect(partners.get('partner-erased-login')?.disabledAt).toEqual(DISABLED_AT)
    })

    test('concurrent unique constraint P2002 on email answers 409 COURIER_EMAIL_TAKEN', async () => {
      raceErrorOnNextUserUpdate = new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
        code: PRISMA_UNIQUE_CONSTRAINT_ERROR,
        clientVersion: '5.3.1',
        meta: { target: ['email'] },
      })

      const res = await request(app.getHttpServer())
        .post(enableUrl('partner-erased-login'))
        .set('x-test-role', EnumUserRole.ADMIN)
        .send({ email: 'raced@volos.gr' })

      expect(res.status).toBe(409)
      expect(res.body).toEqual({
        code: 'COURIER_EMAIL_TAKEN',
        message: errors.COURIER_EMAIL_TAKEN_MESSAGE,
        statusCode: 409,
      })
      expect(partners.get('partner-erased-login')?.disabledAt).toEqual(DISABLED_AT)
    })
  })

  describe('(d) restaurants with a login, no login, or an admin login', () => {
    test('restaurant with a login is enabled with no body and no email lookup', async () => {
      seedPartner('partner-normal', {}, { email: 'taverna@volos.gr' })

      const res = await request(app.getHttpServer())
        .post(enableUrl('partner-normal'))
        .set('x-test-role', EnumUserRole.ADMIN)

      expect(res.status).toBe(200)
      expect(res.body.email).toBe('taverna@volos.gr')
      expect(res.body.availability.disabledAt).toBeNull()
      expect(findUserWithEmailIgnoringCase).not.toHaveBeenCalled()
      expect(writeLog).not.toContain('user.update:user-partner-normal')
    })

    test('restaurant with a login ignores even a taken email sent in the body without checking it', async () => {
      seedPartner('partner-other', {}, { email: 'taken@volos.gr' })
      seedPartner('partner-normal', {}, { email: 'taverna@volos.gr' })

      const res = await request(app.getHttpServer())
        .post(enableUrl('partner-normal'))
        .set('x-test-role', EnumUserRole.ADMIN)
        .send({ email: 'taken@volos.gr' })

      expect(res.status).toBe(200)
      expect(res.body.email).toBe('taverna@volos.gr')
      expect(findUserWithEmailIgnoringCase).not.toHaveBeenCalled()
      expect(users.get('user-partner-normal')?.email).toBe('taverna@volos.gr')
    })

    test('restaurant with no login row at all (userId null) is enabled with no body', async () => {
      seedPartner('partner-no-user', {}, null)

      const res = await request(app.getHttpServer())
        .post(enableUrl('partner-no-user'))
        .set('x-test-role', EnumUserRole.ADMIN)

      expect(res.status).toBe(200)
      expect(res.body.email).toBeNull()
      expect(res.body.availability.disabledAt).toBeNull()
    })

    test('login that also has the ADMIN role is never touched and the restaurant is enabled', async () => {
      seedPartner(
        'partner-admin-login',
        {},
        { email: null, password: 'admin-password', role: [EnumUserRole.ADMIN, EnumUserRole.PARTNER] }
      )

      const res = await request(app.getHttpServer())
        .post(enableUrl('partner-admin-login'))
        .set('x-test-role', EnumUserRole.ADMIN)
        .send({ email: 'new@volos.gr' })

      expect(res.status).toBe(200)
      expect(res.body.availability.disabledAt).toBeNull()
      expect(writeLog).not.toContain('user.update:user-partner-admin-login')
      expect(users.get('user-partner-admin-login')).toMatchObject({
        email: null,
        password: 'admin-password',
      })
    })
  })

  describe('(e) & (i) name-erased and already-enabled restaurants, personalErasedAt, permissions', () => {
    test.each([
      ['without email', {}],
      ['with a free email', { email: 'free@volos.gr' }],
    ])('name-erased restaurant answers 409 RESTAURANT_ERASED %s and writes nothing', async (_label, body) => {
      const erasedAt = new Date('2026-11-15T02:40:00.000Z')
      seedPartner(
        'partner-name-erased',
        { name: 'Πρώην κατάστημα', personalErasedAt: erasedAt },
        { email: null, password: null }
      )

      const res = await request(app.getHttpServer())
        .post(enableUrl('partner-name-erased'))
        .set('x-test-role', EnumUserRole.ADMIN)
        .send(body)

      expect(res.status).toBe(409)
      expect(res.body).toMatchObject({
        statusCode: 409,
        code: 'RESTAURANT_ERASED',
        message: RESTAURANT_ERASED_SENTENCE,
      })
      expect(writeLog).toEqual([])
    })

    test('GET partner carries personalErasedAt in the admin answer (i)', async () => {
      const erasedAt = new Date('2026-11-15T02:40:00.000Z')
      seedPartner('partner-name-erased', { name: 'Πρώην κατάστημα', personalErasedAt: erasedAt }, null)

      const res = await request(app.getHttpServer())
        .get(`/${ADMIN_API_V1_PREFIX}/partner/partner-name-erased`)
        .set('x-test-role', EnumUserRole.ADMIN)

      expect(res.status).toBe(200)
      expect(res.body.personalErasedAt).toBe(erasedAt.toISOString())
    })

    test('already-enabled restaurant answers 200 as it is and writes nothing', async () => {
      seedPartner('partner-open', { disabledAt: null, disabledReason: null }, { email: 'open@volos.gr' })

      const res = await request(app.getHttpServer())
        .post(enableUrl('partner-open'))
        .set('x-test-role', EnumUserRole.ADMIN)
        .send({})

      expect(res.status).toBe(200)
      expect(res.body.email).toBe('open@volos.gr')
      expect(writeLog).toEqual([])
    })

    test('non-admin role is refused with 403 and writes nothing', async () => {
      seedPartner('partner-erased-login', {}, { email: null, password: null })

      const res = await request(app.getHttpServer())
        .post(enableUrl('partner-erased-login'))
        .set('x-test-role', EnumUserRole.PARTNER)
        .send({ email: 'back@volos.gr' })

      expect(res.status).toBe(403)
      expect(writeLog).toEqual([])
    })
  })
})

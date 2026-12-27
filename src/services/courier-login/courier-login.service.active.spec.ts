import { execFileSync } from 'child_process'
import * as fs from 'fs'
import * as path from 'path'
import {
  ConflictException,
  INestApplication,
  Logger,
  MiddlewareConsumer,
  Module,
  NestModule,
  ValidationPipe,
} from '@nestjs/common'
import { APP_GUARD, HttpAdapterHost } from '@nestjs/core'
import { Test } from '@nestjs/testing'
import { CourierLogin, EnumDevicePlatform, EnumPrivacyNoticeAudience, EnumUserRole } from '@prisma/types'
import { sign } from 'jsonwebtoken'
import request from 'supertest'
import { AuthDomainService } from 'src/domains/auth/auth.domain.service'
import { SIGNED_OUT_MESSAGE, SIGN_OUT_DURING_SOS_MESSAGE } from 'src/domains/auth/credentials-change'
import { CourierDomainService } from 'src/domains/courier/courier.domain.service'
import { CourierEntity } from 'src/domains/courier/entities/courier.entity'
import { PartnerDomainService } from 'src/domains/partner/partner.domain.service'
import { tablesUnder } from 'src/domains/privacy/cleaned-copy'
import { copyJson } from 'src/domains/privacy/data-copy'
import { dataCopyPdf } from 'src/domains/privacy/data-copy-pdf'
import { FIRST_NOTICE_DRAFTS } from 'src/domains/privacy/first-notice-drafts'
import { PERSONAL_DATA_REGISTER } from 'src/domains/privacy/personal-data-register'
import { UserEntity } from 'src/domains/user/entities/user.entity'
import { ErrorCode, SignedOutException } from 'src/errors'
import { HttpExceptionFilter } from 'src/filters/HttpExceptions.filter'
import { RolesGuard } from 'src/guards/roles.guard'
import { el } from 'src/localization/el'
import { en } from 'src/localization/en'
import { codeForSentence } from 'src/localization/error-sentences'
import { AuthMiddleware } from 'src/middleware/AuthMiddleware'
import { CourierLoginRepository } from 'src/persistence/repositories/courier-login.repository'
import { DataCopyRepository } from 'src/persistence/repositories/data-copy.repository'
import { AuthCourierRestApiController } from 'src/rest-api/auth/courier/auth.courier.rest-api.controller'
import { PasswordResetCourierRestApiService } from 'src/rest-api/auth/courier/password-reset.courier.rest-api.service'
import { CourierLoginCourierRestApiController } from 'src/rest-api/courier-login/courier/courier-login.courier.rest-api.controller'
import { WebsocketDispatcher } from 'src/services/websocket/models/WebsocketDispatcher'
import { CourierAccountService } from 'src/services/courier-account/courier-account.service'
import { CourierLoginService, SIGNED_IN_PHONES_SHOWN } from './courier-login.service'

// Spec 0117 (Parts 2f & 2g): routes, DTOs, roles, SOS refusal in EN/EL, logout, limits, privacy, localization & logging.

const makeUser = (id: string, role: EnumUserRole[]): UserEntity =>
  new UserEntity({
    id,
    email: `${id}@coop.gr`,
    password: 'hash',
    role,
    username: null,
    apiKeyHash: null,
    apiKeyCreatedAt: null,
    apiKeyRemovedByResetAt: null,
    credentialsChangedAt: null,
    closedAt: null,
    language: 'el',
    createdAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt: new Date('2026-01-01T00:00:00Z'),
  })

describe('Spec 0117 Parts 2f & 2g: CourierLoginService, routes, and limits', () => {
  describe('Part 2f: CourierLoginService unit behavior & logging safety', () => {
    let logins: {
      list: jest.Mock
      signOutOthers: jest.Mock
      close: jest.Mock
    }
    let websocketDispatcher: { disconnectOtherLogins: jest.Mock; disconnectUser: jest.Mock }
    let service: CourierLoginService
    const rider = { id: 'courier-1', userId: 'user-1' } as CourierEntity

    beforeEach(() => {
      logins = {
        list: jest.fn(),
        signOutOthers: jest.fn(),
        close: jest.fn().mockResolvedValue(undefined),
      }
      websocketDispatcher = {
        disconnectOtherLogins: jest.fn().mockResolvedValue(undefined),
        disconnectUser: jest.fn().mockResolvedValue(undefined),
      }
      service = new CourierLoginService(logins as unknown as CourierLoginRepository, websocketDispatcher as unknown as WebsocketDispatcher)
    })

    test('list passes courier.id, loginId and cap of 50', async () => {
      logins.list.mockResolvedValue({ total: 1, logins: [] })
      await service.list(rider, 'login-1')
      expect(logins.list).toHaveBeenCalledWith('courier-1', 'login-1', expect.any(Date), SIGNED_IN_PHONES_SHOWN)
      expect(SIGNED_IN_PHONES_SHOWN).toBe(50)
    })

    test('signOutOthers returns count, disconnects other logins only, and still returns count when closing sockets throws (AC-6)', async () => {
      logins.signOutOthers.mockResolvedValue({ outcome: 'DONE', signedOut: 2 })
      websocketDispatcher.disconnectOtherLogins.mockRejectedValue(new Error('socket transport down'))
      const errorSpy = jest.spyOn((service as any).logger as Logger, 'error').mockImplementation(() => {})
      const logSpy = jest.spyOn((service as any).logger as Logger, 'log').mockImplementation(() => {})

      await expect(service.signOutOthers(rider, 'login-1')).resolves.toBe(2)

      expect(websocketDispatcher.disconnectOtherLogins).toHaveBeenCalledWith('user-1', 'login-1')
      expect(websocketDispatcher.disconnectUser).not.toHaveBeenCalled()
      expect(errorSpy).toHaveBeenCalledTimes(1)
      expect(logSpy).toHaveBeenCalledWith('Courier courier-1 signed out 2 other phone(s)')

      errorSpy.mockRestore()
      logSpy.mockRestore()
    })

    test('signOutOthers throws ConflictException on IN_SOS and SignedOutException on SIGNED_OUT, closing no connections', async () => {
      logins.signOutOthers.mockResolvedValueOnce({ outcome: 'IN_SOS' })
      await expect(service.signOutOthers(rider, 'login-1')).rejects.toThrow(
        new ConflictException(SIGN_OUT_DURING_SOS_MESSAGE)
      )
      expect(websocketDispatcher.disconnectOtherLogins).not.toHaveBeenCalled()

      logins.signOutOthers.mockResolvedValueOnce({ outcome: 'SIGNED_OUT' })
      await expect(service.signOutOthers(rider, 'login-1')).rejects.toBeInstanceOf(SignedOutException)
      expect(websocketDispatcher.disconnectOtherLogins).not.toHaveBeenCalled()
    })

    test('signing out never touches rider status, deliveries, offers, or account changes (AC-7, AC-16)', () => {
      // CourierLoginService only depends on CourierLoginRepository and WebsocketDispatcher —
      // it holds no reference to CourierDomainService, DeliveryRepository, DeliveryEventService, or CourierAccountRepository.
      const paramTypes: unknown[] = Reflect.getMetadata('design:paramtypes', CourierLoginService) ?? []
      expect(paramTypes).toEqual([CourierLoginRepository, WebsocketDispatcher])
    })
  })

  describe('Part 2f: Real HTTP routes (GET /courier/logins, POST /courier/logins/sign-out-others, POST /auth/logout)', () => {
    let app: INestApplication
    // Stateful in-memory table keyed by login id so two phones on one account work end-to-end.
    let rows: Map<string, CourierLogin>
    let inSos: boolean
    let disconnectError: Error | null
    let websocketDispatcher: { disconnectOtherLogins: jest.Mock }

    const riderUser = makeUser('user-rider', [EnumUserRole.COURIER])
    const partnerUser = makeUser('user-partner', [EnumUserRole.PARTNER])
    const adminUser = makeUser('user-admin', [EnumUserRole.ADMIN])
    const dispatcherUser = makeUser('user-dispatcher', [EnumUserRole.DISPATCHER])
    const usersById = new Map<string, UserEntity>([
      [riderUser.id, riderUser],
      [partnerUser.id, partnerUser],
      [adminUser.id, adminUser],
      [dispatcherUser.id, dispatcherUser],
    ])

    const tokenFor = (user: UserEntity, loginId?: string) =>
      sign({ sub: user.id, email: user.email, role: user.role, ...(loginId ? { loginId } : {}) }, 'test-secret')

    beforeAll(async () => {
      rows = new Map()
      inSos = false
      disconnectError = null
      websocketDispatcher = {
        disconnectOtherLogins: jest.fn(async () => {
          if (disconnectError) throw disconnectError
        }),
      }

      const loginsRepo = {
        exists: jest.fn(async (loginId: string, userId: string) => {
          const row = rows.get(loginId)
          return Boolean(row && row.courierId === 'courier-1' && userId === riderUser.id)
        }),
        list: jest.fn(async (courierId: string, thisLoginId: string) => {
          const mine = [...rows.values()].filter((r) => r.courierId === courierId && r.id === thisLoginId)
          const others = [...rows.values()]
            .filter((r) => r.courierId === courierId && r.id !== thisLoginId)
            .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || b.id.localeCompare(a.id))
          return { total: mine.length + others.length, logins: [...mine, ...others] }
        }),
        signOutOthers: jest.fn(async (courierId: string, thisLoginId: string) => {
          const own = rows.get(thisLoginId)
          if (!own || own.courierId !== courierId) return { outcome: 'SIGNED_OUT' as const }
          if (inSos) return { outcome: 'IN_SOS' as const }
          let signedOut = 0
          for (const [id, row] of rows.entries()) {
            if (row.courierId === courierId && id !== thisLoginId) {
              rows.delete(id)
              signedOut += 1
            }
          }
          return { outcome: 'DONE' as const, signedOut }
        }),
        close: jest.fn(async (courierId: string, loginId: string) => {
          const row = rows.get(loginId)
          if (row && row.courierId === courierId) rows.delete(loginId)
        }),
      }

      const authDomainService = {
        userForAuthorizationHeader: jest.fn(async (header: string, { riderRoute }: { riderRoute: boolean }) => {
          const bare = header.replace(/^\s*bearer\s+/i, '')
          const decoded = JSON.parse(Buffer.from(bare.split('.')[1]!, 'base64url').toString('utf8')) as {
            sub: string
            loginId?: string
          }
          const user = usersById.get(decoded.sub)
          if (!user) throw new Error('unknown user')
          if (!decoded.loginId) {
            if (riderRoute && user.role.includes(EnumUserRole.COURIER)) throw new SignedOutException()
            return user
          }
          if (!(await loginsRepo.exists(decoded.loginId, user.id))) throw new SignedOutException()
          return user
        }),
        userForRefreshToken: jest.fn(),
        userForApiKey: jest.fn(),
      }

      @Module({
        controllers: [CourierLoginCourierRestApiController, AuthCourierRestApiController],
        providers: [
          AuthMiddleware,
          CourierLoginService,
          { provide: APP_GUARD, useClass: RolesGuard },
          { provide: CourierLoginRepository, useValue: loginsRepo },
          { provide: WebsocketDispatcher, useValue: websocketDispatcher },
          { provide: AuthDomainService, useValue: authDomainService },
          { provide: PasswordResetCourierRestApiService, useValue: {} },
          // The controller asks for it, and no route tested here uses it.
          { provide: CourierAccountService, useValue: {} },
          {
            provide: CourierDomainService,
            useValue: { getByUserId: jest.fn().mockResolvedValue({ id: 'courier-1', userId: riderUser.id }) },
          },
          {
            provide: PartnerDomainService,
            useValue: { getByUserId: jest.fn().mockResolvedValue({ id: 'partner-1', userId: partnerUser.id }) },
          },
        ],
      })
      class TestRoutesModule implements NestModule {
        configure(consumer: MiddlewareConsumer): void {
          consumer.apply(AuthMiddleware).forRoutes('*')
        }
      }

      const moduleRef = await Test.createTestingModule({ imports: [TestRoutesModule] }).compile()
      app = moduleRef.createNestApplication()
      app.useGlobalPipes(new ValidationPipe({ transform: true, transformOptions: { enableImplicitConversion: true } }))
      const { httpAdapter } = app.get(HttpAdapterHost)
      app.useGlobalFilters(new HttpExceptionFilter(httpAdapter))
      await app.init()
    })

    afterAll(async () => {
      await app.close()
    })

    beforeEach(() => {
      jest.clearAllMocks()
      inSos = false
      disconnectError = null
      rows.clear()
      rows.set('login-phone-a', {
        id: 'login-phone-a',
        courierId: 'courier-1',
        platform: EnumDevicePlatform.ANDROID,
        phoneModel: 'Samsung SM-A546B',
        createdAt: new Date('2026-12-20T08:00:00.000Z'),
        expiresAt: new Date('2027-01-19T08:00:00.000Z'),
      })
      rows.set('login-phone-b', {
        id: 'login-phone-b',
        courierId: 'courier-1',
        platform: EnumDevicePlatform.IOS,
        phoneModel: 'iPhone',
        createdAt: new Date('2026-12-25T10:30:00.000Z'),
        expiresAt: new Date('2027-01-24T10:30:00.000Z'),
      })
      jest.spyOn(console, 'log').mockImplementation(() => {})
    })

    test('GET /courier/logins returns exact shape { total, logins: [{ id, platform, phoneModel, signedInAt, isThisPhone }] } and leaks no courierId or expiresAt (AC-2)', async () => {
      const res = await request(app.getHttpServer())
        .get('/api/courier/v1/courier/logins')
        .set('Authorization', `Bearer ${tokenFor(riderUser, 'login-phone-a')}`)

      expect(res.status).toBe(200)
      expect(Object.keys(res.body).sort()).toEqual(['logins', 'total'])
      expect(res.body.total).toBe(2)
      expect(res.body.logins).toHaveLength(2)

      // Phone A is marked isThisPhone: true and comes first; Phone B is false.
      expect(res.body.logins[0]).toEqual({
        id: 'login-phone-a',
        platform: 'ANDROID',
        phoneModel: 'Samsung SM-A546B',
        signedInAt: '2026-12-20T08:00:00.000Z',
        isThisPhone: true,
      })
      expect(res.body.logins[1]).toEqual({
        id: 'login-phone-b',
        platform: 'IOS',
        phoneModel: 'iPhone',
        signedInAt: '2026-12-25T10:30:00.000Z',
        isThisPhone: false,
      })
      for (const item of res.body.logins) {
        expect(Object.keys(item).sort()).toEqual(['id', 'isThisPhone', 'phoneModel', 'platform', 'signedInAt'])
        expect(item.courierId).toBeUndefined()
        expect(item.expiresAt).toBeUndefined()
      }
      expect(JSON.stringify(res.body)).not.toContain('courier-1')
      expect(JSON.stringify(res.body)).not.toContain('2027-01-19')
    })

    test('two phones both work, then POST sign-out-others returns 200 { signedOut: 1 }, leaves this phone signed in and refuses the other with 401 SIGNED_OUT (AC-6, AC-7)', async () => {
      const tokenA = tokenFor(riderUser, 'login-phone-a')
      const tokenB = tokenFor(riderUser, 'login-phone-b')

      // Both phones work concurrently before sign-out.
      expect((await request(app.getHttpServer()).get('/api/courier/v1/courier/logins').set('Authorization', `Bearer ${tokenA}`)).status).toBe(200)
      expect((await request(app.getHttpServer()).get('/api/courier/v1/courier/logins').set('Authorization', `Bearer ${tokenB}`)).status).toBe(200)

      // Phone A signs out the others.
      const signOutRes = await request(app.getHttpServer())
        .post('/api/courier/v1/courier/logins/sign-out-others')
        .set('Authorization', `Bearer ${tokenA}`)
      expect(signOutRes.status).toBe(200)
      expect(signOutRes.body).toEqual({ signedOut: 1 })

      // Phone A stays signed in; Phone B is refused 401 SIGNED_OUT.
      const afterA = await request(app.getHttpServer())
        .get('/api/courier/v1/courier/logins')
        .set('Authorization', `Bearer ${tokenA}`)
      expect(afterA.status).toBe(200)
      expect(afterA.body.total).toBe(1)

      const afterB = await request(app.getHttpServer())
        .get('/api/courier/v1/courier/logins')
        .set('Authorization', `Bearer ${tokenB}`)
      expect(afterB.status).toBe(401)
      expect(afterB.body.code).toBe(ErrorCode.SIGNED_OUT)
    })

    test('POST sign-out-others still answers 200 { signedOut } when closing live connections throws (AC-6)', async () => {
      disconnectError = new Error('Socket server unavailable')

      const res = await request(app.getHttpServer())
        .post('/api/courier/v1/courier/logins/sign-out-others')
        .set('Authorization', `Bearer ${tokenFor(riderUser, 'login-phone-a')}`)

      expect(res.status).toBe(200)
      expect(res.body).toEqual({ signedOut: 1 })
    })

    test('POST sign-out-others answers 409 SIGN_OUT_DURING_SOS with the same sentence whatever Accept-Language says, during an open SOS, and closes nothing (AC-19)', async () => {
      inSos = true
      const tokenA = tokenFor(riderUser, 'login-phone-a')

      // This server always answers the English sentence and a code. Each app shows its own Greek text for the code
      // (see the head of src/localization/error-sentences.ts), so the language the phone asks for changes nothing here.
      const answers = []
      for (const language of ['en', 'el']) {
        const res = await request(app.getHttpServer())
          .post('/api/courier/v1/courier/logins/sign-out-others')
          .set('Authorization', `Bearer ${tokenA}`)
          .set('Accept-Language', language)
        expect(res.status).toBe(409)
        expect(res.body.code).toBe('SIGN_OUT_DURING_SOS')
        expect(res.body.message).toBe('You have an open SOS. Try again when it ends.')
        answers.push(res.body)
      }
      expect(answers[1]).toEqual(answers[0])

      // Nothing was signed out: no live connection closed, and both lines are still there.
      expect(websocketDispatcher.disconnectOtherLogins).not.toHaveBeenCalled()
      expect([...rows.keys()].sort()).toEqual(['login-phone-a', 'login-phone-b'])
    })

    test('POST /auth/logout answers 204 and ends only this phone’s login (AC-11)', async () => {
      const tokenA = tokenFor(riderUser, 'login-phone-a')
      const tokenB = tokenFor(riderUser, 'login-phone-b')

      const res = await request(app.getHttpServer())
        .post('/api/courier/v1/auth/logout')
        .set('Authorization', `Bearer ${tokenA}`)

      expect(res.status).toBe(204)
      expect(res.text).toBe('')
      expect(rows.has('login-phone-a')).toBe(false)
      expect(rows.has('login-phone-b')).toBe(true)

      // Phone A is now signed out; Phone B keeps working.
      expect((await request(app.getHttpServer()).get('/api/courier/v1/courier/logins').set('Authorization', `Bearer ${tokenA}`)).status).toBe(401)
      expect((await request(app.getHttpServer()).get('/api/courier/v1/courier/logins').set('Authorization', `Bearer ${tokenB}`)).status).toBe(200)
    })

    test.each([
      ['restaurant (PARTNER)', partnerUser],
      ['admin (ADMIN)', adminUser],
      ['dispatcher (DISPATCHER)', dispatcherUser],
    ])('a %s login gets 403 on GET /courier/logins, POST /courier/logins/sign-out-others, and POST /auth/logout (AC-16)', async (_label, user) => {
      const token = tokenFor(user)

      const listRes = await request(app.getHttpServer())
        .get('/api/courier/v1/courier/logins')
        .set('Authorization', `Bearer ${token}`)
      expect(listRes.status).toBe(403)

      const signOutRes = await request(app.getHttpServer())
        .post('/api/courier/v1/courier/logins/sign-out-others')
        .set('Authorization', `Bearer ${token}`)
      expect(signOutRes.status).toBe(403)

      const logoutRes = await request(app.getHttpServer())
        .post('/api/courier/v1/auth/logout')
        .set('Authorization', `Bearer ${token}`)
      expect(logoutRes.status).toBe(403)
    })
  })

  describe('Part 2g: Limits, privacy, localization, notice drafts, and log hygiene (AC-16, AC-17, AC-18)', () => {
    function findFiles(dir: string, filter: (file: string) => boolean): string[] {
      const out: string[] = []
      if (!fs.existsSync(dir)) return out
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) out.push(...findFiles(full, filter))
        else if (entry.isFile() && filter(full)) out.push(full)
      }
      return out
    }

    test('AC-16: no admin route, admin DTO, or GraphQL file reads CourierLogin or phoneModel', () => {
      const srcRoot = path.resolve(__dirname, '../..')
      const adminFiles = findFiles(
        path.join(srcRoot, 'rest-api'),
        (f) => f.includes('/admin/') && f.endsWith('.ts') && !f.endsWith('.spec.ts')
      )
      const graphqlFiles = findFiles(
        srcRoot,
        (f) =>
          (f.endsWith('.resolver.ts') || f.includes('/graphql/')) &&
          f.endsWith('.ts') &&
          !f.endsWith('.spec.ts')
      )
      expect(adminFiles.length).toBeGreaterThan(20)

      const offenders: string[] = []
      for (const file of [...adminFiles, ...graphqlFiles]) {
        const content = fs.readFileSync(file, 'utf8')
        if (/\bcourierLogin\b|\bCourierLogin\b|\bphoneModel\b|\bsignedInPhones\b/.test(content)) {
          offenders.push(path.relative(srcRoot, file))
        }
      }
      expect(offenders).toEqual([])
    })

    test('AC-16: sign in, sign out of others, and log out never write to CourierAccountChange', () => {
      const srcRoot = path.resolve(__dirname, '../..')
      for (const rel of [
        'persistence/repositories/courier-login.repository.ts',
        'services/courier-login/courier-login.service.ts',
        'domains/auth/auth.domain.service.ts',
      ]) {
        const content = fs.readFileSync(path.join(srcRoot, rel), 'utf8')
        expect(content).not.toMatch(/courierAccountChange/i)
      }
    })

    test('AC-17: privacy register lists CourierLogin with phoneModel RIDER, courierId PERSON_ID, and cleaned copy deletes its rows', () => {
      expect(PERSONAL_DATA_REGISTER.CourierLogin).toEqual({
        RIDER: ['phoneModel'],
        PERSON_ID: ['courierId'],
        RECORD: ['id', 'platform', 'createdAt', 'expiresAt'],
      })
      expect(tablesUnder('ROWS_DELETED')).toContain('CourierLogin')
    })

    test('AC-17: rider data copy lists signed in phones with model, Android or iPhone, signed in at, and ends at in JSON and both PDFs', async () => {
      const signedIn = new Date('2026-12-01T10:15:00.000Z')
      const loginEnds = new Date('2026-12-31T10:15:00.000Z')
      const prisma: any = new Proxy(
        {},
        {
          get: (_t, table: string) => {
            if (table === 'courier') {
              return {
                findUniqueOrThrow: async () => ({
                  id: 'rider-1',
                  userId: 'user-1',
                  firstName: 'Nikos',
                  lastName: 'Rider',
                  phoneNumber: '+306900000001',
                  status: 'OFFLINE',
                  emergencyContactName: null,
                  emergencyContactPhone: null,
                  createdAt: new Date('2025-01-01T00:00:00Z'),
                  deactivatedAt: null,
                  user: { email: 'nikos@coop.gr', username: null, language: 'el' },
                  settings: null,
                }),
              }
            }
            if (table === 'courierLogin') {
              return {
                findMany: async () => [
                  { phoneModel: 'Samsung SM-A546B', platform: 'ANDROID', createdAt: signedIn, expiresAt: loginEnds },
                  { phoneModel: 'iPhone', platform: 'IOS', createdAt: signedIn, expiresAt: loginEnds },
                ],
              }
            }
            return { findMany: async () => [], findFirst: async () => null, count: async () => 0 }
          },
        }
      )

      const copy = await new DataCopyRepository(prisma).riderCopy('rider-1')
      const section = copy.sections.find((s) => s.key === 'signedInPhones')
      expect(section?.rows).toEqual([
        { phoneModel: 'Samsung SM-A546B', platform: 'ANDROID', signedIn, loginEnds },
        { phoneModel: 'iPhone', platform: 'IOS', signedIn, loginEnds },
      ])

      const madeAt = new Date('2026-12-27T12:00:00Z')
      const jsonText = copyJson(copy, madeAt).toString('utf8')
      expect(jsonText).toContain('"signedInPhones"')
      expect(jsonText).toContain('Samsung SM-A546B')

      const enText = execFileSync('pdftotext', ['-enc', 'UTF-8', '-', '-'], {
        input: await dataCopyPdf(copy, 'en', 'Volos Co-op', madeAt),
        encoding: 'utf8',
      }).replace(/\s+/g, ' ')
      expect(enText).toContain('Signed in phones')
      expect(enText).toContain('Model: Samsung SM-A546B')
      expect(enText).toContain('Android or iPhone: Android')
      expect(enText).toContain('Android or iPhone: iPhone')
      expect(enText).toContain('Signed in:')
      expect(enText).toContain('Login ends:')

      const elText = execFileSync('pdftotext', ['-enc', 'UTF-8', '-', '-'], {
        input: await dataCopyPdf(copy, 'el', 'Συνεταιρισμός Βόλου', madeAt),
        encoding: 'utf8',
      }).replace(/\s+/g, ' ')
      expect(elText).toContain('Συνδεδεμένα κινητά')
      expect(elText).toContain('Μοντέλο: Samsung SM-A546B')
      expect(elText).toContain('Android ή iPhone: Android')
      expect(elText).toContain('Android ή iPhone: iPhone')
      expect(elText).toContain('Σύνδεση:')
      expect(elText).toContain('Λήξη σύνδεσης:')
    })

    test('AC-18: both error codes have exact English and Greek sentences and the rider privacy notice drafts have their line in both', () => {
      expect(codeForSentence(SIGNED_OUT_MESSAGE)).toBe('SIGNED_OUT')
      expect(codeForSentence(SIGN_OUT_DURING_SOS_MESSAGE)).toBe('SIGN_OUT_DURING_SOS')

      expect(en.server.error.SIGNED_OUT).toBe('You were signed out. Log in again.')
      expect(el.server.error.SIGNED_OUT).toBe('Αποσυνδεθήκατε. Συνδεθείτε ξανά.')
      expect(en.server.error.SIGN_OUT_DURING_SOS).toBe('You have an open SOS. Try again when it ends.')
      expect(el.server.error.SIGN_OUT_DURING_SOS).toBe('Έχετε ανοιχτό SOS. Δοκιμάστε ξανά όταν λήξει.')

      const riderDraft = FIRST_NOTICE_DRAFTS[EnumPrivacyNoticeAudience.RIDER]
      expect(riderDraft.contentEn).toContain(
        '**Your signed in phones:** the model and when each signed in, until it signs out or its login expires.'
      )
      expect(riderDraft.contentEl).toContain(
        '**Τα συνδεδεμένα κινητά σας:** το μοντέλο και πότε συνδέθηκε το καθένα, μέχρι να αποσυνδεθεί ή να λήξει η σύνδεσή του.'
      )
    })

    test('no log line holds a phone’s model across login, reset, sign-out-others, or logout', async () => {
      const plantedModel = 'PlantedSecretPhoneModel999'
      const logged: string[] = []
      const capture = (...args: unknown[]) => void logged.push(args.map((a) => String(a)).join(' '))

      const loginsRepo = {
        open: jest.fn().mockResolvedValue('login-1'),
        signOutOthers: jest.fn().mockResolvedValue({ outcome: 'DONE', signedOut: 1 }),
        close: jest.fn().mockResolvedValue(undefined),
      }
      const ws = { disconnectOtherLogins: jest.fn().mockRejectedValue(new Error('socket fail')) }

      const loginService = new CourierLoginService(loginsRepo as any, ws as any)
      jest.spyOn((loginService as any).logger as Logger, 'log').mockImplementation(capture)
      jest.spyOn((loginService as any).logger as Logger, 'error').mockImplementation(capture)

      const rider = { id: 'courier-1', userId: 'user-1' } as CourierEntity
      await loginService.signOutOthers(rider, 'login-1')
      await loginService.logOut(rider, 'login-1')

      const riderUser = makeUser('user-1', [EnumUserRole.COURIER])
      const authService = new AuthDomainService(
        { findByEmail: jest.fn().mockResolvedValue(riderUser), findUserWithEmail: jest.fn() } as any,
        {
          getByUserId: jest.fn().mockResolvedValue({ id: 'courier-1' }),
          isUserDeactivated: jest.fn().mockResolvedValue(false),
        } as any,
        {} as any,
        { compare: jest.fn().mockResolvedValue(true) } as any,
        {
          refreshTokenEnd: (now: Date) => new Date(now.getTime() + 1000),
          createEmailAuthSession: jest.fn().mockResolvedValue({ accessToken: 'a', refreshToken: 'r' }),
        } as any,
        {} as any,
        undefined,
        loginsRepo as any
      )
      jest.spyOn((authService as any).logger as Logger, 'log').mockImplementation(capture)
      jest.spyOn((authService as any).logger as Logger, 'error').mockImplementation(capture)

      await authService.loginRider(
        { email: 'user-1@coop.gr', password: 'pw' },
        { platform: 'ANDROID', phoneModel: plantedModel }
      )

      const resetService = new PasswordResetCourierRestApiService(
        { claimCode: jest.fn().mockResolvedValue({ user: riderUser, courier: rider }) } as any,
        { hash: jest.fn().mockResolvedValue('hash-new') } as any,
        authService,
        { cutOff: jest.fn().mockResolvedValue(undefined) } as any,
        { setPassword: jest.fn().mockResolvedValue(true), record: jest.fn().mockResolvedValue(undefined) } as any
      )
      jest.spyOn((resetService as any).logger as Logger, 'log').mockImplementation(capture)
      jest.spyOn((resetService as any).logger as Logger, 'error').mockImplementation(capture)

      await resetService.resetPassword('user-1@coop.gr', '123456', 'new-password-123', {
        platform: 'ANDROID',
        phoneModel: plantedModel,
      })

      expect(logged.length).toBeGreaterThan(0)
      expect(logged.join('\n')).not.toContain(plantedModel)
    })
  })
})

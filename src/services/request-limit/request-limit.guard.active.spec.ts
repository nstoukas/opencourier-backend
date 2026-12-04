import { Body, Controller, Get, HttpCode, Post } from '@nestjs/common'
import { APP_GUARD } from '@nestjs/core'
import { NestExpressApplication } from '@nestjs/platform-express'
import { Test, TestingModule } from '@nestjs/testing'
import { SkipThrottle, Throttle, ThrottlerModule, ThrottlerStorage, ThrottlerStorageService } from '@nestjs/throttler'
import { NextFunction, Request, Response } from 'express'
import request from 'supertest'
import { SEARCH_THROTTLE } from 'src/constants'
import { CountByAccount } from 'src/decorators/count-by-account.decorator'
import { REQUEST_LIMIT_THROTTLERS } from './request-limit'
import { RequestLimitGuard } from './request-limit.guard'

// A tiny controller exposing one route of each kind so tests exercise the real Nest guard + Express stack.
@Controller('test')
class RequestLimitTestController {
  @Get('ordinary')
  ordinary() {
    return { ok: true }
  }

  @Get('search')
  @Throttle(SEARCH_THROTTLE)
  search() {
    return { ok: true }
  }

  @Post('auth-login')
  @HttpCode(200)
  @CountByAccount()
  authLogin(@Body() _body: Record<string, unknown>) {
    return { ok: true }
  }

  @Post('auth-reset')
  @HttpCode(200)
  @CountByAccount()
  authReset(@Body() _body: Record<string, unknown>) {
    return { ok: true }
  }

  @Post('skipped')
  @HttpCode(200)
  @SkipThrottle()
  skipped(@Body() _body: Record<string, unknown>) {
    return { ok: true }
  }
}

// Builds a minimal Nest Express test app wired with the exact exported throttler list and global guard from app.module.ts.
async function createTestApp(trustProxy: string | number = 'loopback'): Promise<{
  app: NestExpressApplication
  storage: ThrottlerStorageService
}> {
  const moduleRef: TestingModule = await Test.createTestingModule({
    imports: [ThrottlerModule.forRoot(REQUEST_LIMIT_THROTTLERS)],
    controllers: [RequestLimitTestController],
    providers: [
      {
        provide: APP_GUARD,
        useClass: RequestLimitGuard,
      },
    ],
  }).compile()

  const app = moduleRef.createNestApplication<NestExpressApplication>()
  app.set('trust proxy', trustProxy)

  // Mimics AuthMiddleware by attaching req.currentUser from a test header before Nest guards run.
  app.use((req: Request, _res: Response, next: NextFunction) => {
    const userId = req.headers['x-test-user-id']
    if (typeof userId === 'string' && userId !== '') {
      ;(req as unknown as { currentUser: { id: string } }).currentUser = { id: userId }
    }
    const passportUserId = req.headers['x-test-passport-user-id']
    if (typeof passportUserId === 'string' && passportUserId !== '') {
      ;(req as unknown as { user: { id: string } }).user = { id: passportUserId }
    }
    next()
  })

  await app.init()
  const storage = moduleRef.get<ThrottlerStorageService>(ThrottlerStorage)
  return { app, storage }
}

describe('RequestLimitGuard HTTP integration (Spec 0065 AC-1, AC-2, AC-3, AC-4, AC-7)', () => {
  let app: NestExpressApplication
  let storage: ThrottlerStorageService

  afterEach(async () => {
    // Closing the app triggers ThrottlerStorageService.onApplicationShutdown, clearing its 60 s timers.
    if (app) {
      await app.close()
    }
  })

  describe('AC-1: signed in requests are counted per req.currentUser.id, never by address', () => {
    test('user A hits 429 on the 31st request while user B from the same address gets 200', async () => {
      ;({ app, storage } = await createTestApp('loopback'))

      for (let i = 1; i <= 30; i++) {
        const res = await request(app.getHttpServer())
          .get('/test/ordinary')
          .set('x-test-user-id', 'restaurant-A')
        expect(res.status).toBe(200)
      }

      const thirtyFirstA = await request(app.getHttpServer())
        .get('/test/ordinary')
        .set('x-test-user-id', 'restaurant-A')
      expect(thirtyFirstA.status).toBe(429)

      // Different user over the exact same loopback connection has a separate bucket.
      const firstB = await request(app.getHttpServer())
        .get('/test/ordinary')
        .set('x-test-user-id', 'restaurant-B')
      expect(firstB.status).toBe(200)
    })

    test('ignores req.user when req.currentUser is absent and counts by address instead', async () => {
      ;({ app, storage } = await createTestApp('loopback'))

      for (let i = 1; i <= 30; i++) {
        const res = await request(app.getHttpServer())
          .get('/test/ordinary')
          .set('x-test-passport-user-id', `passport-user-${i}`)
        expect(res.status).toBe(200)
      }

      // All 30 requests fell into the same address bucket because req.currentUser was never set.
      const thirtyFirst = await request(app.getHttpServer())
        .get('/test/ordinary')
        .set('x-test-passport-user-id', 'passport-user-31')
      expect(thirtyFirst.status).toBe(429)
    })

    test('saved customer search (@Throttle(SEARCH_THROTTLE)) allows 120 requests per user, refuses 121st, and lets another user pass', async () => {
      ;({ app, storage } = await createTestApp('loopback'))

      for (let i = 1; i <= 120; i++) {
        const res = await request(app.getHttpServer())
          .get('/test/search')
          .set('x-test-user-id', 'restaurant-A')
        expect(res.status).toBe(200)
      }

      const oneHundredTwentyFirstA = await request(app.getHttpServer())
        .get('/test/search')
        .set('x-test-user-id', 'restaurant-A')
      expect(oneHundredTwentyFirstA.status).toBe(429)

      // Restaurant B shares the same loopback address (as behind request-web) and still gets its own 120/min bucket.
      const firstB = await request(app.getHttpServer())
        .get('/test/search')
        .set('x-test-user-id', 'restaurant-B')
      expect(firstB.status).toBe(200)
    })
  })

  describe('AC-2: unauthenticated requests are counted by caller address', () => {
    test('30 requests with no user pass and the 31st from the same address is 429', async () => {
      ;({ app, storage } = await createTestApp('loopback'))

      for (let i = 1; i <= 30; i++) {
        const res = await request(app.getHttpServer()).get('/test/ordinary')
        expect(res.status).toBe(200)
      }

      const thirtyFirst = await request(app.getHttpServer()).get('/test/ordinary')
      expect(thirtyFirst.status).toBe(429)
    })
  })

  describe('AC-3: @CountByAccount() routes and @SkipThrottle()', () => {
    test('4th request for one email from one address is 429, while the same email from another address passes', async () => {
      ;({ app, storage } = await createTestApp('loopback'))

      for (let i = 1; i <= 3; i++) {
        const res = await request(app.getHttpServer())
          .post('/test/auth-login')
          .set('X-Forwarded-For', '203.0.113.10')
          .send({ email: 'taverna@volos.gr' })
        expect(res.status).toBe(200)
      }

      const fourthSameAddress = await request(app.getHttpServer())
        .post('/test/auth-login')
        .set('X-Forwarded-For', '203.0.113.10')
        .send({ email: 'taverna@volos.gr' })
      expect(fourthSameAddress.status).toBe(429)

      // Someone on another address must not be locked out by the first caller.
      const firstOtherAddress = await request(app.getHttpServer())
        .post('/test/auth-login')
        .set('X-Forwarded-For', '203.0.113.11')
        .send({ email: 'taverna@volos.gr' })
      expect(firstOtherAddress.status).toBe(200)
    })

    test('31 different emails from one address: first 30 pass and the 31st is 429', async () => {
      ;({ app, storage } = await createTestApp('loopback'))

      for (let i = 1; i <= 30; i++) {
        const res = await request(app.getHttpServer())
          .post('/test/auth-login')
          .set('X-Forwarded-For', '203.0.113.20')
          .send({ email: `user${i}@volos.gr` })
        expect(res.status).toBe(200)
      }

      const thirtyFirst = await request(app.getHttpServer())
        .post('/test/auth-login')
        .set('X-Forwarded-For', '203.0.113.20')
        .send({ email: 'user31@volos.gr' })
      expect(thirtyFirst.status).toBe(429)
    })

    test('a request with a valid user attached is still counted by address and account, not by user', async () => {
      ;({ app, storage } = await createTestApp('loopback'))

      // Three requests for one email with three different signed-in users from one address exhaust the account limit.
      for (let i = 1; i <= 3; i++) {
        const res = await request(app.getHttpServer())
          .post('/test/auth-login')
          .set('X-Forwarded-For', '203.0.113.30')
          .set('x-test-user-id', `signed-in-user-${i}`)
          .send({ email: 'shared@volos.gr' })
        expect(res.status).toBe(200)
      }

      const fourthSameEmailDifferentUser = await request(app.getHttpServer())
        .post('/test/auth-login')
        .set('X-Forwarded-For', '203.0.113.30')
        .set('x-test-user-id', 'signed-in-user-4')
        .send({ email: 'shared@volos.gr' })
      expect(fourthSameEmailDifferentUser.status).toBe(429)

      // Separate address: 30 requests with 30 different signed-in users and distinct emails still exhaust the 30/min address limit.
      for (let i = 1; i <= 30; i++) {
        const res = await request(app.getHttpServer())
          .post('/test/auth-login')
          .set('X-Forwarded-For', '203.0.113.31')
          .set('x-test-user-id', `distinct-user-${i}`)
          .send({ email: `distinct${i}@volos.gr` })
        expect(res.status).toBe(200)
      }

      const thirtyFirstWithFreshUser = await request(app.getHttpServer())
        .post('/test/auth-login')
        .set('X-Forwarded-For', '203.0.113.31')
        .set('x-test-user-id', 'distinct-user-31')
        .send({ email: 'distinct31@volos.gr' })
      expect(thirtyFirstWithFreshUser.status).toBe(429)
    })

    test('missing or non-text email is counted by address only (passes past 3, 429 on 31st)', async () => {
      ;({ app, storage } = await createTestApp('loopback'))

      const bodies: Array<Record<string, unknown>> = [
        {},
        { email: '' },
        { email: '   ' },
        { email: 12345 },
        { email: { nested: 'a@b.gr' } },
      ]

      for (let i = 0; i < 30; i++) {
        const res = await request(app.getHttpServer())
          .post('/test/auth-login')
          .set('X-Forwarded-For', '203.0.113.40')
          .send(bodies[i % bodies.length])
        expect(res.status).toBe(200)
      }

      const thirtyFirst = await request(app.getHttpServer())
        .post('/test/auth-login')
        .set('X-Forwarded-For', '203.0.113.40')
        .send({})
      expect(thirtyFirst.status).toBe(429)
    })

    test('email is trimmed and lower-cased so case and whitespace variants share one 3-request count', async () => {
      ;({ app, storage } = await createTestApp('loopback'))

      const variants = ['Alice@Volos.gr', '  alice@volos.gr  ', 'ALICE@VOLOS.GR']
      for (const email of variants) {
        const res = await request(app.getHttpServer())
          .post('/test/auth-login')
          .set('X-Forwarded-For', '203.0.113.50')
          .send({ email })
        expect(res.status).toBe(200)
      }

      const fourth = await request(app.getHttpServer())
        .post('/test/auth-login')
        .set('X-Forwarded-For', '203.0.113.50')
        .send({ email: 'alice@volos.gr' })
      expect(fourth.status).toBe(429)
    })

    test('each auth route keeps its own counts (login and reset are counted apart)', async () => {
      ;({ app, storage } = await createTestApp('loopback'))

      for (let i = 1; i <= 3; i++) {
        const res = await request(app.getHttpServer())
          .post('/test/auth-login')
          .set('X-Forwarded-For', '203.0.113.60')
          .send({ email: 'rider@volos.gr' })
        expect(res.status).toBe(200)
      }

      const fourthLogin = await request(app.getHttpServer())
        .post('/test/auth-login')
        .set('X-Forwarded-For', '203.0.113.60')
        .send({ email: 'rider@volos.gr' })
      expect(fourthLogin.status).toBe(429)

      const firstReset = await request(app.getHttpServer())
        .post('/test/auth-reset')
        .set('X-Forwarded-For', '203.0.113.60')
        .send({ email: 'rider@volos.gr' })
      expect(firstReset.status).toBe(200)
    })

    test('address count is checked first and a refused request does not use up the account count', async () => {
      ;({ app, storage } = await createTestApp('loopback'))

      for (let i = 1; i <= 30; i++) {
        const res = await request(app.getHttpServer())
          .post('/test/auth-login')
          .set('X-Forwarded-For', '203.0.113.70')
          .send({ email: `first${i}@volos.gr` })
        expect(res.status).toBe(200)
      }

      // 1 address key + 30 distinct email account keys are now stored.
      const keysBefore = Object.keys(storage.storage).length
      expect(keysBefore).toBe(31)

      const incrementSpy = jest.spyOn(storage, 'increment')

      const thirtyFirst = await request(app.getHttpServer())
        .post('/test/auth-login')
        .set('X-Forwarded-For', '203.0.113.70')
        .send({ email: 'never-counted@volos.gr' })

      expect(thirtyFirst.status).toBe(429)
      // Only the default (address) throttler ran; the account throttler was never incremented for the new email.
      expect(incrementSpy).toHaveBeenCalledTimes(1)
      expect(Object.keys(storage.storage).length).toBe(keysBefore)
      expect(thirtyFirst.headers['retry-after']).toBeDefined()
      expect(thirtyFirst.headers['retry-after-account']).toBeUndefined()
    })

    test('@SkipThrottle() route is never limited by either default or account count', async () => {
      ;({ app, storage } = await createTestApp('loopback'))

      for (let i = 1; i <= 35; i++) {
        const res = await request(app.getHttpServer())
          .post('/test/skipped')
          .set('X-Forwarded-For', '203.0.113.80')
          .send({ email: 'same@volos.gr' })
        expect(res.status).toBe(200)
      }
    })
  })

  describe('AC-4: Express trust proxy controls whether X-Forwarded-For is believed', () => {
    test('when loopback is not trusted, forged X-Forwarded-For headers are ignored and counted by real address', async () => {
      // supertest connects over loopback; trusting only 10.0.0.0/8 leaves loopback untrusted.
      ;({ app, storage } = await createTestApp('10.0.0.0/8'))

      for (let i = 1; i <= 30; i++) {
        const res = await request(app.getHttpServer())
          .get('/test/ordinary')
          .set('X-Forwarded-For', `1.2.3.${i}`)
        expect(res.status).toBe(200)
      }

      const thirtyFirstForged = await request(app.getHttpServer())
        .get('/test/ordinary')
        .set('X-Forwarded-For', '1.2.3.99')
      expect(thirtyFirstForged.status).toBe(429)
    })

    test('when loopback is trusted, two different X-Forwarded-For addresses have separate counts', async () => {
      ;({ app, storage } = await createTestApp('loopback'))

      for (let i = 1; i <= 30; i++) {
        const res = await request(app.getHttpServer())
          .get('/test/ordinary')
          .set('X-Forwarded-For', '198.51.100.1')
        expect(res.status).toBe(200)
      }

      const thirtyFirstFirstIp = await request(app.getHttpServer())
        .get('/test/ordinary')
        .set('X-Forwarded-For', '198.51.100.1')
      expect(thirtyFirstFirstIp.status).toBe(429)

      const firstSecondIp = await request(app.getHttpServer())
        .get('/test/ordinary')
        .set('X-Forwarded-For', '198.51.100.2')
      expect(firstSecondIp.status).toBe(200)
    })
  })
})

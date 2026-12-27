import { INestApplication, Module, ValidationPipe } from '@nestjs/common'
import { HttpAdapterHost } from '@nestjs/core'
import { Test } from '@nestjs/testing'
import { EnumDevicePlatform, EnumUserRole } from '@prisma/types'
import request from 'supertest'
import { AuthDomainService } from 'src/domains/auth/auth.domain.service'
import { UserEntity } from 'src/domains/user/entities/user.entity'
import { HttpExceptionFilter } from 'src/filters/HttpExceptions.filter'
import { AuthCourierRestApiController } from 'src/rest-api/auth/courier/auth.courier.rest-api.controller'
import { UserInfoCourierDto } from 'src/rest-api/auth/courier/dtos/user-info.courier.dto'
import { PasswordResetCourierRestApiService } from 'src/rest-api/auth/courier/password-reset.courier.rest-api.service'
import { CourierAccountService } from 'src/services/courier-account/courier-account.service'
import { CourierLoginService } from 'src/services/courier-login/courier-login.service'
import { SignedInPhone, storedPhoneModel, storedPlatform } from './signed-in-phone'

// Spec 0117 (Part 2e, AC-3): sign in and reset-password NEVER fail because of the phone's model or platform.
// Tested both directly on the tidying helpers and over real HTTP through the exact global ValidationPipe from main.ts.

describe('Spec 0117 Part 2e: Sign in never fails because of the phone (AC-3)', () => {
  describe('storedPhoneModel and storedPlatform unit rules', () => {
    test.each([
      ['a number', 12345],
      ['an object', { brand: 'Samsung' }],
      ['an array', ['Pixel 8']],
      ['null', null],
      ['undefined', undefined],
      ['boolean', true],
      ['blank text', '   \t\r\n  '],
      ['only control characters', '\x00\x07\x1f\x7f'],
    ])('storedPhoneModel(%s) -> null', (_label, value) => {
      expect(storedPhoneModel(value)).toBeNull()
    })

    test('drops control characters and lone surrogates, and trims surrounding spaces', () => {
      expect(storedPhoneModel('  \x00Samsung\tSM-A546B\r\n\x1f  ')).toBe('SamsungSM-A546B')
      // Lone high surrogate (broken emoji half) is stripped so Postgres UTF-8 never rejects it.
      expect(storedPhoneModel('Pixel \uD800 8')).toBe('Pixel  8')
    })

    test('keeps 80 characters and cuts 81 to 80, including multi-byte emoji without halving surrogate pairs', () => {
      const exact80 = 'A'.repeat(80)
      const over81 = 'A'.repeat(80) + 'Z'
      expect(storedPhoneModel(exact80)).toBe(exact80)
      expect(storedPhoneModel(over81)).toBe(exact80)

      // Each emoji is 2 UTF-16 code units but 1 Unicode code point (what Postgres VARCHAR(80) counts).
      const emoji80 = '🛵'.repeat(80)
      const emoji81 = '🛵'.repeat(81)
      expect(storedPhoneModel(emoji80)).toBe(emoji80)
      expect(Array.from(storedPhoneModel(emoji80)!)).toHaveLength(80)
      expect(storedPhoneModel(emoji81)).toBe(emoji80)
      expect(Array.from(storedPhoneModel(emoji81)!)).toHaveLength(80)
    })

    test('storedPlatform accepts ANDROID and IOS and turns everything else into null', () => {
      expect(storedPlatform('ANDROID')).toBe(EnumDevicePlatform.ANDROID)
      expect(storedPlatform('IOS')).toBe(EnumDevicePlatform.IOS)
      for (const bad of ['WINDOWS', 'android', 'ios', '', null, undefined, 123, {}, ['ANDROID']]) {
        expect(storedPlatform(bad)).toBeNull()
      }
    })
  })

  describe('real ValidationPipe on POST /api/courier/v1/auth/login and POST /api/courier/v1/auth/reset-password', () => {
    let app: INestApplication
    let receivedPhones: Array<{ platform: EnumDevicePlatform | null; phoneModel: string | null }>

    const fakeUser = new UserEntity({
      id: 'user-1',
      email: 'rider@coop.gr',
      password: 'hash',
      role: [EnumUserRole.COURIER],
      username: null,
      apiKeyHash: null,
      apiKeyCreatedAt: null,
      apiKeyRemovedByResetAt: null,
      credentialsChangedAt: null,
      closedAt: null,
      language: 'el',
      createdAt: new Date(),
      updatedAt: new Date(),
    })
    const fakeSession = {
      accessToken: 'acc',
      refreshToken: 'ref',
      tokenType: 'Bearer',
      expiresIn: 3600,
      refreshExpiresIn: 7200,
    }

    beforeAll(async () => {
      receivedPhones = []
      const authDomainService = {
        loginRider: jest.fn(async (_input: unknown, phone: SignedInPhone) => {
          receivedPhones.push({
            platform: storedPlatform(phone.platform),
            phoneModel: storedPhoneModel(phone.phoneModel),
          })
          return { user: fakeUser, session: fakeSession }
        }),
      }
      const passwordResetService = {
        forgotPassword: jest.fn(),
        resetPassword: jest.fn(async (_e: string, _c: string, _p: string, phone: SignedInPhone) => {
          receivedPhones.push({
            platform: storedPlatform(phone.platform),
            phoneModel: storedPhoneModel(phone.phoneModel),
          })
          return new UserInfoCourierDto({ user: fakeUser, session: fakeSession })
        }),
      }

      @Module({
        controllers: [AuthCourierRestApiController],
        providers: [
          { provide: AuthDomainService, useValue: authDomainService },
          { provide: PasswordResetCourierRestApiService, useValue: passwordResetService },
          // The controller asks for these, and no route tested here uses them.
          { provide: CourierAccountService, useValue: {} },
          { provide: CourierLoginService, useValue: {} },
        ],
      })
      class TestAuthValidationModule {}

      const moduleRef = await Test.createTestingModule({ imports: [TestAuthValidationModule] }).compile()
      app = moduleRef.createNestApplication()
      // Exact ValidationPipe settings from src/main.ts (including enableImplicitConversion).
      app.useGlobalPipes(
        new ValidationPipe({
          transform: true,
          transformOptions: { enableImplicitConversion: true },
        })
      )
      const { httpAdapter } = app.get(HttpAdapterHost)
      app.useGlobalFilters(new HttpExceptionFilter(httpAdapter))
      await app.init()
    })

    afterAll(async () => {
      await app.close()
    })

    beforeEach(() => {
      receivedPhones.length = 0
    })

    const badPhonePayloads: Array<[string, Record<string, unknown>]> = [
      ['number phoneModel & number platform', { phoneModel: 12345, platform: 99 }],
      ['object phoneModel & object platform', { phoneModel: { a: 1 }, platform: { os: 'ANDROID' } }],
      ['array phoneModel & array platform', { phoneModel: ['Pixel'], platform: ['ANDROID'] }],
      ['null phoneModel & null platform', { phoneModel: null, platform: null }],
      ['blank text phoneModel & unknown platform', { phoneModel: '   \t ', platform: 'WINDOWS' }],
      ['missing both fields', {}],
    ]

    test.each(badPhonePayloads)(
      'POST /auth/login accepts %s without 400 and stores nulls',
      async (_label, phoneFields) => {
        const res = await request(app.getHttpServer())
          .post('/api/courier/v1/auth/login')
          .send({ email: 'rider@coop.gr', password: 'secret-password', ...phoneFields })

        expect(res.status).toBe(201)
        expect(receivedPhones).toEqual([{ platform: null, phoneModel: null }])
      }
    )

    test.each(badPhonePayloads)(
      'POST /auth/reset-password accepts %s without 400 and stores nulls',
      async (_label, phoneFields) => {
        const res = await request(app.getHttpServer())
          .post('/api/courier/v1/auth/reset-password')
          .send({ email: 'rider@coop.gr', code: '123456', password: 'new-strong-password', ...phoneFields })

        expect(res.status).toBe(200)
        expect(receivedPhones).toEqual([{ platform: null, phoneModel: null }])
      }
    )

    test('POST /auth/login and /auth/reset-password keep valid platform, strip control chars, and cut 81-char & 81-emoji models to 80', async () => {
      const res1 = await request(app.getHttpServer())
        .post('/api/courier/v1/auth/login')
        .send({
          email: 'rider@coop.gr',
          password: 'secret-password',
          platform: 'ANDROID',
          phoneModel: ` \x01${'B'.repeat(80)}EXTRA `,
        })
      expect(res1.status).toBe(201)
      expect(receivedPhones[0]).toEqual({ platform: EnumDevicePlatform.ANDROID, phoneModel: 'B'.repeat(80) })

      const res2 = await request(app.getHttpServer())
        .post('/api/courier/v1/auth/reset-password')
        .send({
          email: 'rider@coop.gr',
          code: '123456',
          password: 'new-strong-password',
          platform: 'IOS',
          phoneModel: '😀'.repeat(81),
        })
      expect(res2.status).toBe(200)
      expect(receivedPhones[1]).toEqual({ platform: EnumDevicePlatform.IOS, phoneModel: '😀'.repeat(80) })
    })
  })
})

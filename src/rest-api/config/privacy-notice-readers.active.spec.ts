import 'reflect-metadata'
import { INestApplication } from '@nestjs/common'
import { APP_GUARD } from '@nestjs/core'
import { Test } from '@nestjs/testing'
import { EnumPrivacyNoticeAudience, EnumUserRole } from '@prisma/types'
import { NextFunction, Request, Response } from 'express'
import request from 'supertest'
import { IS_PUBLIC_KEY } from 'src/decorators/public.decorator'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { PrivacyNoticeService, PublishedNotice } from 'src/domains/privacy/privacy-notice.service'
import { UserEntity } from 'src/domains/user/entities/user.entity'
import { RolesGuard } from 'src/guards/roles.guard'
import { ConfigCourierRestApiController } from './courier/config.courier.rest-api.controller'
import { ConfigPartnerRestApiController } from './partner/config.partner.rest-api.controller'

// Spec 0078 (AC-22, AC-24, AC-25, Security model): the notice routes riders and restaurants read, over HTTP behind the
// real RolesGuard. "Riders and restaurants read only their own notice."
describe('the rider and restaurant notice routes (spec 0078)', () => {
  let app: INestApplication
  let link: string
  const forReader = jest.fn()
  const notice = (audience: EnumPrivacyNoticeAudience, language: 'el' | 'en'): PublishedNotice => ({
    audience,
    language,
    content: `text ${audience} ${language}`,
    isDraft: false,
    approvedAt: new Date('2026-12-10T09:00:00.000Z'),
    showVersion: 'v-first',
  })

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [ConfigCourierRestApiController, ConfigPartnerRestApiController],
      providers: [
        { provide: PrivacyNoticeService, useValue: { forReader } },
        { provide: ConfigDomainService, useValue: { instanceConfig: { getDetails: async () => ({ link }) } } },
        { provide: APP_GUARD, useClass: RolesGuard },
      ],
    }).compile()
    app = moduleRef.createNestApplication()
    app.use((req: Request & { currentUser?: UserEntity }, _res: Response, next: NextFunction) => {
      const role = req.header('x-test-role') as EnumUserRole | undefined
      if (role) {
        req.currentUser = new UserEntity({
          id: 'user-1',
          role: [role],
          language: req.header('x-test-language'),
        } as never)
      }
      next()
    })
    await app.init()
  })

  beforeEach(() => {
    link = 'http://localhost:3000'
    forReader.mockReset()
    forReader.mockImplementation(async (audience, language) => notice(audience, language))
  })

  afterAll(async () => {
    await app.close()
  })

  const get = (path: string, role?: EnumUserRole, language?: string) => {
    let sent = request(app.getHttpServer()).get(path)
    if (role) sent = sent.set('x-test-role', role)
    if (language) sent = sent.set('x-test-language', language)
    return sent
  }
  const COURIER = '/api/courier/v1/config/privacy-notice'
  const PARTNER = '/api/partner/v1/config/privacy-notice'

  describe('who may read what', () => {
    test('the courier route is for riders only, and it is not public', () => {
      expect(
        Reflect.getMetadata(IS_PUBLIC_KEY, ConfigCourierRestApiController.prototype.getPrivacyNotice)
      ).toBeUndefined()
      expect(
        Reflect.getMetadata(IS_PUBLIC_KEY, ConfigPartnerRestApiController.prototype.getPrivacyNotice)
      ).toBeUndefined()
    })

    test.each([EnumUserRole.PARTNER, EnumUserRole.ADMIN])(
      'a %s on the courier route is 403 and nothing is read',
      async (role) => {
        expect((await get(COURIER, role)).status).toBe(403)
        expect(forReader).not.toHaveBeenCalled()
      }
    )

    test.each([EnumUserRole.COURIER, EnumUserRole.ADMIN])(
      'a %s on the partner route is 403 and nothing is read',
      async (role) => {
        expect((await get(PARTNER, role)).status).toBe(403)
        expect(forReader).not.toHaveBeenCalled()
      }
    )

    test('nobody signed in on either route is refused', async () => {
      expect((await get(COURIER)).status).toBe(403)
      expect((await get(PARTNER)).status).toBe(403)
      expect(forReader).not.toHaveBeenCalled()
    })
  })

  describe('the rider route', () => {
    test('gives the riders notice in the rider language, with showVersion', async () => {
      const res = await get(COURIER, EnumUserRole.COURIER, 'en')
      expect(res.status).toBe(200)
      expect(forReader).toHaveBeenCalledWith('RIDER', 'en')
      expect(res.body).toMatchObject({
        language: 'en',
        content: 'text RIDER en',
        isDraft: false,
        showVersion: 'v-first',
      })
      expect(res.body).not.toHaveProperty('customerNoticeUrl')
    })

    test('a rider whose language is Greek gets Greek', async () => {
      const res = await get(COURIER, EnumUserRole.COURIER, 'el')
      expect(forReader).toHaveBeenCalledWith('RIDER', 'el')
      expect(res.body.content).toBe('text RIDER el')
    })

    test('a draft is passed on as a draft, with no showVersion, so the app never shows it on its own', async () => {
      forReader.mockResolvedValue({ ...notice('RIDER', 'en'), isDraft: true, approvedAt: null, showVersion: null })
      const res = await get(COURIER, EnumUserRole.COURIER, 'en')
      expect(res.body).toMatchObject({ isDraft: true, approvedAt: null, showVersion: null })
    })
  })

  describe('the restaurant route', () => {
    test('gives the restaurants notice in the restaurant language', async () => {
      const res = await get(PARTNER, EnumUserRole.PARTNER, 'el')
      expect(res.status).toBe(200)
      expect(forReader).toHaveBeenCalledWith('RESTAURANT', 'el')
      expect(res.body).toMatchObject({ language: 'el', content: 'text RESTAURANT el', showVersion: 'v-first' })
    })

    test('a restaurant whose language is English gets English', async () => {
      await get(PARTNER, EnumUserRole.PARTNER, 'en')
      expect(forReader).toHaveBeenCalledWith('RESTAURANT', 'en')
    })

    test('adds the customers link: the instance link plus /privacy/customers', async () => {
      const res = await get(PARTNER, EnumUserRole.PARTNER, 'en')
      expect(res.body.customerNoticeUrl).toBe('http://localhost:3000/privacy/customers')
    })

    test.each([
      ['http://localhost:3000/', 'http://localhost:3000/privacy/customers'],
      ['http://localhost:3000///', 'http://localhost:3000/privacy/customers'],
      ['  https://coop.gr/ ', 'https://coop.gr/privacy/customers'],
      ['https://coop.gr/base', 'https://coop.gr/base/privacy/customers'],
    ])('the link %j gives exactly one slash: %s', async (instanceLink, expected) => {
      link = instanceLink
      const res = await get(PARTNER, EnumUserRole.PARTNER, 'en')
      expect(res.body.customerNoticeUrl).toBe(expected)
      expect(res.body.customerNoticeUrl).not.toMatch(/[^:]\/\//)
    })

    test('with no instance link set, there is no link rather than a broken one', async () => {
      link = ''
      const res = await get(PARTNER, EnumUserRole.PARTNER, 'en')
      expect(res.body.customerNoticeUrl).toBeNull()
    })
  })
})

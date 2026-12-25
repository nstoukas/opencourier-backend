import 'reflect-metadata'
import { INestApplication, Logger, ValidationPipe } from '@nestjs/common'
import { HttpAdapterHost } from '@nestjs/core'
import { Test } from '@nestjs/testing'
import { NextFunction, Request, Response } from 'express'
import request from 'supertest'
import { PartnerEntity } from 'src/domains/partner/entities/partner.entity'
import { IPartnerUpdate, NewWebhookSecret, PartnerWebhookTarget } from 'src/domains/partner/interfaces/IPartnerRepository'
import { RESTAURANT_ERASED_SENTENCE } from 'src/domains/partner/partner-availability'
import { WEBHOOK_SENTENCES } from 'src/domains/partner/webhook-address'
import { PartnerAvailabilityDomainService } from 'src/domains/partner/partner-availability.domain.service'
import { PartnerWaitRecordDomainService } from 'src/domains/partner/partner-wait-record.domain.service'
import { PartnerDomainService } from 'src/domains/partner/partner.domain.service'
import { HttpExceptionFilter } from 'src/filters/HttpExceptions.filter'
import { makeKey, messageRow, secretService } from 'src/services/partner-webhooks/partner-webhook-fixtures.spec'
import { WebhookSecretService } from 'src/services/partner-webhooks/webhook-secret'
import { PartnerAdminRestApiController } from './partner.admin.rest-api.controller'
import { PartnerAdminRestApiService } from './partner.admin.rest-api.service'
import { PartnerWebhookAdminService } from './partner-webhook.admin.service'

// Spec 0079 over HTTP: the restaurant edit and the three webhook routes, through the same ValidationPipe as main.ts,
// the real services and the real HttpExceptionFilter, so each refusal is seen with the status and code the admin's
// page reads. Only the repositories are faked.
describe('admin webhook routes over HTTP (spec 0079)', () => {
  let app: INestApplication
  let secrets: WebhookSecretService
  let stored: PartnerEntity
  let target: PartnerWebhookTarget
  let updates: IPartnerUpdate[]
  let logged: string[]
  let partnerRepository: {
    findWebhookTarget: jest.Mock
    update: jest.Mock
    saveNewWebhookSecret: jest.Mock
    findByIdOrThrow: jest.Mock
  }
  let messages: { findById: jest.Mock; resend: jest.Mock; summaryForPartner: jest.Mock }
  const wake = jest.fn()
  const url = '/api/admin/v1/partner/partner-1'

  const entity = (data: Partial<PartnerEntity> = {}) =>
    new PartnerEntity({
      id: 'partner-1',
      name: 'Nosh',
      logo: null,
      phoneNumber: null,
      webhookUrl: null,
      usualPrepMinutes: 15,
      busyExtraMinutes: null,
      pausedUntil: null,
      disabledAt: null,
      disabledReason: null,
      userId: 'user-1',
      pickupLocationId: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      ...data,
    } as never)

  beforeAll(async () => {
    const partnerDomainService = {
      getByIdOrThrow: jest.fn(async () => stored),
      update: jest.fn(async (_id: string, data: IPartnerUpdate) => {
        updates.push(data)
        stored = entity({ ...stored, ...data } as never)
        return stored
      }),
    }
    partnerRepository = {
      findWebhookTarget: jest.fn(() => Promise.resolve(target)),
      update: jest.fn((_id: string, data: IPartnerUpdate) => {
        updates.push(data)
        return Promise.resolve()
      }),
      saveNewWebhookSecret: jest.fn((_id: string, data: NewWebhookSecret) => {
        updates.push(data)
        return Promise.resolve(true)
      }),
      findByIdOrThrow: jest.fn(() => Promise.resolve(stored)),
    }
    messages = { findById: jest.fn(), resend: jest.fn(), summaryForPartner: jest.fn() }
    // The secret service is read through this getter, so each test can give the server a key or not.
    const webhookAdmin = new PartnerWebhookAdminService(
      partnerRepository as never,
      messages as never,
      new Proxy({} as WebhookSecretService, {
        get: (_t, name: keyof WebhookSecretService) => (secrets[name] as (...a: unknown[]) => unknown).bind(secrets),
      }),
      { wake } as never
    )
    const restApiService = new PartnerAdminRestApiService(
      partnerDomainService as never,
      {} as never,
      {} as never,
      {} as never,
      webhookAdmin
    )

    const moduleRef = await Test.createTestingModule({
      controllers: [PartnerAdminRestApiController],
      providers: [
        { provide: PartnerDomainService, useValue: partnerDomainService },
        { provide: PartnerAdminRestApiService, useValue: restApiService },
        { provide: PartnerAvailabilityDomainService, useValue: {} },
        { provide: PartnerWaitRecordDomainService, useValue: {} },
        { provide: PartnerWebhookAdminService, useValue: webhookAdmin },
      ],
    }).compile()
    app = moduleRef.createNestApplication()
    // @CurrentUser() reads req.currentUser, which AuthMiddleware attaches in production.
    app.use((req: Request & { currentUser?: unknown }, _res: Response, next: NextFunction) => {
      req.currentUser = { id: 'admin-7' }
      next()
    })
    app.useGlobalPipes(new ValidationPipe({ transform: true, transformOptions: { enableImplicitConversion: true } }))
    app.useGlobalFilters(new HttpExceptionFilter(app.get(HttpAdapterHost).httpAdapter))
    await app.init()
  })

  afterAll(async () => {
    await app?.close()
  })

  const nodeEnv = process.env.NODE_ENV
  const keyBefore = process.env.WEBHOOK_SECRET_KEY
  beforeEach(() => {
    const key = makeKey()
    secrets = secretService(key)
    process.env.WEBHOOK_SECRET_KEY = key
    stored = entity()
    target = {
      personalErasedAt: null,
      webhookUrl: 'https://own.example/hook',
      webhookSecretEncrypted: null,
      webhookSecretCreatedAt: null,
      webhookPreviousSecretEncrypted: null,
      webhookPreviousSecretUntil: null,
    }
    updates = []
    logged = []
    partnerRepository.findWebhookTarget.mockReset().mockImplementation(() => Promise.resolve(target))
    partnerRepository.update.mockReset().mockImplementation((_id: string, data: IPartnerUpdate) => {
      updates.push(data)
      return Promise.resolve()
    })
    partnerRepository.saveNewWebhookSecret.mockReset().mockImplementation((_id: string, data: NewWebhookSecret) => {
      updates.push(data)
      return Promise.resolve(true)
    })
    for (const level of ['log', 'warn', 'error'] as const) {
      jest.spyOn(Logger.prototype, level).mockImplementation(((line: unknown) => void logged.push(String(line))) as never)
    }
    wake.mockReset()
    jest.spyOn(console, 'warn').mockImplementation(() => undefined)
  })

  afterEach(() => {
    process.env.NODE_ENV = nodeEnv
    if (keyBefore === undefined) delete process.env.WEBHOOK_SECRET_KEY
    else process.env.WEBHOOK_SECRET_KEY = keyBefore
    jest.restoreAllMocks()
  })

  describe('PATCH partner/:id with a webhook address (AC-8, AC-10)', () => {
    test('a good address with spaces: saved trimmed, SIGNED, the new secret in this answer only, never its stored form', async () => {
      const res = await request(app.getHttpServer()).patch(url).send({ webhookUrl: '  https://own.example/hook  ' })

      expect(res.status).toBe(200)
      expect(res.body.webhookUrl).toBe('https://own.example/hook')
      expect(res.body.newWebhookSecret).toMatch(/^whsec_[A-Za-z0-9_-]{43}$/)
      expect(res.body.webhookSigning).toBe('SIGNED')
      expect(secrets.decrypt(updates[0]!.webhookSecretEncrypted!)).toBe(res.body.newWebhookSecret)
      expect(JSON.stringify(res.body)).not.toContain(updates[0]!.webhookSecretEncrypted!)

      // A later edit of the same restaurant answers no secret.
      const again = await request(app.getHttpServer()).patch(url).send({ name: 'Nosh Grill' })
      expect(again.status).toBe(200)
      expect(again.body).not.toHaveProperty('newWebhookSecret')
      expect(again.body.webhookSigning).toBe('SIGNED')
    })

    test.each([
      ['not a web address', 'own.example/hook', 'WEBHOOK_ADDRESS_INVALID'],
      ['a user and password', 'https://user:pw@own.example/hook', 'WEBHOOK_ADDRESS_INVALID'],
      ['too long', `https://own.example/${'a'.repeat(240)}`, 'WEBHOOK_ADDRESS_INVALID'],
      ['another scheme', 'ftp://own.example/hook', 'WEBHOOK_ADDRESS_INVALID'],
    ])('%s: 422 with its code, nothing saved (%#)', async (_how, webhookUrl, code) => {
      const res = await request(app.getHttpServer()).patch(url).send({ webhookUrl })
      expect([res.status, res.body.code]).toEqual([422, code])
      expect(updates).toEqual([])
    })

    test('in production a plain http address is 422 WEBHOOK_ADDRESS_NOT_HTTPS; elsewhere it is saved', async () => {
      process.env.NODE_ENV = 'production'
      const refused = await request(app.getHttpServer()).patch(url).send({ webhookUrl: 'http://own.example/hook' })
      expect([refused.status, refused.body.code]).toEqual([422, 'WEBHOOK_ADDRESS_NOT_HTTPS'])

      process.env.NODE_ENV = 'test'
      const saved = await request(app.getHttpServer()).patch(url).send({ webhookUrl: 'http://own.example/hook' })
      expect(saved.status).toBe(200)
      expect(saved.body.webhookUrl).toBe('http://own.example/hook')
    })

    test("'' saves no address and clears the secrets", async () => {
      stored = entity({ webhookUrl: 'https://own.example/hook', webhookSecretCreatedAt: new Date() })
      const res = await request(app.getHttpServer()).patch(url).send({ webhookUrl: '' })
      expect(res.status).toBe(200)
      expect(res.body.webhookUrl).toBeNull()
      expect(res.body.webhookSigning).toBeNull()
      expect(updates[0]).toMatchObject({
        webhookUrl: null,
        webhookSecretEncrypted: null,
        webhookSecretCreatedAt: null,
        webhookPreviousSecretEncrypted: null,
        webhookPreviousSecretUntil: null,
      })
    })

    test('AC-9: with no usable key the address is kept with no secret, and the answer says signing is unavailable', async () => {
      secrets = secretService(undefined)
      delete process.env.WEBHOOK_SECRET_KEY
      const res = await request(app.getHttpServer()).patch(url).send({ webhookUrl: 'https://own.example/hook' })
      expect(res.status).toBe(200)
      expect(res.body.webhookUrl).toBe('https://own.example/hook')
      expect(res.body).not.toHaveProperty('newWebhookSecret')
      expect(res.body.webhookSigning).toBe('UNAVAILABLE')
      expect(updates[0]).toEqual({ webhookUrl: 'https://own.example/hook' })
    })
  })

  // Row 412: in production an address inside the server's own network is refused when it is saved. DNS is stubbed.
  describe('PATCH partner/:id with an address inside the network (row 412)', () => {
    // The real `dns` module object, whose lookup can be replaced for one test.
    const dns = require('dns') as typeof import('dns')
    const resolvesTo = (...addresses: string[]) =>
      jest.spyOn(dns.promises, 'lookup').mockImplementation((async () => {
        if (addresses.length === 0) throw Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' })
        return addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }))
      }) as never)
    const save = (webhookUrl: string) => request(app.getHttpServer()).patch(url).send({ webhookUrl, name: 'Nosh Grill' })
    // The whole edit is refused: not the address, not the name beside it, no secret made, no line logged as saved.
    const expectRefused = async (webhookUrl: string) => {
      const res = await save(webhookUrl)
      expect([res.status, res.body.code, res.body.message]).toEqual([
        422,
        'WEBHOOK_ADDRESS_NOT_PUBLIC',
        WEBHOOK_SENTENCES.addressNotPublic,
      ])
      expect(res.body).not.toHaveProperty('newWebhookSecret')
      expect(updates).toEqual([])
      expect(logged.join('\n')).not.toContain(new URL(webhookUrl).hostname)
    }

    test.each([
      'https://127.0.0.1/hook',
      'https://[::1]/hook',
      'https://2130706433/hook',
      'https://0x7f.1/hook',
      'https://10.1.2.3/hook',
      'https://169.254.169.254/latest',
      'https://localhost/hook',
    ])('production, %s: 422 WEBHOOK_ADDRESS_NOT_PUBLIC, nothing written', async (webhookUrl) => {
      process.env.NODE_ENV = 'production'
      await expectRefused(webhookUrl)
    })

    test('production, a name with a public and an inner address: refused', async () => {
      process.env.NODE_ENV = 'production'
      resolvesTo('93.184.216.34', '192.168.0.5')
      await expectRefused('https://hooks.example.test/hook')
    })

    test.each([
      ['a name with only public addresses', 'https://hooks.example.test/hook', ['93.184.216.34', '2606:4700:4700::1111']],
      ['a name that does not resolve yet', 'https://not-up-yet.example.test/hook', []],
      ['a public IP', 'https://93.184.216.34/hook', []],
    ])('production, %s: saved', async (_how, webhookUrl, addresses) => {
      process.env.NODE_ENV = 'production'
      resolvesTo(...addresses)
      const res = await save(webhookUrl)
      expect(res.status).toBe(200)
      expect(res.body.webhookUrl).toBe(webhookUrl)
      expect(updates).not.toEqual([])
    })

    test('production: removing the address asks nothing and works', async () => {
      process.env.NODE_ENV = 'production'
      stored = entity({ webhookUrl: 'https://127.0.0.1/hook' })
      const res = await save('')
      expect(res.status).toBe(200)
      expect(res.body.webhookUrl).toBeNull()
    })

    test.each(['https://localhost/hook', 'http://127.0.0.1:4000/hook'])('outside production %s is saved', async (webhookUrl) => {
      process.env.NODE_ENV = 'development'
      const res = await save(webhookUrl)
      expect(res.status).toBe(200)
      expect(res.body.webhookUrl).toBe(webhookUrl)
    })
  })

  describe('POST partner/:id/webhook-secret (AC-8, AC-9)', () => {
    test('201 with the secret, once', async () => {
      const res = await request(app.getHttpServer()).post(`${url}/webhook-secret`)
      expect(res.status).toBe(201)
      expect(res.body).toEqual({
        secret: expect.stringMatching(/^whsec_/),
        createdAt: expect.any(String),
        previousValidUntil: null,
      })
      expect(updates).toHaveLength(1)
      const encrypted = updates[0]?.webhookSecretEncrypted ?? ''
      expect(secrets.decrypt(encrypted)).toBe(res.body.secret)
      expect(JSON.stringify(res.body)).not.toContain(encrypted)
    })

    test.each([
      ['missing', undefined],
      ['16 bytes', Buffer.alloc(16).toString('base64')],
    ])('AC-9: a key that is %s: 503 WEBHOOK_SIGNING_UNAVAILABLE', async (_how, key) => {
      secrets = secretService(key)
      const res = await request(app.getHttpServer()).post(`${url}/webhook-secret`)
      expect([res.status, res.body.code]).toEqual([503, 'WEBHOOK_SIGNING_UNAVAILABLE'])
      expect(updates).toEqual([])
    })

    test('no address: 422 WEBHOOK_ADDRESS_MISSING', async () => {
      target = { ...target, webhookUrl: null }
      const res = await request(app.getHttpServer()).post(`${url}/webhook-secret`)
      expect([res.status, res.body.code]).toEqual([422, 'WEBHOOK_ADDRESS_MISSING'])
    })

    // Spec 0079 AC-8, spec 0078 AC-19: a restaurant whose name was erased gets 409 RESTAURANT_ERASED even when its
    // webhook address was cleared by the erase or when the signing key is missing.
    test.each([
      ['with an address still set', 'https://own.example/hook', true],
      ['with no address (cleared by the erase)', null, true],
      ['with no address and no signing key', null, false],
      ['with an address and no signing key', 'https://own.example/hook', false],
    ])(
      'AC-8, spec 0078 AC-19: an erased restaurant (%s): 409 RESTAURANT_ERASED, writes nothing and logs nothing',
      async (_case, webhookUrl, hasKey) => {
        if (!hasKey) secrets = secretService(undefined)
        // Clear any startup warning emitted by constructing secretService(undefined) before the request under test.
        logged.length = 0
        target = {
          ...target,
          personalErasedAt: new Date('2026-12-01T10:00:00Z'),
          webhookUrl,
        }

        const res = await request(app.getHttpServer()).post(`${url}/webhook-secret`)

        expect(res.status).toBe(409)
        expect(res.body).toMatchObject({
          code: 'RESTAURANT_ERASED',
          message: RESTAURANT_ERASED_SENTENCE,
        })
        expect(updates).toEqual([])
        expect(logged).toEqual([])
      }
    )

    test('AC-8, spec 0078 AC-19: a disabled restaurant whose name was not erased still gets a secret', async () => {
      stored = entity({
        disabledAt: new Date('2026-12-01T10:00:00Z'),
        disabledReason: 'Winter break',
        personalErasedAt: null,
        webhookUrl: 'https://own.example/hook',
      })
      target = { ...target, personalErasedAt: null, webhookUrl: 'https://own.example/hook' }

      const res = await request(app.getHttpServer()).post(`${url}/webhook-secret`)

      expect(res.status).toBe(201)
      expect(res.body).toEqual({
        secret: expect.stringMatching(/^whsec_/),
        createdAt: expect.any(String),
        previousValidUntil: null,
      })
      expect(updates).toHaveLength(1)
      expect(secrets.decrypt(updates[0]?.webhookSecretEncrypted ?? '')).toBe(res.body.secret)
    })

    // Spec 0079 AC-8 (22 Dec review finding 2): if the conditional write takes 0 rows, HTTP returns the current reason
    // (409 or 422), never a secret, and logs nothing.
    test('AC-8: erased between the initial read and the write: 409 RESTAURANT_ERASED, no secret, nothing logged', async () => {
      partnerRepository.findWebhookTarget
        .mockResolvedValueOnce(target)
        .mockResolvedValueOnce({ ...target, personalErasedAt: new Date('2026-12-22T01:00:00Z'), webhookUrl: null })
      partnerRepository.saveNewWebhookSecret.mockResolvedValueOnce(false)

      const res = await request(app.getHttpServer()).post(`${url}/webhook-secret`)

      expect(res.status).toBe(409)
      expect(res.body).toMatchObject({
        code: 'RESTAURANT_ERASED',
        message: RESTAURANT_ERASED_SENTENCE,
      })
      expect(res.body).not.toHaveProperty('secret')
      expect(JSON.stringify(res.body)).not.toContain('whsec_')
      expect(updates).toEqual([])
      expect(logged).toEqual([])
    })

    test('AC-8: address removed between the initial read and the write: 422 WEBHOOK_ADDRESS_MISSING, no secret, nothing logged', async () => {
      partnerRepository.findWebhookTarget
        .mockResolvedValueOnce(target)
        .mockResolvedValueOnce({ ...target, personalErasedAt: null, webhookUrl: null })
      partnerRepository.saveNewWebhookSecret.mockResolvedValueOnce(false)

      const res = await request(app.getHttpServer()).post(`${url}/webhook-secret`)

      expect(res.status).toBe(422)
      expect(res.body).toMatchObject({
        code: 'WEBHOOK_ADDRESS_MISSING',
        message: WEBHOOK_SENTENCES.addressMissing,
      })
      expect(res.body).not.toHaveProperty('secret')
      expect(JSON.stringify(res.body)).not.toContain('whsec_')
      expect(updates).toEqual([])
      expect(logged).toEqual([])
    })
  })

  describe('POST partner/:id/webhook-messages/:messageId/resend (AC-13)', () => {
    test('200 with the row waiting again; the sender woken; who pressed it passed on', async () => {
      const now = new Date()
      messages.findById
        .mockResolvedValueOnce(messageRow({ id: 'msg-9', partnerId: 'partner-1', status: 'GIVEN_UP', tries: 5 }))
        .mockResolvedValueOnce(
          messageRow({ id: 'msg-9', partnerId: 'partner-1', status: 'WAITING', tries: 0, resentAt: now, resentByUserId: 'admin-7' })
        )
      messages.resend.mockResolvedValue(true)

      const res = await request(app.getHttpServer()).post(`${url}/webhook-messages/msg-9/resend`)

      expect(res.status).toBe(200)
      expect(res.body).toMatchObject({ id: 'msg-9', status: 'WAITING', tries: 0, resentAt: now.toISOString() })
      expect(res.body).not.toHaveProperty('resentByUserId')
      expect(messages.resend).toHaveBeenCalledWith('msg-9', 'partner-1', 'admin-7', expect.any(Date))
      expect(wake).toHaveBeenCalledTimes(1)
    })

    test("another restaurant's message: 404 WEBHOOK_MESSAGE_NOT_FOUND", async () => {
      messages.findById.mockResolvedValue(messageRow({ id: 'msg-9', partnerId: 'partner-2', status: 'GIVEN_UP' }))
      const res = await request(app.getHttpServer()).post(`${url}/webhook-messages/msg-9/resend`)
      expect([res.status, res.body.code]).toEqual([404, 'WEBHOOK_MESSAGE_NOT_FOUND'])
    })

    test('a delivered message: 409 WEBHOOK_MESSAGE_NOT_GIVEN_UP', async () => {
      messages.findById.mockResolvedValue(messageRow({ id: 'msg-9', partnerId: 'partner-1', status: 'DELIVERED' }))
      messages.resend.mockResolvedValue(false)
      const res = await request(app.getHttpServer()).post(`${url}/webhook-messages/msg-9/resend`)
      expect([res.status, res.body.code]).toEqual([409, 'WEBHOOK_MESSAGE_NOT_GIVEN_UP'])
      expect(wake).not.toHaveBeenCalled()
    })

    // Spec 0079 AC-13 & API table (22 Dec review finding 3): resend reads the row before waking the sender.
    test.each([
      ['DELIVERED', { status: 'DELIVERED' as const, tries: 1 }],
      ['GIVEN_UP', { status: 'GIVEN_UP' as const, tries: 0, lastAnswer: 'no address' }],
    ])('200 with WAITING even when wake() instantly moves the row to %s', async (afterStatus, afterWake) => {
      const now = new Date()
      let row = messageRow({ id: 'msg-9', partnerId: 'partner-1', status: 'GIVEN_UP', tries: 5 })
      messages.findById.mockImplementation(() => Promise.resolve({ ...row }))
      messages.resend.mockImplementation(() => {
        row = { ...row, status: 'WAITING', tries: 0, nextTryAt: now, givenUpAt: null, resentAt: now, resentByUserId: 'admin-7' }
        return Promise.resolve(true)
      })
      wake.mockImplementation(() => {
        row = { ...row, ...afterWake }
      })

      const res = await request(app.getHttpServer()).post(`${url}/webhook-messages/msg-9/resend`)

      expect(res.status).toBe(200)
      expect(res.body).toMatchObject({ id: 'msg-9', status: 'WAITING', tries: 0 })
      expect(wake).toHaveBeenCalledTimes(1)
      expect(row.status).toBe(afterStatus)
    })
  })
})

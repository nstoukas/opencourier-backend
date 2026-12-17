import 'reflect-metadata'
import { INestApplication, ValidationPipe } from '@nestjs/common'
import { APP_GUARD, HttpAdapterHost } from '@nestjs/core'
import { Test } from '@nestjs/testing'
import { EnumUserRole } from '@prisma/types'
import { NextFunction, Request, Response } from 'express'
import request from 'supertest'
import { DeliveryDomainService } from 'src/domains/delivery/delivery.domain.service'
import { DeliveryEventDomainService } from 'src/domains/delivery-event/delivery-event.domain.service'
import { DeliveryIssueDomainService } from 'src/domains/delivery-issue/delivery-issue.domain.service'
import { PartnerAvailabilityDomainService } from 'src/domains/partner/partner-availability.domain.service'
import { PartnerWaitRecordDomainService } from 'src/domains/partner/partner-wait-record.domain.service'
import { PartnerDomainService } from 'src/domains/partner/partner.domain.service'
import { ProductReportDomainService } from 'src/domains/product-report/product-report.domain.service'
import { UserEntity } from 'src/domains/user/entities/user.entity'
import { HttpExceptionFilter } from 'src/filters/HttpExceptions.filter'
import { RolesGuard } from 'src/guards/roles.guard'
import { DeliveryAdminRestApiController } from 'src/rest-api/delivery/admin/delivery.admin.rest-api.controller'
import { messageRow } from 'src/services/partner-webhooks/partner-webhook-fixtures.spec'
import { PartnerAdminRestApiController } from './partner.admin.rest-api.controller'
import { PartnerAdminRestApiService } from './partner.admin.rest-api.service'
import { PartnerWebhookAdminService } from './partner-webhook.admin.service'

// Spec 0079, row 291 review (the reviewer's nit): the four new admin routes are for admins only. Each is called over
// HTTP through the app's global RolesGuard (app.module.ts) with a rider's login and a restaurant's login, and refused
// 403 before the service is reached. An admin's call is the control: the same route answers 2xx, so the 403 comes
// from the role and nothing else.
describe('the four new admin webhook routes refuse a rider and a restaurant (spec 0079, row 291 review)', () => {
  let app: INestApplication
  let webhookAdmin: { makeSecret: jest.Mock; messagesOf: jest.Mock; resend: jest.Mock; messagesOfDelivery: jest.Mock }
  let deliveries: { getById: jest.Mock }

  const user = (id: string, role: EnumUserRole) =>
    new UserEntity({
      id,
      email: `${id}@coop.gr`,
      password: 'hashed',
      role: [role],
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
  const LOGINS = {
    admin: user('admin-7', EnumUserRole.ADMIN),
    courier: user('courier-1', EnumUserRole.COURIER),
    partner: user('partner-user-1', EnumUserRole.PARTNER),
  }

  beforeAll(async () => {
    webhookAdmin = { makeSecret: jest.fn(), messagesOf: jest.fn(), resend: jest.fn(), messagesOfDelivery: jest.fn() }
    deliveries = { getById: jest.fn() }
    const moduleRef = await Test.createTestingModule({
      controllers: [PartnerAdminRestApiController, DeliveryAdminRestApiController],
      providers: [
        { provide: PartnerDomainService, useValue: {} },
        { provide: PartnerAdminRestApiService, useValue: {} },
        { provide: PartnerAvailabilityDomainService, useValue: {} },
        { provide: PartnerWaitRecordDomainService, useValue: {} },
        { provide: PartnerWebhookAdminService, useValue: webhookAdmin },
        { provide: DeliveryDomainService, useValue: deliveries },
        { provide: DeliveryEventDomainService, useValue: {} },
        { provide: DeliveryIssueDomainService, useValue: {} },
        { provide: ProductReportDomainService, useValue: {} },
        // The app's global RolesGuard (app.module.ts), so @Roles(ADMIN) really runs.
        { provide: APP_GUARD, useClass: RolesGuard },
      ],
    }).compile()
    app = moduleRef.createNestApplication()
    // AuthMiddleware sets req.currentUser from the token in production; here a header picks the signed in user.
    app.use((req: Request & { currentUser?: UserEntity }, _res: Response, next: NextFunction) => {
      req.currentUser = LOGINS[(req.header('x-test-user') ?? 'admin') as keyof typeof LOGINS]
      next()
    })
    app.useGlobalPipes(new ValidationPipe({ transform: true, transformOptions: { enableImplicitConversion: true } }))
    app.useGlobalFilters(new HttpExceptionFilter(app.get(HttpAdapterHost).httpAdapter))
    await app.init()
  })

  afterAll(async () => {
    await app?.close()
  })

  beforeEach(() => {
    webhookAdmin.makeSecret.mockReset().mockResolvedValue({ secret: 'whsec_x', createdAt: new Date(), previousValidUntil: null })
    webhookAdmin.messagesOf.mockReset().mockResolvedValue({ lastDeliveredAt: null, waitingCount: 0, givenUpCount: 0, givenUp: [] })
    webhookAdmin.resend.mockReset().mockResolvedValue(messageRow({ id: 'msg-9', partnerId: 'partner-1' }))
    webhookAdmin.messagesOfDelivery.mockReset().mockResolvedValue([])
    deliveries.getById.mockReset().mockResolvedValue({ id: 'del-1' })
    jest.spyOn(console, 'warn').mockImplementation(() => undefined)
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  const ROUTES: [string, 'post' | 'get', string, () => jest.Mock, number][] = [
    ['POST partner/:id/webhook-secret', 'post', '/api/admin/v1/partner/partner-1/webhook-secret', () => webhookAdmin.makeSecret, 201],
    ['GET partner/:id/webhook-messages', 'get', '/api/admin/v1/partner/partner-1/webhook-messages', () => webhookAdmin.messagesOf, 200],
    [
      'POST partner/:id/webhook-messages/:messageId/resend',
      'post',
      '/api/admin/v1/partner/partner-1/webhook-messages/msg-9/resend',
      () => webhookAdmin.resend,
      200,
    ],
    ['GET deliveries/:deliveryId/webhook-messages', 'get', '/api/admin/v1/deliveries/del-1/webhook-messages', () => webhookAdmin.messagesOfDelivery, 200],
  ]

  describe.each(ROUTES)('%s', (_name, method, path, serviceCall, adminStatus) => {
    test.each(['courier', 'partner'] as const)('a %s login: 403, and the service is never reached', async (as) => {
      const res = await request(app.getHttpServer())[method](path).set('x-test-user', as)

      expect(res.status).toBe(403)
      expect(serviceCall()).not.toHaveBeenCalled()
      expect(deliveries.getById).not.toHaveBeenCalled()
    })

    test('an admin login (the control): answered, the service reached', async () => {
      const res = await request(app.getHttpServer())[method](path).set('x-test-user', 'admin')

      expect(res.status).toBe(adminStatus)
      expect(serviceCall()).toHaveBeenCalledTimes(1)
    })
  })
})

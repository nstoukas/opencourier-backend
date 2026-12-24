import 'reflect-metadata'
import { INestApplication, ValidationPipe } from '@nestjs/common'
import { APP_GUARD, HttpAdapterHost } from '@nestjs/core'
import { Test } from '@nestjs/testing'
import { EnumPartnerAvailabilityAction, EnumUserRole } from '@prisma/types'
import { NextFunction, Request, Response } from 'express'
import request from 'supertest'
import { ADMIN_API_V1_PREFIX } from 'src/constants'
import { PasswordService } from 'src/domains/auth/password.service'
import { LocationDomainService } from 'src/domains/location/location.domain.service'
import { PartnerEntity } from 'src/domains/partner/entities/partner.entity'
import { PartnerAvailabilityDomainService } from 'src/domains/partner/partner-availability.domain.service'
import { PartnerDomainService } from 'src/domains/partner/partner.domain.service'
import { PartnerWaitRecordDomainService } from 'src/domains/partner/partner-wait-record.domain.service'
import { UserEntity } from 'src/domains/user/entities/user.entity'
import { UserDomainService } from 'src/domains/user/user.domain.service'
import * as errors from 'src/errors'
import { HttpExceptionFilter } from 'src/filters/HttpExceptions.filter'
import { RolesGuard } from 'src/guards/roles.guard'
import { PartnerAdminRestApiController } from './partner.admin.rest-api.controller'
import { PartnerAdminRestApiService } from './partner.admin.rest-api.service'
import { PartnerWebhookAdminService } from './partner-webhook.admin.service'

// Spec 0108 (AC-5, AC-6): restaurants as a dispatcher reaches them, over HTTP with the real guards, ValidationPipe,
// filter, controller and service. The restaurant comes from a row that holds every private value.
describe('a dispatcher and the restaurants (spec 0108)', () => {
  let app: INestApplication
  let partners: { getByIdOrThrow: jest.Mock; getMany: jest.Mock }
  let availability: { enable: jest.Mock; disable: jest.Mock; getChanges: jest.Mock }
  let findUserWithEmailIgnoringCase: jest.Mock

  const DISPATCHER = EnumUserRole.DISPATCHER
  const ADMIN = EnumUserRole.ADMIN
  const AT = new Date('2026-07-01T10:00:00.000Z')

  const DISPATCH_KEYS = [
    'availability',
    'createdAt',
    'id',
    'loginErased',
    'logo',
    'name',
    'personalErasedAt',
    'phoneNumber',
    'pickupAddress',
    'updatedAt',
    'usualPrepMinutes',
  ]
  const ADMIN_KEYS = [
    'apiKeyCreatedAt',
    'apiKeyRemovedByResetAt',
    'availability',
    'createdAt',
    'email',
    'id',
    'logo',
    'name',
    'personalErasedAt',
    'phoneNumber',
    'pickupAddress',
    'updatedAt',
    'userId',
    'usualPrepMinutes',
    'webhookPreviousSecretUntil',
    'webhookSecretCreatedAt',
    'webhookSigning',
    'webhookUrl',
  ]
  const CHANGE_KEYS = [
    'action',
    'actorEmail',
    'actorName',
    'actorRole',
    'createdAt',
    'extraMinutes',
    'id',
    'pausedUntil',
    'reason',
  ]

  // `login`: an email, null for a login that was erased, undefined for a restaurant with no login at all.
  const restaurant = (login: string | null | undefined = 'taverna@volos.gr') =>
    new PartnerEntity({
      id: 'partner-1',
      name: 'Taverna Volos',
      logo: null,
      phoneNumber: '+302421012345',
      webhookUrl: 'https://hooks.example/taverna',
      webhookSecretCreatedAt: AT,
      webhookPreviousSecretUntil: new Date('2027-01-01T00:00:00Z'),
      usualPrepMinutes: 15,
      busyExtraMinutes: null,
      pausedUntil: null,
      disabledAt: null,
      disabledReason: null,
      personalErasedAt: null,
      userId: login === undefined ? null : 'user-partner-1',
      pickupLocationId: null,
      createdAt: AT,
      updatedAt: AT,
      user: login === undefined ? null : { email: login, apiKeyCreatedAt: AT, apiKeyRemovedByResetAt: AT },
      pickupLocation: null,
    } as never)

  const base = `/${ADMIN_API_V1_PREFIX}/partner`
  const get = (path: string, role: EnumUserRole) => request(app.getHttpServer()).get(`${base}${path}`).set('x-test-role', role)
  const post = (path: string, role: EnumUserRole) =>
    request(app.getHttpServer()).post(`${base}${path}`).set('x-test-role', role)

  // All four restaurant answers: the list, one, disable and enable.
  const fourAnswers = async (role: EnumUserRole): Promise<Array<Record<string, unknown>>> => {
    const list = await get('', role)
    const one = await get('/partner-1', role)
    const disabled = await post('/partner-1/disable', role).send({ reason: 'Closed for winter' })
    const enabled = await post('/partner-1/enable', role)
    expect([list.status, one.status, disabled.status, enabled.status]).toEqual([200, 200, 200, 200])
    return [list.body.data[0], one.body, disabled.body, enabled.body]
  }

  beforeAll(async () => {
    partners = { getByIdOrThrow: jest.fn(), getMany: jest.fn() }
    availability = { enable: jest.fn(), disable: jest.fn(), getChanges: jest.fn() }
    findUserWithEmailIgnoringCase = jest.fn()
    const service = new PartnerAdminRestApiService(
      partners as unknown as PartnerDomainService,
      {} as LocationDomainService,
      { findUserWithEmailIgnoringCase } as unknown as UserDomainService,
      {} as PasswordService,
      {} as PartnerWebhookAdminService
    )
    const moduleRef = await Test.createTestingModule({
      controllers: [PartnerAdminRestApiController],
      providers: [
        { provide: PartnerDomainService, useValue: partners },
        { provide: PartnerAdminRestApiService, useValue: service },
        { provide: PartnerWebhookAdminService, useValue: {} },
        { provide: PartnerAvailabilityDomainService, useValue: availability },
        { provide: PartnerWaitRecordDomainService, useValue: {} },
        { provide: APP_GUARD, useClass: RolesGuard },
      ],
    }).compile()
    app = moduleRef.createNestApplication()
    app.use((req: Request & { currentUser?: UserEntity }, _res: Response, next: NextFunction) => {
      const role = req.header('x-test-role') as EnumUserRole | undefined
      if (role) req.currentUser = new UserEntity({ id: 'person-7', role: [role] } as never)
      next()
    })
    app.useGlobalPipes(new ValidationPipe({ transform: true, transformOptions: { enableImplicitConversion: true } }))
    app.useGlobalFilters(new HttpExceptionFilter(app.get(HttpAdapterHost).httpAdapter))
    await app.init()
  })

  beforeEach(() => {
    jest.clearAllMocks()
    partners.getByIdOrThrow.mockImplementation(async (id: string) => {
      if (id !== 'partner-1') throw new errors.NotFoundException('Partner not found')
      return restaurant()
    })
    partners.getMany.mockImplementation(async () => ({ data: [restaurant()] }))
    availability.enable.mockImplementation(async () => restaurant())
    availability.disable.mockImplementation(async () => restaurant())
  })

  afterAll(async () => {
    await app.close()
  })

  // AC-6: an allow list, compared key by key, in all four answers.
  test('a dispatcher gets no login email, API key field or webhook field', async () => {
    for (const body of await fourAnswers(DISPATCHER)) {
      expect(Object.keys(body).sort()).toEqual(DISPATCH_KEYS)
      expect(JSON.stringify(body)).not.toContain('taverna@volos.gr')
      expect(JSON.stringify(body)).not.toContain('hooks.example')
      expect(body.loginErased).toBe(false)
    }
  })

  // AC-3, AC-6: an admin's four answers are unchanged.
  test('an admin still gets the whole restaurant in all four answers', async () => {
    for (const body of await fourAnswers(ADMIN)) {
      expect(Object.keys(body).sort()).toEqual(ADMIN_KEYS)
      expect(body.email).toBe('taverna@volos.gr')
    }
  })

  // AC-5: true only when the login is there with no email.
  test.each([
    ['a login with an email', 'taverna@volos.gr', false],
    ['an erased login', null, true],
    ['no login at all', undefined, false],
  ])('loginErased for %s', async (_what, login, expected) => {
    // `mockResolvedValue` and not a default argument: an `undefined` login must stay undefined.
    const entity = restaurant()
    entity.userEmail = login
    partners.getByIdOrThrow.mockResolvedValue(entity)

    const res = await get('/partner-1', DISPATCHER)

    expect(res.body.loginErased).toBe(expected)
  })

  // AC-6: the search is told not to look in login emails for a dispatcher.
  test.each([
    [DISPATCHER, false],
    [ADMIN, true],
  ])('a %s search looks in login emails: %s', async (role, looks) => {
    await get('?search=taverna', role)

    expect(partners.getMany.mock.calls[0][2]).toBe('taverna')
    expect(partners.getMany.mock.calls[0][3]).toBe(looks)
  })

  // AC-6: the restaurant's own lines carry its login email, which a dispatcher doesn't get.
  const change = (id: string, actorRole: EnumUserRole, actorEmail: string) => ({
    id,
    action: EnumPartnerAvailabilityAction.PAUSED,
    actorRole,
    actorEmail,
    actorName: null,
    extraMinutes: null,
    pausedUntil: AT,
    reason: null,
    createdAt: AT,
  })

  test.each([
    [DISPATCHER, [null, 'admin@coop.gr']],
    [ADMIN, ['taverna@volos.gr', 'admin@coop.gr']],
  ])('the availability changes for a %s', async (role, emails) => {
    availability.getChanges.mockResolvedValue([
      change('ch-1', EnumUserRole.PARTNER, 'taverna@volos.gr'),
      change('ch-2', ADMIN, 'admin@coop.gr'),
    ])

    const res = await get('/partner-1/availability-changes', role)

    expect(res.status).toBe(200)
    expect(res.body.map((line: object) => Object.keys(line).sort())).toEqual([CHANGE_KEYS, CHANGE_KEYS])
    expect(res.body.map((line: { actorEmail: string | null }) => line.actorEmail)).toEqual(emails)
  })

  // AC-5: 403 before anything else, whatever state the restaurant is in and however the email is written.
  describe('a dispatcher who sends an email with Enable', () => {
    test.each([
      ['an unknown restaurant', 'nobody', 'taverna@volos.gr', 'new@volos.gr'],
      ['a badly written email', 'partner-1', 'taverna@volos.gr', 'not-an-email'],
      ['a restaurant with a login', 'partner-1', 'taverna@volos.gr', 'new@volos.gr'],
      ['a restaurant whose login was erased', 'partner-1', null, 'new@volos.gr'],
    ])('is refused with 403 for %s, and nothing changes', async (_what, id, login, email) => {
      partners.getByIdOrThrow.mockImplementation(async () => {
        if (id === 'nobody') throw new errors.NotFoundException('Partner not found')
        return restaurant(login)
      })

      const res = await post(`/${id}/enable`, DISPATCHER).send({ email })

      expect(res.status).toBe(403)
      expect(availability.enable).not.toHaveBeenCalled()
      expect(findUserWithEmailIgnoringCase).not.toHaveBeenCalled()
    })

    // AC-5: a blank email counts as none.
    test.each([[{}], [{ email: '' }], [{ email: '   ' }], [{ email: null }]])('%p enables as usual', async (body) => {
      const res = await post('/partner-1/enable', DISPATCHER).send(body)

      expect(res.status).toBe(200)
      expect(availability.enable).toHaveBeenCalledTimes(1)
      expect(availability.enable.mock.calls[0][2]).toBeNull()
    })
  })

  // AC-3, AC-5: an admin's email still gives an erased login a new one.
  test('an admin who sends an email still enables with it', async () => {
    partners.getByIdOrThrow.mockResolvedValue(restaurant(null))

    const res = await post('/partner-1/enable', ADMIN).send({ email: '  New@Volos.GR ' })

    expect(res.status).toBe(200)
    expect(availability.enable.mock.calls[0][2]).toBe('new@volos.gr')
  })
})

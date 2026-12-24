import 'reflect-metadata'
import { INestApplication, ValidationPipe } from '@nestjs/common'
import { APP_GUARD, HttpAdapterHost } from '@nestjs/core'
import { Test } from '@nestjs/testing'
import { EnumCourierStatus, EnumCourierStatusChangeCause, EnumUserRole, Prisma } from '@prisma/types'
import { NextFunction, Request, Response } from 'express'
import request from 'supertest'
import { ADMIN_API_V1_PREFIX } from 'src/constants'
import { CourierDomainService } from 'src/domains/courier/courier.domain.service'
import { UserEntity } from 'src/domains/user/entities/user.entity'
import { HttpExceptionFilter } from 'src/filters/HttpExceptions.filter'
import { RolesGuard } from 'src/guards/roles.guard'
import { CourierAccountService } from 'src/services/courier-account/courier-account.service'
import { DeliveryEventService } from 'src/services/delivery-event/delivery-event.service'
import { PrismaService } from 'src/services/prisma/prisma.service'
import { CourierAdminRestApiController } from './courier.admin.rest-api.controller'
import { CourierAdminRestApiService } from './courier.admin.rest-api.service'

// Spec 0108 (AC-4, AC-6): what a dispatcher can do to a rider and what they receive about one, over HTTP through the real
// RolesGuard, ValidationPipe, filter, controller and CourierAccountService. Only the database and the outside are stand ins.
describe('a dispatcher and the riders (spec 0108)', () => {
  let app: INestApplication
  // A rider row that also holds what a dispatcher must never receive.
  let rider: Record<string, unknown>
  let courierDomain: Record<
    'getByIdOrThrow' | 'changeStatus' | 'getManyCouriers' | 'crossScriptMatches' | 'openOffersFor' | 'hasJob',
    jest.Mock
  >
  let events: { handleCourierStatusChanged: jest.Mock }
  let transaction: jest.Mock
  let findUnique: jest.Mock

  const RIDER_KEYS = [
    'createdAt',
    'deactivatedAt',
    'deliverySetting',
    'firstName',
    'id',
    'lastName',
    'node_uri',
    'personalErasedAt',
    'phoneNumber',
    'status',
    'userId',
  ]

  const base = `/${ADMIN_API_V1_PREFIX}/courier`
  const as = (test: request.Test, role: EnumUserRole = EnumUserRole.DISPATCHER) => test.set('x-test-role', role)
  const putStatus = (body: object, role?: EnumUserRole) => as(request(app.getHttpServer()).put(`${base}/rider-1/status`), role).send(body)

  beforeAll(async () => {
    courierDomain = {
      getByIdOrThrow: jest.fn(),
      changeStatus: jest.fn(),
      getManyCouriers: jest.fn(),
      crossScriptMatches: jest.fn(),
      openOffersFor: jest.fn(),
      hasJob: jest.fn(),
    }
    events = { handleCourierStatusChanged: jest.fn() }
    transaction = jest.fn()
    findUnique = jest.fn()
    const prisma = { courier: { findUnique }, $transaction: transaction } as unknown as PrismaService
    // Only the arguments editByAdmin uses on this path; the others stay empty.
    const none = {} as never
    const accounts = new CourierAccountService(
      none,
      none,
      courierDomain as unknown as CourierDomainService,
      none,
      none,
      none,
      none,
      events as unknown as DeliveryEventService,
      none,
      none,
      none,
      none,
      none,
      prisma
    )
    const moduleRef = await Test.createTestingModule({
      controllers: [CourierAdminRestApiController],
      providers: [
        { provide: CourierDomainService, useValue: courierDomain },
        { provide: DeliveryEventService, useValue: events },
        { provide: CourierAdminRestApiService, useValue: {} },
        { provide: CourierAccountService, useValue: accounts },
        { provide: PrismaService, useValue: prisma },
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
    rider = {
      id: 'rider-1',
      node_uri: null,
      firstName: 'Kostas',
      lastName: 'Rider',
      phoneNumber: '+306900000000',
      status: EnumCourierStatus.OFFLINE,
      deliverySetting: 'AUTO_ACCEPT',
      userId: 'user-rider-1',
      createdAt: new Date('2026-07-01T10:00:00Z'),
      deactivatedAt: null,
      personalErasedAt: null,
      userEmail: 'kostas@volos.gr',
      user: { id: 'user-rider-1', email: 'kostas@volos.gr', role: [EnumUserRole.COURIER] },
      emergencyContactName: 'Maria',
      emergencyContactPhone: '+306911111111',
    }
    courierDomain.getByIdOrThrow.mockImplementation(async (id: string) => {
      if (id !== 'rider-1') throw new Prisma.NotFoundError('No Courier found', '5.3.1')
      return rider
    })
    courierDomain.getManyCouriers.mockImplementation(async () => ({ data: [rider], pagination: undefined }))
    courierDomain.crossScriptMatches.mockResolvedValue([])
    courierDomain.openOffersFor.mockResolvedValue([])
    courierDomain.hasJob.mockResolvedValue(false)
    findUnique.mockImplementation(async () => rider)
  })

  afterAll(async () => {
    await app.close()
  })

  // AC-4: both states, recorded with the person's id as an admin's change.
  test.each([EnumCourierStatus.ONLINE, EnumCourierStatus.OFFLINE])('a dispatcher sets a rider %s', async (status) => {
    const res = await putStatus({ status })

    expect(res.status).toBe(200)
    expect(courierDomain.changeStatus).toHaveBeenCalledWith('rider-1', status, EnumCourierStatusChangeCause.ADMIN, 'person-7')
    expect(events.handleCourierStatusChanged).toHaveBeenCalledWith('rider-1', status)
    expect(Object.keys(res.body).sort()).toEqual(RIDER_KEYS)
  })

  // AC-4: anything else in the body changes nothing.
  test('a name, phone and email sent with the status are ignored', async () => {
    const res = await putStatus({ status: 'ONLINE', firstName: 'Other', phoneNumber: '+300', email: 'x@y.gr' })

    expect(res.status).toBe(200)
    expect(res.body.firstName).toBe('Kostas')
    expect(courierDomain.changeStatus).toHaveBeenCalledTimes(1)
    // A changed detail is saved in a transaction; there was none.
    expect(transaction).not.toHaveBeenCalled()
  })

  // AC-4: only ONLINE and OFFLINE, and one of them is required.
  test.each([[{}], [{ status: 'LAST_CALL' }], [{ status: 'online' }], [{ status: null }]])('%p is a 400', async (body) => {
    const res = await putStatus(body)

    expect(res.status).toBe(400)
    expect(courierDomain.changeStatus).not.toHaveBeenCalled()
  })

  // AC-4: unknown rider.
  test('an unknown rider is a 404', async () => {
    const res = await as(request(app.getHttpServer()).put(`${base}/nobody/status`)).send({ status: 'ONLINE' })

    expect(res.status).toBe(404)
    expect(courierDomain.changeStatus).not.toHaveBeenCalled()
  })

  // AC-4: a deactivated or an erased rider is refused for both states, Offline too.
  describe.each(['deactivatedAt', 'personalErasedAt'])('a rider with %s set', (column) => {
    test.each(['ONLINE', 'OFFLINE'])('%s is a 409 and nothing changes', async (status) => {
      rider[column] = new Date('2026-11-01T00:00:00Z')

      const res = await putStatus({ status })

      expect(res.status).toBe(409)
      expect(courierDomain.changeStatus).not.toHaveBeenCalled()
      expect(events.handleCourierStatusChanged).not.toHaveBeenCalled()
    })
  })

  // AC-4: the rest of a rider stays with admins.
  test.each([
    ['patch', '/rider-1'],
    ['post', ''],
    ['post', '/rider-1/deactivate'],
    ['post', '/rider-1/reactivate'],
    ['post', '/rider-1/rotate-password'],
    ['get', '/rider-1/account'],
    ['get', '/rider-1/account-changes'],
  ] as const)('a dispatcher is refused %s courier%s', async (method, path) => {
    const res = await as(request(app.getHttpServer())[method](`${base}${path}`)).send({ firstName: 'A', lastName: 'B' })

    expect(res.status).toBe(403)
  })

  // AC-6: the list and one rider hold no login email and no emergency contact.
  test('the rider list and one rider, key by key, for a dispatcher', async () => {
    const list = await as(request(app.getHttpServer()).get(base))
    const one = await as(request(app.getHttpServer()).get(`${base}/rider-1`))

    expect(list.status).toBe(200)
    expect(Object.keys(list.body.data[0]).sort()).toEqual(RIDER_KEYS)
    expect(one.status).toBe(200)
    expect(Object.keys(one.body).sort()).toEqual([...RIDER_KEYS, 'hasJob', 'openOffers'].sort())
    for (const text of [list.text, one.text]) {
      expect(text).not.toContain('kostas@volos.gr')
      expect(text).not.toContain('Maria')
      expect(text).not.toContain('+306911111111')
    }
  })
})

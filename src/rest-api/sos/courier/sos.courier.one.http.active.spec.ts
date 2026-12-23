import { INestApplication, ValidationPipe } from '@nestjs/common'
import { APP_GUARD, HttpAdapterHost } from '@nestjs/core'
import { Test } from '@nestjs/testing'
import { EnumUserRole } from '@prisma/types'
import { NextFunction, Request, Response } from 'express'
import request from 'supertest'
import { UserEntity } from 'src/domains/user/entities/user.entity'
import { HttpExceptionFilter } from 'src/filters/HttpExceptions.filter'
import { RolesGuard } from 'src/guards/roles.guard'
import { SosService } from 'src/services/sos/sos.service'
import { SosCourierRestApiController } from './sos.courier.rest-api.controller'

// Row 341: GET courier/v1/sos/:id, how one SOS of the rider's own stands now. Real requests through the app's
// RolesGuard and error filter, with the real SosService over a fake table.
describe('Row 341: a rider asks how its own SOS stands', () => {
  let app: INestApplication

  const at = new Date('2026-12-23T10:00:00.000Z')
  const later = new Date('2026-12-23T10:05:00.000Z')
  const incident = (id: string, courierId: string, times: { safeAt?: Date; falseAlarmAt?: Date; closedAt?: Date }) => ({
    id,
    courierId,
    clientId: `client-${id}`,
    deliveryId: 'del-1',
    startedAt: at,
    safeAt: null,
    falseAlarmAt: null,
    closedAt: null,
    closedByUserId: times.closedAt ? 'admin-1' : null,
    outcome: times.closedAt ? 'RIDER_SAFE' : null,
    note: times.closedAt ? 'Called the rider' : null,
    // Not a column of the incident; here so the test would notice if the answer copied the row whole.
    latitude: 39.362,
    longitude: 22.945,
    ...times,
  })

  const table = [
    incident('mine-active', 'courier-1', {}),
    incident('mine-safe', 'courier-1', { safeAt: later }),
    incident('mine-false-alarm', 'courier-1', { falseAlarmAt: later }),
    incident('mine-closed', 'courier-1', { closedAt: later }),
    incident('theirs', 'courier-2', {}),
  ]

  const repository = {
    findById: jest.fn(async (id: string) => table.find((row) => row.id === id) ?? null),
    findActiveForCourier: jest.fn(),
  }

  const user = (role: EnumUserRole) =>
    new UserEntity({ id: `user-${role}`, role: [role] } as unknown as ConstructorParameters<typeof UserEntity>[0])

  beforeAll(async () => {
    const service = new SosService(
      repository as any,
      {} as any,
      {} as any,
      { addRepeatableJob: jest.fn() } as any,
      { registerTaskHandler: jest.fn() } as any,
      {} as any
    )
    const moduleRef = await Test.createTestingModule({
      controllers: [SosCourierRestApiController],
      providers: [
        { provide: SosService, useValue: service },
        { provide: APP_GUARD, useClass: RolesGuard },
      ],
    }).compile()
    app = moduleRef.createNestApplication()
    // AuthMiddleware sets these from the token in production; here a header picks the role.
    app.use((req: Request & Record<string, unknown>, _res: Response, next: NextFunction) => {
      req.currentUser = user((req.header('x-test-role') as EnumUserRole) ?? EnumUserRole.COURIER)
      req.currentCourier = { id: 'courier-1' }
      next()
    })
    app.useGlobalPipes(new ValidationPipe({ transform: true, transformOptions: { enableImplicitConversion: true } }))
    app.useGlobalFilters(new HttpExceptionFilter(app.get(HttpAdapterHost).httpAdapter))
    await app.init()
  })

  beforeEach(() => {
    repository.findById.mockClear()
    repository.findActiveForCourier.mockReset().mockResolvedValue(null)
  })

  afterAll(async () => {
    await app?.close()
  })

  const get = (id: string) => request(app.getHttpServer()).get(`/api/courier/v1/sos/${id}`)

  it.each([
    ['mine-active', 'ACTIVE'],
    ['mine-safe', 'AWAITING_CLOSE'],
    ['mine-false-alarm', 'AWAITING_CLOSE'],
    ['mine-closed', 'CLOSED'],
  ])('answers the rider’s own SOS %s with state %s', async (id, state) => {
    const res = await get(id)

    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ id, state })
  })

  it('answers only the phone’s fields: no position, no admin note, outcome or name', async () => {
    const res = await get('mine-closed')

    expect(res.body).toEqual({
      id: 'mine-closed',
      state: 'CLOSED',
      deliveryId: 'del-1',
      startedAt: at.toISOString(),
      safeAt: null,
      falseAlarmAt: null,
      closedAt: later.toISOString(),
    })
  })

  it('answers the same 404 for another rider’s SOS as for one that does not exist', async () => {
    const theirs = await get('theirs')
    const unknown = await get('no-such-sos')

    expect(theirs.status).toBe(404)
    expect(unknown.status).toBe(404)
    expect(theirs.body).toEqual(unknown.body)
    expect(theirs.body.message).toBe('This SOS was not found.')
  })

  it.each([EnumUserRole.ADMIN, EnumUserRole.PARTNER])('refuses a %s login with 403 before any lookup', async (role) => {
    const res = await get('mine-active').set('x-test-role', role)

    expect(res.status).toBe(403)
    expect(repository.findById).not.toHaveBeenCalled()
  })

  it('still sends sos/active to the active route, not to :id', async () => {
    repository.findActiveForCourier.mockResolvedValue(table[0])

    const res = await get('active')

    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ id: 'mine-active', state: 'ACTIVE' })
    expect(repository.findActiveForCourier).toHaveBeenCalledWith('courier-1')
    expect(repository.findById).not.toHaveBeenCalled()
  })

  it('answers sos/active with nothing, not a 404, when the rider has no active SOS', async () => {
    const res = await get('active')

    expect(res.status).toBe(200)
    expect(res.body).toEqual({})
  })
})

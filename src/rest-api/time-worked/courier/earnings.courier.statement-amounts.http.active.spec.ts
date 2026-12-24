import { INestApplication, NotFoundException, ValidationPipe } from '@nestjs/common'
import { APP_GUARD, HttpAdapterHost } from '@nestjs/core'
import { Test } from '@nestjs/testing'
import { EnumUserRole } from '@prisma/types'
import { NextFunction, Request, Response } from 'express'
import request from 'supertest'
import { UserEntity } from 'src/domains/user/entities/user.entity'
import { HttpExceptionFilter } from 'src/filters/HttpExceptions.filter'
import { RolesGuard } from 'src/guards/roles.guard'
import { StatementService } from 'src/services/statement/statement.service'
import { TimeWorkedService } from 'src/services/time-worked/time-worked.service'
import { EarningsCourierRestApiController } from './earnings.courier.rest-api.controller'

// Row 352: GET courier/v1/earnings/statements/amounts, by real requests, since only the real router shows whether
// 'statements/:month' takes it. What the amounts are is tested in statement.service.active.spec.ts.
describe('Row 352: the amounts of the rider’s months', () => {
  let app: INestApplication

  const AMOUNTS = [
    { month: '2026-10', amountCents: 3200, currencyCode: 'EUR' },
    { month: '2026-08', amountCents: 0, currencyCode: 'EUR' },
  ]
  const statements = {
    amounts: jest.fn(),
    offeredMonths: jest.fn(),
    file: jest.fn(),
  }

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [EarningsCourierRestApiController],
      providers: [
        { provide: StatementService, useValue: statements },
        { provide: TimeWorkedService, useValue: {} },
        { provide: APP_GUARD, useClass: RolesGuard },
      ],
    }).compile()
    app = moduleRef.createNestApplication()
    // AuthMiddleware sets these from the token in production; here a header picks the role.
    app.use((req: Request & Record<string, unknown>, _res: Response, next: NextFunction) => {
      const role = (req.header('x-test-role') as EnumUserRole) ?? EnumUserRole.COURIER
      req.currentUser = new UserEntity({ id: `user-${role}`, role: [role] } as unknown as ConstructorParameters<
        typeof UserEntity
      >[0])
      req.currentCourier = { id: 'courier-1' }
      next()
    })
    app.useGlobalPipes(new ValidationPipe({ transform: true, transformOptions: { enableImplicitConversion: true } }))
    app.useGlobalFilters(new HttpExceptionFilter(app.get(HttpAdapterHost).httpAdapter))
    await app.init()
  })

  beforeEach(() => {
    statements.amounts.mockReset().mockResolvedValue(AMOUNTS)
    statements.offeredMonths.mockReset().mockResolvedValue(['2026-10', '2026-09', '2026-08'])
    statements.file.mockReset().mockRejectedValue(new NotFoundException('the :month route'))
  })

  afterAll(async () => {
    await app?.close()
  })

  const get = (path: string) => request(app.getHttpServer()).get(`/api/courier/v1/earnings/${path}`)

  it('answers the amounts, not the statement of a month called "amounts"', async () => {
    const res = await get('statements/amounts')

    expect(res.status).toBe(200)
    expect(res.body).toEqual({ amounts: AMOUNTS })
    expect(statements.file).not.toHaveBeenCalled()
  })

  it('asks for the signed in rider, whatever rider the request names', async () => {
    await get('statements/amounts?courierId=courier-2&id=courier-2')

    expect(statements.amounts).toHaveBeenCalledTimes(1)
    expect(statements.amounts).toHaveBeenCalledWith('courier-1')
  })

  it.each([EnumUserRole.ADMIN, EnumUserRole.PARTNER])('refuses a %s login with 403', async (role) => {
    const res = await get('statements/amounts').set('x-test-role', role)

    expect(res.status).toBe(403)
    expect(statements.amounts).not.toHaveBeenCalled()
  })

  it('leaves the list and a month’s file on their own routes', async () => {
    const list = await get('statements')
    expect(list.body).toEqual({ months: ['2026-10', '2026-09', '2026-08'] })

    await get('statements/2026-10?format=pdf&lang=en')
    expect(statements.file).toHaveBeenCalledWith('courier-1', '2026-10', 'pdf', 'en')
    // The list never works out the amounts: the app asks for it before every download (decision 352.1).
    expect(statements.amounts).not.toHaveBeenCalled()
  })
})

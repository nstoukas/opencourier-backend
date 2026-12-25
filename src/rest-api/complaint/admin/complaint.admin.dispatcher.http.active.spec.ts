import 'reflect-metadata'
import { INestApplication } from '@nestjs/common'
import { APP_GUARD } from '@nestjs/core'
import { Test } from '@nestjs/testing'
import { EnumUserRole } from '@prisma/types'
import { NextFunction, Request, Response } from 'express'
import request from 'supertest'
import { ADMIN_API_V1_PREFIX } from 'src/constants'
import { UserEntity } from 'src/domains/user/entities/user.entity'
import { RolesGuard } from 'src/guards/roles.guard'
import { ComplaintService } from 'src/services/complaint/complaint.service'
import { ComplaintAdminRestApiController } from './complaint.admin.rest-api.controller'

// Spec 0108 (AC-9): a dispatcher files a complaint from an order and can do nothing else with one.
describe('a dispatcher and complaints (spec 0108)', () => {
  let app: INestApplication
  const service = {
    // Only what the answer's shape needs to be built.
    fileByAdmin: jest.fn(async () => ({
      id: 'comp-1',
      delivery: { id: 'del-1', pickupBusinessName: 'Souvlaki Bar', createdAt: new Date(), status: 'DROPPED_OFF' },
      filerCourier: null,
      filerPartner: null,
      filerAdmin: null,
      aboutCourier: null,
      replyEnteredBy: null,
      decidedBy: null,
      withdrawnBy: null,
    })),
    ridersForAdmin: jest.fn(async () => []),
    listForAdmin: jest.fn(),
    get: jest.fn(),
    photoForAdmin: jest.fn(),
    decide: jest.fn(),
    withdraw: jest.fn(),
    replyForRider: jest.fn(),
  }

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [ComplaintAdminRestApiController],
      providers: [
        { provide: ComplaintService, useValue: service },
        { provide: APP_GUARD, useClass: RolesGuard },
      ],
    }).compile()
    app = moduleRef.createNestApplication()
    app.use((req: Request & { currentUser?: UserEntity }, _res: Response, next: NextFunction) => {
      req.currentUser = new UserEntity({ id: 'person-7', role: [EnumUserRole.DISPATCHER] } as never)
      next()
    })
    await app.init()
  })

  afterAll(async () => {
    await app.close()
  })

  const base = `/${ADMIN_API_V1_PREFIX}/complaints`

  // AC-9: filing, and the riders of the order it needs.
  test('can file one, as themselves, after reading the riders of the order', async () => {
    const riders = await request(app.getHttpServer()).get(`${base}/delivery-riders/del-1`)
    const filed = await request(app.getHttpServer()).post(base).send({ text: 'Late' })

    expect(riders.status).toBe(200)
    expect(filed.status).toBe(201)
    expect(service.fileByAdmin).toHaveBeenCalledWith('person-7', expect.anything())
  })

  // AC-9: listing, opening, deciding and withdrawing stay with admins (and the photo and a rider's reply).
  test.each([
    ['get', '', 'listForAdmin'],
    // Row 413: nor one order's list.
    ['get', '?deliveryId=del-1', 'listForAdmin'],
    ['get', '/comp-1', 'get'],
    ['get', '/comp-1/photo', 'photoForAdmin'],
    ['post', '/comp-1/decide', 'decide'],
    ['post', '/comp-1/withdraw', 'withdraw'],
    ['post', '/comp-1/reply-for-rider', 'replyForRider'],
  ] as const)('is refused %s complaints%s', async (method, path, called) => {
    const res = await request(app.getHttpServer())[method](`${base}${path}`).send({})

    expect(res.status).toBe(403)
    expect(service[called]).not.toHaveBeenCalled()
  })
})

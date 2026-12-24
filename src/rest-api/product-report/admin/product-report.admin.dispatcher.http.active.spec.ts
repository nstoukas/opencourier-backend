import 'reflect-metadata'
import { INestApplication, ValidationPipe } from '@nestjs/common'
import { APP_GUARD } from '@nestjs/core'
import { Test } from '@nestjs/testing'
import { EnumProductReportKind, EnumProductReportSource, EnumUserRole } from '@prisma/types'
import { NextFunction, Request, Response } from 'express'
import request from 'supertest'
import { ADMIN_API_V1_PREFIX } from 'src/constants'
import { DeliveryDomainService } from 'src/domains/delivery/delivery.domain.service'
import { ProductReportDomainService } from 'src/domains/product-report/product-report.domain.service'
import { UserEntity } from 'src/domains/user/entities/user.entity'
import { RolesGuard } from 'src/guards/roles.guard'
import { DeliveryAdminRestApiController } from 'src/rest-api/delivery/admin/delivery.admin.rest-api.controller'
import { ProductReportAdminRestApiController } from './product-report.admin.rest-api.controller'

// Spec 0108 (AC-6): a report carries the reporter's login email. On all three routes that answer reports, a dispatcher
// gets none for a rider's or a restaurant's; an admin's own stays.
describe('product report answers by role (spec 0108)', () => {
  let app: INestApplication

  const report = (source: EnumProductReportSource, reporterEmail: string) => ({
    id: `report-${source}`,
    deliveryId: 'del-1',
    kind: EnumProductReportKind.MISSING_ITEM,
    source,
    reporterEmail,
    reporterName: null,
    itemName: 'Freddo',
    note: null,
    resolvedAt: null,
    resolution: null,
    textErasedAt: null,
    createdAt: new Date('2026-12-01T10:00:00Z'),
  })
  const rider = report(EnumProductReportSource.COURIER, 'rider@volos.gr')
  const taverna = report(EnumProductReportSource.PARTNER, 'taverna@volos.gr')
  const admin = report(EnumProductReportSource.ADMIN, 'admin@coop.gr')
  const all = [rider, taverna, admin]

  const reports = {
    listPage: jest.fn(async () => ({ data: all })),
    listForDelivery: jest.fn(async () => all),
    resolve: jest.fn(async (id: string) => all.find((row) => row.id === id)),
  }

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [ProductReportAdminRestApiController, DeliveryAdminRestApiController],
      providers: [
        { provide: ProductReportDomainService, useValue: reports },
        { provide: DeliveryDomainService, useValue: { getByIdOrThrow: async () => ({ id: 'del-1' }) } },
        { provide: APP_GUARD, useClass: RolesGuard },
      ],
    })
      // Every other service the delivery controller asks for is not used here.
      .useMocker(() => ({}))
      .compile()
    app = moduleRef.createNestApplication()
    app.use((req: Request & { currentUser?: UserEntity }, _res: Response, next: NextFunction) => {
      const role = req.header('x-test-role') as EnumUserRole
      req.currentUser = new UserEntity({ id: 'person-7', role: [role] } as never)
      next()
    })
    app.useGlobalPipes(new ValidationPipe({ transform: true, transformOptions: { enableImplicitConversion: true } }))
    await app.init()
  })

  afterAll(async () => {
    await app.close()
  })

  const emails = async (role: EnumUserRole) => {
    const http = () => request(app.getHttpServer())
    const list = await http().get(`/${ADMIN_API_V1_PREFIX}/product-reports`).set('x-test-role', role)
    const delivery = await http().get(`/${ADMIN_API_V1_PREFIX}/deliveries/del-1/product-reports`).set('x-test-role', role)
    const resolved = []
    for (const row of all) {
      const res = await http().post(`/${ADMIN_API_V1_PREFIX}/product-reports/${row.id}/resolve`).set('x-test-role', role).send({})
      resolved.push(res.body.reporterEmail)
    }
    const of = (rows: Array<{ reporterEmail: string | null }>) => rows.map((row) => row.reporterEmail)
    return { list: of(list.body.data), delivery: of(delivery.body), resolved }
  }

  // AC-6
  test("a dispatcher gets no rider's or restaurant's email on any of the three routes", async () => {
    const expected = [null, null, 'admin@coop.gr']

    expect(await emails(EnumUserRole.DISPATCHER)).toEqual({ list: expected, delivery: expected, resolved: expected })
  })

  // Row 402: the email is withheld from a dispatcher, the name is not.
  test("a dispatcher gets the reporter's name beside the withheld email", async () => {
    reports.listPage.mockResolvedValueOnce({ data: [{ ...rider, reporterName: 'Nikos Pappas' as never }] })

    const res = await request(app.getHttpServer())
      .get(`/${ADMIN_API_V1_PREFIX}/product-reports`)
      .set('x-test-role', EnumUserRole.DISPATCHER)

    expect(res.body.data[0]).toMatchObject({ reporterName: 'Nikos Pappas', reporterEmail: null })
  })

  // AC-3
  test('an admin gets all three emails on the three routes', async () => {
    const expected = ['rider@volos.gr', 'taverna@volos.gr', 'admin@coop.gr']

    expect(await emails(EnumUserRole.ADMIN)).toEqual({ list: expected, delivery: expected, resolved: expected })
  })
})

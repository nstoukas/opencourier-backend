import 'reflect-metadata'
import { INestApplication } from '@nestjs/common'
import { APP_GUARD } from '@nestjs/core'
import { Test } from '@nestjs/testing'
import { EnumUserRole } from '@prisma/types'
import { NextFunction, Request, Response } from 'express'
import request from 'supertest'
import { ADMIN_API_V1_PREFIX } from 'src/constants'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { UserEntity } from 'src/domains/user/entities/user.entity'
import { RolesGuard } from 'src/guards/roles.guard'
import { ConfigAdminRestApiController } from './config.admin.rest-api.controller'

// Spec 0108 (AC-8): a dispatcher reads six settings (row 390 added the policy names) and never the full ones.
describe('GET admin/v1/config/dispatch-settings (spec 0108)', () => {
  let app: INestApplication

  const region = { type: 'Polygon', coordinates: [[[22.88, 39.33], [23.02, 39.33], [23.02, 39.41], [22.88, 39.33]]] }
  const instanceConfig = {
    // `details` holds more than the two values a dispatcher gets.
    getDetails: jest.fn(async () => ({ name: 'Volos Co-op', region, link: 'https://coop.example', terms: 'T' })),
    getReassignmentPayoutPolicies: jest.fn(async () => ({ FULL: 1, NONE: 0 })),
    getReassignmentPayoutPolicyNames: jest.fn(async () => ({ FULL: { el: 'Πλήρης', en: 'Full' } })),
    getReassignmentPayoutDefaultPolicy: jest.fn(async () => 'FULL'),
    getShiftsEnabled: jest.fn(async () => true),
    getInstanceConfigSettings: jest.fn(),
    getInstanceConfigSettingsOptions: jest.fn(),
    setInstanceConfigSettings: jest.fn(),
  }

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [ConfigAdminRestApiController],
      providers: [
        { provide: ConfigDomainService, useValue: { instanceConfig } },
        { provide: APP_GUARD, useClass: RolesGuard },
      ],
    }).compile()
    app = moduleRef.createNestApplication()
    app.use((req: Request & { currentUser?: UserEntity }, _res: Response, next: NextFunction) => {
      const role = req.header('x-test-role') as EnumUserRole
      req.currentUser = new UserEntity({ id: 'person-7', role: [role] } as never)
      next()
    })
    await app.init()
  })

  afterAll(async () => {
    await app.close()
  })

  const base = `/${ADMIN_API_V1_PREFIX}/config`

  // AC-8: exactly these keys, for both roles.
  test.each([EnumUserRole.DISPATCHER, EnumUserRole.ADMIN])('a %s reads exactly the six settings', async (role) => {
    const res = await request(app.getHttpServer()).get(`${base}/dispatch-settings`).set('x-test-role', role)

    expect(res.status).toBe(200)
    expect(res.body).toStrictEqual({
      coopName: 'Volos Co-op',
      region,
      reassignmentPayoutPolicies: { FULL: 1, NONE: 0 },
      reassignmentPayoutPolicyNames: { FULL: { el: 'Πλήρης', en: 'Full' } },
      reassignmentPayoutDefaultPolicy: 'FULL',
      shiftsEnabled: true,
    })
    expect(instanceConfig.getInstanceConfigSettings).not.toHaveBeenCalled()
  })

  // AC-8: never the full settings, to read or to save.
  test.each([
    ['get', 'instance-config'],
    ['post', 'instance-config'],
    ['get', 'instance-config-options'],
  ] as const)('a dispatcher is refused %s %s', async (method, path) => {
    const res = await request(app.getHttpServer())
      [method](`${base}/${path}`)
      .set('x-test-role', EnumUserRole.DISPATCHER)
      .send({})

    expect(res.status).toBe(403)
    expect(instanceConfig.getInstanceConfigSettings).not.toHaveBeenCalled()
    expect(instanceConfig.setInstanceConfigSettings).not.toHaveBeenCalled()
  })
})

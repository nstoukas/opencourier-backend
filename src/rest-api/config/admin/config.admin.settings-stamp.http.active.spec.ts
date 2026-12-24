import 'reflect-metadata'
import { INestApplication, ValidationPipe } from '@nestjs/common'
import { Test } from '@nestjs/testing'
import { NextFunction, Request, Response } from 'express'
import request from 'supertest'
import { ADMIN_API_V1_PREFIX } from 'src/constants'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { UserEntity } from 'src/domains/user/entities/user.entity'
import { ConfigAdminRestApiController } from './config.admin.rest-api.controller'

// Row 399: the stamp a settings page sends, through the input check main.ts uses and the real controller.
describe('POST admin/v1/config/instance-config with basedOnUpdatedAt (row 399)', () => {
  let app: INestApplication
  const setInstanceConfigSettings = jest.fn(async () => ({}))

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [ConfigAdminRestApiController],
      providers: [{ provide: ConfigDomainService, useValue: { instanceConfig: { setInstanceConfigSettings } } }],
    }).compile()
    app = moduleRef.createNestApplication()
    app.use((req: Request & { currentUser?: UserEntity }, _res: Response, next: NextFunction) => {
      req.currentUser = new UserEntity({ id: 'admin-1' } as never)
      next()
    })
    app.useGlobalPipes(new ValidationPipe({ transform: true, transformOptions: { enableImplicitConversion: true } }))
    await app.init()
  })

  beforeEach(() => setInstanceConfigSettings.mockClear())

  afterAll(async () => {
    await app.close()
  })

  const post = (body: Record<string, unknown>) =>
    request(app.getHttpServer()).post(`/${ADMIN_API_V1_PREFIX}/config/instance-config`).send(body)

  test.each([
    ['a text', { quoteBaseFee: 350, basedOnUpdatedAt: '2026-12-01T10:00:00.000Z' }, '2026-12-01T10:00:00.000Z'],
    ['null', { quoteBaseFee: 350, basedOnUpdatedAt: null }, null],
    ['left out', { quoteBaseFee: 350 }, undefined],
  ])('a stamp that is %s reaches the save as sent', async (_case, body, stamp) => {
    const res = await post(body)

    expect(res.status).toBe(201)
    expect(setInstanceConfigSettings).toHaveBeenCalledWith(expect.anything(), 'admin-1', null, stamp)
  })

  test.each([5, true, ['2026-12-01T10:00:00.000Z']])(
    'a stamp that is %j is a 400 and nothing is saved',
    async (stamp) => {
      const res = await post({ quoteBaseFee: 350, basedOnUpdatedAt: stamp })

      expect(res.status).toBe(400)
      expect(setInstanceConfigSettings).not.toHaveBeenCalled()
    }
  )
})

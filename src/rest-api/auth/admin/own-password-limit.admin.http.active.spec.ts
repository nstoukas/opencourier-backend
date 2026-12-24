import { INestApplication } from '@nestjs/common'
import { APP_GUARD } from '@nestjs/core'
import { Test } from '@nestjs/testing'
import { ThrottlerModule } from '@nestjs/throttler'
import { NextFunction, Request, Response } from 'express'
import request from 'supertest'
import { AuthDomainService } from 'src/domains/auth/auth.domain.service'
import { DashboardLoginService } from 'src/services/dashboard-login/dashboard-login.service'
import { REQUEST_LIMIT_THROTTLERS } from 'src/services/request-limit/request-limit'
import { RequestLimitGuard } from 'src/services/request-limit/request-limit.guard'
import { AuthAdminRestApiController } from './auth.admin.rest-api.controller'

// Spec 0108 (AC-18): changing your own password allows 3 tries a minute, counted by the signed in user, not by the address.
describe('PUT /api/admin/v1/auth/password request limit', () => {
  let app: INestApplication
  const changeOwnPassword = jest.fn()

  beforeEach(async () => {
    changeOwnPassword.mockReset().mockResolvedValue({ session: {}, user: { id: 'u', role: ['ADMIN'] } })
    const module = await Test.createTestingModule({
      imports: [ThrottlerModule.forRoot(REQUEST_LIMIT_THROTTLERS)],
      controllers: [AuthAdminRestApiController],
      providers: [
        { provide: AuthDomainService, useValue: {} },
        { provide: DashboardLoginService, useValue: { changeOwnPassword } },
        { provide: APP_GUARD, useClass: RequestLimitGuard },
      ],
    }).compile()
    app = module.createNestApplication({ logger: false })
    // As AuthMiddleware does: the signed in user is on the request before any guard.
    app.use((req: Request, _res: Response, next: NextFunction) => {
      ;(req as unknown as { currentUser: { id: string } }).currentUser = { id: String(req.headers['x-user']) }
      next()
    })
    await app.init()
  })

  afterEach(async () => {
    await app.close()
  })

  const change = (user: string) =>
    request(app.getHttpServer())
      .put('/api/admin/v1/auth/password')
      .set('x-user', user)
      .send({ currentPassword: 'old-password', newPassword: 'new-password' })

  test('the 4th try in a minute is 429 and reaches nothing; another person on the same address still may', async () => {
    for (let i = 0; i < 3; i++) await change('first').expect(200)

    await change('first').expect(429)
    expect(changeOwnPassword).toHaveBeenCalledTimes(3)
    await change('second').expect(200)
  })
})

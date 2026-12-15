import 'reflect-metadata'
import { INestApplication } from '@nestjs/common'
import { APP_GUARD } from '@nestjs/core'
import { Test } from '@nestjs/testing'
import { EnumUserRole } from '@prisma/types'
import { NextFunction, Request, Response } from 'express'
import request from 'supertest'
import { CustomerEraserService } from 'src/domains/privacy/customer-eraser.service'
import { RetentionJobState, RetentionRunService } from 'src/domains/privacy/retention-run.service'
import { UserEntity } from 'src/domains/user/entities/user.entity'
import { RolesGuard } from 'src/guards/roles.guard'
import { RetentionRunAdminRestApiController } from './retention-run.admin.rest-api.controller'

// Spec 0078 (AC-3, AC-12): GET admin/v1/retention-runs over HTTP, behind the app's real RolesGuard. Only the two
// services are stood in for. A missing or bad login is turned away earlier, by AuthMiddleware (its own tests).
describe('GET admin/v1/retention-runs (spec 0078)', () => {
  let app: INestApplication
  const jobStates = jest.fn<Promise<RetentionJobState[]>, [Date?]>()
  const waitingOnACase = jest.fn()

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [RetentionRunAdminRestApiController],
      providers: [
        { provide: RetentionRunService, useValue: { jobStates } },
        { provide: CustomerEraserService, useValue: { waitingOnACase } },
        { provide: APP_GUARD, useClass: RolesGuard },
      ],
    }).compile()
    app = moduleRef.createNestApplication()
    app.use((req: Request & { currentUser?: UserEntity }, _res: Response, next: NextFunction) => {
      const role = req.header('x-test-role') as EnumUserRole | undefined
      if (role) req.currentUser = new UserEntity({ id: 'u', role: [role] } as never)
      next()
    })
    await app.init()
  })

  beforeEach(() => {
    jest.clearAllMocks()
    jobStates.mockResolvedValue([
      { job: 'chat-retention', lastSuccessAt: new Date('2026-12-16T02:20:00Z'), lastErasedCount: 3, warning: false },
      { job: 'customer-details-retention', lastSuccessAt: null, lastErasedCount: null, warning: false },
    ])
    waitingOnACase.mockResolvedValue({ count: 2, oldestEndedAt: new Date('2026-05-01T10:00:00Z') })
  })

  afterAll(async () => {
    await app.close()
  })

  const get = (role?: EnumUserRole) => {
    const call = request(app.getHttpServer()).get('/api/admin/v1/retention-runs')
    return role ? call.set('x-test-role', role) : call
  }

  test("an admin gets each job's last success and count, and the deliveries waiting on a case", async () => {
    const res = await get(EnumUserRole.ADMIN)
    expect(res.status).toBe(200)
    expect(res.body).toEqual({
      jobs: [
        { job: 'chat-retention', lastSuccessAt: '2026-12-16T02:20:00.000Z', lastErasedCount: 3, warning: false },
        { job: 'customer-details-retention', lastSuccessAt: null, lastErasedCount: null, warning: false },
      ],
      warning: false,
      deliveriesWaitingOnCase: { count: 2, oldestEndedAt: '2026-05-01T10:00:00.000Z' },
    })
  })

  test('one job that warns makes the whole answer warn, for the sidebar', async () => {
    const [first] = await jobStates()
    jobStates.mockResolvedValue([first as RetentionJobState, { ...(first as RetentionJobState), warning: true }])
    expect((await get(EnumUserRole.ADMIN)).body.warning).toBe(true)
  })

  test.each(Object.values(EnumUserRole).filter((role) => role !== EnumUserRole.ADMIN))(
    'a %s is refused with 403, and nothing is read',
    async (role) => {
      expect((await get(role)).status).toBe(403)
      expect(jobStates).not.toHaveBeenCalled()
      expect(waitingOnACase).not.toHaveBeenCalled()
    }
  )

  test('nobody signed in is refused too', async () => {
    expect((await get()).status).toBe(403)
    expect(jobStates).not.toHaveBeenCalled()
  })
})

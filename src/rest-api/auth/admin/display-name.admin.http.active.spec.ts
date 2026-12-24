import 'reflect-metadata'
import { INestApplication, ValidationPipe } from '@nestjs/common'
import { APP_GUARD, HttpAdapterHost } from '@nestjs/core'
import { Test, TestingModule } from '@nestjs/testing'
import { EnumUserRole } from '@prisma/types'
import { NextFunction, Request, Response } from 'express'
import request from 'supertest'
import { AuthDomainService } from 'src/domains/auth/auth.domain.service'
import { ADMIN_DISPLAY_NAME_LENGTH_MESSAGE, ADMIN_DISPLAY_NAME_MISSING_MESSAGE } from 'src/domains/user/admin-label'
import { UserEntity } from 'src/domains/user/entities/user.entity'
import { UserDomainService } from 'src/domains/user/user.domain.service'
import { HttpExceptionFilter } from 'src/filters/HttpExceptions.filter'
import { RolesGuard } from 'src/guards/roles.guard'
import { UserRepository } from 'src/persistence/repositories/user.repository'
import { DashboardLoginService } from 'src/services/dashboard-login/dashboard-login.service'
import { AuthAdminRestApiController } from './auth.admin.rest-api.controller'

// Row 268: `PUT admin/v1/auth/display-name` over HTTP, through the same pieces the app uses: main.ts's global
// ValidationPipe (with its implicit conversion), the global RolesGuard, the real HttpExceptionFilter (which adds the
// sentence's code), and the real AuthDomainService and UserDomainService over a faked UserRepository. Only the
// database and the sign in are stood in for.
describe('PUT admin/v1/auth/display-name over HTTP (row 268)', () => {
  let app: INestApplication
  let userRepository: { setDisplayName: jest.Mock; findById: jest.Mock }

  const user = (id: string, role: EnumUserRole, displayName: string | null = null) =>
    new UserEntity({
      id,
      email: `${id}@coop.gr`,
      password: 'hashed',
      role: [role],
      username: id,
      apiKeyHash: null,
      apiKeyCreatedAt: null,
      apiKeyRemovedByResetAt: null,
      credentialsChangedAt: null,
      language: 'el',
      displayName,
      createdAt: new Date('2026-01-01T00:00:00Z'),
      updatedAt: new Date('2026-01-01T00:00:00Z'),
    })

  const ADMIN = user('admin-maria', EnumUserRole.ADMIN)
  const OTHER_ADMIN_ID = 'admin-other'
  const COURIER = user('courier-nikos', EnumUserRole.COURIER)

  beforeAll(async () => {
    userRepository = { setDisplayName: jest.fn().mockResolvedValue(undefined), findById: jest.fn() }
    const userDomainService = new UserDomainService(userRepository as unknown as UserRepository)
    // The real AuthDomainService: only its user service is used by these two routes.
    const authDomainService = new AuthDomainService(
      userDomainService,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never
    )

    const moduleRef: TestingModule = await Test.createTestingModule({
      controllers: [AuthAdminRestApiController],
      providers: [
        { provide: AuthDomainService, useValue: authDomainService },
        // Spec 0108: the password route's service; these two routes never call it.
        { provide: DashboardLoginService, useValue: {} },
        // The app's global RolesGuard (app.module.ts), so @Roles(ADMIN) really runs.
        { provide: APP_GUARD, useClass: RolesGuard },
      ],
    }).compile()

    app = moduleRef.createNestApplication()
    // AuthMiddleware sets req.currentUser from the token in production; here a header picks the signed in user.
    app.use((req: Request & { currentUser?: UserEntity }, _res: Response, next: NextFunction) => {
      req.currentUser = req.header('x-test-user') === 'courier' ? COURIER : ADMIN
      next()
    })
    // The same global pipe as main.ts.
    app.useGlobalPipes(new ValidationPipe({ transform: true, transformOptions: { enableImplicitConversion: true } }))
    const { httpAdapter } = app.get(HttpAdapterHost)
    app.useGlobalFilters(new HttpExceptionFilter(httpAdapter))
    await app.init()
  })

  beforeEach(() => {
    jest.clearAllMocks()
  })

  afterAll(async () => {
    await app.close()
  })

  const put = (body: unknown, as: 'admin' | 'courier' = 'admin') =>
    request(app.getHttpServer()).put('/api/admin/v1/auth/display-name').set('x-test-user', as).send(body as object)

  describe('setting the name', () => {
    test('stores the name on the signed in admin and answers it', async () => {
      const res = await put({ displayName: 'Maria' })

      expect(res.status).toBe(200)
      expect(res.body).toEqual({ displayName: 'Maria' })
      expect(userRepository.setDisplayName).toHaveBeenCalledTimes(1)
      expect(userRepository.setDisplayName).toHaveBeenCalledWith('admin-maria', 'Maria')
    })

    test('their own account only: an id in the body is ignored, the token\'s user is named', async () => {
      const res = await put({ displayName: 'Maria', userId: OTHER_ADMIN_ID, id: OTHER_ADMIN_ID })

      expect(res.status).toBe(200)
      expect(userRepository.setDisplayName).toHaveBeenCalledWith('admin-maria', 'Maria')
      expect(JSON.stringify(userRepository.setDisplayName.mock.calls)).not.toContain(OTHER_ADMIN_ID)
    })

    test('trims the ends and folds line breaks, tabs and space runs to one space (review ruling)', async () => {
      const res = await put({ displayName: '  Maria \n\n Papadopoulou\t\t(dispatch)  ' })

      expect(res.status).toBe(200)
      expect(res.body).toEqual({ displayName: 'Maria Papadopoulou (dispatch)' })
      expect(userRepository.setDisplayName).toHaveBeenCalledWith('admin-maria', 'Maria Papadopoulou (dispatch)')
    })

    test('keeps Greek letters as typed', async () => {
      const res = await put({ displayName: 'Μαρία Παπαδοπούλου' })

      expect(res.status).toBe(200)
      expect(userRepository.setDisplayName).toHaveBeenCalledWith('admin-maria', 'Μαρία Παπαδοπούλου')
    })

    test('60 characters are accepted', async () => {
      const sixty = 'a'.repeat(60)
      const res = await put({ displayName: sixty })

      expect(res.status).toBe(200)
      expect(userRepository.setDisplayName).toHaveBeenCalledWith('admin-maria', sixty)
    })

    test('60 characters once folded are accepted, even if more were sent', async () => {
      const res = await put({ displayName: `   ${'b'.repeat(60)}   ` })

      expect(res.status).toBe(200)
      expect(res.body).toEqual({ displayName: 'b'.repeat(60) })
    })
  })

  describe('clearing the name: "" or null, never a missing field', () => {
    test.each([
      ['null', null],
      ['an empty text', ''],
      ['only spaces and line breaks', '  \n \t '],
    ])('%s clears it: stored as null, answered as null', async (_label, sent) => {
      const res = await put({ displayName: sent })

      expect(res.status).toBe(200)
      expect(res.body).toEqual({ displayName: null })
      expect(userRepository.setDisplayName).toHaveBeenCalledWith('admin-maria', null)
    })

    test('a body without displayName is refused 400 with ADMIN_DISPLAY_NAME_MISSING, and nothing is stored', async () => {
      const res = await put({})

      expect(res.status).toBe(400)
      expect(res.body.code).toBe('ADMIN_DISPLAY_NAME_MISSING')
      expect(res.body.message).toBe(ADMIN_DISPLAY_NAME_MISSING_MESSAGE)
      expect(userRepository.setDisplayName).not.toHaveBeenCalled()
    })

    test('a typo in the field name is refused the same way, not taken as "clear" (review ruling)', async () => {
      const res = await put({ displayNmae: 'Maria' })

      expect(res.status).toBe(400)
      expect(res.body.code).toBe('ADMIN_DISPLAY_NAME_MISSING')
      expect(userRepository.setDisplayName).not.toHaveBeenCalled()
    })
  })

  describe('refusals', () => {
    test('61 characters are refused 400 with ADMIN_DISPLAY_NAME_LENGTH, and nothing is stored', async () => {
      const res = await put({ displayName: 'a'.repeat(61) })

      expect(res.status).toBe(400)
      expect(res.body.code).toBe('ADMIN_DISPLAY_NAME_LENGTH')
      expect(res.body.message).toBe(ADMIN_DISPLAY_NAME_LENGTH_MESSAGE)
      expect(userRepository.setDisplayName).not.toHaveBeenCalled()
    })

    test('a number is refused before the pipe turns it into text, and nothing is stored', async () => {
      const res = await put({ displayName: 42 })

      expect(res.status).toBe(400)
      expect(res.body.message).toBe('displayName must be sent as text')
      expect(userRepository.setDisplayName).not.toHaveBeenCalled()
    })

    test('a rider (not an admin) is refused 403, and nothing is stored', async () => {
      const res = await put({ displayName: 'Nikos' }, 'courier')

      expect(res.status).toBe(403)
      expect(userRepository.setDisplayName).not.toHaveBeenCalled()
    })
  })

  describe('GET admin/v1/auth/me sends the name', () => {
    test('the stored display name is in the answer', async () => {
      userRepository.findById.mockResolvedValue(user('admin-maria', EnumUserRole.ADMIN, 'Maria'))

      const res = await request(app.getHttpServer()).get('/api/admin/v1/auth/me').set('x-test-user', 'admin')

      expect(res.status).toBe(200)
      expect(res.body.displayName).toBe('Maria')
      expect(res.body.email).toBe('admin-maria@coop.gr')
    })

    test('an admin with no name gets displayName: null, not a missing field', async () => {
      userRepository.findById.mockResolvedValue(user('admin-maria', EnumUserRole.ADMIN, null))

      const res = await request(app.getHttpServer()).get('/api/admin/v1/auth/me').set('x-test-user', 'admin')

      expect(res.status).toBe(200)
      expect(res.body).toHaveProperty('displayName', null)
    })
  })
})

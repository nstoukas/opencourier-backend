import 'reflect-metadata'
import { INestApplication, ValidationPipe } from '@nestjs/common'
import { APP_GUARD, HttpAdapterHost } from '@nestjs/core'
import { Test } from '@nestjs/testing'
import { EnumUserRole } from '@prisma/types'
import { NextFunction, Request, Response } from 'express'
import request from 'supertest'
import { PrivacyNoticeService } from 'src/domains/privacy/privacy-notice.service'
import { UserEntity } from 'src/domains/user/entities/user.entity'
import { HttpExceptionFilter } from 'src/filters/HttpExceptions.filter'
import { RolesGuard } from 'src/guards/roles.guard'
import { PrivacyNoticeAdminRestApiController } from './privacy-notice.admin.rest-api.controller'

// Spec 0078 (AC-22, Security model): admin/v1/privacy-notices over HTTP behind the real RolesGuard, the same pipe as
// main.ts and the real exception filter. "Only admins reach privacy-notices".
describe('admin/v1/privacy-notices over HTTP (spec 0078)', () => {
  let app: INestApplication
  let service: PrivacyNoticeService
  const ROUTES: [string, string][] = [
    ['get', '/api/admin/v1/privacy-notices'],
    ['put', '/api/admin/v1/privacy-notices/RIDER/draft'],
    ['post', '/api/admin/v1/privacy-notices/RIDER/approve'],
  ]

  beforeAll(async () => {
    service = new PrivacyNoticeService({} as never, {} as never)
    const moduleRef = await Test.createTestingModule({
      controllers: [PrivacyNoticeAdminRestApiController],
      providers: [
        { provide: PrivacyNoticeService, useValue: service },
        { provide: APP_GUARD, useClass: RolesGuard },
      ],
    }).compile()
    app = moduleRef.createNestApplication()
    // Stands in for the sign in: the role comes from a header, the id from the header too.
    app.use((req: Request & { currentUser?: UserEntity }, _res: Response, next: NextFunction) => {
      const role = req.header('x-test-role') as EnumUserRole | undefined
      if (role) req.currentUser = new UserEntity({ id: 'admin-7', role: [role] } as never)
      next()
    })
    app.useGlobalPipes(new ValidationPipe({ transform: true, transformOptions: { enableImplicitConversion: true } }))
    app.useGlobalFilters(new HttpExceptionFilter(app.get(HttpAdapterHost).httpAdapter))
    await app.init()
  })

  afterEach(() => jest.restoreAllMocks())
  afterAll(async () => {
    await app.close()
  })

  const call = (method: string, path: string, role?: EnumUserRole, body: object = {}) => {
    const http = request(app.getHttpServer())
    const sent =
      method === 'get' ? http.get(path) : method === 'put' ? http.put(path).send(body) : http.post(path).send(body)
    return role ? sent.set('x-test-role', role) : sent
  }

  describe('permission', () => {
    const spyAll = () =>
      (['forAdmin', 'saveDraft', 'approve'] as const).map((name) =>
        jest.spyOn(service, name).mockRejectedValue(new Error('must not be reached'))
      )

    test.each(
      Object.values(EnumUserRole)
        .filter((role) => role !== EnumUserRole.ADMIN)
        .flatMap((role) => ROUTES.map(([method, path]) => [role, method, path] as const))
    )('a %s is refused with 403 on %s %s, and nothing is read or written', async (role, method, path) => {
      const spies = spyAll()
      expect((await call(method, path, role)).status).toBe(403)
      for (const spy of spies) expect(spy).not.toHaveBeenCalled()
    })

    test.each(ROUTES)('nobody signed in is refused too: %s %s', async (method, path) => {
      const spies = spyAll()
      expect((await call(method, path)).status).toBe(403)
      for (const spy of spies) expect(spy).not.toHaveBeenCalled()
    })

    test('the courier and partner roles are among those refused', () => {
      expect(Object.values(EnumUserRole)).toEqual(expect.arrayContaining([EnumUserRole.COURIER, EnumUserRole.PARTNER]))
    })
  })

  describe('as an admin', () => {
    test('saving a draft passes the audience, the two texts and the updatedAt the page read', async () => {
      const save = jest.spyOn(service, 'saveDraft').mockResolvedValue({ id: 'v1', audience: 'RIDER' } as never)
      const res = await call('put', '/api/admin/v1/privacy-notices/RIDER/draft', EnumUserRole.ADMIN, {
        contentEl: 'Ελ',
        contentEn: 'En',
        updatedAt: '2026-12-17T10:00:00.000Z',
      })
      expect(res.status).toBe(200)
      // The signed in admin's id follows; basedOnVersionId was not sent, so it reaches the service as undefined.
      expect(save).toHaveBeenCalledWith(
        'RIDER',
        { contentEl: 'Ελ', contentEn: 'En' },
        new Date('2026-12-17T10:00:00.000Z'),
        'admin-7',
        undefined
      )
    })

    describe('basedOnVersionId on the draft save', () => {
      const put = (body: object) => call('put', '/api/admin/v1/privacy-notices/RIDER/draft', EnumUserRole.ADMIN, body)
      const texts = { contentEl: 'a', contentEn: 'b' }

      test('the id the page started from is passed on, with the admin', async () => {
        const save = jest.spyOn(service, 'saveDraft').mockResolvedValue({ id: 'v1', audience: 'RIDER' } as never)
        expect((await put({ ...texts, basedOnVersionId: 'version-3' })).status).toBe(200)
        expect(save).toHaveBeenCalledWith('RIDER', texts, null, 'admin-7', 'version-3')
      })

      test('null ("nothing was approved") is passed on as null, not dropped', async () => {
        const save = jest.spyOn(service, 'saveDraft').mockResolvedValue({ id: 'v1', audience: 'RIDER' } as never)
        expect((await put({ ...texts, basedOnVersionId: null })).status).toBe(200)
        expect(save).toHaveBeenCalledWith('RIDER', texts, null, 'admin-7', null)
      })

      test.each([5, true, ['version-3'], { id: 'version-3' }])(
        '%j is not text: 400, and nothing is saved',
        async (bad) => {
          const save = jest.spyOn(service, 'saveDraft')
          expect((await put({ ...texts, basedOnVersionId: bad })).status).toBe(400)
          expect(save).not.toHaveBeenCalled()
        }
      )

      test('a refused start (the service says conflict) answers 409', async () => {
        const { ConflictException } = await import('@nestjs/common')
        jest.spyOn(service, 'saveDraft').mockRejectedValue(new ConflictException('A newer version was approved'))
        expect((await put({ ...texts, basedOnVersionId: 'old' })).status).toBe(409)
      })
    })

    test('a first draft has no updatedAt, and is saved with null', async () => {
      const save = jest.spyOn(service, 'saveDraft').mockResolvedValue({ id: 'v1', audience: 'RIDER' } as never)
      await call('put', '/api/admin/v1/privacy-notices/RIDER/draft', EnumUserRole.ADMIN, {
        contentEl: 'a',
        contentEn: 'b',
      })
      expect(save).toHaveBeenCalledWith('RIDER', { contentEl: 'a', contentEn: 'b' }, null, 'admin-7', undefined)
    })

    test('a stale save answers 409', async () => {
      const { ConflictException } = await import('@nestjs/common')
      jest.spyOn(service, 'saveDraft').mockRejectedValue(new ConflictException('Someone else changed it'))
      const res = await call('put', '/api/admin/v1/privacy-notices/RIDER/draft', EnumUserRole.ADMIN, {
        contentEl: 'a',
        contentEn: 'b',
        updatedAt: '2026-12-17T10:00:00.000Z',
      })
      expect(res.status).toBe(409)
    })

    test('approving passes the draft, the updatedAt read, the tick and the signed in admin', async () => {
      const approve = jest.spyOn(service, 'approve').mockResolvedValue({ id: 'v1', audience: 'RIDER' } as never)
      const res = await call('post', '/api/admin/v1/privacy-notices/RIDER/approve', EnumUserRole.ADMIN, {
        draftId: 'v1',
        updatedAt: '2026-12-17T10:00:00.000Z',
        showAgain: true,
      })
      expect(res.status).toBe(200)
      expect(approve).toHaveBeenCalledWith(
        'RIDER',
        { draftId: 'v1', readUpdatedAt: new Date('2026-12-17T10:00:00.000Z'), showAgain: true },
        'admin-7'
      )
    })

    test('an approval that is refused for an empty marker answers 400 with the code and the marker', async () => {
      const { BadRequestException } = await import('@nestjs/common')
      jest.spyOn(service, 'approve').mockRejectedValue(
        new BadRequestException({
          statusCode: 400,
          message: 'm',
          code: 'NOTICE_MARKER_EMPTY',
          params: { marker: 'privacyEmail' },
        })
      )
      const res = await call('post', '/api/admin/v1/privacy-notices/RIDER/approve', EnumUserRole.ADMIN, {
        draftId: 'v1',
        updatedAt: '2026-12-17T10:00:00.000Z',
        showAgain: false,
      })
      expect(res.status).toBe(400)
      expect(res.body).toMatchObject({ code: 'NOTICE_MARKER_EMPTY', params: { marker: 'privacyEmail' } })
    })

    test('an audience that does not exist is 400 before the service is reached', async () => {
      const save = jest.spyOn(service, 'saveDraft')
      const res = await call('put', '/api/admin/v1/privacy-notices/ADMINS/draft', EnumUserRole.ADMIN, {
        contentEl: 'a',
        contentEn: 'b',
      })
      expect(res.status).toBe(400)
      expect(save).not.toHaveBeenCalled()
    })

    test('a body with the texts missing, or not text, is 400', async () => {
      const save = jest.spyOn(service, 'saveDraft')
      expect(
        (await call('put', '/api/admin/v1/privacy-notices/RIDER/draft', EnumUserRole.ADMIN, { contentEl: 'a' })).status
      ).toBe(400)
      expect(
        (
          await call('put', '/api/admin/v1/privacy-notices/RIDER/draft', EnumUserRole.ADMIN, {
            contentEl: 1,
            contentEn: [],
          })
        ).status
      ).toBe(400)
      expect(save).not.toHaveBeenCalled()
    })

    test('an approval without showAgain, or with a draft id missing, is 400', async () => {
      const approve = jest.spyOn(service, 'approve')
      const body = { draftId: 'v1', updatedAt: '2026-12-17T10:00:00.000Z' }
      expect((await call('post', '/api/admin/v1/privacy-notices/RIDER/approve', EnumUserRole.ADMIN, body)).status).toBe(
        400
      )
      expect(
        (
          await call('post', '/api/admin/v1/privacy-notices/RIDER/approve', EnumUserRole.ADMIN, {
            updatedAt: body.updatedAt,
            showAgain: false,
          })
        ).status
      ).toBe(400)
      expect(approve).not.toHaveBeenCalled()
    })

    test('the list is the three notices with their versions, the one readers see, showVersion and the markers', async () => {
      const approvedAt = new Date('2026-12-10T09:00:00.000Z')
      const row = (id: string, audience: string, at: Date | null) => ({
        id,
        audience,
        contentEl: 'Ελ',
        contentEn: 'En',
        createdAt: approvedAt,
        updatedAt: approvedAt,
        approvedAt: at,
        approvedByUserId: at ? 'admin-1' : null,
        showAgain: false,
        approvedBy: at ? { id: 'admin-1', email: 'maria@coop.gr', username: null, displayName: null } : null,
      })
      jest.spyOn(service, 'forAdmin').mockResolvedValue({
        notices: [
          {
            audience: 'RIDER',
            draft: row('d1', 'RIDER', null),
            versions: [row('v2', 'RIDER', approvedAt), row('v1', 'RIDER', approvedAt)],
            showVersion: 'v1',
          },
        ],
        markers: [{ name: 'privacyEmail', el: 'a@b.gr', en: 'a@b.gr' }],
      } as never)
      const res = await call('get', '/api/admin/v1/privacy-notices', EnumUserRole.ADMIN)
      expect(res.status).toBe(200)
      expect(res.body.notices[0]).toMatchObject({
        audience: 'RIDER',
        draft: { id: 'd1', approvedAt: null },
        published: { id: 'v2', approvedBy: 'maria@coop.gr' },
        showVersion: 'v1',
      })
      expect(res.body.notices[0].versions.map((v: { id: string }) => v.id)).toEqual(['v2', 'v1'])
      expect(res.body.markers).toEqual([{ name: 'privacyEmail', el: 'a@b.gr', en: 'a@b.gr' }])
    })
  })
})

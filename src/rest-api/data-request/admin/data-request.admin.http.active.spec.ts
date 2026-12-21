import 'reflect-metadata'
import { ConflictException, INestApplication, ValidationPipe } from '@nestjs/common'
import { APP_GUARD, HttpAdapterHost } from '@nestjs/core'
import { Test } from '@nestjs/testing'
import { EnumUserRole } from '@prisma/types'
import { NextFunction, Request, Response } from 'express'
import request from 'supertest'
import { DATA_REQUEST_SENTENCES } from 'src/domains/privacy/data-request-rules'
import { DataRequestService } from 'src/domains/privacy/data-request.service'
import { UserEntity } from 'src/domains/user/entities/user.entity'
import { HttpExceptionFilter } from 'src/filters/HttpExceptions.filter'
import { RolesGuard } from 'src/guards/roles.guard'
import { DataRequestAdminRestApiController } from './data-request.admin.rest-api.controller'

// Spec 0078 (AC-13 to AC-20, Security model): admin/v1/data-requests over HTTP, behind the app's real RolesGuard,
// the same pipe settings as main.ts and the real HttpExceptionFilter. "Only admins reach data-requests", and
// "Downloads are sent with Cache-Control: no-store". A missing or bad login is turned away earlier, by AuthMiddleware.
describe('admin/v1/data-requests over HTTP (spec 0078)', () => {
  let app: INestApplication
  // The real service, with its database stood in for by mocks: the refusals tested here come before any read.
  let service: DataRequestService
  const PDF = Buffer.from('%PDF-1.3 a copy')

  const ROUTES: [string, string][] = [
    ['get', '/api/admin/v1/data-requests'],
    ['get', '/api/admin/v1/data-requests/due'],
    ['post', '/api/admin/v1/data-requests'],
    ['get', '/api/admin/v1/data-requests/req-1'],
    ['post', '/api/admin/v1/data-requests/req-1/confirm-identity'],
    ['get', '/api/admin/v1/data-requests/req-1/export?format=pdf&language=el'],
    ['post', '/api/admin/v1/data-requests/req-1/erase'],
    ['post', '/api/admin/v1/data-requests/req-1/close'],
  ]

  beforeAll(async () => {
    service = new DataRequestService({} as never, {} as never, {} as never, {} as never, {} as never)
    const moduleRef = await Test.createTestingModule({
      controllers: [DataRequestAdminRestApiController],
      providers: [
        { provide: DataRequestService, useValue: service },
        { provide: APP_GUARD, useClass: RolesGuard },
      ],
    }).compile()
    app = moduleRef.createNestApplication()
    app.use((req: Request & { currentUser?: UserEntity }, _res: Response, next: NextFunction) => {
      const role = req.header('x-test-role') as EnumUserRole | undefined
      if (role) req.currentUser = new UserEntity({ id: 'admin-1', role: [role] } as never)
      next()
    })
    app.useGlobalPipes(new ValidationPipe({ transform: true, transformOptions: { enableImplicitConversion: true } }))
    const { httpAdapter } = app.get(HttpAdapterHost)
    app.useGlobalFilters(new HttpExceptionFilter(httpAdapter))
    await app.init()
  })

  afterEach(() => jest.restoreAllMocks())

  afterAll(async () => {
    await app.close()
  })

  const call = (method: string, path: string, role?: EnumUserRole) => {
    const http = request(app.getHttpServer())
    const sent = method === 'get' ? http.get(path) : http.post(path).send({})
    return role ? sent.set('x-test-role', role) : sent
  }

  describe('permission', () => {
    // Every method of the service, so a refused call is seen to have reached none of them.
    const spyAll = () =>
      (['list', 'countDue', 'open', 'details', 'confirmIdentity', 'copy', 'erase', 'close'] as const).map((name) =>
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

  describe('the download (AC-16)', () => {
    test('is an attachment with no name in its file name, never cached, sent byte for byte', async () => {
      const copy = jest.spyOn(service, 'copy').mockResolvedValue({
        body: PDF,
        contentType: 'application/pdf',
        filename: 'data-copy-customer-2026-12-17.pdf',
      })
      const res = await request(app.getHttpServer())
        .get('/api/admin/v1/data-requests/req-1/export?format=pdf&language=el')
        .set('x-test-role', EnumUserRole.ADMIN)
        .buffer(true)
        .parse((response, done) => {
          const chunks: Buffer[] = []
          response.on('data', (chunk: Buffer) => chunks.push(chunk))
          response.on('end', () => done(null, Buffer.concat(chunks)))
        })

      expect(res.status).toBe(200)
      expect(res.headers['content-type']).toMatch(/^application\/pdf/)
      expect(res.headers['content-disposition']).toBe('attachment; filename="data-copy-customer-2026-12-17.pdf"')
      expect(res.headers['cache-control']).toBe('no-store')
      expect(Buffer.compare(res.body as Buffer, PDF)).toBe(0)
      expect(copy).toHaveBeenCalledWith('req-1', 'pdf', 'el', 'admin-1')
    })

    test('the data file too is sent as a file to save, named .json, with no-store', async () => {
      // What the service answers for a data file (its own test pins it): a file, not a JSON answer.
      jest.spyOn(service, 'copy').mockResolvedValue({
        body: Buffer.from('{"subject":"RIDER"}'),
        contentType: 'application/octet-stream',
        filename: 'data-copy-rider-2026-12-17.json',
      })
      const res = await call('get', '/api/admin/v1/data-requests/req-1/export?format=json', EnumUserRole.ADMIN)
      expect(res.status).toBe(200)
      expect(res.headers['content-type']).toMatch(/^application\/octet-stream/)
      expect(res.headers['content-disposition']).toBe('attachment; filename="data-copy-rider-2026-12-17.json"')
      expect(res.headers['cache-control']).toBe('no-store')
    })

    test.each(['format=csv&language=el', 'format=pdf&language=fr', 'language=el', 'format=pdf&format=json'])(
      'a bad choice (%s) answers 400 with the code DATA_REQUEST_FORMAT',
      async (query) => {
        const res = await call('get', `/api/admin/v1/data-requests/req-1/export?${query}`, EnumUserRole.ADMIN)
        expect(res.status).toBe(400)
        expect(res.body.code).toBe('DATA_REQUEST_FORMAT')
      }
    )

    test('a request whose asker was not checked answers 409 with the code DATA_REQUEST_IDENTITY', async () => {
      jest.spyOn(service, 'copy').mockRejectedValue(new ConflictException(DATA_REQUEST_SENTENCES.identity))
      const res = await call('get', '/api/admin/v1/data-requests/req-1/export?format=pdf', EnumUserRole.ADMIN)
      expect(res.status).toBe(409)
      expect(res.body.code).toBe('DATA_REQUEST_IDENTITY')
      expect(res.headers['content-disposition']).toBeUndefined()
    })
  })

  describe('erase (AC-17)', () => {
    test.each([
      ['nothing', {}],
      ['the text "true"', { confirm: 'true' }],
      ['1', { confirm: 1 }],
      ['false', { confirm: false }],
    ])('a confirmation that is %s answers 400 with the code DATA_REQUEST_CONFIRM', async (_label, body) => {
      const res = await request(app.getHttpServer())
        .post('/api/admin/v1/data-requests/req-1/erase')
        .set('x-test-role', EnumUserRole.ADMIN)
        .send(body)
      expect(res.status).toBe(400)
      expect(res.body.code).toBe('DATA_REQUEST_CONFIRM')
    })

    test('confirm: true reaches the service as true, with the admin', async () => {
      const erase = jest.spyOn(service, 'erase').mockResolvedValue({ erased: 3, waiting: 1 })
      const res = await request(app.getHttpServer())
        .post('/api/admin/v1/data-requests/req-1/erase')
        .set('x-test-role', EnumUserRole.ADMIN)
        .send({ confirm: true })
      expect(res.status).toBe(200)
      expect(res.body).toEqual({ erased: 3, waiting: 1 })
      expect(erase).toHaveBeenCalledWith('req-1', true, 'admin-1')
    })

    test.each([
      ['riderActive', 'DATA_REQUEST_RIDER_ACTIVE'],
      ['restaurantOpen', 'DATA_REQUEST_RESTAURANT_OPEN'],
      ['notErasure', 'DATA_REQUEST_NOT_ERASURE'],
      ['closed', 'DATA_REQUEST_CLOSED'],
    ] as const)('a refusal (%s) reaches the admin app as 409 with the code %s', async (sentence, code) => {
      jest.spyOn(service, 'erase').mockRejectedValue(new ConflictException(DATA_REQUEST_SENTENCES[sentence]))
      const res = await call('post', '/api/admin/v1/data-requests/req-1/erase', EnumUserRole.ADMIN)
      expect(res.status).toBe(409)
      expect(res.body.code).toBe(code)
    })
  })

  describe('close (AC-20)', () => {
    test('an outcome that is no outcome answers 400 before the service is reached', async () => {
      const close = jest.spyOn(service, 'close')
      const res = await request(app.getHttpServer())
        .post('/api/admin/v1/data-requests/req-1/close')
        .set('x-test-role', EnumUserRole.ADMIN)
        .send({ outcome: 'FINISHED' })
      expect(res.status).toBe(400)
      expect(close).not.toHaveBeenCalled()
    })

    test('a refusal without its reason answers 400 with the code DATA_REQUEST_OUTCOME', async () => {
      const res = await request(app.getHttpServer())
        .post('/api/admin/v1/data-requests/req-1/close')
        .set('x-test-role', EnumUserRole.ADMIN)
        .send({ outcome: 'REFUSED' })
      expect(res.status).toBe(400)
      expect(res.body.code).toBe('DATA_REQUEST_OUTCOME')
    })
  })

  // Row 296 (b): the answer to the admin carries subjectErasedAt when the rider's or restaurant's name was already erased.
  describe('subjectErasedAt in details response (row 296)', () => {
    const baseRequest = {
      id: 'req-1',
      kind: 'ERASURE',
      phone: null,
      receivedAt: new Date('2026-12-10T00:00:00.000Z'),
      dueAt: new Date('2027-01-10T00:00:00.000Z'),
      identityConfirmedAt: new Date('2026-12-11T00:00:00.000Z'),
      status: 'OPEN',
      outcome: null,
      refusalReason: null,
      closedAt: null,
      closedByUserId: null,
      closedBy: null,
      createdAt: new Date('2026-12-10T00:00:00.000Z'),
    }

    test('returns subjectErasedAt for a rider or restaurant whose name was already erased, and null otherwise', async () => {
      const erasedAt = new Date('2026-06-01T02:40:00.000Z')
      const detailsSpy = jest.spyOn(service, 'details')

      detailsSpy.mockResolvedValueOnce({
        request: {
          ...baseRequest,
          subjectKind: 'RIDER',
          courierId: 'c-1',
          partnerId: null,
          courier: { id: 'c-1', firstName: 'Πρώην διανομέας', lastName: '', deactivatedAt: erasedAt, personalErasedAt: erasedAt },
          partner: null,
        } as never,
        actions: [],
        matches: null,
        blocked: [],
        records: { erased: 0, waiting: 0 },
      })
      const riderRes = await call('get', '/api/admin/v1/data-requests/req-1', EnumUserRole.ADMIN)
      expect(riderRes.status).toBe(200)
      expect(riderRes.body.request.subjectErasedAt).toBe(erasedAt.toISOString())

      detailsSpy.mockResolvedValueOnce({
        request: {
          ...baseRequest,
          subjectKind: 'RESTAURANT',
          courierId: null,
          partnerId: 'p-1',
          courier: null,
          partner: { id: 'p-1', name: 'Πρώην κατάστημα', disabledAt: erasedAt, personalErasedAt: erasedAt },
        } as never,
        actions: [],
        matches: null,
        blocked: [],
        records: { erased: 0, waiting: 0 },
      })
      const partnerRes = await call('get', '/api/admin/v1/data-requests/req-1', EnumUserRole.ADMIN)
      expect(partnerRes.status).toBe(200)
      expect(partnerRes.body.request.subjectErasedAt).toBe(erasedAt.toISOString())

      detailsSpy.mockResolvedValueOnce({
        request: {
          ...baseRequest,
          subjectKind: 'RESTAURANT',
          courierId: null,
          partnerId: 'p-2',
          courier: null,
          partner: { id: 'p-2', name: 'Nosh', disabledAt: erasedAt, personalErasedAt: null },
        } as never,
        actions: [],
        matches: null,
        blocked: [],
        records: { erased: 0, waiting: 0 },
      })
      const activeNameRes = await call('get', '/api/admin/v1/data-requests/req-1', EnumUserRole.ADMIN)
      expect(activeNameRes.status).toBe(200)
      expect(activeNameRes.body.request.subjectErasedAt).toBeNull()
    })
  })
})

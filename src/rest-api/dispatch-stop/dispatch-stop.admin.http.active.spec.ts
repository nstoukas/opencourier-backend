import 'reflect-metadata'
import { INestApplication, ValidationPipe } from '@nestjs/common'
import { HttpAdapterHost } from '@nestjs/core'
import { Test, TestingModule } from '@nestjs/testing'
import { DispatchStop, EnumDispatchStopReason } from '@prisma/types'
import { NextFunction, Request, Response } from 'express'
import request from 'supertest'
import { DISPATCH_STOP_REASON_TEXT_LENGTH_MESSAGE } from 'src/domains/dispatch-stop/dispatch-stop-time'
import { HttpExceptionFilter } from 'src/filters/HttpExceptions.filter'
import { el } from 'src/localization/el'
import { en } from 'src/localization/en'
import { codeForSentence, ERROR_SENTENCE_CODES } from 'src/localization/error-sentences'
import { DispatchStopService } from 'src/services/dispatch-stop/dispatch-stop.service'
import { DispatchStopAdminRestApiController } from './admin/dispatch-stop.admin.rest-api.controller'

// Row 263: POST admin/v1/dispatch-stops takes an optional written reason. These go over HTTP through the same
// global ValidationPipe as src/main.ts, the real DispatchStopService (its repositories stubbed) and the real
// HttpExceptionFilter, so a refusal is seen with the code the admin's screen reads.
describe('POST admin/v1/dispatch-stops with a written reason (Row 263)', () => {
  let app: INestApplication
  let mockDispatchStopRepository: { createIfNoOverlap: jest.Mock; findById: jest.Mock; markStarted: jest.Mock }

  const adminUserId = 'admin-263'
  const url = '/api/admin/v1/dispatch-stops'

  function createdStop(reasonText: string | null): DispatchStop {
    const now = new Date()
    return {
      id: 'stop-http-263',
      reason: EnumDispatchStopReason.OTHER,
      reasonText,
      startsAt: now,
      endsAt: null,
      startedAt: now, // already started, so the inline start work does nothing more
      endedAt: null,
      cancelledAt: null,
      createdByUserId: adminUserId,
      createdAt: now,
      endedByUserId: null,
      cancelledByUserId: null,
      endWorkDoneAt: null,
    }
  }

  beforeAll(async () => {
    mockDispatchStopRepository = {
      createIfNoOverlap: jest.fn(),
      findById: jest.fn(),
      markStarted: jest.fn().mockResolvedValue(true),
    }
    const service = new DispatchStopService(
      mockDispatchStopRepository as any,
      {} as any,
      {} as any,
      {} as any,
      // app.init() runs onModuleInit, which schedules the minute tick.
      { addRepeatableJob: jest.fn().mockResolvedValue(undefined) } as any,
      { registerTaskHandler: jest.fn() } as any,
      { stopped: jest.fn().mockResolvedValue(0), restarted: jest.fn().mockResolvedValue(0) } as any
    )

    const moduleRef: TestingModule = await Test.createTestingModule({
      controllers: [DispatchStopAdminRestApiController],
      providers: [{ provide: DispatchStopService, useValue: service }],
    }).compile()

    app = moduleRef.createNestApplication()
    // @CurrentUser() reads req.currentUser, which AuthMiddleware attaches in production.
    app.use((req: Request & { currentUser?: unknown }, _res: Response, next: NextFunction) => {
      req.currentUser = { id: adminUserId }
      next()
    })
    // The same pipe options as src/main.ts.
    app.useGlobalPipes(new ValidationPipe({ transform: true, transformOptions: { enableImplicitConversion: true } }))
    const { httpAdapter } = app.get(HttpAdapterHost)
    app.useGlobalFilters(new HttpExceptionFilter(httpAdapter))
    await app.init()
  })

  beforeEach(() => {
    jest.clearAllMocks()
    mockDispatchStopRepository.createIfNoOverlap.mockImplementation(async (data: { reasonText?: string | null }) =>
      createdStop(data.reasonText ?? null)
    )
    mockDispatchStopRepository.findById.mockImplementation(async () =>
      createdStop(mockDispatchStopRepository.createIfNoOverlap.mock.calls[0]?.[0]?.reasonText ?? null)
    )
  })

  afterAll(async () => {
    await app.close()
  })

  test('a written reason arrives, is stored trimmed and on one line, and comes back on the stop', async () => {
    const res = await request(app.getHttpServer())
      .post(url)
      .send({ reason: 'OTHER', reasonText: '  Road closed\n at the port  ' })

    expect(res.status).toBe(201)
    expect(mockDispatchStopRepository.createIfNoOverlap).toHaveBeenCalledWith(
      expect.objectContaining({ reason: EnumDispatchStopReason.OTHER, reasonText: 'Road closed at the port' }),
      { stopNow: true }
    )
    expect(res.body.reasonText).toBe('Road closed at the port')
  })

  test('a body without reasonText passes and stores null', async () => {
    const res = await request(app.getHttpServer()).post(url).send({ reason: 'HEAT' })

    expect(res.status).toBe(201)
    expect(mockDispatchStopRepository.createIfNoOverlap.mock.calls[0][0].reasonText).toBeNull()
  })

  test('reasonText: null passes and stores null', async () => {
    const res = await request(app.getHttpServer()).post(url).send({ reason: 'STORM', reasonText: null })

    expect(res.status).toBe(201)
    expect(mockDispatchStopRepository.createIfNoOverlap.mock.calls[0][0].reasonText).toBeNull()
  })

  test('reasonText sent as a number is refused with 400 and nothing is written', async () => {
    const res = await request(app.getHttpServer()).post(url).send({ reason: 'OTHER', reasonText: 123 })

    expect(res.status).toBe(400)
    expect(mockDispatchStopRepository.createIfNoOverlap).not.toHaveBeenCalled()
  })

  test('141 characters are refused with 400 and code DISPATCH_STOP_REASON_TEXT_LENGTH, and nothing is written', async () => {
    const res = await request(app.getHttpServer())
      .post(url)
      .send({ reason: 'OTHER', reasonText: 'x'.repeat(141) })

    expect(res.status).toBe(400)
    expect(res.body.code).toBe('DISPATCH_STOP_REASON_TEXT_LENGTH')
    expect(res.body.message).toBe('Write the reason in 140 characters or fewer.')
    expect(mockDispatchStopRepository.createIfNoOverlap).not.toHaveBeenCalled()
  })

  test('140 characters are accepted', async () => {
    const res = await request(app.getHttpServer())
      .post(url)
      .send({ reason: 'OTHER', reasonText: 'x'.repeat(140) })

    expect(res.status).toBe(201)
    expect(mockDispatchStopRepository.createIfNoOverlap.mock.calls[0][0].reasonText).toBe('x'.repeat(140))
  })

  test('the refusal sentence is mapped to its code in error-sentences.ts and worded in en and in Greek in el', () => {
    const code = 'DISPATCH_STOP_REASON_TEXT_LENGTH'
    expect(ERROR_SENTENCE_CODES).toContainEqual([DISPATCH_STOP_REASON_TEXT_LENGTH_MESSAGE, code])
    expect(codeForSentence(DISPATCH_STOP_REASON_TEXT_LENGTH_MESSAGE)).toBe(code)
    expect((en.server.error as Record<string, string>)[code]).toBe(DISPATCH_STOP_REASON_TEXT_LENGTH_MESSAGE)
    const greek = (el.server.error as Record<string, string>)[code]
    expect(greek).toBeTruthy()
    expect(greek).not.toBe(DISPATCH_STOP_REASON_TEXT_LENGTH_MESSAGE)
    expect(greek).toMatch(/[Α-Ωα-ωΆ-Ώά-ώ]/)
    expect(greek).not.toMatch(/[A-Za-z]/)
    expect(greek).toContain('140')
  })
})

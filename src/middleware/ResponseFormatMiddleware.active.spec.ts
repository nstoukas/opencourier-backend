import 'reflect-metadata'
import { Controller, Get, INestApplication, MiddlewareConsumer, Module, NestModule } from '@nestjs/common'
import { HttpAdapterHost } from '@nestjs/core'
import { Test } from '@nestjs/testing'
import request from 'supertest'
import { ResponseFormatMiddleware } from './ResponseFormatMiddleware'
import { Request, Response } from 'express'
import { HttpExceptionFilter } from 'src/filters/HttpExceptions.filter'
import { FINISH_ALREADY_MOVED_MESSAGE, FinishAlreadyMovedException } from 'src/errors'

// Minimal Nest controller + module that mounts ResponseFormatMiddleware the same way AppModule does.
@Controller('test-format')
class TestFormatController {
  @Get('finish-already-moved-true')
  throwFinishAlreadyMovedTrue() {
    throw new FinishAlreadyMovedException(true)
  }

  @Get('finish-already-moved-false')
  throwFinishAlreadyMovedFalse() {
    throw new FinishAlreadyMovedException(false)
  }
}

@Module({
  controllers: [TestFormatController],
})
class TestFormatModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(ResponseFormatMiddleware).forRoutes('*')
  }
}

describe('ResponseFormatMiddleware (AC-4, AC-9, Decision 26.2)', () => {
  let middleware: ResponseFormatMiddleware

  beforeEach(() => {
    middleware = new ResponseFormatMiddleware()
  })

  it('passes conflictingCustomerId through when error body has one', () => {
    const req = {} as Request
    let responseBody: any
    const res = {
      statusCode: 409,
      json: function (body: any) {
        responseBody = body
      },
    } as unknown as Response

    const next = jest.fn()
    middleware.use(req, res, next)
    expect(next).toHaveBeenCalled()

    // Trigger intercepted json method on error with conflictingCustomerId
    res.json({
      code: 'UNIQUE_CONSTRAINT',
      message: 'Another saved customer has this phone',
      conflictingCustomerId: 'cust-clash-123',
      extraSecretData: 'leaked-password',
    })

    expect(responseBody).toEqual({
      error: true,
      result: [
        {
          code: 'UNIQUE_CONSTRAINT',
          message: 'Another saved customer has this phone',
          statusCode: 409,
          conflictingCustomerId: 'cust-clash-123',
        },
      ],
    })
    // Ensure no unknown/extra fields leak
    expect(responseBody.result[0].extraSecretData).toBeUndefined()
  })

  // Spec 0036, AC-6 wire: ResponseFormatMiddleware keeps alreadyBilled (an array) on an error body
  it('passes alreadyBilled array through on an error body', () => {
    const req = {} as Request
    let responseBody: any
    const res = {
      statusCode: 409,
      json: function (body: any) {
        responseBody = body
      },
    } as unknown as Response

    const next = jest.fn()
    middleware.use(req, res, next)
    expect(next).toHaveBeenCalled()

    res.json({
      code: 'UNIQUE_CONSTRAINT',
      message: 'Some of these charges are already billed.',
      alreadyBilled: ['charge-1', 'charge-2'],
      extraSecretData: 'do-not-leak',
    })

    expect(responseBody).toEqual({
      error: true,
      result: [
        {
          code: 'UNIQUE_CONSTRAINT',
          message: 'Some of these charges are already billed.',
          statusCode: 409,
          alreadyBilled: ['charge-1', 'charge-2'],
        },
      ],
    })
    expect(responseBody.result[0].extraSecretData).toBeUndefined()
  })

  it('does not add alreadyBilled when absent or not an array', () => {
    const req = {} as Request
    let responseBody: any
    const res = {
      statusCode: 409,
      json: function (body: any) {
        responseBody = body
      },
    } as unknown as Response

    middleware.use(req, res, () => {})

    // Non-array alreadyBilled should not be passed through
    res.json({
      code: 'UNIQUE_CONSTRAINT',
      message: 'Error without array alreadyBilled',
      alreadyBilled: 'not-an-array',
    })

    expect(responseBody.result[0].alreadyBilled).toBeUndefined()
  })

  it('does not add conflictingCustomerId or extra fields when error does not have conflictingCustomerId', () => {
    const req = {} as Request
    let responseBody: any
    const res = {
      statusCode: 404,
      json: function (body: any) {
        responseBody = body
      },
    } as unknown as Response

    middleware.use(req, res, () => {})

    res.json({
      code: 'NOT_FOUND',
      message: 'Saved customer not found',
      unexpectedField: 'do-not-leak',
    })

    expect(responseBody).toEqual({
      error: true,
      result: [
        {
          code: 'NOT_FOUND',
          message: 'Saved customer not found',
          statusCode: 404,
        },
      ],
    })
    expect(responseBody.result[0].conflictingCustomerId).toBeUndefined()
    expect(responseBody.result[0].unexpectedField).toBeUndefined()
  })

  // Spec 0054 (AC-6, decision 47.45): ResponseFormatMiddleware passes params through on an error body
  it('passes params object through on an error body (AC-6)', () => {
    const req = {} as Request
    let responseBody: any
    const res = {
      statusCode: 409,
      json: function (body: any) {
        responseBody = body
      },
    } as unknown as Response

    const next = jest.fn()
    middleware.use(req, res, next)
    expect(next).toHaveBeenCalled()

    res.json({
      code: 'LEAVE_TOO_SOON',
      message: 'Wait at least 10 minutes before leaving',
      params: { minutes: 10 },
      extraSecretData: 'do-not-leak',
    })

    expect(responseBody).toEqual({
      error: true,
      result: [
        {
          code: 'LEAVE_TOO_SOON',
          message: 'Wait at least 10 minutes before leaving',
          statusCode: 409,
          params: { minutes: 10 },
        },
      ],
    })
    expect(responseBody.result[0].extraSecretData).toBeUndefined()
  })

  it('does not add params when absent or not an object', () => {
    const req = {} as Request
    let responseBody: any
    const res = {
      statusCode: 409,
      json: function (body: any) {
        responseBody = body
      },
    } as unknown as Response

    middleware.use(req, res, () => {})

    res.json({
      code: 'LEAVE_TOO_SOON',
      message: 'Wait at least 10 minutes before leaving',
      params: 'not-an-object',
    })

    expect(responseBody.result[0].params).toBeUndefined()
  })

  it('wraps successful response in { error: false, result: data }', () => {
    const req = {} as Request
    let responseBody: any
    const res = {
      statusCode: 200,
      json: function (body: any) {
        responseBody = body
      },
    } as unknown as Response

    middleware.use(req, res, () => {})

    res.json({ id: 'cust-1', name: 'Nikos' })

    expect(responseBody).toEqual({
      error: false,
      result: { id: 'cust-1', name: 'Nikos' },
    })
  })

  // Spec 0055 (AC-7): a 409 FINISH_ALREADY_MOVED body carries riderSetOffline so adminweb can tell the dispatcher
  // whether the rider was already set Offline before the lost race.
  it.each([true, false])('keeps boolean riderSetOffline (%s) in result[0] on a 409 body', (riderSetOffline) => {
    const req = {} as Request
    let responseBody: any
    const res = {
      statusCode: 409,
      json: function (body: any) {
        responseBody = body
      },
    } as unknown as Response

    const next = jest.fn()
    middleware.use(req, res, next)
    expect(next).toHaveBeenCalled()

    res.json({
      code: 'FINISH_ALREADY_MOVED',
      message: FINISH_ALREADY_MOVED_MESSAGE,
      riderSetOffline,
      extraSecretData: 'do-not-leak',
    })

    expect(responseBody).toEqual({
      error: true,
      result: [
        {
          code: 'FINISH_ALREADY_MOVED',
          message: FINISH_ALREADY_MOVED_MESSAGE,
          statusCode: 409,
          riderSetOffline,
        },
      ],
    })
    expect(responseBody.result[0].extraSecretData).toBeUndefined()
  })

  it('adds no riderSetOffline property when the error body omits it', () => {
    const req = {} as Request
    let responseBody: any
    const res = {
      statusCode: 409,
      json: function (body: any) {
        responseBody = body
      },
    } as unknown as Response

    middleware.use(req, res, () => {})

    res.json({
      code: 'FINISH_NOT_AFTER_PICKUP',
      message: 'This delivery can only be finished after pickup.',
    })

    expect(responseBody).toEqual({
      error: true,
      result: [
        {
          code: 'FINISH_NOT_AFTER_PICKUP',
          message: 'This delivery can only be finished after pickup.',
          statusCode: 409,
        },
      ],
    })
    expect('riderSetOffline' in responseBody.result[0]).toBe(false)
  })

  it.each(['true', 'false', 1, 0, null, { offline: true }])(
    'does not forward non-boolean riderSetOffline (%j)',
    (riderSetOffline) => {
      const req = {} as Request
      let responseBody: any
      const res = {
        statusCode: 409,
        json: function (body: any) {
          responseBody = body
        },
      } as unknown as Response

      middleware.use(req, res, () => {})

      res.json({
        code: 'FINISH_ALREADY_MOVED',
        message: FINISH_ALREADY_MOVED_MESSAGE,
        riderSetOffline,
      })

      expect(responseBody.result[0].riderSetOffline).toBeUndefined()
      expect('riderSetOffline' in responseBody.result[0]).toBe(false)
    }
  )

  // HTTP-level integration: mounts BOTH HttpExceptionFilter (as main.ts does) and ResponseFormatMiddleware
  // (as app.module.ts does), catching any mismatch between what the filter emits and what the middleware keeps.
  describe('HTTP pipeline with HttpExceptionFilter and ResponseFormatMiddleware (Spec 0055, AC-7)', () => {
    let app: INestApplication

    beforeAll(async () => {
      const moduleRef = await Test.createTestingModule({
        imports: [TestFormatModule],
      }).compile()

      app = moduleRef.createNestApplication()
      const { httpAdapter } = app.get(HttpAdapterHost)
      app.useGlobalFilters(new HttpExceptionFilter(httpAdapter))
      await app.init()
    })

    afterAll(async () => {
      await app.close()
    })

    it('preserves code FINISH_ALREADY_MOVED and riderSetOffline true in result[0]', async () => {
      const res = await request(app.getHttpServer()).get('/test-format/finish-already-moved-true')

      expect(res.status).toBe(409)
      expect(res.body).toEqual({
        error: true,
        result: [
          {
            code: 'FINISH_ALREADY_MOVED',
            message: FINISH_ALREADY_MOVED_MESSAGE,
            statusCode: 409,
            riderSetOffline: true,
          },
        ],
      })
    })

    it('preserves code FINISH_ALREADY_MOVED and riderSetOffline false in result[0]', async () => {
      const res = await request(app.getHttpServer()).get('/test-format/finish-already-moved-false')

      expect(res.status).toBe(409)
      expect(res.body).toEqual({
        error: true,
        result: [
          {
            code: 'FINISH_ALREADY_MOVED',
            message: FINISH_ALREADY_MOVED_MESSAGE,
            statusCode: 409,
            riderSetOffline: false,
          },
        ],
      })
    })
  })
})

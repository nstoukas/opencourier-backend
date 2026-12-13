import 'reflect-metadata'
import { HttpException, INestApplication } from '@nestjs/common'
import { HttpAdapterHost } from '@nestjs/core'
import { Test, TestingModule } from '@nestjs/testing'
import { EnumDispatchStopReason, EnumDistanceUnit } from '@prisma/types'
import { NextFunction, Request, Response } from 'express'
import request from 'supertest'
import { QUOTE_NO_COURIER_SENTENCE, QUOTE_OUTSIDE_AREA_SENTENCE } from 'src/domains/delivery-quote/quote-refusals'
import { PartnerEntity } from 'src/domains/partner/entities/partner.entity'
import { HttpExceptionFilter } from 'src/filters/HttpExceptions.filter'
import { UnknownErrorsFilter } from 'src/filters/UnknownErrors.filter'
import { el } from 'src/localization/el'
import { en } from 'src/localization/en'
import { codeForSentence, ERROR_SENTENCE_CODES } from 'src/localization/error-sentences'
import { DeliveryQuotePartnerRestApiController } from './delivery-quote.partner.rest-api.controller'
import {
  DeliveryQuoteCreationFailureReason,
  DeliveryQuotePartnerRestApiService,
} from './delivery-quote.partner.rest-api.service'

// Row 251: partner quote refusals must arrive through HttpExceptionFilter with specific codes
// worded in both English and Greek, so Greek restaurant screens never show plain English sentences.
describe('DeliveryQuotePartnerRestApiController refusals through HttpExceptionFilter (Row 251)', () => {
  let app: INestApplication
  let mockService: { create: jest.Mock; getByIdOrThrow: jest.Mock }

  const mockPartner = new PartnerEntity({
    id: 'partner-volos-1',
    name: 'To Steki',
  } as PartnerEntity)

  const quotePayload = {
    pickupAddress: { street: 'Iasonos 1', city: 'Volos' },
    pickupLatitude: 39.362,
    pickupLongitude: 22.945,
    dropoffAddress: { street: 'Dimitriadis 2', city: 'Volos' },
    dropoffLatitude: 39.365,
    dropoffLongitude: 22.948,
    pickupPhoneNumber: '+302421012345',
    dropoffPhoneNumber: '+306912345678',
  }

  beforeAll(async () => {
    mockService = {
      create: jest.fn(),
      getByIdOrThrow: jest.fn(),
    }

    // Mount only the controller with a stubbed service and the real global HttpExceptionFilter.
    const moduleRef: TestingModule = await Test.createTestingModule({
      controllers: [DeliveryQuotePartnerRestApiController],
      providers: [{ provide: DeliveryQuotePartnerRestApiService, useValue: mockService }],
    }).compile()

    app = moduleRef.createNestApplication()
    // @CurrentUserPartner() reads req.currentPartner, which AuthMiddleware attaches in production.
    app.use((req: Request & { currentPartner?: PartnerEntity }, _res: Response, next: NextFunction) => {
      req.currentPartner = mockPartner
      next()
    })
    const { httpAdapter } = app.get(HttpAdapterHost)
    // Register in main.ts order: UnknownErrorsFilter first, HttpExceptionFilter second, so HTTP
    // exceptions keep their coded body and plain Errors answer 500 without leaking text.
    app.useGlobalFilters(new UnknownErrorsFilter(), new HttpExceptionFilter(httpAdapter))
    await app.init()
  })

  beforeEach(() => {
    jest.clearAllMocks()
  })

  afterAll(async () => {
    await app.close()
  })

  test('answers 201 with the quote DTO on the happy path', async () => {
    const now = new Date('2026-12-11T10:00:00.000Z')
    const expiresAt = new Date('2026-12-11T10:15:00.000Z')
    mockService.create.mockResolvedValue({
      deliveryQuote: {
        id: 'quote-101',
        quoteRangeFrom: 300,
        quoteRangeTo: 300,
        currency: 'EUR',
        duration: 12,
        distance: 2.1,
        distanceUnit: EnumDistanceUnit.KILOMETERS,
        orderTotalValue: null,
        expiresAt,
        pickupPhoneNumber: '+302421012345',
        pickupName: 'To Steki',
        pickupReadyAt: null,
        pickupDeadlineAt: null,
        dropoffPhoneNumber: '+306912345678',
        dropoffName: 'Maria',
        dropoffReadyAt: null,
        dropoffEta: null,
        dropoffDeadlineAt: null,
        createdAt: now,
      },
    })

    const res = await request(app.getHttpServer()).post('/api/partner/v1/delivery-quotes').send(quotePayload)

    expect(res.status).toBe(201)
    expect(res.body.id).toBe('quote-101')
    expect(res.body.quoteRangeFrom).toBe(300)
    expect(res.body.currency).toBe('EUR')
  })

  test('answers 503 with code QUOTE_OUTSIDE_AREA when pickup or dropoff is outside the service area', async () => {
    mockService.create.mockResolvedValue({
      deliveryQuote: null,
      failureReason: DeliveryQuoteCreationFailureReason.OUTSIDE_SERVICE_AREA,
    })

    const res = await request(app.getHttpServer()).post('/api/partner/v1/delivery-quotes').send(quotePayload)

    expect(res.status).toBe(503)
    expect(res.body).toEqual({
      statusCode: 503,
      error: 'Service Unavailable',
      message: QUOTE_OUTSIDE_AREA_SENTENCE,
      code: 'QUOTE_OUTSIDE_AREA',
    })
  })

  test('answers 503 with code QUOTE_NO_COURIER when no courier is available', async () => {
    mockService.create.mockResolvedValue({
      deliveryQuote: null,
      failureReason: DeliveryQuoteCreationFailureReason.NO_AVAILABLE_COURIERS,
    })

    const res = await request(app.getHttpServer()).post('/api/partner/v1/delivery-quotes').send(quotePayload)

    expect(res.status).toBe(503)
    expect(res.body).toEqual({
      statusCode: 503,
      error: 'Service Unavailable',
      message: QUOTE_NO_COURIER_SENTENCE,
      code: 'QUOTE_NO_COURIER',
    })
  })

  test('answers 503 with code QUOTE_NO_COURIER when deliveryQuote is null with no explicit failureReason', async () => {
    mockService.create.mockResolvedValue({
      deliveryQuote: null,
    })

    const res = await request(app.getHttpServer()).post('/api/partner/v1/delivery-quotes').send(quotePayload)

    expect(res.status).toBe(503)
    expect(res.body).toEqual({
      statusCode: 503,
      error: 'Service Unavailable',
      message: QUOTE_NO_COURIER_SENTENCE,
      code: 'QUOTE_NO_COURIER',
    })
  })

  test('answers 409 preserving coded sentence code and params when partner is not accepting', async () => {
    mockService.create.mockResolvedValue({
      deliveryQuote: null,
      failureReason: DeliveryQuoteCreationFailureReason.PARTNER_NOT_ACCEPTING,
      failureMessage: 'The co-op has disabled this restaurant: Pending paperwork',
      failureSentence: {
        code: 'PARTNER_DISABLED',
        params: { reason: 'Pending paperwork' },
        message: 'The co-op has disabled this restaurant: Pending paperwork',
      },
    })

    const res = await request(app.getHttpServer()).post('/api/partner/v1/delivery-quotes').send(quotePayload)

    expect(res.status).toBe(409)
    expect(res.body).toEqual({
      statusCode: 409,
      code: 'PARTNER_DISABLED',
      params: { reason: 'Pending paperwork' },
      message: 'The co-op has disabled this restaurant: Pending paperwork',
    })
  })

  test('answers 503 preserving coded sentence code and params when dispatch is stopped', async () => {
    const until = '2026-12-11T15:00:00.000Z'
    mockService.create.mockResolvedValue({
      deliveryQuote: null,
      failureReason: DeliveryQuoteCreationFailureReason.DISPATCH_STOPPED,
      failureMessage: 'Delivery is stopped until 17:00 (heat).',
      failureSentence: {
        code: 'DISPATCH_STOPPED_RESTAURANT',
        params: { reason: EnumDispatchStopReason.HEAT, until },
        message: 'Delivery is stopped until 17:00 (heat).',
      },
    })

    const res = await request(app.getHttpServer()).post('/api/partner/v1/delivery-quotes').send(quotePayload)

    expect(res.status).toBe(503)
    expect(res.body).toEqual({
      statusCode: 503,
      code: 'DISPATCH_STOPPED_RESTAURANT',
      params: { reason: EnumDispatchStopReason.HEAT, until },
      message: 'Delivery is stopped until 17:00 (heat).',
    })
  })

  test('maps both quote refusal constants in error-sentences.ts and words them in en and el', () => {
    const cases = [
      [QUOTE_OUTSIDE_AREA_SENTENCE, 'QUOTE_OUTSIDE_AREA'],
      [QUOTE_NO_COURIER_SENTENCE, 'QUOTE_NO_COURIER'],
    ] as const

    for (const [sentence, code] of cases) {
      expect(ERROR_SENTENCE_CODES).toContainEqual([sentence, code])
      expect(codeForSentence(sentence)).toBe(code)
      expect(en.server.error[code]).toBe(sentence)
      expect(el.server.error[code].trim().length).toBeGreaterThan(0)
      expect(el.server.error[code]).not.toBe(sentence)
      expect(el.server.error[code]).toMatch(/[Α-Ωα-ωΆ-Ώά-ώ]/)
    }
  })

  // Row 252: the two plain-English fallbacks (`?? 'English'`) for PARTNER_NOT_ACCEPTING and
  // DISPATCH_STOPPED are gone; a broken service result missing its sentence throws a plain Error (500).
  describe('missing failureSentence fails as a plain Error / 500, never plain English (Row 252)', () => {
    test('PARTNER_NOT_ACCEPTING without failureSentence throws a plain Error directly and answers 500 over HTTP', async () => {
      const controller = app.get(DeliveryQuotePartnerRestApiController)
      mockService.create.mockResolvedValue({
        deliveryQuote: null,
        failureReason: DeliveryQuoteCreationFailureReason.PARTNER_NOT_ACCEPTING,
        failureMessage: 'This restaurant is not taking orders.',
      })

      let caught: unknown
      try {
        await controller.createDeliveryQuote(quotePayload as any, mockPartner)
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(Error)
      expect(caught).not.toBeInstanceOf(HttpException)

      const res = await request(app.getHttpServer()).post('/api/partner/v1/delivery-quotes').send(quotePayload)
      expect(res.status).toBe(500)
      expect(res.body).toEqual({
        statusCode: 500,
        message: 'Internal server error',
      })
    })

    test('DISPATCH_STOPPED without failureSentence throws a plain Error directly and answers 500 over HTTP', async () => {
      const controller = app.get(DeliveryQuotePartnerRestApiController)
      mockService.create.mockResolvedValue({
        deliveryQuote: null,
        failureReason: DeliveryQuoteCreationFailureReason.DISPATCH_STOPPED,
        failureMessage: 'Delivery is stopped.',
      })

      let caught: unknown
      try {
        await controller.createDeliveryQuote(quotePayload as any, mockPartner)
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(Error)
      expect(caught).not.toBeInstanceOf(HttpException)

      const res = await request(app.getHttpServer()).post('/api/partner/v1/delivery-quotes').send(quotePayload)
      expect(res.status).toBe(500)
      expect(res.body).toEqual({
        statusCode: 500,
        message: 'Internal server error',
      })
    })

    test('also throws a plain Error / 500 when both failureSentence and failureMessage are omitted', async () => {
      const controller = app.get(DeliveryQuotePartnerRestApiController)

      for (const failureReason of [
        DeliveryQuoteCreationFailureReason.PARTNER_NOT_ACCEPTING,
        DeliveryQuoteCreationFailureReason.DISPATCH_STOPPED,
      ]) {
        mockService.create.mockResolvedValue({
          deliveryQuote: null,
          failureReason,
        })

        let caught: unknown
        try {
          await controller.createDeliveryQuote(quotePayload as any, mockPartner)
        } catch (error) {
          caught = error
        }
        expect(caught).toBeInstanceOf(Error)
        expect(caught).not.toBeInstanceOf(HttpException)

        const res = await request(app.getHttpServer()).post('/api/partner/v1/delivery-quotes').send(quotePayload)
        expect(res.status).toBe(500)
        expect(res.body).toEqual({
          statusCode: 500,
          message: 'Internal server error',
        })
      }
    })
  })
})

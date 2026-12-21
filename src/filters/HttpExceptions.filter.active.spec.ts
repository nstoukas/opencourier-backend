import 'reflect-metadata'
import {
  ArgumentsHost,
  BadRequestException,
  ConflictException,
  Controller,
  Get,
  HttpException,
  HttpStatus,
  INestApplication,
  InternalServerErrorException,
} from '@nestjs/common'
import { Test, TestingModule } from '@nestjs/testing'
import { HttpAdapterHost } from '@nestjs/core'
import { Response } from 'express'
import request from 'supertest'
import { HttpExceptionFilter } from './HttpExceptions.filter'
import {
  ADMIN_REASON_ONLY_ON_CANCEL_MESSAGE,
  ADMIN_REJECTED_REFUSED_MESSAGE,
  ADMIN_STEP_NEEDS_RIDER_MESSAGE,
  ApiException,
  CantUpdateDeliveryStatusError,
  COURIER_EMAIL_TAKEN_MESSAGE,
  COURIER_PHONE_TAKEN_MESSAGE,
  CourierEmailTakenException,
  CourierPhoneTakenException,
  DeliveryNotFoundException,
  DeliveryOlderThanHistoryException,
  ErrorCode,
  FINISH_ALREADY_MOVED_MESSAGE,
  FINISH_FAILED_MESSAGE,
  FINISH_NO_RIDER_MESSAGE,
  FINISH_NOT_AFTER_PICKUP_MESSAGE,
  FINISH_TIME_OUT_OF_RANGE_MESSAGE,
  FinishAlreadyMovedException,
  NotFoundException,
  OFFER_HAS_ENDED_MESSAGE,
  OFFER_NOT_OPEN_SENTENCE,
  PartnerChargesAlreadyBilledException,
  SAVED_CUSTOMER_PHONE_CLASH_MESSAGE,
  SavedCustomerPhoneClashException,
} from '../errors'
import { Prisma } from '@prisma/types'
import { refusalBody } from 'src/localization/coded-sentence'
import { RIDER_DEACTIVATED_SENTENCE, RIDER_OFFLINE_SENTENCE } from 'src/domains/courier/account-upkeep'
import { RESTAURANT_NEEDS_EMAIL_SENTENCE } from 'src/domains/partner/partner-availability'
import { CUSTOMER_NAME_LENGTH_SENTENCE } from 'src/domains/delivery/customer-name'
import {
  DROPOFF_BUSINESS_NAME_LENGTH_SENTENCE,
  PICKUP_BUSINESS_NAME_LENGTH_SENTENCE,
  PICKUP_NAME_LENGTH_SENTENCE,
} from 'src/domains/delivery/order-name-limits'
import { SOS_SENTENCES } from 'src/domains/sos/sos-incident-state'
import { PARTNER_EDIT_SENTENCES } from 'src/domains/delivery/partner-edit'

// Test controller throwing real errors to verify Nest exception filter pipeline end-to-end
@Controller('test-errors')
class TestFilterController {
  @Get('prisma-not-found')
  throwPrismaNotFound() {
    throw new Prisma.NotFoundError('No Delivery found', '5.3.1')
  }

  @Get('prisma-p2025')
  throwPrismaP2025() {
    throw new Prisma.PrismaClientKnownRequestError('Record to update not found.', {
      code: 'P2025',
      clientVersion: '5.3.1',
    })
  }

  @Get('prisma-unique')
  throwPrismaUnique() {
    throw new Prisma.PrismaClientKnownRequestError('Unique constraint failed on (phone)', {
      code: 'P2002',
      clientVersion: '5.3.1',
    })
  }

  @Get('api-not-found')
  throwApiNotFound() {
    throw new NotFoundException('User not found')
  }

  @Get('delivery-not-found')
  throwDeliveryNotFound() {
    throw new DeliveryNotFoundException('Delivery not found')
  }

  @Get('delivery-older-than-history-30')
  throwDeliveryOlderThanHistory30() {
    throw new DeliveryOlderThanHistoryException({
      code: 'ORDER_OLDER_THAN_HISTORY',
      params: { days: 30, unit: 'MANY' },
      message: 'This order is older than 30 days. The co-op can look it up for you.',
    })
  }

  @Get('delivery-older-than-history-1')
  throwDeliveryOlderThanHistory1() {
    throw new DeliveryOlderThanHistoryException({
      code: 'ORDER_OLDER_THAN_HISTORY',
      params: { days: 1, unit: 'ONE' },
      message: 'This order is older than 1 day. The co-op can look it up for you.',
    })
  }

  @Get('admin-rejected-refused')
  throwAdminRejectedRefused() {
    throw new BadRequestException(ADMIN_REJECTED_REFUSED_MESSAGE)
  }

  @Get('admin-reason-only-on-cancel')
  throwAdminReasonOnlyOnCancel() {
    throw new BadRequestException(ADMIN_REASON_ONLY_ON_CANCEL_MESSAGE)
  }

  @Get('finish-not-after-pickup')
  throwFinishNotAfterPickup() {
    throw new ConflictException(FINISH_NOT_AFTER_PICKUP_MESSAGE)
  }

  @Get('finish-no-rider')
  throwFinishNoRider() {
    throw new ConflictException(FINISH_NO_RIDER_MESSAGE)
  }

  @Get('finish-time-out-of-range')
  throwFinishTimeOutOfRange() {
    throw new BadRequestException(FINISH_TIME_OUT_OF_RANGE_MESSAGE)
  }

  @Get('finish-already-moved-offline-true')
  throwFinishAlreadyMovedOfflineTrue() {
    throw new FinishAlreadyMovedException(true)
  }

  @Get('finish-already-moved-offline-false')
  throwFinishAlreadyMovedOfflineFalse() {
    throw new FinishAlreadyMovedException(false)
  }

  @Get('finish-failed')
  throwFinishFailed() {
    throw new InternalServerErrorException(FINISH_FAILED_MESSAGE)
  }

  @Get('offer-not-open')
  throwOfferNotOpen() {
    throw new ConflictException(OFFER_NOT_OPEN_SENTENCE)
  }

  @Get('customer-name-length')
  throwCustomerNameLength() {
    throw new BadRequestException(CUSTOMER_NAME_LENGTH_SENTENCE)
  }

  @Get('pickup-name-length')
  throwPickupNameLength() {
    throw new BadRequestException(PICKUP_NAME_LENGTH_SENTENCE)
  }

  @Get('pickup-business-name-length')
  throwPickupBusinessNameLength() {
    throw new BadRequestException(PICKUP_BUSINESS_NAME_LENGTH_SENTENCE)
  }

  @Get('dropoff-business-name-length')
  throwDropoffBusinessNameLength() {
    throw new BadRequestException(DROPOFF_BUSINESS_NAME_LENGTH_SENTENCE)
  }

  @Get('courier-email-taken')
  throwCourierEmailTaken() {
    throw new CourierEmailTakenException()
  }

  @Get('courier-phone-taken')
  throwCourierPhoneTaken() {
    throw new CourierPhoneTakenException()
  }

  @Get('saved-customer-phone-clash')
  throwSavedCustomerPhoneClash() {
    throw new SavedCustomerPhoneClashException('saved-cust-99')
  }

  @Get('partner-charges-already-billed')
  throwPartnerChargesAlreadyBilled() {
    throw new PartnerChargesAlreadyBilledException(['charge-1', 'charge-2'])
  }

  @Get('restaurant-needs-email')
  throwRestaurantNeedsEmail() {
    throw new BadRequestException(RESTAURANT_NEEDS_EMAIL_SENTENCE)
  }
}

describe('HttpExceptionFilter (Row 121, AC-1, AC-2, AC-5)', () => {
  let filter: HttpExceptionFilter
  let mockResponse: {
    status: jest.Mock
    json: jest.Mock
  }
  let mockHost: ArgumentsHost

  beforeEach(() => {
    filter = new HttpExceptionFilter()
    mockResponse = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis(),
    }
    mockHost = {
      getType: () => 'http',
      switchToHttp: () => ({
        getResponse: () => mockResponse as unknown as Response,
        getRequest: () => ({}),
        getNext: () => ({}),
      }),
    } as unknown as ArgumentsHost
  })

  describe('AC-5 Guard: Catch metadata matches generated client Prisma errors', () => {
    // Reflect.getMetadata reads the array of classes registered by Nest's @Catch(...) decorator.
    // If the filter imports PrismaClientKnownRequestError from '@prisma/client/runtime/library'
    // instead of '@prisma/types', real errors thrown by the generated client are NOT instances
    // of the caught class, causing Nest to bypass this filter and answer 500.
    const caughtExceptions = Reflect.getMetadata('__filterCatchExceptions__', HttpExceptionFilter) as any[]

    it('registers ApiException, PrismaClientKnownRequestError and HttpException in @Catch metadata', () => {
      expect(Array.isArray(caughtExceptions)).toBe(true)
      expect(caughtExceptions).toContain(ApiException)
      expect(caughtExceptions).toContain(Prisma.PrismaClientKnownRequestError)
      expect(caughtExceptions).toContain(HttpException)
    })

    it('matches a real generated client Prisma.NotFoundError', () => {
      const realError = new Prisma.NotFoundError('No Delivery found', '5.3.1')
      const matches = caughtExceptions.some((cls) => realError instanceof cls)
      expect(matches).toBe(true)
    })

    it('matches a real generated client Prisma.PrismaClientKnownRequestError with P2025', () => {
      const realError = new Prisma.PrismaClientKnownRequestError('Record not found', {
        code: 'P2025',
        clientVersion: '5.3.1',
      })
      const matches = caughtExceptions.some((cls) => realError instanceof cls)
      expect(matches).toBe(true)
    })

    it('matches a real generated client Prisma.PrismaClientKnownRequestError with P2002', () => {
      const realError = new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
        code: 'P2002',
        clientVersion: '5.3.1',
      })
      const matches = caughtExceptions.some((cls) => realError instanceof cls)
      expect(matches).toBe(true)
    })
  })

  describe('Unit tests: catch() status and body', () => {
    let consoleLogSpy: jest.SpyInstance

    beforeEach(() => {
      consoleLogSpy = jest.spyOn(console, 'log').mockImplementation(() => {})
    })

    afterEach(() => {
      consoleLogSpy.mockRestore()
    })

    it('answers 404 for a real Prisma.NotFoundError and does not console.log (AC-1)', () => {
      const error = new Prisma.NotFoundError('No Delivery found', '5.3.1')
      filter.catch(error, mockHost)

      expect(mockResponse.status).toHaveBeenCalledWith(404)
      expect(mockResponse.json).toHaveBeenCalledWith({
        code: ErrorCode.NOT_FOUND,
        message: 'Not found',
        statusCode: 404,
      })
      expect(consoleLogSpy).not.toHaveBeenCalled()
    })

    it('answers 404 for a real Prisma.PrismaClientKnownRequestError with P2025 (AC-1)', () => {
      const error = new Prisma.PrismaClientKnownRequestError('Record not found', {
        code: 'P2025',
        clientVersion: '5.3.1',
      })
      filter.catch(error, mockHost)

      expect(mockResponse.status).toHaveBeenCalledWith(404)
      expect(mockResponse.json).toHaveBeenCalledWith({
        code: ErrorCode.NOT_FOUND,
        message: 'Not found',
        statusCode: 404,
      })
      expect(consoleLogSpy).not.toHaveBeenCalled()
    })

    it('answers HTTP status 400 (not 404) for a unique constraint error (AC-2)', () => {
      const error = new Prisma.PrismaClientKnownRequestError('Unique constraint failed on (phone)', {
        code: 'P2002',
        clientVersion: '5.3.1',
      })
      filter.catch(error, mockHost)

      // Must be HTTP status 400, not status 404 with a 400 body
      expect(mockResponse.status).toHaveBeenCalledWith(400)
      expect(mockResponse.status).not.toHaveBeenCalledWith(404)
      expect(mockResponse.json).toHaveBeenCalledWith({
        code: ErrorCode.UNIQUE_CONSTRAINT,
        message: 'Unique constraint',
        statusCode: 400,
      })
      expect(consoleLogSpy).not.toHaveBeenCalled()
    })

    it('answers corresponding status for ApiException subclasses without console.log', () => {
      const error = new DeliveryNotFoundException('Delivery not found')
      filter.catch(error, mockHost)

      expect(mockResponse.status).toHaveBeenCalledWith(404)
      expect(mockResponse.json).toHaveBeenCalledWith({
        code: ErrorCode.DELIVERY_NOT_FOUND,
        message: 'Delivery not found',
        statusCode: 404,
      })
      expect(consoleLogSpy).not.toHaveBeenCalled()
    })

    it('answers 500 and console.logs unexpected database errors with errorForConsole format (Row 132)', () => {
      const error = new Prisma.PrismaClientKnownRequestError('Raw query failed', {
        code: 'P2010',
        clientVersion: '5.3.1',
      })
      filter.catch(error, mockHost)

      expect(mockResponse.status).toHaveBeenCalledWith(500)
      expect(mockResponse.json).toHaveBeenCalledWith({
        code: ErrorCode.UNKNOWN,
        message: 'Internal server error',
        statusCode: 500,
      })
      expect(consoleLogSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          "Unexpected database error: PrismaClientKnownRequestError P2010 (message withheld: it can repeat the call's data)"
        )
      )
    })

    describe('Row 132: Whole error objects in the error logs (AC-6)', () => {
      it('asserts recipient name or phone in unexpected database error never reaches console.log (Clause 6)', () => {
        const customerName = 'Maria Papadopoulou'
        const customerPhone = '+306912345678'
        const error = new Prisma.PrismaClientKnownRequestError(
          `Raw query failed for recipient ${customerName} with phone ${customerPhone}`,
          {
            code: 'P2010',
            clientVersion: '5.3.1',
          }
        )
        filter.catch(error, mockHost)

        expect(mockResponse.status).toHaveBeenCalledWith(500)
        expect(consoleLogSpy).toHaveBeenCalledTimes(1)
        const loggedOutput = consoleLogSpy.mock.calls[0].join(' ')

        // Neither recipient name nor phone appears anywhere in the console.log output
        expect(loggedOutput).not.toContain(customerName)
        expect(loggedOutput).not.toContain(customerPhone)
        expect(loggedOutput).toContain(
          "Unexpected database error: PrismaClientKnownRequestError P2010 (message withheld: it can repeat the call's data)"
        )
        // Stack frames are present, but header line with name and phone is absent
        expect(loggedOutput).toMatch(/\n\s+at\s/)
      })
    })

    describe('Spec 0054 AC-6: Refusals by code and params', () => {
      it('adds specific code for Nest HttpException carrying a known fixed sentence', () => {
        const error = new ConflictException(OFFER_HAS_ENDED_MESSAGE)
        filter.catch(error, mockHost)

        expect(mockResponse.status).toHaveBeenCalledWith(409)
        expect(mockResponse.json).toHaveBeenCalledWith({
          statusCode: 409,
          error: 'Conflict',
          message: OFFER_HAS_ENDED_MESSAGE,
          code: 'OFFER_HAS_ENDED',
        })
      })

      it('adds PARTNER_EDIT_ORDER_ENDED code for ConflictException with ended order sentence (Row 152, clause 1)', () => {
        const error = new ConflictException(PARTNER_EDIT_SENTENCES.ended)
        filter.catch(error, mockHost)

        expect(mockResponse.status).toHaveBeenCalledWith(409)
        expect(mockResponse.json).toHaveBeenCalledWith({
          statusCode: 409,
          error: 'Conflict',
          message: PARTNER_EDIT_SENTENCES.ended,
          code: 'PARTNER_EDIT_ORDER_ENDED',
        })
      })

      it('adds PARTNER_EDIT_POINT_HELD code for ConflictException with held point sentence (Row 152, clause 2)', () => {
        const error = new ConflictException(PARTNER_EDIT_SENTENCES.pointHeld)
        filter.catch(error, mockHost)

        expect(mockResponse.status).toHaveBeenCalledWith(409)
        expect(mockResponse.json).toHaveBeenCalledWith({
          statusCode: 409,
          error: 'Conflict',
          message: PARTNER_EDIT_SENTENCES.pointHeld,
          code: 'PARTNER_EDIT_POINT_HELD',
        })
      })

      it('adds PARTNER_EDIT_CHANGED code for ConflictException with changed order sentence (Row 161)', () => {
        const error = new ConflictException(PARTNER_EDIT_SENTENCES.changed)
        filter.catch(error, mockHost)

        expect(mockResponse.status).toHaveBeenCalledWith(409)
        expect(mockResponse.json).toHaveBeenCalledWith({
          statusCode: 409,
          error: 'Conflict',
          message: PARTNER_EDIT_SENTENCES.changed,
          code: 'PARTNER_EDIT_CHANGED',
        })
      })

      it('answers HTTP 400 with code ADMIN_REJECTED_REFUSED for BadRequestException carrying ADMIN_REJECTED_REFUSED_MESSAGE (Spec 0056, AC-2, AC-4)', () => {
        const error = new BadRequestException(ADMIN_REJECTED_REFUSED_MESSAGE)
        filter.catch(error, mockHost)

        expect(mockResponse.status).toHaveBeenCalledWith(400)
        expect(mockResponse.json).toHaveBeenCalledWith({
          statusCode: 400,
          error: 'Bad Request',
          message: ADMIN_REJECTED_REFUSED_MESSAGE,
          code: 'ADMIN_REJECTED_REFUSED',
        })
      })

      it('answers HTTP 400 with code ADMIN_REASON_ONLY_ON_CANCEL for BadRequestException carrying ADMIN_REASON_ONLY_ON_CANCEL_MESSAGE (Row 253)', () => {
        const error = new BadRequestException(ADMIN_REASON_ONLY_ON_CANCEL_MESSAGE)
        filter.catch(error, mockHost)

        expect(mockResponse.status).toHaveBeenCalledWith(400)
        expect(mockResponse.json).toHaveBeenCalledWith({
          statusCode: 400,
          error: 'Bad Request',
          message: ADMIN_REASON_ONLY_ON_CANCEL_MESSAGE,
          code: 'ADMIN_REASON_ONLY_ON_CANCEL',
        })
      })

      it('answers HTTP 400 with code ADMIN_STEP_NEEDS_RIDER for BadRequestException carrying ADMIN_STEP_NEEDS_RIDER_MESSAGE (row 254)', () => {
        filter.catch(new BadRequestException(ADMIN_STEP_NEEDS_RIDER_MESSAGE), mockHost)

        expect(mockResponse.status).toHaveBeenCalledWith(400)
        expect(mockResponse.json).toHaveBeenCalledWith({
          statusCode: 400,
          error: 'Bad Request',
          message: ADMIN_STEP_NEEDS_RIDER_MESSAGE,
          code: 'ADMIN_STEP_NEEDS_RIDER',
        })
      })

      it('answers FINISH_NOT_AFTER_PICKUP, FINISH_NO_RIDER and FINISH_TIME_OUT_OF_RANGE codes (Spec 0055, AC-5, AC-6)', () => {
        filter.catch(new ConflictException(FINISH_NOT_AFTER_PICKUP_MESSAGE), mockHost)
        expect(mockResponse.status).toHaveBeenLastCalledWith(409)
        expect(mockResponse.json).toHaveBeenLastCalledWith({
          statusCode: 409,
          error: 'Conflict',
          message: FINISH_NOT_AFTER_PICKUP_MESSAGE,
          code: 'FINISH_NOT_AFTER_PICKUP',
        })

        filter.catch(new ConflictException(FINISH_NO_RIDER_MESSAGE), mockHost)
        expect(mockResponse.status).toHaveBeenLastCalledWith(409)
        expect(mockResponse.json).toHaveBeenLastCalledWith({
          statusCode: 409,
          error: 'Conflict',
          message: FINISH_NO_RIDER_MESSAGE,
          code: 'FINISH_NO_RIDER',
        })

        filter.catch(new BadRequestException(FINISH_TIME_OUT_OF_RANGE_MESSAGE), mockHost)
        expect(mockResponse.status).toHaveBeenLastCalledWith(400)
        expect(mockResponse.json).toHaveBeenLastCalledWith({
          statusCode: 400,
          error: 'Bad Request',
          message: FINISH_TIME_OUT_OF_RANGE_MESSAGE,
          code: 'FINISH_TIME_OUT_OF_RANGE',
        })
      })

      it('answers HTTP 409 FINISH_ALREADY_MOVED and preserves riderSetOffline in body (Spec 0055, AC-7)', () => {
        filter.catch(new FinishAlreadyMovedException(true), mockHost)
        expect(mockResponse.status).toHaveBeenLastCalledWith(409)
        expect(mockResponse.json).toHaveBeenLastCalledWith({
          statusCode: 409,
          code: 'FINISH_ALREADY_MOVED',
          message: FINISH_ALREADY_MOVED_MESSAGE,
          riderSetOffline: true,
        })

        filter.catch(new FinishAlreadyMovedException(false), mockHost)
        expect(mockResponse.status).toHaveBeenLastCalledWith(409)
        expect(mockResponse.json).toHaveBeenLastCalledWith({
          statusCode: 409,
          code: 'FINISH_ALREADY_MOVED',
          message: FINISH_ALREADY_MOVED_MESSAGE,
          riderSetOffline: false,
        })
      })

      it('answers HTTP 500 with code FINISH_FAILED for InternalServerErrorException carrying FINISH_FAILED_MESSAGE (Spec 0055, decision 182.8)', () => {
        filter.catch(new InternalServerErrorException(FINISH_FAILED_MESSAGE), mockHost)
        expect(mockResponse.status).toHaveBeenLastCalledWith(500)
        expect(mockResponse.json).toHaveBeenLastCalledWith({
          statusCode: 500,
          error: 'Internal Server Error',
          message: FINISH_FAILED_MESSAGE,
          code: 'FINISH_FAILED',
        })
      })

      it('answers HTTP 409 with code OFFER_NOT_OPEN for ConflictException carrying OFFER_NOT_OPEN_SENTENCE (Spec 0058, AC-6)', () => {
        filter.catch(new ConflictException(OFFER_NOT_OPEN_SENTENCE), mockHost)
        expect(mockResponse.status).toHaveBeenLastCalledWith(409)
        expect(mockResponse.json).toHaveBeenLastCalledWith({
          statusCode: 409,
          error: 'Conflict',
          message: OFFER_NOT_OPEN_SENTENCE,
          code: 'OFFER_NOT_OPEN',
        })
      })

      it('answers HTTP 409 with code RIDER_OFFLINE for ConflictException carrying RIDER_OFFLINE_SENTENCE (Row 219)', () => {
        filter.catch(new ConflictException(RIDER_OFFLINE_SENTENCE), mockHost)
        expect(mockResponse.status).toHaveBeenLastCalledWith(409)
        expect(mockResponse.json).toHaveBeenLastCalledWith({
          statusCode: 409,
          error: 'Conflict',
          message: RIDER_OFFLINE_SENTENCE,
          code: 'RIDER_OFFLINE',
        })
      })

      it('answers HTTP 409 with code RIDER_DEACTIVATED for ConflictException carrying RIDER_DEACTIVATED_SENTENCE (Row 219)', () => {
        filter.catch(new ConflictException(RIDER_DEACTIVATED_SENTENCE), mockHost)
        expect(mockResponse.status).toHaveBeenLastCalledWith(409)
        expect(mockResponse.json).toHaveBeenLastCalledWith({
          statusCode: 409,
          error: 'Conflict',
          message: RIDER_DEACTIVATED_SENTENCE,
          code: 'RIDER_DEACTIVATED',
        })
      })

      // Row 219: every SOS refusal (reassign, hand offer and rider's own accept) throws ConflictException so the filter maps it to COURIER_IN_SOS.
      it('answers HTTP 409 with code COURIER_IN_SOS for ConflictException carrying SOS_SENTENCES.courierInSos (Row 219)', () => {
        filter.catch(new ConflictException(SOS_SENTENCES.courierInSos), mockHost)
        expect(mockResponse.status).toHaveBeenLastCalledWith(409)
        expect(mockResponse.json).toHaveBeenLastCalledWith({
          statusCode: 409,
          error: 'Conflict',
          message: SOS_SENTENCES.courierInSos,
          code: 'COURIER_IN_SOS',
        })
      })

      // Row 249: name length refusals throw BadRequestException with a fixed sentence so the filter attaches
      // the code that request-web translates into the restaurant's language.
      it.each([
        ['CUSTOMER_NAME_LENGTH', CUSTOMER_NAME_LENGTH_SENTENCE],
        ['PICKUP_NAME_LENGTH', PICKUP_NAME_LENGTH_SENTENCE],
        ['PICKUP_BUSINESS_NAME_LENGTH', PICKUP_BUSINESS_NAME_LENGTH_SENTENCE],
        ['DROPOFF_BUSINESS_NAME_LENGTH', DROPOFF_BUSINESS_NAME_LENGTH_SENTENCE],
      ] as const)(
        'answers HTTP 400 with code %s for BadRequestException carrying its sentence (Row 249)',
        (expectedCode, sentence) => {
          filter.catch(new BadRequestException(sentence), mockHost)
          expect(mockResponse.status).toHaveBeenLastCalledWith(400)
          expect(mockResponse.json).toHaveBeenLastCalledWith({
            statusCode: 400,
            error: 'Bad Request',
            message: sentence,
            code: expectedCode,
          })
        }
      )

      it('preserves code and params when Nest HttpException was thrown with refusalBody', () => {
        const body = refusalBody(HttpStatus.CONFLICT, {
          code: 'LEAVE_TOO_SOON',
          params: { minutes: 7 },
          message: 'Wait at least 7 min before leaving',
        })
        const error = new ConflictException(body)
        filter.catch(error, mockHost)

        expect(mockResponse.status).toHaveBeenCalledWith(409)
        expect(mockResponse.json).toHaveBeenCalledWith({
          statusCode: 409,
          code: 'LEAVE_TOO_SOON',
          params: { minutes: 7 },
          message: 'Wait at least 7 min before leaving',
        })
      })

      it('ApiException uses sentenceCode and passes params when provided', () => {
        const error = new CantUpdateDeliveryStatusError('Dispatch stopped (heat)')
        error.sentenceCode = 'DISPATCH_STOPPED'
        error.params = { reason: 'HEAT' }
        filter.catch(error, mockHost)

        expect(mockResponse.status).toHaveBeenCalledWith(409)
        expect(mockResponse.json).toHaveBeenCalledWith({
          code: 'DISPATCH_STOPPED',
          message: 'Dispatch stopped (heat)',
          statusCode: 409,
          params: { reason: 'HEAT' },
        })
      })

      // Row 292: DeliveryOlderThanHistoryException is a DeliveryNotFoundException subclass whose HTTP answer
      // carries ORDER_OLDER_THAN_HISTORY and { days, unit } instead of DELIVERY_NOT_FOUND.
      it('answers HTTP 404 with ORDER_OLDER_THAN_HISTORY and params for DeliveryOlderThanHistoryException (Row 292)', () => {
        const error = new DeliveryOlderThanHistoryException({
          code: 'ORDER_OLDER_THAN_HISTORY',
          params: { days: 7, unit: 'MANY' },
          message: 'This order is older than 7 days. The co-op can look it up for you.',
        })
        filter.catch(error, mockHost)

        expect(mockResponse.status).toHaveBeenCalledWith(404)
        expect(mockResponse.json).toHaveBeenCalledWith({
          code: 'ORDER_OLDER_THAN_HISTORY',
          message: 'This order is older than 7 days. The co-op can look it up for you.',
          statusCode: 404,
          params: { days: 7, unit: 'MANY' },
        })
      })

      it('ApiException replaces generic code with specific code for known refusal sentence', () => {
        const error = new ApiException(ErrorCode.BAD_REQUEST, OFFER_HAS_ENDED_MESSAGE, 400)
        filter.catch(error, mockHost)

        expect(mockResponse.status).toHaveBeenCalledWith(400)
        expect(mockResponse.json).toHaveBeenCalledWith({
          code: 'OFFER_HAS_ENDED',
          message: OFFER_HAS_ENDED_MESSAGE,
          statusCode: 400,
        })
      })

      it('leaves Nest HttpException body without code when sentence is not in the table', () => {
        const error = new HttpException({ statusCode: 400, message: 'Custom unknown failure' }, 400)
        filter.catch(error, mockHost)

        expect(mockResponse.status).toHaveBeenCalledWith(400)
        expect(mockResponse.json).toHaveBeenCalledWith({
          statusCode: 400,
          message: 'Custom unknown failure',
        })
      })

      // Row 297 (h): CourierEmailTakenException and CourierPhoneTakenException now carry their specific codes
      // instead of UNIQUE_CONSTRAINT, while raw P2002 and the two HttpExceptions with their own code keep UNIQUE_CONSTRAINT.
      it('recodes CourierEmailTakenException to COURIER_EMAIL_TAKEN and CourierPhoneTakenException to COURIER_PHONE_TAKEN (Row 297)', () => {
        filter.catch(new CourierEmailTakenException(), mockHost)
        expect(mockResponse.status).toHaveBeenLastCalledWith(409)
        expect(mockResponse.json).toHaveBeenLastCalledWith({
          code: 'COURIER_EMAIL_TAKEN',
          message: COURIER_EMAIL_TAKEN_MESSAGE,
          statusCode: 409,
        })

        filter.catch(new CourierPhoneTakenException(), mockHost)
        expect(mockResponse.status).toHaveBeenLastCalledWith(409)
        expect(mockResponse.json).toHaveBeenLastCalledWith({
          code: 'COURIER_PHONE_TAKEN',
          message: COURIER_PHONE_TAKEN_MESSAGE,
          statusCode: 409,
        })
      })

      it('keeps UNIQUE_CONSTRAINT and extra fields for SavedCustomerPhoneClashException and PartnerChargesAlreadyBilledException (Row 297)', () => {
        filter.catch(new SavedCustomerPhoneClashException('saved-cust-99'), mockHost)
        expect(mockResponse.status).toHaveBeenLastCalledWith(409)
        expect(mockResponse.json).toHaveBeenLastCalledWith({
          code: ErrorCode.UNIQUE_CONSTRAINT,
          message: SAVED_CUSTOMER_PHONE_CLASH_MESSAGE,
          statusCode: 409,
          conflictingCustomerId: 'saved-cust-99',
        })

        filter.catch(new PartnerChargesAlreadyBilledException(['charge-1', 'charge-2']), mockHost)
        expect(mockResponse.status).toHaveBeenLastCalledWith(409)
        expect(mockResponse.json).toHaveBeenLastCalledWith({
          code: ErrorCode.UNIQUE_CONSTRAINT,
          message: 'Some of these charges are already billed.',
          statusCode: 409,
          alreadyBilled: ['charge-1', 'charge-2'],
        })
      })

      it('answers HTTP 400 with code RESTAURANT_NEEDS_EMAIL for BadRequestException carrying RESTAURANT_NEEDS_EMAIL_SENTENCE (Row 297)', () => {
        filter.catch(new BadRequestException(RESTAURANT_NEEDS_EMAIL_SENTENCE), mockHost)
        expect(mockResponse.status).toHaveBeenLastCalledWith(400)
        expect(mockResponse.json).toHaveBeenLastCalledWith({
          statusCode: 400,
          error: 'Bad Request',
          message: RESTAURANT_NEEDS_EMAIL_SENTENCE,
          code: 'RESTAURANT_NEEDS_EMAIL',
        })
      })
    })
  })

  describe('HTTP level tests with Nest application (AC-1, AC-2, AC-5)', () => {
    let app: INestApplication

    beforeAll(async () => {
      const moduleRef: TestingModule = await Test.createTestingModule({
        controllers: [TestFilterController],
      }).compile()

      app = moduleRef.createNestApplication()
      const { httpAdapter } = app.get(HttpAdapterHost)
      app.useGlobalFilters(new HttpExceptionFilter(httpAdapter))
      await app.init()
    })

    afterAll(async () => {
      await app.close()
    })

    it('answers HTTP 404 through global filter when controller throws Prisma.NotFoundError', async () => {
      const res = await request(app.getHttpServer()).get('/test-errors/prisma-not-found')
      expect(res.status).toBe(404)
      expect(res.body).toEqual({
        code: 'NOT_FOUND',
        message: 'Not found',
        statusCode: 404,
      })
    })

    it('answers HTTP 404 through global filter when controller throws Prisma P2025', async () => {
      const res = await request(app.getHttpServer()).get('/test-errors/prisma-p2025')
      expect(res.status).toBe(404)
      expect(res.body).toEqual({
        code: 'NOT_FOUND',
        message: 'Not found',
        statusCode: 404,
      })
    })

    it('answers HTTP 400 (both response status and body statusCode) when controller throws Prisma P2002', async () => {
      const res = await request(app.getHttpServer()).get('/test-errors/prisma-unique')
      expect(res.status).toBe(400)
      expect(res.body).toEqual({
        code: 'UNIQUE_CONSTRAINT',
        message: 'Unique constraint',
        statusCode: 400,
      })
    })

    it('answers HTTP 404 for NotFoundException through global filter', async () => {
      const res = await request(app.getHttpServer()).get('/test-errors/api-not-found')
      expect(res.status).toBe(404)
      expect(res.body.statusCode).toBe(404)
    })

    it('answers HTTP 404 for DeliveryNotFoundException through global filter', async () => {
      const res = await request(app.getHttpServer()).get('/test-errors/delivery-not-found')
      expect(res.status).toBe(404)
      expect(res.body).toEqual({
        code: 'DELIVERY_NOT_FOUND',
        message: 'Delivery not found',
        statusCode: 404,
      })
      expect('params' in res.body).toBe(false)
    })

    it('answers HTTP 404 with ORDER_OLDER_THAN_HISTORY and params for DeliveryOlderThanHistoryException (Row 292)', async () => {
      const res30 = await request(app.getHttpServer()).get('/test-errors/delivery-older-than-history-30')
      expect(res30.status).toBe(404)
      expect(res30.body).toEqual({
        code: 'ORDER_OLDER_THAN_HISTORY',
        message: 'This order is older than 30 days. The co-op can look it up for you.',
        statusCode: 404,
        params: { days: 30, unit: 'MANY' },
      })

      const res1 = await request(app.getHttpServer()).get('/test-errors/delivery-older-than-history-1')
      expect(res1.status).toBe(404)
      expect(res1.body).toEqual({
        code: 'ORDER_OLDER_THAN_HISTORY',
        message: 'This order is older than 1 day. The co-op can look it up for you.',
        statusCode: 404,
        params: { days: 1, unit: 'ONE' },
      })
    })

    it('answers HTTP 400 with code ADMIN_REJECTED_REFUSED through global filter (Spec 0056, AC-2, AC-4)', async () => {
      const res = await request(app.getHttpServer()).get('/test-errors/admin-rejected-refused')
      expect(res.status).toBe(400)
      expect(res.body).toEqual({
        statusCode: 400,
        error: 'Bad Request',
        message: ADMIN_REJECTED_REFUSED_MESSAGE,
        code: 'ADMIN_REJECTED_REFUSED',
      })
    })

    it('answers HTTP 400 with code ADMIN_REASON_ONLY_ON_CANCEL through global filter (Row 253)', async () => {
      const res = await request(app.getHttpServer()).get('/test-errors/admin-reason-only-on-cancel')
      expect(res.status).toBe(400)
      expect(res.body).toEqual({
        statusCode: 400,
        error: 'Bad Request',
        message: ADMIN_REASON_ONLY_ON_CANCEL_MESSAGE,
        code: 'ADMIN_REASON_ONLY_ON_CANCEL',
      })
    })

    it('answers HTTP 409/400 with FINISH_* codes and keeps riderSetOffline through global filter (Spec 0055, AC-5, AC-6, AC-7)', async () => {
      const notAfterPickup = await request(app.getHttpServer()).get('/test-errors/finish-not-after-pickup')
      expect(notAfterPickup.status).toBe(409)
      expect(notAfterPickup.body).toEqual({
        statusCode: 409,
        error: 'Conflict',
        message: FINISH_NOT_AFTER_PICKUP_MESSAGE,
        code: 'FINISH_NOT_AFTER_PICKUP',
      })

      const noRider = await request(app.getHttpServer()).get('/test-errors/finish-no-rider')
      expect(noRider.status).toBe(409)
      expect(noRider.body).toEqual({
        statusCode: 409,
        error: 'Conflict',
        message: FINISH_NO_RIDER_MESSAGE,
        code: 'FINISH_NO_RIDER',
      })

      const timeOutOfRange = await request(app.getHttpServer()).get('/test-errors/finish-time-out-of-range')
      expect(timeOutOfRange.status).toBe(400)
      expect(timeOutOfRange.body).toEqual({
        statusCode: 400,
        error: 'Bad Request',
        message: FINISH_TIME_OUT_OF_RANGE_MESSAGE,
        code: 'FINISH_TIME_OUT_OF_RANGE',
      })

      const movedTrue = await request(app.getHttpServer()).get('/test-errors/finish-already-moved-offline-true')
      expect(movedTrue.status).toBe(409)
      expect(movedTrue.body).toEqual({
        statusCode: 409,
        code: 'FINISH_ALREADY_MOVED',
        message: FINISH_ALREADY_MOVED_MESSAGE,
        riderSetOffline: true,
      })

      const movedFalse = await request(app.getHttpServer()).get('/test-errors/finish-already-moved-offline-false')
      expect(movedFalse.status).toBe(409)
      expect(movedFalse.body).toEqual({
        statusCode: 409,
        code: 'FINISH_ALREADY_MOVED',
        message: FINISH_ALREADY_MOVED_MESSAGE,
        riderSetOffline: false,
      })

      const finishFailed = await request(app.getHttpServer()).get('/test-errors/finish-failed')
      expect(finishFailed.status).toBe(500)
      expect(finishFailed.body).toEqual({
        statusCode: 500,
        error: 'Internal Server Error',
        message: FINISH_FAILED_MESSAGE,
        code: 'FINISH_FAILED',
      })
    })

    it('answers HTTP 409 with code OFFER_NOT_OPEN through global filter (Spec 0058, AC-6)', async () => {
      const res = await request(app.getHttpServer()).get('/test-errors/offer-not-open')
      expect(res.status).toBe(409)
      expect(res.body).toEqual({
        statusCode: 409,
        error: 'Conflict',
        message: OFFER_NOT_OPEN_SENTENCE,
        code: 'OFFER_NOT_OPEN',
      })
    })

    it.each([
      ['CUSTOMER_NAME_LENGTH', '/test-errors/customer-name-length', CUSTOMER_NAME_LENGTH_SENTENCE],
      ['PICKUP_NAME_LENGTH', '/test-errors/pickup-name-length', PICKUP_NAME_LENGTH_SENTENCE],
      ['PICKUP_BUSINESS_NAME_LENGTH', '/test-errors/pickup-business-name-length', PICKUP_BUSINESS_NAME_LENGTH_SENTENCE],
      [
        'DROPOFF_BUSINESS_NAME_LENGTH',
        '/test-errors/dropoff-business-name-length',
        DROPOFF_BUSINESS_NAME_LENGTH_SENTENCE,
      ],
    ] as const)(
      'answers HTTP 400 with code %s through global filter on %s (Row 249)',
      async (expectedCode, route, sentence) => {
        const res = await request(app.getHttpServer()).get(route)
        expect(res.status).toBe(400)
        expect(res.body).toEqual({
          statusCode: 400,
          error: 'Bad Request',
          message: sentence,
          code: expectedCode,
        })
      }
    )

    // Row 297 (h): end-to-end HTTP filter checks for COURIER_EMAIL_TAKEN, COURIER_PHONE_TAKEN,
    // RESTAURANT_NEEDS_EMAIL, and the two HttpExceptions that must keep UNIQUE_CONSTRAINT.
    it('answers 409 COURIER_EMAIL_TAKEN and COURIER_PHONE_TAKEN while keeping UNIQUE_CONSTRAINT for clash and billed errors (Row 297)', async () => {
      const emailTaken = await request(app.getHttpServer()).get('/test-errors/courier-email-taken')
      expect(emailTaken.status).toBe(409)
      expect(emailTaken.body).toEqual({
        code: 'COURIER_EMAIL_TAKEN',
        message: COURIER_EMAIL_TAKEN_MESSAGE,
        statusCode: 409,
      })

      const phoneTaken = await request(app.getHttpServer()).get('/test-errors/courier-phone-taken')
      expect(phoneTaken.status).toBe(409)
      expect(phoneTaken.body).toEqual({
        code: 'COURIER_PHONE_TAKEN',
        message: COURIER_PHONE_TAKEN_MESSAGE,
        statusCode: 409,
      })

      const phoneClash = await request(app.getHttpServer()).get('/test-errors/saved-customer-phone-clash')
      expect(phoneClash.status).toBe(409)
      expect(phoneClash.body).toEqual({
        code: 'UNIQUE_CONSTRAINT',
        message: SAVED_CUSTOMER_PHONE_CLASH_MESSAGE,
        statusCode: 409,
        conflictingCustomerId: 'saved-cust-99',
      })

      const billed = await request(app.getHttpServer()).get('/test-errors/partner-charges-already-billed')
      expect(billed.status).toBe(409)
      expect(billed.body).toEqual({
        code: 'UNIQUE_CONSTRAINT',
        message: 'Some of these charges are already billed.',
        statusCode: 409,
        alreadyBilled: ['charge-1', 'charge-2'],
      })

      const needsEmail = await request(app.getHttpServer()).get('/test-errors/restaurant-needs-email')
      expect(needsEmail.status).toBe(400)
      expect(needsEmail.body).toEqual({
        statusCode: 400,
        error: 'Bad Request',
        message: RESTAURANT_NEEDS_EMAIL_SENTENCE,
        code: 'RESTAURANT_NEEDS_EMAIL',
      })
    })
  })
})

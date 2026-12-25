import { BadRequestException, ExecutionContext, ForbiddenException, ValidationPipe } from '@nestjs/common'
import { Reflector } from '@nestjs/core'
import { Test } from '@nestjs/testing'
import { EnumCancelledBy, EnumUserRole } from '@prisma/types'
import { Request, Response } from 'express'
import { UserEntity } from 'src/domains/user/entities/user.entity'
import { PartnerChargesWaivedException } from 'src/errors'
import { RolesGuard } from 'src/guards/roles.guard'
import { ResponseFormatMiddleware } from 'src/middleware/ResponseFormatMiddleware'
import { ChargeCorrectionService } from 'src/services/charge-correction/charge-correction.service'
import { ChargeCorrectionAdminRestApiController } from './charge-correction.admin.rest-api.controller'
import { CancellationCorrectionAdminInput, ChargeReasonAdminInput } from './queries/charge-correction.admin.input'

// Spec 0110 (AC-1, AC-6, AC-7, AC-13, AC-15): validation of the four routes' request bodies,
// ADMIN-only role enforcement (403 for dispatcher, restaurant and rider on all four routes),
// and ResponseFormatMiddleware passing through `waived` ids on 409 CHARGES_WAIVED.

describe('ChargeCorrectionAdminRestApiController & Inputs (Spec 0110, AC-1, AC-6, AC-7, AC-13, AC-15)', () => {
  // Real ValidationPipe matching main.ts configuration (enableImplicitConversion: true).
  const pipe = new ValidationPipe({
    transform: true,
    transformOptions: { enableImplicitConversion: true },
  })

  describe('ChargeReasonAdminInput (waive & put-back body)', () => {
    it('accepts and trims a reason of 1 to 500 characters', async () => {
      const short = (await pipe.transform(
        { reason: '  x  ' },
        { type: 'body', metatype: ChargeReasonAdminInput }
      )) as ChargeReasonAdminInput
      expect(short.reason).toBe('x')

      const max = (await pipe.transform(
        { reason: ` ${'a'.repeat(500)} ` },
        { type: 'body', metatype: ChargeReasonAdminInput }
      )) as ChargeReasonAdminInput
      expect(max.reason).toBe('a'.repeat(500))
    })

    it.each([
      ['missing', {}],
      ['empty string', { reason: '' }],
      ['whitespace only', { reason: '   \t\n  ' }],
      ['501 characters after trimming', { reason: 'a'.repeat(501) }],
      ['number (would coerce without text guard)', { reason: 12345 }],
      ['boolean', { reason: true }],
      ['null', { reason: null }],
      ['NUL byte', { reason: 'bad\u0000text' }],
      ['lone surrogate', { reason: 'bad\uD800text' }],
    ])('refuses %s with 400 BadRequestException', async (_what, body) => {
      await expect(
        pipe.transform(body, { type: 'body', metatype: ChargeReasonAdminInput })
      ).rejects.toBeInstanceOf(BadRequestException)
    })
  })

  describe('CancellationCorrectionAdminInput (correction body)', () => {
    const valid = {
      from: EnumCancelledBy.RESTAURANT,
      to: EnumCancelledBy.CUSTOMER,
      chargeEffect: 'WAIVED',
      reason: 'Customer asked to cancel',
    }

    it('accepts valid body with enum from or null from (old order with no recorded value)', async () => {
      const res1 = (await pipe.transform(valid, {
        type: 'body',
        metatype: CancellationCorrectionAdminInput,
      })) as CancellationCorrectionAdminInput
      expect(res1).toMatchObject(valid)

      const resNull = (await pipe.transform(
        { ...valid, from: null, chargeEffect: 'NONE' },
        { type: 'body', metatype: CancellationCorrectionAdminInput }
      )) as CancellationCorrectionAdminInput
      expect(resNull.from).toBeNull()
    })

    it.each([
      ['missing from (undefined)', { to: 'CUSTOMER', chargeEffect: 'NONE', reason: 'ok' }],
      ['invalid from value', { ...valid, from: 'DRIVER' }],
      ['numeric from', { ...valid, from: 1 }],
      ['null to', { ...valid, to: null }],
      ['invalid to value', { ...valid, to: 'UNKNOWN' }],
      ['missing chargeEffect', { from: 'RESTAURANT', to: 'CUSTOMER', reason: 'ok' }],
      ['invalid chargeEffect', { ...valid, chargeEffect: 'DELETED' }],
      ['numeric chargeEffect', { ...valid, chargeEffect: 0 }],
      ['empty reason', { ...valid, reason: '   ' }],
      ['501-char reason', { ...valid, reason: 'r'.repeat(501) }],
    ])('refuses %s with 400 BadRequestException', async (_what, body) => {
      await expect(
        pipe.transform(body, { type: 'body', metatype: CancellationCorrectionAdminInput })
      ).rejects.toBeInstanceOf(BadRequestException)
    })
  })

  describe('AC-15: RolesGuard refuses DISPATCHER, PARTNER and COURIER with 403 on all four routes', () => {
    let controller: ChargeCorrectionAdminRestApiController
    let guard: RolesGuard
    let mockService: jest.Mocked<ChargeCorrectionService>

    beforeEach(async () => {
      mockService = {
        previewCorrection: jest.fn().mockResolvedValue({ cancelledBy: 'RESTAURANT', blocked: null, choices: [], bill: null }),
        correct: jest.fn().mockResolvedValue({ cancelledBy: 'CUSTOMER', chargeEffect: 'WAIVED' }),
        waive: jest.fn().mockResolvedValue({ id: 'ch-1' }),
        putBack: jest.fn().mockResolvedValue({ id: 'ch-1' }),
      } as unknown as jest.Mocked<ChargeCorrectionService>

      const mod = await Test.createTestingModule({
        controllers: [ChargeCorrectionAdminRestApiController],
        providers: [
          { provide: ChargeCorrectionService, useValue: mockService },
          RolesGuard,
          Reflector,
        ],
      }).compile()

      controller = mod.get(ChargeCorrectionAdminRestApiController)
      guard = mod.get(RolesGuard)
    })

    const ROUTES: Array<keyof ChargeCorrectionAdminRestApiController> = [
      'previewCorrection',
      'correct',
      'waive',
      'putBack',
    ]

    function contextFor(method: keyof ChargeCorrectionAdminRestApiController, role: EnumUserRole): ExecutionContext {
      const user = new UserEntity({ id: `user-${role}`, role: [role] } as any)
      return {
        getHandler: () => ChargeCorrectionAdminRestApiController.prototype[method],
        getClass: () => ChargeCorrectionAdminRestApiController,
        switchToHttp: () => ({ getRequest: () => ({ currentUser: user }) }),
      } as unknown as ExecutionContext
    }

    // NestJS turns a false return from a CanActivate guard into HTTP 403 ForbiddenException.
    function assertAccess(method: keyof ChargeCorrectionAdminRestApiController, role: EnumUserRole): void {
      if (!guard.canActivate(contextFor(method, role))) {
        throw new ForbiddenException()
      }
    }

    it.each([EnumUserRole.DISPATCHER, EnumUserRole.PARTNER, EnumUserRole.COURIER])(
      'role %s gets 403 Forbidden on all four routes',
      (role) => {
        for (const method of ROUTES) {
          expect(() => assertAccess(method, role)).toThrow(ForbiddenException)
        }
      }
    )

    it('role ADMIN is allowed on all four routes and controller delegates to ChargeCorrectionService', async () => {
      const admin = new UserEntity({ id: 'admin-1', role: [EnumUserRole.ADMIN] } as any)
      for (const method of ROUTES) {
        expect(() => assertAccess(method, EnumUserRole.ADMIN)).not.toThrow()
      }

      await controller.previewCorrection('del-1')
      expect(mockService.previewCorrection).toHaveBeenCalledWith('del-1')

      const corrBody = {
        from: EnumCancelledBy.RESTAURANT,
        to: EnumCancelledBy.CUSTOMER,
        chargeEffect: 'WAIVED' as const,
        reason: 'Wrong party',
      }
      await controller.correct('del-1', corrBody, admin)
      expect(mockService.correct).toHaveBeenCalledWith('del-1', corrBody, admin)

      await controller.waive('ch-1', { reason: 'Goodwill' }, admin)
      expect(mockService.waive).toHaveBeenCalledWith('ch-1', 'Goodwill', admin)

      await controller.putBack('ch-1', { reason: 'Confirmed' }, admin)
      expect(mockService.putBack).toHaveBeenCalledWith('ch-1', 'Confirmed', admin)
    })
  })

  describe('AC-13: ResponseFormatMiddleware preserves waived ids on 409 CHARGES_WAIVED', () => {
    it('forwards the waived array in the formatted error response', () => {
      const middleware = new ResponseFormatMiddleware()
      const sent = jest.fn()
      const res = { statusCode: 409, json: sent } as unknown as Response
      const next = jest.fn()

      middleware.use({} as Request, res, next)
      expect(next).toHaveBeenCalled()

      const errBody = new PartnerChargesWaivedException(['ch-waived-1', 'ch-waived-2']).getResponse()
      res.json(errBody)

      expect(sent).toHaveBeenCalledWith({
        error: true,
        result: [
          {
            code: 'CHARGES_WAIVED',
            message: 'Some of these charges are waived.',
            statusCode: 409,
            waived: ['ch-waived-1', 'ch-waived-2'],
          },
        ],
      })
    })
  })
})

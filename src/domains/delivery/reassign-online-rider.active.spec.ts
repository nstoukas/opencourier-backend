// Scope row 219 (GA): Reassign and the admin hand offer (ACCEPTED) refuse an Offline, deactivated or SOS
// rider with HTTP 409 before writing anything, and allow Online and Last call riders.
import { ArgumentsHost, ConflictException } from '@nestjs/common'
import {
  EnumCourierCompensationReason,
  EnumCourierStatus,
  EnumDeliveryEventSource,
  EnumDeliveryEventType,
  EnumDeliveryStatus,
  EnumEventActor,
  Prisma,
} from '@prisma/types'
import { DeliveryDomainService } from './delivery.domain.service'
import { DeliveryEventService } from 'src/services/delivery-event/delivery-event.service'
import { HttpExceptionFilter } from 'src/filters/HttpExceptions.filter'
import { RIDER_DEACTIVATED_SENTENCE, RIDER_OFFLINE_SENTENCE } from 'src/domains/courier/account-upkeep'
import { SOS_SENTENCES } from 'src/domains/sos/sos-incident-state'
import { CantUpdateDeliveryStatusError } from 'src/errors'

// Minimal Nest ArgumentsHost mock so we can run a thrown exception through the real HttpExceptionFilter.
function formatThroughHttpFilter(thrown: unknown): { status: number; body: Record<string, unknown> } {
  let capturedStatus = 0
  let capturedBody: Record<string, unknown> = {}
  const mockResponse: { status: jest.Mock; json: jest.Mock } = {
    status: jest.fn((code: number) => {
      capturedStatus = code
      return mockResponse
    }),
    json: jest.fn((body: Record<string, unknown>) => {
      capturedBody = body
      return mockResponse
    }),
  }
  const mockHost = {
    getType: () => 'http',
    switchToHttp: () => ({ getResponse: () => mockResponse }),
  } as unknown as ArgumentsHost

  new HttpExceptionFilter().catch(thrown as any, mockHost)
  return { status: capturedStatus, body: capturedBody }
}

describe('Reassign and admin ACCEPTED rider availability guards (Row 219)', () => {
  let domainService: DeliveryDomainService
  let eventService: DeliveryEventService

  let mockDeliveryRepo: any
  let mockDeliveryEventRepo: any
  let mockCourierRepo: any
  let mockCompensationRepo: any
  let mockCacheService: any
  let mockOfferPushService: any
  let mockWebsocketDispatcher: any
  let mockConfigService: any

  const ongoingDelivery = (overrides: Record<string, unknown> = {}) => ({
    id: 'del-219',
    status: EnumDeliveryStatus.PICKED_UP,
    courierId: 'courier-old',
    matchedCourierId: null,
    totalCompensation: 400,
    currencyCode: 'EUR',
    boxUnits: 50,
    partnerId: null,
    ...overrides,
  })

  const waitingDelivery = (overrides: Record<string, unknown> = {}) => ({
    id: 'del-219-wait',
    status: EnumDeliveryStatus.ASSIGNING_COURIER,
    courierId: null,
    matchedCourierId: null,
    totalCompensation: 400,
    currencyCode: 'EUR',
    boxUnits: 50,
    partnerId: 'partner-1',
    ...overrides,
  })

  beforeEach(() => {
    mockDeliveryRepo = {
      findById: jest.fn(),
      findByIdOrThrow: jest.fn(),
      update: jest.fn(),
      updateIfMatches: jest.fn().mockResolvedValue(true),
      // Runs transaction work immediately with a stub tx object.
      inTransaction: jest.fn(async (work: (tx: unknown) => Promise<unknown>) => work({ tx: 'stub' })),
      holdsSiblingLeg: jest.fn().mockResolvedValue(false),
      claimForRiderWithinBox: jest.fn().mockResolvedValue({
        outcome: 'CLAIMED',
        heldUnits: 0,
        deliveryUnits: 50,
      }),
      findIdsWaitingForCourierOldestFirst: jest.fn().mockResolvedValue([]),
    }

    mockDeliveryEventRepo = {
      create: jest.fn().mockResolvedValue({ id: 'evt-1' }),
      existsById: jest.fn().mockResolvedValue(false),
      hasSuccessfulReassignedWithMessage: jest.fn().mockResolvedValue(true),
      findLatestAddOnJoinOf: jest.fn().mockResolvedValue(null),
    }

    mockCourierRepo = {
      findById: jest.fn().mockResolvedValue({
        id: 'courier-new',
        status: EnumCourierStatus.ONLINE,
        deactivatedAt: null,
      }),
      findByIdOrThrow: jest.fn().mockResolvedValue({ id: 'courier-new' }),
      hasActiveSos: jest.fn().mockResolvedValue(false),
      liveDeliveryCount: jest.fn().mockResolvedValue(0),
      heldBoxUnits: jest.fn().mockResolvedValue(0),
      isDeactivatedWaitingForLock: jest.fn().mockResolvedValue(false),
      clearLocationIfOfflineAndFree: jest.fn().mockResolvedValue(undefined),
    }

    mockCompensationRepo = {
      create: jest.fn().mockResolvedValue({ id: 'comp-219' }),
      deleteById: jest.fn().mockResolvedValue(undefined),
    }

    mockCacheService = {
      getOrDefault: jest.fn().mockResolvedValue([]),
      save: jest.fn().mockResolvedValue(undefined),
      delete: jest.fn().mockResolvedValue(undefined),
      addWithOwnExpiry: jest.fn().mockResolvedValue(undefined),
      removeMember: jest.fn().mockResolvedValue(undefined),
      membersStillCounting: jest.fn().mockResolvedValue([]),
    }

    mockWebsocketDispatcher = {
      dispatchDeliveryStatusUpdate: jest.fn().mockResolvedValue(undefined),
      dispatchDeliveryStatusUpdated: jest.fn().mockResolvedValue(undefined),
      sendOfferToCourier: jest.fn().mockResolvedValue(undefined),
      sendOfferEnded: jest.fn().mockResolvedValue(undefined),
      // Row 368: an admin's accept for the rider tells them.
      sendJobAcceptedByDispatch: jest.fn().mockResolvedValue(undefined),
    }
    mockOfferPushService = {
      newOffer: jest.fn().mockResolvedValue(undefined),
      jobAcceptedByDispatch: jest.fn(),
    }

    mockConfigService = {
      instanceConfig: {
        getReassignmentPayoutPolicies: jest.fn().mockResolvedValue({ FULL_COMPENSATION: 100 }),
        getReassignmentPayoutDefaultPolicy: jest.fn().mockResolvedValue('FULL_COMPENSATION'),
        getBoxDefaultSize: jest.fn().mockResolvedValue('MEDIUM'),
        getBoxUnitsSmall: jest.fn().mockResolvedValue(30),
        getBoxUnitsMedium: jest.fn().mockResolvedValue(50),
        getBoxUnitsLarge: jest.fn().mockResolvedValue(100),
        getOfferSkipMinutes: jest.fn().mockResolvedValue(20),
        getOfferExpiryEnabled: jest.fn().mockResolvedValue(false),
        getOfferExpirySeconds: jest.fn().mockResolvedValue(60),
        getHandBackSeconds: jest.fn().mockResolvedValue(60),
      },
    }

    // Real DeliveryEventService wired to DeliveryDomainService so every guard runs unmodified.
    eventService = new DeliveryEventService(
      { get: jest.fn() } as any,
      mockWebsocketDispatcher,
      mockCourierRepo,
      mockDeliveryRepo,
      mockDeliveryEventRepo,
      { scheduleTask: jest.fn() } as any,
      { registerTaskHandler: jest.fn() } as any,
      { recordStatusChange: jest.fn().mockResolvedValue(undefined) } as any,
      { matchDeliveryToCourier: jest.fn() } as any,
      {
        calculateDeliveryAmountsForMatchedCourier: jest.fn().mockResolvedValue({
          totalCompensation: 400,
          fee: 40,
          feePercentage: 10,
          totalCost: 440,
          currencyCode: 'EUR',
        }),
      } as any,
      {
        addJob: jest.fn().mockResolvedValue(undefined),
        removeDelayedJobsWithIdPrefix: jest.fn().mockResolvedValue(undefined),
      } as any,
      mockConfigService,
      mockCacheService,
      mockOfferPushService,
      { findOn: jest.fn().mockResolvedValue(null) } as any,
      { getDurationMatrix: jest.fn() } as any,
      mockCompensationRepo,
      { findById: jest.fn() } as any,
      { closeOpenForDelivery: jest.fn().mockResolvedValue(undefined) } as any,
      { create: jest.fn().mockResolvedValue({ id: 'reason-1' }) } as any,
      undefined,
      undefined
    )

    domainService = new DeliveryDomainService(
      mockDeliveryRepo,
      { emit: jest.fn() } as any,
      mockCacheService,
      eventService,
      mockCourierRepo,
      mockCompensationRepo,
      mockConfigService,
      { findById: jest.fn().mockResolvedValue(null) } as any
    )
  })

  describe('reassignDelivery', () => {
    test('refuses an OFFLINE new rider with 409 RIDER_OFFLINE and writes nothing', async () => {
      mockCourierRepo.findById.mockResolvedValue({
        id: 'courier-offline',
        status: EnumCourierStatus.OFFLINE,
        deactivatedAt: null,
      })

      let thrown: unknown
      try {
        await domainService.reassignDelivery('del-219', 'courier-offline')
      } catch (err) {
        thrown = err
      }

      expect(thrown).toBeInstanceOf(ConflictException)
      const http = formatThroughHttpFilter(thrown)
      expect(http.status).toBe(409)
      expect(http.body).toEqual({
        statusCode: 409,
        error: 'Conflict',
        message: RIDER_OFFLINE_SENTENCE,
        code: 'RIDER_OFFLINE',
      })

      // Nothing may be read or written once the Offline check refuses.
      expect(mockDeliveryRepo.findByIdOrThrow).not.toHaveBeenCalled()
      expect(mockCompensationRepo.create).not.toHaveBeenCalled()
      expect(mockDeliveryRepo.update).not.toHaveBeenCalled()
      expect(mockDeliveryRepo.updateIfMatches).not.toHaveBeenCalled()
      expect(mockDeliveryEventRepo.create).not.toHaveBeenCalled()
      expect(mockCacheService.addWithOwnExpiry).not.toHaveBeenCalled()
    })

    // In production a deactivated rider has status OFFLINE; RIDER_DEACTIVATED must still win over RIDER_OFFLINE.
    test('still refuses a deactivated (and OFFLINE) new rider with 409 RIDER_DEACTIVATED before RIDER_OFFLINE and writes nothing', async () => {
      mockCourierRepo.findById.mockResolvedValue({
        id: 'courier-deactivated',
        status: EnumCourierStatus.OFFLINE,
        deactivatedAt: new Date('2026-12-01T10:00:00Z'),
      })

      let thrown: unknown
      try {
        await domainService.reassignDelivery('del-219', 'courier-deactivated')
      } catch (err) {
        thrown = err
      }

      expect(thrown).toBeInstanceOf(ConflictException)
      const http = formatThroughHttpFilter(thrown)
      expect(http.status).toBe(409)
      expect(http.body).toEqual({
        statusCode: 409,
        error: 'Conflict',
        message: RIDER_DEACTIVATED_SENTENCE,
        code: 'RIDER_DEACTIVATED',
      })

      expect(mockDeliveryRepo.findByIdOrThrow).not.toHaveBeenCalled()
      expect(mockCompensationRepo.create).not.toHaveBeenCalled()
      expect(mockDeliveryRepo.update).not.toHaveBeenCalled()
      expect(mockDeliveryRepo.updateIfMatches).not.toHaveBeenCalled()
      expect(mockDeliveryEventRepo.create).not.toHaveBeenCalled()
    })

    test('refuses a new rider in an active SOS with ConflictException (409 COURIER_IN_SOS) and writes nothing', async () => {
      mockCourierRepo.findById.mockResolvedValue({
        id: 'courier-sos',
        status: EnumCourierStatus.ONLINE,
        deactivatedAt: null,
      })
      mockCourierRepo.hasActiveSos.mockResolvedValue(true)

      let thrown: unknown
      try {
        await domainService.reassignDelivery('del-219', 'courier-sos')
      } catch (err) {
        thrown = err
      }

      expect(thrown).toBeInstanceOf(ConflictException)
      const http = formatThroughHttpFilter(thrown)
      expect(http.status).toBe(409)
      expect(http.body).toEqual({
        statusCode: 409,
        error: 'Conflict',
        message: SOS_SENTENCES.courierInSos,
        code: 'COURIER_IN_SOS',
      })

      expect(mockDeliveryRepo.findByIdOrThrow).not.toHaveBeenCalled()
      expect(mockCompensationRepo.create).not.toHaveBeenCalled()
      expect(mockDeliveryRepo.update).not.toHaveBeenCalled()
      expect(mockDeliveryRepo.updateIfMatches).not.toHaveBeenCalled()
      expect(mockDeliveryEventRepo.create).not.toHaveBeenCalled()
      expect(mockCacheService.addWithOwnExpiry).not.toHaveBeenCalled()
    })

    test.each([EnumCourierStatus.ONLINE, EnumCourierStatus.LAST_CALL])(
      'allows reassignment to a %s rider, writes the award and emits the REASSIGNED DeliveryEvent',
      async (status) => {
        mockCourierRepo.findById.mockResolvedValue({
          id: 'courier-able',
          status,
          deactivatedAt: null,
        })
        const initial = ongoingDelivery()
        const afterReassign = {
          ...initial,
          status: EnumDeliveryStatus.ASSIGNING_COURIER,
          courierId: null,
          matchedCourierId: 'courier-able',
        }
        mockDeliveryRepo.findByIdOrThrow
          .mockResolvedValueOnce(initial) // reassignDelivery initial read
          .mockResolvedValueOnce(initial) // processDeliveryEvent read
          .mockResolvedValueOnce(afterReassign) // post-commit reload in processDeliveryEvent / offer
          .mockResolvedValue(afterReassign) // reassignDelivery final reload

        await domainService.reassignDelivery('del-219', 'courier-able')

        expect(mockCompensationRepo.create).toHaveBeenCalledWith(
          expect.objectContaining({
            deliveryId: 'del-219',
            courierId: 'courier-old',
            amount: 400,
            reason: EnumCourierCompensationReason.REASSIGNMENT,
          })
        )
        expect(mockDeliveryEventRepo.create).toHaveBeenCalledWith(
          expect.objectContaining({
            deliveryId: 'del-219',
            type: EnumDeliveryEventType.REASSIGNED,
            actor: EnumEventActor.ADMIN,
            eventSource: EnumDeliveryEventSource.OPENCOURIER,
            transitionSuccessful: true,
          }),
          expect.anything()
        )
      }
    )

    // Unknown courier ids must pass the availability guards and reach the existing 404 lookup (never 409).
    test('answers 404 (not 409) when the target courier id does not exist', async () => {
      mockCourierRepo.findById.mockResolvedValue(null)
      mockDeliveryRepo.findByIdOrThrow.mockResolvedValue(ongoingDelivery())
      mockCourierRepo.findByIdOrThrow.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('No Courier found', {
          code: 'P2025',
          clientVersion: '5.3.1',
        })
      )

      let thrown: unknown
      try {
        await domainService.reassignDelivery('del-219', 'courier-missing')
      } catch (err) {
        thrown = err
      }

      expect(thrown).not.toBeInstanceOf(ConflictException)
      const http = formatThroughHttpFilter(thrown)
      expect(http.status).toBe(404)
      expect(http.body).toEqual({
        statusCode: 404,
        code: 'NOT_FOUND',
        message: 'Not found',
      })

      expect(mockCompensationRepo.create).not.toHaveBeenCalled()
      expect(mockDeliveryEventRepo.create).not.toHaveBeenCalled()
    })
  })

  describe('submitDeliveryEvent (admin ACCEPTED / hand offer)', () => {
    test('refuses an OFFLINE rider with 409 RIDER_OFFLINE and writes nothing', async () => {
      mockCourierRepo.findById.mockResolvedValue({
        id: 'courier-offline',
        status: EnumCourierStatus.OFFLINE,
        deactivatedAt: null,
      })

      let thrown: unknown
      try {
        await domainService.submitDeliveryEvent({
          deliveryId: 'del-219-wait',
          eventType: EnumDeliveryEventType.ACCEPTED,
          courierId: 'courier-offline',
        })
      } catch (err) {
        thrown = err
      }

      expect(thrown).toBeInstanceOf(ConflictException)
      const http = formatThroughHttpFilter(thrown)
      expect(http.status).toBe(409)
      expect(http.body).toEqual({
        statusCode: 409,
        error: 'Conflict',
        message: RIDER_OFFLINE_SENTENCE,
        code: 'RIDER_OFFLINE',
      })

      expect(mockDeliveryRepo.findByIdOrThrow).not.toHaveBeenCalled()
      expect(mockDeliveryRepo.claimForRiderWithinBox).not.toHaveBeenCalled()
      expect(mockDeliveryRepo.update).not.toHaveBeenCalled()
      expect(mockDeliveryRepo.updateIfMatches).not.toHaveBeenCalled()
      expect(mockDeliveryEventRepo.create).not.toHaveBeenCalled()
      expect(mockWebsocketDispatcher.sendOfferToCourier).not.toHaveBeenCalled()
    })

    // In production a deactivated rider has status OFFLINE; RIDER_DEACTIVATED must still win over RIDER_OFFLINE.
    test('still refuses a deactivated (and OFFLINE) rider with 409 RIDER_DEACTIVATED before RIDER_OFFLINE and writes nothing', async () => {
      mockCourierRepo.findById.mockResolvedValue({
        id: 'courier-deactivated',
        status: EnumCourierStatus.OFFLINE,
        deactivatedAt: new Date('2026-12-01T10:00:00Z'),
      })

      let thrown: unknown
      try {
        await domainService.submitDeliveryEvent({
          deliveryId: 'del-219-wait',
          eventType: EnumDeliveryEventType.ACCEPTED,
          courierId: 'courier-deactivated',
        })
      } catch (err) {
        thrown = err
      }

      expect(thrown).toBeInstanceOf(ConflictException)
      const http = formatThroughHttpFilter(thrown)
      expect(http.status).toBe(409)
      expect(http.body).toEqual({
        statusCode: 409,
        error: 'Conflict',
        message: RIDER_DEACTIVATED_SENTENCE,
        code: 'RIDER_DEACTIVATED',
      })

      expect(mockDeliveryRepo.findByIdOrThrow).not.toHaveBeenCalled()
      expect(mockDeliveryRepo.claimForRiderWithinBox).not.toHaveBeenCalled()
      expect(mockDeliveryEventRepo.create).not.toHaveBeenCalled()
    })

    test('refuses a rider in an active SOS with ConflictException (409 COURIER_IN_SOS) and writes nothing', async () => {
      mockCourierRepo.findById.mockResolvedValue({
        id: 'courier-sos',
        status: EnumCourierStatus.ONLINE,
        deactivatedAt: null,
      })
      mockCourierRepo.hasActiveSos.mockResolvedValue(true)

      let thrown: unknown
      try {
        await domainService.submitDeliveryEvent({
          deliveryId: 'del-219-wait',
          eventType: EnumDeliveryEventType.ACCEPTED,
          courierId: 'courier-sos',
        })
      } catch (err) {
        thrown = err
      }

      expect(thrown).toBeInstanceOf(ConflictException)
      const http = formatThroughHttpFilter(thrown)
      expect(http.status).toBe(409)
      expect(http.body).toEqual({
        statusCode: 409,
        error: 'Conflict',
        message: SOS_SENTENCES.courierInSos,
        code: 'COURIER_IN_SOS',
      })

      expect(mockDeliveryRepo.findByIdOrThrow).not.toHaveBeenCalled()
      expect(mockDeliveryRepo.claimForRiderWithinBox).not.toHaveBeenCalled()
      expect(mockDeliveryRepo.update).not.toHaveBeenCalled()
      expect(mockDeliveryRepo.updateIfMatches).not.toHaveBeenCalled()
      expect(mockDeliveryEventRepo.create).not.toHaveBeenCalled()
      expect(mockWebsocketDispatcher.sendOfferToCourier).not.toHaveBeenCalled()
    })

    test.each([EnumCourierStatus.ONLINE, EnumCourierStatus.LAST_CALL])(
      'allows admin hand offer (ACCEPTED) to a %s rider and emits the OFFERED DeliveryEvent',
      async (status) => {
        mockCourierRepo.findById.mockResolvedValue({
          id: 'courier-able',
          status,
          deactivatedAt: null,
        })
        const waiting = waitingDelivery()
        const offered = { ...waiting, matchedCourierId: 'courier-able' }
        mockDeliveryRepo.findByIdOrThrow
          .mockResolvedValueOnce(waiting) // submitDeliveryEvent read
          .mockResolvedValueOnce(waiting) // offerDeliveryToCourierAsAdmin read
          .mockResolvedValue(offered)

        await domainService.submitDeliveryEvent({
          deliveryId: 'del-219-wait',
          eventType: EnumDeliveryEventType.ACCEPTED,
          courierId: 'courier-able',
        })

        expect(mockDeliveryRepo.claimForRiderWithinBox).toHaveBeenCalledWith(
          'del-219-wait',
          'courier-able',
          expect.anything(),
          expect.anything(),
          false,
          undefined,
          true
        )
        expect(mockDeliveryEventRepo.create).toHaveBeenCalledWith(
          expect.objectContaining({
            deliveryId: 'del-219-wait',
            type: EnumDeliveryEventType.OFFERED,
            actor: EnumEventActor.ADMIN,
            courierId: 'courier-able',
            transitionSuccessful: true,
          })
        )
      }
    )

    // Row 219: if the rider goes Offline between the pre-check and the locked claim, the hand offer answers 409 RIDER_OFFLINE.
    test('refuses hand offer with 409 RIDER_OFFLINE when the locked claim reports OFFLINE and writes no event', async () => {
      mockCourierRepo.findById.mockResolvedValue({
        id: 'courier-raced-offline',
        status: EnumCourierStatus.ONLINE,
        deactivatedAt: null,
      })
      const waiting = waitingDelivery()
      mockDeliveryRepo.findByIdOrThrow.mockResolvedValue(waiting)
      mockDeliveryRepo.claimForRiderWithinBox.mockResolvedValueOnce({
        outcome: 'OFFLINE',
        heldUnits: 0,
        deliveryUnits: 0,
      })

      let thrown: unknown
      try {
        await domainService.submitDeliveryEvent({
          deliveryId: 'del-219-wait',
          eventType: EnumDeliveryEventType.ACCEPTED,
          courierId: 'courier-raced-offline',
        })
      } catch (err) {
        thrown = err
      }

      expect(thrown).toBeInstanceOf(ConflictException)
      const http = formatThroughHttpFilter(thrown)
      expect(http.status).toBe(409)
      expect(http.body).toEqual({
        statusCode: 409,
        error: 'Conflict',
        message: RIDER_OFFLINE_SENTENCE,
        code: 'RIDER_OFFLINE',
      })
      expect(mockDeliveryRepo.claimForRiderWithinBox).toHaveBeenCalledWith(
        'del-219-wait',
        'courier-raced-offline',
        expect.anything(),
        expect.anything(),
        false,
        undefined,
        true
      )
      expect(mockDeliveryEventRepo.create).not.toHaveBeenCalled()
      expect(mockWebsocketDispatcher.sendOfferToCourier).not.toHaveBeenCalled()
    })

    // Unknown courier ids must pass the availability guards and reach the existing 404 lookup (never 409).
    test('answers 404 (not 409) when the target courier id does not exist', async () => {
      mockCourierRepo.findById.mockResolvedValue(null)
      mockDeliveryRepo.findByIdOrThrow.mockResolvedValue(waitingDelivery())
      mockCourierRepo.findByIdOrThrow.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('No Courier found', {
          code: 'P2025',
          clientVersion: '5.3.1',
        })
      )

      let thrown: unknown
      try {
        await domainService.submitDeliveryEvent({
          deliveryId: 'del-219-wait',
          eventType: EnumDeliveryEventType.ACCEPTED,
          courierId: 'courier-missing',
        })
      } catch (err) {
        thrown = err
      }

      expect(thrown).not.toBeInstanceOf(ConflictException)
      const http = formatThroughHttpFilter(thrown)
      expect(http.status).toBe(404)
      expect(http.body).toEqual({
        statusCode: 404,
        code: 'NOT_FOUND',
        message: 'Not found',
      })

      expect(mockDeliveryRepo.claimForRiderWithinBox).not.toHaveBeenCalled()
      expect(mockDeliveryEventRepo.create).not.toHaveBeenCalled()
    })
  })

  // Admin accept on behalf: delivery is already offered to this rider (matchedCourierId === event.courierId).
  describe('submitDeliveryEvent (admin ACCEPTED on behalf — matchedCourierId === courierId)', () => {
    test('refuses an OFFLINE rider already matched to the delivery with 409 RIDER_OFFLINE before acceptDelivery runs', async () => {
      mockCourierRepo.findById.mockResolvedValue({
        id: 'courier-offline',
        status: EnumCourierStatus.OFFLINE,
        deactivatedAt: null,
      })
      mockDeliveryRepo.findByIdOrThrow.mockResolvedValue(
        waitingDelivery({
          matchedCourierId: 'courier-offline',
          offeredAt: new Date('2026-12-11T10:00:00Z'),
        })
      )
      const acceptSpy = jest.spyOn(domainService, 'acceptDelivery')

      let thrown: unknown
      try {
        await domainService.submitDeliveryEvent({
          deliveryId: 'del-219-wait',
          eventType: EnumDeliveryEventType.ACCEPTED,
          courierId: 'courier-offline',
        })
      } catch (err) {
        thrown = err
      }

      expect(thrown).toBeInstanceOf(ConflictException)
      const http = formatThroughHttpFilter(thrown)
      expect(http.status).toBe(409)
      expect(http.body).toEqual({
        statusCode: 409,
        error: 'Conflict',
        message: RIDER_OFFLINE_SENTENCE,
        code: 'RIDER_OFFLINE',
      })

      expect(acceptSpy).not.toHaveBeenCalled()
      expect(mockDeliveryRepo.findByIdOrThrow).not.toHaveBeenCalled()
      expect(mockDeliveryRepo.updateIfMatches).not.toHaveBeenCalled()
      expect(mockDeliveryEventRepo.create).not.toHaveBeenCalled()
      acceptSpy.mockRestore()
    })

    test.each([EnumCourierStatus.ONLINE, EnumCourierStatus.LAST_CALL])(
      'allows admin accept on behalf for a %s rider already matched, reaches acceptDelivery and emits ACCEPTED',
      async (status) => {
        mockCourierRepo.findById.mockResolvedValue({
          id: 'courier-able',
          status,
          deactivatedAt: null,
          userId: 'user-able',
        })
        const offeredToRider = waitingDelivery({
          matchedCourierId: 'courier-able',
          offeredAt: new Date('2026-12-11T10:00:00Z'),
        })
        const acceptedDelivery = {
          ...offeredToRider,
          status: EnumDeliveryStatus.ACCEPTED,
          courierId: 'courier-able',
          pickupBusinessName: 'Souvlaki Stamatis',
          acceptedAt: new Date('2026-12-11T10:00:05Z'),
          handBackUntil: new Date('2026-12-11T10:01:08Z'),
        }
        // 1: submitDeliveryEvent read; 2: acceptDelivery read; 3: processDeliveryEvent read; 4+: post-accept reload.
        mockDeliveryRepo.findByIdOrThrow
          .mockResolvedValueOnce(offeredToRider)
          .mockResolvedValueOnce(offeredToRider)
          .mockResolvedValueOnce(offeredToRider)
          .mockResolvedValue(acceptedDelivery)
        const acceptSpy = jest.spyOn(domainService, 'acceptDelivery')

        const admin = { id: 'admin-1', email: 'admin@coop.gr', username: 'coordinator' }
        await domainService.submitDeliveryEvent(
          { deliveryId: 'del-219-wait', eventType: EnumDeliveryEventType.ACCEPTED, courierId: 'courier-able' },
          undefined,
          admin
        )

        expect(acceptSpy).toHaveBeenCalledWith('del-219-wait', 'courier-able', false, admin)
        expect(mockDeliveryRepo.claimForRiderWithinBox).not.toHaveBeenCalled()
        expect(mockDeliveryEventRepo.create).toHaveBeenCalledWith(
          expect.objectContaining({
            deliveryId: 'del-219-wait',
            type: EnumDeliveryEventType.ACCEPTED,
            courierId: 'courier-able',
            transitionSuccessful: true,
          })
        )
        // Row 368: the rider is told once, over the live connection and by push, with the hand back's end.
        const told = {
          deliveryId: 'del-219-wait',
          shortId: '9-wait',
          restaurantName: 'Souvlaki Stamatis',
          acceptedAt: '2026-12-11T10:00:05.000Z',
          handBackUntil: '2026-12-11T10:01:08.000Z',
        }
        expect(mockWebsocketDispatcher.sendJobAcceptedByDispatch).toHaveBeenCalledTimes(1)
        expect(mockWebsocketDispatcher.sendJobAcceptedByDispatch).toHaveBeenCalledWith('user-able', told)
        expect(mockOfferPushService.jobAcceptedByDispatch).toHaveBeenCalledTimes(1)
        expect(mockOfferPushService.jobAcceptedByDispatch).toHaveBeenCalledWith('courier-able', told)
        acceptSpy.mockRestore()
      }
    )
  })

  // Row 219 (review fix): every SOS refusal — including the rider's own accept — throws ConflictException
  // so HttpExceptionFilter sends 409 COURIER_IN_SOS and the courier app shows the Greek translation.
  describe('acceptDelivery (rider own accept)', () => {
    test.each([false, true])(
      'refuses a rider in an active SOS with ConflictException (409 COURIER_IN_SOS) and writes nothing (automatic=%s)',
      async (automatic) => {
        mockCourierRepo.findById.mockResolvedValue({
          id: 'courier-sos',
          status: EnumCourierStatus.ONLINE,
          deactivatedAt: null,
        })
        mockCourierRepo.hasActiveSos.mockResolvedValue(true)

        let thrown: unknown
        try {
          await domainService.acceptDelivery('del-219-wait', 'courier-sos', automatic)
        } catch (err) {
          thrown = err
        }

        expect(thrown).toBeInstanceOf(ConflictException)
        expect(thrown).not.toBeInstanceOf(CantUpdateDeliveryStatusError)
        const http = formatThroughHttpFilter(thrown)
        expect(http.status).toBe(409)
        expect(http.body).toEqual({
          statusCode: 409,
          error: 'Conflict',
          message: SOS_SENTENCES.courierInSos,
          code: 'COURIER_IN_SOS',
        })

        expect(mockDeliveryRepo.findByIdOrThrow).not.toHaveBeenCalled()
        expect(mockDeliveryRepo.update).not.toHaveBeenCalled()
        expect(mockDeliveryRepo.updateIfMatches).not.toHaveBeenCalled()
        expect(mockDeliveryEventRepo.create).not.toHaveBeenCalled()
      }
    )
  })
})

import { ArgumentsHost, BadRequestException, ConflictException, NotFoundException, ValidationPipe } from '@nestjs/common'
import { HttpExceptionFilter } from 'src/filters/HttpExceptions.filter'
import {
  EnumDeliveryEventSource,
  EnumDeliveryEventType,
  EnumDeliveryStatus,
  EnumEventActor,
  EnumCourierCompensationReason,
  EnumCancelledBy,
  EnumHarshWeather,
  EnumQuoteSource,
  Prisma,
} from '@prisma/types'
import { DeliveryDomainService, arrivalHow } from './delivery.domain.service'
import { DeliveryRepository } from 'src/persistence/repositories/delivery.repository'
import { EventEmitter2 } from '@nestjs/event-emitter'
import { CacheService } from 'src/services/cache/cache.service'
import { DeliveryEventService } from 'src/services/delivery-event/delivery-event.service'
import { CourierRepository } from 'src/persistence/repositories/courier.repository'
import { CourierCompensationRepository } from 'src/persistence/repositories/courier-compensation.repository'
import { ConfigDomainService } from '../config/config.domain.service'
import {
  ADMIN_REASON_ONLY_ON_CANCEL_MESSAGE,
  ADMIN_REJECTED_REFUSED_MESSAGE,
  ADMIN_STEP_NEEDS_RIDER_MESSAGE,
  CantUpdateDeliveryStatusError,
} from 'src/errors'
import { DeliverySubmitEventAdminInput } from 'src/rest-api/delivery/admin/queries/delivery-submit-event.admin.input'
import { RIDER_OFFLINE_SENTENCE } from 'src/domains/courier/account-upkeep'
import { eventText } from 'src/domains/delivery-event/event-text'

describe('DeliveryDomainService', () => {
  let service: DeliveryDomainService
  let mockDeliveryRepository: jest.Mocked<DeliveryRepository>
  let mockEventEmitter: jest.Mocked<EventEmitter2>
  let mockCacheService: jest.Mocked<CacheService>
  let mockDeliveryEventService: jest.Mocked<DeliveryEventService>
  let mockCourierRepository: jest.Mocked<CourierRepository>
  let mockCourierCompensationRepository: jest.Mocked<CourierCompensationRepository>
  let mockConfigDomainService: jest.Mocked<ConfigDomainService>

  beforeEach(() => {
    // Plain-object mocks for all constructor dependencies
    mockDeliveryRepository = {
      findById: jest.fn(),
      findByIdOrThrow: jest.fn(),
      findByIdOrThrowWithLocations: jest.fn(),
      findByDeliveryQuoteId: jest.fn(),
      findManyPaginated: jest.fn(),
      update: jest.fn(),
      updateIfMatches: jest.fn().mockResolvedValue(true),
      create: jest.fn(),
      findPartnerCharge: jest.fn(),
      findPaymentsAndCharges: jest.fn(),
      inTransaction: jest.fn(async (work: any) => work({ _tx: true })),
    } as unknown as jest.Mocked<DeliveryRepository>

    mockEventEmitter = {
      emit: jest.fn(),
    } as unknown as jest.Mocked<EventEmitter2>

    mockCacheService = {
      getOrDefault: jest.fn().mockResolvedValue([]),
      save: jest.fn().mockResolvedValue(undefined),
      delete: jest.fn().mockResolvedValue(undefined),
      addWithOwnExpiry: jest.fn().mockResolvedValue(undefined),
      removeMember: jest.fn().mockResolvedValue(undefined),
      membersStillCounting: jest.fn().mockResolvedValue([]),
    } as unknown as jest.Mocked<CacheService>

    mockDeliveryEventService = {
      processDeliveryEvent: jest.fn().mockResolvedValue(undefined),
      // Row 368: an admin's accept tells the rider.
      notifyJobAcceptedByDispatch: jest.fn().mockResolvedValue(undefined),
      // No dispatch stop is on in these tests (spec 0014).
      refuseIfDispatchStopped: jest.fn().mockResolvedValue(undefined),
      // No courier is in SOS by default in these tests (spec 0022).
      refuseIfCourierInSos: jest.fn().mockResolvedValue(undefined),
      // Spec 0051 (cross check 7): accept, reassign and an admin hand offer ask this first.
      refuseIfCourierDeactivated: jest.fn().mockResolvedValue(undefined),
      // Row 219: reassign and an admin hand offer refuse an Offline rider before writing.
      refuseIfCourierOffline: jest.fn().mockResolvedValue(undefined),
      // Spec 0046 (AC-4): the admin paths ask this before writing; no sibling leg held by default.
      refuseIfCourierHoldsSiblingLeg: jest.fn().mockResolvedValue(undefined),
      // Spec 0048 (cross check 10): a third delivery is refused before the box question.
      refuseIfCourierHoldsTwo: jest.fn().mockResolvedValue(undefined),
      isCourierDeactivatedAfterTake: jest.fn().mockResolvedValue(false),
      offerDeliveryToCourierAsAdmin: jest.fn(),
      occurredAtForCourierTap: jest.fn(),
      hasSuccessfulReassignedWithMessage: jest.fn().mockResolvedValue(true),
      recordBoxEvent: jest.fn().mockResolvedValue(undefined),
      saveRecordInTransaction: jest.fn().mockResolvedValue(undefined),
      writeWithEvent: jest.fn().mockResolvedValue(true),
      followUpDecline: jest.fn().mockResolvedValue(undefined),
    } as unknown as jest.Mocked<DeliveryEventService>

    mockCourierRepository = {
      findByIdOrThrow: jest.fn().mockResolvedValue({ id: 'courier-new' }),
      heldBoxUnits: jest.fn().mockResolvedValue(0),
    } as unknown as jest.Mocked<CourierRepository>

    mockCourierCompensationRepository = {
      create: jest.fn().mockResolvedValue({ id: 'comp-1' } as any),
      deleteById: jest.fn().mockResolvedValue(undefined),
    } as unknown as jest.Mocked<CourierCompensationRepository>

    mockConfigDomainService = {
      instanceConfig: {
        getReassignmentPayoutPolicies: jest.fn().mockResolvedValue({
          FULL_COMPENSATION: 100,
          HALF_COMPENSATION: 50,
          NO_COMPENSATION: 0,
        }),
        getReassignmentPayoutDefaultPolicy: jest.fn().mockResolvedValue('FULL_COMPENSATION'),
        getBoxDefaultSize: jest.fn().mockResolvedValue('MEDIUM'),
        getBoxUnitsSmall: jest.fn().mockResolvedValue(30),
        getBoxUnitsMedium: jest.fn().mockResolvedValue(50),
        getBoxUnitsLarge: jest.fn().mockResolvedValue(100),
        getOfferSkipMinutes: jest.fn().mockResolvedValue(20),
      },
    } as unknown as jest.Mocked<ConfigDomainService>

    service = new DeliveryDomainService(
      mockDeliveryRepository,
      mockEventEmitter,
      mockCacheService,
      mockDeliveryEventService,
      mockCourierRepository,
      mockCourierCompensationRepository,
      mockConfigDomainService,
      // PartnerRepository (spec 0023): only create() reads it; its tests are in ready-signals.domain.active.spec.ts.
      { findById: jest.fn().mockResolvedValue(null) } as any
    )
  })

  describe('reassignDelivery', () => {
    test('refuses reassignment with CantUpdateDeliveryStatusError when dispatch is stopped (spec 0014, AC-4)', async () => {
      mockDeliveryEventService.refuseIfDispatchStopped.mockRejectedValueOnce(
        new CantUpdateDeliveryStatusError('Dispatch is stopped until 17:00.')
      )

      await expect(service.reassignDelivery('del-stopped', 'courier-new')).rejects.toThrow(
        'Dispatch is stopped until 17:00.'
      )
      expect(mockDeliveryRepository.findByIdOrThrow).not.toHaveBeenCalled()
      expect(mockDeliveryEventService.processDeliveryEvent).not.toHaveBeenCalled()
      expect(mockCourierCompensationRepository.create).not.toHaveBeenCalled()
    })

    // Spec 0051 (cross check 7): an admin cannot reassign a delivery to a deactivated rider (409).
    test('refuses reassignment to a deactivated rider with 409 before reading the delivery or writing an award (spec 0051)', async () => {
      mockDeliveryEventService.refuseIfCourierDeactivated.mockRejectedValueOnce(
        new ConflictException("This rider's account is deactivated.")
      )

      const call = service.reassignDelivery('del-1', 'courier-deactivated')
      await expect(call).rejects.toThrow(ConflictException)
      await expect(call).rejects.toThrow("This rider's account is deactivated.")

      expect(mockDeliveryEventService.refuseIfCourierDeactivated).toHaveBeenCalledWith('courier-deactivated')
      expect(mockDeliveryRepository.findByIdOrThrow).not.toHaveBeenCalled()
      expect(mockDeliveryEventService.processDeliveryEvent).not.toHaveBeenCalled()
      expect(mockCourierCompensationRepository.create).not.toHaveBeenCalled()
    })

    // Row 219: an admin cannot reassign a delivery to an Offline rider (409 RIDER_OFFLINE); nothing is written.
    test('refuses reassignment to an Offline rider with 409 before reading the delivery, writing an award, event or update (row 219)', async () => {
      mockDeliveryEventService.refuseIfCourierOffline.mockRejectedValueOnce(
        new ConflictException(RIDER_OFFLINE_SENTENCE)
      )

      const call = service.reassignDelivery('del-1', 'courier-offline')
      await expect(call).rejects.toBeInstanceOf(ConflictException)
      await expect(call).rejects.toMatchObject({ status: 409, message: RIDER_OFFLINE_SENTENCE })

      expect(mockDeliveryEventService.refuseIfCourierOffline).toHaveBeenCalledWith('courier-offline')
      expect(mockDeliveryRepository.findByIdOrThrow).not.toHaveBeenCalled()
      expect(mockDeliveryRepository.update).not.toHaveBeenCalled()
      expect(mockDeliveryRepository.updateIfMatches).not.toHaveBeenCalled()
      expect(mockDeliveryEventService.processDeliveryEvent).not.toHaveBeenCalled()
      expect(mockDeliveryEventService.writeWithEvent).not.toHaveBeenCalled()
      expect(mockCourierCompensationRepository.create).not.toHaveBeenCalled()
      expect(mockCacheService.addWithOwnExpiry).not.toHaveBeenCalled()
    })

    test('refuses reassignment with ConflictException when new courier has active SOS before reading delivery (spec 0022, AC-7; row 219)', async () => {
      mockDeliveryEventService.refuseIfCourierInSos.mockRejectedValueOnce(
        new ConflictException('This rider has an active SOS and cannot be given a delivery until it ends.')
      )

      const call = service.reassignDelivery('del-sos', 'courier-in-sos')
      await expect(call).rejects.toBeInstanceOf(ConflictException)
      await expect(call).rejects.toThrow(
        'This rider has an active SOS and cannot be given a delivery until it ends.'
      )
      expect(mockDeliveryEventService.refuseIfCourierInSos).toHaveBeenCalledWith('courier-in-sos')
      expect(mockDeliveryRepository.findByIdOrThrow).not.toHaveBeenCalled()
      expect(mockDeliveryEventService.processDeliveryEvent).not.toHaveBeenCalled()
      expect(mockCourierCompensationRepository.create).not.toHaveBeenCalled()
    })

    // Test Plan Case 17 (guards): Non-ongoing status (e.g. DROPPED_OFF, CREATED, ASSIGNING_COURIER)
    test('throws CantUpdateDeliveryStatusError and performs no side effects when delivery is not in an ongoing status', async () => {
      const nonOngoingStatuses = [
        EnumDeliveryStatus.DROPPED_OFF,
        EnumDeliveryStatus.CREATED,
        EnumDeliveryStatus.ASSIGNING_COURIER,
      ]

      for (const status of nonOngoingStatuses) {
        mockDeliveryRepository.findByIdOrThrow.mockResolvedValueOnce({
          id: 'del-1',
          status,
          courierId: 'courier-old',
        } as any)

        await expect(
          service.reassignDelivery('del-1', 'courier-new')
        ).rejects.toThrow(CantUpdateDeliveryStatusError)
      }

      // Neither processDeliveryEvent nor compensation create should be called
      expect(mockDeliveryEventService.processDeliveryEvent).not.toHaveBeenCalled()
      expect(mockCourierCompensationRepository.create).not.toHaveBeenCalled()
    })

    // Test Plan Case 17 (guards): Reassigning to the currently assigned courier
    test('throws BadRequestException when newCourierId is equal to the currently assigned courierId', async () => {
      mockDeliveryRepository.findByIdOrThrow.mockResolvedValueOnce({
        id: 'del-1',
        status: EnumDeliveryStatus.PICKED_UP,
        courierId: 'courier-same',
      } as any)

      await expect(
        service.reassignDelivery('del-1', 'courier-same')
      ).rejects.toThrow(BadRequestException)

      expect(mockDeliveryEventService.processDeliveryEvent).not.toHaveBeenCalled()
      expect(mockCourierCompensationRepository.create).not.toHaveBeenCalled()
    })

    // Test Plan Case 17 (guards): Ongoing status with null courierId
    test('throws CantUpdateDeliveryStatusError when delivery has no assigned courierId despite being in an ongoing status', async () => {
      mockDeliveryRepository.findByIdOrThrow.mockResolvedValueOnce({
        id: 'del-no-courier',
        status: EnumDeliveryStatus.PICKED_UP,
        courierId: null,
      } as any)

      await expect(
        service.reassignDelivery('del-no-courier', 'courier-new')
      ).rejects.toThrow(CantUpdateDeliveryStatusError)

      expect(mockDeliveryEventService.processDeliveryEvent).not.toHaveBeenCalled()
      expect(mockCourierCompensationRepository.create).not.toHaveBeenCalled()
    })

    // Test Plan Case 17 (guards): Unknown newCourierId
    test('throws NotFoundException when newCourierId is not found in courierRepository', async () => {
      mockDeliveryRepository.findByIdOrThrow.mockResolvedValueOnce({
        id: 'del-1',
        status: EnumDeliveryStatus.PICKED_UP,
        courierId: 'courier-old',
      } as any)

      mockCourierRepository.findByIdOrThrow.mockRejectedValueOnce(new NotFoundException('Courier not found'))

      await expect(
        service.reassignDelivery('del-1', 'unknown-courier')
      ).rejects.toThrow(NotFoundException)

      expect(mockDeliveryEventService.processDeliveryEvent).not.toHaveBeenCalled()
      expect(mockCourierCompensationRepository.create).not.toHaveBeenCalled()
    })

    // Test Plan Cases 7, 8, 9: Happy path reassignment with award-first ordering, DeliveryEvent emission, and exact message match
    test('successfully reassigns delivery: creates compensation row BEFORE event, emits DeliveryReassignedEvent, and adds dropped rider to rejected list', async () => {
      // 1. Initial state before reassignment: status PICKED_UP, courierId 'courier-old', totalCompensation 350
      const initialDelivery = {
        id: 'del-happy',
        status: EnumDeliveryStatus.PICKED_UP,
        courierId: 'courier-old',
        matchedCourierId: null,
        totalCompensation: 350,
        currencyCode: 'EUR',
      }

      // 2. Reloaded state after processDeliveryEvent: status ASSIGNING_COURIER, matchedCourierId 'courier-new', recomputed totalCompensation 400
      const reloadedDelivery = {
        id: 'del-happy',
        status: EnumDeliveryStatus.ASSIGNING_COURIER,
        matchedCourierId: 'courier-new',
        courierId: null,
        totalCompensation: 400, // Recomputed for new rider
        currencyCode: 'EUR',
      }

      mockDeliveryRepository.findByIdOrThrow
        .mockResolvedValueOnce(initialDelivery as any)
        .mockResolvedValueOnce(reloadedDelivery as any)

      const result = await service.reassignDelivery('del-happy', 'courier-new', undefined, 'Admin note')

      // Case 7: Assert compensation row creation happened BEFORE emitting event
      const createOrder = mockCourierCompensationRepository.create.mock.invocationCallOrder[0]
      const processEventOrder = mockDeliveryEventService.processDeliveryEvent.mock.invocationCallOrder[0]
      expect(createOrder).toBeDefined()
      expect(processEventOrder).toBeDefined()
      expect(createOrder!).toBeLessThan(processEventOrder!)

      // Case 7: Assert CourierCompensation created with PRE-reassignment amount (350), NOT recomputed 400
      expect(mockCourierCompensationRepository.create).toHaveBeenCalledWith({
        amount: 350,
        currencyCode: 'EUR',
        reason: EnumCourierCompensationReason.REASSIGNMENT,
        policy: 'FULL_COMPENSATION',
        message: expect.stringContaining('Admin reassigned delivery'),
        courierId: 'courier-old',
        deliveryId: 'del-happy',
      })

      // Case 7: Assert deleteById was NOT called on happy path
      expect(mockCourierCompensationRepository.deleteById).not.toHaveBeenCalled()

      // Case 8: Assert DeliveryReassignedEvent emission with exact required fields and message format
      const awardMessage =
        'Admin reassigned delivery from courier courier-old to courier courier-new; ' +
        'payout policy FULL_COMPENSATION awards 350 EUR (cents) to the dropped courier: Admin note'
      const expectedEventMessage = `${awardMessage} (award comp-1)`

      expect(mockDeliveryEventService.processDeliveryEvent).toHaveBeenCalledWith({
        deliveryId: 'del-happy',
        type: EnumDeliveryEventType.REASSIGNED,
        actor: EnumEventActor.ADMIN,
        source: EnumDeliveryEventSource.OPENCOURIER,
        courierId: 'courier-new',
        droppedCourierId: 'courier-old',
        message: expectedEventMessage,
        adminUserId: null,
        payout: {
          compensationId: 'comp-1',
          amount: 350,
          currency: 'EUR',
          policy: 'FULL_COMPENSATION',
        },
        messageCode: 'REASSIGNED_WITH_NOTE',
        messageParams: {
          policy: 'FULL_COMPENSATION',
          amount: 350,
          currency: 'EUR',
          droppedCourierId: 'courier-old',
          newCourierId: 'courier-new',
          note: 'Admin note',
          awardId: 'comp-1',
        },
      })

      // Case 9: Assert award row message and event message: event message ends with its award id
      const createCallArg = mockCourierCompensationRepository.create.mock.calls[0]![0]
      const processEventCallArg = mockDeliveryEventService.processDeliveryEvent.mock.calls[0]![0] as any
      expect(createCallArg.message).toEqual(awardMessage)
      expect(processEventCallArg.message).toEqual(`${createCallArg.message} (award comp-1)`)

      // Assert dropped courier added to rejected list (Redis cache) with a per-act claim
      expect(mockCacheService.addWithOwnExpiry).toHaveBeenCalledTimes(1)
      expect(mockCacheService.addWithOwnExpiry).toHaveBeenCalledWith(
        expect.stringContaining('del-happy'),
        expect.stringMatching(/^courier-old\|/),
        expect.any(Number),
        expect.any(Number)
      )

      // Assert returned delivery is the reloaded entity
      expect(result).toEqual(reloadedDelivery)
    })

    // Test Plan Cases 10 & 16: Anti-silent-drop guard when state transition does not take effect (award created, then deleted)
    test('throws CantUpdateDeliveryStatusError, rolls back compensation award, and logs at error level when processDeliveryEvent does not update status/matchedCourierId', async () => {
      const loggerSpy = jest.spyOn((service as any).logger, 'error').mockImplementation(() => {})

      const initialDelivery = {
        id: 'del-stuck',
        status: EnumDeliveryStatus.PICKED_UP,
        courierId: 'courier-old',
        totalCompensation: 500,
        currencyCode: 'EUR',
      }

      // Mocked reload returns unchanged status (transition dropped or failed)
      const unchangedDelivery = {
        id: 'del-stuck',
        status: EnumDeliveryStatus.PICKED_UP, // Still PICKED_UP!
        courierId: 'courier-old',
        matchedCourierId: null,
        totalCompensation: 500,
        currencyCode: 'EUR',
      }

      mockDeliveryRepository.findByIdOrThrow
        .mockResolvedValueOnce(initialDelivery as any)
        .mockResolvedValueOnce(unchangedDelivery as any)

      mockDeliveryEventService.hasSuccessfulReassignedWithMessage.mockResolvedValueOnce(false)

      await expect(
        service.reassignDelivery('del-stuck', 'courier-new')
      ).rejects.toThrow(CantUpdateDeliveryStatusError)

      // processDeliveryEvent was attempted
      expect(mockDeliveryEventService.processDeliveryEvent).toHaveBeenCalled()
      // Under new ordering, create IS called first
      expect(mockCourierCompensationRepository.create).toHaveBeenCalledTimes(1)
      // And then deleteById is called to rollback the award
      expect(mockCourierCompensationRepository.deleteById).toHaveBeenCalledWith('comp-1')

      // Case 16: Logged at error level carrying the required fields
      expect(loggerSpy).toHaveBeenCalledWith(
        expect.stringMatching(/deliveryId=del-stuck.*droppedCourierId=courier-old.*amount=500.*policy=FULL_COMPENSATION/)
      )
    })

    test('Spec 0035 AC-23: award stands when hasSuccessfulReassignedWithMessage is true even if reloaded delivery has moved on / changed', async () => {
      const initialDelivery = {
        id: 'del-moved-on',
        status: EnumDeliveryStatus.PICKED_UP,
        courierId: 'courier-old',
        totalCompensation: 500,
        currencyCode: 'EUR',
      }
      // Delivery status moved on (e.g. accepted by third courier or already delivered)
      const movedOnDelivery = {
        id: 'del-moved-on',
        status: EnumDeliveryStatus.ACCEPTED,
        courierId: 'courier-third',
        matchedCourierId: null,
        totalCompensation: 500,
        currencyCode: 'EUR',
      }

      mockDeliveryRepository.findByIdOrThrow
        .mockResolvedValueOnce(initialDelivery as any)
        .mockResolvedValueOnce(movedOnDelivery as any)

      mockDeliveryEventService.hasSuccessfulReassignedWithMessage.mockResolvedValueOnce(true)

      const result = await service.reassignDelivery('del-moved-on', 'courier-new')

      // Award stands: create was called, deleteById was NOT called
      expect(mockCourierCompensationRepository.create).toHaveBeenCalled()
      expect(mockCourierCompensationRepository.deleteById).not.toHaveBeenCalled()
      expect(result).toEqual(movedOnDelivery)
    })

    test('Spec 0064 AC-8 (replaces decision 24.40 branch): when hasSuccessfulReassignedWithMessage is false, even if dropped rider is off reloaded delivery, award and skip claim are taken back and CantUpdateDeliveryStatusError is thrown', async () => {
      jest.spyOn((service as any).logger, 'error').mockImplementation(() => {})

      const initialDelivery = {
        id: 'del-looks-reassigned',
        status: EnumDeliveryStatus.PICKED_UP,
        courierId: 'courier-old',
        totalCompensation: 500,
        currencyCode: 'EUR',
      }
      // Reloaded delivery shows courierId is null (e.g. another act such as hand-back took the rider off first)
      const reassignedLookingDelivery = {
        id: 'del-looks-reassigned',
        status: EnumDeliveryStatus.ASSIGNING_COURIER,
        courierId: null,
        matchedCourierId: 'courier-new',
        totalCompensation: 500,
        currencyCode: 'EUR',
      }

      mockDeliveryRepository.findByIdOrThrow
        .mockResolvedValueOnce(initialDelivery as any)
        .mockResolvedValueOnce(reassignedLookingDelivery as any)

      mockDeliveryEventService.hasSuccessfulReassignedWithMessage.mockResolvedValueOnce(false)

      await expect(service.reassignDelivery('del-looks-reassigned', 'courier-new')).rejects.toThrow(
        CantUpdateDeliveryStatusError
      )

      // Spec 0064 AC-8: since move and REASSIGNED row commit together, no row means nothing moved;
      // award and skip-list claim must be taken back.
      expect(mockCourierCompensationRepository.deleteById).toHaveBeenCalledWith('comp-1')
      const addedClaim = mockCacheService.addWithOwnExpiry.mock.calls[0]?.[1]
      expect(addedClaim).toBeDefined()
      expect(mockCacheService.removeMember).toHaveBeenCalledWith(expect.stringContaining('del-looks-reassigned'), addedClaim)
      expect(mockDeliveryEventService.recordBoxEvent).not.toHaveBeenCalled()
    })

    test('Spec 0064 AC-8: when hasSuccessfulReassignedWithMessage is false and rider is off delivery even with confirmOverCapacity, takes back award and skip claim, throws CantUpdateDeliveryStatusError, and records no BOX_OVER_CAPACITY_CONFIRMED', async () => {
      jest.spyOn((service as any).logger, 'error').mockImplementation(() => {})

      const initialDelivery = {
        id: 'del-ac8-handed-back',
        status: EnumDeliveryStatus.ACCEPTED,
        courierId: 'courier-old',
        boxUnits: 50,
        totalCompensation: 500,
        currencyCode: 'EUR',
      }
      // Rider handed the job back before REASSIGNED ran: reloaded delivery has courierId null (or another rider).
      const handedBackDelivery = {
        id: 'del-ac8-handed-back',
        status: EnumDeliveryStatus.ASSIGNING_COURIER,
        courierId: null,
        matchedCourierId: null,
        boxUnits: 50,
        totalCompensation: 500,
        currencyCode: 'EUR',
      }

      mockCourierRepository.heldBoxUnits.mockResolvedValueOnce(70) // 70 + 50 > 100 triggers over-capacity confirm
      mockDeliveryRepository.findByIdOrThrow
        .mockResolvedValueOnce(initialDelivery as any)
        .mockResolvedValueOnce(handedBackDelivery as any)
      mockDeliveryEventService.hasSuccessfulReassignedWithMessage.mockResolvedValueOnce(false)

      await expect(
        service.reassignDelivery('del-ac8-handed-back', 'courier-new', undefined, undefined, {
          confirmOverCapacity: true,
          admin: { id: 'admin-1', email: 'admin@coop.test', username: 'admin1' },
        })
      ).rejects.toThrow(CantUpdateDeliveryStatusError)

      expect(mockCourierCompensationRepository.deleteById).toHaveBeenCalledWith('comp-1')
      const addedClaim = mockCacheService.addWithOwnExpiry.mock.calls[0]?.[1]
      expect(addedClaim).toMatch(/^courier-old\|/)
      expect(mockCacheService.removeMember).toHaveBeenCalledWith(
        expect.stringContaining('del-ac8-handed-back'),
        addedClaim
      )
      expect(mockDeliveryEventService.recordBoxEvent).not.toHaveBeenCalled()
    })

    test('Spec 0064 AC-8: when hasSuccessfulReassignedWithMessage throws, award still stands, skip claim is kept, REASSIGNMENT_OUTCOME_UNKNOWN is logged, and error is rethrown', async () => {
      const loggerSpy = jest.spyOn((service as any).logger, 'error').mockImplementation(() => {})

      const initialDelivery = {
        id: 'del-ac8-lookup-throws',
        status: EnumDeliveryStatus.PICKED_UP,
        courierId: 'courier-old',
        totalCompensation: 500,
        currencyCode: 'EUR',
      }
      const reloadedDelivery = {
        id: 'del-ac8-lookup-throws',
        status: EnumDeliveryStatus.ASSIGNING_COURIER,
        courierId: null,
        matchedCourierId: 'courier-new',
        totalCompensation: 500,
        currencyCode: 'EUR',
      }

      mockDeliveryRepository.findByIdOrThrow
        .mockResolvedValueOnce(initialDelivery as any)
        .mockResolvedValueOnce(reloadedDelivery as any)
      mockDeliveryEventService.hasSuccessfulReassignedWithMessage.mockRejectedValueOnce(
        new Error('DB connection lost checking trail')
      )

      await expect(service.reassignDelivery('del-ac8-lookup-throws', 'courier-new')).rejects.toThrow(
        'DB connection lost checking trail'
      )

      // Cannot tell whether the move landed: protect rider pay (binding value 4) and log loudly.
      expect(mockCourierCompensationRepository.deleteById).not.toHaveBeenCalled()
      expect(mockCacheService.removeMember).not.toHaveBeenCalled()
      expect(loggerSpy).toHaveBeenCalledWith(
        expect.stringContaining('REASSIGNMENT_OUTCOME_UNKNOWN'),
        expect.anything()
      )
    })

    test.each([
      {
        label: 'without a note (REASSIGNED)',
        note: undefined,
        expectedText: eventText('REASSIGNED', {
          droppedCourierId: 'courier-old',
          newCourierId: 'courier-new',
          policy: 'FULL_COMPENSATION',
          amount: 500,
          currency: 'EUR',
          awardId: 'comp-1',
        }),
      },
      {
        label: 'with a note (REASSIGNED_WITH_NOTE)',
        note: 'Rider broke down',
        expectedText: eventText('REASSIGNED_WITH_NOTE', {
          droppedCourierId: 'courier-old',
          newCourierId: 'courier-new',
          policy: 'FULL_COMPENSATION',
          amount: 500,
          currency: 'EUR',
          note: 'Rider broke down',
          awardId: 'comp-1',
        }),
      },
    ])(
      'Spec 0064 AC-8 (Fable minor 3): reassignDelivery $label passes exact eventText fields on REASSIGNED event and queries hasSuccessfulReassignedWithMessage with that exact message',
      async ({ note, expectedText }) => {
        const deliveryId = 'del-ac8-text-link'
        const initialDelivery = {
          id: deliveryId,
          status: EnumDeliveryStatus.PICKED_UP,
          courierId: 'courier-old',
          totalCompensation: 500,
          currencyCode: 'EUR',
        }
        const reloadedDelivery = {
          id: deliveryId,
          status: EnumDeliveryStatus.ASSIGNING_COURIER,
          courierId: null,
          matchedCourierId: 'courier-new',
          totalCompensation: 500,
          currencyCode: 'EUR',
        }

        mockDeliveryRepository.findByIdOrThrow
          .mockResolvedValueOnce(initialDelivery as any)
          .mockResolvedValueOnce(reloadedDelivery as any)
        mockDeliveryEventService.hasSuccessfulReassignedWithMessage.mockResolvedValueOnce(true)

        await service.reassignDelivery(deliveryId, 'courier-new', undefined, note)

        // The event passed to processDeliveryEvent carries the exact eventText output (including awardId).
        const emittedEvent = mockDeliveryEventService.processDeliveryEvent.mock.calls[0]![0] as any
        expect(emittedEvent.type).toBe(EnumDeliveryEventType.REASSIGNED)
        expect(emittedEvent.message).toBe(expectedText.message)
        expect(emittedEvent.messageCode).toBe(expectedText.messageCode)
        expect(emittedEvent.messageParams).toEqual(expectedText.messageParams)

        // hasSuccessfulReassignedWithMessage queries for the exact same message string carried on the event.
        expect(mockDeliveryEventService.hasSuccessfulReassignedWithMessage).toHaveBeenCalledWith(
          deliveryId,
          emittedEvent.message
        )
      }
    )

    test('decision 24.40 / AC-23: successful row found decides regardless of reloaded delivery: award stands and no REASSIGNMENT_OUTCOME_UNKNOWN log even if reloaded delivery still shows dropped rider', async () => {
      const loggerSpy = jest.spyOn((service as any).logger, 'error').mockImplementation(() => {})

      const initialDelivery = {
        id: 'del-row-found-stale-reload',
        status: EnumDeliveryStatus.PICKED_UP,
        courierId: 'courier-old',
        totalCompensation: 500,
        currencyCode: 'EUR',
      }
      // Stale read shows the dropped rider still assigned
      const staleReloadedDelivery = {
        id: 'del-row-found-stale-reload',
        status: EnumDeliveryStatus.PICKED_UP,
        courierId: 'courier-old',
        matchedCourierId: null,
        totalCompensation: 500,
        currencyCode: 'EUR',
      }

      mockDeliveryRepository.findByIdOrThrow
        .mockResolvedValueOnce(initialDelivery as any)
        .mockResolvedValueOnce(staleReloadedDelivery as any)

      // Event row was found on the trail!
      mockDeliveryEventService.hasSuccessfulReassignedWithMessage.mockResolvedValueOnce(true)

      const result = await service.reassignDelivery('del-row-found-stale-reload', 'courier-new')

      // Award stands: deleteById is NOT called
      expect(mockCourierCompensationRepository.deleteById).not.toHaveBeenCalled()
      // Returns reloaded delivery
      expect(result).toEqual(staleReloadedDelivery)
      // No REASSIGNMENT_OUTCOME_UNKNOWN logged
      expect(loggerSpy).not.toHaveBeenCalledWith(
        expect.stringContaining('REASSIGNMENT_OUTCOME_UNKNOWN')
      )
    })

    test('decision 24.40 / AC-23: successful row found while rider is off delivery logs no REASSIGNMENT_OUTCOME_UNKNOWN and rolls nothing back', async () => {
      const loggerSpy = jest.spyOn((service as any).logger, 'error').mockImplementation(() => {})

      const initialDelivery = {
        id: 'del-row-found-rider-off',
        status: EnumDeliveryStatus.PICKED_UP,
        courierId: 'courier-old',
        totalCompensation: 500,
        currencyCode: 'EUR',
      }
      const reassignedDelivery = {
        id: 'del-row-found-rider-off',
        status: EnumDeliveryStatus.ASSIGNING_COURIER,
        courierId: null,
        matchedCourierId: 'courier-new',
        totalCompensation: 500,
        currencyCode: 'EUR',
      }

      mockDeliveryRepository.findByIdOrThrow
        .mockResolvedValueOnce(initialDelivery as any)
        .mockResolvedValueOnce(reassignedDelivery as any)

      // Event row was found on the trail!
      mockDeliveryEventService.hasSuccessfulReassignedWithMessage.mockResolvedValueOnce(true)

      const result = await service.reassignDelivery('del-row-found-rider-off', 'courier-new')

      // Award stands: deleteById is NOT called
      expect(mockCourierCompensationRepository.deleteById).not.toHaveBeenCalled()
      expect(result).toEqual(reassignedDelivery)
      // Must NOT log REASSIGNMENT_OUTCOME_UNKNOWN
      expect(loggerSpy).not.toHaveBeenCalledWith(
        expect.stringContaining('REASSIGNMENT_OUTCOME_UNKNOWN')
      )
    })

    test('decision 24.40: no successful row found and reloaded delivery still has dropped rider: award is rolled back with deleteById and throws CantUpdateDeliveryStatusError', async () => {
      jest.spyOn((service as any).logger, 'error').mockImplementation(() => {})

      const initialDelivery = {
        id: 'del-no-row-dropped-rider-still-on',
        status: EnumDeliveryStatus.PICKED_UP,
        courierId: 'courier-old',
        totalCompensation: 500,
        currencyCode: 'EUR',
      }
      const reloadedWithSameRider = {
        id: 'del-no-row-dropped-rider-still-on',
        status: EnumDeliveryStatus.PICKED_UP,
        courierId: 'courier-old', // still on delivery
        matchedCourierId: null,
        totalCompensation: 500,
        currencyCode: 'EUR',
      }

      mockDeliveryRepository.findByIdOrThrow
        .mockResolvedValueOnce(initialDelivery as any)
        .mockResolvedValueOnce(reloadedWithSameRider as any)

      mockDeliveryEventService.hasSuccessfulReassignedWithMessage.mockResolvedValueOnce(false)

      await expect(
        service.reassignDelivery('del-no-row-dropped-rider-still-on', 'courier-new')
      ).rejects.toThrow(CantUpdateDeliveryStatusError)

      // Award is rolled back
      expect(mockCourierCompensationRepository.deleteById).toHaveBeenCalledWith('comp-1')
    })

    test('decision 24.41 / Spec 0035 AC-23: event message ends with (award <id>), hasSuccessfulReassignedWithMessage queried with exact full message, and second reassign between same two riders with failed attempt does not match first attempt message so its award is rolled back', async () => {
      jest.spyOn((service as any).logger, 'error').mockImplementation(() => {})
      const deliveryId = 'del-double-reassign'
      const droppedCourierId = 'courier-A'
      const newCourierId = 'courier-B'

      const deliveryStateBeforeFirst = {
        id: deliveryId,
        status: EnumDeliveryStatus.PICKED_UP,
        courierId: droppedCourierId,
        matchedCourierId: null,
        totalCompensation: 300,
        currencyCode: 'EUR',
      }
      const deliveryStateAfterFirst = {
        id: deliveryId,
        status: EnumDeliveryStatus.ASSIGNING_COURIER,
        courierId: null,
        matchedCourierId: newCourierId,
        totalCompensation: 300,
        currencyCode: 'EUR',
      }

      // First attempt: compensation id is 'comp-attempt-1'
      mockCourierCompensationRepository.create.mockResolvedValueOnce({ id: 'comp-attempt-1' } as any)
      mockDeliveryRepository.findByIdOrThrow
        .mockResolvedValueOnce(deliveryStateBeforeFirst as any)
        .mockResolvedValueOnce(deliveryStateAfterFirst as any)

      const baseAwardMessage =
        'Admin reassigned delivery from courier courier-A to courier courier-B; ' +
        'payout policy FULL_COMPENSATION awards 300 EUR (cents) to the dropped courier'
      const firstAttemptFullMessage = `${baseAwardMessage} (award comp-attempt-1)`
      const secondAttemptFullMessage = `${baseAwardMessage} (award comp-attempt-2)`

      // Fake for hasSuccessfulReassignedWithMessage:
      // Answers true ONLY if the queried message matches the first attempt's exact message saved in DB.
      // If the code queried without (award <id>), the second attempt would also match!
      const savedMessagesInDb = new Set<string>()
      mockDeliveryEventService.hasSuccessfulReassignedWithMessage.mockImplementation(
        (_delId: string, message: string) => Promise.resolve(savedMessagesInDb.has(message))
      )

      // Run first attempt:
      mockDeliveryEventService.processDeliveryEvent.mockImplementationOnce((event: any) => {
        savedMessagesInDb.add(event.message)
        return Promise.resolve()
      })

      const firstResult = await service.reassignDelivery(deliveryId, newCourierId)
      expect(firstResult).toEqual(deliveryStateAfterFirst)
      expect(mockDeliveryEventService.hasSuccessfulReassignedWithMessage).toHaveBeenCalledWith(
        deliveryId,
        firstAttemptFullMessage
      )
      expect(mockCourierCompensationRepository.deleteById).not.toHaveBeenCalled()

      // Now, second attempt between the SAME two riders on the SAME delivery:
      const deliveryStateBeforeSecond = {
        id: deliveryId,
        status: EnumDeliveryStatus.PICKED_UP,
        courierId: droppedCourierId,
        matchedCourierId: null,
        totalCompensation: 300,
        currencyCode: 'EUR',
      }
      const deliveryStateAfterFailedSecond = {
        id: deliveryId,
        status: EnumDeliveryStatus.PICKED_UP,
        courierId: droppedCourierId, // Rider is STILL on delivery
        matchedCourierId: null,
        totalCompensation: 300,
        currencyCode: 'EUR',
      }

      mockCourierCompensationRepository.create.mockResolvedValueOnce({ id: 'comp-attempt-2' } as any)
      mockDeliveryRepository.findByIdOrThrow
        .mockResolvedValueOnce(deliveryStateBeforeSecond as any)
        .mockResolvedValueOnce(deliveryStateAfterFailedSecond as any)

      // In this second attempt, processDeliveryEvent did not save the event row
      mockDeliveryEventService.processDeliveryEvent.mockResolvedValueOnce(undefined)

      await expect(service.reassignDelivery(deliveryId, newCourierId)).rejects.toThrow(
        CantUpdateDeliveryStatusError
      )

      // Verify that hasSuccessfulReassignedWithMessage was asked about the second attempt's full message
      expect(mockDeliveryEventService.hasSuccessfulReassignedWithMessage).toHaveBeenLastCalledWith(
        deliveryId,
        secondAttemptFullMessage
      )

      // Because secondAttemptFullMessage !== firstAttemptFullMessage, hasSuccessfulReassignedWithMessage returned false,
      // and reloaded delivery still shows dropped courier, the second attempt's award ('comp-attempt-2') is rolled back!
      expect(mockCourierCompensationRepository.deleteById).toHaveBeenCalledWith('comp-attempt-2')
    })

    // Test Plan Item 4: Rollback undoes the rejected-list entry it added when reassignment does not take effect
    test('removes dropped courier from rejected list when reassignment fails and entry was added by us', async () => {
      jest.spyOn((service as any).logger, 'error').mockImplementation(() => {})

      const initialDelivery = {
        id: 'del-undo',
        status: EnumDeliveryStatus.PICKED_UP,
        courierId: 'courier-old',
        totalCompensation: 500,
        currencyCode: 'EUR',
      }
      const unchangedDelivery = {
        id: 'del-undo',
        status: EnumDeliveryStatus.PICKED_UP,
        courierId: 'courier-old',
        matchedCourierId: null,
        totalCompensation: 500,
        currencyCode: 'EUR',
      }

      mockDeliveryRepository.findByIdOrThrow
        .mockResolvedValueOnce(initialDelivery as any)
        .mockResolvedValueOnce(unchangedDelivery as any)

      // First getOrDefault: read before add ('courier-old' not present)
      // Second getOrDefault: read before remove ('courier-old' now present alongside 'courier-other')
      mockCacheService.getOrDefault
        .mockResolvedValueOnce(['courier-other'])
        .mockResolvedValueOnce(['courier-other', 'courier-old'])

      mockDeliveryEventService.hasSuccessfulReassignedWithMessage.mockResolvedValueOnce(false)

      await expect(
        service.reassignDelivery('del-undo', 'courier-new')
      ).rejects.toThrow(CantUpdateDeliveryStatusError)

      expect(mockCourierCompensationRepository.deleteById).toHaveBeenCalledWith('comp-1')

      // takeBackSkipListEntry removes only the claim this attempt wrote
      const claim = mockCacheService.addWithOwnExpiry.mock.calls[0]![1]
      expect(claim).toMatch(/^courier-old\|/)
      expect(mockCacheService.removeMember).toHaveBeenCalledWith(
        expect.stringContaining('del-undo'),
        claim
      )
    })

    // Test Plan Item 5 & Spec 0060 (AC-2, AC-4): Pre-existing entry is not stolen when reassignment fails
    test('removes only this attempt claim when courier already had another skip entry prior to reassignment', async () => {
      jest.spyOn((service as any).logger, 'error').mockImplementation(() => {})

      const initialDelivery = {
        id: 'del-pre-existing',
        status: EnumDeliveryStatus.PICKED_UP,
        courierId: 'courier-old',
        totalCompensation: 500,
        currencyCode: 'EUR',
      }
      const unchangedDelivery = {
        id: 'del-pre-existing',
        status: EnumDeliveryStatus.PICKED_UP,
        courierId: 'courier-old',
        matchedCourierId: null,
        totalCompensation: 500,
        currencyCode: 'EUR',
      }

      mockDeliveryRepository.findByIdOrThrow
        .mockResolvedValueOnce(initialDelivery as any)
        .mockResolvedValueOnce(unchangedDelivery as any)

      // Earlier act wrote its own entry for courier-old
      const earlierClaim = await service.addCourierToRejectedList('del-pre-existing', 'courier-old')
      mockCacheService.addWithOwnExpiry.mockClear()

      mockDeliveryEventService.hasSuccessfulReassignedWithMessage.mockResolvedValueOnce(false)

      await expect(
        service.reassignDelivery('del-pre-existing', 'courier-new')
      ).rejects.toThrow(CantUpdateDeliveryStatusError)

      expect(mockCourierCompensationRepository.deleteById).toHaveBeenCalledWith('comp-1')

      // This reassignment wrote its own claim and took back only that claim, leaving earlierClaim untouched
      expect(mockCacheService.addWithOwnExpiry).toHaveBeenCalledTimes(1)
      const reassignClaim = mockCacheService.addWithOwnExpiry.mock.calls[0]![1]
      expect(reassignClaim).toMatch(/^courier-old\|/)
      expect(reassignClaim).not.toBe(earlierClaim)
      expect(mockCacheService.removeMember).toHaveBeenCalledTimes(1)
      expect(mockCacheService.removeMember).toHaveBeenCalledWith(
        expect.stringContaining('del-pre-existing'),
        reassignClaim
      )
    })

    // Test Plan Item 6: Rejected-list write failure: failed add is not followed by removal attempt
    test('propagates error, performs no further side effects, and logs at error level when compensation row creation fails', async () => {
      const loggerSpy = jest.spyOn((service as any).logger, 'error').mockImplementation(() => {})

      const initialDelivery = {
        id: 'del-fail-write',
        status: EnumDeliveryStatus.PICKED_UP,
        courierId: 'courier-old',
        totalCompensation: 500,
        currencyCode: 'EUR',
      }
      mockDeliveryRepository.findByIdOrThrow.mockResolvedValueOnce(initialDelivery as any)
      mockCourierCompensationRepository.create.mockRejectedValueOnce(new Error('DB write failure'))

      await expect(
        service.reassignDelivery('del-fail-write', 'courier-new')
      ).rejects.toThrow('DB write failure')

      // processDeliveryEvent and cacheService.addWithOwnExpiry are NEVER called
      expect(mockDeliveryEventService.processDeliveryEvent).not.toHaveBeenCalled()
      expect(mockCacheService.addWithOwnExpiry).not.toHaveBeenCalled()
      expect(mockCourierCompensationRepository.deleteById).not.toHaveBeenCalled()

      // Case 16: Logged at error level carrying the required fields
      expect(loggerSpy).toHaveBeenCalledWith(
        expect.stringMatching(/deliveryId=del-fail-write.*droppedCourierId=courier-old.*amount=500.*policy=FULL_COMPENSATION/),
        expect.any(String)
      )
    })

    // Test Plan Item 6: Rejected-list write failure (cacheService.addWithOwnExpiry fails)
    test('rolls back compensation award, refrains from emitting event, and logs at error level when cacheService.addWithOwnExpiry fails', async () => {
      const loggerSpy = jest.spyOn((service as any).logger, 'error').mockImplementation(() => {})

      const initialDelivery = {
        id: 'del-fail-cache',
        status: EnumDeliveryStatus.PICKED_UP,
        courierId: 'courier-old',
        totalCompensation: 500,
        currencyCode: 'EUR',
      }
      mockDeliveryRepository.findByIdOrThrow.mockResolvedValueOnce(initialDelivery as any)
      mockCacheService.addWithOwnExpiry.mockRejectedValueOnce(new Error('Redis connection lost'))

      await expect(
        service.reassignDelivery('del-fail-cache', 'courier-new')
      ).rejects.toThrow('Redis connection lost')

      // Award created, then deleted because rejected-list update failed before emitting event
      expect(mockCourierCompensationRepository.create).toHaveBeenCalledTimes(1)
      expect(mockCourierCompensationRepository.deleteById).toHaveBeenCalledWith('comp-1')
      expect(mockDeliveryEventService.processDeliveryEvent).not.toHaveBeenCalled()

      // Test Plan Item 6: addWithOwnExpiry called exactly once (the failed add, not followed by removal attempt)
      expect(mockCacheService.addWithOwnExpiry).toHaveBeenCalledTimes(1)

      // Case 16: Logged at error level carrying the required fields
      expect(loggerSpy).toHaveBeenCalledWith(
        expect.stringMatching(/deliveryId=del-fail-cache.*droppedCourierId=courier-old.*amount=500.*policy=FULL_COMPENSATION/)
      )
    })

    // Test Plan Item 7: Failed cleanup does not mask the real error
    test('propagates CantUpdateDeliveryStatusError and logs REJECTED_LIST_ROLLBACK_FAILED when cacheService.save fails during removal', async () => {
      const loggerSpy = jest.spyOn((service as any).logger, 'error').mockImplementation(() => {})

      const initialDelivery = {
        id: 'del-cache-rollback-fail',
        status: EnumDeliveryStatus.PICKED_UP,
        courierId: 'courier-old',
        totalCompensation: 500,
        currencyCode: 'EUR',
      }
      const unchangedDelivery = {
        id: 'del-cache-rollback-fail',
        status: EnumDeliveryStatus.PICKED_UP,
        courierId: 'courier-old',
        matchedCourierId: null,
        totalCompensation: 500,
        currencyCode: 'EUR',
      }

      mockDeliveryRepository.findByIdOrThrow
        .mockResolvedValueOnce(initialDelivery as any)
        .mockResolvedValueOnce(unchangedDelivery as any)

      // Add succeeds, removeMember rejects on rollback removal
      mockCacheService.addWithOwnExpiry.mockResolvedValueOnce(undefined)
      mockCacheService.removeMember.mockRejectedValueOnce(new Error('Redis down'))

      mockDeliveryEventService.hasSuccessfulReassignedWithMessage.mockResolvedValueOnce(false)

      await expect(
        service.reassignDelivery('del-cache-rollback-fail', 'courier-new')
      ).rejects.toThrow(CantUpdateDeliveryStatusError)

      expect(loggerSpy).toHaveBeenCalledWith(
        expect.stringMatching(/REJECTED_LIST_ROLLBACK_FAILED.*deliveryId=del-cache-rollback-fail/),
        expect.any(String)
      )
    })

    // Test Plan Item 8: processDeliveryEvent throws ⇒ award KEPT (outcome unknown) & deleteById NOT called, save called exactly once
    test('keeps compensation award (deleteById NOT called) and logs at error level when processDeliveryEvent throws', async () => {
      const loggerSpy = jest.spyOn((service as any).logger, 'error').mockImplementation(() => {})

      const initialDelivery = {
        id: 'del-event-error',
        status: EnumDeliveryStatus.PICKED_UP,
        courierId: 'courier-old',
        totalCompensation: 500,
        currencyCode: 'EUR',
      }
      mockDeliveryRepository.findByIdOrThrow.mockResolvedValueOnce(initialDelivery as any)
      mockDeliveryEventService.processDeliveryEvent.mockRejectedValueOnce(new Error('Event processing pipeline crashed'))

      await expect(
        service.reassignDelivery('del-event-error', 'courier-new')
      ).rejects.toThrow('Event processing pipeline crashed')

      // Outcome unknown: award is KEPT to protect courier income, deleteById is NOT called
      expect(mockCourierCompensationRepository.create).toHaveBeenCalledTimes(1)
      expect(mockCourierCompensationRepository.deleteById).not.toHaveBeenCalled()
      expect(mockCacheService.addWithOwnExpiry).toHaveBeenCalledTimes(1)

      // Case 16: Logged at error level carrying the required fields
      expect(loggerSpy).toHaveBeenCalledWith(
        expect.stringMatching(/deliveryId=del-event-error.*droppedCourierId=courier-old.*amount=500.*policy=FULL_COMPENSATION/),
        expect.any(String)
      )
    })

    // Test Plan Item 8: Verification reload throws ⇒ award KEPT & deleteById NOT called, save called exactly once
    test('keeps compensation award (deleteById NOT called) and logs at error level when second findByIdOrThrow throws during verification', async () => {
      const loggerSpy = jest.spyOn((service as any).logger, 'error').mockImplementation(() => {})

      const initialDelivery = {
        id: 'del-reload-error',
        status: EnumDeliveryStatus.PICKED_UP,
        courierId: 'courier-old',
        totalCompensation: 500,
        currencyCode: 'EUR',
      }
      mockDeliveryRepository.findByIdOrThrow
        .mockResolvedValueOnce(initialDelivery as any)
        .mockRejectedValueOnce(new Error('DB read error during reload'))

      await expect(
        service.reassignDelivery('del-reload-error', 'courier-new')
      ).rejects.toThrow('DB read error during reload')

      // Outcome unknown: award is KEPT, deleteById is NOT called
      expect(mockCourierCompensationRepository.create).toHaveBeenCalledTimes(1)
      expect(mockCourierCompensationRepository.deleteById).not.toHaveBeenCalled()
      expect(mockCacheService.addWithOwnExpiry).toHaveBeenCalledTimes(1)

      // Case 16: Logged at error level carrying the required fields
      expect(loggerSpy).toHaveBeenCalledWith(
        expect.stringMatching(/deliveryId=del-reload-error.*droppedCourierId=courier-old.*amount=500.*policy=FULL_COMPENSATION/),
        expect.any(String)
      )
    })

    // Test Plan Item 9: Double-fault test still holds (deleteById rejects, but rejected-list removal attempt still ran)
    test('preserves primary CantUpdateDeliveryStatusError when rollback deleteById rejects', async () => {
      const loggerSpy = jest.spyOn((service as any).logger, 'error').mockImplementation(() => {})

      const initialDelivery = {
        id: 'del-double-fault',
        status: EnumDeliveryStatus.PICKED_UP,
        courierId: 'courier-old',
        totalCompensation: 500,
        currencyCode: 'EUR',
      }
      const unchangedDelivery = {
        id: 'del-double-fault',
        status: EnumDeliveryStatus.PICKED_UP,
        courierId: 'courier-old',
        matchedCourierId: null,
        totalCompensation: 500,
        currencyCode: 'EUR',
      }

      mockDeliveryRepository.findByIdOrThrow
        .mockResolvedValueOnce(initialDelivery as any)
        .mockResolvedValueOnce(unchangedDelivery as any)

      // deleteById fails during rollback!
      mockCourierCompensationRepository.deleteById.mockRejectedValueOnce(new Error('Delete DB failure'))

      mockDeliveryEventService.hasSuccessfulReassignedWithMessage.mockResolvedValueOnce(false)

      await expect(
        service.reassignDelivery('del-double-fault', 'courier-new')
      ).rejects.toThrow(CantUpdateDeliveryStatusError)

      // Case 16: Logger records both REASSIGNMENT_DID_NOT_TAKE_EFFECT and AWARD_ROLLBACK_FAILED
      expect(loggerSpy).toHaveBeenCalledWith(
        expect.stringMatching(/REASSIGNMENT_DID_NOT_TAKE_EFFECT.*deliveryId=del-double-fault/)
      )
      expect(loggerSpy).toHaveBeenCalledWith(
        expect.stringMatching(/AWARD_ROLLBACK_FAILED.*deliveryId=del-double-fault/),
        expect.any(String)
      )

      // Test Plan Item 9: Rejected-list removal attempt ran with this attempt's claim despite award deletion failure
      expect(mockCacheService.addWithOwnExpiry).toHaveBeenCalledTimes(1)
      const doubleFaultClaim = mockCacheService.addWithOwnExpiry.mock.calls[0]![1]
      expect(doubleFaultClaim).toMatch(/^courier-old\|/)
      expect(mockCacheService.removeMember).toHaveBeenCalledWith(
        expect.stringContaining('del-double-fault'),
        doubleFaultClaim
      )
    })
  })

  // Test Plan Item 10: rejectDelivery uses writeWithEvent (spec 0002, spec 0062)
  describe('rejectDelivery', () => {
    test('adds courier to rejected list, writes conditional clear with REJECTED event in one transaction, and runs followUpDecline', async () => {
      const offeredAt = new Date()
      const delivery = {
        id: 'del-reject',
        partnerId: 'partner-1',
        status: EnumDeliveryStatus.ASSIGNING_COURIER,
        matchedCourierId: 'courier-1',
        offeredAt,
        courierId: null,
      }
      mockDeliveryRepository.findByIdOrThrow.mockResolvedValueOnce(delivery as any)
      mockDeliveryEventService.writeWithEvent.mockResolvedValueOnce(true)

      await service.rejectDelivery('del-reject', 'courier-1')

      const expectedEvent = {
        deliveryId: 'del-reject',
        type: EnumDeliveryEventType.REJECTED,
        actor: EnumEventActor.COURIER,
        source: EnumDeliveryEventSource.OPENCOURIER,
        courierId: 'courier-1',
        message: 'Courier courier-1 rejected delivery del-reject',
        messageCode: 'REJECTED',
        messageParams: { courierId: 'courier-1', deliveryId: 'del-reject' },
      }
      expect(mockDeliveryEventService.writeWithEvent).toHaveBeenCalledWith(
        'del-reject',
        {
          status: EnumDeliveryStatus.ASSIGNING_COURIER,
          matchedCourierId: 'courier-1',
          offeredAt,
          courierId: null,
        },
        {
          matchedCourierId: null,
          offeredAt: null,
          offerExpiresAt: null,
          stopSequence: Prisma.DbNull,
        },
        expectedEvent,
        {
          transitionSuccessful: true,
          oldStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
          newStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
        }
      )
      expect(mockCacheService.addWithOwnExpiry).toHaveBeenCalledWith(
        expect.stringContaining('del-reject'),
        expect.stringMatching(/^courier-1\|/),
        expect.any(Number),
        expect.any(Number)
      )
      expect(mockDeliveryEventService.followUpDecline).toHaveBeenCalledWith(expectedEvent, 'partner-1')
      expect(mockDeliveryEventService.processDeliveryEvent).not.toHaveBeenCalled()
    })

    test('throws 409 OfferHasEndedException when conditional update returns false (count 0)', async () => {
      const offeredAt = new Date()
      const delivery = {
        id: 'del-reject-stale',
        status: EnumDeliveryStatus.ASSIGNING_COURIER,
        matchedCourierId: 'courier-1',
        offeredAt,
        courierId: null,
      }
      mockDeliveryRepository.findByIdOrThrow.mockResolvedValueOnce(delivery as any)
      mockDeliveryEventService.writeWithEvent.mockResolvedValueOnce(false)

      await expect(service.rejectDelivery('del-reject-stale', 'courier-1')).rejects.toThrow(
        'This offer has ended'
      )
      // Rider was added with a claim before clear and that exact claim was removed when clear matched nothing
      const staleClaim = mockCacheService.addWithOwnExpiry.mock.calls[0]![1]
      expect(staleClaim).toMatch(/^courier-1\|/)
      expect(mockCacheService.removeMember).toHaveBeenCalledWith(
        expect.stringContaining('del-reject-stale'),
        staleClaim
      )
      expect(mockDeliveryEventService.followUpDecline).not.toHaveBeenCalled()
      expect(mockDeliveryEventService.processDeliveryEvent).not.toHaveBeenCalled()
    })

    test('rejectDelivery removes only its own claim when conditional clear misses, leaving pre-existing entries intact', async () => {
      const offeredAt = new Date()
      const delivery = {
        id: 'del-reject-stale-2',
        status: EnumDeliveryStatus.ASSIGNING_COURIER,
        matchedCourierId: 'courier-1',
        offeredAt,
        courierId: null,
      }
      mockDeliveryRepository.findByIdOrThrow.mockResolvedValueOnce(delivery as any)
      mockDeliveryEventService.writeWithEvent.mockResolvedValueOnce(false)

      // Earlier act already added an entry for courier-1
      const earlierClaim = await service.addCourierToRejectedList('del-reject-stale-2', 'courier-1')
      mockCacheService.addWithOwnExpiry.mockClear()

      await expect(service.rejectDelivery('del-reject-stale-2', 'courier-1')).rejects.toThrow(
        'This offer has ended'
      )
      expect(mockCacheService.addWithOwnExpiry).toHaveBeenCalledWith(
        expect.stringContaining('del-reject-stale-2'),
        expect.stringMatching(/^courier-1\|/),
        expect.any(Number),
        expect.any(Number)
      )
      const declineClaim = mockCacheService.addWithOwnExpiry.mock.calls[0]![1]
      expect(declineClaim).not.toBe(earlierClaim)
      expect(mockCacheService.removeMember).toHaveBeenCalledTimes(1)
      expect(mockCacheService.removeMember).toHaveBeenCalledWith(
        expect.stringContaining('del-reject-stale-2'),
        declineClaim
      )
      expect(mockDeliveryEventService.followUpDecline).not.toHaveBeenCalled()
      expect(mockDeliveryEventService.processDeliveryEvent).not.toHaveBeenCalled()
    })
  })

  describe('submitDeliveryEvent', () => {
    // Test Plan Case 20: REASSIGNED in generic submitDeliveryEvent route
    test('throws BadRequestException when submitDeliveryEvent is called with REASSIGNED eventType', async () => {
      const submitEventPayload = {
        deliveryId: 'del-1',
        eventType: EnumDeliveryEventType.REASSIGNED,
      }

      await expect(
        service.submitDeliveryEvent(submitEventPayload as any)
      ).rejects.toThrow(new BadRequestException('Use POST /api/admin/v1/deliveries/:id/reassign to reassign a delivery'))
    })

    // Spec 0055 (AC-6): DROPPED_OFF is refused on the generic submitDeliveryEvent route.
    test('throws BadRequestException naming finish-for-rider when submitDeliveryEvent is called with DROPPED_OFF', async () => {
      await expect(
        service.submitDeliveryEvent({
          deliveryId: 'del-1',
          eventType: EnumDeliveryEventType.DROPPED_OFF,
        })
      ).rejects.toThrow(
        new BadRequestException('Use POST /api/admin/v1/deliveries/:id/finish-for-rider to finish a delivery')
      )
      expect(mockDeliveryEventService.processDeliveryEvent).not.toHaveBeenCalled()
    })

    // Spec 0056 (AC-2, AC-4): REJECTED is a rider's own answer to an offer, never an admin action.
    describe('Spec 0056 (AC-2, AC-4): REJECTED is refused on the admin route', () => {
      test('refuses REJECTED with BadRequestException(ADMIN_REJECTED_REFUSED_MESSAGE) when an offer is out and does not call processDeliveryEvent', async () => {
        // Stub a live offered delivery so restoring the old case or falling into the switch's default branch
        // would resolve (silent 200) instead of throwing.
        mockDeliveryRepository.findByIdOrThrow.mockResolvedValue({
          id: 'del-offered',
          status: EnumDeliveryStatus.ASSIGNING_COURIER,
          matchedCourierId: 'courier-offered',
          offeredAt: new Date(),
          courierId: null,
        } as any)

        const call = service.submitDeliveryEvent({
          deliveryId: 'del-offered',
          eventType: EnumDeliveryEventType.REJECTED,
        })

        await expect(call).rejects.toThrow(BadRequestException)
        await expect(call).rejects.toThrow(ADMIN_REJECTED_REFUSED_MESSAGE)
        expect(mockDeliveryEventService.processDeliveryEvent).not.toHaveBeenCalled()
        expect(mockDeliveryRepository.findByIdOrThrow).not.toHaveBeenCalled()
        expect(mockCacheService.addWithOwnExpiry).not.toHaveBeenCalled()
      })

      test('refuses REJECTED with BadRequestException(ADMIN_REJECTED_REFUSED_MESSAGE) when no offer is out and does not call processDeliveryEvent', async () => {
        // Stub a waiting delivery with matchedCourierId = null so a regression would resolve or emit an admin REJECTED event.
        mockDeliveryRepository.findByIdOrThrow.mockResolvedValue({
          id: 'del-waiting',
          status: EnumDeliveryStatus.ASSIGNING_COURIER,
          matchedCourierId: null,
          offeredAt: null,
          courierId: null,
        } as any)

        const call = service.submitDeliveryEvent(
          {
            deliveryId: 'del-waiting',
            eventType: EnumDeliveryEventType.REJECTED,
          },
          'Retry matching'
        )

        await expect(call).rejects.toThrow(BadRequestException)
        await expect(call).rejects.toThrow(ADMIN_REJECTED_REFUSED_MESSAGE)
        expect(mockDeliveryEventService.processDeliveryEvent).not.toHaveBeenCalled()
        expect(mockDeliveryRepository.findByIdOrThrow).not.toHaveBeenCalled()
        expect(mockCacheService.addWithOwnExpiry).not.toHaveBeenCalled()
      })
    })

    test('refuses ACCEPTED event with BadRequestException when courierId is missing (spec 0022, AC-7)', async () => {
      await expect(
        service.submitDeliveryEvent({
          deliveryId: 'del-1',
          eventType: EnumDeliveryEventType.ACCEPTED,
        } as any)
      ).rejects.toThrow(new BadRequestException('courierId is required when submitting ACCEPTED to assign a courier'))

      expect(mockDeliveryEventService.refuseIfCourierInSos).not.toHaveBeenCalled()
      expect(mockDeliveryEventService.refuseIfCourierOffline).not.toHaveBeenCalled()
    })

    test('refuses ACCEPTED event with ConflictException when courier has active SOS before reading delivery (spec 0022, AC-7; row 219)', async () => {
      mockDeliveryEventService.refuseIfCourierInSos.mockRejectedValueOnce(
        new ConflictException('This rider has an active SOS and cannot be given a delivery until it ends.')
      )

      const call = service.submitDeliveryEvent({
        deliveryId: 'del-1',
        eventType: EnumDeliveryEventType.ACCEPTED,
        courierId: 'courier-sos',
      })
      await expect(call).rejects.toBeInstanceOf(ConflictException)
      await expect(call).rejects.toThrow('This rider has an active SOS and cannot be given a delivery until it ends.')

      expect(mockDeliveryEventService.refuseIfCourierInSos).toHaveBeenCalledWith('courier-sos')
      expect(mockDeliveryRepository.findByIdOrThrow).not.toHaveBeenCalled()
      expect(mockDeliveryEventService.offerDeliveryToCourierAsAdmin).not.toHaveBeenCalled()
    })

    // Spec 0051 (cross check 7): an admin's hand offer, or accept on a rider's behalf, answers 409 for a
    // deactivated rider.
    test('refuses ACCEPTED for a deactivated rider with 409 before reading the delivery, offering or accepting (spec 0051)', async () => {
      mockDeliveryEventService.refuseIfCourierDeactivated.mockRejectedValueOnce(
        new ConflictException("This rider's account is deactivated.")
      )
      const acceptSpy = jest.spyOn(service, 'acceptDelivery')

      const call = service.submitDeliveryEvent({
        deliveryId: 'del-1',
        eventType: EnumDeliveryEventType.ACCEPTED,
        courierId: 'courier-deactivated',
      })
      await expect(call).rejects.toThrow(ConflictException)
      await expect(call).rejects.toThrow("This rider's account is deactivated.")

      expect(mockDeliveryEventService.refuseIfCourierDeactivated).toHaveBeenCalledWith('courier-deactivated')
      expect(mockDeliveryRepository.findByIdOrThrow).not.toHaveBeenCalled()
      expect(mockDeliveryEventService.offerDeliveryToCourierAsAdmin).not.toHaveBeenCalled()
      expect(acceptSpy).not.toHaveBeenCalled()
      acceptSpy.mockRestore()
    })

    // Row 219: an admin's hand offer, or accept on a rider's behalf, refuses an Offline rider with 409 and writes nothing.
    test('refuses ACCEPTED for an Offline rider with 409 before reading the delivery, offering, accepting or updating (row 219)', async () => {
      mockDeliveryEventService.refuseIfCourierOffline.mockRejectedValueOnce(
        new ConflictException(RIDER_OFFLINE_SENTENCE)
      )
      const acceptSpy = jest.spyOn(service, 'acceptDelivery')

      const call = service.submitDeliveryEvent({
        deliveryId: 'del-1',
        eventType: EnumDeliveryEventType.ACCEPTED,
        courierId: 'courier-offline',
      })
      await expect(call).rejects.toBeInstanceOf(ConflictException)
      await expect(call).rejects.toMatchObject({ status: 409, message: RIDER_OFFLINE_SENTENCE })

      expect(mockDeliveryEventService.refuseIfCourierOffline).toHaveBeenCalledWith('courier-offline')
      expect(mockDeliveryRepository.findByIdOrThrow).not.toHaveBeenCalled()
      expect(mockDeliveryRepository.update).not.toHaveBeenCalled()
      expect(mockDeliveryRepository.updateIfMatches).not.toHaveBeenCalled()
      expect(mockDeliveryEventService.offerDeliveryToCourierAsAdmin).not.toHaveBeenCalled()
      expect(mockDeliveryEventService.processDeliveryEvent).not.toHaveBeenCalled()
      expect(acceptSpy).not.toHaveBeenCalled()
      acceptSpy.mockRestore()
    })

    test('calls acceptDelivery when courier is already matched to delivery and not in SOS (spec 0022, AC-7)', async () => {
      mockDeliveryRepository.findByIdOrThrow.mockResolvedValueOnce({
        id: 'del-1',
        status: EnumDeliveryStatus.ASSIGNING_COURIER,
        matchedCourierId: 'courier-matched',
      } as any)
      const acceptSpy = jest.spyOn(service, 'acceptDelivery').mockResolvedValueOnce({} as any)

      const admin = { id: 'admin-1', email: 'rep@coop.gr', username: null }
      await service.submitDeliveryEvent(
        { deliveryId: 'del-1', eventType: EnumDeliveryEventType.ACCEPTED, courierId: 'courier-matched' },
        undefined,
        admin
      )

      expect(mockDeliveryEventService.refuseIfCourierOffline).toHaveBeenCalledWith('courier-matched')
      expect(mockDeliveryEventService.refuseIfCourierInSos).toHaveBeenCalledWith('courier-matched')
      expect(acceptSpy).toHaveBeenCalledWith('del-1', 'courier-matched', false, admin)
      expect(mockDeliveryEventService.offerDeliveryToCourierAsAdmin).not.toHaveBeenCalled()
      acceptSpy.mockRestore()
    })

    test('acceptDelivery by an admin accepts single order without invoking acceptStack even if offerGroupId is present (decision 80.5)', async () => {
      mockDeliveryRepository.findByIdOrThrow.mockResolvedValueOnce({
        id: 'del-alone-1',
        status: EnumDeliveryStatus.ASSIGNING_COURIER,
        matchedCourierId: 'courier-matched',
        courierId: null,
        offerGroupId: 'grp-stack-1',
      } as any)
      const acceptStackSpy = jest.spyOn(service as any, 'acceptStack')
      mockDeliveryRepository.updateIfMatches.mockResolvedValueOnce(true)
      mockDeliveryRepository.findByIdOrThrow.mockResolvedValueOnce({
        id: 'del-alone-1',
        status: EnumDeliveryStatus.ACCEPTED,
        courierId: 'courier-matched',
      } as any)

      await service.acceptDelivery('del-alone-1', 'courier-matched', false, {
        id: 'admin-1',
        email: 'rep@coop.gr',
        username: null,
      })

      expect(acceptStackSpy).not.toHaveBeenCalled()
      expect(mockDeliveryEventService.processDeliveryEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          deliveryId: 'del-alone-1',
          type: EnumDeliveryEventType.ACCEPTED,
          courierId: 'courier-matched',
        })
      )
      acceptStackSpy.mockRestore()
    })

    test('calls offerDeliveryToCourierAsAdmin when courier is not matched to delivery and not in SOS (spec 0022, AC-7)', async () => {
      mockDeliveryRepository.findByIdOrThrow.mockResolvedValueOnce({
        id: 'del-1',
        status: EnumDeliveryStatus.ASSIGNING_COURIER,
        matchedCourierId: 'courier-other',
        boxUnits: 50,
      } as any)
      mockDeliveryEventService.offerDeliveryToCourierAsAdmin.mockResolvedValue({
        heldUnits: 0,
        deliveryUnits: 50,
      })
      const acceptSpy = jest.spyOn(service, 'acceptDelivery')

      await service.submitDeliveryEvent(
        {
          deliveryId: 'del-1',
          eventType: EnumDeliveryEventType.ACCEPTED,
          courierId: 'courier-target',
        },
        'Admin assigned directly'
      )

      expect(mockDeliveryEventService.refuseIfCourierOffline).toHaveBeenCalledWith('courier-target')
      expect(mockDeliveryEventService.refuseIfCourierInSos).toHaveBeenCalledWith('courier-target')
      expect(mockDeliveryEventService.offerDeliveryToCourierAsAdmin).toHaveBeenCalledWith(
        'del-1',
        'courier-target',
        'Admin assigned directly',
        false,
        null
      )
      expect(acceptSpy).not.toHaveBeenCalled()
    })

    describe('Row 334: an offer an admin accepts for a rider is recorded as the admin\'s', () => {
      const admin = { id: 'admin-1', email: 'rep@coop.gr', username: null, displayName: 'Maria' }
      // An offer already out to the rider, nobody has taken it yet.
      const offer = (offerGroupId: string | null = null) =>
        ({
          id: 'del-334',
          status: EnumDeliveryStatus.ASSIGNING_COURIER,
          matchedCourierId: 'courier-r',
          courierId: null,
          offerGroupId,
        }) as any
      const accept = { deliveryId: 'del-334', eventType: EnumDeliveryEventType.ACCEPTED, courierId: 'courier-r' }
      const savedEvents = () => mockDeliveryEventService.processDeliveryEvent.mock.calls.map(([e]) => e)

      test('saves one ACCEPTED by ADMIN naming the admin and still the rider, in its own words', async () => {
        mockDeliveryRepository.findByIdOrThrow.mockResolvedValue(offer())

        await service.submitDeliveryEvent(accept, undefined, admin)

        expect(savedEvents()).toEqual([
          {
            deliveryId: 'del-334',
            type: EnumDeliveryEventType.ACCEPTED,
            actor: EnumEventActor.ADMIN,
            // The rider stays on the event: pay and time worked read it.
            courierId: 'courier-r',
            source: EnumDeliveryEventSource.OPENCOURIER,
            messageCode: 'ACCEPTED_BY_ADMIN',
            messageParams: { admin: 'Maria (rep@coop.gr)', courierId: 'courier-r', deliveryId: 'del-334' },
            message: 'Admin Maria (rep@coop.gr) accepted delivery del-334 for courier courier-r',
          },
        ])
      })

      test('of an open pair accepts that order alone', async () => {
        mockDeliveryRepository.findByIdOrThrow.mockResolvedValue(offer('grp-1'))
        mockDeliveryRepository.takeOfferGroup = jest.fn()

        await service.submitDeliveryEvent(accept, undefined, admin)

        expect(mockDeliveryRepository.takeOfferGroup).not.toHaveBeenCalled()
        expect(savedEvents()).toEqual([expect.objectContaining({ deliveryId: 'del-334', actor: EnumEventActor.ADMIN })])
        expect(mockDeliveryRepository.updateIfMatches.mock.calls.map(([id]) => id)).toEqual(['del-334'])
      })

      test('with no admin to name it is refused and nothing is saved', async () => {
        mockDeliveryRepository.findByIdOrThrow.mockResolvedValue(offer())

        await expect(service.submitDeliveryEvent(accept)).rejects.toBeInstanceOf(BadRequestException)

        expect(mockDeliveryEventService.processDeliveryEvent).not.toHaveBeenCalled()
        expect(mockDeliveryRepository.update).not.toHaveBeenCalled()
        expect(mockDeliveryRepository.updateIfMatches).not.toHaveBeenCalled()
      })

      test.each([
        [false, 'ACCEPTED'],
        [true, 'ACCEPTED_AUTOMATICALLY'],
      ] as const)('the rider\'s own accept (automatic %p) reads as before: actor COURIER, %s', async (automatic, code) => {
        mockDeliveryRepository.findByIdOrThrow.mockResolvedValue(offer())

        await service.acceptDelivery('del-334', 'courier-r', automatic)

        expect(savedEvents()).toEqual([
          expect.objectContaining({
            actor: EnumEventActor.COURIER,
            courierId: 'courier-r',
            ...eventText(code, { courierId: 'courier-r', deliveryId: 'del-334' }),
          }),
        ])
      })

      test.each([false, true])('a rider\'s pair accept (automatic %p) saves both as COURIER', async (automatic) => {
        const first = offer('grp-1')
        const second = { ...offer('grp-1'), id: 'del-334-b' }
        mockDeliveryRepository.findByIdOrThrow.mockResolvedValue(first)
        mockDeliveryRepository.takeOfferGroup = jest.fn().mockResolvedValue(true)
        mockDeliveryRepository.findTakenGroupMembers = jest.fn().mockResolvedValue([first, second])

        await service.acceptDelivery('del-334', 'courier-r', automatic)

        const code = automatic ? 'ACCEPTED_TOGETHER_AUTOMATICALLY' : 'ACCEPTED_TOGETHER'
        expect(savedEvents().map((e: any) => [e.deliveryId, e.actor, e.messageCode])).toEqual([
          ['del-334', EnumEventActor.COURIER, code],
          ['del-334-b', EnumEventActor.COURIER, code],
        ])
      })
    })

    // Row 254: a step only a rider takes (DISPATCHED, PICKED_UP) is refused on the admin route with a coded 400
    // while no rider holds the delivery, before anything is recorded. The race with a hand back is accepted (review
    // ruling); only the normal case is pinned here.
    describe('Row 254: DISPATCHED and PICKED_UP need a rider on the delivery', () => {
      // An open offer: matched to a rider, but no rider holds it yet.
      const offeredNoRider = (courierId: string | null) =>
        ({
          id: 'del-254',
          status: EnumDeliveryStatus.ASSIGNING_COURIER,
          matchedCourierId: 'courier-offered',
          offeredAt: new Date(),
          courierId,
        }) as any

      test.each([
        ['DISPATCHED', null, EnumDeliveryEventType.DISPATCHED],
        ['DISPATCHED', '', EnumDeliveryEventType.DISPATCHED],
        ['PICKED_UP', null, EnumDeliveryEventType.PICKED_UP],
        ['PICKED_UP', '', EnumDeliveryEventType.PICKED_UP],
      ])(
        'refuses %s with BadRequestException(ADMIN_STEP_NEEDS_RIDER_MESSAGE) when courierId is %p, recording nothing',
        async (_name, courierId, eventType) => {
          mockDeliveryRepository.findByIdOrThrow.mockResolvedValue(offeredNoRider(courierId))

          const call = service.submitDeliveryEvent({ deliveryId: 'del-254', eventType }, 'admin note')

          await expect(call).rejects.toBeInstanceOf(BadRequestException)
          await expect(call).rejects.toMatchObject({ status: 400, message: ADMIN_STEP_NEEDS_RIDER_MESSAGE })
          expect(mockDeliveryRepository.findByIdOrThrow).toHaveBeenCalledWith('del-254', undefined)
          expect(mockDeliveryEventService.processDeliveryEvent).not.toHaveBeenCalled()
          expect(mockDeliveryEventService.writeWithEvent).not.toHaveBeenCalled()
          expect(mockDeliveryRepository.update).not.toHaveBeenCalled()
          expect(mockDeliveryRepository.updateIfMatches).not.toHaveBeenCalled()
        }
      )

      test.each([
        ['DISPATCHED', EnumDeliveryEventType.DISPATCHED, EnumDeliveryStatus.ACCEPTED],
        ['PICKED_UP', EnumDeliveryEventType.PICKED_UP, EnumDeliveryStatus.DISPATCHED],
      ])('passes %s on to processDeliveryEvent as the admin when a rider holds the delivery', async (_n, eventType, status) => {
        mockDeliveryRepository.findByIdOrThrow.mockResolvedValue({
          id: 'del-254',
          status,
          courierId: 'courier-holding',
          matchedCourierId: null,
        } as any)

        await service.submitDeliveryEvent({ deliveryId: 'del-254', eventType }, 'rider phone died')

        expect(mockDeliveryEventService.processDeliveryEvent).toHaveBeenCalledTimes(1)
        expect(mockDeliveryEventService.processDeliveryEvent).toHaveBeenCalledWith(
          expect.objectContaining({
            deliveryId: 'del-254',
            type: eventType,
            actor: EnumEventActor.ADMIN,
            source: EnumDeliveryEventSource.OPENCOURIER,
          })
        )
      })

      test.each([
        ['DISPATCHED', EnumDeliveryEventType.DISPATCHED],
        ['PICKED_UP', EnumDeliveryEventType.PICKED_UP],
      ])('a missing delivery on %s still answers NotFound, not the rider 400', async (_n, eventType) => {
        mockDeliveryRepository.findByIdOrThrow.mockRejectedValue(new NotFoundException('Delivery not found'))

        const call = service.submitDeliveryEvent({ deliveryId: 'del-missing', eventType })

        await expect(call).rejects.toBeInstanceOf(NotFoundException)
        await expect(call).rejects.not.toBeInstanceOf(BadRequestException)
        expect(mockDeliveryEventService.processDeliveryEvent).not.toHaveBeenCalled()
      })

      // Spec 0015 guarded while this code is touched: CANCELED needs no rider and defaults to COOP.
      test('an admin CANCELED with no cancelledBy on a delivery with no rider is processed with cancelledBy COOP', async () => {
        mockDeliveryRepository.findByIdOrThrow.mockResolvedValue(offeredNoRider(null))

        await service.submitDeliveryEvent({ deliveryId: 'del-254', eventType: EnumDeliveryEventType.CANCELED })

        expect(mockDeliveryEventService.processDeliveryEvent).toHaveBeenCalledWith(
          expect.objectContaining({
            deliveryId: 'del-254',
            type: EnumDeliveryEventType.CANCELED,
            actor: EnumEventActor.ADMIN,
            cancelledBy: EnumCancelledBy.COOP,
          })
        )
      })

      test('ACCEPTED with a courierId on a delivery with no rider still goes on to the hand offer (no rider check)', async () => {
        mockDeliveryRepository.findByIdOrThrow.mockResolvedValue({
          id: 'del-254',
          status: EnumDeliveryStatus.ASSIGNING_COURIER,
          matchedCourierId: null,
          courierId: null,
          boxUnits: 50,
        } as any)
        mockDeliveryEventService.offerDeliveryToCourierAsAdmin.mockResolvedValue({ heldUnits: 0, deliveryUnits: 50 })

        await service.submitDeliveryEvent({
          deliveryId: 'del-254',
          eventType: EnumDeliveryEventType.ACCEPTED,
          courierId: 'courier-target',
        })

        expect(mockDeliveryEventService.offerDeliveryToCourierAsAdmin).toHaveBeenCalledWith(
          'del-254',
          'courier-target',
          undefined,
          false,
          null
        )
      })

      // Row 411 changed this on purpose: Failed is refused now, rider or none, and nothing is recorded.
      test('FAILED on a delivery with no rider is refused (row 411), and nothing is read or recorded', async () => {
        mockDeliveryRepository.findByIdOrThrow.mockResolvedValue(offeredNoRider(null))

        const call = service.submitDeliveryEvent({ deliveryId: 'del-254', eventType: EnumDeliveryEventType.FAILED })

        await expect(call).rejects.toBeInstanceOf(BadRequestException)
        await expect(call).rejects.toThrow('Cancel it instead (eventType CANCELED)')
        expect(mockDeliveryRepository.findByIdOrThrow).not.toHaveBeenCalled()
        expect(mockDeliveryEventService.processDeliveryEvent).not.toHaveBeenCalled()
      })
    })
  })

  describe('Courier step methods: tap and occurredAt (Spec 0009, AC-4, AC-9)', () => {
    const deliveryId = 'del-step-100'
    const courierId = 'courier-1'
    const tap = { receivedAt: new Date('2026-10-31T12:00:00.000Z'), tapAgeMs: 5000 }
    const computedOccurredAt = new Date('2026-10-31T11:59:55.000Z')

    beforeEach(() => {
      mockDeliveryEventService.occurredAtForCourierTap.mockResolvedValue(computedOccurredAt)
    })

    test('markAsDispatched puts occurredAt on event when tap provided, omits when absent', async () => {
      mockDeliveryRepository.findByIdOrThrow.mockResolvedValue({
        id: deliveryId,
        courierId,
        status: EnumDeliveryStatus.ACCEPTED,
      } as any)

      // With tap
      await service.markAsDispatched(deliveryId, tap)
      expect(mockDeliveryEventService.occurredAtForCourierTap).toHaveBeenCalledWith(
        expect.objectContaining({ id: deliveryId }),
        tap
      )
      expect(mockDeliveryEventService.processDeliveryEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          type: EnumDeliveryEventType.DISPATCHED,
          occurredAt: computedOccurredAt,
        })
      )

      // Without tap
      mockDeliveryEventService.processDeliveryEvent.mockClear()
      mockDeliveryEventService.occurredAtForCourierTap.mockClear()
      await service.markAsDispatched(deliveryId)
      expect(mockDeliveryEventService.occurredAtForCourierTap).not.toHaveBeenCalled()
      const eventWithoutTap = mockDeliveryEventService.processDeliveryEvent.mock.calls[0]?.[0]
      expect(eventWithoutTap?.occurredAt).toBeUndefined()
    })

    test('markAsDispatched on a delivery not ACCEPTED throws CantUpdateDeliveryStatusError and does NOT call occurredAtForCourierTap', async () => {
      mockDeliveryRepository.findByIdOrThrow.mockResolvedValue({
        id: deliveryId,
        courierId,
        status: EnumDeliveryStatus.PICKED_UP,
      } as any)
      mockDeliveryEventService.occurredAtForCourierTap.mockClear()
      mockDeliveryEventService.processDeliveryEvent.mockClear()

      const refusal = await service.markAsDispatched(deliveryId, tap).catch((error: unknown) => error)
      expect(refusal).toBeInstanceOf(CantUpdateDeliveryStatusError)

      // Row 387: the rider app counts exactly this 409 on "dispatched" as already sent, so the code on the wire stays.
      const json = jest.fn()
      const status = jest.fn().mockReturnValue({ json })
      const host = { getType: () => 'http', switchToHttp: () => ({ getResponse: () => ({ status }) }) }
      new HttpExceptionFilter().catch(refusal as CantUpdateDeliveryStatusError, host as unknown as ArgumentsHost)
      expect(status).toHaveBeenCalledWith(409)
      expect(json.mock.calls[0][0].code).toBe('CANT_UPDATE_DELIVERY_STATUS')

      expect(mockDeliveryEventService.occurredAtForCourierTap).not.toHaveBeenCalled()
      expect(mockDeliveryEventService.processDeliveryEvent).not.toHaveBeenCalled()
    })

    test('courierArrivedAtPickup puts occurredAt on event when tap provided, omits when absent', async () => {
      mockDeliveryRepository.findByIdOrThrow.mockResolvedValue({
        id: deliveryId,
        courierId,
        status: EnumDeliveryStatus.DISPATCHED,
      } as any)

      // With tap
      await service.courierArrivedAtPickup(deliveryId, tap)
      expect(mockDeliveryEventService.occurredAtForCourierTap).toHaveBeenCalledWith(
        expect.objectContaining({ id: deliveryId }),
        tap
      )
      expect(mockDeliveryEventService.processDeliveryEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          type: EnumDeliveryEventType.ARRIVED_AT_PICKUP_LOCATION,
          occurredAt: computedOccurredAt,
        })
      )

      // Without tap
      mockDeliveryEventService.processDeliveryEvent.mockClear()
      mockDeliveryEventService.occurredAtForCourierTap.mockClear()
      await service.courierArrivedAtPickup(deliveryId)
      expect(mockDeliveryEventService.occurredAtForCourierTap).not.toHaveBeenCalled()
      const eventWithoutTap = mockDeliveryEventService.processDeliveryEvent.mock.calls[0]?.[0]
      expect(eventWithoutTap?.occurredAt).toBeUndefined()
    })

    test('markAsPickedUp puts occurredAt on event when tap provided, omits when absent', async () => {
      mockDeliveryRepository.findByIdOrThrow.mockResolvedValue({
        id: deliveryId,
        courierId,
        status: EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION,
      } as any)

      // With tap
      await service.markAsPickedUp(deliveryId, tap)
      expect(mockDeliveryEventService.occurredAtForCourierTap).toHaveBeenCalledWith(
        expect.objectContaining({ id: deliveryId }),
        tap
      )
      expect(mockDeliveryEventService.processDeliveryEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          type: EnumDeliveryEventType.PICKED_UP,
          occurredAt: computedOccurredAt,
        })
      )

      // Without tap
      mockDeliveryEventService.processDeliveryEvent.mockClear()
      mockDeliveryEventService.occurredAtForCourierTap.mockClear()
      await service.markAsPickedUp(deliveryId)
      expect(mockDeliveryEventService.occurredAtForCourierTap).not.toHaveBeenCalled()
      const eventWithoutTap = mockDeliveryEventService.processDeliveryEvent.mock.calls[0]?.[0]
      expect(eventWithoutTap?.occurredAt).toBeUndefined()
    })

    test('courierArrivedAtDropOff puts occurredAt on event when tap provided, omits when absent', async () => {
      mockDeliveryRepository.findByIdOrThrow.mockResolvedValue({
        id: deliveryId,
        courierId,
        status: EnumDeliveryStatus.PICKED_UP,
      } as any)

      // With tap
      await service.courierArrivedAtDropOff(deliveryId, tap)
      expect(mockDeliveryEventService.occurredAtForCourierTap).toHaveBeenCalledWith(
        expect.objectContaining({ id: deliveryId }),
        tap
      )
      expect(mockDeliveryEventService.processDeliveryEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          type: EnumDeliveryEventType.ARRIVED_AT_DROPOFF_LOCATION,
          occurredAt: computedOccurredAt,
        })
      )

      // Without tap
      mockDeliveryEventService.processDeliveryEvent.mockClear()
      mockDeliveryEventService.occurredAtForCourierTap.mockClear()
      await service.courierArrivedAtDropOff(deliveryId)
      expect(mockDeliveryEventService.occurredAtForCourierTap).not.toHaveBeenCalled()
      const eventWithoutTap = mockDeliveryEventService.processDeliveryEvent.mock.calls[0]?.[0]
      expect(eventWithoutTap?.occurredAt).toBeUndefined()
    })

    describe('arrivalHow helper (Spec 0021 AC-4)', () => {
      it('returns " (detected by the app)" when detected is true', () => {
        expect(arrivalHow(true)).toBe(' (detected by the app)')
      })

      it('returns " (tapped by the rider)" when detected is false', () => {
        expect(arrivalHow(false)).toBe(' (tapped by the rider)')
      })

      it('returns " (tapped by the rider)" when detected is undefined', () => {
        expect(arrivalHow(undefined)).toBe(' (tapped by the rider)')
        expect(arrivalHow()).toBe(' (tapped by the rider)')
      })
    })

    describe('courierArrivedAtPickup and courierArrivedAtDropOff detected suffix (Spec 0021 AC-4)', () => {
      test('courierArrivedAtPickup includes " (detected by the app)" when detected is true', async () => {
        mockDeliveryRepository.findByIdOrThrow.mockResolvedValue({
          id: deliveryId,
          courierId,
          status: EnumDeliveryStatus.DISPATCHED,
        } as any)

        await service.courierArrivedAtPickup(deliveryId, undefined, true)

        expect(mockDeliveryEventService.processDeliveryEvent).toHaveBeenCalledWith(
          expect.objectContaining({
            type: EnumDeliveryEventType.ARRIVED_AT_PICKUP_LOCATION,
            message: `Delivery ${deliveryId} was status changed: courier arrived at pickup location: ${courierId} (detected by the app)`,
          })
        )
      })

      test('courierArrivedAtPickup includes " (tapped by the rider)" when detected is false or omitted', async () => {
        mockDeliveryRepository.findByIdOrThrow.mockResolvedValue({
          id: deliveryId,
          courierId,
          status: EnumDeliveryStatus.DISPATCHED,
        } as any)

        // false
        await service.courierArrivedAtPickup(deliveryId, undefined, false)
        expect(mockDeliveryEventService.processDeliveryEvent).toHaveBeenLastCalledWith(
          expect.objectContaining({
            type: EnumDeliveryEventType.ARRIVED_AT_PICKUP_LOCATION,
            message: `Delivery ${deliveryId} was status changed: courier arrived at pickup location: ${courierId} (tapped by the rider)`,
          })
        )

        // omitted
        await service.courierArrivedAtPickup(deliveryId)
        expect(mockDeliveryEventService.processDeliveryEvent).toHaveBeenLastCalledWith(
          expect.objectContaining({
            type: EnumDeliveryEventType.ARRIVED_AT_PICKUP_LOCATION,
            message: `Delivery ${deliveryId} was status changed: courier arrived at pickup location: ${courierId} (tapped by the rider)`,
          })
        )
      })

      test('courierArrivedAtPickup preserves tap occurredAt alongside detected true', async () => {
        mockDeliveryRepository.findByIdOrThrow.mockResolvedValue({
          id: deliveryId,
          courierId,
          status: EnumDeliveryStatus.DISPATCHED,
        } as any)

        await service.courierArrivedAtPickup(deliveryId, tap, true)

        expect(mockDeliveryEventService.processDeliveryEvent).toHaveBeenCalledWith(
          expect.objectContaining({
            type: EnumDeliveryEventType.ARRIVED_AT_PICKUP_LOCATION,
            occurredAt: computedOccurredAt,
            message: `Delivery ${deliveryId} was status changed: courier arrived at pickup location: ${courierId} (detected by the app)`,
          })
        )
      })

      test('courierArrivedAtDropOff includes " (detected by the app)" when detected is true', async () => {
        mockDeliveryRepository.findByIdOrThrow.mockResolvedValue({
          id: deliveryId,
          courierId,
          status: EnumDeliveryStatus.PICKED_UP,
        } as any)

        await service.courierArrivedAtDropOff(deliveryId, undefined, true)

        expect(mockDeliveryEventService.processDeliveryEvent).toHaveBeenCalledWith(
          expect.objectContaining({
            type: EnumDeliveryEventType.ARRIVED_AT_DROPOFF_LOCATION,
            message: `Delivery ${deliveryId} was status changed: courier arrived at dropoff location: ${courierId} (detected by the app)`,
          })
        )
      })

      test('courierArrivedAtDropOff includes " (tapped by the rider)" when detected is false or omitted', async () => {
        mockDeliveryRepository.findByIdOrThrow.mockResolvedValue({
          id: deliveryId,
          courierId,
          status: EnumDeliveryStatus.PICKED_UP,
        } as any)

        // false
        await service.courierArrivedAtDropOff(deliveryId, undefined, false)
        expect(mockDeliveryEventService.processDeliveryEvent).toHaveBeenLastCalledWith(
          expect.objectContaining({
            type: EnumDeliveryEventType.ARRIVED_AT_DROPOFF_LOCATION,
            message: `Delivery ${deliveryId} was status changed: courier arrived at dropoff location: ${courierId} (tapped by the rider)`,
          })
        )

        // omitted
        await service.courierArrivedAtDropOff(deliveryId)
        expect(mockDeliveryEventService.processDeliveryEvent).toHaveBeenLastCalledWith(
          expect.objectContaining({
            type: EnumDeliveryEventType.ARRIVED_AT_DROPOFF_LOCATION,
            message: `Delivery ${deliveryId} was status changed: courier arrived at dropoff location: ${courierId} (tapped by the rider)`,
          })
        )
      })

      test('courierArrivedAtDropOff preserves tap occurredAt alongside detected true', async () => {
        mockDeliveryRepository.findByIdOrThrow.mockResolvedValue({
          id: deliveryId,
          courierId,
          status: EnumDeliveryStatus.PICKED_UP,
        } as any)

        await service.courierArrivedAtDropOff(deliveryId, tap, true)

        expect(mockDeliveryEventService.processDeliveryEvent).toHaveBeenCalledWith(
          expect.objectContaining({
            type: EnumDeliveryEventType.ARRIVED_AT_DROPOFF_LOCATION,
            occurredAt: computedOccurredAt,
            message: `Delivery ${deliveryId} was status changed: courier arrived at dropoff location: ${courierId} (detected by the app)`,
          })
        )
      })
    })

    test('markAsDelivered puts occurredAt on event when tap provided, omits when absent', async () => {
      mockDeliveryRepository.findByIdOrThrow.mockResolvedValue({
        id: deliveryId,
        courierId,
        status: EnumDeliveryStatus.COURIER_ARRIVED_AT_DROPOFF_LOCATION,
      } as any)

      const deliveredData = { note: 'Left at doorstep' }

      // With tap
      await service.markAsDelivered(deliveryId, deliveredData, tap)
      expect(mockDeliveryEventService.occurredAtForCourierTap).toHaveBeenCalledWith(
        expect.objectContaining({ id: deliveryId }),
        tap
      )
      expect(mockDeliveryEventService.processDeliveryEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          type: EnumDeliveryEventType.DROPPED_OFF,
          occurredAt: computedOccurredAt,
          deliveredData,
        })
      )

      // Without tap
      mockDeliveryEventService.processDeliveryEvent.mockClear()
      mockDeliveryEventService.occurredAtForCourierTap.mockClear()
      await service.markAsDelivered(deliveryId, deliveredData)
      expect(mockDeliveryEventService.occurredAtForCourierTap).not.toHaveBeenCalled()
      const eventWithoutTap = mockDeliveryEventService.processDeliveryEvent.mock.calls[0]?.[0]
      expect(eventWithoutTap?.occurredAt).toBeUndefined()
    })
  })

  describe('Step methods return delivery read again after processDeliveryEvent (Spec 0009, AC-6 server side)', () => {
    const deliveryId = 'del-reread-100'
    const courierId = 'courier-1'

    test('markAsDispatched returns updated delivery read after event, not stale copy read before', async () => {
      const initialDelivery = { id: deliveryId, courierId, status: EnumDeliveryStatus.ACCEPTED }
      const updatedDelivery = { id: deliveryId, courierId, status: EnumDeliveryStatus.DISPATCHED }

      mockDeliveryRepository.findByIdOrThrow
        .mockResolvedValueOnce(initialDelivery as any)
        .mockResolvedValueOnce(updatedDelivery as any)

      const result = await service.markAsDispatched(deliveryId)

      expect(mockDeliveryRepository.findByIdOrThrow).toHaveBeenCalledTimes(2)
      expect(result).toBe(updatedDelivery)
      expect(result.status).toBe(EnumDeliveryStatus.DISPATCHED)
    })

    test('courierArrivedAtPickup returns updated delivery read after event, not stale copy read before', async () => {
      const initialDelivery = { id: deliveryId, courierId, status: EnumDeliveryStatus.DISPATCHED }
      const updatedDelivery = { id: deliveryId, courierId, status: EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION }

      mockDeliveryRepository.findByIdOrThrow
        .mockResolvedValueOnce(initialDelivery as any)
        .mockResolvedValueOnce(updatedDelivery as any)

      const result = await service.courierArrivedAtPickup(deliveryId)

      expect(mockDeliveryRepository.findByIdOrThrow).toHaveBeenCalledTimes(2)
      expect(result).toBe(updatedDelivery)
      expect(result.status).toBe(EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION)
    })

    test('markAsPickedUp returns updated delivery read after event, not stale copy read before', async () => {
      const initialDelivery = { id: deliveryId, courierId, status: EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION }
      const updatedDelivery = { id: deliveryId, courierId, status: EnumDeliveryStatus.PICKED_UP }

      mockDeliveryRepository.findByIdOrThrow
        .mockResolvedValueOnce(initialDelivery as any)
        .mockResolvedValueOnce(updatedDelivery as any)

      const result = await service.markAsPickedUp(deliveryId)

      expect(mockDeliveryRepository.findByIdOrThrow).toHaveBeenCalledTimes(2)
      expect(result).toBe(updatedDelivery)
      expect(result.status).toBe(EnumDeliveryStatus.PICKED_UP)
    })

    test('courierArrivedAtDropOff returns updated delivery read after event, not stale copy read before', async () => {
      const initialDelivery = { id: deliveryId, courierId, status: EnumDeliveryStatus.PICKED_UP }
      const updatedDelivery = { id: deliveryId, courierId, status: EnumDeliveryStatus.COURIER_ARRIVED_AT_DROPOFF_LOCATION }

      mockDeliveryRepository.findByIdOrThrow
        .mockResolvedValueOnce(initialDelivery as any)
        .mockResolvedValueOnce(updatedDelivery as any)

      const result = await service.courierArrivedAtDropOff(deliveryId)

      expect(mockDeliveryRepository.findByIdOrThrow).toHaveBeenCalledTimes(2)
      expect(result).toBe(updatedDelivery)
      expect(result.status).toBe(EnumDeliveryStatus.COURIER_ARRIVED_AT_DROPOFF_LOCATION)
    })

    test('markAsDelivered returns updated delivery read after event, not stale copy read before', async () => {
      const initialDelivery = { id: deliveryId, courierId, status: EnumDeliveryStatus.COURIER_ARRIVED_AT_DROPOFF_LOCATION }
      // Say the delivery was actually CANCELED by admin meanwhile
      const updatedDelivery = { id: deliveryId, courierId, status: EnumDeliveryStatus.CANCELED }

      mockDeliveryRepository.findByIdOrThrow
        .mockResolvedValueOnce(initialDelivery as any)
        .mockResolvedValueOnce(updatedDelivery as any)

      const result = await service.markAsDelivered(deliveryId, {})

      expect(mockDeliveryRepository.findByIdOrThrow).toHaveBeenCalledTimes(2)
      expect(result).toBe(updatedDelivery)
      expect(result.status).toBe(EnumDeliveryStatus.CANCELED)
    })
  })

  describe('Cancellation and cancelledBy (Spec 0015 AC-5, AC-6)', () => {
    const deliveryId = 'del-cancel-test'
    const partnerId = 'partner-1'

    beforeEach(() => {
      mockDeliveryRepository.findByIdOrThrow.mockResolvedValue({
        id: deliveryId,
        partnerId,
        status: EnumDeliveryStatus.ACCEPTED,
        courierId: 'courier-1',
      } as any)
    })

    describe('cancelDelivery', () => {
      it('defaults cancelledBy to RESTAURANT when omitted', async () => {
        await service.cancelDelivery(deliveryId)

        expect(mockDeliveryEventService.processDeliveryEvent).toHaveBeenCalledWith(
          expect.objectContaining({
            deliveryId,
            type: EnumDeliveryEventType.CANCELED,
            actor: EnumEventActor.PARTNER,
            source: EnumDeliveryEventSource.PARTNER_APP,
            cancelledBy: EnumCancelledBy.RESTAURANT,
            message: `Delivery ${deliveryId} was canceled by partner ${partnerId} (cancelled by: the restaurant)`,
          })
        )
      })

      it('turns null requestedBy into RESTAURANT (??, never COOP) on emitted CANCELED event (row 32 review)', async () => {
        await service.cancelDelivery(deliveryId, null as any)

        expect(mockDeliveryEventService.processDeliveryEvent).toHaveBeenCalledWith(
          expect.objectContaining({
            deliveryId,
            type: EnumDeliveryEventType.CANCELED,
            actor: EnumEventActor.PARTNER,
            source: EnumDeliveryEventSource.PARTNER_APP,
            cancelledBy: EnumCancelledBy.RESTAURANT,
            message: `Delivery ${deliveryId} was canceled by partner ${partnerId} (cancelled by: the restaurant)`,
          })
        )
      })

      it('turns undefined requestedBy into RESTAURANT on emitted CANCELED event', async () => {
        await service.cancelDelivery(deliveryId, undefined)

        expect(mockDeliveryEventService.processDeliveryEvent).toHaveBeenCalledWith(
          expect.objectContaining({
            deliveryId,
            type: EnumDeliveryEventType.CANCELED,
            actor: EnumEventActor.PARTNER,
            source: EnumDeliveryEventSource.PARTNER_APP,
            cancelledBy: EnumCancelledBy.RESTAURANT,
            message: `Delivery ${deliveryId} was canceled by partner ${partnerId} (cancelled by: the restaurant)`,
          })
        )
      })

      it('accepts explicit cancelledBy CUSTOMER', async () => {
        await service.cancelDelivery(deliveryId, EnumCancelledBy.CUSTOMER)

        expect(mockDeliveryEventService.processDeliveryEvent).toHaveBeenCalledWith(
          expect.objectContaining({
            deliveryId,
            type: EnumDeliveryEventType.CANCELED,
            cancelledBy: EnumCancelledBy.CUSTOMER,
            message: `Delivery ${deliveryId} was canceled by partner ${partnerId} (cancelled by: the customer)`,
          })
        )
      })

      it('returns the delivery read again after processDeliveryEvent (status CANCELED), not the read from before it', async () => {
        // Spec 0015 / agy review: cancelDelivery must return the freshly re-read delivery after processDeliveryEvent
        const initialDelivery = {
          id: deliveryId,
          partnerId,
          status: EnumDeliveryStatus.ACCEPTED,
          courierId: 'courier-1',
        }
        const updatedDelivery = {
          id: deliveryId,
          partnerId,
          status: EnumDeliveryStatus.CANCELED,
          courierId: 'courier-1',
          cancelledBy: EnumCancelledBy.RESTAURANT,
        }

        mockDeliveryRepository.findByIdOrThrow
          .mockResolvedValueOnce(initialDelivery as any)
          .mockResolvedValueOnce(updatedDelivery as any)

        const result = await service.cancelDelivery(deliveryId)

        // Must query findByIdOrThrow twice: once before event, once after
        expect(mockDeliveryRepository.findByIdOrThrow).toHaveBeenCalledTimes(2)
        // Must return the second findByIdOrThrow result with status CANCELED, not the stale initial read
        expect(result).toBe(updatedDelivery)
        expect(result.status).toBe(EnumDeliveryStatus.CANCELED)

        // Verify the re-read happens after processDeliveryEvent in invocation call order
        const [firstFindOrder, secondFindOrder] = mockDeliveryRepository.findByIdOrThrow.mock.invocationCallOrder
        const [processEventOrder] = mockDeliveryEventService.processDeliveryEvent.mock.invocationCallOrder

        expect(firstFindOrder).toBeDefined()
        expect(secondFindOrder).toBeDefined()
        expect(processEventOrder).toBeDefined()
        expect(firstFindOrder!).toBeLessThan(processEventOrder!)
        expect(secondFindOrder!).toBeGreaterThan(processEventOrder!)
      })
    })

    describe('submitDeliveryEvent', () => {
      it('throws BadRequestException (400) if cancelledBy is sent with an eventType other than CANCELED', async () => {
        await expect(
          service.submitDeliveryEvent({
            deliveryId,
            eventType: EnumDeliveryEventType.ACCEPTED,
            cancelledBy: EnumCancelledBy.CUSTOMER,
          } as any)
        ).rejects.toThrow(new BadRequestException('cancelledBy can only be sent with eventType CANCELED'))

        expect(mockDeliveryEventService.processDeliveryEvent).not.toHaveBeenCalled()
      })

      it('defaults cancelledBy to COOP when admin cancels with eventType CANCELED and no cancelledBy', async () => {
        await service.submitDeliveryEvent({
          deliveryId,
          eventType: EnumDeliveryEventType.CANCELED,
        })

        expect(mockDeliveryEventService.processDeliveryEvent).toHaveBeenCalledWith(
          expect.objectContaining({
            deliveryId,
            type: EnumDeliveryEventType.CANCELED,
            actor: EnumEventActor.ADMIN,
            source: EnumDeliveryEventSource.OPENCOURIER,
            cancelledBy: EnumCancelledBy.COOP,
            message: 'order canceled by admin (cancelled by: the co-op)',
          })
        )
      })

      it('uses provided cancelledBy when admin cancels with eventType CANCELED', async () => {
        await service.submitDeliveryEvent({
          deliveryId,
          eventType: EnumDeliveryEventType.CANCELED,
          cancelledBy: EnumCancelledBy.CUSTOMER,
        })

        expect(mockDeliveryEventService.processDeliveryEvent).toHaveBeenCalledWith(
          expect.objectContaining({
            deliveryId,
            type: EnumDeliveryEventType.CANCELED,
            actor: EnumEventActor.ADMIN,
            cancelledBy: EnumCancelledBy.CUSTOMER,
            message: 'order canceled by admin (cancelled by: the customer)',
            messageCode: 'CANCELED_BY_ADMIN',
            messageParams: { cancelledBy: EnumCancelledBy.CUSTOMER },
          })
        )
      })

      // Row 253: a reason with CANCELED rides on the cancel's own DeliveryEvent as CANCELED_BY_ADMIN_WITH_NOTE.
      it('emits CANCELED_BY_ADMIN_WITH_NOTE carrying the reason when admin cancels with a reason (Row 253)', async () => {
        await service.submitDeliveryEvent({
          deliveryId,
          eventType: EnumDeliveryEventType.CANCELED,
          cancelledBy: EnumCancelledBy.RESTAURANT,
          reason: 'Kitchen closed early',
        })

        expect(mockDeliveryEventService.processDeliveryEvent).toHaveBeenCalledTimes(1)
        const emitted = mockDeliveryEventService.processDeliveryEvent.mock.calls[0]?.[0]
        expect(emitted).toEqual({
          deliveryId,
          type: EnumDeliveryEventType.CANCELED,
          actor: EnumEventActor.ADMIN,
          source: EnumDeliveryEventSource.OPENCOURIER,
          cancelledBy: EnumCancelledBy.RESTAURANT,
          message: 'order canceled by admin (cancelled by: the restaurant): Kitchen closed early',
          messageCode: 'CANCELED_BY_ADMIN_WITH_NOTE',
          messageParams: {
            cancelledBy: EnumCancelledBy.RESTAURANT,
            note: 'Kitchen closed early',
          },
        })
      })

      it('defaults cancelledBy to COOP when cancelling with a reason and no cancelledBy (Row 253)', async () => {
        await service.submitDeliveryEvent({
          deliveryId,
          eventType: EnumDeliveryEventType.CANCELED,
          reason: 'Heavy rain stopped dispatch',
        })

        expect(mockDeliveryEventService.processDeliveryEvent).toHaveBeenCalledWith(
          expect.objectContaining({
            deliveryId,
            type: EnumDeliveryEventType.CANCELED,
            cancelledBy: EnumCancelledBy.COOP,
            message: 'order canceled by admin (cancelled by: the co-op): Heavy rain stopped dispatch',
            messageCode: 'CANCELED_BY_ADMIN_WITH_NOTE',
            messageParams: {
              cancelledBy: EnumCancelledBy.COOP,
              note: 'Heavy rain stopped dispatch',
            },
          })
        )
      })

      it('treats an empty or whitespace-only reason through ValidationPipe as no reason on CANCELED (Row 253)', async () => {
        // Mirrors Nest's global ValidationPipe: trims whitespace-only text to '' before it reaches the service.
        const pipe = new ValidationPipe({ transform: true, transformOptions: { enableImplicitConversion: true } })
        const input = (await pipe.transform(
          {
            deliveryId,
            eventType: EnumDeliveryEventType.CANCELED,
            cancelledBy: EnumCancelledBy.CUSTOMER,
            reason: '   \t\n  ',
          },
          { type: 'body', metatype: DeliverySubmitEventAdminInput }
        )) as DeliverySubmitEventAdminInput

        await service.submitDeliveryEvent(input)

        expect(mockDeliveryEventService.processDeliveryEvent).toHaveBeenCalledTimes(1)
        const emitted = mockDeliveryEventService.processDeliveryEvent.mock.calls[0]?.[0]
        expect(emitted?.messageCode).toBe('CANCELED_BY_ADMIN')
        expect(emitted?.messageParams).toEqual({ cancelledBy: EnumCancelledBy.CUSTOMER })
        expect(emitted?.message).toBe('order canceled by admin (cancelled by: the customer)')
      })

      it.each([
        EnumDeliveryEventType.CONFIRMED,
        EnumDeliveryEventType.ACCEPTED,
        EnumDeliveryEventType.DISPATCHED,
        EnumDeliveryEventType.PICKED_UP,
        EnumDeliveryEventType.FAILED,
        EnumDeliveryEventType.REJECTED,
        EnumDeliveryEventType.REASSIGNED,
        EnumDeliveryEventType.DROPPED_OFF,
      ])(
        'refuses a reason sent with %s using BadRequestException(ADMIN_REASON_ONLY_ON_CANCEL_MESSAGE) and emits no event (Row 253)',
        async (eventType) => {
          const call = service.submitDeliveryEvent({
            deliveryId,
            eventType,
            courierId: 'courier-1',
            reason: 'Should only be allowed on cancel',
          })

          await expect(call).rejects.toBeInstanceOf(BadRequestException)
          await expect(call).rejects.toThrow(ADMIN_REASON_ONLY_ON_CANCEL_MESSAGE)
          expect(mockDeliveryEventService.processDeliveryEvent).not.toHaveBeenCalled()
          expect(mockDeliveryEventService.offerDeliveryToCourierAsAdmin).not.toHaveBeenCalled()
          expect(mockDeliveryRepository.findByIdOrThrow).not.toHaveBeenCalled()
        }
      )

      it('does not refuse a whitespace-only reason (trimmed to empty by ValidationPipe) on a non-CANCELED step (Row 253)', async () => {
        const pipe = new ValidationPipe({ transform: true, transformOptions: { enableImplicitConversion: true } })
        const input = (await pipe.transform(
          {
            deliveryId,
            eventType: EnumDeliveryEventType.DISPATCHED,
            reason: '   ',
          },
          { type: 'body', metatype: DeliverySubmitEventAdminInput }
        )) as DeliverySubmitEventAdminInput

        await service.submitDeliveryEvent(input)

        expect(mockDeliveryEventService.processDeliveryEvent).toHaveBeenCalledTimes(1)
        expect(mockDeliveryEventService.processDeliveryEvent).toHaveBeenCalledWith(
          expect.objectContaining({
            deliveryId,
            type: EnumDeliveryEventType.DISPATCHED,
          })
        )
      })
    })

    describe('getPaymentsAndCharges (Row 253)', () => {
      it('delegates to deliveryRepository.findPaymentsAndCharges with the delivery id', async () => {
        const summary = {
          payments: [
            {
              reason: EnumCourierCompensationReason.REASSIGNMENT,
              amount: 350,
              currencyCode: 'EUR',
              courierId: 'c-1',
              courierName: 'Nikos K',
              settledAt: null,
              createdAt: new Date('2026-12-13T10:00:00Z'),
            },
          ],
          charges: [],
        }
        ;(mockDeliveryRepository as any).findPaymentsAndCharges.mockResolvedValue(summary)

        const result = await service.getPaymentsAndCharges(deliveryId)

        expect((mockDeliveryRepository as any).findPaymentsAndCharges).toHaveBeenCalledWith(deliveryId)
        expect(result).toBe(summary)
      })
    })

    describe('getPartnerCharge', () => {
      it('delegates to deliveryRepository.findPartnerCharge', async () => {
        const mockCharge = { id: 'charge-1', amount: 1500, currencyCode: 'EUR' }
        ;(mockDeliveryRepository as any).findPartnerCharge.mockResolvedValue(mockCharge)

        const result = await service.getPartnerCharge(deliveryId)

        expect((mockDeliveryRepository as any).findPartnerCharge).toHaveBeenCalledWith(deliveryId)
        expect(result).toBe(mockCharge)
      })
    })

    describe('getCourierWaitRules (Spec 0033)', () => {
      it('returns wait rules with payOn false when delay pay is off', async () => {
        const config = (mockConfigDomainService as any).instanceConfig
        config.getWaitLimitMinutes = jest.fn().mockResolvedValue(10)
        // Spec 0047: the rules now carry the split answer time too.
        config.getSplitAnswerMinutes = jest.fn().mockResolvedValue(7)
        config.getWaitPayFreeMinutes = jest.fn().mockResolvedValue(10)
        config.getWaitPayEnabled = jest.fn().mockResolvedValue(false)
        config.getWaitPayCentsPerMinute = jest.fn().mockResolvedValue(15)

        const rules = await service.getCourierWaitRules()
        expect(rules).toEqual({
          leaveMinutes: 10,
          freeMinutes: 10,
          payOn: false,
          splitAnswerMinutes: 7,
        })
      })

      it('returns wait rules with payOn false when rate is 0', async () => {
        const config = (mockConfigDomainService as any).instanceConfig
        config.getWaitLimitMinutes = jest.fn().mockResolvedValue(15)
        // Spec 0047: the rules now carry the split answer time too.
        config.getSplitAnswerMinutes = jest.fn().mockResolvedValue(7)
        config.getWaitPayFreeMinutes = jest.fn().mockResolvedValue(5)
        config.getWaitPayEnabled = jest.fn().mockResolvedValue(true)
        config.getWaitPayCentsPerMinute = jest.fn().mockResolvedValue(0)

        const rules = await service.getCourierWaitRules()
        expect(rules).toEqual({
          leaveMinutes: 15,
          freeMinutes: 5,
          payOn: false,
          splitAnswerMinutes: 7,
        })
      })

      it('returns wait rules with payOn true when enabled and rate > 0', async () => {
        const config = (mockConfigDomainService as any).instanceConfig
        config.getWaitLimitMinutes = jest.fn().mockResolvedValue(10)
        // Spec 0047: the rules now carry the split answer time too.
        config.getSplitAnswerMinutes = jest.fn().mockResolvedValue(7)
        config.getWaitPayFreeMinutes = jest.fn().mockResolvedValue(10)
        config.getWaitPayEnabled = jest.fn().mockResolvedValue(true)
        config.getWaitPayCentsPerMinute = jest.fn().mockResolvedValue(10)

        const rules = await service.getCourierWaitRules()
        expect(rules).toEqual({
          leaveMinutes: 10,
          freeMinutes: 10,
          payOn: true,
          splitAnswerMinutes: 7,
        })
      })
    })

    describe('getWaitCharges (Spec 0033 decision 23.20)', () => {
      it('delegates to deliveryRepository.findWaitCharges', async () => {
        const mockCharges = [{ amount: 150, currencyCode: 'EUR', createdAt: new Date() }]
        ;(mockDeliveryRepository as any).findWaitCharges = jest.fn().mockResolvedValue(mockCharges)

        const result = await service.getWaitCharges('del-1')

        expect((mockDeliveryRepository as any).findWaitCharges).toHaveBeenCalledWith('del-1')
        expect(result).toBe(mockCharges)
      })
    })
  })

  describe('Spec 0112: createWithSupplementRecord (AC-14) and reassignDelivery payout (AC-11)', () => {
    let mockDeliveryQuoteRepository: any
    let weatherService: DeliveryDomainService

    const createInput = {
      partnerId: 'partner-1',
      deliveryQuoteId: 'quote-weather-1',
      pickupLocationId: 'loc-p',
      dropoffLocationId: 'loc-d',
      pickupName: 'Volos Kitchen',
      pickupPhoneNumber: '+302421000000',
      pickupBusinessName: 'Volos Kitchen',
      dropoffName: 'Maria',
      dropoffPhoneNumber: '+306900000000',
      currencyCode: 'EUR',
      boxSize: 'MEDIUM' as const,
      pickupReadyAt: new Date('2026-12-26T12:00:00.000Z'),
    }

    beforeEach(() => {
      mockDeliveryQuoteRepository = {
        findWeatherSupplement: jest.fn().mockResolvedValue(null),
        findByIdOrThrow: jest.fn().mockResolvedValue({
          id: 'quote-weather-1',
          weatherFee: 97,
          source: EnumQuoteSource.PARTNER,
        }),
      }
      weatherService = new DeliveryDomainService(
        mockDeliveryRepository,
        mockEventEmitter,
        mockCacheService,
        mockDeliveryEventService,
        mockCourierRepository,
        mockCourierCompensationRepository,
        mockConfigDomainService,
        { findById: jest.fn().mockResolvedValue(null) } as any,
        undefined,
        undefined,
        mockDeliveryQuoteRepository
      )
    })

    test('saves the order and WEATHER_SUPPLEMENT_ADDED in one transaction when the quote has a supplement (AC-14)', async () => {
      const txToken = { txId: 'tx-weather-1' }
      ;(mockDeliveryRepository as any).inTransaction.mockImplementationOnce(async (work: any) => work(txToken))
      mockDeliveryQuoteRepository.findWeatherSupplement.mockResolvedValueOnce({
        percent: 20,
        amount: 97,
        weather: EnumHarshWeather.RAIN,
      })
      mockDeliveryRepository.create.mockResolvedValueOnce({
        id: 'del-ws-1',
        status: EnumDeliveryStatus.CREATED,
        currencyCode: 'EUR',
      } as any)

      const created = await weatherService.create(createInput as any)

      expect(created.id).toBe('del-ws-1')
      expect((mockDeliveryRepository as any).inTransaction).toHaveBeenCalledTimes(1)
      expect(mockDeliveryRepository.create).toHaveBeenCalledWith(expect.any(Object), txToken)
      expect((mockDeliveryEventService as any).saveRecordInTransaction).toHaveBeenCalledWith(
        expect.objectContaining({
          deliveryId: 'del-ws-1',
          type: EnumDeliveryEventType.WEATHER_SUPPLEMENT_ADDED,
          actor: EnumEventActor.SYSTEM,
          source: EnumDeliveryEventSource.OPENCOURIER,
          messageCode: 'WEATHER_SUPPLEMENT_ADDED',
          messageParams: { percent: 20, amount: 97, currency: 'EUR', weather: EnumHarshWeather.RAIN },
        }),
        EnumDeliveryStatus.CREATED,
        txToken
      )
    })

    test('when saving WEATHER_SUPPLEMENT_ADDED fails inside the transaction, the error propagates and CREATED is never processed (AC-14)', async () => {
      // Simulate rollback: inTransaction runs the callback and discards saved rows when it throws.
      let savedOrders: any[] = []
      ;(mockDeliveryRepository as any).inTransaction.mockImplementationOnce(async (work: any) => {
        const snapshot = [...savedOrders]
        try {
          return await work({ txId: 'tx-fail' })
        } catch (error) {
          savedOrders = snapshot
          throw error
        }
      })
      mockDeliveryQuoteRepository.findWeatherSupplement.mockResolvedValueOnce({
        percent: 20,
        amount: 97,
        weather: EnumHarshWeather.WIND,
      })
      mockDeliveryRepository.create.mockImplementationOnce(async (row: any) => {
        const order = { id: 'del-rollback-1', status: EnumDeliveryStatus.CREATED, currencyCode: 'EUR', ...row }
        savedOrders.push(order)
        return order as any
      })
      ;(mockDeliveryEventService as any).saveRecordInTransaction.mockRejectedValueOnce(new Error('event write failed'))

      await expect(weatherService.create(createInput as any)).rejects.toThrow('event write failed')

      expect(savedOrders).toHaveLength(0)
      expect(mockDeliveryEventService.processDeliveryEvent).not.toHaveBeenCalled()
    })

    test('writes WEATHER_SUPPLEMENT_ADDED even when the supplement rounds to 0 cents on a tiny order (percent > 0)', async () => {
      mockDeliveryQuoteRepository.findWeatherSupplement.mockResolvedValueOnce({
        percent: 1,
        amount: 0,
        weather: EnumHarshWeather.HEAT,
      })
      mockDeliveryRepository.create.mockResolvedValueOnce({
        id: 'del-tiny-1',
        status: EnumDeliveryStatus.CREATED,
        currencyCode: 'EUR',
      } as any)

      await weatherService.create(createInput as any)

      expect((mockDeliveryEventService as any).saveRecordInTransaction).toHaveBeenCalledWith(
        expect.objectContaining({
          deliveryId: 'del-tiny-1',
          type: EnumDeliveryEventType.WEATHER_SUPPLEMENT_ADDED,
          messageParams: { percent: 1, amount: 0, currency: 'EUR', weather: EnumHarshWeather.HEAT },
        }),
        EnumDeliveryStatus.CREATED,
        expect.anything()
      )
    })

    test('saves no WEATHER_SUPPLEMENT_ADDED event when the quote has no supplement (0%)', async () => {
      mockDeliveryQuoteRepository.findWeatherSupplement.mockResolvedValueOnce(null)
      mockDeliveryRepository.create.mockResolvedValueOnce({
        id: 'del-no-ws',
        status: EnumDeliveryStatus.CREATED,
        currencyCode: 'EUR',
      } as any)

      await weatherService.create(createInput as any)

      expect((mockDeliveryRepository as any).inTransaction).not.toHaveBeenCalled()
      expect((mockDeliveryEventService as any).saveRecordInTransaction).not.toHaveBeenCalled()
    })

    test('reassignDelivery pays the dropped rider normal pay (580 - 97 = 483), leaving out the supplement (AC-11)', async () => {
      mockDeliveryRepository.findByIdOrThrow.mockResolvedValue({
        id: 'del-reassign-ws',
        status: EnumDeliveryStatus.ACCEPTED,
        courierId: 'courier-dropped',
        partnerId: 'partner-1',
        deliveryQuoteId: 'quote-weather-1',
        totalCompensation: 580,
        currencyCode: 'EUR',
        boxUnits: 50,
      } as any)
      mockDeliveryQuoteRepository.findByIdOrThrow.mockResolvedValueOnce({
        id: 'quote-weather-1',
        weatherFee: 97,
        source: EnumQuoteSource.PARTNER,
      })

      await weatherService.reassignDelivery('del-reassign-ws', 'courier-new', 'FULL_COMPENSATION')

      // Dropped rider gets normal pay (483), never the supplement (97).
      expect(mockCourierCompensationRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          courierId: 'courier-dropped',
          deliveryId: 'del-reassign-ws',
          reason: EnumCourierCompensationReason.REASSIGNMENT,
          amount: 483,
          policy: 'FULL_COMPENSATION',
        })
      )
    })
  })
})

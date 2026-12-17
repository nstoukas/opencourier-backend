import { BadRequestException, ConflictException, InternalServerErrorException, Logger } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { EventEmitter2 } from '@nestjs/event-emitter'
import {
  EnumCourierStatus,
  EnumCourierStatusChangeCause,
  EnumDeliveryEventSource,
  EnumDeliveryEventType,
  EnumDeliveryStatus,
  EnumEventActor,
} from '@prisma/types'
import { DeliveryDomainService } from './delivery.domain.service'
import { DeliveryEventService } from 'src/services/delivery-event/delivery-event.service'
import { DeliveryRepository } from 'src/persistence/repositories/delivery.repository'
import { DeliveryEventRepository } from 'src/persistence/repositories/delivery-event.repository'
import { CourierRepository } from 'src/persistence/repositories/courier.repository'
import { CourierCompensationRepository } from 'src/persistence/repositories/courier-compensation.repository'
import { CacheService } from 'src/services/cache/cache.service'
import { ConfigDomainService } from '../config/config.domain.service'
import { WebsocketDispatcher } from 'src/services/websocket/models/WebsocketDispatcher'
import { OfferPushService } from 'src/services/pushNotification/offer-push.service'
import { TaskBusScheduler } from 'src/services/taskBus/models/TaskBusScheduler'
import { TaskBusService } from 'src/services/taskBus/taskBus.service'
import { PartnerWebhookService } from 'src/services/partner-webhooks/partner-webhooks.service'
import { DeliveryMatchingService } from 'src/services/delivery-matching/delivery-matching.service'
import { DeliveryCalculationService } from 'src/services/delivery-calculation/delivery-calculation.service'
import { BullMQService } from 'src/integrations/bullMQ/bullMQ.service'
import {
  FINISH_ALREADY_MOVED_MESSAGE,
  FINISH_FAILED_MESSAGE,
  FINISH_NO_RIDER_MESSAGE,
  FINISH_NOT_AFTER_PICKUP_MESSAGE,
  FINISH_TIME_OUT_OF_RANGE_MESSAGE,
  FinishAlreadyMovedException,
} from 'src/errors'

// Spec 0055 (row 182): An admin finishes a picked up delivery for the rider.
// Covers AC-1, AC-2, AC-3 (no CourierCompensation), AC-5 (time range), AC-6, AC-7, AC-8, AC-10 (handoff), AC-12 (webhook).
describe('DeliveryDomainService.finishForRider (Spec 0055)', () => {
  const admin = {
    id: 'admin-1',
    email: 'nikos@coop.gr',
    username: 'nikos-dispatch',
  }

  const deliveryId = 'del-finish-1234567890'
  const courierId = 'courier-42'

  describe('unit tests (DeliveryDomainService with mocked DeliveryEventService)', () => {
    let service: DeliveryDomainService
    let mockDeliveryRepository: jest.Mocked<DeliveryRepository>
    let mockDeliveryEventService: jest.Mocked<DeliveryEventService>
    let mockCourierRepository: jest.Mocked<CourierRepository>
    let mockCourierCompensationRepository: jest.Mocked<CourierCompensationRepository>

    const nowMs = Date.parse('2026-12-01T18:30:00.000Z')
    const createdAt = new Date('2026-12-01T18:00:00.000Z')
    const latestStepAt = new Date('2026-12-01T18:15:00.000Z')
    const validDeliveredAt = new Date('2026-12-01T18:20:00.000Z')

    const pickedUpDelivery = (overrides: Record<string, unknown> = {}) =>
      ({
        id: deliveryId,
        status: EnumDeliveryStatus.PICKED_UP,
        courierId,
        createdAt,
        partnerId: 'partner-1',
        ...overrides,
      }) as any

    beforeEach(() => {
      jest.spyOn(Date, 'now').mockReturnValue(nowMs)

      mockDeliveryRepository = {
        findById: jest.fn(),
        findByIdOrThrow: jest.fn().mockResolvedValue(pickedUpDelivery()),
        findByIdOrThrowWithLocations: jest.fn(),
        update: jest.fn(),
        updateIfMatches: jest.fn().mockResolvedValue(true),
      } as unknown as jest.Mocked<DeliveryRepository>

      mockDeliveryEventService = {
        processDeliveryEvent: jest.fn().mockResolvedValue(undefined),
        latestJobStepOccurredAt: jest.fn().mockResolvedValue(latestStepAt),
        adminFinishLanded: jest.fn().mockResolvedValue(true),
        adminFinishBroke: jest.fn().mockResolvedValue(false),
        handleCourierStatusChanged: jest.fn().mockResolvedValue(undefined),
        notifyJobFinishedByDispatch: jest.fn().mockResolvedValue(undefined),
        refuseIfDispatchStopped: jest.fn().mockResolvedValue(undefined),
        refuseIfCourierInSos: jest.fn().mockResolvedValue(undefined),
        refuseIfCourierDeactivated: jest.fn().mockResolvedValue(undefined),
      } as unknown as jest.Mocked<DeliveryEventService>

      mockCourierRepository = {
        changeStatus: jest.fn().mockResolvedValue(undefined),
        clearLocationIfOfflineAndFree: jest.fn().mockResolvedValue(undefined),
      } as unknown as jest.Mocked<CourierRepository>

      mockCourierCompensationRepository = {
        create: jest.fn().mockResolvedValue({ id: 'comp-1' }),
      } as unknown as jest.Mocked<CourierCompensationRepository>

      service = new DeliveryDomainService(
        mockDeliveryRepository,
        { emit: jest.fn() } as unknown as EventEmitter2,
        {} as unknown as CacheService,
        mockDeliveryEventService,
        mockCourierRepository,
        mockCourierCompensationRepository,
        {} as unknown as ConfigDomainService,
        { findById: jest.fn().mockResolvedValue(null) } as any
      )
    })

    afterEach(() => {
      jest.restoreAllMocks()
    })

    describe('AC-1 & AC-2 & AC-3: finishing from each picked up status', () => {
      test.each([
        EnumDeliveryStatus.PICKED_UP,
        EnumDeliveryStatus.ON_THE_WAY,
        EnumDeliveryStatus.COURIER_ARRIVED_AT_DROPOFF_LOCATION,
      ])('finishes from %s with one ADMIN DROPPED_OFF event (DROPPED_OFF_BY_ADMIN), no CourierCompensation, and notifies rider', async (status) => {
        const finished = pickedUpDelivery({
          status: EnumDeliveryStatus.DROPPED_OFF,
          dropoffReadyAt: validDeliveredAt,
        })
        mockDeliveryRepository.findByIdOrThrow
          .mockResolvedValueOnce(pickedUpDelivery({ status }))
          .mockResolvedValueOnce(finished)

        const result = await service.finishForRider(
          deliveryId,
          { reason: 'Phone battery died at customer door', deliveredAt: validDeliveredAt },
          admin
        )

        expect(result).toBe(finished)

        // AC-2: one DROPPED_OFF event with actor ADMIN, code DROPPED_OFF_BY_ADMIN, admin label + note, occurredAt = deliveredAt
        expect(mockDeliveryEventService.processDeliveryEvent).toHaveBeenCalledTimes(1)
        expect(mockDeliveryEventService.processDeliveryEvent).toHaveBeenCalledWith({
          deliveryId,
          type: EnumDeliveryEventType.DROPPED_OFF,
          actor: EnumEventActor.ADMIN,
          source: EnumDeliveryEventSource.OPENCOURIER,
          occurredAt: validDeliveredAt,
          messageCode: 'DROPPED_OFF_BY_ADMIN',
          messageParams: { admin: 'nikos@coop.gr', note: 'Phone battery died at customer door' },
          message: 'nikos@coop.gr marked it delivered for the rider: Phone battery died at customer door',
          deliveredData: {},
        })

        // Landed check matches the exact deliveredAt and params sent
        expect(mockDeliveryEventService.adminFinishLanded).toHaveBeenCalledWith(deliveryId, validDeliveredAt, {
          admin: 'nikos@coop.gr',
          note: 'Phone battery died at customer door',
        })

        // AC-3: never writes a CourierCompensation row (pay comes only from the ordinary drop off)
        expect(mockCourierCompensationRepository.create).not.toHaveBeenCalled()

        // AC-8: setRiderOffline omitted -> rider status and position untouched
        expect(mockCourierRepository.changeStatus).not.toHaveBeenCalled()
        expect(mockDeliveryEventService.handleCourierStatusChanged).not.toHaveBeenCalled()
        expect(mockCourierRepository.clearLocationIfOfflineAndFree).not.toHaveBeenCalled()

        // AC-10: rider notified with setOffline false
        expect(mockDeliveryEventService.notifyJobFinishedByDispatch).toHaveBeenCalledWith(
          deliveryId,
          courierId,
          validDeliveredAt,
          false
        )

        // Edge cases decided: allowed even during dispatch stop, SOS or deactivated rider (none of those guards called)
        expect(mockDeliveryEventService.refuseIfDispatchStopped).not.toHaveBeenCalled()
        expect(mockDeliveryEventService.refuseIfCourierInSos).not.toHaveBeenCalled()
        expect(mockDeliveryEventService.refuseIfCourierDeactivated).not.toHaveBeenCalled()
      })

      test('falls back to username then id when admin email is null (adminLabel)', async () => {
        mockDeliveryRepository.findByIdOrThrow
          .mockResolvedValueOnce(pickedUpDelivery())
          .mockResolvedValueOnce(pickedUpDelivery({ status: EnumDeliveryStatus.DROPPED_OFF }))

        await service.finishForRider(
          deliveryId,
          { reason: 'No signal', deliveredAt: validDeliveredAt },
          { id: 'admin-2', email: null, username: 'ops-user' }
        )

        expect(mockDeliveryEventService.processDeliveryEvent).toHaveBeenLastCalledWith(
          expect.objectContaining({
            messageCode: 'DROPPED_OFF_BY_ADMIN',
            messageParams: { admin: 'ops-user', note: 'No signal' },
          })
        )

        mockDeliveryRepository.findByIdOrThrow
          .mockResolvedValueOnce(pickedUpDelivery())
          .mockResolvedValueOnce(pickedUpDelivery({ status: EnumDeliveryStatus.DROPPED_OFF }))

        await service.finishForRider(
          deliveryId,
          { reason: 'Dead battery', deliveredAt: validDeliveredAt },
          { id: 'admin-3', email: null, username: null }
        )

        expect(mockDeliveryEventService.processDeliveryEvent).toHaveBeenLastCalledWith(
          expect.objectContaining({
            messageCode: 'DROPPED_OFF_BY_ADMIN',
            messageParams: { admin: 'admin-3', note: 'Dead battery' },
          })
        )
      })
    })

    // Row 268 (review ruling): the stored DROPPED_OFF_BY_ADMIN text names the admin "Name (login)" when they set a name.
    test('row 268: the drop off event names an admin with a display name "Name (login)"', async () => {
      mockDeliveryRepository.findByIdOrThrow
        .mockResolvedValueOnce(pickedUpDelivery())
        .mockResolvedValueOnce(pickedUpDelivery({ status: EnumDeliveryStatus.DROPPED_OFF }))

      await service.finishForRider(
        deliveryId,
        { reason: 'No signal', deliveredAt: validDeliveredAt },
        { ...admin, displayName: 'Nikos' }
      )

      expect(mockDeliveryEventService.processDeliveryEvent).toHaveBeenLastCalledWith(
        expect.objectContaining({
          messageCode: 'DROPPED_OFF_BY_ADMIN',
          messageParams: { admin: 'Nikos (nikos@coop.gr)', note: 'No signal' },
          message: expect.stringContaining('Nikos (nikos@coop.gr)'),
        })
      )
    })

    describe('AC-5: deliveredAt range checks (floor and 60 s clock grace)', () => {
      test('refuses an unparseable deliveredAt (Invalid Date) with 400 FINISH_TIME_OUT_OF_RANGE before the Offline step (decision 182.6)', async () => {
        // An Invalid Date has NaN getTime(), which compares false against both floor and latest without an explicit guard.
        const invalidDate = new Date('nonsense')

        const call = service.finishForRider(
          deliveryId,
          { reason: 'Phone died', deliveredAt: invalidDate, setRiderOffline: true },
          admin
        )

        await expect(call).rejects.toThrow(BadRequestException)
        await expect(call).rejects.toThrow(FINISH_TIME_OUT_OF_RANGE_MESSAGE)
        expect(mockCourierRepository.changeStatus).not.toHaveBeenCalled()
        expect(mockDeliveryEventService.handleCourierStatusChanged).not.toHaveBeenCalled()
        expect(mockDeliveryEventService.processDeliveryEvent).not.toHaveBeenCalled()
        expect(mockDeliveryEventService.notifyJobFinishedByDispatch).not.toHaveBeenCalled()
      })

      test('refuses deliveredAt earlier than latestJobStepOccurredAt with 400 FINISH_TIME_OUT_OF_RANGE and writes nothing', async () => {
        const beforeFloor = new Date(latestStepAt.getTime() - 1)

        const call = service.finishForRider(
          deliveryId,
          { reason: 'Phone died', deliveredAt: beforeFloor, setRiderOffline: true },
          admin
        )

        await expect(call).rejects.toThrow(BadRequestException)
        await expect(call).rejects.toThrow(FINISH_TIME_OUT_OF_RANGE_MESSAGE)
        expect(mockCourierRepository.changeStatus).not.toHaveBeenCalled()
        expect(mockDeliveryEventService.processDeliveryEvent).not.toHaveBeenCalled()
        expect(mockDeliveryEventService.notifyJobFinishedByDispatch).not.toHaveBeenCalled()
      })

      test('allows deliveredAt equal to latestJobStepOccurredAt', async () => {
        mockDeliveryRepository.findByIdOrThrow
          .mockResolvedValueOnce(pickedUpDelivery())
          .mockResolvedValueOnce(pickedUpDelivery({ status: EnumDeliveryStatus.DROPPED_OFF }))

        await service.finishForRider(
          deliveryId,
          { reason: 'Exact step time', deliveredAt: new Date(latestStepAt.getTime()) },
          admin
        )

        expect(mockDeliveryEventService.processDeliveryEvent).toHaveBeenCalledTimes(1)
      })

      test('falls back to delivery.createdAt as floor when latestJobStepOccurredAt is null', async () => {
        mockDeliveryEventService.latestJobStepOccurredAt.mockResolvedValueOnce(null)
        const beforeCreated = new Date(createdAt.getTime() - 1000)

        const call = service.finishForRider(
          deliveryId,
          { reason: 'Too early', deliveredAt: beforeCreated },
          admin
        )

        await expect(call).rejects.toThrow(BadRequestException)
        await expect(call).rejects.toThrow(FINISH_TIME_OUT_OF_RANGE_MESSAGE)
        expect(mockDeliveryEventService.processDeliveryEvent).not.toHaveBeenCalled()
      })

      test('refuses deliveredAt more than 60 seconds in the future with 400 FINISH_TIME_OUT_OF_RANGE and writes nothing', async () => {
        const tooFarAhead = new Date(nowMs + 60_001)

        const call = service.finishForRider(
          deliveryId,
          { reason: 'Clock fast', deliveredAt: tooFarAhead, setRiderOffline: true },
          admin
        )

        await expect(call).rejects.toThrow(BadRequestException)
        await expect(call).rejects.toThrow(FINISH_TIME_OUT_OF_RANGE_MESSAGE)
        expect(mockCourierRepository.changeStatus).not.toHaveBeenCalled()
        expect(mockDeliveryEventService.processDeliveryEvent).not.toHaveBeenCalled()
      })

      test('allows deliveredAt up to 60 seconds ahead of server clock (dispatcher clock grace)', async () => {
        const withinGrace = new Date(nowMs + 60_000)
        mockDeliveryRepository.findByIdOrThrow
          .mockResolvedValueOnce(pickedUpDelivery())
          .mockResolvedValueOnce(pickedUpDelivery({ status: EnumDeliveryStatus.DROPPED_OFF }))

        await service.finishForRider(
          deliveryId,
          { reason: 'Clock slightly fast', deliveredAt: withinGrace },
          admin
        )

        expect(mockDeliveryEventService.processDeliveryEvent).toHaveBeenCalledTimes(1)
      })
    })

    describe('AC-6: status and rider guards', () => {
      test.each([
        EnumDeliveryStatus.CREATED,
        EnumDeliveryStatus.ASSIGNING_COURIER,
        EnumDeliveryStatus.ACCEPTED,
        EnumDeliveryStatus.DISPATCHED,
        EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION,
        EnumDeliveryStatus.DROPPED_OFF,
        EnumDeliveryStatus.CANCELED,
        EnumDeliveryStatus.FAILED,
      ])('refuses status %s with 409 FINISH_NOT_AFTER_PICKUP and writes nothing', async (status) => {
        mockDeliveryRepository.findByIdOrThrow.mockResolvedValueOnce(pickedUpDelivery({ status }))

        const call = service.finishForRider(
          deliveryId,
          { reason: 'Phone died', deliveredAt: validDeliveredAt, setRiderOffline: true },
          admin
        )

        await expect(call).rejects.toThrow(ConflictException)
        await expect(call).rejects.toThrow(FINISH_NOT_AFTER_PICKUP_MESSAGE)
        expect(mockCourierRepository.changeStatus).not.toHaveBeenCalled()
        expect(mockDeliveryEventService.processDeliveryEvent).not.toHaveBeenCalled()
        expect(mockDeliveryEventService.notifyJobFinishedByDispatch).not.toHaveBeenCalled()
      })

      test('refuses delivery with no courierId with 409 FINISH_NO_RIDER and writes nothing', async () => {
        mockDeliveryRepository.findByIdOrThrow.mockResolvedValueOnce(pickedUpDelivery({ courierId: null }))

        const call = service.finishForRider(
          deliveryId,
          { reason: 'Phone died', deliveredAt: validDeliveredAt, setRiderOffline: true },
          admin
        )

        await expect(call).rejects.toThrow(ConflictException)
        await expect(call).rejects.toThrow(FINISH_NO_RIDER_MESSAGE)
        expect(mockCourierRepository.changeStatus).not.toHaveBeenCalled()
        expect(mockDeliveryEventService.processDeliveryEvent).not.toHaveBeenCalled()
        expect(mockDeliveryEventService.notifyJobFinishedByDispatch).not.toHaveBeenCalled()
      })

      test('submitDeliveryEvent refuses DROPPED_OFF with 400 naming the finish-for-rider route', async () => {
        const call = service.submitDeliveryEvent({
          deliveryId,
          eventType: EnumDeliveryEventType.DROPPED_OFF,
        })

        await expect(call).rejects.toThrow(
          new BadRequestException('Use POST /api/admin/v1/deliveries/:id/finish-for-rider to finish a delivery')
        )
        expect(mockDeliveryEventService.processDeliveryEvent).not.toHaveBeenCalled()
        expect(mockDeliveryRepository.findByIdOrThrow).not.toHaveBeenCalled()
      })
    })

    describe('AC-7 & decision 182.8: lost race answers 409 FinishAlreadyMovedException; broken write answers 500 FINISH_FAILED', () => {
      test('when adminFinishLanded is false, adminFinishBroke is false, and setRiderOffline was true, throws FinishAlreadyMovedException with riderSetOffline: true', async () => {
        mockDeliveryEventService.adminFinishLanded.mockResolvedValueOnce(false)
        mockDeliveryEventService.adminFinishBroke.mockResolvedValueOnce(false)

        let caught: unknown
        try {
          await service.finishForRider(
            deliveryId,
            { reason: 'Phone died', deliveredAt: validDeliveredAt, setRiderOffline: true },
            admin
          )
        } catch (err) {
          caught = err
        }

        expect(mockDeliveryEventService.adminFinishBroke).toHaveBeenCalledWith(deliveryId, EnumDeliveryStatus.PICKED_UP)
        expect(caught).toBeInstanceOf(FinishAlreadyMovedException)
        expect((caught as FinishAlreadyMovedException).getStatus()).toBe(409)
        expect((caught as FinishAlreadyMovedException).getResponse()).toEqual({
          code: 'FINISH_ALREADY_MOVED',
          message: FINISH_ALREADY_MOVED_MESSAGE,
          statusCode: 409,
          riderSetOffline: true,
        })
        // Offline already ran before the race was discovered
        expect(mockCourierRepository.changeStatus).toHaveBeenCalledTimes(1)
        expect(mockDeliveryEventService.handleCourierStatusChanged).toHaveBeenCalledTimes(1)
        // Must NOT erase location or notify rider when the finish did not land
        expect(mockCourierRepository.clearLocationIfOfflineAndFree).not.toHaveBeenCalled()
        expect(mockDeliveryEventService.notifyJobFinishedByDispatch).not.toHaveBeenCalled()
      })

      test('when adminFinishLanded is false, adminFinishBroke is false, and setRiderOffline was false/omitted, throws FinishAlreadyMovedException with riderSetOffline: false', async () => {
        mockDeliveryEventService.adminFinishLanded.mockResolvedValueOnce(false)
        mockDeliveryEventService.adminFinishBroke.mockResolvedValueOnce(false)

        let caught: unknown
        try {
          await service.finishForRider(
            deliveryId,
            { reason: 'Phone died', deliveredAt: validDeliveredAt, setRiderOffline: false },
            admin
          )
        } catch (err) {
          caught = err
        }

        expect(mockDeliveryEventService.adminFinishBroke).toHaveBeenCalledWith(deliveryId, EnumDeliveryStatus.PICKED_UP)
        expect(caught).toBeInstanceOf(FinishAlreadyMovedException)
        expect((caught as FinishAlreadyMovedException).getResponse()).toEqual({
          code: 'FINISH_ALREADY_MOVED',
          message: FINISH_ALREADY_MOVED_MESSAGE,
          statusCode: 409,
          riderSetOffline: false,
        })
        expect(mockCourierRepository.changeStatus).not.toHaveBeenCalled()
        expect(mockCourierRepository.clearLocationIfOfflineAndFree).not.toHaveBeenCalled()
        expect(mockDeliveryEventService.notifyJobFinishedByDispatch).not.toHaveBeenCalled()
      })

      test('when adminFinishLanded is false and adminFinishBroke is true, throws 500 InternalServerErrorException with FINISH_FAILED_MESSAGE and logs deliveryId without reason (decision 182.8)', async () => {
        mockDeliveryEventService.adminFinishLanded.mockResolvedValueOnce(false)
        mockDeliveryEventService.adminFinishBroke.mockResolvedValueOnce(true)
        const errorSpy = jest.spyOn((service as any).logger, 'error').mockImplementation(() => undefined)
        const secretReason = 'PRIVATE_ADMIN_NOTE_DO_NOT_LOG'

        let caught: unknown
        try {
          await service.finishForRider(
            deliveryId,
            { reason: secretReason, deliveredAt: validDeliveredAt, setRiderOffline: true },
            admin
          )
        } catch (err) {
          caught = err
        }

        expect(mockDeliveryEventService.adminFinishBroke).toHaveBeenCalledWith(deliveryId, EnumDeliveryStatus.PICKED_UP)
        expect(caught).toBeInstanceOf(InternalServerErrorException)
        expect((caught as InternalServerErrorException).getStatus()).toBe(500)
        expect((caught as InternalServerErrorException).message).toBe(FINISH_FAILED_MESSAGE)

        expect(errorSpy).toHaveBeenCalledTimes(1)
        const logged = errorSpy.mock.calls.map((c) => c.map(String).join(' ')).join('\n')
        expect(logged).toContain(deliveryId)
        expect(logged).not.toContain(secretReason)

        // Must NOT erase location or notify rider when the finish broke
        expect(mockCourierRepository.clearLocationIfOfflineAndFree).not.toHaveBeenCalled()
        expect(mockDeliveryEventService.notifyJobFinishedByDispatch).not.toHaveBeenCalled()
      })
    })

    describe('AC-8: setRiderOffline ordering and clearLocationIfOfflineAndFree', () => {
      test('runs changeStatus(OFFLINE, ADMIN, admin.id) and handleCourierStatusChanged(OFFLINE) strictly BEFORE processDeliveryEvent, then clearLocationIfOfflineAndFree AFTER landing', async () => {
        const callOrder: string[] = []
        mockCourierRepository.changeStatus.mockImplementation(async () => {
          callOrder.push('changeStatus')
          return {} as any
        })
        mockDeliveryEventService.handleCourierStatusChanged.mockImplementation(async () => {
          callOrder.push('handleCourierStatusChanged')
        })
        mockDeliveryEventService.processDeliveryEvent.mockImplementation(async () => {
          callOrder.push('processDeliveryEvent')
        })
        mockDeliveryEventService.adminFinishLanded.mockImplementation(async () => {
          callOrder.push('adminFinishLanded')
          return true
        })
        mockCourierRepository.clearLocationIfOfflineAndFree.mockImplementation(async () => {
          callOrder.push('clearLocationIfOfflineAndFree')
        })
        mockDeliveryEventService.notifyJobFinishedByDispatch.mockImplementation(async () => {
          callOrder.push('notifyJobFinishedByDispatch')
        })

        mockDeliveryRepository.findByIdOrThrow
          .mockResolvedValueOnce(pickedUpDelivery())
          .mockResolvedValueOnce(pickedUpDelivery({ status: EnumDeliveryStatus.DROPPED_OFF }))

        await service.finishForRider(
          deliveryId,
          { reason: 'Phone died', deliveredAt: validDeliveredAt, setRiderOffline: true },
          admin
        )

        expect(callOrder).toEqual([
          'changeStatus',
          'handleCourierStatusChanged',
          'processDeliveryEvent',
          'adminFinishLanded',
          'clearLocationIfOfflineAndFree',
          'notifyJobFinishedByDispatch',
        ])

        expect(mockCourierRepository.changeStatus).toHaveBeenCalledWith(
          courierId,
          EnumCourierStatus.OFFLINE,
          EnumCourierStatusChangeCause.ADMIN,
          admin.id
        )
        expect(mockDeliveryEventService.handleCourierStatusChanged).toHaveBeenCalledWith(
          courierId,
          EnumCourierStatus.OFFLINE
        )
        expect(mockCourierRepository.clearLocationIfOfflineAndFree).toHaveBeenCalledWith(courierId)
        expect(mockDeliveryEventService.notifyJobFinishedByDispatch).toHaveBeenCalledWith(
          deliveryId,
          courierId,
          validDeliveredAt,
          true
        )
      })

      test('with setRiderOffline false, does not change rider status or clear location', async () => {
        mockDeliveryRepository.findByIdOrThrow
          .mockResolvedValueOnce(pickedUpDelivery())
          .mockResolvedValueOnce(pickedUpDelivery({ status: EnumDeliveryStatus.DROPPED_OFF }))

        await service.finishForRider(
          deliveryId,
          { reason: 'Rider on spare phone', deliveredAt: validDeliveredAt, setRiderOffline: false },
          admin
        )

        expect(mockCourierRepository.changeStatus).not.toHaveBeenCalled()
        expect(mockDeliveryEventService.handleCourierStatusChanged).not.toHaveBeenCalled()
        expect(mockCourierRepository.clearLocationIfOfflineAndFree).not.toHaveBeenCalled()
        expect(mockDeliveryEventService.notifyJobFinishedByDispatch).toHaveBeenCalledWith(
          deliveryId,
          courierId,
          validDeliveredAt,
          false
        )
      })

      test('a failure in clearLocationIfOfflineAndFree is logged by courierId and does not fail the finish', async () => {
        mockCourierRepository.clearLocationIfOfflineAndFree.mockRejectedValueOnce(new Error('DB hiccup'))
        const errorSpy = jest.spyOn((service as any).logger, 'error').mockImplementation(() => undefined)
        const finished = pickedUpDelivery({ status: EnumDeliveryStatus.DROPPED_OFF })
        mockDeliveryRepository.findByIdOrThrow
          .mockResolvedValueOnce(pickedUpDelivery())
          .mockResolvedValueOnce(finished)

        const result = await service.finishForRider(
          deliveryId,
          { reason: 'Phone died', deliveredAt: validDeliveredAt, setRiderOffline: true },
          admin
        )

        expect(result).toBe(finished)
        expect(mockDeliveryEventService.notifyJobFinishedByDispatch).toHaveBeenCalledTimes(1)
        const logged = errorSpy.mock.calls.map((c) => String(c[0])).join('\n')
        expect(logged).toContain(courierId)
        expect(logged).not.toContain('Phone died')
      })
    })
  })

  // Integration wiring: real DeliveryDomainService + real DeliveryEventService + real STATE_MACHINE,
  // backed by simple in-memory state for Delivery and DeliveryEvent rows.
  // Proves that AC-1, AC-2, AC-7, AC-8, AC-10 and AC-12 hold together end to end.
  describe('wired DeliveryDomainService + real DeliveryEventService (AC-1, AC-2, AC-7, AC-8, AC-10, AC-12)', () => {
    const nowMs = Date.parse('2026-12-01T18:30:00.000Z')
    const pickedUpAt = new Date('2026-12-01T18:10:00.000Z')
    const deliveredAt = new Date('2026-12-01T18:20:00.000Z')

    interface StoredDelivery {
      id: string
      status: EnumDeliveryStatus
      courierId: string | null
      partnerId: string | null
      createdAt: Date
      dropoffReadyAt: Date | null
    }

    interface StoredEvent {
      id: string
      deliveryId: string
      type: EnumDeliveryEventType
      actor: EnumEventActor
      oldStatus: EnumDeliveryStatus | null
      newStatus: EnumDeliveryStatus | null
      transitionSuccessful: boolean
      message: string | null
      messageCode: string | null
      messageParams: Record<string, unknown> | null
      occurredAt: Date
      createdAt: Date
    }

    let deliveryState: StoredDelivery
    let eventRows: StoredEvent[]
    let updateIfMatchesOverride: (() => boolean) | null
    let courierRepository: any
    let websocketDispatcher: any
    let offerPushService: any
    let partnerWebhookService: any
    let domainService: DeliveryDomainService
    let eventService: DeliveryEventService
    let loggedLines: string[]
    let errorLogs: string[]

    beforeEach(() => {
      jest.spyOn(Date, 'now').mockReturnValue(nowMs)
      loggedLines = []
      errorLogs = []
      for (const method of ['log', 'warn', 'error', 'debug', 'verbose'] as const) {
        jest.spyOn(Logger.prototype, method).mockImplementation((...args: unknown[]) => {
          const line = args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')
          loggedLines.push(line)
          if (method === 'error') errorLogs.push(line)
        })
      }

      deliveryState = {
        id: deliveryId,
        status: EnumDeliveryStatus.PICKED_UP,
        courierId,
        partnerId: 'partner-volos-1',
        createdAt: new Date('2026-12-01T18:00:00.000Z'),
        dropoffReadyAt: null,
      }
      eventRows = []
      updateIfMatchesOverride = null

      const deliveryRepository: any = {
        findById: jest.fn(async (id: string) => (id === deliveryState.id ? { ...deliveryState } : null)),
        findByIdOrThrow: jest.fn(async (id: string) => {
          if (id !== deliveryState.id) throw new Error('Not found')
          return { ...deliveryState }
        }),
        updateIfMatches: jest.fn(async (id: string, where: { status?: EnumDeliveryStatus }, data: Record<string, unknown>) => {
          if (updateIfMatchesOverride) return updateIfMatchesOverride()
          if (id !== deliveryState.id) return false
          if (where.status && deliveryState.status !== where.status) return false
          deliveryState = { ...deliveryState, ...(data as Partial<StoredDelivery>) }
          return true
        }),
        findIdsWaitingForCourierOldestFirst: jest.fn().mockResolvedValue([]),
        findOpenOffersForCourier: jest.fn().mockResolvedValue([]),
        clearOfferIfMatches: jest.fn().mockResolvedValue(false),
      }

      const deliveryEventRepository: any = {
        findLatestJobStepOccurredAt: jest.fn().mockResolvedValue(pickedUpAt),
        findManyByDeliveryId: jest.fn(async () => [...eventRows]),
        create: jest.fn(async (data: any) => {
          const row: StoredEvent = {
            id: `evt-${eventRows.length + 1}`,
            deliveryId: data.deliveryId,
            type: data.type,
            actor: data.actor,
            oldStatus: data.oldStatus ?? null,
            newStatus: data.newStatus ?? null,
            transitionSuccessful: data.transitionSuccessful,
            message: data.message ?? null,
            messageCode: data.messageCode ?? null,
            messageParams: data.messageParams ?? null,
            occurredAt: data.occurredAt ?? new Date(nowMs),
            createdAt: new Date(nowMs + eventRows.length),
          }
          eventRows.push(row)
          return row
        }),
      }

      courierRepository = {
        findById: jest.fn().mockResolvedValue({ id: courierId, userId: 'user-courier-42' }),
        findByIdOrThrow: jest.fn().mockResolvedValue({ id: courierId, userId: 'user-courier-42' }),
        changeStatus: jest.fn().mockResolvedValue(undefined),
        clearLocationIfOfflineAndFree: jest.fn().mockResolvedValue(undefined),
      }

      websocketDispatcher = {
        dispatchDeliveryStatusUpdated: jest.fn().mockResolvedValue(undefined),
        sendJobFinishedByDispatch: jest.fn().mockResolvedValue(undefined),
        sendOfferEnded: jest.fn().mockResolvedValue(undefined),
      }

      offerPushService = {
        jobFinishedByDispatch: jest.fn(),
        offerEnded: jest.fn(),
        newOffer: jest.fn(),
      }

      partnerWebhookService = {
        recordStatusChange: jest.fn().mockResolvedValue(undefined),
      }

      eventService = new DeliveryEventService(
        { get: jest.fn() } as unknown as ConfigService,
        websocketDispatcher as WebsocketDispatcher,
        courierRepository as CourierRepository,
        deliveryRepository as DeliveryRepository,
        deliveryEventRepository as DeliveryEventRepository,
        { scheduleTask: jest.fn() } as unknown as TaskBusScheduler,
        { registerTaskHandler: jest.fn() } as unknown as TaskBusService,
        partnerWebhookService as PartnerWebhookService,
        {} as unknown as DeliveryMatchingService,
        {} as unknown as DeliveryCalculationService,
        { addJob: jest.fn(), removeDelayedJobsWithIdPrefix: jest.fn() } as unknown as BullMQService,
        {
          instanceConfig: {
            getOfferExpiryEnabled: jest.fn().mockResolvedValue(false),
            getOfferTimingEnabled: jest.fn().mockResolvedValue(false),
          },
        } as unknown as ConfigDomainService,
        { getOrDefault: jest.fn().mockResolvedValue([]), save: jest.fn() } as unknown as CacheService,
        offerPushService as OfferPushService,
        { findOn: jest.fn().mockResolvedValue(null) } as any,
        { getRoute: jest.fn() } as any,
        // Spec 0068 (AC-3): DROPPED_OFF checks unsettled stop/reassign payouts for this rider.
        {
          findUnsettledTakenAwayPayouts: jest.fn().mockResolvedValue([]),
          markSettled: jest.fn().mockResolvedValue(true),
        } as any,
        {} as any,
        { closeOpenForDelivery: jest.fn().mockResolvedValue(undefined) } as any
      )

      domainService = new DeliveryDomainService(
        deliveryRepository as DeliveryRepository,
        { emit: jest.fn() } as unknown as EventEmitter2,
        {} as unknown as CacheService,
        eventService,
        courierRepository as CourierRepository,
        { create: jest.fn() } as unknown as CourierCompensationRepository,
        {} as unknown as ConfigDomainService,
        { findById: jest.fn().mockResolvedValue(null) } as any
      )
    })

    afterEach(() => {
      jest.restoreAllMocks()
    })

    test.each([
      EnumDeliveryStatus.PICKED_UP,
      EnumDeliveryStatus.ON_THE_WAY,
      EnumDeliveryStatus.COURIER_ARRIVED_AT_DROPOFF_LOCATION,
    ])('end-to-end from %s lands DROPPED_OFF, sets dropoffReadyAt = deliveredAt, records one DROPPED_OFF_BY_ADMIN event, fires partner webhook and rider notice, and never logs the reason', async (startStatus) => {
      deliveryState.status = startStatus
      const secretReason = 'UNIQUE_ADMIN_REASON_PHONE_DIED_AT_DOOR'

      const result = await domainService.finishForRider(
        deliveryId,
        { reason: secretReason, deliveredAt, setRiderOffline: true },
        admin
      )

      // AC-1: delivery status is DROPPED_OFF
      expect(result.status).toBe(EnumDeliveryStatus.DROPPED_OFF)
      expect(deliveryState.status).toBe(EnumDeliveryStatus.DROPPED_OFF)

      // AC-2: dropoffReadyAt equals deliveredAt, and exactly one successful DROPPED_OFF event was recorded
      expect(deliveryState.dropoffReadyAt).toEqual(deliveredAt)
      const successfulDropOffs = eventRows.filter(
        (e) => e.type === EnumDeliveryEventType.DROPPED_OFF && e.transitionSuccessful
      )
      expect(successfulDropOffs).toHaveLength(1)
      expect(successfulDropOffs[0]).toMatchObject({
        deliveryId,
        type: EnumDeliveryEventType.DROPPED_OFF,
        actor: EnumEventActor.ADMIN,
        oldStatus: startStatus,
        newStatus: EnumDeliveryStatus.DROPPED_OFF,
        transitionSuccessful: true,
        messageCode: 'DROPPED_OFF_BY_ADMIN',
        messageParams: { admin: 'nikos@coop.gr', note: secretReason },
        occurredAt: deliveredAt,
      })

      // AC-8: rider set Offline and location cleared
      expect(courierRepository.changeStatus).toHaveBeenCalledWith(
        courierId,
        EnumCourierStatus.OFFLINE,
        EnumCourierStatusChangeCause.ADMIN,
        admin.id
      )
      expect(courierRepository.clearLocationIfOfflineAndFree).toHaveBeenCalledWith(courierId)

      // AC-10: rider got JOB_FINISHED_BY_DISPATCH live and by push, with setOffline true
      const expectedNotice = {
        deliveryId,
        shortId: deliveryId.slice(0, 8),
        finishedAt: deliveredAt.toISOString(),
        setOffline: true,
      }
      expect(websocketDispatcher.sendJobFinishedByDispatch).toHaveBeenCalledWith('user-courier-42', expectedNotice)
      expect(offerPushService.jobFinishedByDispatch).toHaveBeenCalledWith(courierId, expectedNotice)

      // AC-12: partner webhook sees an ordinary DROPPED_OFF
      expect(partnerWebhookService.recordStatusChange).toHaveBeenCalledWith(
        expect.objectContaining({
          deliveryId,
          oldStatus: startStatus,
          newStatus: EnumDeliveryStatus.DROPPED_OFF,
          eventType: EnumDeliveryEventType.DROPPED_OFF,
        })
      )

      // Privacy invariant: the admin's free-text reason never appears in any log line
      expect(loggedLines.join('\n')).not.toContain(secretReason)

      // Happy path must not hit any unexpected logger.error (catches broken mocks in handleCourierStatusChanged)
      expect(errorLogs).toEqual([])
    })

    test('AC-7 race at conditional write: throws 409 FinishAlreadyMovedException(riderSetOffline: true), leaves winner status intact, and records failed ADMIN_FINISH_TOO_LATE row', async () => {
      // Simulate the rider's own drop off landing between finishForRider's read and processDeliveryEvent's conditional write
      updateIfMatchesOverride = () => {
        deliveryState.status = EnumDeliveryStatus.DROPPED_OFF
        eventRows.push({
          id: 'evt-rider-winner',
          deliveryId,
          type: EnumDeliveryEventType.DROPPED_OFF,
          actor: EnumEventActor.COURIER,
          oldStatus: EnumDeliveryStatus.COURIER_ARRIVED_AT_DROPOFF_LOCATION,
          newStatus: EnumDeliveryStatus.DROPPED_OFF,
          transitionSuccessful: true,
          message: null,
          messageCode: 'MARKED_DELIVERED',
          messageParams: { deliveryId, courierId },
          occurredAt: new Date('2026-12-01T18:19:00.000Z'),
          createdAt: new Date(nowMs - 10),
        })
        return false
      }

      let caught: unknown
      try {
        await domainService.finishForRider(
          deliveryId,
          { reason: 'Phone died', deliveredAt, setRiderOffline: true },
          admin
        )
      } catch (err) {
        caught = err
      }

      expect(caught).toBeInstanceOf(FinishAlreadyMovedException)
      expect((caught as FinishAlreadyMovedException).getResponse()).toMatchObject({
        code: 'FINISH_ALREADY_MOVED',
        riderSetOffline: true,
      })

      // Only the rider's winning successful DROPPED_OFF exists; no second successful DROPPED_OFF
      const successfulDropOffs = eventRows.filter(
        (e) => e.type === EnumDeliveryEventType.DROPPED_OFF && e.transitionSuccessful
      )
      expect(successfulDropOffs).toHaveLength(1)
      expect(successfulDropOffs[0]!.actor).toBe(EnumEventActor.COURIER)

      // Admin's losing attempt is saved as a failed row worded ADMIN_FINISH_TOO_LATE (decision 182.2)
      const failedRows = eventRows.filter((e) => !e.transitionSuccessful)
      expect(failedRows).toHaveLength(1)
      expect(failedRows[0]).toMatchObject({
        type: EnumDeliveryEventType.DROPPED_OFF,
        actor: EnumEventActor.ADMIN,
        transitionSuccessful: false,
        messageCode: 'ADMIN_FINISH_TOO_LATE',
        messageParams: { admin: 'nikos@coop.gr' },
        occurredAt: deliveredAt,
      })
    })

    test('decision 182.8 broken write (status unchanged after DB failure): throws 500 InternalServerErrorException with FINISH_FAILED_MESSAGE and logs deliveryId without reason', async () => {
      // Simulate a transient DB failure during the status update; delivery stays PICKED_UP.
      updateIfMatchesOverride = () => {
        throw new Error('DB connection reset')
      }
      const secretReason = 'SENSITIVE_BROKEN_WRITE_REASON'

      let caught: unknown
      try {
        await domainService.finishForRider(
          deliveryId,
          { reason: secretReason, deliveredAt, setRiderOffline: true },
          admin
        )
      } catch (err) {
        caught = err
      }

      expect(caught).toBeInstanceOf(InternalServerErrorException)
      expect((caught as InternalServerErrorException).getStatus()).toBe(500)
      expect((caught as InternalServerErrorException).message).toBe(FINISH_FAILED_MESSAGE)
      expect(errorLogs.join('\n')).toContain(deliveryId)
      expect(loggedLines.join('\n')).not.toContain(secretReason)
      // handleCourierStatusChanged calls clearLocationIfOfflineAndFree once before the drop off; the post-landing call must not run.
      expect(courierRepository.clearLocationIfOfflineAndFree).toHaveBeenCalledTimes(1)
      expect(websocketDispatcher.sendJobFinishedByDispatch).not.toHaveBeenCalled()
      expect(offerPushService.jobFinishedByDispatch).not.toHaveBeenCalled()
    })
  })
})

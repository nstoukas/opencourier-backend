import 'reflect-metadata'
import { BadRequestException, ConflictException, Logger } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { EventEmitter2 } from '@nestjs/event-emitter'
import {
  EnumCourierCompensationReason,
  EnumCourierStatus,
  EnumCourierStatusChangeCause,
  EnumDeliveryEventSource,
  EnumDeliveryEventType,
  EnumDeliveryStatus,
  EnumEventActor,
  EnumFoodOutcome,
  EnumUserRole,
} from '@prisma/types'
import { DeliveryDomainService } from './delivery.domain.service'
import { DeliveryAdminRestApiController } from 'src/rest-api/delivery/admin/delivery.admin.rest-api.controller'
import { DeliveryAdminDto } from 'src/rest-api/delivery/admin/dtos/delivery.admin.dto'
import { DeliveryEventService, unchangedStatusOutcome } from 'src/services/delivery-event/delivery-event.service'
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
import { buildWorkedShifts, pairJobs, JobEventRow, CompensationRow } from 'src/domains/time-worked/worked-shifts'
import { buildTimeline, EnumTimelineWho, TimelineEvent } from 'src/domains/time-worked/delivery-timeline'
import {
  DeliveryNotFoundException,
  FOOD_ALREADY_RECORDED_MESSAGE,
  FOOD_NO_RIDER_MESSAGE,
  FOOD_NOT_AFTER_PICKUP_MESSAGE,
  FOOD_NOTHING_TO_CORRECT_MESSAGE,
  FOOD_TIME_OUT_OF_RANGE_MESSAGE,
} from 'src/errors'
import { codeForSentence } from 'src/localization/error-sentences'
import { el } from 'src/localization/el'
import { en } from 'src/localization/en'
import { ROLES_KEY } from 'src/decorators/roles.decorator'

// Spec 0081 (row 324): Dispatch records what happened to food cancelled after pickup.
// Covers backend AC-1 to AC-10 and AC-13 (what the server sends and logs), including real
// writeWithEvent atomicity, real settleReturnTrip payout logic, and real buildWorkedShifts.
describe('DeliveryDomainService.recordFoodOutcomeForRider (Spec 0081)', () => {
  const admin = {
    id: 'admin-1',
    email: 'nikos@coop.gr',
    username: 'nikos-dispatch',
  }

  const deliveryId = 'del-food-1234567890'
  const courierId = 'courier-42'

  describe('unit tests (DeliveryDomainService with mocked DeliveryEventService)', () => {
    let service: DeliveryDomainService
    let mockDeliveryRepository: jest.Mocked<DeliveryRepository>
    let mockDeliveryEventService: jest.Mocked<DeliveryEventService>

    // Cancellation at 12:05:45.500Z so we can test the "same minute, before exact cancel time" rule.
    const cancelTime = new Date('2026-11-01T12:05:45.500Z')
    // Server now is 40 days later (proves AC-1: no 24-hour or age limit on recording).
    const nowMs = Date.parse('2026-12-11T15:00:00.000Z')
    const validHappenedAt = new Date('2026-11-01T12:25:00.000Z')

    const cancelledAfterPickup = (overrides: Record<string, unknown> = {}) =>
      ({
        id: deliveryId,
        status: EnumDeliveryStatus.CANCELED,
        courierId,
        partnerId: 'partner-1',
        cancelledAt: cancelTime,
        cancelledFromStatus: EnumDeliveryStatus.PICKED_UP,
        foodOutcome: null,
        foodOutcomeAt: null,
        currencyCode: 'EUR',
        ...overrides,
      }) as any

    beforeEach(() => {
      jest.useFakeTimers().setSystemTime(nowMs)

      mockDeliveryRepository = {
        findById: jest.fn(),
        findByIdOrThrow: jest.fn().mockResolvedValue(cancelledAfterPickup()),
      } as unknown as jest.Mocked<DeliveryRepository>

      mockDeliveryEventService = {
        writeWithEvent: jest.fn().mockResolvedValue(true),
        cancellationOccurredAt: jest.fn().mockResolvedValue(cancelTime),
        hasFoodOutcomeEvent: jest.fn().mockResolvedValue(true),
        settleReturnTrip: jest.fn().mockResolvedValue(undefined),
        notifyFoodOutcomeByDispatch: jest.fn().mockResolvedValue(undefined),
        processDeliveryEvent: jest.fn().mockResolvedValue(undefined),
        refuseIfDispatchStopped: jest.fn().mockResolvedValue(undefined),
        refuseIfCourierInSos: jest.fn().mockResolvedValue(undefined),
        refuseIfCourierDeactivated: jest.fn().mockResolvedValue(undefined),
      } as unknown as jest.Mocked<DeliveryEventService>

      service = new DeliveryDomainService(
        mockDeliveryRepository,
        { emit: jest.fn() } as unknown as EventEmitter2,
        {} as unknown as CacheService,
        mockDeliveryEventService,
        {} as unknown as CourierRepository,
        {} as unknown as CourierCompensationRepository,
        {} as unknown as ConfigDomainService,
        { findById: jest.fn().mockResolvedValue(null) } as any
      )
    })

    afterEach(() => {
      jest.useRealTimers()
      jest.restoreAllMocks()
    })

    describe('AC-1, AC-2, AC-3, AC-4: recording RETURNED and NOT_RETURNED', () => {
      test.each([
        EnumDeliveryStatus.PICKED_UP,
        EnumDeliveryStatus.ON_THE_WAY,
        EnumDeliveryStatus.COURIER_ARRIVED_AT_DROPOFF_LOCATION,
      ])(
        'AC-1/AC-2/AC-3/AC-4: records RETURNED 40 days after cancel from %s via one writeWithEvent, foodOutcomeAt = now, settles return trip once, and notifies rider',
        async (cancelledFromStatus) => {
          const updated = cancelledAfterPickup({
            cancelledFromStatus,
            foodOutcome: EnumFoodOutcome.RETURNED,
            foodOutcomeAt: new Date(nowMs),
          })
          mockDeliveryRepository.findByIdOrThrow
            .mockResolvedValueOnce(cancelledAfterPickup({ cancelledFromStatus }))
            .mockResolvedValueOnce(updated)

          const result = await service.recordFoodOutcomeForRider(
            deliveryId,
            {
              outcome: EnumFoodOutcome.RETURNED,
              note: 'Phone died after returning the order',
              happenedAt: validHappenedAt,
            },
            admin
          )

          expect(result).toBe(updated)

          // AC-2, AC-3, AC-8: one atomic writeWithEvent with exact where, server now for foodOutcomeAt,
          // ADMIN event carrying courierId, FOOD_RETURNED_BY_ADMIN + params, and unchanged status.
          expect(mockDeliveryEventService.writeWithEvent).toHaveBeenCalledTimes(1)
          expect(mockDeliveryEventService.writeWithEvent).toHaveBeenCalledWith(
            deliveryId,
            { courierId, foodOutcome: null },
            { foodOutcome: EnumFoodOutcome.RETURNED, foodOutcomeAt: new Date(nowMs) },
            {
              deliveryId,
              courierId,
              actor: EnumEventActor.ADMIN,
              source: EnumDeliveryEventSource.OPENCOURIER,
              occurredAt: validHappenedAt,
              type: EnumDeliveryEventType.FOOD_RETURNED,
              messageCode: 'FOOD_RETURNED_BY_ADMIN',
              messageParams: { admin: 'nikos@coop.gr', note: 'Phone died after returning the order' },
              message: 'nikos@coop.gr marked the food returned: Phone died after returning the order',
            },
            unchangedStatusOutcome(EnumDeliveryStatus.CANCELED)
          )

          // AC-3: foodOutcomeAt is server now, never the typed happenedAt (40 days earlier).
          const writeData = mockDeliveryEventService.writeWithEvent.mock.calls[0]![2]
          expect(writeData.foodOutcomeAt).toEqual(new Date(nowMs))
          expect(writeData.foodOutcomeAt).not.toEqual(validHappenedAt)

          // AC-4: settleReturnTrip called once for RETURNED.
          expect(mockDeliveryEventService.settleReturnTrip).toHaveBeenCalledTimes(1)
          expect(mockDeliveryEventService.settleReturnTrip).toHaveBeenCalledWith(deliveryId)

          // AC-13: rider notified with deliveryId, courierId, outcome.
          expect(mockDeliveryEventService.notifyFoodOutcomeByDispatch).toHaveBeenCalledTimes(1)
          expect(mockDeliveryEventService.notifyFoodOutcomeByDispatch).toHaveBeenCalledWith(
            deliveryId,
            courierId,
            EnumFoodOutcome.RETURNED
          )

          // AC-1: works for a deactivated rider, during dispatch stop or SOS (no such guards called).
          expect(mockDeliveryEventService.refuseIfCourierDeactivated).not.toHaveBeenCalled()
          expect(mockDeliveryEventService.refuseIfDispatchStopped).not.toHaveBeenCalled()
          expect(mockDeliveryEventService.refuseIfCourierInSos).not.toHaveBeenCalled()
        }
      )

      test('AC-1: works for a FAILED delivery that was cancelled after pickup, keeping status FAILED', async () => {
        const failedAfterCancel = cancelledAfterPickup({
          status: EnumDeliveryStatus.FAILED,
          cancelledFromStatus: EnumDeliveryStatus.ON_THE_WAY,
        })
        const updated = { ...failedAfterCancel, foodOutcome: EnumFoodOutcome.RETURNED, foodOutcomeAt: new Date(nowMs) }
        mockDeliveryRepository.findByIdOrThrow
          .mockResolvedValueOnce(failedAfterCancel)
          .mockResolvedValueOnce(updated)

        const result = await service.recordFoodOutcomeForRider(
          deliveryId,
          { outcome: EnumFoodOutcome.RETURNED, note: 'Brought back before mark failed', happenedAt: validHappenedAt },
          admin
        )

        expect(result.status).toBe(EnumDeliveryStatus.FAILED)
        expect(mockDeliveryEventService.writeWithEvent).toHaveBeenCalledWith(
          deliveryId,
          { courierId, foodOutcome: null },
          { foodOutcome: EnumFoodOutcome.RETURNED, foodOutcomeAt: new Date(nowMs) },
          expect.objectContaining({ type: EnumDeliveryEventType.FOOD_RETURNED }),
          unchangedStatusOutcome(EnumDeliveryStatus.FAILED)
        )
        // Status is never written in the update data.
        expect((mockDeliveryEventService.writeWithEvent.mock.calls[0]![2] as any).status).toBeUndefined()
      })

      test('AC-1: works when customer details have been erased', async () => {
        const erasedCustomerDelivery = cancelledAfterPickup({
          customerErasedAt: new Date('2026-12-01T00:00:00.000Z'),
          dropoffName: '',
          dropoffPhoneNumber: '',
          dropoffNote: null,
        })
        mockDeliveryRepository.findByIdOrThrow
          .mockResolvedValueOnce(erasedCustomerDelivery)
          .mockResolvedValueOnce({ ...erasedCustomerDelivery, foodOutcome: EnumFoodOutcome.NOT_RETURNED })

        const result = await service.recordFoodOutcomeForRider(
          deliveryId,
          { outcome: EnumFoodOutcome.NOT_RETURNED, note: 'Discarded per restaurant' },
          admin
        )

        expect(result.foodOutcome).toBe(EnumFoodOutcome.NOT_RETURNED)
        expect(mockDeliveryEventService.writeWithEvent).toHaveBeenCalledTimes(1)
      })

      test('AC-2/AC-4/AC-6: records NOT_RETURNED with FOOD_NOT_RETURNED_BY_ADMIN, occurredAt = cancellation time, and NEVER calls settleReturnTrip', async () => {
        const updated = cancelledAfterPickup({
          foodOutcome: EnumFoodOutcome.NOT_RETURNED,
          foodOutcomeAt: new Date(nowMs),
        })
        mockDeliveryRepository.findByIdOrThrow
          .mockResolvedValueOnce(cancelledAfterPickup())
          .mockResolvedValueOnce(updated)

        const result = await service.recordFoodOutcomeForRider(
          deliveryId,
          { outcome: EnumFoodOutcome.NOT_RETURNED, note: 'Restaurant told rider to keep it' },
          { ...admin, displayName: 'Nikos' }
        )

        expect(result).toBe(updated)
        expect(mockDeliveryEventService.writeWithEvent).toHaveBeenCalledTimes(1)
        expect(mockDeliveryEventService.writeWithEvent).toHaveBeenCalledWith(
          deliveryId,
          { courierId, foodOutcome: null },
          { foodOutcome: EnumFoodOutcome.NOT_RETURNED, foodOutcomeAt: new Date(nowMs) },
          {
            deliveryId,
            courierId,
            actor: EnumEventActor.ADMIN,
            source: EnumDeliveryEventSource.OPENCOURIER,
            occurredAt: cancelTime,
            type: EnumDeliveryEventType.FOOD_NOT_RETURNED,
            messageCode: 'FOOD_NOT_RETURNED_BY_ADMIN',
            messageParams: { admin: 'Nikos (nikos@coop.gr)', note: 'Restaurant told rider to keep it' },
            message: 'Nikos (nikos@coop.gr) marked the food not returned: Restaurant told rider to keep it',
          },
          unchangedStatusOutcome(EnumDeliveryStatus.CANCELED)
        )

        // AC-4: NOT_RETURNED never pays the return trip.
        expect(mockDeliveryEventService.settleReturnTrip).not.toHaveBeenCalled()
        expect(mockDeliveryEventService.notifyFoodOutcomeByDispatch).toHaveBeenCalledWith(
          deliveryId,
          courierId,
          EnumFoodOutcome.NOT_RETURNED
        )
      })

      test('AC-2: falls back to username then id in adminLabel when email is null', async () => {
        mockDeliveryRepository.findByIdOrThrow
          .mockResolvedValueOnce(cancelledAfterPickup())
          .mockResolvedValueOnce(cancelledAfterPickup({ foodOutcome: EnumFoodOutcome.NOT_RETURNED }))

        await service.recordFoodOutcomeForRider(
          deliveryId,
          { outcome: EnumFoodOutcome.NOT_RETURNED, note: 'Note A' },
          { id: 'admin-2', email: null, username: 'dispatch-volos' }
        )
        expect(mockDeliveryEventService.writeWithEvent.mock.calls[0]![3]).toMatchObject({
          messageParams: { admin: 'dispatch-volos', note: 'Note A' },
        })

        mockDeliveryRepository.findByIdOrThrow
          .mockResolvedValueOnce(cancelledAfterPickup())
          .mockResolvedValueOnce(cancelledAfterPickup({ foodOutcome: EnumFoodOutcome.NOT_RETURNED }))

        await service.recordFoodOutcomeForRider(
          deliveryId,
          { outcome: EnumFoodOutcome.NOT_RETURNED, note: 'Note B' },
          { id: 'admin-3', email: null, username: null }
        )
        expect(mockDeliveryEventService.writeWithEvent.mock.calls[1]![3]).toMatchObject({
          messageParams: { admin: 'admin-3', note: 'Note B' },
        })
      })

      test('AC-2/AC-10: translations and error sentence codes match Spec 0081 words in English and Greek', () => {
        expect(en.server.event.FOOD_RETURNED_BY_ADMIN).toBe('{{admin}} marked the food returned: {{note}}')
        expect(el.server.event.FOOD_RETURNED_BY_ADMIN).toBe('{{admin}} σημείωσε ότι το φαγητό επιστράφηκε: {{note}}')
        expect(en.server.event.FOOD_NOT_RETURNED_BY_ADMIN).toBe('{{admin}} marked the food not returned: {{note}}')
        expect(el.server.event.FOOD_NOT_RETURNED_BY_ADMIN).toBe(
          '{{admin}} σημείωσε ότι το φαγητό δεν επιστράφηκε: {{note}}'
        )

        expect(codeForSentence(FOOD_TIME_OUT_OF_RANGE_MESSAGE)).toBe('FOOD_TIME_OUT_OF_RANGE')
        expect(codeForSentence(FOOD_NOT_AFTER_PICKUP_MESSAGE)).toBe('FOOD_NOT_AFTER_PICKUP')
        expect(codeForSentence(FOOD_NO_RIDER_MESSAGE)).toBe('FOOD_NO_RIDER')
        expect(codeForSentence(FOOD_ALREADY_RECORDED_MESSAGE)).toBe('FOOD_ALREADY_RECORDED')
        expect(codeForSentence(FOOD_NOTHING_TO_CORRECT_MESSAGE)).toBe('FOOD_NOTHING_TO_CORRECT')

        expect(en.server.error.FOOD_TIME_OUT_OF_RANGE).toBe(FOOD_TIME_OUT_OF_RANGE_MESSAGE)
        expect(en.server.error.FOOD_NOT_AFTER_PICKUP).toBe(FOOD_NOT_AFTER_PICKUP_MESSAGE)
        expect(en.server.error.FOOD_NO_RIDER).toBe(FOOD_NO_RIDER_MESSAGE)
        expect(en.server.error.FOOD_ALREADY_RECORDED).toBe(FOOD_ALREADY_RECORDED_MESSAGE)
        expect(en.server.error.FOOD_NOTHING_TO_CORRECT).toBe(FOOD_NOTHING_TO_CORRECT_MESSAGE)

        expect(el.server.error.FOOD_TIME_OUT_OF_RANGE).toBe(
          'Η ώρα πρέπει να είναι από την ακύρωση έως 24 ώρες μετά, και όχι στο μέλλον.'
        )
        expect(el.server.error.FOOD_NOT_AFTER_PICKUP).toBe('Η παραγγελία δεν ακυρώθηκε μετά την παραλαβή.')
        expect(el.server.error.FOOD_NO_RIDER).toBe('Η παραγγελία δεν έχει διανομέα.')
        expect(el.server.error.FOOD_ALREADY_RECORDED).toBe('Έχει ήδη καταγραφεί τι έγινε το φαγητό.')
        expect(el.server.error.FOOD_NOTHING_TO_CORRECT).toBe('Δεν υπάρχει ακόμη καταγραφή για διόρθωση.')
      })
    })

    describe('AC-5: happenedAt range checks, minute clamping, 24h cap, 60s future grace, and cancellation time sourcing', () => {
      test('accepts exactly 24 hours after the exact cancellation time', async () => {
        const exactly24h = new Date(cancelTime.getTime() + 24 * 60 * 60 * 1000)
        mockDeliveryRepository.findByIdOrThrow
          .mockResolvedValueOnce(cancelledAfterPickup())
          .mockResolvedValueOnce(cancelledAfterPickup({ foodOutcome: EnumFoodOutcome.RETURNED }))

        await service.recordFoodOutcomeForRider(
          deliveryId,
          { outcome: EnumFoodOutcome.RETURNED, note: 'Right at 24h boundary', happenedAt: exactly24h },
          admin
        )

        expect(mockDeliveryEventService.writeWithEvent).toHaveBeenCalledTimes(1)
        expect(mockDeliveryEventService.writeWithEvent.mock.calls[0]![3].occurredAt).toEqual(exactly24h)
      })

      test('refuses 24 hours and 1 minute after the cancellation time with 400 FOOD_TIME_OUT_OF_RANGE and writes nothing', async () => {
        const oneMinuteOver24h = new Date(cancelTime.getTime() + 24 * 60 * 60 * 1000 + 60_000)

        const call = service.recordFoodOutcomeForRider(
          deliveryId,
          { outcome: EnumFoodOutcome.RETURNED, note: 'Over 24h', happenedAt: oneMinuteOver24h },
          admin
        )

        await expect(call).rejects.toThrow(BadRequestException)
        await expect(call).rejects.toThrow(FOOD_TIME_OUT_OF_RANGE_MESSAGE)
        expect(mockDeliveryEventService.writeWithEvent).not.toHaveBeenCalled()
        expect(mockDeliveryEventService.settleReturnTrip).not.toHaveBeenCalled()
        expect(mockDeliveryEventService.notifyFoodOutcomeByDispatch).not.toHaveBeenCalled()
      })

      test('refuses 1 millisecond past 24 hours after exact cancellation time', async () => {
        const oneMsOver24h = new Date(cancelTime.getTime() + 24 * 60 * 60 * 1000 + 1)

        await expect(
          service.recordFoodOutcomeForRider(
            deliveryId,
            { outcome: EnumFoodOutcome.RETURNED, note: '1ms over 24h', happenedAt: oneMsOver24h },
            admin
          )
        ).rejects.toThrow(FOOD_TIME_OUT_OF_RANGE_MESSAGE)
        expect(mockDeliveryEventService.writeWithEvent).not.toHaveBeenCalled()
      })

      test('refuses 1 minute before the cancellation minute with 400 FOOD_TIME_OUT_OF_RANGE and writes nothing', async () => {
        // Cancellation is 12:05:45.500Z, so its minute starts at 12:05:00.000Z; 12:04:00.000Z is refused.
        const oneMinuteBefore = new Date('2026-11-01T12:04:00.000Z')

        const call = service.recordFoodOutcomeForRider(
          deliveryId,
          { outcome: EnumFoodOutcome.RETURNED, note: 'Before cancel minute', happenedAt: oneMinuteBefore },
          admin
        )

        await expect(call).rejects.toThrow(BadRequestException)
        await expect(call).rejects.toThrow(FOOD_TIME_OUT_OF_RANGE_MESSAGE)
        expect(mockDeliveryEventService.writeWithEvent).not.toHaveBeenCalled()
      })

      test('accepts a time in the cancellation own minute (before exact cancel time) and stores the exact cancellation time', async () => {
        // Cancellation is 12:05:45.500Z; admin picks 12:05:00.000Z (typed time has minutes only).
        const sameMinuteEarlier = new Date('2026-11-01T12:05:00.000Z')
        mockDeliveryRepository.findByIdOrThrow
          .mockResolvedValueOnce(cancelledAfterPickup())
          .mockResolvedValueOnce(cancelledAfterPickup({ foodOutcome: EnumFoodOutcome.RETURNED }))

        await service.recordFoodOutcomeForRider(
          deliveryId,
          { outcome: EnumFoodOutcome.RETURNED, note: 'Returned right away', happenedAt: sameMinuteEarlier },
          admin
        )

        expect(mockDeliveryEventService.writeWithEvent).toHaveBeenCalledTimes(1)
        // Clamped up to the exact cancellation time so food never returns before cancellation.
        expect(mockDeliveryEventService.writeWithEvent.mock.calls[0]![3].occurredAt).toEqual(cancelTime)
      })

      test('accepts up to 60 seconds ahead of server now, and refuses more than 60 seconds ahead', async () => {
        // Set now to 30 minutes after cancellation so the 24h limit is not the binding cap.
        const nearNowMs = cancelTime.getTime() + 30 * 60 * 1000
        jest.setSystemTime(nearNowMs)

        const exactly60sAhead = new Date(nearNowMs + 60_000)
        mockDeliveryRepository.findByIdOrThrow
          .mockResolvedValueOnce(cancelledAfterPickup())
          .mockResolvedValueOnce(cancelledAfterPickup({ foodOutcome: EnumFoodOutcome.RETURNED }))

        await service.recordFoodOutcomeForRider(
          deliveryId,
          { outcome: EnumFoodOutcome.RETURNED, note: 'Clock slightly fast', happenedAt: exactly60sAhead },
          admin
        )
        expect(mockDeliveryEventService.writeWithEvent).toHaveBeenCalledTimes(1)

        // 60 seconds + 1 ms ahead is refused.
        mockDeliveryEventService.writeWithEvent.mockClear()
        const tooFarAhead = new Date(nearNowMs + 60_001)
        await expect(
          service.recordFoodOutcomeForRider(
            deliveryId,
            { outcome: EnumFoodOutcome.RETURNED, note: 'Clock too fast', happenedAt: tooFarAhead },
            admin
          )
        ).rejects.toThrow(FOOD_TIME_OUT_OF_RANGE_MESSAGE)
        expect(mockDeliveryEventService.writeWithEvent).not.toHaveBeenCalled()
      })

      test('refuses Invalid Date (NaN) with 400 FOOD_TIME_OUT_OF_RANGE and writes nothing', async () => {
        await expect(
          service.recordFoodOutcomeForRider(
            deliveryId,
            { outcome: EnumFoodOutcome.RETURNED, note: 'Bad date', happenedAt: new Date('not-a-date') },
            admin
          )
        ).rejects.toThrow(FOOD_TIME_OUT_OF_RANGE_MESSAGE)
        expect(mockDeliveryEventService.writeWithEvent).not.toHaveBeenCalled()
      })

      test('counts the limit from the successful CANCELED event occurredAt rather than delivery.cancelledAt when they differ', async () => {
        // delivery.cancelledAt is 12:00:00Z, while the CANCELED event's occurredAt is 12:10:00Z.
        const rowCancelledAt = new Date('2026-11-01T12:00:00.000Z')
        const eventCanceledAt = new Date('2026-11-01T12:10:00.000Z')
        mockDeliveryEventService.cancellationOccurredAt.mockResolvedValue(eventCanceledAt)

        // 12:05:00Z is after delivery.cancelledAt, but before eventCanceledAt's minute -> MUST be refused.
        mockDeliveryRepository.findByIdOrThrow.mockResolvedValueOnce(
          cancelledAfterPickup({ cancelledAt: rowCancelledAt })
        )
        await expect(
          service.recordFoodOutcomeForRider(
            deliveryId,
            { outcome: EnumFoodOutcome.RETURNED, note: 'Before event time', happenedAt: new Date('2026-11-01T12:05:00.000Z') },
            admin
          )
        ).rejects.toThrow(FOOD_TIME_OUT_OF_RANGE_MESSAGE)
        expect(mockDeliveryEventService.writeWithEvent).not.toHaveBeenCalled()

        // 24h after eventCanceledAt (12:10 next day) is >24h after rowCancelledAt, yet MUST be accepted.
        const exactly24hAfterEvent = new Date(eventCanceledAt.getTime() + 24 * 60 * 60 * 1000)
        mockDeliveryRepository.findByIdOrThrow
          .mockResolvedValueOnce(cancelledAfterPickup({ cancelledAt: rowCancelledAt }))
          .mockResolvedValueOnce(cancelledAfterPickup({ cancelledAt: rowCancelledAt, foodOutcome: EnumFoodOutcome.RETURNED }))

        await service.recordFoodOutcomeForRider(
          deliveryId,
          { outcome: EnumFoodOutcome.RETURNED, note: 'Within 24h of event', happenedAt: exactly24hAfterEvent },
          admin
        )
        expect(mockDeliveryEventService.writeWithEvent).toHaveBeenCalledTimes(1)
      })

      test('falls back to delivery.cancelledAt when cancellationOccurredAt returns null', async () => {
        const fallbackCancelledAt = new Date('2026-11-01T10:00:00.000Z')
        mockDeliveryEventService.cancellationOccurredAt.mockResolvedValue(null)

        // 24h + 1m after delivery.cancelledAt -> refused.
        mockDeliveryRepository.findByIdOrThrow.mockResolvedValueOnce(
          cancelledAfterPickup({ cancelledAt: fallbackCancelledAt })
        )
        await expect(
          service.recordFoodOutcomeForRider(
            deliveryId,
            {
              outcome: EnumFoodOutcome.RETURNED,
              note: 'Over fallback 24h',
              happenedAt: new Date(fallbackCancelledAt.getTime() + 24 * 60 * 60 * 1000 + 60_000),
            },
            admin
          )
        ).rejects.toThrow(FOOD_TIME_OUT_OF_RANGE_MESSAGE)

        // NOT_RETURNED with no CANCELED event -> occurredAt falls back to delivery.cancelledAt.
        mockDeliveryRepository.findByIdOrThrow
          .mockResolvedValueOnce(cancelledAfterPickup({ cancelledAt: fallbackCancelledAt }))
          .mockResolvedValueOnce(
            cancelledAfterPickup({ cancelledAt: fallbackCancelledAt, foodOutcome: EnumFoodOutcome.NOT_RETURNED })
          )
        await service.recordFoodOutcomeForRider(
          deliveryId,
          { outcome: EnumFoodOutcome.NOT_RETURNED, note: 'Fallback time check' },
          admin
        )
        expect(mockDeliveryEventService.writeWithEvent.mock.calls[0]![3].occurredAt).toEqual(fallbackCancelledAt)
      })
    })

    describe('AC-7: one-way correction (NOT_RETURNED -> RETURNED)', () => {
      test('correction WITH an earlier successful food event stamps occurredAt with server now, checks where foodOutcome=NOT_RETURNED, and pays trip once', async () => {
        mockDeliveryEventService.hasFoodOutcomeEvent.mockResolvedValueOnce(true)
        const existingNotReturned = cancelledAfterPickup({ foodOutcome: EnumFoodOutcome.NOT_RETURNED })
        mockDeliveryRepository.findByIdOrThrow
          .mockResolvedValueOnce(existingNotReturned)
          .mockResolvedValueOnce({ ...existingNotReturned, foodOutcome: EnumFoodOutcome.RETURNED })

        await service.recordFoodOutcomeForRider(
          deliveryId,
          { outcome: EnumFoodOutcome.RETURNED, note: 'Restaurant confirmed return', replaces: 'NOT_RETURNED' },
          admin
        )

        expect(mockDeliveryEventService.hasFoodOutcomeEvent).toHaveBeenCalledWith(deliveryId)
        expect(mockDeliveryEventService.writeWithEvent).toHaveBeenCalledWith(
          deliveryId,
          { courierId, foodOutcome: EnumFoodOutcome.NOT_RETURNED },
          { foodOutcome: EnumFoodOutcome.RETURNED, foodOutcomeAt: new Date(nowMs) },
          expect.objectContaining({
            type: EnumDeliveryEventType.FOOD_RETURNED,
            actor: EnumEventActor.ADMIN,
            courierId,
            occurredAt: new Date(nowMs),
            messageCode: 'FOOD_RETURNED_BY_ADMIN',
          }),
          unchangedStatusOutcome(EnumDeliveryStatus.CANCELED)
        )
        expect(mockDeliveryEventService.settleReturnTrip).toHaveBeenCalledTimes(1)
        expect(mockDeliveryEventService.notifyFoodOutcomeByDispatch).toHaveBeenCalledWith(
          deliveryId,
          courierId,
          EnumFoodOutcome.RETURNED
        )
      })

      test('correction WITHOUT an earlier successful food event stamps occurredAt with the cancellation time (not now)', async () => {
        mockDeliveryEventService.hasFoodOutcomeEvent.mockResolvedValueOnce(false)
        const existingNotReturned = cancelledAfterPickup({ foodOutcome: EnumFoodOutcome.NOT_RETURNED })
        mockDeliveryRepository.findByIdOrThrow
          .mockResolvedValueOnce(existingNotReturned)
          .mockResolvedValueOnce({ ...existingNotReturned, foodOutcome: EnumFoodOutcome.RETURNED })

        await service.recordFoodOutcomeForRider(
          deliveryId,
          { outcome: EnumFoodOutcome.RETURNED, note: 'Rider route had lost its event', replaces: 'NOT_RETURNED' },
          admin
        )

        expect(mockDeliveryEventService.writeWithEvent).toHaveBeenCalledTimes(1)
        expect(mockDeliveryEventService.writeWithEvent.mock.calls[0]![3].occurredAt).toEqual(cancelTime)
        // foodOutcomeAt is still server now so the payout retry sweep covers it.
        expect(mockDeliveryEventService.writeWithEvent.mock.calls[0]![2].foodOutcomeAt).toEqual(new Date(nowMs))
        expect(mockDeliveryEventService.settleReturnTrip).toHaveBeenCalledTimes(1)
      })

      test('nothing turns RETURNED into NOT_RETURNED or another RETURNED (answers 409 FOOD_ALREADY_RECORDED, writes nothing)', async () => {
        mockDeliveryRepository.findByIdOrThrow.mockResolvedValueOnce(
          cancelledAfterPickup({ foodOutcome: EnumFoodOutcome.RETURNED })
        )
        await expect(
          service.recordFoodOutcomeForRider(
            deliveryId,
            { outcome: EnumFoodOutcome.NOT_RETURNED, note: 'Trying to undo return' },
            admin
          )
        ).rejects.toThrow(FOOD_ALREADY_RECORDED_MESSAGE)

        mockDeliveryRepository.findByIdOrThrow.mockResolvedValueOnce(
          cancelledAfterPickup({ foodOutcome: EnumFoodOutcome.RETURNED })
        )
        await expect(
          service.recordFoodOutcomeForRider(
            deliveryId,
            { outcome: EnumFoodOutcome.RETURNED, note: 'Trying replaces on RETURNED', replaces: 'NOT_RETURNED' },
            admin
          )
        ).rejects.toThrow(FOOD_ALREADY_RECORDED_MESSAGE)

        expect(mockDeliveryEventService.writeWithEvent).not.toHaveBeenCalled()
        expect(mockDeliveryEventService.settleReturnTrip).not.toHaveBeenCalled()
      })
    })

    describe('AC-8: conditional write & race handling', () => {
      test('replaces sent while nothing is recorded answers 409 FOOD_NOTHING_TO_CORRECT and writes nothing', async () => {
        mockDeliveryRepository.findByIdOrThrow.mockResolvedValueOnce(cancelledAfterPickup({ foodOutcome: null }))

        const call = service.recordFoodOutcomeForRider(
          deliveryId,
          { outcome: EnumFoodOutcome.RETURNED, note: 'Correction on blank', replaces: 'NOT_RETURNED' },
          admin
        )

        await expect(call).rejects.toThrow(ConflictException)
        await expect(call).rejects.toThrow(FOOD_NOTHING_TO_CORRECT_MESSAGE)
        expect(mockDeliveryEventService.writeWithEvent).not.toHaveBeenCalled()
        expect(mockDeliveryEventService.settleReturnTrip).not.toHaveBeenCalled()
        expect(mockDeliveryEventService.notifyFoodOutcomeByDispatch).not.toHaveBeenCalled()
      })

      test('first record when foodOutcome is already NOT_RETURNED answers 409 FOOD_ALREADY_RECORDED and writes nothing', async () => {
        mockDeliveryRepository.findByIdOrThrow.mockResolvedValueOnce(
          cancelledAfterPickup({ foodOutcome: EnumFoodOutcome.NOT_RETURNED })
        )

        const call = service.recordFoodOutcomeForRider(
          deliveryId,
          { outcome: EnumFoodOutcome.RETURNED, note: 'No replaces flag', happenedAt: validHappenedAt },
          admin
        )

        await expect(call).rejects.toThrow(ConflictException)
        await expect(call).rejects.toThrow(FOOD_ALREADY_RECORDED_MESSAGE)
        expect(mockDeliveryEventService.writeWithEvent).not.toHaveBeenCalled()
      })

      test('lost race (writeWithEvent returns false): does a fresh read and throws 409 from it, with NO pay and NO notice', async () => {
        mockDeliveryEventService.writeWithEvent.mockResolvedValueOnce(false)
        // First read saw foodOutcome: null; fresh read after lost write sees rider answered RETURNED.
        mockDeliveryRepository.findByIdOrThrow
          .mockResolvedValueOnce(cancelledAfterPickup({ foodOutcome: null }))
          .mockResolvedValueOnce(cancelledAfterPickup({ foodOutcome: EnumFoodOutcome.RETURNED }))

        const call = service.recordFoodOutcomeForRider(
          deliveryId,
          { outcome: EnumFoodOutcome.RETURNED, note: 'Lost to rider', happenedAt: validHappenedAt },
          admin
        )

        await expect(call).rejects.toThrow(ConflictException)
        await expect(call).rejects.toThrow(FOOD_ALREADY_RECORDED_MESSAGE)
        expect(mockDeliveryRepository.findByIdOrThrow).toHaveBeenCalledTimes(2)
        expect(mockDeliveryEventService.settleReturnTrip).not.toHaveBeenCalled()
        expect(mockDeliveryEventService.notifyFoodOutcomeByDispatch).not.toHaveBeenCalled()
      })

      test('lost race on correction where fresh read shows nothing recorded answers 409 FOOD_NOTHING_TO_CORRECT', async () => {
        mockDeliveryEventService.writeWithEvent.mockResolvedValueOnce(false)
        mockDeliveryRepository.findByIdOrThrow
          .mockResolvedValueOnce(cancelledAfterPickup({ foodOutcome: EnumFoodOutcome.NOT_RETURNED }))
          .mockResolvedValueOnce(cancelledAfterPickup({ foodOutcome: null }))

        const call = service.recordFoodOutcomeForRider(
          deliveryId,
          { outcome: EnumFoodOutcome.RETURNED, note: 'Fresh read is null', replaces: 'NOT_RETURNED' },
          admin
        )

        await expect(call).rejects.toThrow(ConflictException)
        await expect(call).rejects.toThrow(FOOD_NOTHING_TO_CORRECT_MESSAGE)
        expect(mockDeliveryEventService.settleReturnTrip).not.toHaveBeenCalled()
        expect(mockDeliveryEventService.notifyFoodOutcomeByDispatch).not.toHaveBeenCalled()
      })

      test('lost race when fresh read still looks unchanged (e.g. courierId changed transiently) falls back to 409 FOOD_ALREADY_RECORDED', async () => {
        mockDeliveryEventService.writeWithEvent.mockResolvedValueOnce(false)
        mockDeliveryRepository.findByIdOrThrow
          .mockResolvedValueOnce(cancelledAfterPickup({ foodOutcome: null }))
          .mockResolvedValueOnce(cancelledAfterPickup({ foodOutcome: null }))

        const call = service.recordFoodOutcomeForRider(
          deliveryId,
          { outcome: EnumFoodOutcome.RETURNED, note: 'Fallback 409', happenedAt: validHappenedAt },
          admin
        )

        await expect(call).rejects.toThrow(ConflictException)
        await expect(call).rejects.toThrow(FOOD_ALREADY_RECORDED_MESSAGE)
        expect(mockDeliveryEventService.settleReturnTrip).not.toHaveBeenCalled()
        expect(mockDeliveryEventService.notifyFoodOutcomeByDispatch).not.toHaveBeenCalled()
      })
    })

    describe('AC-10: 404, both 409s, the four plain 400s, and submit-event refusal', () => {
      test('404 unknown delivery writes nothing', async () => {
        mockDeliveryRepository.findByIdOrThrow.mockRejectedValueOnce(new DeliveryNotFoundException(deliveryId))

        await expect(
          service.recordFoodOutcomeForRider(
            deliveryId,
            { outcome: EnumFoodOutcome.NOT_RETURNED, note: 'Unknown id' },
            admin
          )
        ).rejects.toBeInstanceOf(DeliveryNotFoundException)

        expect(mockDeliveryEventService.writeWithEvent).not.toHaveBeenCalled()
        expect(mockDeliveryEventService.settleReturnTrip).not.toHaveBeenCalled()
        expect(mockDeliveryEventService.notifyFoodOutcomeByDispatch).not.toHaveBeenCalled()
      })

      test.each([
        ['no cancelledAt (e.g. failed after pickup without cancel)', { status: EnumDeliveryStatus.FAILED, cancelledAt: null, cancelledFromStatus: EnumDeliveryStatus.PICKED_UP }],
        ['no cancelledFromStatus', { cancelledFromStatus: null }],
        ['cancelled from CREATED', { cancelledFromStatus: EnumDeliveryStatus.CREATED }],
        ['cancelled from ASSIGNING_COURIER', { cancelledFromStatus: EnumDeliveryStatus.ASSIGNING_COURIER }],
        ['cancelled from ACCEPTED', { cancelledFromStatus: EnumDeliveryStatus.ACCEPTED }],
        ['cancelled from DISPATCHED', { cancelledFromStatus: EnumDeliveryStatus.DISPATCHED }],
        ['cancelled from COURIER_ARRIVED_AT_PICKUP_LOCATION', { cancelledFromStatus: EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION }],
        ['cancelled from DROPPED_OFF', { cancelledFromStatus: EnumDeliveryStatus.DROPPED_OFF }],
      ])('409 FOOD_NOT_AFTER_PICKUP when %s — writes nothing', async (_label, overrides) => {
        mockDeliveryRepository.findByIdOrThrow.mockResolvedValueOnce(cancelledAfterPickup(overrides))

        const call = service.recordFoodOutcomeForRider(
          deliveryId,
          { outcome: EnumFoodOutcome.RETURNED, note: 'Not after pickup', happenedAt: validHappenedAt },
          admin
        )

        await expect(call).rejects.toThrow(ConflictException)
        await expect(call).rejects.toThrow(FOOD_NOT_AFTER_PICKUP_MESSAGE)
        expect(mockDeliveryEventService.writeWithEvent).not.toHaveBeenCalled()
        expect(mockDeliveryEventService.settleReturnTrip).not.toHaveBeenCalled()
        expect(mockDeliveryEventService.notifyFoodOutcomeByDispatch).not.toHaveBeenCalled()
      })

      test('409 FOOD_NO_RIDER when delivery has no courierId — writes nothing', async () => {
        mockDeliveryRepository.findByIdOrThrow.mockResolvedValueOnce(cancelledAfterPickup({ courierId: null }))

        const call = service.recordFoodOutcomeForRider(
          deliveryId,
          { outcome: EnumFoodOutcome.NOT_RETURNED, note: 'No rider' },
          admin
        )

        await expect(call).rejects.toThrow(ConflictException)
        await expect(call).rejects.toThrow(FOOD_NO_RIDER_MESSAGE)
        expect(mockDeliveryEventService.writeWithEvent).not.toHaveBeenCalled()
        expect(mockDeliveryEventService.settleReturnTrip).not.toHaveBeenCalled()
        expect(mockDeliveryEventService.notifyFoodOutcomeByDispatch).not.toHaveBeenCalled()
      })

      test.each([
        [
          'no happenedAt on a first RETURNED',
          { outcome: EnumFoodOutcome.RETURNED, note: 'Missing time' },
        ],
        [
          'happenedAt sent with NOT_RETURNED',
          { outcome: EnumFoodOutcome.NOT_RETURNED, note: 'Unexpected time', happenedAt: validHappenedAt },
        ],
        [
          'happenedAt sent with a correction (replaces)',
          {
            outcome: EnumFoodOutcome.RETURNED,
            note: 'Time on correction',
            happenedAt: validHappenedAt,
            replaces: 'NOT_RETURNED' as const,
          },
        ],
        [
          'replaces sent with outcome NOT_RETURNED',
          { outcome: EnumFoodOutcome.NOT_RETURNED, note: 'Wrong direction', replaces: 'NOT_RETURNED' as const },
        ],
      ])('plain 400 (no error code) for %s — writes nothing', async (_label, input) => {
        let caught: unknown
        try {
          await service.recordFoodOutcomeForRider(deliveryId, input, admin)
        } catch (err) {
          caught = err
        }

        expect(caught).toBeInstanceOf(BadRequestException)
        // Must be a plain English sentence with NO error code in ERROR_SENTENCE_CODES.
        expect(codeForSentence((caught as BadRequestException).message)).toBeNull()
        expect(mockDeliveryRepository.findByIdOrThrow).not.toHaveBeenCalled()
        expect(mockDeliveryEventService.writeWithEvent).not.toHaveBeenCalled()
        expect(mockDeliveryEventService.settleReturnTrip).not.toHaveBeenCalled()
        expect(mockDeliveryEventService.notifyFoodOutcomeByDispatch).not.toHaveBeenCalled()
      })

      test.each([EnumDeliveryEventType.FOOD_RETURNED, EnumDeliveryEventType.FOOD_NOT_RETURNED])(
        'submitDeliveryEvent refuses %s with plain 400 naming the food-outcome route and writes nothing',
        async (eventType) => {
          let caught: unknown
          try {
            await service.submitDeliveryEvent({ deliveryId, eventType })
          } catch (err) {
            caught = err
          }

          expect(caught).toBeInstanceOf(BadRequestException)
          expect((caught as BadRequestException).message).toBe(
            'Use POST /api/admin/v1/deliveries/:id/food-outcome to record what happened to the food'
          )
          expect(codeForSentence((caught as BadRequestException).message)).toBeNull()
          expect(mockDeliveryEventService.processDeliveryEvent).not.toHaveBeenCalled()
          expect(mockDeliveryRepository.findByIdOrThrow).not.toHaveBeenCalled()
        }
      )
    })

    describe('Admin controller wiring (POST admin/v1/deliveries/:id/food-outcome)', () => {
      test('is for admins and dispatchers (spec 0108, AC-1), converts happenedAt string to Date (or undefined), and returns DeliveryAdminDto', async () => {
        const roles = Reflect.getMetadata(ROLES_KEY, DeliveryAdminRestApiController.prototype.recordFoodOutcome)
        expect(roles).toEqual([EnumUserRole.ADMIN, EnumUserRole.DISPATCHER])

        const domainMock = {
          recordFoodOutcomeForRider: jest.fn().mockResolvedValue(
            cancelledAfterPickup({
              foodOutcome: EnumFoodOutcome.RETURNED,
              foodOutcomeAt: new Date(nowMs),
            })
          ),
        }
        const controller = new DeliveryAdminRestApiController(
          domainMock as any,
          {} as any,
          {} as any,
          {} as any,
          {} as any
        )

        const dto = await controller.recordFoodOutcome(
          deliveryId,
          {
            outcome: EnumFoodOutcome.RETURNED,
            note: 'Returned to store',
            happenedAt: '2026-11-01T12:25:00Z',
          },
          admin as any
        )

        expect(dto).toBeInstanceOf(DeliveryAdminDto)
        expect(domainMock.recordFoodOutcomeForRider).toHaveBeenCalledWith(
          deliveryId,
          {
            outcome: EnumFoodOutcome.RETURNED,
            note: 'Returned to store',
            happenedAt: new Date('2026-11-01T12:25:00Z'),
            replaces: undefined,
          },
          admin
        )

        // When happenedAt is omitted, undefined (not Invalid Date) is passed.
        await controller.recordFoodOutcome(
          deliveryId,
          {
            outcome: EnumFoodOutcome.NOT_RETURNED,
            note: 'Discarded',
          },
          admin as any
        )
        expect(domainMock.recordFoodOutcomeForRider).toHaveBeenLastCalledWith(
          deliveryId,
          {
            outcome: EnumFoodOutcome.NOT_RETURNED,
            note: 'Discarded',
            happenedAt: undefined,
            replaces: undefined,
          },
          admin
        )
      })
    })
  })

  // Integration wiring: real DeliveryDomainService + real DeliveryEventService (writeWithEvent,
  // settleReturnTrip, notifyFoodOutcomeByDispatch) + real buildWorkedShifts, backed by a simple
  // rollbackable in-memory store.
  describe('wired DeliveryDomainService + real DeliveryEventService + real buildWorkedShifts (AC-2, AC-4, AC-5, AC-6, AC-7, AC-13)', () => {
    interface StoredDelivery {
      id: string
      status: EnumDeliveryStatus
      courierId: string | null
      partnerId: string
      cancelledAt: Date | null
      cancelledFromStatus: EnumDeliveryStatus | null
      foodOutcome: EnumFoodOutcome | null
      foodOutcomeAt: Date | null
      currencyCode: string
      totalCompensation: number
      tips: number
      pickupName: string
    }

    interface StoredEvent {
      id: string
      deliveryId: string
      type: EnumDeliveryEventType
      actor: EnumEventActor
      courierId: string | null
      oldStatus: EnumDeliveryStatus | null
      newStatus: EnumDeliveryStatus | null
      transitionSuccessful: boolean
      message: string | null
      messageCode: string | null
      messageParams: Record<string, unknown> | null
      occurredAt: Date
      createdAt: Date
    }

    interface StoredComp {
      id: string
      deliveryId: string
      courierId: string
      amount: number
      currencyCode: string
      reason: EnumCourierCompensationReason
      policy: string
      returnOf: string | null
      waitMinutes: number | null
      createdAt: Date
      settledAt: Date | null
    }

    const acceptedAt = new Date('2026-12-01T10:00:00.000Z')
    const pickedUpAt = new Date('2026-12-01T10:15:00.000Z')
    const cancelledAt = new Date('2026-12-01T10:20:00.000Z')
    const returnedAt = new Date('2026-12-01T10:40:00.000Z') // 20 minutes after cancellation
    const threeDaysLaterMs = Date.parse('2026-12-04T14:00:00.000Z')

    let deliveryState: StoredDelivery
    let quoteDistanceFee: number
    let returnTripPayPercent: number
    let eventRows: StoredEvent[]
    let compRows: StoredComp[]
    let failEventCreate: Error | null
    let failCompCreate: Error | null
    let websocketDispatcher: any
    let offerPushService: any
    let loggedLines: string[]
    let domainService: DeliveryDomainService
    let eventService: DeliveryEventService

    beforeEach(() => {
      jest.useFakeTimers().setSystemTime(threeDaysLaterMs)
      loggedLines = []
      for (const method of ['log', 'warn', 'error', 'debug', 'verbose'] as const) {
        jest.spyOn(Logger.prototype, method).mockImplementation((...args: unknown[]) => {
          loggedLines.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '))
        })
      }

      deliveryState = {
        id: deliveryId,
        status: EnumDeliveryStatus.CANCELED,
        courierId,
        partnerId: 'partner-volos-1',
        cancelledAt,
        cancelledFromStatus: EnumDeliveryStatus.PICKED_UP,
        foodOutcome: null,
        foodOutcomeAt: null,
        currencyCode: 'EUR',
        totalCompensation: 400,
        tips: 0,
        pickupName: 'Volos Grill',
      }
      quoteDistanceFee = 320 // 3.20 EUR
      returnTripPayPercent = 50 // 50% -> 160 cents
      failEventCreate = null
      failCompCreate = null

      eventRows = [
        {
          id: 'evt-1',
          deliveryId,
          type: EnumDeliveryEventType.ACCEPTED,
          actor: EnumEventActor.COURIER,
          courierId,
          oldStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
          newStatus: EnumDeliveryStatus.ACCEPTED,
          transitionSuccessful: true,
          message: null,
          messageCode: null,
          messageParams: null,
          occurredAt: acceptedAt,
          createdAt: acceptedAt,
        },
        {
          id: 'evt-2',
          deliveryId,
          type: EnumDeliveryEventType.PICKED_UP,
          actor: EnumEventActor.COURIER,
          courierId,
          oldStatus: EnumDeliveryStatus.ACCEPTED,
          newStatus: EnumDeliveryStatus.PICKED_UP,
          transitionSuccessful: true,
          message: null,
          messageCode: null,
          messageParams: null,
          occurredAt: pickedUpAt,
          createdAt: pickedUpAt,
        },
        {
          id: 'evt-3',
          deliveryId,
          type: EnumDeliveryEventType.CANCELED,
          actor: EnumEventActor.PARTNER,
          courierId,
          oldStatus: EnumDeliveryStatus.PICKED_UP,
          newStatus: EnumDeliveryStatus.CANCELED,
          transitionSuccessful: true,
          message: null,
          messageCode: null,
          messageParams: null,
          occurredAt: cancelledAt,
          createdAt: cancelledAt,
        },
      ]
      compRows = []

      // Simulates a real database transaction: snapshots state before `work` and rolls back on throw.
      const deliveryRepository: any = {
        findById: jest.fn(async (id: string) => (id === deliveryState.id ? { ...deliveryState } : null)),
        findByIdOrThrow: jest.fn(async (id: string) => {
          if (id !== deliveryState.id) throw new DeliveryNotFoundException(id)
          return { ...deliveryState }
        }),
        findByIdOrThrowWithQuote: jest.fn(async (id: string) => {
          if (id !== deliveryState.id) throw new DeliveryNotFoundException(id)
          return { delivery: { ...deliveryState }, quote: { distanceFee: quoteDistanceFee } }
        }),
        inTransaction: jest.fn(async (work: (tx: any) => Promise<unknown>) => {
          const deliverySnapshot = { ...deliveryState }
          const eventsSnapshot = [...eventRows]
          const compsSnapshot = [...compRows]
          try {
            return await work({})
          } catch (err) {
            deliveryState = deliverySnapshot
            eventRows = eventsSnapshot
            compRows = compsSnapshot
            throw err
          }
        }),
        updateIfMatches: jest.fn(async (id: string, where: Record<string, unknown>, data: Record<string, unknown>) => {
          if (id !== deliveryState.id) return false
          for (const [k, v] of Object.entries(where)) {
            if ((deliveryState as any)[k] !== v) return false
          }
          deliveryState = { ...deliveryState, ...(data as Partial<StoredDelivery>) }
          return true
        }),
      }

      const deliveryEventRepository: any = {
        create: jest.fn(async (data: any) => {
          if (failEventCreate) throw failEventCreate
          const now = new Date()
          const row: StoredEvent = {
            id: data.id ?? `evt-${eventRows.length + 1}`,
            deliveryId: data.deliveryId,
            type: data.type,
            actor: data.actor,
            courierId: data.courierId ?? null,
            oldStatus: data.oldStatus ?? null,
            newStatus: data.newStatus ?? null,
            transitionSuccessful: data.transitionSuccessful,
            message: data.message ?? null,
            messageCode: data.messageCode ?? null,
            messageParams: data.messageParams ?? null,
            occurredAt: data.occurredAt ?? now,
            createdAt: new Date(now.getTime() + eventRows.length),
          }
          eventRows.push(row)
          return row
        }),
        existsById: jest.fn(async (id: string) => eventRows.some((r) => r.id === id)),
        findLatestSuccessfulOccurredAt: jest.fn(async (id: string, types: EnumDeliveryEventType[]) => {
          const matching = eventRows
            .filter((r) => r.deliveryId === id && r.transitionSuccessful && types.includes(r.type))
            .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || b.id.localeCompare(a.id))
          return matching[0]?.occurredAt ?? null
        }),
        findLatestOfTypes: jest.fn(async (id: string, types: EnumDeliveryEventType[]) => {
          const matching = eventRows
            .filter((r) => r.deliveryId === id && types.includes(r.type))
            .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
          return matching[0] ?? null
        }),
      }

      const courierCompensationRepository: any = {
        findReturnTripAward: jest.fn(async (id: string) => compRows.find((c) => c.returnOf === id) ?? null),
        create: jest.fn(async (input: any) => {
          if (failCompCreate) throw failCompCreate
          if (input.returnOf && compRows.some((c) => c.returnOf === input.returnOf)) {
            const err: any = new Error('Unique constraint failed on returnOf')
            err.code = 'P2002'
            throw err
          }
          const row: StoredComp = {
            id: `comp-${compRows.length + 1}`,
            deliveryId: input.deliveryId,
            courierId: input.courierId,
            amount: input.amount,
            currencyCode: input.currencyCode,
            reason: input.reason,
            policy: input.policy,
            returnOf: input.returnOf ?? null,
            waitMinutes: null,
            createdAt: new Date(),
            settledAt: null,
          }
          compRows.push(row)
          return row
        }),
      }

      websocketDispatcher = {
        sendFoodOutcomeByDispatch: jest.fn().mockResolvedValue(undefined),
      }
      offerPushService = {
        foodOutcomeByDispatch: jest.fn(),
      }
      const courierRepository: any = {
        findById: jest.fn().mockResolvedValue({ id: courierId, userId: 'user-courier-42' }),
        clearLocationIfOfflineAndFree: jest.fn().mockResolvedValue(undefined),
      }

      eventService = new DeliveryEventService(
        { get: jest.fn() } as unknown as ConfigService,
        websocketDispatcher as WebsocketDispatcher,
        courierRepository as CourierRepository,
        deliveryRepository as DeliveryRepository,
        deliveryEventRepository as DeliveryEventRepository,
        { scheduleTask: jest.fn() } as unknown as TaskBusScheduler,
        { registerTaskHandler: jest.fn() } as unknown as TaskBusService,
        { recordStatusChange: jest.fn().mockResolvedValue(undefined) } as unknown as PartnerWebhookService,
        {} as unknown as DeliveryMatchingService,
        {} as unknown as DeliveryCalculationService,
        { addJob: jest.fn(), removeDelayedJobsWithIdPrefix: jest.fn() } as unknown as BullMQService,
        {
          instanceConfig: {
            getOfferExpiryEnabled: jest.fn().mockResolvedValue(false),
            getOfferTimingEnabled: jest.fn().mockResolvedValue(false),
            getReturnTripPayPercent: jest.fn(async () => returnTripPayPercent),
          },
        } as unknown as ConfigDomainService,
        { getOrDefault: jest.fn().mockResolvedValue([]), save: jest.fn() } as unknown as CacheService,
        offerPushService as OfferPushService,
        { findOn: jest.fn().mockResolvedValue(null) } as any,
        { getRoute: jest.fn() } as any,
        courierCompensationRepository as CourierCompensationRepository,
        {} as any,
        { closeOpenForDelivery: jest.fn().mockResolvedValue(undefined) } as any
      )

      domainService = new DeliveryDomainService(
        deliveryRepository as DeliveryRepository,
        { emit: jest.fn() } as unknown as EventEmitter2,
        {} as unknown as CacheService,
        eventService,
        courierRepository as CourierRepository,
        courierCompensationRepository as CourierCompensationRepository,
        {} as unknown as ConfigDomainService,
        { findById: jest.fn().mockResolvedValue(null) } as any
      )
    })

    afterEach(() => {
      jest.useRealTimers()
      jest.restoreAllMocks()
    })

    // Helper: runs the real buildWorkedShifts on the current eventRows and compRows.
    const runWorkedShifts = () => {
      const events: JobEventRow[] = eventRows
        .filter((e) => e.transitionSuccessful)
        .map((e) => ({
          id: e.id,
          deliveryId: e.deliveryId,
          type: e.type,
          oldStatus: e.oldStatus,
          courierId: e.courierId,
          occurredAt: e.occurredAt,
          createdAt: e.createdAt,
        }))
      const compensations: CompensationRow[] = compRows.map((c) => ({
        id: c.id,
        deliveryId: c.deliveryId,
        amount: c.amount,
        currencyCode: c.currencyCode,
        reason: c.reason,
        waitMinutes: c.waitMinutes,
        createdAt: c.createdAt,
        settledAt: c.settledAt,
      }))
      return buildWorkedShifts({
        courierId,
        now: new Date(threeDaysLaterMs),
        windowStart: new Date('2026-12-01T00:00:00.000Z'),
        windowEnd: new Date(threeDaysLaterMs),
        rangeStart: new Date('2026-12-01T00:00:00.000Z'),
        rangeEnd: new Date('2026-12-05T00:00:00.000Z'),
        statusAtWindowStart: EnumCourierStatus.OFFLINE,
        statusChanges: [
          {
            id: 'sc-1',
            createdAt: new Date('2026-12-01T09:50:00.000Z'),
            fromStatus: EnumCourierStatus.OFFLINE,
            toStatus: EnumCourierStatus.ONLINE,
            cause: EnumCourierStatusChangeCause.RIDER,
            adminUserId: null,
          },
          {
            id: 'sc-2',
            createdAt: new Date('2026-12-01T11:00:00.000Z'),
            fromStatus: EnumCourierStatus.ONLINE,
            toStatus: EnumCourierStatus.OFFLINE,
            cause: EnumCourierStatusChangeCause.RIDER,
            adminUserId: null,
          },
        ],
        events,
        deliveries: [
          {
            id: deliveryState.id,
            status: deliveryState.status,
            courierId: deliveryState.courierId,
            totalCompensation: deliveryState.totalCompensation,
            tips: deliveryState.tips,
            pickupName: deliveryState.pickupName,
          },
        ],
        compensations,
        deliveriesWithAnyJob: new Set([deliveryState.id]),
        recordedFrom: null,
        shiftBreakMinutes: 30,
        currencyCode: 'EUR',
        timezone: 'Europe/Athens',
      })
    }

    // Helper: runs the real pairJobs + buildTimeline on the current successful eventRows in
    // createdAt ASC, id ASC order — the same order TimeWorkedRepository.findTimelineEvents reads.
    const runTimeline = () => {
      const ordered = eventRows
        .filter((e) => e.transitionSuccessful)
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id))
      const jobEvents: JobEventRow[] = ordered.map((e) => ({
        id: e.id,
        deliveryId: e.deliveryId,
        type: e.type,
        oldStatus: e.oldStatus,
        courierId: e.courierId,
        occurredAt: e.occurredAt,
        createdAt: e.createdAt,
      }))
      const holds = pairJobs(
        courierId,
        jobEvents,
        [
          {
            id: deliveryState.id,
            status: deliveryState.status,
            courierId: deliveryState.courierId,
            totalCompensation: deliveryState.totalCompensation,
            tips: deliveryState.tips,
            pickupName: deliveryState.pickupName,
          },
        ],
        null
      ).map((j) => ({ acceptCreatedAt: j.acceptCreatedAt, endCreatedAt: j.endCreatedAt }))
      const timelineEvents: TimelineEvent[] = ordered.map((e) => ({
        type: e.type,
        actor: e.actor,
        courierId: e.courierId,
        occurredAt: e.occurredAt,
        createdAt: e.createdAt,
      }))
      return buildTimeline(courierId, timelineEvents, holds)
    }

    test('AC-2: if saving the event fails inside writeWithEvent, the transaction rolls back so foodOutcome stays unsaved and no pay/notice runs', async () => {
      // Use real timers so writeWithEvent's commit-lookup retry timers settle immediately.
      jest.useRealTimers()
      failEventCreate = new Error('DB event insert constraint failed')

      await expect(
        domainService.recordFoodOutcomeForRider(
          deliveryId,
          { outcome: EnumFoodOutcome.RETURNED, note: 'Must roll back', happenedAt: returnedAt },
          admin
        )
      ).rejects.toThrow('DB event insert constraint failed')

      // Outcome and foodOutcomeAt remain untouched (null); status unchanged.
      expect(deliveryState.foodOutcome).toBeNull()
      expect(deliveryState.foodOutcomeAt).toBeNull()
      expect(deliveryState.status).toBe(EnumDeliveryStatus.CANCELED)
      expect(compRows).toHaveLength(0)
      expect(websocketDispatcher.sendFoodOutcomeByDispatch).not.toHaveBeenCalled()
      expect(offerPushService.foodOutcomeByDispatch).not.toHaveBeenCalled()
    })

    test('AC-4, AC-5, AC-13: recorded RETURNED 3 days late with happenedAt 20 min after cancel pays distanceFee*percent once, ends job at happenedAt in buildWorkedShifts, and never logs the note', async () => {
      const secretNote = 'PRIVATE_DISPATCH_NOTE_889911'

      const result = await domainService.recordFoodOutcomeForRider(
        deliveryId,
        { outcome: EnumFoodOutcome.RETURNED, note: secretNote, happenedAt: returnedAt },
        admin
      )

      expect(result.foodOutcome).toBe(EnumFoodOutcome.RETURNED)
      expect(result.foodOutcomeAt).toEqual(new Date(threeDaysLaterMs))
      expect(result.status).toBe(EnumDeliveryStatus.CANCELED)

      // AC-4: real settleReturnTrip creates one RETURN_TRIP award = 320 * 50% = 160 cents + one paid event.
      expect(compRows).toHaveLength(1)
      expect(compRows[0]).toMatchObject({
        deliveryId,
        courierId,
        amount: 160,
        currencyCode: 'EUR',
        reason: EnumCourierCompensationReason.RETURN_TRIP,
        policy: 'RETURN_TRIP',
        returnOf: deliveryId,
      })
      const paidEvents = eventRows.filter((e) => e.type === EnumDeliveryEventType.COURIER_PAID_FOR_RETURN_TRIP)
      expect(paidEvents).toHaveLength(1)

      // AC-4: repeating settleReturnTrip (e.g. sweep retry) pays nothing more and adds no duplicate event.
      await eventService.settleReturnTrip(deliveryId)
      expect(compRows).toHaveLength(1)
      expect(eventRows.filter((e) => e.type === EnumDeliveryEventType.COURIER_PAID_FOR_RETURN_TRIP)).toHaveLength(1)

      // AC-5 + real buildWorkedShifts: job ends at returnedAt (20 min after cancel), NOT 3 days later.
      const worked = runWorkedShifts()
      expect(worked.shifts).toHaveLength(1)
      expect(worked.shifts[0]!.jobs).toHaveLength(1)
      expect(worked.shifts[0]!.jobs[0]!.endedAt).toEqual(returnedAt)
      // AC-4: return trip pay counts on the accept day (2026-12-01).
      const dec1 = worked.days.find((d) => d.date === '2026-12-01')
      expect(dec1?.moneyCents).toBe(160)

      // AC-13: no log line holds the note; live message and push hold only deliveryId, shortId, outcome.
      expect(loggedLines.join('\n')).not.toContain(secretNote)
      const sentLive = websocketDispatcher.sendFoodOutcomeByDispatch.mock.calls[0]![1]
      expect(sentLive).toEqual({ deliveryId, shortId: deliveryId.slice(0, 8), outcome: 'RETURNED' })
      expect(JSON.stringify(sentLive)).not.toContain(secretNote)
      expect(JSON.stringify(sentLive)).not.toContain('nikos')
      expect(JSON.stringify(sentLive)).not.toContain('160')
      const sentPush = offerPushService.foodOutcomeByDispatch.mock.calls[0]![1]
      expect(sentPush).toEqual({ deliveryId, shortId: deliveryId.slice(0, 8), outcome: 'RETURNED' })
    })

    test('AC-4: real settleReturnTrip with returnTripPayPercent = 0 writes no award and no paid event, and route still succeeds', async () => {
      returnTripPayPercent = 0

      const result = await domainService.recordFoodOutcomeForRider(
        deliveryId,
        { outcome: EnumFoodOutcome.RETURNED, note: 'Zero percent setting', happenedAt: returnedAt },
        admin
      )

      expect(result.foodOutcome).toBe(EnumFoodOutcome.RETURNED)
      expect(compRows).toHaveLength(0)
      expect(eventRows.filter((e) => e.type === EnumDeliveryEventType.COURIER_PAID_FOR_RETURN_TRIP)).toHaveLength(0)
      expect(websocketDispatcher.sendFoodOutcomeByDispatch).toHaveBeenCalledTimes(1)
    })

    test('AC-4: when the payout throws inside real settleReturnTrip, the route still answers success and notifies the rider without logging the note', async () => {
      // Use real timers so savePayoutWithRecord's commit-lookup retry timers settle cleanly.
      jest.useRealTimers()
      const secretNote = 'DO_NOT_LOG_ON_PAYOUT_ERROR_4455'
      failCompCreate = new Error('Compensation table temporarily unavailable')
      const before = Date.now()

      const result = await domainService.recordFoodOutcomeForRider(
        deliveryId,
        { outcome: EnumFoodOutcome.RETURNED, note: secretNote, happenedAt: returnedAt },
        admin
      )

      const after = Date.now()
      expect(result.foodOutcome).toBe(EnumFoodOutcome.RETURNED)
      expect(result.foodOutcomeAt!.getTime()).toBeGreaterThanOrEqual(before)
      expect(result.foodOutcomeAt!.getTime()).toBeLessThanOrEqual(after)
      expect(compRows).toHaveLength(0)
      expect(websocketDispatcher.sendFoodOutcomeByDispatch).toHaveBeenCalledTimes(1)
      expect(offerPushService.foodOutcomeByDispatch).toHaveBeenCalledTimes(1)
      expect(loggedLines.join('\n')).toContain('RETURN_TRIP_SETTLE_FAILED')
      expect(loggedLines.join('\n')).not.toContain(secretNote)
    })

    test('AC-13: failure to send live message never fails the route and never logs the note', async () => {
      const secretNote = 'DO_NOT_LOG_ON_SOCKET_ERROR_7788'
      websocketDispatcher.sendFoodOutcomeByDispatch.mockRejectedValueOnce(new Error('Socket timeout'))

      const result = await domainService.recordFoodOutcomeForRider(
        deliveryId,
        { outcome: EnumFoodOutcome.NOT_RETURNED, note: secretNote },
        admin
      )

      expect(result.foodOutcome).toBe(EnumFoodOutcome.NOT_RETURNED)
      expect(offerPushService.foodOutcomeByDispatch).toHaveBeenCalledTimes(1)
      expect(loggedLines.join('\n')).not.toContain(secretNote)
    })

    test('AC-6 & AC-7 + real buildWorkedShifts: NOT_RETURNED ends job at cancellation; later correction to RETURNED does NOT move job end and pays trip once', async () => {
      // Step 1: record NOT_RETURNED 3 days late.
      await domainService.recordFoodOutcomeForRider(
        deliveryId,
        { outcome: EnumFoodOutcome.NOT_RETURNED, note: 'Initially thought discarded' },
        admin
      )

      expect(compRows).toHaveLength(0)
      const workedAfterNotReturned = runWorkedShifts()
      expect(workedAfterNotReturned.shifts[0]!.jobs[0]!.endedAt).toEqual(cancelledAt)

      // Step 2: 2 hours later, correct NOT_RETURNED -> RETURNED.
      const correctionNowMs = threeDaysLaterMs + 2 * 60 * 60 * 1000
      jest.setSystemTime(correctionNowMs)

      await domainService.recordFoodOutcomeForRider(
        deliveryId,
        { outcome: EnumFoodOutcome.RETURNED, note: 'Store confirmed return', replaces: 'NOT_RETURNED' },
        admin
      )

      // The correction event is stamped with server now, and one return trip award is created.
      const returnedEvents = eventRows.filter((e) => e.type === EnumDeliveryEventType.FOOD_RETURNED)
      expect(returnedEvents).toHaveLength(1)
      expect(returnedEvents[0]!.occurredAt).toEqual(new Date(correctionNowMs))
      expect(compRows).toHaveLength(1)
      expect(compRows[0]!.amount).toBe(160)

      // Real buildWorkedShifts: the job STILL ends at cancelledAt (the first food event fixed it;
      // the correction does NOT stretch the job 3 days later!).
      const workedAfterCorrection = runWorkedShifts()
      expect(workedAfterCorrection.shifts[0]!.jobs[0]!.endedAt).toEqual(cancelledAt)
      expect(workedAfterCorrection.days.find((d) => d.date === '2026-12-01')?.moneyCents).toBe(160)
    })

    test('AC-7 + real buildWorkedShifts: correction when earlier food event was missing stamps cancellation time so job does not stretch days late', async () => {
      // Rider route saved foodOutcome = NOT_RETURNED directly, but its event row was lost.
      deliveryState.foodOutcome = EnumFoodOutcome.NOT_RETURNED
      deliveryState.foodOutcomeAt = cancelledAt

      await domainService.recordFoodOutcomeForRider(
        deliveryId,
        { outcome: EnumFoodOutcome.RETURNED, note: 'Correcting missing-event NOT_RETURNED', replaces: 'NOT_RETURNED' },
        admin
      )

      const returnedEvents = eventRows.filter((e) => e.type === EnumDeliveryEventType.FOOD_RETURNED)
      expect(returnedEvents).toHaveLength(1)
      expect(returnedEvents[0]!.occurredAt).toEqual(cancelledAt)
      expect(compRows).toHaveLength(1)

      const worked = runWorkedShifts()
      expect(worked.shifts[0]!.jobs[0]!.endedAt).toEqual(cancelledAt)
    })

    test('AC-6 & AC-14 + real buildTimeline: admin NOT_RETURNED shares cancellation time, is listed AFTER CANCELED (never above), has who=DISPATCH, and leaks no note or admin name', async () => {
      // Production sets delivery.cancelledAt slightly before the CANCELED event is saved.
      // Using CANCELED.occurredAt (not delivery.cancelledAt) keeps NOT_RETURNED at the same time
      // as CANCELED so buildTimeline lists it after CANCELED rather than above it.
      deliveryState.cancelledAt = new Date(cancelledAt.getTime() - 2_000)
      const secretNote = 'ADMIN_TIMELINE_SECRET_NOTE_614'
      const namedAdmin = { ...admin, displayName: 'Nikos Dispatchakis' }

      await domainService.recordFoodOutcomeForRider(
        deliveryId,
        { outcome: EnumFoodOutcome.NOT_RETURNED, note: secretNote },
        namedAdmin
      )

      const timeline = runTimeline()
      const canceledIdx = timeline.findIndex((line) => line.type === EnumDeliveryEventType.CANCELED)
      const notReturnedIdx = timeline.findIndex((line) => line.type === EnumDeliveryEventType.FOOD_NOT_RETURNED)

      expect(canceledIdx).toBeGreaterThanOrEqual(0)
      expect(notReturnedIdx).toBeGreaterThan(canceledIdx)
      expect(timeline[notReturnedIdx]!.at).toEqual(timeline[canceledIdx]!.at)
      expect(timeline[notReturnedIdx]!.who).toBe(EnumTimelineWho.DISPATCH)
      expect(timeline[notReturnedIdx]!.anotherRider).toBe(false)

      const serialized = JSON.stringify(timeline)
      expect(serialized).not.toContain(secretNote)
      expect(serialized).not.toContain('Nikos Dispatchakis')
      expect(serialized).not.toContain(namedAdmin.email)
      expect(serialized).not.toContain(namedAdmin.username)
    })

    test('AC-14 + real buildTimeline: admin RETURNED has who=DISPATCH at happenedAt, and leaks no note or admin name', async () => {
      const secretNote = 'ADMIN_RETURNED_TIMELINE_SECRET_14'
      const namedAdmin = { ...admin, displayName: 'Nikos Dispatchakis' }

      await domainService.recordFoodOutcomeForRider(
        deliveryId,
        { outcome: EnumFoodOutcome.RETURNED, note: secretNote, happenedAt: returnedAt },
        namedAdmin
      )

      const timeline = runTimeline()
      const returnedLine = timeline.find((line) => line.type === EnumDeliveryEventType.FOOD_RETURNED)

      expect(returnedLine).toBeDefined()
      expect(returnedLine!.at).toEqual(returnedAt)
      expect(returnedLine!.who).toBe(EnumTimelineWho.DISPATCH)
      expect(returnedLine!.anotherRider).toBe(false)

      const serialized = JSON.stringify(timeline)
      expect(serialized).not.toContain(secretNote)
      expect(serialized).not.toContain('Nikos Dispatchakis')
      expect(serialized).not.toContain(namedAdmin.email)
      expect(serialized).not.toContain(namedAdmin.username)
    })
  })
})

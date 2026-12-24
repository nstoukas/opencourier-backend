import { ConfigService } from '@nestjs/config'
import {
  EnumDeliveryEventSource,
  EnumDeliveryEventType,
  EnumDeliveryStatus,
  EnumEventActor,
} from '@prisma/types'
import { DeliveryEventService } from './delivery-event.service'
import { WebsocketDispatcher } from '../websocket/models/WebsocketDispatcher'
import { OfferPushService } from '../pushNotification/offer-push.service'
import { TaskBusScheduler } from '../taskBus/models/TaskBusScheduler'
import { TaskBusService } from '../taskBus/taskBus.service'
import { PartnerWebhookService } from '../partner-webhooks/partner-webhooks.service'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { BullMQService } from 'src/integrations/bullMQ/bullMQ.service'
import { CacheService } from '../cache/cache.service'
import { DeliveryDroppedOffEvent } from 'src/shared-types'
import { eventText } from 'src/domains/delivery-event/event-text'

// Spec 0055 (row 182): DeliveryEventService methods and race handling for admin finish-for-rider.
// Covers AC-5 (latestJobStepOccurredAt), AC-7 (ADMIN_FINISH_TOO_LATE in both branches, TAP_TOO_LATE kept for rider,
// adminFinishLanded), and AC-10 (notifyJobFinishedByDispatch).
describe('DeliveryEventService finish-for-rider (Spec 0055, AC-5, AC-7, AC-10)', () => {
  let service: DeliveryEventService
  let websocketDispatcher: any
  let offerPushService: any
  let courierRepository: any
  let deliveryRepository: any
  let deliveryEventRepository: any

  const deliveryId = 'del-0055-abcdefgh'
  const courierId = 'courier-55'
  const deliveredAt = new Date('2026-12-01T18:20:00.000Z')

  const adminDroppedOffEvent = (overrides: Partial<DeliveryDroppedOffEvent> = {}): DeliveryDroppedOffEvent => ({
    deliveryId,
    type: EnumDeliveryEventType.DROPPED_OFF,
    actor: EnumEventActor.ADMIN,
    source: EnumDeliveryEventSource.OPENCOURIER,
    occurredAt: deliveredAt,
    ...eventText('DROPPED_OFF_BY_ADMIN', { admin: 'Nikos Dispatch', note: 'Phone died' }),
    deliveredData: {},
    ...overrides,
  })

  beforeEach(() => {
    websocketDispatcher = {
      sendJobFinishedByDispatch: jest.fn().mockResolvedValue(undefined),
      dispatchDeliveryStatusUpdated: jest.fn().mockResolvedValue(undefined),
    }
    offerPushService = {
      jobFinishedByDispatch: jest.fn(),
      newOffer: jest.fn(),
      offerEnded: jest.fn(),
    }
    courierRepository = {
      findById: jest.fn().mockResolvedValue({ id: courierId, userId: 'user-courier-55' }),
      clearLocationIfOfflineAndFree: jest.fn().mockResolvedValue(undefined),
    }
    deliveryRepository = {
      findById: jest.fn(),
      findByIdOrThrow: jest.fn(),
      updateIfMatches: jest.fn().mockResolvedValue(true),
      findIdsWaitingForCourierOldestFirst: jest.fn().mockResolvedValue([]),
    }
    deliveryEventRepository = {
      create: jest.fn().mockResolvedValue({ id: 'evt-1' }),
      findLatestJobStepOccurredAt: jest.fn().mockResolvedValue(null),
      findManyByDeliveryId: jest.fn().mockResolvedValue([]),
    }

    service = new DeliveryEventService(
      { get: jest.fn() } as unknown as ConfigService,
      websocketDispatcher as WebsocketDispatcher,
      courierRepository,
      deliveryRepository,
      deliveryEventRepository,
      { scheduleTask: jest.fn() } as unknown as TaskBusScheduler,
      { registerTaskHandler: jest.fn() } as unknown as TaskBusService,
      { recordStatusChange: jest.fn().mockResolvedValue(undefined) } as unknown as PartnerWebhookService,
      {} as any,
      {} as any,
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
      {} as any,
      {} as any,
      { closeOpenForDelivery: jest.fn().mockResolvedValue(undefined) } as any
    )
  })

  describe('AC-7: failed event wording for lost races (no-transition branch & catch branch)', () => {
    test.each([EnumDeliveryStatus.DROPPED_OFF, EnumDeliveryStatus.CANCELED])(
      'no-transition branch: admin DROPPED_OFF_BY_ADMIN arriving at %s saves failed row with ADMIN_FINISH_TOO_LATE, never TAP_TOO_LATE',
      async (currentStatus) => {
        deliveryRepository.findByIdOrThrow.mockResolvedValueOnce({
          id: deliveryId,
          status: currentStatus,
          courierId,
          partnerId: null,
        })

        await service.processDeliveryEvent(adminDroppedOffEvent())

        expect(deliveryEventRepository.create).toHaveBeenCalledTimes(1)
        const saved = deliveryEventRepository.create.mock.calls[0][0]
        expect(saved).toMatchObject({
          deliveryId,
          type: EnumDeliveryEventType.DROPPED_OFF,
          actor: EnumEventActor.ADMIN,
          oldStatus: currentStatus,
          transitionSuccessful: false,
          occurredAt: deliveredAt,
          messageCode: 'ADMIN_FINISH_TOO_LATE',
          messageParams: { admin: 'Nikos Dispatch' },
          message: "Nikos Dispatch's finish arrived after the delivery changed.",
        })
        expect(saved.messageCode).not.toBe('TAP_TOO_LATE')
        expect(deliveryRepository.updateIfMatches).not.toHaveBeenCalled()
      }
    )

    test('no-transition branch: rider late DROPPED_OFF tap arriving after admin finish keeps TAP_TOO_LATE (AC-7, AC-11)', async () => {
      deliveryRepository.findByIdOrThrow.mockResolvedValueOnce({
        id: deliveryId,
        status: EnumDeliveryStatus.DROPPED_OFF,
        courierId,
        partnerId: null,
      })

      const riderTapAt = new Date('2026-12-01T18:19:00.000Z')
      await service.processDeliveryEvent({
        deliveryId,
        type: EnumDeliveryEventType.DROPPED_OFF,
        actor: EnumEventActor.COURIER,
        source: EnumDeliveryEventSource.OPENCOURIER,
        occurredAt: riderTapAt,
        deliveredData: {},
      })

      expect(deliveryEventRepository.create).toHaveBeenCalledTimes(1)
      const saved = deliveryEventRepository.create.mock.calls[0][0]
      expect(saved).toMatchObject({
        deliveryId,
        type: EnumDeliveryEventType.DROPPED_OFF,
        actor: EnumEventActor.COURIER,
        oldStatus: EnumDeliveryStatus.DROPPED_OFF,
        transitionSuccessful: false,
        occurredAt: riderTapAt,
        messageCode: 'TAP_TOO_LATE',
        messageParams: {
          fromStatus: EnumDeliveryStatus.DROPPED_OFF,
          eventType: EnumDeliveryEventType.DROPPED_OFF,
        },
      })
      expect(saved.messageCode).not.toBe('ADMIN_FINISH_TOO_LATE')
    })

    test('catch branch (decision 182.2): admin finish losing the conditional write (CantUpdateDeliveryStatusError) saves failed row with ADMIN_FINISH_TOO_LATE', async () => {
      deliveryRepository.findByIdOrThrow.mockResolvedValueOnce({
        id: deliveryId,
        status: EnumDeliveryStatus.PICKED_UP,
        courierId,
        partnerId: null,
      })
      // Returning false from updateIfMatches makes updateDeliveryAndSendNotifications throw CantUpdateDeliveryStatusError.
      deliveryRepository.updateIfMatches.mockResolvedValueOnce(false)
      const errorSpy = jest.spyOn((service as any).logger, 'error').mockImplementation(() => undefined)

      await service.processDeliveryEvent(adminDroppedOffEvent())

      expect(deliveryEventRepository.create).toHaveBeenCalledTimes(1)
      const saved = deliveryEventRepository.create.mock.calls[0][0]
      expect(saved).toMatchObject({
        deliveryId,
        type: EnumDeliveryEventType.DROPPED_OFF,
        actor: EnumEventActor.ADMIN,
        oldStatus: EnumDeliveryStatus.PICKED_UP,
        newStatus: EnumDeliveryStatus.DROPPED_OFF,
        transitionSuccessful: false,
        occurredAt: deliveredAt,
        messageCode: 'ADMIN_FINISH_TOO_LATE',
        messageParams: { admin: 'Nikos Dispatch' },
        message: "Nikos Dispatch's finish arrived after the delivery changed.",
      })
      expect(saved.messageCode).not.toBe('TAP_TOO_LATE')
      expect(saved.messageCode).not.toBe('TRANSITION_FAILED')
      errorSpy.mockRestore()
    })

    test('catch branch: admin finish hitting an unexpected DB error (not CantUpdateDeliveryStatusError) keeps TRANSITION_FAILED', async () => {
      deliveryRepository.findByIdOrThrow.mockResolvedValueOnce({
        id: deliveryId,
        status: EnumDeliveryStatus.PICKED_UP,
        courierId,
        partnerId: null,
      })
      deliveryRepository.updateIfMatches.mockRejectedValueOnce(new Error('DB connection reset'))
      const errorSpy = jest.spyOn((service as any).logger, 'error').mockImplementation(() => undefined)

      await service.processDeliveryEvent(adminDroppedOffEvent())

      const saved = deliveryEventRepository.create.mock.calls[0][0]
      expect(saved.transitionSuccessful).toBe(false)
      expect(saved.messageCode).toBe('TRANSITION_FAILED')
      errorSpy.mockRestore()
    })

    test('catch branch: rider DROPPED_OFF losing the conditional write keeps TRANSITION_FAILED, never ADMIN_FINISH_TOO_LATE', async () => {
      deliveryRepository.findByIdOrThrow.mockResolvedValueOnce({
        id: deliveryId,
        status: EnumDeliveryStatus.COURIER_ARRIVED_AT_DROPOFF_LOCATION,
        courierId,
        partnerId: null,
      })
      deliveryRepository.updateIfMatches.mockResolvedValueOnce(false)
      const errorSpy = jest.spyOn((service as any).logger, 'error').mockImplementation(() => undefined)

      await service.processDeliveryEvent({
        deliveryId,
        type: EnumDeliveryEventType.DROPPED_OFF,
        actor: EnumEventActor.COURIER,
        source: EnumDeliveryEventSource.OPENCOURIER,
        occurredAt: deliveredAt,
        deliveredData: {},
      })

      const saved = deliveryEventRepository.create.mock.calls[0][0]
      expect(saved.transitionSuccessful).toBe(false)
      expect(saved.messageCode).toBe('TRANSITION_FAILED')
      expect(saved.messageCode).not.toBe('ADMIN_FINISH_TOO_LATE')
      errorSpy.mockRestore()
    })
  })

  describe('AC-5: latestJobStepOccurredAt', () => {
    test('delegates to deliveryEventRepository.findLatestJobStepOccurredAt', async () => {
      const stepTime = new Date('2026-12-01T18:12:00.000Z')
      deliveryEventRepository.findLatestJobStepOccurredAt.mockResolvedValueOnce(stepTime)

      const result = await service.latestJobStepOccurredAt(deliveryId)

      expect(deliveryEventRepository.findLatestJobStepOccurredAt).toHaveBeenCalledWith(deliveryId)
      expect(result).toBe(stepTime)
    })
  })

  describe('AC-7: adminFinishLanded', () => {
    const params = { admin: 'Nikos Dispatch', note: 'Phone died' }

    const matchingEvent = (overrides: Record<string, unknown> = {}) => ({
      id: 'evt-drop',
      deliveryId,
      type: EnumDeliveryEventType.DROPPED_OFF,
      actor: EnumEventActor.ADMIN,
      transitionSuccessful: true,
      messageCode: 'DROPPED_OFF_BY_ADMIN',
      messageParams: { admin: 'Nikos Dispatch', note: 'Phone died' },
      occurredAt: deliveredAt,
      createdAt: new Date('2026-12-01T18:30:00.000Z'),
      ...overrides,
    })

    test('returns true when delivery is DROPPED_OFF and newest successful DROPPED_OFF matches actor, code, time, admin and note', async () => {
      deliveryRepository.findById.mockResolvedValueOnce({ id: deliveryId, status: EnumDeliveryStatus.DROPPED_OFF })
      deliveryEventRepository.findManyByDeliveryId.mockResolvedValueOnce([
        // An earlier failed attempt must be ignored
        matchingEvent({
          id: 'evt-failed',
          transitionSuccessful: false,
          messageCode: 'ADMIN_FINISH_TOO_LATE',
          createdAt: new Date('2026-12-01T18:31:00.000Z'),
        }),
        matchingEvent(),
      ])

      await expect(service.adminFinishLanded(deliveryId, deliveredAt, params)).resolves.toBe(true)
    })

    test.each([null, EnumDeliveryStatus.PICKED_UP, EnumDeliveryStatus.CANCELED])(
      'returns false when delivery status is %s (not DROPPED_OFF)',
      async (status) => {
        deliveryRepository.findById.mockResolvedValueOnce(status ? { id: deliveryId, status } : null)

        await expect(service.adminFinishLanded(deliveryId, deliveredAt, params)).resolves.toBe(false)
        expect(deliveryEventRepository.findManyByDeliveryId).not.toHaveBeenCalled()
      }
    )

    test('returns false when the rider won the race (successful DROPPED_OFF has actor COURIER)', async () => {
      deliveryRepository.findById.mockResolvedValueOnce({ id: deliveryId, status: EnumDeliveryStatus.DROPPED_OFF })
      deliveryEventRepository.findManyByDeliveryId.mockResolvedValueOnce([
        matchingEvent({
          actor: EnumEventActor.COURIER,
          messageCode: 'MARKED_DELIVERED',
          messageParams: { deliveryId, courierId },
        }),
      ])

      await expect(service.adminFinishLanded(deliveryId, deliveredAt, params)).resolves.toBe(false)
    })

    test.each([
      ['different admin', { messageParams: { admin: 'Eleni Dispatch', note: 'Phone died' } }],
      ['different note', { messageParams: { admin: 'Nikos Dispatch', note: 'Different reason' } }],
      ['different deliveredAt', { occurredAt: new Date('2026-12-01T18:21:00.000Z') }],
      ['different messageCode', { messageCode: 'ADMIN_NOTE' }],
    ])('returns false when another admin finish won (%s)', async (_label, diff) => {
      deliveryRepository.findById.mockResolvedValueOnce({ id: deliveryId, status: EnumDeliveryStatus.DROPPED_OFF })
      deliveryEventRepository.findManyByDeliveryId.mockResolvedValueOnce([matchingEvent(diff)])

      await expect(service.adminFinishLanded(deliveryId, deliveredAt, params)).resolves.toBe(false)
    })

    test('returns false when there is no successful DROPPED_OFF event at all', async () => {
      deliveryRepository.findById.mockResolvedValueOnce({ id: deliveryId, status: EnumDeliveryStatus.DROPPED_OFF })
      deliveryEventRepository.findManyByDeliveryId.mockResolvedValueOnce([
        matchingEvent({ transitionSuccessful: false }),
      ])

      await expect(service.adminFinishLanded(deliveryId, deliveredAt, params)).resolves.toBe(false)
    })
  })

  describe('decision 182.8: adminFinishBroke', () => {
    test('returns true when the delivery is missing', async () => {
      deliveryRepository.findById.mockResolvedValueOnce(null)

      await expect(service.adminFinishBroke(deliveryId, EnumDeliveryStatus.PICKED_UP)).resolves.toBe(true)
      expect(deliveryEventRepository.findManyByDeliveryId).not.toHaveBeenCalled()
    })

    test.each([
      EnumDeliveryStatus.PICKED_UP,
      EnumDeliveryStatus.ON_THE_WAY,
      EnumDeliveryStatus.COURIER_ARRIVED_AT_DROPOFF_LOCATION,
    ])('returns true when delivery status still equals statusBefore (%s)', async (statusBefore) => {
      deliveryRepository.findById.mockResolvedValueOnce({ id: deliveryId, status: statusBefore })

      await expect(service.adminFinishBroke(deliveryId, statusBefore)).resolves.toBe(true)
      expect(deliveryEventRepository.findManyByDeliveryId).not.toHaveBeenCalled()
    })

    test('returns true when delivery is DROPPED_OFF with no successful DROPPED_OFF event', async () => {
      deliveryRepository.findById.mockResolvedValueOnce({ id: deliveryId, status: EnumDeliveryStatus.DROPPED_OFF })
      deliveryEventRepository.findManyByDeliveryId.mockResolvedValueOnce([
        {
          id: 'evt-picked-up',
          type: EnumDeliveryEventType.PICKED_UP,
          actor: EnumEventActor.COURIER,
          transitionSuccessful: true,
        },
        {
          id: 'evt-failed-drop',
          type: EnumDeliveryEventType.DROPPED_OFF,
          actor: EnumEventActor.ADMIN,
          transitionSuccessful: false,
        },
      ])

      await expect(service.adminFinishBroke(deliveryId, EnumDeliveryStatus.PICKED_UP)).resolves.toBe(true)
    })

    test('returns true when delivery is DROPPED_OFF with an empty event list', async () => {
      deliveryRepository.findById.mockResolvedValueOnce({ id: deliveryId, status: EnumDeliveryStatus.DROPPED_OFF })
      deliveryEventRepository.findManyByDeliveryId.mockResolvedValueOnce([])

      await expect(service.adminFinishBroke(deliveryId, EnumDeliveryStatus.PICKED_UP)).resolves.toBe(true)
    })

    test.each([
      ['rider (COURIER)', EnumEventActor.COURIER],
      ['another admin (ADMIN)', EnumEventActor.ADMIN],
    ])(
      'returns false when delivery is DROPPED_OFF with a successful DROPPED_OFF event by %s (lost race)',
      async (_label, actor) => {
        deliveryRepository.findById.mockResolvedValueOnce({ id: deliveryId, status: EnumDeliveryStatus.DROPPED_OFF })
        deliveryEventRepository.findManyByDeliveryId.mockResolvedValueOnce([
          {
            id: 'evt-winner',
            type: EnumDeliveryEventType.DROPPED_OFF,
            actor,
            transitionSuccessful: true,
          },
        ])

        await expect(service.adminFinishBroke(deliveryId, EnumDeliveryStatus.PICKED_UP)).resolves.toBe(false)
      }
    )

    test.each([
      EnumDeliveryStatus.CANCELED,
      EnumDeliveryStatus.FAILED,
      EnumDeliveryStatus.COURIER_ARRIVED_AT_DROPOFF_LOCATION,
    ])('returns false when delivery moved to another status (%s) (lost race)', async (movedToStatus) => {
      deliveryRepository.findById.mockResolvedValueOnce({ id: deliveryId, status: movedToStatus })

      await expect(service.adminFinishBroke(deliveryId, EnumDeliveryStatus.PICKED_UP)).resolves.toBe(false)
      expect(deliveryEventRepository.findManyByDeliveryId).not.toHaveBeenCalled()
    })
  })

  describe('AC-10: notifyJobFinishedByDispatch', () => {
    test.each([true, false])(
      'sends JOB_FINISHED_BY_DISPATCH live and by push with shortId (the order code, last 6 chars), finishedAt ISO and setOffline=%s',
      async (setOffline) => {
        await service.notifyJobFinishedByDispatch(deliveryId, courierId, deliveredAt, setOffline)

        const expectedMessage = {
          deliveryId,
          shortId: deliveryId.slice(-6),
          finishedAt: deliveredAt.toISOString(),
          setOffline,
        }

        expect(courierRepository.findById).toHaveBeenCalledWith(courierId)
        expect(websocketDispatcher.sendJobFinishedByDispatch).toHaveBeenCalledTimes(1)
        expect(websocketDispatcher.sendJobFinishedByDispatch).toHaveBeenCalledWith('user-courier-55', expectedMessage)

        expect(offerPushService.jobFinishedByDispatch).toHaveBeenCalledTimes(1)
        expect(offerPushService.jobFinishedByDispatch).toHaveBeenCalledWith(courierId, expectedMessage)

        // Allow-list check: ids and finishedAt + setOffline only (no reason, no customer detail, no money)
        const sentMessage = websocketDispatcher.sendJobFinishedByDispatch.mock.calls[0][1]
        expect(Object.keys(sentMessage).sort()).toEqual(['deliveryId', 'finishedAt', 'setOffline', 'shortId'])
      }
    )

    test('logs websocket failure by deliveryId, never throws, and still sends push', async () => {
      websocketDispatcher.sendJobFinishedByDispatch.mockRejectedValueOnce(new Error('Socket broken'))
      const errorSpy = jest.spyOn((service as any).logger, 'error').mockImplementation(() => undefined)

      await expect(
        service.notifyJobFinishedByDispatch(deliveryId, courierId, deliveredAt, true)
      ).resolves.toBeUndefined()

      expect(offerPushService.jobFinishedByDispatch).toHaveBeenCalledTimes(1)
      const logged = errorSpy.mock.calls.map((c) => String(c[0])).join('\n')
      expect(logged).toContain(deliveryId)
      expect(logged).toContain('Socket broken')
      errorSpy.mockRestore()
    })

    test('logs courier lookup failure by deliveryId, never throws, and still sends push', async () => {
      courierRepository.findById.mockRejectedValueOnce(new Error('Courier DB timeout'))
      const errorSpy = jest.spyOn((service as any).logger, 'error').mockImplementation(() => undefined)

      await expect(
        service.notifyJobFinishedByDispatch(deliveryId, courierId, deliveredAt, false)
      ).resolves.toBeUndefined()

      expect(websocketDispatcher.sendJobFinishedByDispatch).not.toHaveBeenCalled()
      expect(offerPushService.jobFinishedByDispatch).toHaveBeenCalledTimes(1)
      const logged = errorSpy.mock.calls.map((c) => String(c[0])).join('\n')
      expect(logged).toContain(deliveryId)
      expect(logged).toContain('Courier DB timeout')
      errorSpy.mockRestore()
    })

    test('skips websocket when courier has no userId, still sends push', async () => {
      courierRepository.findById.mockResolvedValueOnce({ id: courierId, userId: null })

      await service.notifyJobFinishedByDispatch(deliveryId, courierId, deliveredAt, true)

      expect(websocketDispatcher.sendJobFinishedByDispatch).not.toHaveBeenCalled()
      expect(offerPushService.jobFinishedByDispatch).toHaveBeenCalledTimes(1)
    })
  })

  describe('Row 368: notifyJobAcceptedByDispatch', () => {
    // The restaurant's name goes to the rider, never into a log line.
    const RESTAURANT = 'Souvlaki Stamatis'
    const accepted = (over: Record<string, unknown> = {}) =>
      ({
        id: deliveryId,
        courierId,
        pickupBusinessName: RESTAURANT,
        acceptedAt: new Date('2026-12-24T18:00:00.000Z'),
        handBackUntil: new Date('2026-12-24T18:01:03.000Z'),
        dropoffName: 'Elena Kostopoulou',
        totalCompensation: 450,
        ...over,
      }) as any
    const told = {
      deliveryId,
      shortId: 'cdefgh',
      restaurantName: RESTAURANT,
      acceptedAt: '2026-12-24T18:00:00.000Z',
      handBackUntil: '2026-12-24T18:01:03.000Z',
    }
    let logged: string[]

    beforeEach(() => {
      websocketDispatcher.sendJobAcceptedByDispatch = jest.fn().mockResolvedValue(undefined)
      offerPushService.jobAcceptedByDispatch = jest.fn()
      logged = []
      for (const level of ['log', 'warn', 'error', 'debug'] as const) {
        jest.spyOn((service as any).logger, level).mockImplementation((...args: unknown[]) => {
          logged.push(args.map(String).join(' '))
        })
      }
    })

    test('tells the rider live and by push: order code, restaurant and times only', async () => {
      await service.notifyJobAcceptedByDispatch(accepted())

      expect(courierRepository.findById).toHaveBeenCalledWith(courierId)
      expect(websocketDispatcher.sendJobAcceptedByDispatch).toHaveBeenCalledWith('user-courier-55', told)
      expect(offerPushService.jobAcceptedByDispatch).toHaveBeenCalledWith(courierId, told)
    })

    test('with no hand back, handBackUntil is null', async () => {
      await service.notifyJobAcceptedByDispatch(accepted({ handBackUntil: null }))

      expect(offerPushService.jobAcceptedByDispatch).toHaveBeenCalledWith(courierId, { ...told, handBackUntil: null })
    })

    test('a delivery with no rider tells nobody', async () => {
      await service.notifyJobAcceptedByDispatch(accepted({ courierId: null }))

      expect(websocketDispatcher.sendJobAcceptedByDispatch).not.toHaveBeenCalled()
      expect(offerPushService.jobAcceptedByDispatch).not.toHaveBeenCalled()
    })

    test.each([
      ['the live send fails', () => websocketDispatcher.sendJobAcceptedByDispatch.mockRejectedValue(new Error('socket'))],
      ['the rider cannot be read', () => courierRepository.findById.mockRejectedValue(new Error('db'))],
    ])('when %s it never throws, still pushes, and logs no restaurant name', async (_label, breakIt) => {
      breakIt()

      await expect(service.notifyJobAcceptedByDispatch(accepted())).resolves.toBeUndefined()

      expect(offerPushService.jobAcceptedByDispatch).toHaveBeenCalledWith(courierId, told)
      expect(logged.join('\n')).toContain(deliveryId)
      expect(logged.join('\n')).not.toContain(RESTAURANT)
    })
  })
})

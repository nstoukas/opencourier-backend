import { inspect } from 'util'
import { Logger } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { EnumDeliveryEventType, EnumFoodOutcome } from '@prisma/types'
import { DeliveryEventService } from './delivery-event.service'
import { WebsocketDispatcher } from '../websocket/models/WebsocketDispatcher'
import { OfferPushService } from '../pushNotification/offer-push.service'
import { TaskBusScheduler } from '../taskBus/models/TaskBusScheduler'
import { TaskBusService } from '../taskBus/taskBus.service'
import { PartnerWebhookService } from '../partner-webhooks/partner-webhooks.service'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { BullMQService } from 'src/integrations/bullMQ/bullMQ.service'
import { CacheService } from '../cache/cache.service'
import { SocketIODispatcher } from '../socketio/socketio.dispatcher'
import { AblyDispatcher } from 'src/integrations/ably/ably.dispatcher'
import {
  FoodOutcomeByDispatchMessage,
  NotificationEventType,
  courierNotificationChannel,
} from 'src/shared-types/notification'

// Spec 0081 (AC-5, AC-7, AC-13): DeliveryEventService helpers for recording cancelled food outcome
// and sending the quiet rider notice (live + push), plus the SocketIO and Ably dispatchers.
describe('DeliveryEventService food-outcome helpers & dispatchers (Spec 0081, AC-5, AC-7, AC-13)', () => {
  let service: DeliveryEventService
  let websocketDispatcher: any
  let offerPushService: any
  let courierRepository: any
  let deliveryEventRepository: any

  const deliveryId = 'del-0081-abcdefgh'
  const courierId = 'courier-81'

  beforeEach(() => {
    websocketDispatcher = {
      sendFoodOutcomeByDispatch: jest.fn().mockResolvedValue(undefined),
    }
    offerPushService = {
      foodOutcomeByDispatch: jest.fn(),
    }
    courierRepository = {
      findById: jest.fn().mockResolvedValue({ id: courierId, userId: 'user-courier-81' }),
    }
    deliveryEventRepository = {
      findLatestSuccessfulOccurredAt: jest.fn().mockResolvedValue(null),
    }

    service = new DeliveryEventService(
      { get: jest.fn() } as unknown as ConfigService,
      websocketDispatcher as WebsocketDispatcher,
      courierRepository,
      {} as any,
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

  afterEach(() => {
    jest.restoreAllMocks()
  })

  describe('AC-5 & AC-7: cancellationOccurredAt and hasFoodOutcomeEvent', () => {
    test('cancellationOccurredAt queries findLatestSuccessfulOccurredAt for [CANCELED]', async () => {
      const cancelledAt = new Date('2026-12-01T14:10:00.000Z')
      deliveryEventRepository.findLatestSuccessfulOccurredAt.mockResolvedValueOnce(cancelledAt)

      const result = await service.cancellationOccurredAt(deliveryId)

      expect(deliveryEventRepository.findLatestSuccessfulOccurredAt).toHaveBeenCalledWith(deliveryId, [
        EnumDeliveryEventType.CANCELED,
      ])
      expect(result).toBe(cancelledAt)
    })

    test('cancellationOccurredAt returns null when there is no successful CANCELED event', async () => {
      deliveryEventRepository.findLatestSuccessfulOccurredAt.mockResolvedValueOnce(null)

      await expect(service.cancellationOccurredAt(deliveryId)).resolves.toBeNull()
    })

    test('hasFoodOutcomeEvent returns true when a successful food event exists and false when none exists', async () => {
      deliveryEventRepository.findLatestSuccessfulOccurredAt.mockResolvedValueOnce(
        new Date('2026-12-01T14:20:00.000Z')
      )

      await expect(service.hasFoodOutcomeEvent(deliveryId)).resolves.toBe(true)
      expect(deliveryEventRepository.findLatestSuccessfulOccurredAt).toHaveBeenCalledWith(deliveryId, [
        EnumDeliveryEventType.FOOD_RETURNED,
        EnumDeliveryEventType.FOOD_NOT_RETURNED,
      ])

      deliveryEventRepository.findLatestSuccessfulOccurredAt.mockResolvedValueOnce(null)
      await expect(service.hasFoodOutcomeEvent(deliveryId)).resolves.toBe(false)
    })
  })

  describe('AC-13: notifyFoodOutcomeByDispatch', () => {
    test.each([EnumFoodOutcome.RETURNED, EnumFoodOutcome.NOT_RETURNED])(
      'sends FOOD_OUTCOME_BY_DISPATCH live and by push with only deliveryId, shortId (the order code, last 6 chars) and outcome=%s',
      async (outcome) => {
        await service.notifyFoodOutcomeByDispatch(deliveryId, courierId, outcome)

        const expectedMessage: FoodOutcomeByDispatchMessage = {
          deliveryId,
          shortId: deliveryId.slice(-6),
          outcome,
        }

        expect(courierRepository.findById).toHaveBeenCalledWith(courierId)
        expect(websocketDispatcher.sendFoodOutcomeByDispatch).toHaveBeenCalledTimes(1)
        expect(websocketDispatcher.sendFoodOutcomeByDispatch).toHaveBeenCalledWith('user-courier-81', expectedMessage)

        expect(offerPushService.foodOutcomeByDispatch).toHaveBeenCalledTimes(1)
        expect(offerPushService.foodOutcomeByDispatch).toHaveBeenCalledWith(courierId, expectedMessage)

        // Allow-list check: only deliveryId, shortId and outcome (never note, admin name or money).
        const sentMessage = websocketDispatcher.sendFoodOutcomeByDispatch.mock.calls[0][1]
        expect(Object.keys(sentMessage).sort()).toEqual(['deliveryId', 'outcome', 'shortId'])
      }
    )

    test('logs websocket failure by deliveryId, never throws, and still triggers push', async () => {
      websocketDispatcher.sendFoodOutcomeByDispatch.mockRejectedValueOnce(new Error('Socket disconnected'))
      const errorSpy = jest.spyOn((service as any).logger, 'error').mockImplementation(() => undefined)

      await expect(
        service.notifyFoodOutcomeByDispatch(deliveryId, courierId, EnumFoodOutcome.RETURNED)
      ).resolves.toBeUndefined()

      expect(offerPushService.foodOutcomeByDispatch).toHaveBeenCalledTimes(1)
      const logged = errorSpy.mock.calls.map((c) => String(c[0])).join('\n')
      expect(logged).toContain(deliveryId)
      expect(logged).toContain('Socket disconnected')
    })

    test('logs courier lookup failure by deliveryId, never throws, and still triggers push', async () => {
      courierRepository.findById.mockRejectedValueOnce(new Error('Courier DB down'))
      const errorSpy = jest.spyOn((service as any).logger, 'error').mockImplementation(() => undefined)

      await expect(
        service.notifyFoodOutcomeByDispatch(deliveryId, courierId, EnumFoodOutcome.NOT_RETURNED)
      ).resolves.toBeUndefined()

      expect(websocketDispatcher.sendFoodOutcomeByDispatch).not.toHaveBeenCalled()
      expect(offerPushService.foodOutcomeByDispatch).toHaveBeenCalledTimes(1)
      const logged = errorSpy.mock.calls.map((c) => String(c[0])).join('\n')
      expect(logged).toContain(deliveryId)
      expect(logged).toContain('Courier DB down')
    })

    test('skips websocket when courier has no userId, still triggers push', async () => {
      courierRepository.findById.mockResolvedValueOnce({ id: courierId, userId: null })

      await service.notifyFoodOutcomeByDispatch(deliveryId, courierId, EnumFoodOutcome.RETURNED)

      expect(websocketDispatcher.sendFoodOutcomeByDispatch).not.toHaveBeenCalled()
      expect(offerPushService.foodOutcomeByDispatch).toHaveBeenCalledTimes(1)
    })
  })

  describe('AC-13: SocketIODispatcher and AblyDispatcher sendFoodOutcomeByDispatch', () => {
    const extraNote = 'SECRET_ADMIN_NOTE_NEVER_LOG_81'
    const extraAdminName = 'Nikos Dispatchakis'
    // Extra fields added at run time prove a logger that stringifies the whole message would leak them.
    const messageWithExtras = {
      deliveryId: 'del-0081-live-msg',
      shortId: 'del-0081',
      outcome: 'RETURNED',
      note: extraNote,
      adminName: extraAdminName,
    } as unknown as FoodOutcomeByDispatchMessage

    // Captures every Nest Logger and console call so a leak on any level is caught.
    function spyAllLogs() {
      const spies: jest.SpyInstance[] = []
      for (const method of ['log', 'warn', 'error', 'debug', 'verbose'] as const) {
        spies.push(jest.spyOn(Logger.prototype, method).mockImplementation(() => undefined))
      }
      for (const method of ['log', 'warn', 'error', 'info', 'debug'] as const) {
        spies.push(jest.spyOn(console, method).mockImplementation(() => undefined))
      }
      return () =>
        spies
          .flatMap((spy) => spy.mock.calls)
          .flat()
          .map((arg) => (typeof arg === 'string' ? arg : inspect(arg, { depth: 10, breakLength: Infinity })))
          .join('\n')
    }

    test('SocketIODispatcher publishes FOOD_OUTCOME_BY_DISPATCH on courier channel and logs only deliveryId', async () => {
      const socketIOService = { publishMessage: jest.fn().mockResolvedValue(undefined) }
      const dispatcher = new SocketIODispatcher(socketIOService as any, {} as any)
      const readLogs = spyAllLogs()

      await dispatcher.sendFoodOutcomeByDispatch('user-courier-81', messageWithExtras)

      expect(socketIOService.publishMessage).toHaveBeenCalledTimes(1)
      expect(socketIOService.publishMessage).toHaveBeenCalledWith(
        courierNotificationChannel('user-courier-81'),
        NotificationEventType.FOOD_OUTCOME_BY_DISPATCH,
        messageWithExtras
      )
      const logged = readLogs()
      expect(logged).toContain(messageWithExtras.deliveryId)
      expect(logged).not.toContain(messageWithExtras.outcome)
      expect(logged).not.toContain(extraNote)
      expect(logged).not.toContain(extraAdminName)
    })

    test('AblyDispatcher publishes FOOD_OUTCOME_BY_DISPATCH on courier channel and logs only deliveryId', async () => {
      const publish = jest.fn().mockResolvedValue(undefined)
      const ablyService = { getChannel: jest.fn().mockReturnValue({ publish }) }
      const dispatcher = new AblyDispatcher(ablyService as any)
      const readLogs = spyAllLogs()

      await dispatcher.sendFoodOutcomeByDispatch('user-courier-81', messageWithExtras)

      expect(ablyService.getChannel).toHaveBeenCalledWith(courierNotificationChannel('user-courier-81'))
      expect(publish).toHaveBeenCalledWith(NotificationEventType.FOOD_OUTCOME_BY_DISPATCH, messageWithExtras)
      const logged = readLogs()
      expect(logged).toContain(messageWithExtras.deliveryId)
      expect(logged).not.toContain(messageWithExtras.outcome)
      expect(logged).not.toContain(extraNote)
      expect(logged).not.toContain(extraAdminName)
    })
  })
})

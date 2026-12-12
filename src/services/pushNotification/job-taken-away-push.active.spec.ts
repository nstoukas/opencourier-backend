import { PUSH_DEFAULT_TTL_SECONDS } from 'src/constants'
import { BullMQService } from 'src/integrations/bullMQ/bullMQ.service'
import { CourierDeviceRepository } from 'src/persistence/repositories/courier-device.repository'
import { CourierRepository } from 'src/persistence/repositories/courier.repository'
import { DeliveryRepository } from 'src/persistence/repositories/delivery.repository'
import { OsrmRoutingService } from 'src/services/osrm/osrm-routing.service'
import { TaskBusService } from 'src/services/taskBus/taskBus.service'
import { NotificationEventType } from 'src/shared-types/notification'
import { OfferPushService } from './offer-push.service'
import { PushNotificationService, PushSendResult } from './pushNotification.service'

// Spec 0070 (AC-1, AC-4, AC-9): JOB_TAKEN_AWAY data-only push payload allow list, push-off guard, and error isolation.
describe('OfferPushService.jobTakenAway / sendJobTakenAway (Spec 0070 AC-1, AC-4, AC-9)', () => {
  let service: OfferPushService
  let mockPushNotificationService: jest.Mocked<PushNotificationService>
  let mockCourierDeviceRepository: jest.Mocked<CourierDeviceRepository>
  let mockDeliveryRepository: jest.Mocked<DeliveryRepository>
  let mockBullMQService: jest.Mocked<BullMQService>
  let mockTaskBusService: jest.Mocked<TaskBusService>
  let mockCourierRepository: jest.Mocked<CourierRepository>
  let mockOsrmRoutingService: jest.Mocked<OsrmRoutingService>

  const riderId = 'courier-taken-1'
  const deliveryId = 'del-taken-1'
  const ALLOWED_PUSH_KEYS = ['deliveryId', 'kind', 'type']

  beforeEach(() => {
    mockPushNotificationService = {
      isEnabled: jest.fn().mockReturnValue(true),
      sendData: jest.fn().mockResolvedValue({ deadTokens: [], failureCodes: [] } as PushSendResult),
    } as unknown as jest.Mocked<PushNotificationService>

    mockCourierDeviceRepository = {
      findTokensForCourier: jest.fn().mockResolvedValue(['tok-phone-1', 'tok-phone-2']),
      deleteByTokens: jest.fn().mockResolvedValue(1),
    } as unknown as jest.Mocked<CourierDeviceRepository>

    mockDeliveryRepository = {
      findOfferCardSourceOrThrow: jest.fn(),
      findById: jest.fn(),
      findOpenGroupMembers: jest.fn().mockResolvedValue([]),
    } as unknown as jest.Mocked<DeliveryRepository>

    mockBullMQService = {
      addJob: jest.fn().mockResolvedValue(undefined),
    } as unknown as jest.Mocked<BullMQService>

    mockTaskBusService = {
      registerTaskHandler: jest.fn(),
    } as unknown as jest.Mocked<TaskBusService>

    mockCourierRepository = {
      getCurrentLocation: jest.fn(),
    } as unknown as jest.Mocked<CourierRepository>

    mockOsrmRoutingService = {
      getRoute: jest.fn(),
    } as unknown as jest.Mocked<OsrmRoutingService>

    service = new OfferPushService(
      mockPushNotificationService,
      mockCourierDeviceRepository,
      mockDeliveryRepository,
      mockBullMQService,
      mockTaskBusService,
      mockCourierRepository,
      mockOsrmRoutingService
    )
  })

  test.each<'REASSIGNED' | 'DISPATCH_STOP'>(['REASSIGNED', 'DISPATCH_STOP'])(
    'sendJobTakenAway sends JOB_TAKEN_AWAY with EXACTLY { type, deliveryId, kind } and no names for kind=%s (AC-4, AC-9)',
    async (kind) => {
      await service.sendJobTakenAway(riderId, deliveryId, kind)

      expect(mockCourierDeviceRepository.findTokensForCourier).toHaveBeenCalledWith(riderId)
      expect(mockPushNotificationService.sendData).toHaveBeenCalledTimes(1)

      const [tokens, data, ttl] = mockPushNotificationService.sendData.mock.calls[0]!
      expect(tokens).toEqual(['tok-phone-1', 'tok-phone-2'])
      expect(ttl).toBe(PUSH_DEFAULT_TTL_SECONDS)

      // Strict allow list: ids and kind code only — never a restaurant name, customer name, rider name, admin note, or eventId.
      expect(Object.keys(data).sort()).toEqual(ALLOWED_PUSH_KEYS)
      expect(data).toEqual({
        type: NotificationEventType.JOB_TAKEN_AWAY,
        deliveryId,
        kind,
      })
      for (const value of Object.values(data)) {
        expect(typeof value).toBe('string')
      }
      // Must not query the delivery table (it never needs names or customer details).
      expect(mockDeliveryRepository.findById).not.toHaveBeenCalled()
      expect(mockDeliveryRepository.findOfferCardSourceOrThrow).not.toHaveBeenCalled()
    }
  )

  test('does nothing without querying device tokens when push is disabled', async () => {
    mockPushNotificationService.isEnabled.mockReturnValue(false)

    await service.sendJobTakenAway(riderId, deliveryId, 'REASSIGNED')
    service.jobTakenAway(riderId, deliveryId, 'DISPATCH_STOP')
    await new Promise((resolve) => setImmediate(resolve))

    expect(mockCourierDeviceRepository.findTokensForCourier).not.toHaveBeenCalled()
    expect(mockPushNotificationService.sendData).not.toHaveBeenCalled()
  })

  test('returns without sending when rider has no registered device tokens', async () => {
    mockCourierDeviceRepository.findTokensForCourier.mockResolvedValueOnce([])

    await service.sendJobTakenAway(riderId, deliveryId, 'REASSIGNED')

    expect(mockPushNotificationService.sendData).not.toHaveBeenCalled()
  })

  test('prunes dead tokens reported by sendData', async () => {
    mockPushNotificationService.sendData.mockResolvedValueOnce({
      deadTokens: ['tok-phone-2'],
      failureCodes: ['messaging/registration-token-not-registered'],
    })

    await service.sendJobTakenAway(riderId, deliveryId, 'REASSIGNED')

    expect(mockCourierDeviceRepository.deleteByTokens).toHaveBeenCalledWith(['tok-phone-2'])
  })

  test('sendJobTakenAway catches sendData and repository errors, logs deliveryId, and never throws', async () => {
    const errorSpy = jest.spyOn((service as any).logger, 'error').mockImplementation(() => undefined)
    mockPushNotificationService.sendData.mockRejectedValueOnce(new Error('FCM timeout'))

    await expect(service.sendJobTakenAway(riderId, deliveryId, 'REASSIGNED')).resolves.toBeUndefined()

    const logged = errorSpy.mock.calls.map((c) => String(c[0])).join('\n')
    expect(logged).toContain(deliveryId)
    expect(logged).toContain('FCM timeout')
  })

  test('jobTakenAway is fire-and-forget: triggers sendJobTakenAway and never throws when underlying push fails', async () => {
    jest.spyOn((service as any).logger, 'error').mockImplementation(() => undefined)
    mockCourierDeviceRepository.findTokensForCourier.mockRejectedValueOnce(new Error('DB connection lost'))

    const returnValue = service.jobTakenAway(riderId, deliveryId, 'DISPATCH_STOP')
    expect(returnValue).toBeUndefined()

    // Let the detached promise settle so an unhandled rejection would surface here.
    await new Promise((resolve) => setImmediate(resolve))
    expect(mockCourierDeviceRepository.findTokensForCourier).toHaveBeenCalledWith(riderId)
    expect(mockPushNotificationService.sendData).not.toHaveBeenCalled()
  })
})

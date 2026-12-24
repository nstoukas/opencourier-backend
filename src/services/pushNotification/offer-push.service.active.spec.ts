import { Logger } from '@nestjs/common'
import { EnumDeliveryStatus, EnumDistanceUnit } from '@prisma/types'
import {
  OfferPushService,
  OFFER_PUSH_TRIP_BUDGET_MS,
  JOB_FINISHED_PUSH_TTL_SECONDS,
} from './offer-push.service'
import { PushNotificationService, PushSendResult } from './pushNotification.service'
import { CourierDeviceRepository } from 'src/persistence/repositories/courier-device.repository'
import { DeliveryRepository } from 'src/persistence/repositories/delivery.repository'
import { BullMQService } from 'src/integrations/bullMQ/bullMQ.service'
import { TaskBusService } from '../taskBus/taskBus.service'
import { CourierRepository } from 'src/persistence/repositories/courier.repository'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { OsrmRoutingService } from 'src/services/osrm/osrm-routing.service'
import { IOsrmRouteInput } from 'src/services/osrm/interfaces/IOsrmRouteInput'
import {
  DispatchStopNoticeMessage,
  FoodOutcomeByDispatchMessage,
  NotificationEventType,
  OfferEndedReason,
  JobEditedMessage,
  JobFinishedByDispatchMessage,
} from 'src/shared-types/notification'
import { OFFER_CARD_PAYLOAD_KEYS, OFFER_ENDED_PUSH_KEYS } from 'src/domains/delivery/offer-card-payload'
import { PUSH_DEFAULT_TTL_SECONDS, OFFER_INSIST_AFTER_SECONDS, CHAT_PUSH_TTL_SECONDS } from '../../constants'

describe('OfferPushService - Spec 0003 AC-2, AC-6, AC-7, AC-10 Push Offers & Insistent Re-send', () => {
  let service: OfferPushService
  let mockPushNotificationService: jest.Mocked<PushNotificationService>
  let mockCourierDeviceRepository: jest.Mocked<CourierDeviceRepository>
  let mockDeliveryRepository: jest.Mocked<DeliveryRepository>
  let mockBullMQService: jest.Mocked<BullMQService>
  let mockTaskBusService: jest.Mocked<TaskBusService>
  let mockCourierRepository: jest.Mocked<CourierRepository>
  let mockOsrmRoutingService: jest.Mocked<OsrmRoutingService>
  let mockConfigDomainService: { instanceConfig: { getTownName: jest.Mock } }

  // Track the registered task handler for 'offer-insist'
  let registeredTaskHandler: (payload: any) => Promise<void>

  const sampleOfferedAt = new Date('2026-10-26T10:00:00.000Z')

  // Distinctive coordinates (row 100): none of their digits may show up in a log line or a push value.
  const RIDER = { latitude: 39.371111, longitude: 22.931111 }
  const PICKUP = { latitude: 39.362222, longitude: 22.942222 }
  const DROPOFF = { latitude: 39.353333, longitude: 22.953333 }
  const COORDINATE_FRAGMENTS = [
    '39.37',
    '39.36',
    '39.35',
    '22.93',
    '22.94',
    '22.95',
    '371111',
    '931111',
    '362222',
    '942222',
    '353333',
    '953333',
  ]

  const createSampleOfferCardSource = (overrides?: Partial<any>) => ({
    delivery: {
      id: 'del-push-1',
      offeredAt: sampleOfferedAt,
      offerExpiresAt: null,
      totalCompensation: 450,
      currencyCode: 'EUR',
      pickupBusinessName: 'Volos Tavern',
      boxSize: 'MEDIUM',
      ...overrides?.delivery,
    },
    // Row 100: the push routes from the pickup and drop off points, so the source carries both.
    pickupLocation: {
      latitude: PICKUP.latitude,
      longitude: PICKUP.longitude,
      ...overrides?.pickupLocation,
    },
    dropoffLocation: {
      area: 'Νεάπολη',
      street: 'Argonafton',
      houseNumber: '15',
      city: 'Volos',
      latitude: DROPOFF.latitude,
      longitude: DROPOFF.longitude,
      ...overrides?.dropoffLocation,
    },
    quote: {
      distance: 1.5,
      distanceUnit: EnumDistanceUnit.KILOMETERS,
      ...overrides?.quote,
    },
  })

  beforeEach(() => {
    mockPushNotificationService = {
      isEnabled: jest.fn().mockReturnValue(true),
      sendData: jest.fn().mockResolvedValue({ deadTokens: [], failureCodes: [] } as PushSendResult),
    } as unknown as jest.Mocked<PushNotificationService>

    mockCourierDeviceRepository = {
      findTokensForCourier: jest.fn().mockResolvedValue(['token-device-a', 'token-device-b']),
      deleteByTokens: jest.fn().mockResolvedValue(1),
    } as unknown as jest.Mocked<CourierDeviceRepository>

    mockDeliveryRepository = {
      findOfferCardSourceOrThrow: jest.fn().mockResolvedValue(createSampleOfferCardSource()),
      findById: jest.fn(),
      findOpenGroupMembers: jest.fn().mockResolvedValue([]),
    } as unknown as jest.Mocked<DeliveryRepository>

    mockBullMQService = {
      addJob: jest.fn().mockResolvedValue(undefined as any),
    } as unknown as jest.Mocked<BullMQService>

    mockTaskBusService = {
      registerTaskHandler: jest.fn().mockImplementation((name, handler) => {
        if (name === 'offer-insist') {
          registeredTaskHandler = handler
        }
      }),
    } as unknown as jest.Mocked<TaskBusService>

    // Row 100: the rider's stored location and the co-op's routing, both answering at once by default:
    // 873 m / 120 s to the restaurant, 1014 m / 150 s on to the customer.
    // Spec 0072: also the rider's language ('el' by default) and the co-op's town name setting ('Βόλος').
    mockCourierRepository = {
      getCurrentLocation: jest.fn().mockResolvedValue(RIDER),
      findLanguage: jest.fn().mockResolvedValue('el'),
    } as unknown as jest.Mocked<CourierRepository>

    mockConfigDomainService = {
      instanceConfig: {
        getTownName: jest.fn().mockResolvedValue('Βόλος'),
      },
    }

    mockOsrmRoutingService = {
      getRoute: jest.fn().mockImplementation(async (input: IOsrmRouteInput) => {
        if (input.fromLocation.latitude === RIDER.latitude) {
          return { distanceMetres: 872.6, durationSeconds: 120, points: [] }
        }
        return { distanceMetres: 1014.2, durationSeconds: 150, points: [] }
      }),
    } as unknown as jest.Mocked<OsrmRoutingService>

    service = new OfferPushService(
      mockPushNotificationService,
      mockCourierDeviceRepository,
      mockDeliveryRepository,
      mockBullMQService,
      mockTaskBusService,
      mockCourierRepository,
      mockOsrmRoutingService,
      mockConfigDomainService as unknown as ConfigDomainService
    )
  })

  test('registers "offer-insist" task handler in constructor', () => {
    expect(mockTaskBusService.registerTaskHandler).toHaveBeenCalledWith('offer-insist', expect.any(Function))
    expect(registeredTaskHandler).toBeDefined()
  })

  describe('Push off (AC-11)', () => {
    test('sendNewOffer returns immediately without querying database when push is disabled', async () => {
      mockPushNotificationService.isEnabled.mockReturnValue(false)

      await service.sendNewOffer('courier-1', 'del-1', false)

      expect(mockCourierDeviceRepository.findTokensForCourier).not.toHaveBeenCalled()
      expect(mockDeliveryRepository.findOfferCardSourceOrThrow).not.toHaveBeenCalled()
      expect(mockPushNotificationService.sendData).not.toHaveBeenCalled()
      expect(mockBullMQService.addJob).not.toHaveBeenCalled()
    })

    test('sendOfferEnded returns immediately without querying database when push is disabled', async () => {
      mockPushNotificationService.isEnabled.mockReturnValue(false)

      await service.sendOfferEnded('courier-1', { deliveryId: 'del-1', reason: 'EXPIRED', offeredAt: null })

      expect(mockCourierDeviceRepository.findTokensForCourier).not.toHaveBeenCalled()
      expect(mockPushNotificationService.sendData).not.toHaveBeenCalled()
    })
  })

  describe('sendNewOffer (AC-2, AC-10 Allow List, Dead Token Deletion)', () => {
    test('returns immediately if rider has no registered device tokens', async () => {
      mockCourierDeviceRepository.findTokensForCourier.mockResolvedValue([])

      await service.sendNewOffer('courier-no-phone', 'del-push-1', false)

      expect(mockDeliveryRepository.findOfferCardSourceOrThrow).not.toHaveBeenCalled()
      expect(mockPushNotificationService.sendData).not.toHaveBeenCalled()
    })

    test('AC-10: payload contains type and exactly the allow listed OFFER_CARD_PAYLOAD_KEYS', async () => {
      await service.sendNewOffer('courier-1', 'del-push-1', false)

      expect(mockPushNotificationService.sendData).toHaveBeenCalledTimes(1)
      const [tokens, data, ttl] = mockPushNotificationService.sendData.mock.calls[0]!

      expect(tokens).toEqual(['token-device-a', 'token-device-b'])
      expect(ttl).toBe(PUSH_DEFAULT_TTL_SECONDS) // 300 s default with no deadline

      // Payload keys must equal 'type' plus OFFER_CARD_PAYLOAD_KEYS
      const dataKeys = Object.keys(data).sort()
      const expectedKeys = ['type', ...OFFER_CARD_PAYLOAD_KEYS].sort()
      expect(dataKeys).toEqual(expectedKeys)

      expect(data.type).toBe(NotificationEventType.NEW_DELIVERY_OFFER)
      expect(data.deliveryId).toBe('del-push-1')
      expect(data.insistent).toBe('')
    })

    test('calculates TTL from remaining seconds when offer has a deadline', async () => {
      const now = new Date()
      const futureDeadline = new Date(now.getTime() + 45 * 1000) // 45 seconds remaining
      mockDeliveryRepository.findOfferCardSourceOrThrow.mockResolvedValue(
        createSampleOfferCardSource({
          delivery: { offerExpiresAt: futureDeadline },
        })
      )

      await service.sendNewOffer('courier-1', 'del-push-1', false)

      const [, , ttl] = mockPushNotificationService.sendData.mock.calls[0]!
      expect(ttl).toBeGreaterThanOrEqual(44)
      expect(ttl).toBeLessThanOrEqual(45)
    })

    test('skips push when offer has already passed its deadline (TTL <= 0)', async () => {
      const pastDeadline = new Date(Date.now() - 5000)
      mockDeliveryRepository.findOfferCardSourceOrThrow.mockResolvedValue(
        createSampleOfferCardSource({
          delivery: { offerExpiresAt: pastDeadline },
        })
      )

      await service.sendNewOffer('courier-1', 'del-push-1', false)

      expect(mockPushNotificationService.sendData).not.toHaveBeenCalled()
      expect(mockBullMQService.addJob).not.toHaveBeenCalled()
    })

    test('AC-1: deletes dead tokens when reported by sendData', async () => {
      mockPushNotificationService.sendData.mockResolvedValue({
        deadTokens: ['token-device-a'],
        failureCodes: ['messaging/invalid-argument'],
      })

      await service.sendNewOffer('courier-1', 'del-push-1', false)

      expect(mockCourierDeviceRepository.deleteByTokens).toHaveBeenCalledWith(['token-device-a'])
    })
  })

  describe('AC-7: Insistent 2-minute re-send job scheduling and execution', () => {
    test('schedules offer-insist job after 120s when offer has no deadline', async () => {
      await service.sendNewOffer('courier-1', 'del-push-1', false)

      expect(mockBullMQService.addJob).toHaveBeenCalledWith(
        'offer-insist',
        {
          deliveryId: 'del-push-1',
          courierId: 'courier-1',
          offeredAt: sampleOfferedAt.toISOString(),
        },
        {
          delay: OFFER_INSIST_AFTER_SECONDS * 1000, // 120,000 ms
          jobId: `offer-insist-del-push-1-${sampleOfferedAt.getTime()}`,
        }
      )
    })

    test('does NOT schedule offer-insist job when offer already has a deadline', async () => {
      const deadline = new Date(Date.now() + 60000)
      mockDeliveryRepository.findOfferCardSourceOrThrow.mockResolvedValue(
        createSampleOfferCardSource({
          delivery: { offerExpiresAt: deadline },
        })
      )

      await service.sendNewOffer('courier-1', 'del-push-1', false)

      expect(mockBullMQService.addJob).not.toHaveBeenCalled()
    })

    test('does NOT schedule offer-insist job when insistent is already true (re-send)', async () => {
      await service.sendNewOffer('courier-1', 'del-push-1', true)

      expect(mockBullMQService.addJob).not.toHaveBeenCalled()
    })

    describe('Stacked offers push (spec 0048, cross check 11, review of row 80, ruling 5)', () => {
      test('sends stack push with offerGroupId and partnerDeliveryId when open group members are found', async () => {
        mockDeliveryRepository.findOfferCardSourceOrThrow.mockResolvedValue(
          createSampleOfferCardSource({
            delivery: {
              offerGroupId: 'grp-stack-1',
              offeredAt: sampleOfferedAt,
            },
          })
        )
        ;(mockDeliveryRepository.findOpenGroupMembers as jest.Mock).mockResolvedValue([
          { id: 'del-push-1' },
          { id: 'del-partner-2' },
        ])

        await service.sendNewOffer('courier-1', 'del-push-1', false)

        expect(mockPushNotificationService.sendData).toHaveBeenCalledWith(
          expect.any(Array),
          expect.objectContaining({
            offerGroupId: 'grp-stack-1',
            partnerDeliveryId: 'del-partner-2',
          }),
          expect.any(Number)
        )
      })

      test('when reading open group members throws an error, does not send push as a single offer (review of row 80, ruling 5)', async () => {
        mockDeliveryRepository.findOfferCardSourceOrThrow.mockResolvedValue(
          createSampleOfferCardSource({
            delivery: {
              offerGroupId: 'grp-stack-1',
              offeredAt: sampleOfferedAt,
            },
          })
        )
        ;(mockDeliveryRepository.findOpenGroupMembers as jest.Mock).mockRejectedValue(
          new Error('DB failure reading group')
        )

        await service.sendNewOffer('courier-1', 'del-push-1', false)

        // Push must NOT be sent as an ordinary single offer
        expect(mockPushNotificationService.sendData).not.toHaveBeenCalled()
      })

      test('when delivery has no partner in group (released/ended), sends as single offer', async () => {
        mockDeliveryRepository.findOfferCardSourceOrThrow.mockResolvedValue(
          createSampleOfferCardSource({
            delivery: {
              offerGroupId: 'grp-stack-1',
              offeredAt: sampleOfferedAt,
            },
          })
        )
        ;(mockDeliveryRepository.findOpenGroupMembers as jest.Mock).mockResolvedValue([{ id: 'del-push-1' }])

        await service.sendNewOffer('courier-1', 'del-push-1', false)

        expect(mockPushNotificationService.sendData).toHaveBeenCalledWith(
          expect.any(Array),
          expect.objectContaining({
            offerGroupId: '',
            partnerDeliveryId: '',
          }),
          expect.any(Number)
        )
      })
    })

    describe('Add on offers push (spec 0048, row 81, cross check 2)', () => {
      const addOnStops = [
        { deliveryId: 'job-held-1', stop: 'PICKUP' },
        { deliveryId: 'del-push-1', stop: 'PICKUP' },
        { deliveryId: 'job-held-1', stop: 'DROPOFF' },
        { deliveryId: 'del-push-1', stop: 'DROPOFF' },
      ]

      test('sends add on push with addOn: "1" and calm: "1" when rider carries food (PICKED_UP), and does not schedule insist', async () => {
        mockDeliveryRepository.findOfferCardSourceOrThrow.mockResolvedValue(
          createSampleOfferCardSource({
            delivery: {
              id: 'del-push-1',
              status: EnumDeliveryStatus.ASSIGNING_COURIER,
              matchedCourierId: 'courier-1',
              offerGroupId: null,
              stopSequence: addOnStops,
              offeredAt: sampleOfferedAt,
              offerExpiresAt: null,
            },
          })
        )
        // Held job is PICKED_UP (carrying food)
        mockDeliveryRepository.findById.mockResolvedValue({
          id: 'job-held-1',
          courierId: 'courier-1',
          status: EnumDeliveryStatus.PICKED_UP,
        } as any)

        await service.sendNewOffer('courier-1', 'del-push-1', false)

        expect(mockPushNotificationService.sendData).toHaveBeenCalledWith(
          expect.any(Array),
          expect.objectContaining({
            addOn: '1',
            calm: '1',
          }),
          expect.any(Number)
        )
        // Insistent re-send is NOT scheduled for a calm add on
        expect(mockBullMQService.addJob).not.toHaveBeenCalled()
      })

      test('when rider is not carrying food (ACCEPTED), sends addOn: "1" and calm: "" and schedules insist if no deadline', async () => {
        mockDeliveryRepository.findOfferCardSourceOrThrow.mockResolvedValue(
          createSampleOfferCardSource({
            delivery: {
              id: 'del-push-1',
              status: EnumDeliveryStatus.ASSIGNING_COURIER,
              matchedCourierId: 'courier-1',
              offerGroupId: null,
              stopSequence: addOnStops,
              offeredAt: sampleOfferedAt,
              offerExpiresAt: null,
            },
          })
        )
        // Held job is ACCEPTED (before pickup, not carrying food)
        mockDeliveryRepository.findById.mockResolvedValue({
          id: 'job-held-1',
          courierId: 'courier-1',
          status: EnumDeliveryStatus.ACCEPTED,
        } as any)

        await service.sendNewOffer('courier-1', 'del-push-1', false)

        expect(mockPushNotificationService.sendData).toHaveBeenCalledWith(
          expect.any(Array),
          expect.objectContaining({
            addOn: '1',
            calm: '',
          }),
          expect.any(Number)
        )
        // Non-calm offer without deadline schedules insist
        expect(mockBullMQService.addJob).toHaveBeenCalledWith(
          'offer-insist',
          expect.any(Object),
          expect.objectContaining({ delay: 120000 })
        )
      })

      test('insistent re-send does not send if add on is calm', async () => {
        mockDeliveryRepository.findOfferCardSourceOrThrow.mockResolvedValue(
          createSampleOfferCardSource({
            delivery: {
              id: 'del-push-1',
              status: EnumDeliveryStatus.ASSIGNING_COURIER,
              matchedCourierId: 'courier-1',
              offerGroupId: null,
              stopSequence: addOnStops,
              offeredAt: sampleOfferedAt,
            },
          })
        )
        mockDeliveryRepository.findById.mockResolvedValue({
          id: 'job-held-1',
          courierId: 'courier-1',
          status: EnumDeliveryStatus.ON_THE_WAY,
        } as any)

        // Calling with insistent = true
        await service.sendNewOffer('courier-1', 'del-push-1', true)

        expect(mockPushNotificationService.sendData).not.toHaveBeenCalled()
      })
    })

    describe('handleOfferInsistJob', () => {
      const validPayload = {
        deliveryId: 'del-push-1',
        courierId: 'courier-1',
        offeredAt: sampleOfferedAt.toISOString(),
      }

      test('re-sends offer with insistent: "1" when offer is still open with no deadline', async () => {
        // Delivery still ASSIGNING_COURIER, same courier, courierId null (unclaimed), same offeredAt, no deadline
        mockDeliveryRepository.findById.mockResolvedValue({
          id: 'del-push-1',
          status: EnumDeliveryStatus.ASSIGNING_COURIER,
          matchedCourierId: 'courier-1',
          courierId: null,
          offeredAt: sampleOfferedAt,
          offerExpiresAt: null,
        } as any)

        await registeredTaskHandler(validPayload)

        expect(mockPushNotificationService.sendData).toHaveBeenCalledTimes(1)
        const [, data] = mockPushNotificationService.sendData.mock.calls[0]!
        expect(data.insistent).toBe('1')
      })

      test('sends nothing if offer was answered (courierId set or status changed)', async () => {
        // Offer was accepted by the rider
        mockDeliveryRepository.findById.mockResolvedValue({
          id: 'del-push-1',
          status: EnumDeliveryStatus.ACCEPTED,
          matchedCourierId: 'courier-1',
          courierId: 'courier-1',
          offeredAt: sampleOfferedAt,
          offerExpiresAt: null,
        } as any)

        await registeredTaskHandler(validPayload)

        expect(mockPushNotificationService.sendData).not.toHaveBeenCalled()
      })

      test('sends nothing if offer was moved to another courier', async () => {
        mockDeliveryRepository.findById.mockResolvedValue({
          id: 'del-push-1',
          status: EnumDeliveryStatus.ASSIGNING_COURIER,
          matchedCourierId: 'courier-other-2',
          courierId: null,
          offeredAt: sampleOfferedAt,
          offerExpiresAt: null,
        } as any)

        await registeredTaskHandler(validPayload)

        expect(mockPushNotificationService.sendData).not.toHaveBeenCalled()
      })

      test('sends nothing if offer was given a deadline meanwhile', async () => {
        mockDeliveryRepository.findById.mockResolvedValue({
          id: 'del-push-1',
          status: EnumDeliveryStatus.ASSIGNING_COURIER,
          matchedCourierId: 'courier-1',
          courierId: null,
          offeredAt: sampleOfferedAt,
          offerExpiresAt: new Date(Date.now() + 30000),
        } as any)

        await registeredTaskHandler(validPayload)

        expect(mockPushNotificationService.sendData).not.toHaveBeenCalled()
      })

      test('sends nothing if offeredAt does not match (different offer cycle)', async () => {
        mockDeliveryRepository.findById.mockResolvedValue({
          id: 'del-push-1',
          status: EnumDeliveryStatus.ASSIGNING_COURIER,
          matchedCourierId: 'courier-1',
          courierId: null,
          offeredAt: new Date('2026-10-26T10:05:00.000Z'), // later re-offer
          offerExpiresAt: null,
        } as any)

        await registeredTaskHandler(validPayload)

        expect(mockPushNotificationService.sendData).not.toHaveBeenCalled()
      })

      test('ignores job with invalid offeredAt timestamp', async () => {
        await registeredTaskHandler({
          deliveryId: 'del-push-1',
          courierId: 'courier-1',
          offeredAt: 'not-a-valid-date',
        })

        expect(mockDeliveryRepository.findById).not.toHaveBeenCalled()
        expect(mockPushNotificationService.sendData).not.toHaveBeenCalled()
      })

      test('a failing lookup rejects so BullMQ can retry the insist job', async () => {
        const sensitiveError = new Error('FATAL: connection timeout on SELECT * FROM "Delivery"')
        sensitiveError.name = 'PrismaClientKnownRequestError'
        mockDeliveryRepository.findById.mockRejectedValue(sensitiveError)

        await expect(registeredTaskHandler(validPayload)).rejects.toThrow(sensitiveError)
        // Does not send push
        expect(mockPushNotificationService.sendData).not.toHaveBeenCalled()
      })

      test('a failing lookup with non-Error rejects and sends nothing', async () => {
        mockDeliveryRepository.findById.mockRejectedValue('network timeout string')

        await expect(registeredTaskHandler(validPayload)).rejects.toBe('network timeout string')
        expect(mockPushNotificationService.sendData).not.toHaveBeenCalled()
      })

      test('handleOfferInsistJob run twice while offer remains open re-sends offer without error', async () => {
        mockDeliveryRepository.findById.mockResolvedValue({
          id: 'del-push-1',
          status: EnumDeliveryStatus.ASSIGNING_COURIER,
          matchedCourierId: 'courier-1',
          courierId: null,
          offeredAt: sampleOfferedAt,
          offerExpiresAt: null,
        } as any)

        await registeredTaskHandler(validPayload)
        await registeredTaskHandler(validPayload)

        expect(mockPushNotificationService.sendData).toHaveBeenCalledTimes(2)
      })
    })
  })

  describe('sendOfferEnded (AC-6)', () => {
    test('sends OFFER_ENDED data message with deliveryId and reason to all devices with 300s TTL', async () => {
      await service.sendOfferEnded('courier-1', {
        deliveryId: 'del-push-1',
        reason: 'EXPIRED',
        offeredAt: '2026-10-26T10:00:00.000Z',
      })

      expect(mockPushNotificationService.sendData).toHaveBeenCalledWith(
        ['token-device-a', 'token-device-b'],
        {
          type: NotificationEventType.OFFER_ENDED,
          deliveryId: 'del-push-1',
          reason: 'EXPIRED',
          offeredAt: '2026-10-26T10:00:00.000Z',
        },
        PUSH_DEFAULT_TTL_SECONDS
      )
    })

    test('sends OFFER_ENDED data message with empty string offeredAt when offeredAt is null', async () => {
      await service.sendOfferEnded('courier-1', {
        deliveryId: 'del-push-1',
        reason: 'EXPIRED',
        offeredAt: null,
      })

      expect(mockPushNotificationService.sendData).toHaveBeenCalledWith(
        ['token-device-a', 'token-device-b'],
        {
          type: NotificationEventType.OFFER_ENDED,
          deliveryId: 'del-push-1',
          reason: 'EXPIRED',
          offeredAt: '',
        },
        PUSH_DEFAULT_TTL_SECONDS
      )
    })

    test('prunes dead tokens when reported by sendOfferEnded', async () => {
      mockPushNotificationService.sendData.mockResolvedValue({
        deadTokens: ['token-device-b'],
        failureCodes: [],
      })

      await service.sendOfferEnded('courier-1', {
        deliveryId: 'del-push-1',
        reason: 'OFFLINE',
        offeredAt: null,
      })

      expect(mockCourierDeviceRepository.deleteByTokens).toHaveBeenCalledWith(['token-device-b'])
    })

    test('row 190: every key of sendOfferEnded data except type matches OFFER_ENDED_PUSH_KEYS in order', async () => {
      await service.sendOfferEnded('courier-1', {
        deliveryId: 'del-push-190',
        reason: 'WITHDRAWN',
        offeredAt: '2026-12-03T00:10:00.000Z',
      })

      expect(mockPushNotificationService.sendData).toHaveBeenCalledTimes(1)
      const [, data] = mockPushNotificationService.sendData.mock.calls[0]!

      const keys = Object.keys(data)
      expect(keys[0]).toBe('type')
      const payloadKeys = keys.slice(1)

      // Every key sent (except type) must be in OFFER_ENDED_PUSH_KEYS, and every key of the list must be sent.
      for (const key of payloadKeys) {
        expect(OFFER_ENDED_PUSH_KEYS).toContain(key)
      }
      for (const key of OFFER_ENDED_PUSH_KEYS) {
        expect(payloadKeys).toContain(key)
      }
      // Exact key order: `type` first, followed by OFFER_ENDED_PUSH_KEYS in list order.
      expect(keys).toEqual(['type', ...OFFER_ENDED_PUSH_KEYS])
      // Every FCM data value must be a string.
      for (const value of Object.values(data)) {
        expect(typeof value).toBe('string')
      }
    })

    test('row 190: when offeredAt is null, data still has every key from OFFER_ENDED_PUSH_KEYS with offeredAt as ""', async () => {
      await service.sendOfferEnded('courier-1', {
        deliveryId: 'del-push-190-null',
        reason: 'ANSWERED',
        offeredAt: null,
      })

      expect(mockPushNotificationService.sendData).toHaveBeenCalledTimes(1)
      const [, data] = mockPushNotificationService.sendData.mock.calls[0]!

      expect(data).toEqual({
        type: 'OFFER_ENDED',
        deliveryId: 'del-push-190-null',
        reason: 'ANSWERED',
        offeredAt: '',
      })
      expect(Object.keys(data)).toEqual(['type', ...OFFER_ENDED_PUSH_KEYS])
      expect(typeof data.offeredAt).toBe('string')
    })

    test.each<OfferEndedReason>(['EXPIRED', 'OFFLINE', 'MOVED', 'STOPPED', 'ANSWERED', 'WITHDRAWN'])(
      'row 190: push payload shape is unchanged for reason %s',
      async (reason) => {
        await service.sendOfferEnded('courier-1', {
          deliveryId: 'del-push-reason',
          reason,
          offeredAt: '2026-12-03T00:15:00.000Z',
        })

        expect(mockPushNotificationService.sendData).toHaveBeenCalledWith(
          ['token-device-a', 'token-device-b'],
          {
            type: 'OFFER_ENDED',
            deliveryId: 'del-push-reason',
            reason,
            offeredAt: '2026-12-03T00:15:00.000Z',
          },
          PUSH_DEFAULT_TTL_SECONDS
        )
        const [, data] = mockPushNotificationService.sendData.mock.calls[0]!
        expect(Object.keys(data)).toEqual(['type', 'deliveryId', 'reason', 'offeredAt'])
      }
    )

    test('row 190: extra unexpected fields on the message object are never copied into the push data', async () => {
      // Simulate a caller passing an object with extra fields at runtime; only OFFER_ENDED_PUSH_KEYS may travel.
      const messageWithExtra = {
        deliveryId: 'del-push-extra',
        reason: 'EXPIRED' as const,
        offeredAt: '2026-12-03T00:20:00.000Z',
        customerName: 'Secret Name',
        extraField: 'should-not-appear',
      }

      await service.sendOfferEnded('courier-1', messageWithExtra)

      const [, data] = mockPushNotificationService.sendData.mock.calls[0]!
      expect(Object.keys(data)).toEqual(['type', ...OFFER_ENDED_PUSH_KEYS])
      expect(data).not.toHaveProperty('customerName')
      expect(data).not.toHaveProperty('extraField')
    })

    test('returns without sending when courier has no registered device tokens', async () => {
      mockCourierDeviceRepository.findTokensForCourier.mockResolvedValueOnce([])

      await service.sendOfferEnded('courier-no-phone', {
        deliveryId: 'del-push-1',
        reason: 'EXPIRED',
        offeredAt: null,
      })

      expect(mockPushNotificationService.sendData).not.toHaveBeenCalled()
    })

    test('catches sendData failure, logs deliveryId, and never throws', async () => {
      mockPushNotificationService.sendData.mockRejectedValueOnce(new Error('FCM unreachable'))
      const errorSpy = jest.spyOn((service as any).logger, 'error').mockImplementation(() => undefined)

      await expect(
        service.sendOfferEnded('courier-1', {
          deliveryId: 'del-push-err-190',
          reason: 'WITHDRAWN',
          offeredAt: null,
        })
      ).resolves.toBeUndefined()

      const logged = errorSpy.mock.calls.map((c) => String(c[0])).join('\n')
      expect(logged).toContain('del-push-err-190')
      expect(logged).toContain('FCM unreachable')
    })
  })

  describe('Fire and forget methods (newOffer & offerEnded never throw)', () => {
    test('newOffer swallows rejections without crashing', async () => {
      mockDeliveryRepository.findOfferCardSourceOrThrow.mockRejectedValue(new Error('DB crashed'))

      expect(() => service.newOffer('courier-1', 'del-1')).not.toThrow()
    })

    test('offerEnded swallows rejections without crashing', async () => {
      mockCourierDeviceRepository.findTokensForCourier.mockRejectedValue(new Error('Redis crashed'))

      expect(() =>
        service.offerEnded('courier-1', { deliveryId: 'del-1', reason: 'MOVED', offeredAt: null })
      ).not.toThrow()
    })

    test('jobCancelled swallows rejections without crashing', async () => {
      mockCourierDeviceRepository.findTokensForCourier.mockRejectedValue(new Error('Push crashed'))

      expect(() => service.jobCancelled('courier-1', 'del-1')).not.toThrow()
    })
  })

  describe('sendJobCancelled (Spec 0015 AC-7)', () => {
    test('sends JOB_CANCELLED data message with deliveryId to all devices with 300s TTL', async () => {
      await service.sendJobCancelled('courier-1', 'del-push-1')

      expect(mockPushNotificationService.sendData).toHaveBeenCalledWith(
        ['token-device-a', 'token-device-b'],
        {
          type: NotificationEventType.JOB_CANCELLED,
          deliveryId: 'del-push-1',
        },
        PUSH_DEFAULT_TTL_SECONDS
      )
    })

    test('row 377: says the rider left the job themselves, only when they did', async () => {
      await service.sendJobCancelled('courier-1', 'del-left', true)
      await service.sendJobCancelled('courier-1', 'del-other', false)

      expect(mockPushNotificationService.sendData.mock.calls.map((call) => call[1])).toEqual([
        { type: NotificationEventType.JOB_CANCELLED, deliveryId: 'del-left', leftSplit: 'true' },
        { type: NotificationEventType.JOB_CANCELLED, deliveryId: 'del-other' },
      ])
    })

    test('row 377: jobCancelled hands leftSplit on to the send', async () => {
      const send = jest.spyOn(service, 'sendJobCancelled').mockResolvedValue(undefined)

      service.jobCancelled('courier-1', 'del-left', true)
      service.jobCancelled('courier-1', 'del-other')

      expect(send.mock.calls).toEqual([
        ['courier-1', 'del-left', true],
        ['courier-1', 'del-other', false],
      ])
    })

    test('returns immediately without sending when push is disabled', async () => {
      mockPushNotificationService.isEnabled.mockReturnValue(false)

      await service.sendJobCancelled('courier-1', 'del-push-1')

      expect(mockCourierDeviceRepository.findTokensForCourier).not.toHaveBeenCalled()
      expect(mockPushNotificationService.sendData).not.toHaveBeenCalled()
    })

    it('returns without sending when courier has no push tokens registered', async () => {
      mockCourierDeviceRepository.findTokensForCourier.mockResolvedValueOnce([])

      await service.sendJobCancelled('courier-1', 'del-push-1')

      expect(mockPushNotificationService.sendData).not.toHaveBeenCalled()
    })

    test('prunes dead tokens when reported by sendJobCancelled', async () => {
      mockPushNotificationService.sendData.mockResolvedValue({
        deadTokens: ['token-device-a'],
        failureCodes: [],
      })

      await service.sendJobCancelled('courier-1', 'del-push-1')

      expect(mockCourierDeviceRepository.deleteByTokens).toHaveBeenCalledWith(['token-device-a'])
    })
  })

  describe('jobReadyUpdated / sendJobReadyUpdated (Spec 0023 AC-6)', () => {
    const delayMessage = {
      deliveryId: 'del-push-1',
      restaurantName: 'R73 Kitchen',
      readyAt: '2026-11-03T12:18:00.000Z',
      foodReadyAt: null,
      delayMinutes: 10,
    }

    test('sends JOB_READY_UPDATED with the same fields as strings, null as empty, to every device with the default TTL', async () => {
      await service.sendJobReadyUpdated('courier-1', delayMessage)

      expect(mockCourierDeviceRepository.findTokensForCourier).toHaveBeenCalledWith('courier-1')
      expect(mockPushNotificationService.sendData).toHaveBeenCalledWith(
        ['token-device-a', 'token-device-b'],
        {
          type: NotificationEventType.JOB_READY_UPDATED,
          deliveryId: 'del-push-1',
          restaurantName: 'R73 Kitchen',
          readyAt: '2026-11-03T12:18:00.000Z',
          foodReadyAt: '',
          delayMinutes: '10',
        },
        PUSH_DEFAULT_TTL_SECONDS
      )
    })

    test('food ready: foodReadyAt as its ISO string and delayMinutes empty', async () => {
      await service.sendJobReadyUpdated('courier-1', {
        ...delayMessage,
        foodReadyAt: '2026-11-03T12:10:00.000Z',
        delayMinutes: null,
      })

      const data = mockPushNotificationService.sendData.mock.calls[0]?.[1]
      expect(data).toEqual(
        expect.objectContaining({
          foodReadyAt: '2026-11-03T12:10:00.000Z',
          delayMinutes: '',
        })
      )
      // Every value a data push carries is a string.
      for (const value of Object.values(data ?? {})) expect(typeof value).toBe('string')
    })

    test('an order with no readyAt sends readyAt as empty', async () => {
      await service.sendJobReadyUpdated('courier-1', { ...delayMessage, readyAt: null })

      expect(mockPushNotificationService.sendData.mock.calls[0]?.[1]).toEqual(expect.objectContaining({ readyAt: '' }))
    })

    test('push off: nothing read and nothing sent (both entry points)', async () => {
      mockPushNotificationService.isEnabled.mockReturnValue(false)

      service.jobReadyUpdated('courier-1', delayMessage)
      await service.sendJobReadyUpdated('courier-1', delayMessage)

      expect(mockCourierDeviceRepository.findTokensForCourier).not.toHaveBeenCalled()
      expect(mockPushNotificationService.sendData).not.toHaveBeenCalled()
    })

    test('no registered device: nothing sent', async () => {
      mockCourierDeviceRepository.findTokensForCourier.mockResolvedValueOnce([])

      await service.sendJobReadyUpdated('courier-1', delayMessage)

      expect(mockPushNotificationService.sendData).not.toHaveBeenCalled()
    })

    test('jobReadyUpdated starts the send and swallows a failure without throwing', async () => {
      mockCourierDeviceRepository.findTokensForCourier.mockRejectedValue(new Error('Push crashed'))
      jest.spyOn((service as any).logger, 'error').mockImplementation(() => undefined)

      expect(() => service.jobReadyUpdated('courier-1', delayMessage)).not.toThrow()
      await new Promise((resolve) => setImmediate(resolve))
      expect(mockCourierDeviceRepository.findTokensForCourier).toHaveBeenCalledWith('courier-1')
    })

    test('a failed send is logged by delivery id, never by the restaurant name', async () => {
      mockPushNotificationService.sendData.mockRejectedValue(new Error('FCM down'))
      const errorSpy = jest.spyOn((service as any).logger, 'error').mockImplementation(() => undefined)

      await expect(service.sendJobReadyUpdated('courier-1', delayMessage)).resolves.toBeUndefined()

      const logged = errorSpy.mock.calls.map((call) => String(call[0])).join('\n')
      expect(logged).toContain('del-push-1')
      expect(logged).not.toContain('R73 Kitchen')
    })

    test('dead tokens reported by the send are pruned', async () => {
      mockPushNotificationService.sendData.mockResolvedValue({ deadTokens: ['token-device-b'], failureCodes: [] })

      await service.sendJobReadyUpdated('courier-1', delayMessage)

      expect(mockCourierDeviceRepository.deleteByTokens).toHaveBeenCalledWith(['token-device-b'])
    })
  })

  describe('jobEdited / sendJobEdited (Row 164)', () => {
    const editedMessage: JobEditedMessage = {
      deliveryId: 'del-push-164',
      restaurantName: 'Nosh Tavern',
      changed: ['NOTES', 'TIMES'],
      editedAt: '2026-11-25T14:00:00.000Z',
    }

    test('sends JOB_EDITED with changed joined by comma and editedAt as string with default TTL', async () => {
      await service.sendJobEdited('courier-1', editedMessage)

      expect(mockCourierDeviceRepository.findTokensForCourier).toHaveBeenCalledWith('courier-1')
      expect(mockPushNotificationService.sendData).toHaveBeenCalledWith(
        ['token-device-a', 'token-device-b'],
        {
          type: NotificationEventType.JOB_EDITED,
          deliveryId: 'del-push-164',
          restaurantName: 'Nosh Tavern',
          changed: 'NOTES,TIMES',
          editedAt: '2026-11-25T14:00:00.000Z',
        },
        PUSH_DEFAULT_TTL_SECONDS
      )

      const payload = mockPushNotificationService.sendData.mock.calls[0]![1]
      expect(Object.keys(payload).sort()).toEqual(['changed', 'deliveryId', 'editedAt', 'restaurantName', 'type'])
      for (const val of Object.values(payload)) {
        expect(typeof val).toBe('string')
      }
    })

    test('sends single changed field without comma', async () => {
      await service.sendJobEdited('courier-1', {
        ...editedMessage,
        changed: ['NOTES'],
      })

      const payload = mockPushNotificationService.sendData.mock.calls[0]![1]
      expect(payload.changed).toBe('NOTES')
    })

    test('push disabled: returns immediately without reading tokens or sending', async () => {
      mockPushNotificationService.isEnabled.mockReturnValue(false)

      service.jobEdited('courier-1', editedMessage)
      await service.sendJobEdited('courier-1', editedMessage)

      expect(mockCourierDeviceRepository.findTokensForCourier).not.toHaveBeenCalled()
      expect(mockPushNotificationService.sendData).not.toHaveBeenCalled()
    })

    test('no registered tokens: returns without sending', async () => {
      mockCourierDeviceRepository.findTokensForCourier.mockResolvedValueOnce([])

      await service.sendJobEdited('courier-1', editedMessage)

      expect(mockPushNotificationService.sendData).not.toHaveBeenCalled()
    })

    test('jobEdited starts send and swallows rejections without throwing', async () => {
      mockCourierDeviceRepository.findTokensForCourier.mockRejectedValue(new Error('Device repo timeout'))
      jest.spyOn((service as any).logger, 'error').mockImplementation(() => undefined)

      expect(() => service.jobEdited('courier-1', editedMessage)).not.toThrow()
      await new Promise((resolve) => setImmediate(resolve))
      expect(mockCourierDeviceRepository.findTokensForCourier).toHaveBeenCalledWith('courier-1')
    })

    test('failed send is logged by delivery id, never whole restaurant name or notes', async () => {
      mockPushNotificationService.sendData.mockRejectedValue(new Error('FCM unreachable'))
      const errorSpy = jest.spyOn((service as any).logger, 'error').mockImplementation(() => undefined)

      await expect(service.sendJobEdited('courier-1', editedMessage)).resolves.toBeUndefined()

      const logged = errorSpy.mock.calls.map((call) => String(call[0])).join('\n')
      expect(logged).toContain('del-push-164')
      expect(logged).toContain('FCM unreachable')
    })

    test('dead tokens returned by sendData are pruned', async () => {
      mockPushNotificationService.sendData.mockResolvedValue({
        deadTokens: ['token-device-a'],
        failureCodes: [],
      })

      await service.sendJobEdited('courier-1', editedMessage)

      expect(mockCourierDeviceRepository.deleteByTokens).toHaveBeenCalledWith(['token-device-a'])
    })
  })

  describe('Row 100: the offer push carries the card trip (spec 0019 AC-1, decisions 100.1, 100.2)', () => {
    // Every Nest logger call made while a test runs (the service's own and offerTripFor's), so value 5
    // can be checked: no log line may carry a coordinate.
    let loggedArgs: unknown[][]

    beforeEach(() => {
      loggedArgs = []
      for (const method of ['log', 'warn', 'error', 'debug', 'verbose'] as const) {
        jest.spyOn(Logger.prototype, method).mockImplementation((...args: unknown[]) => {
          loggedArgs.push(args)
        })
        jest.spyOn(Logger, method).mockImplementation((...args: unknown[]) => {
          loggedArgs.push(args)
        })
      }
    })

    afterEach(() => {
      jest.useRealTimers()
      jest.restoreAllMocks()
    })

    const sentData = (): Record<string, string> => {
      expect(mockPushNotificationService.sendData).toHaveBeenCalledTimes(1)
      return mockPushNotificationService.sendData.mock.calls[0]![1]
    }

    const expectNoCoordinateIn = (texts: string[]) => {
      for (const text of texts) {
        for (const fragment of COORDINATE_FRAGMENTS) {
          expect(text).not.toContain(fragment)
        }
      }
    }

    const expectNoCoordinateLogged = () => {
      const texts = loggedArgs.flat().map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg) ?? String(arg)))
      expectNoCoordinateIn(texts)
    }

    // A route mock that fails the named leg(s) with an error naming the coordinates, as a real OSRM
    // error carrying its request URL would.
    const failLegs = (legs: { riderLeg?: boolean; customerLeg?: boolean }) =>
      mockOsrmRoutingService.getRoute.mockImplementation(async (input: IOsrmRouteInput) => {
        const isRiderLeg = input.fromLocation.latitude === RIDER.latitude
        const where = `${input.fromLocation.longitude},${input.fromLocation.latitude};${input.toLocation.longitude},${input.toLocation.latitude}`
        if (isRiderLeg && legs.riderLeg) throw new Error(`OSRM failed for /route/v1/driving/${where}`)
        if (!isRiderLeg && legs.customerLeg) throw new Error(`OSRM failed for /route/v1/driving/${where}`)
        return isRiderLeg
          ? { distanceMetres: 872.6, durationSeconds: 120, points: [] }
          : { distanceMetres: 1014.2, durationSeconds: 150, points: [] }
      })

    test('the budget is 1500 ms (decision 100.1)', () => {
      expect(OFFER_PUSH_TRIP_BUDGET_MS).toBe(1500)
    })

    test('works the trip out from the rider stored location, the pickup and drop off, through OSRM', async () => {
      await service.sendNewOffer('courier-1', 'del-push-1', false)

      expect(mockCourierRepository.getCurrentLocation).toHaveBeenCalledWith('courier-1')
      expect(mockOsrmRoutingService.getRoute).toHaveBeenCalledTimes(2)
      expect(mockOsrmRoutingService.getRoute).toHaveBeenCalledWith({
        fromLocation: expect.objectContaining(RIDER),
        toLocation: expect.objectContaining(PICKUP),
      })
      expect(mockOsrmRoutingService.getRoute).toHaveBeenCalledWith({
        fromLocation: expect.objectContaining(PICKUP),
        toLocation: expect.objectContaining(DROPOFF),
      })
    })

    test('the FCM data carries the trip as whole-number text, with minutes for both legs, and the quote distanceKm', async () => {
      await service.sendNewOffer('courier-1', 'del-push-1', false)

      const data = sentData()
      expect(data.toPickupMetres).toBe('873')
      expect(data.toDropoffMetres).toBe('1014')
      // ceil((120 + 150) / 60) = 5
      expect(data.minutes).toBe('5')
      // The quote's figure stays for apps older than row 100.
      expect(data.distanceKm).toBe('1.5')
      expect(Object.keys(data).sort()).toEqual(['type', ...OFFER_CARD_PAYLOAD_KEYS].sort())
    })

    test('the insistent re-send carries the trip too', async () => {
      await service.sendNewOffer('courier-1', 'del-push-1', true)

      const data = sentData()
      expect(data.insistent).toBe('1')
      expect(data.toPickupMetres).toBe('873')
      expect(data.toDropoffMetres).toBe('1014')
      expect(data.minutes).toBe('5')
    })

    test('value 5: no push value holds a coordinate of the rider, the restaurant or the customer', async () => {
      await service.sendNewOffer('courier-1', 'del-push-1', false)

      expectNoCoordinateIn(Object.values(sentData()))
    })

    describe('the 1.5 s budget (fake timers)', () => {
      // The installed Jest (29) has advanceTimersByTimeAsync, which moves the fake clock and lets the
      // promises waiting on it run, but this repo's @types/jest (26) does not declare it, so it is
      // reached through a small typed view of the jest object.
      const advanceTimersByTimeAsync = (ms: number) =>
        (jest as unknown as { advanceTimersByTimeAsync(ms: number): Promise<void> }).advanceTimersByTimeAsync(ms)

      beforeEach(() => {
        jest.useFakeTimers()
      })

      test('routing hanging: the push goes at 1.5 s, not before, with all three figures empty', async () => {
        mockOsrmRoutingService.getRoute.mockImplementation(() => new Promise(() => {}))

        const done = service.sendNewOffer('courier-1', 'del-push-1', false)

        await advanceTimersByTimeAsync(OFFER_PUSH_TRIP_BUDGET_MS - 1)
        expect(mockPushNotificationService.sendData).not.toHaveBeenCalled()

        await advanceTimersByTimeAsync(1)
        const data = sentData()
        expect(data.toPickupMetres).toBe('')
        expect(data.toDropoffMetres).toBe('')
        expect(data.minutes).toBe('')
        // What the card shows without the trip still goes, using the stored area (spec 0072), never the street.
        expect(data.payTotal).toBe('450')
        expect(data.restaurantName).toBe('Volos Tavern')
        expect(data.dropoffArea).toBe('Νεάπολη')

        await expect(done).resolves.toBeUndefined()
      })

      test('the location lookup hanging: the push still goes at 1.5 s with the figures empty', async () => {
        mockCourierRepository.getCurrentLocation.mockImplementation(() => new Promise(() => {}))

        const done = service.sendNewOffer('courier-1', 'del-push-1', false)

        await advanceTimersByTimeAsync(OFFER_PUSH_TRIP_BUDGET_MS)
        const data = sentData()
        expect(data.toPickupMetres).toBe('')
        expect(data.toDropoffMetres).toBe('')
        expect(data.minutes).toBe('')
        await expect(done).resolves.toBeUndefined()
      })

      test('routing answering fast: the push goes without waiting and leaves no timer pending', async () => {
        await service.sendNewOffer('courier-1', 'del-push-1', false)

        const data = sentData()
        expect(data.toPickupMetres).toBe('873')
        expect(data.minutes).toBe('5')
        expect(jest.getTimerCount()).toBe(0)
      })
    })

    describe('routing or location failing: the push still goes with what is known', () => {
      test('the rider leg failing: to the restaurant empty, on to the customer shown, minutes empty', async () => {
        failLegs({ riderLeg: true })

        await expect(service.sendNewOffer('courier-1', 'del-push-1', false)).resolves.toBeUndefined()

        const data = sentData()
        expect(data.toPickupMetres).toBe('')
        expect(data.toDropoffMetres).toBe('1014')
        expect(data.minutes).toBe('')
        // The unknown leg is logged (by delivery id), so the check below looks at a real log line.
        expect(loggedArgs.length).toBeGreaterThan(0)
        expectNoCoordinateLogged()
      })

      test('the customer leg failing: to the restaurant shown, on to the customer empty, minutes empty', async () => {
        failLegs({ customerLeg: true })

        await expect(service.sendNewOffer('courier-1', 'del-push-1', false)).resolves.toBeUndefined()

        const data = sentData()
        expect(data.toPickupMetres).toBe('873')
        expect(data.toDropoffMetres).toBe('')
        expect(data.minutes).toBe('')
        // The unknown leg is logged (by delivery id), so the check below looks at a real log line.
        expect(loggedArgs.length).toBeGreaterThan(0)
        expectNoCoordinateLogged()
      })

      test('routing failing on both legs: all three figures empty, the push still goes', async () => {
        failLegs({ riderLeg: true, customerLeg: true })

        await expect(service.sendNewOffer('courier-1', 'del-push-1', false)).resolves.toBeUndefined()

        const data = sentData()
        expect(data.toPickupMetres).toBe('')
        expect(data.toDropoffMetres).toBe('')
        expect(data.minutes).toBe('')
        expect(data.distanceKm).toBe('1.5')
        expectNoCoordinateLogged()
      })

      test('the location lookup rejecting: the rider leg is unknown, the customer leg still shows, minutes empty', async () => {
        mockCourierRepository.getCurrentLocation.mockRejectedValue(
          new Error(`location read failed near ${RIDER.latitude},${RIDER.longitude}`)
        )

        await expect(service.sendNewOffer('courier-1', 'del-push-1', false)).resolves.toBeUndefined()

        const data = sentData()
        expect(data.toPickupMetres).toBe('')
        expect(data.toDropoffMetres).toBe('1014')
        expect(data.minutes).toBe('')
        expectNoCoordinateLogged()
      })

      test('the location lookup throwing outright (not a rejection): the push still goes, the rider leg unknown', async () => {
        mockCourierRepository.getCurrentLocation.mockImplementation(() => {
          throw new Error('pool exhausted')
        })

        await expect(service.sendNewOffer('courier-1', 'del-push-1', false)).resolves.toBeUndefined()

        const data = sentData()
        expect(data.toPickupMetres).toBe('')
        expect(data.minutes).toBe('')
        expect(data.payTotal).toBe('450')
      })

      test('the rider having no stored location: the rider leg is never asked for, the customer leg still shows', async () => {
        mockCourierRepository.getCurrentLocation.mockResolvedValue(null)

        await expect(service.sendNewOffer('courier-1', 'del-push-1', false)).resolves.toBeUndefined()

        expect(mockOsrmRoutingService.getRoute).toHaveBeenCalledTimes(1)
        expect(mockOsrmRoutingService.getRoute).toHaveBeenCalledWith({
          fromLocation: expect.objectContaining(PICKUP),
          toLocation: expect.objectContaining(DROPOFF),
        })
        const data = sentData()
        expect(data.toPickupMetres).toBe('')
        expect(data.toDropoffMetres).toBe('1014')
        expect(data.minutes).toBe('')
      })

      test('value 5: a failing send after the trip logs no coordinate either', async () => {
        mockPushNotificationService.sendData.mockRejectedValue(new Error('FCM unreachable'))

        await expect(service.sendNewOffer('courier-1', 'del-push-1', false)).resolves.toBeUndefined()

        expect(loggedArgs.length).toBeGreaterThan(0)
        expectNoCoordinateLogged()
      })
    })

    describe('push off or no phone: no location read, no routing call', () => {
      test('push off: sendNewOffer reads no location and asks no route', async () => {
        mockPushNotificationService.isEnabled.mockReturnValue(false)

        await service.sendNewOffer('courier-1', 'del-push-1', false)

        expect(mockCourierRepository.getCurrentLocation).not.toHaveBeenCalled()
        expect(mockOsrmRoutingService.getRoute).not.toHaveBeenCalled()
        expect(mockPushNotificationService.sendData).not.toHaveBeenCalled()
      })

      test('push off: newOffer reads no location and asks no route', async () => {
        mockPushNotificationService.isEnabled.mockReturnValue(false)

        service.newOffer('courier-1', 'del-push-1')
        await new Promise((resolve) => setImmediate(resolve))

        expect(mockCourierRepository.getCurrentLocation).not.toHaveBeenCalled()
        expect(mockOsrmRoutingService.getRoute).not.toHaveBeenCalled()
      })

      test('no registered phone: no location read, no routing call', async () => {
        mockCourierDeviceRepository.findTokensForCourier.mockResolvedValue([])

        await service.sendNewOffer('courier-1', 'del-push-1', false)

        expect(mockCourierRepository.getCurrentLocation).not.toHaveBeenCalled()
        expect(mockOsrmRoutingService.getRoute).not.toHaveBeenCalled()
        expect(mockPushNotificationService.sendData).not.toHaveBeenCalled()
      })
    })

    // Row 100 review fixes: an offer already past its deadline costs no routing wait, and the
    // message's clock (serverNow, TTL) is read after the wait, when the push really leaves.
    describe('review fixes: deadline before the wait, clock after it', () => {
      const advanceTimersByTimeAsync = (ms: number) =>
        (jest as unknown as { advanceTimersByTimeAsync(ms: number): Promise<void> }).advanceTimersByTimeAsync(ms)

      test('an offer already past its deadline: nothing sent, no location read, no route asked', async () => {
        mockDeliveryRepository.findOfferCardSourceOrThrow.mockResolvedValue(
          createSampleOfferCardSource({ delivery: { offerExpiresAt: new Date(Date.now() - 5000) } })
        )

        await service.sendNewOffer('courier-1', 'del-push-1', false)

        expect(mockPushNotificationService.sendData).not.toHaveBeenCalled()
        expect(mockCourierRepository.getCurrentLocation).not.toHaveBeenCalled()
        expect(mockOsrmRoutingService.getRoute).not.toHaveBeenCalled()
        expect(mockBullMQService.addJob).not.toHaveBeenCalled()
      })

      test('an offer with a future deadline still reads the location, asks the route and sends', async () => {
        mockDeliveryRepository.findOfferCardSourceOrThrow.mockResolvedValue(
          createSampleOfferCardSource({ delivery: { offerExpiresAt: new Date(Date.now() + 45 * 1000) } })
        )

        await service.sendNewOffer('courier-1', 'del-push-1', false)

        expect(mockCourierRepository.getCurrentLocation).toHaveBeenCalledWith('courier-1')
        expect(mockOsrmRoutingService.getRoute).toHaveBeenCalledTimes(2)
        expect(sentData().toPickupMetres).toBe('873')
      })

      test('an offer with no deadline still reads the location, asks the route and sends', async () => {
        await service.sendNewOffer('courier-1', 'del-push-1', false)

        expect(mockCourierRepository.getCurrentLocation).toHaveBeenCalledWith('courier-1')
        expect(mockOsrmRoutingService.getRoute).toHaveBeenCalledTimes(2)
        expect(sentData().toDropoffMetres).toBe('1014')
      })

      test('routing taking 1 s: serverNow and the TTL count from after the wait (fake timers)', async () => {
        jest.useFakeTimers()
        const start = new Date('2026-11-03T08:00:00.000Z')
        jest.setSystemTime(start)
        // 45.5 s to the deadline at the start: 45 s of TTL if the clock were read before the wait,
        // 44 s when it is read after the 1 s wait.
        mockDeliveryRepository.findOfferCardSourceOrThrow.mockResolvedValue(
          createSampleOfferCardSource({ delivery: { offerExpiresAt: new Date(start.getTime() + 45500) } })
        )
        const answerAfterOneSecond = (answer: { distanceMetres: number; durationSeconds: number; points: [] }) =>
          new Promise<typeof answer>((resolve) => setTimeout(() => resolve(answer), 1000))
        mockOsrmRoutingService.getRoute.mockImplementation((input: IOsrmRouteInput) =>
          input.fromLocation.latitude === RIDER.latitude
            ? answerAfterOneSecond({ distanceMetres: 872.6, durationSeconds: 120, points: [] })
            : answerAfterOneSecond({ distanceMetres: 1014.2, durationSeconds: 150, points: [] })
        )

        const done = service.sendNewOffer('courier-1', 'del-push-1', false)
        await advanceTimersByTimeAsync(999)
        expect(mockPushNotificationService.sendData).not.toHaveBeenCalled()
        await advanceTimersByTimeAsync(1)
        await done

        const data = sentData()
        // Routing answered inside the budget, so the figures are known (the wait was routing's, not the timeout's).
        expect(data.toPickupMetres).toBe('873')
        expect(data.serverNow).toBe(new Date(start.getTime() + 1000).toISOString())
        const [, , ttl] = mockPushNotificationService.sendData.mock.calls[0]!
        expect(ttl).toBe(44)
      })

      test('a deadline that passes during the routing wait: nothing is sent', async () => {
        jest.useFakeTimers()
        const start = new Date('2026-11-03T08:00:00.000Z')
        jest.setSystemTime(start)
        mockDeliveryRepository.findOfferCardSourceOrThrow.mockResolvedValue(
          createSampleOfferCardSource({ delivery: { offerExpiresAt: new Date(start.getTime() + 800) } })
        )
        mockOsrmRoutingService.getRoute.mockImplementation(
          () =>
            new Promise((resolve) =>
              setTimeout(() => resolve({ distanceMetres: 500, durationSeconds: 60, points: [] }), 1000)
            )
        )

        const done = service.sendNewOffer('courier-1', 'del-push-1', false)
        await advanceTimersByTimeAsync(1000)
        await done

        expect(mockOsrmRoutingService.getRoute).toHaveBeenCalled()
        expect(mockPushNotificationService.sendData).not.toHaveBeenCalled()
      })
    })
  })

  describe('chatMessage & sendChatMessage (spec 0034, AC-11)', () => {
    test('sendChatMessage sends data { type: "CHAT_MESSAGE", threadId } with 3600 s TTL and no message text', async () => {
      mockPushNotificationService.isEnabled.mockReturnValue(true)
      mockCourierDeviceRepository.findTokensForCourier.mockResolvedValue(['device-token-1'])
      mockPushNotificationService.sendData.mockResolvedValue({ deadTokens: [], failureCodes: [] })

      await service.sendChatMessage('courier-1', 'thread-101')

      expect(mockPushNotificationService.sendData).toHaveBeenCalledTimes(1)
      const [tokens, data, ttl] = mockPushNotificationService.sendData.mock.calls[0]!
      expect(tokens).toEqual(['device-token-1'])
      expect(data).toEqual({
        type: NotificationEventType.CHAT_MESSAGE,
        threadId: 'thread-101',
      })
      expect(ttl).toBe(CHAT_PUSH_TTL_SECONDS)
      expect(ttl).toBe(3600)
      // Check no message text or body is in the data payload
      expect(Object.keys(data)).toEqual(['type', 'threadId'])
    })

    test('sendChatMessage sends nothing when pushNotificationService is disabled', async () => {
      mockPushNotificationService.isEnabled.mockReturnValue(false)

      await service.sendChatMessage('courier-1', 'thread-101')

      expect(mockCourierDeviceRepository.findTokensForCourier).not.toHaveBeenCalled()
      expect(mockPushNotificationService.sendData).not.toHaveBeenCalled()
    })

    test('sendChatMessage sends nothing when courier has no device tokens', async () => {
      mockPushNotificationService.isEnabled.mockReturnValue(true)
      mockCourierDeviceRepository.findTokensForCourier.mockResolvedValue([])

      await service.sendChatMessage('courier-1', 'thread-101')

      expect(mockPushNotificationService.sendData).not.toHaveBeenCalled()
    })

    test('chatMessage is fire-and-forget: does not throw even if sendChatMessage fails', () => {
      mockPushNotificationService.isEnabled.mockReturnValue(true)
      mockCourierDeviceRepository.findTokensForCourier.mockRejectedValue(new Error('Firebase network error'))

      expect(() => service.chatMessage('courier-1', 'thread-101')).not.toThrow()
    })

    test('chatMessage does nothing and does not throw when push is disabled', () => {
      mockPushNotificationService.isEnabled.mockReturnValue(false)

      expect(() => service.chatMessage('courier-1', 'thread-101')).not.toThrow()
      expect(mockCourierDeviceRepository.findTokensForCourier).not.toHaveBeenCalled()
    })
  })

  describe('reviewAnswered & sendReviewAnswered (spec 0038, AC-9)', () => {
    test('sendReviewAnswered sends data { type: "REVIEW_ANSWERED", requestId } with 3600 s TTL and no personal text', async () => {
      mockPushNotificationService.isEnabled.mockReturnValue(true)
      mockCourierDeviceRepository.findTokensForCourier.mockResolvedValue(['device-token-1'])
      mockPushNotificationService.sendData.mockResolvedValue({ deadTokens: [], failureCodes: [] })

      await service.sendReviewAnswered('courier-1', 'review-req-101')

      expect(mockPushNotificationService.sendData).toHaveBeenCalledTimes(1)
      const [tokens, data, ttl] = mockPushNotificationService.sendData.mock.calls[0]!
      expect(tokens).toEqual(['device-token-1'])
      expect(data).toEqual({
        type: NotificationEventType.REVIEW_ANSWERED,
        requestId: 'review-req-101',
      })
      expect(ttl).toBe(CHAT_PUSH_TTL_SECONDS)
      expect(ttl).toBe(3600)
      // Check no answer text, note text or outcome is in the data payload (AC-4, AC-9)
      expect(Object.keys(data)).toEqual(['type', 'requestId'])
    })

    test('sendReviewAnswered sends nothing when pushNotificationService is disabled', async () => {
      mockPushNotificationService.isEnabled.mockReturnValue(false)

      await service.sendReviewAnswered('courier-1', 'review-req-101')

      expect(mockCourierDeviceRepository.findTokensForCourier).not.toHaveBeenCalled()
      expect(mockPushNotificationService.sendData).not.toHaveBeenCalled()
    })

    test('sendReviewAnswered sends nothing when courier has no device tokens', async () => {
      mockPushNotificationService.isEnabled.mockReturnValue(true)
      mockCourierDeviceRepository.findTokensForCourier.mockResolvedValue([])

      await service.sendReviewAnswered('courier-1', 'review-req-101')

      expect(mockPushNotificationService.sendData).not.toHaveBeenCalled()
    })

    test('reviewAnswered is fire-and-forget: does not throw even if sendReviewAnswered fails', () => {
      mockPushNotificationService.isEnabled.mockReturnValue(true)
      mockCourierDeviceRepository.findTokensForCourier.mockRejectedValue(new Error('Firebase network error'))

      expect(() => service.reviewAnswered('courier-1', 'review-req-101')).not.toThrow()
    })

    test('reviewAnswered does nothing and does not throw when push is disabled', () => {
      mockPushNotificationService.isEnabled.mockReturnValue(false)

      expect(() => service.reviewAnswered('courier-1', 'review-req-101')).not.toThrow()
      expect(mockCourierDeviceRepository.findTokensForCourier).not.toHaveBeenCalled()
    })
  })

  describe('complaintNeedsReply & sendComplaintNeedsReply (spec 0052, AC-4)', () => {
    test('sendComplaintNeedsReply sends data { type: "COMPLAINT_NEEDS_REPLY", complaintId } with 3600 s TTL and no personal or filer text', async () => {
      mockPushNotificationService.isEnabled.mockReturnValue(true)
      mockCourierDeviceRepository.findTokensForCourier.mockResolvedValue(['device-token-1'])
      mockPushNotificationService.sendData.mockResolvedValue({ deadTokens: [], failureCodes: [] })

      await service.sendComplaintNeedsReply('courier-1', 'comp-101')

      expect(mockPushNotificationService.sendData).toHaveBeenCalledTimes(1)
      const [tokens, data, ttl] = mockPushNotificationService.sendData.mock.calls[0]!
      expect(tokens).toEqual(['device-token-1'])
      expect(data).toEqual({
        type: NotificationEventType.COMPLAINT_NEEDS_REPLY,
        complaintId: 'comp-101',
      })
      expect(ttl).toBe(CHAT_PUSH_TTL_SECONDS)
      expect(ttl).toBe(3600)
      // Check payload contains only type and complaintId (no filer, no complaint text, no delivery details)
      expect(Object.keys(data)).toEqual(['type', 'complaintId'])
    })

    test('sendComplaintNeedsReply sends nothing when pushNotificationService is disabled', async () => {
      mockPushNotificationService.isEnabled.mockReturnValue(false)

      await service.sendComplaintNeedsReply('courier-1', 'comp-101')

      expect(mockCourierDeviceRepository.findTokensForCourier).not.toHaveBeenCalled()
      expect(mockPushNotificationService.sendData).not.toHaveBeenCalled()
    })

    test('sendComplaintNeedsReply sends nothing when courier has no device tokens', async () => {
      mockPushNotificationService.isEnabled.mockReturnValue(true)
      mockCourierDeviceRepository.findTokensForCourier.mockResolvedValue([])

      await service.sendComplaintNeedsReply('courier-1', 'comp-101')

      expect(mockPushNotificationService.sendData).not.toHaveBeenCalled()
    })

    test('complaintNeedsReply is fire-and-forget: does not throw even if sendComplaintNeedsReply fails', () => {
      mockPushNotificationService.isEnabled.mockReturnValue(true)
      mockCourierDeviceRepository.findTokensForCourier.mockRejectedValue(new Error('Firebase network error'))

      expect(() => service.complaintNeedsReply('courier-1', 'comp-101')).not.toThrow()
    })

    test('complaintNeedsReply does nothing and does not throw when push is disabled', () => {
      mockPushNotificationService.isEnabled.mockReturnValue(false)

      expect(() => service.complaintNeedsReply('courier-1', 'comp-101')).not.toThrow()
      expect(mockCourierDeviceRepository.findTokensForCourier).not.toHaveBeenCalled()
    })
  })

  describe('jobFinishedByDispatch / sendJobFinishedByDispatch (Spec 0055, AC-10, decision 182.5)', () => {
    const finishedMessage: JobFinishedByDispatchMessage = {
      deliveryId: 'del-push-0055-xyz',
      shortId: 'del-push',
      finishedAt: '2026-12-01T18:20:00.000Z',
      setOffline: true,
    }

    test('JOB_FINISHED_PUSH_TTL_SECONDS is 24 hours (86400 s)', () => {
      expect(JOB_FINISHED_PUSH_TTL_SECONDS).toBe(24 * 60 * 60)
    })

    test.each([
      [true, 'true'],
      [false, 'false'],
    ])(
      'sends JOB_FINISHED_BY_DISPATCH data push with setOffline=%s serialized as %j and 24-hour TTL (JOB_FINISHED_PUSH_TTL_SECONDS)',
      async (setOffline, expectedFlag) => {
        await service.sendJobFinishedByDispatch('courier-1', { ...finishedMessage, setOffline })

        expect(mockCourierDeviceRepository.findTokensForCourier).toHaveBeenCalledWith('courier-1')
        expect(mockPushNotificationService.sendData).toHaveBeenCalledWith(
          ['token-device-a', 'token-device-b'],
          {
            type: NotificationEventType.JOB_FINISHED_BY_DISPATCH,
            deliveryId: 'del-push-0055-xyz',
            shortId: 'del-push',
            finishedAt: '2026-12-01T18:20:00.000Z',
            setOffline: expectedFlag,
          },
          JOB_FINISHED_PUSH_TTL_SECONDS
        )

        const payload = mockPushNotificationService.sendData.mock.calls[0]![1]
        expect(Object.keys(payload).sort()).toEqual(['deliveryId', 'finishedAt', 'setOffline', 'shortId', 'type'])
        for (const val of Object.values(payload)) {
          expect(typeof val).toBe('string')
        }
      }
    )

    test('other pushes (such as jobEdited) keep PUSH_DEFAULT_TTL_SECONDS so the 24-hour TTL does not leak', async () => {
      // Decision 182.5: only JOB_FINISHED_BY_DISPATCH uses the 24-hour TTL; ordinary pushes stay at 300 s.
      expect(JOB_FINISHED_PUSH_TTL_SECONDS).toBeGreaterThan(PUSH_DEFAULT_TTL_SECONDS)

      await service.sendJobEdited('courier-1', {
        deliveryId: 'del-push-164',
        restaurantName: 'Nosh Tavern',
        changed: ['NOTES'],
        editedAt: '2026-12-01T18:20:00.000Z',
      })

      expect(mockPushNotificationService.sendData).toHaveBeenCalledTimes(1)
      const [, , ttl] = mockPushNotificationService.sendData.mock.calls[0]!
      expect(ttl).toBe(PUSH_DEFAULT_TTL_SECONDS)
      expect(ttl).not.toBe(JOB_FINISHED_PUSH_TTL_SECONDS)
    })

    test('push disabled: returns without reading tokens or sending (both entry points)', async () => {
      mockPushNotificationService.isEnabled.mockReturnValue(false)

      service.jobFinishedByDispatch('courier-1', finishedMessage)
      await service.sendJobFinishedByDispatch('courier-1', finishedMessage)

      expect(mockCourierDeviceRepository.findTokensForCourier).not.toHaveBeenCalled()
      expect(mockPushNotificationService.sendData).not.toHaveBeenCalled()
    })

    test('no registered tokens: returns without sending', async () => {
      mockCourierDeviceRepository.findTokensForCourier.mockResolvedValueOnce([])

      await service.sendJobFinishedByDispatch('courier-1', finishedMessage)

      expect(mockPushNotificationService.sendData).not.toHaveBeenCalled()
    })

    test('jobFinishedByDispatch fires and swallows rejections without throwing', async () => {
      mockCourierDeviceRepository.findTokensForCourier.mockRejectedValueOnce(new Error('Device repo failed'))
      jest.spyOn((service as any).logger, 'error').mockImplementation(() => undefined)

      expect(() => service.jobFinishedByDispatch('courier-1', finishedMessage)).not.toThrow()
      await new Promise((resolve) => setImmediate(resolve))
      expect(mockCourierDeviceRepository.findTokensForCourier).toHaveBeenCalledWith('courier-1')
    })

    test('sendJobFinishedByDispatch catches failure, logs deliveryId, and never throws', async () => {
      mockPushNotificationService.sendData.mockRejectedValueOnce(new Error('FCM timeout'))
      const errorSpy = jest.spyOn((service as any).logger, 'error').mockImplementation(() => undefined)

      await expect(service.sendJobFinishedByDispatch('courier-1', finishedMessage)).resolves.toBeUndefined()

      const logged = errorSpy.mock.calls.map((c) => String(c[0])).join('\n')
      expect(logged).toContain('del-push-0055-xyz')
      expect(logged).toContain('FCM timeout')
    })

    test('dead tokens returned by sendData are pruned', async () => {
      mockPushNotificationService.sendData.mockResolvedValueOnce({
        deadTokens: ['token-device-b'],
        failureCodes: [],
      })

      await service.sendJobFinishedByDispatch('courier-1', finishedMessage)

      expect(mockCourierDeviceRepository.deleteByTokens).toHaveBeenCalledWith(['token-device-b'])
    })
  })

  describe('foodOutcomeByDispatch (Spec 0081, AC-13)', () => {
    const returnedMessage: FoodOutcomeByDispatchMessage = {
      deliveryId: 'del-push-0081-xyz',
      shortId: 'del-push',
      outcome: 'RETURNED',
    }

    // Waits one tick for fire-and-forget async push work to settle.
    const flushAsync = () => new Promise((resolve) => setImmediate(resolve))

    afterEach(() => {
      jest.restoreAllMocks()
    })

    test.each(['RETURNED', 'NOT_RETURNED'] as const)(
      'sends FOOD_OUTCOME_BY_DISPATCH data push holding ONLY type, deliveryId, shortId and outcome=%s with 24-hour TTL',
      async (outcome) => {
        // Extra fields attached at runtime must never leak into the push payload.
        const messageWithExtras = {
          ...returnedMessage,
          outcome,
          note: 'SECRET_ADMIN_NOTE',
          admin: 'Nikos',
          amount: 150,
        } as FoodOutcomeByDispatchMessage

        service.foodOutcomeByDispatch('courier-1', messageWithExtras)
        await flushAsync()

        expect(mockCourierDeviceRepository.findTokensForCourier).toHaveBeenCalledWith('courier-1')
        expect(mockPushNotificationService.sendData).toHaveBeenCalledWith(
          ['token-device-a', 'token-device-b'],
          {
            type: NotificationEventType.FOOD_OUTCOME_BY_DISPATCH,
            deliveryId: 'del-push-0081-xyz',
            shortId: 'del-push',
            outcome,
          },
          JOB_FINISHED_PUSH_TTL_SECONDS
        )

        const payload = mockPushNotificationService.sendData.mock.calls[0]![1]
        expect(Object.keys(payload).sort()).toEqual(['deliveryId', 'outcome', 'shortId', 'type'])
        for (const val of Object.values(payload)) {
          expect(typeof val).toBe('string')
        }
        const serialized = JSON.stringify(payload)
        expect(serialized).not.toContain('SECRET_ADMIN_NOTE')
        expect(serialized).not.toContain('Nikos')
        expect(serialized).not.toContain('150')
      }
    )

    test('push disabled: returns immediately without querying devices or sending', async () => {
      mockPushNotificationService.isEnabled.mockReturnValue(false)

      service.foodOutcomeByDispatch('courier-1', returnedMessage)
      await flushAsync()

      expect(mockCourierDeviceRepository.findTokensForCourier).not.toHaveBeenCalled()
      expect(mockPushNotificationService.sendData).not.toHaveBeenCalled()
    })

    test('no registered tokens: returns without sending', async () => {
      mockCourierDeviceRepository.findTokensForCourier.mockResolvedValueOnce([])

      service.foodOutcomeByDispatch('courier-1', returnedMessage)
      await flushAsync()

      expect(mockPushNotificationService.sendData).not.toHaveBeenCalled()
    })

    test('deletes dead tokens reported by sendData', async () => {
      mockPushNotificationService.sendData.mockResolvedValueOnce({
        deadTokens: ['token-device-a'],
        failureCodes: ['messaging/registration-token-not-registered'],
      })

      service.foodOutcomeByDispatch('courier-1', returnedMessage)
      await flushAsync()

      expect(mockCourierDeviceRepository.deleteByTokens).toHaveBeenCalledWith(['token-device-a'])
    })

    test('swallows sendData or device lookup failures, logs deliveryId, and never throws', async () => {
      const errorSpy = jest.spyOn((service as any).logger, 'error').mockImplementation(() => undefined)

      mockPushNotificationService.sendData.mockRejectedValueOnce(new Error('FCM unavailable'))
      expect(() => service.foodOutcomeByDispatch('courier-1', returnedMessage)).not.toThrow()
      await flushAsync()

      mockCourierDeviceRepository.findTokensForCourier.mockRejectedValueOnce(new Error('Device DB down'))
      expect(() =>
        service.foodOutcomeByDispatch('courier-1', { ...returnedMessage, outcome: 'NOT_RETURNED' })
      ).not.toThrow()
      await flushAsync()

      const logged = errorSpy.mock.calls.map((c) => String(c[0])).join('\n')
      expect(logged).toContain('del-push-0081-xyz')
      expect(logged).toContain('FCM unavailable')
      expect(logged).toContain('Device DB down')
    })
  })

  describe('sendDispatchStopNotice (Row 207)', () => {
    const stoppedMessage: DispatchStopNoticeMessage = {
      kind: 'STOPPED',
      stopId: 'stop-push-207',
      message: 'Dispatch is stopped until 17:00 (heat).',
      messageCode: 'DISPATCH_STOPPED_RIDER',
      messageParams: { reason: 'HEAT', until: '2026-07-15T14:00:00.000Z' },
      sentAt: '2026-07-15T09:00:00.000Z',
    }

    const restartedMessage: DispatchStopNoticeMessage = {
      kind: 'RESTARTED',
      stopId: 'stop-push-207',
      message: null,
      messageCode: null,
      messageParams: {},
      sentAt: '2026-07-15T14:00:00.000Z',
    }

    test('sends STOPPED data-only push with all string values, JSON messageParams, and PUSH_DEFAULT_TTL_SECONDS', async () => {
      await service.sendDispatchStopNotice('courier-1', stoppedMessage)

      expect(mockCourierDeviceRepository.findTokensForCourier).toHaveBeenCalledWith('courier-1')
      expect(mockPushNotificationService.sendData).toHaveBeenCalledTimes(1)
      expect(mockPushNotificationService.sendData).toHaveBeenCalledWith(
        ['token-device-a', 'token-device-b'],
        {
          type: NotificationEventType.DISPATCH_STOP_CHANGED,
          kind: 'STOPPED',
          stopId: 'stop-push-207',
          message: 'Dispatch is stopped until 17:00 (heat).',
          messageCode: 'DISPATCH_STOPPED_RIDER',
          messageParams: JSON.stringify({ reason: 'HEAT', until: '2026-07-15T14:00:00.000Z' }),
          sentAt: '2026-07-15T09:00:00.000Z',
        },
        PUSH_DEFAULT_TTL_SECONDS
      )

      const payload = mockPushNotificationService.sendData.mock.calls[0]![1]
      expect(Object.keys(payload).sort()).toEqual([
        'kind',
        'message',
        'messageCode',
        'messageParams',
        'sentAt',
        'stopId',
        'type',
      ])
      for (const value of Object.values(payload)) {
        expect(typeof value).toBe('string')
      }
    })

    test('sends RESTARTED data-only push with empty strings for null message and messageCode and "{}" for messageParams', async () => {
      await service.sendDispatchStopNotice('courier-1', restartedMessage)

      expect(mockPushNotificationService.sendData).toHaveBeenCalledWith(
        ['token-device-a', 'token-device-b'],
        {
          type: NotificationEventType.DISPATCH_STOP_CHANGED,
          kind: 'RESTARTED',
          stopId: 'stop-push-207',
          message: '',
          messageCode: '',
          messageParams: '{}',
          sentAt: '2026-07-15T14:00:00.000Z',
        },
        PUSH_DEFAULT_TTL_SECONDS
      )

      const payload = mockPushNotificationService.sendData.mock.calls[0]![1]
      for (const value of Object.values(payload)) {
        expect(typeof value).toBe('string')
      }
    })

    test('returns immediately without querying tokens or sending when push is disabled', async () => {
      mockPushNotificationService.isEnabled.mockReturnValue(false)

      await service.sendDispatchStopNotice('courier-1', stoppedMessage)

      expect(mockCourierDeviceRepository.findTokensForCourier).not.toHaveBeenCalled()
      expect(mockPushNotificationService.sendData).not.toHaveBeenCalled()
    })

    test('returns without sending when rider has no registered device tokens', async () => {
      mockCourierDeviceRepository.findTokensForCourier.mockResolvedValueOnce([])

      await service.sendDispatchStopNotice('courier-no-phone', stoppedMessage)

      expect(mockPushNotificationService.sendData).not.toHaveBeenCalled()
    })

    test('deletes dead tokens reported by sendData', async () => {
      mockPushNotificationService.sendData.mockResolvedValueOnce({
        deadTokens: ['token-device-a'],
        failureCodes: ['messaging/registration-token-not-registered'],
      })

      await service.sendDispatchStopNotice('courier-1', stoppedMessage)

      expect(mockCourierDeviceRepository.deleteByTokens).toHaveBeenCalledWith(['token-device-a'])
    })

    test('catches sendData or token-lookup failure, logs stopId only, and never throws', async () => {
      const errorSpy = jest.spyOn((service as any).logger, 'error').mockImplementation(() => undefined)

      mockPushNotificationService.sendData.mockRejectedValueOnce(new Error('FCM unavailable'))
      await expect(service.sendDispatchStopNotice('courier-secret-id', stoppedMessage)).resolves.toBeUndefined()

      mockCourierDeviceRepository.findTokensForCourier.mockRejectedValueOnce(new Error('DB lookup error'))
      await expect(service.sendDispatchStopNotice('courier-secret-id', restartedMessage)).resolves.toBeUndefined()

      const logged = errorSpy.mock.calls.map((c) => String(c[0])).join('\n')
      expect(logged).toContain('stop-push-207')
      expect(logged).not.toContain('courier-secret-id')
      expect(logged).not.toContain('Dispatch is stopped')
    })
  })

  describe('Spec 0072: dropoffArea neighbourhood, rider language, never the street, and failed-read fallbacks', () => {
    afterEach(() => {
      jest.restoreAllMocks()
    })

    const sentData = (): Record<string, string> => {
      expect(mockPushNotificationService.sendData).toHaveBeenCalledTimes(1)
      return mockPushNotificationService.sendData.mock.calls[0]![1]
    }

    test('AC-4, AC-5: sends stored neighbourhood in Greek to an el rider and ELOT 743 Latin to an en rider', async () => {
      mockDeliveryRepository.findOfferCardSourceOrThrow.mockResolvedValue(
        createSampleOfferCardSource({ dropoffLocation: { area: 'Νεάπολη' } })
      )

      mockCourierRepository.findLanguage.mockResolvedValueOnce('el')
      await service.sendNewOffer('courier-el', 'del-push-1', false)
      expect(mockCourierRepository.findLanguage).toHaveBeenCalledWith('courier-el')
      expect(sentData().dropoffArea).toBe('Νεάπολη')

      mockPushNotificationService.sendData.mockClear()
      mockCourierRepository.findLanguage.mockResolvedValueOnce('en')
      await service.sendNewOffer('courier-en', 'del-push-1', false)
      expect(mockCourierRepository.findLanguage).toHaveBeenCalledWith('courier-en')
      expect(sentData().dropoffArea).toBe('Neapoli')
    })

    test('AC-4, AC-7 (never the street): full Location row without area shows the town setting, and whole serialized payload holds none of street, houseNumber or city', async () => {
      mockDeliveryRepository.findOfferCardSourceOrThrow.mockResolvedValue(
        createSampleOfferCardSource({
          dropoffLocation: {
            area: null,
            street: 'Κουμουνδούρου 20',
            houseNumber: '20',
            city: 'Δήμος Βόλου',
            formattedAddress: 'Κουμουνδούρου 20, Δήμος Βόλου',
            addressLine1: 'Κουμουνδούρου 20',
          },
        })
      )
      mockConfigDomainService.instanceConfig.getTownName.mockResolvedValue('Βόλος')

      mockCourierRepository.findLanguage.mockResolvedValueOnce('el')
      await service.sendNewOffer('courier-el', 'del-push-1', false)
      const elData = sentData()
      const elJson = JSON.stringify(elData)
      expect(elData.dropoffArea).toBe('Βόλος')
      expect(elJson).not.toContain('Κουμουνδούρου')
      expect(elJson).not.toContain('Δήμος Βόλου')
      expect(elData.dropoffArea).not.toContain('20')

      mockPushNotificationService.sendData.mockClear()
      mockCourierRepository.findLanguage.mockResolvedValueOnce('en')
      await service.sendNewOffer('courier-en', 'del-push-1', false)
      const enData = sentData()
      const enJson = JSON.stringify(enData)
      expect(enData.dropoffArea).toBe('Volos')
      expect(enJson).not.toContain('Κουμουνδούρου')
      expect(enJson).not.toContain('Δήμος Βόλου')
      expect(enData.dropoffArea).not.toContain('20')

      // Empty town setting leaves dropoffArea as '' (always a string).
      mockPushNotificationService.sendData.mockClear()
      mockConfigDomainService.instanceConfig.getTownName.mockResolvedValue('')
      mockCourierRepository.findLanguage.mockResolvedValueOnce('el')
      await service.sendNewOffer('courier-el', 'del-push-1', false)
      expect(sentData().dropoffArea).toBe('')
    })

    test('row 236 ruling: failed findLanguage still sends the push in Greek and logs one warning', async () => {
      const warnSpy = jest.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined)
      mockDeliveryRepository.findOfferCardSourceOrThrow.mockResolvedValue(
        createSampleOfferCardSource({ dropoffLocation: { area: 'Νεάπολη' } })
      )
      mockCourierRepository.findLanguage.mockRejectedValueOnce(new Error('DB language read failed'))

      await expect(service.sendNewOffer('courier-1', 'del-push-1', false)).resolves.toBeUndefined()

      expect(sentData().dropoffArea).toBe('Νεάπολη')
      expect(warnSpy).toHaveBeenCalledTimes(1)
      expect(String(warnSpy.mock.calls[0]?.[0])).toContain('del-push-1')
    })

    test('row 236 ruling: failed getTownName still sends the push with no town and logs one warning', async () => {
      const warnSpy = jest.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined)
      mockDeliveryRepository.findOfferCardSourceOrThrow.mockResolvedValue(
        createSampleOfferCardSource({ dropoffLocation: { area: null, street: 'Κουμουνδούρου 20', city: 'Δήμος Βόλου' } })
      )
      mockConfigDomainService.instanceConfig.getTownName.mockRejectedValueOnce(new Error('Config table unavailable'))

      await expect(service.sendNewOffer('courier-1', 'del-push-1', false)).resolves.toBeUndefined()

      expect(sentData().dropoffArea).toBe('')
      expect(warnSpy).toHaveBeenCalledTimes(1)
      expect(String(warnSpy.mock.calls[0]?.[0])).toContain('del-push-1')
    })

    test('row 236 ruling: when both findLanguage and getTownName throw, push is still sent in Greek with no town and both warnings are logged', async () => {
      const warnSpy = jest.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined)
      mockDeliveryRepository.findOfferCardSourceOrThrow.mockResolvedValue(
        createSampleOfferCardSource({ dropoffLocation: { area: null } })
      )
      mockCourierRepository.findLanguage.mockRejectedValueOnce(new Error('lang fail'))
      mockConfigDomainService.instanceConfig.getTownName.mockRejectedValueOnce(new Error('town fail'))

      await expect(service.sendNewOffer('courier-1', 'del-push-1', false)).resolves.toBeUndefined()

      expect(sentData().dropoffArea).toBe('')
      expect(warnSpy).toHaveBeenCalledTimes(2)
    })
  })

  describe('Row 368: jobAcceptedByDispatch', () => {
    const message = {
      deliveryId: 'del-accepted-1',
      shortId: 'pted-1',
      restaurantName: 'Souvlaki Stamatis',
      acceptedAt: '2026-12-24T18:00:00.000Z',
      handBackUntil: '2026-12-24T18:01:03.000Z' as string | null,
    }

    test.each([
      [message.handBackUntil, message.handBackUntil as string],
      [null, ''],
    ])('pushes the fields as strings; handBackUntil %s goes as "%s"', async (handBackUntil, sent) => {
      mockPushNotificationService.isEnabled.mockReturnValue(true)
      mockCourierDeviceRepository.findTokensForCourier.mockResolvedValue(['token-1'])
      mockPushNotificationService.sendData.mockResolvedValue({ deadTokens: [], failureCodes: [] })

      service.jobAcceptedByDispatch('courier-1', { ...message, handBackUntil })
      await new Promise((resolve) => setImmediate(resolve))

      expect(mockCourierDeviceRepository.findTokensForCourier).toHaveBeenCalledWith('courier-1')
      expect(mockPushNotificationService.sendData).toHaveBeenCalledWith(
        ['token-1'],
        {
          type: 'JOB_ACCEPTED_BY_DISPATCH',
          deliveryId: 'del-accepted-1',
          shortId: 'pted-1',
          restaurantName: 'Souvlaki Stamatis',
          acceptedAt: '2026-12-24T18:00:00.000Z',
          handBackUntil: sent,
        },
        expect.any(Number)
      )
    })

    test('with push off reads no device and sends nothing', async () => {
      mockPushNotificationService.isEnabled.mockReturnValue(false)

      service.jobAcceptedByDispatch('courier-1', message)
      await new Promise((resolve) => setImmediate(resolve))

      expect(mockCourierDeviceRepository.findTokensForCourier).not.toHaveBeenCalled()
      expect(mockPushNotificationService.sendData).not.toHaveBeenCalled()
    })

    test('a failed send is swallowed and logged without the restaurant name', async () => {
      mockPushNotificationService.isEnabled.mockReturnValue(true)
      mockCourierDeviceRepository.findTokensForCourier.mockResolvedValue(['token-1'])
      mockPushNotificationService.sendData.mockRejectedValue(new Error('firebase away'))
      const errorSpy = jest.spyOn((service as any).logger, 'error').mockImplementation(() => undefined)

      expect(() => service.jobAcceptedByDispatch('courier-1', message)).not.toThrow()
      await new Promise((resolve) => setImmediate(resolve))

      const logged = errorSpy.mock.calls.map((call) => call.map(String).join(' ')).join('\n')
      expect(logged).toContain('del-accepted-1')
      expect(logged).not.toContain('Stamatis')
    })
  })
})

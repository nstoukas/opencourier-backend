import { ConflictException, Logger } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import {
  EnumCourierStatus,
  EnumDeliveryEventSource,
  EnumDeliveryEventType,
  EnumDeliveryStatus,
  EnumEventActor,
  Prisma,
} from '@prisma/types'
import { DeliveryEventService, unchangedStatusOutcome } from './delivery-event.service'
import { WebsocketDispatcher } from '../websocket/models/WebsocketDispatcher'
import { CourierRepository } from 'src/persistence/repositories/courier.repository'
import { DeliveryRepository } from 'src/persistence/repositories/delivery.repository'
import { DeliveryEventRepository } from 'src/persistence/repositories/delivery-event.repository'
import { TaskBusScheduler } from '../taskBus/models/TaskBusScheduler'
import { TaskBusService } from '../taskBus/taskBus.service'
import { PartnerWebhookService } from '../partner-webhooks/partner-webhooks.service'
import { DeliveryMatchingService } from '../delivery-matching/delivery-matching.service'
import { DeliveryCalculationService } from '../delivery-calculation/delivery-calculation.service'
import { DeliveryDispatchedEvent, DeliveryDroppedOffEvent, DeliveryEvent, DeliveryTipChangedEvent } from 'src/shared-types'
import { BullMQService } from 'src/integrations/bullMQ/bullMQ.service'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { CacheService } from '../cache/cache.service'
import { OfferPushService } from '../pushNotification/offer-push.service'
import { TAP_AGE_WORTH_A_LOOK_MS } from 'src/domains/delivery-event/utils/occurred-at.util'
import { CantUpdateDeliveryStatusError } from 'src/errors'
import { RIDER_OFFLINE_SENTENCE } from 'src/domains/courier/account-upkeep'
import { SOS_SENTENCES } from 'src/domains/sos/sos-incident-state'

describe('DeliveryEventService', () => {
  let service: DeliveryEventService

  // Mocks for all 10 constructor dependencies
  let mockConfigService: jest.Mocked<ConfigService>
  let mockWebsocketDispatcher: jest.Mocked<WebsocketDispatcher>
  let mockCourierRepository: jest.Mocked<CourierRepository>
  let mockDeliveryRepository: jest.Mocked<DeliveryRepository>
  let mockDeliveryEventRepository: jest.Mocked<DeliveryEventRepository>
  let mockTaskScheduler: jest.Mocked<TaskBusScheduler>
  let mockTaskBusService: jest.Mocked<TaskBusService>
  let mockPartnerWebhookService: jest.Mocked<PartnerWebhookService>
  let mockDeliveryMatchingService: jest.Mocked<DeliveryMatchingService>
  let mockDeliveryCalculationService: jest.Mocked<DeliveryCalculationService>

  beforeEach(() => {
    // Instantiate plain-object mocks with jest.fn() for all dependencies
    mockConfigService = {
      get: jest.fn(),
    } as unknown as jest.Mocked<ConfigService>

    mockWebsocketDispatcher = {
      sendOfferToCourier: jest.fn().mockResolvedValue(undefined),
      dispatchDeliveryStatusUpdated: jest.fn().mockResolvedValue(undefined),
    } as unknown as jest.Mocked<WebsocketDispatcher>

    mockCourierRepository = {
      findById: jest.fn(),
      findByIdOrThrow: jest.fn(),
      updateById: jest.fn().mockResolvedValue({} as any),
      hasActiveSos: jest.fn().mockResolvedValue(false),
      clearLocationIfOfflineAndFree: jest.fn().mockResolvedValue(undefined),
    } as unknown as jest.Mocked<CourierRepository>

    mockDeliveryRepository = {
      findByIdOrThrow: jest.fn(),
      update: jest.fn().mockResolvedValue({ id: 'del-1', partnerId: null, courierId: null } as any),
      updateIfMatches: jest.fn().mockResolvedValue(true),
      inTransaction: jest.fn(async (work: (tx: unknown) => Promise<unknown>) => work({ txName: 'event-tx' })),
      claimForRiderWithinBox: jest.fn().mockResolvedValue({ outcome: 'CLAIMED', heldUnits: 0, deliveryUnits: 50 }),
      findIdsWaitingForCourierOldestFirst: jest.fn().mockResolvedValue([]),
    } as unknown as jest.Mocked<DeliveryRepository>

    mockDeliveryEventRepository = {
      create: jest.fn().mockResolvedValue({ id: 'evt-1' } as any),
      existsById: jest.fn().mockResolvedValue(false),
      findLatestJobStepOccurredAt: jest.fn().mockResolvedValue(null),
    } as unknown as jest.Mocked<DeliveryEventRepository>

    mockTaskScheduler = {
      scheduleTask: jest.fn().mockResolvedValue(undefined),
    } as unknown as jest.Mocked<TaskBusScheduler>

    mockTaskBusService = {
      registerTaskHandler: jest.fn(),
    } as unknown as jest.Mocked<TaskBusService>

    mockPartnerWebhookService = {
      sendDeliveryUpdatePartnerWebhook: jest.fn().mockResolvedValue(undefined),
    } as unknown as jest.Mocked<PartnerWebhookService>

    mockDeliveryMatchingService = {
      matchDeliveryToCourier: jest.fn(),
    } as unknown as jest.Mocked<DeliveryMatchingService>

    mockDeliveryCalculationService = {
      calculateDeliveryAmountsForMatchedCourier: jest.fn(),
    } as unknown as jest.Mocked<DeliveryCalculationService>

    service = new DeliveryEventService(
      mockConfigService,
      mockWebsocketDispatcher,
      mockCourierRepository,
      mockDeliveryRepository,
      mockDeliveryEventRepository,
      mockTaskScheduler,
      mockTaskBusService,
      mockPartnerWebhookService,
      mockDeliveryMatchingService,
      mockDeliveryCalculationService,
      // Spec 0002 added three dependencies (job timers, settings, skip list).
      { addJob: jest.fn(), removeDelayedJobsWithIdPrefix: jest.fn() } as unknown as BullMQService,
      {
        instanceConfig: {
          getOfferExpiryEnabled: jest.fn().mockResolvedValue(false),
          getOfferTimingEnabled: jest.fn().mockResolvedValue(false),
          getOfferExpirySeconds: jest.fn().mockResolvedValue(60),
          getNoCourierRetrySeconds: jest.fn().mockResolvedValue(30),
        },
      } as unknown as ConfigDomainService,
      { getOrDefault: jest.fn().mockResolvedValue([]), save: jest.fn() } as unknown as CacheService,
      // Spec 0003 added the offer push service; push is not under test here.
      { newOffer: jest.fn(), offerEnded: jest.fn() } as unknown as OfferPushService,
      // No dispatch stop is on in these tests (spec 0014).
      { findOn: jest.fn().mockResolvedValue(null) } as any,
      { getRoute: jest.fn() } as any,
      {} as any,
      {} as any,
      { closeOpenForDelivery: jest.fn().mockResolvedValue(undefined) } as any
    )
  })

  describe('processDeliveryEvent', () => {
    // Test Plan Case 1: Failure path records the statuses the right way round (the regression test)
    test('records oldStatus and newStatus in correct order when delivery status transition fails', async () => {
      // Setup delivery sitting in ASSIGNING_COURIER with no assigned courierId
      mockDeliveryRepository.findByIdOrThrow.mockResolvedValueOnce({
        id: 'del-1',
        status: EnumDeliveryStatus.ASSIGNING_COURIER,
        courierId: null,
      } as any)

      // Event attempting transition to DISPATCHED
      const dispatchedEvent: DeliveryDispatchedEvent = {
        deliveryId: 'del-1',
        type: EnumDeliveryEventType.DISPATCHED,
        actor: EnumEventActor.ADMIN,
        source: EnumDeliveryEventSource.OPENCOURIER,
        message: 'Attempting dispatch without courier',
      }

      await service.processDeliveryEvent(dispatchedEvent)

      // Assert deliveryEventRepository.create received oldStatus: ASSIGNING_COURIER, newStatus: DISPATCHED
      expect(mockDeliveryEventRepository.create).toHaveBeenCalledTimes(1)
      expect(mockDeliveryEventRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          oldStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
          newStatus: EnumDeliveryStatus.DISPATCHED,
          transitionSuccessful: false,
        })
      )
    })

    // Test Plan Case 2: The failure row carries error message and event's own fields
    test('stores thrown error message and original event metadata on failed delivery event creation', async () => {
      // Setup delivery in ASSIGNING_COURIER without courierId
      mockDeliveryRepository.findByIdOrThrow.mockResolvedValueOnce({
        id: 'del-123',
        status: EnumDeliveryStatus.ASSIGNING_COURIER,
        courierId: null,
      } as any)

      const dispatchedEvent: DeliveryDispatchedEvent = {
        deliveryId: 'del-123',
        type: EnumDeliveryEventType.DISPATCHED,
        actor: EnumEventActor.PARTNER,
        source: EnumDeliveryEventSource.OPENCOURIER,
        message: 'Original dispatch attempt',
      }

      await service.processDeliveryEvent(dispatchedEvent)

      // Assert all event fields and the thrown error message are preserved
      expect(mockDeliveryEventRepository.create).toHaveBeenCalledTimes(1)
      expect(mockDeliveryEventRepository.create).toHaveBeenCalledWith({
        deliveryId: 'del-123',
        type: EnumDeliveryEventType.DISPATCHED,
        actor: EnumEventActor.PARTNER,
        eventSource: EnumDeliveryEventSource.OPENCOURIER,
        message: 'Courier ID is required for dispatching', // Message from thrown NotFoundException
        messageCode: 'TRANSITION_FAILED',
        messageParams: {
          note: 'Courier ID is required for dispatching',
        },
        oldStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
        newStatus: EnumDeliveryStatus.DISPATCHED,
        transitionSuccessful: false,
      })
    })

    // Test Plan Case 3: A Delivery that cannot be loaded writes null statuses, not invented ones
    test('stores null oldStatus and newStatus when delivery record cannot be loaded', async () => {
      // Simulate Prisma / repository record-not-found error
      const notFoundErr = Object.assign(new Error('Record not found'), { name: 'NotFoundError' })
      mockDeliveryRepository.findByIdOrThrow.mockRejectedValueOnce(notFoundErr)

      const dispatchedEvent: DeliveryDispatchedEvent = {
        deliveryId: 'del-missing',
        type: EnumDeliveryEventType.DISPATCHED,
        actor: EnumEventActor.ADMIN,
        source: EnumDeliveryEventSource.OPENCOURIER,
      }

      await service.processDeliveryEvent(dispatchedEvent)

      // Assert statuses are null rather than arbitrary fallbacks
      expect(mockDeliveryEventRepository.create).toHaveBeenCalledTimes(1)
      expect(mockDeliveryEventRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          deliveryId: 'del-missing',
          oldStatus: null,
          newStatus: null,
          transitionSuccessful: false,
          message: 'Delivery with ID del-missing does not exist',
        })
      )
    })

    // Test Plan Case 4: Success path is pinned so a future edit cannot swap that one instead
    test('records oldStatus and newStatus correctly on successful status transition', async () => {
      // Setup delivery in ON_THE_WAY status with no partnerId/courierId (avoids notification side-effects)
      mockDeliveryRepository.findByIdOrThrow.mockResolvedValue({
        id: 'del-success',
        status: EnumDeliveryStatus.ON_THE_WAY,
        partnerId: null,
        courierId: null,
      } as any)

      const droppedOffEvent: DeliveryDroppedOffEvent = {
        deliveryId: 'del-success',
        type: EnumDeliveryEventType.DROPPED_OFF,
        actor: EnumEventActor.COURIER,
        source: EnumDeliveryEventSource.OPENCOURIER,
        deliveredData: {}, // required by the type; the proof-of-delivery image is irrelevant here
      }

      await service.processDeliveryEvent(droppedOffEvent)

      // Assert status was updated conditionally (decision 32.17)
      expect(mockDeliveryRepository.updateIfMatches).toHaveBeenCalledWith(
        'del-success',
        { status: EnumDeliveryStatus.ON_THE_WAY },
        expect.objectContaining({
          status: EnumDeliveryStatus.DROPPED_OFF,
        })
      )

      // Assert event was saved with transitionSuccessful: true and correct oldStatus -> newStatus
      expect(mockDeliveryEventRepository.create).toHaveBeenCalledTimes(1)
      expect(mockDeliveryEventRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          deliveryId: 'del-success',
          oldStatus: EnumDeliveryStatus.ON_THE_WAY,
          newStatus: EnumDeliveryStatus.DROPPED_OFF,
          transitionSuccessful: true,
        })
      )
    })

    // Test Plan Case 6: A silently-dropped event still writes nothing
    test('does not save event or update delivery when state machine defines no valid transition', async () => {
      // Terminal status DROPPED_OFF has no transition defined for ACCEPTED
      mockDeliveryRepository.findByIdOrThrow.mockResolvedValueOnce({
        id: 'del-terminal',
        status: EnumDeliveryStatus.DROPPED_OFF,
      } as any)

      const invalidEvent: DeliveryEvent = {
        deliveryId: 'del-terminal',
        type: EnumDeliveryEventType.ACCEPTED,
        actor: EnumEventActor.COURIER,
        source: EnumDeliveryEventSource.OPENCOURIER,
      }

      await service.processDeliveryEvent(invalidEvent)

      // No event created and no delivery update attempted
      expect(mockDeliveryEventRepository.create).not.toHaveBeenCalled()
      expect(mockDeliveryRepository.update).not.toHaveBeenCalled()
    })

    // Scope Row 143: A failed transition's event note holds the error's summary, never a Prisma error's message
    describe('failed transition event note privacy (Row 143)', () => {
      const recipientName = 'Dimitra Anagnostopoulou'
      const recipientPhone = '+306939998877'

      it('stores PrismaClientKnownRequestError summary and withholding note, never raw message carrying name or phone, on failed transition', async () => {
        // Setup delivery in ASSIGNING_COURIER with an assigned courierId
        mockDeliveryRepository.findByIdOrThrow.mockResolvedValueOnce({
          id: 'del-prisma-fail',
          status: EnumDeliveryStatus.ASSIGNING_COURIER,
          courierId: 'courier-456',
        } as any)

        // Make updateIfMatches reject with a real Prisma error containing recipient name and phone
        const prismaError = new Prisma.PrismaClientKnownRequestError(
          `Unique constraint failed on (dropoffPhoneNumber) for ${recipientName} (${recipientPhone})`,
          {
            code: 'P2002',
            clientVersion: '5.3.1',
            meta: { modelName: 'Delivery', target: ['dropoffPhoneNumber'] },
          }
        )
        mockDeliveryRepository.updateIfMatches.mockRejectedValueOnce(prismaError)

        const dispatchedEvent: DeliveryDispatchedEvent = {
          deliveryId: 'del-prisma-fail',
          type: EnumDeliveryEventType.DISPATCHED,
          actor: EnumEventActor.ADMIN,
          source: EnumDeliveryEventSource.OPENCOURIER,
          message: 'Dispatching order',
        }

        await service.processDeliveryEvent(dispatchedEvent)

        expect(mockDeliveryEventRepository.create).toHaveBeenCalledTimes(1)
        const createPayload = mockDeliveryEventRepository.create.mock.calls[0]![0]

        // Assert TRANSITION_FAILED event was saved with correct statuses and failure flag
        expect(createPayload.transitionSuccessful).toBe(false)
        expect(createPayload.oldStatus).toBe(EnumDeliveryStatus.ASSIGNING_COURIER)
        expect(createPayload.newStatus).toBe(EnumDeliveryStatus.DISPATCHED)
        expect(createPayload.messageCode).toBe('TRANSITION_FAILED')

        // Assert message and messageParams.note hold the Prisma summary and NEVER the name or phone
        expect(createPayload.messageParams).toBeDefined()
        const note = (createPayload.messageParams as { note: string }).note
        expect(note).toBe(
          "PrismaClientKnownRequestError P2002 [model Delivery; target dropoffPhoneNumber] (message withheld: it can repeat the call's data)"
        )
        expect(note).not.toContain(recipientName)
        expect(note).not.toContain(recipientPhone)
        expect(note).not.toContain('Unique constraint')

        // Also assert createPayload.message (the English rendering of TRANSITION_FAILED)
        expect(createPayload.message).toBe(note)
        expect(createPayload.message).not.toContain(recipientName)
        expect(createPayload.message).not.toContain(recipientPhone)
      })

      it('stores PrismaClientValidationError summary without customer name or phone on failed transition', async () => {
        mockDeliveryRepository.findByIdOrThrow.mockResolvedValueOnce({
          id: 'del-validation-fail',
          status: EnumDeliveryStatus.ASSIGNING_COURIER,
          courierId: 'courier-456',
        } as any)

        const validationError = new Prisma.PrismaClientValidationError(
          `Invalid \`prisma.delivery.update()\` invocation:\n{\n  recipientName: "${recipientName}",\n  phone: "${recipientPhone}"\n}`,
          { clientVersion: '5.3.1' }
        )
        mockDeliveryRepository.updateIfMatches.mockRejectedValueOnce(validationError)

        const dispatchedEvent: DeliveryDispatchedEvent = {
          deliveryId: 'del-validation-fail',
          type: EnumDeliveryEventType.DISPATCHED,
          actor: EnumEventActor.ADMIN,
          source: EnumDeliveryEventSource.OPENCOURIER,
        }

        await service.processDeliveryEvent(dispatchedEvent)

        expect(mockDeliveryEventRepository.create).toHaveBeenCalledTimes(1)
        const createPayload = mockDeliveryEventRepository.create.mock.calls[0]![0]

        expect(createPayload.transitionSuccessful).toBe(false)
        expect(createPayload.messageCode).toBe('TRANSITION_FAILED')
        const note = (createPayload.messageParams as { note: string }).note
        expect(note).toBe("PrismaClientValidationError (message withheld: it can repeat the call's data)")
        expect(note).not.toContain(recipientName)
        expect(note).not.toContain(recipientPhone)
        expect(createPayload.message).toBe(note)
        expect(createPayload.message).not.toContain(recipientName)
        expect(createPayload.message).not.toContain(recipientPhone)
      })

      it('stores non-Prisma plain Error sentence exactly unchanged on failed transition', async () => {
        mockDeliveryRepository.findByIdOrThrow.mockResolvedValueOnce({
          id: 'del-plain-fail',
          status: EnumDeliveryStatus.ASSIGNING_COURIER,
          courierId: 'courier-456',
        } as any)

        const plainSentence = 'Network socket closed unexpectedly by remote peer'
        mockDeliveryRepository.updateIfMatches.mockRejectedValueOnce(new Error(plainSentence))

        const dispatchedEvent: DeliveryDispatchedEvent = {
          deliveryId: 'del-plain-fail',
          type: EnumDeliveryEventType.DISPATCHED,
          actor: EnumEventActor.ADMIN,
          source: EnumDeliveryEventSource.OPENCOURIER,
        }

        await service.processDeliveryEvent(dispatchedEvent)

        expect(mockDeliveryEventRepository.create).toHaveBeenCalledTimes(1)
        const createPayload = mockDeliveryEventRepository.create.mock.calls[0]![0]

        expect(createPayload.transitionSuccessful).toBe(false)
        expect(createPayload.messageCode).toBe('TRANSITION_FAILED')
        const note = (createPayload.messageParams as { note: string }).note
        // Sentence is kept word-for-word with no class name or code in front
        expect(note).toBe(plainSentence)
        expect(note).not.toMatch(/^Error:/)
        expect(createPayload.message).toBe(plainSentence)
      })

      it('stores non-Error thrown string as type only without leaking content on failed transition', async () => {
        mockDeliveryRepository.findByIdOrThrow.mockResolvedValueOnce({
          id: 'del-non-error-fail',
          status: EnumDeliveryStatus.ASSIGNING_COURIER,
          courierId: 'courier-456',
        } as any)

        mockDeliveryRepository.updateIfMatches.mockRejectedValueOnce(`raw error string with phone ${recipientPhone}`)

        const dispatchedEvent: DeliveryDispatchedEvent = {
          deliveryId: 'del-non-error-fail',
          type: EnumDeliveryEventType.DISPATCHED,
          actor: EnumEventActor.ADMIN,
          source: EnumDeliveryEventSource.OPENCOURIER,
        }

        await service.processDeliveryEvent(dispatchedEvent)

        expect(mockDeliveryEventRepository.create).toHaveBeenCalledTimes(1)
        const createPayload = mockDeliveryEventRepository.create.mock.calls[0]![0]

        expect(createPayload.transitionSuccessful).toBe(false)
        expect(createPayload.messageCode).toBe('TRANSITION_FAILED')
        const note = (createPayload.messageParams as { note: string }).note
        expect(note).toBe('A value that is not an Error was thrown (string)')
        expect(note).not.toContain(recipientPhone)
      })
    })
  })

  describe('offerDeliveryToCourierAsAdmin', () => {
    // Test Plan Case 5: The admin offer audit row is unchanged
    test('records CREATED as oldStatus and ASSIGNING_COURIER as newStatus on admin offer audit event', async () => {
      // Setup delivery in CREATED status
      mockDeliveryRepository.findByIdOrThrow
        .mockResolvedValueOnce({
          id: 'del-offer',
          status: EnumDeliveryStatus.CREATED,
          partnerId: 'partner-1',
          courierId: null,
          matchedCourierId: null,
          offeredAt: null,
        } as any)
        .mockResolvedValueOnce({
          id: 'del-offer',
          status: EnumDeliveryStatus.ASSIGNING_COURIER,
          partnerId: 'partner-1',
          courierId: null,
          matchedCourierId: 'courier-1',
          offeredAt: new Date(),
          offerExpiresAt: null,
        } as any)

      mockCourierRepository.findByIdOrThrow.mockResolvedValueOnce({
        id: 'courier-1',
        userId: 'user-courier-1',
      } as any)

      mockDeliveryCalculationService.calculateDeliveryAmountsForMatchedCourier.mockResolvedValueOnce({
        totalCost: 1000,
        totalCompensation: 800,
        fee: 200,
        feePercentage: 20,
      } as any)

      // Admin offer uses conditional claimForRiderWithinBox (row 9 review)
      mockDeliveryRepository.claimForRiderWithinBox.mockResolvedValue({
        outcome: 'CLAIMED',
        heldUnits: 0,
        deliveryUnits: 50,
      })

      await service.offerDeliveryToCourierAsAdmin('del-offer', 'courier-1', 'Admin offer note')

      expect(mockDeliveryRepository.claimForRiderWithinBox).toHaveBeenCalledWith(
        'del-offer',
        'courier-1',
        expect.objectContaining({
          status: EnumDeliveryStatus.CREATED,
          courierId: null,
          matchedCourierId: null,
        }),
        expect.objectContaining({
          status: EnumDeliveryStatus.ASSIGNING_COURIER,
          matchedCourierId: 'courier-1',
          offerExpiresAt: null,
        }),
        false,
        undefined,
        true
      )

      // Assert CONFIRMED and OFFERED events are created (spec 0002: admin offer writes CONFIRMED and OFFERED)
      expect(mockDeliveryEventRepository.create).toHaveBeenCalledTimes(2)
      expect(mockDeliveryEventRepository.create).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          deliveryId: 'del-offer',
          type: EnumDeliveryEventType.CONFIRMED,
          actor: EnumEventActor.ADMIN,
          eventSource: EnumDeliveryEventSource.OPENCOURIER, // the column is eventSource; the event field is source
          oldStatus: EnumDeliveryStatus.CREATED,
          newStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
          transitionSuccessful: true,
          message: 'Admin offered delivery to courier courier-1: Admin offer note',
        })
      )
      expect(mockDeliveryEventRepository.create).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          deliveryId: 'del-offer',
          type: EnumDeliveryEventType.OFFERED,
          actor: EnumEventActor.ADMIN,
          courierId: 'courier-1',
          eventSource: EnumDeliveryEventSource.OPENCOURIER,
          oldStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
          newStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
          transitionSuccessful: true,
          message: 'Offered to courier courier-1, no deadline',
        })
      )
    })

    // Row 219 (review fix): admin hand offer passes refuseIfOffline = true to claimForRiderWithinBox
    // and answers 409 RIDER_OFFLINE with no events or notifications if the locked claim reports OFFLINE.
    test('throws ConflictException (409 RIDER_OFFLINE) and writes nothing when claimForRiderWithinBox returns OFFLINE (Row 219)', async () => {
      mockDeliveryRepository.findByIdOrThrow.mockResolvedValueOnce({
        id: 'del-offline-race',
        status: EnumDeliveryStatus.ASSIGNING_COURIER,
        partnerId: 'partner-1',
        courierId: null,
        matchedCourierId: null,
        offeredAt: null,
      } as any)

      mockCourierRepository.findByIdOrThrow.mockResolvedValueOnce({
        id: 'courier-offline-race',
        userId: 'user-courier-offline',
      } as any)

      mockDeliveryCalculationService.calculateDeliveryAmountsForMatchedCourier.mockResolvedValueOnce({
        totalCost: 1000,
        totalCompensation: 800,
        fee: 200,
        feePercentage: 20,
      } as any)

      mockDeliveryRepository.claimForRiderWithinBox.mockResolvedValueOnce({
        outcome: 'OFFLINE',
        heldUnits: 0,
        deliveryUnits: 0,
      })

      const call = service.offerDeliveryToCourierAsAdmin('del-offline-race', 'courier-offline-race')
      await expect(call).rejects.toBeInstanceOf(ConflictException)
      await expect(call).rejects.toMatchObject({
        status: 409,
        message: RIDER_OFFLINE_SENTENCE,
      })

      expect(mockDeliveryRepository.claimForRiderWithinBox).toHaveBeenCalledWith(
        'del-offline-race',
        'courier-offline-race',
        expect.objectContaining({
          status: EnumDeliveryStatus.ASSIGNING_COURIER,
          courierId: null,
          matchedCourierId: null,
        }),
        expect.objectContaining({
          status: EnumDeliveryStatus.ASSIGNING_COURIER,
          matchedCourierId: 'courier-offline-race',
          offerExpiresAt: null,
        }),
        false,
        undefined,
        true
      )
      expect(mockDeliveryEventRepository.create).not.toHaveBeenCalled()
      expect(mockWebsocketDispatcher.sendOfferToCourier).not.toHaveBeenCalled()
    })
  })

  describe('occurredAtForCourierTap (Spec 0009, AC-7)', () => {
    test('returns receivedAt minus tapAgeMs without clamping when tap age is within bounds', async () => {
      const deliveryCreatedAt = new Date('2026-10-31T10:00:00.000Z')
      const delivery = { id: 'del-tap-unclamped', createdAt: deliveryCreatedAt }
      const receivedAt = new Date('2026-10-31T12:00:00.000Z')
      const tapAgeMs = 15 * 60 * 1000 // 15 mins
      const tap = { receivedAt, tapAgeMs }

      // Latest job step happened at 11:00 (well before tap time 11:45)
      const latestJobStepTime = new Date('2026-10-31T11:00:00.000Z')
      mockDeliveryEventRepository.findLatestJobStepOccurredAt.mockResolvedValue(latestJobStepTime)

      const result = await service.occurredAtForCourierTap(delivery, tap)

      // 12:00 minus 15 mins = 11:45. Floor is 11:00. No clamping!
      const expected = new Date('2026-10-31T11:45:00.000Z')
      expect(result).toEqual(expected)
      expect(result.getTime()).toBe(receivedAt.getTime() - tapAgeMs)
    })

    test('uses latest successful job step occurredAt as floor when present', async () => {
      const delivery = { id: 'del-tap-1', createdAt: new Date('2026-10-31T10:00:00.000Z') }
      const tap = {
        receivedAt: new Date('2026-10-31T12:00:00.000Z'),
        tapAgeMs: 30 * 60 * 1000, // 30 mins ago = 11:30
      }
      // Latest job step happened at 11:45
      const latestJobStepTime = new Date('2026-10-31T11:45:00.000Z')
      mockDeliveryEventRepository.findLatestJobStepOccurredAt.mockResolvedValue(latestJobStepTime)

      const result = await service.occurredAtForCourierTap(delivery, tap)

      expect(mockDeliveryEventRepository.findLatestJobStepOccurredAt).toHaveBeenCalledWith('del-tap-1')
      // Floor (11:45) is later than tapped (11:30), so clamped to floor
      expect(result).toEqual(latestJobStepTime)
    })

    test('falls back to delivery.createdAt as floor when no successful job step event exists', async () => {
      const deliveryCreatedAt = new Date('2026-10-31T11:45:00.000Z')
      const delivery = { id: 'del-tap-2', createdAt: deliveryCreatedAt }
      const tap = {
        receivedAt: new Date('2026-10-31T12:00:00.000Z'),
        tapAgeMs: 30 * 60 * 1000, // 30 mins ago = 11:30
      }
      mockDeliveryEventRepository.findLatestJobStepOccurredAt.mockResolvedValue(null)

      const result = await service.occurredAtForCourierTap(delivery, tap)

      expect(mockDeliveryEventRepository.findLatestJobStepOccurredAt).toHaveBeenCalledWith('del-tap-2')
      // Falls back to createdAt as floor (11:45), clamping 11:30 up to 11:45
      expect(result).toEqual(deliveryCreatedAt)
    })

    test('logs a warning when tapAgeMs is above one hour (TAP_AGE_WORTH_A_LOOK_MS), holding delivery id and no personal data', async () => {
      const warnSpy = jest.spyOn((service as any).logger, 'warn').mockImplementation(() => {})
      const delivery = { id: 'del-tap-warn', createdAt: new Date('2026-10-31T10:00:00.000Z') }
      mockDeliveryEventRepository.findLatestJobStepOccurredAt.mockResolvedValue(null)

      // 65 minutes > TAP_AGE_WORTH_A_LOOK_MS (60 minutes)
      const tap = {
        receivedAt: new Date('2026-10-31T12:00:00.000Z'),
        tapAgeMs: 65 * 60 * 1000,
      }

      await service.occurredAtForCourierTap(delivery, tap)

      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('Delivery del-tap-warn: a rider\'s step arrived 65 min after its tap')
      )
      const logMessage = warnSpy.mock.calls[0]?.[0] as string
      // Confirm message holds delivery id and no personal data
      expect(logMessage).toContain('del-tap-warn')
      expect(logMessage).not.toMatch(/name|phone|email|address|street|note/i)
      warnSpy.mockRestore()
    })

    test('does not log a warning when tapAgeMs is at or below one hour (TAP_AGE_WORTH_A_LOOK_MS)', async () => {
      const warnSpy = jest.spyOn((service as any).logger, 'warn').mockImplementation(() => {})
      const delivery = { id: 'del-tap-nowarn', createdAt: new Date('2026-10-31T10:00:00.000Z') }
      mockDeliveryEventRepository.findLatestJobStepOccurredAt.mockResolvedValue(null)

      // Exactly 60 minutes (= TAP_AGE_WORTH_A_LOOK_MS)
      await service.occurredAtForCourierTap(delivery, {
        receivedAt: new Date('2026-10-31T12:00:00.000Z'),
        tapAgeMs: TAP_AGE_WORTH_A_LOOK_MS,
      })

      // 30 minutes (< TAP_AGE_WORTH_A_LOOK_MS)
      await service.occurredAtForCourierTap(delivery, {
        receivedAt: new Date('2026-10-31T12:00:00.000Z'),
        tapAgeMs: 30 * 60 * 1000,
      })

      expect(warnSpy).not.toHaveBeenCalled()
      warnSpy.mockRestore()
    })
  })

  describe('Late step with no legal transition (Spec 0009, Decision 20.13)', () => {
    test('event carrying occurredAt with no legal transition saves a failed row and performs no other side effects', async () => {
      // Delivery was cancelled by admin meanwhile
      mockDeliveryRepository.findByIdOrThrow.mockResolvedValue({
        id: 'del-cancelled',
        status: EnumDeliveryStatus.CANCELED,
        courierId: 'courier-1',
        partnerId: null,
      } as any)

      const tapTime = new Date('2026-10-31T11:55:00.000Z')
      const event: DeliveryDroppedOffEvent = {
        deliveryId: 'del-cancelled',
        type: EnumDeliveryEventType.DROPPED_OFF,
        actor: EnumEventActor.COURIER,
        source: EnumDeliveryEventSource.OPENCOURIER,
        occurredAt: tapTime,
        deliveredData: {},
      }

      await service.processDeliveryEvent(event)

      // Saved as failed row with transitionSuccessful: false, oldStatus: CANCELED, same occurredAt
      expect(mockDeliveryEventRepository.create).toHaveBeenCalledTimes(1)
      expect(mockDeliveryEventRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          deliveryId: 'del-cancelled',
          type: EnumDeliveryEventType.DROPPED_OFF,
          occurredAt: tapTime,
          transitionSuccessful: false,
          oldStatus: EnumDeliveryStatus.CANCELED,
          message: expect.stringContaining('No transition from CANCELED via DROPPED_OFF'),
        })
      )

      // Nothing else happens: no status update, no webhook, no websocket dispatch
      expect(mockDeliveryRepository.update).not.toHaveBeenCalled()
      expect(mockWebsocketDispatcher.dispatchDeliveryStatusUpdated).not.toHaveBeenCalled()
      expect(mockPartnerWebhookService.sendDeliveryUpdatePartnerWebhook).not.toHaveBeenCalled()
    })

    test('same event WITHOUT occurredAt with no legal transition is dropped with no row saved', async () => {
      mockDeliveryRepository.findByIdOrThrow.mockResolvedValue({
        id: 'del-cancelled-notap',
        status: EnumDeliveryStatus.CANCELED,
        courierId: 'courier-1',
        partnerId: null,
      } as any)

      const event: DeliveryDroppedOffEvent = {
        deliveryId: 'del-cancelled-notap',
        type: EnumDeliveryEventType.DROPPED_OFF,
        actor: EnumEventActor.COURIER,
        source: EnumDeliveryEventSource.OPENCOURIER,
        deliveredData: {},
      }

      await service.processDeliveryEvent(event)

      // Event is silently dropped with no row saved
      expect(mockDeliveryEventRepository.create).not.toHaveBeenCalled()
      expect(mockDeliveryRepository.update).not.toHaveBeenCalled()
      expect(mockWebsocketDispatcher.dispatchDeliveryStatusUpdated).not.toHaveBeenCalled()
      expect(mockPartnerWebhookService.sendDeliveryUpdatePartnerWebhook).not.toHaveBeenCalled()
    })
  })

  describe('saveDeliveryEvent writes occurredAt on success and failure rows (Spec 0009, AC-4, AC-7, AC-9)', () => {
    test('writes occurredAt to repository create call on successful transition when present', async () => {
      mockDeliveryRepository.findByIdOrThrow.mockResolvedValue({
        id: 'del-success',
        status: EnumDeliveryStatus.ACCEPTED,
        courierId: 'courier-1',
        partnerId: null,
      } as any)

      const tapTime = new Date('2026-10-31T11:58:00.000Z')
      const event: DeliveryDispatchedEvent = {
        deliveryId: 'del-success',
        type: EnumDeliveryEventType.DISPATCHED,
        actor: EnumEventActor.COURIER,
        source: EnumDeliveryEventSource.OPENCOURIER,
        occurredAt: tapTime,
      }

      await service.processDeliveryEvent(event)

      expect(mockDeliveryEventRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          deliveryId: 'del-success',
          type: EnumDeliveryEventType.DISPATCHED,
          occurredAt: tapTime,
          transitionSuccessful: true,
        })
      )
    })

    test('leaves occurredAt out of repository create call when event has none', async () => {
      mockDeliveryRepository.findByIdOrThrow.mockResolvedValue({
        id: 'del-no-tap',
        status: EnumDeliveryStatus.ACCEPTED,
        courierId: 'courier-1',
        partnerId: null,
      } as any)

      const event: DeliveryDispatchedEvent = {
        deliveryId: 'del-no-tap',
        type: EnumDeliveryEventType.DISPATCHED,
        actor: EnumEventActor.COURIER,
        source: EnumDeliveryEventSource.OPENCOURIER,
      }

      await service.processDeliveryEvent(event)

      const createCall = mockDeliveryEventRepository.create.mock.calls[0]?.[0]
      expect(createCall).toBeDefined()
      expect(createCall?.occurredAt).toBeUndefined()
    })

    test('writes occurredAt to repository create call on failed (catch) transition row when present', async () => {
      // Transition from ASSIGNING_COURIER to DISPATCHED without courierId throws NotFoundException, hitting catch block
      mockDeliveryRepository.findByIdOrThrow.mockResolvedValue({
        id: 'del-failed',
        status: EnumDeliveryStatus.ASSIGNING_COURIER,
        courierId: null,
        partnerId: null,
      } as any)

      const tapTime = new Date('2026-10-31T11:58:00.000Z')
      const event: DeliveryDispatchedEvent = {
        deliveryId: 'del-failed',
        type: EnumDeliveryEventType.DISPATCHED,
        actor: EnumEventActor.COURIER,
        source: EnumDeliveryEventSource.OPENCOURIER,
        occurredAt: tapTime,
      }

      await service.processDeliveryEvent(event)

      expect(mockDeliveryEventRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          deliveryId: 'del-failed',
          type: EnumDeliveryEventType.DISPATCHED,
          occurredAt: tapTime,
          transitionSuccessful: false,
        })
      )
    })
  })

  describe('pickupReadyAt and dropoffReadyAt use occurredAt (Spec 0009, AC-12)', () => {
    test('at PICKED_UP, pickupReadyAt is event occurredAt when present', async () => {
      mockDeliveryRepository.findByIdOrThrow.mockResolvedValue({
        id: 'del-pickup',
        status: EnumDeliveryStatus.DISPATCHED,
        courierId: 'courier-1',
        partnerId: null,
      } as any)

      const tapTime = new Date('2026-10-31T11:50:00.000Z')
      const event: DeliveryEvent = {
        deliveryId: 'del-pickup',
        type: EnumDeliveryEventType.PICKED_UP,
        actor: EnumEventActor.COURIER,
        source: EnumDeliveryEventSource.OPENCOURIER,
        occurredAt: tapTime,
      }

      await service.processDeliveryEvent(event)

      expect(mockDeliveryRepository.updateIfMatches).toHaveBeenCalledWith(
        'del-pickup',
        { status: EnumDeliveryStatus.DISPATCHED },
        expect.objectContaining({
          status: EnumDeliveryStatus.PICKED_UP,
          pickupReadyAt: tapTime,
        })
      )
    })

    test('at PICKED_UP without occurredAt, pickupReadyAt falls back to current time', async () => {
      mockDeliveryRepository.findByIdOrThrow.mockResolvedValue({
        id: 'del-pickup-now',
        status: EnumDeliveryStatus.DISPATCHED,
        courierId: 'courier-1',
        partnerId: null,
      } as any)

      const before = Date.now()
      const event: DeliveryEvent = {
        deliveryId: 'del-pickup-now',
        type: EnumDeliveryEventType.PICKED_UP,
        actor: EnumEventActor.COURIER,
        source: EnumDeliveryEventSource.OPENCOURIER,
      }

      await service.processDeliveryEvent(event)

      const updateCall = mockDeliveryRepository.updateIfMatches.mock.calls.find(
        (call: any) => call[0] === 'del-pickup-now' && (call[2] as any)?.status === EnumDeliveryStatus.PICKED_UP
      )
      expect(updateCall).toBeDefined()
      const pickupReadyAt = (updateCall?.[2] as any)?.pickupReadyAt as Date
      expect(pickupReadyAt).toBeInstanceOf(Date)
      expect(pickupReadyAt.getTime()).toBeGreaterThanOrEqual(before)
      expect(pickupReadyAt.getTime()).toBeLessThanOrEqual(Date.now())
    })

    test('at DROPPED_OFF, dropoffReadyAt is event occurredAt when present', async () => {
      mockDeliveryRepository.findByIdOrThrow.mockResolvedValue({
        id: 'del-dropoff',
        status: EnumDeliveryStatus.COURIER_ARRIVED_AT_DROPOFF_LOCATION,
        courierId: 'courier-1',
        partnerId: null,
      } as any)

      const tapTime = new Date('2026-10-31T11:55:00.000Z')
      const event: DeliveryDroppedOffEvent = {
        deliveryId: 'del-dropoff',
        type: EnumDeliveryEventType.DROPPED_OFF,
        actor: EnumEventActor.COURIER,
        source: EnumDeliveryEventSource.OPENCOURIER,
        occurredAt: tapTime,
        deliveredData: {},
      }

      await service.processDeliveryEvent(event)

      expect(mockDeliveryRepository.updateIfMatches).toHaveBeenCalledWith(
        'del-dropoff',
        { status: EnumDeliveryStatus.COURIER_ARRIVED_AT_DROPOFF_LOCATION },
        expect.objectContaining({
          status: EnumDeliveryStatus.DROPPED_OFF,
          dropoffReadyAt: tapTime,
        })
      )
    })

    test('at DROPPED_OFF without occurredAt, dropoffReadyAt falls back to current time', async () => {
      mockDeliveryRepository.findByIdOrThrow.mockResolvedValue({
        id: 'del-dropoff-now',
        status: EnumDeliveryStatus.COURIER_ARRIVED_AT_DROPOFF_LOCATION,
        courierId: 'courier-1',
        partnerId: null,
      } as any)

      const before = Date.now()
      const event: DeliveryDroppedOffEvent = {
        deliveryId: 'del-dropoff-now',
        type: EnumDeliveryEventType.DROPPED_OFF,
        actor: EnumEventActor.COURIER,
        source: EnumDeliveryEventSource.OPENCOURIER,
        deliveredData: {},
      }

      await service.processDeliveryEvent(event)

      const updateCall = mockDeliveryRepository.updateIfMatches.mock.calls.find(
        (call: any) => call[0] === 'del-dropoff-now' && (call[2] as any)?.status === EnumDeliveryStatus.DROPPED_OFF
      )
      expect(updateCall).toBeDefined()
      const dropoffReadyAt = (updateCall?.[2] as any)?.dropoffReadyAt as Date
      expect(dropoffReadyAt).toBeInstanceOf(Date)
      expect(dropoffReadyAt.getTime()).toBeGreaterThanOrEqual(before)
      expect(dropoffReadyAt.getTime()).toBeLessThanOrEqual(Date.now())
    })
  })

  // Row 242 (decisions run9.49 to run9.51): from pickup on, the estimated delivery time is the pickup moment plus the
  // quote's route minutes, written in the same conditional status write as the pickup moment. findRouteMinutes is
  // mocked on purpose (an older mock without it passes silently through the helper's catch).
  describe('row 242: the estimated delivery time at PICKED_UP', () => {
    const ROUTE_MINUTES = 12
    const MINUTE = 60_000
    let warn: jest.SpyInstance

    beforeEach(() => {
      ;(mockDeliveryRepository as any).findRouteMinutes = jest.fn().mockResolvedValue(ROUTE_MINUTES)
      warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
      jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined)
    })
    afterEach(() => jest.restoreAllMocks())

    const pickedUp = (deliveryId: string, occurredAt?: Date): DeliveryEvent => ({
      deliveryId,
      type: EnumDeliveryEventType.PICKED_UP,
      actor: EnumEventActor.COURIER,
      source: EnumDeliveryEventSource.OPENCOURIER,
      ...(occurredAt ? { occurredAt } : {}),
    })
    const statusWrites = () =>
      mockDeliveryRepository.updateIfMatches.mock.calls.filter(
        (call: any) => (call[2] as any)?.status === EnumDeliveryStatus.PICKED_UP
      )

    test('a late tap (sent without signal): the estimate is the tap time plus the route minutes, in the status write', async () => {
      mockDeliveryRepository.findByIdOrThrow.mockResolvedValue({
        id: 'del-eta',
        status: EnumDeliveryStatus.DISPATCHED,
        courierId: 'courier-1',
        partnerId: null,
        deliveryQuoteId: 'quote-1',
        dropoffEta: new Date('2026-10-31T12:30:00.000Z'),
      } as any)
      // Tapped well before the event reached the server.
      const tapTime = new Date('2026-10-31T11:50:00.000Z')

      await service.processDeliveryEvent(pickedUp('del-eta', tapTime))

      expect((mockDeliveryRepository as any).findRouteMinutes).toHaveBeenCalledWith('quote-1')
      expect(mockDeliveryRepository.updateIfMatches).toHaveBeenCalledWith(
        'del-eta',
        { status: EnumDeliveryStatus.DISPATCHED },
        expect.objectContaining({
          status: EnumDeliveryStatus.PICKED_UP,
          pickupReadyAt: tapTime,
          dropoffEta: new Date(tapTime.getTime() + ROUTE_MINUTES * MINUTE),
        })
      )
      // No other write carries it: the conditional status write is the only place the estimate moves.
      expect(mockDeliveryRepository.update).not.toHaveBeenCalled()
      expect(statusWrites()).toHaveLength(1)
    })

    test('no tap time: the estimate is built from the same pickup moment stored as pickupReadyAt', async () => {
      mockDeliveryRepository.findByIdOrThrow.mockResolvedValue({
        id: 'del-eta-now',
        status: EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION,
        courierId: 'courier-1',
        partnerId: null,
        deliveryQuoteId: 'quote-1',
        dropoffEta: null,
      } as any)

      await service.processDeliveryEvent(pickedUp('del-eta-now'))

      const data = statusWrites()[0]?.[2] as any
      expect(data.pickupReadyAt).toBeInstanceOf(Date)
      expect(data.dropoffEta).toEqual(new Date(data.pickupReadyAt.getTime() + ROUTE_MINUTES * MINUTE))
    })

    test('the PICKED_UP record is the record of the move: it is saved, and no other event is written', async () => {
      mockDeliveryRepository.findByIdOrThrow.mockResolvedValue({
        id: 'del-eta-rec',
        status: EnumDeliveryStatus.DISPATCHED,
        courierId: 'courier-1',
        partnerId: null,
        deliveryQuoteId: 'quote-1',
      } as any)

      await service.processDeliveryEvent(pickedUp('del-eta-rec', new Date('2026-10-31T11:50:00.000Z')))

      const types = mockDeliveryEventRepository.create.mock.calls.map((call: any) => call[0].type)
      expect(types).toEqual([EnumDeliveryEventType.PICKED_UP])
      expect(mockDeliveryEventRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({ type: EnumDeliveryEventType.PICKED_UP, transitionSuccessful: true })
      )
    })

    test('a pickup that lost its race (the conditional write missed): the estimate is written nowhere else', async () => {
      mockDeliveryRepository.findByIdOrThrow.mockResolvedValue({
        id: 'del-eta-lost',
        status: EnumDeliveryStatus.DISPATCHED,
        courierId: 'courier-1',
        partnerId: null,
        deliveryQuoteId: 'quote-1',
        dropoffEta: new Date('2026-10-31T12:30:00.000Z'),
      } as any)
      mockDeliveryRepository.updateIfMatches.mockResolvedValue(false)

      await service.processDeliveryEvent(pickedUp('del-eta-lost', new Date('2026-10-31T11:50:00.000Z')))

      // The only write attempted is the conditional one, on the status read; it missed.
      expect(mockDeliveryRepository.updateIfMatches).toHaveBeenCalledTimes(1)
      expect(mockDeliveryRepository.updateIfMatches.mock.calls[0]?.[1]).toEqual({ status: EnumDeliveryStatus.DISPATCHED })
      expect(mockDeliveryRepository.update).not.toHaveBeenCalled()
      // Saved as a failed transition, as any lost step.
      expect(mockDeliveryEventRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({ type: EnumDeliveryEventType.PICKED_UP, transitionSuccessful: false })
      )
    })

    test('a route minutes read that throws: the pickup still lands, with no dropoffEta key, and a warning is logged', async () => {
      ;(mockDeliveryRepository as any).findRouteMinutes.mockRejectedValue(new Error('database gone'))
      mockDeliveryRepository.findByIdOrThrow.mockResolvedValue({
        id: 'del-eta-fail',
        status: EnumDeliveryStatus.DISPATCHED,
        courierId: 'courier-1',
        partnerId: null,
        deliveryQuoteId: 'quote-1',
        dropoffEta: new Date('2026-10-31T12:30:00.000Z'),
      } as any)
      const tapTime = new Date('2026-10-31T11:50:00.000Z')

      await service.processDeliveryEvent(pickedUp('del-eta-fail', tapTime))

      expect(statusWrites()).toHaveLength(1)
      const data = statusWrites()[0]?.[2] as any
      expect(data.pickupReadyAt).toEqual(tapTime)
      expect(data).not.toHaveProperty('dropoffEta')
      expect(mockDeliveryEventRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({ type: EnumDeliveryEventType.PICKED_UP, transitionSuccessful: true })
      )
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('quote-1'))
    })

    test('no route minutes (unknown quote): the status write carries no dropoffEta key, the stored one stays', async () => {
      ;(mockDeliveryRepository as any).findRouteMinutes.mockResolvedValue(null)
      mockDeliveryRepository.findByIdOrThrow.mockResolvedValue({
        id: 'del-eta-none',
        status: EnumDeliveryStatus.DISPATCHED,
        courierId: 'courier-1',
        partnerId: null,
        deliveryQuoteId: 'quote-gone',
        dropoffEta: new Date('2026-10-31T12:30:00.000Z'),
      } as any)

      await service.processDeliveryEvent(pickedUp('del-eta-none', new Date('2026-10-31T11:50:00.000Z')))

      expect(statusWrites()[0]?.[2]).not.toHaveProperty('dropoffEta')
    })

    test('reassigned after a pickup, then picked up again: the estimate is the second pickup plus the route minutes', async () => {
      // Back with a new rider after a reassign; the stored estimate is still the first pickup's.
      const firstPickup = new Date('2026-10-31T11:50:00.000Z')
      const secondPickup = new Date('2026-10-31T12:20:00.000Z')
      mockDeliveryRepository.findByIdOrThrow.mockResolvedValue({
        id: 'del-eta-again',
        status: EnumDeliveryStatus.ACCEPTED,
        courierId: 'courier-2',
        partnerId: null,
        deliveryQuoteId: 'quote-1',
        pickupReadyAt: firstPickup,
        dropoffEta: new Date(firstPickup.getTime() + ROUTE_MINUTES * MINUTE),
      } as any)

      await service.processDeliveryEvent(pickedUp('del-eta-again', secondPickup))

      expect(mockDeliveryRepository.updateIfMatches).toHaveBeenCalledWith(
        'del-eta-again',
        { status: EnumDeliveryStatus.ACCEPTED },
        expect.objectContaining({
          pickupReadyAt: secondPickup,
          dropoffEta: new Date(secondPickup.getTime() + ROUTE_MINUTES * MINUTE),
        })
      )
    })

    test('the drop off leaves the estimate as it was (the delivered moment is dropoffReadyAt)', async () => {
      mockDeliveryRepository.findByIdOrThrow.mockResolvedValue({
        id: 'del-eta-drop',
        status: EnumDeliveryStatus.COURIER_ARRIVED_AT_DROPOFF_LOCATION,
        courierId: null,
        partnerId: null,
        deliveryQuoteId: 'quote-1',
        dropoffEta: new Date('2026-10-31T12:30:00.000Z'),
      } as any)
      const event: DeliveryDroppedOffEvent = {
        deliveryId: 'del-eta-drop',
        type: EnumDeliveryEventType.DROPPED_OFF,
        actor: EnumEventActor.COURIER,
        source: EnumDeliveryEventSource.OPENCOURIER,
        occurredAt: new Date('2026-10-31T12:25:00.000Z'),
        deliveredData: {},
      }

      await service.processDeliveryEvent(event)

      const write = mockDeliveryRepository.updateIfMatches.mock.calls.find(
        (call: any) => (call[2] as any)?.status === EnumDeliveryStatus.DROPPED_OFF
      )
      expect(write).toBeDefined()
      expect(write?.[2]).not.toHaveProperty('dropoffEta')
      expect((mockDeliveryRepository as any).findRouteMinutes).not.toHaveBeenCalled()
    })
  })

  describe('recordDropoffPointCorrectedEvent and saveDeliveryEvent courierId (Spec 0016 AC-9, AC-11)', () => {
    test('writes courierId for DROPOFF_POINT_CORRECTED event and keeps oldStatus = newStatus = current status', async () => {
      const deliveryId = 'del-dropoff-corr-1'
      const courierId = 'courier-r31-1'
      const status = EnumDeliveryStatus.PICKED_UP

      await service.recordDropoffPointCorrectedEvent(
        {
          deliveryId,
          type: EnumDeliveryEventType.DROPOFF_POINT_CORRECTED,
          actor: EnumEventActor.COURIER,
          source: EnumDeliveryEventSource.OPENCOURIER,
          courierId,
          message:
            'Drop off pin moved 141 m by the rider, from 39.36400, 22.94800 to 39.36500, 22.94900; saved customer updated',
        },
        status
      )

      expect(mockDeliveryEventRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          deliveryId,
          type: EnumDeliveryEventType.DROPOFF_POINT_CORRECTED,
          actor: EnumEventActor.COURIER,
          eventSource: EnumDeliveryEventSource.OPENCOURIER,
          courierId: 'courier-r31-1',
          transitionSuccessful: true,
          oldStatus: EnumDeliveryStatus.PICKED_UP,
          newStatus: EnumDeliveryStatus.PICKED_UP,
          message:
            'Drop off pin moved 141 m by the rider, from 39.36400, 22.94800 to 39.36500, 22.94900; saved customer updated',
        })
      )
    })
  })

  describe('TIP_CHANGED via writeWithEvents + unchangedStatusOutcome (Row 160 clause 5 & Row 210)', () => {
    test('saves in one transaction with transitionSuccessful true and oldStatus = newStatus = status, never through processDeliveryEvent', async () => {
      const processDeliveryEventSpy = jest.spyOn(service, 'processDeliveryEvent')
      const deliveryId = 'del-tip-1'
      const status = EnumDeliveryStatus.ASSIGNING_COURIER
      const tx = { txName: 'tip-tx-1' }
      ;(mockDeliveryRepository.inTransaction as jest.Mock).mockImplementationOnce(
        async (work: (t: unknown) => Promise<unknown>) => work(tx)
      )
      const event: DeliveryTipChangedEvent = {
        deliveryId,
        type: EnumDeliveryEventType.TIP_CHANGED,
        actor: EnumEventActor.PARTNER,
        source: EnumDeliveryEventSource.PARTNER_APP,
        message: 'Tip changed by the restaurant from 150 to 0 EUR (cents)',
        messageCode: 'TIP_CHANGED_BY_RESTAURANT',
        messageParams: { oldTip: 150, newTip: 0, currency: 'EUR' },
      }

      const written = await service.writeWithEvents(
        deliveryId,
        { status, tips: 150 },
        { tips: 0 },
        [{ event, outcome: unchangedStatusOutcome(status) }]
      )

      expect(written).toBe(true)
      expect(mockDeliveryRepository.updateIfMatches).toHaveBeenCalledWith(deliveryId, { status, tips: 150 }, { tips: 0 }, tx)
      expect(mockDeliveryEventRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          deliveryId,
          type: EnumDeliveryEventType.TIP_CHANGED,
          actor: EnumEventActor.PARTNER,
          eventSource: EnumDeliveryEventSource.PARTNER_APP,
          transitionSuccessful: true,
          oldStatus: status,
          newStatus: status,
          message: 'Tip changed by the restaurant from 150 to 0 EUR (cents)',
          messageCode: 'TIP_CHANGED_BY_RESTAURANT',
          messageParams: { oldTip: 150, newTip: 0, currency: 'EUR' },
        }),
        tx
      )
      // courierId is not present / undefined on a tip change before rider holds
      const createArg = mockDeliveryEventRepository.create.mock.calls[0]?.[0]
      expect(createArg?.courierId).toBeUndefined()
      expect(processDeliveryEventSpy).not.toHaveBeenCalled()
    })

    test('preserves the given status as both oldStatus and newStatus for CREATED status too', async () => {
      const processDeliveryEventSpy = jest.spyOn(service, 'processDeliveryEvent')
      const deliveryId = 'del-tip-2'
      const status = EnumDeliveryStatus.CREATED
      const tx = { txName: 'tip-tx-2' }
      ;(mockDeliveryRepository.inTransaction as jest.Mock).mockImplementationOnce(
        async (work: (t: unknown) => Promise<unknown>) => work(tx)
      )
      const event: DeliveryTipChangedEvent = {
        deliveryId,
        type: EnumDeliveryEventType.TIP_CHANGED,
        actor: EnumEventActor.PARTNER,
        source: EnumDeliveryEventSource.PARTNER_APP,
        message: 'Tip changed by the restaurant from 0 to 300 EUR (cents)',
        messageCode: 'TIP_CHANGED_BY_RESTAURANT',
        messageParams: { oldTip: 0, newTip: 300, currency: 'EUR' },
      }

      const written = await service.writeWithEvents(
        deliveryId,
        { status, tips: 0 },
        { tips: 300 },
        [{ event, outcome: unchangedStatusOutcome(status) }]
      )

      expect(written).toBe(true)
      expect(mockDeliveryRepository.updateIfMatches).toHaveBeenCalledWith(deliveryId, { status, tips: 0 }, { tips: 300 }, tx)
      expect(mockDeliveryEventRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          deliveryId,
          type: EnumDeliveryEventType.TIP_CHANGED,
          actor: EnumEventActor.PARTNER,
          eventSource: EnumDeliveryEventSource.PARTNER_APP,
          transitionSuccessful: true,
          oldStatus: EnumDeliveryStatus.CREATED,
          newStatus: EnumDeliveryStatus.CREATED,
          message: 'Tip changed by the restaurant from 0 to 300 EUR (cents)',
          messageCode: 'TIP_CHANGED_BY_RESTAURANT',
          messageParams: { oldTip: 0, newTip: 300, currency: 'EUR' },
        }),
        tx
      )
      expect(processDeliveryEventSpy).not.toHaveBeenCalled()
    })
  })

  describe('refuseIfCourierOffline (Row 219)', () => {
    test('throws ConflictException (409) with RIDER_OFFLINE_SENTENCE when courier is OFFLINE', async () => {
      mockCourierRepository.findById.mockResolvedValueOnce({
        id: 'courier-offline-1',
        status: EnumCourierStatus.OFFLINE,
      } as any)

      const refused = service.refuseIfCourierOffline('courier-offline-1')
      await expect(refused).rejects.toBeInstanceOf(ConflictException)
      await expect(refused).rejects.toMatchObject({
        status: 409,
        message: RIDER_OFFLINE_SENTENCE,
      })
      expect(mockCourierRepository.findById).toHaveBeenCalledWith('courier-offline-1')
    })

    test('passes without error when courier is ONLINE', async () => {
      mockCourierRepository.findById.mockResolvedValueOnce({
        id: 'courier-online-1',
        status: EnumCourierStatus.ONLINE,
      } as any)

      await expect(service.refuseIfCourierOffline('courier-online-1')).resolves.toBeUndefined()
      expect(mockCourierRepository.findById).toHaveBeenCalledWith('courier-online-1')
    })

    // Last call riders can still take one final job, matching automatic dispatch rules.
    test('passes without error when courier is LAST_CALL', async () => {
      mockCourierRepository.findById.mockResolvedValueOnce({
        id: 'courier-last-call-1',
        status: EnumCourierStatus.LAST_CALL,
      } as any)

      await expect(service.refuseIfCourierOffline('courier-last-call-1')).resolves.toBeUndefined()
      expect(mockCourierRepository.findById).toHaveBeenCalledWith('courier-last-call-1')
    })

    test('passes without error when courier is not found (null)', async () => {
      mockCourierRepository.findById.mockResolvedValueOnce(null)

      await expect(service.refuseIfCourierOffline('courier-unknown-1')).resolves.toBeUndefined()
      expect(mockCourierRepository.findById).toHaveBeenCalledWith('courier-unknown-1')
    })
  })

  describe('refuseIfCourierInSos (Pin 7, Spec 0022 AC-7, Row 219)', () => {
    // Row 219 (review fix): always throws ConflictException (409 COURIER_IN_SOS), never CantUpdateDeliveryStatusError,
    // on every path including the rider's own accept.
    test('throws ConflictException (409) with SOS_SENTENCES.courierInSos when courier has an active SOS', async () => {
      mockCourierRepository.hasActiveSos.mockResolvedValueOnce(true)

      const refused = service.refuseIfCourierInSos('courier-sos-1')
      await expect(refused).rejects.toBeInstanceOf(ConflictException)
      await expect(refused).rejects.not.toBeInstanceOf(CantUpdateDeliveryStatusError)
      await expect(refused).rejects.toMatchObject({
        status: 409,
        message: SOS_SENTENCES.courierInSos,
      })
      expect(mockCourierRepository.hasActiveSos).toHaveBeenCalledWith('courier-sos-1')
    })

    test('resolves without error when courier has no active SOS', async () => {
      mockCourierRepository.hasActiveSos.mockResolvedValueOnce(false)

      await expect(service.refuseIfCourierInSos('courier-free-1')).resolves.toBeUndefined()
      expect(mockCourierRepository.hasActiveSos).toHaveBeenCalledWith('courier-free-1')
    })
  })

  describe('review request events refused by processDeliveryEvent (Spec 0038 AC-4, AC-16)', () => {
    test.each([
      EnumDeliveryEventType.REVIEW_REQUESTED,
      EnumDeliveryEventType.REVIEW_ANSWERED,
      EnumDeliveryEventType.COURIER_PAID_FOR_REVIEW,
    ])('refuses %s with CantUpdateDeliveryStatusError and records failed event', async (type) => {
      mockDeliveryRepository.findByIdOrThrow.mockResolvedValueOnce({
        id: 'del-review-1',
        status: EnumDeliveryStatus.DROPPED_OFF,
        courierId: 'courier-1',
      } as any)

      await service.processDeliveryEvent({
        deliveryId: 'del-review-1',
        type,
        actor: EnumEventActor.COURIER,
        source: EnumDeliveryEventSource.OPENCOURIER,
      } as any)

      expect(mockDeliveryEventRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          deliveryId: 'del-review-1',
          type,
          transitionSuccessful: false,
          oldStatus: EnumDeliveryStatus.DROPPED_OFF,
          newStatus: null,
          message: `${type} is recorded by a review request only`,
        })
      )
    })
  })

  describe('clearLocationIfOfflineAndFree invocations (Spec 0038 AC-15)', () => {
    test('clears location for single courier when courier status switches to OFFLINE', async () => {
      await service.handleCourierStatusChanged('courier-off-1', EnumCourierStatus.OFFLINE)

      expect(mockCourierRepository.clearLocationIfOfflineAndFree).toHaveBeenCalledWith('courier-off-1')
    })

    test('clears location for all free offline couriers after a successful status-changing event', async () => {
      await (service as any).saveDeliveryEvent(
        {
          deliveryId: 'del-step-1',
          type: EnumDeliveryEventType.DROPPED_OFF,
          actor: EnumEventActor.COURIER,
          source: EnumDeliveryEventSource.OPENCOURIER,
        },
        {
          transitionSuccessful: true,
          oldStatus: EnumDeliveryStatus.ON_THE_WAY,
          newStatus: EnumDeliveryStatus.DROPPED_OFF,
        }
      )

      expect(mockCourierRepository.clearLocationIfOfflineAndFree).toHaveBeenCalledWith()
    })

    test('does not clear location when oldStatus or newStatus is null (e.g. review events)', async () => {
      mockCourierRepository.clearLocationIfOfflineAndFree.mockClear()

      await (service as any).saveDeliveryEvent(
        {
          deliveryId: 'del-review-null-statuses',
          type: EnumDeliveryEventType.REVIEW_REQUESTED,
          actor: EnumEventActor.COURIER,
          source: EnumDeliveryEventSource.OPENCOURIER,
          courierId: 'courier-r1',
        },
        {
          transitionSuccessful: true,
          oldStatus: null,
          newStatus: null,
        }
      )

      expect(mockCourierRepository.clearLocationIfOfflineAndFree).not.toHaveBeenCalled()
    })
  })

  describe('saveDeliveryEvent courierId whitelist for review events (Spec 0038 AC-4)', () => {
    test.each([
      EnumDeliveryEventType.REVIEW_REQUESTED,
      EnumDeliveryEventType.REVIEW_ANSWERED,
      EnumDeliveryEventType.COURIER_PAID_FOR_REVIEW,
    ])('stores courierId on %s event row', async (type) => {
      await (service as any).saveDeliveryEvent(
        {
          deliveryId: 'del-whitelist-1',
          type,
          actor: EnumEventActor.COURIER,
          source: EnumDeliveryEventSource.OPENCOURIER,
          courierId: 'courier-wl-1',
        },
        {
          transitionSuccessful: true,
          oldStatus: null,
          newStatus: null,
        }
      )

      expect(mockDeliveryEventRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          deliveryId: 'del-whitelist-1',
          type,
          courierId: 'courier-wl-1',
          oldStatus: null,
          newStatus: null,
        })
      )
    })
  })
})

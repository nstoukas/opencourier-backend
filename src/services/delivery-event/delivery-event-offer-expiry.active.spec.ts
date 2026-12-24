import { ConfigService } from '@nestjs/config'
import {
  EnumCourierStatus,
  EnumCourierStatusChangeCause,
  EnumDeliveryEventSource,
  EnumDeliveryEventType,
  EnumDeliveryStatus,
  EnumEventActor,
  Prisma,
} from '@prisma/types'
import { EnumCourierMatcherType } from 'src/shared-types/courier-matching'
import { DeliveryEventService } from './delivery-event.service'
import { WebsocketDispatcher } from '../websocket/models/WebsocketDispatcher'
import { CourierRepository } from 'src/persistence/repositories/courier.repository'
import { DeliveryRepository } from 'src/persistence/repositories/delivery.repository'
import { DeliveryEventRepository } from 'src/persistence/repositories/delivery-event.repository'
import { TaskBusScheduler } from '../taskBus/models/TaskBusScheduler'
import { TaskBusService } from '../taskBus/taskBus.service'
import { PartnerWebhookService } from '../partner-webhooks/partner-webhooks.service'
import { DeliveryMatchingService } from '../delivery-matching/delivery-matching.service'
import { DeliveryCalculationService } from '../delivery-calculation/delivery-calculation.service'
import { BullMQService } from 'src/integrations/bullMQ/bullMQ.service'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { CacheService } from '../cache/cache.service'
import {
  DeliveryCreatedEvent,
  DeliveryOfferExpiredEvent,
  DeliveryReassignedEvent,
  DeliveryRejectedEvent,
} from 'src/shared-types'
import { OfferPushService } from '../pushNotification/offer-push.service'
import { CourierCourierRestApiController } from 'src/rest-api/courier/courier/courier.courier.rest-api.controller'

describe('DeliveryEventService - Offer Expiry (Spec 0002)', () => {
  let service: DeliveryEventService

  let mockConfigService: jest.Mocked<ConfigService>
  let mockWebsocketDispatcher: jest.Mocked<WebsocketDispatcher>
  let mockCourierRepository: jest.Mocked<CourierRepository>
  let mockDeliveryRepository: jest.Mocked<DeliveryRepository>
  const fakeTx = {} as any
  let mockDeliveryEventRepository: jest.Mocked<DeliveryEventRepository>
  let mockTaskScheduler: jest.Mocked<TaskBusScheduler>
  let mockTaskBusService: jest.Mocked<TaskBusService>
  let mockPartnerWebhookService: jest.Mocked<PartnerWebhookService>
  let mockDeliveryMatchingService: jest.Mocked<DeliveryMatchingService>
  let mockDeliveryCalculationService: jest.Mocked<DeliveryCalculationService>
  let mockBullMQService: jest.Mocked<BullMQService>
  let mockConfigDomainService: any
  let mockCacheService: jest.Mocked<CacheService>

  const defaultCalculationAmounts = {
    totalCost: 1000,
    totalCompensation: 800,
    fee: 200,
    feePercentage: 20,
  }

  beforeEach(() => {
    mockConfigService = {
      get: jest.fn(),
    } as unknown as jest.Mocked<ConfigService>

    mockWebsocketDispatcher = {
      sendOfferToCourier: jest.fn().mockResolvedValue(undefined),
      sendOfferEnded: jest.fn().mockResolvedValue(undefined),
      dispatchDeliveryStatusUpdated: jest.fn().mockResolvedValue(undefined),
    } as unknown as jest.Mocked<WebsocketDispatcher>

    mockCourierRepository = {
      findByIdOrThrow: jest.fn().mockResolvedValue({ id: 'courier-1', userId: 'user-courier-1' } as any),
      findById: jest.fn().mockResolvedValue({ id: 'courier-1', userId: 'user-courier-1' } as any),
      updateById: jest.fn().mockResolvedValue({} as any),
      changeStatus: jest.fn().mockResolvedValue({} as any),
      findNamesByIds: jest.fn().mockResolvedValue(new Map()),
      hasActiveSos: jest.fn().mockResolvedValue(false),
    } as unknown as jest.Mocked<CourierRepository>

    mockDeliveryRepository = {
      findByIdOrThrow: jest.fn(),
      findById: jest.fn(),
      update: jest.fn().mockImplementation((id, data) => Promise.resolve({ id, ...data })),
      updateIfMatches: jest.fn().mockResolvedValue(true),
      inTransaction: jest.fn(async (work: any) => work(fakeTx)),
      claimOfferWithinBox: jest.fn().mockResolvedValue('CLAIMED'),
      claimForRiderWithinBox: jest.fn().mockResolvedValue({ outcome: 'CLAIMED', heldUnits: 0, deliveryUnits: 50 }),
      findOpenOffersForCourier: jest.fn().mockResolvedValue([]),
      findIdsWaitingForCourierOldestFirst: jest.fn().mockResolvedValue([]),
      findLatestNoCourierAvailableAt: jest.fn().mockResolvedValue(new Map()),
    } as unknown as jest.Mocked<DeliveryRepository>

    mockDeliveryEventRepository = {
      create: jest.fn().mockResolvedValue({ id: 'evt-1' } as any),
      findLatestOfTypes: jest.fn().mockResolvedValue(null),
    } as unknown as jest.Mocked<DeliveryEventRepository>

    mockTaskScheduler = {
      scheduleTask: jest.fn().mockResolvedValue(undefined),
    } as unknown as jest.Mocked<TaskBusScheduler>

    mockTaskBusService = {
      registerTaskHandler: jest.fn(),
    } as unknown as jest.Mocked<TaskBusService>

    mockPartnerWebhookService = {
      recordStatusChange: jest.fn().mockResolvedValue(undefined),
    } as unknown as jest.Mocked<PartnerWebhookService>

    mockDeliveryMatchingService = {
      findCourierForDelivery: jest.fn(),
      matchDeliveryToCourier: jest.fn(),
    } as unknown as jest.Mocked<DeliveryMatchingService>

    mockDeliveryCalculationService = {
      calculateDeliveryAmountsForMatchedCourier: jest.fn().mockResolvedValue(defaultCalculationAmounts),
    } as unknown as jest.Mocked<DeliveryCalculationService>

    mockBullMQService = {
      addJob: jest.fn().mockResolvedValue(undefined),
      removeDelayedJobsWithIdPrefix: jest.fn().mockResolvedValue([]),
    } as unknown as jest.Mocked<BullMQService>

    mockConfigDomainService = {
      instanceConfig: {
        getOfferExpiryEnabled: jest.fn().mockResolvedValue(true),
        getOfferTimingEnabled: jest.fn().mockResolvedValue(false),
        getOfferExpirySeconds: jest.fn().mockResolvedValue(20),
        getNoCourierRetrySeconds: jest.fn().mockResolvedValue(30),
        getOfferSkipMinutes: jest.fn().mockResolvedValue(20),
      },
    }

    mockCacheService = {
      getOrDefault: jest.fn().mockResolvedValue([]),
      save: jest.fn().mockResolvedValue(undefined),
      delete: jest.fn().mockResolvedValue(undefined),
      addWithOwnExpiry: jest.fn().mockResolvedValue(undefined),
      removeMember: jest.fn().mockResolvedValue(undefined),
      membersStillCounting: jest.fn().mockResolvedValue([]),
    } as unknown as jest.Mocked<CacheService>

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
      mockBullMQService,
      mockConfigDomainService,
      mockCacheService,
      // Spec 0003 added the offer push service; push is not under test here.
      { newOffer: jest.fn(), jobTakenAway: jest.fn(), offerEnded: jest.fn() } as unknown as OfferPushService,
      // No dispatch stop is on in these tests (spec 0014).
      { findOn: jest.fn().mockResolvedValue(null) } as any,
      { getRoute: jest.fn() } as any,
      {} as any,
      {} as any,
      { closeOpenForDelivery: jest.fn().mockResolvedValue(undefined) } as any
    )
  })

  describe('Task registration on startup', () => {
    it('registers handlers for offer-expiry and no-courier-retry tasks', () => {
      expect(mockTaskBusService.registerTaskHandler).toHaveBeenCalledWith('offer-expiry', expect.any(Function))
      expect(mockTaskBusService.registerTaskHandler).toHaveBeenCalledWith('no-courier-retry', expect.any(Function))
    })
  })

  describe('1. Offer step (AC-1, AC-2)', () => {
    it('with expiry ON (20s): calculates amounts, updates delivery in ONE updateIfMatches, saves OFFERED (SYSTEM, courierId), and schedules offer-expiry job', async () => {
      const deliveryId = 'del-offer-1'
      mockDeliveryRepository.findByIdOrThrow.mockResolvedValue({
        id: deliveryId,
        status: EnumDeliveryStatus.CREATED,
        matchedCourierId: null,
        courierId: null,
        partnerId: 'partner-1',
      } as any)

      mockDeliveryMatchingService.findCourierForDelivery.mockResolvedValueOnce({
        courier: { id: 'courier-1', userId: 'user-courier-1' } as any,
        delivery: {} as any,
        pickupLocation: {} as any,
        travelSeconds: null,
      })

      const createdEvent: DeliveryCreatedEvent = {
        deliveryId,
        type: EnumDeliveryEventType.CREATED,
        actor: EnumEventActor.PARTNER,
        source: EnumDeliveryEventSource.PARTNER_APP,
      }

      await service.processDeliveryEvent(createdEvent)

      // 1. Amounts were calculated for matched courier BEFORE offer is written
      expect(mockDeliveryCalculationService.calculateDeliveryAmountsForMatchedCourier).toHaveBeenCalledWith({
        deliveryId,
        courierId: 'courier-1',
      })

      // In the happy path the only write that sets matchedCourierId is the claimOfferWithinBox call
      // made after calculateDeliveryAmountsForMatchedCourier resolved (mock invocationCallOrder).
      // The status transition (CREATED -> ASSIGNING_COURIER) is an updateIfMatches call (decision 32.17).
      const offerWrites = mockDeliveryRepository.claimOfferWithinBox.mock.calls.filter(
        (call) => (call[3] as any)?.matchedCourierId !== undefined
      )
      expect(offerWrites).toHaveLength(1)
      const calcCallOrder =
        mockDeliveryCalculationService.calculateDeliveryAmountsForMatchedCourier.mock.invocationCallOrder[0]
      const offerWriteCallOrder = mockDeliveryRepository.claimOfferWithinBox.mock.invocationCallOrder.find(
        (order) => order > calcCallOrder!
      )
      expect(calcCallOrder).toBeDefined()
      expect(offerWriteCallOrder).toBeDefined()
      expect(calcCallOrder!).toBeLessThan(offerWriteCallOrder!)

      // No repository write of any kind via deliveryRepository.update sets matchedCourierId, offeredAt or offerExpiresAt
      expect(mockDeliveryRepository.update).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ matchedCourierId: expect.anything() })
      )
      expect(mockDeliveryRepository.update).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ offeredAt: expect.anything() })
      )
      expect(mockDeliveryRepository.update).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ offerExpiresAt: expect.anything() })
      )
      for (const [, data] of mockDeliveryRepository.update.mock.calls) {
        expect(data).not.toHaveProperty('matchedCourierId')
        expect(data).not.toHaveProperty('offeredAt')
        expect(data).not.toHaveProperty('offerExpiresAt')
      }

      // 2. claimOfferWithinBox is called once with conditional check and offer fields
      expect(mockDeliveryRepository.claimOfferWithinBox).toHaveBeenCalledWith(
        deliveryId,
        'courier-1',
        {
          status: EnumDeliveryStatus.ASSIGNING_COURIER,
          matchedCourierId: null,
          courierId: null,
        },
        expect.objectContaining({
          matchedCourierId: 'courier-1',
          offeredAt: expect.any(Date),
          offerExpiresAt: expect.any(Date),
          totalCost: 1000,
          totalCompensation: 800,
          fee: 200,
          feePercentage: 20,
        }),
        true
      )

      // Verify offerExpiresAt is approximately offeredAt + 20 seconds
      const updateData = offerWrites[0]![3] as any
      const diffMs = updateData.offerExpiresAt.getTime() - updateData.offeredAt.getTime()
      expect(diffMs).toBe(20 * 1000)

      // 3. OFFERED event is saved with actor SYSTEM, courierId
      expect(mockDeliveryEventRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          deliveryId,
          type: EnumDeliveryEventType.OFFERED,
          actor: EnumEventActor.SYSTEM,
          courierId: 'courier-1',
          eventSource: EnumDeliveryEventSource.OPENCOURIER,
          newStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
          message: expect.stringContaining('answer by'),
        })
      )

      // 4. Delayed BullMQ job is enqueued with delay (20 + 3) * 1000 = 23000 ms and custom jobId
      const expectedJobId = `offer-expiry-${deliveryId}-${updateData.offeredAt.getTime()}`
      expect(mockBullMQService.addJob).toHaveBeenCalledWith(
        'offer-expiry',
        {
          deliveryId,
          courierId: 'courier-1',
          offeredAt: updateData.offeredAt.toISOString(),
        },
        {
          delay: 23 * 1000,
          jobId: expectedJobId,
        }
      )

      // 5. Backstop retry is removed when offer is made
      expect(mockBullMQService.removeDelayedJobsWithIdPrefix).toHaveBeenCalledWith(`no-courier-retry-${deliveryId}-`)

      // 6. Socket offer is sent to courier
      expect(mockWebsocketDispatcher.sendOfferToCourier).toHaveBeenCalledWith('user-courier-1', expect.any(Object))
    })

    it('with expiry OFF: sets offerExpiresAt to null, saves OFFERED with "no deadline", and schedules NO expiry job', async () => {
      mockConfigDomainService.instanceConfig.getOfferExpiryEnabled.mockResolvedValue(false)
      const deliveryId = 'del-offer-no-expiry'

      mockDeliveryRepository.findByIdOrThrow.mockResolvedValue({
        id: deliveryId,
        status: EnumDeliveryStatus.CREATED,
        matchedCourierId: null,
        courierId: null,
        partnerId: 'partner-1',
      } as any)

      mockDeliveryMatchingService.findCourierForDelivery.mockResolvedValueOnce({
        courier: { id: 'courier-2', userId: 'user-courier-2' } as any,
        delivery: {} as any,
        pickupLocation: {} as any,
        travelSeconds: null,
      })

      const createdEvent: DeliveryCreatedEvent = {
        deliveryId,
        type: EnumDeliveryEventType.CREATED,
        actor: EnumEventActor.PARTNER,
        source: EnumDeliveryEventSource.PARTNER_APP,
      }

      await service.processDeliveryEvent(createdEvent)

      // In expiry OFF mode, claimOfferWithinBox writes matchedCourierId; update never sets offer fields.
      // updateIfMatches is for status (CREATED -> ASSIGNING_COURIER), claimOfferWithinBox is for the offer fields.
      const offerWrites = mockDeliveryRepository.claimOfferWithinBox.mock.calls.filter(
        (call) => (call[3] as any)?.matchedCourierId !== undefined
      )
      expect(offerWrites).toHaveLength(1)
      expect(mockDeliveryRepository.update).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ matchedCourierId: expect.anything() })
      )
      for (const [, data] of mockDeliveryRepository.update.mock.calls) {
        expect(data).not.toHaveProperty('matchedCourierId')
        expect(data).not.toHaveProperty('offeredAt')
        expect(data).not.toHaveProperty('offerExpiresAt')
      }

      expect(mockDeliveryRepository.claimOfferWithinBox).toHaveBeenCalledWith(
        deliveryId,
        'courier-2',
        expect.anything(),
        expect.objectContaining({
          matchedCourierId: 'courier-2',
          offeredAt: expect.any(Date),
          offerExpiresAt: null,
        }),
        true
      )

      expect(mockDeliveryEventRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          type: EnumDeliveryEventType.OFFERED,
          courierId: 'courier-2',
          message: 'Offered to courier courier-2, no deadline',
        })
      )

      // No offer-expiry job should be scheduled
      expect(mockBullMQService.addJob).not.toHaveBeenCalledWith('offer-expiry', expect.anything(), expect.anything())
    })

    it('when matched courier has active SOS: returns NO_COURIER without calculating amounts, claiming delivery, saving OFFERED, scheduling expiry, or notifying rider (decision 73.11)', async () => {
      const deliveryId = 'del-sos-matched'
      mockDeliveryRepository.findByIdOrThrow.mockResolvedValue({
        id: deliveryId,
        status: EnumDeliveryStatus.CREATED,
        matchedCourierId: null,
        courierId: null,
        partnerId: 'partner-1',
      } as any)

      mockDeliveryMatchingService.findCourierForDelivery.mockResolvedValueOnce({
        courier: { id: 'courier-sos-active', userId: 'user-sos-1' } as any,
        delivery: {} as any,
        pickupLocation: {} as any,
        travelSeconds: null,
      })
      mockCourierRepository.hasActiveSos.mockResolvedValueOnce(true)

      const result = await (service as any).offerToNextCourier(deliveryId)

      expect(result).toBe('NO_COURIER')
      expect(mockCourierRepository.hasActiveSos).toHaveBeenCalledWith('courier-sos-active')
      // No amounts calculated
      expect(mockDeliveryCalculationService.calculateDeliveryAmountsForMatchedCourier).not.toHaveBeenCalled()
      // No claim
      expect(mockDeliveryRepository.claimOfferWithinBox).not.toHaveBeenCalled()
      // No OFFERED event
      expect(mockDeliveryEventRepository.create).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: EnumDeliveryEventType.OFFERED })
      )
      // No expiry job
      expect(mockBullMQService.addJob).not.toHaveBeenCalledWith('offer-expiry', expect.anything(), expect.anything())
      // Nothing sent to the rider
      expect(mockWebsocketDispatcher.sendOfferToCourier).not.toHaveBeenCalled()
    })

    it('when STATIC matcher matches a configured courier with active SOS: returns NO_COURIER and makes no offer (decision 73.11)', async () => {
      const deliveryId = 'del-sos-static'
      mockDeliveryRepository.findByIdOrThrow.mockResolvedValue({
        id: deliveryId,
        status: EnumDeliveryStatus.CREATED,
        matchedCourierId: null,
        courierId: null,
        partnerId: 'partner-1',
      } as any)

      // STATIC matcher returns static courier without checking availability
      mockDeliveryMatchingService.findCourierForDelivery.mockResolvedValueOnce({
        courier: { id: 'testing-courier', userId: 'user-testing-courier' } as any,
        delivery: {} as any,
        pickupLocation: {} as any,
        travelSeconds: null,
      })
      mockCourierRepository.hasActiveSos.mockResolvedValueOnce(true)

      const result = await (service as any).offerToNextCourier(deliveryId)

      expect(result).toBe('NO_COURIER')
      expect(mockCourierRepository.hasActiveSos).toHaveBeenCalledWith('testing-courier')
      expect(mockDeliveryCalculationService.calculateDeliveryAmountsForMatchedCourier).not.toHaveBeenCalled()
      expect(mockDeliveryRepository.updateIfMatches).not.toHaveBeenCalled()
      expect(mockDeliveryEventRepository.create).not.toHaveBeenCalled()
      expect(mockBullMQService.addJob).not.toHaveBeenCalled()
      expect(mockWebsocketDispatcher.sendOfferToCourier).not.toHaveBeenCalled()
    })

    it('does not write offer or schedule expiry job if amounts calculation fails', async () => {
      const deliveryId = 'del-calc-fail'
      mockDeliveryRepository.findByIdOrThrow.mockResolvedValue({
        id: deliveryId,
        status: EnumDeliveryStatus.CREATED,
        matchedCourierId: null,
        courierId: null,
      } as any)

      mockDeliveryMatchingService.findCourierForDelivery.mockResolvedValueOnce({
        courier: { id: 'courier-1', userId: 'user-courier-1' } as any,
        delivery: {} as any,
        pickupLocation: {} as any,
        travelSeconds: null,
      })
      mockDeliveryCalculationService.calculateDeliveryAmountsForMatchedCourier.mockRejectedValueOnce(
        new Error('OSRM routing failure')
      )

      const createdEvent: DeliveryCreatedEvent = {
        deliveryId,
        type: EnumDeliveryEventType.CREATED,
        actor: EnumEventActor.PARTNER,
        source: EnumDeliveryEventSource.PARTNER_APP,
      }

      await service.processDeliveryEvent(createdEvent)

      // Offer fields are NOT updated: NO repository write of any kind sets matchedCourierId, offeredAt or offerExpiresAt.
      // updateIfMatches was called only for the status write (CREATED -> ASSIGNING_COURIER), never with offer fields.
      const offerWrites = mockDeliveryRepository.updateIfMatches.mock.calls.filter(
        (call) => (call[2] as any)?.matchedCourierId !== undefined
      )
      expect(offerWrites).toHaveLength(0)
      for (const call of mockDeliveryRepository.updateIfMatches.mock.calls) {
        expect(call[2]).not.toHaveProperty('matchedCourierId')
        expect(call[2]).not.toHaveProperty('offeredAt')
        expect(call[2]).not.toHaveProperty('offerExpiresAt')
      }
      expect(mockDeliveryRepository.update).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ matchedCourierId: expect.anything() })
      )
      expect(mockDeliveryRepository.update).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ offeredAt: expect.anything() })
      )
      expect(mockDeliveryRepository.update).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ offerExpiresAt: expect.anything() })
      )
      for (const [, data] of mockDeliveryRepository.update.mock.calls) {
        expect(data).not.toHaveProperty('matchedCourierId')
        expect(data).not.toHaveProperty('offeredAt')
        expect(data).not.toHaveProperty('offerExpiresAt')
      }
      for (const [, , data] of mockDeliveryRepository.updateIfMatches.mock.calls) {
        expect(data).not.toHaveProperty('matchedCourierId')
        expect(data).not.toHaveProperty('offeredAt')
        expect(data).not.toHaveProperty('offerExpiresAt')
      }

      // Expiry job is NOT enqueued
      expect(mockBullMQService.addJob).not.toHaveBeenCalledWith('offer-expiry', expect.anything(), expect.anything())
      // OFFERED event is NOT saved
      expect(mockDeliveryEventRepository.create).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: EnumDeliveryEventType.OFFERED })
      )
      // Retry job is scheduled instead so delivery does not get stuck
      expect(mockBullMQService.addJob).toHaveBeenCalledWith('no-courier-retry', expect.anything(), expect.anything())
    })

    it('does not save OFFERED or schedule expiry job if updateIfMatches returns false (claimed meanwhile)', async () => {
      const deliveryId = 'del-raced-claim'
      mockDeliveryRepository.findByIdOrThrow.mockResolvedValue({
        id: deliveryId,
        status: EnumDeliveryStatus.CREATED,
        matchedCourierId: null,
        courierId: null,
      } as any)

      mockDeliveryMatchingService.findCourierForDelivery.mockResolvedValueOnce({
        courier: { id: 'courier-1', userId: 'user-courier-1' } as any,
        delivery: {} as any,
        pickupLocation: {} as any,
        travelSeconds: null,
      })
      mockDeliveryRepository.updateIfMatches.mockResolvedValueOnce(false)

      const createdEvent: DeliveryCreatedEvent = {
        deliveryId,
        type: EnumDeliveryEventType.CREATED,
        actor: EnumEventActor.PARTNER,
        source: EnumDeliveryEventSource.PARTNER_APP,
      }

      await service.processDeliveryEvent(createdEvent)

      expect(mockBullMQService.addJob).not.toHaveBeenCalledWith('offer-expiry', expect.anything(), expect.anything())
      expect(mockDeliveryEventRepository.create).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: EnumDeliveryEventType.OFFERED })
      )
    })
  })

  describe('2. Expiry job (AC-1, AC-5)', () => {
    it('ends the offer when still the same offer: clears offer fields, adds to skip list, sends OFFER_ENDED, emits OFFER_EXPIRED, and matches next courier', async () => {
      const deliveryId = 'del-expiry-run'
      const courierId = 'courier-1'
      const offeredAt = new Date(Date.now() - 25000)
      const offerExpiresAt = new Date(offeredAt.getTime() + 20000) // expired 5s ago

      mockDeliveryRepository.findById.mockResolvedValue({
        id: deliveryId,
        status: EnumDeliveryStatus.ASSIGNING_COURIER,
        matchedCourierId: courierId,
        offeredAt,
        offerExpiresAt,
      } as any)

      // Subsequent lookup for processDeliveryEvent
      mockDeliveryRepository.findByIdOrThrow.mockResolvedValue({
        id: deliveryId,
        status: EnumDeliveryStatus.ASSIGNING_COURIER,
        matchedCourierId: null,
        courierId: null,
      } as any)

      mockDeliveryRepository.updateIfMatches.mockResolvedValueOnce(true)

      await service.handleOfferExpiryJob({
        deliveryId,
        courierId,
        offeredAt: offeredAt.toISOString(),
      })

      // 1. Conditional update clears offer fields and verifies offerExpiresAt <= now inside the transaction
      expect(mockDeliveryRepository.updateIfMatches).toHaveBeenCalledWith(
        deliveryId,
        {
          status: EnumDeliveryStatus.ASSIGNING_COURIER,
          matchedCourierId: courierId,
          offeredAt,
          courierId: null,
          offerExpiresAt: { lte: expect.any(Date) },
        },
        {
          matchedCourierId: null,
          offeredAt: null,
          offerExpiresAt: null,
          offerGroupId: null,
          stopSequence: Prisma.DbNull,
        },
        fakeTx
      )

      // 2. Rider added to skip list with per-act claim (setting's 20 min TTL = 1200 s)
      expect(mockCacheService.addWithOwnExpiry).toHaveBeenCalledWith(
        expect.stringContaining(deliveryId),
        expect.stringMatching(new RegExp(`^${courierId}\\|`)),
        expect.any(Number),
        expect.any(Number)
      )

      // 3. Socket OFFER_ENDED sent with reason 'EXPIRED'
      expect(mockWebsocketDispatcher.sendOfferEnded).toHaveBeenCalledWith('user-courier-1', {
        deliveryId,
        reason: 'EXPIRED',
        offeredAt: offeredAt.toISOString(),
      })

      // 4. OFFER_EXPIRED event is recorded in the same transaction (SYSTEM actor, courierId, message)
      expect(mockDeliveryEventRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          deliveryId,
          type: EnumDeliveryEventType.OFFER_EXPIRED,
          actor: EnumEventActor.SYSTEM,
          courierId,
          message: 'Offer expired after 20 s',
        }),
        fakeTx
      )

      // 5. Matching runs again for the next courier
      expect(mockDeliveryMatchingService.findCourierForDelivery).toHaveBeenCalledWith(deliveryId)
    })

    it('stale job does nothing when updateIfMatches returns false (already answered, re-offered, cancelled)', async () => {
      const deliveryId = 'del-expiry-stale'
      const courierId = 'courier-1'
      const offeredAt = new Date(Date.now() - 25000)
      const offerExpiresAt = new Date(offeredAt.getTime() + 20000)

      mockDeliveryRepository.findById.mockResolvedValue({
        id: deliveryId,
        status: EnumDeliveryStatus.ASSIGNING_COURIER,
        matchedCourierId: 'courier-2', // re-offered to someone else!
        offeredAt,
        offerExpiresAt,
      } as any)

      mockDeliveryRepository.updateIfMatches.mockResolvedValueOnce(false)

      await service.handleOfferExpiryJob({
        deliveryId,
        courierId,
        offeredAt: offeredAt.toISOString(),
      })

      // Skip list: rider is added with a claim before the clear and that exact claim is removed when clear matches nothing
      const staleClaim = mockCacheService.addWithOwnExpiry.mock.calls[0]![1]
      expect(staleClaim).toMatch(new RegExp(`^${courierId}\\|`))
      expect(mockCacheService.removeMember).toHaveBeenCalledWith(
        expect.stringContaining(deliveryId),
        staleClaim
      )
      // No OFFER_ENDED socket notification
      expect(mockWebsocketDispatcher.sendOfferEnded).not.toHaveBeenCalled()
      // No OFFER_EXPIRED event emitted
      expect(mockDeliveryEventRepository.create).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: EnumDeliveryEventType.OFFER_EXPIRED })
      )
      // Matching is not re-triggered
      expect(mockDeliveryMatchingService.findCourierForDelivery).not.toHaveBeenCalled()
    })

    it('handleOfferExpiryJob: when conditional clear misses, takes back only its own claim (never a bare courier id or another act claim)', async () => {
      const deliveryId = 'del-expiry-stale-pre-existing'
      const courierId = 'courier-1'
      const offeredAt = new Date(Date.now() - 25000)
      const offerExpiresAt = new Date(offeredAt.getTime() + 20000)

      mockDeliveryRepository.findById.mockResolvedValue({
        id: deliveryId,
        status: EnumDeliveryStatus.ASSIGNING_COURIER,
        matchedCourierId: 'courier-2',
        offeredAt,
        offerExpiresAt,
      } as any)

      mockDeliveryRepository.updateIfMatches.mockResolvedValueOnce(false)

      await service.handleOfferExpiryJob({
        deliveryId,
        courierId,
        offeredAt: offeredAt.toISOString(),
      })

      expect(mockCacheService.addWithOwnExpiry).toHaveBeenCalledWith(
        expect.stringContaining(deliveryId),
        expect.stringMatching(new RegExp(`^${courierId}\\|`)),
        expect.any(Number),
        expect.any(Number)
      )
      const expiryClaim = mockCacheService.addWithOwnExpiry.mock.calls[0]![1]
      expect(expiryClaim).not.toBe(courierId)
      expect(mockCacheService.removeMember).toHaveBeenCalledTimes(1)
      expect(mockCacheService.removeMember).toHaveBeenCalledWith(
        expect.stringContaining(deliveryId),
        expiryClaim
      )
      expect(mockDeliveryEventRepository.create).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: EnumDeliveryEventType.OFFER_EXPIRED })
      )
    })

    it('returns early and does nothing if offeredAt in payload is invalid', async () => {
      await service.handleOfferExpiryJob({
        deliveryId: 'del-bad-date',
        courierId: 'courier-1',
        offeredAt: 'not-a-valid-date',
      })

      expect(mockDeliveryRepository.findById).not.toHaveBeenCalled()
      expect(mockDeliveryRepository.updateIfMatches).not.toHaveBeenCalled()
    })

    it('returns early if delivery has no offerExpiresAt (such as an admin offer)', async () => {
      mockDeliveryRepository.findById.mockResolvedValue({
        id: 'del-no-deadline',
        status: EnumDeliveryStatus.ASSIGNING_COURIER,
        matchedCourierId: 'courier-1',
        offeredAt: new Date(),
        offerExpiresAt: null, // admin offer has null deadline!
      } as any)

      await service.handleOfferExpiryJob({
        deliveryId: 'del-no-deadline',
        courierId: 'courier-1',
        offeredAt: new Date().toISOString(),
      })

      expect(mockDeliveryRepository.updateIfMatches).not.toHaveBeenCalled()
    })
  })

  describe('3. Admin offer and REASSIGNED with expiry ON (AC-2, AC-3)', () => {
    it('offerDeliveryToCourierAsAdmin: sets offerExpiresAt null, saves CONFIRMED and OFFERED (actor ADMIN), removes backstop, and never schedules expiry job', async () => {
      const deliveryId = 'del-admin-offer'
      mockDeliveryRepository.findByIdOrThrow.mockResolvedValue({
        id: deliveryId,
        status: EnumDeliveryStatus.CREATED,
        partnerId: 'partner-1',
        courierId: null,
        matchedCourierId: null,
      } as any)

      await service.offerDeliveryToCourierAsAdmin(deliveryId, 'courier-1', 'Priority assignment')

      // 1. Delivery update has offerExpiresAt: null via conditional claimForRiderWithinBox
      expect(mockDeliveryRepository.claimForRiderWithinBox).toHaveBeenCalledWith(
        deliveryId,
        'courier-1',
        expect.objectContaining({
          status: EnumDeliveryStatus.CREATED,
          courierId: null,
          matchedCourierId: null,
        }),
        expect.objectContaining({
          matchedCourierId: 'courier-1',
          offeredAt: expect.any(Date),
          offerExpiresAt: null,
        }),
        false,
        undefined,
        true
      )

      // 2. CONFIRMED audit event saved
      expect(mockDeliveryEventRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          deliveryId,
          type: EnumDeliveryEventType.CONFIRMED,
          actor: EnumEventActor.ADMIN,
          message: 'Admin offered delivery to courier courier-1: Priority assignment',
        })
      )

      // 3. OFFERED event saved with actor ADMIN, courierId, and no deadline message
      expect(mockDeliveryEventRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          deliveryId,
          type: EnumDeliveryEventType.OFFERED,
          actor: EnumEventActor.ADMIN,
          courierId: 'courier-1',
          message: 'Offered to courier courier-1, no deadline',
        })
      )

      // 4. Backstop retry removed
      expect(mockBullMQService.removeDelayedJobsWithIdPrefix).toHaveBeenCalledWith(`no-courier-retry-${deliveryId}-`)

      // 5. Never schedules an offer-expiry job
      expect(mockBullMQService.addJob).not.toHaveBeenCalledWith('offer-expiry', expect.anything(), expect.anything())
    })

    it('REASSIGNED event: sets offerExpiresAt null, saves OFFERED (actor ADMIN), and never schedules expiry job', async () => {
      const deliveryId = 'del-reassigned'
      mockCourierRepository.findByIdOrThrow.mockResolvedValueOnce({ id: 'courier-new', userId: 'user-courier-new' } as any)
      mockDeliveryRepository.findByIdOrThrow.mockResolvedValue({
        id: deliveryId,
        status: EnumDeliveryStatus.DISPATCHED,
        courierId: 'courier-old',
        partnerId: 'partner-1',
      } as any)

      const reassignedEvent: DeliveryReassignedEvent = {
        deliveryId,
        type: EnumDeliveryEventType.REASSIGNED,
        actor: EnumEventActor.ADMIN,
        courierId: 'courier-new',
        droppedCourierId: 'courier-old',
        source: EnumDeliveryEventSource.OPENCOURIER,
      }

      await service.processDeliveryEvent(reassignedEvent)

      // 1. Single conditional write sets status, matchedCourierId and offerExpiresAt: null via writeWithEvent
      expect(mockDeliveryRepository.updateIfMatches).toHaveBeenCalledWith(
        deliveryId,
        expect.objectContaining({
          status: EnumDeliveryStatus.DISPATCHED,
          courierId: 'courier-old',
        }),
        expect.objectContaining({
          status: EnumDeliveryStatus.ASSIGNING_COURIER,
          courierId: null,
          matchedCourierId: 'courier-new',
          offeredAt: expect.any(Date),
          offerExpiresAt: null,
        }),
        fakeTx
      )

      // 2. Saves OFFERED event with actor ADMIN
      expect(mockDeliveryEventRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          deliveryId,
          type: EnumDeliveryEventType.OFFERED,
          actor: EnumEventActor.ADMIN,
          courierId: 'courier-new',
          message: 'Offered to courier courier-new, no deadline',
        })
      )

      // 3. No offer-expiry job enqueued
      expect(mockBullMQService.addJob).not.toHaveBeenCalledWith('offer-expiry', expect.anything(), expect.anything())
    })
  })

  describe('4. Courier status changes & offline hook (AC-6)', () => {
    it('handleCourierStatusChanged: OFFLINE calls endOpenOffersForCourier; ONLINE calls matchWaitingDeliveries', async () => {
      const courierId = 'courier-status-test'
      const endOpenOffersSpy = jest.spyOn(service, 'endOpenOffersForCourier').mockResolvedValue(undefined)
      const matchWaitingSpy = jest.spyOn(service, 'matchWaitingDeliveries').mockResolvedValue(undefined)

      // OFFLINE status
      await service.handleCourierStatusChanged(courierId, EnumCourierStatus.OFFLINE)
      expect(endOpenOffersSpy).toHaveBeenCalledWith(courierId)
      expect(matchWaitingSpy).not.toHaveBeenCalled()

      endOpenOffersSpy.mockClear()
      matchWaitingSpy.mockClear()

      // ONLINE status
      await service.handleCourierStatusChanged(courierId, EnumCourierStatus.ONLINE)
      expect(matchWaitingSpy).toHaveBeenCalled()
      expect(endOpenOffersSpy).not.toHaveBeenCalled()
    })

    it('endOpenOffersForCourier: ends every open offer (auto or admin) with OFFER_EXPIRED ("Rider went offline") and OFFER_ENDED reason OFFLINE', async () => {
      const courierId = 'courier-offline'
      const openOffers = [
        { id: 'del-open-1', offeredAt: new Date(Date.now() - 5000), offerExpiresAt: new Date(Date.now() + 15000) },
        { id: 'del-open-admin', offeredAt: new Date(Date.now() - 3000), offerExpiresAt: null }, // admin offer!
      ]

      mockDeliveryRepository.findOpenOffersForCourier.mockResolvedValue(openOffers as any)
      mockDeliveryRepository.updateIfMatches.mockResolvedValue(true)
      mockDeliveryRepository.findByIdOrThrow.mockResolvedValue({
        status: EnumDeliveryStatus.ASSIGNING_COURIER,
        matchedCourierId: null,
        courierId: null,
      } as any)

      await service.endOpenOffersForCourier(courierId)

      // Spec 0062 (AC-3): each open offer gets 1 updateIfMatches to clear offer fields (and saves OFFER_EXPIRED
      // in the same transaction), with no second same-status write through processDeliveryEvent.
      const clearOfferCalls = mockDeliveryRepository.updateIfMatches.mock.calls.filter(
        (call) => (call[2] as any)?.matchedCourierId === null
      )
      expect(clearOfferCalls).toHaveLength(2)
      expect(mockDeliveryRepository.updateIfMatches).toHaveBeenCalledTimes(2)

      // Verify the where clause for reason OFFLINE does NOT require offerExpiresAt <= now
      expect(mockDeliveryRepository.updateIfMatches).toHaveBeenCalledWith(
        'del-open-admin',
        {
          status: EnumDeliveryStatus.ASSIGNING_COURIER,
          matchedCourierId: courierId,
          offeredAt: openOffers[1]!.offeredAt,
          courierId: null,
        },
        {
          matchedCourierId: null,
          offeredAt: null,
          offerExpiresAt: null,
          offerGroupId: null,
          stopSequence: Prisma.DbNull,
        },
        fakeTx
      )

      // Both get OFFER_ENDED with reason 'OFFLINE'
      expect(mockWebsocketDispatcher.sendOfferEnded).toHaveBeenCalledWith('user-courier-1', {
        deliveryId: 'del-open-1',
        reason: 'OFFLINE',
        offeredAt: openOffers[0]!.offeredAt.toISOString(),
      })
      expect(mockWebsocketDispatcher.sendOfferEnded).toHaveBeenCalledWith('user-courier-1', {
        deliveryId: 'del-open-admin',
        reason: 'OFFLINE',
        offeredAt: openOffers[1]!.offeredAt.toISOString(),
      })

      // Both record OFFER_EXPIRED with message "Rider went offline" in the same transaction
      expect(mockDeliveryEventRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          deliveryId: 'del-open-1',
          type: EnumDeliveryEventType.OFFER_EXPIRED,
          actor: EnumEventActor.SYSTEM,
          courierId,
          message: 'Rider went offline',
        }),
        fakeTx
      )
      expect(mockDeliveryEventRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          deliveryId: 'del-open-admin',
          type: EnumDeliveryEventType.OFFER_EXPIRED,
          actor: EnumEventActor.SYSTEM,
          courierId,
          message: 'Rider went offline',
        }),
        fakeTx
      )
    })

    it('ACCEPTED case with courier status LAST_CALL: updates courier to OFFLINE and ends their other open offers', async () => {
      const deliveryId = 'del-accepted-lastcall'
      const courierId = 'courier-last-call'

      mockDeliveryRepository.findByIdOrThrow.mockResolvedValue({
        id: deliveryId,
        status: EnumDeliveryStatus.ASSIGNING_COURIER,
        matchedCourierId: courierId,
        courierId: null,
      } as any)

      mockCourierRepository.findByIdOrThrow.mockResolvedValue({
        id: courierId,
        status: EnumCourierStatus.LAST_CALL,
      } as any)

      const endOpenOffersSpy = jest.spyOn(service, 'endOpenOffersForCourier').mockResolvedValue(undefined)

      await service.processDeliveryEvent({
        deliveryId,
        type: EnumDeliveryEventType.ACCEPTED,
        actor: EnumEventActor.COURIER,
        courierId,
        source: EnumDeliveryEventSource.OPENCOURIER,
      })

      // Courier status updated to OFFLINE
      expect(mockCourierRepository.changeStatus).toHaveBeenCalledWith(
        courierId,
        EnumCourierStatus.OFFLINE,
        EnumCourierStatusChangeCause.LAST_CALL_ACCEPTED
      )

      // Other open offers ended
      expect(endOpenOffersSpy).toHaveBeenCalledWith(courierId)
    })
  })

  describe('5. Nobody free & Backstop retries (AC-7)', () => {
    it('when matching finds nobody: saves triggering event, writes NO_COURIER_AVAILABLE once, and schedules backstop retry with prefix removal', async () => {
      const deliveryId = 'del-nobody-1'
      mockDeliveryRepository.findByIdOrThrow.mockResolvedValue({
        id: deliveryId,
        status: EnumDeliveryStatus.ASSIGNING_COURIER,
        matchedCourierId: null,
        courierId: null,
      } as any)

      mockDeliveryMatchingService.findCourierForDelivery.mockResolvedValue(undefined)
      mockDeliveryEventRepository.findLatestOfTypes.mockResolvedValue(null) // No prior NO_COURIER_AVAILABLE

      const rejectedEvent: DeliveryRejectedEvent = {
        deliveryId,
        type: EnumDeliveryEventType.REJECTED,
        actor: EnumEventActor.COURIER,
        courierId: 'courier-1',
        source: EnumDeliveryEventSource.OPENCOURIER,
      }

      await service.processDeliveryEvent(rejectedEvent)

      // 1. Triggering REJECTED event is saved
      expect(mockDeliveryEventRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          deliveryId,
          type: EnumDeliveryEventType.REJECTED,
        })
      )

      // 2. NO_COURIER_AVAILABLE is saved with actor SYSTEM
      expect(mockDeliveryEventRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          deliveryId,
          type: EnumDeliveryEventType.NO_COURIER_AVAILABLE,
          actor: EnumEventActor.SYSTEM,
          message: 'No rider free; the delivery waits and is matched again when one is',
        })
      )

      // 3. Pending retries with prefix removed before adding new one
      expect(mockBullMQService.removeDelayedJobsWithIdPrefix).toHaveBeenCalledWith(`no-courier-retry-${deliveryId}-`)

      // 4. Backstop retry is enqueued with delay 30s
      expect(mockBullMQService.addJob).toHaveBeenCalledWith(
        'no-courier-retry',
        { deliveryId },
        expect.objectContaining({
          delay: 30 * 1000,
          jobId: expect.stringMatching(new RegExp(`^no-courier-retry-${deliveryId}-\\d+$`)),
        })
      )
    })

    it('does NOT write duplicate NO_COURIER_AVAILABLE if latest event is already NO_COURIER_AVAILABLE', async () => {
      const deliveryId = 'del-nobody-duplicate'
      mockDeliveryRepository.findByIdOrThrow.mockResolvedValue({
        id: deliveryId,
        status: EnumDeliveryStatus.ASSIGNING_COURIER,
        matchedCourierId: null,
        courierId: null,
      } as any)

      mockDeliveryMatchingService.findCourierForDelivery.mockResolvedValue(undefined)
      // Latest event of OFFERED / NO_COURIER_AVAILABLE is already NO_COURIER_AVAILABLE
      mockDeliveryEventRepository.findLatestOfTypes.mockResolvedValue({
        type: EnumDeliveryEventType.NO_COURIER_AVAILABLE,
      } as any)

      const expiredEvent: DeliveryOfferExpiredEvent = {
        deliveryId,
        type: EnumDeliveryEventType.OFFER_EXPIRED,
        actor: EnumEventActor.SYSTEM,
        courierId: 'courier-1',
        source: EnumDeliveryEventSource.OPENCOURIER,
      }

      await service.processDeliveryEvent(expiredEvent)

      // Triggering event is saved
      expect(mockDeliveryEventRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({ type: EnumDeliveryEventType.OFFER_EXPIRED })
      )

      // NO_COURIER_AVAILABLE is NOT saved again
      expect(mockDeliveryEventRepository.create).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: EnumDeliveryEventType.NO_COURIER_AVAILABLE })
      )

      // But retry timer IS scheduled
      expect(mockBullMQService.addJob).toHaveBeenCalledWith('no-courier-retry', { deliveryId }, expect.anything())
    })

    it('handleNoCourierRetryJob: acts only when status is ASSIGNING_COURIER with no matched courier; schedules next retry with no new event if still nobody', async () => {
      const deliveryId = 'del-retry-run'
      mockDeliveryRepository.findById.mockResolvedValue({
        id: deliveryId,
        status: EnumDeliveryStatus.ASSIGNING_COURIER,
        matchedCourierId: null,
        courierId: null,
      } as any)

      mockDeliveryMatchingService.findCourierForDelivery.mockResolvedValue(undefined)

      await service.handleNoCourierRetryJob({ deliveryId })

      // Matching was attempted
      expect(mockDeliveryMatchingService.findCourierForDelivery).toHaveBeenCalledWith(deliveryId)

      // No new event was saved
      expect(mockDeliveryEventRepository.create).not.toHaveBeenCalled()

      // Next retry job was scheduled
      expect(mockBullMQService.addJob).toHaveBeenCalledWith(
        'no-courier-retry',
        { deliveryId },
        expect.objectContaining({ delay: 30 * 1000 })
      )
    })

    it('handleNoCourierRetryJob does nothing if delivery has been offered, taken, or ended meanwhile', async () => {
      mockDeliveryRepository.findById.mockResolvedValue({
        id: 'del-retry-stopped',
        status: EnumDeliveryStatus.ASSIGNING_COURIER,
        matchedCourierId: 'courier-1', // offered to someone meanwhile
        courierId: null,
      } as any)

      await service.handleNoCourierRetryJob({ deliveryId: 'del-retry-stopped' })

      expect(mockDeliveryMatchingService.findCourierForDelivery).not.toHaveBeenCalled()
      expect(mockBullMQService.addJob).not.toHaveBeenCalled()
    })

    it('matchWaitingDeliveries: matches waiting deliveries oldest first and stops at the first that finds nobody', async () => {
      mockDeliveryRepository.findIdsWaitingForCourierOldestFirst.mockResolvedValue([
        'del-oldest',
        'del-middle',
        'del-newest',
      ])

      // del-oldest finds nobody
      mockDeliveryMatchingService.findCourierForDelivery.mockResolvedValueOnce(undefined)

      await service.matchWaitingDeliveries()

      // Checked del-oldest
      expect(mockDeliveryMatchingService.findCourierForDelivery).toHaveBeenCalledWith('del-oldest')
      // Did NOT continue to del-middle or del-newest because del-oldest found nobody
      expect(mockDeliveryMatchingService.findCourierForDelivery).not.toHaveBeenCalledWith('del-middle')
      expect(mockDeliveryMatchingService.findCourierForDelivery).not.toHaveBeenCalledWith('del-newest')
    })

    it('DROPPED_OFF with courierId calls matchWaitingDeliveries', async () => {
      const matchWaitingSpy = jest.spyOn(service, 'matchWaitingDeliveries').mockResolvedValue(undefined)

      mockDeliveryRepository.findByIdOrThrow.mockResolvedValue({
        id: 'del-dropped-off',
        status: EnumDeliveryStatus.ON_THE_WAY,
        courierId: 'courier-1',
      } as any)

      await service.processDeliveryEvent({
        deliveryId: 'del-dropped-off',
        type: EnumDeliveryEventType.DROPPED_OFF,
        actor: EnumEventActor.COURIER,
        source: EnumDeliveryEventSource.OPENCOURIER,
        deliveredData: {},
      })

      expect(matchWaitingSpy).toHaveBeenCalled()
    })

    it('CANCELED from ASSIGNING_COURIER: clears offer fields and removes pending backstop retry', async () => {
      mockDeliveryRepository.findByIdOrThrow.mockResolvedValue({
        id: 'del-cancel-wait',
        status: EnumDeliveryStatus.ASSIGNING_COURIER,
        matchedCourierId: 'courier-1',
        courierId: null,
      } as any)

      await service.processDeliveryEvent({
        deliveryId: 'del-cancel-wait',
        type: EnumDeliveryEventType.CANCELED,
        actor: EnumEventActor.PARTNER,
        source: EnumDeliveryEventSource.PARTNER_APP,
      })

      // Updates status to CANCELED and clears offer fields
      expect(mockDeliveryRepository.updateIfMatches).toHaveBeenCalledWith(
        'del-cancel-wait',
        { status: EnumDeliveryStatus.ASSIGNING_COURIER, courierId: null },
        expect.objectContaining({
          status: EnumDeliveryStatus.CANCELED,
          matchedCourierId: null,
          offeredAt: null,
          offerExpiresAt: null,
        })
      )

      // Backstop removed
      expect(mockBullMQService.removeDelayedJobsWithIdPrefix).toHaveBeenCalledWith('no-courier-retry-del-cancel-wait-')
    })
  })

  describe('6. AC-8: Server never accepts for a rider', () => {
    it('ensures no automated server code path (expiry, retry, offline) ever emits ACCEPTED with actor SYSTEM', async () => {
      // 1. Expiry job
      mockDeliveryRepository.findById.mockResolvedValue({
        id: 'del-test-ac8',
        status: EnumDeliveryStatus.ASSIGNING_COURIER,
        matchedCourierId: 'courier-1',
        offeredAt: new Date(Date.now() - 30000),
        offerExpiresAt: new Date(Date.now() - 10000),
      } as any)
      mockDeliveryRepository.findByIdOrThrow.mockResolvedValue({
        id: 'del-test-ac8',
        status: EnumDeliveryStatus.ASSIGNING_COURIER,
        matchedCourierId: null,
        courierId: null,
      } as any)

      await service.handleOfferExpiryJob({
        deliveryId: 'del-test-ac8',
        courierId: 'courier-1',
        offeredAt: new Date(Date.now() - 30000).toISOString(),
      })

      // 2. Retry job
      await service.handleNoCourierRetryJob({ deliveryId: 'del-test-ac8' })

      // 3. Offline hook
      await service.handleCourierStatusChanged('courier-1', EnumCourierStatus.OFFLINE)

      // Inspect every create call on mockDeliveryEventRepository
      const createCalls = mockDeliveryEventRepository.create.mock.calls
      for (const [arg] of createCalls) {
        if (arg.type === EnumDeliveryEventType.ACCEPTED) {
          expect(arg.actor).not.toBe(EnumEventActor.SYSTEM)
        }
      }
    })
  })

  describe('7. Matching trigger filtering (Requirement 11)', () => {
    it('processDeliveryEvent drops OFFERED and NO_COURIER_AVAILABLE without triggering matching', async () => {
      mockDeliveryRepository.findByIdOrThrow.mockResolvedValue({
        id: 'del-no-trigger',
        status: EnumDeliveryStatus.ASSIGNING_COURIER,
        matchedCourierId: null,
        courierId: null,
      } as any)

      // 1. Send OFFERED through processDeliveryEvent
      await service.processDeliveryEvent({
        deliveryId: 'del-no-trigger',
        type: EnumDeliveryEventType.OFFERED,
        actor: EnumEventActor.SYSTEM,
        courierId: 'courier-1',
        source: EnumDeliveryEventSource.OPENCOURIER,
      })

      // 2. Send NO_COURIER_AVAILABLE through processDeliveryEvent
      await service.processDeliveryEvent({
        deliveryId: 'del-no-trigger',
        type: EnumDeliveryEventType.NO_COURIER_AVAILABLE,
        actor: EnumEventActor.SYSTEM,
        source: EnumDeliveryEventSource.OPENCOURIER,
      })

      // Neither should have started matching
      expect(mockDeliveryMatchingService.findCourierForDelivery).not.toHaveBeenCalled()
      // Neither should have updated the delivery
      expect(mockDeliveryRepository.updateIfMatches).not.toHaveBeenCalled()
    })
  })

  // Row 367: the first position matches the waiting orders by the same rules, so one rider still gets one offer.
  describe('Row 367: matching at the first position, on the real service', () => {
    const tick = () => new Promise((resolve) => setImmediate(resolve))
    const settle = async () => {
      for (let i = 0; i < 20; i++) await tick()
    }

    // A small stateful stand in for the delivery table: a claim writes only when its `where` still matches, and
    // every read yields first, so two matchings can both look before either writes.
    function waitingOrders(options: { matcherSeesOffers: boolean }) {
      const rows = new Map<string, any>(
        ['del-oldest', 'del-newer'].map((id) => [
          id,
          { id, status: EnumDeliveryStatus.ASSIGNING_COURIER, matchedCourierId: null, courierId: null },
        ])
      )
      mockDeliveryRepository.findIdsWaitingForCourierOldestFirst.mockImplementation(() =>
        Promise.resolve([...rows.values()].filter((row) => row.matchedCourierId === null).map((row) => row.id))
      )
      mockDeliveryRepository.findByIdOrThrow.mockImplementation((id: any) => Promise.resolve({ ...rows.get(id) }) as any)
      // The automatic matchers' busy rule: a rider with an open offer is not free.
      mockDeliveryMatchingService.findCourierForDelivery.mockImplementation(async (deliveryId: any) => {
        const busy = [...rows.values()].some((row) => row.matchedCourierId === 'courier-1')
        await tick()
        if (busy && options.matcherSeesOffers) return undefined
        return {
          courier: { id: 'courier-1', userId: 'user-courier-1' },
          delivery: { ...rows.get(deliveryId) },
          pickupLocation: {},
          travelSeconds: null,
        } as any
      })
      mockDeliveryRepository.claimOfferWithinBox.mockImplementation(async (id: any, _courier: any, where: any, data: any) => {
        await tick()
        const row = rows.get(id)
        if (Object.entries(where).some(([key, value]) => row[key] !== value)) return 'NOT_WAITING' as any
        Object.assign(row, data)
        return 'CLAIMED' as any
      })
      return rows
    }

    const offered = (rows: Map<string, any>) =>
      [...rows.values()].filter((row) => row.matchedCourierId !== null).map((row) => row.id)

    function controllerFor() {
      return new CourierCourierRestApiController(
        { updateCurrentLocation: jest.fn().mockResolvedValue(undefined), changeStatus: jest.fn().mockResolvedValue({}) } as any,
        service
      )
    }
    const firstPosition = () =>
      controllerFor().updateCurrentLocation(
        { latitude: 39.36, longitude: 22.94 },
        { id: 'courier-1', currentLocation: null } as any
      )

    it('two waiting orders and one rider: the first position offers exactly the oldest', async () => {
      const rows = waitingOrders({ matcherSeesOffers: true })

      await firstPosition()
      await settle()

      expect(offered(rows)).toEqual(['del-oldest'])
      expect(mockWebsocketDispatcher.sendOfferToCourier).toHaveBeenCalledTimes(1)
    })

    it('stops after one offer even when the matcher would still name the rider', async () => {
      const rows = waitingOrders({ matcherSeesOffers: false })

      await firstPosition()
      await settle()

      expect(offered(rows)).toEqual(['del-oldest'])
      expect(mockWebsocketDispatcher.sendOfferToCourier).toHaveBeenCalledTimes(1)
    })

    it('a going Online matching and a first position matching at the same moment still make one offer', async () => {
      const rows = waitingOrders({ matcherSeesOffers: true })

      await Promise.all([service.handleCourierStatusChanged('courier-1', EnumCourierStatus.ONLINE), firstPosition()])
      await settle()

      // Both looked while the rider was free; only one claim wrote.
      expect(mockDeliveryRepository.findIdsWaitingForCourierOldestFirst).toHaveBeenCalledTimes(2)
      expect(offered(rows)).toEqual(['del-oldest'])
      expect(mockWebsocketDispatcher.sendOfferToCourier).toHaveBeenCalledTimes(1)
      const offeredRows = mockDeliveryEventRepository.create.mock.calls.filter(
        ([event]: any) => event.type === EnumDeliveryEventType.OFFERED
      )
      expect(offeredRows).toHaveLength(1)
    })
  })

  // Row 369: the no rider record names who is left out, and only promises a time that will pass.
  describe('Row 369: the no rider record and withdrawn riders', () => {
    const END_A = Date.parse('2026-12-13T12:20:00.000Z')
    const END_B = Date.parse('2026-12-13T12:30:00.000Z')

    async function record(options: { withdrawn?: string[] | Error; skipped?: [string, number][] | Error }) {
      const { withdrawn = [], skipped = [] } = options
      ;(mockDeliveryEventRepository as any).findWithdrawnCourierIds =
        withdrawn instanceof Error ? jest.fn().mockRejectedValue(withdrawn) : jest.fn().mockResolvedValue(withdrawn)
      const read = jest.fn()
      if (skipped instanceof Error) read.mockRejectedValue(skipped)
      else read.mockResolvedValue(skipped.map(([id, endsAtMs]) => ({ member: `${id}|act-1`, endsAtMs })))
      ;(mockCacheService as any).membersWithEndsStillCounting = read
      mockDeliveryRepository.findByIdOrThrow.mockResolvedValue({
        id: 'del-none',
        status: EnumDeliveryStatus.ASSIGNING_COURIER,
        matchedCourierId: null,
        courierId: null,
      } as any)
      mockDeliveryMatchingService.findCourierForDelivery.mockResolvedValue(undefined)
      jest.spyOn((service as any).logger, 'error').mockImplementation(() => undefined)

      await service.offerOrWait('del-none')

      const records = mockDeliveryEventRepository.create.mock.calls
        .map(([event]: any) => event)
        .filter((event: any) => event.type === EnumDeliveryEventType.NO_COURIER_AVAILABLE)
      expect(records).toHaveLength(1)
      return records[0] as any
    }

    const until = (courierId: string, end: number) => ({
      part: 'SKIPPED_UNTIL',
      params: { courierId, until: new Date(end).toISOString() },
    })
    const forGood = (courierId: string) => ({ part: 'SKIPPED_FOR_GOOD', params: { courierId } })

    it('only withdrawn riders, also on the skip list: named with no time, and no time promised', async () => {
      const event = await record({ withdrawn: ['courier-w'], skipped: [['courier-w', END_A]] })

      expect(event.messageCode).toBe('NO_COURIER_AVAILABLE_WITHDRAWN')
      expect(event.messageParams.skipped).toEqual([forGood('courier-w')])
      expect(event.message).toBe(
        'No other rider free; not offered again to courier courier-w (offer withdrawn). It is matched again when another rider is free'
      )
    })

    it('a withdrawn rider whose skip time is over is still named', async () => {
      const event = await record({ withdrawn: ['courier-w'] })

      expect(event.messageCode).toBe('NO_COURIER_AVAILABLE_WITHDRAWN')
      expect(event.messageParams.skipped).toEqual([forGood('courier-w')])
    })

    it('withdrawn and timed riders together: each once, the timed one with its time', async () => {
      const event = await record({
        withdrawn: ['courier-w'],
        skipped: [
          ['courier-w', END_A],
          ['courier-t', END_B],
        ],
      })

      expect(event.messageCode).toBe('NO_COURIER_AVAILABLE_SKIPPING')
      expect(event.messageParams.skipped).toEqual([until('courier-t', END_B), forGood('courier-w')])
    })

    it('a failed read of the withdrawn riders still writes the record from the skip list', async () => {
      const event = await record({ withdrawn: new Error('db'), skipped: [['courier-t', END_A]] })

      expect(event.messageCode).toBe('NO_COURIER_AVAILABLE_SKIPPING')
      expect(event.messageParams.skipped).toEqual([until('courier-t', END_A)])
    })

    it('a failed read of the skip list still writes the record with the withdrawn riders', async () => {
      const event = await record({ withdrawn: ['courier-w'], skipped: new Error('redis') })

      expect(event.messageCode).toBe('NO_COURIER_AVAILABLE_WITHDRAWN')
      expect(event.messageParams.skipped).toEqual([forGood('courier-w')])
    })

    it('both reads failing writes the plain record', async () => {
      const event = await record({ withdrawn: new Error('db'), skipped: new Error('redis') })

      expect(event.messageCode).toBe('NO_COURIER_AVAILABLE')
    })
  })

  // Row 367: the claim asks again, under the rider's lock, whether the rider an automatic matcher chose is still free.
  describe('Row 367: the free rider claim', () => {
    beforeEach(() => {
      mockDeliveryRepository.findByIdOrThrow.mockResolvedValue({
        id: 'del-claim',
        status: EnumDeliveryStatus.ASSIGNING_COURIER,
        matchedCourierId: null,
        courierId: null,
      } as any)
      mockDeliveryRepository.findById.mockResolvedValue({
        id: 'del-claim',
        status: EnumDeliveryStatus.ASSIGNING_COURIER,
        matchedCourierId: null,
        courierId: null,
      } as any)
    })

    const matchBy = (strategy: string) =>
      mockDeliveryMatchingService.findCourierForDelivery.mockResolvedValue({
        courier: { id: 'courier-1', userId: 'user-courier-1' },
        delivery: {},
        pickupLocation: {},
        travelSeconds: null,
        reason: { strategy, values: {} },
      } as any)

    test.each([
      [EnumCourierMatcherType.NEAREST_COURIER, true],
      [EnumCourierMatcherType.FAIRNESS, true],
      [EnumCourierMatcherType.COURIER_SENIORITY, true],
      // The test matcher gives every order to one rider, busy or not.
      [EnumCourierMatcherType.STATIC, false],
    ])('%s asks for a free rider only: %s', async (strategy, freeRiderOnly) => {
      matchBy(strategy)

      await service.offerOrWait('del-claim')

      expect(mockDeliveryRepository.claimOfferWithinBox).toHaveBeenCalledTimes(1)
      expect(mockDeliveryRepository.claimOfferWithinBox.mock.calls[0]![4]).toBe(freeRiderOnly)
    })

    function expectNothingOffered() {
      const types = mockDeliveryEventRepository.create.mock.calls.map(([event]: any) => event.type)
      expect(types).not.toContain(EnumDeliveryEventType.OFFERED)
      expect(mockWebsocketDispatcher.sendOfferToCourier).not.toHaveBeenCalled()
      expect((service as any).offerPushService.newOffer).not.toHaveBeenCalled()
      expect(mockBullMQService.addJob).not.toHaveBeenCalledWith('offer-expiry', expect.anything(), expect.anything())
      return types
    }

    it('a rider given something meanwhile: nothing offered, the order waits as if nobody were free', async () => {
      matchBy(EnumCourierMatcherType.FAIRNESS)
      mockDeliveryRepository.claimOfferWithinBox.mockResolvedValue('RIDER_BUSY')

      await service.offerOrWait('del-claim')

      expect(expectNothingOffered()).toEqual([EnumDeliveryEventType.NO_COURIER_AVAILABLE])
      expect(mockBullMQService.addJob).toHaveBeenCalledWith('no-courier-retry', { deliveryId: 'del-claim' }, expect.anything())
    })

    // The second look: the matchers now read the first rider as busy, so another free rider gets the order.
    const riders = (...ids: (string | null)[]) => {
      for (const id of ids) {
        mockDeliveryMatchingService.findCourierForDelivery.mockResolvedValueOnce(
          id === null
            ? undefined
            : ({
                courier: { id, userId: `user-${id}` },
                delivery: {},
                pickupLocation: {},
                travelSeconds: null,
                reason: { strategy: EnumCourierMatcherType.FAIRNESS, values: {} },
              } as any)
        )
      }
    }
    const events = () => mockDeliveryEventRepository.create.mock.calls.map(([event]: any) => event)

    it('the first rider busy, another free: one offer, to the other rider, and no "nobody free" record', async () => {
      riders('courier-1', 'courier-2')
      mockDeliveryRepository.claimOfferWithinBox.mockResolvedValueOnce('RIDER_BUSY').mockResolvedValueOnce('CLAIMED')

      await service.offerOrWait('del-claim')

      expect(mockDeliveryMatchingService.findCourierForDelivery).toHaveBeenCalledTimes(2)
      expect(mockDeliveryRepository.claimOfferWithinBox.mock.calls.map((call) => call[1])).toEqual([
        'courier-1',
        'courier-2',
      ])
      expect(events().map((event: any) => [event.type, event.courierId])).toEqual([
        [EnumDeliveryEventType.OFFERED, 'courier-2'],
      ])
      expect((service as any).offerPushService.newOffer).toHaveBeenCalledTimes(1)
      expect(mockWebsocketDispatcher.sendOfferToCourier).toHaveBeenCalledTimes(1)
      expect(mockWebsocketDispatcher.sendOfferToCourier).toHaveBeenCalledWith('user-courier-2', expect.anything())
      expect(mockBullMQService.addJob).not.toHaveBeenCalledWith('no-courier-retry', expect.anything(), expect.anything())
    })

    it('busy twice: matches exactly twice, then waits with its record and retry', async () => {
      riders('courier-1', 'courier-2', 'courier-3')
      // Bounded, so a lost "only once" ends in a failed count and not an endless loop.
      mockDeliveryRepository.claimOfferWithinBox
        .mockResolvedValue('CLAIMED')
        .mockResolvedValueOnce('RIDER_BUSY')
        .mockResolvedValueOnce('RIDER_BUSY')

      await service.offerOrWait('del-claim')

      expect(mockDeliveryMatchingService.findCourierForDelivery).toHaveBeenCalledTimes(2)
      expect(mockDeliveryRepository.claimOfferWithinBox).toHaveBeenCalledTimes(2)
      expect(expectNothingOffered()).toEqual([EnumDeliveryEventType.NO_COURIER_AVAILABLE])
      expect(mockBullMQService.addJob).toHaveBeenCalledWith('no-courier-retry', { deliveryId: 'del-claim' }, expect.anything())
    })

    it('busy, then nobody found: recorded as waiting, with a retry', async () => {
      riders('courier-1', null)
      mockDeliveryRepository.claimOfferWithinBox.mockResolvedValueOnce('RIDER_BUSY')

      await service.offerOrWait('del-claim')

      expect(mockDeliveryMatchingService.findCourierForDelivery).toHaveBeenCalledTimes(2)
      expect(expectNothingOffered()).toEqual([EnumDeliveryEventType.NO_COURIER_AVAILABLE])
      expect(mockBullMQService.addJob).toHaveBeenCalledWith('no-courier-retry', { deliveryId: 'del-claim' }, expect.anything())
    })

    it("an offer made now (the admin's test route) is not held on the second look either", async () => {
      riders('courier-1', 'courier-2')
      mockDeliveryRepository.claimOfferWithinBox.mockResolvedValueOnce('RIDER_BUSY').mockResolvedValueOnce('CLAIMED')
      // If timing were asked, it would hold the order for ten minutes.
      const timing = jest.spyOn(service as any, 'offerTimingOf').mockResolvedValue({ dueInMs: 600_000, note: [] })

      await service.offerWaitingDeliveryNow('del-claim')

      expect(timing).not.toHaveBeenCalled()
      expect(mockDeliveryRepository.claimOfferWithinBox).toHaveBeenCalledTimes(2)
      expect(events().map((event: any) => [event.type, event.courierId])).toEqual([
        [EnumDeliveryEventType.OFFERED, 'courier-2'],
      ])
    })

    it('on a retry job: nothing offered and the next retry is scheduled', async () => {
      matchBy(EnumCourierMatcherType.FAIRNESS)
      mockDeliveryRepository.claimOfferWithinBox.mockResolvedValue('RIDER_BUSY')

      await service.handleNoCourierRetryJob({ deliveryId: 'del-claim' })

      expect(expectNothingOffered()).toEqual([])
      expect(mockBullMQService.addJob).toHaveBeenCalledWith(
        'no-courier-retry',
        { deliveryId: 'del-claim' },
        expect.objectContaining({ delay: 30 * 1000 })
      )
    })
  })
})

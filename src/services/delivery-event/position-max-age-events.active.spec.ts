import { EnumDeliveryEventType, EnumDeliveryStatus, EnumEventActor } from '@prisma/types'
import { eventText, storedEventText } from 'src/domains/delivery-event/event-text'
import { OFFER_REASON_ADMIN } from 'src/domains/matching/offer-reason'
import { whyYouFrom } from 'src/domains/matching/why-you'
import { el } from 'src/localization/el'
import { en } from 'src/localization/en'
import { OfferReasonRepository } from 'src/persistence/repositories/offer-reason.repository'
import { OfferReasonAdminDto } from 'src/rest-api/delivery/admin/dtos/offer-reason.admin.dto'
import { PrismaService } from 'src/services/prisma/prisma.service'
import { EnumCourierMatcherType } from 'src/shared-types/courier-matching'
import { EVENT_MESSAGE_CODES } from 'src/shared-types/event-messages'
import { EnumTwoOrderPolicy } from 'src/shared-types/stacking'
import { DeliveryEventService } from './delivery-event.service'

// Spec 0066 (row 209), AC-3 & AC-4, decisions 209.2 & 209.3:
// - OfferReasonRepository writes leftOutNoRecentPosition and never selects it for riders (findOwnLatest / whyYouFrom).
// - OfferReasonAdminDto exposes leftOutNoRecentPosition to admins.
// - Automatic OFFERED (SYSTEM) saves leftOutNoRecentPosition from DeliveryMatchingService.countLeftOutForPosition;
//   admin offers (hand offer, reassign) save 0 without calling it; both rows of a stack carry the same count.
// - NO_COURIER_AVAILABLE keeps its code and unchanged English sentence and records leftOutNoRecentPosition in
//   messageParams via eventText's recordOnly argument (never a template param); refused matches carry no count.
describe('Stale position counts on OfferReason and NO_COURIER_AVAILABLE (Spec 0066, AC-3 & AC-4)', () => {
  afterEach(() => {
    jest.restoreAllMocks()
  })

  describe('OfferReasonRepository, OfferReasonAdminDto, and rider privacy (AC-3)', () => {
    test('OfferReasonRepository.create writes leftOutNoRecentPosition and defaults to 0 when omitted', async () => {
      const mockPrisma = {
        offerReason: {
          create: jest.fn().mockResolvedValue({ id: 'or-1' }),
          findFirst: jest.fn().mockResolvedValue(null),
        },
      }
      const repo = new OfferReasonRepository(mockPrisma as unknown as PrismaService)

      await repo.create('evt-1', 'del-1', 'courier-1', {
        strategy: EnumCourierMatcherType.FAIRNESS,
        values: { roadSeconds: 120 },
        leftOutNoRecentPosition: 3,
      })

      expect(mockPrisma.offerReason.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          deliveryEventId: 'evt-1',
          deliveryId: 'del-1',
          courierId: 'courier-1',
          leftOutNoRecentPosition: 3,
        }),
      })

      mockPrisma.offerReason.create.mockClear()

      await repo.create('evt-2', 'del-1', 'courier-1', {
        strategy: OFFER_REASON_ADMIN,
        values: { adminUserId: 'admin-1' },
      })

      expect(mockPrisma.offerReason.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          leftOutNoRecentPosition: 0,
        }),
      })
    })

    test('riders never read leftOutNoRecentPosition (findOwnLatest excludes it and whyYouFrom ignores it)', async () => {
      const mockPrisma = {
        offerReason: {
          findFirst: jest.fn().mockResolvedValue(null),
        },
      }
      const repo = new OfferReasonRepository(mockPrisma as unknown as PrismaService)

      await repo.findOwnLatest('courier-1', 'del-1', new Date('2026-12-04T02:00:00.000Z'))

      const select = mockPrisma.offerReason.findFirst.mock.calls[0]?.[0]?.select
      expect(select).toBeDefined()
      expect(Object.keys(select)).not.toContain('leftOutNoRecentPosition')

      // Even if a row object carries leftOutNoRecentPosition, whyYouFrom only maps the rider's own fields.
      const whyYou = whyYouFrom({
        strategy: EnumCourierMatcherType.NEAREST_COURIER,
        kind: 'SINGLE',
        values: { straightMetres: 420 },
        weights: null,
        leftOutNoRecentPosition: 4,
      } as any)
      expect(whyYou).not.toBeNull()
      expect(Object.keys(whyYou as unknown as Record<string, unknown>)).not.toContain('leftOutNoRecentPosition')
      expect(JSON.stringify(whyYou)).not.toContain('leftOutNoRecentPosition')
    })

    test('OfferReasonAdminDto exposes leftOutNoRecentPosition and defaults missing values to 0', () => {
      const baseRow = {
        id: 'or-1',
        deliveryEventId: 'evt-1',
        deliveryId: 'del-1',
        courierId: 'courier-1',
        strategy: 'FAIRNESS',
        weights: { roadTime: 50, earnings: 30, waiting: 20 },
        values: { roadSeconds: 150 },
        score: 0.2,
        candidateCount: 2,
        ridersInRange: 5,
        candidates: [],
        kind: 'SINGLE',
        createdAt: new Date('2026-12-04T02:00:00.000Z'),
      }

      const withCount = new OfferReasonAdminDto({ ...baseRow, leftOutNoRecentPosition: 2 })
      expect(withCount.leftOutNoRecentPosition).toBe(2)

      const withoutCount = new OfferReasonAdminDto({ ...baseRow, leftOutNoRecentPosition: undefined as any })
      expect(withoutCount.leftOutNoRecentPosition).toBe(0)
    })
  })

  describe('eventText recordOnly and Spec 0054 translations rule (AC-4, decision 209.2)', () => {
    test('NO_COURIER_AVAILABLE keeps its code and English sentence and puts leftOutNoRecentPosition in messageParams', () => {
      const built = eventText('NO_COURIER_AVAILABLE', {}, { leftOutNoRecentPosition: 2 })

      expect(built.messageCode).toBe('NO_COURIER_AVAILABLE')
      expect(built.message).toBe('No rider free; the delivery waits and is matched again when one is')
      expect(built.messageParams).toEqual({ leftOutNoRecentPosition: 2 })
      expect(built.message).not.toContain('2')
      expect(built.message).not.toContain('leftOutNoRecentPosition')

      expect(storedEventText(built)).toEqual({
        message: 'No rider free; the delivery waits and is matched again when one is',
        messageCode: 'NO_COURIER_AVAILABLE',
        messageParams: { leftOutNoRecentPosition: 2 },
      })
    })

    test('eventText merges recordOnly with template params without rendering recordOnly values into the sentence', () => {
      const built = eventText('FOOD_READY', { at: '2026-11-20T10:00:00.000Z' }, { leftOutNoRecentPosition: 7 })

      expect(built.messageCode).toBe('FOOD_READY')
      expect(built.message).toBe('Food ready at 12:00')
      expect(built.messageParams).toEqual({
        at: '2026-11-20T10:00:00.000Z',
        leftOutNoRecentPosition: 7,
      })
    })

    test('eventText never lets a recordOnly value overwrite a template param of the same name', () => {
      // OFFER_EXPIRED_AFTER renders "{{seconds}}" from template params; a colliding key in recordOnly must not replace it.
      const built = eventText('OFFER_EXPIRED_AFTER', { seconds: 60 }, { seconds: 999, leftOutNoRecentPosition: 2 })

      expect(built.messageCode).toBe('OFFER_EXPIRED_AFTER')
      expect(built.message).toContain('60')
      expect(built.messageParams).toEqual({
        seconds: 60,
        leftOutNoRecentPosition: 2,
      })
    })

    test('Spec 0054 translations rule: NO_COURIER_AVAILABLE lists no params and neither EN nor EL template has placeholders', () => {
      expect(EVENT_MESSAGE_CODES.NO_COURIER_AVAILABLE).toEqual([])
      expect(en.server.event.NO_COURIER_AVAILABLE).toBe(
        'No rider free; the delivery waits and is matched again when one is'
      )
      expect(en.server.event.NO_COURIER_AVAILABLE).not.toMatch(/\{\{/)
      expect(el.server.event.NO_COURIER_AVAILABLE).not.toMatch(/\{\{/)
      expect(en.server.event.NO_COURIER_AVAILABLE).not.toContain('leftOutNoRecentPosition')
      expect(el.server.event.NO_COURIER_AVAILABLE).not.toContain('leftOutNoRecentPosition')
    })
  })

  describe('DeliveryEventService - automatic offers, admin offers, stacks, and NO_COURIER_AVAILABLE (AC-3 & AC-4)', () => {
    const deliveryId = 'del-pos-age-1'
    const secondDeliveryId = 'del-pos-age-2'
    const courierId = 'courier-fresh-1'

    let service: DeliveryEventService
    let mockOfferReasonRepository: { create: jest.Mock }
    let mockDeliveryRepository: any
    let mockDeliveryEventRepository: any
    let mockDeliveryMatchingService: any
    let mockCourierRepository: any
    let mockTwoOrderService: any
    let mockInstanceConfig: any
    let mockBullMQService: {
      addJob: jest.Mock
      removeJob: jest.Mock
      removeDelayedJobsWithIdPrefix: jest.Mock
    }

    beforeEach(() => {
      mockOfferReasonRepository = {
        create: jest.fn().mockResolvedValue({ id: 'or-1' }),
      }

      const fakeTx = {} as any
      mockDeliveryRepository = {
        findById: jest.fn().mockResolvedValue(null),
        findIdsWaitingForCourierOldestFirst: jest.fn().mockResolvedValue([]),
        findByIdOrThrow: jest.fn().mockImplementation((id: string) =>
          Promise.resolve({
            id,
            status: EnumDeliveryStatus.ASSIGNING_COURIER,
            partnerId: 'partner-1',
            readyAt: null,
            foodReadyAt: null,
            undispatchedAt: null,
            pickupLocation: { latitude: 39.36, longitude: 22.94 },
          })
        ),
        claimOfferWithinBox: jest.fn().mockResolvedValue('CLAIMED'),
        claimForRiderWithinBox: jest.fn().mockResolvedValue({
          outcome: 'CLAIMED',
          heldUnits: 0,
          deliveryUnits: 30,
        }),
        claimStackWithinBox: jest.fn().mockResolvedValue('CLAIMED'),
        claimAddOnWithinBox: jest.fn().mockResolvedValue('CLAIMED'),
        updateIfMatches: jest.fn().mockResolvedValue(true),
        inTransaction: jest.fn(async (work: (tx: unknown) => unknown) => work(fakeTx)),
      }

      let seq = 0
      mockDeliveryEventRepository = {
        create: jest.fn().mockImplementation((data: any) => {
          seq += 1
          return Promise.resolve({
            id: `evt-${seq}`,
            ...data,
          })
        }),
        findLatestOfTypes: jest.fn().mockResolvedValue(null),
        findLatestAddOnJoinOf: jest.fn().mockResolvedValue(null),
        existsById: jest.fn().mockResolvedValue(false),
      }

      mockDeliveryMatchingService = {
        findCourierForDelivery: jest.fn(),
        countLeftOutForPosition: jest.fn().mockResolvedValue(2),
      }

      mockCourierRepository = {
        findById: jest.fn().mockImplementation((id: string) =>
          Promise.resolve({
            id,
            userId: `user-${id}`,
            name: 'Fresh Rider',
            phone: '+306912345678',
          })
        ),
        findByIdOrThrow: jest.fn().mockImplementation((id: string) =>
          Promise.resolve({
            id,
            userId: `user-${id}`,
            name: 'Fresh Rider',
            phone: '+306912345678',
          })
        ),
        hasActiveSos: jest.fn().mockResolvedValue(false),
        clearLocationIfOfflineAndFree: jest.fn().mockResolvedValue(undefined),
      }

      mockTwoOrderService = {
        findStackPartner: jest.fn().mockResolvedValue(null),
        findAddOn: jest.fn().mockResolvedValue(null),
      }

      mockBullMQService = {
        addJob: jest.fn().mockResolvedValue(undefined),
        removeJob: jest.fn().mockResolvedValue(undefined),
        removeDelayedJobsWithIdPrefix: jest.fn().mockResolvedValue(undefined),
      }

      mockInstanceConfig = {
        getOfferExpiryEnabled: jest.fn().mockResolvedValue(false),
        getOfferExpirySeconds: jest.fn().mockResolvedValue(60),
        getOfferTimingEnabled: jest.fn().mockResolvedValue(false),
        getNoCourierRetrySeconds: jest.fn().mockResolvedValue(30),
        getAddOnOffersEnabled: jest.fn().mockResolvedValue(false),
      }

      service = new DeliveryEventService(
        {} as any, // configService
        {
          notifyPartner: jest.fn(),
          sendOfferToCourier: jest.fn(),
          sendOfferEnded: jest.fn(),
          dispatchDeliveryStatusUpdated: jest.fn(),
        } as any,
        mockCourierRepository,
        mockDeliveryRepository,
        mockDeliveryEventRepository,
        { scheduleOfferExpiry: jest.fn(), removeOfferExpiry: jest.fn() } as any,
        { registerTaskHandler: jest.fn() } as any,
        { sendWebhookToPartner: jest.fn(), sendDeliveryUpdatePartnerWebhook: jest.fn() } as any,
        mockDeliveryMatchingService,
        {
          calculateDeliveryAmountsForMatchedCourier: jest.fn().mockResolvedValue({
            totalCost: 500,
            totalCompensation: 300,
            fee: 50,
            feePercentage: 10,
          }),
        } as any,
        mockBullMQService as any,
        { instanceConfig: mockInstanceConfig } as any,
        { get: jest.fn(), save: jest.fn() } as any,
        { sendPushToCourier: jest.fn(), newOffer: jest.fn(), jobTakenAway: jest.fn(), offerEnded: jest.fn() } as any,
        { findOn: jest.fn().mockResolvedValue(null) } as any,
        { getRoute: jest.fn() } as any,
        {} as any,
        {} as any,
        { closeOpenForDelivery: jest.fn().mockResolvedValue(0) } as any,
        mockOfferReasonRepository as any,
        undefined,
        mockTwoOrderService
      )
    })

    test('automatic OFFERED (actor SYSTEM) saves OfferReason with leftOutNoRecentPosition from countLeftOutForPosition', async () => {
      mockDeliveryMatchingService.countLeftOutForPosition.mockResolvedValueOnce(3)
      const matchReason = {
        strategy: EnumCourierMatcherType.FAIRNESS,
        weights: { roadTime: 50, earnings: 30, waiting: 20 },
        values: { roadSeconds: 120 },
        score: 0.25,
        candidateCount: 1,
        ridersInRange: 1,
      }
      mockDeliveryMatchingService.findCourierForDelivery.mockResolvedValueOnce({
        courier: { id: courierId, userId: `user-${courierId}` },
        distance: 350,
        travelSeconds: 120,
        reason: matchReason,
        delivery: { id: deliveryId, readyAt: null, foodReadyAt: null, undispatchedAt: null },
        pickupLocation: { latitude: 39.36, longitude: 22.94 },
      })

      await (service as any).offerToNextCourier(deliveryId)

      expect(mockDeliveryMatchingService.countLeftOutForPosition).toHaveBeenCalledWith(deliveryId)
      expect(mockOfferReasonRepository.create).toHaveBeenCalledWith(
        expect.any(String),
        deliveryId,
        courierId,
        expect.objectContaining({
          ...matchReason,
          leftOutNoRecentPosition: 3,
        })
      )
    })

    test('automatic OFFERED falls back to leftOutNoRecentPosition: 0 when countLeftOutForPosition throws (decision 209.3)', async () => {
      mockDeliveryMatchingService.countLeftOutForPosition.mockRejectedValueOnce(new Error('DB hiccup'))
      mockDeliveryMatchingService.findCourierForDelivery.mockResolvedValueOnce({
        courier: { id: courierId, userId: `user-${courierId}` },
        distance: 350,
        reason: { strategy: EnumCourierMatcherType.NEAREST_COURIER, values: { straightMetres: 350 } },
        delivery: { id: deliveryId, readyAt: null, foodReadyAt: null, undispatchedAt: null },
        pickupLocation: { latitude: 39.36, longitude: 22.94 },
      })

      await expect((service as any).offerToNextCourier(deliveryId)).resolves.toBe('OFFERED')
      expect(mockOfferReasonRepository.create).toHaveBeenCalledWith(
        expect.any(String),
        deliveryId,
        courierId,
        expect.objectContaining({ leftOutNoRecentPosition: 0 })
      )
    })

    test('admin hand offer (actor ADMIN) saves leftOutNoRecentPosition: 0 and never calls countLeftOutForPosition', async () => {
      mockDeliveryMatchingService.countLeftOutForPosition.mockResolvedValue(5)

      await service.offerDeliveryToCourierAsAdmin(deliveryId, courierId, 'Hand assigned', false, 'admin-1')

      expect(mockDeliveryMatchingService.countLeftOutForPosition).not.toHaveBeenCalled()
      expect(mockOfferReasonRepository.create).toHaveBeenCalledWith(
        expect.any(String),
        deliveryId,
        courierId,
        expect.objectContaining({
          strategy: OFFER_REASON_ADMIN,
          leftOutNoRecentPosition: 0,
        })
      )
    })

    test('admin REASSIGNED offer (actor ADMIN) saves leftOutNoRecentPosition: 0 and never calls countLeftOutForPosition', async () => {
      mockDeliveryMatchingService.countLeftOutForPosition.mockResolvedValue(5)
      mockDeliveryRepository.findByIdOrThrow
        .mockResolvedValueOnce({
          id: deliveryId,
          status: EnumDeliveryStatus.ACCEPTED,
          partnerId: 'partner-1',
          courierId: 'courier-old',
          matchedCourierId: null,
        })
        .mockResolvedValue({
          id: deliveryId,
          status: EnumDeliveryStatus.ASSIGNING_COURIER,
          partnerId: 'partner-1',
          courierId: null,
          matchedCourierId: courierId,
        })

      await service.processDeliveryEvent({
        deliveryId,
        type: EnumDeliveryEventType.REASSIGNED,
        actor: EnumEventActor.ADMIN,
        source: 'OPENCOURIER',
        courierId,
        droppedCourierId: 'courier-old',
        message: 'Admin reassigned',
        adminUserId: 'admin-1',
      } as any)

      expect(mockDeliveryMatchingService.countLeftOutForPosition).not.toHaveBeenCalled()
      expect(mockOfferReasonRepository.create).toHaveBeenCalledWith(
        expect.any(String),
        deliveryId,
        courierId,
        expect.objectContaining({
          strategy: OFFER_REASON_ADMIN,
          leftOutNoRecentPosition: 0,
        })
      )
    })

    test('Spec 0066 AC-3: both rows of a stack offer carry the same leftOutNoRecentPosition count', async () => {
      // Simulate two stacked orders whose own queries would return different counts (e.g. different pickups or skip lists).
      mockDeliveryMatchingService.countLeftOutForPosition.mockImplementation(async (id: string) =>
        id === deliveryId ? 3 : 1
      )
      mockDeliveryMatchingService.findCourierForDelivery.mockResolvedValueOnce({
        courier: { id: courierId, userId: `user-${courierId}` },
        distance: 300,
        reason: { strategy: EnumCourierMatcherType.FAIRNESS, values: { roadSeconds: 90 } },
        delivery: { id: deliveryId, readyAt: null, foodReadyAt: null, undispatchedAt: null },
        pickupLocation: { latitude: 39.36, longitude: 22.94 },
      })
      mockTwoOrderService.findStackPartner.mockResolvedValueOnce({
        partner: { id: secondDeliveryId, readyAt: null, foodReadyAt: null, undispatchedAt: null },
        sequence: {
          stops: [
            { deliveryId, stop: 'PICKUP' },
            { deliveryId: secondDeliveryId, stop: 'PICKUP' },
            { deliveryId, stop: 'DROPOFF' },
            { deliveryId: secondDeliveryId, stop: 'DROPOFF' },
          ],
          delaySeconds: 120,
          totalSeconds: 600,
        },
      })

      await (service as any).offerToNextCourier(deliveryId)

      // Spec 0066 AC-3: counted once for the delivery the matcher read, then shared by both rows.
      expect(mockDeliveryMatchingService.countLeftOutForPosition).toHaveBeenCalledTimes(1)
      expect(mockDeliveryMatchingService.countLeftOutForPosition).toHaveBeenCalledWith(deliveryId)
      expect(mockOfferReasonRepository.create).toHaveBeenCalledTimes(2)
      const firstRow = mockOfferReasonRepository.create.mock.calls[0]?.[3]
      const secondRow = mockOfferReasonRepository.create.mock.calls[1]?.[3]
      expect(firstRow.leftOutNoRecentPosition).toBe(3)
      // Spec 0066 AC-3: "Both rows of a stack offer carry the same count."
      expect(secondRow.leftOutNoRecentPosition).toBe(firstRow.leftOutNoRecentPosition)
    })

    test('STATIC offer via offerToNextCourier writes leftOutNoRecentPosition: 0 and never calls countLeftOutForPosition', async () => {
      mockDeliveryMatchingService.countLeftOutForPosition.mockResolvedValue(4)
      mockDeliveryMatchingService.findCourierForDelivery.mockResolvedValueOnce({
        courier: { id: courierId, userId: `user-${courierId}` },
        distance: 250,
        reason: { strategy: EnumCourierMatcherType.STATIC, values: {} },
        delivery: { id: deliveryId, readyAt: null, foodReadyAt: null, undispatchedAt: null },
        pickupLocation: { latitude: 39.36, longitude: 22.94 },
      })

      await expect((service as any).offerToNextCourier(deliveryId)).resolves.toBe('OFFERED')

      expect(mockDeliveryMatchingService.countLeftOutForPosition).not.toHaveBeenCalled()
      expect(mockOfferReasonRepository.create).toHaveBeenCalledWith(
        expect.any(String),
        deliveryId,
        courierId,
        expect.objectContaining({
          strategy: EnumCourierMatcherType.STATIC,
          leftOutNoRecentPosition: 0,
        })
      )
    })

    test('STATIC stack offer via offerStack writes leftOutNoRecentPosition: 0 on both rows and never calls countLeftOutForPosition', async () => {
      mockDeliveryMatchingService.countLeftOutForPosition.mockResolvedValue(4)
      mockDeliveryMatchingService.findCourierForDelivery.mockResolvedValueOnce({
        courier: { id: courierId, userId: `user-${courierId}` },
        distance: 250,
        reason: { strategy: EnumCourierMatcherType.STATIC, values: {} },
        delivery: { id: deliveryId, readyAt: null, foodReadyAt: null, undispatchedAt: null },
        pickupLocation: { latitude: 39.36, longitude: 22.94 },
      })
      mockTwoOrderService.findStackPartner.mockResolvedValueOnce({
        partner: { id: secondDeliveryId, readyAt: null, foodReadyAt: null, undispatchedAt: null },
        sequence: {
          stops: [
            { deliveryId, stop: 'PICKUP' },
            { deliveryId: secondDeliveryId, stop: 'PICKUP' },
            { deliveryId, stop: 'DROPOFF' },
            { deliveryId: secondDeliveryId, stop: 'DROPOFF' },
          ],
          delaySeconds: 90,
          totalSeconds: 500,
        },
      })

      await expect((service as any).offerToNextCourier(deliveryId)).resolves.toBe('OFFERED')

      expect(mockDeliveryMatchingService.countLeftOutForPosition).not.toHaveBeenCalled()
      expect(mockOfferReasonRepository.create).toHaveBeenCalledTimes(2)
      expect(mockOfferReasonRepository.create.mock.calls[0]?.[3].leftOutNoRecentPosition).toBe(0)
      expect(mockOfferReasonRepository.create.mock.calls[1]?.[3].leftOutNoRecentPosition).toBe(0)
    })

    test('offerAddOn saves OfferReason with leftOutNoRecentPosition from countLeftOutForPosition (AC-3)', async () => {
      mockInstanceConfig.getAddOnOffersEnabled.mockResolvedValueOnce(true)
      mockDeliveryMatchingService.findCourierForDelivery.mockResolvedValueOnce(undefined)
      mockDeliveryMatchingService.countLeftOutForPosition.mockResolvedValueOnce(4)
      mockTwoOrderService.findAddOn.mockResolvedValueOnce({
        courierId,
        job: { id: 'job-held-1', status: EnumDeliveryStatus.ACCEPTED },
        sequence: {
          stops: [
            { deliveryId: 'job-held-1', stop: 'PICKUP' },
            { deliveryId, stop: 'PICKUP' },
            { deliveryId: 'job-held-1', stop: 'DROPOFF' },
            { deliveryId, stop: 'DROPOFF' },
          ],
          extraMetres: 450,
          extraSeconds: 180,
          delaySeconds: 120,
          totalSeconds: 700,
        },
        carryingFood: false,
        candidateCount: 1,
        strategy: EnumCourierMatcherType.FAIRNESS,
        policy: EnumTwoOrderPolicy.SHORTAGE_ONLY,
        freeRiderFound: false,
        jobStatuses: [EnumDeliveryStatus.ACCEPTED],
      })

      await expect((service as any).offerToNextCourier(deliveryId)).resolves.toBe('OFFERED')

      expect(mockDeliveryMatchingService.countLeftOutForPosition).toHaveBeenCalledTimes(1)
      expect(mockDeliveryMatchingService.countLeftOutForPosition).toHaveBeenCalledWith(deliveryId)
      expect(mockOfferReasonRepository.create).toHaveBeenCalledWith(
        expect.any(String),
        deliveryId,
        courierId,
        expect.objectContaining({
          kind: 'ADD_ON',
          strategy: EnumCourierMatcherType.FAIRNESS,
          leftOutNoRecentPosition: 4,
        })
      )
    })

    test('NO_COURIER_AVAILABLE records unchanged code and sentence with leftOutNoRecentPosition in messageParams (AC-4)', async () => {
      mockDeliveryMatchingService.findCourierForDelivery.mockResolvedValueOnce(undefined)
      mockDeliveryMatchingService.countLeftOutForPosition.mockResolvedValueOnce(2)

      await (service as any).offerOrWait(deliveryId)

      expect(mockDeliveryMatchingService.countLeftOutForPosition).toHaveBeenCalledWith(deliveryId)
      expect(mockDeliveryEventRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          deliveryId,
          type: EnumDeliveryEventType.NO_COURIER_AVAILABLE,
          actor: EnumEventActor.SYSTEM,
          messageCode: 'NO_COURIER_AVAILABLE',
          message: 'No rider free; the delivery waits and is matched again when one is',
          messageParams: { leftOutNoRecentPosition: 2 },
        })
      )
    })

    test('NO_COURIER_AVAILABLE stores messageParams {} when countLeftOutForPosition resolves to 0', async () => {
      mockDeliveryMatchingService.findCourierForDelivery.mockResolvedValueOnce(undefined)
      mockDeliveryMatchingService.countLeftOutForPosition.mockResolvedValueOnce(0)

      await (service as any).offerOrWait(deliveryId)

      expect(mockDeliveryMatchingService.countLeftOutForPosition).toHaveBeenCalledWith(deliveryId)
      expect(mockDeliveryEventRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          deliveryId,
          type: EnumDeliveryEventType.NO_COURIER_AVAILABLE,
          messageCode: 'NO_COURIER_AVAILABLE',
          messageParams: {},
        })
      )
      const created = mockDeliveryEventRepository.create.mock.calls[0]?.[0]
      expect(created.messageParams?.leftOutNoRecentPosition).toBeUndefined()
    })

    test('NO_COURIER_AVAILABLE stores messageParams {} when countLeftOutForPosition throws (decision 209.3)', async () => {
      mockDeliveryMatchingService.findCourierForDelivery.mockResolvedValueOnce(undefined)
      mockDeliveryMatchingService.countLeftOutForPosition.mockRejectedValueOnce(new Error('DB timeout'))

      await (service as any).offerOrWait(deliveryId)

      expect(mockDeliveryEventRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          deliveryId,
          type: EnumDeliveryEventType.NO_COURIER_AVAILABLE,
          messageCode: 'NO_COURIER_AVAILABLE',
          messageParams: {},
        })
      )
      const created = mockDeliveryEventRepository.create.mock.calls[0]?.[0]
      expect(created.messageParams?.leftOutNoRecentPosition).toBeUndefined()
    })

    test('offerWaitingDeliveryNow records leftOutNoRecentPosition on NOBODY_FOUND and omits it on NO_COURIER (refused match)', async () => {
      // 1) Matcher finds nobody (NOBODY_FOUND) -> counts stale riders and records leftOutNoRecentPosition.
      mockDeliveryMatchingService.findCourierForDelivery.mockResolvedValueOnce(undefined)
      mockDeliveryMatchingService.countLeftOutForPosition.mockResolvedValueOnce(3)

      const nobodyResult = await service.offerWaitingDeliveryNow(deliveryId)

      expect(nobodyResult).toBeUndefined()
      expect(mockDeliveryMatchingService.countLeftOutForPosition).toHaveBeenCalledWith(deliveryId)
      expect(mockDeliveryEventRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          deliveryId,
          type: EnumDeliveryEventType.NO_COURIER_AVAILABLE,
          messageCode: 'NO_COURIER_AVAILABLE',
          messageParams: { leftOutNoRecentPosition: 3 },
        })
      )

      // 2) Match refused (BOX_FULL -> NO_COURIER) -> does NOT call countLeftOutForPosition and records {}.
      mockDeliveryMatchingService.countLeftOutForPosition.mockClear()
      mockDeliveryEventRepository.create.mockClear()
      mockDeliveryMatchingService.findCourierForDelivery.mockResolvedValueOnce({
        courier: { id: courierId, userId: `user-${courierId}` },
        distance: 200,
        reason: { strategy: EnumCourierMatcherType.STATIC, values: {} },
        delivery: { id: deliveryId, readyAt: null, foodReadyAt: null, undispatchedAt: null },
        pickupLocation: { latitude: 39.36, longitude: 22.94 },
      })
      mockDeliveryRepository.claimOfferWithinBox.mockResolvedValueOnce('BOX_FULL')

      const refusedResult = await service.offerWaitingDeliveryNow(deliveryId)

      expect(refusedResult).toBeUndefined()
      expect(mockDeliveryMatchingService.countLeftOutForPosition).not.toHaveBeenCalled()
      expect(mockDeliveryEventRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          deliveryId,
          type: EnumDeliveryEventType.NO_COURIER_AVAILABLE,
          messageCode: 'NO_COURIER_AVAILABLE',
          messageParams: {},
        })
      )
      const created = mockDeliveryEventRepository.create.mock.calls[0]?.[0]
      expect(created.messageParams?.leftOutNoRecentPosition).toBeUndefined()
    })

    test('NO_COURIER_AVAILABLE is written once per waiting spell and skips countLeftOutForPosition on repeat misses', async () => {
      mockDeliveryMatchingService.findCourierForDelivery.mockResolvedValueOnce(undefined)
      mockDeliveryEventRepository.findLatestOfTypes.mockResolvedValueOnce({
        type: EnumDeliveryEventType.NO_COURIER_AVAILABLE,
      })

      await (service as any).offerOrWait(deliveryId)

      expect(mockDeliveryEventRepository.create).not.toHaveBeenCalled()
      expect(mockDeliveryMatchingService.countLeftOutForPosition).not.toHaveBeenCalled()
    })

    test('Spec 0066 AC-4: a NO_COURIER after a match was refused (BOX_FULL) carries no leftOutNoRecentPosition count', async () => {
      mockDeliveryMatchingService.findCourierForDelivery.mockResolvedValueOnce({
        courier: { id: courierId, userId: `user-${courierId}` },
        distance: 200,
        reason: { strategy: EnumCourierMatcherType.STATIC, values: {} },
        delivery: { id: deliveryId, readyAt: null, foodReadyAt: null, undispatchedAt: null },
        pickupLocation: { latitude: 39.36, longitude: 22.94 },
      })
      mockDeliveryRepository.claimOfferWithinBox.mockResolvedValueOnce('BOX_FULL')
      mockDeliveryMatchingService.countLeftOutForPosition.mockResolvedValueOnce(2)

      await (service as any).offerOrWait(deliveryId)

      expect(mockDeliveryEventRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          deliveryId,
          type: EnumDeliveryEventType.NO_COURIER_AVAILABLE,
          messageCode: 'NO_COURIER_AVAILABLE',
        })
      )
      const created = mockDeliveryEventRepository.create.mock.calls[0]?.[0]
      // Spec 0066 AC-4: "A NO_COURIER after a match was refused (SOS, full box, two held, sibling leg) carries no count."
      expect(created.messageParams?.leftOutNoRecentPosition).toBeUndefined()
    })

    test('matchWaitingDeliveries and handleNoCourierRetryJob stop and retry on NOBODY_FOUND just as on NO_COURIER', async () => {
      // Waiting delivery helper: still unassigned, so handleNoCourierRetryJob attempts to match it.
      const waitingDelivery = (id: string) => ({
        id,
        status: EnumDeliveryStatus.ASSIGNING_COURIER,
        matchedCourierId: null,
        courierId: null,
      })

      // 1. matchWaitingDeliveries stops at the first delivery on NOBODY_FOUND (matcher finds nobody).
      mockDeliveryRepository.findIdsWaitingForCourierOldestFirst.mockResolvedValueOnce([deliveryId, secondDeliveryId])
      mockDeliveryMatchingService.findCourierForDelivery.mockResolvedValueOnce(undefined)

      await service.matchWaitingDeliveries()

      expect(mockDeliveryMatchingService.findCourierForDelivery).toHaveBeenCalledTimes(1)
      expect(mockDeliveryMatchingService.findCourierForDelivery).toHaveBeenCalledWith(deliveryId)

      // 2. matchWaitingDeliveries also stops at the first delivery on NO_COURIER (refused match, e.g. BOX_FULL).
      mockDeliveryMatchingService.findCourierForDelivery.mockClear()
      mockDeliveryRepository.findIdsWaitingForCourierOldestFirst.mockResolvedValueOnce([deliveryId, secondDeliveryId])
      mockDeliveryMatchingService.findCourierForDelivery.mockResolvedValueOnce({
        courier: { id: courierId, userId: `user-${courierId}` },
        distance: 200,
        reason: { strategy: EnumCourierMatcherType.STATIC, values: {} },
        delivery: { id: deliveryId, readyAt: null, foodReadyAt: null, undispatchedAt: null },
        pickupLocation: { latitude: 39.36, longitude: 22.94 },
      })
      mockDeliveryRepository.claimOfferWithinBox.mockResolvedValueOnce('BOX_FULL')

      await service.matchWaitingDeliveries()

      expect(mockDeliveryMatchingService.findCourierForDelivery).toHaveBeenCalledTimes(1)
      expect(mockDeliveryMatchingService.findCourierForDelivery).toHaveBeenCalledWith(deliveryId)

      // 3. handleNoCourierRetryJob schedules the next backstop retry on NOBODY_FOUND (same waiting spell, no new event).
      mockBullMQService.addJob.mockClear()
      mockDeliveryEventRepository.create.mockClear()
      mockDeliveryRepository.findById.mockResolvedValueOnce(waitingDelivery(deliveryId))
      mockDeliveryMatchingService.findCourierForDelivery.mockResolvedValueOnce(undefined)

      await service.handleNoCourierRetryJob({ deliveryId })

      expect(mockBullMQService.addJob).toHaveBeenCalledTimes(1)
      expect(mockBullMQService.addJob).toHaveBeenCalledWith(
        'no-courier-retry',
        { deliveryId },
        expect.objectContaining({ delay: 30_000 })
      )
      expect(mockDeliveryEventRepository.create).not.toHaveBeenCalled()

      // 4. handleNoCourierRetryJob also schedules the next backstop retry on NO_COURIER (refused match).
      mockBullMQService.addJob.mockClear()
      mockDeliveryRepository.findById.mockResolvedValueOnce(waitingDelivery(deliveryId))
      mockDeliveryMatchingService.findCourierForDelivery.mockResolvedValueOnce({
        courier: { id: courierId, userId: `user-${courierId}` },
        distance: 200,
        reason: { strategy: EnumCourierMatcherType.STATIC, values: {} },
        delivery: { id: deliveryId, readyAt: null, foodReadyAt: null, undispatchedAt: null },
        pickupLocation: { latitude: 39.36, longitude: 22.94 },
      })
      mockDeliveryRepository.claimOfferWithinBox.mockResolvedValueOnce('BOX_FULL')

      await service.handleNoCourierRetryJob({ deliveryId })

      expect(mockBullMQService.addJob).toHaveBeenCalledTimes(1)
      expect(mockBullMQService.addJob).toHaveBeenCalledWith(
        'no-courier-retry',
        { deliveryId },
        expect.objectContaining({ delay: 30_000 })
      )
    })
  })
})

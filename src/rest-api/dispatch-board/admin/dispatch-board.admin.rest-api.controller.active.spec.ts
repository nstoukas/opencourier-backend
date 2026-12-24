import { Logger, RequestMethod } from '@nestjs/common'
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants'
import { EnumCourierStatus, EnumDeliveryStatus, EnumUserRole } from '@prisma/types'
import { ADMIN_API_V1_PREFIX } from 'src/constants'
import { ROLES_KEY } from 'src/decorators/roles.decorator'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { DeliveryDomainService } from 'src/domains/delivery/delivery.domain.service'
import { DeliveryOfferView } from 'src/domains/delivery/types/delivery-offer-view.type'
import { DeliveryIssueRepository } from 'src/persistence/repositories/delivery-issue.repository'
import { DispatchBoardRepository, LiveDelivery } from 'src/persistence/repositories/dispatch-board.repository'
import { DispatchBoardService } from 'src/services/dispatch-board/dispatch-board.service'
import { DispatchStopService } from 'src/services/dispatch-stop/dispatch-stop.service'
import { SosService } from 'src/services/sos/sos.service'
import { DispatchBoardAdminRestApiController } from './dispatch-board.admin.rest-api.controller'
import { DispatchAttentionRowAdminDto, DispatchBoardAdminDto } from './dtos/dispatch-board.admin.dto'

describe('DispatchBoardAdminRestApiController (spec 0034, AC-13, AC-17)', () => {
  let controller: DispatchBoardAdminRestApiController
  let mockDispatchBoardService: jest.Mocked<DispatchBoardService>

  const NOW = new Date('2026-11-09T14:00:00.000Z')

  const sampleBoard = {
    generatedAt: NOW,
    cards: {
      active: { total: 2, toPickup: 1, toDropoff: 1 },
      waiting: { total: 1, oldestWaitingMinutes: 15 },
      couriers: { total: 3, busy: 1, free: 1, lastCall: 1 },
      deliveredToday: { total: 5, medianMinutes: 22 },
    },
    attention: [
      {
        id: 'OFFER_UNANSWERED:del-1',
        kind: 'OFFER_UNANSWERED',
        since: null, // AC-5: deadline running -> since is null
        sortAt: new Date('2026-11-09T13:58:00.000Z'), // Internal sort field
        deliveryId: 'del-1',
        sosId: null,
        issueId: null,
        threadId: null,
        status: EnumDeliveryStatus.ASSIGNING_COURIER,
        courierId: null,
        orderReference: 'ORD-123',
        restaurantName: 'Souvlaki tou Nikou',
        riderName: 'Giorgos',
        customerLabel: 'Maria',
        detail: 'Offered to Giorgos, unanswered',
        held: false,
      },
    ],
    attentionMore: 0,
    map: {
      couriers: [
        {
          id: 'c-1',
          name: 'Giorgos Alexiou',
          latitude: 39.362,
          longitude: 22.942,
          state: 'BUSY' as const,
          carrying: [{ deliveryId: 'del-1', orderReference: 'ORD-123', offered: true }],
        },
      ],
      waitingDeliveries: [],
    },
    dispatchStop: { active: false, until: null },
  }

  beforeEach(() => {
    mockDispatchBoardService = {
      getBoard: jest.fn().mockResolvedValue(sampleBoard),
    } as unknown as jest.Mocked<DispatchBoardService>

    controller = new DispatchBoardAdminRestApiController(mockDispatchBoardService)
  })

  // AC-17: Access and route guards
  describe('Routing, Roles, and SkipThrottle (AC-17)', () => {
    test('controller is mapped under admin API prefix at "dispatch"', () => {
      const controllerPath = Reflect.getMetadata(PATH_METADATA, DispatchBoardAdminRestApiController)
      expect(controllerPath).toBe(`${ADMIN_API_V1_PREFIX}/dispatch`)
    })

    test('getBoard handler is mapped at GET "board"', () => {
      const path = Reflect.getMetadata(PATH_METADATA, controller.getBoard)
      const method = Reflect.getMetadata(METHOD_METADATA, controller.getBoard)
      expect(path).toBe('board')
      expect(method).toBe(RequestMethod.GET)
    })

    test('getBoard is for admins and dispatchers (spec 0108, AC-1)', () => {
      const roles = Reflect.getMetadata(ROLES_KEY, controller.getBoard)
      expect(roles).toEqual([EnumUserRole.ADMIN, EnumUserRole.DISPATCHER])
    })

    test('getBoard carries @SkipThrottle() (a test fails if removed)', () => {
      // @SkipThrottle() sets 'THROTTLER:SKIPdefault' metadata to true
      const skipThrottle = Reflect.getMetadata('THROTTLER:SKIPdefault', controller.getBoard)
      expect(skipThrottle).toBe(true)
    })
  })

  // AC-13 & AC-5: DTO contracts and leaks prevention
  describe('DTO contract and privacy (AC-5, AC-13, AC-17)', () => {
    test('returns DispatchBoardAdminDto wrapping the service output', async () => {
      const result = await controller.getBoard()

      expect(result).toBeInstanceOf(DispatchBoardAdminDto)
      expect(result.generatedAt).toEqual(NOW)
      expect(result.cards).toEqual(sampleBoard.cards)
      expect(result.attention).toHaveLength(1)
      expect(result.attention[0]).toBeInstanceOf(DispatchAttentionRowAdminDto)
      expect(result.attention[0]?.id).toBe('OFFER_UNANSWERED:del-1')
      expect(result.attention[0]?.since).toBeNull()
      expect(result.dispatchStop).toEqual({ active: false, until: null })
    })

    test('internal sortAt is NEVER exposed on DispatchAttentionRowAdminDto (AC-5, AC-13)', async () => {
      const result = await controller.getBoard()
      const rowDto = result.attention[0] as any

      // 1. Property does not exist on DTO instance
      expect('sortAt' in rowDto).toBe(false)
      expect(rowDto.sortAt).toBeUndefined()

      // 2. Not in Object.keys
      expect(Object.keys(rowDto)).not.toContain('sortAt')

      // 3. Not in serialized JSON
      const json = JSON.stringify(result)
      expect(json).not.toContain('sortAt')
    })

    test('currentLocationAt, position age and position history are NEVER exposed in DTO or map (AC-13)', async () => {
      const result = await controller.getBoard()
      const courier = result.map.couriers[0] as any

      expect('currentLocationAt' in courier).toBe(false)
      expect(courier.currentLocationAt).toBeUndefined()
      expect('history' in courier).toBe(false)
      expect('trail' in courier).toBe(false)
      expect('positionAge' in courier).toBe(false)

      const json = JSON.stringify(result)
      expect(json).not.toContain('currentLocationAt')
      expect(json).not.toContain('positionAge')
    })

    test('positions and coordinates are never written to logger (AC-17)', async () => {
      const logSpy = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined)
      const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
      const errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined)
      const consoleLog = jest.spyOn(console, 'log').mockImplementation(() => undefined)

      try {
        await controller.getBoard()

        for (const spy of [logSpy, warnSpy, errorSpy, consoleLog]) {
          for (const call of spy.mock.calls) {
            const message = JSON.stringify(call)
            expect(message).not.toContain('39.362')
            expect(message).not.toContain('22.942')
          }
        }
      } finally {
        logSpy.mockRestore()
        warnSpy.mockRestore()
        errorSpy.mockRestore()
        consoleLog.mockRestore()
      }
    })
  })

  // Spec 0069 (row 220, AC-2, AC-3, AC-4): wire-level contract through real DispatchBoardService + controller + JSON.
  describe('Wire-level Spec 0069 stuck-offer fields through real DispatchBoardService and controller', () => {
    const minutesBeforeNow = (mins: number) => new Date(Date.now() - mins * 60_000)

    const makeLiveDelivery = (overrides: Partial<LiveDelivery> = {}): LiveDelivery =>
      ({
        id: 'del-wire-1',
        status: EnumDeliveryStatus.ASSIGNING_COURIER,
        courierId: null,
        matchedCourierId: null,
        offeredAt: null,
        offerExpiresAt: null,
        offerGroupId: null,
        stopSequence: null,
        addOnExtraMetres: null,
        addOnExtraSeconds: null,
        orderReference: 'ORD-WIRE-1',
        pickupBusinessName: 'Taverna Volos',
        dropoffName: 'Kostas',
        dropoffBusinessName: null,
        createdAt: minutesBeforeNow(20),
        readyAt: null,
        foodReadyAt: null,
        promisedReadyAt: null,
        undispatchedAt: null,
        arrivedAtPickupAt: null,
        pickupLocation: { latitude: 39.36, longitude: 22.94 },
        courier: null,
        ...overrides,
      }) as LiveDelivery

    test('serializes offeredCourierId, offeredRiderHasJob (false, true, null) and stuck (true, false, false) while omitting sortAt', async () => {
      // 1. Stuck offer to a free rider (15 min old, no deadline, offerStuckMinutes = 10 -> stuck: true, offeredRiderHasJob: false).
      const stuckOfferToFreeRider = makeLiveDelivery({
        id: 'del-stuck-free',
        orderReference: 'ORD-STUCK',
        matchedCourierId: 'rider-free',
        offeredAt: minutesBeforeNow(15),
        offerExpiresAt: null,
      })

      // 2. Fresh offer to a rider who already holds an ongoing job (2 min old -> stuck: false, offeredRiderHasJob: true).
      const heldJobByBusyRider = makeLiveDelivery({
        id: 'del-held-job',
        status: EnumDeliveryStatus.ACCEPTED,
        courierId: 'rider-busy',
        matchedCourierId: null,
        orderReference: 'ORD-JOB',
      })
      const offerToBusyRider = makeLiveDelivery({
        id: 'del-offer-busy',
        orderReference: 'ORD-BUSY-OFFER',
        matchedCourierId: 'rider-busy',
        offeredAt: minutesBeforeNow(2),
        offerExpiresAt: null,
      })

      // 3. Unoffered WAITING_FOR_RIDER delivery (offeredCourierId: null, offeredRiderHasJob: null, stuck: false).
      const waitingDelivery = makeLiveDelivery({
        id: 'del-waiting',
        orderReference: 'ORD-WAIT',
        matchedCourierId: null,
        offeredAt: null,
      })

      const offerViews = new Map<string, DeliveryOfferView>([
        [
          'del-stuck-free',
          {
            matchedCourierId: 'rider-free',
            matchedCourierName: 'Nikos P',
            waitingForCourierSince: null,
          } as DeliveryOfferView,
        ],
        [
          'del-offer-busy',
          {
            matchedCourierId: 'rider-busy',
            matchedCourierName: 'Maria K',
            waitingForCourierSince: null,
          } as DeliveryOfferView,
        ],
      ])

      const realBoardService = new DispatchBoardService(
        {
          findLiveDeliveries: jest
            .fn()
            .mockResolvedValue([stuckOfferToFreeRider, heldJobByBusyRider, offerToBusyRider, waitingDelivery]),
          findWorkingCouriers: jest.fn().mockResolvedValue([]),
          findDroppedOffBetween: jest.fn().mockResolvedValue([]),
        } as unknown as DispatchBoardRepository,
        { findOpen: jest.fn().mockResolvedValue([]) } as unknown as DeliveryIssueRepository,
        { getOfferViews: jest.fn().mockResolvedValue(offerViews) } as unknown as DeliveryDomainService,
        { listCurrent: jest.fn().mockResolvedValue([]) } as unknown as SosService,
        {
          adminOverview: jest.fn().mockResolvedValue({ current: null, scheduled: [], history: [] }),
        } as unknown as DispatchStopService,
        {
          instanceConfig: {
            getOfferTimingEnabled: jest.fn().mockResolvedValue(false),
            getPositionMaxAgeMinutes: jest.fn().mockResolvedValue(0),
            getOfferStuckMinutes: jest.fn().mockResolvedValue(10),
          },
        } as unknown as ConfigDomainService,
        { findOpenForBoard: jest.fn().mockResolvedValue([]) } as any,
        { unreadThreadsForBoard: jest.fn().mockResolvedValue([]) } as any
      )

      const realController = new DispatchBoardAdminRestApiController(realBoardService)
      const dto = await realController.getBoard()
      // Round-trip through JSON to verify exact wire payload sent to adminweb.
      const rawJson = JSON.stringify(dto)
      const wire = JSON.parse(rawJson) as { attention: Array<Record<string, unknown>> }

      expect(rawJson).not.toContain('sortAt')
      expect(wire.attention).toHaveLength(3)

      const stuckRow = wire.attention.find((r) => r.deliveryId === 'del-stuck-free')
      const busyOfferRow = wire.attention.find((r) => r.deliveryId === 'del-offer-busy')
      const waitingRow = wire.attention.find((r) => r.deliveryId === 'del-waiting')

      // Stuck offer to free rider sorts first and exposes stuck: true + offeredCourierId + offeredRiderHasJob: false.
      expect(wire.attention[0]?.deliveryId).toBe('del-stuck-free')
      expect(stuckRow).toMatchObject({
        kind: 'OFFER_UNANSWERED',
        deliveryId: 'del-stuck-free',
        courierId: null,
        offeredCourierId: 'rider-free',
        offeredRiderHasJob: false,
        stuck: true,
        detailCode: 'STUCK_OFFER',
      })
      expect('sortAt' in stuckRow!).toBe(false)

      // Offer to rider holding a job exposes offeredRiderHasJob: true and stuck: false.
      expect(busyOfferRow).toMatchObject({
        kind: 'OFFER_UNANSWERED',
        deliveryId: 'del-offer-busy',
        courierId: null,
        offeredCourierId: 'rider-busy',
        offeredRiderHasJob: true,
        stuck: false,
      })
      expect('sortAt' in busyOfferRow!).toBe(false)

      // WAITING_FOR_RIDER row exposes null offer fields and stuck: false.
      expect(waitingRow).toMatchObject({
        kind: 'WAITING_FOR_RIDER',
        deliveryId: 'del-waiting',
        offeredCourierId: null,
        offeredRiderHasJob: null,
        stuck: false,
      })
      expect('sortAt' in waitingRow!).toBe(false)
    })
  })
})

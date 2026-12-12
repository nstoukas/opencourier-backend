import { RequestMethod } from '@nestjs/common'
import { METHOD_METADATA, MODULE_METADATA, PATH_METADATA } from '@nestjs/common/constants'
import {
  EnumCourierCompensationReason,
  EnumDeliveryEventType,
  EnumDeliveryStatus,
  EnumUserRole,
} from '@prisma/types'
import { COURIER_API_V1_PREFIX } from 'src/constants'
import { ROLES_KEY } from 'src/decorators/roles.decorator'
import { CourierEntity } from 'src/domains/courier/entities/courier.entity'
import { CourierCompensationRepository } from 'src/persistence/repositories/courier-compensation.repository'
import { DeliveryEventRepository } from 'src/persistence/repositories/delivery-event.repository'
import { DeliveryRepository } from 'src/persistence/repositories/delivery.repository'
import { DeliveryEventService } from 'src/services/delivery-event/delivery-event.service'
import { PrismaService } from 'src/services/prisma/prisma.service'
import { DELIVERY_PICKED_UP_STATUSES } from 'src/shared-types'
import { CancelledJobsCourierRestApiController } from './cancelled-jobs.courier.rest-api.controller'
import { CancelledJobsCourierService } from './cancelled-jobs.courier.service'
import { DeliveryCourierRestApiController } from './delivery.courier.rest-api.controller'
import { DeliveryCourierRestApiModule } from './delivery.courier.rest-api.module'
import { TakenAwayJobCourierDto } from './dtos/taken-away-job.courier.dto'

// Spec 0070 (AC-1, AC-2, AC-4, AC-5, AC-6, AC-7): service, DTO allow list, and courier GET taken-away route.
describe('Taken-away jobs courier service, DTO and route (Spec 0070)', () => {
  const riderA = 'courier-rider-a'
  const riderB = 'courier-rider-b'
  const fixedNow = new Date('2026-12-12T12:00:00.000Z')
  const expectedSince = new Date(fixedNow.getTime() - 24 * 60 * 60 * 1000)

  // Allow list of the exact 9 fields permitted on TakenAwayJobCourierDto (Spec 0070 AC-4, Value 5).
  const ALLOWED_DTO_KEYS = [
    'currencyCode',
    'deliveryId',
    'id',
    'kind',
    'orderReference',
    'payAmount',
    'pickedUp',
    'restaurantName',
    'takenAt',
  ]

  let service: CancelledJobsCourierService
  let mockDeliveryRepository: jest.Mocked<DeliveryRepository>
  let mockDeliveryEventService: jest.Mocked<DeliveryEventService>
  let mockDeliveryEventRepository: jest.Mocked<DeliveryEventRepository>
  let mockCourierCompensationRepository: jest.Mocked<CourierCompensationRepository>

  const makeAct = (overrides: Partial<any> = {}) => ({
    id: 'evt-act-1',
    type: EnumDeliveryEventType.REASSIGNED,
    occurredAt: new Date('2026-12-12T11:15:00.000Z'),
    oldStatus: EnumDeliveryStatus.ACCEPTED,
    messageParams: { awardId: 'comp-award-1' },
    deliveryId: 'del-100',
    delivery: {
      orderReference: 'ORD-100',
      pickupBusinessName: 'Taverna Volos',
      pickupName: 'Taverna Volos Pickup',
      currencyCode: 'EUR',
    },
    ...overrides,
  })

  beforeEach(() => {
    mockDeliveryRepository = {
      findById: jest.fn(),
      findCancelledJobsForCourier: jest.fn(),
      updateIfMatches: jest.fn(),
    } as unknown as jest.Mocked<DeliveryRepository>

    mockDeliveryEventService = {
      recordCancellationEvent: jest.fn(),
      settleReturnTrip: jest.fn(),
    } as unknown as jest.Mocked<DeliveryEventService>

    mockDeliveryEventRepository = {
      findTakenAwayFromCourier: jest.fn().mockResolvedValue([]),
    } as unknown as jest.Mocked<DeliveryEventRepository>

    mockCourierCompensationRepository = {
      findTakenAwayPayouts: jest.fn().mockResolvedValue([]),
    } as unknown as jest.Mocked<CourierCompensationRepository>

    service = new CancelledJobsCourierService(
      mockDeliveryRepository,
      mockDeliveryEventService,
      mockDeliveryEventRepository,
      mockCourierCompensationRepository
    )
  })

  describe('CancelledJobsCourierService.getMyTakenAwayJobs', () => {
    test('queries the last 24 hours from now and maps Reassign and Dispatch Stop entries with their payouts (AC-1, AC-2, AC-6)', async () => {
      const reassignAct = makeAct({
        id: 'evt-reassign-1',
        type: EnumDeliveryEventType.REASSIGNED,
        occurredAt: new Date('2026-12-12T11:30:00.000Z'),
        oldStatus: EnumDeliveryStatus.PICKED_UP,
        messageParams: { awardId: 'comp-reassign-1' },
        deliveryId: 'del-1',
        delivery: {
          orderReference: 'ORD-1',
          pickupBusinessName: 'Meze House',
          pickupName: 'Meze Pickup',
          currencyCode: 'EUR',
        },
      })
      const stopAct = makeAct({
        id: 'evt-stop-1',
        type: EnumDeliveryEventType.RETURNED_TO_WAITING,
        occurredAt: new Date('2026-12-12T10:00:00.000Z'),
        oldStatus: EnumDeliveryStatus.ACCEPTED,
        messageParams: { reason: 'HEAT' },
        deliveryId: 'del-2',
        delivery: {
          orderReference: null,
          pickupBusinessName: null,
          pickupName: 'Corner Souvlaki',
          currencyCode: 'EUR',
        },
      })

      mockDeliveryEventRepository.findTakenAwayFromCourier.mockResolvedValueOnce([reassignAct, stopAct])
      mockCourierCompensationRepository.findTakenAwayPayouts.mockResolvedValueOnce([
        { id: 'comp-reassign-1', amount: 450, stopReturnOf: null },
        { id: 'comp-stop-1', amount: 300, stopReturnOf: 'evt-stop-1' },
      ])

      const result = await service.getMyTakenAwayJobs(riderA, fixedNow)

      // Exact 24-hour window passed to the repository.
      expect(mockDeliveryEventRepository.findTakenAwayFromCourier).toHaveBeenCalledWith(riderA, expectedSince)
      expect(mockCourierCompensationRepository.findTakenAwayPayouts).toHaveBeenCalledWith(
        riderA,
        ['comp-reassign-1'],
        ['evt-stop-1']
      )

      expect(result).toHaveLength(2)
      expect(result[0]).toBeInstanceOf(TakenAwayJobCourierDto)
      expect(result[0]).toEqual(
        new TakenAwayJobCourierDto({
          id: 'evt-reassign-1',
          deliveryId: 'del-1',
          orderReference: 'ORD-1',
          restaurantName: 'Meze House',
          kind: 'REASSIGNED',
          takenAt: reassignAct.occurredAt,
          pickedUp: true,
          payAmount: 450,
          currencyCode: 'EUR',
        })
      )
      expect(result[1]).toEqual(
        new TakenAwayJobCourierDto({
          id: 'evt-stop-1',
          deliveryId: 'del-2',
          orderReference: null,
          restaurantName: 'Corner Souvlaki',
          kind: 'DISPATCH_STOP',
          takenAt: stopAct.occurredAt,
          pickedUp: false,
          payAmount: 300,
          currencyCode: 'EUR',
        })
      )
    })

    test('looks up each Reassign payout strictly by messageParams.awardId, never by deliveryId (AC-2, AC-5)', async () => {
      // Same delivery reassigned from rider A twice with two distinct award rows, plus a third entry on that
      // same delivery whose awardId is missing from payouts (must be null, not another award on the same delivery).
      const secondReassign = makeAct({
        id: 'evt-reassign-2',
        deliveryId: 'del-same',
        occurredAt: new Date('2026-12-12T11:40:00.000Z'),
        messageParams: { awardId: 'comp-award-2' },
      })
      const firstReassign = makeAct({
        id: 'evt-reassign-1',
        deliveryId: 'del-same',
        occurredAt: new Date('2026-12-12T11:10:00.000Z'),
        messageParams: { awardId: 'comp-award-1' },
      })
      const unmatchedReassign = makeAct({
        id: 'evt-reassign-unmatched',
        deliveryId: 'del-same',
        occurredAt: new Date('2026-12-12T10:50:00.000Z'),
        messageParams: { awardId: 'comp-award-missing' },
      })

      mockDeliveryEventRepository.findTakenAwayFromCourier.mockResolvedValueOnce([
        secondReassign,
        firstReassign,
        unmatchedReassign,
      ])
      // Deliberately put comp-award-1 first and include deliveryId on the mock rows so any buggy lookup
      // by deliveryId would return 200 for all three entries instead of matching each entry's awardId.
      mockCourierCompensationRepository.findTakenAwayPayouts.mockResolvedValueOnce([
        { id: 'comp-award-1', amount: 200, stopReturnOf: null, deliveryId: 'del-same' } as any,
        { id: 'comp-award-2', amount: 550, stopReturnOf: null, deliveryId: 'del-same' } as any,
      ])

      const result = await service.getMyTakenAwayJobs(riderA, fixedNow)

      expect(mockCourierCompensationRepository.findTakenAwayPayouts).toHaveBeenCalledWith(
        riderA,
        ['comp-award-2', 'comp-award-1', 'comp-award-missing'],
        []
      )
      expect(result.map((r) => ({ id: r.id, payAmount: r.payAmount }))).toEqual([
        { id: 'evt-reassign-2', payAmount: 550 },
        { id: 'evt-reassign-1', payAmount: 200 },
        { id: 'evt-reassign-unmatched', payAmount: null },
      ])
    })

    test('returns payAmount = null and ignores non-string or missing awardId on REASSIGNED rows (AC-2)', async () => {
      const acts = [
        makeAct({ id: 'evt-null-params', messageParams: null }),
        makeAct({ id: 'evt-missing-award', messageParams: {} }),
        makeAct({ id: 'evt-number-award', messageParams: { awardId: 12345 } }),
        makeAct({ id: 'evt-object-award', messageParams: { awardId: { id: 'comp-1' } } }),
      ]
      mockDeliveryEventRepository.findTakenAwayFromCourier.mockResolvedValueOnce(acts)
      mockCourierCompensationRepository.findTakenAwayPayouts.mockResolvedValueOnce([])

      const result = await service.getMyTakenAwayJobs(riderA, fixedNow)

      // None of the invalid awardIds may be forwarded to the repository query.
      expect(mockCourierCompensationRepository.findTakenAwayPayouts).toHaveBeenCalledWith(riderA, [], [])
      expect(result.every((item) => item.payAmount === null)).toBe(true)
    })

    test('returns payAmount = 0 (not null) for a 0% policy payout, and null when no stop payout row exists (AC-2)', async () => {
      const zeroPaidStop = makeAct({
        id: 'evt-stop-zero',
        type: EnumDeliveryEventType.RETURNED_TO_WAITING,
        messageParams: null,
        deliveryId: 'del-zero',
      })
      const unpaidStop = makeAct({
        id: 'evt-stop-failed-payout',
        type: EnumDeliveryEventType.RETURNED_TO_WAITING,
        messageParams: null,
        deliveryId: 'del-unpaid',
      })

      mockDeliveryEventRepository.findTakenAwayFromCourier.mockResolvedValueOnce([zeroPaidStop, unpaidStop])
      mockCourierCompensationRepository.findTakenAwayPayouts.mockResolvedValueOnce([
        { id: 'comp-zero', amount: 0, stopReturnOf: 'evt-stop-zero' },
      ])

      const result = await service.getMyTakenAwayJobs(riderA, fixedNow)

      expect(result[0]!.payAmount).toBe(0)
      expect(result[1]!.payAmount).toBeNull()
    })

    test('sets pickedUp = true only for DELIVERY_PICKED_UP_STATUSES and false for every other status or null (AC-3)', async () => {
      const pickedUpStatuses: EnumDeliveryStatus[] = [
        EnumDeliveryStatus.PICKED_UP,
        EnumDeliveryStatus.ON_THE_WAY,
        EnumDeliveryStatus.COURIER_ARRIVED_AT_DROPOFF_LOCATION,
      ]
      const notPickedUpStatuses: Array<EnumDeliveryStatus | null> = [
        EnumDeliveryStatus.CREATED,
        EnumDeliveryStatus.ASSIGNING_COURIER,
        EnumDeliveryStatus.ACCEPTED,
        EnumDeliveryStatus.DISPATCHED,
        EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION,
        null,
      ]

      // Confirm test list stays aligned with the shared constant.
      expect([...DELIVERY_PICKED_UP_STATUSES].sort()).toEqual([...pickedUpStatuses].sort())

      for (const status of pickedUpStatuses) {
        mockDeliveryEventRepository.findTakenAwayFromCourier.mockResolvedValueOnce([
          makeAct({ id: `evt-${status}`, oldStatus: status }),
        ])
        mockCourierCompensationRepository.findTakenAwayPayouts.mockResolvedValueOnce([])
        const res = await service.getMyTakenAwayJobs(riderA, fixedNow)
        expect(res[0]!.pickedUp).toBe(true)
      }

      for (const status of notPickedUpStatuses) {
        mockDeliveryEventRepository.findTakenAwayFromCourier.mockResolvedValueOnce([
          makeAct({ id: `evt-${String(status)}`, oldStatus: status }),
        ])
        mockCourierCompensationRepository.findTakenAwayPayouts.mockResolvedValueOnce([])
        const res = await service.getMyTakenAwayJobs(riderA, fixedNow)
        expect(res[0]!.pickedUp).toBe(false)
      }
    })

    test('falls back to pickupName when pickupBusinessName is empty or null (AC-1)', async () => {
      mockDeliveryEventRepository.findTakenAwayFromCourier.mockResolvedValueOnce([
        makeAct({
          id: 'evt-empty-biz',
          delivery: { orderReference: null, pickupBusinessName: '', pickupName: 'Fallback Grill', currencyCode: 'EUR' },
        }),
        makeAct({
          id: 'evt-null-biz',
          delivery: { orderReference: null, pickupBusinessName: null, pickupName: 'Null Biz Cafe', currencyCode: 'EUR' },
        }),
      ])
      mockCourierCompensationRepository.findTakenAwayPayouts.mockResolvedValueOnce([])

      const res = await service.getMyTakenAwayJobs(riderA, fixedNow)

      expect(res[0]!.restaurantName).toBe('Fallback Grill')
      expect(res[1]!.restaurantName).toBe('Null Biz Cafe')
    })

    test('wired with real repositories: another rider awardId yields null, settled payout still shows raw amount, and a job given back still lists (AC-2, AC-7)', async () => {
      // Stateful fake Prisma holding acts and payouts, including a job currently held by riderA again (AC-7),
      // a settled payout (spec 0068), and an awardId belonging to riderB.
      const eventsTable = [
        {
          id: 'evt-given-back',
          courierId: riderA,
          transitionSuccessful: true,
          type: EnumDeliveryEventType.RETURNED_TO_WAITING,
          occurredAt: new Date('2026-12-12T11:50:00.000Z'),
          oldStatus: EnumDeliveryStatus.ACCEPTED,
          messageParams: { reason: 'HEAT' },
          deliveryId: 'del-given-back',
          // Delivery is back with riderA (even already DROPPED_OFF); the act event still lists (AC-7).
          delivery: {
            courierId: riderA,
            status: EnumDeliveryStatus.DROPPED_OFF,
            orderReference: 'ORD-BACK',
            pickupBusinessName: 'Ouzeri Volos',
            pickupName: 'Ouzeri',
            currencyCode: 'EUR',
          },
        },
        {
          id: 'evt-foreign-award',
          courierId: riderA,
          transitionSuccessful: true,
          type: EnumDeliveryEventType.REASSIGNED,
          occurredAt: new Date('2026-12-12T11:20:00.000Z'),
          oldStatus: EnumDeliveryStatus.ACCEPTED,
          messageParams: { awardId: 'comp-belongs-to-rider-b' },
          deliveryId: 'del-foreign',
          delivery: {
            courierId: riderB,
            status: EnumDeliveryStatus.ACCEPTED,
            orderReference: null,
            pickupBusinessName: 'Bistro',
            pickupName: 'Bistro',
            currencyCode: 'EUR',
          },
        },
      ]

      const compTable = [
        {
          id: 'comp-stop-settled',
          courierId: riderA,
          reason: EnumCourierCompensationReason.DISPATCH_STOP,
          stopReturnOf: 'evt-given-back',
          amount: 400,
          settledAt: new Date('2026-12-12T11:55:00.000Z'),
        },
        {
          id: 'comp-belongs-to-rider-b',
          courierId: riderB,
          reason: EnumCourierCompensationReason.REASSIGNMENT,
          stopReturnOf: null,
          amount: 999,
          settledAt: null,
        },
      ]

      const fakePrisma = {
        deliveryEvent: {
          findMany: jest.fn(async ({ where }: any) =>
            eventsTable.filter(
              (e) =>
                e.courierId === where.courierId &&
                e.transitionSuccessful === where.transitionSuccessful &&
                where.type.in.includes(e.type) &&
                e.occurredAt.getTime() >= where.occurredAt.gte.getTime()
            )
          ),
        },
        courierCompensation: {
          findMany: jest.fn(async ({ where }: any) =>
            compTable.filter((c) => {
              if (where.courierId !== undefined && c.courierId !== where.courierId) return false
              return where.OR.some((branch: any) => {
                if (branch.id?.in && branch.reason) {
                  return branch.id.in.includes(c.id) && c.reason === branch.reason
                }
                if (branch.stopReturnOf?.in && branch.reason) {
                  return c.stopReturnOf !== null && branch.stopReturnOf.in.includes(c.stopReturnOf) && c.reason === branch.reason
                }
                return false
              })
            })
          ),
        },
      } as unknown as PrismaService

      const wiredService = new CancelledJobsCourierService(
        mockDeliveryRepository,
        mockDeliveryEventService,
        new DeliveryEventRepository(fakePrisma),
        new CourierCompensationRepository(fakePrisma)
      )

      const res = await wiredService.getMyTakenAwayJobs(riderA, fixedNow)

      expect(res).toHaveLength(2)
      // AC-7 & AC-2: job given back and settled still lists with the raw amount paid (400).
      expect(res[0]!.id).toBe('evt-given-back')
      expect(res[0]!.payAmount).toBe(400)
      // AC-2 security: riderB's award row is never leaked; degrades to null ("ask dispatch").
      expect(res[1]!.id).toBe('evt-foreign-award')
      expect(res[1]!.payAmount).toBeNull()
    })
  })

  describe('TakenAwayJobCourierDto allow list guard (AC-4, Value 5)', () => {
    test('DTO exposes EXACTLY the 9 allow-listed keys and never leaks admin note, new rider, or customer data', async () => {
      const dirtyAct = makeAct({
        id: 'evt-privacy-1',
        message: 'Admin private note: rider was late',
        note: 'Internal note',
        newCourierId: riderB,
        newCourierName: 'Nikos NewRider',
        delivery: {
          orderReference: 'ORD-PRIV',
          pickupBusinessName: 'Volos Bakery',
          pickupName: 'Volos Bakery',
          currencyCode: 'EUR',
          dropoffName: 'Maria SecretCustomer',
          dropoffPhoneNumber: '+306912345678',
          dropoffAddress: 'Iasonos 99, Volos',
          dropoffFloor: '3rd',
          dropoffDoorbell: 'Papadopoulou',
        },
      })
      mockDeliveryEventRepository.findTakenAwayFromCourier.mockResolvedValueOnce([dirtyAct])
      mockCourierCompensationRepository.findTakenAwayPayouts.mockResolvedValueOnce([
        { id: 'comp-award-1', amount: 350, stopReturnOf: null },
      ])

      const [dto] = await service.getMyTakenAwayJobs(riderA, fixedNow)

      expect(dto).toBeInstanceOf(TakenAwayJobCourierDto)
      expect(Object.keys(dto!).sort()).toEqual(ALLOWED_DTO_KEYS)

      const serialized = JSON.stringify(dto)
      expect(serialized).not.toContain('Admin private note')
      expect(serialized).not.toContain('Internal note')
      expect(serialized).not.toContain('Nikos NewRider')
      expect(serialized).not.toContain('Maria SecretCustomer')
      expect(serialized).not.toContain('+306912345678')
      expect(serialized).not.toContain('Iasonos 99')
      expect(serialized).not.toContain('Papadopoulou')
    })

    test('constructing TakenAwayJobCourierDto directly drops any extra fields outside the 9-key allow list', () => {
      const dto = new TakenAwayJobCourierDto({
        id: 'evt-1',
        deliveryId: 'del-1',
        orderReference: 'ORD-1',
        restaurantName: 'Bakery',
        kind: 'REASSIGNED',
        takenAt: fixedNow,
        pickedUp: false,
        payAmount: 450,
        currencyCode: 'EUR',
        // Simulate an accidental extra field passed at runtime.
        adminNote: 'Should not survive',
        customerName: 'Secret',
        newCourierName: 'Other Rider',
      } as any)

      expect(Object.keys(dto).sort()).toEqual(ALLOWED_DTO_KEYS)
      expect(dto).not.toHaveProperty('adminNote')
      expect(dto).not.toHaveProperty('customerName')
      expect(dto).not.toHaveProperty('newCourierName')
    })
  })

  describe('CancelledJobsCourierRestApiController GET taken-away route (AC-1, AC-4)', () => {
    test('delegates with signed-in courier.id and wraps result in { data }', async () => {
      const sampleDto = new TakenAwayJobCourierDto({
        id: 'evt-1',
        deliveryId: 'del-1',
        orderReference: null,
        restaurantName: 'Volos Grill',
        kind: 'DISPATCH_STOP',
        takenAt: fixedNow,
        pickedUp: false,
        payAmount: 300,
        currencyCode: 'EUR',
      })
      const mockService = {
        getMyTakenAwayJobs: jest.fn().mockResolvedValue([sampleDto]),
      } as unknown as CancelledJobsCourierService
      const controller = new CancelledJobsCourierRestApiController(mockService)

      const response = await controller.getMyTakenAwayJobs({ id: riderA } as CourierEntity)

      expect(mockService.getMyTakenAwayJobs).toHaveBeenCalledWith(riderA)
      expect(response).toEqual({ data: [sampleDto] })
    })

    test('carries @Controller("api/courier/v1/deliveries"), @Get("taken-away"), @Roles(COURIER), and is registered before :deliveryId', () => {
      const controllerPath = Reflect.getMetadata(PATH_METADATA, CancelledJobsCourierRestApiController)
      const handler = CancelledJobsCourierRestApiController.prototype.getMyTakenAwayJobs
      const routePath = Reflect.getMetadata(PATH_METADATA, handler)
      const method = Reflect.getMetadata(METHOD_METADATA, handler)
      const roles = Reflect.getMetadata(ROLES_KEY, handler)

      expect(controllerPath).toBe(`${COURIER_API_V1_PREFIX}/deliveries`)
      expect(routePath).toBe('taken-away')
      expect(method).toBe(RequestMethod.GET)
      expect(roles).toEqual([EnumUserRole.COURIER])

      // Route shadowing guard: CancelledJobsCourierRestApiController must come before DeliveryCourierRestApiController.
      const controllers: unknown[] = Reflect.getMetadata(MODULE_METADATA.CONTROLLERS, DeliveryCourierRestApiModule)
      const takenAwayIndex = controllers.indexOf(CancelledJobsCourierRestApiController)
      const deliveryIndex = controllers.indexOf(DeliveryCourierRestApiController)
      expect(takenAwayIndex).toBeGreaterThanOrEqual(0)
      expect(deliveryIndex).toBeGreaterThan(takenAwayIndex)
    })
  })
})

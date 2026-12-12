import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants'
import { Logger, RequestMethod } from '@nestjs/common'
import { PrismaClientKnownRequestError } from '@prisma/client/runtime/library'
import { EnumDeliveryIssueReason, EnumDeliveryStatus, EnumUserRole } from '@prisma/types'
import { DeliveryCourierRestApiController } from './delivery.courier.rest-api.controller'
import { DeliveryRestApiCourierService } from './delivery.courier.rest-api.service'
import { DeliveryDomainService } from 'src/domains/delivery/delivery.domain.service'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { OsrmRoutingService } from 'src/services/osrm/osrm-routing.service'
import { CourierEntity } from 'src/domains/courier/entities/courier.entity'
import { UserEntity } from 'src/domains/user/entities/user.entity'
import { DeliveryNotFoundException } from 'src/errors'
import { ROLES_KEY } from 'src/decorators/roles.decorator'
import { DeliveryIssueWithCourier } from 'src/persistence/repositories/delivery-issue.repository'
import { DeliveryIssueCourierDto } from './dtos/delivery-issue.courier.dto'
import { DeliveryCourierDto } from './dtos/delivery.courier.dto'
import { NewDeliveriesCourierPaginatedDto } from './dtos/new-deliveries.courier.paginated.dto'
import { NewDeliveryCourier } from './types/new-delivery.courier.type'
import { ArrivedCourierInput } from './queries/arrived.courier.input'

describe('DeliveryCourierRestApiController.reportIssue (clause 1)', () => {
  let controller: DeliveryCourierRestApiController
  let mockDeliveryRestApiCourierService: jest.Mocked<DeliveryRestApiCourierService>
  let mockDeliveryDomainService: jest.Mocked<DeliveryDomainService>

  const mockCourier = {
    id: 'courier-42',
    firstName: 'Alexandros',
    lastName: 'Iordanidis',
  } as CourierEntity

  const deliveryId = 'del-xyz-789'

  const mockStoredIssue: DeliveryIssueWithCourier = {
    id: 'issue-42',
    deliveryId,
    courierId: 'courier-42',
    reason: EnumDeliveryIssueReason.ORDER_HANDED,
    note: 'Handed to recipient in lobby',
    createdAt: new Date('2026-10-27T08:20:00.000Z'),
    courier: {
      firstName: 'Alexandros',
      lastName: 'Iordanidis',
    },
  }

  beforeEach(() => {
    mockDeliveryRestApiCourierService = {
      reportIssue: jest.fn(),
      markAsDispatched: jest.fn().mockResolvedValue({ id: deliveryId, status: 'DISPATCHED' } as any),
      courierArrivedAtPickup: jest
        .fn()
        .mockResolvedValue({ id: deliveryId, status: 'COURIER_ARRIVED_AT_PICKUP_LOCATION' } as any),
      courierArrivedAtDropOff: jest
        .fn()
        .mockResolvedValue({ id: deliveryId, status: 'COURIER_ARRIVED_AT_DROPOFF_LOCATION' } as any),
      markAsPickedUp: jest.fn().mockResolvedValue({ id: deliveryId, status: 'PICKED_UP' } as any),
      markAsDelivered: jest.fn().mockResolvedValue({ id: deliveryId, status: 'DROPPED_OFF' } as any),
    } as unknown as jest.Mocked<DeliveryRestApiCourierService>

    mockDeliveryDomainService = {} as jest.Mocked<DeliveryDomainService>

    controller = new DeliveryCourierRestApiController(
      mockDeliveryRestApiCourierService,
      mockDeliveryDomainService,
      // Spec 0019: OSRM for the offer trip figures (mechanical fixture for the new argument).
      { getRoute: jest.fn().mockRejectedValue(new Error('no OSRM in this test')) } as never,
      { instanceConfig: { getTownName: jest.fn().mockResolvedValue('Βόλος') } } as unknown as ConfigDomainService
    )
  })

  test('answers the stored report as DeliveryIssueCourierDto (id, reason, note, createdAt)', async () => {
    mockDeliveryRestApiCourierService.reportIssue.mockResolvedValue(mockStoredIssue)

    const input = {
      reason: EnumDeliveryIssueReason.ORDER_HANDED,
      note: 'Handed to recipient in lobby',
    }

    const result = await controller.reportIssue(deliveryId, input, mockCourier)

    expect(mockDeliveryRestApiCourierService.reportIssue).toHaveBeenCalledWith(deliveryId, mockCourier.id, input)
    expect(result).toBeInstanceOf(DeliveryIssueCourierDto)
    expect(result.id).toBe('issue-42')
    expect(result.reason).toBe(EnumDeliveryIssueReason.ORDER_HANDED)
    expect(result.note).toBe('Handed to recipient in lobby')
    expect(result.createdAt).toEqual(new Date('2026-10-27T08:20:00.000Z'))
    // Courier DTO does not expose courier name / courier id back to caller
    expect((result as any).courierId).toBeUndefined()
    expect((result as any).courierName).toBeUndefined()
  })

  test('reportIssue handler carries @Roles(COURIER) decorator metadata', () => {
    const roles = Reflect.getMetadata(ROLES_KEY, controller.reportIssue)
    expect(roles).toEqual([EnumUserRole.COURIER])
  })

  test('reportIssue is routed at PATH :deliveryId/issues with METHOD POST', () => {
    const path = Reflect.getMetadata(PATH_METADATA, controller.reportIssue)
    const method = Reflect.getMetadata(METHOD_METADATA, controller.reportIssue)
    expect(path).toBe(':deliveryId/issues')
    expect(method).toBe(RequestMethod.POST)
  })

  test('propagates DeliveryNotFoundException when delivery does not belong to courier or does not exist', async () => {
    mockDeliveryRestApiCourierService.reportIssue.mockRejectedValue(new DeliveryNotFoundException('Delivery not found'))

    const input = {
      reason: EnumDeliveryIssueReason.OTHER,
      note: 'Issue note',
    }

    await expect(controller.reportIssue(deliveryId, input, mockCourier)).rejects.toThrow(DeliveryNotFoundException)
  })

  describe('Five courier step endpoints forward body with tapAgeMs (Spec 0009, AC-4, AC-9)', () => {
    test('markAsDispatched forwards input to service', async () => {
      const input = { tapAgeMs: 5000 }
      await controller.markAsDispatched(deliveryId, input, mockCourier)

      expect(mockDeliveryRestApiCourierService.markAsDispatched).toHaveBeenCalledWith(deliveryId, mockCourier.id, input)
    })

    test('courierArrivedAtPickup forwards input (including detected boolean) to service', async () => {
      const input = { tapAgeMs: 3000, detected: true }
      await controller.courierArrivedAtPickup(deliveryId, input, mockCourier)

      expect(mockDeliveryRestApiCourierService.courierArrivedAtPickup).toHaveBeenCalledWith(
        deliveryId,
        mockCourier.id,
        input
      )
    })

    test('courierArrivedAtDropoff forwards input (including detected boolean) to service', async () => {
      const input = { tapAgeMs: 2500, detected: false }
      await controller.courierArrivedAtDropoff(deliveryId, input, mockCourier)

      expect(mockDeliveryRestApiCourierService.courierArrivedAtDropOff).toHaveBeenCalledWith(
        deliveryId,
        mockCourier.id,
        input
      )
    })

    // NestJS uses TypeScript's design:paramtypes metadata to bind and validate request bodies with ValidationPipe
    test('courierArrivedAtPickup and courierArrivedAtDropoff bind ArrivedCourierInput as their body type (Spec 0021 AC-4)', () => {
      const pickupParamTypes = Reflect.getMetadata(
        'design:paramtypes',
        DeliveryCourierRestApiController.prototype,
        'courierArrivedAtPickup'
      )
      expect(pickupParamTypes[1]).toBe(ArrivedCourierInput)

      const dropoffParamTypes = Reflect.getMetadata(
        'design:paramtypes',
        DeliveryCourierRestApiController.prototype,
        'courierArrivedAtDropoff'
      )
      expect(dropoffParamTypes[1]).toBe(ArrivedCourierInput)
    })

    test('markAsPickedUp forwards note and tapAgeMs to service', async () => {
      const input = { note: 'Picked up from chef', tapAgeMs: 6000 }
      await controller.markAsPickedUp(deliveryId, input, mockCourier)

      expect(mockDeliveryRestApiCourierService.markAsPickedUp).toHaveBeenCalledWith(deliveryId, mockCourier.id, {
        note: 'Picked up from chef',
        tapAgeMs: 6000,
      })
    })

    test('markAsDelivered forwards input to service', async () => {
      const input = { note: 'Left at door', tapAgeMs: 4000 }
      await controller.markAsDelivered(deliveryId, input, mockCourier)

      expect(mockDeliveryRestApiCourierService.markAsDelivered).toHaveBeenCalledWith(deliveryId, mockCourier.id, input)
    })
  })
})

describe('DeliveryCourierRestApiController.getMyNewDeliveries (Spec 0019 AC-1, Row 70)', () => {
  let controller: DeliveryCourierRestApiController
  let mockDeliveryRestApiCourierService: jest.Mocked<DeliveryRestApiCourierService>
  let mockDeliveryDomainService: jest.Mocked<DeliveryDomainService>
  let mockOsrmRoutingService: jest.Mocked<OsrmRoutingService>

  const courierWithLocation: CourierEntity = {
    id: 'courier-loc-1',
    firstName: 'Alexandros',
    lastName: 'Iordanidis',
    currentLocation: { latitude: 39.36, longitude: 22.94 },
  } as CourierEntity

  const createMockOffer = (id: string, pLat: number, pLon: number, dLat: number, dLon: number): NewDeliveryCourier =>
    ({
      id,
      status: EnumDeliveryStatus.ASSIGNING_COURIER,
      createdAt: new Date('2026-11-02T10:00:00.000Z'),
      totalCompensation: 500,
      currencyCode: 'EUR',
      pickupBusinessName: `Business ${id}`,
      pickupLocation: {
        id: `loc-p-${id}`,
        latitude: pLat,
        longitude: pLon,
        street: 'Iasonos',
        houseNumber: '10',
        city: 'Volos',
        state: 'Magnesia',
      },
      dropoffLocation: {
        id: `loc-d-${id}`,
        latitude: dLat,
        longitude: dLon,
        street: 'Dimitriadis',
        houseNumber: '20',
        city: 'Volos',
        state: 'Magnesia',
      },
    } as unknown as NewDeliveryCourier)

  beforeEach(() => {
    mockDeliveryRestApiCourierService = {
      getMyNewDeliveries: jest.fn(),
    } as unknown as jest.Mocked<DeliveryRestApiCourierService>

    mockDeliveryDomainService = {} as jest.Mocked<DeliveryDomainService>

    mockOsrmRoutingService = {
      getRoute: jest.fn(),
    } as unknown as jest.Mocked<OsrmRoutingService>

    controller = new DeliveryCourierRestApiController(
      mockDeliveryRestApiCourierService,
      mockDeliveryDomainService,
      mockOsrmRoutingService,
      { instanceConfig: { getTownName: jest.fn().mockResolvedValue('Βόλος') } } as unknown as ConfigDomainService
    )
  })

  test('getMyNewDeliveries handler carries @Roles(COURIER) decorator metadata', () => {
    const roles = Reflect.getMetadata(ROLES_KEY, controller.getMyNewDeliveries)
    expect(roles).toEqual([EnumUserRole.COURIER])
  })

  test('getMyNewDeliveries is routed at PATH new with METHOD GET', () => {
    const path = Reflect.getMetadata(PATH_METADATA, controller.getMyNewDeliveries)
    const method = Reflect.getMetadata(METHOD_METADATA, controller.getMyNewDeliveries)
    expect(path).toBe('new')
    expect(method).toBe(RequestMethod.GET)
  })

  test('passes courier.currentLocation as rider and each offer pickup and dropoff, computes trips lined up by position', async () => {
    const offer1 = createMockOffer('del-1', 39.365, 22.945, 39.375, 22.955)
    const offer2 = createMockOffer('del-2', 39.368, 22.948, 39.378, 22.958)

    mockDeliveryRestApiCourierService.getMyNewDeliveries.mockResolvedValue({
      data: [offer1, offer2],
      pagination: {
        totalItems: 2,
        totalPages: 1,
        currentItems: 2,
        currentPage: 1,
        perPage: 10,
        prevPage: null,
        nextPage: null,
      },
    })

    // Offer 1: rider leg (600m, 70s), dropoff leg (1200m, 130s) -> total 200s -> 4 min
    // Offer 2: rider leg (800m, 90s), dropoff leg (1500m, 160s) -> total 250s -> 5 min
    mockOsrmRoutingService.getRoute
      .mockResolvedValueOnce({ distanceMetres: 600, durationSeconds: 70, points: [] })
      .mockResolvedValueOnce({ distanceMetres: 1200, durationSeconds: 130, points: [] })
      .mockResolvedValueOnce({ distanceMetres: 800, durationSeconds: 90, points: [] })
      .mockResolvedValueOnce({ distanceMetres: 1500, durationSeconds: 160, points: [] })

    const result = await controller.getMyNewDeliveries({ page: 1, perPage: 10 }, courierWithLocation, { language: 'el' } as never)

    expect(mockDeliveryRestApiCourierService.getMyNewDeliveries).toHaveBeenCalledWith(courierWithLocation.id, 1, 10)

    expect(mockOsrmRoutingService.getRoute).toHaveBeenCalledTimes(4)
    // Offer 1 rider leg: rider -> pickup
    expect(mockOsrmRoutingService.getRoute).toHaveBeenNthCalledWith(1, {
      fromLocation: courierWithLocation.currentLocation,
      toLocation: offer1.pickupLocation,
    })
    // Offer 1 dropoff leg: pickup -> dropoff
    expect(mockOsrmRoutingService.getRoute).toHaveBeenNthCalledWith(2, {
      fromLocation: offer1.pickupLocation,
      toLocation: offer1.dropoffLocation,
    })
    // Offer 2 rider leg: rider -> pickup
    expect(mockOsrmRoutingService.getRoute).toHaveBeenNthCalledWith(3, {
      fromLocation: courierWithLocation.currentLocation,
      toLocation: offer2.pickupLocation,
    })
    // Offer 2 dropoff leg: pickup -> dropoff
    expect(mockOsrmRoutingService.getRoute).toHaveBeenNthCalledWith(4, {
      fromLocation: offer2.pickupLocation,
      toLocation: offer2.dropoffLocation,
    })

    expect(result).toBeInstanceOf(NewDeliveriesCourierPaginatedDto)
    expect(result.data).toHaveLength(2)
    expect(result.data[0]?.offerTrip).toEqual({
      toPickupMetres: 600,
      toDropoffMetres: 1200,
      minutes: 4,
    })
    expect(result.data[1]?.offerTrip).toEqual({
      toPickupMetres: 800,
      toDropoffMetres: 1500,
      minutes: 5,
    })
  })

  test('an OSRM that always rejects still returns every offer with null figures', async () => {
    const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {})
    const offer1 = createMockOffer('del-err-1', 39.365, 22.945, 39.375, 22.955)
    const offer2 = createMockOffer('del-err-2', 39.368, 22.948, 39.378, 22.958)

    mockDeliveryRestApiCourierService.getMyNewDeliveries.mockResolvedValue({
      data: [offer1, offer2],
      pagination: {
        totalItems: 2,
        totalPages: 1,
        currentItems: 2,
        currentPage: 1,
        perPage: 10,
        prevPage: null,
        nextPage: null,
      },
    })

    mockOsrmRoutingService.getRoute.mockRejectedValue(new Error('OSRM network timeout'))

    const result = await controller.getMyNewDeliveries({ page: 1, perPage: 10 }, courierWithLocation, { language: 'el' } as never)

    expect(result).toBeInstanceOf(NewDeliveriesCourierPaginatedDto)
    expect(result.data).toHaveLength(2)
    expect(result.data[0]?.offerTrip).toEqual({
      toPickupMetres: null,
      toDropoffMetres: null,
      minutes: null,
    })
    expect(result.data[1]?.offerTrip).toEqual({
      toPickupMetres: null,
      toDropoffMetres: null,
      minutes: null,
    })

    warnSpy.mockRestore()
  })

  test('when courier has no currentLocation (null), rider leg is null and not requested', async () => {
    const courierWithoutLocation = {
      ...courierWithLocation,
      currentLocation: null,
    } as unknown as CourierEntity

    const offer = createMockOffer('del-no-loc', 39.365, 22.945, 39.375, 22.955)

    mockDeliveryRestApiCourierService.getMyNewDeliveries.mockResolvedValue({
      data: [offer],
      pagination: {
        totalItems: 1,
        totalPages: 1,
        currentItems: 1,
        currentPage: 1,
        perPage: 10,
        prevPage: null,
        nextPage: null,
      },
    })

    mockOsrmRoutingService.getRoute.mockResolvedValue({
      distanceMetres: 1350,
      durationSeconds: 150,
      points: [],
    })

    const result = await controller.getMyNewDeliveries({ page: 1, perPage: 10 }, courierWithoutLocation, { language: 'el' } as never)

    // Only 1 call for pickup -> dropoff (rider leg not called because rider location is null)
    expect(mockOsrmRoutingService.getRoute).toHaveBeenCalledTimes(1)
    expect(mockOsrmRoutingService.getRoute).toHaveBeenCalledWith({
      fromLocation: offer.pickupLocation,
      toLocation: offer.dropoffLocation,
    })
    expect(result.data[0]?.offerTrip).toEqual({
      toPickupMetres: null,
      toDropoffMetres: 1350,
      minutes: null,
    })
  })
})

// Row 101 (decision 101.1): the offers a rider fetches at GET deliveries/new carry no customer name,
// order items or notes; the same rider fetching the delivery once accepted (GET deliveries/:id) gets
// them all. The controller runs with the real DTOs; only the data sources are stubbed.
describe('DeliveryCourierRestApiController: customer details only once accepted (Row 101)', () => {
  const RIDER: CourierEntity = {
    id: 'courier-r101',
    currentLocation: { latitude: 39.36, longitude: 22.94 },
  } as CourierEntity

  const CUSTOMER_DETAILS = {
    dropoffName: 'Kalliopi Offeridou',
    orderItems: [{ name: 'Bougatsa Thessalonikis', quantity: 2, price: 450 }],
    customerNotes: ['Allergic to sesame, no tahini'],
    dropoffNotes: 'Floor: 4 · Doorbell: Offeridou-K',
    dropoffSellerNotes: 'Paid by card, give receipt to Kalliopi',
  }
  type CustomerField = keyof typeof CUSTOMER_DETAILS
  const FIELDS = Object.keys(CUSTOMER_DETAILS) as CustomerField[]
  const LEAK_TEXT = [
    'Kalliopi Offeridou',
    'Bougatsa Thessalonikis',
    'Allergic to sesame',
    'Offeridou-K',
    'give receipt to Kalliopi',
  ]

  function delivery(id: string, status: EnumDeliveryStatus, extra: Record<string, unknown> = {}) {
    return {
      id,
      status,
      createdAt: new Date('2026-11-03T10:00:00.000Z'),
      handBackUntil: null,
      totalCompensation: 500,
      currencyCode: 'EUR',
      pickupName: 'Volos Test Kitchen',
      pickupBusinessName: 'Volos Test Kitchen',
      ...CUSTOMER_DETAILS,
      pickupLocation: {
        id: `p-${id}`,
        latitude: 39.365,
        longitude: 22.945,
        street: 'Iasonos',
        city: 'Volos',
        state: 'Magnesia',
      },
      dropoffLocation: {
        id: `d-${id}`,
        latitude: 39.375,
        longitude: 22.955,
        area: 'Νεάπολη',
        street: 'Dimitriadis',
        city: 'Volos',
        state: 'Magnesia',
      },
      ...extra,
    }
  }

  let controller: DeliveryCourierRestApiController
  let getMyNewDeliveries: jest.Mock
  let getByIdOrThrowWithLocation: jest.Mock
  let getTownName: jest.Mock
  const RIDER_USER = { id: 'user-r101', language: 'el' } as unknown as UserEntity

  beforeEach(() => {
    getMyNewDeliveries = jest.fn()
    getByIdOrThrowWithLocation = jest.fn()
    getTownName = jest.fn().mockResolvedValue('Βόλος')
    controller = new DeliveryCourierRestApiController(
      { getMyNewDeliveries } as unknown as DeliveryRestApiCourierService,
      { getByIdOrThrowWithLocation } as unknown as DeliveryDomainService,
      {
        getRoute: jest.fn().mockResolvedValue({ distanceMetres: 1000, durationSeconds: 120, points: [] }),
      } as unknown as OsrmRoutingService,
      { instanceConfig: { getTownName } } as unknown as ConfigDomainService
    )
  })

  function expectNone(dto: object) {
    const json = JSON.stringify(dto)
    for (const field of FIELDS) {
      expect((dto as Record<string, unknown>)[field]).toBeUndefined()
      expect(json).not.toContain(`"${field}"`)
    }
    for (const text of LEAK_TEXT) expect(json).not.toContain(text)
  }

  function expectAll(dto: object) {
    const parsed = JSON.parse(JSON.stringify(dto))
    for (const field of FIELDS) {
      expect(field in parsed).toBe(true)
      expect(parsed[field]).toEqual(CUSTOMER_DETAILS[field])
    }
  }

  test('GET deliveries/new: no offer in the list carries the name, items or notes, in the DTO or its JSON', async () => {
    getMyNewDeliveries.mockResolvedValue({
      data: [
        delivery('del-r101-a', EnumDeliveryStatus.ASSIGNING_COURIER, { matchedCourierId: RIDER.id }),
        delivery('del-r101-b', EnumDeliveryStatus.ASSIGNING_COURIER, { matchedCourierId: RIDER.id }),
      ],
      pagination: {
        totalItems: 2,
        totalPages: 1,
        currentItems: 2,
        currentPage: 1,
        perPage: 10,
        prevPage: null,
        nextPage: null,
      },
    })

    const result = await controller.getMyNewDeliveries({ page: 1, perPage: 10 }, RIDER, RIDER_USER)

    expect(result.data).toHaveLength(2)
    for (const offer of result.data) expectNone(offer)
    expectNone(result)
    // The offer card still has what it shows: the restaurant, the stored neighbourhood (spec 0072), and the pay.
    expect(result.data[0]?.pickupBusinessName).toBe('Volos Test Kitchen')
    expect(result.data[0]?.dropoffArea).toBe('Νεάπολη')
    expect(result.data[0]?.totalCompensation).toBe(500)
  })

  test('GET deliveries/:id while the rider is only offered the delivery: none of them', async () => {
    getByIdOrThrowWithLocation.mockResolvedValue(
      delivery('del-r101-a', EnumDeliveryStatus.ASSIGNING_COURIER, { matchedCourierId: RIDER.id, courierId: null })
    )

    const dto = await controller.getMyDeliveryById('del-r101-a', RIDER, RIDER_USER)

    expectNone(dto)
  })

  test('the same rider: the offer carries none, the accepted delivery fetched by id carries them all', async () => {
    getMyNewDeliveries.mockResolvedValue({
      data: [delivery('del-r101-a', EnumDeliveryStatus.ASSIGNING_COURIER, { matchedCourierId: RIDER.id })],
    })
    const offers = await controller.getMyNewDeliveries({ page: 1, perPage: 10 }, RIDER, RIDER_USER)
    expectNone(offers.data[0]!)

    // The rider accepts (no free hand back configured, so handBackUntil is null).
    getByIdOrThrowWithLocation.mockResolvedValue(
      delivery('del-r101-a', EnumDeliveryStatus.ACCEPTED, { courierId: RIDER.id, matchedCourierId: null })
    )
    const accepted = await controller.getMyDeliveryById('del-r101-a', RIDER, RIDER_USER)

    expect(getByIdOrThrowWithLocation).toHaveBeenCalledWith('del-r101-a', {
      OR: [{ courierId: RIDER.id }, { matchedCourierId: RIDER.id }],
    })
    expectAll(accepted)
  })

  test("GET deliveries/:id during the accepted delivery's free hand back: name, items and both other notes, but no drop off notes, phone, floor or doorbell (decisions 101.2, 101.3)", async () => {
    getByIdOrThrowWithLocation.mockResolvedValue(
      delivery('del-r101-a', EnumDeliveryStatus.ACCEPTED, {
        courierId: RIDER.id,
        handBackUntil: new Date(Date.now() + 60_000),
        dropoffPhoneNumber: '+306977101101',
        dropoffFloor: '4',
        // The doorbell the composed dropoffNotes line names ("Floor: 4 · Doorbell: Offeridou-K").
        dropoffDoorbell: 'Offeridou-K',
      })
    )

    const dto = await controller.getMyDeliveryById('del-r101-a', RIDER, RIDER_USER)

    const json = JSON.stringify(dto)
    const parsed = JSON.parse(json)
    for (const field of ['dropoffName', 'orderItems', 'customerNotes', 'dropoffSellerNotes'] as CustomerField[]) {
      expect(field in parsed).toBe(true)
      expect(parsed[field]).toEqual(CUSTOMER_DETAILS[field])
    }
    for (const key of ['dropoffNotes', 'dropoffPhoneNumber', 'dropoffFloor', 'dropoffDoorbell']) {
      expect((dto as unknown as Record<string, unknown>)[key]).toBeUndefined()
      expect(json).not.toContain(`"${key}"`)
    }
    expect(json).not.toContain(CUSTOMER_DETAILS.dropoffNotes)
    expect(json).not.toContain('+306977101101')
    // The doorbell name reaches the JSON through no field at all.
    expect(json).not.toContain('Offeridou-K')
  })
})

describe('DeliveryCourierRestApiController.acceptDelivery (Spec 0020 AC-1)', () => {
  let controller: DeliveryCourierRestApiController
  let mockDeliveryRestApiCourierService: jest.Mocked<DeliveryRestApiCourierService>
  let mockDeliveryDomainService: jest.Mocked<DeliveryDomainService>

  const mockCourier = {
    id: 'courier-42',
    firstName: 'Alexandros',
    lastName: 'Iordanidis',
  } as CourierEntity

  const deliveryId = 'del-accept-123'
  const mockDeliveryResult = {
    id: deliveryId,
    status: EnumDeliveryStatus.ACCEPTED,
    courierId: 'courier-42',
  } as any

  beforeEach(() => {
    mockDeliveryRestApiCourierService = {
      acceptDelivery: jest.fn().mockResolvedValue(mockDeliveryResult),
    } as unknown as jest.Mocked<DeliveryRestApiCourierService>

    mockDeliveryDomainService = {} as jest.Mocked<DeliveryDomainService>

    controller = new DeliveryCourierRestApiController(
      mockDeliveryRestApiCourierService,
      mockDeliveryDomainService,
      { getRoute: jest.fn() } as never,
      { instanceConfig: { getTownName: jest.fn().mockResolvedValue('Βόλος') } } as unknown as ConfigDomainService
    )
  })

  test('calls service with automatic: true when input has automatic true', async () => {
    const result = await controller.acceptDelivery(deliveryId, mockCourier, { automatic: true })

    expect(mockDeliveryRestApiCourierService.acceptDelivery).toHaveBeenCalledWith(deliveryId, mockCourier.id, true)
    expect(result.id).toBe(deliveryId)
  })

  test('calls service with automatic: false when input has automatic false', async () => {
    await controller.acceptDelivery(deliveryId, mockCourier, { automatic: false })

    expect(mockDeliveryRestApiCourierService.acceptDelivery).toHaveBeenCalledWith(deliveryId, mockCourier.id, false)
  })

  test('calls service with automatic: false when body is default/empty', async () => {
    await controller.acceptDelivery(deliveryId, mockCourier, {})

    expect(mockDeliveryRestApiCourierService.acceptDelivery).toHaveBeenCalledWith(deliveryId, mockCourier.id, false)
  })

  test('acceptDelivery handler carries @Roles(COURIER) decorator metadata and POST :deliveryId/accept route', () => {
    const roles = Reflect.getMetadata(ROLES_KEY, controller.acceptDelivery)
    expect(roles).toEqual([EnumUserRole.COURIER])

    const path = Reflect.getMetadata(PATH_METADATA, controller.acceptDelivery)
    const method = Reflect.getMetadata(METHOD_METADATA, controller.acceptDelivery)
    expect(path).toBe(':deliveryId/accept')
    expect(method).toBe(RequestMethod.POST)
  })
})

describe('DeliveryCourierRestApiController.getMyDeliveryById (Scope Row 119, Decision 75.40)', () => {
  let controller: DeliveryCourierRestApiController
  let mockDeliveryDomainService: { getByIdOrThrowWithLocation: jest.Mock }

  const courier: CourierEntity = {
    id: 'courier-r119',
    firstName: 'Alexandros',
    lastName: 'Iordanidis',
  } as CourierEntity

  // Helper producing a valid delivery payload for DeliveryCourierDto
  const makeDeliveryData = (id: string, overrides: Record<string, unknown> = {}) => ({
    id,
    status: EnumDeliveryStatus.ACCEPTED,
    courierId: courier.id,
    matchedCourierId: null,
    createdAt: new Date('2026-11-20T10:00:00.000Z'),
    handBackUntil: null,
    totalCompensation: 500,
    currencyCode: 'EUR',
    pickupName: 'Volos Test Kitchen',
    pickupBusinessName: 'Volos Test Kitchen',
    pickupLocation: {
      id: `p-${id}`,
      latitude: 39.365,
      longitude: 22.945,
      street: 'Iasonos',
      city: 'Volos',
      state: 'Magnesia',
    },
    dropoffLocation: {
      id: `d-${id}`,
      latitude: 39.375,
      longitude: 22.955,
      street: 'Dimitriadis',
      city: 'Volos',
      state: 'Magnesia',
    },
    ...overrides,
  })

  const courierUser = { id: 'user-r119', language: 'el' } as unknown as UserEntity

  beforeEach(() => {
    mockDeliveryDomainService = {
      getByIdOrThrowWithLocation: jest.fn(),
    }

    controller = new DeliveryCourierRestApiController(
      {} as unknown as DeliveryRestApiCourierService,
      mockDeliveryDomainService as unknown as DeliveryDomainService,
      { getRoute: jest.fn() } as unknown as OsrmRoutingService,
      { instanceConfig: { getTownName: jest.fn().mockResolvedValue('Βόλος') } } as unknown as ConfigDomainService
    )
  })

  test('getMyDeliveryById handler carries @Roles(COURIER) and is routed at GET :deliveryId', () => {
    const roles = Reflect.getMetadata(ROLES_KEY, controller.getMyDeliveryById)
    expect(roles).toEqual([EnumUserRole.COURIER])

    const path = Reflect.getMetadata(PATH_METADATA, controller.getMyDeliveryById)
    const method = Reflect.getMetadata(METHOD_METADATA, controller.getMyDeliveryById)
    expect(path).toBe(':deliveryId')
    expect(method).toBe(RequestMethod.GET)
  })

  describe('Clause 1: unknown delivery id answers 404 (DeliveryNotFoundException, code DELIVERY_NOT_FOUND, message "Delivery not found")', () => {
    test('turns PrismaClientKnownRequestError P2025 into DeliveryNotFoundException with 404 and code DELIVERY_NOT_FOUND', async () => {
      const p2025Error = new PrismaClientKnownRequestError(
        'An operation failed because it depends on one or more records that were required but not found',
        { code: 'P2025', clientVersion: '5.3.1' }
      )
      mockDeliveryDomainService.getByIdOrThrowWithLocation.mockRejectedValueOnce(p2025Error)

      const promise = controller.getMyDeliveryById('unknown-delivery-id', courier, courierUser)

      await expect(promise).rejects.toThrow(DeliveryNotFoundException)
      const error = await promise.catch((err) => err)
      expect(error).toBeInstanceOf(DeliveryNotFoundException)
      expect(error.getStatus()).toBe(404)
      expect(error.code).toBe('DELIVERY_NOT_FOUND')
      expect(error.message).toBe('Delivery not found')
    })

    test('turns Error with name NotFoundError into DeliveryNotFoundException with 404 and code DELIVERY_NOT_FOUND', async () => {
      const notFoundError = new Error('No Delivery found')
      notFoundError.name = 'NotFoundError'
      mockDeliveryDomainService.getByIdOrThrowWithLocation.mockRejectedValueOnce(notFoundError)

      const promise = controller.getMyDeliveryById('unknown-delivery-id', courier, courierUser)

      await expect(promise).rejects.toThrow(DeliveryNotFoundException)
      const error = await promise.catch((err) => err)
      expect(error).toBeInstanceOf(DeliveryNotFoundException)
      expect(error.getStatus()).toBe(404)
      expect(error.code).toBe('DELIVERY_NOT_FOUND')
      expect(error.message).toBe('Delivery not found')
    })
  })

  describe("Clause 2: another rider's delivery id answers 404 the same way", () => {
    test('queries using OR filter on courierId and matchedCourierId, turning Prisma P2025 into 404 DeliveryNotFoundException', async () => {
      const otherDeliveryId = 'del-other-rider'
      const p2025Error = new PrismaClientKnownRequestError('Record not found', {
        code: 'P2025',
        clientVersion: '5.3.1',
      })
      mockDeliveryDomainService.getByIdOrThrowWithLocation.mockRejectedValueOnce(p2025Error)

      const promise = controller.getMyDeliveryById(otherDeliveryId, courier, courierUser)

      await expect(promise).rejects.toThrow(DeliveryNotFoundException)
      const error = await promise.catch((err) => err)
      expect(error).toBeInstanceOf(DeliveryNotFoundException)
      expect(error.getStatus()).toBe(404)
      expect(error.code).toBe('DELIVERY_NOT_FOUND')
      expect(error.message).toBe('Delivery not found')

      // Verifies the query uses the OR filter scoping to this rider
      expect(mockDeliveryDomainService.getByIdOrThrowWithLocation).toHaveBeenCalledWith(otherDeliveryId, {
        OR: [{ courierId: courier.id }, { matchedCourierId: courier.id }],
      })
    })

    test('queries using OR filter on courierId and matchedCourierId, turning NotFoundError into 404 DeliveryNotFoundException', async () => {
      const otherDeliveryId = 'del-other-rider-2'
      const notFoundError = new Error('Record not found')
      notFoundError.name = 'NotFoundError'
      mockDeliveryDomainService.getByIdOrThrowWithLocation.mockRejectedValueOnce(notFoundError)

      const promise = controller.getMyDeliveryById(otherDeliveryId, courier, courierUser)

      await expect(promise).rejects.toThrow(DeliveryNotFoundException)
      const error = await promise.catch((err) => err)
      expect(error).toBeInstanceOf(DeliveryNotFoundException)
      expect(error.getStatus()).toBe(404)
      expect(error.code).toBe('DELIVERY_NOT_FOUND')
      expect(error.message).toBe('Delivery not found')

      expect(mockDeliveryDomainService.getByIdOrThrowWithLocation).toHaveBeenCalledWith(otherDeliveryId, {
        OR: [{ courierId: courier.id }, { matchedCourierId: courier.id }],
      })
    })
  })

  describe("Clause 3: rider's own delivery still answers with DeliveryCourierDto and uses OR filter", () => {
    test('answers with DeliveryCourierDto when rider is assigned (courierId matches)', async () => {
      const ownDeliveryId = 'del-mine-assigned'
      const deliveryData = makeDeliveryData(ownDeliveryId, {
        courierId: courier.id,
        status: EnumDeliveryStatus.ACCEPTED,
      })
      mockDeliveryDomainService.getByIdOrThrowWithLocation.mockResolvedValueOnce(deliveryData)

      const result = await controller.getMyDeliveryById(ownDeliveryId, courier, courierUser)

      expect(mockDeliveryDomainService.getByIdOrThrowWithLocation).toHaveBeenCalledWith(ownDeliveryId, {
        OR: [{ courierId: courier.id }, { matchedCourierId: courier.id }],
      })
      expect(result).toBeInstanceOf(DeliveryCourierDto)
      expect(result.id).toBe(ownDeliveryId)
      expect(result.status).toBe(EnumDeliveryStatus.ACCEPTED)
    })

    test('answers with DeliveryCourierDto when delivery is offered (matchedCourierId matches)', async () => {
      const offeredDeliveryId = 'del-mine-offered'
      const deliveryData = makeDeliveryData(offeredDeliveryId, {
        courierId: null,
        matchedCourierId: courier.id,
        status: EnumDeliveryStatus.ASSIGNING_COURIER,
      })
      mockDeliveryDomainService.getByIdOrThrowWithLocation.mockResolvedValueOnce(deliveryData)

      const result = await controller.getMyDeliveryById(offeredDeliveryId, courier, courierUser)

      expect(mockDeliveryDomainService.getByIdOrThrowWithLocation).toHaveBeenCalledWith(offeredDeliveryId, {
        OR: [{ courierId: courier.id }, { matchedCourierId: courier.id }],
      })
      expect(result).toBeInstanceOf(DeliveryCourierDto)
      expect(result.id).toBe(offeredDeliveryId)
      expect(result.status).toBe(EnumDeliveryStatus.ASSIGNING_COURIER)
    })
  })

  describe('Clause 4: fails if unknown/foreign id answers 500, and rethrows any other error unchanged', () => {
    test('rethrows plain database Error (e.g. "db down") unchanged, NOT turned into a 404', async () => {
      const dbError = new Error('db down')
      mockDeliveryDomainService.getByIdOrThrowWithLocation.mockRejectedValueOnce(dbError)

      const promise = controller.getMyDeliveryById('del-any', courier, courierUser)

      await expect(promise).rejects.toThrow(dbError)
      await expect(promise).rejects.not.toThrow(DeliveryNotFoundException)
      const caught = await promise.catch((err) => err)
      expect(caught).toBe(dbError)
      expect(caught.message).toBe('db down')
    })

    test('rethrows other Prisma errors (e.g. connection timeout P1001) unchanged, NOT turned into a 404', async () => {
      const prismaTimeoutError = new PrismaClientKnownRequestError('Connection timeout', {
        code: 'P1001',
        clientVersion: '5.3.1',
      })
      mockDeliveryDomainService.getByIdOrThrowWithLocation.mockRejectedValueOnce(prismaTimeoutError)

      const promise = controller.getMyDeliveryById('del-any', courier, courierUser)

      await expect(promise).rejects.toThrow(prismaTimeoutError)
      await expect(promise).rejects.not.toThrow(DeliveryNotFoundException)
      const caught = await promise.catch((err) => err)
      expect(caught).toBe(prismaTimeoutError)
    })
  })
})

describe('DeliveryCourierRestApiController — Spec 0072 dropoffArea on offers, job list, and job by id (AC-4, AC-5, row 236 review)', () => {
  let controller: DeliveryCourierRestApiController
  let getMyNewDeliveries: jest.Mock
  let getMyInProgressDeliveriesWithNotes: jest.Mock
  let getCourierWaitRules: jest.Mock
  let getByIdOrThrowWithLocation: jest.Mock
  let getTownName: jest.Mock

  const rider: CourierEntity = {
    id: 'courier-236',
    currentLocation: { latitude: 39.36, longitude: 22.94 },
  } as CourierEntity
  const elUser = { id: 'user-el', language: 'el' } as unknown as UserEntity
  const enUser = { id: 'user-en', language: 'en' } as unknown as UserEntity

  // Full Location row with street, houseNumber, municipality city, formattedAddress and addressLine1.
  function makeLocation(area: string | null) {
    return {
      id: 'loc-d-236',
      latitude: 39.375,
      longitude: 22.955,
      area,
      street: 'Κουμουνδούρου 20',
      houseNumber: '20',
      city: 'Δήμος Βόλου',
      formattedAddress: 'Κουμουνδούρου 20, Δήμος Βόλου',
      addressLine1: 'Κουμουνδούρου 20',
      state: 'Magnesia',
    }
  }

  function makeJob(area: string | null, status: EnumDeliveryStatus = EnumDeliveryStatus.ACCEPTED) {
    return {
      id: 'del-236',
      status,
      courierId: status === EnumDeliveryStatus.ASSIGNING_COURIER ? null : rider.id,
      matchedCourierId: status === EnumDeliveryStatus.ASSIGNING_COURIER ? rider.id : null,
      createdAt: new Date('2026-12-12T10:00:00.000Z'),
      handBackUntil: null,
      totalCompensation: 500,
      currencyCode: 'EUR',
      pickupName: 'Volos Kitchen',
      pickupBusinessName: 'Volos Kitchen',
      pickupLocation: {
        id: 'loc-p-236',
        latitude: 39.365,
        longitude: 22.945,
        street: 'Iasonos',
        city: 'Volos',
        state: 'Magnesia',
      },
      dropoffLocation: makeLocation(area),
      pickupLocationNotes: [],
      dropoffLocationNotes: [],
      removalRequest: null,
      splitRequest: null,
    }
  }

  beforeEach(() => {
    getMyNewDeliveries = jest.fn()
    getMyInProgressDeliveriesWithNotes = jest.fn()
    getCourierWaitRules = jest.fn().mockResolvedValue({ payOn: false, freeMinutes: 10, leaveMinutes: 20 })
    getByIdOrThrowWithLocation = jest.fn()
    getTownName = jest.fn().mockResolvedValue('Βόλος')

    controller = new DeliveryCourierRestApiController(
      {
        getMyNewDeliveries,
        getMyInProgressDeliveriesWithNotes,
        getCourierWaitRules,
      } as unknown as DeliveryRestApiCourierService,
      { getByIdOrThrowWithLocation } as unknown as DeliveryDomainService,
      {
        getRoute: jest.fn().mockResolvedValue({ distanceMetres: 1000, durationSeconds: 120, points: [] }),
      } as unknown as OsrmRoutingService,
      { instanceConfig: { getTownName } } as unknown as ConfigDomainService
    )
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  test('AC-4, AC-5: offer list, job list and job by id show stored neighbourhood in Greek for el and ELOT 743 Latin for en', async () => {
    getMyNewDeliveries.mockResolvedValue({ data: [makeJob('Νεάπολη', EnumDeliveryStatus.ASSIGNING_COURIER)] })
    getMyInProgressDeliveriesWithNotes.mockResolvedValue({ data: [makeJob('Νεάπολη', EnumDeliveryStatus.ACCEPTED)] })
    getByIdOrThrowWithLocation.mockResolvedValue(makeJob('Νεάπολη', EnumDeliveryStatus.ACCEPTED))

    expect((await controller.getMyNewDeliveries({ page: 1, perPage: 10 }, rider, elUser)).data[0]?.dropoffArea).toBe(
      'Νεάπολη'
    )
    expect((await controller.getMyNewDeliveries({ page: 1, perPage: 10 }, rider, enUser)).data[0]?.dropoffArea).toBe(
      'Neapoli'
    )

    expect(
      (await controller.getMyInProgressDeliveries({ page: 1, perPage: 10 }, rider, elUser)).data[0]?.dropoffArea
    ).toBe('Νεάπολη')
    expect(
      (await controller.getMyInProgressDeliveries({ page: 1, perPage: 10 }, rider, enUser)).data[0]?.dropoffArea
    ).toBe('Neapoli')

    expect((await controller.getMyDeliveryById('del-236', rider, elUser)).dropoffArea).toBe('Νεάπολη')
    expect((await controller.getMyDeliveryById('del-236', rider, enUser)).dropoffArea).toBe('Neapoli')
  })

  test('AC-4, AC-7 (never the street): unnamed location with street/houseNumber/city shows town setting (or "" when town is empty) on offer list, job list and job by id', async () => {
    getMyNewDeliveries.mockResolvedValue({ data: [makeJob(null, EnumDeliveryStatus.ASSIGNING_COURIER)] })
    getMyInProgressDeliveriesWithNotes.mockResolvedValue({ data: [makeJob(null, EnumDeliveryStatus.ACCEPTED)] })
    getByIdOrThrowWithLocation.mockResolvedValue(makeJob(null, EnumDeliveryStatus.ACCEPTED))

    const offerEl = (await controller.getMyNewDeliveries({ page: 1, perPage: 10 }, rider, elUser)).data[0]!
    const jobListEl = (await controller.getMyInProgressDeliveries({ page: 1, perPage: 10 }, rider, elUser)).data[0]!
    const jobByIdEl = await controller.getMyDeliveryById('del-236', rider, elUser)

    for (const area of [offerEl.dropoffArea, jobListEl.dropoffArea, jobByIdEl.dropoffArea]) {
      expect(area).toBe('Βόλος')
      expect(area).not.toContain('Κουμουνδούρου')
      expect(area).not.toContain('20')
      expect(area).not.toContain('Δήμος Βόλου')
    }

    // English rider sees ELOT 743 transliterated town.
    expect((await controller.getMyNewDeliveries({ page: 1, perPage: 10 }, rider, enUser)).data[0]?.dropoffArea).toBe(
      'Volos'
    )
    expect(
      (await controller.getMyInProgressDeliveries({ page: 1, perPage: 10 }, rider, enUser)).data[0]?.dropoffArea
    ).toBe('Volos')
    expect((await controller.getMyDeliveryById('del-236', rider, enUser)).dropoffArea).toBe('Volos')

    // Empty town setting -> empty string, never street or city.
    getTownName.mockResolvedValue('')
    expect((await controller.getMyNewDeliveries({ page: 1, perPage: 10 }, rider, elUser)).data[0]?.dropoffArea).toBe('')
    expect(
      (await controller.getMyInProgressDeliveries({ page: 1, perPage: 10 }, rider, elUser)).data[0]?.dropoffArea
    ).toBe('')
    expect((await controller.getMyDeliveryById('del-236', rider, elUser)).dropoffArea).toBe('')
  })

  test('row 236 ruling: when getTownName throws, offer list, job list and job by id still answer (no 500) with no town and log one warning each', async () => {
    const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
    getTownName.mockRejectedValue(new Error('Config DB down'))
    getMyNewDeliveries.mockResolvedValue({ data: [makeJob(null, EnumDeliveryStatus.ASSIGNING_COURIER)] })
    getMyInProgressDeliveriesWithNotes.mockResolvedValue({ data: [makeJob(null, EnumDeliveryStatus.ACCEPTED)] })
    getByIdOrThrowWithLocation.mockResolvedValue(makeJob(null, EnumDeliveryStatus.ACCEPTED))

    const offers = await controller.getMyNewDeliveries({ page: 1, perPage: 10 }, rider, elUser)
    const jobs = await controller.getMyInProgressDeliveries({ page: 1, perPage: 10 }, rider, elUser)
    const byId = await controller.getMyDeliveryById('del-236', rider, elUser)

    expect(offers.data[0]?.dropoffArea).toBe('')
    expect(jobs.data[0]?.dropoffArea).toBe('')
    expect(byId.dropoffArea).toBe('')
    expect(warnSpy).toHaveBeenCalledTimes(3)
  })
})

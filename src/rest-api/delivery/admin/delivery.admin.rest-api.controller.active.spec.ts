import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants'
import { ConflictException, RequestMethod, NotFoundException } from '@nestjs/common'
import { DeliveryAdminRestApiController } from './delivery.admin.rest-api.controller'
import { DeliveryDomainService } from 'src/domains/delivery/delivery.domain.service'
import { DeliveryEventDomainService } from 'src/domains/delivery-event/delivery-event.domain.service'
import { DeliveryIssueDomainService } from 'src/domains/delivery-issue/delivery-issue.domain.service'
import { DeliveryIssueForAdmin } from 'src/persistence/repositories/delivery-issue.repository'
import { DeliveryEventEntity } from 'src/domains/delivery-event/entities/delivery-event.entity'
import { ApiException, DeliveryNotFoundException, ErrorCode, OFFER_NOT_OPEN_SENTENCE } from 'src/errors'
import { ROLES_KEY } from 'src/decorators/roles.decorator'
import { UserEntity } from 'src/domains/user/entities/user.entity'
import {
  EnumCancelledBy,
  EnumChargeWaivedCause,
  EnumCourierCompensationReason,
  EnumDeliveryEventSource,
  EnumDeliveryEventType,
  EnumDeliveryIssueReason,
  EnumDeliveryStatus,
  EnumEventActor,
  EnumPartnerChargeReason,
  EnumUserRole,
} from '@prisma/types'
import { adminDeliveryListWhere } from './queries/delivery-list-filter'
import { DeliveryFindManyAdminArgs } from './queries/delivery-find-many.admin.args'

// Spec 0110: the delivery page's answer depends on who reads it; these tests read it as an admin.
const viewingAdmin = new UserEntity({ id: 'viewing-admin', role: EnumUserRole.ADMIN } as any)

describe('DeliveryAdminRestApiController', () => {
  let controller: DeliveryAdminRestApiController
  let mockDeliveryDomainService: jest.Mocked<DeliveryDomainService>
  let mockDeliveryEventDomainService: jest.Mocked<DeliveryEventDomainService>
  let mockDeliveryIssueDomainService: jest.Mocked<DeliveryIssueDomainService>
  // Spec 0079 (AC-12): the order's messages to its restaurant's own system.
  let mockPartnerWebhookAdminService: { messagesOfDelivery: jest.Mock }

  // Shared test fixture modelled on real delivery cms57718o0007np9uq4ayigd4 rows
  const mockDeliveryId = 'cms57718o0007np9uq4ayigd4'
  const reassignmentMessage =
    'Admin reassigned delivery from courier testing-courier to courier cmreq8leu000tnpr6h3zrkw1y; payout policy FULL_COMPENSATION awards 10185 USD (cents) to the dropped courier: Moped broke down — verified end to end'

  const mockDeliveryEvents: DeliveryEventEntity[] = [
    new DeliveryEventEntity({
      id: 'evt-1',
      deliveryId: mockDeliveryId,
      courierId: null,
      type: EnumDeliveryEventType.CREATED,
      actor: EnumEventActor.PARTNER,
      eventSource: EnumDeliveryEventSource.PARTNER_APP,
      oldStatus: EnumDeliveryStatus.CREATED,
      newStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
      transitionSuccessful: true,
      message: null,
      messageCode: null,
      messageParams: null,
      occurredAt: new Date('2026-07-28T21:58:51.940Z'),
      createdAt: new Date('2026-07-28T21:58:51.940Z'),
      updatedAt: new Date('2026-07-28T21:58:51.940Z'),
    }),
    new DeliveryEventEntity({
      id: 'evt-2',
      deliveryId: mockDeliveryId,
      courierId: null,
      type: EnumDeliveryEventType.ACCEPTED,
      actor: EnumEventActor.COURIER,
      eventSource: EnumDeliveryEventSource.OPENCOURIER,
      oldStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
      newStatus: EnumDeliveryStatus.ACCEPTED,
      transitionSuccessful: true,
      message: null,
      messageCode: null,
      messageParams: null,
      occurredAt: new Date('2026-07-28T22:10:13.423Z'),
      createdAt: new Date('2026-07-28T22:10:13.423Z'),
      updatedAt: new Date('2026-07-28T22:10:13.423Z'),
    }),
    new DeliveryEventEntity({
      id: 'evt-3',
      deliveryId: mockDeliveryId,
      courierId: null,
      type: EnumDeliveryEventType.REASSIGNED,
      actor: EnumEventActor.ADMIN,
      eventSource: EnumDeliveryEventSource.OPENCOURIER,
      oldStatus: EnumDeliveryStatus.ACCEPTED,
      newStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
      transitionSuccessful: true,
      message: reassignmentMessage,
      messageCode: null,
      messageParams: null,
      occurredAt: new Date('2026-07-30T06:48:53.413Z'),
      createdAt: new Date('2026-07-30T06:48:53.413Z'),
      updatedAt: new Date('2026-07-30T06:48:53.413Z'),
    }),
  ]

  beforeEach(() => {
    // Create minimal mock for DeliveryDomainService with write method stubs
    mockDeliveryDomainService = {
      getById: jest.fn(),
      getByIdOrThrow: jest.fn(),
      getByIdOrThrowWithQuote: jest.fn(),
      getPartnerCharge: jest.fn(),
      getWaitCharges: jest.fn().mockResolvedValue([]),
      getPaymentsAndCharges: jest.fn().mockResolvedValue({ payments: [], charges: [] }),
      getOfferReasons: jest.fn().mockResolvedValue([]),
      // Spec 0046: the delivery page also asks for the order's legs; none for a single delivery.
      getOrderLegs: jest.fn().mockResolvedValue({ legs: [], missingLegNumbers: [] }),
      offeredRiderHasJob: jest.fn().mockResolvedValue(null),
      getMany: jest.fn(),
      submitDeliveryEvent: jest.fn(),
      withdrawOffer: jest.fn(),
      finishForRider: jest.fn(),
      recordFoodOutcomeForRider: jest.fn(),
      reassignDelivery: jest.fn(),
      getOfferViews: jest.fn(),
    } as unknown as jest.Mocked<DeliveryDomainService>

    // Create minimal mock for DeliveryEventDomainService
    mockDeliveryEventDomainService = {
      getEventHistoryForDelivery: jest.fn(),
    } as unknown as jest.Mocked<DeliveryEventDomainService>

    // Create minimal mock for DeliveryIssueDomainService
    mockDeliveryIssueDomainService = {
      report: jest.fn(),
      listForDelivery: jest.fn(),
      markHandled: jest.fn(),
    } as unknown as jest.Mocked<DeliveryIssueDomainService>

    mockPartnerWebhookAdminService = { messagesOfDelivery: jest.fn() }

    // Construct controller directly using dependency injection pattern
    controller = new DeliveryAdminRestApiController(
      mockDeliveryDomainService,
      mockDeliveryEventDomainService,
      mockDeliveryIssueDomainService,
      {} as any,
      mockPartnerWebhookAdminService as any
    )
  })

  describe('getDeliveryEvents', () => {
    test('returns the full history, oldest first, with every field mapped', async () => {
      // Mock delivery existence check resolving a valid delivery object
      mockDeliveryDomainService.getById.mockResolvedValue({ id: mockDeliveryId } as any)
      mockDeliveryEventDomainService.getEventHistoryForDelivery.mockResolvedValue(mockDeliveryEvents)

      const result = await controller.getDeliveryEvents(mockDeliveryId)

      // Assert full history returned in chronological order
      expect(result).toHaveLength(3)
      expect(result.map((e) => e.type)).toEqual(['CREATED', 'ACCEPTED', 'REASSIGNED'])

      // Assert specific field mappings on the reassignment event
      const reassignedEvent = result[2]
      expect(reassignedEvent?.actor).toBe('ADMIN')
      expect(reassignedEvent?.eventSource).toBe('OPENCOURIER')
      expect(reassignedEvent?.oldStatus).toBe('ACCEPTED')
      expect(reassignedEvent?.newStatus).toBe('ASSIGNING_COURIER')
      expect(reassignedEvent?.transitionSuccessful).toBe(true)
      expect(reassignedEvent?.createdAt.toISOString()).toBe('2026-07-30T06:48:53.413Z')
    })

    test('the reassignment message survives verbatim', async () => {
      mockDeliveryDomainService.getById.mockResolvedValue({ id: mockDeliveryId } as any)
      mockDeliveryEventDomainService.getEventHistoryForDelivery.mockResolvedValue(mockDeliveryEvents)

      const result = await controller.getDeliveryEvents(mockDeliveryId)

      // Assert reassignment message is preserved without truncation
      expect(result[2]?.message).toBe(reassignmentMessage)
    })

    test('the domain service is called with the id from the URL', async () => {
      mockDeliveryDomainService.getById.mockResolvedValue({ id: mockDeliveryId } as any)
      mockDeliveryEventDomainService.getEventHistoryForDelivery.mockResolvedValue([])

      await controller.getDeliveryEvents(mockDeliveryId)

      // Verify event history domain service queried with exact delivery ID parameter
      expect(mockDeliveryEventDomainService.getEventHistoryForDelivery).toHaveBeenCalledTimes(1)
      expect(mockDeliveryEventDomainService.getEventHistoryForDelivery).toHaveBeenCalledWith(mockDeliveryId)
    })

    test('unknown delivery 404s instead of returning an empty array', async () => {
      // DeliveryDomainService returns null when delivery does not exist
      mockDeliveryDomainService.getById.mockResolvedValue(null)

      const unknownId = 'unknown-delivery-id'

      // Assert call throws DeliveryNotFoundException carrying the delivery ID
      await expect(controller.getDeliveryEvents(unknownId)).rejects.toThrow(DeliveryNotFoundException)
      await expect(controller.getDeliveryEvents(unknownId)).rejects.toThrow(`Delivery ${unknownId} not found`)

      // Assert domain service event query was not called for missing delivery
      expect(mockDeliveryEventDomainService.getEventHistoryForDelivery).not.toHaveBeenCalled()
    })

    test('a real delivery with no events returns [] with no error', async () => {
      mockDeliveryDomainService.getById.mockResolvedValue({ id: mockDeliveryId } as any)
      mockDeliveryEventDomainService.getEventHistoryForDelivery.mockResolvedValue([])

      const result = await controller.getDeliveryEvents(mockDeliveryId)

      // Empty event list for existing delivery returns empty array
      expect(result).toEqual([])
    })

    test('unsuccessful transitions are returned, not hidden', async () => {
      mockDeliveryDomainService.getById.mockResolvedValue({ id: mockDeliveryId } as any)

      // Fixture includes a failed event where transitionSuccessful is false
      const failedEvent = new DeliveryEventEntity({
        id: 'evt-failed',
        deliveryId: mockDeliveryId,
        courierId: null,
        type: EnumDeliveryEventType.DISPATCHED,
        actor: EnumEventActor.ADMIN,
        eventSource: EnumDeliveryEventSource.OPENCOURIER,
        oldStatus: EnumDeliveryStatus.DISPATCHED,
        newStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
        transitionSuccessful: false,
        message: 'Courier ID is required for dispatching',
        messageCode: null,
        messageParams: null,
        occurredAt: new Date('2026-07-28T22:00:00.000Z'),
        createdAt: new Date('2026-07-28T22:00:00.000Z'),
        updatedAt: new Date('2026-07-28T22:00:00.000Z'),
      })

      mockDeliveryEventDomainService.getEventHistoryForDelivery.mockResolvedValue([failedEvent])

      const result = await controller.getDeliveryEvents(mockDeliveryId)

      // Assert failed transition is returned and transitionSuccessful boolean is false
      expect(result).toHaveLength(1)
      expect(result[0]?.transitionSuccessful).toBe(false)
      expect(result[0]?.message).toBe('Courier ID is required for dispatching')
    })

    test('the endpoint writes nothing', async () => {
      mockDeliveryDomainService.getById.mockResolvedValue({ id: mockDeliveryId } as any)
      mockDeliveryEventDomainService.getEventHistoryForDelivery.mockResolvedValue(mockDeliveryEvents)

      await controller.getDeliveryEvents(mockDeliveryId)

      // Verify read-only contract: no live write method on any injected service was invoked
      expect(mockDeliveryDomainService.submitDeliveryEvent).toHaveBeenCalledTimes(0)
      expect(mockDeliveryDomainService.reassignDelivery).toHaveBeenCalledTimes(0)
      expect(mockDeliveryDomainService.withdrawOffer).toHaveBeenCalledTimes(0)
      expect(mockDeliveryDomainService.finishForRider).toHaveBeenCalledTimes(0)
      expect(mockDeliveryDomainService.recordFoodOutcomeForRider).toHaveBeenCalledTimes(0)
      expect(mockDeliveryIssueDomainService.report).toHaveBeenCalledTimes(0)
      expect(mockDeliveryIssueDomainService.markHandled).toHaveBeenCalledTimes(0)
    })
  })

  describe('getDeliveryIssues (clause 5)', () => {
    const mockIssues: DeliveryIssueForAdmin[] = [
      {
        id: 'issue-1',
        deliveryId: mockDeliveryId,
        courierId: 'courier-1',
        reason: EnumDeliveryIssueReason.WRONG_ADDRESS,
        note: 'Customer specified wrong street number',
        textErasedAt: null,
        createdAt: new Date('2026-10-27T08:00:00.000Z'),
        handledAt: null,
        handledByUserId: null,
        handledBy: null,
        courier: {
          firstName: 'Nikos',
          lastName: 'Papastamou',
        },
      },
      {
        id: 'issue-2',
        deliveryId: mockDeliveryId,
        courierId: 'courier-2',
        reason: EnumDeliveryIssueReason.NO_SIGNAL,
        note: null,
        textErasedAt: null,
        createdAt: new Date('2026-10-27T08:30:00.000Z'),
        handledAt: null,
        handledByUserId: null,
        handledBy: null,
        courier: {
          firstName: 'Maria',
          lastName: 'Oikonomou',
        },
      },
    ]

    test('answers DeliveryIssueAdminDto[] with id, reason, note, createdAt, courierId, and courierName "First Last"', async () => {
      mockDeliveryDomainService.getById.mockResolvedValue({ id: mockDeliveryId } as any)
      mockDeliveryIssueDomainService.listForDelivery.mockResolvedValue(mockIssues)

      const result = await controller.getDeliveryIssues(mockDeliveryId)

      expect(mockDeliveryDomainService.getById).toHaveBeenCalledWith(mockDeliveryId)
      expect(mockDeliveryIssueDomainService.listForDelivery).toHaveBeenCalledWith(mockDeliveryId)
      expect(result).toHaveLength(2)

      expect(result[0]?.id).toBe('issue-1')
      expect(result[0]?.reason).toBe(EnumDeliveryIssueReason.WRONG_ADDRESS)
      expect(result[0]?.note).toBe('Customer specified wrong street number')
      expect(result[0]?.createdAt.toISOString()).toBe('2026-10-27T08:00:00.000Z')
      expect(result[0]?.courierId).toBe('courier-1')
      expect(result[0]?.courierName).toBe('Nikos Papastamou')

      expect(result[1]?.id).toBe('issue-2')
      expect(result[1]?.reason).toBe(EnumDeliveryIssueReason.NO_SIGNAL)
      expect(result[1]?.note).toBeNull()
      expect(result[1]?.createdAt.toISOString()).toBe('2026-10-27T08:30:00.000Z')
      expect(result[1]?.courierId).toBe('courier-2')
      expect(result[1]?.courierName).toBe('Maria Oikonomou')
    })

    test('unknown delivery answers 404 rather than an empty list', async () => {
      mockDeliveryDomainService.getById.mockResolvedValue(null)

      const unknownId = 'del-unknown-999'
      await expect(controller.getDeliveryIssues(unknownId)).rejects.toThrow(DeliveryNotFoundException)
      await expect(controller.getDeliveryIssues(unknownId)).rejects.toThrow(`Delivery ${unknownId} not found`)

      // Stored reports are not queried for unknown delivery
      expect(mockDeliveryIssueDomainService.listForDelivery).not.toHaveBeenCalled()
    })

    test('a real delivery with no issues returns [] with no error', async () => {
      mockDeliveryDomainService.getById.mockResolvedValue({ id: mockDeliveryId } as any)
      mockDeliveryIssueDomainService.listForDelivery.mockResolvedValue([])

      const result = await controller.getDeliveryIssues(mockDeliveryId)
      expect(result).toEqual([])
    })

    test('getDeliveryIssues is for admins and dispatchers (spec 0108, AC-1)', () => {
      const roles = Reflect.getMetadata(ROLES_KEY, controller.getDeliveryIssues)
      expect(roles).toEqual([EnumUserRole.ADMIN, EnumUserRole.DISPATCHER])
    })

    test('getDeliveryIssues is routed at PATH :deliveryId/issues with METHOD GET', () => {
      const path = Reflect.getMetadata(PATH_METADATA, controller.getDeliveryIssues)
      const method = Reflect.getMetadata(METHOD_METADATA, controller.getDeliveryIssues)
      expect(path).toBe(':deliveryId/issues')
      expect(method).toBe(RequestMethod.GET)
    })

    test('the endpoint is read-only and writes nothing', async () => {
      mockDeliveryDomainService.getById.mockResolvedValue({ id: mockDeliveryId } as any)
      mockDeliveryIssueDomainService.listForDelivery.mockResolvedValue(mockIssues)

      await controller.getDeliveryIssues(mockDeliveryId)

      expect(mockDeliveryDomainService.submitDeliveryEvent).toHaveBeenCalledTimes(0)
      expect(mockDeliveryDomainService.reassignDelivery).toHaveBeenCalledTimes(0)
      expect(mockDeliveryDomainService.withdrawOffer).toHaveBeenCalledTimes(0)
      expect(mockDeliveryDomainService.finishForRider).toHaveBeenCalledTimes(0)
      expect(mockDeliveryDomainService.recordFoodOutcomeForRider).toHaveBeenCalledTimes(0)
      expect(mockDeliveryIssueDomainService.report).toHaveBeenCalledTimes(0)
      expect(mockDeliveryIssueDomainService.markHandled).toHaveBeenCalledTimes(0)
    })
  })

  describe('markDeliveryIssueHandled (spec 0034, AC-7)', () => {
    const mockUser = { id: 'admin-123' } as any

    test('marks issue handled and returns DeliveryIssueAdminDto with handledAt and handledBy', async () => {
      const handledAt = new Date('2026-11-09T14:00:00.000Z')
      const mockHandledIssue: DeliveryIssueForAdmin = {
        id: 'issue-1',
        deliveryId: mockDeliveryId,
        courierId: 'courier-1',
        reason: EnumDeliveryIssueReason.WRONG_ADDRESS,
        note: 'Customer specified wrong street number',
        textErasedAt: null,
        createdAt: new Date('2026-10-27T08:00:00.000Z'),
        handledAt,
        handledByUserId: 'admin-123',
        handledBy: { id: 'admin-123', email: 'dispatcher@coop.gr', username: 'dispatcher', displayName: null },
        courier: { firstName: 'Nikos', lastName: 'Papastamou' },
      }
      mockDeliveryIssueDomainService.markHandled.mockResolvedValue(mockHandledIssue)

      const result = await controller.markDeliveryIssueHandled(mockDeliveryId, 'issue-1', mockUser)

      expect(mockDeliveryIssueDomainService.markHandled).toHaveBeenCalledWith(mockDeliveryId, 'issue-1', 'admin-123')
      expect(result.id).toBe('issue-1')
      expect(result.handledAt).toEqual(handledAt)
      expect(result.handledBy).toEqual({ id: 'admin-123', email: 'dispatcher@coop.gr', username: 'dispatcher', displayName: null })
    })

    test('is for admins and dispatchers (spec 0108, AC-1)', () => {
      const roles = Reflect.getMetadata(ROLES_KEY, controller.markDeliveryIssueHandled)
      expect(roles).toEqual([EnumUserRole.ADMIN, EnumUserRole.DISPATCHER])
    })

    test('is routed at PATH :deliveryId/issues/:issueId/handled with METHOD POST', () => {
      const path = Reflect.getMetadata(PATH_METADATA, controller.markDeliveryIssueHandled)
      const method = Reflect.getMetadata(METHOD_METADATA, controller.markDeliveryIssueHandled)
      expect(path).toBe(':deliveryId/issues/:issueId/handled')
      expect(method).toBe(RequestMethod.POST)
    })

    test('carries HttpCode 200', () => {
      const httpCode = Reflect.getMetadata('__httpCode__', controller.markDeliveryIssueHandled)
      expect(httpCode).toBe(200)
    })

    test('forwards NotFoundException if issue or delivery does not exist', async () => {
      mockDeliveryIssueDomainService.markHandled.mockRejectedValue(new NotFoundException('Report issue-unknown not found'))

      await expect(controller.markDeliveryIssueHandled(mockDeliveryId, 'issue-unknown', mockUser)).rejects.toThrow(
        NotFoundException
      )
    })
  })

  describe('getDeliveries (row 96)', () => {
    // Paginated delivery data fixture
    const mockDeliveriesData = {
      data: [
        {
          id: 'del-1',
          orderReference: 'ORD-101',
          pickupBusinessName: 'Souvlaki tou Nikou',
          dropoffName: 'Elena Kostopoulou',
          courierId: 'courier-1',
          status: EnumDeliveryStatus.ACCEPTED,
          createdAt: new Date('2026-10-31T20:00:00.000Z'),
          updatedAt: new Date('2026-10-31T20:00:00.000Z'),
        } as any,
      ],
      total: 1,
      page: 1,
      perPage: 10,
      totalPages: 1,
    }

    beforeEach(() => {
      mockDeliveryDomainService.getMany.mockResolvedValue(mockDeliveriesData)
      mockDeliveryDomainService.getOfferViews.mockResolvedValue(new Map())
    })

    test('passes courierId, partnerId, state, and search converted to where to deliveryDomainService.getMany with page and perPage', async () => {
      const args: DeliveryFindManyAdminArgs = {
        courierId: 'courier-1',
        partnerId: 'partner-volos-1',
        state: 'active',
        search: 'Nikou',
        page: 2,
        perPage: 15,
      }

      const result = await controller.getDeliveries(args)

      expect(mockDeliveryDomainService.getMany).toHaveBeenCalledTimes(1)
      expect(mockDeliveryDomainService.getMany).toHaveBeenCalledWith(
        adminDeliveryListWhere({
          courierId: 'courier-1',
          partnerId: 'partner-volos-1',
          state: 'active',
          search: 'Nikou',
        }),
        2,
        15
      )
      expect(mockDeliveryDomainService.getOfferViews).toHaveBeenCalledWith(mockDeliveriesData.data)
      expect(result.data).toHaveLength(1)
    })

    test('fails if partnerId is dropped on the way to getMany (spec 0017 AC-7)', async () => {
      await controller.getDeliveries({ partnerId: 'partner-1' })

      expect(mockDeliveryDomainService.getMany).toHaveBeenCalledTimes(1)
      const call = mockDeliveryDomainService.getMany.mock.calls[0]
      expect(call).toBeDefined()
      const calledWhere = call![0]
      expect(calledWhere).toHaveProperty('partnerId', 'partner-1')
    })

    test('fails if state is dropped on the way to getMany', async () => {
      // Must pass state to adminDeliveryListWhere and forward resulting status rule
      await controller.getDeliveries({ state: 'active' })

      expect(mockDeliveryDomainService.getMany).toHaveBeenCalledTimes(1)
      const call = mockDeliveryDomainService.getMany.mock.calls[0]
      expect(call).toBeDefined()
      const calledWhere = call![0]
      expect(calledWhere).toHaveProperty('status')
      expect(calledWhere.status).toEqual({
        notIn: [
          EnumDeliveryStatus.DROPPED_OFF,
          EnumDeliveryStatus.CANCELED,
          EnumDeliveryStatus.FAILED,
        ],
      })
    })

    test('fails if search is dropped on the way to getMany', async () => {
      // Must pass search to adminDeliveryListWhere and forward resulting OR rule
      await controller.getDeliveries({ search: 'ORD-101' })

      expect(mockDeliveryDomainService.getMany).toHaveBeenCalledTimes(1)
      const call = mockDeliveryDomainService.getMany.mock.calls[0]
      expect(call).toBeDefined()
      const calledWhere = call![0]
      expect(calledWhere).toHaveProperty('OR')
      // Spec 0025 (AC-1): the folded text, matched against the database's folded column.
      expect(calledWhere.OR).toEqual(
        expect.arrayContaining([{ searchFold: { contains: 'ord-101' } }, { id: { endsWith: 'ord-101' } }])
      )
    })

    test('passes empty where when no filter args are provided', async () => {
      await controller.getDeliveries({})

      expect(mockDeliveryDomainService.getMany).toHaveBeenCalledWith({}, undefined, undefined)
    })

    // Row 253 ruling: list rows do not load payments/charges, so they stay undefined (not []) even for cancelled orders.
    test('leaves payments and charges undefined on cancelled deliveries returned by getDeliveries (Row 253 ruling)', async () => {
      mockDeliveryDomainService.getMany.mockResolvedValue({
        data: [
          {
            id: 'del-cancelled-list',
            status: EnumDeliveryStatus.CANCELED,
            cancelledAt: new Date('2026-12-13T10:00:00Z'),
            createdAt: new Date('2026-12-13T09:00:00Z'),
            updatedAt: new Date('2026-12-13T10:00:00Z'),
          } as any,
        ],
      })

      const result = await controller.getDeliveries({})

      expect(mockDeliveryDomainService.getPaymentsAndCharges).not.toHaveBeenCalled()
      expect(result.data[0]?.payments).toBeUndefined()
      expect(result.data[0]?.charges).toBeUndefined()
    })

    test('getDeliveries is for admins and dispatchers (spec 0108, AC-1)', () => {
      const roles = Reflect.getMetadata(ROLES_KEY, controller.getDeliveries)
      expect(roles).toEqual([EnumUserRole.ADMIN, EnumUserRole.DISPATCHER])
    })

    test('getDeliveries is routed at PATH "/" with METHOD GET', () => {
      const path = Reflect.getMetadata(PATH_METADATA, controller.getDeliveries)
      const method = Reflect.getMetadata(METHOD_METADATA, controller.getDeliveries)
      expect(path).toBe('/')
      expect(method).toBe(RequestMethod.GET)
    })
  })

  describe('getDelivery (Spec 0015 AC-13)', () => {
    it('carries partnerCharge on cancelled delivery when present', async () => {
      const mockCancelledDelivery = {
        id: mockDeliveryId,
        cancelledAt: new Date('2026-11-01T10:00:00Z'),
        status: EnumDeliveryStatus.CANCELED,
      }
      const mockCharge = {
        amount: 850,
        currencyCode: 'EUR',
        createdAt: new Date('2026-11-01T10:00:01Z'),
      }

      mockDeliveryDomainService.getByIdOrThrowWithQuote.mockResolvedValue({
        pickupLocation: null,
        dropoffLocation: null,
        delivery: mockCancelledDelivery as any,
        quote: null as any,
      })
      mockDeliveryDomainService.getOfferViews.mockResolvedValue(new Map())
      mockDeliveryDomainService.getPartnerCharge.mockResolvedValue(mockCharge as any)

      const dto = await controller.getDelivery(mockDeliveryId, viewingAdmin)

      expect(mockDeliveryDomainService.getPartnerCharge).toHaveBeenCalledWith(mockDeliveryId)
      expect(dto.partnerCharge).toEqual(mockCharge)
    })

    it('returns partnerCharge as null and does not query getPartnerCharge when delivery was not cancelled', async () => {
      const mockActiveDelivery = {
        id: mockDeliveryId,
        cancelledAt: null,
        status: EnumDeliveryStatus.ACCEPTED,
      }

      mockDeliveryDomainService.getByIdOrThrowWithQuote.mockResolvedValue({
        pickupLocation: null,
        dropoffLocation: null,
        delivery: mockActiveDelivery as any,
        quote: null as any,
      })
      mockDeliveryDomainService.getOfferViews.mockResolvedValue(new Map())

      const dto = await controller.getDelivery(mockDeliveryId, viewingAdmin)

      expect(mockDeliveryDomainService.getPartnerCharge).not.toHaveBeenCalled()
      expect(dto.partnerCharge).toBeNull()
    })

    it('passes waitCharges from domain service into dto (spec 0033 decision 23.20)', async () => {
      const mockActiveDelivery = {
        id: mockDeliveryId,
        cancelledAt: null,
        status: EnumDeliveryStatus.ACCEPTED,
      }
      const mockWaitCharges = [
        {
          amount: 120,
          currencyCode: 'EUR',
          createdAt: new Date('2026-11-09T10:20:00Z'),
          waivedAt: null,
          waivedByLabel: null,
        },
      ]

      mockDeliveryDomainService.getByIdOrThrowWithQuote.mockResolvedValue({
        pickupLocation: null,
        dropoffLocation: null,
        delivery: mockActiveDelivery as any,
        quote: null as any,
      })
      mockDeliveryDomainService.getOfferViews.mockResolvedValue(new Map())
      mockDeliveryDomainService.getWaitCharges.mockResolvedValue(mockWaitCharges)

      const dto = await controller.getDelivery(mockDeliveryId, viewingAdmin)

      expect(mockDeliveryDomainService.getWaitCharges).toHaveBeenCalledWith(mockDeliveryId)
      expect(dto.waitCharges).toEqual(mockWaitCharges)
    })

    // Row 253: cancelled delivery answer carries every payment and charge, including earlier reassign/split items.
    it('loads and attaches all payments and charges for a cancelled delivery, including reassign awards and split leg charges (Row 253)', async () => {
      const cancelledAt = new Date('2026-12-13T11:00:00Z')
      const settledAt = new Date('2026-12-13T10:30:00Z')
      const mockCancelledDelivery = {
        id: mockDeliveryId,
        cancelledAt,
        status: EnumDeliveryStatus.CANCELED,
      }
      const payments = [
        {
          reason: EnumCourierCompensationReason.REASSIGNMENT,
          amount: 400,
          currencyCode: 'EUR',
          courierId: 'courier-1',
          courierName: 'Nikos K',
          settledAt,
          createdAt: new Date('2026-12-13T10:15:00Z'),
          withoutWeather: false,
        },
        {
          reason: EnumCourierCompensationReason.CANCELLATION,
          amount: 550,
          currencyCode: 'EUR',
          courierId: 'courier-2',
          courierName: 'Maria P',
          settledAt: null,
          createdAt: new Date('2026-12-13T11:00:02Z'),
          withoutWeather: true,
        },
      ]
      const charges = [
        {
          id: 'charge-1',
          reason: EnumPartnerChargeReason.SPLIT_LEG,
          amount: 250,
          currencyCode: 'EUR',
          createdAt: new Date('2026-12-13T10:20:00Z'),
          waivedAt: null,
          waivedCause: null,
          waivedByLabel: null,
          waiveReason: null,
          bill: null,
        },
        {
          id: 'charge-2',
          reason: EnumPartnerChargeReason.CANCELLATION,
          amount: 700,
          currencyCode: 'EUR',
          createdAt: new Date('2026-12-13T11:00:03Z'),
          waivedAt: null,
          waivedCause: null,
          waivedByLabel: null,
          waiveReason: null,
          bill: null,
        },
      ]

      mockDeliveryDomainService.getByIdOrThrowWithQuote.mockResolvedValue({
        pickupLocation: null,
        dropoffLocation: null,
        delivery: mockCancelledDelivery as any,
        quote: null as any,
      })
      mockDeliveryDomainService.getOfferViews.mockResolvedValue(new Map())
      mockDeliveryDomainService.getPartnerCharge.mockResolvedValue(null)
      mockDeliveryDomainService.getPaymentsAndCharges.mockResolvedValue({ payments, charges })

      const dto = await controller.getDelivery(mockDeliveryId, viewingAdmin)

      expect(mockDeliveryDomainService.getPaymentsAndCharges).toHaveBeenCalledTimes(1)
      expect(mockDeliveryDomainService.getPaymentsAndCharges).toHaveBeenCalledWith(mockDeliveryId)
      expect(dto.payments).toEqual(payments)
      expect(dto.charges).toEqual(charges.map((charge) => ({ ...charge, putBackRefusal: 'CHARGE_NOT_WAIVED' })))
    })

    it('returns empty payments and charges arrays (distinct from undefined) for a cancelled delivery where no money moved (Row 253)', async () => {
      mockDeliveryDomainService.getByIdOrThrowWithQuote.mockResolvedValue({
        pickupLocation: null,
        dropoffLocation: null,
        delivery: {
          id: mockDeliveryId,
          cancelledAt: new Date('2026-12-13T11:00:00Z'),
          status: EnumDeliveryStatus.CANCELED,
        } as any,
        quote: null as any,
      })
      mockDeliveryDomainService.getOfferViews.mockResolvedValue(new Map())
      mockDeliveryDomainService.getPartnerCharge.mockResolvedValue(null)
      mockDeliveryDomainService.getPaymentsAndCharges.mockResolvedValue({ payments: [], charges: [] })

      const dto = await controller.getDelivery(mockDeliveryId, viewingAdmin)

      expect(mockDeliveryDomainService.getPaymentsAndCharges).toHaveBeenCalledWith(mockDeliveryId)
      expect(dto.payments).toEqual([])
      expect(dto.charges).toEqual([])
    })

    it('does not call getPaymentsAndCharges and leaves payments and charges undefined on a non-cancelled delivery (Row 253 ruling)', async () => {
      mockDeliveryDomainService.getByIdOrThrowWithQuote.mockResolvedValue({
        pickupLocation: null,
        dropoffLocation: null,
        delivery: {
          id: mockDeliveryId,
          cancelledAt: null,
          status: EnumDeliveryStatus.ACCEPTED,
        } as any,
        quote: null as any,
      })
      mockDeliveryDomainService.getOfferViews.mockResolvedValue(new Map())

      const dto = await controller.getDelivery(mockDeliveryId, viewingAdmin)

      expect(mockDeliveryDomainService.getPaymentsAndCharges).not.toHaveBeenCalled()
      expect(dto.payments).toBeUndefined()
      expect(dto.charges).toBeUndefined()
    })

    // Spec 0110 (AC-15): dispatcher gets no id, waiveReason, bill or putBackRefusal on a charge, key by key.
    it('AC-15: dispatcher delivery answer strips id, waiveReason, bill and putBackRefusal from charges while keeping waivedAt and waivedByLabel', async () => {
      jest.useFakeTimers()
      jest.setSystemTime(new Date('2026-12-20T12:00:00Z'))
      try {
        const viewingDispatcher = new UserEntity({ id: 'viewing-dispatcher', role: [EnumUserRole.DISPATCHER] } as any)
        const adminWithRole = new UserEntity({ id: 'viewing-admin', role: [EnumUserRole.ADMIN] } as any)

        const mockDelivery = {
          id: mockDeliveryId,
          cancelledAt: new Date('2026-12-13T11:00:00Z'),
          cancelledBy: EnumCancelledBy.RESTAURANT,
          status: EnumDeliveryStatus.CANCELED,
        }
        const waivedAt = new Date('2026-12-15T09:00:00Z')
        const bill = { id: 'bill-7', reference: 'INV-7', createdAt: new Date('2026-12-14T10:00:00Z'), month: '2026-12' }
        const rawCharges = [
          {
            id: 'charge-waived',
            reason: EnumPartnerChargeReason.CANCELLATION,
            amount: 420,
            currencyCode: 'EUR',
            createdAt: new Date('2026-12-13T11:00:05Z'),
            waivedAt,
            waivedCause: EnumChargeWaivedCause.ADMIN,
            waivedByLabel: 'Eleni (eleni@coop.gr)',
            waiveReason: 'Private admin note about the restaurant',
            bill: null,
          },
          {
            id: 'charge-billed',
            reason: EnumPartnerChargeReason.WAITING,
            amount: 150,
            currencyCode: 'EUR',
            createdAt: new Date('2026-12-13T10:50:00Z'),
            waivedAt: null,
            waivedCause: null,
            waivedByLabel: null,
            waiveReason: null,
            bill,
          },
        ]
        const rawWaitCharges = [
          {
            amount: 150,
            currencyCode: 'EUR',
            createdAt: new Date('2026-12-13T10:50:00Z'),
            waivedAt,
            waivedByLabel: 'Eleni (eleni@coop.gr)',
          },
        ]

        mockDeliveryDomainService.getByIdOrThrowWithQuote.mockResolvedValue({ delivery: mockDelivery, quote: null } as any)
        mockDeliveryDomainService.getOfferViews.mockResolvedValue(new Map())
        mockDeliveryDomainService.getPartnerCharge.mockResolvedValue(null)
        mockDeliveryDomainService.getWaitCharges.mockResolvedValue(rawWaitCharges)
        mockDeliveryDomainService.getPaymentsAndCharges.mockResolvedValue({ payments: [], charges: rawCharges })

        const dispatcherDto = await controller.getDelivery(mockDeliveryId, viewingDispatcher)
        expect(dispatcherDto.cancelledBy).toBe(EnumCancelledBy.RESTAURANT)
        expect(dispatcherDto.partnerCharge).toBeNull()
        expect(dispatcherDto.waitCharges).toEqual(rawWaitCharges)
        expect(dispatcherDto.charges).toHaveLength(2)

        // Key-by-key verification: dispatcher charges have ONLY these 7 keys (waivedCause names nobody, row 420).
        const expectedDispatcherKeys = [
          'amount',
          'createdAt',
          'currencyCode',
          'reason',
          'waivedAt',
          'waivedByLabel',
          'waivedCause',
        ]
        for (const ch of dispatcherDto.charges!) {
          expect(Object.keys(ch).sort()).toEqual(expectedDispatcherKeys)
          expect('id' in ch).toBe(false)
          expect('waiveReason' in ch).toBe(false)
          expect('bill' in ch).toBe(false)
          expect('putBackRefusal' in ch).toBe(false)
        }
        expect(JSON.stringify(dispatcherDto)).not.toContain('Private admin note about the restaurant')
        expect(JSON.stringify(dispatcherDto)).not.toContain('charge-waived')
        expect(JSON.stringify(dispatcherDto)).not.toContain('bill-7')

        // Admin receives all 11 keys including waivedCause and computed putBackRefusal.
        const adminDto = await controller.getDelivery(mockDeliveryId, adminWithRole)
        expect(adminDto.charges).toEqual([
          { ...rawCharges[0], putBackRefusal: null },
          { ...rawCharges[1], putBackRefusal: 'CHARGE_NOT_WAIVED' },
        ])
      } finally {
        jest.useRealTimers()
      }
    })

    // Spec 0110 (AC-15) & Row 420 (finding 1): chargeFor builds the dispatcher's object from an explicit allow list,
    // so any new field added to the service's charge shape later cannot silently leak to dispatchers.
    it('AC-15: dispatcher charge holds only the 7 allowed fields even when the service returns an extra unknown field, while admin still gets admin fields', async () => {
      jest.useFakeTimers()
      jest.setSystemTime(new Date('2026-12-20T12:00:00Z'))
      try {
        const viewingDispatcher = new UserEntity({ id: 'viewing-dispatcher', role: [EnumUserRole.DISPATCHER] } as any)
        const adminWithRole = new UserEntity({ id: 'viewing-admin', role: [EnumUserRole.ADMIN] } as any)

        const createdAt = new Date('2026-12-13T11:00:05Z')
        const waivedAt = new Date('2026-12-15T09:00:00Z')
        const bill = { id: 'bill-9', reference: 'INV-9', createdAt: new Date('2026-12-14T10:00:00Z'), month: '2026-12' }
        const mockDelivery = {
          id: mockDeliveryId,
          cancelledAt: new Date('2026-12-13T11:00:00Z'),
          cancelledBy: EnumCancelledBy.RESTAURANT,
          status: EnumDeliveryStatus.CANCELED,
        }

        // Cast as any to simulate a future select adding extra internal fields to the charge row.
        const chargeWithExtraField = {
          id: 'charge-extra',
          reason: EnumPartnerChargeReason.CANCELLATION,
          amount: 420,
          currencyCode: 'EUR',
          createdAt,
          waivedAt,
          waivedCause: EnumChargeWaivedCause.ADMIN,
          waivedByLabel: 'Eleni (eleni@coop.gr)',
          waiveReason: 'Admin waiver reason',
          bill,
          waivedByUserId: 'admin-42',
          unexpectedInternalField: 'do-not-leak',
        } as any

        mockDeliveryDomainService.getByIdOrThrowWithQuote.mockResolvedValue({ delivery: mockDelivery, quote: null } as any)
        mockDeliveryDomainService.getOfferViews.mockResolvedValue(new Map())
        mockDeliveryDomainService.getPartnerCharge.mockResolvedValue(null)
        mockDeliveryDomainService.getWaitCharges.mockResolvedValue([])
        mockDeliveryDomainService.getPaymentsAndCharges.mockResolvedValue({
          payments: [],
          charges: [chargeWithExtraField],
        })

        const dispatcherDto = await controller.getDelivery(mockDeliveryId, viewingDispatcher)
        expect(dispatcherDto.charges).toHaveLength(1)
        const dispatcherCharge = dispatcherDto.charges![0]!
        expect(Object.keys(dispatcherCharge).sort()).toEqual([
          'amount',
          'createdAt',
          'currencyCode',
          'reason',
          'waivedAt',
          'waivedByLabel',
          'waivedCause',
        ])
        expect(dispatcherCharge).toEqual({
          reason: EnumPartnerChargeReason.CANCELLATION,
          amount: 420,
          currencyCode: 'EUR',
          createdAt,
          waivedAt,
          waivedCause: EnumChargeWaivedCause.ADMIN,
          waivedByLabel: 'Eleni (eleni@coop.gr)',
        })
        expect(JSON.stringify(dispatcherDto)).not.toContain('admin-42')
        expect(JSON.stringify(dispatcherDto)).not.toContain('do-not-leak')

        // Admin still receives id, waiveReason, bill and putBackRefusal alongside the 7 shared fields.
        const adminDto = await controller.getDelivery(mockDeliveryId, adminWithRole)
        expect(adminDto.charges).toEqual([
          {
            reason: EnumPartnerChargeReason.CANCELLATION,
            amount: 420,
            currencyCode: 'EUR',
            createdAt,
            waivedAt,
            waivedCause: EnumChargeWaivedCause.ADMIN,
            waivedByLabel: 'Eleni (eleni@coop.gr)',
            id: 'charge-extra',
            waiveReason: 'Admin waiver reason',
            bill,
            putBackRefusal: null,
          },
        ])
      } finally {
        jest.useRealTimers()
      }
    })

    // Row 420 (finding 1): GET delivery sends waivedCause on each charge to admins AND dispatchers for
    // LEG_ENDED, ADMIN, CORRECTION and null; a dispatcher still gets no id, waiveReason, bill or putBackRefusal.
    it('Row 420 (finding 1): sends waivedCause for LEG_ENDED, ADMIN, CORRECTION and null to both admin and dispatcher while keeping admin-only fields off the dispatcher answer', async () => {
      jest.useFakeTimers()
      jest.setSystemTime(new Date('2026-12-20T12:00:00Z'))
      try {
        const viewingDispatcher = new UserEntity({ id: 'viewing-dispatcher', role: [EnumUserRole.DISPATCHER] } as any)
        const adminWithRole = new UserEntity({ id: 'viewing-admin', role: [EnumUserRole.ADMIN] } as any)
        const mockDelivery = {
          id: mockDeliveryId,
          cancelledAt: new Date('2026-12-18T11:00:00Z'),
          cancelledBy: EnumCancelledBy.RESTAURANT,
          status: EnumDeliveryStatus.CANCELED,
        }
        const waivedAt = new Date('2026-12-18T11:05:00Z')
        const bill = { id: 'bill-420', reference: 'INV-420', createdAt: new Date('2026-12-19T10:00:00Z'), month: '2026-12' }
        const rawCharges = [
          {
            id: 'charge-leg-ended',
            reason: EnumPartnerChargeReason.SPLIT_LEG,
            amount: 420,
            currencyCode: 'EUR',
            createdAt: new Date('2026-12-18T10:00:00Z'),
            waivedAt,
            waivedCause: EnumChargeWaivedCause.LEG_ENDED,
            waivedByLabel: null,
            waiveReason: null,
            bill: null,
          },
          {
            id: 'charge-admin',
            reason: EnumPartnerChargeReason.WAITING,
            amount: 150,
            currencyCode: 'EUR',
            createdAt: new Date('2026-12-18T10:15:00Z'),
            waivedAt,
            waivedCause: EnumChargeWaivedCause.ADMIN,
            waivedByLabel: 'Eleni (eleni@coop.gr)',
            waiveReason: 'Admin goodwill note',
            bill: null,
          },
          {
            id: 'charge-correction',
            reason: EnumPartnerChargeReason.CANCELLATION,
            amount: 500,
            currencyCode: 'EUR',
            createdAt: new Date('2026-12-18T10:30:00Z'),
            waivedAt,
            waivedCause: EnumChargeWaivedCause.CORRECTION,
            waivedByLabel: 'Nikos (nikos@coop.gr)',
            waiveReason: 'Corrected who cancelled',
            bill: null,
          },
          {
            id: 'charge-counting',
            reason: EnumPartnerChargeReason.REMOVAL,
            amount: 350,
            currencyCode: 'EUR',
            createdAt: new Date('2026-12-18T10:45:00Z'),
            waivedAt: null,
            waivedCause: null,
            waivedByLabel: null,
            waiveReason: null,
            bill,
          },
        ]

        mockDeliveryDomainService.getByIdOrThrowWithQuote.mockResolvedValue({ delivery: mockDelivery, quote: null } as any)
        mockDeliveryDomainService.getOfferViews.mockResolvedValue(new Map())
        mockDeliveryDomainService.getPartnerCharge.mockResolvedValue(null)
        mockDeliveryDomainService.getWaitCharges.mockResolvedValue([])
        mockDeliveryDomainService.getPaymentsAndCharges.mockResolvedValue({ payments: [], charges: rawCharges })

        const expectedCauses = [
          EnumChargeWaivedCause.LEG_ENDED,
          EnumChargeWaivedCause.ADMIN,
          EnumChargeWaivedCause.CORRECTION,
          null,
        ]

        // Admin receives every charge with its waivedCause plus admin-only fields and putBackRefusal.
        const adminDto = await controller.getDelivery(mockDeliveryId, adminWithRole)
        expect(adminDto.charges).toHaveLength(4)
        expect(adminDto.charges!.map((c) => c.waivedCause)).toEqual(expectedCauses)
        expect(adminDto.charges).toEqual([
          { ...rawCharges[0], putBackRefusal: null },
          { ...rawCharges[1], putBackRefusal: null },
          { ...rawCharges[2], putBackRefusal: null },
          { ...rawCharges[3], putBackRefusal: 'CHARGE_NOT_WAIVED' },
        ])

        // Dispatcher receives every charge with its waivedCause, and NONE of id, waiveReason, bill or putBackRefusal.
        const dispatcherDto = await controller.getDelivery(mockDeliveryId, viewingDispatcher)
        expect(dispatcherDto.charges).toHaveLength(4)
        expect(dispatcherDto.charges!.map((c) => c.waivedCause)).toEqual(expectedCauses)
        const allowedKeys = [
          'amount',
          'createdAt',
          'currencyCode',
          'reason',
          'waivedAt',
          'waivedByLabel',
          'waivedCause',
        ]
        for (const ch of dispatcherDto.charges!) {
          expect(Object.keys(ch).sort()).toEqual(allowedKeys)
          expect('id' in ch).toBe(false)
          expect('waiveReason' in ch).toBe(false)
          expect('bill' in ch).toBe(false)
          expect('putBackRefusal' in ch).toBe(false)
        }
        const sentToDispatcher = JSON.stringify(dispatcherDto)
        for (const secret of [
          'charge-leg-ended',
          'charge-admin',
          'charge-correction',
          'charge-counting',
          'Admin goodwill note',
          'Corrected who cancelled',
          'bill-420',
          'INV-420',
        ]) {
          expect(sentToDispatcher).not.toContain(secret)
        }
      } finally {
        jest.useRealTimers()
      }
    })
  })

  describe('the two addresses on the delivery page (row 364)', () => {
    const pickupLocation = {
      id: 'loc-pickup',
      street: 'Ιάσονος',
      houseNumber: '12',
      addressLine1: null,
      addressLine2: null,
      formattedAddress: 'Ιάσονος 12, Βόλος, GR',
      area: null,
      city: 'Βόλος',
      zipCode: '38221',
    }
    const dropoffLocation = {
      id: 'loc-dropoff',
      street: 'Κουμουνδούρου',
      houseNumber: '20',
      addressLine1: 'Κουμουνδούρου 20',
      addressLine2: 'δίπλα στο φαρμακείο',
      formattedAddress: 'Κουμουνδούρου 20, Βόλος 382 21',
      area: 'Μεταμόρφωση',
      city: 'Βόλος',
      zipCode: '38221',
    }

    async function getWith(places: { pickup: unknown; dropoff: unknown; customerErasedAt?: Date | null }) {
      mockDeliveryDomainService.getByIdOrThrowWithQuote.mockResolvedValue({
        pickupLocation: places.pickup,
        dropoffLocation: places.dropoff,
        delivery: {
          id: mockDeliveryId,
          cancelledAt: null,
          status: EnumDeliveryStatus.ACCEPTED,
          customerErasedAt: places.customerErasedAt ?? null,
        },
        quote: null,
      } as any)
      mockDeliveryDomainService.getOfferViews.mockResolvedValue(new Map())
      return controller.getDelivery(mockDeliveryId, viewingAdmin)
    }

    it('answers each place on one line, each in its own field', async () => {
      const dto = await getWith({ pickup: pickupLocation, dropoff: dropoffLocation })

      expect(dto.pickupAddress).toBe('Ιάσονος 12, Βόλος')
      expect(dto.dropoffAddress).toBe('Κουμουνδούρου 20, δίπλα στο φαρμακείο, Μεταμόρφωση, Βόλος')
    })

    it('answers null, not a missing field, for a place nothing is known about', async () => {
      const unknown = { street: null, houseNumber: null, addressLine1: null, addressLine2: null }
      const nothing = { ...unknown, formattedAddress: '', area: null, city: null }
      const dto = await getWith({ pickup: nothing, dropoff: nothing })

      expect(dto.pickupAddress).toBeNull()
      expect(dto.dropoffAddress).toBeNull()
    })

    it('sends no part of the place once the customer is erased, and keeps the pickup', async () => {
      // What an erased place still holds is the area and the town (spec 0078). The street is left in here as well, so
      // the test does not lean on the eraser having run over the place too.
      const dto = await getWith({
        pickup: pickupLocation,
        dropoff: dropoffLocation,
        customerErasedAt: new Date('2026-12-20T02:00:00Z'),
      })

      expect(dto.dropoffAddress).toBeNull()
      expect(dto.pickupAddress).toBe('Ιάσονος 12, Βόλος')
      const sent = JSON.stringify(dto)
      for (const part of ['Κουμουνδούρου', 'φαρμακείο', 'Μεταμόρφωση']) expect(sent).not.toContain(part)
    })

    it('the list of deliveries carries neither address, even when its rows hold the places', async () => {
      mockDeliveryDomainService.getMany.mockResolvedValue({
        data: [{ id: 'del-1', status: EnumDeliveryStatus.ACCEPTED, pickupLocation, dropoffLocation } as any],
      } as any)
      mockDeliveryDomainService.getOfferViews.mockResolvedValue(new Map())

      const result = await controller.getDeliveries({})

      // As sent: a field left undefined is not in the JSON.
      const [row] = JSON.parse(JSON.stringify(result)).data
      expect(row.id).toBe('del-1')
      expect(row).not.toHaveProperty('pickupAddress')
      expect(row).not.toHaveProperty('dropoffAddress')
      expect(JSON.stringify(row)).not.toContain('Κουμουνδούρου')
    })
  })

  describe('submitOrderEvent (Row 253)', () => {
    const mockAdmin = { id: 'admin-1', email: 'dispatch@coop.gr' } as any

    test('forwards reason on CANCELED and leaves payments and charges undefined on the returned DTO', async () => {
      const cancelledDelivery = {
        id: mockDeliveryId,
        status: EnumDeliveryStatus.CANCELED,
        cancelledAt: new Date('2026-12-13T11:05:00Z'),
      }
      mockDeliveryDomainService.submitDeliveryEvent.mockResolvedValue(cancelledDelivery as any)

      const input = {
        deliveryId: mockDeliveryId,
        eventType: EnumDeliveryEventType.CANCELED,
        cancelledBy: EnumCancelledBy.RESTAURANT,
        reason: 'Kitchen closed early',
      }

      const dto = await controller.submitOrderEvent(mockDeliveryId, input, mockAdmin)

      expect(mockDeliveryDomainService.submitDeliveryEvent).toHaveBeenCalledWith(input, undefined, mockAdmin)
      expect(mockDeliveryDomainService.getPaymentsAndCharges).not.toHaveBeenCalled()
      expect(dto.payments).toBeUndefined()
      expect(dto.charges).toBeUndefined()
    })
  })

  describe('finishForRider (Spec 0055, AC-1, AC-5, AC-8)', () => {
    const mockAdmin = {
      id: 'admin-user-1',
      firstName: 'Nikos',
      lastName: 'Dispatch',
      email: 'nikos@coop.gr',
    } as any

    test('finishForRider is for admins and dispatchers (spec 0108, AC-1)', () => {
      const roles = Reflect.getMetadata(ROLES_KEY, controller.finishForRider)
      expect(roles).toEqual([EnumUserRole.ADMIN, EnumUserRole.DISPATCHER])
    })

    test('finishForRider is routed at POST ":id/finish-for-rider"', () => {
      const path = Reflect.getMetadata(PATH_METADATA, controller.finishForRider)
      const method = Reflect.getMetadata(METHOD_METADATA, controller.finishForRider)
      expect(path).toBe(':id/finish-for-rider')
      expect(method).toBe(RequestMethod.POST)
    })

    test('converts deliveredAt ISO string to a Date, forwards reason, setRiderOffline and admin, and wraps the result in DeliveryAdminDto', async () => {
      const finishedDelivery = {
        id: mockDeliveryId,
        status: EnumDeliveryStatus.DROPPED_OFF,
        courierId: 'courier-1',
        dropoffReadyAt: new Date('2026-12-01T18:30:00.000Z'),
      }
      mockDeliveryDomainService.finishForRider.mockResolvedValue(finishedDelivery as any)

      const dto = await controller.finishForRider(
        mockDeliveryId,
        {
          reason: 'Phone died after drop off',
          deliveredAt: '2026-12-01T20:30:00+02:00',
          setRiderOffline: true,
        },
        mockAdmin
      )

      expect(mockDeliveryDomainService.finishForRider).toHaveBeenCalledTimes(1)
      const [calledId, calledInput, calledAdmin] = mockDeliveryDomainService.finishForRider.mock.calls[0]!
      expect(calledId).toBe(mockDeliveryId)
      expect(calledInput.reason).toBe('Phone died after drop off')
      expect(calledInput.deliveredAt).toBeInstanceOf(Date)
      expect(calledInput.deliveredAt.toISOString()).toBe('2026-12-01T18:30:00.000Z')
      expect(calledInput.setRiderOffline).toBe(true)
      expect(calledAdmin).toBe(mockAdmin)
      expect(dto.id).toBe(mockDeliveryId)
      expect(dto.status).toBe(EnumDeliveryStatus.DROPPED_OFF)
    })

    test('propagates errors from finishForRider without swallowing them', async () => {
      mockDeliveryDomainService.finishForRider.mockRejectedValueOnce(new NotFoundException('Delivery not found'))

      await expect(
        controller.finishForRider(
          'del-missing',
          {
            reason: 'Phone died',
            deliveredAt: '2026-12-01T18:30:00Z',
          },
          mockAdmin
        )
      ).rejects.toThrow(NotFoundException)
    })
  })

  describe('withdrawOffer (Spec 0058, AC-1, AC-6)', () => {
    const mockAdmin = {
      id: 'admin-user-1',
      email: 'nikos@coop.gr',
      username: 'nikos',
    } as any

    test('withdrawOffer is for admins and dispatchers (spec 0108, AC-1)', () => {
      const roles = Reflect.getMetadata(ROLES_KEY, controller.withdrawOffer)
      expect(roles).toEqual([EnumUserRole.ADMIN, EnumUserRole.DISPATCHER])
    })

    test('withdrawOffer is routed at POST ":id/withdraw-offer"', () => {
      const path = Reflect.getMetadata(PATH_METADATA, controller.withdrawOffer)
      const method = Reflect.getMetadata(METHOD_METADATA, controller.withdrawOffer)
      expect(path).toBe(':id/withdraw-offer')
      expect(method).toBe(RequestMethod.POST)
    })

    test('converts ISO offeredAt to a Date, forwards courierId, reason and admin, and wraps the result in DeliveryAdminDto', async () => {
      const afterWithdraw = {
        id: mockDeliveryId,
        status: EnumDeliveryStatus.ASSIGNING_COURIER,
        matchedCourierId: null,
        offeredAt: null,
      }
      mockDeliveryDomainService.withdrawOffer.mockResolvedValue({
        delivery: afterWithdraw as any,
        riderSetOffline: false,
      })

      const dto = await controller.withdrawOffer(
        mockDeliveryId,
        {
          courierId: 'courier-42',
          offeredAt: '2026-12-01T20:30:00+02:00',
          reason: 'Phone died',
        },
        mockAdmin
      )

      expect(mockDeliveryDomainService.withdrawOffer).toHaveBeenCalledTimes(1)
      const [calledId, calledInput, calledAdmin] = mockDeliveryDomainService.withdrawOffer.mock.calls[0]!
      expect(calledId).toBe(mockDeliveryId)
      expect(calledInput.courierId).toBe('courier-42')
      expect(calledInput.offeredAt).toBeInstanceOf(Date)
      expect(calledInput.offeredAt?.toISOString()).toBe('2026-12-01T18:30:00.000Z')
      expect(calledInput.reason).toBe('Phone died')
      expect(calledInput.setRiderOffline).toBe(false)
      expect(calledAdmin).toBe(mockAdmin)
      expect(dto.id).toBe(mockDeliveryId)
      expect(dto.status).toBe(EnumDeliveryStatus.ASSIGNING_COURIER)
      expect(dto.riderSetOffline).toBe(false)
    })

    test('passes explicit null offeredAt through as null (never coerced to epoch Date)', async () => {
      mockDeliveryDomainService.withdrawOffer.mockResolvedValue({
        delivery: {
          id: mockDeliveryId,
          status: EnumDeliveryStatus.ASSIGNING_COURIER,
        } as any,
        riderSetOffline: false,
      })

      await controller.withdrawOffer(
        mockDeliveryId,
        {
          courierId: 'courier-42',
          offeredAt: null,
        },
        mockAdmin
      )

      const [, calledInput] = mockDeliveryDomainService.withdrawOffer.mock.calls[0]!
      expect(calledInput.offeredAt).toBeNull()
    })

    test('propagates ConflictException(OFFER_NOT_OPEN_SENTENCE) and DeliveryNotFoundException without swallowing them', async () => {
      mockDeliveryDomainService.withdrawOffer.mockRejectedValueOnce(new ConflictException(OFFER_NOT_OPEN_SENTENCE))
      await expect(
        controller.withdrawOffer(
          mockDeliveryId,
          { courierId: 'courier-42', offeredAt: '2026-12-01T18:30:00Z' },
          mockAdmin
        )
      ).rejects.toThrow(ConflictException)

      // Project's 404 (ApiException with code DELIVERY_NOT_FOUND), not Nest's NotFoundException.
      mockDeliveryDomainService.withdrawOffer.mockRejectedValueOnce(new DeliveryNotFoundException('Delivery not found'))
      const notFoundErr = await controller
        .withdrawOffer('del-missing', { courierId: 'courier-42', offeredAt: '2026-12-01T18:30:00Z' }, mockAdmin)
        .catch((err) => err)

      expect(notFoundErr).toBeInstanceOf(DeliveryNotFoundException)
      expect(notFoundErr).toBeInstanceOf(ApiException)
      expect(notFoundErr.code).toBe(ErrorCode.DELIVERY_NOT_FOUND)
      expect(notFoundErr.getStatus()).toBe(404)
    })
  })

  // Row 268: an admin's display name is sent beside their email when they report a product, and handledBy carries it.
  describe('row 268: the acting admin\'s display name', () => {
    const report = {
      id: 'rep-9',
      deliveryId: mockDeliveryId,
      kind: 'WRONG_ITEM',
      source: 'ADMIN',
      reporterUserId: 'admin-maria',
      itemName: 'Salad',
      note: null,
      resolvedAt: null,
      resolvedByUserId: null,
      resolution: null,
      createdAt: new Date('2026-11-09T08:00:00.000Z'),
    }
    const admin = (displayName: string | null) =>
      new UserEntity({ id: 'admin-maria', email: 'maria@coop.gr', username: 'maria', displayName } as any)
    const withReports = () => {
      const productReportDomainService = { report: jest.fn().mockResolvedValue(report) }
      mockDeliveryDomainService.getByIdOrThrow.mockResolvedValue({ id: mockDeliveryId } as any)
      return new DeliveryAdminRestApiController(
        mockDeliveryDomainService,
        mockDeliveryEventDomainService,
        mockDeliveryIssueDomainService,
        productReportDomainService as any,
        {} as any
      )
    }

    test('POST product report answers reporterName (the signed in admin\'s name) beside reporterEmail', async () => {
      const dto = await withReports().reportProduct(mockDeliveryId, { kind: 'WRONG_ITEM' } as any, admin('Maria'))

      expect(dto.reporterEmail).toBe('maria@coop.gr')
      expect(dto.reporterName).toBe('Maria')
    })

    test('POST product report: no name set, reporterName null', async () => {
      const dto = await withReports().reportProduct(mockDeliveryId, { kind: 'WRONG_ITEM' } as any, admin(null))

      expect(dto.reporterName).toBeNull()
    })

    test('markDeliveryIssueHandled answers handledBy with the admin\'s display name', async () => {
      mockDeliveryIssueDomainService.markHandled.mockResolvedValue({
        id: 'issue-2',
        deliveryId: mockDeliveryId,
        courierId: 'courier-1',
        reason: EnumDeliveryIssueReason.WRONG_ADDRESS,
        note: null,
        textErasedAt: null,
        createdAt: new Date('2026-10-27T08:00:00.000Z'),
        handledAt: new Date('2026-11-09T14:00:00.000Z'),
        handledByUserId: 'admin-maria',
        handledBy: { id: 'admin-maria', email: 'maria@coop.gr', username: 'maria', displayName: 'Maria' },
        courier: { firstName: 'Nikos', lastName: 'Papastamou' },
      })

      const dto = await controller.markDeliveryIssueHandled(mockDeliveryId, 'issue-2', { id: 'admin-maria' } as any)

      expect(dto.handledBy).toEqual({ id: 'admin-maria', email: 'maria@coop.gr', username: 'maria', displayName: 'Maria' })
    })
  })

  // Spec 0079 (AC-12): an order's messages to its restaurant's own system, in sequence, admins only.
  describe('getDeliveryWebhookMessages (spec 0079, AC-12)', () => {
    const message = (sequence: number, status: string) => ({
      id: `msg-${sequence}`,
      deliveryId: mockDeliveryId,
      partnerId: 'partner-1',
      sequence,
      eventType: EnumDeliveryEventType.ACCEPTED,
      oldStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
      newStatus: EnumDeliveryStatus.ACCEPTED,
      occurredAt: new Date('2026-12-17T10:00:00Z'),
      status,
      tries: sequence,
      nextTryAt: new Date('2026-12-17T10:00:00Z'),
      lastTryAt: null,
      lastAnswer: status === 'GIVEN_UP' ? 'HTTP 500' : null,
      deliveredAt: status === 'DELIVERED' ? new Date('2026-12-17T10:00:02Z') : null,
      givenUpAt: status === 'GIVEN_UP' ? new Date('2026-12-17T10:17:30Z') : null,
      resentAt: null,
      resentByUserId: null,
      createdAt: new Date('2026-12-17T10:00:00Z'),
    })

    test('lists the rows the service read, in its order, with event, status, tries, last answer and times', async () => {
      mockDeliveryDomainService.getById.mockResolvedValue({ id: mockDeliveryId } as any)
      mockPartnerWebhookAdminService.messagesOfDelivery.mockResolvedValue([message(1, 'DELIVERED'), message(2, 'GIVEN_UP')])

      const result = await controller.getDeliveryWebhookMessages(mockDeliveryId)

      expect(mockPartnerWebhookAdminService.messagesOfDelivery).toHaveBeenCalledWith(mockDeliveryId)
      expect(result.map((row) => row.sequence)).toEqual([1, 2])
      expect({ ...result[1] }).toEqual({
        id: 'msg-2',
        deliveryId: mockDeliveryId,
        sequence: 2,
        eventType: EnumDeliveryEventType.ACCEPTED,
        oldStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
        newStatus: EnumDeliveryStatus.ACCEPTED,
        status: 'GIVEN_UP',
        tries: 2,
        lastAnswer: 'HTTP 500',
        // Row 387: "HTTP 500" reads the same in both languages, so it has no code.
        lastAnswerCode: null,
        lastAnswerParams: null,
        occurredAt: new Date('2026-12-17T10:00:00Z'),
        deliveredAt: null,
        givenUpAt: new Date('2026-12-17T10:17:30Z'),
        resentAt: null,
      })
    })

    test('row 387: a fixed reason is sent unchanged, with its code and values beside it', async () => {
      mockDeliveryDomainService.getById.mockResolvedValue({ id: mockDeliveryId } as any)
      mockPartnerWebhookAdminService.messagesOfDelivery.mockResolvedValue([
        { ...message(1, 'GIVEN_UP'), lastAnswer: 'no answer in 8 s' },
      ])

      const [row] = await controller.getDeliveryWebhookMessages(mockDeliveryId)

      expect(row).toMatchObject({
        lastAnswer: 'no answer in 8 s',
        lastAnswerCode: 'WEBHOOK_NO_ANSWER',
        lastAnswerParams: { seconds: 8 },
      })
    })

    test('an unknown order answers 404 and reads no message', async () => {
      mockDeliveryDomainService.getById.mockResolvedValue(null)

      await expect(controller.getDeliveryWebhookMessages('nope')).rejects.toBeInstanceOf(DeliveryNotFoundException)
      expect(mockPartnerWebhookAdminService.messagesOfDelivery).not.toHaveBeenCalled()
    })

    test('is for admins only, a GET at :deliveryId/webhook-messages', () => {
      expect(Reflect.getMetadata(ROLES_KEY, controller.getDeliveryWebhookMessages)).toEqual([EnumUserRole.ADMIN])
      expect(Reflect.getMetadata(PATH_METADATA, controller.getDeliveryWebhookMessages)).toBe(':deliveryId/webhook-messages')
      expect(Reflect.getMetadata(METHOD_METADATA, controller.getDeliveryWebhookMessages)).toBe(RequestMethod.GET)
    })
  })
})

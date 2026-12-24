import { CourierCourierRestApiController } from './courier.courier.rest-api.controller'
import { CourierDomainService } from '../../../domains/courier/courier.domain.service'
import { DeliveryEventService } from 'src/services/delivery-event/delivery-event.service'
import { CourierEntity } from 'src/domains/courier/entities/courier.entity'
import { PATH_METADATA } from '@nestjs/common/constants'
import { EnumCourierDeliverySetting, EnumCourierStatus, EnumCourierStatusChangeCause, EnumUserRole } from '@prisma/types'
import { ROLES_KEY } from 'src/decorators/roles.decorator'
import { METHOD_METADATA } from '@nestjs/common/constants'
import { ConflictException, RequestMethod } from '@nestjs/common'
import { CourierRepository } from 'src/persistence/repositories/courier.repository'
import { EnumCourierAccountChangeKind } from '@prisma/types'
import { CourierAccountService } from 'src/services/courier-account/courier-account.service'
import { UserDomainService } from 'src/domains/user/user.domain.service'
import { LanguageDto } from 'src/rest-api/common/dtos/language.dto'
import {
  CourierAccountChangeCourierDto,
  EmergencyContactCourierDto,
} from 'src/rest-api/courier-account/courier-account.dto'

describe('CourierCourierRestApiController', () => {
  let controller: CourierCourierRestApiController
  let mockCourierDomainService: jest.Mocked<CourierDomainService>
  let mockDeliveryEventService: jest.Mocked<DeliveryEventService>

  const mockCourier = {
    id: 'courier-777',
    userId: 'user-courier-777',
    firstName: 'Nikos',
    lastName: 'Papastamou',
  } as CourierEntity

  beforeEach(() => {
    mockCourierDomainService = {
      updateCurrentLocation: jest.fn().mockResolvedValue(undefined),
      changeStatus: jest.fn().mockResolvedValue({ changed: true, fromStatus: EnumCourierStatus.OFFLINE }),
      updateDeliverySetting: jest.fn().mockResolvedValue(undefined),
    } as unknown as jest.Mocked<CourierDomainService>

    mockDeliveryEventService = {
      handleCourierStatusChanged: jest.fn().mockResolvedValue(undefined),
      // Row 367: the first position matches the waiting orders.
      matchWaitingDeliveries: jest.fn().mockResolvedValue(undefined),
    } as unknown as jest.Mocked<DeliveryEventService>

    controller = new CourierCourierRestApiController(mockCourierDomainService, mockDeliveryEventService)
  })

  describe('updateCurrentLocation', () => {
    test('calls courierDomainService.updateCurrentLocation with courier id and coordinates', async () => {
      await controller.updateCurrentLocation({ latitude: 39.36, longitude: 22.94 }, mockCourier)

      expect(mockCourierDomainService.updateCurrentLocation).toHaveBeenCalledWith('courier-777', {
        latitude: 39.36,
        longitude: 22.94,
      })
    })
  })

  describe('first position matches the waiting orders (row 367)', () => {
    const position = { latitude: 39.36, longitude: 22.94 }
    const withPosition = { ...mockCourier, currentLocation: { latitude: 39.35, longitude: 22.93 } } as CourierEntity
    const noPosition = { ...mockCourier, currentLocation: null } as CourierEntity

    test.each([
      ['null', noPosition],
      ['missing', mockCourier],
    ])('a position while none is stored (%s) matches once, after the position is saved', async (_label, courier) => {
      await controller.updateCurrentLocation(position, courier)

      expect(mockDeliveryEventService.matchWaitingDeliveries).toHaveBeenCalledTimes(1)
      expect(mockDeliveryEventService.matchWaitingDeliveries).toHaveBeenCalledWith()
      expect(mockCourierDomainService.updateCurrentLocation.mock.invocationCallOrder[0]!).toBeLessThan(
        mockDeliveryEventService.matchWaitingDeliveries.mock.invocationCallOrder[0]!
      )
    })

    test('a later position matches nothing', async () => {
      await controller.updateCurrentLocation(position, withPosition)

      expect(mockCourierDomainService.updateCurrentLocation).toHaveBeenCalled()
      expect(mockDeliveryEventService.matchWaitingDeliveries).not.toHaveBeenCalled()
    })

    test('a position the server refused (409) matches nothing', async () => {
      mockCourierDomainService.updateCurrentLocation.mockRejectedValue(new ConflictException('offline'))

      await expect(controller.updateCurrentLocation(position, noPosition)).rejects.toThrow(ConflictException)
      expect(mockDeliveryEventService.matchWaitingDeliveries).not.toHaveBeenCalled()
    })

    test('the request answers while matching is still running', async () => {
      mockDeliveryEventService.matchWaitingDeliveries.mockReturnValue(new Promise<void>(() => undefined))
      let answered = false
      void controller.updateCurrentLocation(position, noPosition).then(() => {
        answered = true
      })

      await new Promise((resolve) => setImmediate(resolve))

      expect(mockDeliveryEventService.matchWaitingDeliveries).toHaveBeenCalled()
      expect(answered).toBe(true)
    })

    test('a matching that fails does not fail the request, and is logged without the position', async () => {
      mockDeliveryEventService.matchWaitingDeliveries.mockRejectedValue(new Error('database away'))
      const errorSpy = jest.spyOn((controller as any).logger, 'error').mockImplementation(() => undefined)

      await expect(controller.updateCurrentLocation(position, noPosition)).resolves.toBeUndefined()
      await new Promise((resolve) => setImmediate(resolve))

      expect(errorSpy).toHaveBeenCalledTimes(1)
      const logged = String(errorSpy.mock.calls[0]![0])
      expect(logged).toContain('courier-777')
      expect(logged).not.toContain('39.36')
    })

    // "None stored" rests on the signed in rider carrying the stored position, as the auth middleware loads it.
    test.each([
      ['a stored position', [{ currentLocation: '{"type":"Point","coordinates":[22.93,39.35]}' }], 0],
      ['no stored position', [{ currentLocation: null }], 1],
    ])('the signed in rider loaded from the repository with %s: %#', async (_label, rows, calls) => {
      const prisma = {
        courier: { findUniqueOrThrow: jest.fn().mockResolvedValue({ id: 'courier-777', userId: 'user-courier-777' }) },
        $queryRaw: jest.fn().mockResolvedValue(rows),
      }
      const repository = new CourierRepository(prisma as any)
      const signedIn = await new CourierDomainService(repository).getByUserId('user-courier-777')

      await controller.updateCurrentLocation(position, signedIn)

      expect(mockDeliveryEventService.matchWaitingDeliveries).toHaveBeenCalledTimes(calls as number)
    })
  })

  describe('updateStatus', () => {
    test('changes status with cause RIDER and triggers handleCourierStatusChanged', async () => {
      await controller.updateStatus({ status: EnumCourierStatus.ONLINE }, mockCourier)

      expect(mockCourierDomainService.changeStatus).toHaveBeenCalledWith(
        'courier-777',
        EnumCourierStatus.ONLINE,
        EnumCourierStatusChangeCause.RIDER
      )
      expect(mockDeliveryEventService.handleCourierStatusChanged).toHaveBeenCalledWith(
        'courier-777',
        EnumCourierStatus.ONLINE
      )
    })
  })

  describe('updateDeliverySetting', () => {
    test('calls courierDomainService.updateDeliverySetting with setting', async () => {
      await controller.updateDeliverySetting(
        { deliverySetting: EnumCourierDeliverySetting.AUTO_ACCEPT },
        mockCourier
      )

      expect(mockCourierDomainService.updateDeliverySetting).toHaveBeenCalledWith(
        'courier-777',
        EnumCourierDeliverySetting.AUTO_ACCEPT
      )
    })
  })

  describe('setLanguage (spec 0054, AC-1)', () => {
    let mockUserDomainService: { setLanguage: jest.Mock }
    let languageController: CourierCourierRestApiController

    beforeEach(() => {
      mockUserDomainService = {
        setLanguage: jest.fn().mockResolvedValue(undefined),
      }
      languageController = new CourierCourierRestApiController(
        mockCourierDomainService,
        mockDeliveryEventService,
        undefined,
        mockUserDomainService as unknown as UserDomainService
      )
    })

    test('calls userDomainService.setLanguage with courier userId and language, returning LanguageDto', async () => {
      const result = await languageController.setLanguage(mockCourier, { language: 'en' })

      expect(mockUserDomainService.setLanguage).toHaveBeenCalledWith('user-courier-777', 'en')
      expect(result).toBeInstanceOf(LanguageDto)
      expect(result.language).toBe('en')
    })

    test('throws Error when userDomainService was not injected', async () => {
      await expect(controller.setLanguage(mockCourier, { language: 'el' })).rejects.toThrow(
        'UserDomainService was not injected'
      )
    })

    test('is routed at PUT language with @Roles(COURIER)', () => {
      const fn = CourierCourierRestApiController.prototype.setLanguage
      expect(Reflect.getMetadata(PATH_METADATA, fn)).toBe('language')
      expect(Reflect.getMetadata(METHOD_METADATA, fn)).toBe(RequestMethod.PUT)
      expect(Reflect.getMetadata(ROLES_KEY, fn)).toEqual([EnumUserRole.COURIER])
    })
  })

  describe('Route metadata and deleted routes (AC-6, AC-17)', () => {
    test('has location, status and delivery-setting routes with @Roles(COURIER)', () => {
      const proto = CourierCourierRestApiController.prototype

      expect(Reflect.getMetadata(ROLES_KEY, proto.updateCurrentLocation)).toEqual([EnumUserRole.COURIER])
      expect(Reflect.getMetadata(ROLES_KEY, proto.updateStatus)).toEqual([EnumUserRole.COURIER])
      expect(Reflect.getMetadata(ROLES_KEY, proto.updateDeliverySetting)).toEqual([EnumUserRole.COURIER])

      expect(Reflect.getMetadata('path', proto.updateCurrentLocation)).toBe('location')
      expect(Reflect.getMetadata('path', proto.updateStatus)).toBe('status')
      expect(Reflect.getMetadata('path', proto.updateDeliverySetting)).toBe('delivery-setting')
    })

    test('old earnings routes no longer exist on CourierCourierRestApiController (PATH metadata check)', () => {
      const proto = CourierCourierRestApiController.prototype as any
      expect(proto.getMyEarningsSummary).toBeUndefined()
      expect(proto.getMyEarningsDay).toBeUndefined()
      expect(proto.getMyEarningsDeliveryDetail).toBeUndefined()

      // Read the descriptor, not the property: a getter on the prototype (spec 0051's `accounts`) throws
      // when it is read without an instance.
      const methodNames = Object.getOwnPropertyNames(proto).filter(
        (m) => m !== 'constructor' && typeof Object.getOwnPropertyDescriptor(proto, m)?.value === 'function'
      )
      for (const name of methodNames) {
        const handler = proto[name]
        const path = Reflect.getMetadata(PATH_METADATA, handler)
        const paths = Array.isArray(path) ? path : [path]
        expect(paths).not.toContain('earnings-summary')
        expect(paths).not.toContain('earnings/day')
        expect(paths).not.toContain('earnings/delivery/:deliveryId')
      }
    })
  })

  // Spec 0051 (AC-7, cross checks 10 and 12): the rider's own account record and emergency contact.
  describe('rider account routes (spec 0051)', () => {
    let accounts: { history: jest.Mock; emergencyContactOf: jest.Mock; setOwnEmergencyContact: jest.Mock }
    let accountController: CourierCourierRestApiController

    beforeEach(() => {
      accounts = {
        history: jest.fn().mockResolvedValue([]),
        emergencyContactOf: jest.fn().mockResolvedValue({ name: 'Maria Rider', phone: '+306922222222' }),
        setOwnEmergencyContact: jest.fn().mockResolvedValue(undefined),
      }
      accountController = new CourierCourierRestApiController(
        mockCourierDomainService,
        mockDeliveryEventService,
        accounts as unknown as CourierAccountService
      )
    })

    test.each([
      ['accountChanges', 'account-changes', RequestMethod.GET],
      ['emergencyContact', 'emergency-contact', RequestMethod.GET],
      ['setEmergencyContact', 'emergency-contact', RequestMethod.PUT],
    ] as const)('%s is routed at "%s", for riders only', (handler, path, method) => {
      const fn = CourierCourierRestApiController.prototype[handler]
      expect(Reflect.getMetadata(PATH_METADATA, fn)).toBe(path)
      expect(Reflect.getMetadata(METHOD_METADATA, fn)).toBe(method)
      expect(Reflect.getMetadata(ROLES_KEY, fn)).toEqual([EnumUserRole.COURIER])
    })

    test("accountChanges reads only the signed in rider's record, and shows the actor as \"the co-op\" or \"you\", never an admin", async () => {
      const row = {
        courierId: 'courier-777',
        field: null,
        oldValue: null,
        newValue: null,
        reason: null,
        createdAt: new Date('2026-11-21T10:00:00Z'),
      }
      accounts.history.mockResolvedValue([
        {
          ...row,
          id: 'change-3',
          kind: EnumCourierAccountChangeKind.FIELD_EDITED,
          field: 'email',
          oldValue: 'old@coop.gr',
          newValue: 'new@coop.gr',
          actorUserId: 'admin-user-1',
          actorIsRider: false,
          actorEmail: 'anna.admin@coop.gr',
        },
        {
          ...row,
          id: 'change-2',
          kind: EnumCourierAccountChangeKind.PASSWORD_CHANGED,
          actorUserId: null,
          actorIsRider: true,
          actorEmail: null,
        },
        {
          ...row,
          id: 'change-1',
          kind: EnumCourierAccountChangeKind.DEACTIVATED,
          reason: 'Left the co-op',
          actorUserId: 'admin-user-2',
          actorIsRider: false,
          actorEmail: 'babis.admin@coop.gr',
        },
      ])

      const result = await accountController.accountChanges(mockCourier)

      expect(accounts.history).toHaveBeenCalledTimes(1)
      expect(accounts.history).toHaveBeenCalledWith('courier-777')
      expect(result.map((change) => change.id)).toEqual(['change-3', 'change-2', 'change-1'])
      for (const change of result) expect(change).toBeInstanceOf(CourierAccountChangeCourierDto)
      expect(result.map((change) => change.by)).toEqual(['the co-op', 'you', 'the co-op'])
      expect(result[0]).toMatchObject({ field: 'email', oldValue: 'old@coop.gr', newValue: 'new@coop.gr' })
      expect(result[2]).toMatchObject({ kind: EnumCourierAccountChangeKind.DEACTIVATED, reason: 'Left the co-op' })
      const sent = JSON.stringify(result)
      expect(sent).not.toContain('anna.admin@coop.gr')
      expect(sent).not.toContain('babis.admin@coop.gr')
      expect(sent).not.toContain('admin-user-1')
      expect(sent).not.toContain('admin-user-2')
      expect(sent).not.toContain('actorEmail')
    })

    test("emergencyContact answers the signed in rider's name and phone from the server", async () => {
      const result = await accountController.emergencyContact(mockCourier)

      expect(accounts.emergencyContactOf).toHaveBeenCalledWith('courier-777')
      expect(result).toBeInstanceOf(EmergencyContactCourierDto)
      expect({ ...result }).toEqual({ name: 'Maria Rider', phone: '+306922222222' })
    })

    test("setEmergencyContact saves name and phone for the signed in rider, then answers what is stored", async () => {
      accounts.emergencyContactOf.mockResolvedValue({ name: 'Eleni Rider', phone: '+306933333333' })

      const result = await accountController.setEmergencyContact(mockCourier, {
        name: 'Eleni Rider',
        phone: '+306933333333',
      })

      expect(accounts.setOwnEmergencyContact).toHaveBeenCalledWith(mockCourier, 'Eleni Rider', '+306933333333')
      expect(accounts.setOwnEmergencyContact.mock.invocationCallOrder[0]).toBeLessThan(
        accounts.emergencyContactOf.mock.invocationCallOrder[0]!
      )
      expect({ ...result }).toEqual({ name: 'Eleni Rider', phone: '+306933333333' })
    })

    test('setEmergencyContact with a part left out clears it (saved as null)', async () => {
      await accountController.setEmergencyContact(mockCourier, {} as any)
      expect(accounts.setOwnEmergencyContact).toHaveBeenCalledWith(mockCourier, null, null)
    })
  })
})

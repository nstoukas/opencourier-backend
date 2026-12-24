import { Logger } from '@nestjs/common'
import { describeErrorForLog, errorSummaryForLog } from 'src/utils/errorForLog'
import {
  EnumCourierDeliverySetting,
  EnumCourierStatus,
  EnumCourierStatusChangeCause,
  EnumStripeAccountStatus,
  EnumUserRole,
} from '@prisma/types'
import { CourierAdminRestApiService } from './courier.admin.rest-api.service'
import { CourierCutOffService } from 'src/services/courier-cut-off/courier-cut-off.service'
import { CourierCreateAdminInput } from './queries/courier-create.admin.input'
import { CourierEntity } from 'src/domains/courier/entities/courier.entity'
import { UserEntity } from 'src/domains/user/entities/user.entity'
import * as errors from 'src/errors'

describe('CourierAdminRestApiService (Spec 0013 AC-1, AC-3, AC-4, AC-5, AC-10)', () => {
  let service: CourierAdminRestApiService
  let mockUserDomainService: any
  let mockPasswordService: any
  let mockCourierRepository: any
  let mockCourierAccountRepository: any
  let mockCourierDeviceRepository: any
  let mockCourierDomainService: any
  let mockDeliveryEventService: any
  let mockWebsocketDispatcher: any
  let loggerSpies: {
    log: jest.SpyInstance
    error: jest.SpyInstance
    warn: jest.SpyInstance
  }

  const mockCourier = new CourierEntity({
    id: 'courier-rider-1',
    node_uri: null,
    firstName: 'Kostas',
    lastName: 'Karyotakis',
    phoneNumber: '+306900000001',
    status: EnumCourierStatus.ONLINE,
    deliverySetting: EnumCourierDeliverySetting.MANUAL,
    rejectedOffers: [],
    stripeAccountId: null,
    stripeAccountStatus: EnumStripeAccountStatus.PENDING,
    userId: 'user-rider-1',
    createdAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt: new Date('2026-01-01T00:00:00Z'),
  })

  const mockUser = new UserEntity({
    id: 'user-rider-1',
    email: 'kostas@coop.gr',
    password: 'hashed-old-password',
    role: [EnumUserRole.COURIER],
    username: null,
    apiKeyHash: null,
    apiKeyCreatedAt: null,
    apiKeyRemovedByResetAt: null,
    credentialsChangedAt: null,
    language: 'el',
    createdAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt: new Date('2026-01-01T00:00:00Z'),
  })

  beforeEach(() => {
    mockUserDomainService = {
      findUserWithEmailIgnoringCase: jest.fn().mockResolvedValue(null),
      findById: jest.fn().mockResolvedValue(mockUser),
    }

    mockPasswordService = {
      hash: jest.fn().mockResolvedValue('hashed!secure!pw'),
    }

    mockCourierRepository = {
      findByPhoneNumber: jest.fn().mockResolvedValue(null),
      findById: jest.fn().mockResolvedValue(mockCourier),
      createWithLogin: jest.fn().mockResolvedValue(mockCourier),
    }

    mockCourierAccountRepository = {
      setPassword: jest.fn().mockResolvedValue(true),
    }

    mockCourierDeviceRepository = {
      deleteAllForCourier: jest.fn().mockResolvedValue(2),
    }

    mockCourierDomainService = {
      update: jest.fn().mockResolvedValue(mockCourier),
      changeStatus: jest.fn().mockResolvedValue(mockCourier),
    }

    mockDeliveryEventService = {
      handleCourierStatusChanged: jest.fn().mockResolvedValue(undefined),
    }

    mockWebsocketDispatcher = {
      disconnectUser: jest.fn().mockResolvedValue(undefined),
    }

    const courierCutOffService = new CourierCutOffService(
      mockWebsocketDispatcher,
      mockCourierDeviceRepository,
      mockCourierDomainService,
      mockDeliveryEventService
    )

    service = new CourierAdminRestApiService(
      mockUserDomainService,
      mockPasswordService,
      mockCourierRepository,
      courierCutOffService,
      mockCourierAccountRepository
    )

    const logger = (service as any).logger as Logger
    const cutOffLogger = (courierCutOffService as any).logger as Logger
    loggerSpies = {
      log: jest.spyOn(logger, 'log').mockImplementation(() => {}),
      error: jest.spyOn(cutOffLogger, 'error').mockImplementation(() => {}),
      warn: jest.spyOn(logger, 'warn').mockImplementation(() => {}),
    }
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  // Row 384: the service cleans the phone itself too, for a caller that did not go through the input check.
  describe('createCourier: the phone can be dialled (row 384)', () => {
    const rider = (phoneNumber: string): CourierCreateAdminInput => ({
      firstName: 'Nikos',
      lastName: 'Pap',
      phoneNumber,
      email: 'nikos.pap@coop.gr',
      password: 'plainSecretPassword888',
    })

    test('the extra 0 and the dashes go before the uniqueness question and the write', async () => {
      await service.createCourier(rider('+30 (0)690-000-0000'), 'admin-1')

      expect(mockCourierRepository.findByPhoneNumber).toHaveBeenCalledWith('+306900000000')
      expect(mockCourierRepository.createWithLogin).toHaveBeenCalledWith(
        expect.objectContaining({ phoneNumber: '+306900000000' })
      )
    })

    test.each(['no phone', '6900000000', '+30 (0)690', '+0306900000000', '   '])('%j is refused and nothing is created', async (typed) => {
      await expect(service.createCourier(rider(typed), 'admin-1')).rejects.toMatchObject({ status: 400 })

      expect(mockCourierRepository.createWithLogin).not.toHaveBeenCalled()
      expect(mockPasswordService.hash).not.toHaveBeenCalled()
    })
  })

  describe('createCourier (AC-1, AC-3, AC-10)', () => {
    const validInput: CourierCreateAdminInput = {
      firstName: 'Kostas',
      lastName: 'Karyotakis',
      phoneNumber: '+306900000001',
      email: '  Kostas.Karyotakis@Coop.GR  ',
      password: 'plainSecretPassword888',
    }

    test('stores email trimmed and lower cased, hashes password, and creates rider with nested login', async () => {
      const result = await service.createCourier(validInput, 'admin-user-99')

      expect(mockUserDomainService.findUserWithEmailIgnoringCase).toHaveBeenCalledWith('kostas.karyotakis@coop.gr')
      expect(mockCourierRepository.findByPhoneNumber).toHaveBeenCalledWith('+306900000001')
      expect(mockPasswordService.hash).toHaveBeenCalledWith('plainSecretPassword888')

      expect(mockCourierRepository.createWithLogin).toHaveBeenCalledWith({
        firstName: 'Kostas',
        lastName: 'Karyotakis',
        phoneNumber: '+306900000001',
        login: {
          email: 'kostas.karyotakis@coop.gr',
          hashedPassword: 'hashed!secure!pw',
        },
      })

      expect(result).toBe(mockCourier)

      // AC-10: logs admin ID and courier ID only; never email, phone or password
      expect(loggerSpies.log).toHaveBeenCalledWith('Admin admin-user-99 created courier courier-rider-1')
      const loggedText = loggerSpies.log.mock.calls.map((c) => c.join(' ')).join(' ')
      expect(loggedText).not.toContain('plainSecretPassword888')
      expect(loggedText).not.toContain('hashed!secure!pw')
      expect(loggedText).not.toContain(validInput.email)
      expect(loggedText).not.toContain(validInput.phoneNumber)
    })

    test('cleans whitespace from names and phone directly in service and uses cleaned phone for duplicate check (AC-1, AC-3)', async () => {
      // Direct call without the HTTP ValidationPipe
      const rawInput: CourierCreateAdminInput = {
        firstName: ' Nikos ',
        lastName: '  Pap ',
        phoneNumber: '+30 690 000 0000',
        email: '  nikos.pap@coop.gr  ',
        password: 'plainSecretPassword888',
      }

      const result = await service.createCourier(rawInput, 'admin-user-99')

      // Pre-check for phone duplicate uses cleaned phone
      expect(mockCourierRepository.findByPhoneNumber).toHaveBeenCalledWith('+306900000000')

      // Repository createWithLogin receives trimmed names and cleaned phone
      expect(mockCourierRepository.createWithLogin).toHaveBeenCalledWith({
        firstName: 'Nikos',
        lastName: 'Pap',
        phoneNumber: '+306900000000',
        login: {
          email: 'nikos.pap@coop.gr',
          hashedPassword: 'hashed!secure!pw',
        },
      })

      expect(result).toBe(mockCourier)
    })

    test('phone duplicate check uses cleaned phone when raw input has spaces (AC-3)', async () => {
      mockCourierRepository.findByPhoneNumber.mockImplementation(async (phone: string) => {
        if (phone === '+306900000000') return mockCourier
        return null
      })

      const rawInput: CourierCreateAdminInput = {
        firstName: ' Nikos ',
        lastName: '  Pap ',
        phoneNumber: '+30 690 000 0000',
        email: 'nikos.pap@coop.gr',
        password: 'plainSecretPassword888',
      }

      await expect(service.createCourier(rawInput, 'admin-user-99')).rejects.toThrow(errors.CourierPhoneTakenException)
      expect(mockCourierRepository.findByPhoneNumber).toHaveBeenCalledWith('+306900000000')
      expect(mockCourierRepository.createWithLogin).not.toHaveBeenCalled()
    })

    test('throws CourierEmailTakenException (409) and creates nothing when email is already taken in any case', async () => {
      mockUserDomainService.findUserWithEmailIgnoringCase.mockResolvedValue(mockUser)

      await expect(service.createCourier(validInput, 'admin-user-99')).rejects.toThrow(
        errors.CourierEmailTakenException
      )

      expect(mockCourierRepository.createWithLogin).not.toHaveBeenCalled()
      expect(mockPasswordService.hash).not.toHaveBeenCalled()
    })

    test('throws CourierPhoneTakenException (409) and creates nothing when phone is already taken', async () => {
      mockCourierRepository.findByPhoneNumber.mockResolvedValue(mockCourier)

      await expect(service.createCourier(validInput, 'admin-user-99')).rejects.toThrow(
        errors.CourierPhoneTakenException
      )

      expect(mockCourierRepository.createWithLogin).not.toHaveBeenCalled()
      expect(mockPasswordService.hash).not.toHaveBeenCalled()
    })

    test('maps unique constraint error with meta.target naming phoneNumber to CourierPhoneTakenException (409)', async () => {
      const p2002Err: any = new Error('Unique constraint failed')
      p2002Err.name = 'PrismaClientKnownRequestError'
      p2002Err.code = 'P2002'
      p2002Err.meta = { target: ['phoneNumber'] }

      mockCourierRepository.createWithLogin.mockRejectedValue(p2002Err)

      await expect(service.createCourier(validInput, 'admin-user-99')).rejects.toThrow(
        errors.CourierPhoneTakenException
      )
    })

    test('maps unique constraint error with meta.target naming email (or other) to CourierEmailTakenException (409)', async () => {
      const p2002Err: any = new Error('Unique constraint failed')
      p2002Err.name = 'PrismaClientKnownRequestError'
      p2002Err.code = 'P2002'
      p2002Err.meta = { target: ['email'] }

      mockCourierRepository.createWithLogin.mockRejectedValue(p2002Err)

      await expect(service.createCourier(validInput, 'admin-user-99')).rejects.toThrow(
        errors.CourierEmailTakenException
      )
    })
  })

  describe('rotatePassword (AC-4, AC-5, AC-10)', () => {
    test('throws 404 NotFoundException when courier does not exist', async () => {
      mockCourierRepository.findById.mockResolvedValue(null)

      await expect(service.rotatePassword('non-existent-id', 'newPassword888', 'admin-1')).rejects.toThrow(
        errors.NotFoundException
      )
      expect(mockCourierAccountRepository.setPassword).not.toHaveBeenCalled()
    })

    test('throws 404 NotFoundException "This rider has no login." when user has no email', async () => {
      const userWithoutEmail = new UserEntity({
        ...mockUser,
        email: null,
      })
      mockUserDomainService.findById.mockResolvedValue(userWithoutEmail)

      const call = service.rotatePassword(mockCourier.id, 'newPassword888', 'admin-1')
      await expect(call).rejects.toThrow(errors.NotFoundException)
      await expect(call).rejects.toThrow('This rider has no login.')
      expect(mockCourierAccountRepository.setPassword).not.toHaveBeenCalled()
    })

    test('throws 404 NotFoundException "This rider has no login." with no cut off or log when login was erased before setPassword (row 323)', async () => {
      mockCourierAccountRepository.setPassword.mockResolvedValue(false)

      const call = service.rotatePassword(mockCourier.id, 'newPassword888', 'admin-1')
      await expect(call).rejects.toThrow(errors.NotFoundException)
      await expect(call).rejects.toThrow('This rider has no login.')
      expect(mockWebsocketDispatcher.disconnectUser).not.toHaveBeenCalled()
      expect(mockCourierDeviceRepository.deleteAllForCourier).not.toHaveBeenCalled()
      expect(mockCourierDomainService.changeStatus).not.toHaveBeenCalled()
      expect(loggerSpies.log).not.toHaveBeenCalled()
    })

    test('throws 403 ForbiddenException "This login also belongs to an admin." when user role includes ADMIN and changes nothing', async () => {
      // AC-10: rotate-password routes never change an admin's login or sign them out
      const adminRiderUser = new UserEntity({
        ...mockUser,
        role: [EnumUserRole.COURIER, EnumUserRole.ADMIN],
        credentialsChangedAt: null,
      })
      mockUserDomainService.findById.mockResolvedValue(adminRiderUser)

      const call = service.rotatePassword(mockCourier.id, 'newPassword888', 'admin-user-1')
      await expect(call).rejects.toThrow(errors.ForbiddenException)
      await expect(call).rejects.toThrow('This login also belongs to an admin.')

      // Nothing is updated
      expect(mockPasswordService.hash).not.toHaveBeenCalled()
      expect(mockCourierAccountRepository.setPassword).not.toHaveBeenCalled()

      // Nothing is disconnected
      expect(mockWebsocketDispatcher.disconnectUser).not.toHaveBeenCalled()

      // Nothing is deleted
      expect(mockCourierDeviceRepository.deleteAllForCourier).not.toHaveBeenCalled()

      // Nothing is set Offline
      expect(mockCourierDomainService.update).not.toHaveBeenCalled()
      expect(mockDeliveryEventService.handleCourierStatusChanged).not.toHaveBeenCalled()

      // No log written for password rotation
      expect(loggerSpies.log).not.toHaveBeenCalled()
    })

    test('updates password with hash and credentialsChangedAt, then performs cut off and logs ids only', async () => {
      const before = new Date()
      await service.rotatePassword(mockCourier.id, 'newSuperPassword99', 'admin-user-77')
      const after = new Date()

      expect(mockPasswordService.hash).toHaveBeenCalledWith('newSuperPassword99')

      // Verifies locked password write with hashedPassword, credentialsChangedAt as Date, and onlyIfActive: false
      expect(mockCourierAccountRepository.setPassword).toHaveBeenCalledWith(
        mockCourier.id,
        mockUser.id,
        'hashed!secure!pw',
        expect.any(Date),
        { onlyIfActive: false }
      )
      const credentialsChangedAt = mockCourierAccountRepository.setPassword.mock.calls[0]?.[3]
      expect(credentialsChangedAt).toBeInstanceOf(Date)
      expect((credentialsChangedAt as Date).getTime()).toBeGreaterThanOrEqual(before.getTime())
      expect((credentialsChangedAt as Date).getTime()).toBeLessThanOrEqual(after.getTime())

      // Verifies cut off steps
      expect(mockWebsocketDispatcher.disconnectUser).toHaveBeenCalledWith(mockCourier.userId)
      expect(mockCourierDeviceRepository.deleteAllForCourier).toHaveBeenCalledWith(mockCourier.id)
      expect(mockCourierDomainService.changeStatus).toHaveBeenCalledWith(
        mockCourier.id,
        EnumCourierStatus.OFFLINE,
        EnumCourierStatusChangeCause.CUT_OFF,
        'admin-user-77'
      )
      expect(mockDeliveryEventService.handleCourierStatusChanged).toHaveBeenCalledWith(
        mockCourier.id,
        EnumCourierStatus.OFFLINE
      )

      // AC-10: logs admin and courier id only
      expect(loggerSpies.log).toHaveBeenCalledWith(
        `Admin admin-user-77 set a new password for courier ${mockCourier.id}`
      )
      const logged = loggerSpies.log.mock.calls.map((c) => c.join(' ')).join(' ')
      expect(logged).not.toContain('newSuperPassword99')
      expect(logged).not.toContain('hashed!secure!pw')
      expect(logged).not.toContain(mockUser.email)
    })

    test('continues cut off when websocket disconnectUser fails, logs error, and keeps password updated', async () => {
      const socketError = new Error('Ably / socket network error')
      mockWebsocketDispatcher.disconnectUser.mockRejectedValue(socketError)

      await service.rotatePassword(mockCourier.id, 'newSuperPassword99', 'admin-user-77')

      // Password was still updated
      expect(mockCourierAccountRepository.setPassword).toHaveBeenCalledTimes(1)
      // Error was logged
      expect(loggerSpies.error).toHaveBeenCalledWith(
        `Could not close the connections of courier ${mockCourier.id}: ${errorSummaryForLog(socketError)}`,
        describeErrorForLog(socketError).stack
      )
      const [, stack] = loggerSpies.error.mock.calls[0]
      expect(stack).not.toBeInstanceOf(Error)
      // Remaining cut off steps still ran
      expect(mockCourierDeviceRepository.deleteAllForCourier).toHaveBeenCalledWith(mockCourier.id)
      expect(mockCourierDomainService.changeStatus).toHaveBeenCalledWith(
        mockCourier.id,
        EnumCourierStatus.OFFLINE,
        EnumCourierStatusChangeCause.CUT_OFF,
        'admin-user-77'
      )
      expect(mockDeliveryEventService.handleCourierStatusChanged).toHaveBeenCalledWith(
        mockCourier.id,
        EnumCourierStatus.OFFLINE
      )
    })

    test('continues cut off when deleteAllForCourier fails, logs error, and keeps password updated', async () => {
      const dbError = new Error('DB device error')
      mockCourierDeviceRepository.deleteAllForCourier.mockRejectedValue(dbError)

      await service.rotatePassword(mockCourier.id, 'newSuperPassword99', 'admin-user-77')

      expect(mockCourierAccountRepository.setPassword).toHaveBeenCalledTimes(1)
      expect(loggerSpies.error).toHaveBeenCalledWith(
        `Could not remove the devices of courier ${mockCourier.id}: ${errorSummaryForLog(dbError)}`,
        describeErrorForLog(dbError).stack
      )
      const [, stack] = loggerSpies.error.mock.calls[0]
      expect(stack).not.toBeInstanceOf(Error)
      expect(mockCourierDomainService.changeStatus).toHaveBeenCalledWith(
        mockCourier.id,
        EnumCourierStatus.OFFLINE,
        EnumCourierStatusChangeCause.CUT_OFF,
        'admin-user-77'
      )
      expect(mockDeliveryEventService.handleCourierStatusChanged).toHaveBeenCalledWith(
        mockCourier.id,
        EnumCourierStatus.OFFLINE
      )
    })

    test('continues when setting Offline fails, logs error, and keeps password updated', async () => {
      const statusError = new Error('State transition error')
      mockCourierDomainService.changeStatus.mockRejectedValue(statusError)

      await service.rotatePassword(mockCourier.id, 'newSuperPassword99', 'admin-user-77')

      expect(mockCourierAccountRepository.setPassword).toHaveBeenCalledTimes(1)
      expect(loggerSpies.error).toHaveBeenCalledWith(
        `Could not set courier ${mockCourier.id} Offline: ${errorSummaryForLog(statusError)}`,
        describeErrorForLog(statusError).stack
      )
      const [, stack] = loggerSpies.error.mock.calls[0]
      expect(stack).not.toBeInstanceOf(Error)
    })
  })
})

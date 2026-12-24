import { Reflector } from '@nestjs/core'
import { ConfigCourierRestApiController } from './config.courier.rest-api.controller'
import { ConfigDomainService } from '../../../domains/config/config.domain.service'
import { ContactCourierDto } from './dtos/contact.courier.dto'
import { IS_PUBLIC_KEY } from '../../../decorators/public.decorator'
import { PrivacyNoticeService } from '../../../domains/privacy/privacy-notice.service'

describe('ConfigCourierRestApiController (row 72, spec 0021 AC-2/AC-11)', () => {
  let controller: ConfigCourierRestApiController
  let mockInstanceConfig: {
    getDispatchPhoneNumber: jest.Mock
    getArrivalRadiusMetres: jest.Mock
    getShiftsEnabled: jest.Mock
    getShiftDropNoticeHours: jest.Mock
    getAddressNoteRetentionDays: jest.Mock
    getWaitPayEnabled: jest.Mock
    getWaitPayCentsPerMinute: jest.Mock
  }
  let mockConfigDomainService: ConfigDomainService

  beforeEach(() => {
    mockInstanceConfig = {
      getDispatchPhoneNumber: jest.fn(),
      getArrivalRadiusMetres: jest.fn(),
      // Spec 0027: shifts on or off, and the drop notice; defaults so the older cases still build a DTO.
      getShiftsEnabled: jest.fn().mockResolvedValue(false),
      getShiftDropNoticeHours: jest.fn().mockResolvedValue(12),
      // Spec 0053: address note retention days.
      getAddressNoteRetentionDays: jest.fn().mockResolvedValue(182),
      // Row 363: waiting pay, off unless a test turns it on.
      getWaitPayEnabled: jest.fn().mockResolvedValue(false),
      getWaitPayCentsPerMinute: jest.fn().mockResolvedValue(0),
    }

    mockConfigDomainService = {
      instanceConfig: mockInstanceConfig,
    } as unknown as ConfigDomainService

    controller = new ConfigCourierRestApiController(mockConfigDomainService, {} as PrivacyNoticeService)
  })

  describe('GET /config/contact (getContact)', () => {
    it('answers ContactCourierDto with dispatchPhoneNumber and arrivalRadiusMetres from instance config service', async () => {
      mockInstanceConfig.getDispatchPhoneNumber.mockResolvedValue('+302421012345')
      mockInstanceConfig.getArrivalRadiusMetres.mockResolvedValue(50)

      const result = await controller.getContact()

      expect(mockInstanceConfig.getDispatchPhoneNumber).toHaveBeenCalledTimes(1)
      expect(mockInstanceConfig.getArrivalRadiusMetres).toHaveBeenCalledTimes(1)
      expect(mockInstanceConfig.getAddressNoteRetentionDays).toHaveBeenCalledTimes(1)
      expect(result).toBeInstanceOf(ContactCourierDto)
      expect(result.dispatchPhoneNumber).toBe('+302421012345')
      expect(result.arrivalRadiusMetres).toBe(50)
      expect(result.addressNoteRetentionDays).toBe(182)
    })

    it('answers ContactCourierDto with null dispatch number and 0 arrival radius when configured', async () => {
      mockInstanceConfig.getDispatchPhoneNumber.mockResolvedValue(null)
      mockInstanceConfig.getArrivalRadiusMetres.mockResolvedValue(0)

      const result = await controller.getContact()

      expect(mockInstanceConfig.getDispatchPhoneNumber).toHaveBeenCalledTimes(1)
      expect(mockInstanceConfig.getArrivalRadiusMetres).toHaveBeenCalledTimes(1)
      expect(result).toBeInstanceOf(ContactCourierDto)
      expect(result.dispatchPhoneNumber).toBeNull()
      expect(result.arrivalRadiusMetres).toBe(0)
    })

    it('spec 0027 AC-1: carries shiftsEnabled and shiftDropNoticeHours from the instance config', async () => {
      mockInstanceConfig.getDispatchPhoneNumber.mockResolvedValue(null)
      mockInstanceConfig.getArrivalRadiusMetres.mockResolvedValue(50)
      mockInstanceConfig.getShiftsEnabled.mockResolvedValue(true)
      mockInstanceConfig.getShiftDropNoticeHours.mockResolvedValue(24)

      const on = await controller.getContact()
      expect(mockInstanceConfig.getShiftsEnabled).toHaveBeenCalledTimes(1)
      expect(mockInstanceConfig.getShiftDropNoticeHours).toHaveBeenCalledTimes(1)
      expect(on.shiftsEnabled).toBe(true)
      expect(on.shiftDropNoticeHours).toBe(24)

      mockInstanceConfig.getShiftsEnabled.mockResolvedValue(false)
      mockInstanceConfig.getShiftDropNoticeHours.mockResolvedValue(12)
      const off = await controller.getContact()
      expect(off.shiftsEnabled).toBe(false)
      expect(off.shiftDropNoticeHours).toBe(12)
    })

    // Row 363: the same rule the wait's pay uses (spec 0033): switched on, and a rate above 0.
    it.each([
      ['on with a rate', true, 10, true],
      ['off, whatever the rate', false, 10, false],
      ['on with rate 0', true, 0, false],
    ])('row 363: waiting pay %s', async (_case, enabled, centsPerMinute, waitPayOn) => {
      mockInstanceConfig.getWaitPayEnabled.mockResolvedValue(enabled)
      mockInstanceConfig.getWaitPayCentsPerMinute.mockResolvedValue(centsPerMinute)

      const result = await controller.getContact()

      expect(result.waitPayOn).toBe(waitPayOn)
    })

    it('is not decorated with @Public (only signed-in couriers can read it)', () => {
      const reflector = new Reflector()
      const isPublic = reflector.get<boolean>(IS_PUBLIC_KEY, controller.getContact)
      expect(isPublic).toBeUndefined()
    })
  })

  describe('ContactCourierDto', () => {
    it('constructs with a phone number and arrival radius', () => {
      const dtoWithNumber = new ContactCourierDto({
        dispatchPhoneNumber: '+302421012345',
        arrivalRadiusMetres: 50,
        shiftsEnabled: true,
        shiftDropNoticeHours: 12,
        addressNoteRetentionDays: 182,
        waitPayOn: true,
      })
      expect(dtoWithNumber.waitPayOn).toBe(true)
      expect(dtoWithNumber.dispatchPhoneNumber).toBe('+302421012345')
      expect(dtoWithNumber.arrivalRadiusMetres).toBe(50)
      expect(dtoWithNumber.shiftsEnabled).toBe(true)
      expect(dtoWithNumber.shiftDropNoticeHours).toBe(12)
      expect(dtoWithNumber.addressNoteRetentionDays).toBe(182)

      const dtoWithNull = new ContactCourierDto({
        dispatchPhoneNumber: null,
        arrivalRadiusMetres: 0,
        shiftsEnabled: false,
        shiftDropNoticeHours: 0,
        addressNoteRetentionDays: 0,
        waitPayOn: false,
      })
      expect(dtoWithNull.waitPayOn).toBe(false)
      expect(dtoWithNull.shiftsEnabled).toBe(false)
      expect(dtoWithNull.shiftDropNoticeHours).toBe(0)
      expect(dtoWithNull.dispatchPhoneNumber).toBeNull()
      expect(dtoWithNull.arrivalRadiusMetres).toBe(0)
      expect(dtoWithNull.addressNoteRetentionDays).toBe(0)
    })
  })
})

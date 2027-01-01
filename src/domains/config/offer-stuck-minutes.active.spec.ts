import { ArgumentsHost, BadRequestException, ValidationPipe } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { PrismaClient } from '@prisma/types'
import { PrismaClientKnownRequestError } from '@prisma/client/runtime/library'
import { Response } from 'express'
import {
  DEFAULT_OFFER_STUCK_MINUTES,
  OFFER_STUCK_MINUTES_MAX,
  OFFER_STUCK_MINUTES_MIN,
} from 'src/constants'
import { PRISMA_RECORD_NOT_FOUND_ERROR } from 'src/prisma.util'
import { seedInitialInstanceConfig } from 'src/db-seeds/instance-config'
import { RIDER_HAS_JOB_SENTENCE } from 'src/domains/courier/account-upkeep'
import { HttpExceptionFilter } from 'src/filters/HttpExceptions.filter'
import { el } from 'src/localization/el'
import { en } from 'src/localization/en'
import { ERROR_SENTENCE_CODES } from 'src/localization/error-sentences'
import { ConfigRepository } from 'src/persistence/repositories/config.repository'
import { InstanceConfigSettingsDto } from 'src/rest-api/config/admin/dtos/instance-config-settings.dto'
import { InstanceConfigSettingsAdminInput } from 'src/rest-api/config/admin/queries/instance-config-settings.admin.input'
import { MetadataPublicDto } from 'src/rest-api/config/public/dtos/metadata.public.dto'
import { ConfigKey } from 'src/shared-types'
import { RIDER_FACING_SETTINGS } from 'src/shared-types/rider-facing-settings'
import { RIDER_FACING_SETTINGS_EL } from 'src/shared-types/rider-facing-settings.el'
import { ConfigEntity } from './entities/config.entity'
import { InstanceConfigDomainService, NUMERIC_SETTING_RULES } from './instance-config.domain.service'

// Spec 0069 (row 220), AC-6 & AC-7:
// - offerStuckMinutes is an admin-only co-op setting: 0 (never) or whole minutes 1..1440, default 10.
// - Out-of-range / non-integer / non-number values are refused with coded refusals; saves are recorded.
// - Absent from rider-facing settings ("What changed") and public instance metadata.
// - RIDER_HAS_JOB and the three STUCK_OFFER board codes exist in EN and EL copy.
describe('offerStuckMinutes setting and Spec 0069 copy (AC-6 & AC-7)', () => {
  let service: InstanceConfigDomainService
  let configRepository: {
    snapshot: () => Promise<unknown>
    getByKey: jest.Mock
    saveByKey: jest.Mock
    inTransaction: jest.Mock
  }
  let mockTx: { $executeRaw: jest.Mock; settingChange: { create: jest.Mock } }

  // Matches the Prisma not-found error shape checked by isRecordNotFoundError().
  const notFound = Object.assign(new Error('Record not found in config table'), { name: 'NotFoundError' })

  const storedRow =
    (value: string | number | null, type = 'number') =>
    async (key: string) => {
      if (key === ConfigKey.OFFER_STUCK_MINUTES) {
        return new ConfigEntity({ key, value: value === null ? '' : String(value), type } as any)
      }
      throw notFound
    }

  beforeEach(() => {
    mockTx = {
      $executeRaw: jest.fn().mockResolvedValue(1),
      settingChange: { create: jest.fn().mockResolvedValue({ id: 'change-1' }) },
    }
    configRepository = {
      // The full read asks for all the rows at once (row 440); this fake answers for them itself.
      snapshot: async (): Promise<unknown> => configRepository,
      getByKey: jest.fn().mockRejectedValue(notFound),
      saveByKey: jest.fn().mockResolvedValue({}),
      inTransaction: jest.fn().mockImplementation(async (work: (tx: typeof mockTx) => unknown) => work(mockTx)),
    }
    const fileConfigService = { get: jest.fn().mockReturnValue('200') } as unknown as ConfigService
    service = new InstanceConfigDomainService(configRepository as unknown as ConfigRepository, fileConfigService)
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  describe('NUMERIC_SETTING_RULES & save validation (AC-6)', () => {
    it('defines offerStuckMinutes in NUMERIC_SETTING_RULES as 0 (off) or 1..1440 whole minutes', () => {
      const rule = NUMERIC_SETTING_RULES.find((r) => r.key === 'offerStuckMinutes')

      expect(rule).toBeDefined()
      expect(rule?.mustBeInteger).toBe(true)
      expect(rule?.whyZeroIsRefused).toBeNull()
      expect(rule?.min).toBe(OFFER_STUCK_MINUTES_MIN)
      expect(rule?.max).toBe(OFFER_STUCK_MINUTES_MAX)
      expect(rule?.min).toBe(1)
      expect(rule?.max).toBe(1440)
      expect(rule?.zeroSwitchesOff).toBe('the stuck offer mark')
    })

    // Runs a thrown settings refusal through the real HttpExceptionFilter to prove the HTTP wire body
    // carries statusCode, code, params, and message (AC-6, row 251).
    const catchThroughHttpFilter = async (offerStuckMinutes: number) => {
      let caught: unknown
      try {
        await service.setInstanceConfigSettings({ offerStuckMinutes })
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(BadRequestException)
      const mockResponse = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() }
      const mockHost = {
        getType: () => 'http',
        switchToHttp: () => ({
          getResponse: () => mockResponse as unknown as Response,
          getRequest: () => ({}),
          getNext: () => ({}),
        }),
      } as unknown as ArgumentsHost

      new HttpExceptionFilter().catch(caught as BadRequestException, mockHost)
      return {
        status: mockResponse.status.mock.calls[0]?.[0],
        body: mockResponse.json.mock.calls[0]?.[0],
      }
    }

    it('refuses 1441 (above max) with coded SETTING_MAX payload through the real HttpExceptionFilter and writes nothing', async () => {
      const response = await catchThroughHttpFilter(1441)

      expect(response.status).toBe(400)
      expect(response.body).toEqual({
        statusCode: 400,
        code: 'SETTING_MAX',
        params: { setting: 'offerStuckMinutes', max: 1440 },
        message: 'offerStuckMinutes must be 1440 or less',
      })
      expect(configRepository.saveByKey).not.toHaveBeenCalled()
    })

    it('refuses -1 (negative) with coded SETTING_NEGATIVE payload through the real HttpExceptionFilter and writes nothing', async () => {
      const response = await catchThroughHttpFilter(-1)

      expect(response.status).toBe(400)
      expect(response.body).toEqual({
        statusCode: 400,
        code: 'SETTING_NEGATIVE',
        params: { setting: 'offerStuckMinutes' },
        message: 'offerStuckMinutes cannot be negative',
      })
      expect(configRepository.saveByKey).not.toHaveBeenCalled()
    })

    it('refuses fractional values (2.5) with coded SETTING_WHOLE_NUMBER payload through the real HttpExceptionFilter and writes nothing', async () => {
      const response = await catchThroughHttpFilter(2.5)

      expect(response.status).toBe(400)
      expect(response.body).toEqual({
        statusCode: 400,
        code: 'SETTING_WHOLE_NUMBER',
        params: { setting: 'offerStuckMinutes' },
        message: 'offerStuckMinutes must be a whole number',
      })
      expect(configRepository.saveByKey).not.toHaveBeenCalled()
    })

    it.each(['10', null, true])('refuses non-number %p and writes nothing', async (badVal) => {
      await expect(service.setInstanceConfigSettings({ offerStuckMinutes: badVal as any })).rejects.toThrow(
        'offerStuckMinutes must be a number'
      )
      expect(configRepository.saveByKey).not.toHaveBeenCalled()
    })

    it.each([0, 1, 10, 1440])('accepts and saves %i under ConfigKey.OFFER_STUCK_MINUTES', async (val) => {
      await service.setInstanceConfigSettings({ offerStuckMinutes: val })

      expect(configRepository.saveByKey).toHaveBeenCalledWith(ConfigKey.OFFER_STUCK_MINUTES, val, mockTx)
    })

    it('writes a SettingChange record when offerStuckMinutes changes from default 10 to 0 or 20', async () => {
      configRepository.getByKey.mockRejectedValue(notFound)

      await service.setInstanceConfigSettings({ offerStuckMinutes: 0 }, 'admin-user-1')

      expect(mockTx.settingChange.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          key: ConfigKey.OFFER_STUCK_MINUTES,
          oldValue: 10,
          newValue: 0,
          changedByUserId: 'admin-user-1',
        }),
      })
    })
  })

  describe('admin input ValidationPipe (@RefuseIfNotSentAsNumber)', () => {
    // Mirrors the global ValidationPipe in src/main.ts where implicit conversion turns "" into 0.
    const pipe = new ValidationPipe({ transform: true, transformOptions: { enableImplicitConversion: true } })
    const transform = (body: Record<string, unknown>) =>
      pipe.transform(body, { type: 'body', metatype: InstanceConfigSettingsAdminInput })

    it('passes real JSON numbers (0, 10, 1440) untouched', async () => {
      const off = (await transform({ offerStuckMinutes: 0 })) as InstanceConfigSettingsAdminInput
      const def = (await transform({ offerStuckMinutes: 10 })) as InstanceConfigSettingsAdminInput
      const max = (await transform({ offerStuckMinutes: 1440 })) as InstanceConfigSettingsAdminInput
      expect(off.offerStuckMinutes).toBe(0)
      expect(def.offerStuckMinutes).toBe(10)
      expect(max.offerStuckMinutes).toBe(1440)
    })

    it('refuses an empty string instead of silently turning it into 0', async () => {
      await expect(transform({ offerStuckMinutes: '' })).rejects.toThrow('offerStuckMinutes cannot be empty')
    })

    it.each(['10', true, false, []])('refuses non-number JSON value %p', async (badVal) => {
      await expect(transform({ offerStuckMinutes: badVal })).rejects.toThrow('offerStuckMinutes must be sent as a number')
    })
  })

  describe('getOfferStuckMinutes() & getInstanceConfigSettings() (AC-6)', () => {
    it('reads a missing row quietly as default 10 with NO warning', async () => {
      configRepository.getByKey.mockRejectedValue(notFound)
      const warnSpy = jest.spyOn((service as any).logger, 'warn')

      const result = await service.getOfferStuckMinutes()

      expect(result).toBe(DEFAULT_OFFER_STUCK_MINUTES)
      expect(result).toBe(10)
      expect(warnSpy).not.toHaveBeenCalled()
    })

    it('reads a Prisma P2025 missing row quietly as default 10 with NO warning', async () => {
      const p2025 = new PrismaClientKnownRequestError('Record not found', {
        code: PRISMA_RECORD_NOT_FOUND_ERROR,
        clientVersion: '5.3.1',
      })
      configRepository.getByKey.mockRejectedValueOnce(p2025)
      const warnSpy = jest.spyOn((service as any).logger, 'warn')

      await expect(service.getOfferStuckMinutes()).resolves.toBe(10)
      expect(warnSpy).not.toHaveBeenCalled()
    })

    it.each([0, 1, 10, 1440])('returns valid stored value %i without warning', async (val) => {
      configRepository.getByKey.mockImplementation(storedRow(val))
      const warnSpy = jest.spyOn((service as any).logger, 'warn')

      const result = await service.getOfferStuckMinutes()

      expect(result).toBe(val)
      expect(warnSpy).not.toHaveBeenCalled()
    })

    it.each([
      ['-1', 'number'],
      ['1441', 'number'],
      ['2.5', 'number'],
      ['not-a-number', 'string'],
    ])('warns and returns default 10 when stored value is invalid (%s, type=%s)', async (rawValue, type) => {
      configRepository.getByKey.mockImplementation(storedRow(rawValue, type))
      const warnSpy = jest.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined)

      const result = await service.getOfferStuckMinutes()

      expect(result).toBe(10)
      expect(warnSpy).toHaveBeenCalledTimes(1)
      expect(warnSpy.mock.calls[0]?.[0]).toContain(ConfigKey.OFFER_STUCK_MINUTES)
    })

    it('rethrows non-not-found database errors from getOfferStuckMinutes', async () => {
      configRepository.getByKey.mockRejectedValue(new Error('Connection refused'))

      await expect(service.getOfferStuckMinutes()).rejects.toThrow('Connection refused')
    })

    it('exposes offerStuckMinutes on getInstanceConfigSettings() and InstanceConfigSettingsDto', async () => {
      configRepository.getByKey.mockImplementation(storedRow(15))

      const settings = await service.getInstanceConfigSettings()
      const dto = new InstanceConfigSettingsDto(settings)

      expect(settings.offerStuckMinutes).toBe(15)
      expect(dto.offerStuckMinutes).toBe(15)
    })
  })

  describe('Seed, admin-only visibility, and localization codes (AC-6 & AC-7)', () => {
    it('seedInitialInstanceConfig seeds offerStuckMinutes as 10', async () => {
      const findUnique = jest.fn().mockResolvedValue(null)
      const create = jest.fn().mockResolvedValue({})
      const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined)
      const prisma = { config: { findUnique, create } } as unknown as PrismaClient

      await seedInitialInstanceConfig(prisma)
      logSpy.mockRestore()

      expect(create).toHaveBeenCalledWith({
        data: {
          key: ConfigKey.OFFER_STUCK_MINUTES,
          value: String(DEFAULT_OFFER_STUCK_MINUTES),
          type: 'number',
        },
      })
    })

    it('offerStuckMinutes is admin-only: absent from RIDER_FACING_SETTINGS (EN/EL) and MetadataPublicDto', async () => {
      expect(RIDER_FACING_SETTINGS).not.toHaveProperty(ConfigKey.OFFER_STUCK_MINUTES)
      expect(RIDER_FACING_SETTINGS_EL).not.toHaveProperty(ConfigKey.OFFER_STUCK_MINUTES)

      const settings = await service.getInstanceConfigSettings()
      const publicDto = new MetadataPublicDto(settings)
      expect(publicDto).not.toHaveProperty('offerStuckMinutes')
    })

    it('maps RIDER_HAS_JOB in ERROR_SENTENCE_CODES and defines EN/EL copy for RIDER_HAS_JOB and STUCK_OFFER codes', () => {
      expect(ERROR_SENTENCE_CODES).toContainEqual([RIDER_HAS_JOB_SENTENCE, 'RIDER_HAS_JOB'])
      expect(en.server.error.RIDER_HAS_JOB).toBe(RIDER_HAS_JOB_SENTENCE)
      expect(el.server.error.RIDER_HAS_JOB).toBeTruthy()

      expect(en.server.board.STUCK_OFFER).toContain('{{rider}}')
      expect(el.server.board.STUCK_OFFER).toContain('{{rider}}')
      expect(en.server.board.STUCK_OFFER_PAIR).toContain('{{rider}}')
      expect(en.server.board.STUCK_OFFER_PAIR).toContain('{{otherOrder}}')
      expect(el.server.board.STUCK_OFFER_PAIR).toContain('{{rider}}')
      expect(el.server.board.STUCK_OFFER_PAIR).toContain('{{otherOrder}}')
      expect(en.server.board.STUCK_OFFER_ADD_ON).toContain('{{rider}}')
      expect(en.server.board.STUCK_OFFER_ADD_ON).toContain('{{job}}')
      expect(el.server.board.STUCK_OFFER_ADD_ON).toContain('{{rider}}')
      expect(el.server.board.STUCK_OFFER_ADD_ON).toContain('{{job}}')
    })
  })
})

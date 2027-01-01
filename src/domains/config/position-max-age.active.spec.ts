import { BadRequestException, ValidationPipe } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { PrismaClient } from '@prisma/types'
import {
  DEFAULT_POSITION_MAX_AGE_MINUTES,
  POSITION_MAX_AGE_MINUTES_MAX,
  POSITION_MAX_AGE_MINUTES_MIN,
} from 'src/constants'
import { seedInitialInstanceConfig } from 'src/db-seeds/instance-config'
import { ConfigRepository } from 'src/persistence/repositories/config.repository'
import { InstanceConfigSettingsDto } from 'src/rest-api/config/admin/dtos/instance-config-settings.dto'
import { InstanceConfigSettingsAdminInput } from 'src/rest-api/config/admin/queries/instance-config-settings.admin.input'
import { ConfigKey } from 'src/shared-types'
import { RIDER_FACING_SETTINGS } from 'src/shared-types/rider-facing-settings'
import { RIDER_FACING_SETTINGS_EL } from 'src/shared-types/rider-facing-settings.el'
import { ConfigEntity } from './entities/config.entity'
import { InstanceConfigDomainService, NUMERIC_SETTING_RULES } from './instance-config.domain.service'
import { positionMaxAgeOrOff } from './position-max-age'

// Spec 0066 (row 209), AC-1 & AC-2, decision 209.3:
// - positionMaxAgeOrOff reads the setting and returns 0 (off) if reading throws.
// - positionMaxAgeMinutes lives in NUMERIC_SETTING_RULES (0 or 5..60, zeroSwitchesOff),
//   reads quietly as 0 when missing, warns and reads as 0 on a bad stored value,
//   saves through InstanceConfigDomainService and appears on the admin DTO and RIDER_FACING_SETTINGS (EN/EL).
describe('positionMaxAgeMinutes setting and positionMaxAgeOrOff (Spec 0066, AC-1 & AC-2)', () => {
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
      if (key === ConfigKey.POSITION_MAX_AGE_MINUTES) {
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

  describe('positionMaxAgeOrOff (AC-1, decision 209.3)', () => {
    it.each([0, 5, 10, 60])('returns %i without warning when getPositionMaxAgeMinutes resolves to %i', async (minutes) => {
      const config = { getPositionMaxAgeMinutes: jest.fn().mockResolvedValue(minutes) }
      const logger = { warn: jest.fn() }

      await expect(positionMaxAgeOrOff(config, logger)).resolves.toBe(minutes)
      expect(config.getPositionMaxAgeMinutes).toHaveBeenCalledTimes(1)
      expect(logger.warn).not.toHaveBeenCalled()
    })

    it('logs a warning through the given logger and returns 0 (off) when getPositionMaxAgeMinutes rejects', async () => {
      const config = { getPositionMaxAgeMinutes: jest.fn().mockRejectedValue(new Error('DB connection lost')) }
      const logger = { warn: jest.fn() }

      await expect(positionMaxAgeOrOff(config, logger)).resolves.toBe(0)
      expect(logger.warn).toHaveBeenCalledTimes(1)
      expect(logger.warn.mock.calls[0]?.[0]).toContain('positionMaxAgeMinutes')
      expect(logger.warn.mock.calls[0]?.[0]).toContain('DB connection lost')
    })

    it('logs a warning through the given logger and returns 0 (off) when getPositionMaxAgeMinutes throws synchronously', async () => {
      const config = {
        getPositionMaxAgeMinutes: jest.fn().mockImplementation(() => {
          throw new Error('Unexpected sync failure')
        }),
      }
      const logger = { warn: jest.fn() }

      await expect(positionMaxAgeOrOff(config, logger)).resolves.toBe(0)
      expect(logger.warn).toHaveBeenCalledTimes(1)
      expect(logger.warn.mock.calls[0]?.[0]).toContain('positionMaxAgeMinutes')
      expect(logger.warn.mock.calls[0]?.[0]).toContain('Unexpected sync failure')
    })

    it('still returns 0 (off) when no logger is passed and reading fails', async () => {
      const config = { getPositionMaxAgeMinutes: jest.fn().mockRejectedValue(new Error('DB connection lost')) }

      await expect(positionMaxAgeOrOff(config)).resolves.toBe(0)
    })
  })

  describe('NUMERIC_SETTING_RULES & save validation (AC-2)', () => {
    it('defines positionMaxAgeMinutes in NUMERIC_SETTING_RULES with 0 or 5..60 and zeroSwitchesOff', () => {
      const rule = NUMERIC_SETTING_RULES.find((r) => r.key === 'positionMaxAgeMinutes')

      expect(rule).toBeDefined()
      expect(rule?.mustBeInteger).toBe(true)
      expect(rule?.whyZeroIsRefused).toBeNull()
      expect(rule?.min).toBe(POSITION_MAX_AGE_MINUTES_MIN)
      expect(rule?.max).toBe(POSITION_MAX_AGE_MINUTES_MAX)
      expect(rule?.min).toBe(5)
      expect(rule?.max).toBe(60)
      expect(rule?.zeroSwitchesOff).toBe('the position age check')
    })

    it.each([1, 2, 3, 4])('refuses %i (below 5) with the zeroSwitchesOff sentence and writes nothing', async (val) => {
      await expect(service.setInstanceConfigSettings({ positionMaxAgeMinutes: val } as any)).rejects.toThrow(
        BadRequestException
      )
      await expect(service.setInstanceConfigSettings({ positionMaxAgeMinutes: val } as any)).rejects.toThrow(
        'positionMaxAgeMinutes must be 5 or more, or 0 to switch the position age check off'
      )
      expect(configRepository.saveByKey).not.toHaveBeenCalled()
    })

    it.each([61, 120])('refuses %i (above 60) and writes nothing', async (val) => {
      await expect(service.setInstanceConfigSettings({ positionMaxAgeMinutes: val } as any)).rejects.toThrow(
        BadRequestException
      )
      await expect(service.setInstanceConfigSettings({ positionMaxAgeMinutes: val } as any)).rejects.toThrow(
        'positionMaxAgeMinutes must be 60 or less'
      )
      expect(configRepository.saveByKey).not.toHaveBeenCalled()
    })

    it('refuses negative values (-1) and writes nothing', async () => {
      await expect(service.setInstanceConfigSettings({ positionMaxAgeMinutes: -1 } as any)).rejects.toThrow(
        'positionMaxAgeMinutes cannot be negative'
      )
      expect(configRepository.saveByKey).not.toHaveBeenCalled()
    })

    it('refuses fractional values (10.5) and writes nothing', async () => {
      await expect(service.setInstanceConfigSettings({ positionMaxAgeMinutes: 10.5 } as any)).rejects.toThrow(
        'positionMaxAgeMinutes must be a whole number'
      )
      expect(configRepository.saveByKey).not.toHaveBeenCalled()
    })

    it.each(['10', null, true])('refuses non-number %p and writes nothing', async (badVal) => {
      await expect(service.setInstanceConfigSettings({ positionMaxAgeMinutes: badVal } as any)).rejects.toThrow(
        'positionMaxAgeMinutes must be a number'
      )
      expect(configRepository.saveByKey).not.toHaveBeenCalled()
    })

    it.each([0, 5, 10, 60])('accepts and saves %i under ConfigKey.POSITION_MAX_AGE_MINUTES', async (val) => {
      await service.setInstanceConfigSettings({ positionMaxAgeMinutes: val })

      expect(configRepository.saveByKey).toHaveBeenCalledWith(ConfigKey.POSITION_MAX_AGE_MINUTES, val, mockTx)
    })

    it('writes a SettingChange record when positionMaxAgeMinutes changes from 0 to 10', async () => {
      configRepository.getByKey.mockRejectedValue(notFound)

      await service.setInstanceConfigSettings({ positionMaxAgeMinutes: 10 }, 'admin-user-1')

      expect(mockTx.settingChange.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          key: ConfigKey.POSITION_MAX_AGE_MINUTES,
          oldValue: 0,
          newValue: 10,
          changedByUserId: 'admin-user-1',
        }),
      })
    })

    describe('admin input ValidationPipe (@RefuseIfNotSentAsNumber)', () => {
      // Mirrors the global ValidationPipe in src/main.ts where implicit conversion turns "" into 0.
      const pipe = new ValidationPipe({ transform: true, transformOptions: { enableImplicitConversion: true } })
      const transform = (body: Record<string, unknown>) =>
        pipe.transform(body, { type: 'body', metatype: InstanceConfigSettingsAdminInput })

      it('passes real JSON numbers (0 and 10) untouched', async () => {
        const off = (await transform({ positionMaxAgeMinutes: 0 })) as InstanceConfigSettingsAdminInput
        const ten = (await transform({ positionMaxAgeMinutes: 10 })) as InstanceConfigSettingsAdminInput
        expect(off.positionMaxAgeMinutes).toBe(0)
        expect(ten.positionMaxAgeMinutes).toBe(10)
      })

      it('refuses an empty string instead of turning it into 0', async () => {
        await expect(transform({ positionMaxAgeMinutes: '' })).rejects.toThrow('positionMaxAgeMinutes cannot be empty')
      })

      it.each(['10', true, false, []])('refuses non-number JSON value %p', async (badVal) => {
        await expect(transform({ positionMaxAgeMinutes: badVal })).rejects.toThrow(
          'positionMaxAgeMinutes must be sent as a number'
        )
      })
    })
  })

  describe('getPositionMaxAgeMinutes() & getInstanceConfigSettings() (AC-2)', () => {
    it('reads a missing row quietly as 0 with NO warning', async () => {
      configRepository.getByKey.mockRejectedValue(notFound)
      const warnSpy = jest.spyOn((service as any).logger, 'warn')

      const result = await service.getPositionMaxAgeMinutes()

      expect(result).toBe(DEFAULT_POSITION_MAX_AGE_MINUTES)
      expect(result).toBe(0)
      expect(warnSpy).not.toHaveBeenCalled()
    })

    it.each([0, 5, 10, 60])('returns valid stored value %i without warning', async (val) => {
      configRepository.getByKey.mockImplementation(storedRow(val))
      const warnSpy = jest.spyOn((service as any).logger, 'warn')

      const result = await service.getPositionMaxAgeMinutes()

      expect(result).toBe(val)
      expect(warnSpy).not.toHaveBeenCalled()
    })

    it.each([
      ['1', 'number'],
      ['4', 'number'],
      ['61', 'number'],
      ['-5', 'number'],
      ['10.5', 'number'],
      ['not-a-number', 'string'],
    ])('warns and returns 0 when stored value is invalid (%s, type=%s)', async (rawValue, type) => {
      configRepository.getByKey.mockImplementation(storedRow(rawValue, type))
      const warnSpy = jest.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined)

      const result = await service.getPositionMaxAgeMinutes()

      expect(result).toBe(0)
      expect(warnSpy).toHaveBeenCalledTimes(1)
      expect(warnSpy.mock.calls[0]?.[0]).toContain(ConfigKey.POSITION_MAX_AGE_MINUTES)
    })

    it('rethrows non-not-found database errors from getPositionMaxAgeMinutes', async () => {
      configRepository.getByKey.mockRejectedValue(new Error('Connection refused'))

      await expect(service.getPositionMaxAgeMinutes()).rejects.toThrow('Connection refused')
    })

    it('includes positionMaxAgeMinutes in getInstanceConfigSettings and InstanceConfigSettingsDto', async () => {
      configRepository.getByKey.mockImplementation(storedRow(15))

      const settings = await service.getInstanceConfigSettings()
      expect(settings.positionMaxAgeMinutes).toBe(15)

      const dto = new InstanceConfigSettingsDto(settings)
      expect(dto.positionMaxAgeMinutes).toBe(15)
    })

    it('seeds positionMaxAgeMinutes as 0 (off) in seedInitialInstanceConfig', async () => {
      const created: Array<{ key: string; value: string; type: string }> = []
      jest.spyOn(console, 'log').mockImplementation(() => undefined)
      const fakePrisma = {
        config: {
          findUnique: jest.fn().mockResolvedValue(null),
          create: jest.fn().mockImplementation(async ({ data }) => {
            created.push(data)
          }),
        },
      } as unknown as PrismaClient

      await seedInitialInstanceConfig(fakePrisma)

      const seeded = created.find((row) => row.key === ConfigKey.POSITION_MAX_AGE_MINUTES)
      expect(seeded).toEqual({
        key: ConfigKey.POSITION_MAX_AGE_MINUTES,
        value: '0',
        type: 'number',
      })
    })
  })

  describe('RIDER_FACING_SETTINGS in English and Greek (AC-2)', () => {
    const context = { distanceUnit: 'KILOMETERS' as const, currency: 'EUR' }

    it('exposes positionMaxAgeMinutes in English with "off" at 0 and minutes otherwise', () => {
      const entry = RIDER_FACING_SETTINGS.positionMaxAgeMinutes
      expect(entry).toBeDefined()
      expect(entry?.label).toBe('Offers skip a rider whose phone has sent no position for')
      expect(entry?.format(0, context)).toBe('off')
      expect(entry?.format('0', context)).toBe('off')
      expect(entry?.format(10, context)).toBe('10 minutes')
      expect(entry?.format(null, context)).toBe('not set')
    })

    it('exposes positionMaxAgeMinutes in Greek with "ανενεργό" at 0 and "λεπτά" otherwise', () => {
      const entry = RIDER_FACING_SETTINGS_EL.positionMaxAgeMinutes
      expect(entry).toBeDefined()
      expect(entry?.label).toBe('Οι προτάσεις παραλείπουν διανομέα που δεν έχει στείλει θέση για')
      expect(entry?.format(0, context)).toBe('ανενεργό')
      expect(entry?.format('0', context)).toBe('ανενεργό')
      expect(entry?.format(10, context)).toBe('10 λεπτά')
      expect(entry?.format(null, context)).toBe('δεν έχει οριστεί')
    })
  })
})

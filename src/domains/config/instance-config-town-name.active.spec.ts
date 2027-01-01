import { BadRequestException, Logger, ValidationPipe } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { PrismaClientKnownRequestError } from '@prisma/client/runtime/library'
import { ConfigKey } from 'src/shared-types/config'
import { DEFAULT_FEE_PERCENTAGE_AMOUNT } from 'src/constants'
import { ConfigRepository } from 'src/persistence/repositories/config.repository'
import { InstanceConfigDomainService } from './instance-config.domain.service'
import { TOWN_NAME_TOO_LONG_MESSAGE } from './town-name'
import { codeForSentence } from 'src/localization/error-sentences'
import { en } from 'src/localization/en'
import { el } from 'src/localization/el'
import { InstanceConfigSettingsAdminInput } from 'src/rest-api/config/admin/queries/instance-config-settings.admin.input'

// Spec 0072 (AC-6): townName setting validation, coded refusal in both languages, line break collapsing,
// empty value clearing the fallback, SettingChange history, and quiet missing-row read.
describe('InstanceConfigDomainService — townName setting (Spec 0072 AC-6)', () => {
  let service: InstanceConfigDomainService
  let configRepository: jest.Mocked<ConfigRepository>
  let fileConfigService: jest.Mocked<ConfigService>
  let mockTx: { $executeRaw: jest.Mock; settingChange: { create: jest.Mock } }

  const notFoundError = new PrismaClientKnownRequestError('Record not found', {
    code: 'P2025',
    clientVersion: '5.3.1',
  })

  beforeEach(() => {
    mockTx = {
      $executeRaw: jest.fn(),
      settingChange: { create: jest.fn() },
    }
    configRepository = {
      // The full read asks for all the rows at once (row 440); this fake answers for them itself.
      snapshot: async (): Promise<unknown> => configRepository,
      getByKey: jest.fn().mockRejectedValue(notFoundError),
      saveByKey: jest.fn(),
      inTransaction: jest.fn((callback) => callback(mockTx)),
    } as unknown as jest.Mocked<ConfigRepository>

    fileConfigService = {
      get: jest.fn().mockImplementation((key: string) => {
        if (key === DEFAULT_FEE_PERCENTAGE_AMOUNT) return '10'
        return '200'
      }),
    } as unknown as jest.Mocked<ConfigService>

    service = new InstanceConfigDomainService(configRepository, fileConfigService)
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  describe('saving and validating townName', () => {
    test('refuses a 61-character townName with TOWN_NAME_TOO_LONG_MESSAGE mapped to code TOWN_NAME_TOO_LONG in en and el', async () => {
      const tooLong = 'Β'.repeat(61)

      await expect(service.setInstanceConfigSettings({ townName: tooLong }, 'admin-1')).rejects.toThrow(
        BadRequestException
      )
      await expect(service.setInstanceConfigSettings({ townName: tooLong }, 'admin-1')).rejects.toThrow(
        TOWN_NAME_TOO_LONG_MESSAGE
      )
      expect(configRepository.saveByKey).not.toHaveBeenCalled()
      expect(mockTx.settingChange.create).not.toHaveBeenCalled()

      // Coded sentence mapping and both language packs carry the refusal.
      expect(codeForSentence(TOWN_NAME_TOO_LONG_MESSAGE)).toBe('TOWN_NAME_TOO_LONG')
      expect(en.server.error.TOWN_NAME_TOO_LONG).toBe(TOWN_NAME_TOO_LONG_MESSAGE)
      expect(el.server.error.TOWN_NAME_TOO_LONG).toContain('60')
    })

    test('accepts a 60-character townName and saves it trimmed', async () => {
      const sixty = 'Β'.repeat(60)
      await service.setInstanceConfigSettings({ townName: `  ${sixty}  ` }, 'admin-1')

      expect(configRepository.saveByKey).toHaveBeenCalledWith(ConfigKey.TOWN_NAME, sixty, mockTx)
    })

    test('collapses a line break inside townName into one space before saving', async () => {
      await service.setInstanceConfigSettings({ townName: '  Βόλος\nΜαγνησίας  ' }, 'admin-1')

      expect(configRepository.saveByKey).toHaveBeenCalledWith(ConfigKey.TOWN_NAME, 'Βόλος Μαγνησίας', mockTx)
      expect(mockTx.settingChange.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          key: ConfigKey.TOWN_NAME,
          oldValue: '',
          newValue: 'Βόλος Μαγνησίας',
          changedByUserId: 'admin-1',
        }),
      })
    })

    test('saves empty string "" (clearing the fallback) and writes SettingChange history when it changes', async () => {
      // Simulate townName currently stored as "Βόλος"
      configRepository.getByKey.mockImplementation(async (key: string) => {
        if (key === ConfigKey.TOWN_NAME) return { normalizedValue: 'Βόλος' } as any
        throw notFoundError
      })

      await service.setInstanceConfigSettings({ townName: '' }, 'admin-1')

      expect(configRepository.saveByKey).toHaveBeenCalledWith(ConfigKey.TOWN_NAME, '', mockTx)
      expect(mockTx.settingChange.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          key: ConfigKey.TOWN_NAME,
          oldValue: 'Βόλος',
          newValue: '',
          changedByUserId: 'admin-1',
        }),
      })
    })

    test('writes no SettingChange row when townName is saved with the same normalized value', async () => {
      configRepository.getByKey.mockImplementation(async (key: string) => {
        if (key === ConfigKey.TOWN_NAME) return { normalizedValue: 'Βόλος' } as any
        throw notFoundError
      })

      await service.setInstanceConfigSettings({ townName: '  Βόλος  ' }, 'admin-1')

      const townHistoryCalls = mockTx.settingChange.create.mock.calls.filter(
        (call) => call[0]?.data?.key === ConfigKey.TOWN_NAME
      )
      expect(townHistoryCalls).toHaveLength(0)
    })
  })

  describe('reading townName (getTownName)', () => {
    test('returns "" quietly (no warning logged) when the config row is missing', async () => {
      const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)

      await expect(service.getTownName()).resolves.toBe('')
      expect(warnSpy).not.toHaveBeenCalled()
    })

    test('returns the stored townName trimmed when present', async () => {
      configRepository.getByKey.mockResolvedValueOnce({ normalizedValue: '  Βόλος  ' } as any)

      await expect(service.getTownName()).resolves.toBe('Βόλος')
    })

    test('warns and returns "" when a stored value is invalid (e.g. non-string or > 60 chars)', async () => {
      const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
      configRepository.getByKey.mockResolvedValueOnce({ normalizedValue: 'Β'.repeat(61) } as any)

      await expect(service.getTownName()).resolves.toBe('')
      expect(warnSpy).toHaveBeenCalledTimes(1)
    })

    test('rethrows unexpected database errors so callers can apply their own fallback', async () => {
      configRepository.getByKey.mockRejectedValueOnce(new Error('DB connection lost'))

      await expect(service.getTownName()).rejects.toThrow('DB connection lost')
    })
  })

  describe('InstanceConfigSettingsAdminInput DTO validation for townName', () => {
    const pipe = new ValidationPipe({
      transform: true,
      transformOptions: { enableImplicitConversion: true },
    })

    test('accepts a string townName (including empty string) and refuses non-strings like numbers or booleans', async () => {
      const valid = (await pipe.transform(
        { townName: 'Βόλος' },
        { type: 'body', metatype: InstanceConfigSettingsAdminInput }
      )) as InstanceConfigSettingsAdminInput
      expect(valid.townName).toBe('Βόλος')

      const empty = (await pipe.transform(
        { townName: '' },
        { type: 'body', metatype: InstanceConfigSettingsAdminInput }
      )) as InstanceConfigSettingsAdminInput
      expect(empty.townName).toBe('')

      for (const bad of [123, true, []]) {
        await expect(
          pipe.transform({ townName: bad }, { type: 'body', metatype: InstanceConfigSettingsAdminInput })
        ).rejects.toBeInstanceOf(BadRequestException)
      }
    })
  })
})

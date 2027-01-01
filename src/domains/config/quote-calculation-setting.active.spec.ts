import { Logger } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { DEFAULT_FEE_PERCENTAGE_AMOUNT, DEFAULT_QUOTE_CALCULATION_TYPE } from 'src/constants'
import { ConfigRepository } from 'src/persistence/repositories/config.repository'
import { MetadataPublicDto } from 'src/rest-api/config/public/dtos/metadata.public.dto'
import { ConfigKey, EnumQuoteCalculationType } from 'src/shared-types'
import { ConfigEntity } from './entities/config.entity'
import {
  InstanceConfigDomainService,
  isSupportedQuoteCalculationType,
} from './instance-config.domain.service'

describe('quoteCalculationType setting and startup replacement (Spec 0074, AC-2, AC-3, AC-3b, AC-6)', () => {
  let service: InstanceConfigDomainService
  let configRepository: {
    snapshot: () => Promise<unknown>
    getByKey: jest.Mock
    saveByKey: jest.Mock
    inTransaction: jest.Mock
  }
  let fileConfigService: { get: jest.Mock }
  let mockTx: { $executeRaw: jest.Mock; settingChange: { create: jest.Mock } }

  // Matches the Prisma missing-row error shape recognised by isRecordNotFoundError().
  const notFoundError = Object.assign(new Error('Record not found in config table'), { name: 'NotFoundError' })

  const storedQuoteType = (value: string) => async (key: string) => {
    if (key === ConfigKey.QUOTE_CALCULATION_TYPE) {
      return new ConfigEntity({ key, value, type: 'string' })
    }
    throw notFoundError
  }

  beforeEach(() => {
    mockTx = {
      $executeRaw: jest.fn().mockResolvedValue(1),
      settingChange: { create: jest.fn().mockResolvedValue({ id: 'change-1' }) },
    }

    configRepository = {
      // The full read asks for all the rows at once (row 440); this fake answers for them itself.
      snapshot: async (): Promise<unknown> => configRepository,
      getByKey: jest.fn().mockRejectedValue(notFoundError),
      saveByKey: jest.fn().mockResolvedValue({}),
      inTransaction: jest.fn().mockImplementation(async (callback: (tx: typeof mockTx) => unknown) => callback(mockTx)),
    }

    fileConfigService = {
      get: jest.fn().mockImplementation((key: string) => {
        if (key === DEFAULT_QUOTE_CALCULATION_TYPE) return 'BY_DISTANCE'
        if (key === DEFAULT_FEE_PERCENTAGE_AMOUNT) return '10'
        return '200'
      }),
    }

    service = new InstanceConfigDomainService(
      configRepository as unknown as ConfigRepository,
      fileConfigService as unknown as ConfigService
    )
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  describe('AC-2 & AC-6: instance config options offer only BY_DISTANCE and CUSTOM', () => {
    it('getInstanceConfigSettingsOptions().quoteCalculationType is strictly BY_DISTANCE and CUSTOM', () => {
      const options = service.getInstanceConfigSettingsOptions()
      expect(options.quoteCalculationType).toEqual(['BY_DISTANCE', 'CUSTOM'])
    })
  })

  describe('isSupportedQuoteCalculationType', () => {
    it('returns true only for BY_DISTANCE and CUSTOM', () => {
      expect(isSupportedQuoteCalculationType('BY_DISTANCE')).toBe(true)
      expect(isSupportedQuoteCalculationType('CUSTOM')).toBe(true)
      expect(isSupportedQuoteCalculationType('SURGE')).toBe(false)
      expect(isSupportedQuoteCalculationType('NIGHT')).toBe(false)
      expect(isSupportedQuoteCalculationType('')).toBe(false)
      expect(isSupportedQuoteCalculationType(null)).toBe(false)
      expect(isSupportedQuoteCalculationType(undefined)).toBe(false)
      expect(isSupportedQuoteCalculationType(123)).toBe(false)
    })
  })

  describe('AC-3: getQuoteCalculationTypeSetting falls back to BY_DISTANCE silently', () => {
    it('returns BY_DISTANCE for a stored SURGE row and logs nothing per read', async () => {
      configRepository.getByKey.mockImplementation(storedQuoteType('SURGE'))
      const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
      const logSpy = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined)
      const errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined)

      const result = await service.getQuoteCalculationTypeSetting()

      expect(result).toBe(EnumQuoteCalculationType.BY_DISTANCE)
      expect(warnSpy).not.toHaveBeenCalled()
      expect(logSpy).not.toHaveBeenCalled()
      expect(errorSpy).not.toHaveBeenCalled()
    })

    it('returns BY_DISTANCE for any other unknown stored value and logs nothing', async () => {
      configRepository.getByKey.mockImplementation(storedQuoteType('NIGHT_SURGE'))
      const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)

      const result = await service.getQuoteCalculationTypeSetting()

      expect(result).toBe(EnumQuoteCalculationType.BY_DISTANCE)
      expect(warnSpy).not.toHaveBeenCalled()
    })

    it.each([EnumQuoteCalculationType.BY_DISTANCE, EnumQuoteCalculationType.CUSTOM])(
      'returns stored supported value %s unchanged and logs nothing',
      async (supportedType) => {
        configRepository.getByKey.mockImplementation(storedQuoteType(supportedType))
        const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)

        const result = await service.getQuoteCalculationTypeSetting()

        expect(result).toBe(supportedType)
        expect(warnSpy).not.toHaveBeenCalled()
      }
    )

    it('returns BY_DISTANCE when no row is stored and env DEFAULT_QUOTE_CALCULATION_TYPE is SURGE', async () => {
      configRepository.getByKey.mockRejectedValue(notFoundError)
      fileConfigService.get.mockImplementation((key: string) =>
        key === DEFAULT_QUOTE_CALCULATION_TYPE ? 'SURGE' : '200'
      )
      jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)

      const result = await service.getQuoteCalculationTypeSetting()

      expect(result).toBe(EnumQuoteCalculationType.BY_DISTANCE)
    })

    // Review ruling (run 9): missing row AND missing env var must never throw TypeError on .toString().
    it('returns BY_DISTANCE without throwing when no row is stored and env DEFAULT_QUOTE_CALCULATION_TYPE is undefined', async () => {
      configRepository.getByKey.mockRejectedValue(notFoundError)
      fileConfigService.get.mockImplementation((key: string) =>
        key === DEFAULT_QUOTE_CALCULATION_TYPE ? undefined : '200'
      )
      jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)

      await expect(service.getQuoteCalculationTypeSetting()).resolves.toBe(EnumQuoteCalculationType.BY_DISTANCE)
    })

    it('returns CUSTOM when no row is stored and env DEFAULT_QUOTE_CALCULATION_TYPE is CUSTOM', async () => {
      configRepository.getByKey.mockRejectedValue(notFoundError)
      fileConfigService.get.mockImplementation((key: string) =>
        key === DEFAULT_QUOTE_CALCULATION_TYPE ? 'CUSTOM' : '200'
      )
      jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)

      const result = await service.getQuoteCalculationTypeSetting()

      expect(result).toBe(EnumQuoteCalculationType.CUSTOM)
    })

    it('rethrows unexpected database errors instead of masking them', async () => {
      configRepository.getByKey.mockRejectedValue(new Error('Connection timed out'))

      await expect(service.getQuoteCalculationTypeSetting()).rejects.toThrow('Connection timed out')
    })

    it('getInstanceConfigSettings and MetadataPublicDto both report BY_DISTANCE for stored SURGE and env SURGE', async () => {
      jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)

      // Case 1: stored SURGE
      configRepository.getByKey.mockImplementation(storedQuoteType('SURGE'))
      const fromStored = await service.getInstanceConfigSettings()
      expect(fromStored.quoteCalculationType).toBe(EnumQuoteCalculationType.BY_DISTANCE)
      expect(new MetadataPublicDto(fromStored).config.quoteCalculationType).toBe(EnumQuoteCalculationType.BY_DISTANCE)

      // Case 2: no row and env SURGE
      configRepository.getByKey.mockRejectedValue(notFoundError)
      fileConfigService.get.mockImplementation((key: string) => {
        if (key === DEFAULT_QUOTE_CALCULATION_TYPE) return 'SURGE'
        if (key === DEFAULT_FEE_PERCENTAGE_AMOUNT) return '10'
        return '200'
      })
      const fromEnv = await service.getInstanceConfigSettings()
      expect(fromEnv.quoteCalculationType).toBe(EnumQuoteCalculationType.BY_DISTANCE)
      expect(new MetadataPublicDto(fromEnv).config.quoteCalculationType).toBe(EnumQuoteCalculationType.BY_DISTANCE)
    })
  })

  describe('AC-3b: replaceUnsupportedQuoteCalculationType startup replacement and history row', () => {
    it('replaces stored SURGE with BY_DISTANCE, records one history row with null admin and reason, and warns once', async () => {
      configRepository.getByKey.mockImplementation(storedQuoteType('SURGE'))
      const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)

      await service.replaceUnsupportedQuoteCalculationType()

      expect(configRepository.saveByKey).toHaveBeenCalledWith(
        ConfigKey.QUOTE_CALCULATION_TYPE,
        EnumQuoteCalculationType.BY_DISTANCE,
        mockTx
      )
      expect(mockTx.settingChange.create).toHaveBeenCalledTimes(1)
      expect(mockTx.settingChange.create).toHaveBeenCalledWith({
        data: {
          key: 'quoteCalculationType',
          subject: null,
          oldValue: 'SURGE',
          newValue: EnumQuoteCalculationType.BY_DISTANCE,
          changedByUserId: null,
          reason: 'SURGE pricing removed (spec 0074)',
        },
      })
      // Filter out pre-existing Missing variable warnings from other keys read during getInstanceConfigSettings().
      const replacementWarnings = warnSpy.mock.calls
        .map((args) => args[0])
        .filter((msg) => typeof msg === 'string' && msg.includes('quoteCalculationType'))
      expect(replacementWarnings).toEqual([
        'quoteCalculationType SURGE is no longer supported; replaced by BY_DISTANCE (spec 0074)',
      ])
    })

    // Review ruling (run 9): reason and warning both name the actual stored value, not hard-coded SURGE.
    it('names the actual stored unsupported value (NIGHT) in both the history reason and the warning', async () => {
      configRepository.getByKey.mockImplementation(storedQuoteType('NIGHT'))
      const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)

      await service.replaceUnsupportedQuoteCalculationType()

      expect(mockTx.settingChange.create).toHaveBeenCalledTimes(1)
      expect(mockTx.settingChange.create).toHaveBeenCalledWith({
        data: {
          key: 'quoteCalculationType',
          subject: null,
          oldValue: 'NIGHT',
          newValue: EnumQuoteCalculationType.BY_DISTANCE,
          changedByUserId: null,
          reason: 'NIGHT pricing removed (spec 0074)',
        },
      })
      const replacementWarnings = warnSpy.mock.calls
        .map((args) => args[0])
        .filter((msg) => typeof msg === 'string' && msg.includes('quoteCalculationType'))
      expect(replacementWarnings).toEqual([
        'quoteCalculationType NIGHT is no longer supported; replaced by BY_DISTANCE (spec 0074)',
      ])
    })

    it('is a no-op on a second start once the stored value has been replaced', async () => {
      // Simulate the Config table in memory so the second call sees the saved BY_DISTANCE row.
      const store = new Map<string, string>([[ConfigKey.QUOTE_CALCULATION_TYPE, 'SURGE']])
      configRepository.getByKey.mockImplementation(async (key: string) => {
        const val = store.get(key)
        if (val !== undefined) return new ConfigEntity({ key, value: val, type: 'string' })
        throw notFoundError
      })
      configRepository.saveByKey.mockImplementation(async (key: string, value: unknown) => {
        store.set(key, String(value))
      })
      const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)

      await service.replaceUnsupportedQuoteCalculationType()

      // Clear mocks before simulating the second backend start.
      configRepository.saveByKey.mockClear()
      configRepository.inTransaction.mockClear()
      mockTx.settingChange.create.mockClear()
      warnSpy.mockClear()

      await service.replaceUnsupportedQuoteCalculationType()

      expect(configRepository.inTransaction).not.toHaveBeenCalled()
      expect(configRepository.saveByKey).not.toHaveBeenCalled()
      expect(mockTx.settingChange.create).not.toHaveBeenCalled()
      expect(warnSpy).not.toHaveBeenCalled()
    })

    it.each([EnumQuoteCalculationType.BY_DISTANCE, EnumQuoteCalculationType.CUSTOM])(
      'writes nothing and warns nothing when a supported value (%s) is already stored',
      async (supportedType) => {
        configRepository.getByKey.mockImplementation(storedQuoteType(supportedType))
        const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)

        await service.replaceUnsupportedQuoteCalculationType()

        expect(configRepository.inTransaction).not.toHaveBeenCalled()
        expect(configRepository.saveByKey).not.toHaveBeenCalled()
        expect(mockTx.settingChange.create).not.toHaveBeenCalled()
        expect(warnSpy).not.toHaveBeenCalled()
      }
    )

    it('writes nothing and logs one warning when no row exists and env DEFAULT_QUOTE_CALCULATION_TYPE is SURGE', async () => {
      configRepository.getByKey.mockRejectedValue(notFoundError)
      fileConfigService.get.mockImplementation((key: string) =>
        key === DEFAULT_QUOTE_CALCULATION_TYPE ? 'SURGE' : '200'
      )
      const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)

      await service.replaceUnsupportedQuoteCalculationType()

      expect(configRepository.inTransaction).not.toHaveBeenCalled()
      expect(configRepository.saveByKey).not.toHaveBeenCalled()
      expect(mockTx.settingChange.create).not.toHaveBeenCalled()
      expect(warnSpy).toHaveBeenCalledTimes(1)
      expect(warnSpy).toHaveBeenCalledWith('DEFAULT_QUOTE_CALCULATION_TYPE SURGE is not supported; using BY_DISTANCE')
    })

    it('writes nothing and logs one warning when no row exists and env DEFAULT_QUOTE_CALCULATION_TYPE is undefined', async () => {
      configRepository.getByKey.mockRejectedValue(notFoundError)
      fileConfigService.get.mockImplementation((key: string) =>
        key === DEFAULT_QUOTE_CALCULATION_TYPE ? undefined : '200'
      )
      const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)

      await service.replaceUnsupportedQuoteCalculationType()

      expect(configRepository.inTransaction).not.toHaveBeenCalled()
      expect(configRepository.saveByKey).not.toHaveBeenCalled()
      expect(warnSpy).toHaveBeenCalledTimes(1)
      expect(warnSpy).toHaveBeenCalledWith(
        'DEFAULT_QUOTE_CALCULATION_TYPE undefined is not supported; using BY_DISTANCE'
      )
    })

    it.each(['BY_DISTANCE', 'CUSTOM'])(
      'writes nothing and warns nothing when no row exists and env DEFAULT_QUOTE_CALCULATION_TYPE is supported (%s)',
      async (envValue) => {
        configRepository.getByKey.mockRejectedValue(notFoundError)
        fileConfigService.get.mockImplementation((key: string) =>
          key === DEFAULT_QUOTE_CALCULATION_TYPE ? envValue : '200'
        )
        const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)

        await service.replaceUnsupportedQuoteCalculationType()

        expect(configRepository.inTransaction).not.toHaveBeenCalled()
        expect(configRepository.saveByKey).not.toHaveBeenCalled()
        expect(warnSpy).not.toHaveBeenCalled()
      }
    )

    it('does not log the replaced warning if saving fails, and lets the error reject for onModuleInit to catch', async () => {
      configRepository.getByKey.mockImplementation(storedQuoteType('SURGE'))
      configRepository.inTransaction.mockRejectedValue(new Error('DB write failed'))
      const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)

      await expect(service.replaceUnsupportedQuoteCalculationType()).rejects.toThrow('DB write failed')

      expect(warnSpy).not.toHaveBeenCalled()
    })

    it('propagates unexpected DB errors while reading the stored row', async () => {
      configRepository.getByKey.mockRejectedValue(new Error('DB offline'))

      await expect(service.replaceUnsupportedQuoteCalculationType()).rejects.toThrow('DB offline')
      expect(configRepository.saveByKey).not.toHaveBeenCalled()
    })
  })

  describe('AC-3b: setInstanceConfigSettings uses raw stored before value and stores reason', () => {
    it('records oldValue SURGE (not fallback BY_DISTANCE) and reason when saving BY_DISTANCE over a stored SURGE', async () => {
      configRepository.getByKey.mockImplementation(storedQuoteType('SURGE'))
      jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)

      await service.setInstanceConfigSettings(
        { quoteCalculationType: EnumQuoteCalculationType.BY_DISTANCE },
        null,
        'SURGE pricing removed (spec 0074)'
      )

      expect(mockTx.settingChange.create).toHaveBeenCalledTimes(1)
      expect(mockTx.settingChange.create).toHaveBeenCalledWith({
        data: {
          key: 'quoteCalculationType',
          subject: null,
          oldValue: 'SURGE',
          newValue: EnumQuoteCalculationType.BY_DISTANCE,
          changedByUserId: null,
          reason: 'SURGE pricing removed (spec 0074)',
        },
      })
    })

    it('writes reason null on a normal two-argument admin save', async () => {
      configRepository.getByKey.mockImplementation(storedQuoteType('BY_DISTANCE'))
      jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)

      await service.setInstanceConfigSettings(
        { quoteCalculationType: EnumQuoteCalculationType.CUSTOM },
        'admin-user-1'
      )

      expect(mockTx.settingChange.create).toHaveBeenCalledTimes(1)
      expect(mockTx.settingChange.create).toHaveBeenCalledWith({
        data: {
          key: 'quoteCalculationType',
          subject: null,
          oldValue: EnumQuoteCalculationType.BY_DISTANCE,
          newValue: EnumQuoteCalculationType.CUSTOM,
          changedByUserId: 'admin-user-1',
          reason: null,
        },
      })
    })
  })
})

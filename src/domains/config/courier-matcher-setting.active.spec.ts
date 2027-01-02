import { BadRequestException, ConflictException, Logger } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { ModuleRef } from '@nestjs/core'
import { DEFAULT_COURIER_MATCHER_TYPE, DEFAULT_FEE_PERCENTAGE_AMOUNT } from 'src/constants'
import { ConfigRepository } from 'src/persistence/repositories/config.repository'
import { MetadataPublicDto } from 'src/rest-api/config/public/dtos/metadata.public.dto'
import { CourierMatcherService } from 'src/services/courier-matcher/courier-matcher.service'
import { ConfigKey, EnumCourierMatcherType } from 'src/shared-types'
import { courierMatcherChoices, isRefusedCourierMatcher } from './courier-matcher-choices'
import { ConfigDomainService } from './config.domain.service'
import { ConfigEntity } from './entities/config.entity'
import { InstanceConfigDomainService } from './instance-config.domain.service'

const PRODUCTION_MATCHERS = [
  EnumCourierMatcherType.NEAREST_COURIER,
  EnumCourierMatcherType.COURIER_SENIORITY,
  EnumCourierMatcherType.FAIRNESS,
]

describe('STATIC courierMatcherType restriction in production (Row 449)', () => {
  const originalNodeEnv = process.env.NODE_ENV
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

  const storedMatcher = (value: string) => async (key: string) => {
    if (key === ConfigKey.COURIER_MATCHER_TYPE) return new ConfigEntity({ key, value, type: 'string' })
    throw notFoundError
  }

  const setNodeEnv = (value: string | undefined) => {
    if (value === undefined) delete process.env.NODE_ENV
    else process.env.NODE_ENV = value
  }

  const makeMatcherService = (resolve = jest.fn()) =>
    new CourierMatcherService(
      { resolve } as unknown as ModuleRef,
      { instanceConfig: service } as unknown as ConfigDomainService
    )

  const memoryStore = (initial: [string, string][] = []) => {
    const store = new Map<string, string>(initial)
    configRepository.getByKey.mockImplementation(async (key: string) => {
      const val = store.get(key)
      if (val !== undefined) return new ConfigEntity({ key, value: val, type: 'string' })
      throw notFoundError
    })
    configRepository.saveByKey.mockImplementation(async (key: string, value: unknown) => {
      store.set(key, String(value))
    })
    return store
  }

  beforeEach(() => {
    mockTx = {
      $executeRaw: jest.fn().mockResolvedValue(1),
      settingChange: { create: jest.fn().mockResolvedValue({ id: 'change-1' }) },
    }
    configRepository = {
      // The full read asks for a snapshot of all rows at once; this fake answers for them itself.
      snapshot: async (): Promise<unknown> => configRepository,
      getByKey: jest.fn().mockRejectedValue(notFoundError),
      saveByKey: jest.fn().mockResolvedValue({}),
      inTransaction: jest.fn().mockImplementation(async (cb: (tx: typeof mockTx) => unknown) => cb(mockTx)),
    }
    fileConfigService = {
      get: jest.fn().mockImplementation((key: string) => {
        if (key === DEFAULT_COURIER_MATCHER_TYPE) return EnumCourierMatcherType.FAIRNESS
        if (key === DEFAULT_FEE_PERCENTAGE_AMOUNT) return '10'
        return '200'
      }),
    }
    service = new InstanceConfigDomainService(
      configRepository as unknown as ConfigRepository,
      fileConfigService as unknown as ConfigService
    )
  })

  // Always restore NODE_ENV so other test files in the same Jest worker are never affected.
  afterEach(() => {
    setNodeEnv(originalNodeEnv)
    jest.restoreAllMocks()
  })

  describe('options and refusal in production', () => {
    beforeEach(() => setNodeEnv('production'))

    test('options omit STATIC and keep NEAREST_COURIER, COURIER_SENIORITY and FAIRNESS', () => {
      expect(courierMatcherChoices()).toEqual(PRODUCTION_MATCHERS)
      expect(service.getInstanceConfigSettingsOptions().courierMatcherType).toEqual(PRODUCTION_MATCHERS)
      expect(isRefusedCourierMatcher(EnumCourierMatcherType.STATIC)).toBe(true)
      expect(isRefusedCourierMatcher(EnumCourierMatcherType.FAIRNESS)).toBe(false)
    })

    test('saving STATIC fails with 400 SETTING_NOT_A_CHOICE naming no STATIC and writes nothing', async () => {
      let thrown: unknown
      try {
        await service.setInstanceConfigSettings(
          { courierMatcherType: EnumCourierMatcherType.STATIC, maxAssignmentDistance: 77 },
          'admin-1'
        )
      } catch (err) {
        thrown = err
      }

      expect(thrown).toBeInstanceOf(BadRequestException)
      const body = (thrown as BadRequestException).getResponse() as {
        code: string
        message: string
        params: { setting: string; choices: string }
      }
      expect(body.code).toBe('SETTING_NOT_A_CHOICE')
      expect(body.params.setting).toBe('courierMatcherType')
      expect(body.params.choices).not.toContain('STATIC')
      expect(body.params.choices).toContain('FAIRNESS')
      expect(body.message).not.toContain('STATIC')
      expect(configRepository.inTransaction).not.toHaveBeenCalled()
      expect(configRepository.saveByKey).not.toHaveBeenCalled()
    })

    test('other matchers can still be saved and read back in production', async () => {
      jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
      const store = memoryStore()
      await service.setInstanceConfigSettings({ courierMatcherType: EnumCourierMatcherType.NEAREST_COURIER }, 'admin-1')
      expect(store.get(ConfigKey.COURIER_MATCHER_TYPE)).toBe(EnumCourierMatcherType.NEAREST_COURIER)
      expect(await service.getCourierMatcherTypeSetting()).toBe(EnumCourierMatcherType.NEAREST_COURIER)
    })
  })

  describe('outside production (development, test, or NODE_ENV unset)', () => {
    test.each(['development', 'test', undefined])(
      'NODE_ENV=%s offers STATIC, saves it, reads it back, and resolves the STATIC matcher',
      async (env) => {
        setNodeEnv(env)
        jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined)
        jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)

        expect(service.getInstanceConfigSettingsOptions().courierMatcherType).toContain(EnumCourierMatcherType.STATIC)
        const store = memoryStore()

        await service.setInstanceConfigSettings({ courierMatcherType: EnumCourierMatcherType.STATIC }, 'admin-1')
        expect(store.get(ConfigKey.COURIER_MATCHER_TYPE)).toBe(EnumCourierMatcherType.STATIC)
        expect(await service.getCourierMatcherTypeSetting()).toBe(EnumCourierMatcherType.STATIC)

        const resolve = jest.fn().mockResolvedValue({ findCourierForDelivery: jest.fn().mockResolvedValue(null) })
        const matcherService = makeMatcherService(resolve)
        expect(await matcherService.getMatcherType()).toBe(EnumCourierMatcherType.STATIC)
        await matcherService.findCourierForDelivery({} as never)
        expect(resolve).toHaveBeenCalledWith(EnumCourierMatcherType.STATIC)
      }
    )

    test.each(['development', 'test', undefined])(
      'NODE_ENV=%s: findCourierForDelivery with explicit STATIC or temporarilySetStaticMatcher(STATIC) runs STATIC',
      async (env) => {
        setNodeEnv(env)
        jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined)
        const staticFind = jest.fn().mockResolvedValue({ courierId: 'test-courier' })
        const fairnessFind = jest.fn().mockResolvedValue({ courierId: 'fair-courier' })
        const resolve = jest.fn().mockImplementation(async (type: EnumCourierMatcherType) => ({
          findCourierForDelivery: type === EnumCourierMatcherType.STATIC ? staticFind : fairnessFind,
        }))
        const matcherService = makeMatcherService(resolve)
        const input = { pickupLocation: { latitude: 39.36, longitude: 22.94 } } as never

        // Explicit STATIC argument runs the STATIC matcher outside production.
        const directResult = await matcherService.findCourierForDelivery(input, EnumCourierMatcherType.STATIC)
        expect(resolve).toHaveBeenCalledWith(EnumCourierMatcherType.STATIC)
        expect(staticFind).toHaveBeenCalledWith(input)
        expect(fairnessFind).not.toHaveBeenCalled()
        expect(directResult).toEqual({ courierId: 'test-courier' })

        // temporarilySetStaticMatcher(STATIC) also runs STATIC outside production.
        resolve.mockClear()
        staticFind.mockClear()
        let tempResult: unknown
        await matcherService.temporarilySetStaticMatcher(EnumCourierMatcherType.STATIC, async () => {
          tempResult = await matcherService.findCourierForDelivery(input)
        })
        expect(resolve).toHaveBeenCalledWith(EnumCourierMatcherType.STATIC)
        expect(staticFind).toHaveBeenCalledWith(input)
        expect(fairnessFind).not.toHaveBeenCalled()
        expect(tempResult).toEqual({ courierId: 'test-courier' })
      }
    )

    test.each(['development', 'test', undefined])(
      'NODE_ENV=%s: startup replacement reads nothing and writes nothing',
      async (env) => {
        setNodeEnv(env)
        configRepository.getByKey.mockImplementation(storedMatcher(EnumCourierMatcherType.STATIC))
        fileConfigService.get.mockImplementation((key: string) =>
          key === DEFAULT_COURIER_MATCHER_TYPE ? EnumCourierMatcherType.STATIC : '10'
        )
        const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)

        await service.replaceRefusedCourierMatcherType()

        expect(configRepository.getByKey).not.toHaveBeenCalled()
        expect(fileConfigService.get).not.toHaveBeenCalled()
        expect(configRepository.inTransaction).not.toHaveBeenCalled()
        expect(configRepository.saveByKey).not.toHaveBeenCalled()
        expect(warnSpy).not.toHaveBeenCalled()
      }
    )
  })

  describe('reading and startup replacement in production', () => {
    beforeEach(() => setNodeEnv('production'))

    test('stored STATIC and env STATIC both read as FAIRNESS across reader, settings, metadata and matcher', async () => {
      jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined)
      const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
      const resolve = jest.fn().mockResolvedValue({ findCourierForDelivery: jest.fn().mockResolvedValue(null) })
      const matcherService = makeMatcherService(resolve)

      // Stored STATIC row: reader returns FAIRNESS silently.
      configRepository.getByKey.mockImplementation(storedMatcher(EnumCourierMatcherType.STATIC))
      expect(await service.getCourierMatcherTypeSetting()).toBe(EnumCourierMatcherType.FAIRNESS)
      expect(warnSpy).not.toHaveBeenCalled()
      expect(await matcherService.getMatcherType()).toBe(EnumCourierMatcherType.FAIRNESS)
      await matcherService.findCourierForDelivery({} as never)
      expect(resolve).toHaveBeenCalledWith(EnumCourierMatcherType.FAIRNESS)

      const fromStored = await service.getInstanceConfigSettings()
      expect(fromStored.courierMatcherType).toBe(EnumCourierMatcherType.FAIRNESS)
      expect(new MetadataPublicDto(fromStored).config.courierMatcherType).toBe(EnumCourierMatcherType.FAIRNESS)

      // Env DEFAULT_COURIER_MATCHER_TYPE=STATIC with no DB row.
      configRepository.getByKey.mockRejectedValue(notFoundError)
      fileConfigService.get.mockImplementation((key: string) =>
        key === DEFAULT_COURIER_MATCHER_TYPE ? EnumCourierMatcherType.STATIC : '10'
      )
      expect(await service.getCourierMatcherTypeSetting()).toBe(EnumCourierMatcherType.FAIRNESS)
      expect(await matcherService.getMatcherType()).toBe(EnumCourierMatcherType.FAIRNESS)
      const fromEnv = await service.getInstanceConfigSettings()
      expect(fromEnv.courierMatcherType).toBe(EnumCourierMatcherType.FAIRNESS)
      expect(new MetadataPublicDto(fromEnv).config.courierMatcherType).toBe(EnumCourierMatcherType.FAIRNESS)
    })

    test('replaces stored STATIC once with FAIRNESS, writes one SettingChange with oldValue STATIC, warns once; second start is a no-op', async () => {
      const store = memoryStore([[ConfigKey.COURIER_MATCHER_TYPE, EnumCourierMatcherType.STATIC]])
      const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)

      await service.replaceRefusedCourierMatcherType()

      expect(store.get(ConfigKey.COURIER_MATCHER_TYPE)).toBe(EnumCourierMatcherType.FAIRNESS)
      expect(mockTx.settingChange.create).toHaveBeenCalledTimes(1)
      expect(mockTx.settingChange.create).toHaveBeenCalledWith({
        data: {
          key: ConfigKey.COURIER_MATCHER_TYPE,
          subject: null,
          oldValue: EnumCourierMatcherType.STATIC,
          newValue: EnumCourierMatcherType.FAIRNESS,
          changedByUserId: null,
          reason: 'The test matcher cannot run in production',
        },
      })
      expect(warnSpy.mock.calls.filter((c) => String(c[0]).includes('STATIC'))).toHaveLength(1)

      // Second start sees FAIRNESS and does nothing.
      configRepository.inTransaction.mockClear()
      configRepository.saveByKey.mockClear()
      mockTx.settingChange.create.mockClear()
      warnSpy.mockClear()

      await service.replaceRefusedCourierMatcherType()

      expect(configRepository.inTransaction).not.toHaveBeenCalled()
      expect(configRepository.saveByKey).not.toHaveBeenCalled()
      expect(mockTx.settingChange.create).not.toHaveBeenCalled()
      expect(warnSpy).not.toHaveBeenCalled()
    })

    test('STATIC only in .env writes nothing and warns once; other stored matchers are left alone', async () => {
      const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
      fileConfigService.get.mockImplementation((key: string) =>
        key === DEFAULT_COURIER_MATCHER_TYPE ? EnumCourierMatcherType.STATIC : '10'
      )

      await service.replaceRefusedCourierMatcherType()
      expect(configRepository.inTransaction).not.toHaveBeenCalled()
      expect(configRepository.saveByKey).not.toHaveBeenCalled()
      expect(warnSpy).toHaveBeenCalledTimes(1)

      for (const other of PRODUCTION_MATCHERS) {
        warnSpy.mockClear()
        configRepository.getByKey.mockImplementation(storedMatcher(other))
        await service.replaceRefusedCourierMatcherType()
        expect(configRepository.inTransaction).not.toHaveBeenCalled()
        expect(warnSpy).not.toHaveBeenCalled()
      }
    })

    test('a startup replacement failure is logged by CourierMatcherService.onModuleInit without stopping startup', async () => {
      configRepository.getByKey.mockRejectedValue(new Error('DB temporarily down'))
      const errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined)

      await expect(makeMatcherService().onModuleInit()).resolves.toBeUndefined()
      expect(errorSpy).toHaveBeenCalledTimes(1)
    })

    test('findCourierForDelivery with explicit STATIC or temporarilySetStaticMatcher(STATIC) runs FAIRNESS in production', async () => {
      jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined)
      const staticFind = jest.fn().mockResolvedValue({ courierId: 'test-courier' })
      const fairnessFind = jest.fn().mockResolvedValue({ courierId: 'fair-courier' })
      const nearestFind = jest.fn().mockResolvedValue({ courierId: 'near-courier' })
      const resolve = jest.fn().mockImplementation(async (type: EnumCourierMatcherType) => {
        if (type === EnumCourierMatcherType.STATIC) return { findCourierForDelivery: staticFind }
        if (type === EnumCourierMatcherType.NEAREST_COURIER) return { findCourierForDelivery: nearestFind }
        return { findCourierForDelivery: fairnessFind }
      })
      const matcherService = makeMatcherService(resolve)
      const input = { pickupLocation: { latitude: 39.36, longitude: 22.94 } } as never

      // Calling with STATIC directly must still resolve FAIRNESS in production.
      const directResult = await matcherService.findCourierForDelivery(input, EnumCourierMatcherType.STATIC)
      expect(resolve).toHaveBeenCalledWith(EnumCourierMatcherType.FAIRNESS)
      expect(resolve).not.toHaveBeenCalledWith(EnumCourierMatcherType.STATIC)
      expect(fairnessFind).toHaveBeenCalledWith(input)
      expect(staticFind).not.toHaveBeenCalled()
      expect(directResult).toEqual({ courierId: 'fair-courier' })

      // Calling inside temporarilySetStaticMatcher(STATIC) must also resolve FAIRNESS in production.
      resolve.mockClear()
      fairnessFind.mockClear()
      let tempResult: unknown
      await matcherService.temporarilySetStaticMatcher(EnumCourierMatcherType.STATIC, async () => {
        tempResult = await matcherService.findCourierForDelivery(input)
      })
      expect(resolve).toHaveBeenCalledWith(EnumCourierMatcherType.FAIRNESS)
      expect(resolve).not.toHaveBeenCalledWith(EnumCourierMatcherType.STATIC)
      expect(fairnessFind).toHaveBeenCalledWith(input)
      expect(staticFind).not.toHaveBeenCalled()
      expect(tempResult).toEqual({ courierId: 'fair-courier' })

      // Another explicit matcher (NEAREST_COURIER) is still allowed in production.
      resolve.mockClear()
      const nearestResult = await matcherService.findCourierForDelivery(input, EnumCourierMatcherType.NEAREST_COURIER)
      expect(resolve).toHaveBeenCalledWith(EnumCourierMatcherType.NEAREST_COURIER)
      expect(nearestFind).toHaveBeenCalledWith(input)
      expect(nearestResult).toEqual({ courierId: 'near-courier' })
    })

    test.each([
      ['with an existing updatedAt stamp', '2026-01-01T00:00:00.000Z'],
      ['when updatedAt was initially unset', null],
    ])(
      'if an admin saves NEAREST_COURIER between startup reading STATIC and writing (%s), NEAREST_COURIER stays with no startup history row or warning',
      async (_label, initialUpdatedAt) => {
        const initial: [string, string][] = [[ConfigKey.COURIER_MATCHER_TYPE, EnumCourierMatcherType.STATIC]]
        if (initialUpdatedAt !== null) initial.push([ConfigKey.UPDATED_AT, initialUpdatedAt])
        const store = memoryStore(initial)
        const baseGetByKey = configRepository.getByKey.getMockImplementation()!
        let adminSavedInBetween = false

        // Simulate an admin saving NEAREST_COURIER right after startup reads STATIC and before startup writes.
        configRepository.getByKey.mockImplementation(async (key: string) => {
          const entity = await baseGetByKey(key)
          if (key === ConfigKey.COURIER_MATCHER_TYPE && !adminSavedInBetween) {
            adminSavedInBetween = true
            store.set(ConfigKey.COURIER_MATCHER_TYPE, EnumCourierMatcherType.NEAREST_COURIER)
            store.set(ConfigKey.UPDATED_AT, '2026-01-02T00:00:00.000Z')
          }
          return entity
        })

        const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
        const errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined)

        // Direct call refuses with ConflictException (SETTINGS_CHANGED) and writes nothing.
        await expect(service.replaceRefusedCourierMatcherType()).rejects.toBeInstanceOf(ConflictException)
        expect(store.get(ConfigKey.COURIER_MATCHER_TYPE)).toBe(EnumCourierMatcherType.NEAREST_COURIER)
        expect(mockTx.settingChange.create).not.toHaveBeenCalled()
        expect(warnSpy.mock.calls.filter((c) => String(c[0]).includes('replaced by'))).toHaveLength(0)
        expect(warnSpy.mock.calls.filter((c) => String(c[0]).includes('STATIC'))).toHaveLength(0)

        // Through onModuleInit, the conflict is caught cleanly so startup still finishes with NEAREST_COURIER intact.
        store.set(ConfigKey.COURIER_MATCHER_TYPE, EnumCourierMatcherType.STATIC)
        if (initialUpdatedAt !== null) store.set(ConfigKey.UPDATED_AT, initialUpdatedAt)
        else store.delete(ConfigKey.UPDATED_AT)
        adminSavedInBetween = false
        warnSpy.mockClear()
        errorSpy.mockClear()
        mockTx.settingChange.create.mockClear()

        await expect(makeMatcherService().onModuleInit()).resolves.toBeUndefined()
        expect(store.get(ConfigKey.COURIER_MATCHER_TYPE)).toBe(EnumCourierMatcherType.NEAREST_COURIER)
        expect(mockTx.settingChange.create).not.toHaveBeenCalled()
        expect(warnSpy.mock.calls.filter((c) => String(c[0]).includes('replaced by'))).toHaveLength(0)
        expect(warnSpy.mock.calls.filter((c) => String(c[0]).includes('STATIC'))).toHaveLength(0)
        expect(errorSpy).toHaveBeenCalledTimes(1)
      }
    )

    test('an admin saving FAIRNESS while STATIC is still stored leaves a SettingChange with oldValue STATIC and that admin', async () => {
      jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
      const store = memoryStore([[ConfigKey.COURIER_MATCHER_TYPE, EnumCourierMatcherType.STATIC]])

      await service.setInstanceConfigSettings({ courierMatcherType: EnumCourierMatcherType.FAIRNESS }, 'admin-42')

      expect(store.get(ConfigKey.COURIER_MATCHER_TYPE)).toBe(EnumCourierMatcherType.FAIRNESS)
      expect(mockTx.settingChange.create).toHaveBeenCalledTimes(1)
      expect(mockTx.settingChange.create).toHaveBeenCalledWith({
        data: {
          key: ConfigKey.COURIER_MATCHER_TYPE,
          subject: null,
          oldValue: EnumCourierMatcherType.STATIC,
          newValue: EnumCourierMatcherType.FAIRNESS,
          changedByUserId: 'admin-42',
          reason: null,
        },
      })

      // Saving FAIRNESS again once FAIRNESS is stored records no duplicate history line.
      mockTx.settingChange.create.mockClear()
      await service.setInstanceConfigSettings({ courierMatcherType: EnumCourierMatcherType.FAIRNESS }, 'admin-42')
      expect(mockTx.settingChange.create).not.toHaveBeenCalled()
    })
  })
})

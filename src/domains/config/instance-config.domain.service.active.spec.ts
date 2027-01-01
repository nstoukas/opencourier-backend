import { BadRequestException, Logger, ValidationPipe } from '@nestjs/common'
import {
  InstanceConfigDomainService,
  NUMERIC_SETTING_RULES,
  assertFeeWithinCeiling,
  isSameSettingValue,
} from './instance-config.domain.service'
import { ConfigRepository } from '../../persistence/repositories/config.repository'
import { ConfigService } from '@nestjs/config'
import {
  ConfigKey,
  EnumCourierMatcherType,
  EnumCurrency,
  FALLBACK_REASSIGNMENT_PAYOUT_POLICIES,
  FALLBACK_REASSIGNMENT_PAYOUT_DEFAULT_POLICY,
} from 'src/shared-types'
import { InstanceConfigSettingsInput } from 'src/rest-api/config/admin/queries/instance-config-settings.input'
import { InstanceConfigSettingsAdminInput } from 'src/rest-api/config/admin/queries/instance-config-settings.admin.input'
import { InstanceConfigSettingsDto } from 'src/rest-api/config/admin/dtos/instance-config-settings.dto'
import {
  DEFAULT_QUOTE_RATE_PER_DISTANCE_UNIT,
  DEFAULT_QUOTE_BASE_FEE,
  DEFAULT_FEE_PERCENTAGE_AMOUNT,
  DEFAULT_FEE_PERCENTAGE_CEILING,
  FEE_PERCENTAGE_CEILING_MIN,
  FEE_PERCENTAGE_CEILING_MAX,
  DEFAULT_ARRIVAL_RADIUS_METRES,
  ARRIVAL_RADIUS_METRES_MIN,
  ARRIVAL_RADIUS_METRES_MAX,
  DEFAULT_SOS_LOCATION_RETENTION_DAYS,
  SOS_LOCATION_RETENTION_DAYS_MIN,
  SOS_LOCATION_RETENTION_DAYS_MAX,
} from 'src/constants'
import { ConfigEntity } from './entities/config.entity'
import { DISPATCH_PHONE_NUMBER_REFUSAL } from './dispatch-phone-number'
import { PrismaClientKnownRequestError } from '@prisma/client/runtime/library'
import { PRISMA_RECORD_NOT_FOUND_ERROR } from 'src/prisma.util'

describe('InstanceConfigDomainService', () => {
  let service: InstanceConfigDomainService
  let configRepository: jest.Mocked<ConfigRepository>
  let fileConfigService: jest.Mocked<ConfigService>
  let mockTx: any

  beforeEach(() => {
    mockTx = {
      // The save takes a lock first (one save at a time); the fake transaction accepts it.
      $executeRaw: jest.fn(),
      settingChange: {
        create: jest.fn(),
      },
    }

    configRepository = {
      // The full read asks for all the rows at once (row 440); this fake answers for them itself.
      snapshot: async (): Promise<unknown> => configRepository,
      getByKey: jest.fn(),
      saveByKey: jest.fn(),
      inTransaction: jest.fn((callback) => callback(mockTx)),
    } as any

    fileConfigService = {
      get: jest.fn().mockImplementation((key: string) => {
        if (key === DEFAULT_FEE_PERCENTAGE_AMOUNT) return '10'
        return '200'
      }),
    } as any

    service = new InstanceConfigDomainService(configRepository, fileConfigService)
  })

  describe('getReassignmentPayoutPolicies', () => {
    it('returns stored policies when valid (numbers in 0-100)', async () => {
      configRepository.getByKey.mockResolvedValue(
        new ConfigEntity({
          key: ConfigKey.REASSIGNMENT_PAYOUT_POLICIES,
          value: JSON.stringify({ FULL: 100, CUSTOM: 75 }),
          type: 'object',
        })
      )

      const policies = await service.getReassignmentPayoutPolicies()
      expect(policies).toEqual({ FULL: 100, CUSTOM: 75 })
    })

    it('falls back to default policies when a value is out of range (>100)', async () => {
      configRepository.getByKey.mockResolvedValue(
        new ConfigEntity({
          key: ConfigKey.REASSIGNMENT_PAYOUT_POLICIES,
          value: JSON.stringify({ OVER_PAY: 150 }),
          type: 'object',
        })
      )

      const policies = await service.getReassignmentPayoutPolicies()
      expect(policies).toEqual(FALLBACK_REASSIGNMENT_PAYOUT_POLICIES)
    })
  })

  describe('setInstanceConfigSettings', () => {
    // Helper to simulate a record not found error from Prisma
    const notFoundError = new Error('Record not found in config table')
    notFoundError.name = 'NotFoundError'

    // Helper for default-only update tests where only a stored menu exists
    const storedMenuOnly = async (key: string) => {
      if (key === ConfigKey.REASSIGNMENT_PAYOUT_POLICIES) {
        return new ConfigEntity({
          key: ConfigKey.REASSIGNMENT_PAYOUT_POLICIES,
          value: JSON.stringify({ FULL_COMPENSATION: 100, HALF_COMPENSATION: 50 }),
          type: 'object',
        })
      }
      throw notFoundError
    }

    it('throws BadRequestException when saving policy values out of range', async () => {
      await expect(
        service.setInstanceConfigSettings({
          reassignmentPayoutPolicies: { BAD: 120 },
        })
      ).rejects.toThrow(BadRequestException)
    })

    it('throws BadRequestException when default policy is not a key in policies menu (Case A)', async () => {
      await expect(
        service.setInstanceConfigSettings({
          reassignmentPayoutPolicies: { FULL: 100 },
          reassignmentPayoutDefaultPolicy: 'NON_EXISTENT',
        })
      ).rejects.toThrow(BadRequestException)
    })

    // Test Plan A Case 1: Narrower menu that drops the stored default is rejected
    it('throws BadRequestException naming stored default and allowed keys when narrowing menu drops stored default (Case B)', async () => {
      configRepository.getByKey.mockImplementation(async (key: string) => {
        if (key === ConfigKey.REASSIGNMENT_PAYOUT_POLICIES) {
          return new ConfigEntity({
            key: ConfigKey.REASSIGNMENT_PAYOUT_POLICIES,
            value: JSON.stringify({ FULL_COMPENSATION: 100, HALF_COMPENSATION: 50 }),
            type: 'object',
          })
        }
        if (key === ConfigKey.REASSIGNMENT_PAYOUT_DEFAULT_POLICY) {
          return new ConfigEntity({
            key: ConfigKey.REASSIGNMENT_PAYOUT_DEFAULT_POLICY,
            value: 'HALF_COMPENSATION',
            type: 'string',
          })
        }
        throw notFoundError
      })

      // Run the rejected write once and keep the error, inspecting it directly
      const error = await service
        .setInstanceConfigSettings({ reassignmentPayoutPolicies: { FULL_COMPENSATION: 100 } })
        .catch((e) => e)

      expect(error).toBeInstanceOf(BadRequestException)
      expect(error.message).toContain('the stored default policy')
      expect(error.message).toContain('HALF_COMPENSATION')
      expect(error.message).toContain('FULL_COMPENSATION')
      expect(error.message).toContain(
        'Send reassignmentPayoutDefaultPolicy together with reassignmentPayoutPolicies'
      )
    })

    it('names the in-code fallback, not a stored row, when no default policy has ever been stored (Case B)', async () => {
      configRepository.getByKey.mockImplementation(async () => {
        throw notFoundError
      })

      const error = await service
        .setInstanceConfigSettings({ reassignmentPayoutPolicies: { NO_COMPENSATION: 0 } })
        .catch((e) => e)

      expect(error).toBeInstanceOf(BadRequestException)
      expect(error.message).toContain('no stored default policy')
      expect(error.message).toContain(FALLBACK_REASSIGNMENT_PAYOUT_DEFAULT_POLICY)
      expect(error.message).toContain('NO_COMPENSATION')
      expect(error.message).toContain(
        'Send reassignmentPayoutDefaultPolicy together with reassignmentPayoutPolicies'
      )
      expect(error.message).not.toContain('the stored default policy')
      expect(configRepository.saveByKey).not.toHaveBeenCalled()
    })

    it('accepts a default-only update when the key is on the stored menu', async () => {
      configRepository.getByKey.mockImplementation(storedMenuOnly)

      await service.setInstanceConfigSettings({ reassignmentPayoutDefaultPolicy: 'HALF_COMPENSATION' })

      expect(configRepository.saveByKey).toHaveBeenCalledWith(
        ConfigKey.REASSIGNMENT_PAYOUT_DEFAULT_POLICY,
        'HALF_COMPENSATION',
        mockTx
      )
      expect(configRepository.saveByKey).not.toHaveBeenCalledWith(
        ConfigKey.REASSIGNMENT_PAYOUT_POLICIES,
        expect.anything(),
        mockTx
      )
      expect(configRepository.saveByKey).toHaveBeenCalledWith(ConfigKey.UPDATED_AT, expect.any(String), mockTx)
    })

    it('rejects a default-only update when the key is not on the stored menu', async () => {
      configRepository.getByKey.mockImplementation(storedMenuOnly)

      const error = await service
        .setInstanceConfigSettings({ reassignmentPayoutDefaultPolicy: 'NO_COMPENSATION' })
        .catch((e) => e)

      expect(error).toBeInstanceOf(BadRequestException)
      expect(error.message).toContain('NO_COMPENSATION')
      expect(configRepository.saveByKey).not.toHaveBeenCalled()
    })

    // Test Plan A Case 2: A rejected write leaves the Config table untouched
    it('leaves the Config table completely untouched (saveByKey not called) when validation fails', async () => {
      configRepository.getByKey.mockImplementation(async (key: string) => {
        if (key === ConfigKey.REASSIGNMENT_PAYOUT_DEFAULT_POLICY) {
          return new ConfigEntity({
            key: ConfigKey.REASSIGNMENT_PAYOUT_DEFAULT_POLICY,
            value: 'HALF_COMPENSATION',
            type: 'string',
          })
        }
        throw notFoundError
      })

      // Call with unrelated fields alongside a menu change that would orphan the stored default
      await expect(
        service.setInstanceConfigSettings({
          currency: EnumCurrency.EUR,
          maxAssignmentDistance: 20,
          reassignmentPayoutPolicies: { FULL_COMPENSATION: 100 },
        })
      ).rejects.toThrow(BadRequestException)

      // Phase 1 validation must prevent any Phase 2 writes from executing
      expect(configRepository.saveByKey).not.toHaveBeenCalled()
    })

    // Test Plan A Case 3: A menu change that keeps the stored default succeeds
    it('succeeds and saves new menu when menu change keeps the stored default', async () => {
      configRepository.getByKey.mockImplementation(async (key: string) => {
        // returned by getInstanceConfigSettings() at the end of setInstanceConfigSettings
        if (key === ConfigKey.REASSIGNMENT_PAYOUT_POLICIES) {
          return new ConfigEntity({
            key: ConfigKey.REASSIGNMENT_PAYOUT_POLICIES,
            value: JSON.stringify({ FULL_COMPENSATION: 100, HALF_COMPENSATION: 50 }),
            type: 'object',
          })
        }
        if (key === ConfigKey.REASSIGNMENT_PAYOUT_DEFAULT_POLICY) {
          return new ConfigEntity({
            key: ConfigKey.REASSIGNMENT_PAYOUT_DEFAULT_POLICY,
            value: 'FULL_COMPENSATION',
            type: 'string',
          })
        }
        throw notFoundError
      })

      const result = await service.setInstanceConfigSettings({
        reassignmentPayoutPolicies: { FULL_COMPENSATION: 100, NO_COMPENSATION: 0 },
      })

      expect(result).toBeDefined()
      expect(configRepository.saveByKey).toHaveBeenCalledWith(
        ConfigKey.REASSIGNMENT_PAYOUT_POLICIES,
        JSON.stringify({ FULL_COMPENSATION: 100, NO_COMPENSATION: 0 }),
        mockTx
      )
      expect(configRepository.saveByKey).toHaveBeenCalledWith(ConfigKey.UPDATED_AT, expect.any(String), mockTx)
    })

    // Test Plan A Case 4: Default supplied alongside a menu that contains it succeeds
    it('succeeds and saves both menu and default when default is supplied alongside a matching menu', async () => {
      configRepository.getByKey.mockImplementation(async (key: string) => {
        throw notFoundError
      })

      await service.setInstanceConfigSettings({
        reassignmentPayoutPolicies: { FULL_COMPENSATION: 100, CUSTOM: 80 },
        reassignmentPayoutDefaultPolicy: 'CUSTOM',
      })

      expect(configRepository.saveByKey).toHaveBeenCalledWith(
        ConfigKey.REASSIGNMENT_PAYOUT_POLICIES,
        JSON.stringify({ FULL_COMPENSATION: 100, CUSTOM: 80 }),
        mockTx
      )
      expect(configRepository.saveByKey).toHaveBeenCalledWith(
        ConfigKey.REASSIGNMENT_PAYOUT_DEFAULT_POLICY,
        'CUSTOM',
        mockTx
      )
      expect(configRepository.saveByKey).toHaveBeenCalledWith(ConfigKey.UPDATED_AT, expect.any(String), mockTx)
    })

    describe('cancellationPayoutPolicy (Spec 0015 AC-4)', () => {
      it('getCancellationPayoutPolicy returns stored policy when present', async () => {
        configRepository.getByKey.mockResolvedValueOnce(
          new ConfigEntity({
            key: ConfigKey.CANCELLATION_PAYOUT_POLICY,
            value: 'HALF_COMPENSATION',
            type: 'string',
          })
        )
        const policy = await service.getCancellationPayoutPolicy()
        expect(policy).toBe('HALF_COMPENSATION')
      })

      it('getCancellationPayoutPolicy falls back to FULL_COMPENSATION quietly when missing from DB', async () => {
        configRepository.getByKey.mockRejectedValueOnce(notFoundError)
        const policy = await service.getCancellationPayoutPolicy()
        expect(policy).toBe('FULL_COMPENSATION')
      })

      it('getStoredCancellationPayoutPolicy returns null quietly when missing from DB', async () => {
        configRepository.getByKey.mockRejectedValueOnce(notFoundError)
        const policy = await service.getStoredCancellationPayoutPolicy()
        expect(policy).toBeNull()
      })

      it('throws BadRequestException (400) when saving cancellationPayoutPolicy not on the menu', async () => {
        configRepository.getByKey.mockImplementation(async (key: string) => {
          if (key === ConfigKey.REASSIGNMENT_PAYOUT_POLICIES) {
            return new ConfigEntity({
              key: ConfigKey.REASSIGNMENT_PAYOUT_POLICIES,
              value: JSON.stringify({ FULL_COMPENSATION: 100, HALF_COMPENSATION: 50 }),
              type: 'object',
            })
          }
          throw notFoundError
        })

        await expect(
          service.setInstanceConfigSettings({
            cancellationPayoutPolicy: 'NOT_ON_MENU',
          })
        ).rejects.toThrow(BadRequestException)

        try {
          await service.setInstanceConfigSettings({
            cancellationPayoutPolicy: 'NOT_ON_MENU',
          })
        } catch (err: any) {
          expect(err.message).toContain("Invalid cancellationPayoutPolicy 'NOT_ON_MENU'")
          expect(err.message).toContain('Allowed policies: FULL_COMPENSATION, HALF_COMPENSATION')
        }
      })

      it('throws BadRequestException (400) when menu save drops the stored cancellationPayoutPolicy', async () => {
        configRepository.getByKey.mockImplementation(async (key: string) => {
          if (key === ConfigKey.CANCELLATION_PAYOUT_POLICY) {
            return new ConfigEntity({
              key: ConfigKey.CANCELLATION_PAYOUT_POLICY,
              value: 'HALF_COMPENSATION',
              type: 'string',
            })
          }
          if (key === ConfigKey.REASSIGNMENT_PAYOUT_DEFAULT_POLICY) {
            return new ConfigEntity({
              key: ConfigKey.REASSIGNMENT_PAYOUT_DEFAULT_POLICY,
              value: 'FULL_COMPENSATION',
              type: 'string',
            })
          }
          throw notFoundError
        })

        // The new menu keeps FULL_COMPENSATION (so default policy check passes) but drops HALF_COMPENSATION
        await expect(
          service.setInstanceConfigSettings({
            reassignmentPayoutPolicies: { FULL_COMPENSATION: 100 },
          })
        ).rejects.toThrow(BadRequestException)

        try {
          await service.setInstanceConfigSettings({
            reassignmentPayoutPolicies: { FULL_COMPENSATION: 100 },
          })
        } catch (err: any) {
          expect(err.message).toContain(
            "the stored cancellationPayoutPolicy 'HALF_COMPENSATION' is not a key in the new menu"
          )
          expect(err.message).toContain('Send cancellationPayoutPolicy together with reassignmentPayoutPolicies')
        }
      })

      it('throws BadRequestException (400) when menu save drops FULL_COMPENSATION with no stored cancellation rule', async () => {
        // Pass reassignmentPayoutDefaultPolicy too, so the reassignment check does not answer first
        configRepository.getByKey.mockImplementation(async () => {
          throw notFoundError
        })

        await expect(
          service.setInstanceConfigSettings({
            reassignmentPayoutPolicies: { CUSTOM_POLICY: 80 },
            reassignmentPayoutDefaultPolicy: 'CUSTOM_POLICY',
          })
        ).rejects.toThrow(BadRequestException)

        try {
          await service.setInstanceConfigSettings({
            reassignmentPayoutPolicies: { CUSTOM_POLICY: 80 },
            reassignmentPayoutDefaultPolicy: 'CUSTOM_POLICY',
          })
        } catch (err: any) {
          expect(err.message).toContain(
            "this instance has no stored cancellationPayoutPolicy, so the built-in fallback 'FULL_COMPENSATION' applies"
          )
          expect(err.message).toContain('Send cancellationPayoutPolicy together with reassignmentPayoutPolicies')
        }
      })

      it('succeeds when same request sets both new menu and new cancellationPayoutPolicy', async () => {
        configRepository.getByKey.mockImplementation(async () => {
          throw notFoundError
        })

        await service.setInstanceConfigSettings({
          reassignmentPayoutPolicies: { CUSTOM_A: 100, CUSTOM_B: 70 },
          reassignmentPayoutDefaultPolicy: 'CUSTOM_A',
          cancellationPayoutPolicy: 'CUSTOM_B',
        })

        expect(configRepository.saveByKey).toHaveBeenCalledWith(
          ConfigKey.REASSIGNMENT_PAYOUT_POLICIES,
          JSON.stringify({ CUSTOM_A: 100, CUSTOM_B: 70 }),
          mockTx
        )
        expect(configRepository.saveByKey).toHaveBeenCalledWith(ConfigKey.CANCELLATION_PAYOUT_POLICY, 'CUSTOM_B', mockTx)
      })
    })
  })

  describe('quoteRatePerDistanceUnit', () => {
    const notFoundError = new Error('Record not found in config table')
    notFoundError.name = 'NotFoundError'

    // E1. getQuoteRatePerDistanceUnit() returns stored value when present
    it('returns stored quoteRatePerDistanceUnit when present in config repository', async () => {
      configRepository.getByKey.mockResolvedValue(
        new ConfigEntity({
          key: ConfigKey.QUOTE_RATE_PER_DISTANCE_UNIT,
          value: '150',
          type: 'number',
        })
      )

      const rate = await service.getQuoteRatePerDistanceUnit()
      expect(rate).toBe(150)
    })

    // E2. Falls back to DEFAULT_QUOTE_RATE_PER_DISTANCE_UNIT when row is missing
    it('falls back to fileConfigService default when stored row is missing', async () => {
      configRepository.getByKey.mockRejectedValue(notFoundError)
      fileConfigService.get.mockReturnValue('150')

      const rate = await service.getQuoteRatePerDistanceUnit()

      expect(rate).toBe(150)
      expect(fileConfigService.get).toHaveBeenCalledWith(DEFAULT_QUOTE_RATE_PER_DISTANCE_UNIT)
    })

    // E3. Fractional stored value '87.5' returns 87.5 (not truncated by parseInt)
    it('preserves fractional rates like 87.5 without truncating via parseInt', async () => {
      configRepository.getByKey.mockResolvedValue(
        new ConfigEntity({
          key: ConfigKey.QUOTE_RATE_PER_DISTANCE_UNIT,
          value: '87.5',
          type: 'number',
        })
      )

      const rate = await service.getQuoteRatePerDistanceUnit()
      expect(rate).toBe(87.5)
    })

    // E4. setInstanceConfigSettings({ quoteRatePerDistanceUnit: 0 }) calls saveByKey with 0
    it('saves a voted rate of 0 when explicitly passed to setInstanceConfigSettings', async () => {
      configRepository.getByKey.mockRejectedValue(notFoundError)

      await service.setInstanceConfigSettings({ quoteRatePerDistanceUnit: 0 })

      expect(configRepository.saveByKey).toHaveBeenCalledWith(ConfigKey.QUOTE_RATE_PER_DISTANCE_UNIT, 0, mockTx)
    })

    // E5. setInstanceConfigSettings({}) does not call saveByKey for rate key
    it('does not touch quoteRatePerDistanceUnit when not present in input payload', async () => {
      configRepository.getByKey.mockRejectedValue(notFoundError)

      await service.setInstanceConfigSettings({})

      expect(configRepository.saveByKey).not.toHaveBeenCalledWith(
        ConfigKey.QUOTE_RATE_PER_DISTANCE_UNIT,
        expect.anything()
      )
    })

    // E6. getInstanceConfigSettings() includes quoteRatePerDistanceUnit in result
    it('includes quoteRatePerDistanceUnit in getInstanceConfigSettings output', async () => {
      configRepository.getByKey.mockImplementation(async (key: string) => {
        if (key === ConfigKey.QUOTE_RATE_PER_DISTANCE_UNIT) {
          return new ConfigEntity({
            key: ConfigKey.QUOTE_RATE_PER_DISTANCE_UNIT,
            value: '150',
            type: 'number',
          })
        }
        throw notFoundError
      })

      const settings = await service.getInstanceConfigSettings()
      expect(settings.quoteRatePerDistanceUnit).toBe(150)
    })
  })

  describe('quoteBaseFee (AC-4)', () => {
    const notFoundError = new Error('Record not found in config table')
    notFoundError.name = 'NotFoundError'

    beforeEach(() => {
      configRepository.getByKey.mockRejectedValue(notFoundError)
    })

    it('returns stored quoteBaseFee when present as integer', async () => {
      configRepository.getByKey.mockResolvedValue(
        new ConfigEntity({
          key: ConfigKey.QUOTE_BASE_FEE,
          value: '200',
          type: 'number',
        })
      )

      const baseFee = await service.getQuoteBaseFee()
      expect(baseFee).toBe(200)
    })

    it('falls back to DEFAULT_QUOTE_BASE_FEE when row is missing', async () => {
      configRepository.getByKey.mockRejectedValue(notFoundError)
      fileConfigService.get.mockReturnValue('200')

      const baseFee = await service.getQuoteBaseFee()

      expect(baseFee).toBe(200)
      expect(fileConfigService.get).toHaveBeenCalledWith(DEFAULT_QUOTE_BASE_FEE)
    })

    it('throws when stored quoteBaseFee is not a whole number of cents (e.g. "12.5")', async () => {
      configRepository.getByKey.mockResolvedValue(
        new ConfigEntity({
          key: ConfigKey.QUOTE_BASE_FEE,
          value: '12.5',
          type: 'number',
        })
      )

      await expect(service.getQuoteBaseFee()).rejects.toThrow(
        'quoteBaseFee must be a whole number of cents, 0 or more (found 12.5)'
      )
    })

    it('throws when stored quoteBaseFee is invalid text (e.g. "abc")', async () => {
      configRepository.getByKey.mockResolvedValue(
        new ConfigEntity({
          key: ConfigKey.QUOTE_BASE_FEE,
          value: 'abc',
          type: 'string',
        })
      )

      await expect(service.getQuoteBaseFee()).rejects.toThrow(
        'quoteBaseFee must be a whole number of cents, 0 or more (found abc)'
      )
    })

    it('throws when stored quoteBaseFee is empty string ""', async () => {
      configRepository.getByKey.mockResolvedValue(
        new ConfigEntity({
          key: ConfigKey.QUOTE_BASE_FEE,
          value: '',
          type: 'string',
        })
      )

      await expect(service.getQuoteBaseFee()).rejects.toThrow(
        'quoteBaseFee must be a whole number of cents, 0 or more (found )'
      )
    })

    it('throws when stored quoteBaseFee is a negative string (e.g. "-1")', async () => {
      configRepository.getByKey.mockResolvedValue(
        new ConfigEntity({
          key: ConfigKey.QUOTE_BASE_FEE,
          value: '-1',
          type: 'number',
        })
      )

      await expect(service.getQuoteBaseFee()).rejects.toThrow(
        'quoteBaseFee must be a whole number of cents, 0 or more (found -1)'
      )
    })

    describe('getInstanceConfigSettings resilience against bad stored base fee', () => {
      const badValues = ['12.5', '-1', '', 'abc']

      badValues.forEach((badValue) => {
        it(`returns quoteBaseFee null in getInstanceConfigSettings when stored quoteBaseFee is invalid ("${badValue}"), leaving other settings intact`, async () => {
          configRepository.getByKey.mockImplementation(async (key: string) => {
            if (key === ConfigKey.QUOTE_BASE_FEE) {
              return new ConfigEntity({
                key: ConfigKey.QUOTE_BASE_FEE,
                value: badValue,
                type: 'string',
              })
            }
            if (key === ConfigKey.QUOTE_RATE_PER_DISTANCE_UNIT) {
              return new ConfigEntity({
                key: ConfigKey.QUOTE_RATE_PER_DISTANCE_UNIT,
                value: '150',
                type: 'number',
              })
            }
            throw notFoundError
          })

          const settings = await service.getInstanceConfigSettings()

          // Bad base fee returns null so the admin settings page can load and be fixed
          expect(settings.quoteBaseFee).toBeNull()
          // Other settings are still returned normally
          expect(settings.quoteRatePerDistanceUnit).toBe(150)
          expect(settings.currency).toBeDefined()
        })
      })

      it('returns numeric quoteBaseFee in getInstanceConfigSettings for valid stored value (e.g. 200)', async () => {
        configRepository.getByKey.mockImplementation(async (key: string) => {
          if (key === ConfigKey.QUOTE_BASE_FEE) {
            return new ConfigEntity({
              key: ConfigKey.QUOTE_BASE_FEE,
              value: '200',
              type: 'number',
            })
          }
          throw notFoundError
        })

        const settings = await service.getInstanceConfigSettings()
        expect(settings.quoteBaseFee).toBe(200)
      })

      it('returns numeric quoteBaseFee in getInstanceConfigSettings for valid zero stored value (0)', async () => {
        configRepository.getByKey.mockImplementation(async (key: string) => {
          if (key === ConfigKey.QUOTE_BASE_FEE) {
            return new ConfigEntity({
              key: ConfigKey.QUOTE_BASE_FEE,
              value: '0',
              type: 'number',
            })
          }
          throw notFoundError
        })

        const settings = await service.getInstanceConfigSettings()
        expect(settings.quoteBaseFee).toBe(0)
      })
    })

    it('refuses fractional quoteBaseFee of 12.5 in setInstanceConfigSettings with clear message naming quoteBaseFee', async () => {
      const promise = service.setInstanceConfigSettings({ quoteBaseFee: 12.5 })

      await expect(promise).rejects.toThrow(BadRequestException)
      await expect(promise).rejects.toThrow('quoteBaseFee must be a whole number of cents')
      expect(configRepository.saveByKey).not.toHaveBeenCalled()
    })

    it('saves a base fee of 0 when explicitly passed to setInstanceConfigSettings', async () => {
      await service.setInstanceConfigSettings({ quoteBaseFee: 0 })

      expect(configRepository.saveByKey).toHaveBeenCalledWith(ConfigKey.QUOTE_BASE_FEE, 0, mockTx)
    })

    it('refuses negative quoteBaseFee of -1 in setInstanceConfigSettings with clear message naming quoteBaseFee (AC-4)', async () => {
      const promise = service.setInstanceConfigSettings({ quoteBaseFee: -1 })

      await expect(promise).rejects.toThrow(BadRequestException)
      await expect(promise).rejects.toThrow('quoteBaseFee')
      expect(configRepository.saveByKey).not.toHaveBeenCalled()
    })

    it('refuses null quoteBaseFee in setInstanceConfigSettings with clear message naming quoteBaseFee (AC-4)', async () => {
      const promise = service.setInstanceConfigSettings({ quoteBaseFee: null } as any)

      await expect(promise).rejects.toThrow(BadRequestException)
      await expect(promise).rejects.toThrow('quoteBaseFee')
      expect(configRepository.saveByKey).not.toHaveBeenCalled()
    })

    it('has an entry in NUMERIC_SETTING_RULES for quoteBaseFee with mustBeWholeCents true', () => {
      const rule = NUMERIC_SETTING_RULES.find((r) => r.key === 'quoteBaseFee')
      expect(rule).toBeDefined()
      expect(rule?.mustBeWholeCents).toBe(true)
    })
  })

  describe('numeric setting rules (NUMERIC_SETTING_RULES)', () => {
    const notFoundError = new Error('Record not found in config table')
    notFoundError.name = 'NotFoundError'

    beforeEach(() => {
      configRepository.getByKey.mockRejectedValue(notFoundError)
    })

    describe('tests generated from NUMERIC_SETTING_RULES table', () => {
      NUMERIC_SETTING_RULES.forEach((rule) => {
        if (rule.whyZeroIsRefused === null) {
          it(`allows zero (0) for ${rule.key} and saves it to repository`, async () => {
            // Setting 0 should call configRepository.saveByKey with the setting key and 0
            const payload =
              rule.key === 'feePercentageCeiling'
                ? { feePercentageCeiling: 0, feePercentageAmount: 0 }
                : { [rule.key]: 0 }
            await service.setInstanceConfigSettings(payload)

            expect(configRepository.saveByKey).toHaveBeenCalledWith(rule.key, 0, mockTx)
          })
        } else {
          it(`refuses 0 for ${rule.key} with clear explanation`, async () => {
            // Zero must be refused with the specified reason and nothing saved
            const promise = service.setInstanceConfigSettings({ [rule.key]: 0 })

            await expect(promise).rejects.toThrow(BadRequestException)
            await expect(promise).rejects.toThrow(
              `${rule.key} cannot be 0: ${rule.whyZeroIsRefused}`
            )
            expect(configRepository.saveByKey).not.toHaveBeenCalled()
          })
        }
      })
    })

    describe('negative numeric settings rejection', () => {
      NUMERIC_SETTING_RULES.forEach((rule) => {
        it(`rejects negative values for ${rule.key}`, async () => {
          // Negative values are invalid for all numeric settings
          const promise = service.setInstanceConfigSettings({ [rule.key]: -5 })

          await expect(promise).rejects.toThrow(BadRequestException)
          await expect(promise).rejects.toThrow(`${rule.key} cannot be negative`)
          expect(configRepository.saveByKey).not.toHaveBeenCalled()
        })
      })
    })

    describe('invalid non-number types rejection', () => {
      NUMERIC_SETTING_RULES.forEach((rule) => {
        it(`rejects null value for ${rule.key} with "must be a number"`, async () => {
          // JSON null is passed by @IsOptional(), service must reject it
          const promise = service.setInstanceConfigSettings({ [rule.key]: null as any })

          await expect(promise).rejects.toThrow(BadRequestException)
          await expect(promise).rejects.toThrow(`${rule.key} must be a number`)
          expect(configRepository.saveByKey).not.toHaveBeenCalled()
        })

        it(`rejects NaN value for ${rule.key}`, async () => {
          // NaN is not a finite number
          const promise = service.setInstanceConfigSettings({ [rule.key]: NaN })

          await expect(promise).rejects.toThrow(BadRequestException)
          await expect(promise).rejects.toThrow(`${rule.key} must be a number`)
          expect(configRepository.saveByKey).not.toHaveBeenCalled()
        })
      })
    })

    describe('truthy check guard', () => {
      it('fails if numeric setting saves switch back to truthy checks (if (data.x)) instead of !== undefined', async () => {
        // Test all zero-allowed settings dynamically derived from NUMERIC_SETTING_RULES.
        // Spec 0044 (AC-5): fairness weights cannot all be 0 at once, so exclude them from the bulk all-zero batch.
        const fairnessWeightKeys = ['fairnessWeightRoadTime', 'fairnessWeightEarnings', 'fairnessWeightWaiting']
        const zeroAllowedSettings = NUMERIC_SETTING_RULES.filter(
          (rule) => rule.whyZeroIsRefused === null && !fairnessWeightKeys.includes(rule.key)
        )
        const payload = zeroAllowedSettings.reduce(
          (acc, rule) => ({ ...acc, [rule.key]: 0 }),
          {}
        )

        await service.setInstanceConfigSettings(payload)

        // Assert each key was saved as 0, proving none was dropped by a truthy check
        zeroAllowedSettings.forEach((rule) => {
          expect(configRepository.saveByKey).toHaveBeenCalledWith(rule.key, 0, mockTx)
        })

        // Also assert that each fairness weight can be saved as 0 individually (with non-zero companions)
        for (const key of fairnessWeightKeys) {
          const companions = fairnessWeightKeys
            .filter((k) => k !== key)
            .reduce((acc, k) => ({ ...acc, [k]: 50 }), {})
          await service.setInstanceConfigSettings({ [key]: 0, ...companions })
          expect(configRepository.saveByKey).toHaveBeenCalledWith(key, 0, mockTx)
        }
      })
    })

    describe('minimum numeric settings boundary rejection', () => {
      NUMERIC_SETTING_RULES.filter((rule) => rule.min !== undefined).forEach((rule) => {
        // When min is 1 and 0 switches the feature off (e.g. offerStuckMinutes), 0 is valid so the first rejected value below min is -1.
        const belowMin = rule.min! - 1 === 0 && rule.zeroSwitchesOff !== undefined ? -1 : rule.min! - 1
        it(`rejects value below min for ${rule.key} (${belowMin}) naming setting`, async () => {
          const promise = service.setInstanceConfigSettings({ [rule.key]: belowMin })
          await expect(promise).rejects.toThrow(BadRequestException)
          // A minimum of 1 puts min - 1 at 0, which the zero rule refuses first, with its own reason.
          // A minimum of 0 (or min 1 with zeroSwitchesOff) puts belowMin at -1, which the negative check refuses as cannot be negative.
          const expected =
            belowMin === 0 && rule.whyZeroIsRefused !== null
              ? `${rule.key} cannot be 0`
              : belowMin < 0
                ? `${rule.key} cannot be negative`
                : `${rule.key} must be ${rule.min} or more`
          await expect(promise).rejects.toThrow(expected)
          expect(configRepository.saveByKey).not.toHaveBeenCalled()
        })

        it(`accepts exact min boundary value for ${rule.key} (${rule.min})`, async () => {
          let payload: any = { [rule.key]: rule.min }
          if (rule.key === 'feePercentageCeiling') {
            payload = { feePercentageCeiling: rule.min, feePercentageAmount: 0 }
          } else if (rule.key === 'boxUnitsMedium') {
            payload = { boxUnitsSmall: 1, boxUnitsMedium: rule.min }
          } else if (rule.key === 'boxUnitsLarge') {
            payload = { boxUnitsSmall: 1, boxUnitsMedium: 1, boxUnitsLarge: rule.min }
          }
          await service.setInstanceConfigSettings(payload)
          expect(configRepository.saveByKey).toHaveBeenCalledWith(rule.key, rule.min, mockTx)
        })
      })
    })

    describe('maximum numeric settings boundary rejection', () => {
      NUMERIC_SETTING_RULES.filter((rule) => rule.max !== undefined).forEach((rule) => {
        it(`rejects value above max for ${rule.key} (${rule.max! + 1}) naming setting`, async () => {
          const promise = service.setInstanceConfigSettings({ [rule.key]: rule.max! + 1 })
          await expect(promise).rejects.toThrow(BadRequestException)
          await expect(promise).rejects.toThrow(`${rule.key} must be ${rule.max} or less`)
          expect(configRepository.saveByKey).not.toHaveBeenCalled()
        })

        it(`accepts exact max boundary value for ${rule.key} (${rule.max})`, async () => {
          let payload: any = { [rule.key]: rule.max }
          if (rule.key === 'boxUnitsSmall') {
            payload = { boxUnitsSmall: rule.max, boxUnitsMedium: 100, boxUnitsLarge: 100 }
          } else if (rule.key === 'boxUnitsMedium') {
            payload = { boxUnitsMedium: rule.max, boxUnitsLarge: 100 }
          } else if (rule.key === 'restaurantHistoryDays') {
            // Spec 0078 (AC-4): a year of history needs customer details kept at least as long.
            payload = { restaurantHistoryDays: rule.max, customerDetailsRetentionMonths: 36 }
          }
          await service.setInstanceConfigSettings(payload)
          expect(configRepository.saveByKey).toHaveBeenCalledWith(rule.key, rule.max, mockTx)
        })
      })
    })

    describe('integer requirement rejection', () => {
      NUMERIC_SETTING_RULES.filter((rule) => rule.mustBeInteger).forEach((rule) => {
        it(`rejects fractional value for ${rule.key} (60.5) naming setting`, async () => {
          const promise = service.setInstanceConfigSettings({ [rule.key]: 60.5 })
          await expect(promise).rejects.toThrow(BadRequestException)
          await expect(promise).rejects.toThrow(`${rule.key} must be a whole number`)
          expect(configRepository.saveByKey).not.toHaveBeenCalled()
        })
      })
    })

    describe('offerExpiryEnabled saving', () => {
      it('saves false for offerExpiryEnabled (not dropped by a truthy check)', async () => {
        await service.setInstanceConfigSettings({ offerExpiryEnabled: false })
        expect(configRepository.saveByKey).toHaveBeenCalledWith(ConfigKey.OFFER_EXPIRY_ENABLED, false, mockTx)
      })

      it('saves true for offerExpiryEnabled', async () => {
        await service.setInstanceConfigSettings({ offerExpiryEnabled: true })
        expect(configRepository.saveByKey).toHaveBeenCalledWith(ConfigKey.OFFER_EXPIRY_ENABLED, true, mockTx)
      })

      it('refuses non-boolean offerExpiryEnabled if sent to domain service', async () => {
        const promise = service.setInstanceConfigSettings({ offerExpiryEnabled: 'false' as any })
        await expect(promise).rejects.toThrow(BadRequestException)
        await expect(promise).rejects.toThrow('offerExpiryEnabled must be true or false')
      })
    })
  })

  describe('offer expiry getters (AC-10)', () => {
    const notFoundError = new Error('Record not found in config table')
    notFoundError.name = 'NotFoundError'

    it('getOfferExpiryEnabled: returns false on missing row, true on true, false on false or non-boolean', async () => {
      // 1. Missing row -> default false
      configRepository.getByKey.mockRejectedValueOnce(notFoundError)
      expect(await service.getOfferExpiryEnabled()).toBe(false)

      // 2. Stored true -> true
      configRepository.getByKey.mockResolvedValueOnce(
        new ConfigEntity({ key: ConfigKey.OFFER_EXPIRY_ENABLED, value: 'true', type: 'boolean' })
      )
      expect(await service.getOfferExpiryEnabled()).toBe(true)

      // 3. Stored false -> false
      configRepository.getByKey.mockResolvedValueOnce(
        new ConfigEntity({ key: ConfigKey.OFFER_EXPIRY_ENABLED, value: 'false', type: 'boolean' })
      )
      expect(await service.getOfferExpiryEnabled()).toBe(false)

      // 4. Stored invalid string -> false
      configRepository.getByKey.mockResolvedValueOnce(
        new ConfigEntity({ key: ConfigKey.OFFER_EXPIRY_ENABLED, value: 'something', type: 'string' })
      )
      expect(await service.getOfferExpiryEnabled()).toBe(false)
    })

    it('getOfferExpirySeconds: returns 60 on missing row, stored value if valid, and default 60 if out of range or fractional', async () => {
      // 1. Missing row -> default 60
      configRepository.getByKey.mockRejectedValueOnce(notFoundError)
      expect(await service.getOfferExpirySeconds()).toBe(60)

      // 2. Stored valid (45) -> 45
      configRepository.getByKey.mockResolvedValueOnce(
        new ConfigEntity({ key: ConfigKey.OFFER_EXPIRY_SECONDS, value: '45', type: 'number' })
      )
      expect(await service.getOfferExpirySeconds()).toBe(45)

      // 3. Stored below min (19) -> fallback to default 60
      configRepository.getByKey.mockResolvedValueOnce(
        new ConfigEntity({ key: ConfigKey.OFFER_EXPIRY_SECONDS, value: '19', type: 'number' })
      )
      expect(await service.getOfferExpirySeconds()).toBe(60)

      // 4. Stored above max (301) -> fallback to default 60
      configRepository.getByKey.mockResolvedValueOnce(
        new ConfigEntity({ key: ConfigKey.OFFER_EXPIRY_SECONDS, value: '301', type: 'number' })
      )
      expect(await service.getOfferExpirySeconds()).toBe(60)

      // 5. Stored fractional (60.5) -> fallback to default 60
      configRepository.getByKey.mockResolvedValueOnce(
        new ConfigEntity({ key: ConfigKey.OFFER_EXPIRY_SECONDS, value: '60.5', type: 'number' })
      )
      expect(await service.getOfferExpirySeconds()).toBe(60)
    })

    it('getNoCourierRetrySeconds: returns 30 on missing row, stored value if valid, and default 30 if out of range or fractional', async () => {
      // 1. Missing row -> default 30
      configRepository.getByKey.mockRejectedValueOnce(notFoundError)
      expect(await service.getNoCourierRetrySeconds()).toBe(30)

      // 2. Stored valid (15) -> 15
      configRepository.getByKey.mockResolvedValueOnce(
        new ConfigEntity({ key: ConfigKey.NO_COURIER_RETRY_SECONDS, value: '15', type: 'number' })
      )
      expect(await service.getNoCourierRetrySeconds()).toBe(15)

      // 3. Stored below min (9) -> fallback to default 30
      configRepository.getByKey.mockResolvedValueOnce(
        new ConfigEntity({ key: ConfigKey.NO_COURIER_RETRY_SECONDS, value: '9', type: 'number' })
      )
      expect(await service.getNoCourierRetrySeconds()).toBe(30)

      // 4. Stored above max (301) -> fallback to default 30
      configRepository.getByKey.mockResolvedValueOnce(
        new ConfigEntity({ key: ConfigKey.NO_COURIER_RETRY_SECONDS, value: '301', type: 'number' })
      )
      expect(await service.getNoCourierRetrySeconds()).toBe(30)

      // 5. Stored fractional (15.5) -> fallback to default 30
      configRepository.getByKey.mockResolvedValueOnce(
        new ConfigEntity({ key: ConfigKey.NO_COURIER_RETRY_SECONDS, value: '15.5', type: 'number' })
      )
      expect(await service.getNoCourierRetrySeconds()).toBe(30)
    })

    it('getSavedCustomerRetentionMonths: returns default 12 on missing row, stored value if valid, and default 12 if out of range or fractional (AC-7)', async () => {
      // 1. Missing row -> default 12
      configRepository.getByKey.mockRejectedValueOnce(notFoundError)
      expect(await service.getSavedCustomerRetentionMonths()).toBe(12)

      // 2. Stored valid (24) -> 24
      configRepository.getByKey.mockResolvedValueOnce(
        new ConfigEntity({ key: ConfigKey.SAVED_CUSTOMER_RETENTION_MONTHS, value: '24', type: 'number' })
      )
      expect(await service.getSavedCustomerRetentionMonths()).toBe(24)

      // 3. Stored below min (0) -> fallback to default 12
      configRepository.getByKey.mockResolvedValueOnce(
        new ConfigEntity({ key: ConfigKey.SAVED_CUSTOMER_RETENTION_MONTHS, value: '0', type: 'number' })
      )
      expect(await service.getSavedCustomerRetentionMonths()).toBe(12)

      // 4. Stored below min (-1) -> fallback to default 12
      configRepository.getByKey.mockResolvedValueOnce(
        new ConfigEntity({ key: ConfigKey.SAVED_CUSTOMER_RETENTION_MONTHS, value: '-1', type: 'number' })
      )
      expect(await service.getSavedCustomerRetentionMonths()).toBe(12)

      // 5. Stored above max (37) -> fallback to default 12
      configRepository.getByKey.mockResolvedValueOnce(
        new ConfigEntity({ key: ConfigKey.SAVED_CUSTOMER_RETENTION_MONTHS, value: '37', type: 'number' })
      )
      expect(await service.getSavedCustomerRetentionMonths()).toBe(12)

      // 6. Stored fractional (12.5) -> fallback to default 12
      configRepository.getByKey.mockResolvedValueOnce(
        new ConfigEntity({ key: ConfigKey.SAVED_CUSTOMER_RETENTION_MONTHS, value: '12.5', type: 'number' })
      )
      expect(await service.getSavedCustomerRetentionMonths()).toBe(12)
    })

    describe('setInstanceConfigSettings - savedCustomerRetentionMonths (AC-7)', () => {
      it('refuses 0, "", 37, 12.5, "12", -1 naming the setting', async () => {
        // 0 refused with whyZeroIsRefused
        await expect(
          service.setInstanceConfigSettings({ savedCustomerRetentionMonths: 0 } as any)
        ).rejects.toThrow('savedCustomerRetentionMonths cannot be 0: every saved customer would be deleted the day it was saved')

        // "" refused
        await expect(
          service.setInstanceConfigSettings({ savedCustomerRetentionMonths: '' } as any)
        ).rejects.toThrow('savedCustomerRetentionMonths')

        // 37 refused (> max 36)
        await expect(
          service.setInstanceConfigSettings({ savedCustomerRetentionMonths: 37 } as any)
        ).rejects.toThrow('savedCustomerRetentionMonths must be 36 or less')

        // 12.5 refused (must be whole)
        await expect(
          service.setInstanceConfigSettings({ savedCustomerRetentionMonths: 12.5 } as any)
        ).rejects.toThrow('savedCustomerRetentionMonths must be a whole number')

        // "12" string refused
        await expect(
          service.setInstanceConfigSettings({ savedCustomerRetentionMonths: '12' } as any)
        ).rejects.toThrow('savedCustomerRetentionMonths')

        // -1 refused (< 0)
        await expect(
          service.setInstanceConfigSettings({ savedCustomerRetentionMonths: -1 } as any)
        ).rejects.toThrow('savedCustomerRetentionMonths cannot be negative')
      })

      it('saves valid whole values 1, 12 and 36', async () => {
        configRepository.getByKey.mockRejectedValue(notFoundError)

        for (const validVal of [1, 12, 36]) {
          await service.setInstanceConfigSettings({ savedCustomerRetentionMonths: validVal })
          expect(configRepository.saveByKey).toHaveBeenCalledWith(
            ConfigKey.SAVED_CUSTOMER_RETENTION_MONTHS,
            validVal,
            mockTx
          )
        }
      })
    })

    describe('getRestaurantHistoryDays (Spec 0017 AC-1, review fix)', () => {
      // Pin: missing Config row returns 30 and logs NO warning (both NotFoundError and Prisma P2025)
      it('returns default 30 and logs no warning when config row is missing with NotFoundError', async () => {
        const warnSpy = jest.spyOn(service['logger'], 'warn').mockImplementation()
        configRepository.getByKey.mockRejectedValueOnce(notFoundError)

        const result = await service.getRestaurantHistoryDays()

        expect(result).toBe(30)
        expect(warnSpy).not.toHaveBeenCalled()
        warnSpy.mockRestore()
      })

      it('returns default 30 and logs no warning when config row is missing with PrismaClientKnownRequestError P2025', async () => {
        const warnSpy = jest.spyOn(service['logger'], 'warn').mockImplementation()
        const p2025Error = new PrismaClientKnownRequestError('Record not found in config table', {
          code: PRISMA_RECORD_NOT_FOUND_ERROR,
          clientVersion: '5.3.1',
        })
        configRepository.getByKey.mockRejectedValueOnce(p2025Error)

        const result = await service.getRestaurantHistoryDays()

        expect(result).toBe(30)
        expect(warnSpy).not.toHaveBeenCalled()
        warnSpy.mockRestore()
      })

      // Pin: stored valid value (e.g. 7) is returned with no warning
      it('returns stored valid value (e.g. 7) with no warning', async () => {
        const warnSpy = jest.spyOn(service['logger'], 'warn').mockImplementation()
        configRepository.getByKey.mockResolvedValueOnce(
          new ConfigEntity({ key: ConfigKey.RESTAURANT_HISTORY_DAYS, value: '7', type: 'number' })
        )

        const result = await service.getRestaurantHistoryDays()

        expect(result).toBe(7)
        expect(warnSpy).not.toHaveBeenCalled()
        warnSpy.mockRestore()
      })

      it('returns stored boundary values (1 and 365) with no warning', async () => {
        const warnSpy = jest.spyOn(service['logger'], 'warn').mockImplementation()

        configRepository.getByKey.mockResolvedValueOnce(
          new ConfigEntity({ key: ConfigKey.RESTAURANT_HISTORY_DAYS, value: '1', type: 'number' })
        )
        expect(await service.getRestaurantHistoryDays()).toBe(1)
        expect(warnSpy).not.toHaveBeenCalled()

        configRepository.getByKey.mockResolvedValueOnce(
          new ConfigEntity({ key: ConfigKey.RESTAURANT_HISTORY_DAYS, value: '365', type: 'number' })
        )
        expect(await service.getRestaurantHistoryDays()).toBe(365)
        expect(warnSpy).not.toHaveBeenCalled()

        warnSpy.mockRestore()
      })

      // Pin: stored invalid value (0, 366, 2.5, a string, null) returns 30 and logs a warning naming restaurantHistoryDays
      it('returns default 30 and logs a warning naming restaurantHistoryDays when stored value is 0', async () => {
        const warnSpy = jest.spyOn(service['logger'], 'warn').mockImplementation()
        configRepository.getByKey.mockResolvedValueOnce(
          new ConfigEntity({ key: ConfigKey.RESTAURANT_HISTORY_DAYS, value: '0', type: 'number' })
        )

        const result = await service.getRestaurantHistoryDays()

        expect(result).toBe(30)
        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining(`Invalid ${ConfigKey.RESTAURANT_HISTORY_DAYS} in config`)
        )
        warnSpy.mockRestore()
      })

      it('returns default 30 and logs a warning naming restaurantHistoryDays when stored value is 366', async () => {
        const warnSpy = jest.spyOn(service['logger'], 'warn').mockImplementation()
        configRepository.getByKey.mockResolvedValueOnce(
          new ConfigEntity({ key: ConfigKey.RESTAURANT_HISTORY_DAYS, value: '366', type: 'number' })
        )

        const result = await service.getRestaurantHistoryDays()

        expect(result).toBe(30)
        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining(`Invalid ${ConfigKey.RESTAURANT_HISTORY_DAYS} in config`)
        )
        warnSpy.mockRestore()
      })

      it('returns default 30 and logs a warning naming restaurantHistoryDays when stored value is 2.5', async () => {
        const warnSpy = jest.spyOn(service['logger'], 'warn').mockImplementation()
        configRepository.getByKey.mockResolvedValueOnce(
          new ConfigEntity({ key: ConfigKey.RESTAURANT_HISTORY_DAYS, value: '2.5', type: 'number' })
        )

        const result = await service.getRestaurantHistoryDays()

        expect(result).toBe(30)
        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining(`Invalid ${ConfigKey.RESTAURANT_HISTORY_DAYS} in config`)
        )
        warnSpy.mockRestore()
      })

      it('returns default 30 and logs a warning naming restaurantHistoryDays when stored value is a string ("invalid")', async () => {
        const warnSpy = jest.spyOn(service['logger'], 'warn').mockImplementation()
        configRepository.getByKey.mockResolvedValueOnce(
          new ConfigEntity({ key: ConfigKey.RESTAURANT_HISTORY_DAYS, value: 'invalid', type: 'string' })
        )

        const result = await service.getRestaurantHistoryDays()

        expect(result).toBe(30)
        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining(`Invalid ${ConfigKey.RESTAURANT_HISTORY_DAYS} in config`)
        )
        warnSpy.mockRestore()
      })

      it('returns default 30 and logs a warning naming restaurantHistoryDays when stored value is null', async () => {
        const warnSpy = jest.spyOn(service['logger'], 'warn').mockImplementation()
        configRepository.getByKey.mockResolvedValueOnce(
          new ConfigEntity({ key: ConfigKey.RESTAURANT_HISTORY_DAYS, value: null as any, type: 'string' })
        )

        const result = await service.getRestaurantHistoryDays()

        expect(result).toBe(30)
        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining(`Invalid ${ConfigKey.RESTAURANT_HISTORY_DAYS} in config`)
        )
        warnSpy.mockRestore()
      })

      // Pin: any other error from getByKey is rethrown
      it('throws any other error from getByKey rather than swallowing it', async () => {
        const dbError = new Error('Database connection failed')
        configRepository.getByKey.mockRejectedValueOnce(dbError)

        await expect(service.getRestaurantHistoryDays()).rejects.toThrow('Database connection failed')
      })

      it('throws non-P2025 Prisma errors from getByKey rather than swallowing them', async () => {
        const otherPrismaError = new PrismaClientKnownRequestError('Unique constraint failed', {
          code: 'P2002',
          clientVersion: '5.3.1',
        })
        configRepository.getByKey.mockRejectedValueOnce(otherPrismaError)

        await expect(service.getRestaurantHistoryDays()).rejects.toThrow(otherPrismaError)
      })

      // Verify getInstanceConfigSettings output with missing row
      it('returns restaurantHistoryDays: 30 in getInstanceConfigSettings with no row and logs no "Missing variable \'restaurantHistoryDays\'" warning', async () => {
        const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation()
        configRepository.getByKey.mockImplementation(async () => {
          throw notFoundError
        })

        const settings = await service.getInstanceConfigSettings()

        expect(settings.restaurantHistoryDays).toBe(30)
        expect(warnSpy).not.toHaveBeenCalledWith(
          expect.stringContaining(`Missing variable '${ConfigKey.RESTAURANT_HISTORY_DAYS}'`)
        )
        warnSpy.mockRestore()
      })
    })

    describe('setInstanceConfigSettings - restaurantHistoryDays (Spec 0017 AC-1)', () => {
      it('refuses 0 with sentence, "", 366, 2.5, "30", -1 naming the setting', async () => {
        // 0 refused with whyZeroIsRefused sentence
        await expect(
          service.setInstanceConfigSettings({ restaurantHistoryDays: 0 } as any)
        ).rejects.toThrow('restaurantHistoryDays cannot be 0: a restaurant would not see the orders it sent today once they ended')

        // "" refused
        await expect(
          service.setInstanceConfigSettings({ restaurantHistoryDays: '' } as any)
        ).rejects.toThrow('restaurantHistoryDays')

        // 366 refused (> max 365)
        await expect(
          service.setInstanceConfigSettings({ restaurantHistoryDays: 366 } as any)
        ).rejects.toThrow('restaurantHistoryDays must be 365 or less')

        // 2.5 refused (must be whole)
        await expect(
          service.setInstanceConfigSettings({ restaurantHistoryDays: 2.5 } as any)
        ).rejects.toThrow('restaurantHistoryDays must be a whole number')

        // "30" string refused
        await expect(
          service.setInstanceConfigSettings({ restaurantHistoryDays: '30' } as any)
        ).rejects.toThrow('restaurantHistoryDays')

        // -1 refused (< 0)
        await expect(
          service.setInstanceConfigSettings({ restaurantHistoryDays: -1 } as any)
        ).rejects.toThrow('restaurantHistoryDays cannot be negative')
      })

      it('saves valid whole values 1, 30 and 365 under ConfigKey.RESTAURANT_HISTORY_DAYS', async () => {
        configRepository.getByKey.mockRejectedValue(notFoundError)

        for (const validVal of [1, 30, 365]) {
          // Spec 0078 (AC-4): 365 days of history need customer details kept at least as long.
          await service.setInstanceConfigSettings({ restaurantHistoryDays: validVal, customerDetailsRetentionMonths: 36 })
          expect(configRepository.saveByKey).toHaveBeenCalledWith(
            ConfigKey.RESTAURANT_HISTORY_DAYS,
            validVal,
            mockTx
          )
        }
      })

      it('includes restaurantHistoryDays in getInstanceConfigSettings output', async () => {
        configRepository.getByKey.mockImplementation(async (key: string) => {
          if (key === ConfigKey.RESTAURANT_HISTORY_DAYS) {
            return new ConfigEntity({
              key: ConfigKey.RESTAURANT_HISTORY_DAYS,
              value: '45',
              type: 'number',
            })
          }
          throw notFoundError
        })

        const settings = await service.getInstanceConfigSettings()
        expect(settings.restaurantHistoryDays).toBe(45)
      })
    })

    describe('getSosLocationRetentionDays (Spec 0022 AC-11, Decision 73.8)', () => {
      it('returns default 30 and logs no warning when config row is missing with NotFoundError', async () => {
        const warnSpy = jest.spyOn(service['logger'], 'warn').mockImplementation()
        configRepository.getByKey.mockRejectedValueOnce(notFoundError)

        const result = await service.getSosLocationRetentionDays()

        expect(result).toBe(DEFAULT_SOS_LOCATION_RETENTION_DAYS)
        expect(warnSpy).not.toHaveBeenCalled()
        warnSpy.mockRestore()
      })

      it('returns valid stored number when within 1 to 365', async () => {
        const warnSpy = jest.spyOn(service['logger'], 'warn').mockImplementation()
        configRepository.getByKey.mockResolvedValueOnce(
          new ConfigEntity({ key: ConfigKey.SOS_LOCATION_RETENTION_DAYS, value: '45', type: 'number' })
        )

        const result = await service.getSosLocationRetentionDays()

        expect(result).toBe(45)
        expect(warnSpy).not.toHaveBeenCalled()
        warnSpy.mockRestore()
      })

      it('returns default 30 and logs a warning naming sosLocationRetentionDays when stored value is 0', async () => {
        const warnSpy = jest.spyOn(service['logger'], 'warn').mockImplementation()
        configRepository.getByKey.mockResolvedValueOnce(
          new ConfigEntity({ key: ConfigKey.SOS_LOCATION_RETENTION_DAYS, value: '0', type: 'number' })
        )

        const result = await service.getSosLocationRetentionDays()

        expect(result).toBe(DEFAULT_SOS_LOCATION_RETENTION_DAYS)
        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining(`Invalid ${ConfigKey.SOS_LOCATION_RETENTION_DAYS} in config`)
        )
        warnSpy.mockRestore()
      })

      it('returns default 30 and logs a warning naming sosLocationRetentionDays when stored value is 366', async () => {
        const warnSpy = jest.spyOn(service['logger'], 'warn').mockImplementation()
        configRepository.getByKey.mockResolvedValueOnce(
          new ConfigEntity({ key: ConfigKey.SOS_LOCATION_RETENTION_DAYS, value: '366', type: 'number' })
        )

        const result = await service.getSosLocationRetentionDays()

        expect(result).toBe(DEFAULT_SOS_LOCATION_RETENTION_DAYS)
        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining(`Invalid ${ConfigKey.SOS_LOCATION_RETENTION_DAYS} in config`)
        )
        warnSpy.mockRestore()
      })

      it('returns default 30 and logs a warning naming sosLocationRetentionDays when stored value is 2.5', async () => {
        const warnSpy = jest.spyOn(service['logger'], 'warn').mockImplementation()
        configRepository.getByKey.mockResolvedValueOnce(
          new ConfigEntity({ key: ConfigKey.SOS_LOCATION_RETENTION_DAYS, value: '2.5', type: 'number' })
        )

        const result = await service.getSosLocationRetentionDays()

        expect(result).toBe(DEFAULT_SOS_LOCATION_RETENTION_DAYS)
        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining(`Invalid ${ConfigKey.SOS_LOCATION_RETENTION_DAYS} in config`)
        )
        warnSpy.mockRestore()
      })

      it('returns default 30 and logs a warning naming sosLocationRetentionDays when stored value is a string ("invalid")', async () => {
        const warnSpy = jest.spyOn(service['logger'], 'warn').mockImplementation()
        configRepository.getByKey.mockResolvedValueOnce(
          new ConfigEntity({ key: ConfigKey.SOS_LOCATION_RETENTION_DAYS, value: 'invalid', type: 'string' })
        )

        const result = await service.getSosLocationRetentionDays()

        expect(result).toBe(DEFAULT_SOS_LOCATION_RETENTION_DAYS)
        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining(`Invalid ${ConfigKey.SOS_LOCATION_RETENTION_DAYS} in config`)
        )
        warnSpy.mockRestore()
      })

      it('returns default 30 and logs a warning naming sosLocationRetentionDays when stored value is null', async () => {
        const warnSpy = jest.spyOn(service['logger'], 'warn').mockImplementation()
        configRepository.getByKey.mockResolvedValueOnce(
          new ConfigEntity({ key: ConfigKey.SOS_LOCATION_RETENTION_DAYS, value: null as any, type: 'string' })
        )

        const result = await service.getSosLocationRetentionDays()

        expect(result).toBe(DEFAULT_SOS_LOCATION_RETENTION_DAYS)
        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining(`Invalid ${ConfigKey.SOS_LOCATION_RETENTION_DAYS} in config`)
        )
        warnSpy.mockRestore()
      })

      it('rethrows when repository throws an error other than NotFoundError', async () => {
        const otherPrismaError = new PrismaClientKnownRequestError('Connection timeout', {
          code: 'P1001',
          clientVersion: '5.0.0',
        })
        configRepository.getByKey.mockRejectedValueOnce(otherPrismaError)

        await expect(service.getSosLocationRetentionDays()).rejects.toThrow(otherPrismaError)
      })

      it('returns sosLocationRetentionDays: 30 in getInstanceConfigSettings with no row and logs no missing variable warning', async () => {
        const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation()
        configRepository.getByKey.mockImplementation(async () => {
          throw notFoundError
        })

        const settings = await service.getInstanceConfigSettings()

        expect(settings.sosLocationRetentionDays).toBe(DEFAULT_SOS_LOCATION_RETENTION_DAYS)
        expect(warnSpy).not.toHaveBeenCalledWith(
          expect.stringContaining(`Missing variable '${ConfigKey.SOS_LOCATION_RETENTION_DAYS}'`)
        )
        warnSpy.mockRestore()
      })
    })

    describe('setInstanceConfigSettings - sosLocationRetentionDays (Spec 0022 AC-11, Decision 73.8)', () => {
      it('refuses 0 with whyZeroIsRefused sentence, "", 366, 2.5, "30", -1 naming the setting', async () => {
        // 0 refused with whyZeroIsRefused sentence
        await expect(
          service.setInstanceConfigSettings({ sosLocationRetentionDays: 0 } as any)
        ).rejects.toThrow('sosLocationRetentionDays cannot be 0: the positions shared during an SOS would be deleted the day they were recorded')

        // "" refused
        await expect(
          service.setInstanceConfigSettings({ sosLocationRetentionDays: '' } as any)
        ).rejects.toThrow('sosLocationRetentionDays')

        // 366 refused (> max 365)
        await expect(
          service.setInstanceConfigSettings({ sosLocationRetentionDays: 366 } as any)
        ).rejects.toThrow('sosLocationRetentionDays must be 365 or less')

        // 2.5 refused (must be whole)
        await expect(
          service.setInstanceConfigSettings({ sosLocationRetentionDays: 2.5 } as any)
        ).rejects.toThrow('sosLocationRetentionDays must be a whole number')

        // "30" string refused
        await expect(
          service.setInstanceConfigSettings({ sosLocationRetentionDays: '30' } as any)
        ).rejects.toThrow('sosLocationRetentionDays')

        // -1 refused (< 0)
        await expect(
          service.setInstanceConfigSettings({ sosLocationRetentionDays: -1 } as any)
        ).rejects.toThrow('sosLocationRetentionDays cannot be negative')
      })

      it('saves valid whole values 1, 30 and 365 under ConfigKey.SOS_LOCATION_RETENTION_DAYS', async () => {
        configRepository.getByKey.mockRejectedValue(notFoundError)

        for (const validVal of [1, 30, 365]) {
          await service.setInstanceConfigSettings({ sosLocationRetentionDays: validVal })
          expect(configRepository.saveByKey).toHaveBeenCalledWith(
            ConfigKey.SOS_LOCATION_RETENTION_DAYS,
            validVal,
            mockTx
          )
        }
      })

      it('includes sosLocationRetentionDays in getInstanceConfigSettings output', async () => {
        configRepository.getByKey.mockImplementation(async (key: string) => {
          if (key === ConfigKey.SOS_LOCATION_RETENTION_DAYS) {
            return new ConfigEntity({
              key: ConfigKey.SOS_LOCATION_RETENTION_DAYS,
              value: '60',
              type: 'number',
            })
          }
          throw notFoundError
        })

        const settings = await service.getInstanceConfigSettings()
        expect(settings.sosLocationRetentionDays).toBe(60)
      })
    })

    describe('getHandBackSeconds (Spec 0020 AC-2)', () => {
      it('returns default 60 and logs no warning when config row is missing with NotFoundError', async () => {
        const warnSpy = jest.spyOn(service['logger'], 'warn').mockImplementation()
        configRepository.getByKey.mockRejectedValueOnce(notFoundError)

        const result = await service.getHandBackSeconds()

        expect(result).toBe(60)
        expect(warnSpy).not.toHaveBeenCalled()
        warnSpy.mockRestore()
      })

      it('returns default 60 and logs no warning when config row is missing with PrismaClientKnownRequestError P2025', async () => {
        const warnSpy = jest.spyOn(service['logger'], 'warn').mockImplementation()
        const prismaP2025 = new PrismaClientKnownRequestError('Record not found', {
          code: 'P2025',
          clientVersion: '5.3.1',
        })
        configRepository.getByKey.mockRejectedValueOnce(prismaP2025)

        const result = await service.getHandBackSeconds()

        expect(result).toBe(60)
        expect(warnSpy).not.toHaveBeenCalled()
        warnSpy.mockRestore()
      })

      it('returns stored valid value (e.g. 120) with no warning', async () => {
        const warnSpy = jest.spyOn(service['logger'], 'warn').mockImplementation()
        configRepository.getByKey.mockResolvedValueOnce(
          new ConfigEntity({ key: ConfigKey.HAND_BACK_SECONDS, value: '120', type: 'number' })
        )

        const result = await service.getHandBackSeconds()

        expect(result).toBe(120)
        expect(warnSpy).not.toHaveBeenCalled()
        warnSpy.mockRestore()
      })

      it('returns stored boundary values (0 and 300) with no warning', async () => {
        const warnSpy = jest.spyOn(service['logger'], 'warn').mockImplementation()

        configRepository.getByKey.mockResolvedValueOnce(
          new ConfigEntity({ key: ConfigKey.HAND_BACK_SECONDS, value: '0', type: 'number' })
        )
        expect(await service.getHandBackSeconds()).toBe(0)
        expect(warnSpy).not.toHaveBeenCalled()

        configRepository.getByKey.mockResolvedValueOnce(
          new ConfigEntity({ key: ConfigKey.HAND_BACK_SECONDS, value: '300', type: 'number' })
        )
        expect(await service.getHandBackSeconds()).toBe(300)
        expect(warnSpy).not.toHaveBeenCalled()

        warnSpy.mockRestore()
      })

      it('returns default 60 and logs a warning naming handBackSeconds when stored value is -1', async () => {
        const warnSpy = jest.spyOn(service['logger'], 'warn').mockImplementation()
        configRepository.getByKey.mockResolvedValueOnce(
          new ConfigEntity({ key: ConfigKey.HAND_BACK_SECONDS, value: '-1', type: 'number' })
        )

        const result = await service.getHandBackSeconds()

        expect(result).toBe(60)
        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining(`Invalid ${ConfigKey.HAND_BACK_SECONDS} in config`)
        )
        warnSpy.mockRestore()
      })

      it('returns default 60 and logs a warning naming handBackSeconds when stored value is 301', async () => {
        const warnSpy = jest.spyOn(service['logger'], 'warn').mockImplementation()
        configRepository.getByKey.mockResolvedValueOnce(
          new ConfigEntity({ key: ConfigKey.HAND_BACK_SECONDS, value: '301', type: 'number' })
        )

        const result = await service.getHandBackSeconds()

        expect(result).toBe(60)
        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining(`Invalid ${ConfigKey.HAND_BACK_SECONDS} in config`)
        )
        warnSpy.mockRestore()
      })

      it('returns default 60 and logs a warning naming handBackSeconds when stored value is 2.5', async () => {
        const warnSpy = jest.spyOn(service['logger'], 'warn').mockImplementation()
        configRepository.getByKey.mockResolvedValueOnce(
          new ConfigEntity({ key: ConfigKey.HAND_BACK_SECONDS, value: '2.5', type: 'number' })
        )

        const result = await service.getHandBackSeconds()

        expect(result).toBe(60)
        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining(`Invalid ${ConfigKey.HAND_BACK_SECONDS} in config`)
        )
        warnSpy.mockRestore()
      })

      it('returns default 60 and logs a warning naming handBackSeconds when stored value is a string ("invalid")', async () => {
        const warnSpy = jest.spyOn(service['logger'], 'warn').mockImplementation()
        configRepository.getByKey.mockResolvedValueOnce(
          new ConfigEntity({ key: ConfigKey.HAND_BACK_SECONDS, value: 'invalid', type: 'string' })
        )

        const result = await service.getHandBackSeconds()

        expect(result).toBe(60)
        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining(`Invalid ${ConfigKey.HAND_BACK_SECONDS} in config`)
        )
        warnSpy.mockRestore()
      })

      it('returns default 60 and logs a warning naming handBackSeconds when stored value is null', async () => {
        const warnSpy = jest.spyOn(service['logger'], 'warn').mockImplementation()
        configRepository.getByKey.mockResolvedValueOnce(
          new ConfigEntity({ key: ConfigKey.HAND_BACK_SECONDS, value: null as any, type: 'string' })
        )

        const result = await service.getHandBackSeconds()

        expect(result).toBe(60)
        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining(`Invalid ${ConfigKey.HAND_BACK_SECONDS} in config`)
        )
        warnSpy.mockRestore()
      })

      it('throws any other error from getByKey rather than swallowing it', async () => {
        const genericError = new Error('Database connection failed')
        configRepository.getByKey.mockRejectedValueOnce(genericError)

        await expect(service.getHandBackSeconds()).rejects.toThrow(genericError)
      })

      it('throws non-P2025 Prisma errors from getByKey rather than swallowing them', async () => {
        const otherPrismaError = new PrismaClientKnownRequestError('Unique constraint failed', {
          code: 'P2002',
          clientVersion: '5.3.1',
        })
        configRepository.getByKey.mockRejectedValueOnce(otherPrismaError)

        await expect(service.getHandBackSeconds()).rejects.toThrow(otherPrismaError)
      })

      it('returns handBackSeconds: 60 in getInstanceConfigSettings with no row and logs no "Missing variable \'handBackSeconds\'" warning', async () => {
        const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation()
        configRepository.getByKey.mockImplementation(async () => {
          throw notFoundError
        })

        const settings = await service.getInstanceConfigSettings()

        expect(settings.handBackSeconds).toBe(60)
        expect(warnSpy).not.toHaveBeenCalledWith(
          expect.stringContaining(`Missing variable '${ConfigKey.HAND_BACK_SECONDS}'`)
        )
        warnSpy.mockRestore()
      })
    })

    describe('setInstanceConfigSettings - handBackSeconds (Spec 0020 AC-2)', () => {
      it('refuses -1, 301, 2.5, "60" naming the setting, and accepts 0', async () => {
        // -1 refused
        await expect(
          service.setInstanceConfigSettings({ handBackSeconds: -1 } as any)
        ).rejects.toThrow('handBackSeconds cannot be negative')

        // 301 refused (> max 300)
        await expect(
          service.setInstanceConfigSettings({ handBackSeconds: 301 } as any)
        ).rejects.toThrow('handBackSeconds must be 300 or less')

        // 2.5 refused (must be integer)
        await expect(
          service.setInstanceConfigSettings({ handBackSeconds: 2.5 } as any)
        ).rejects.toThrow('handBackSeconds must be a whole number')

        // "60" string refused
        await expect(
          service.setInstanceConfigSettings({ handBackSeconds: '60' } as any)
        ).rejects.toThrow('handBackSeconds')

        // 0 is valid (switches hand back off)
        configRepository.getByKey.mockRejectedValue(notFoundError)
        await service.setInstanceConfigSettings({ handBackSeconds: 0 })
        expect(configRepository.saveByKey).toHaveBeenCalledWith(ConfigKey.HAND_BACK_SECONDS, 0, mockTx)
      })

      it('saves valid whole values 0, 60 and 300 under ConfigKey.HAND_BACK_SECONDS', async () => {
        configRepository.getByKey.mockRejectedValue(notFoundError)

        for (const validVal of [0, 60, 300]) {
          await service.setInstanceConfigSettings({ handBackSeconds: validVal })
          expect(configRepository.saveByKey).toHaveBeenCalledWith(
            ConfigKey.HAND_BACK_SECONDS,
            validVal,
            mockTx
          )
        }
      })

      it('includes handBackSeconds in getInstanceConfigSettings output', async () => {
        configRepository.getByKey.mockImplementation(async (key: string) => {
          if (key === ConfigKey.HAND_BACK_SECONDS) {
            return new ConfigEntity({
              key: ConfigKey.HAND_BACK_SECONDS,
              value: '120',
              type: 'number',
            })
          }
          throw notFoundError
        })

        const settings = await service.getInstanceConfigSettings()
        expect(settings.handBackSeconds).toBe(120)
      })
    })

    describe('getArrivalRadiusMetres (Spec 0021 AC-11)', () => {
      it('returns default 50 and logs no warning when config row is missing with NotFoundError', async () => {
        const warnSpy = jest.spyOn(service['logger'], 'warn').mockImplementation()
        configRepository.getByKey.mockRejectedValueOnce(notFoundError)

        const result = await service.getArrivalRadiusMetres()

        expect(result).toBe(DEFAULT_ARRIVAL_RADIUS_METRES)
        expect(warnSpy).not.toHaveBeenCalled()
        warnSpy.mockRestore()
      })

      it('returns default 50 and logs no warning when config row is missing with PrismaClientKnownRequestError P2025', async () => {
        const warnSpy = jest.spyOn(service['logger'], 'warn').mockImplementation()
        const prismaP2025 = new PrismaClientKnownRequestError('Record not found', {
          code: 'P2025',
          clientVersion: '5.3.1',
        })
        configRepository.getByKey.mockRejectedValueOnce(prismaP2025)

        const result = await service.getArrivalRadiusMetres()

        expect(result).toBe(DEFAULT_ARRIVAL_RADIUS_METRES)
        expect(warnSpy).not.toHaveBeenCalled()
        warnSpy.mockRestore()
      })

      it('returns stored valid value (e.g. 100) with no warning', async () => {
        const warnSpy = jest.spyOn(service['logger'], 'warn').mockImplementation()
        configRepository.getByKey.mockResolvedValueOnce(
          new ConfigEntity({ key: ConfigKey.ARRIVAL_RADIUS_METRES, value: '100', type: 'number' })
        )

        const result = await service.getArrivalRadiusMetres()

        expect(result).toBe(100)
        expect(warnSpy).not.toHaveBeenCalled()
        warnSpy.mockRestore()
      })

      it('returns stored boundary values (0, 20 and 300) with no warning', async () => {
        const warnSpy = jest.spyOn(service['logger'], 'warn').mockImplementation()

        for (const boundary of [0, ARRIVAL_RADIUS_METRES_MIN, ARRIVAL_RADIUS_METRES_MAX]) {
          configRepository.getByKey.mockResolvedValueOnce(
            new ConfigEntity({ key: ConfigKey.ARRIVAL_RADIUS_METRES, value: String(boundary), type: 'number' })
          )
          expect(await service.getArrivalRadiusMetres()).toBe(boundary)
          expect(warnSpy).not.toHaveBeenCalled()
        }

        warnSpy.mockRestore()
      })

      it('returns default 50 and logs a warning naming arrivalRadiusMetres when stored value is negative (-1)', async () => {
        const warnSpy = jest.spyOn(service['logger'], 'warn').mockImplementation()
        configRepository.getByKey.mockResolvedValueOnce(
          new ConfigEntity({ key: ConfigKey.ARRIVAL_RADIUS_METRES, value: '-1', type: 'number' })
        )

        const result = await service.getArrivalRadiusMetres()

        expect(result).toBe(50)
        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining(`Invalid ${ConfigKey.ARRIVAL_RADIUS_METRES} in config (-1), using the default 50`)
        )
        warnSpy.mockRestore()
      })

      it('returns default 50 and logs a warning naming arrivalRadiusMetres when stored value is 1 to 19 (e.g. 10)', async () => {
        const warnSpy = jest.spyOn(service['logger'], 'warn').mockImplementation()
        configRepository.getByKey.mockResolvedValueOnce(
          new ConfigEntity({ key: ConfigKey.ARRIVAL_RADIUS_METRES, value: '10', type: 'number' })
        )

        const result = await service.getArrivalRadiusMetres()

        expect(result).toBe(50)
        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining(`Invalid ${ConfigKey.ARRIVAL_RADIUS_METRES} in config (10), using the default 50`)
        )
        warnSpy.mockRestore()
      })

      it('returns default 50 and logs a warning naming arrivalRadiusMetres when stored value is 301', async () => {
        const warnSpy = jest.spyOn(service['logger'], 'warn').mockImplementation()
        configRepository.getByKey.mockResolvedValueOnce(
          new ConfigEntity({ key: ConfigKey.ARRIVAL_RADIUS_METRES, value: '301', type: 'number' })
        )

        const result = await service.getArrivalRadiusMetres()

        expect(result).toBe(50)
        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining(`Invalid ${ConfigKey.ARRIVAL_RADIUS_METRES} in config (301), using the default 50`)
        )
        warnSpy.mockRestore()
      })

      it('returns default 50 and logs a warning naming arrivalRadiusMetres when stored value is non-integer (25.5)', async () => {
        const warnSpy = jest.spyOn(service['logger'], 'warn').mockImplementation()
        configRepository.getByKey.mockResolvedValueOnce(
          new ConfigEntity({ key: ConfigKey.ARRIVAL_RADIUS_METRES, value: '25.5', type: 'number' })
        )

        const result = await service.getArrivalRadiusMetres()

        expect(result).toBe(50)
        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining(`Invalid ${ConfigKey.ARRIVAL_RADIUS_METRES} in config (25.5), using the default 50`)
        )
        warnSpy.mockRestore()
      })

      it('returns default 50 and logs a warning naming arrivalRadiusMetres when stored value is a string ("invalid")', async () => {
        const warnSpy = jest.spyOn(service['logger'], 'warn').mockImplementation()
        configRepository.getByKey.mockResolvedValueOnce(
          new ConfigEntity({ key: ConfigKey.ARRIVAL_RADIUS_METRES, value: 'invalid', type: 'string' })
        )

        const result = await service.getArrivalRadiusMetres()

        expect(result).toBe(50)
        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining(`Invalid ${ConfigKey.ARRIVAL_RADIUS_METRES} in config (invalid), using the default 50`)
        )
        warnSpy.mockRestore()
      })

      it('returns default 50 and logs a warning naming arrivalRadiusMetres when stored value is null', async () => {
        const warnSpy = jest.spyOn(service['logger'], 'warn').mockImplementation()
        configRepository.getByKey.mockResolvedValueOnce(
          new ConfigEntity({ key: ConfigKey.ARRIVAL_RADIUS_METRES, value: null as any, type: 'string' })
        )

        const result = await service.getArrivalRadiusMetres()

        expect(result).toBe(50)
        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining(`Invalid ${ConfigKey.ARRIVAL_RADIUS_METRES} in config (null), using the default 50`)
        )
        warnSpy.mockRestore()
      })

      it('throws any other error from getByKey rather than swallowing it', async () => {
        const genericError = new Error('Database connection failed')
        configRepository.getByKey.mockRejectedValueOnce(genericError)

        await expect(service.getArrivalRadiusMetres()).rejects.toThrow(genericError)
      })

      it('throws non-P2025 Prisma errors from getByKey rather than swallowing them', async () => {
        const otherPrismaError = new PrismaClientKnownRequestError('Unique constraint failed', {
          code: 'P2002',
          clientVersion: '5.3.1',
        })
        configRepository.getByKey.mockRejectedValueOnce(otherPrismaError)

        await expect(service.getArrivalRadiusMetres()).rejects.toThrow(otherPrismaError)
      })

      it('returns arrivalRadiusMetres: 50 in getInstanceConfigSettings with no row and logs no warning', async () => {
        const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation()
        configRepository.getByKey.mockImplementation(async () => {
          throw notFoundError
        })

        const settings = await service.getInstanceConfigSettings()

        expect(settings.arrivalRadiusMetres).toBe(50)
        expect(warnSpy).not.toHaveBeenCalledWith(
          expect.stringContaining(`Missing variable '${ConfigKey.ARRIVAL_RADIUS_METRES}'`)
        )
        expect(warnSpy).not.toHaveBeenCalledWith(
          expect.stringContaining(`Invalid ${ConfigKey.ARRIVAL_RADIUS_METRES}`)
        )
        warnSpy.mockRestore()
      })
    })

    describe('setInstanceConfigSettings - arrivalRadiusMetres (Spec 0021 AC-11)', () => {
      it('refuses 1 to 19 with exactly "arrivalRadiusMetres must be 20 or more, or 0 to switch detection off"', async () => {
        for (const val of [1, 10, 19]) {
          await expect(
            service.setInstanceConfigSettings({ arrivalRadiusMetres: val } as any)
          ).rejects.toThrow('arrivalRadiusMetres must be 20 or more, or 0 to switch detection off')
        }
      })

      it('refuses 301 (> max 300) with exactly "arrivalRadiusMetres must be 300 or less"', async () => {
        await expect(
          service.setInstanceConfigSettings({ arrivalRadiusMetres: 301 } as any)
        ).rejects.toThrow('arrivalRadiusMetres must be 300 or less')
      })

      it('refuses 25.5 (non-integer) with exactly "arrivalRadiusMetres must be a whole number"', async () => {
        await expect(
          service.setInstanceConfigSettings({ arrivalRadiusMetres: 25.5 } as any)
        ).rejects.toThrow('arrivalRadiusMetres must be a whole number')
      })

      it('refuses negative (-1) with exactly "arrivalRadiusMetres cannot be negative"', async () => {
        await expect(
          service.setInstanceConfigSettings({ arrivalRadiusMetres: -1 } as any)
        ).rejects.toThrow('arrivalRadiusMetres cannot be negative')
      })

      it('refuses non-number types ("50", null, true) with "arrivalRadiusMetres must be a number"', async () => {
        for (const badVal of ['50', null, true]) {
          await expect(
            service.setInstanceConfigSettings({ arrivalRadiusMetres: badVal } as any)
          ).rejects.toThrow('arrivalRadiusMetres must be a number')
        }
      })

      it('accepts and saves 0 (switches detection off)', async () => {
        configRepository.getByKey.mockRejectedValue(notFoundError)
        await service.setInstanceConfigSettings({ arrivalRadiusMetres: 0 })
        expect(configRepository.saveByKey).toHaveBeenCalledWith(ConfigKey.ARRIVAL_RADIUS_METRES, 0, mockTx)
      })

      it('saves valid whole values 0, 20, 50 and 300 under ConfigKey.ARRIVAL_RADIUS_METRES', async () => {
        configRepository.getByKey.mockRejectedValue(notFoundError)

        for (const validVal of [0, 20, 50, 300]) {
          await service.setInstanceConfigSettings({ arrivalRadiusMetres: validVal })
          expect(configRepository.saveByKey).toHaveBeenCalledWith(
            ConfigKey.ARRIVAL_RADIUS_METRES,
            validVal,
            mockTx
          )
        }
      })

      it('includes arrivalRadiusMetres in getInstanceConfigSettings output when row is stored', async () => {
        configRepository.getByKey.mockImplementation(async (key: string) => {
          if (key === ConfigKey.ARRIVAL_RADIUS_METRES) {
            return new ConfigEntity({
              key: ConfigKey.ARRIVAL_RADIUS_METRES,
              value: '100',
              type: 'number',
            })
          }
          throw notFoundError
        })

        const settings = await service.getInstanceConfigSettings()
        expect(settings.arrivalRadiusMetres).toBe(100)
      })

      it('ensures zeroSwitchesOff does not alter behaviour of other numeric setting rules (Spec 0021 AC-11)', async () => {
        // handBackSeconds still accepts 0 through its own min of 0 (not via zeroSwitchesOff)
        configRepository.getByKey.mockRejectedValue(notFoundError)
        await expect(service.setInstanceConfigSettings({ handBackSeconds: 0 })).resolves.not.toThrow()

        // offerExpirySeconds still refuses 10 with 'must be 20 or more' WITHOUT the 'or 0' suffix
        await expect(
          service.setInstanceConfigSettings({ offerExpirySeconds: 10 } as any)
        ).rejects.toThrow(/^offerExpirySeconds must be 20 or more$/)

        // Verify only arrivalRadiusMetres, positionMaxAgeMinutes and offerStuckMinutes have zeroSwitchesOff defined among rules
        const rulesWithZeroSwitchesOff = NUMERIC_SETTING_RULES.filter((r) => r.zeroSwitchesOff !== undefined)
        expect(rulesWithZeroSwitchesOff).toHaveLength(3)
        expect(rulesWithZeroSwitchesOff.map((r) => [r.key, r.zeroSwitchesOff])).toEqual([
          ['arrivalRadiusMetres', 'detection'],
          ['positionMaxAgeMinutes', 'the position age check'],
          ['offerStuckMinutes', 'the stuck offer mark'],
        ])
      })
    })

    describe('setInstanceConfigSettings - dispatchPhoneNumber (row 72, decisions 72.1 to 72.3)', () => {
      it('refuses invalid phone numbers and throws BadRequestException with DISPATCH_PHONE_NUMBER_REFUSAL', async () => {
        const invalidNumbers = [
          'call me',
          '123a456',
          '123+456',
          '12', // under 3 digits
          '1234567890123456', // over 15 digits
          null,
          12345,
        ]

        for (const invalid of invalidNumbers) {
          await expect(
            service.setInstanceConfigSettings({ dispatchPhoneNumber: invalid as any })
          ).rejects.toThrow(DISPATCH_PHONE_NUMBER_REFUSAL)
          expect(configRepository.saveByKey).not.toHaveBeenCalled()
        }
      })

      it('writes NOTHING to config repository when dispatchPhoneNumber is invalid (validate-first rule)', async () => {
        await expect(
          service.setInstanceConfigSettings({
            courierMatcherType: EnumCourierMatcherType.STATIC,
            quoteBaseFee: 300,
            dispatchPhoneNumber: 'invalid-number',
          })
        ).rejects.toThrow(DISPATCH_PHONE_NUMBER_REFUSAL)

        expect(configRepository.saveByKey).not.toHaveBeenCalled()
      })

      it('saves normalized phone number under ConfigKey.DISPATCH_PHONE_NUMBER', async () => {
        configRepository.getByKey.mockRejectedValue(notFoundError)

        await service.setInstanceConfigSettings({ dispatchPhoneNumber: '+30 24210 12345' })

        expect(configRepository.saveByKey).toHaveBeenCalledWith(
          ConfigKey.DISPATCH_PHONE_NUMBER,
          '+302421012345',
          mockTx
        )
        expect(configRepository.saveByKey).toHaveBeenCalledWith(
          ConfigKey.UPDATED_AT,
          expect.any(String),
          mockTx
        )
      })

      it('row 349: saves a Greek number typed with an extra 0 without it, and refuses any other +30 0…', async () => {
        configRepository.getByKey.mockRejectedValue(notFoundError)

        await service.setInstanceConfigSettings({ dispatchPhoneNumber: '+30 (0)24210 12345' })
        expect(configRepository.saveByKey).toHaveBeenCalledWith(
          ConfigKey.DISPATCH_PHONE_NUMBER,
          '+302421012345',
          mockTx
        )

        configRepository.saveByKey.mockClear()
        await expect(service.setInstanceConfigSettings({ dispatchPhoneNumber: '+30 (0)24210 1234' })).rejects.toThrow(
          DISPATCH_PHONE_NUMBER_REFUSAL
        )
        expect(configRepository.saveByKey).not.toHaveBeenCalled()
      })

      it('saves empty string "" when passed "" or whitespace "   " (truthy check would drop it)', async () => {
        configRepository.getByKey.mockRejectedValue(notFoundError)

        await service.setInstanceConfigSettings({ dispatchPhoneNumber: '' })
        expect(configRepository.saveByKey).toHaveBeenCalledWith(
          ConfigKey.DISPATCH_PHONE_NUMBER,
          '',
          mockTx
        )

        configRepository.saveByKey.mockClear()

        await service.setInstanceConfigSettings({ dispatchPhoneNumber: '   ' })
        expect(configRepository.saveByKey).toHaveBeenCalledWith(
          ConfigKey.DISPATCH_PHONE_NUMBER,
          '',
          mockTx
        )
      })

      it('leaves dispatchPhoneNumber untouched when undefined', async () => {
        configRepository.getByKey.mockRejectedValue(notFoundError)

        await service.setInstanceConfigSettings({
          courierMatcherType: EnumCourierMatcherType.STATIC,
        })

        expect(configRepository.saveByKey).not.toHaveBeenCalledWith(
          ConfigKey.DISPATCH_PHONE_NUMBER,
          expect.anything()
        )
      })

      it('throws BadRequestException with DISPATCH_PHONE_NUMBER_REFUSAL when passed null', async () => {
        await expect(
          service.setInstanceConfigSettings({ dispatchPhoneNumber: null as any })
        ).rejects.toThrow(DISPATCH_PHONE_NUMBER_REFUSAL)

        expect(configRepository.saveByKey).not.toHaveBeenCalled()
      })
    })
  })

  describe('getDispatchPhoneNumber (row 72, decisions 72.1 to 72.3, review fix)', () => {
    const notFoundError = new Error('Record not found in config table')
    notFoundError.name = 'NotFoundError'

    // Requirement 1: Missing row (Prisma record not found error) returns null quietly without logger.warn
    it('returns null and logs no warning when config row is missing with NotFoundError', async () => {
      const warnSpy = jest.spyOn(service['logger'], 'warn').mockImplementation()
      // Simulate Prisma error with name: 'NotFoundError'
      configRepository.getByKey.mockRejectedValueOnce(notFoundError)

      const result = await service.getDispatchPhoneNumber()

      expect(result).toBeNull()
      expect(warnSpy).not.toHaveBeenCalled()
      warnSpy.mockRestore()
    })

    it('returns null and logs no warning when config row is missing with PrismaClientKnownRequestError P2025', async () => {
      const warnSpy = jest.spyOn(service['logger'], 'warn').mockImplementation()
      // Simulate Prisma error with code: 'P2025'
      const p2025Error = new PrismaClientKnownRequestError('Record not found in config table', {
        code: PRISMA_RECORD_NOT_FOUND_ERROR,
        clientVersion: '5.3.1',
      })
      configRepository.getByKey.mockRejectedValueOnce(p2025Error)

      const result = await service.getDispatchPhoneNumber()

      expect(result).toBeNull()
      expect(warnSpy).not.toHaveBeenCalled()
      warnSpy.mockRestore()
    })

    // Requirement 2: Any other error from getByKey is thrown, not swallowed
    it('throws any other error from getByKey rather than swallowing it', async () => {
      const dbError = new Error('Database connection failed')
      configRepository.getByKey.mockRejectedValueOnce(dbError)

      await expect(service.getDispatchPhoneNumber()).rejects.toThrow('Database connection failed')
    })

    it('throws non-P2025 Prisma errors rather than swallowing them', async () => {
      const otherPrismaError = new PrismaClientKnownRequestError('Unique constraint failed', {
        code: 'P2002',
        clientVersion: '5.3.1',
      })
      configRepository.getByKey.mockRejectedValueOnce(otherPrismaError)

      await expect(service.getDispatchPhoneNumber()).rejects.toThrow(otherPrismaError)
    })

    // Requirement 3: Earlier behaviour still holds
    it('returns null without a warning when stored value is empty string "" or null', async () => {
      const warnSpy = jest.spyOn(service['logger'], 'warn').mockImplementation()

      // Empty string represents a cleared dispatch line; must return null with no warning
      configRepository.getByKey.mockResolvedValueOnce(
        new ConfigEntity({ key: ConfigKey.DISPATCH_PHONE_NUMBER, value: '', type: 'string' })
      )
      expect(await service.getDispatchPhoneNumber()).toBeNull()
      expect(warnSpy).not.toHaveBeenCalled()

      // Stored null also returns null with no warning
      configRepository.getByKey.mockResolvedValueOnce(
        new ConfigEntity({ key: ConfigKey.DISPATCH_PHONE_NUMBER, value: null as any, type: 'string' })
      )
      expect(await service.getDispatchPhoneNumber()).toBeNull()
      expect(warnSpy).not.toHaveBeenCalled()

      warnSpy.mockRestore()
    })

    it('returns stored value itself without a warning when valid and normalized', async () => {
      const warnSpy = jest.spyOn(service['logger'], 'warn').mockImplementation()

      // Valid E.164 phone number with leading +
      configRepository.getByKey.mockResolvedValueOnce(
        new ConfigEntity({ key: ConfigKey.DISPATCH_PHONE_NUMBER, value: '+302421012345', type: 'string' })
      )
      expect(await service.getDispatchPhoneNumber()).toBe('+302421012345')
      expect(warnSpy).not.toHaveBeenCalled()

      // Valid national phone number without leading +
      configRepository.getByKey.mockResolvedValueOnce(
        new ConfigEntity({ key: ConfigKey.DISPATCH_PHONE_NUMBER, value: '2421012345', type: 'string' })
      )
      expect(await service.getDispatchPhoneNumber()).toBe('2421012345')
      expect(warnSpy).not.toHaveBeenCalled()

      warnSpy.mockRestore()
    })

    it('returns null and logs a warning for hand-edited bad value ("call me", number type, unnormalized)', async () => {
      const warnSpy = jest.spyOn(service['logger'], 'warn').mockImplementation()

      // 1. Hand-edited string with letters ("call me")
      configRepository.getByKey.mockResolvedValueOnce(
        new ConfigEntity({ key: ConfigKey.DISPATCH_PHONE_NUMBER, value: 'call me', type: 'string' })
      )
      expect(await service.getDispatchPhoneNumber()).toBeNull()
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining(`Invalid ${ConfigKey.DISPATCH_PHONE_NUMBER} in config`)
      )

      warnSpy.mockClear()

      // 2. Hand-edited number type
      configRepository.getByKey.mockResolvedValueOnce(
        new ConfigEntity({ key: ConfigKey.DISPATCH_PHONE_NUMBER, value: 302421012345 as any, type: 'number' })
      )
      expect(await service.getDispatchPhoneNumber()).toBeNull()
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining(`Invalid ${ConfigKey.DISPATCH_PHONE_NUMBER} in config`)
      )

      warnSpy.mockClear()

      // 3. Hand-edited unnormalized string with spaces
      configRepository.getByKey.mockResolvedValueOnce(
        new ConfigEntity({ key: ConfigKey.DISPATCH_PHONE_NUMBER, value: '+30 24210 12345', type: 'string' })
      )
      expect(await service.getDispatchPhoneNumber()).toBeNull()
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining(`Invalid ${ConfigKey.DISPATCH_PHONE_NUMBER} in config`)
      )

      warnSpy.mockRestore()
    })

    it('row 349: a number stored with the extra 0 reaches riders without it, and logs nothing', async () => {
      const warnSpy = jest.spyOn(service['logger'], 'warn').mockImplementation()
      configRepository.getByKey.mockResolvedValueOnce(
        new ConfigEntity({ key: ConfigKey.DISPATCH_PHONE_NUMBER, value: '+3002421012345', type: 'string' })
      )

      expect(await service.getDispatchPhoneNumber()).toBe('+302421012345')
      expect(warnSpy).not.toHaveBeenCalled()
      warnSpy.mockRestore()
    })

    it.each([
      ['still undialable', '+300691'],
      ['hand set with spaces', '+30 (0)24210 12345'],
    ])('row 349: gives null with a warning for one that is %s (%s)', async (_what, value) => {
      const warnSpy = jest.spyOn(service['logger'], 'warn').mockImplementation()
      configRepository.getByKey.mockResolvedValueOnce(
        new ConfigEntity({ key: ConfigKey.DISPATCH_PHONE_NUMBER, value, type: 'string' })
      )

      expect(await service.getDispatchPhoneNumber()).toBeNull()
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining(`Invalid ${ConfigKey.DISPATCH_PHONE_NUMBER} in config`)
      )
      warnSpy.mockRestore()
    })

    it('includes dispatchPhoneNumber in getInstanceConfigSettings output when present', async () => {
      configRepository.getByKey.mockImplementation(async (key: string) => {
        if (key === ConfigKey.DISPATCH_PHONE_NUMBER) {
          return new ConfigEntity({
            key: ConfigKey.DISPATCH_PHONE_NUMBER,
            value: '+302421012345',
            type: 'string',
          })
        }
        throw notFoundError
      })

      const settings = await service.getInstanceConfigSettings()
      expect(settings.dispatchPhoneNumber).toBe('+302421012345')
    })

    // Requirement 4: getInstanceConfigSettings returns null and logs no missing variable warning for dispatchPhoneNumber
    it('returns dispatchPhoneNumber: null in getInstanceConfigSettings with no dispatchPhoneNumber row and logs no "Missing variable \'dispatchPhoneNumber\'" warning', async () => {
      const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation()

      // All keys reject with notFoundError, simulating missing configuration rows
      configRepository.getByKey.mockImplementation(async () => {
        throw notFoundError
      })

      const settings = await service.getInstanceConfigSettings()

      expect(settings.dispatchPhoneNumber).toBeNull()
      // Other keys may log warnings, but dispatchPhoneNumber must NOT log "Missing variable 'dispatchPhoneNumber'"
      expect(warnSpy).not.toHaveBeenCalledWith(
        expect.stringContaining(`Missing variable '${ConfigKey.DISPATCH_PHONE_NUMBER}'`)
      )

      warnSpy.mockRestore()
    })
  })

  describe('read-back of stored 0 values', () => {
    it('makes getFeePercentageAmount() return 0 for a stored config row with value "0" and type "number"', async () => {
      configRepository.getByKey.mockResolvedValue(
        new ConfigEntity({
          key: ConfigKey.FEE_PERCENTAGE_AMOUNT,
          value: '0',
          type: 'number',
        })
      )

      const fee = await service.getFeePercentageAmount()
      expect(fee).toBe(0)
    })

    it('makes getDefaultCourierPayRate() return 0 for a stored config row with value "0" and type "number"', async () => {
      configRepository.getByKey.mockResolvedValue(
        new ConfigEntity({
          key: ConfigKey.DEFAULT_COURIER_PAY_RATE,
          value: '0',
          type: 'number',
        })
      )

      const payRate = await service.getDefaultCourierPayRate()
      expect(payRate).toBe(0)
    })

    it('makes getMaxDriftDistance() return 0 for a stored config row with value "0" and type "number"', async () => {
      configRepository.getByKey.mockResolvedValue(
        new ConfigEntity({
          key: ConfigKey.MAX_DRIFT_DISTANCE,
          value: '0',
          type: 'number',
        })
      )

      const maxDrift = await service.getMaxDriftDistance()
      expect(maxDrift).toBe(0)
    })
  })

  describe('shift settings (spec 0026, AC-5, decision 77.3)', () => {
    const notFoundError = new Error('Record not found in config table')
    notFoundError.name = 'NotFoundError'

    beforeEach(() => {
      configRepository.getByKey.mockRejectedValue(notFoundError)
    })

    describe('setInstanceConfigSettings - shiftsEnabled', () => {
      it('saves false (Shifts off), not dropped by a truthy check', async () => {
        await service.setInstanceConfigSettings({ shiftsEnabled: false })
        expect(configRepository.saveByKey).toHaveBeenCalledWith(ConfigKey.SHIFTS_ENABLED, false, mockTx)
      })

      it('saves true', async () => {
        await service.setInstanceConfigSettings({ shiftsEnabled: true })
        expect(configRepository.saveByKey).toHaveBeenCalledWith(ConfigKey.SHIFTS_ENABLED, true, mockTx)
      })

      it('saves nothing for it when left out', async () => {
        await service.setInstanceConfigSettings({ handBackSeconds: 60 })
        expect(configRepository.saveByKey).not.toHaveBeenCalledWith(ConfigKey.SHIFTS_ENABLED, expect.anything(), mockTx)
      })

      it.each(['false', 'true', 0, 1, null])('refuses %p sent past the pipe, saving nothing', async (value) => {
        const promise = service.setInstanceConfigSettings({ shiftsEnabled: value as any })
        await expect(promise).rejects.toBeInstanceOf(BadRequestException)
        await expect(promise).rejects.toThrow('shiftsEnabled must be true or false')
        expect(configRepository.saveByKey).not.toHaveBeenCalled()
      })
    })

    describe('setInstanceConfigSettings - shiftDropNoticeHours', () => {
      it.each([0, 1, 12, 168])('saves %p hours', async (value) => {
        await service.setInstanceConfigSettings({ shiftDropNoticeHours: value })
        expect(configRepository.saveByKey).toHaveBeenCalledWith(ConfigKey.SHIFT_DROP_NOTICE_HOURS, value, mockTx)
      })

      it.each([
        [169, 'shiftDropNoticeHours must be 168 or less'],
        [-1, 'shiftDropNoticeHours cannot be negative'],
        [1.5, 'shiftDropNoticeHours must be a whole number'],
        ['12', 'shiftDropNoticeHours must be a number'],
        [null, 'shiftDropNoticeHours must be a number'],
      ])('refuses %p with "%s", saving nothing', async (value, sentence) => {
        const promise = service.setInstanceConfigSettings({ shiftDropNoticeHours: value as any })
        await expect(promise).rejects.toBeInstanceOf(BadRequestException)
        await expect(promise).rejects.toThrow(sentence)
        expect(configRepository.saveByKey).not.toHaveBeenCalled()
      })

      it('a refused notice also stops a valid shiftsEnabled in the same save (validate first)', async () => {
        await expect(
          service.setInstanceConfigSettings({ shiftsEnabled: true, shiftDropNoticeHours: 169 })
        ).rejects.toThrow(BadRequestException)
        expect(configRepository.saveByKey).not.toHaveBeenCalled()
      })

      it('saves both together, false and 0 included', async () => {
        await service.setInstanceConfigSettings({ shiftsEnabled: false, shiftDropNoticeHours: 0 })
        expect(configRepository.saveByKey).toHaveBeenCalledWith(ConfigKey.SHIFTS_ENABLED, false, mockTx)
        expect(configRepository.saveByKey).toHaveBeenCalledWith(ConfigKey.SHIFT_DROP_NOTICE_HOURS, 0, mockTx)
      })
    })

    describe('getters', () => {
      it('getShiftsEnabled: false with no row, true only for a stored boolean true', async () => {
        expect(await service.getShiftsEnabled()).toBe(false)

        configRepository.getByKey.mockResolvedValueOnce(
          new ConfigEntity({ key: ConfigKey.SHIFTS_ENABLED, value: 'true', type: 'boolean' })
        )
        expect(await service.getShiftsEnabled()).toBe(true)

        configRepository.getByKey.mockResolvedValueOnce(
          new ConfigEntity({ key: ConfigKey.SHIFTS_ENABLED, value: 'false', type: 'boolean' })
        )
        expect(await service.getShiftsEnabled()).toBe(false)

        configRepository.getByKey.mockResolvedValueOnce(
          new ConfigEntity({ key: ConfigKey.SHIFTS_ENABLED, value: 'yes', type: 'string' })
        )
        expect(await service.getShiftsEnabled()).toBe(false)
      })

      it('getShiftDropNoticeHours: 12 with no row, the stored value when valid, 12 when out of range', async () => {
        expect(await service.getShiftDropNoticeHours()).toBe(12)

        for (const valid of [0, 24, 168]) {
          configRepository.getByKey.mockResolvedValueOnce(
            new ConfigEntity({ key: ConfigKey.SHIFT_DROP_NOTICE_HOURS, value: String(valid), type: 'number' })
          )
          expect(await service.getShiftDropNoticeHours()).toBe(valid)
        }

        const warnSpy = jest.spyOn(service['logger'], 'warn').mockImplementation()
        for (const bad of ['169', '-1', '1.5']) {
          configRepository.getByKey.mockResolvedValueOnce(
            new ConfigEntity({ key: ConfigKey.SHIFT_DROP_NOTICE_HOURS, value: bad, type: 'number' })
          )
          expect(await service.getShiftDropNoticeHours()).toBe(12)
        }
        warnSpy.mockRestore()
      })

      it('getInstanceConfigSettings carries the defaults false and 12 with no rows', async () => {
        const settings = await service.getInstanceConfigSettings()
        expect(settings.shiftsEnabled).toBe(false)
        expect(settings.shiftDropNoticeHours).toBe(12)
        expect(settings.waitPayFreeMinutes).toBe(10)
      })

      it('getWaitPayFreeMinutes defaults to 10 with no config row (spec 0033 decision 23.18)', async () => {
        configRepository.getByKey.mockRejectedValue(notFoundError)
        expect(await service.getWaitPayFreeMinutes()).toBe(10)
      })

      it('getInstanceConfigSettings carries stored values', async () => {
        configRepository.getByKey.mockImplementation((key: string) => {
          if (key === ConfigKey.SHIFTS_ENABLED) {
            return Promise.resolve(new ConfigEntity({ key, value: 'true', type: 'boolean' }))
          }
          if (key === ConfigKey.SHIFT_DROP_NOTICE_HOURS) {
            return Promise.resolve(new ConfigEntity({ key, value: '48', type: 'number' }))
          }
          return Promise.reject(notFoundError)
        })
        const settings = await service.getInstanceConfigSettings()
        expect(settings.shiftsEnabled).toBe(true)
        expect(settings.shiftDropNoticeHours).toBe(48)
      })
    })
  })

  describe('isSameSettingValue (Spec 0038 AC-12, AC-16)', () => {
    it('treats identical numbers, booleans, and strings as equal', () => {
      expect(isSameSettingValue(10, 10)).toBe(true)
      expect(isSameSettingValue(true, true)).toBe(true)
      expect(isSameSettingValue('test', 'test')).toBe(true)
      expect(isSameSettingValue(10, 20)).toBe(false)
      expect(isSameSettingValue(true, false)).toBe(false)
    })

    it('treats empty string, undefined, and null as equal (empty text same as no value)', () => {
      expect(isSameSettingValue('', null)).toBe(true)
      expect(isSameSettingValue(undefined, null)).toBe(true)
      expect(isSameSettingValue('', undefined)).toBe(true)
      expect(isSameSettingValue(null, null)).toBe(true)
    })

    it('compares objects by content with key-order independence', () => {
      expect(isSameSettingValue({ a: 1, b: 2 }, { b: 2, a: 1 })).toBe(true)
      expect(isSameSettingValue({ a: 1, b: 2 }, { a: 1, b: 3 })).toBe(false)
    })

    it('compares arrays by content', () => {
      expect(isSameSettingValue(['a', 'b'], ['a', 'b'])).toBe(true)
      expect(isSameSettingValue(['a', 'b'], ['b', 'a'])).toBe(false)
    })
  })

  describe('SettingChange transaction record (Spec 0038 AC-12, AC-16)', () => {
    const notFoundError = new Error('Record not found in config table')
    notFoundError.name = 'NotFoundError'

    beforeEach(() => {
      configRepository.getByKey.mockRejectedValue(notFoundError)
    })

    it('writes SettingChange row only for keys whose effective value actually changed', async () => {
      // Default waitPayFreeMinutes is 10 with no row
      // We pass waitPayFreeMinutes: 15 (changed) and shiftsEnabled: false (same as default false)
      await service.setInstanceConfigSettings({
        waitPayFreeMinutes: 15,
        shiftsEnabled: false,
      }, 'admin-user-1')

      expect(configRepository.inTransaction).toHaveBeenCalledTimes(1)
      expect(mockTx.settingChange.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          key: 'waitPayFreeMinutes',
          oldValue: 10,
          newValue: 15,
          changedByUserId: 'admin-user-1',
        }),
      })

      // Guard test: shiftsEnabled did not change from default false, so NO SettingChange written for it
      const changeCalls = mockTx.settingChange.create.mock.calls
      const shiftsChange = changeCalls.find((c: any) => c[0]?.data?.key === 'shiftsEnabled')
      expect(shiftsChange).toBeUndefined()
    })

    it('takes pg_advisory_xact_lock inside transaction BEFORE reading before-values in effect (AC-12)', async () => {
      const callLog: string[] = []

      configRepository.inTransaction = jest.fn().mockImplementation(async (cb) => {
        callLog.push('inTransaction_start')
        const result = await cb(mockTx)
        callLog.push('inTransaction_end')
        return result
      })

      mockTx.$executeRaw = jest.fn().mockImplementation(async (...args: any[]) => {
        callLog.push('lock_acquired')
      })

      const origGetInstanceConfigSettings = service.getInstanceConfigSettings.bind(service)
      jest.spyOn(service, 'getInstanceConfigSettings').mockImplementation(async () => {
        callLog.push('getInstanceConfigSettings')
        return origGetInstanceConfigSettings()
      })

      await service.setInstanceConfigSettings({ waitPayFreeMinutes: 15 }, 'admin-user-1')

      // Assert lock was called with the advisory lock SQL
      expect(mockTx.$executeRaw).toHaveBeenCalled()
      const rawCall = mockTx.$executeRaw.mock.calls[0]
      expect(rawCall?.[0]?.[0]).toContain('SELECT pg_advisory_xact_lock(hashtext(\'instance-config-save\'))')

      // Assert order: inTransaction_start -> lock_acquired -> getInstanceConfigSettings
      expect(callLog[0]).toBe('inTransaction_start')
      expect(callLog[1]).toBe('lock_acquired')
      expect(callLog[2]).toBe('getInstanceConfigSettings')
    })

    const fullSettingsForm: InstanceConfigSettingsInput = {
      courierMatcherType: EnumCourierMatcherType.NEAREST_COURIER,
      quoteCalculationType: 'BY_DISTANCE' as any,
      geoCalculationType: 'HAVERSINE' as any,
      deliveryDurationCalculationType: 'OSRM' as any,
      courierCompensationCalculationType: 'FROM_QUOTE_FROM' as any,
      defaultDietaryRestrictions: 'NONE' as any,
      distanceUnit: 'KILOMETERS' as any,
      currency: EnumCurrency.EUR,
      maxAssignmentDistance: 20,
      maxDriftDistance: 5,
      quoteExpirationMinutes: 15,
      feePercentageAmount: 10,
      feePercentageCeiling: 25,
      quoteRatePerDistanceUnit: 150,
      quoteBaseFee: 200,
      defaultCourierPayRate: 300,
      defaultMaxWorkingHours: 8,
      reassignmentPayoutPolicies: { FULL_COMPENSATION: 100, HALF_COMPENSATION: 50 },
      reassignmentPayoutDefaultPolicy: 'FULL_COMPENSATION',
      offerExpiryEnabled: true,
      offerExpirySeconds: 60,
      noCourierRetrySeconds: 30,
      offerTimingEnabled: false,
      offerLeadMinutes: 3,
      offerTimingCandidates: 5,
      savedCustomerRetentionMonths: 12,
      restaurantHistoryDays: 30,
      customerDetailsRetentionMonths: 6,
      handBackSeconds: 60,
      sosLocationRetentionDays: 30,
      arrivalRadiusMetres: 50,
      shiftsEnabled: true,
      shiftDropNoticeHours: 12,
      dispatchPhoneNumber: '+302421012345',
      cancellationPayoutPolicy: 'FULL_COMPENSATION',
      waitPayEnabled: true,
      waitPayFreeMinutes: 10,
      waitPayCentsPerMinute: 10,
      waitLimitMinutes: 10,
      returnTripPayPercent: 100,
      chatQuickRepliesDispatch: [{ el: 'Preset 1', en: 'Preset 1' }],
      chatQuickRepliesCourier: [{ el: 'Preset 2', en: 'Preset 2' }],
      chatRetentionDays: 90,
      reviewAnswerDays: 14,
      reviewCorrectionMaxCents: 5000,
    }

    it('writes NO SettingChange rows when entire form is resent with identical values', async () => {
      jest.spyOn(service, 'getInstanceConfigSettings').mockResolvedValue(fullSettingsForm as any)
      mockTx.settingChange.create.mockClear()
      await service.setInstanceConfigSettings(fullSettingsForm, 'admin-user-1')

      expect(mockTx.settingChange.create).not.toHaveBeenCalled()
    })

    it('writes exactly one SettingChange when entire form is resent with one key changed (AC-12)', async () => {
      jest.spyOn(service, 'getInstanceConfigSettings').mockResolvedValue(fullSettingsForm as any)
      const updatedForm: InstanceConfigSettingsInput = {
        ...fullSettingsForm,
        waitPayFreeMinutes: 15,
      }
      mockTx.settingChange.create.mockClear()
      await service.setInstanceConfigSettings(updatedForm, 'admin-user-1')

      expect(mockTx.settingChange.create).toHaveBeenCalledTimes(1)
      expect(mockTx.settingChange.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          key: 'waitPayFreeMinutes',
          oldValue: 10,
          newValue: 15,
          changedByUserId: 'admin-user-1',
        }),
      })
    })
  })

  describe('feePercentageCeiling and fee validation (spec 0041, AC-1 to AC-6)', () => {
    const notFoundError = new Error('Record not found in config table')
    notFoundError.name = 'NotFoundError'

    beforeEach(() => {
      configRepository.getByKey.mockRejectedValue(notFoundError)
    })

    describe('AC-2: fee above ceiling in effect is refused with spec message', () => {
      it('refuses feePercentageAmount above stored default ceiling (25) when no ceiling row exists and writes nothing (AC-2)', async () => {
        // No ceiling row stored -> default ceiling is 25. Save sends feePercentageAmount: 30.
        const promise = service.setInstanceConfigSettings({ feePercentageAmount: 30 }, 'admin-user-1')

        await expect(promise).rejects.toBeInstanceOf(BadRequestException)
        await expect(promise).rejects.toThrow(
          "feePercentageAmount can be at most 25, the co-op's fee ceiling (feePercentageCeiling). Raise the ceiling first if the co-op decided a higher fee."
        )
        expect(configRepository.saveByKey).not.toHaveBeenCalled()
        expect(mockTx.settingChange.create).not.toHaveBeenCalled()
      })

      it('refuses feePercentageAmount above stored ceiling (e.g. 20) and writes nothing (AC-2)', async () => {
        configRepository.getByKey.mockImplementation(async (key: string) => {
          if (key === ConfigKey.FEE_PERCENTAGE_CEILING) {
            return new ConfigEntity({
              key: ConfigKey.FEE_PERCENTAGE_CEILING,
              value: '20',
              type: 'number',
            })
          }
          throw notFoundError
        })

        const promise = service.setInstanceConfigSettings({ feePercentageAmount: 21 }, 'admin-user-1')

        await expect(promise).rejects.toBeInstanceOf(BadRequestException)
        await expect(promise).rejects.toThrow(
          "feePercentageAmount can be at most 20, the co-op's fee ceiling (feePercentageCeiling). Raise the ceiling first if the co-op decided a higher fee."
        )
        expect(configRepository.saveByKey).not.toHaveBeenCalled()
        expect(mockTx.settingChange.create).not.toHaveBeenCalled()
      })

      it('refuses feePercentageAmount above ceiling sent in the same save and writes nothing (AC-2)', async () => {
        const promise = service.setInstanceConfigSettings(
          { feePercentageAmount: 35, feePercentageCeiling: 30 },
          'admin-user-1'
        )

        await expect(promise).rejects.toBeInstanceOf(BadRequestException)
        await expect(promise).rejects.toThrow(
          "feePercentageAmount can be at most 30, the co-op's fee ceiling (feePercentageCeiling). Raise the ceiling first if the co-op decided a higher fee."
        )
        expect(configRepository.saveByKey).not.toHaveBeenCalled()
        expect(mockTx.settingChange.create).not.toHaveBeenCalled()
      })
    })

    describe('AC-3: fee equal to ceiling is accepted; fee of 0 is accepted with ceiling of 0', () => {
      it('accepts fee equal to the stored default ceiling (25) (AC-3)', async () => {
        await service.setInstanceConfigSettings({ feePercentageAmount: 25 }, 'admin-user-1')

        expect(configRepository.saveByKey).toHaveBeenCalledWith(
          ConfigKey.FEE_PERCENTAGE_AMOUNT,
          25,
          mockTx
        )
      })

      it('accepts fee equal to stored ceiling (20) (AC-3)', async () => {
        configRepository.getByKey.mockImplementation(async (key: string) => {
          if (key === ConfigKey.FEE_PERCENTAGE_CEILING) {
            return new ConfigEntity({
              key: ConfigKey.FEE_PERCENTAGE_CEILING,
              value: '20',
              type: 'number',
            })
          }
          throw notFoundError
        })

        await service.setInstanceConfigSettings({ feePercentageAmount: 20 }, 'admin-user-1')

        expect(configRepository.saveByKey).toHaveBeenCalledWith(
          ConfigKey.FEE_PERCENTAGE_AMOUNT,
          20,
          mockTx
        )
      })

      it('accepts fee equal to ceiling sent in the same save (AC-3)', async () => {
        await service.setInstanceConfigSettings(
          { feePercentageAmount: 30, feePercentageCeiling: 30 },
          'admin-user-1'
        )

        expect(configRepository.saveByKey).toHaveBeenCalledWith(
          ConfigKey.FEE_PERCENTAGE_AMOUNT,
          30,
          mockTx
        )
        expect(configRepository.saveByKey).toHaveBeenCalledWith(
          ConfigKey.FEE_PERCENTAGE_CEILING,
          30,
          mockTx
        )
      })

      it('accepts fee of 0 with ceiling of 0 in the same save (AC-3)', async () => {
        await service.setInstanceConfigSettings(
          { feePercentageAmount: 0, feePercentageCeiling: 0 },
          'admin-user-1'
        )

        expect(configRepository.saveByKey).toHaveBeenCalledWith(
          ConfigKey.FEE_PERCENTAGE_AMOUNT,
          0,
          mockTx
        )
        expect(configRepository.saveByKey).toHaveBeenCalledWith(
          ConfigKey.FEE_PERCENTAGE_CEILING,
          0,
          mockTx
        )
      })

      it('accepts fee of 0 when stored ceiling is 0 (AC-3)', async () => {
        configRepository.getByKey.mockImplementation(async (key: string) => {
          if (key === ConfigKey.FEE_PERCENTAGE_CEILING) {
            return new ConfigEntity({
              key: ConfigKey.FEE_PERCENTAGE_CEILING,
              value: '0',
              type: 'number',
            })
          }
          throw notFoundError
        })

        await service.setInstanceConfigSettings({ feePercentageAmount: 0 }, 'admin-user-1')

        expect(configRepository.saveByKey).toHaveBeenCalledWith(
          ConfigKey.FEE_PERCENTAGE_AMOUNT,
          0,
          mockTx
        )
      })
    })

    describe('AC-4: lowering ceiling below stored fee is refused; lowering both is accepted', () => {
      it('refuses save that sends only a ceiling below stored fee (10) with spec message and writes nothing (AC-4)', async () => {
        // Stored fee is 10 (default from fileConfigService in beforeEach)
        const promise = service.setInstanceConfigSettings({ feePercentageCeiling: 5 }, 'admin-user-1')

        await expect(promise).rejects.toBeInstanceOf(BadRequestException)
        await expect(promise).rejects.toThrow(
          'feePercentageCeiling cannot be below the fee % in effect (10). Lower feePercentageAmount first, or in the same save.'
        )
        expect(configRepository.saveByKey).not.toHaveBeenCalled()
        expect(mockTx.settingChange.create).not.toHaveBeenCalled()
      })

      it('refuses save that sends only a ceiling below explicitly stored fee (20) with spec message naming the fee (AC-4)', async () => {
        configRepository.getByKey.mockImplementation(async (key: string) => {
          if (key === ConfigKey.FEE_PERCENTAGE_AMOUNT) {
            return new ConfigEntity({
              key: ConfigKey.FEE_PERCENTAGE_AMOUNT,
              value: '20',
              type: 'number',
            })
          }
          throw notFoundError
        })

        const promise = service.setInstanceConfigSettings({ feePercentageCeiling: 15 }, 'admin-user-1')

        await expect(promise).rejects.toBeInstanceOf(BadRequestException)
        await expect(promise).rejects.toThrow(
          'feePercentageCeiling cannot be below the fee % in effect (20). Lower feePercentageAmount first, or in the same save.'
        )
        expect(configRepository.saveByKey).not.toHaveBeenCalled()
        expect(mockTx.settingChange.create).not.toHaveBeenCalled()
      })

      it('accepts a save that lowers both fee and ceiling, fee to the new ceiling (AC-4)', async () => {
        configRepository.getByKey.mockImplementation(async (key: string) => {
          if (key === ConfigKey.FEE_PERCENTAGE_AMOUNT) {
            return new ConfigEntity({
              key: ConfigKey.FEE_PERCENTAGE_AMOUNT,
              value: '20',
              type: 'number',
            })
          }
          throw notFoundError
        })

        await service.setInstanceConfigSettings(
          { feePercentageAmount: 15, feePercentageCeiling: 15 },
          'admin-user-1'
        )

        expect(configRepository.saveByKey).toHaveBeenCalledWith(
          ConfigKey.FEE_PERCENTAGE_AMOUNT,
          15,
          mockTx
        )
        expect(configRepository.saveByKey).toHaveBeenCalledWith(
          ConfigKey.FEE_PERCENTAGE_CEILING,
          15,
          mockTx
        )
      })

      it('accepts a save that lowers both fee and ceiling, fee under the new ceiling (AC-4)', async () => {
        configRepository.getByKey.mockImplementation(async (key: string) => {
          if (key === ConfigKey.FEE_PERCENTAGE_AMOUNT) {
            return new ConfigEntity({
              key: ConfigKey.FEE_PERCENTAGE_AMOUNT,
              value: '20',
              type: 'number',
            })
          }
          throw notFoundError
        })

        await service.setInstanceConfigSettings(
          { feePercentageAmount: 10, feePercentageCeiling: 15 },
          'admin-user-1'
        )

        expect(configRepository.saveByKey).toHaveBeenCalledWith(
          ConfigKey.FEE_PERCENTAGE_AMOUNT,
          10,
          mockTx
        )
        expect(configRepository.saveByKey).toHaveBeenCalledWith(
          ConfigKey.FEE_PERCENTAGE_CEILING,
          15,
          mockTx
        )
      })

      it('refuses save of { feePercentageAmount: 20, feePercentageCeiling: 15 } with stored fee 20 with ceiling message naming 20, not fee message (agy review 1)', async () => {
        configRepository.getByKey.mockImplementation(async (key: string) => {
          if (key === ConfigKey.FEE_PERCENTAGE_AMOUNT) {
            return new ConfigEntity({
              key: ConfigKey.FEE_PERCENTAGE_AMOUNT,
              value: '20',
              type: 'number',
            })
          }
          throw notFoundError
        })

        const promise = service.setInstanceConfigSettings(
          { feePercentageAmount: 20, feePercentageCeiling: 15 },
          'admin-user-1'
        )

        await expect(promise).rejects.toBeInstanceOf(BadRequestException)
        await expect(promise).rejects.toThrow(
          'feePercentageCeiling cannot be below the fee % in effect (20). Lower feePercentageAmount first, or in the same save.'
        )
      })

      it('refuses save of { feePercentageAmount: 21, feePercentageCeiling: 15 } with stored fee 20 with fee message naming 15 (agy review 1)', async () => {
        configRepository.getByKey.mockImplementation(async (key: string) => {
          if (key === ConfigKey.FEE_PERCENTAGE_AMOUNT) {
            return new ConfigEntity({
              key: ConfigKey.FEE_PERCENTAGE_AMOUNT,
              value: '20',
              type: 'number',
            })
          }
          throw notFoundError
        })

        const promise = service.setInstanceConfigSettings(
          { feePercentageAmount: 21, feePercentageCeiling: 15 },
          'admin-user-1'
        )

        await expect(promise).rejects.toBeInstanceOf(BadRequestException)
        await expect(promise).rejects.toThrow(
          "feePercentageAmount can be at most 15, the co-op's fee ceiling (feePercentageCeiling). Raise the ceiling first if the co-op decided a higher fee."
        )
      })
    })

    describe('AC-5: check runs inside transaction after advisory lock against values in effect', () => {
      it('asserts order: lock $executeRaw -> read before -> refusal -> no saveByKey (AC-5)', async () => {
        const callLog: string[] = []

        configRepository.inTransaction = jest.fn().mockImplementation(async (cb) => {
          callLog.push('inTransaction_start')
          try {
            return await cb(mockTx)
          } finally {
            callLog.push('inTransaction_end')
          }
        })

        mockTx.$executeRaw = jest.fn().mockImplementation(async (...args: any[]) => {
          callLog.push('lock_acquired')
        })

        const origGetInstanceConfigSettings = service.getInstanceConfigSettings.bind(service)
        jest.spyOn(service, 'getInstanceConfigSettings').mockImplementation(async () => {
          callLog.push('getInstanceConfigSettings')
          return origGetInstanceConfigSettings()
        })

        const promise = service.setInstanceConfigSettings({ feePercentageAmount: 50 }, 'admin-user-1')

        await expect(promise).rejects.toBeInstanceOf(BadRequestException)

        expect(callLog[0]).toBe('inTransaction_start')
        expect(callLog[1]).toBe('lock_acquired')
        expect(callLog[2]).toBe('getInstanceConfigSettings')
        expect(callLog[3]).toBe('inTransaction_end')

        // Assert lock SQL
        const rawCall = mockTx.$executeRaw.mock.calls[0]
        expect(rawCall?.[0]?.[0]).toContain("SELECT pg_advisory_xact_lock(hashtext('instance-config-save'))")

        // Assert nothing written
        expect(configRepository.saveByKey).not.toHaveBeenCalled()
        expect(mockTx.settingChange.create).not.toHaveBeenCalled()
      })
    })

    describe('AC-1: NUMERIC_SETTING_RULES, getters, validation and DTO/input', () => {
      it('has feePercentageCeiling in NUMERIC_SETTING_RULES as whole number from 0 to 100 (AC-1)', () => {
        const rule = NUMERIC_SETTING_RULES.find((r) => r.key === 'feePercentageCeiling')
        expect(rule).toBeDefined()
        expect(rule?.whyZeroIsRefused).toBeNull()
        expect(rule?.mustBeInteger).toBe(true)
        expect(rule?.min).toBe(FEE_PERCENTAGE_CEILING_MIN)
        expect(rule?.min).toBe(0)
        expect(rule?.max).toBe(FEE_PERCENTAGE_CEILING_MAX)
        expect(rule?.max).toBe(100)
      })

      it('refuses 101 with "feePercentageCeiling must be 100 or less" and saves nothing (AC-1)', async () => {
        const promise = service.setInstanceConfigSettings({ feePercentageCeiling: 101 }, 'admin-user-1')
        await expect(promise).rejects.toBeInstanceOf(BadRequestException)
        await expect(promise).rejects.toThrow('feePercentageCeiling must be 100 or less')
        expect(configRepository.saveByKey).not.toHaveBeenCalled()
      })

      it('refuses -1 with "feePercentageCeiling cannot be negative" and saves nothing (AC-1)', async () => {
        const promise = service.setInstanceConfigSettings({ feePercentageCeiling: -1 }, 'admin-user-1')
        await expect(promise).rejects.toBeInstanceOf(BadRequestException)
        await expect(promise).rejects.toThrow('feePercentageCeiling cannot be negative')
        expect(configRepository.saveByKey).not.toHaveBeenCalled()
      })

      it('refuses 2.5 with "feePercentageCeiling must be a whole number" and saves nothing (AC-1)', async () => {
        const promise = service.setInstanceConfigSettings({ feePercentageCeiling: 2.5 }, 'admin-user-1')
        await expect(promise).rejects.toBeInstanceOf(BadRequestException)
        await expect(promise).rejects.toThrow('feePercentageCeiling must be a whole number')
        expect(configRepository.saveByKey).not.toHaveBeenCalled()
      })

      it('refuses null with "feePercentageCeiling must be a number" and saves nothing (AC-1)', async () => {
        const promise = service.setInstanceConfigSettings({ feePercentageCeiling: null as any }, 'admin-user-1')
        await expect(promise).rejects.toBeInstanceOf(BadRequestException)
        await expect(promise).rejects.toThrow('feePercentageCeiling must be a number')
        expect(configRepository.saveByKey).not.toHaveBeenCalled()
      })

      it('refuses string with "feePercentageCeiling must be a number" and saves nothing (AC-1)', async () => {
        const promise = service.setInstanceConfigSettings(
          { feePercentageCeiling: 'twenty-five' as any },
          'admin-user-1'
        )
        await expect(promise).rejects.toBeInstanceOf(BadRequestException)
        await expect(promise).rejects.toThrow('feePercentageCeiling must be a number')
        expect(configRepository.saveByKey).not.toHaveBeenCalled()
      })

      it('getFeePercentageCeiling returns default 25 with no row (AC-1)', async () => {
        const ceiling = await service.getFeePercentageCeiling()
        expect(ceiling).toBe(DEFAULT_FEE_PERCENTAGE_CEILING)
        expect(ceiling).toBe(25)
      })

      it('getFeePercentageCeiling returns stored value with one (AC-1)', async () => {
        configRepository.getByKey.mockResolvedValue(
          new ConfigEntity({
            key: ConfigKey.FEE_PERCENTAGE_CEILING,
            value: '45',
            type: 'number',
          })
        )
        const ceiling = await service.getFeePercentageCeiling()
        expect(ceiling).toBe(45)
      })

      it('getFeePercentageCeiling falls back to default 25 when stored value is out of range (>100 or <0)', async () => {
        configRepository.getByKey.mockResolvedValue(
          new ConfigEntity({
            key: ConfigKey.FEE_PERCENTAGE_CEILING,
            value: '150',
            type: 'number',
          })
        )
        const ceiling = await service.getFeePercentageCeiling()
        expect(ceiling).toBe(25)
      })

      it('InstanceConfigSettingsAdminInput carries feePercentageCeiling and @RefuseIfNotSentAsNumber refuses empty value', async () => {
        const pipe = new ValidationPipe({
          transform: true,
          transformOptions: { enableImplicitConversion: true },
        })

        // Refuses empty string
        await expect(
          pipe.transform({ feePercentageCeiling: '' }, { type: 'body', metatype: InstanceConfigSettingsAdminInput })
        ).rejects.toThrow('feePercentageCeiling cannot be empty')

        // Refuses whitespace
        await expect(
          pipe.transform(
            { feePercentageCeiling: '   ' },
            { type: 'body', metatype: InstanceConfigSettingsAdminInput }
          )
        ).rejects.toThrow('feePercentageCeiling cannot be empty')

        // Accepts valid number
        const transformed = (await pipe.transform(
          { feePercentageCeiling: 25 },
          { type: 'body', metatype: InstanceConfigSettingsAdminInput }
        )) as InstanceConfigSettingsAdminInput
        expect(transformed.feePercentageCeiling).toBe(25)
      })
    })

    describe('AC-6: reading never refuses stored fee above ceiling', () => {
      it('getInstanceConfigSettings returns stored fee above ceiling without throwing (AC-6)', async () => {
        configRepository.getByKey.mockImplementation(async (key: string) => {
          if (key === ConfigKey.FEE_PERCENTAGE_AMOUNT) {
            return new ConfigEntity({
              key: ConfigKey.FEE_PERCENTAGE_AMOUNT,
              value: '40',
              type: 'number',
            })
          }
          if (key === ConfigKey.FEE_PERCENTAGE_CEILING) {
            return new ConfigEntity({
              key: ConfigKey.FEE_PERCENTAGE_CEILING,
              value: '25',
              type: 'number',
            })
          }
          throw notFoundError
        })

        const settings = await service.getInstanceConfigSettings()
        expect(settings.feePercentageAmount).toBe(40)
        expect(settings.feePercentageCeiling).toBe(25)
      })

      it('getFeePercentageAmount returns stored fee above ceiling without throwing (AC-6)', async () => {
        configRepository.getByKey.mockImplementation(async (key: string) => {
          if (key === ConfigKey.FEE_PERCENTAGE_AMOUNT) {
            return new ConfigEntity({
              key: ConfigKey.FEE_PERCENTAGE_AMOUNT,
              value: '50',
              type: 'number',
            })
          }
          throw notFoundError
        })

        const fee = await service.getFeePercentageAmount()
        expect(fee).toBe(50)
      })

      it('with stored fee 40 and stored ceiling 25, a save of { quoteBaseFee: 250 } succeeds (decision 53.3 / AC-6)', async () => {
        configRepository.getByKey.mockImplementation(async (key: string) => {
          if (key === ConfigKey.FEE_PERCENTAGE_AMOUNT) {
            return new ConfigEntity({
              key: ConfigKey.FEE_PERCENTAGE_AMOUNT,
              value: '40',
              type: 'number',
            })
          }
          if (key === ConfigKey.FEE_PERCENTAGE_CEILING) {
            return new ConfigEntity({
              key: ConfigKey.FEE_PERCENTAGE_CEILING,
              value: '25',
              type: 'number',
            })
          }
          throw notFoundError
        })

        await service.setInstanceConfigSettings({ quoteBaseFee: 250 }, 'admin-user-1')

        expect(configRepository.saveByKey).toHaveBeenCalledWith(
          ConfigKey.QUOTE_BASE_FEE,
          250,
          mockTx
        )
      })
    })

    describe('AC-7: SettingChange audit trail for feePercentageCeiling', () => {
      it('a save of { feePercentageCeiling: 30 } with ceiling in effect 25 writes exactly one SettingChange with oldValue 25 and newValue 30 (AC-7)', async () => {
        mockTx.settingChange.create.mockClear()

        await service.setInstanceConfigSettings({ feePercentageCeiling: 30 }, 'admin-user-1')

        expect(mockTx.settingChange.create).toHaveBeenCalledTimes(1)
        expect(mockTx.settingChange.create).toHaveBeenCalledWith({
          data: expect.objectContaining({
            key: 'feePercentageCeiling',
            oldValue: 25,
            newValue: 30,
            changedByUserId: 'admin-user-1',
          }),
        })
      })
    })

    describe("representative's flow (spec user story 2)", () => {
      it('on one mocked store, saves { feePercentageCeiling: 40 }, then { feePercentageAmount: 35 } and both succeed (spec user story 2)', async () => {
        const store = new Map<string, string>()

        configRepository.getByKey.mockImplementation(async (key: string) => {
          const val = store.get(key)
          if (val !== undefined) {
            return new ConfigEntity({
              key,
              value: val,
              type: 'number',
            })
          }
          throw notFoundError
        })

        configRepository.saveByKey.mockImplementation(async (key: ConfigKey, value: any) => {
          store.set(key, String(value))
          return new ConfigEntity({
            key,
            value: String(value),
            type: typeof value === 'number' ? 'number' : 'string',
          })
        })

        // Step 1: Save feePercentageCeiling: 40
        await service.setInstanceConfigSettings({ feePercentageCeiling: 40 }, 'admin-user-1')
        expect(await service.getFeePercentageCeiling()).toBe(40)

        // Step 2: With the store now holding 40, save feePercentageAmount: 35
        await service.setInstanceConfigSettings({ feePercentageAmount: 35 }, 'admin-user-1')
        expect(await service.getFeePercentageAmount()).toBe(35)
      })
    })
  })
})

describe('assertFeeWithinCeiling unit cases (spec 0041, AC-2 to AC-4)', () => {
  it('does not throw when fee is NaN (not a finite number)', () => {
    expect(() => assertFeeWithinCeiling(NaN, 25, true)).not.toThrow()
    expect(() => assertFeeWithinCeiling(NaN, 25, false)).not.toThrow()
  })
  it('never refuses when fee is null (AC-2)', () => {
    expect(() => assertFeeWithinCeiling(null, 25, false)).not.toThrow()
    expect(() => assertFeeWithinCeiling(null, 25, true)).not.toThrow()
    expect(() => assertFeeWithinCeiling(null, 0, false)).not.toThrow()
  })

  it('does not refuse when fee is below ceiling (AC-2)', () => {
    expect(() => assertFeeWithinCeiling(10, 25, false)).not.toThrow()
    expect(() => assertFeeWithinCeiling(10, 25, true)).not.toThrow()
    expect(() => assertFeeWithinCeiling(0, 25, false)).not.toThrow()
  })

  it('does not refuse when fee is equal to ceiling (AC-3)', () => {
    expect(() => assertFeeWithinCeiling(25, 25, false)).not.toThrow()
    expect(() => assertFeeWithinCeiling(25, 25, true)).not.toThrow()
    expect(() => assertFeeWithinCeiling(0, 0, false)).not.toThrow()
    expect(() => assertFeeWithinCeiling(0, 0, true)).not.toThrow()
    expect(() => assertFeeWithinCeiling(100, 100, false)).not.toThrow()
  })

  it('refuses fee above ceiling when ceilingOnly is false, naming the ceiling (AC-2)', () => {
    expect(() => assertFeeWithinCeiling(30, 25, false)).toThrow(BadRequestException)
    expect(() => assertFeeWithinCeiling(30, 25, false)).toThrow(
      "feePercentageAmount can be at most 25, the co-op's fee ceiling (feePercentageCeiling). Raise the ceiling first if the co-op decided a higher fee."
    )
  })

  it('refuses fee above ceiling when ceilingOnly is true, naming the fee (AC-4)', () => {
    expect(() => assertFeeWithinCeiling(30, 25, true)).toThrow(BadRequestException)
    expect(() => assertFeeWithinCeiling(30, 25, true)).toThrow(
      'feePercentageCeiling cannot be below the fee % in effect (30). Lower feePercentageAmount first, or in the same save.'
    )
  })
})

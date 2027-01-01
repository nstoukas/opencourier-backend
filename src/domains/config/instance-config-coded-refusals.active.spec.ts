import { ArgumentsHost, BadRequestException } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { BoxSize } from '@prisma/types'
import { Response } from 'express'
import { DEFAULT_FEE_PERCENTAGE_AMOUNT } from 'src/constants'
import { boxUnitsOrderRefusal } from 'src/domains/delivery/box'
import { HttpExceptionFilter } from 'src/filters/HttpExceptions.filter'
import { el } from 'src/localization/el'
import { en } from 'src/localization/en'
import { codeForSentence, ERROR_SENTENCE_CODES } from 'src/localization/error-sentences'
import { translate } from 'src/localization/translate'
import {
  ConfigKey,
  EnumAddOnMoment,
  EnumTwoOrderPolicy,
  FALLBACK_CANCELLATION_PAYOUT_POLICY,
  FALLBACK_REASSIGNMENT_PAYOUT_DEFAULT_POLICY,
  FALLBACK_REASSIGNMENT_PAYOUT_POLICIES,
} from 'src/shared-types'
import { ConfigRepository } from '../../persistence/repositories/config.repository'
import { DISPATCH_PHONE_NUMBER_REFUSAL } from './dispatch-phone-number'
import { ConfigEntity } from './entities/config.entity'
import {
  assertFeeWithinCeiling,
  InstanceConfigDomainService,
  NUMERIC_SETTING_RULES,
} from './instance-config.domain.service'

// Row 251: every numeric setting check in NUMERIC_SETTING_RULES throws a coded BadRequestException
// whose body carries `code`, `params` and the unchanged English `message`, so admin screens can
// show it in Greek or English without breaking callers that read `message`.
describe('InstanceConfigDomainService coded refusals (Row 251)', () => {
  let service: InstanceConfigDomainService
  let configRepository: jest.Mocked<ConfigRepository>
  let fileConfigService: jest.Mocked<ConfigService>
  let mockTx: { $executeRaw: jest.Mock; settingChange: { create: jest.Mock } }

  // Helper to simulate Prisma's missing-row error when getInstanceConfigSettings reads defaults.
  const notFoundError = Object.assign(new Error('Record not found in config table'), { name: 'NotFoundError' })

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

  // Helper that runs setInstanceConfigSettings and asserts it threw a coded BadRequestException
  // without writing anything to the Config table.
  async function expectCodedBadRequest(
    payload: Record<string, unknown>,
    expectedBody: {
      code: string
      params: Record<string, string | number | null>
      message: string
    }
  ): Promise<BadRequestException> {
    let caught: unknown
    try {
      await service.setInstanceConfigSettings(payload as any)
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(BadRequestException)
    const badRequest = caught as BadRequestException
    expect(badRequest.getResponse()).toEqual({
      statusCode: 400,
      ...expectedBody,
    })
    expect(configRepository.saveByKey).not.toHaveBeenCalled()
    return badRequest
  }

  describe('walks NUMERIC_SETTING_RULES for every refusal code', () => {
    test('SETTING_NOT_NUMBER: refuses non-number, null, NaN and Infinity for every rule', async () => {
      expect(NUMERIC_SETTING_RULES.length).toBeGreaterThan(0)
      const invalidValues: unknown[] = ['10', null, Number.NaN, Number.POSITIVE_INFINITY]

      for (const rule of NUMERIC_SETTING_RULES) {
        for (const badValue of invalidValues) {
          await expectCodedBadRequest(
            { [rule.key]: badValue },
            {
              code: 'SETTING_NOT_NUMBER',
              params: { setting: rule.key },
              message: `${rule.key} must be a number`,
            }
          )
        }
      }
    })

    test('SETTING_NEGATIVE: refuses negative values for every rule', async () => {
      for (const rule of NUMERIC_SETTING_RULES) {
        await expectCodedBadRequest(
          { [rule.key]: -1 },
          {
            code: 'SETTING_NEGATIVE',
            params: { setting: rule.key },
            message: `${rule.key} cannot be negative`,
          }
        )
      }
    })

    test('SETTING_WHOLE_CENTS: refuses fractional values for every mustBeWholeCents rule', async () => {
      const wholeCentRules = NUMERIC_SETTING_RULES.filter((rule) => rule.mustBeWholeCents)
      expect(wholeCentRules.length).toBeGreaterThan(0)

      for (const rule of wholeCentRules) {
        await expectCodedBadRequest(
          { [rule.key]: 1.5 },
          {
            code: 'SETTING_WHOLE_CENTS',
            params: { setting: rule.key },
            message: `${rule.key} must be a whole number of cents`,
          }
        )
      }
    })

    test('SETTING_WHOLE_NUMBER: refuses fractional values for every mustBeInteger rule', async () => {
      const integerRules = NUMERIC_SETTING_RULES.filter((rule) => rule.mustBeInteger && !rule.mustBeWholeCents)
      expect(integerRules.length).toBeGreaterThan(0)

      for (const rule of integerRules) {
        await expectCodedBadRequest(
          { [rule.key]: 1.5 },
          {
            code: 'SETTING_WHOLE_NUMBER',
            params: { setting: rule.key },
            message: `${rule.key} must be a whole number`,
          }
        )
      }
    })

    test('SETTING_ZERO_REFUSED: refuses 0 with setting and why params for every rule that forbids 0', async () => {
      const noZeroRules = NUMERIC_SETTING_RULES.filter((rule) => rule.whyZeroIsRefused !== null)
      expect(noZeroRules.length).toBeGreaterThan(0)

      for (const rule of noZeroRules) {
        await expectCodedBadRequest(
          { [rule.key]: 0 },
          {
            code: 'SETTING_ZERO_REFUSED',
            params: { setting: rule.key, why: rule.whyZeroIsRefused },
            message: `${rule.key} cannot be 0: ${rule.whyZeroIsRefused}`,
          }
        )
      }
    })

    test('SETTING_MIN: refuses values below min for every rule with a reachable min and no zeroSwitchesOff', async () => {
      // A rule with min === 1 and whyZeroIsRefused !== null hits SETTING_ZERO_REFUSED on 0,
      // so SETTING_MIN is reached whenever min > 1 or (min === 1 && 0 is allowed).
      const minRules = NUMERIC_SETTING_RULES.filter(
        (rule) =>
          rule.min !== undefined &&
          rule.zeroSwitchesOff === undefined &&
          (rule.min > 1 || (rule.min === 1 && rule.whyZeroIsRefused === null))
      )
      expect(minRules.length).toBeGreaterThan(0)

      for (const rule of minRules) {
        const min = rule.min!
        await expectCodedBadRequest(
          { [rule.key]: min - 1 },
          {
            code: 'SETTING_MIN',
            params: { setting: rule.key, min },
            message: `${rule.key} must be ${min} or more`,
          }
        )
      }
    })

    test('SETTING_MIN_OR_OFF: refuses values between 0 and min for every zeroSwitchesOff rule', async () => {
      const minOrOffRules = NUMERIC_SETTING_RULES.filter(
        (rule) => rule.min !== undefined && rule.zeroSwitchesOff !== undefined && rule.min > 1
      )
      expect(minOrOffRules.length).toBeGreaterThan(0)

      for (const rule of minOrOffRules) {
        const min = rule.min!
        const off = rule.zeroSwitchesOff!
        await expectCodedBadRequest(
          { [rule.key]: min - 1 },
          {
            code: 'SETTING_MIN_OR_OFF',
            params: { setting: rule.key, min, off },
            message: `${rule.key} must be ${min} or more, or 0 to switch ${off} off`,
          }
        )
      }
    })

    test('SETTING_MAX: refuses values above max for every rule with a max', async () => {
      const maxRules = NUMERIC_SETTING_RULES.filter((rule) => rule.max !== undefined)
      expect(maxRules.length).toBeGreaterThan(0)

      for (const rule of maxRules) {
        const max = rule.max!
        await expectCodedBadRequest(
          { [rule.key]: max + 1 },
          {
            code: 'SETTING_MAX',
            params: { setting: rule.key, max },
            message: `${rule.key} must be ${max} or less`,
          }
        )
      }
    })
  })

  describe('happy paths and boundaries', () => {
    test('accepts 0 for every zeroSwitchesOff rule without throwing SETTING_MIN_OR_OFF', async () => {
      const offRules = NUMERIC_SETTING_RULES.filter((rule) => rule.zeroSwitchesOff !== undefined)
      expect(offRules.length).toBeGreaterThan(0)

      for (const rule of offRules) {
        configRepository.saveByKey.mockClear()
        await expect(service.setInstanceConfigSettings({ [rule.key]: 0 } as any)).resolves.toBeDefined()
        expect(configRepository.saveByKey).toHaveBeenCalled()
      }
    })

    test('accepts inclusive min and max boundary values (e.g. reviewAnswerDays 1 and 14)', async () => {
      const rule = NUMERIC_SETTING_RULES.find((r) => r.key === 'reviewAnswerDays')
      expect(rule?.min).toBe(1)
      expect(rule?.max).toBe(14)

      await expect(service.setInstanceConfigSettings({ reviewAnswerDays: 1 })).resolves.toBeDefined()
      await expect(service.setInstanceConfigSettings({ reviewAnswerDays: 14 })).resolves.toBeDefined()
    })
  })

  describe('HttpExceptionFilter and translations', () => {
    test('HttpExceptionFilter preserves code, params and English message for a settings refusal', async () => {
      const error = await expectCodedBadRequest(
        { reviewAnswerDays: 15 },
        {
          code: 'SETTING_MAX',
          params: { setting: 'reviewAnswerDays', max: 14 },
          message: 'reviewAnswerDays must be 14 or less',
        }
      )

      const mockResponse = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() }
      const mockHost = {
        getType: () => 'http',
        switchToHttp: () => ({
          getResponse: () => mockResponse as unknown as Response,
          getRequest: () => ({}),
          getNext: () => ({}),
        }),
      } as unknown as ArgumentsHost

      new HttpExceptionFilter().catch(error, mockHost)

      expect(mockResponse.status).toHaveBeenCalledWith(400)
      expect(mockResponse.json).toHaveBeenCalledWith({
        statusCode: 400,
        code: 'SETTING_MAX',
        params: { setting: 'reviewAnswerDays', max: 14 },
        message: 'reviewAnswerDays must be 14 or less',
      })
    })

    test('all eight SETTING_* codes render cleanly in Greek and English', () => {
      const cases = [
        ['SETTING_NOT_NUMBER', { setting: 'quoteBaseFee' }],
        ['SETTING_NEGATIVE', { setting: 'quoteBaseFee' }],
        ['SETTING_WHOLE_CENTS', { setting: 'quoteBaseFee' }],
        ['SETTING_WHOLE_NUMBER', { setting: 'reviewAnswerDays' }],
        ['SETTING_ZERO_REFUSED', { setting: 'reviewAnswerDays', why: 'reason' }],
        ['SETTING_MIN', { setting: 'offerExpirySeconds', min: 20 }],
        ['SETTING_MIN_OR_OFF', { setting: 'arrivalRadiusMetres', min: 20, off: 'detection' }],
        ['SETTING_MAX', { setting: 'reviewAnswerDays', max: 14 }],
      ] as const

      for (const [code, params] of cases) {
        expect(en.server.error[code]).toBeTruthy()
        expect(el.server.error[code]).toBeTruthy()

        const enText = translate('en', `server.error.${code}`, params)
        const elText = translate('el', `server.error.${code}`, params)

        // Neither language should leave unfilled placeholders or show the raw key.
        expect(enText).not.toContain('{{')
        expect(elText).not.toContain('{{')
        expect(enText).not.toBe(`server.error.${code}`)
        expect(elText).not.toBe(`server.error.${code}`)
        expect(elText).not.toBe(enText)
        expect(elText).toMatch(/[Α-Ωα-ωΆ-Ώά-ώ]/)
        expect(elText).toContain(params.setting)
      }
    })
  })
})

// Row 252: every remaining refusal of the Instance configuration save carries a specific code,
// its params, and the unchanged English message, with Greek words matching the settings page labels.
describe('InstanceConfigDomainService remaining coded refusals (Row 252)', () => {
  let service: InstanceConfigDomainService
  let configRepository: jest.Mocked<ConfigRepository>
  let fileConfigService: jest.Mocked<ConfigService>
  let mockTx: { $executeRaw: jest.Mock; settingChange: { create: jest.Mock } }

  // Simulates Prisma's missing-row error so unread keys fall back to their defaults.
  const notFoundError = Object.assign(new Error('Record not found in config table'), { name: 'NotFoundError' })

  // Stub specific Config rows while letting every other key fall back to its default.
  function mockStoredConfig(entries: Partial<Record<ConfigKey, { value: string; type: string }>>) {
    configRepository.getByKey.mockImplementation(async (key: ConfigKey) => {
      const entry = entries[key]
      if (!entry) throw notFoundError
      return new ConfigEntity({ key, value: entry.value, type: entry.type })
    })
  }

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

  // Runs setInstanceConfigSettings and asserts the exact coded 400 body with zero DB writes.
  async function expectCodedBadRequest(
    payload: Record<string, unknown>,
    expectedBody: {
      code: string
      params: Record<string, string | number | null>
      message: string
    }
  ): Promise<BadRequestException> {
    let caught: unknown
    try {
      await service.setInstanceConfigSettings(payload as any)
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(BadRequestException)
    const badRequest = caught as BadRequestException
    expect(badRequest.getResponse()).toEqual({
      statusCode: 400,
      ...expectedBody,
    })
    expect(configRepository.saveByKey).not.toHaveBeenCalled()
    return badRequest
  }

  // Runs an exception through the real HttpExceptionFilter to inspect what clients receive.
  function filterResponseFor(exception: BadRequestException): { status: number; body: unknown } {
    const mockResponse = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() }
    const mockHost = {
      getType: () => 'http',
      switchToHttp: () => ({
        getResponse: () => mockResponse as unknown as Response,
        getRequest: () => ({}),
        getNext: () => ({}),
      }),
    } as unknown as ArgumentsHost

    new HttpExceptionFilter().catch(exception, mockHost)
    return {
      status: mockResponse.status.mock.calls[0]?.[0],
      body: mockResponse.json.mock.calls[0]?.[0],
    }
  }

  describe('SETTING_NOT_BOOLEAN', () => {
    test.each([
      ['shiftsEnabled', 'shiftsEnabled must be true or false'],
      ['waitPayEnabled', 'waitPayEnabled must be a boolean'],
      ['offerTimingEnabled', 'offerTimingEnabled must be a boolean'],
      ['offerExpiryEnabled', 'offerExpiryEnabled must be true or false'],
      ['stackingEnabled', 'stackingEnabled must be true or false'],
      ['addOnOffersEnabled', 'addOnOffersEnabled must be true or false'],
    ] as const)('refuses non-boolean %s with SETTING_NOT_BOOLEAN and unchanged English message', async (setting, message) => {
      for (const badValue of ['true', 'false', 1, null]) {
        await expectCodedBadRequest(
          { [setting]: badValue },
          {
            code: 'SETTING_NOT_BOOLEAN',
            params: { setting },
            message,
          }
        )
      }
    })

    test('accepts real booleans for every on/off setting', async () => {
      await expect(
        service.setInstanceConfigSettings({
          shiftsEnabled: true,
          waitPayEnabled: false,
          offerTimingEnabled: true,
          offerExpiryEnabled: false,
          stackingEnabled: true,
          addOnOffersEnabled: false,
        })
      ).resolves.toBeDefined()
      expect(configRepository.saveByKey).toHaveBeenCalled()
    })
  })

  describe('SETTING_NOT_A_CHOICE', () => {
    test.each([
      ['boxDefaultSize', 'SMALL, MEDIUM, LARGE', 'boxDefaultSize must be SMALL, MEDIUM or LARGE'],
      ['twoOrderPolicy', 'SHORTAGE_ONLY, WHENEVER_FITS', 'twoOrderPolicy must be SHORTAGE_ONLY or WHENEVER_FITS'],
      [
        'addOnMoment',
        'BEFORE_PICKUP, BEFORE_DROPOFF, SAME_RESTAURANT',
        'addOnMoment must be BEFORE_PICKUP, BEFORE_DROPOFF or SAME_RESTAURANT',
      ],
    ] as const)(
      'refuses invalid choice for %s with SETTING_NOT_A_CHOICE, choices param and unchanged English message',
      async (setting, choices, message) => {
        await expectCodedBadRequest(
          { [setting]: 'NOT_A_VALID_CHOICE' },
          {
            code: 'SETTING_NOT_A_CHOICE',
            params: { setting, choices },
            message,
          }
        )
      }
    )

    test('accepts valid enum choices for boxDefaultSize, twoOrderPolicy and addOnMoment', async () => {
      await expect(
        service.setInstanceConfigSettings({
          boxDefaultSize: BoxSize.MEDIUM,
          twoOrderPolicy: EnumTwoOrderPolicy.SHORTAGE_ONLY,
          addOnMoment: EnumAddOnMoment.BEFORE_PICKUP,
        })
      ).resolves.toBeDefined()
      expect(configRepository.saveByKey).toHaveBeenCalled()
    })
  })

  describe('SETTING_FEE_ABOVE_CEILING and SETTING_CEILING_BELOW_FEE', () => {
    test('SETTING_FEE_ABOVE_CEILING: refuses fee above the co-op ceiling', async () => {
      // Default feePercentageCeiling is 25 when the row is absent.
      await expectCodedBadRequest(
        { feePercentageAmount: 30 },
        {
          code: 'SETTING_FEE_ABOVE_CEILING',
          params: { setting: 'feePercentageAmount', ceiling: 25 },
          message:
            "feePercentageAmount can be at most 25, the co-op's fee ceiling (feePercentageCeiling). Raise the ceiling first if the co-op decided a higher fee.",
        }
      )
    })

    test('SETTING_CEILING_BELOW_FEE: refuses lowering ceiling below the fee in effect', async () => {
      // Default feePercentageAmount from fileConfigService is 10.
      await expectCodedBadRequest(
        { feePercentageCeiling: 8 },
        {
          code: 'SETTING_CEILING_BELOW_FEE',
          params: { setting: 'feePercentageCeiling', fee: 10 },
          message:
            'feePercentageCeiling cannot be below the fee % in effect (10). Lower feePercentageAmount first, or in the same save.',
        }
      )
    })

    test('SETTING_CEILING_BELOW_FEE: also fires when full form resends unchanged fee with a lower ceiling', async () => {
      mockStoredConfig({
        [ConfigKey.FEE_PERCENTAGE_AMOUNT]: { value: '15', type: 'number' },
        [ConfigKey.FEE_PERCENTAGE_CEILING]: { value: '25', type: 'number' },
      })

      await expectCodedBadRequest(
        { feePercentageAmount: 15, feePercentageCeiling: 12 },
        {
          code: 'SETTING_CEILING_BELOW_FEE',
          params: { setting: 'feePercentageCeiling', fee: 15 },
          message:
            'feePercentageCeiling cannot be below the fee % in effect (15). Lower feePercentageAmount first, or in the same save.',
        }
      )
    })

    test('assertFeeWithinCeiling helper throws both coded refusals and allows fee <= ceiling', () => {
      expect(() => assertFeeWithinCeiling(20, 20, false)).not.toThrow()
      expect(() => assertFeeWithinCeiling(null, 0, true)).not.toThrow()

      let aboveError: unknown
      try {
        assertFeeWithinCeiling(26, 25, false)
      } catch (error) {
        aboveError = error
      }
      expect(aboveError).toBeInstanceOf(BadRequestException)
      expect((aboveError as BadRequestException).getResponse()).toEqual({
        statusCode: 400,
        code: 'SETTING_FEE_ABOVE_CEILING',
        params: { setting: 'feePercentageAmount', ceiling: 25 },
        message:
          "feePercentageAmount can be at most 25, the co-op's fee ceiling (feePercentageCeiling). Raise the ceiling first if the co-op decided a higher fee.",
      })

      let belowError: unknown
      try {
        assertFeeWithinCeiling(18, 12, true)
      } catch (error) {
        belowError = error
      }
      expect(belowError).toBeInstanceOf(BadRequestException)
      expect((belowError as BadRequestException).getResponse()).toEqual({
        statusCode: 400,
        code: 'SETTING_CEILING_BELOW_FEE',
        params: { setting: 'feePercentageCeiling', fee: 18 },
        message:
          'feePercentageCeiling cannot be below the fee % in effect (18). Lower feePercentageAmount first, or in the same save.',
      })
    })

    test('accepts lowering fee and ceiling together so fee <= ceiling', async () => {
      await expect(
        service.setInstanceConfigSettings({ feePercentageAmount: 8, feePercentageCeiling: 8 })
      ).resolves.toBeDefined()
      expect(configRepository.saveByKey).toHaveBeenCalled()
    })
  })

  describe('SETTING_BOX_ORDER', () => {
    test('refuses Small units above Medium with SMALL/MEDIUM codes and unchanged English message', async () => {
      // Default box units are Small=30, Medium=50, Large=100.
      await expectCodedBadRequest(
        { boxUnitsSmall: 55 },
        {
          code: 'SETTING_BOX_ORDER',
          params: {
            smaller: BoxSize.SMALL,
            smallerUnits: 55,
            larger: BoxSize.MEDIUM,
            largerUnits: 50,
          },
          message: 'Small (55 units) cannot take more room than Medium (50 units).',
        }
      )
    })

    test('refuses Medium units above Large with MEDIUM/LARGE codes and unchanged English message', async () => {
      await expectCodedBadRequest(
        { boxUnitsMedium: 85, boxUnitsLarge: 70 },
        {
          code: 'SETTING_BOX_ORDER',
          params: {
            smaller: BoxSize.MEDIUM,
            smallerUnits: 85,
            larger: BoxSize.LARGE,
            largerUnits: 70,
          },
          message: 'Medium (85 units) cannot take more room than Large (70 units).',
        }
      )
    })

    test('boxUnitsOrderRefusal helper returns coded sentence or null on valid order (including equal sizes)', () => {
      expect(boxUnitsOrderRefusal({ boxUnitsSmall: 30, boxUnitsMedium: 50, boxUnitsLarge: 100 })).toBeNull()
      expect(boxUnitsOrderRefusal({ boxUnitsSmall: 40, boxUnitsMedium: 40, boxUnitsLarge: 40 })).toBeNull()

      expect(boxUnitsOrderRefusal({ boxUnitsSmall: 60, boxUnitsMedium: 50, boxUnitsLarge: 100 })).toEqual({
        code: 'SETTING_BOX_ORDER',
        params: {
          smaller: 'SMALL',
          smallerUnits: 60,
          larger: 'MEDIUM',
          largerUnits: 50,
        },
        message: 'Small (60 units) cannot take more room than Medium (50 units).',
      })

      expect(boxUnitsOrderRefusal({ boxUnitsSmall: 30, boxUnitsMedium: 90, boxUnitsLarge: 80 })).toEqual({
        code: 'SETTING_BOX_ORDER',
        params: {
          smaller: 'MEDIUM',
          smallerUnits: 90,
          larger: 'LARGE',
          largerUnits: 80,
        },
        message: 'Medium (90 units) cannot take more room than Large (80 units).',
      })
    })

    test('accepts saving box units when Small <= Medium <= Large', async () => {
      await expect(
        service.setInstanceConfigSettings({ boxUnitsSmall: 25, boxUnitsMedium: 50, boxUnitsLarge: 90 })
      ).resolves.toBeDefined()
      expect(configRepository.saveByKey).toHaveBeenCalled()
    })
  })

  describe('SETTING_FAIRNESS_ALL_ZERO', () => {
    test('refuses when all three core fairness weights are saved as 0', async () => {
      await expectCodedBadRequest(
        {
          fairnessWeightRoadTime: 0,
          fairnessWeightEarnings: 0,
          fairnessWeightWaiting: 0,
        },
        {
          code: 'SETTING_FAIRNESS_ALL_ZERO',
          params: {},
          message:
            'fairnessWeightRoadTime, fairnessWeightEarnings and fairnessWeightWaiting cannot all be 0: the fairness matcher would have nothing to weigh',
        }
      )
    })

    test('refuses zeroing the last non-zero core weight against stored zeros', async () => {
      mockStoredConfig({
        [ConfigKey.FAIRNESS_WEIGHT_ROAD_TIME]: { value: '0', type: 'number' },
        [ConfigKey.FAIRNESS_WEIGHT_EARNINGS]: { value: '0', type: 'number' },
        [ConfigKey.FAIRNESS_WEIGHT_WAITING]: { value: '50', type: 'number' },
      })

      await expectCodedBadRequest(
        { fairnessWeightWaiting: 0 },
        {
          code: 'SETTING_FAIRNESS_ALL_ZERO',
          params: {},
          message:
            'fairnessWeightRoadTime, fairnessWeightEarnings and fairnessWeightWaiting cannot all be 0: the fairness matcher would have nothing to weigh',
        }
      )
    })

    test('accepts two core weights at 0 when the third stays positive', async () => {
      await expect(
        service.setInstanceConfigSettings({
          fairnessWeightRoadTime: 0,
          fairnessWeightEarnings: 0,
          fairnessWeightWaiting: 10,
        })
      ).resolves.toBeDefined()
      expect(configRepository.saveByKey).toHaveBeenCalled()
    })
  })

  describe('SETTING_POLICY_VALUES, SETTING_POLICY_NOT_IN_MENU and SETTING_MENU_DROPS_POLICY', () => {
    const defaultAllowed = Object.keys(FALLBACK_REASSIGNMENT_PAYOUT_POLICIES).join(', ')

    test('SETTING_POLICY_VALUES: refuses payout policy outside 0..100 or non-object menu', async () => {
      const invalidMenus: unknown[] = [
        null,
        [],
        'not-an-object',
        { FULL_COMPENSATION: 101 },
        { FULL_COMPENSATION: -1 },
        { FULL_COMPENSATION: Number.NaN },
        { FULL_COMPENSATION: '100' },
      ]

      for (const badMenu of invalidMenus) {
        await expectCodedBadRequest(
          { reassignmentPayoutPolicies: badMenu },
          {
            code: 'SETTING_POLICY_VALUES',
            params: { setting: 'reassignmentPayoutPolicies' },
            message: 'Invalid reassignmentPayoutPolicies: each policy value must be a finite number between 0 and 100',
          }
        )
      }
    })

    test('SETTING_POLICY_NOT_IN_MENU: refuses default policy not in the active menu (including prototype key)', async () => {
      await expectCodedBadRequest(
        { reassignmentPayoutDefaultPolicy: 'UNKNOWN_POLICY' },
        {
          code: 'SETTING_POLICY_NOT_IN_MENU',
          params: {
            setting: 'reassignmentPayoutDefaultPolicy',
            policy: 'UNKNOWN_POLICY',
            allowed: defaultAllowed,
          },
          message: "Invalid default policy 'UNKNOWN_POLICY': must be a key in reassignmentPayoutPolicies",
        }
      )

      await expectCodedBadRequest(
        { reassignmentPayoutDefaultPolicy: 'constructor' },
        {
          code: 'SETTING_POLICY_NOT_IN_MENU',
          params: {
            setting: 'reassignmentPayoutDefaultPolicy',
            policy: 'constructor',
            allowed: defaultAllowed,
          },
          message: "Invalid default policy 'constructor': must be a key in reassignmentPayoutPolicies",
        }
      )
    })

    test('SETTING_POLICY_NOT_IN_MENU: refuses cancellation policy not in menu (and null)', async () => {
      await expectCodedBadRequest(
        { cancellationPayoutPolicy: 'MISSING_RULE' },
        {
          code: 'SETTING_POLICY_NOT_IN_MENU',
          params: {
            setting: 'cancellationPayoutPolicy',
            policy: 'MISSING_RULE',
            allowed: defaultAllowed,
          },
          message:
            `Invalid cancellationPayoutPolicy 'MISSING_RULE': must be a key in reassignmentPayoutPolicies. ` +
            `Allowed policies: ${defaultAllowed}`,
        }
      )

      await expectCodedBadRequest(
        { cancellationPayoutPolicy: null },
        {
          code: 'SETTING_POLICY_NOT_IN_MENU',
          params: {
            setting: 'cancellationPayoutPolicy',
            policy: 'null',
            allowed: defaultAllowed,
          },
          message:
            `Invalid cancellationPayoutPolicy 'null': must be a key in reassignmentPayoutPolicies. ` +
            `Allowed policies: ${defaultAllowed}`,
        }
      )
    })

    test('SETTING_MENU_DROPS_POLICY: refuses new menu leaving out the default policy in force (fallback and stored)', async () => {
      // Fallback case: no stored default policy, so FALLBACK_REASSIGNMENT_PAYOUT_DEFAULT_POLICY applies.
      await expectCodedBadRequest(
        { reassignmentPayoutPolicies: { CUSTOM_HALF: 50 } },
        {
          code: 'SETTING_MENU_DROPS_POLICY',
          params: {
            setting: 'reassignmentPayoutDefaultPolicy',
            policy: FALLBACK_REASSIGNMENT_PAYOUT_DEFAULT_POLICY,
            allowed: 'CUSTOM_HALF',
          },
          message:
            `Cannot save reassignmentPayoutPolicies: this instance has no stored default policy, so the built-in fallback '${FALLBACK_REASSIGNMENT_PAYOUT_DEFAULT_POLICY}' applies, and it is not a key in the new menu. ` +
            `Allowed policies: CUSTOM_HALF. ` +
            `Send reassignmentPayoutDefaultPolicy together with reassignmentPayoutPolicies to set both in one request.`,
        }
      )

      // Stored case: stored default policy is dropped by the new menu.
      mockStoredConfig({
        [ConfigKey.REASSIGNMENT_PAYOUT_DEFAULT_POLICY]: { value: 'COOP_RULE', type: 'string' },
      })
      await expectCodedBadRequest(
        { reassignmentPayoutPolicies: { OTHER_RULE: 75 } },
        {
          code: 'SETTING_MENU_DROPS_POLICY',
          params: {
            setting: 'reassignmentPayoutDefaultPolicy',
            policy: 'COOP_RULE',
            allowed: 'OTHER_RULE',
          },
          message:
            "Cannot save reassignmentPayoutPolicies: the stored default policy 'COOP_RULE' is not a key in the new menu. " +
            'Allowed policies: OTHER_RULE. ' +
            'Send reassignmentPayoutDefaultPolicy together with reassignmentPayoutPolicies to set both in one request.',
        }
      )
    })

    test('SETTING_MENU_DROPS_POLICY: refuses new menu leaving out the cancellation policy in force (fallback and stored)', async () => {
      // Sending a new default policy together lets us reach the cancellation policy check.
      await expectCodedBadRequest(
        {
          reassignmentPayoutPolicies: { CUSTOM_HALF: 50 },
          reassignmentPayoutDefaultPolicy: 'CUSTOM_HALF',
        },
        {
          code: 'SETTING_MENU_DROPS_POLICY',
          params: {
            setting: 'cancellationPayoutPolicy',
            policy: FALLBACK_CANCELLATION_PAYOUT_POLICY,
            allowed: 'CUSTOM_HALF',
          },
          message:
            `Cannot save reassignmentPayoutPolicies: this instance has no stored cancellationPayoutPolicy, so the built-in fallback '${FALLBACK_CANCELLATION_PAYOUT_POLICY}' applies, and it is not a key in the new menu. ` +
            `Allowed policies: CUSTOM_HALF. ` +
            `Send cancellationPayoutPolicy together with reassignmentPayoutPolicies to set both in one request.`,
        }
      )

      // Stored cancellation policy dropped by the new menu.
      mockStoredConfig({
        [ConfigKey.CANCELLATION_PAYOUT_POLICY]: { value: 'STORED_CANCEL', type: 'string' },
      })
      await expectCodedBadRequest(
        {
          reassignmentPayoutPolicies: { NEW_POLICY: 100 },
          reassignmentPayoutDefaultPolicy: 'NEW_POLICY',
        },
        {
          code: 'SETTING_MENU_DROPS_POLICY',
          params: {
            setting: 'cancellationPayoutPolicy',
            policy: 'STORED_CANCEL',
            allowed: 'NEW_POLICY',
          },
          message:
            "Cannot save reassignmentPayoutPolicies: the stored cancellationPayoutPolicy 'STORED_CANCEL' is not a key in the new menu. " +
            'Allowed policies: NEW_POLICY. ' +
            'Send cancellationPayoutPolicy together with reassignmentPayoutPolicies to set both in one request.',
        }
      )
    })

    test('accepts saving a new menu together with valid default and cancellation policies (0 and 100 boundaries)', async () => {
      await expect(
        service.setInstanceConfigSettings({
          reassignmentPayoutPolicies: { ZERO: 0, FULL: 100 },
          reassignmentPayoutDefaultPolicy: 'FULL',
          cancellationPayoutPolicy: 'ZERO',
        })
      ).resolves.toBeDefined()
      expect(configRepository.saveByKey).toHaveBeenCalled()
    })
  })

  describe('Five chat preset codes through setInstanceConfigSettings', () => {
    const presetSettings = ['chatQuickRepliesDispatch', 'chatQuickRepliesCourier'] as const

    test.each(presetSettings)('%s throws all five coded preset refusals', async (setting) => {
      await expectCodedBadRequest(
        { [setting]: 'not-a-list' },
        {
          code: 'SETTING_PRESETS_NOT_LIST',
          params: { setting },
          message: `${setting} must be a list of presets`,
        }
      )

      await expectCodedBadRequest(
        { [setting]: ['1', '2', '3', '4', '5', '6', '7', '8', '9'] },
        {
          code: 'SETTING_PRESETS_TOO_MANY',
          params: { setting, max: 8 },
          message: `${setting} can have at most 8 presets`,
        }
      )

      await expectCodedBadRequest(
        { [setting]: [123] },
        {
          code: 'SETTING_PRESET_SHAPE',
          params: { setting },
          message: `${setting} must be a list of presets, each a text or { el, en }`,
        }
      )

      await expectCodedBadRequest(
        { [setting]: ['   '] },
        {
          code: 'SETTING_PRESET_EMPTY',
          params: { setting },
          message: `${setting} cannot have an empty preset`,
        }
      )

      await expectCodedBadRequest(
        { [setting]: ['x'.repeat(101)] },
        {
          code: 'SETTING_PRESET_TOO_LONG',
          params: { setting, max: 100 },
          message: `${setting}: each preset can be at most 100 characters`,
        }
      )
    })

    test('accepts valid chat presets for both dispatch and courier', async () => {
      await expect(
        service.setInstanceConfigSettings({
          chatQuickRepliesDispatch: [{ el: 'Έτοιμο', en: 'Ready' }],
          chatQuickRepliesCourier: ['Έφτασα'],
        })
      ).resolves.toBeDefined()
      expect(configRepository.saveByKey).toHaveBeenCalled()
    })
  })

  describe('SETTING_DISPATCH_PHONE', () => {
    test('refuses a bad dispatch phone and HttpExceptionFilter attaches code SETTING_DISPATCH_PHONE', async () => {
      let caught: unknown
      try {
        await service.setInstanceConfigSettings({ dispatchPhoneNumber: 'not-a-phone' })
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(BadRequestException)
      const badRequest = caught as BadRequestException
      expect(badRequest.message).toBe(DISPATCH_PHONE_NUMBER_REFUSAL)
      expect(configRepository.saveByKey).not.toHaveBeenCalled()

      // Mapped in error-sentences.ts so HttpExceptionFilter sends SETTING_DISPATCH_PHONE.
      expect(ERROR_SENTENCE_CODES).toContainEqual([DISPATCH_PHONE_NUMBER_REFUSAL, 'SETTING_DISPATCH_PHONE'])
      expect(codeForSentence(DISPATCH_PHONE_NUMBER_REFUSAL)).toBe('SETTING_DISPATCH_PHONE')

      const filtered = filterResponseFor(badRequest)
      expect(filtered.status).toBe(400)
      expect(filtered.body).toEqual({
        statusCode: 400,
        error: 'Bad Request',
        message: DISPATCH_PHONE_NUMBER_REFUSAL,
        code: 'SETTING_DISPATCH_PHONE',
      })
    })

    test('accepts a valid dispatch phone and an empty string to clear it', async () => {
      await expect(service.setInstanceConfigSettings({ dispatchPhoneNumber: '+30 24210 12345' })).resolves.toBeDefined()
      await expect(service.setInstanceConfigSettings({ dispatchPhoneNumber: '' })).resolves.toBeDefined()
      expect(configRepository.saveByKey).toHaveBeenCalled()
    })
  })

  describe('Translations, placeholders and Greek wording rulings for all 15 codes', () => {
    // Extracts every {{placeholder}} name referenced in a template string (including inside $t(...)).
    const templatePlaceholders = (template: string): string[] =>
      [...template.matchAll(/\{\{\s*(\w+)\s*\}\}/g)].map((m) => m[1] ?? '')

    const allFifteenCases: ReadonlyArray<{
      code: keyof typeof en.server.error
      params: Record<string, string | number>
    }> = [
      { code: 'SETTING_NOT_BOOLEAN', params: { setting: 'shiftsEnabled' } },
      { code: 'SETTING_NOT_A_CHOICE', params: { setting: 'boxDefaultSize', choices: 'SMALL, MEDIUM, LARGE' } },
      { code: 'SETTING_FEE_ABOVE_CEILING', params: { setting: 'feePercentageAmount', ceiling: 25 } },
      { code: 'SETTING_CEILING_BELOW_FEE', params: { setting: 'feePercentageCeiling', fee: 10 } },
      {
        code: 'SETTING_BOX_ORDER',
        params: { smaller: BoxSize.SMALL, smallerUnits: 55, larger: BoxSize.MEDIUM, largerUnits: 50 },
      },
      { code: 'SETTING_FAIRNESS_ALL_ZERO', params: {} },
      { code: 'SETTING_POLICY_VALUES', params: { setting: 'reassignmentPayoutPolicies' } },
      {
        code: 'SETTING_POLICY_NOT_IN_MENU',
        params: {
          setting: 'reassignmentPayoutDefaultPolicy',
          policy: 'UNKNOWN',
          allowed: 'FULL_COMPENSATION, HALF_COMPENSATION',
        },
      },
      {
        code: 'SETTING_MENU_DROPS_POLICY',
        params: {
          setting: 'cancellationPayoutPolicy',
          policy: 'FULL_COMPENSATION',
          allowed: 'CUSTOM_HALF',
        },
      },
      { code: 'SETTING_PRESETS_NOT_LIST', params: { setting: 'chatQuickRepliesDispatch' } },
      { code: 'SETTING_PRESETS_TOO_MANY', params: { setting: 'chatQuickRepliesDispatch', max: 8 } },
      { code: 'SETTING_PRESET_SHAPE', params: { setting: 'chatQuickRepliesCourier' } },
      { code: 'SETTING_PRESET_EMPTY', params: { setting: 'chatQuickRepliesCourier' } },
      { code: 'SETTING_PRESET_TOO_LONG', params: { setting: 'chatQuickRepliesDispatch', max: 100 } },
      { code: 'SETTING_DISPATCH_PHONE', params: {} },
    ]

    test('SETTING_BOX_ORDER renders box sizes as Greek words (Μικρό, Μεσαίο, Μεγάλο), never raw enum codes', () => {
      const smallVsMediumEl = translate('el', 'server.error.SETTING_BOX_ORDER', {
        smaller: BoxSize.SMALL,
        smallerUnits: 55,
        larger: BoxSize.MEDIUM,
        largerUnits: 50,
      })
      expect(smallVsMediumEl).toContain('Μικρό')
      expect(smallVsMediumEl).toContain('Μεσαίο')
      expect(smallVsMediumEl).toContain('55')
      expect(smallVsMediumEl).toContain('50')
      expect(smallVsMediumEl).not.toContain('SMALL')
      expect(smallVsMediumEl).not.toContain('MEDIUM')
      expect(smallVsMediumEl).not.toContain('$t(')
      expect(smallVsMediumEl).not.toContain('{{')

      const mediumVsLargeEl = translate('el', 'server.error.SETTING_BOX_ORDER', {
        smaller: BoxSize.MEDIUM,
        smallerUnits: 85,
        larger: BoxSize.LARGE,
        largerUnits: 70,
      })
      expect(mediumVsLargeEl).toContain('Μεσαίο')
      expect(mediumVsLargeEl).toContain('Μεγάλο')
      expect(mediumVsLargeEl).not.toContain('MEDIUM')
      expect(mediumVsLargeEl).not.toContain('LARGE')

      const smallVsMediumEn = translate('en', 'server.error.SETTING_BOX_ORDER', {
        smaller: BoxSize.SMALL,
        smallerUnits: 55,
        larger: BoxSize.MEDIUM,
        largerUnits: 50,
      })
      expect(smallVsMediumEn).toBe('Small (55 units) cannot take more room than Medium (50 units).')
    })

    test('all 15 codes have en and el templates whose every placeholder is filled by the throw-site params', () => {
      expect(allFifteenCases).toHaveLength(15)

      for (const { code, params } of allFifteenCases) {
        const enTemplate = en.server.error[code]
        const elTemplate = el.server.error[code]

        expect(typeof enTemplate).toBe('string')
        expect(enTemplate.trim().length).toBeGreaterThan(0)
        expect(typeof elTemplate).toBe('string')
        expect(elTemplate.trim().length).toBeGreaterThan(0)

        // Every placeholder in either language must be present in the throw site's params.
        const paramKeys = new Set(Object.keys(params))
        for (const name of [...templatePlaceholders(enTemplate), ...templatePlaceholders(elTemplate)]) {
          expect(paramKeys.has(name)).toBe(true)
        }

        // Rendering through the server translator leaves no unfilled placeholders or nested $t(...).
        const enRendered = translate('en', `server.error.${code}`, params)
        const elRendered = translate('el', `server.error.${code}`, params)

        expect(enRendered).not.toContain('{{')
        expect(elRendered).not.toContain('{{')
        expect(enRendered).not.toContain('$t(')
        expect(elRendered).not.toContain('$t(')
        expect(enRendered).not.toBe(`server.error.${code}`)
        expect(elRendered).not.toBe(`server.error.${code}`)
        expect(elRendered).not.toBe(enRendered)
        expect(elRendered).toMatch(/[Α-Ωα-ωΆ-Ώά-ώ]/)
      }
    })

    test('Greek templates use the settings page labels per the review rulings', () => {
      // Fairness weights: page labels are χρόνος διαδρομής, ωριαία αμοιβή, αναμονή.
      expect(el.server.error.SETTING_FAIRNESS_ALL_ZERO).toContain('χρόνος διαδρομής')
      expect(el.server.error.SETTING_FAIRNESS_ALL_ZERO).toContain('ωριαία αμοιβή')
      expect(el.server.error.SETTING_FAIRNESS_ALL_ZERO).toContain('αναμονή')
      expect(el.server.error.SETTING_FAIRNESS_ALL_ZERO).not.toContain('χρόνος δρόμου')
      expect(el.server.error.SETTING_FAIRNESS_ALL_ZERO).not.toContain('κέρδη')

      // Chat presets: page uses γρήγορες απαντήσεις / γρήγορη απάντηση, never έτοιμα μηνύματα.
      const presetCodes = [
        'SETTING_PRESETS_NOT_LIST',
        'SETTING_PRESETS_TOO_MANY',
        'SETTING_PRESET_SHAPE',
        'SETTING_PRESET_EMPTY',
        'SETTING_PRESET_TOO_LONG',
      ] as const
      for (const code of presetCodes) {
        const text = el.server.error[code]
        expect(text).toMatch(/γρήγορ(ες απαντήσεις|ων απαντήσεων|η απάντηση)/)
        expect(text).not.toMatch(/έτοιμ(α μηνύματα|ων μηνυμάτων|ο μήνυμα)/)
      }

      // Dispatch phone: page calls it Τηλέφωνο συντονισμού, never τηλέφωνο διανομής.
      expect(el.server.error.SETTING_DISPATCH_PHONE).toContain('Το τηλέφωνο συντονισμού')
      expect(el.server.error.SETTING_DISPATCH_PHONE).not.toContain('τηλέφωνο διανομής')

      // Payout policy codes: page calls them πολιτική αμοιβής / πολιτικές αμοιβής, never κανόνας πληρωμής.
      expect(el.server.error.SETTING_POLICY_VALUES).toContain('πολιτική αμοιβής')
      expect(el.server.error.SETTING_POLICY_NOT_IN_MENU).toContain('πολιτικές αμοιβής')
      expect(el.server.error.SETTING_MENU_DROPS_POLICY).toContain('πολιτικές αμοιβής')
      for (const code of ['SETTING_POLICY_VALUES', 'SETTING_POLICY_NOT_IN_MENU', 'SETTING_MENU_DROPS_POLICY'] as const) {
        expect(el.server.error[code]).not.toMatch(/κανόν(ας|ες) πληρωμής/)
      }
    })
  })
})

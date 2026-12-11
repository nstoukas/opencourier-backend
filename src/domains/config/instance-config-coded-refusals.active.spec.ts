import { ArgumentsHost, BadRequestException } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { Response } from 'express'
import { DEFAULT_FEE_PERCENTAGE_AMOUNT } from 'src/constants'
import { HttpExceptionFilter } from 'src/filters/HttpExceptions.filter'
import { el } from 'src/localization/el'
import { en } from 'src/localization/en'
import { translate } from 'src/localization/translate'
import { ConfigRepository } from '../../persistence/repositories/config.repository'
import { InstanceConfigDomainService, NUMERIC_SETTING_RULES } from './instance-config.domain.service'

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

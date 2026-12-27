import { ConfigService } from '@nestjs/config'
import { DEFAULT_DISTANCE_UNIT, DEFAULT_MAX_ASSIGNMENT_DISTANCE } from 'src/constants'
import { ConfigRepository } from 'src/persistence/repositories/config.repository'
import {
  ConfigKey,
  EnumCourierCompensationCalculationType,
  EnumCourierMatcherType,
  EnumCurrency,
  EnumDeliveryDurationCalculationType,
  EnumDistanceUnit,
  EnumGeoCalculationType,
  EnumQuoteCalculationType,
  EnumQuoteToDeliveryConversionServiceType,
} from 'src/shared-types'
import { ConfigEntity } from './entities/config.entity'
import { InstanceConfigDomainService } from './instance-config.domain.service'

// Row 429: tests for InstanceConfigDomainService getters that fall back to environment variables.
// A server with no `.env` returns `undefined` from `fileConfigService.get(...)`. Whenever the co-op's
// own value is already in the database, every getter must return that value without throwing.

// Simulates Prisma's "row not found" error so `getConfigValueOrDefault` knows to use its fallback.
function recordNotFoundError(): Error {
  return Object.assign(new Error('Record not found in config table'), { name: 'NotFoundError' })
}

// Builds a real InstanceConfigDomainService with tiny stand-ins for the Config table and the environment.
function makeService(
  storedRows: Partial<Record<ConfigKey, { value: string; type: string }>>,
  envValues: Record<string, string | number | undefined> = {}
) {
  const getByKey = jest.fn(async (key: ConfigKey) => {
    const row = storedRows[key]
    if (!row) throw recordNotFoundError()
    return new ConfigEntity({ key, value: row.value, type: row.type })
  })

  const configRepository = {
    getByKey,
    saveByKey: jest.fn(),
    inTransaction: jest.fn(),
  }

  const getEnv = jest.fn((key: string) => envValues[key])
  const fileConfigService = { get: getEnv }

  // `as unknown as ...` tells TypeScript our small stand-in stands in for the full class in this test.
  const service = new InstanceConfigDomainService(
    configRepository as unknown as ConfigRepository,
    fileConfigService as unknown as ConfigService
  )

  return { service, getByKey, getEnv }
}

describe('InstanceConfigDomainService environment fallbacks (row 429)', () => {
  describe('getMaxAssignmentDistance and getMaxAssignmentDistanceInKM', () => {
    // (1a) Database value present, environment missing DEFAULT_MAX_ASSIGNMENT_DISTANCE.
    test('getMaxAssignmentDistance returns the database value without throwing when the environment has no DEFAULT_MAX_ASSIGNMENT_DISTANCE', async () => {
      const { service, getEnv } = makeService(
        { [ConfigKey.MAX_ASSIGNMENT_DISTANCE]: { value: '20', type: 'number' } },
        {}
      )

      await expect(service.getMaxAssignmentDistance()).resolves.toBe(20)
      expect(getEnv).not.toHaveBeenCalled()
    })

    test('getMaxAssignmentDistance also parses a string value stored in the database when the environment is empty', async () => {
      const { service, getEnv } = makeService(
        { [ConfigKey.MAX_ASSIGNMENT_DISTANCE]: { value: '15', type: 'string' } },
        {}
      )

      await expect(service.getMaxAssignmentDistance()).resolves.toBe(15)
      expect(getEnv).not.toHaveBeenCalled()
    })

    test('getMaxAssignmentDistanceInKM returns the database distance in km without throwing when the environment has no variables', async () => {
      const { service: kmService, getEnv: kmEnv } = makeService(
        {
          [ConfigKey.MAX_ASSIGNMENT_DISTANCE]: { value: '20', type: 'number' },
          [ConfigKey.DISTANCE_UNIT]: { value: EnumDistanceUnit.KILOMETERS, type: 'string' },
        },
        {}
      )

      await expect(kmService.getMaxAssignmentDistanceInKM()).resolves.toBe(20)
      expect(kmEnv).not.toHaveBeenCalled()

      const { service: milesService, getEnv: milesEnv } = makeService(
        {
          [ConfigKey.MAX_ASSIGNMENT_DISTANCE]: { value: '10', type: 'number' },
          [ConfigKey.DISTANCE_UNIT]: { value: EnumDistanceUnit.MILES, type: 'string' },
        },
        {}
      )

      await expect(milesService.getMaxAssignmentDistanceInKM()).resolves.toBeCloseTo(16.0934, 5)
      expect(milesEnv).not.toHaveBeenCalled()
    })

    // (1b) Database row missing -> environment fallback is used.
    test('getMaxAssignmentDistance falls back to DEFAULT_MAX_ASSIGNMENT_DISTANCE when no row is in the database', async () => {
      const { service: stringEnv } = makeService({}, { [DEFAULT_MAX_ASSIGNMENT_DISTANCE]: '12' })
      await expect(stringEnv.getMaxAssignmentDistance()).resolves.toBe(12)

      const { service: numberEnv } = makeService({}, { [DEFAULT_MAX_ASSIGNMENT_DISTANCE]: 25 })
      await expect(numberEnv.getMaxAssignmentDistance()).resolves.toBe(25)
    })

    test('getMaxAssignmentDistanceInKM falls back to environment values when the database has neither distance nor unit', async () => {
      const { service: kmService } = makeService(
        {},
        {
          [DEFAULT_MAX_ASSIGNMENT_DISTANCE]: '18',
          [DEFAULT_DISTANCE_UNIT]: EnumDistanceUnit.KILOMETERS,
        }
      )
      await expect(kmService.getMaxAssignmentDistanceInKM()).resolves.toBe(18)

      const { service: milesService } = makeService(
        {},
        {
          [DEFAULT_MAX_ASSIGNMENT_DISTANCE]: '10',
          [DEFAULT_DISTANCE_UNIT]: EnumDistanceUnit.MILES,
        }
      )
      await expect(milesService.getMaxAssignmentDistanceInKM()).resolves.toBeCloseTo(16.0934, 5)
    })

    // (1c) Database value wins over a different environment value.
    test('getMaxAssignmentDistance prefers the database value over a different environment value', async () => {
      const { service, getEnv } = makeService(
        { [ConfigKey.MAX_ASSIGNMENT_DISTANCE]: { value: '20', type: 'number' } },
        { [DEFAULT_MAX_ASSIGNMENT_DISTANCE]: '5' }
      )

      await expect(service.getMaxAssignmentDistance()).resolves.toBe(20)
      expect(getEnv).not.toHaveBeenCalled()
    })

    test('getMaxAssignmentDistanceInKM prefers database distance and unit over different environment values', async () => {
      const { service, getEnv } = makeService(
        {
          [ConfigKey.MAX_ASSIGNMENT_DISTANCE]: { value: '20', type: 'number' },
          [ConfigKey.DISTANCE_UNIT]: { value: EnumDistanceUnit.KILOMETERS, type: 'string' },
        },
        {
          [DEFAULT_MAX_ASSIGNMENT_DISTANCE]: '5',
          [DEFAULT_DISTANCE_UNIT]: EnumDistanceUnit.MILES,
        }
      )

      await expect(service.getMaxAssignmentDistanceInKM()).resolves.toBe(20)
      expect(getEnv).not.toHaveBeenCalled()
    })

    // Edge and failure cases.
    test('getMaxAssignmentDistanceInKM returns null when the stored distance is 0, without touching the environment', async () => {
      const { service, getEnv } = makeService(
        { [ConfigKey.MAX_ASSIGNMENT_DISTANCE]: { value: '0', type: 'number' } },
        {}
      )

      await expect(service.getMaxAssignmentDistanceInKM()).resolves.toBeNull()
      expect(getEnv).not.toHaveBeenCalled()
    })

    test('getMaxAssignmentDistance rejects when neither the database nor the environment provides a value', async () => {
      const { service } = makeService({}, {})

      await expect(service.getMaxAssignmentDistance()).rejects.toThrow()
    })

    test('getMaxAssignmentDistance rethrows an unexpected database error instead of using the environment fallback', async () => {
      const { service, getByKey, getEnv } = makeService({}, { [DEFAULT_MAX_ASSIGNMENT_DISTANCE]: '15' })
      getByKey.mockRejectedValue(new Error('database connection lost'))

      await expect(service.getMaxAssignmentDistance()).rejects.toThrow('database connection lost')
      expect(getEnv).not.toHaveBeenCalled()
    })
  })

  // (1d) Every other setting in InstanceConfigDomainService that calls `fileConfigService.get`.
  // Each row drives the real getter with the co-op's value in the database and every env var undefined.
  describe('every other setting with an environment fallback works when the environment is empty', () => {
    const cases: {
      name: string
      key: ConfigKey
      storedValue: string
      storedType: string
      expected: string | number
      read: (service: InstanceConfigDomainService) => Promise<unknown>
    }[] = [
      {
        name: 'getCourierMatcherTypeSetting',
        key: ConfigKey.COURIER_MATCHER_TYPE,
        storedValue: EnumCourierMatcherType.NEAREST_COURIER,
        storedType: 'string',
        expected: EnumCourierMatcherType.NEAREST_COURIER,
        read: (service) => service.getCourierMatcherTypeSetting(),
      },
      {
        name: 'getQuoteCalculationTypeSetting',
        key: ConfigKey.QUOTE_CALCULATION_TYPE,
        storedValue: EnumQuoteCalculationType.BY_DISTANCE,
        storedType: 'string',
        expected: EnumQuoteCalculationType.BY_DISTANCE,
        read: (service) => service.getQuoteCalculationTypeSetting(),
      },
      {
        name: 'getQuoteToDeliveryConversionTypeSetting',
        key: ConfigKey.QUOTE_TO_DELIVERY_CONVERSION_TYPE,
        storedValue: EnumQuoteToDeliveryConversionServiceType.SIMPLE,
        storedType: 'string',
        expected: EnumQuoteToDeliveryConversionServiceType.SIMPLE,
        read: (service) => service.getQuoteToDeliveryConversionTypeSetting(),
      },
      {
        name: 'getDeliveryDurationCalculationTypeSetting',
        key: ConfigKey.DELIVERY_DURATION_CALCULATION_TYPE,
        storedValue: EnumDeliveryDurationCalculationType.OSRM,
        storedType: 'string',
        expected: EnumDeliveryDurationCalculationType.OSRM,
        read: (service) => service.getDeliveryDurationCalculationTypeSetting(),
      },
      {
        name: 'getGeoCalculationTypeSetting',
        key: ConfigKey.GEO_CALCULATION_TYPE,
        storedValue: EnumGeoCalculationType.OSRM,
        storedType: 'string',
        expected: EnumGeoCalculationType.OSRM,
        read: (service) => service.getGeoCalculationTypeSetting(),
      },
      {
        name: 'getDistanceUnit',
        key: ConfigKey.DISTANCE_UNIT,
        storedValue: EnumDistanceUnit.KILOMETERS,
        storedType: 'string',
        expected: EnumDistanceUnit.KILOMETERS,
        read: (service) => service.getDistanceUnit(),
      },
      {
        name: 'getCurrency',
        key: ConfigKey.CURRENCY,
        storedValue: EnumCurrency.EUR,
        storedType: 'string',
        expected: EnumCurrency.EUR,
        read: (service) => service.getCurrency(),
      },
      {
        name: 'getCourierCompensationTypeSetting',
        key: ConfigKey.COURIER_COMPENSATION_CALCULATION_TYPE,
        storedValue: EnumCourierCompensationCalculationType.FROM_QUOTE_FROM,
        storedType: 'string',
        expected: EnumCourierCompensationCalculationType.FROM_QUOTE_FROM,
        read: (service) => service.getCourierCompensationTypeSetting(),
      },
      {
        name: 'getFeePercentageAmount',
        key: ConfigKey.FEE_PERCENTAGE_AMOUNT,
        storedValue: '15',
        storedType: 'number',
        expected: 15,
        read: (service) => service.getFeePercentageAmount(),
      },
      {
        name: 'getQuoteRatePerDistanceUnit',
        key: ConfigKey.QUOTE_RATE_PER_DISTANCE_UNIT,
        storedValue: '87.5',
        storedType: 'number',
        expected: 87.5,
        read: (service) => service.getQuoteRatePerDistanceUnit(),
      },
      {
        name: 'getQuoteBaseFee',
        key: ConfigKey.QUOTE_BASE_FEE,
        storedValue: '250',
        storedType: 'number',
        expected: 250,
        read: (service) => service.getQuoteBaseFee(),
      },
      {
        name: 'getMaxDriftDistance',
        key: ConfigKey.MAX_DRIFT_DISTANCE,
        storedValue: '500',
        storedType: 'number',
        expected: 500,
        read: (service) => service.getMaxDriftDistance(),
      },
      {
        name: 'getQuoteExpirationMinutes',
        key: ConfigKey.QUOTE_EXPIRATION_MINUTES,
        storedValue: '15',
        storedType: 'number',
        expected: 15,
        read: (service) => service.getQuoteExpirationMinutes(),
      },
    ]

    test.each(cases)(
      '$name returns the database value without throwing when fileConfigService.get returns undefined',
      async ({ key, storedValue, storedType, expected, read }) => {
        const { service } = makeService({ [key]: { value: storedValue, type: storedType } }, {})

        await expect(read(service)).resolves.toBe(expected)
      }
    )

    test('replaceUnsupportedQuoteCalculationType does not throw or read the environment when the database holds a supported value', async () => {
      const { service, getEnv } = makeService(
        { [ConfigKey.QUOTE_CALCULATION_TYPE]: { value: EnumQuoteCalculationType.BY_DISTANCE, type: 'string' } },
        {}
      )

      await expect(service.replaceUnsupportedQuoteCalculationType()).resolves.toBeUndefined()
      expect(getEnv).not.toHaveBeenCalled()
    })
  })
})

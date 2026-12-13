import { Logger } from '@nestjs/common'
import { ModuleRef } from '@nestjs/core'
import { ConfigService } from '@nestjs/config'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { InstanceConfigDomainService } from 'src/domains/config/instance-config.domain.service'
import { ConfigEntity } from 'src/domains/config/entities/config.entity'
import { ConfigRepository } from 'src/persistence/repositories/config.repository'
import { ConfigKey, EnumQuoteCalculationType, QUOTE_CALCULATION_TYPE_TO_HUMAN } from 'src/shared-types'
import { GeoCalculationService } from '../geo-calculation/geo-calculation.service'
import { CustomQuoteCalculationService } from './custom-quote-calculation.service'
import { QuoteCalculationModule } from './quote-calculation.module'
import { QuoteCalculationService } from './quote-calculation.service'
import { SimpleQuoteCalculationService } from './simple-quote-calculation.service'

describe('QuoteCalculationService and pricing guards (Spec 0074, AC-1, AC-3, AC-3b, AC-6)', () => {
  afterEach(() => {
    jest.restoreAllMocks()
  })

  describe('AC-1 & AC-6: no surge or third pricing type in enum, human labels, or module providers', () => {
    it('EnumQuoteCalculationType contains strictly BY_DISTANCE and CUSTOM', () => {
      expect(Object.values(EnumQuoteCalculationType)).toEqual(['BY_DISTANCE', 'CUSTOM'])
    })

    it('QUOTE_CALCULATION_TYPE_TO_HUMAN has strictly BY_DISTANCE and CUSTOM keys', () => {
      expect(Object.keys(QUOTE_CALCULATION_TYPE_TO_HUMAN)).toEqual(['BY_DISTANCE', 'CUSTOM'])
      expect((QUOTE_CALCULATION_TYPE_TO_HUMAN as Record<string, unknown>).SURGE).toBeUndefined()
    })

    it('QuoteCalculationModule.forRoot() registers only BY_DISTANCE and CUSTOM calculator providers', () => {
      const dynamicModule = QuoteCalculationModule.forRoot()
      const providers = dynamicModule.providers ?? []

      // Filter out the main QuoteCalculationService façade to inspect all remaining providers.
      const calculatorProviders = providers.filter(
        (provider) => !(typeof provider === 'object' && 'provide' in provider && provider.provide === QuoteCalculationService)
      )

      expect(calculatorProviders).toEqual([
        {
          provide: EnumQuoteCalculationType.BY_DISTANCE,
          useClass: SimpleQuoteCalculationService,
        },
        {
          provide: EnumQuoteCalculationType.CUSTOM,
          useClass: CustomQuoteCalculationService,
        },
      ])
    })
  })

  describe('AC-3: quote path with a stored SURGE prices by distance and never throws', () => {
    const sampleInput = {
      pickupLocation: { latitude: 39.36, longitude: 22.94 },
      dropoffLocation: { latitude: 39.37, longitude: 22.95 },
      // Night time (23:30) where the old surge calculator used to multiply by 1.5 and drop baseFee.
      pickupReadyAt: new Date('2026-12-12T23:30:00.000Z'),
    }

    const notFoundError = Object.assign(new Error('Record not found in config table'), { name: 'NotFoundError' })

    function buildWiredQuoteService(storedQuoteType: string) {
      const configRepository = {
        getByKey: jest.fn().mockImplementation(async (key: string) => {
          if (key === ConfigKey.QUOTE_CALCULATION_TYPE) {
            return new ConfigEntity({ key, value: storedQuoteType, type: 'string' })
          }
          if (key === ConfigKey.QUOTE_BASE_FEE) {
            return new ConfigEntity({ key, value: '200', type: 'number' })
          }
          if (key === ConfigKey.QUOTE_RATE_PER_DISTANCE_UNIT) {
            return new ConfigEntity({ key, value: '150', type: 'number' })
          }
          throw notFoundError
        }),
        saveByKey: jest.fn(),
        inTransaction: jest.fn(),
      } as unknown as jest.Mocked<ConfigRepository>

      const fileConfigService = {
        get: jest.fn().mockReturnValue('BY_DISTANCE'),
      } as unknown as jest.Mocked<ConfigService>

      const instanceConfig = new InstanceConfigDomainService(configRepository, fileConfigService)
      const configDomainService = { instanceConfig } as unknown as ConfigDomainService
      const geoCalculationService = {
        calculateDistance: jest.fn().mockResolvedValue(2),
      } as unknown as GeoCalculationService

      const simpleCalculator = new SimpleQuoteCalculationService(configDomainService, geoCalculationService)
      const customCalculator = new CustomQuoteCalculationService(configDomainService, geoCalculationService)

      // Simulate Nest's ModuleRef resolving only the two registered calculator tokens.
      const moduleRef = {
        resolve: jest.fn().mockImplementation(async (token: unknown) => {
          if (token === EnumQuoteCalculationType.BY_DISTANCE) return simpleCalculator
          if (token === EnumQuoteCalculationType.CUSTOM) return customCalculator
          throw new Error(`No provider for ${String(token)}`)
        }),
      } as unknown as jest.Mocked<ModuleRef>

      const quoteService = new QuoteCalculationService(moduleRef, configDomainService)
      return { quoteService, moduleRef, simpleCalculator }
    }

    it('getCalculationTypeFromDB returns BY_DISTANCE for a stored SURGE without throwing', async () => {
      const { quoteService } = buildWiredQuoteService('SURGE')

      await expect(quoteService.getCalculationTypeFromDB()).resolves.toBe(EnumQuoteCalculationType.BY_DISTANCE)
    })

    it('calculateDeliveryQuote uses the BY_DISTANCE calculator with base fee and no night multiplier when SURGE is stored', async () => {
      const { quoteService, moduleRef } = buildWiredQuoteService('SURGE')

      const result = await quoteService.calculateDeliveryQuote(sampleInput)

      expect(moduleRef.resolve).toHaveBeenCalledWith(EnumQuoteCalculationType.BY_DISTANCE)
      // 2 km * 150 = 300 distance fee + 200 base fee = 500 (no 1.5x night multiplier).
      expect(result).toEqual({
        baseFee: 200,
        distanceFee: 300,
        quoteRangeFrom: 500,
        quoteRangeTo: 500,
      })
    })

    it('calculateDeliveryQuote throws when asked explicitly for an unregistered calculator token', async () => {
      const { quoteService } = buildWiredQuoteService('BY_DISTANCE')

      await expect(
        quoteService.calculateDeliveryQuote(sampleInput, 'SURGE' as unknown as EnumQuoteCalculationType)
      ).rejects.toThrow('Calculation type not found for SURGE')
    })
  })

  describe('AC-3b: onModuleInit runs startup replacement and catches failures', () => {
    it('calls replaceUnsupportedQuoteCalculationType once on startup', async () => {
      const replaceUnsupportedQuoteCalculationType = jest.fn().mockResolvedValue(undefined)
      const configDomainService = {
        instanceConfig: { replaceUnsupportedQuoteCalculationType },
      } as unknown as ConfigDomainService
      const moduleRef = { resolve: jest.fn() } as unknown as ModuleRef

      const service = new QuoteCalculationService(moduleRef, configDomainService)
      await service.onModuleInit()

      expect(replaceUnsupportedQuoteCalculationType).toHaveBeenCalledTimes(1)
    })

    it('catches a startup replacement failure and logs an error instead of throwing', async () => {
      const replaceUnsupportedQuoteCalculationType = jest
        .fn()
        .mockRejectedValue(new Error('Database connection refused'))
      const configDomainService = {
        instanceConfig: { replaceUnsupportedQuoteCalculationType },
      } as unknown as ConfigDomainService
      const moduleRef = { resolve: jest.fn() } as unknown as ModuleRef
      const errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined)

      const service = new QuoteCalculationService(moduleRef, configDomainService)
      await expect(service.onModuleInit()).resolves.toBeUndefined()

      expect(errorSpy).toHaveBeenCalledTimes(1)
      expect(errorSpy.mock.calls[0]?.[0]).toContain('Could not check the stored quoteCalculationType at startup')
      expect(errorSpy.mock.calls[0]?.[0]).toContain('Database connection refused')
    })
  })
})

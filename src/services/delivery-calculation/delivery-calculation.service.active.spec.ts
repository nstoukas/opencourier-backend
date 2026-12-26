import { BadRequestException } from '@nestjs/common'
import { DeliveryCalculationService } from './delivery-calculation.service'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { DeliveryRepository } from 'src/persistence/repositories/delivery.repository'
import { DeliveryQuoteRepository } from 'src/persistence/repositories/delivery-quote.repository'
import { GeoCalculationService } from '../geo-calculation/geo-calculation.service'
import { QuoteCalculationService } from '../quote-calculation/quote-calculation.service'
import { CourierCompensationService } from '../courier-compensation/courier-compensation.service'
import { DeliveryDurationCalculationService } from '../duration-calculation/delivery-duration-calculation.service'
import { IDeliveryCalculationsInput } from './interfaces/IDeliveryCalculationsInput'

describe('DeliveryCalculationService', () => {
  let service: DeliveryCalculationService
  let configDomainService: jest.Mocked<ConfigDomainService>
  let deliveryRepository: jest.Mocked<DeliveryRepository>
  let deliveryQuoteRepository: jest.Mocked<DeliveryQuoteRepository>
  let geoCalculationService: jest.Mocked<GeoCalculationService>
  let quoteCalculationService: jest.Mocked<QuoteCalculationService>
  let courierCompensationService: jest.Mocked<CourierCompensationService>
  let deliveryDurationCalculationModule: jest.Mocked<DeliveryDurationCalculationService>
  let weatherSupplementRepository: { findOn: jest.Mock }

  const sampleInput: IDeliveryCalculationsInput = {
    pickupLocation: { latitude: 39.36, longitude: 22.94 },
    dropoffLocation: { latitude: 39.37, longitude: 22.95 },
    timeOfDay: new Date('2026-09-30T12:00:00.000Z'),
  }

  beforeEach(() => {
    configDomainService = {
      instanceConfig: {
        getFeePercentageAmount: jest.fn().mockResolvedValue(0),
        getQuoteExpirationMinutes: jest.fn().mockResolvedValue(15),
      },
    } as any

    deliveryRepository = {
      findById: jest.fn(),
    } as any

    deliveryQuoteRepository = {
      findById: jest.fn(),
    } as any

    geoCalculationService = {
      calculateDistance: jest.fn(),
    } as any

    quoteCalculationService = {
      calculateDeliveryQuote: jest.fn(),
    } as any

    courierCompensationService = {
      calculateCourierCompensationForDelivery: jest.fn(),
    } as any

    deliveryDurationCalculationModule = {
      calculateDeliveryDuration: jest.fn(),
    } as any

    weatherSupplementRepository = {
      findOn: jest.fn().mockResolvedValue(null),
    }

    service = new DeliveryCalculationService(
      configDomainService,
      deliveryRepository,
      deliveryQuoteRepository,
      geoCalculationService,
      quoteCalculationService,
      courierCompensationService,
      deliveryDurationCalculationModule,
      // Spec 0112: the harsh weather supplement is off by default.
      weatherSupplementRepository as any
    )
  })

  describe('AC-2 & AC-10: Pinned worked example for quote calculation and matched courier amounts', () => {
    it('pins worked example: base 200, 0.71km distance -> 107 distance fee, 10% fee gives price 338 and rider pay 307', async () => {
      // 1. Quote calculation returns base 200 and distance 107
      quoteCalculationService.calculateDeliveryQuote.mockResolvedValue({
        baseFee: 200,
        distanceFee: 107,
        quoteRangeFrom: 307,
        quoteRangeTo: 307,
      })
      ;(configDomainService.instanceConfig.getFeePercentageAmount as jest.Mock).mockResolvedValue(10)

      const quoteResult = await service.calculateDeliveryQuoteAmount(sampleInput)

      expect(quoteResult.baseFee).toBe(200)
      expect(quoteResult.distanceFee).toBe(107)
      expect(quoteResult.feePercentage).toBe(10)
      expect(quoteResult.quoteRangeFrom).toBe(338) // 307 + round(30.7) = 307 + 31 = 338
      expect(quoteResult.quoteRangeTo).toBe(338)

      // 2. Offering to matched courier reads stored quote values
      deliveryRepository.findById.mockResolvedValue({
        id: 'del-worked-example',
        matchedCourierId: 'courier-1',
        deliveryQuoteId: 'quote-worked-example',
      } as any)

      courierCompensationService.calculateCourierCompensationForDelivery.mockResolvedValue(307)

      deliveryQuoteRepository.findById.mockResolvedValue({
        id: 'quote-worked-example',
        baseFee: 200,
        distanceFee: 107,
        weatherFee: 0,
        quoteRangeFrom: 338,
        quoteRangeTo: 338,
        feePercentage: 10,
      } as any)

      const matchedResult = await service.calculateDeliveryAmountsForMatchedCourier({
        deliveryId: 'del-worked-example',
      })

      expect(matchedResult.totalCompensation).toBe(307)
      expect(matchedResult.fee).toBe(31) // 338 - 307
      expect(matchedResult.feePercentage).toBe(10)
      expect(matchedResult.totalCost).toBe(338)
    })
  })

  describe('calculateDeliveryQuoteAmount with feePercentage', () => {
    it('returns exact base quote without fee surcharge when feePercentageAmount is 0%', async () => {
      quoteCalculationService.calculateDeliveryQuote.mockResolvedValue({
        baseFee: 0,
        distanceFee: 100,
        quoteRangeFrom: 100,
        quoteRangeTo: 100,
      })
      ;(configDomainService.instanceConfig.getFeePercentageAmount as jest.Mock).mockResolvedValue(0)

      const result = await service.calculateDeliveryQuoteAmount(sampleInput)

      expect(result.baseFee).toBe(0)
      expect(result.distanceFee).toBe(100)
      expect(result.quoteRangeFrom).toBe(100)
      expect(result.quoteRangeTo).toBe(100)
      expect(result.feePercentage).toBe(0)
    })

    it('applies 10% fee surcharge on top of rider pay (200 + 100 = 300 -> 330 total)', async () => {
      quoteCalculationService.calculateDeliveryQuote.mockResolvedValue({
        baseFee: 200,
        distanceFee: 100,
        quoteRangeFrom: 300,
        quoteRangeTo: 300,
      })
      ;(configDomainService.instanceConfig.getFeePercentageAmount as jest.Mock).mockResolvedValue(10)

      const result = await service.calculateDeliveryQuoteAmount(sampleInput)

      expect(result.quoteRangeFrom).toBe(330) // 300 + 30
      expect(result.quoteRangeTo).toBe(330)
      expect(result.feePercentage).toBe(10)
    })

    it('calculates customer price from parts only (200 + 107 + 10% = 338) ignoring price service quoteRangeFrom/To (AC-2)', async () => {
      quoteCalculationService.calculateDeliveryQuote.mockResolvedValue({
        baseFee: 200,
        distanceFee: 107,
        quoteRangeFrom: 999.4,
        quoteRangeTo: 999.4,
      })
      ;(configDomainService.instanceConfig.getFeePercentageAmount as jest.Mock).mockResolvedValue(10)

      const result = await service.calculateDeliveryQuoteAmount(sampleInput)

      expect(result.baseFee).toBe(200)
      expect(result.distanceFee).toBe(107)
      expect(result.quoteRangeFrom).toBe(338)
      expect(result.quoteRangeTo).toBe(338)
    })
  })

  describe('AC-3: calculateDeliveryAmountsForMatchedCourier reads from stored quote', () => {
    it('takes fee, feePercentage and totalCost from stored quote even if fee % setting changes after quote', async () => {
      deliveryRepository.findById.mockResolvedValue({
        id: 'del-123',
        matchedCourierId: 'courier-1',
        deliveryQuoteId: 'quote-123',
      } as any)

      courierCompensationService.calculateCourierCompensationForDelivery.mockResolvedValue(307)

      deliveryQuoteRepository.findById.mockResolvedValue({
        id: 'quote-123',
        baseFee: 200,
        distanceFee: 107,
        weatherFee: 0,
        quoteRangeFrom: 338,
        quoteRangeTo: 338,
        feePercentage: 10,
      } as any)

      // Change setting mock to 20% AFTER quote creation
      ;(configDomainService.instanceConfig.getFeePercentageAmount as jest.Mock).mockResolvedValue(20)

      const result = await service.calculateDeliveryAmountsForMatchedCourier({ deliveryId: 'del-123' })

      // Results must still reflect the stored quote (10% fee, 338 totalCost, 31 fee), not 20%
      expect(result.totalCompensation).toBe(307)
      expect(result.totalCost).toBe(338)
      expect(result.fee).toBe(31)
      expect(result.feePercentage).toBe(10)
    })

    it('throws BadRequestException when delivery is not found', async () => {
      deliveryRepository.findById.mockResolvedValue(null)

      await expect(service.calculateDeliveryAmountsForMatchedCourier({ deliveryId: 'missing-del' })).rejects.toThrow(
        BadRequestException
      )
    })

    it('throws BadRequestException when delivery quote is not found', async () => {
      deliveryRepository.findById.mockResolvedValue({
        id: 'del-123',
        matchedCourierId: 'courier-1',
        deliveryQuoteId: 'missing-quote',
      } as any)
      courierCompensationService.calculateCourierCompensationForDelivery.mockResolvedValue(307)
      deliveryQuoteRepository.findById.mockResolvedValue(null)

      await expect(service.calculateDeliveryAmountsForMatchedCourier({ deliveryId: 'del-123' })).rejects.toThrow(
        BadRequestException
      )
    })
  })

  describe('calculateDeliveryQuoteExpiration failure case', () => {
    it('throws BadRequestException when quote expiration configuration is missing or 0', async () => {
      ;(configDomainService.instanceConfig.getQuoteExpirationMinutes as jest.Mock).mockResolvedValue(0)

      await expect(service.calculateDeliveryQuoteExpiration(sampleInput)).rejects.toThrow(
        'Missing quote expiration minutes configuration'
      )
    })
  })

  describe('Spec 0041 AC-6: Quoting with fee above ceiling', () => {
    it('reads a stored fee above the ceiling without throwing and quotes successfully (spec 0041 AC-6)', async () => {
      quoteCalculationService.calculateDeliveryQuote.mockResolvedValue({
        baseFee: 200,
        distanceFee: 100,
        quoteRangeFrom: 300,
        quoteRangeTo: 300,
      })
      // Stored fee is 40% (above default ceiling 25)
      ;(configDomainService.instanceConfig.getFeePercentageAmount as jest.Mock).mockResolvedValue(40)

      const quoteResult = await service.calculateDeliveryQuoteAmount(sampleInput)

      expect(quoteResult.feePercentage).toBe(40)
      expect(quoteResult.quoteRangeFrom).toBe(420) // 300 + round(300 * 0.40) = 300 + 120 = 420
      expect(quoteResult.quoteRangeTo).toBe(420)
    })
  })

  describe('Spec 0112: Harsh weather supplement pricing (AC-3, AC-9, AC-10, AC-13)', () => {
    it('worked example: 200 + 283 at 20% gives supplement 97, rider pay 580, co-op fee 48 (on 483 only), customer total 628', async () => {
      quoteCalculationService.calculateDeliveryQuote.mockResolvedValue({
        baseFee: 200,
        distanceFee: 283,
        quoteRangeFrom: 483,
        quoteRangeTo: 483,
      })
      ;(configDomainService.instanceConfig.getFeePercentageAmount as jest.Mock).mockResolvedValue(10)
      weatherSupplementRepository.findOn.mockResolvedValue({ id: 'ws-rain-1', percent: 20 })

      const result = await service.calculateDeliveryQuoteAmount(sampleInput)

      expect(result.baseFee).toBe(200)
      expect(result.distanceFee).toBe(283)
      expect(result.weatherPercent).toBe(20)
      expect(result.weatherFee).toBe(97)
      expect(result.weatherSupplementId).toBe('ws-rain-1')
      // Co-op fee is 10% of 483 = 48 (not 10% of 580 = 58); total = 580 + 48 = 628.
      expect(result.quoteRangeFrom).toBe(628)
      expect(result.quoteRangeTo).toBe(628)
      expect(result.feePercentage).toBe(10)
    })

    it('spec worked example: 200 + 300 at 20% gives supplement 100, fee 50, total 650; off gives supplement 0, total 550', async () => {
      quoteCalculationService.calculateDeliveryQuote.mockResolvedValue({
        baseFee: 200,
        distanceFee: 300,
        quoteRangeFrom: 500,
        quoteRangeTo: 500,
      })
      ;(configDomainService.instanceConfig.getFeePercentageAmount as jest.Mock).mockResolvedValue(10)

      weatherSupplementRepository.findOn.mockResolvedValueOnce({ id: 'ws-1', percent: 20 })
      const on = await service.calculateDeliveryQuoteAmount(sampleInput)
      expect(on).toMatchObject({ weatherPercent: 20, weatherFee: 100, weatherSupplementId: 'ws-1', quoteRangeFrom: 650 })

      weatherSupplementRepository.findOn.mockResolvedValueOnce(null)
      const off = await service.calculateDeliveryQuoteAmount(sampleInput)
      expect(off).toMatchObject({ weatherPercent: 0, weatherFee: 0, weatherSupplementId: null, quoteRangeFrom: 550 })
    })

    it('rounds awkward cents half-up (385 at 15% -> 58; 350 at 15% -> 53)', async () => {
      ;(configDomainService.instanceConfig.getFeePercentageAmount as jest.Mock).mockResolvedValue(10)
      weatherSupplementRepository.findOn.mockResolvedValue({ id: 'ws-1', percent: 15 })

      quoteCalculationService.calculateDeliveryQuote.mockResolvedValueOnce({
        baseFee: 200,
        distanceFee: 185,
        quoteRangeFrom: 385,
        quoteRangeTo: 385,
      })
      expect((await service.calculateDeliveryQuoteAmount(sampleInput)).weatherFee).toBe(58)

      quoteCalculationService.calculateDeliveryQuote.mockResolvedValueOnce({
        baseFee: 200,
        distanceFee: 150,
        quoteRangeFrom: 350,
        quoteRangeTo: 350,
      })
      expect((await service.calculateDeliveryQuoteAmount(sampleInput)).weatherFee).toBe(53)
    })

    it('keeps what the quote decided after the supplement is switched off or its percentage changes (AC-10)', async () => {
      // Supplement is now OFF when the delivery is matched/re-offered.
      weatherSupplementRepository.findOn.mockResolvedValue(null)
      deliveryRepository.findById.mockResolvedValue({
        id: 'del-weather',
        matchedCourierId: 'courier-1',
        deliveryQuoteId: 'quote-weather',
      } as any)
      courierCompensationService.calculateCourierCompensationForDelivery.mockResolvedValue(580)
      deliveryQuoteRepository.findById.mockResolvedValue({
        id: 'quote-weather',
        baseFee: 200,
        distanceFee: 283,
        weatherPercent: 20,
        weatherFee: 97,
        quoteRangeFrom: 628,
        quoteRangeTo: 628,
        feePercentage: 10,
      } as any)

      const matched = await service.calculateDeliveryAmountsForMatchedCourier({ deliveryId: 'del-weather' })

      expect(matched.totalCompensation).toBe(580)
      expect(matched.totalCost).toBe(628)
      // Co-op fee = 628 - riderPayOf(200, 283, 97) = 48.
      expect(matched.fee).toBe(48)
      expect(matched.feePercentage).toBe(10)
    })

    it('never quietly prices an order when reading the harsh weather supplement fails', async () => {
      quoteCalculationService.calculateDeliveryQuote.mockResolvedValue({
        baseFee: 200,
        distanceFee: 283,
        quoteRangeFrom: 483,
        quoteRangeTo: 483,
      })
      weatherSupplementRepository.findOn.mockRejectedValueOnce(new Error('DB connection lost'))

      await expect(service.calculateDeliveryQuoteAmount(sampleInput)).rejects.toThrow('DB connection lost')
    })
  })
})

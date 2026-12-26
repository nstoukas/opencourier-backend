import { EnumQuoteSource } from '@prisma/types'
import { BadRequestException, Injectable, Logger } from '@nestjs/common'
import { addMinutes } from 'src/core/utils/time'
import { QuoteCalculationService } from '../quote-calculation/quote-calculation.service'
import { GeoCalculationService } from '../geo-calculation/geo-calculation.service'
import { IDeliveryCalculationsInput } from './interfaces/IDeliveryCalculationsInput'
import { DeliveryDurationCalculationService } from '../duration-calculation/delivery-duration-calculation.service'
import { IDeliveryQuoteDropoffEtaCalculationInput } from './interfaces/IDeliveryQuoteDropoffEtaCalculationInput'
import { IDeliveryCalculationService } from './interfaces/IDeliveryCalculationService'
import { DeliveryQuoteAmountResult } from '../quote-calculation/types/delivery-quote-amount-result.type'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { IDeliveryAmountsCalculationsInput } from './interfaces/IDeliveryAmountsCalculationsInput'
import { CourierCompensationService } from '../courier-compensation/courier-compensation.service'
import { IDeliveryAmountsCalculationsResult } from './interfaces/IDeliveryAmountsCalculationsResult'
import { DeliveryRepository } from 'src/persistence/repositories/delivery.repository'
import { DeliveryQuoteRepository } from 'src/persistence/repositories/delivery-quote.repository'
import { roundMoney } from 'src/core/utils/money'
import { normalPayOf, riderPayOf, weatherFeeFor } from 'src/domains/delivery-quote/rider-pay'
import { WeatherSupplementRepository } from 'src/persistence/repositories/weather-supplement.repository'

interface DeliveryQuoteAmountResultWithFeePercentage extends DeliveryQuoteAmountResult {
  feePercentage: number
  // Spec 0112: 0, 0 and null when the harsh weather supplement was off.
  weatherPercent: number
  weatherFee: number
  weatherSupplementId: string | null
}

@Injectable()
export class DeliveryCalculationService implements IDeliveryCalculationService {
  private readonly logger = new Logger(DeliveryCalculationService.name)

  constructor(
    private readonly configDomainService: ConfigDomainService,
    private readonly deliveryRepository: DeliveryRepository,
    private readonly deliveryQuoteRepository: DeliveryQuoteRepository,
    private readonly geoCalculationService: GeoCalculationService,
    private readonly quoteCalculationService: QuoteCalculationService,
    private readonly courierCompensationService: CourierCompensationService,
    private readonly deliveryDurationCalculationModule: DeliveryDurationCalculationService,
    private readonly weatherSupplementRepository: WeatherSupplementRepository
  ) {}

  async calculateDeliveryQuoteDistance(input: IDeliveryCalculationsInput) {
    const { pickupLocation, dropoffLocation } = input

    return Promise.resolve(
      this.geoCalculationService.calculateDistance({
        fromLocation: pickupLocation,
        toLocation: dropoffLocation,
      })
    )
  }

  async calculateDeliveryQuoteAmount(
    input: IDeliveryCalculationsInput
  ): Promise<DeliveryQuoteAmountResultWithFeePercentage> {
    const { pickupLocation, dropoffLocation, pickupReadyAt } = input

    const quote = await this.quoteCalculationService.calculateDeliveryQuote({
      pickupLocation: pickupLocation,
      dropoffLocation: dropoffLocation,
      pickupReadyAt: pickupReadyAt,
    })

    // Spec 0001: the customer price is built from the two parts the rider is paid, plus the
    // co-op fee, added once on top. The price services' own totals are not used here.
    const { baseFee, distanceFee } = quote
    const normalPay = normalPayOf({ baseFee, distanceFee })

    // Spec 0112 (AC-9, AC-10): this read decides, once, whether the order has the harsh weather supplement. A read that
    // fails throws on, so no price is given rather than one that quietly leaves it out.
    const supplement = await this.weatherSupplementRepository.findOn(new Date())
    const weatherPercent = supplement?.percent ?? 0
    const weatherFee = weatherFeeFor({ baseFee, distanceFee }, weatherPercent)

    const feePercentage = await this.configDomainService.instanceConfig.getFeePercentageAmount()
    // The co-op takes nothing from the supplement: its percentage is worked out on the normal pay.
    const coopFee = this.calculateCoopFee(normalPay, feePercentage)
    const customerPrice = riderPayOf({ baseFee, distanceFee, weatherFee }) + coopFee

    return {
      quoteRangeFrom: customerPrice,
      quoteRangeTo: customerPrice,
      baseFee,
      distanceFee,
      weatherPercent,
      weatherFee,
      weatherSupplementId: supplement?.id ?? null,
      feePercentage: feePercentage,
    }
  }

  async calculateDeliveryAmountsForMatchedCourier(
    input: IDeliveryAmountsCalculationsInput
  ): Promise<IDeliveryAmountsCalculationsResult> {
    const { deliveryId } = input

    const delivery = await this.deliveryRepository.findById(deliveryId)

    if (!delivery) {
      this.logger.error(`Delivery not found: ${deliveryId}`)
      throw new BadRequestException('Delivery not found')
    }

    const courierId = input.courierId ?? delivery.matchedCourierId
    if (!courierId) {
      this.logger.error(`Delivery has no matched courier: ${deliveryId}`)
      throw new BadRequestException('Delivery not found')
    }

    // The rider's pay: the quote's base fee, distance fee and harsh weather supplement, with no fee inside it.
    const courierCompensation = await this.courierCompensationService.calculateCourierCompensationForDelivery({
      courierId,
      deliveryId: deliveryId,
    })

    // Everything else comes from the stored quote too, never from today's settings, so a fee %
    // changed after the quote was made cannot change what this delivery costs or pays.
    const quote = await this.deliveryQuoteRepository.findById(delivery.deliveryQuoteId)
    if (!quote) {
      this.logger.error(`Delivery quote not found: ${delivery.deliveryQuoteId}`)
      throw new BadRequestException('Delivery quote not found')
    }

    // Spec 0047 (cross check 4): a leg made by a split has a copied quote with customer price 0. The rider's
    // pay is unchanged; the customer pays nothing more and the co-op takes no fee, so the fee is 0 rather
    // than the negative number the line below would give.
    if (quote.source === EnumQuoteSource.SPLIT) {
      return { deliveryId, totalCompensation: courierCompensation, totalCost: 0, fee: 0, feePercentage: 0 }
    }

    return {
      deliveryId: deliveryId,
      totalCompensation: courierCompensation,
      totalCost: quote.quoteRangeFrom,
      fee: quote.quoteRangeFrom - riderPayOf(quote),
      feePercentage: quote.feePercentage,
    }
  }

  async calculateDeliveryQuoteExpiration(input: IDeliveryCalculationsInput) {
    const quoteExpirationMinutes = await this.configDomainService.instanceConfig.getQuoteExpirationMinutes()

    if (!quoteExpirationMinutes) {
      throw new BadRequestException('Missing quote expiration minutes configuration')
    }

    return Promise.resolve(addMinutes(new Date(), quoteExpirationMinutes))
  }

  async calculateDeliveryQuoteDeliveryDuration(input: IDeliveryCalculationsInput) {
    const { pickupLocation, dropoffLocation } = input

    return Promise.resolve(
      this.deliveryDurationCalculationModule.calculateDeliveryDuration({
        pickupLocation: pickupLocation,
        dropoffLocation: dropoffLocation,
      })
    )
  }

  async calculateDeliveryQuoteDeliveryPickupDuration(input: IDeliveryCalculationsInput) {
    const { pickupLocation, dropoffLocation } = input

    return Promise.resolve(
      this.deliveryDurationCalculationModule.calculateDeliveryDuration({
        pickupLocation: pickupLocation,
        dropoffLocation: dropoffLocation,
      })
    )
  }

  async calculateDropoffEta(input: IDeliveryQuoteDropoffEtaCalculationInput) {
    const { pickupReadyAt, duration } = input

    if (!pickupReadyAt || !duration) {
      this.logger.warn('pickupReadyAt and duration are required to calculate dropoff')
      return null
    }

    const dropoffEta = new Date(new Date(pickupReadyAt).getTime() + duration * 60000)

    return Promise.resolve(dropoffEta)
  }

  // The co-op's share, in whole cents, charged to the customer on top of the rider's pay.
  // Worked example from spec 0001: rider pay 307 at 10% gives round(30.7) = 31.
  private calculateCoopFee(riderPay: number, feePercentage: number): number {
    if (riderPay <= 0 || feePercentage <= 0) {
      return 0
    }

    return roundMoney((riderPay * feePercentage) / 100)
  }
}

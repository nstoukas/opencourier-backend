import { EnumCourierMatcherType } from 'src/shared-types/courier-matching'
import { DispatchStopRepository } from 'src/persistence/repositories/dispatch-stop.repository'
import { stoppedSentence } from 'src/domains/dispatch-stop/dispatch-stop-time'
import { CodedSentence } from 'src/localization/coded-sentence'
import { Injectable, Logger } from '@nestjs/common'
import { DeliveryQuoteDomainService } from 'src/domains/delivery-quote/delivery-quote.domain.service'
import { LocationDomainService } from 'src/domains/location/location.domain.service'
import { PartnerDomainService } from 'src/domains/partner/partner.domain.service'
import { partnerAvailabilitySentence } from 'src/domains/partner/partner-availability'
import { NotFoundException } from 'src/errors'
import { CourierMatcherService } from 'src/services/courier-matcher/courier-matcher.service'
import { DeliverQuoteCreatePartnerInput } from './queries/delivery-quote-create.partner.input'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { GeoPosition } from 'src/shared-types'
import { isPositionInRegion } from 'src/utils/geoJsonUtils'

export enum DeliveryQuoteCreationFailureReason {
  PARTNER_NOT_ACCEPTING = 'PARTNER_NOT_ACCEPTING',
  NO_AVAILABLE_COURIERS = 'NO_AVAILABLE_COURIERS',
  OUTSIDE_SERVICE_AREA = 'OUTSIDE_SERVICE_AREA',
  // Dispatch is stopped for heat or a storm (spec 0014); failureMessage says until when.
  DISPATCH_STOPPED = 'DISPATCH_STOPPED',
}

type DeliveryQuoteCreationResult = {
  deliveryQuote: Awaited<ReturnType<DeliveryQuoteDomainService['create']>> | null
  failureReason?: DeliveryQuoteCreationFailureReason
  // The sentence the restaurant reads, when the reason carries one (DISPATCH_STOPPED).
  failureMessage?: string
  // The same sentence as a code with values (spec 0054, AC-6), for the refusal the controller throws.
  failureSentence?: CodedSentence
}

@Injectable()
export class DeliveryQuotePartnerRestApiService {
  private readonly logger = new Logger(DeliveryQuotePartnerRestApiService.name)
  constructor(
    private deliveryQuoteDomainService: DeliveryQuoteDomainService,
    private partnerDomainService: PartnerDomainService,
    private locationDomainService: LocationDomainService,
    private courierMatcherService: CourierMatcherService,
    private configDomainService: ConfigDomainService,
    private dispatchStopRepository: DispatchStopRepository
  ) {}

  // Row 290: only the restaurant's own quote. The owner is part of the search itself, so another restaurant's quote is
  // simply not found and answers the same 404 as an id that does not exist.
  async getByIdOrThrow(deliveryQuoteId: string, partnerId: string) {
    const deliveryQuote = await this.deliveryQuoteDomainService.getByIdOrThrow(deliveryQuoteId, { partnerId })

    return deliveryQuote
  }

  async create(partnerId: string, input: DeliverQuoteCreatePartnerInput): Promise<DeliveryQuoteCreationResult> {
    const partner = await this.partnerDomainService.getById(partnerId)

    if (!partner) {
      throw new NotFoundException('Partner not found')
    }

    // Spec 0029, AC-4: this restaurant's own state comes before the stop below.
    const now = new Date()
    const refusal = partnerAvailabilitySentence(partner, now)
    if (refusal) {
      return {
        deliveryQuote: null,
        failureReason: DeliveryQuoteCreationFailureReason.PARTNER_NOT_ACCEPTING,
        failureMessage: refusal.message,
        failureSentence: refusal,
      }
    }

    // Spec 0014, AC-6: no delivery is ordered while dispatch is stopped; the restaurant is told until when.
    const stop = await this.dispatchStopRepository.findOn(now)
    if (stop) {
      const stopped = stoppedSentence('RESTAURANT', stop, now)
      return {
        deliveryQuote: null,
        failureReason: DeliveryQuoteCreationFailureReason.DISPATCH_STOPPED,
        failureMessage: stopped.message,
        failureSentence: stopped,
      }
    }

    const pickupLocation = await this.locationDomainService.findOrCreate({
      ...input.pickupAddress,
      latitude: input.pickupLatitude,
      longitude: input.pickupLongitude,
    })
    const dropoffLocation = await this.locationDomainService.findOrCreate({
      ...input.dropoffAddress,
      latitude: input.dropoffLatitude,
      longitude: input.dropoffLongitude,
    })

    const [pickupInServiceArea, dropoffInServiceArea] = await Promise.all([
      this.isInsideConfiguredServiceArea({
        latitude: pickupLocation.latitude,
        longitude: pickupLocation.longitude,
      }),
      this.isInsideConfiguredServiceArea({
        latitude: dropoffLocation.latitude,
        longitude: dropoffLocation.longitude,
      }),
    ])

    if (!pickupInServiceArea || !dropoffInServiceArea) {
      return {
        deliveryQuote: null,
        failureReason: DeliveryQuoteCreationFailureReason.OUTSIDE_SERVICE_AREA,
      }
    }

    const result = await this.courierMatcherService.findCourierForDelivery(
      {
        pickupLocation: {
          latitude: pickupLocation.latitude,
          longitude: pickupLocation.longitude,
        },
        dropoffLocation: {
          latitude: dropoffLocation.latitude,
          longitude: dropoffLocation.longitude,
        },
        rejectedCourierIds: [],
      },
      // Review fix (spec 0044): a quote only asks whether anyone is free, so it uses the plain nearest
      // matcher whatever the co-op chose; the fairness matcher's figures and road table are for offers.
      EnumCourierMatcherType.NEAREST_COURIER
    )

    if (!result) {
      return {
        deliveryQuote: null,
        failureReason: DeliveryQuoteCreationFailureReason.NO_AVAILABLE_COURIERS,
      }
    }

    const deliveryQuote = await this.deliveryQuoteDomainService.create(pickupLocation, dropoffLocation, partner, {
      pickupPhoneNumber: input.pickupPhoneNumber,
      dropoffPhoneNumber: input.dropoffPhoneNumber,
      pickupReadyAt: input.pickupReadyAt,
      pickupDeadlineAt: input.pickupDeadlineAt,
      dropoffReadyAt: input.dropoffReadyAt,
      dropoffDeadlineAt: input.dropoffDeadlineAt,
      orderTotalValue: input.orderTotalValue,
    })

    return {
      deliveryQuote,
    }
  }

  private async isInsideConfiguredServiceArea(position: GeoPosition): Promise<boolean> {
    const details = await this.configDomainService.instanceConfig.getDetails()
    return isPositionInRegion(details.region, position, (type) =>
      this.logger.warn(`Unsupported region type in instance config: ${type}`)
    )
  }
}

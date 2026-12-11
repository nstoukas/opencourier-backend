import { OfferReasonInput } from 'src/domains/matching/offer-reason'
import { positionMaxAgeOrOff } from 'src/domains/config/position-max-age'
import { errorSummaryForLog } from 'src/utils/errorForLog'
import { Injectable, Logger } from '@nestjs/common'
import { CourierDomainService } from 'src/domains/courier/courier.domain.service'
import { LocationDomainService } from 'src/domains/location/location.domain.service'
import { CourierMatcherService } from '../courier-matcher/courier-matcher.service'
import { CacheService } from '../cache/cache.service'
import { excludedCourierIds } from './excluded-couriers'
import { DeliveryEventRepository } from 'src/persistence/repositories/delivery-event.repository'
import { DeliveryNotFoundException, DeliveryOfferAlreadyMatchedException } from 'src/errors'
import { DeliveryRepository } from 'src/persistence/repositories/delivery.repository'
import { CourierRepository } from 'src/persistence/repositories/courier.repository'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'

// What one matching found: the rider, the delivery, its pickup, the road time when the matcher worked
// it out (spec 0031), and why this rider (spec 0044, saved with the OFFERED event).
export interface CourierMatch {
  courier: Awaited<ReturnType<CourierDomainService['getByIdOrThrow']>>
  delivery: Awaited<ReturnType<DeliveryRepository['findByIdOrThrow']>>
  pickupLocation: Awaited<ReturnType<LocationDomainService['getByIdOrThrow']>>
  travelSeconds?: number | null
  reason?: OfferReasonInput
}

@Injectable()
export class DeliveryMatchingService {
  private readonly logger = new Logger(DeliveryMatchingService.name)
  constructor(
    private readonly courierDomainService: CourierDomainService,
    private readonly locationDomainService: LocationDomainService,
    private readonly courierMatcherService: CourierMatcherService,
    private readonly deliveryRepository: DeliveryRepository,
    private readonly cacheService: CacheService,
    private readonly courierRepository: CourierRepository,
    private readonly configDomainService: ConfigDomainService,
    // Spec 0069: the trail of withdrawn offers, read with the skip list (excludedCourierIds).
    private readonly deliveryEventRepository: DeliveryEventRepository
  ) {}

  // Spec 0066 (row 209, AC-3, AC-4): how many riders in range were left out of this delivery's matching only because
  // their last position is too old: the same free rider filters the matchers use (its pickup, the co-op's distance, its
  // skip list, its box units, its other legs). A count, never who (value 5). 0 when the check is off. Never throws: a
  // count that cannot be read is 0, and the offer or the record goes on without it.
  async countLeftOutForPosition(deliveryId: string): Promise<number> {
    try {
      const config = this.configDomainService.instanceConfig
      const positionMaxAgeMinutes = await positionMaxAgeOrOff(config, this.logger)
      if (positionMaxAgeMinutes <= 0) return 0
      const delivery = await this.deliveryRepository.findByIdOrThrow(deliveryId)
      const pickupLocation = await this.locationDomainService.getByIdOrThrow(delivery.pickupLocationId)
      return await this.courierRepository.countLeftOutForPosition({
        location: { latitude: pickupLocation.latitude, longitude: pickupLocation.longitude },
        maxDistanceInKM: await config.getMaxAssignmentDistanceInKM(),
        excludeCourierIds: (await this.excludedCourierIds(deliveryId)).all,
        boxUnits: delivery.boxUnits,
        siblingOfDeliveryId: deliveryId,
        positionMaxAgeMinutes,
      })
    } catch (error) {
      this.logger.warn(`Could not count riders left out for an old position on ${deliveryId}: ${errorSummaryForLog(error)}`)
      return 0
    }
  }

  // Finds the courier the configured matcher picks for this delivery, skipping everyone on its
  // skip list, and writes nothing. Returns undefined when nobody is free.
  async findCourierForDelivery(deliveryId: string): Promise<CourierMatch | undefined> {
    this.logger.log(`Matching Delivery ${deliveryId} to courier`)

    const delivery = await this.deliveryRepository.findByIdOrThrow(deliveryId)
    if (!delivery.partnerId) {
      this.logger.error(`Delivery ${delivery.id} not found`)
      throw new DeliveryNotFoundException(`Delivery ${deliveryId} not found`)
    }

    if (delivery.courierId) {
      this.logger.log(`Delivery ${deliveryId} already matched to courier ${delivery.courierId}`)
      throw new DeliveryOfferAlreadyMatchedException(
        `Delivery ${deliveryId} already matched to courier ${delivery.courierId}`
      )
    }

    const matchedCourierId = delivery.matchedCourierId

    if (matchedCourierId) {
      this.logger.log(`Delivery ${deliveryId} is already offered to ${matchedCourierId}`)
      throw new DeliveryOfferAlreadyMatchedException(`Delivery ${deliveryId} is already offered to ${matchedCourierId}`)
    }

    const pickupLocation = await this.locationDomainService.getByIdOrThrow(delivery.pickupLocationId)
    const dropoffLocation = await this.locationDomainService.getByIdOrThrow(delivery.dropoffLocationId)

    // Spec 0069 (AC-1): the skip list and every rider an admin withdrew this delivery from.
    const excluded = await this.excludedCourierIds(delivery.id)
    const result = await this.courierMatcherService.findCourierForDelivery({
      deliveryId: delivery.id,
      pickupLocation: {
        latitude: pickupLocation.latitude,
        longitude: pickupLocation.longitude,
      },
      dropoffLocation: {
        latitude: dropoffLocation.latitude,
        longitude: dropoffLocation.longitude,
      },
      rejectedCourierIds: excluded.all,
      withdrawnCourierIds: excluded.withdrawn,
      boxUnits: delivery.boxUnits,
    })

    if (!result) {
      this.logger.debug(`No courier found for delivery ${delivery.id}`)
      return
    }

    const courier = await this.courierDomainService.getByIdOrThrow(result.courierId)
    // The rider's id, never their name (row 95 review): a log line names records, not people.
    this.logger.log(`Matched courier: ${courier.id}`)

    return {
      courier,
      delivery,
      // Spec 0031: what the due check reads; the nearest matcher already worked out the road time.
      pickupLocation,
      // undefined: this matcher did not work out a road time. null: it tried and could not.
      travelSeconds: result.travelSeconds,
      // Spec 0044 (AC-6): why the matcher chose this rider, saved with the OFFERED event.
      reason: result.reason,
    }
  }

  // Row 148: the skip list holds only the couriers whose own skip time has not ended yet. Spec 0069: plus every rider an
  // admin withdrew the delivery from, for good.
  async excludedCourierIds(deliveryId: string) {
    return excludedCourierIds(this.cacheService, this.deliveryEventRepository, deliveryId, this.logger)
  }
}

import { DeliveryCourierDto } from './delivery.courier.dto'
import { ApiProperty } from '@nestjs/swagger'
import { LocationCourierDto } from 'src/rest-api/location/courier/dto/location.courier.dto'
import { NewDeliveryCourier } from '../types/new-delivery.courier.type'
import { OfferTrip } from 'src/domains/delivery/offer-trip'

// Spec 0019 (AC-1): the ride an offer means, for the offer card. Display only.
export class OfferTripCourierDto implements OfferTrip {
  @ApiProperty({ type: Number, nullable: true, description: 'Road metres from the rider to the restaurant' })
  toPickupMetres: number | null

  @ApiProperty({ type: Number, nullable: true, description: 'Road metres from the restaurant to the customer' })
  toDropoffMetres: number | null

  @ApiProperty({ type: Number, nullable: true, description: 'The whole ride in minutes, when both legs are known' })
  minutes: number | null
}

export class NewDeliveryCourierDto extends DeliveryCourierDto {
  @ApiProperty({ type: LocationCourierDto })
  pickupLocation: LocationCourierDto

  @ApiProperty({ type: LocationCourierDto })
  dropoffLocation: LocationCourierDto

  @ApiProperty({ type: OfferTripCourierDto })
  offerTrip: OfferTripCourierDto

  // The same area the offer push shows (spec 0019, AC-3): since spec 0072 the neighbourhood, else the co-op's town,
  // in the rider's language, worked out by the controller with dropoffAreaFor; '' when there is neither.
  @ApiProperty({ type: String })
  dropoffArea: string

  constructor(data: NewDeliveryCourier, offerTrip: OfferTrip, dropoffArea: string) {
    super(data)

    this.pickupLocation = new LocationCourierDto(data.pickupLocation)
    this.dropoffLocation = new LocationCourierDto(data.dropoffLocation)
    this.offerTrip = {
      toPickupMetres: offerTrip.toPickupMetres,
      toDropoffMetres: offerTrip.toDropoffMetres,
      minutes: offerTrip.minutes,
    }
    this.dropoffArea = dropoffArea
  }
}

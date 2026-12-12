import { ApiProperty } from '@nestjs/swagger'
import { IsOptional, ValidateNested } from 'class-validator'
import { Expose, Type } from 'class-transformer'
import { PaginationDto } from '../../../../core/dtos/PaginationDto'
import { NewDeliveryCourierDto } from './new-delivery.courier.dto'
import { NewDeliveryCourier } from '../types/new-delivery.courier.type'
import { OfferTrip, UNKNOWN_OFFER_TRIP } from 'src/domains/delivery/offer-trip'

export class NewDeliveriesCourierPaginatedDto {
  @ApiProperty({
    required: true,
    type: () => [NewDeliveryCourierDto],
  })
  @ValidateNested({ each: true })
  @Type(() => NewDeliveryCourierDto)
  @Expose()
  data: NewDeliveryCourierDto[]

  @ApiProperty({
    required: false,
    type: () => PaginationDto,
  })
  @ValidateNested()
  @Type(() => PaginationDto)
  @IsOptional()
  @Expose()
  pagination?: PaginationDto

  // The server's clock when this list was built (spec 0002, AC-9). The phone counts an offer down
  // from offerExpiresAt minus this, so a phone clock that is wrong cannot move the deadline.
  @ApiProperty({ type: Date })
  @Expose()
  serverNow: Date

  // `offerTrips` (spec 0019) and `dropoffAreas` (spec 0072) line up with `data`, one per offer.
  constructor(
    data: { data: NewDeliveryCourier[]; pagination?: PaginationDto },
    offerTrips: OfferTrip[],
    dropoffAreas: string[]
  ) {
    this.data = data.data.map(
      (order, index) => new NewDeliveryCourierDto(order, offerTrips[index] ?? UNKNOWN_OFFER_TRIP, dropoffAreas[index] ?? '')
    )
    this.pagination = data.pagination
    this.serverNow = new Date()
  }
}

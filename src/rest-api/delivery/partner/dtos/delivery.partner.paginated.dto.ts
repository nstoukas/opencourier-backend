import { ApiProperty } from '@nestjs/swagger'
import { IsOptional, ValidateNested } from 'class-validator'
import { Expose, Type } from 'class-transformer'
import { PaginationDto } from '../../../../core/dtos/PaginationDto'
import { PaginatedResult } from 'src/core/models/Pagination'
import { DeliveryPartnerDto } from './delivery.partner.dto'
import { DeliveryEntity } from 'src/domains/delivery/entities/delivery.entity'
import { LocationEntity } from 'src/domains/location/entities/location.entity'

// The list's rows are read with their locations. `&` joins two types: a delivery that may also carry its drop off.
type ListedDelivery = DeliveryEntity & { dropoffLocation?: LocationEntity | null }

// Spec 0097 (AC-5): how many orders the search finds in each tab, or all of them without a search.
export class PartnerDeliveryCountsDto {
  @ApiProperty({ required: true, type: Number })
  @Expose()
  open: number

  @ApiProperty({ required: true, type: Number })
  @Expose()
  ended: number
}

export class DeliveryPartnerPaginatedDto implements PaginatedResult<DeliveryPartnerDto> {
  @ApiProperty({
    required: true,
    type: () => [DeliveryPartnerDto],
  })
  @ValidateNested({ each: true })
  @Type(() => DeliveryPartnerDto)
  @Expose()
  data: DeliveryPartnerDto[]

  @ApiProperty({
    required: false,
    type: () => PaginationDto,
  })
  @ValidateNested()
  @Type(() => PaginationDto)
  @IsOptional()
  @Expose()
  pagination?: PaginationDto

  // Spec 0017: how many days back the list reaches for ended orders (open ones always show).
  @ApiProperty({ required: true, type: Number })
  @Expose()
  historyDays: number

  // Only when the list was asked for a tab or a search.
  @ApiProperty({ required: false, type: () => PartnerDeliveryCountsDto })
  @Type(() => PartnerDeliveryCountsDto)
  @IsOptional()
  @Expose()
  counts?: PartnerDeliveryCountsDto

  constructor(
    data: { data: ListedDelivery[]; pagination?: PaginationDto },
    historyDays: number,
    counts?: PartnerDeliveryCountsDto
  ) {
    // Row 325: who each order is for, the same drop off as the order's own page (GET /deliveries/:id).
    this.data = data.data.map(
      (delivery) =>
        new DeliveryPartnerDto(delivery, { courierWithSettings: null, dropoffLocation: delivery.dropoffLocation })
    )
    this.pagination = data.pagination
    this.historyDays = historyDays
    if (counts) this.counts = counts
  }
}

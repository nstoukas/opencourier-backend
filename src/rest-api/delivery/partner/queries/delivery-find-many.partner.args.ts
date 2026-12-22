import { ApiProperty } from '@nestjs/swagger'
import { IsInt, IsOptional, Max, Min } from 'class-validator'

// Row 325 review: each row carries a customer's phone, door and point, so one answer never holds the whole history.
export const PARTNER_DELIVERY_PAGE_SIZE_DEFAULT = 10
export const PARTNER_DELIVERY_PAGE_SIZE_MAX = 100

export class DeliveryFindManyPartnerArgs {
  @ApiProperty({
    required: false,
    type: Number,
  })
  @IsInt()
  @IsOptional()
  page?: number

  @ApiProperty({
    required: false,
    type: Number,
    minimum: 1,
    maximum: PARTNER_DELIVERY_PAGE_SIZE_MAX,
    default: PARTNER_DELIVERY_PAGE_SIZE_DEFAULT,
  })
  @IsInt()
  // Without this, 0 would switch paging off and send every row, and a negative number would pass the limit below.
  @Min(1)
  @Max(PARTNER_DELIVERY_PAGE_SIZE_MAX)
  @IsOptional()
  perPage?: number
}

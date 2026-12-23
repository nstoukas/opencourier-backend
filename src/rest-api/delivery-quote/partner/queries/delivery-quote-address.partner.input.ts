import { ApiProperty } from '@nestjs/swagger'
import { DeliveryAddress } from 'src/shared-types/index'
import { EnumCountryCode } from '@prisma/types'
import { IsEnum, IsOptional, IsString } from 'class-validator'
import { StreetAsList } from 'src/decorators/streetAsList.decorator'

export class DeliveryQuoteAddressInput implements DeliveryAddress {
  @ApiProperty({
    required: false,
    oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }],
    description:
      'The street, as text or as a list of texts (joined with commas), 255 characters at most. Left out, empty or only spaces: no street. The house number may be in it, or in houseNumber.',
    example: ['Κοραή'],
  })
  @StreetAsList()
  @IsOptional()
  streetAddress?: string[]

  @ApiProperty({
    required: true,
    type: String,
  })
  @IsString()
  city: string

  @ApiProperty({
    required: true,
    type: String,
  })
  @IsString()
  state: string

  @ApiProperty({
    required: true,
    type: String,
  })
  @IsString()
  zipCode: string

  @ApiProperty({
    required: true,
    enum: EnumCountryCode,
  })
  @IsEnum(EnumCountryCode)
  countryCode: EnumCountryCode

  @ApiProperty({
    required: false,
    type: String,
  })
  @IsString()
  @IsOptional()
  houseNumber?: string
}

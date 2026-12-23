import { ApiProperty } from '@nestjs/swagger'
import { DeliveryAddress } from 'src/shared-types/index'
import { EnumCountryCode } from '@prisma/types'
import { IsEnum, IsOptional, IsString } from 'class-validator'
import { RefuseIfNotSentAsString } from 'src/decorators/refuseIfNotSentAsString.decorator'
import { StreetAsList } from 'src/decorators/streetAsList.decorator'

export class DeliveryAddressInput implements DeliveryAddress {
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
  // Row 202: only JSON text; the global pipe would turn a number into text (a zip code's leading 0 lost). The guard lets a
  // left out value through (@IsString decides if it was required). The partner create builds this object without
  // checking it (no @ValidateNested), so there the guard is the only check, and null passes as it did before.
  @RefuseIfNotSentAsString({ allowNull: true })
  @IsString()
  city: string

  @ApiProperty({
    required: true,
    type: String,
  })
  @RefuseIfNotSentAsString({ allowNull: true })
  @IsString()
  state: string

  @ApiProperty({
    required: true,
    type: String,
  })
  @RefuseIfNotSentAsString({ allowNull: true })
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
  @RefuseIfNotSentAsString({ allowNull: true })
  @IsString()
  @IsOptional()
  houseNumber?: string
}

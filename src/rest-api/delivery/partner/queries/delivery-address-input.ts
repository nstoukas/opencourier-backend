import { ApiProperty } from '@nestjs/swagger'
import { DeliveryAddress } from 'src/shared-types/index'
import { EnumCountryCode } from '@prisma/types'
import { IsEnum, IsOptional, IsString } from 'class-validator'
import { RefuseIfNotSentAsString } from 'src/decorators/refuseIfNotSentAsString.decorator'

export class DeliveryAddressInput implements DeliveryAddress {
  @ApiProperty({
    required: true,
    type: String,
  })
  @IsString()
  streetAddress: string[]

  @ApiProperty({
    required: true,
    type: String,
  })
  // Row 202: only JSON text; the global pipe would turn a number into text (a zip code's leading 0 lost). Left
  // out passes, and a field that takes null today still does (allowNull).
  @RefuseIfNotSentAsString()
  @IsString()
  city: string

  @ApiProperty({
    required: true,
    type: String,
  })
  @RefuseIfNotSentAsString()
  @IsString()
  state: string

  @ApiProperty({
    required: true,
    type: String,
  })
  @RefuseIfNotSentAsString()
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

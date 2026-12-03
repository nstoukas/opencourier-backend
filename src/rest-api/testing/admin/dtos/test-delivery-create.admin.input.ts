import { ApiProperty } from '@nestjs/swagger'
import { IsDate, IsEnum, IsInt, IsNumber, IsOptional, IsString, Max, Min, ValidateNested } from 'class-validator'
import { EnumDeliverableAction, EnumUndeliverableAction } from '@prisma/types'
import { Type } from 'class-transformer'
import { DeliveryAddressInput } from 'src/rest-api/delivery/partner/queries/delivery-address-input'
import { DeliveryVerificationInput } from 'src/rest-api/delivery/partner/queries/delivery-verification.input'
import { RefuseIfNotSentAsNumber } from 'src/decorators/refuseIfNotSentAsNumber.decorator'
import { RefuseIfNotSentAsString } from 'src/decorators/refuseIfNotSentAsString.decorator'
import { ORDER_TOTAL_CENTS_CEILING } from 'src/domains/delivery/partner-edit'

export class TestDeliveryCreateAdminInput {
  @ApiProperty({
    required: false,
    type: String,
  })
  // Row 202: only JSON text; the global pipe would turn a number into text (a phone's + and leading 0 lost). The guard
  // lets a left out value through (@IsString decides if it was required), and a field that takes null today still does
  // (allowNull).
  @RefuseIfNotSentAsString({ allowNull: true })
  @IsString()
  @IsOptional()
  courierToMatchTo?: string

  @ApiProperty({
    required: false,
    type: String,
  })
  @RefuseIfNotSentAsString({ allowNull: true })
  @IsString()
  @IsOptional()
  quoteId?: string

  @ApiProperty({
    required: true,
    type: String,
  })
  @RefuseIfNotSentAsString()
  @IsString()
  partnerId: string

  @ApiProperty({
    required: true,
    type: String,
  })
  @RefuseIfNotSentAsString()
  @IsString()
  pickupName: string

  @ApiProperty({
    required: true,
    type: DeliveryAddressInput,
  })
  @Type(() => DeliveryAddressInput)
  @ValidateNested()
  pickupAddress: DeliveryAddressInput

  @ApiProperty({
    required: true,
    type: String,
  })
  @RefuseIfNotSentAsString()
  @IsString()
  pickupPhoneNumber: string

  @ApiProperty({
    required: true,
    type: String,
  })
  @RefuseIfNotSentAsString()
  @IsString()
  dropoffName: string

  @ApiProperty({
    required: true,
    type: DeliveryAddressInput,
  })
  @Type(() => DeliveryAddressInput)
  @ValidateNested()
  dropoffAddress: DeliveryAddressInput

  @ApiProperty({
    required: true,
    type: String,
  })
  @RefuseIfNotSentAsString()
  @IsString()
  dropoffPhoneNumber: string

  @ApiProperty({
    required: true,
    type: String,
  })
  @RefuseIfNotSentAsString()
  @IsString()
  pickupBusinessName: string

  @ApiProperty({
    required: true,
    type: Number,
  })
  @IsNumber()
  pickupLatitude: number

  @ApiProperty({
    required: true,
    type: Number,
  })
  @IsNumber()
  pickupLongitude: number

  @ApiProperty({
    required: true,
    type: String,
  })
  // Row 199: only JSON text; the global pipe would turn the number 5 into the text "5" before @IsString() looks.
  @RefuseIfNotSentAsString()
  @IsString()
  pickupNotes: string

  @ApiProperty({
    required: true,
    type: DeliveryVerificationInput,
  })
  @ValidateNested()
  @Type(() => DeliveryVerificationInput)
  pickupVerification: DeliveryVerificationInput

  @ApiProperty({
    required: true,
    type: String,
  })
  @RefuseIfNotSentAsString()
  @IsString()
  dropoffBusinessName: string

  @ApiProperty({
    required: true,
    type: Number,
  })
  @IsNumber()
  dropoffLatitude: number

  @ApiProperty({
    required: true,
    type: Number,
  })
  @IsNumber()
  dropoffLongitude: number

  @ApiProperty({
    required: true,
    enum: EnumDeliverableAction,
  })
  @IsEnum(EnumDeliverableAction)
  deliverableAction: EnumDeliverableAction

  @ApiProperty({
    required: true,
    enum: EnumUndeliverableAction,
  })
  @IsEnum(EnumUndeliverableAction)
  undeliverableAction: EnumUndeliverableAction

  @ApiProperty({
    required: true,
    type: String,
  })
  // Row 199: only JSON text; the global pipe would turn the number 5 into the text "5" before @IsString() looks.
  @RefuseIfNotSentAsString()
  @IsString()
  orderReference: string

  @ApiProperty({
    required: true,
    type: Number,
    minimum: 0,
    maximum: ORDER_TOTAL_CENTS_CEILING,
    description: 'The order total in whole cents, sent as a JSON number (text, such as "1250", is refused).',
  })
  // Row 197: the same four checks row 177 gave the partner routes. A JSON number only: without this the pipe reads
  // "" and false as 0 and true as 1.
  @RefuseIfNotSentAsNumber()
  // Whole cents: the column is a whole number, so 12.5 would otherwise fail at the write with a 500.
  @IsInt()
  @Min(0)
  // The column's limit, so a huge total answers 400, not a 500 at the write.
  @Max(ORDER_TOTAL_CENTS_CEILING)
  orderTotalValue: number

  @ApiProperty({
    required: true,
    type: Date,
  })
  @IsDate()
  pickupReadyAt: Date

  @ApiProperty({
    required: true,
    type: Date,
  })
  @IsDate()
  pickupDeadlineAt: Date

  @ApiProperty({
    required: true,
    type: Date,
  })
  @IsDate()
  dropoffReadyAt: Date

  @ApiProperty({
    required: true,
    type: Date,
  })
  @IsDate()
  dropoffDeadlineAt: Date

  @ApiProperty({
    required: false,
    type: String,
  })
  @IsOptional()
  @RefuseIfNotSentAsString({ allowNull: true })
  @IsString()
  externalId?: string
}

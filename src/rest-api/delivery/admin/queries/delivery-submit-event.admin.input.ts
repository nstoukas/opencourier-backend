import { ApiProperty } from '@nestjs/swagger'
import { EnumDeliveryEventType, EnumCancelledBy } from '@prisma/types'
import { IsEnum, IsString, IsOptional, IsDate, Matches, MaxLength } from 'class-validator'
import { IsBoolean } from 'class-validator'
import { RefuseIfNotSentAsBoolean } from 'src/decorators/refuseIfNotSentAsBoolean.decorator'
import { Transform, Type } from 'class-transformer'
import { BadRequestException } from '@nestjs/common'

export class DeliverySubmitEventAdminInput {
  @ApiProperty({
    required: true,
    type: String,
  })
  @IsString()
  deliveryId: string

  @ApiProperty({
    required: true,
    enum: EnumDeliveryEventType,
  })
  @IsEnum(EnumDeliveryEventType)
  eventType: EnumDeliveryEventType

  @ApiProperty({
    required: false,
    nullable: true,
    type: String,
    description:
      'When eventType is ACCEPTED, the courier to offer the delivery to (required). Sets status to ASSIGNING_COURIER with matchedCourierId; courier must accept via the courier API.',
  })
  @IsString()
  @IsOptional()
  courierId?: string

  @ApiProperty({
    required: false,
    enum: EnumCancelledBy,
    description: 'Only with eventType CANCELED (spec 0015): who asked for the cancellation. Defaults to COOP.',
  })
  @IsOptional()
  @IsEnum(EnumCancelledBy)
  cancelledBy?: EnumCancelledBy

  // Row 253: why the admin cancelled, in their own words; optional, up to 300 characters after trimming, and only with
  // eventType CANCELED. It goes on the cancel's record untranslated. The same checks as a withdraw's reason: one transform
  // refuses anything not sent as text and trims what was; a NUL or half a surrogate pair is refused (the database cannot
  // store either).
  @ApiProperty({
    required: false,
    type: String,
    description: 'Only with eventType CANCELED: why, in the admin\'s words (optional, up to 300 characters)',
  })
  @IsOptional()
  @IsString()
  @MaxLength(300)
  @Matches(/^(?:[^\u0000\uD800-\uDFFF]|[\uD800-\uDBFF][\uDC00-\uDFFF])*$/, {
    message: 'reason holds a character that cannot be stored',
  })
  @Transform(({ obj, key }) => {
    const sent: unknown = obj[key]
    if (sent === undefined || sent === null) return undefined
    if (typeof sent !== 'string') throw new BadRequestException(`${key} must be sent as text`)
    return sent.trim()
  })
  reason?: string

  @ApiProperty({
    required: false,
    nullable: true,
    type: String,
  })
  @IsDate()
  @IsOptional()
  @Type(() => Date)
  prepareTimeEstimate?: Date | null

  // Spec 0043 (AC-6): the admin confirms giving the order to a rider whose box it would fill past 100
  // units. Without it such an assignment answers 409 with the numbers. "false" sent as text is refused.
  @ApiProperty({ required: false, type: Boolean })
  @IsOptional()
  @IsBoolean()
  @RefuseIfNotSentAsBoolean()
  confirmOverCapacity?: boolean
}

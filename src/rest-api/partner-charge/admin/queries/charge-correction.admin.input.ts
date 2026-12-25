import { BadRequestException } from '@nestjs/common'
import { ApiProperty } from '@nestjs/swagger'
import { EnumCancelledBy } from '@prisma/types'
import { Transform } from 'class-transformer'
import { IsEnum, IsIn, IsNotEmpty, IsString, Matches, MaxLength, ValidateIf } from 'class-validator'
import { RefuseIfNotSentAsString } from 'src/decorators/refuseIfNotSentAsString.decorator'
import { CHARGE_EFFECTS, ChargeEffect } from 'src/domains/partner-billing/charge-correction'

// Spec 0110: what an admin sends to waive a restaurant's charge or put it back.
export class ChargeReasonAdminInput {
  // The admin's own words, required, 1 to 500 characters after trimming. The checks and the single transform are those
  // of `reason` in DeliveryFinishForRiderAdminInput, which says why there is only one transform.
  @ApiProperty({ required: true, type: String, description: "Why, in the admin's words (1 to 500 characters)" })
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  @Matches(/^(?:[^\u0000\uD800-\uDFFF]|[\uD800-\uDBFF][\uDC00-\uDFFF])*$/, {
    message: 'reason holds a character that cannot be stored',
  })
  @Transform(({ obj, key }) => {
    const sent: unknown = obj[key]
    if (sent === undefined) return undefined
    if (typeof sent !== 'string') throw new BadRequestException(`${key} must be sent as text`)
    return sent.trim()
  })
  reason: string
}

// Spec 0110: a correction of who cancelled. `extends`: it has the reason above too, with the same checks.
export class CancellationCorrectionAdminInput extends ChargeReasonAdminInput {
  // Who the page showed; null when nobody was recorded. It must be sent, so a page that forgot it is refused.
  @ApiProperty({ required: true, enum: EnumCancelledBy, nullable: true })
  @RefuseIfNotSentAsString({ allowNull: true })
  @ValidateIf((input: CancellationCorrectionAdminInput) => input.from !== null)
  @IsEnum(EnumCancelledBy)
  from: EnumCancelledBy | null

  @ApiProperty({ required: true, enum: EnumCancelledBy })
  @RefuseIfNotSentAsString()
  @IsEnum(EnumCancelledBy)
  to: EnumCancelledBy

  // What the page said would happen to the charge. If something else would happen now, nothing is written.
  @ApiProperty({ required: true, enum: CHARGE_EFFECTS })
  @RefuseIfNotSentAsString()
  @IsIn(CHARGE_EFFECTS)
  chargeEffect: ChargeEffect
}

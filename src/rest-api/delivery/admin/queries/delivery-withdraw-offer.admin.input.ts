import { BadRequestException } from '@nestjs/common'
import { ApiProperty } from '@nestjs/swagger'
import { Transform } from 'class-transformer'
import { IsBoolean, IsISO8601, IsNotEmpty, IsOptional, IsString, Matches, MaxLength, ValidateIf } from 'class-validator'
import { RefuseIfNotSentAsString } from 'src/decorators/refuseIfNotSentAsString.decorator'
import { RefuseIfNotSentAsBoolean } from 'src/decorators/refuseIfNotSentAsBoolean.decorator'

// Spec 0058: the open offer an admin withdraws, named as the delivery page showed it, so a withdraw never ends an
// offer the admin did not see (AC-6). Checked by Nest's global ValidationPipe before the route runs (400 on failure).
export class DeliveryWithdrawOfferAdminInput {
  // The rider the open offer was made to, as the page showed it (`matchedCourierId`).
  @ApiProperty({ required: true, type: String })
  @IsString()
  @IsNotEmpty()
  @RefuseIfNotSentAsString()
  courierId: string

  // When that offer was made (`offeredAt`), an ISO time; null for an old offer made before offers were timed. It must
  // be sent either way (ValidateIf skips the format checks only for an explicit null).
  @ApiProperty({ required: true, type: String, nullable: true, example: '2026-12-01T18:30:00.000Z' })
  @ValidateIf((input: DeliveryWithdrawOfferAdminInput) => input.offeredAt !== null)
  @IsISO8601({ strict: true })
  @Matches(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:?\d{2})$/, {
    message: 'offeredAt must look like 2026-12-01T18:30:00.000Z',
  })
  @RefuseIfNotSentAsString({ allowNull: true })
  offeredAt: string | null

  // AC-1: why, in the admin's own words; optional, up to 300 characters after trimming. One transform refuses anything
  // not sent as text and trims what was. A NUL or half a surrogate pair is refused (the database cannot store it).
  @ApiProperty({ required: false, type: String, description: 'Why the offer was withdrawn (optional, up to 300)' })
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

  // Spec 0069 (AC-4): also set the rider Offline (a phone that seems dead). Refused with 409 RIDER_HAS_JOB, before anything
  // is written, when the rider holds a job. Left out, the rider's status is untouched.
  @ApiProperty({ required: false, type: Boolean })
  @IsOptional()
  @IsBoolean()
  @RefuseIfNotSentAsBoolean()
  setRiderOffline?: boolean
}

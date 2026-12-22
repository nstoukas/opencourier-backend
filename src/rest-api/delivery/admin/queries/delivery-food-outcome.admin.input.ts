import { ApiProperty } from '@nestjs/swagger'
import { EnumFoodOutcome } from '@prisma/types'
import { Transform } from 'class-transformer'
import { IsEnum, IsIn, IsISO8601, IsNotEmpty, IsOptional, IsString, Matches, MaxLength } from 'class-validator'
import { BadRequestException } from '@nestjs/common'
import { RefuseIfNotSentAsString } from 'src/decorators/refuseIfNotSentAsString.decorator'

// Spec 0081: what an admin sends to record, for the rider, what happened to food cancelled after pickup. Which fields
// go together (the time only with a first Returned) is checked in DeliveryDomainService.recordFoodOutcomeForRider.
export class DeliveryFoodOutcomeAdminInput {
  @ApiProperty({ enum: EnumFoodOutcome, required: true })
  @IsEnum(EnumFoodOutcome)
  // Without it a list with one word, ["RETURNED"], is turned into the word itself and accepted.
  @RefuseIfNotSentAsString()
  outcome: EnumFoodOutcome

  // AC-9: the admin's own words, required, 1 to 500 characters after trimming. The checks and the single transform are
  // those of `reason` in DeliveryFinishForRiderAdminInput, which says why there is only one transform.
  @ApiProperty({
    required: true,
    type: String,
    description: 'What happened, as the admin knows it (1 to 500 characters)',
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  @Matches(/^(?:[^\u0000\uD800-\uDFFF]|[\uD800-\uDBFF][\uDC00-\uDFFF])*$/, {
    message: 'note holds a character that cannot be stored',
  })
  @Transform(({ obj, key }) => {
    const sent: unknown = obj[key]
    if (sent === undefined) return undefined
    if (typeof sent !== 'string') throw new BadRequestException(`${key} must be sent as text`)
    return sent.trim()
  })
  note: string

  // AC-5: when the food came back, with Z or an offset. Kept as text here; the route turns it into a Date.
  @ApiProperty({ required: false, type: String, example: '2026-12-01T18:30:00Z' })
  @IsOptional()
  @IsISO8601({ strict: true })
  @Matches(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:?\d{2})$/, {
    message: 'happenedAt must look like 2026-12-01T18:30:00Z or 2026-12-01T20:30:00+02:00',
  })
  @RefuseIfNotSentAsString()
  happenedAt?: string

  // AC-7: sent only to correct a Not returned to Returned. It names the answer the admin saw on the page.
  @ApiProperty({ required: false, enum: [EnumFoodOutcome.NOT_RETURNED] })
  @IsOptional()
  @IsIn([EnumFoodOutcome.NOT_RETURNED])
  @RefuseIfNotSentAsString()
  replaces?: 'NOT_RETURNED'
}

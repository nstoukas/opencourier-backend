import { ApiProperty } from '@nestjs/swagger'
import { Transform } from 'class-transformer'
import { IsBoolean, IsISO8601, IsNotEmpty, IsOptional, IsString, Matches, MaxLength } from 'class-validator'
import { RefuseIfNotSentAsBoolean } from 'src/decorators/refuseIfNotSentAsBoolean.decorator'
import { BadRequestException } from '@nestjs/common'
import { RefuseIfNotSentAsString } from 'src/decorators/refuseIfNotSentAsString.decorator'

// Spec 0055: what an admin sends to mark a picked up delivery delivered for its rider. A DTO ("data transfer
// object") is the shape the request body must have; the class-validator decorators below are checked by Nest's
// global ValidationPipe before the route runs, and a failing one answers 400.
export class DeliveryFinishForRiderAdminInput {
  // AC-4: why dispatch finished it, in the admin's own words; required, 1 to 500 characters after trimming.
  // One transform refuses anything not sent as text and trims what was (two separate ones fought: the refusal hands
  // back the raw value, which undid the trim). Review fix (decision 182.6): a NUL or half a surrogate pair is refused,
  // since the database cannot store either as JSON and the status would land without its event.
  @ApiProperty({ required: true, type: String, description: 'Why dispatch finished it (1 to 500 characters)' })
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

  // AC-5: when the rider says they delivered it, as an ISO 8601 date time with Z or an offset. It stays a string
  // here (an offsetless time would be read in the server's own zone), and the route turns it into a Date.
  @ApiProperty({ required: true, type: String, example: '2026-12-01T18:30:00Z' })
  // Review fix (decision 182.6): only the extended form (2026-12-01T18:30, seconds and fraction optional) with Z or
  // an offset, since some forms @IsISO8601 accepts (week dates, basic form) do not parse as a JavaScript date.
  @IsISO8601({ strict: true })
  @Matches(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:?\d{2})$/, {
    message: 'deliveredAt must look like 2026-12-01T18:30:00Z or 2026-12-01T20:30:00+02:00',
  })
  @RefuseIfNotSentAsString()
  deliveredAt: string

  // AC-8: also set the rider Offline (the admin page ticks it by default). Left out, the rider's status is untouched.
  @ApiProperty({ required: false, type: Boolean })
  @IsOptional()
  @IsBoolean()
  @RefuseIfNotSentAsBoolean()
  setRiderOffline?: boolean
}

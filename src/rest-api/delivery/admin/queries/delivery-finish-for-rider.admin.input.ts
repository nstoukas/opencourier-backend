import { ApiProperty } from '@nestjs/swagger'
import { Transform } from 'class-transformer'
import { IsBoolean, IsISO8601, IsNotEmpty, IsOptional, IsString, Matches, MaxLength } from 'class-validator'
import { RefuseIfNotSentAsBoolean } from 'src/decorators/refuseIfNotSentAsBoolean.decorator'
import { RefuseIfNotSentAsString } from 'src/decorators/refuseIfNotSentAsString.decorator'

// Spec 0055: what an admin sends to mark a picked up delivery delivered for its rider. A DTO ("data transfer
// object") is the shape the request body must have; the class-validator decorators below are checked by Nest's
// global ValidationPipe before the route runs, and a failing one answers 400.
export class DeliveryFinishForRiderAdminInput {
  // AC-4: why dispatch finished it, in the admin's own words; required, 1 to 500 characters after trimming.
  // Decorators run bottom to top for Transform: the text is refused if it was not sent as a string, then trimmed.
  @ApiProperty({ required: true, type: String, description: 'Why dispatch finished it (1 to 500 characters)' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @RefuseIfNotSentAsString()
  reason: string

  // AC-5: when the rider says they delivered it, as an ISO 8601 date time with Z or an offset. It stays a string
  // here (an offsetless time would be read in the server's own zone), and the route turns it into a Date.
  @ApiProperty({ required: true, type: String, example: '2026-12-01T18:30:00Z' })
  @IsISO8601({ strict: true })
  @Matches(/(Z|[+-]\d{2}:?\d{2})$/, { message: 'deliveredAt must end with Z or an offset such as +02:00' })
  @RefuseIfNotSentAsString()
  deliveredAt: string

  // AC-8: also set the rider Offline (the admin page ticks it by default). Left out, the rider's status is untouched.
  @ApiProperty({ required: false, type: Boolean })
  @IsOptional()
  @IsBoolean()
  @RefuseIfNotSentAsBoolean()
  setRiderOffline?: boolean
}

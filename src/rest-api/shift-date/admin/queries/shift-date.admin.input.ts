import { ApiProperty } from '@nestjs/swagger'
import { IsBoolean, IsInt, IsISO8601, IsString, Max, Min, ValidateIf } from 'class-validator'
import { RefuseIfNotSentAsBoolean } from 'src/decorators/refuseIfNotSentAsBoolean.decorator'
import { RefuseIfNotSentAsNumber } from 'src/decorators/refuseIfNotSentAsNumber.decorator'
import { RefuseIfNotSentAsString } from 'src/decorators/refuseIfNotSentAsString.decorator'

// Spec 0111: one date of a weekly slot. Every field must be sent, so a dialog can never leave one half said; null is an
// answer of its own (no limit of its own, no note, no change seen).
export class ShiftDateChangeAdminInput {
  @ApiProperty({ type: Boolean })
  @RefuseIfNotSentAsBoolean()
  @IsBoolean({ message: 'closed must be sent as true or false' })
  closed: boolean

  @ApiProperty({ type: Number, nullable: true, minimum: 1, maximum: 50, description: "Null: the slot's own limit" })
  @RefuseIfNotSentAsNumber()
  // @ValidateIf skips this field's checks when it answers false: here, only for null.
  @ValidateIf((_input, value) => value !== null)
  @IsInt({ message: 'The rider cap must be a whole number from 1 to 50.' })
  @Min(1, { message: 'The rider cap must be a whole number from 1 to 50.' })
  @Max(50, { message: 'The rider cap must be a whole number from 1 to 50.' })
  riderCap: number | null

  // Its length is checked in the service, after trimming, so the refusal carries its code.
  @ApiProperty({ type: String, nullable: true, maxLength: 100 })
  @RefuseIfNotSentAsString({ allowNull: true })
  @ValidateIf((_input, value) => value !== null)
  @IsString({ message: 'note must be sent as text' })
  note: string | null

  @ApiProperty({ type: String, nullable: true, description: "The change's updatedAt as it was read; null when none" })
  @RefuseIfNotSentAsString({ allowNull: true })
  @ValidateIf((_input, value) => value !== null)
  @IsISO8601({ strict: true }, { message: 'seen must be the time of the change that was read' })
  seen: string | null
}

export class ShiftDateUndoAdminQuery {
  @ApiProperty({ type: String, description: "The change's updatedAt as it was read" })
  @IsISO8601({ strict: true }, { message: 'seen must be the time of the change that was read' })
  seen: string
}

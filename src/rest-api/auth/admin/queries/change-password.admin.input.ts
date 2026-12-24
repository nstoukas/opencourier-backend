import { ApiProperty } from '@nestjs/swagger'
import { IsString, MaxLength, MinLength } from 'class-validator'
import { RefuseIfNotSentAsString } from 'src/decorators/refuseIfNotSentAsString.decorator'

// Spec 0108 (AC-18): a dispatcher or an admin changes their own password. The new one follows the riders' rule.
export class ChangePasswordAdminInput {
  @ApiProperty({ type: String })
  @RefuseIfNotSentAsString()
  @IsString()
  currentPassword: string

  @ApiProperty({ type: String, minLength: 8, maxLength: 72 })
  @RefuseIfNotSentAsString()
  @IsString()
  @MinLength(8)
  @MaxLength(72)
  newPassword: string
}

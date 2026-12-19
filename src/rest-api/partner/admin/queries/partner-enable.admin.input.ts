import { ApiProperty } from '@nestjs/swagger'
import { Transform } from 'class-transformer'
import { IsEmail, IsOptional, MaxLength } from 'class-validator'

export class PartnerEnableAdminInput {
  // Spec 0078 (AC-19), row 297: a restaurant whose login was erased at its request comes back only with a new email, in this
  // step. Ignored for a restaurant that still has its login.
  @ApiProperty({ type: String, required: false, maxLength: 255 })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsOptional()
  @IsEmail()
  @MaxLength(255)
  email?: string
}

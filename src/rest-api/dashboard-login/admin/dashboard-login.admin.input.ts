import { ApiProperty } from '@nestjs/swagger'
import { Transform } from 'class-transformer'
import { IsEmail, IsIn, IsString, MaxLength, MinLength } from 'class-validator'
import { RefuseIfNotSentAsString } from 'src/decorators/refuseIfNotSentAsString.decorator'
import { DASHBOARD_ROLES, DashboardRole } from 'src/domains/user/dashboard-login'

// Spec 0108: a password an admin sets for a dashboard login. The riders' rule (spec 0013).
export class DashboardLoginPasswordAdminInput {
  @ApiProperty({ type: String, minLength: 8, maxLength: 72 })
  @RefuseIfNotSentAsString()
  @IsString()
  @MinLength(8)
  @MaxLength(72)
  password: string
}

export class DashboardLoginRoleAdminInput {
  @ApiProperty({ enum: DASHBOARD_ROLES })
  @IsIn(DASHBOARD_ROLES)
  role: DashboardRole
}

// `extends` brings the password with its rules along.
export class DashboardLoginCreateAdminInput extends DashboardLoginPasswordAdminInput {
  // Length and emptiness are checked where the name is stored, with a sentence the admin reads.
  @ApiProperty({ type: String, maxLength: 60 })
  @RefuseIfNotSentAsString()
  @IsString()
  displayName: string

  @ApiProperty({ type: String, maxLength: 255 })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsEmail()
  @MaxLength(255)
  email: string

  @ApiProperty({ enum: DASHBOARD_ROLES })
  @IsIn(DASHBOARD_ROLES)
  role: DashboardRole
}

import { Language } from 'src/localization/translate'
import { ApiProperty } from '@nestjs/swagger'
import { IsInt, IsEmail, IsEnum } from 'class-validator'
import { EnumUserRole } from '@prisma/types'
import { UserEntity } from '../../../../domains/user/entities/user.entity'

export class UserAdminDto implements Partial<UserEntity> {
  @ApiProperty({
    required: true,
    type: String,
  })
  @IsInt()
  id: string

  @ApiProperty({
    required: true,
    enum: EnumUserRole,
  })
  @IsEnum(EnumUserRole)
  role: EnumUserRole[]

  @ApiProperty({
    required: true,
    nullable: true,
    type: String,
  })
  @IsEmail()
  email: string | null

  // Spec 0054: the language this person chose ('el' or 'en'), so an app starts in it after sign in.
  @ApiProperty({ required: true, enum: ['el', 'en'] })
  language: Language

  // Row 268: the name this admin goes by in audit lines; null when not set (the login shows instead).
  @ApiProperty({ required: true, nullable: true, type: String })
  displayName: string | null

  constructor(data: UserEntity) {
    this.email = data.email
    this.role = data.role
    this.language = data.language
    this.displayName = data.displayName
    this.id = data.id
  }
}

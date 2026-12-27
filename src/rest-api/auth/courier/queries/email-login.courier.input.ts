import { ApiProperty } from '@nestjs/swagger'
import { EnumDevicePlatform } from '@prisma/types'
import { IsString } from 'class-validator'

export class EmailLoginCourierInput {
  @ApiProperty({
    required: true,
    type: String,
  })
  @IsString()
  email: string

  @ApiProperty({
    required: true,
    type: String,
  })
  @IsString()
  password: string

  // Spec 0117 (AC-3): the phone, for the rider's list of signed in phones. `unknown` and no check on purpose: a wrong value
  // is stored as null (signed-in-phone.ts) and never refuses the sign in.
  @ApiProperty({ required: false, enum: EnumDevicePlatform })
  platform?: unknown

  @ApiProperty({ required: false, type: String })
  phoneModel?: unknown
}

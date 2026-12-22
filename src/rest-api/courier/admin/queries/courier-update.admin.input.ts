import { ApiProperty } from '@nestjs/swagger'
import { EnumCourierDeliverySetting, EnumCourierStatus, EnumStripeAccountStatus } from '@prisma/types'
import { IsEmail, IsEnum, IsOptional, IsString, Matches, MaxLength } from 'class-validator'
import { ICourierUpdate } from '../../../../domains/courier/interfaces/ICourierUpdate'

// Row 322's review: the database can't store a NUL character, so it is refused here (400), before the status is saved.
// The same rule the delivery inputs use. A regular expression: every character except NUL and half of a surrogate pair.
const STORABLE_TEXT = /^(?:[^\u0000\uD800-\uDFFF]|[\uD800-\uDBFF][\uDC00-\uDFFF])*$/
const NOT_STORABLE = { message: '$property holds a character that cannot be stored' }

export class CourierUpdateAdminInput implements ICourierUpdate {
  // Row 322: 255 is what the columns hold. Longer is refused here (400), before the status is saved.
  @ApiProperty({
    required: true,
    type: String,
  })
  @IsString()
  @MaxLength(255)
  @Matches(STORABLE_TEXT, NOT_STORABLE)
  firstName: string

  @ApiProperty({
    required: true,
    type: String,
  })
  @IsString()
  @MaxLength(255)
  @Matches(STORABLE_TEXT, NOT_STORABLE)
  lastName: string

  @ApiProperty({
    required: false,
    type: String,
  })
  @IsString()
  @IsOptional()
  node_uri: string

  @ApiProperty({
    required: false,
    type: String,
  })
  @IsString()
  @MaxLength(255)
  @Matches(STORABLE_TEXT, NOT_STORABLE)
  @IsOptional()
  phoneNumber: string | null

  @ApiProperty({
    required: false,
    enum: EnumCourierStatus,
  })
  @IsEnum(EnumCourierStatus)
  @IsOptional()
  status: EnumCourierStatus

  @ApiProperty({
    required: false,
    enum: EnumCourierDeliverySetting,
  })
  @IsEnum(EnumCourierDeliverySetting)
  @IsOptional()
  deliverySetting: EnumCourierDeliverySetting

  @ApiProperty({
    required: false,
    type: String,
  })
  @IsString()
  @IsOptional()
  stripeAccountId: string | null

  @ApiProperty({
    required: false,
    enum: EnumStripeAccountStatus,
  })
  @IsEnum(EnumStripeAccountStatus)
  @IsOptional()
  stripeAccountStatus: EnumStripeAccountStatus

  // Spec 0051 (AC-4): the login email (unique ignoring case; a change ends the rider's sessions) and the
  // emergency contact. node_uri and the Stripe fields above stay in this class for older clients, but the
  // edit no longer saves them (cross check 11).
  @ApiProperty({ required: false, type: String })
  @IsEmail()
  @IsOptional()
  email?: string

  @ApiProperty({ required: false, type: String, nullable: true, maxLength: 120 })
  @IsString()
  @MaxLength(120)
  @Matches(STORABLE_TEXT, NOT_STORABLE)
  @IsOptional()
  emergencyContactName?: string | null

  @ApiProperty({ required: false, type: String, nullable: true, maxLength: 32 })
  @IsString()
  @MaxLength(32)
  @IsOptional()
  emergencyContactPhone?: string | null
}

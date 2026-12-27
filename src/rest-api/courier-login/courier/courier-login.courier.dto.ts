import { ApiProperty } from '@nestjs/swagger'
import { CourierLogin, EnumDevicePlatform } from '@prisma/types'

// Spec 0117 (AC-2): one phone signed in to the rider's account, as only that rider reads it.
class CourierLoginCourierDto {
  @ApiProperty() id: string
  @ApiProperty({ enum: EnumDevicePlatform, nullable: true }) platform: EnumDevicePlatform | null
  @ApiProperty({ type: String, nullable: true }) phoneModel: string | null
  @ApiProperty({ type: Date }) signedInAt: Date
  @ApiProperty() isThisPhone: boolean

  constructor(login: CourierLogin, thisLoginId: string) {
    this.id = login.id
    this.platform = login.platform
    this.phoneModel = login.phoneModel
    this.signedInAt = login.createdAt
    this.isThisPhone = login.id === thisLoginId
  }
}

export class CourierLoginListCourierDto {
  // Every signed in phone, also those past the 50 in `logins`.
  @ApiProperty() total: number
  // This phone first, then the others, newest first.
  @ApiProperty({ type: [CourierLoginCourierDto] }) logins: CourierLoginCourierDto[]

  constructor(data: { total: number; logins: CourierLogin[] }, thisLoginId: string) {
    this.total = data.total
    this.logins = data.logins.map((login) => new CourierLoginCourierDto(login, thisLoginId))
  }
}

export class SignedOutOthersCourierDto {
  @ApiProperty() signedOut: number

  constructor(signedOut: number) {
    this.signedOut = signedOut
  }
}

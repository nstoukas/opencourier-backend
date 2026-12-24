import { ApiProperty } from '@nestjs/swagger'
import { EnumCourierStatus } from '@prisma/types'
import { IsIn } from 'class-validator'

// Spec 0108 (AC-4): the two states a dispatcher or an admin sets by hand on this route. Last call is the rider's own.
const SETTABLE = [EnumCourierStatus.ONLINE, EnumCourierStatus.OFFLINE]

export class CourierStatusAdminInput {
  @ApiProperty({ enum: SETTABLE })
  @IsIn(SETTABLE)
  status: EnumCourierStatus
}

import { ApiProperty } from '@nestjs/swagger'
import { EnumPartnerAvailabilityAction, EnumUserRole } from '@prisma/types'

// Spec 0029, AC-7: a restaurant's busy mode, pause and disable, as an admin sees them.
export class PartnerAvailabilityAdminDto {
  @ApiProperty({ type: Number, nullable: true })
  busyExtraMinutes: number | null

  @ApiProperty({ type: Date, nullable: true })
  pausedUntil: Date | null

  @ApiProperty({ type: Date, nullable: true })
  disabledAt: Date | null

  @ApiProperty({ type: String, nullable: true })
  disabledReason: string | null

  @ApiProperty({ type: Boolean })
  acceptingOrders: boolean

  @ApiProperty({ type: String, nullable: true })
  notAcceptingReason: string | null

  // Spec 0054 (AC-6): the same sentence by code (a key of `server.error`), and its values, so the app can
  // say it in its reader's language. Null while the restaurant is accepting orders.
  @ApiProperty({ type: String, nullable: true })
  notAcceptingCode: string | null

  @ApiProperty({ type: Object, nullable: true })
  notAcceptingParams: Record<string, string | number | null> | null

  constructor(data: PartnerAvailabilityAdminDto) {
    this.busyExtraMinutes = data.busyExtraMinutes
    this.pausedUntil = data.pausedUntil
    this.disabledAt = data.disabledAt
    this.disabledReason = data.disabledReason
    this.acceptingOrders = data.acceptingOrders
    this.notAcceptingReason = data.notAcceptingReason
    this.notAcceptingCode = data.notAcceptingCode
    this.notAcceptingParams = data.notAcceptingParams
  }
}

// Spec 0029, AC-9: one line of the restaurant's availability history.
export class PartnerAvailabilityChangeAdminDto {
  @ApiProperty({ type: String })
  id: string

  @ApiProperty({ enum: EnumPartnerAvailabilityAction })
  action: EnumPartnerAvailabilityAction

  @ApiProperty({ enum: EnumUserRole })
  actorRole: EnumUserRole

  @ApiProperty({ type: String, nullable: true })
  actorEmail: string | null

  // Row 268: an acting admin's display name, null when not set; the dashboard shows it before the email.
  @ApiProperty({ type: String, nullable: true })
  actorName: string | null

  @ApiProperty({ type: Number, nullable: true })
  extraMinutes: number | null

  @ApiProperty({ type: Date, nullable: true })
  pausedUntil: Date | null

  @ApiProperty({ type: String, nullable: true })
  reason: string | null

  @ApiProperty({ type: Date })
  createdAt: Date

  constructor(data: PartnerAvailabilityChangeAdminDto) {
    this.id = data.id
    this.action = data.action
    this.actorRole = data.actorRole
    this.actorEmail = data.actorEmail
    this.actorName = data.actorName
    this.extraMinutes = data.extraMinutes
    this.pausedUntil = data.pausedUntil
    this.reason = data.reason
    this.createdAt = data.createdAt
  }
}

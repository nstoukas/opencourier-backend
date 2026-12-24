import { ApiProperty } from '@nestjs/swagger'
import { EnumDashboardLoginChangeKind, EnumUserRole } from '@prisma/types'
import { adminLabel } from 'src/domains/user/admin-label'
import { DASHBOARD_ROLES, DashboardRole } from 'src/domains/user/dashboard-login'
import { DashboardLoginChangeRow } from 'src/persistence/repositories/dashboard-login.repository'
import { DashboardLogin } from 'src/services/dashboard-login/dashboard-login.service'

// Spec 0108: one dashboard login as the Logins page shows it. Never a password.
export class DashboardLoginAdminDto {
  @ApiProperty({ type: String }) id: string
  @ApiProperty({ type: String }) label: string
  @ApiProperty({ type: String, nullable: true }) displayName: string | null
  @ApiProperty({ type: String, nullable: true }) email: string | null
  @ApiProperty({ enum: DASHBOARD_ROLES }) role: DashboardRole
  @ApiProperty({ type: Date, nullable: true }) closedAt: Date | null
  @ApiProperty({ type: Boolean }) isMe: boolean
  // AC-22: such a login is listed, but not changed here.
  @ApiProperty({ type: Boolean }) alsoRiderOrRestaurant: boolean

  constructor(login: DashboardLogin) {
    this.id = login.id
    this.label = login.label
    this.displayName = login.displayName
    this.email = login.email
    this.role = login.role
    this.closedAt = login.closedAt
    this.isMe = login.isMe
    this.alsoRiderOrRestaurant = login.alsoRiderOrRestaurant
  }
}

// AC-20: one line of what happened to a login, and who did it, by the name they go by now.
export class DashboardLoginChangeAdminDto {
  @ApiProperty({ enum: EnumDashboardLoginChangeKind }) kind: EnumDashboardLoginChangeKind
  @ApiProperty({ enum: EnumUserRole, nullable: true }) oldRole: EnumUserRole | null
  @ApiProperty({ enum: EnumUserRole, nullable: true }) newRole: EnumUserRole | null
  @ApiProperty({ type: String }) actorLabel: string
  @ApiProperty({ type: Date }) createdAt: Date

  constructor(change: DashboardLoginChangeRow) {
    this.kind = change.kind
    this.oldRole = change.oldRole
    this.newRole = change.newRole
    this.actorLabel = adminLabel(change.actor)
    this.createdAt = change.createdAt
  }
}

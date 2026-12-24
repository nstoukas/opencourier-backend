import { ApiProperty } from '@nestjs/swagger'
import { EnumSosOutcome, SosLocationPoint } from '@prisma/types'
import { dialableEmergencyPhone } from 'src/domains/courier/emergency-contact-phone'
import { SosIncidentState, sosIncidentState } from 'src/domains/sos/sos-incident-state'
import { SosIncidentWithPeople } from 'src/persistence/repositories/sos-incident.repository'

// One SOS as admins see it in the list and the banner (spec 0022, AC-8, AC-9): the rider's name,
// the times, how it ended. Never a count of a rider's incidents (binding value 5).
export class SosIncidentAdminDto {
  @ApiProperty() id: string
  @ApiProperty({ enum: ['ACTIVE', 'AWAITING_CLOSE', 'CLOSED'] }) state: SosIncidentState
  @ApiProperty() courier: { id: string; firstName: string; lastName: string }
  @ApiProperty({ type: String, nullable: true }) deliveryId: string | null
  @ApiProperty() startedAt: Date
  @ApiProperty() createdAt: Date
  @ApiProperty({ type: Date, nullable: true }) safeAt: Date | null
  @ApiProperty({ type: Date, nullable: true }) falseAlarmAt: Date | null
  @ApiProperty({ type: Date, nullable: true }) closedAt: Date | null
  // Row 268: `displayName` is the name the admin set (null when not set); the dashboard shows it first.
  @ApiProperty({ nullable: true }) closedBy: {
    id: string
    email: string | null
    username: string | null
    displayName: string | null
  } | null
  @ApiProperty({ enum: EnumSosOutcome, nullable: true }) outcome: EnumSosOutcome | null
  @ApiProperty({ type: String, nullable: true }) note: string | null
  @ApiProperty({ type: Date, nullable: true }) pointsDeletedAt: Date | null
  // Spec 0078 (AC-7): when the words of this incident were erased; null while they are held. The texts are then empty.
  @ApiProperty({ type: Date, nullable: true }) textErasedAt: Date | null

  constructor(incident: SosIncidentWithPeople) {
    this.id = incident.id
    this.state = sosIncidentState(incident)
    this.courier = incident.courier
    this.deliveryId = incident.deliveryId
    this.startedAt = incident.startedAt
    this.createdAt = incident.createdAt
    this.safeAt = incident.safeAt
    this.falseAlarmAt = incident.falseAlarmAt
    this.closedAt = incident.closedAt
    this.closedBy = incident.closedBy
    this.outcome = incident.outcome
    this.note = incident.note
    this.pointsDeletedAt = incident.pointsDeletedAt
    this.textErasedAt = incident.textErasedAt
  }
}

export class SosPointAdminDto {
  @ApiProperty() latitude: number
  @ApiProperty() longitude: number
  @ApiProperty({ type: Number, nullable: true }) accuracyMetres: number | null
  @ApiProperty() recordedAt: Date

  constructor(point: SosLocationPoint) {
    this.latitude = point.latitude
    this.longitude = point.longitude
    this.accuracyMetres = point.accuracyMetres
    this.recordedAt = point.recordedAt
  }
}

// The incident page (AC-9): the incident and its trail, oldest point first. Empty once deleted.
export class SosIncidentDetailAdminDto extends SosIncidentAdminDto {
  @ApiProperty({ type: [SosPointAdminDto] }) points: SosPointAdminDto[]

  // Spec 0108 (AC-7): who to call for this rider. Left out once the incident is closed; null when the rider gave none.
  @ApiProperty({ type: String, nullable: true, required: false }) emergencyContactName?: string | null
  @ApiProperty({ type: String, nullable: true, required: false }) emergencyContactPhone?: string | null

  constructor(
    incident: SosIncidentWithPeople,
    points: SosLocationPoint[],
    emergencyContact?: { name: string | null; phone: string | null }
  ) {
    super(incident)
    if (emergencyContact) {
      this.emergencyContactName = emergencyContact.name
      this.emergencyContactPhone = dialableEmergencyPhone(emergencyContact.phone)
    }
    this.points = points.map((point) => new SosPointAdminDto(point))
  }
}

// The closed list's page (AC-9).
export class SosIncidentPageAdminDto {
  @ApiProperty({ type: [SosIncidentAdminDto] }) data: SosIncidentAdminDto[]
  @ApiProperty() pagination: { page: number; limit: number; totalItems: number; totalPages: number }
}

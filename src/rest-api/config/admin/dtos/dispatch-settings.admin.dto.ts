import { ApiProperty } from '@nestjs/swagger'
import { InstanceDetails } from 'src/shared-types/config'

// Spec 0108 (AC-8): the five settings the dispatch pages need, for an admin and a dispatcher alike. Nothing else of the
// co-op's settings.
export class DispatchSettingsAdminDto {
  @ApiProperty({ type: String })
  coopName: string

  // The area the co-op serves, as saved (GeoJSON); the board draws it.
  @ApiProperty({ type: Object, nullable: true })
  region: InstanceDetails['region']

  @ApiProperty({ type: Object })
  reassignmentPayoutPolicies: Record<string, number>

  @ApiProperty({ type: String })
  reassignmentPayoutDefaultPolicy: string

  @ApiProperty({ type: Boolean })
  shiftsEnabled: boolean

  constructor(data: DispatchSettingsAdminDto) {
    this.coopName = data.coopName
    this.region = data.region
    this.reassignmentPayoutPolicies = data.reassignmentPayoutPolicies
    this.reassignmentPayoutDefaultPolicy = data.reassignmentPayoutDefaultPolicy
    this.shiftsEnabled = data.shiftsEnabled
  }
}

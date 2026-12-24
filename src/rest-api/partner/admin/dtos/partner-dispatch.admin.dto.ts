import { ApiProperty } from '@nestjs/swagger'
import { PaginationDto } from 'src/core/dtos/PaginationDto'
import { PartnerEntity } from 'src/domains/partner/entities/partner.entity'
import { availabilityOf } from 'src/domains/partner/partner-availability'
import { LocationAdminDto } from 'src/rest-api/location/admin/dtos/location.admin.dto'
import { PartnerAvailabilityAdminDto } from './partner-availability.admin.dto'

// Spec 0108 (AC-6): a restaurant as a dispatcher sees it. Built field by field, so a new field of a restaurant stays with
// admins until someone adds it here on purpose. Never its login email, API key or webhook.
export class PartnerDispatchDto {
  @ApiProperty({ type: String })
  id: string

  @ApiProperty({ type: String })
  name: string

  @ApiProperty({ type: String, nullable: true })
  phoneNumber: string | null

  @ApiProperty({ type: String, nullable: true })
  logo: string | null

  @ApiProperty({ type: Number })
  usualPrepMinutes: number

  @ApiProperty({ type: PartnerAvailabilityAdminDto })
  availability: PartnerAvailabilityAdminDto

  @ApiProperty({ type: LocationAdminDto, nullable: true })
  pickupAddress: LocationAdminDto | null

  @ApiProperty({ type: Date, nullable: true })
  personalErasedAt: Date | null

  // Whether its login was erased, so enabling it needs a new email, which only an admin can give (AC-5).
  @ApiProperty({ type: Boolean })
  loginErased: boolean

  @ApiProperty({ type: Date })
  createdAt: Date

  @ApiProperty({ type: Date })
  updatedAt: Date

  constructor(data: PartnerEntity, now = new Date()) {
    this.id = data.id
    this.name = data.name
    this.phoneNumber = data.phoneNumber
    this.logo = data.logo
    this.usualPrepMinutes = data.usualPrepMinutes
    this.availability = new PartnerAvailabilityAdminDto(availabilityOf(data, now))
    this.pickupAddress = data.pickupLocation ? new LocationAdminDto(data.pickupLocation) : null
    this.personalErasedAt = data.personalErasedAt
    // `=== null`, not `!`: undefined means the restaurant has no login at all, which is not an erased one.
    this.loginErased = data.userEmail === null
    this.createdAt = data.createdAt
    this.updatedAt = data.updatedAt
  }
}

export class PartnerDispatchPaginatedDto {
  @ApiProperty({ type: () => [PartnerDispatchDto] })
  data: PartnerDispatchDto[]

  @ApiProperty({ required: false, type: () => PaginationDto })
  pagination?: PaginationDto

  constructor(data: { data: PartnerEntity[]; pagination?: PaginationDto }) {
    this.data = data.data.map((partner) => new PartnerDispatchDto(partner))
    this.pagination = data.pagination
  }
}

import { ApiProperty } from '@nestjs/swagger'
import { EnumCourierDeliverySetting, EnumCourierStatus } from '@prisma/types'
import { CourierEntity } from 'src/domains/courier/entities/courier.entity'

export class CourierAdminDto implements Partial<CourierEntity> {
  @ApiProperty({ type: String })
  id!: string

  @ApiProperty({ type: String, nullable: true })
  node_uri!: string | null

  @ApiProperty({ type: String })
  firstName: string

  @ApiProperty({ type: String })
  lastName: string

  @ApiProperty({ type: String, nullable: true })
  phoneNumber: string | null

  @ApiProperty({ type: String, enum: EnumCourierStatus })
  status: EnumCourierStatus

  @ApiProperty({ type: String, enum: EnumCourierDeliverySetting })
  deliverySetting: EnumCourierDeliverySetting

  @ApiProperty({ type: String })
  userId: string

  @ApiProperty({ type: Date })
  createdAt: Date

  // Spec 0051 (AC-6): set when the rider's account is deactivated; the list labels such riders.
  @ApiProperty({ type: Date, nullable: true })
  deactivatedAt!: Date | null

  // Spec 0078 (AC-11): set once a former rider's name, phone and login were erased. The fixed name that replaced theirs
  // is not a sign of it, because anyone could type it.
  @ApiProperty({ type: Date, nullable: true })
  personalErasedAt!: Date | null

  // Spec 0069 (AC-5): only the get by id route fills these: each open offer to this rider (offered, not taken), oldest
  // first, and whether they hold a job (the Withdraw dialog's Offline tick). A list, never a count or history (value 5).
  @ApiProperty({ type: () => [CourierOpenOfferAdminDto], required: false })
  openOffers?: CourierOpenOfferAdminDto[]

  @ApiProperty({ type: Boolean, required: false })
  hasJob?: boolean

  constructor(data: CourierEntity) {
    this.id = data.id
    this.node_uri = data.node_uri
    this.firstName = data.firstName
    this.lastName = data.lastName
    this.phoneNumber = data.phoneNumber
    this.status = data.status
    this.deliverySetting = data.deliverySetting
    this.userId = data.userId
    this.createdAt = data.createdAt
    this.deactivatedAt = data.deactivatedAt
    this.personalErasedAt = data.personalErasedAt
  }
}

// Spec 0069 (AC-5): one open offer as the rider's admin page lists it.
export class CourierOpenOfferAdminDto {
  @ApiProperty({ type: String })
  deliveryId: string

  @ApiProperty({ type: String, nullable: true })
  orderReference: string | null

  // The restaurant as the deliveries list names it: its business name, else its pickup name.
  @ApiProperty({ type: String })
  restaurantName: string

  @ApiProperty({ type: Date, nullable: true })
  offeredAt: Date | null

  // One of two orders offered together (spec 0048): the Withdraw dialog's pair note.
  @ApiProperty({ type: Boolean })
  inStack: boolean

  constructor(row: {
    id: string
    orderReference: string | null
    pickupBusinessName: string | null
    pickupName: string
    offeredAt: Date | null
    offerExpiresAt: Date | null
    offerGroupId: string | null
  }) {
    this.deliveryId = row.id
    this.orderReference = row.orderReference
    this.restaurantName = row.pickupBusinessName || row.pickupName
    // Value 5, as on the board (spec 0034, AC-5): an offer with its deadline running sends no time (it ends by itself);
    // only an offer that never expires shows how long it has waited.
    this.offeredAt = row.offerExpiresAt === null ? row.offeredAt : null
    this.inStack = row.offerGroupId !== null
  }
}


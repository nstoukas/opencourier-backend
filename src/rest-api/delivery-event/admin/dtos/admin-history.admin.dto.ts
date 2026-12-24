import { ApiProperty } from '@nestjs/swagger'
import { DeliveryEventEntity } from 'src/domains/delivery-event/entities/delivery-event.entity'
import type { AdminHistoryRow } from 'src/persistence/repositories/delivery-event.repository'
import { DeliveryEventAdminDto } from 'src/rest-api/delivery/admin/dtos/delivery-event.admin.dto'

// Spec 0107 (AC-10): one line of History: the event as the delivery's own history shows it, and which order it is
// about. No customer name, phone or address.
export class AdminHistoryEventDto extends DeliveryEventAdminDto {
  @ApiProperty({ type: String })
  deliveryId: string

  @ApiProperty({ type: String, nullable: true })
  orderReference: string | null

  // The restaurant's id and name, so the page can write its name where the sentence holds its id.
  @ApiProperty({ type: String, nullable: true })
  partnerId: string | null

  @ApiProperty({ type: String })
  pickupBusinessName: string

  constructor(row: AdminHistoryRow) {
    super(new DeliveryEventEntity(row))
    this.deliveryId = row.deliveryId
    this.orderReference = row.delivery.orderReference
    this.partnerId = row.delivery.partnerId
    this.pickupBusinessName = row.delivery.pickupBusinessName
  }
}

// One page. Never add a total, a count or a sum here: History looks things up, it does not measure anyone (AC-11).
export class AdminHistoryPageDto {
  @ApiProperty({ type: AdminHistoryEventDto, isArray: true })
  events: AdminHistoryEventDto[]

  // Send it back as `cursor` for the older lines; null when there are none.
  @ApiProperty({ type: String, nullable: true })
  nextCursor: string | null

  constructor(events: AdminHistoryEventDto[], nextCursor: string | null) {
    this.events = events
    this.nextCursor = nextCursor
  }
}

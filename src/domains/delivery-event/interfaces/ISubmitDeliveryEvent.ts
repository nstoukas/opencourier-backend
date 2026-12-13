import { EnumCancelledBy, EnumDeliveryEventType } from '@prisma/types'

export interface ISubmitDeliveryEvent {
  deliveryId: string
  eventType: EnumDeliveryEventType
  courierId?: string
  // Only with CANCELED (spec 0015); defaults to COOP.
  cancelledBy?: EnumCancelledBy
  // Row 253: only with CANCELED; the admin's written reason, kept on the cancel's record.
  reason?: string
  // Spec 0043 (AC-6): with ACCEPTED, the admin confirms putting the rider past a full box.
  confirmOverCapacity?: boolean
}

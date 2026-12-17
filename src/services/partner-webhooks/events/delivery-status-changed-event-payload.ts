import { EnumDeliveryEventType, EnumDeliveryStatus } from '@prisma/types'
import { DeliveryCourierPartnerDto } from 'src/rest-api/delivery/partner/dtos/delivery-courier.partner.dto'
import { DeliveryDropoffPartnerDto } from 'src/rest-api/delivery/partner/dtos/delivery-dropoff.partner.dto'
import { DeliveryPartnerDto } from 'src/rest-api/delivery/partner/dtos/delivery.partner.dto'
import { PartnerWebhookEventType } from '../enums/partner-webhook-event-type.enum'
import { IPartnerWebhookPayload } from '../interfaces/IPartnerWebhookPayload'

// Row 288: the partner API's answer for this delivery, whose customer's name and phone are null once erased.
// `Omit<A, 'x'> & { x: ... }` is type A with another type for x.
export type PartnerWebhookDelivery = Omit<DeliveryPartnerDto, 'dropoff'> & {
  dropoff: Omit<DeliveryDropoffPartnerDto, 'dropoffName' | 'dropoffPhoneNumber'> & {
    dropoffName: string | null
    dropoffPhoneNumber: string | null
  }
}

// This leaves the co-op: never put a stored row or an entity in it, only what the restaurant may already read.
// An interface, not a class: nothing makes one with `new`, it only names the shape of the JSON that is posted.
export interface DeliveryStatusChangedEventPayload extends IPartnerWebhookPayload {
  eventType: PartnerWebhookEventType
  event: EnumDeliveryEventType
  partnerId: string
  deliveryId: string
  oldStatus: EnumDeliveryStatus
  newStatus: EnumDeliveryStatus
  // Null when the partner API would no longer open this delivery (ended and past restaurantHistoryDays).
  delivery: PartnerWebhookDelivery | null
  // The same rider as `delivery.courier`; null while no rider holds the order.
  courier: DeliveryCourierPartnerDto | null
}

// Spec 0079 (AC-4): what every message carries besides, so a restaurant's system can sort messages and drop a
// duplicate. `occurredAt` is when the step happened, as an ISO time.
export type PartnerWebhookMessageBody = DeliveryStatusChangedEventPayload & {
  messageId: string
  sequence: number
  occurredAt: string
}

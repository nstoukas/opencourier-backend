import {
  EnumCountryCode,
  EnumCourierStatus,
  EnumDeliverableAction,
  EnumDeliveryEventSource,
  EnumUndeliverableAction,
} from '@prisma/types'

export interface GenericDeliveryInformation {
  trackingUrl?: string
  expectedPickupTime?: string
  expectedDeliveryTime?: string
  courierName?: string
  courierPhone?: string
}

export interface CourierStatusUpdateEvent {
  orderId: string
  status: EnumCourierStatus
  type: any
  source: EnumDeliveryEventSource
  integrationEventName: string
  integrationStatusName: string
  deliveryInformation: GenericDeliveryInformation
}

export const COURIER_STATUS_TO_HUMAN: Record<EnumCourierStatus, string> = {
  ONLINE: 'Online',
  OFFLINE: 'Offline',
  LAST_CALL: 'last_call',
}

export interface DeliveryAddress {
  streetAddress?: string[]
  city: string
  state: string
  zipCode: string
  countryCode: EnumCountryCode
  houseNumber?: string
}

export interface OrderItemDimensions {
  length: number
  height: number
  depth: number
}

export interface OrderItem {
  name: string
  quantity: number
  size?: string
  dimensions?: OrderItemDimensions
  price?: number
  weight?: number
  vatPercentage?: number
  // Spec 0028 (row 103): a drink or a side, the items riders most often leave behind; absent means
  // neither. The rider's pickup checklist lists them first.
  kind?: OrderItemKind
}

export const ORDER_ITEM_KINDS = ['DRINK', 'SIDE'] as const
export type OrderItemKind = (typeof ORDER_ITEM_KINDS)[number]

export interface Barcode {
  value: string
  type: string
}

export interface SignatureRequirement {
  enabled: boolean
  collectSignerName: boolean
  collectSignerRelationship: boolean
}

export interface Identification {
  minAge: number
  noSobrietyCheck: boolean
}

export interface DeliveryVerification {
  signature: boolean
  signatureRequirement: SignatureRequirement
  barcodes: Barcode[]
  identification: Identification
  picture: boolean
  pincode?: Pincode
}

export interface Pincode {
  enabled: boolean
  value: string
}

export interface MerchantAccount {
  accountCreatedAt: string
  email: string
}

export interface Device {
  id: string
}

export interface ExternalUserInfo {
  merchantAccount: MerchantAccount
  device: Device
}

export interface DeliveryCreationDetails {
  pickupName: string
  pickupAddress: DeliveryAddress
  pickupPhoneNumber: string
  dropoffName: string
  dropoffAddress: DeliveryAddress
  dropoffPhoneNumber: string
  orderItems: OrderItem[]
  pickupBusinessName: string
  pickupLatitude: number
  pickupLongitude: number
  pickupNotes: string
  pickupVerification?: DeliveryVerification
  dropoffBusinessName: string
  dropoffLatitude: number
  dropoffLongitude: number
  dropoffNotes: string
  dropoffSellerNotes: string
  dropoffFloor?: string | null
  dropoffDoorbell?: string | null
  dropoffVerification?: DeliveryVerification
  deliverableAction: EnumDeliverableAction
  undeliverableAction?: EnumUndeliverableAction
  orderReference: string
  orderTotalValue: number
  quoteId: string
  pickupReadyAt?: Date
  pickupDeadlineAt?: Date
  dropoffReadyAt?: Date
  dropoffDeadlineAt?: Date
  tip: number
  idempotencyKey?: string
  externalStoreId?: string
  returnVerification?: DeliveryVerification
  externalId?: string
}

export interface DeliveryUpdateDetails {
  // Row 178: every field is optional; a left out one keeps the stored value (the point: both coordinates or neither).
  dropoffNotes?: string
  dropoffVerification?: DeliveryVerification
  orderReference?: string
  pickupNotes?: string
  pickupVerification?: DeliveryVerification
  // Row 169: left out keeps the stored tip.
  tipByCustomer?: number
  dropoffLatitude?: number
  dropoffLongitude?: number
  // Row 168: left out keeps the time, null is "no time"; the columns are nullable.
  pickupReadyAt?: Date | null
  pickupDeadlineAt?: Date | null
  dropoffReadyAt?: Date | null
  dropoffDeadlineAt?: Date | null
}
export { EnumCourierStatus }

import { EnumErasedRecordType, Prisma } from '@prisma/types'
import { ERASED_LOGIN_VALUES } from './former-people'

// Spec 0078 (AC-18, AC-19): what a request erases at once from a rider or a restaurant that has left. Their name, phone,
// address, deliveries and pay wait for the record period (AC-11 and the nightly job), so they are not here.

// The records a customer's request names. A rider's and a restaurant's wait for the record period, and the nightly job
// for former people marks them (AC-11, AC-19).
export const CUSTOMER_RECORD_TYPES = [
  EnumErasedRecordType.DELIVERY,
  EnumErasedRecordType.QUOTE,
  EnumErasedRecordType.SAVED_CUSTOMER,
]

// A rider's or a restaurant's login. The restaurant's API key goes too: it is a login of its own.
export const REQUESTED_RIDER_LOGIN_VALUES = ERASED_LOGIN_VALUES

export const REQUESTED_RESTAURANT_LOGIN_VALUES = {
  ...ERASED_LOGIN_VALUES,
  apiKeyHash: null,
  apiKeyCreatedAt: null,
} satisfies Prisma.UserUncheckedUpdateInput

// AC-19: how to reach the restaurant, and where its own system was told about orders.
export const REQUESTED_RESTAURANT_VALUES = {
  phoneNumber: null,
  webhookUrl: null,
  // Spec 0079: the signing secrets go with the address.
  webhookSecretEncrypted: null,
  webhookSecretCreatedAt: null,
  webhookPreviousSecretEncrypted: null,
  webhookPreviousSecretUntil: null,
} satisfies Prisma.PartnerUncheckedUpdateInput

// AC-18: the values and reasons of every change to the rider's account. The kind, the field, who and when stay.
export const REQUESTED_ACCOUNT_CHANGE_VALUES = {
  oldValue: null,
  newValue: null,
  reason: null,
} satisfies Prisma.CourierAccountChangeUncheckedUpdateManyInput

// What one request erased at once, by kind of record. Numbers only (AC-20).
export interface RiderErasedNow {
  chatThreads: number
  addressNotes: number
  flags: number
  comments: number
  accountChanges: number
  login: number
}

export interface RestaurantErasedNow {
  savedCustomers: number
  chatThreads: number
  login: number
}

// The fixed id of the line a restaurant gets when a saved customer is deleted at their request, one per erased record,
// so a run that was cut off and tried again never sends it twice.
export function savedCustomerLineId(erasedRecordId: string): string {
  return `privacy-erasure-${erasedRecordId}`
}

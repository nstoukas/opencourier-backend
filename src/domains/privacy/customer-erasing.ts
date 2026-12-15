import { Prisma } from '@prisma/types'
import { EventMessageParams } from 'src/shared-types/event-messages'
import { renderEventMessage } from 'src/localization/translate'

// Spec 0078 (AC-1, AC-2): what erasing a customer writes, as plain values and functions, so the rule can be read and
// tested without a database. Every CUSTOMER column of the personal data register is here; its test compares the two.

// A column that can be null becomes null; a text column that can't becomes an empty string, and `customerErasedAt`
// tells the apps what to show. `Prisma.DbNull` is how Prisma writes a real NULL into a Json column.
export const ERASED_DELIVERY_VALUES = {
  dropoffName: '',
  dropoffPhoneNumber: '',
  dropoffBusinessName: null,
  dropoffNotes: null,
  dropoffSellerNotes: null,
  dropoffVerification: Prisma.DbNull,
  dropoffFloor: null,
  dropoffDoorbell: null,
  dropoffCorrectedLatitude: null,
  dropoffCorrectedLongitude: null,
  customerNotes: [],
  undeliverableReason: null,
  pickupNotes: null,
  pickupVerification: Prisma.DbNull,
  returnVerification: Prisma.DbNull,
  externalUserInfo: Prisma.DbNull,
  orderItems: Prisma.DbNull,
  imageType: null,
  imageName: null,
  imageData: null,
} satisfies Prisma.DeliveryUncheckedUpdateInput

export const ERASED_QUOTE_VALUES = {
  dropoffName: null,
  dropoffPhoneNumber: null,
} satisfies Prisma.DeliveryQuoteUncheckedUpdateInput

// The neighbourhood's point: 2 decimals, about 1 km, so no door can be read from it.
export function roundedToArea(degrees: number): number {
  return Math.round(degrees * 100) / 100
}

// The neighbourhood kept of an address: the stored one, else the co-op's town, else the address's own city.
export function areaToKeep(location: { area: string | null; city: string | null }, townName: string): string | null {
  const name = location.area?.trim() || townName.trim() || location.city?.trim()
  // Location.area holds at most 120 characters, its city up to 255.
  return name ? name.slice(0, 120) : null
}

// A moved pin's record (DROPOFF_POINT_CORRECTED) names the customer's door twice: `from` and `to`. Both go, the
// metres, the outcome, who and when stay, and the English sentence is built again from what is left.
export function erasedPointText(
  messageCode: string,
  params: EventMessageParams
): { messageParams: EventMessageParams; message: string } {
  const messageParams: EventMessageParams = { ...params, from: '', to: '', pointErased: true }
  return { messageParams, message: renderEventMessage('en', messageCode, messageParams) }
}

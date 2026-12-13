import { CUSTOMER_NAME_MAX } from './customer-name'

// Row 249 rulings: the other names a partner create stores in a 255 character column (Delivery.pickupName,
// pickupBusinessName, dropoffBusinessName) failed the same way as the customer's name did: a longer one reached the
// database and came back as a bare 500. They keep to the same 100 characters, each refused in its own words (a fixed
// sentence with its own code in src/localization/error-sentences.ts, so each app can word it in Greek).
export const PICKUP_NAME_LENGTH_SENTENCE = 'Write the pickup contact name in 100 characters or fewer.'
export const PICKUP_BUSINESS_NAME_LENGTH_SENTENCE = 'Write the pickup business name in 100 characters or fewer.'
export const DROPOFF_BUSINESS_NAME_LENGTH_SENTENCE = "Write the customer's business name in 100 characters or fewer."

// The names a partner create sends, as far as this check reads them. Optional, because a missing name is the input
// class's business, not this check's.
interface OrderNames {
  pickupName?: string | null
  pickupBusinessName?: string | null
  dropoffBusinessName?: string | null
}

// The sentence for the first name over the limit, or null when all fit. Counted as sent, like the customer's name.
export function orderNameLengthRefusal(names: OrderNames): string | null {
  if ((names.pickupName ?? '').length > CUSTOMER_NAME_MAX) return PICKUP_NAME_LENGTH_SENTENCE
  if ((names.pickupBusinessName ?? '').length > CUSTOMER_NAME_MAX) return PICKUP_BUSINESS_NAME_LENGTH_SENTENCE
  if ((names.dropoffBusinessName ?? '').length > CUSTOMER_NAME_MAX) return DROPOFF_BUSINESS_NAME_LENGTH_SENTENCE
  return null
}

// Row 249: the customer's name, on an order (Delivery.dropoffName) and on a saved customer (SavedCustomer.name).
// Both columns hold 255 characters, and nothing checked the length before, so a longer name failed at the
// database write as a bare 500. The limit is 100: no real name needs more, and a rider reads it on a phone.
// request-web's CUSTOMER_NAME_MAX (src/modules/manual-request/utils/orderForm.ts) says the same before sending.
export const CUSTOMER_NAME_MAX = 100

// The refusal a restaurant reads, coded CUSTOMER_NAME_LENGTH in src/localization/error-sentences.ts.
export const CUSTOMER_NAME_LENGTH_SENTENCE = 'Write the customer name in 100 characters or fewer.'

// True when the name is over the limit. Counted as sent: request-web trims it before sending, and a saved
// customer's name is trimmed before this is asked. A missing name is not this check's business (the input
// class refuses it), so it counts as short rather than throwing here.
export function isCustomerNameTooLong(name: string | null | undefined): boolean {
  return (name ?? '').length > CUSTOMER_NAME_MAX
}

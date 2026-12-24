// Row 281: an order's notes are stored in 255 character columns (Delivery.pickupNotes, dropoffNotes,
// dropoffSellerNotes), and nothing checked their length, so a longer one failed at the database write as a bare 500.
// request-web's DELIVERY_NOTE_COLUMN_MAX (src/modules/manual-request/utils/orderForm.ts) says the same before sending.
const DELIVERY_NOTE_MAX = 255

// Row 401: the longest order reference a partner create or edit may send. request-web stops the restaurant at 100
// (ORDER_REFERENCE_MAX_LENGTH, orderForm.ts); this is larger because the legs of an order store the typed text, a # and
// a quote id of 25 characters, and request-web sends that stored value back when it adds a missing box.
export const ORDER_REFERENCE_MAX = 150

// The refusals a restaurant reads: fixed sentences, each with its own code in src/localization/error-sentences.ts, so
// each app can word it in the reader's language. Both drop off notes share one: to the restaurant they are one note.
export const PICKUP_NOTE_LENGTH_SENTENCE = 'Write the pickup note in 255 characters or fewer.'
export const DROPOFF_NOTE_LENGTH_SENTENCE = 'Write the drop off note in 255 characters or fewer.'

// The notes a partner create or edit sends, as far as this check reads them. Optional, because an edit may leave a note
// out, which keeps the stored one (row 178).
interface OrderNotes {
  pickupNotes?: string | null
  dropoffNotes?: string | null
  dropoffSellerNotes?: string | null
}

// Counted the way Postgres counts a VarChar: `[...note]` splits a text by character, while `.length` counts an emoji as
// two and would refuse a note that fits.
const isTooLong = (note: string | null | undefined): boolean => [...(note ?? '')].length > DELIVERY_NOTE_MAX

// The sentence for the first note over the limit, or null when all fit. A note is never shortened to make it fit.
export function noteLengthRefusal(notes: OrderNotes): string | null {
  if (isTooLong(notes.pickupNotes)) return PICKUP_NOTE_LENGTH_SENTENCE
  if (isTooLong(notes.dropoffNotes) || isTooLong(notes.dropoffSellerNotes)) return DROPOFF_NOTE_LENGTH_SENTENCE
  return null
}

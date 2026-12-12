// Row 266: an order carries its drop off note twice. `dropoffSellerNotes` is the restaurant's note alone, which the
// rider app shows as the restaurant's. `dropoffNotes` is what admin shows: request-web puts this order's floor and
// doorbell in front of the same note, as one English line ("Floor: 3 · Doorbell: Papadopoulou", its
// `composeAdminNote`), then a line break, then the note cut to fit the column. A restaurant's edit sends only
// `dropoffNotes`, so these rules keep the rider's copy following it.
//
// ⚠ The line's shape is a copy of request-web's `composeAdminNote` (src/modules/manual-request/utils/orderForm.ts)
// and of the rider app's `customerNoteOf` (src/utilities/jobCard.ts). Change all three together.

type DropoffNoteFields = {
  dropoffNotes: string | null
  dropoffSellerNotes: string | null
  dropoffFloor: string | null
  dropoffDoorbell: string | null
}

// Delivery.dropoffSellerNotes is a VarChar(255).
const SELLER_NOTE_MAX = 255

// "Floor: 3", "Doorbell: Papadopoulou" or both joined by " · ", as the whole first line.
const FLOOR_LINE_SHAPE = /^(?:Floor: .+?(?: · Doorbell: .+)?|Doorbell: .+)$/

const clean = (text: string | null | undefined): string => text?.trim() ?? ''

// The line request-web would put first for this order's own floor and doorbell, or '' when both are empty.
function floorLineOf(order: Pick<DropoffNoteFields, 'dropoffFloor' | 'dropoffDoorbell'>): string {
  const floor = clean(order.dropoffFloor)
  const doorbell = clean(order.dropoffDoorbell)
  return [floor ? `Floor: ${floor}` : '', doorbell ? `Doorbell: ${doorbell}` : ''].filter(Boolean).join(' · ')
}

// The note in a `dropoffNotes` text with admin's floor and doorbell line taken off the front, and whether a line was
// there. The line comes off only when the order has a floor or a doorbell of its own (so the rider reads them in the
// address), and when it is this order's line or has its shape: an admin may have changed the floor since, which
// leaves the old floor in the text. An order with neither keeps the whole text, as that line is then the only place
// its floor is said.
export function noteBehindFloorLine(
  notes: string | null | undefined,
  order: Pick<DropoffNoteFields, 'dropoffFloor' | 'dropoffDoorbell'>
): { note: string; hadLine: boolean } {
  const text = clean(notes)
  const ownLine = floorLineOf(order)
  if (!ownLine) return { note: text, hadLine: false }
  const breakAt = text.indexOf('\n')
  const firstLine = breakAt === -1 ? text : text.slice(0, breakAt)
  if (firstLine !== ownLine && !FLOOR_LINE_SHAPE.test(firstLine.trim())) return { note: text, hadLine: false }
  return { note: breakAt === -1 ? '' : text.slice(breakAt + 1).trim(), hadLine: true }
}

// What a restaurant's edit writes to `dropoffSellerNotes`: undefined (Prisma then leaves the column as it is) when
// the edit leaves the note out, or when the two fields did not say the same note before it (a restaurant system
// that keeps a customer's note and its own apart, so the edit is the customer's note only). Otherwise the edited
// note without the floor line, so the rider reads the note the restaurant now sees.
export function sellerNoteAfterEdit(
  order: DropoffNoteFields,
  sentDropoffNotes: string | undefined
): string | undefined {
  if (sentDropoffNotes === undefined) return undefined
  const before = noteBehindFloorLine(order.dropoffNotes, order)
  const seller = clean(order.dropoffSellerNotes)
  // Behind a line the note may have been cut to fit the column, so the rider's copy then starts with it.
  const sameNote = before.note === seller || (before.hadLine && before.note !== '' && seller.startsWith(before.note))
  if (!sameNote) return undefined
  // `Array.from` splits by character (code point), the way Postgres counts a VarChar, so an emoji is never cut in half.
  return Array.from(noteBehindFloorLine(sentDropoffNotes, order).note).slice(0, SELLER_NOTE_MAX).join('')
}

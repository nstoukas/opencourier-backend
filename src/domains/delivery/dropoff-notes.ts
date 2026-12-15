// Row 266: an order carries its drop off note twice. `dropoffSellerNotes` is the restaurant's note alone, which the
// rider app shows as the restaurant's. `dropoffNotes` is what admin shows: request-web puts this order's floor and
// doorbell in front of the same note, as one English line ("Floor: 3 · Doorbell: Papadopoulou", its
// `composeAdminNote`), then a line break, then the note cut to fit the column. A restaurant's edit sends only
// `dropoffNotes`, so these rules keep the rider's copy following it.
//
// ⚠ The line is a copy of request-web's `composeAdminNote` (src/modules/manual-request/utils/orderForm.ts) and of the
// rider app's `adminFloorLine` (src/utilities/jobCard.ts). Change all three together.

type DropoffNoteFields = {
  dropoffNotes: string | null
  dropoffSellerNotes: string | null
  dropoffFloor: string | null
  dropoffDoorbell: string | null
}

const clean = (text: string | null | undefined): string => text?.trim() ?? ''

// The line request-web would put first for this order's own floor and doorbell, or '' when both are empty.
function floorLineOf(order: Pick<DropoffNoteFields, 'dropoffFloor' | 'dropoffDoorbell'>): string {
  const floor = clean(order.dropoffFloor)
  const doorbell = clean(order.dropoffDoorbell)
  return [floor ? `Floor: ${floor}` : '', doorbell ? `Doorbell: ${doorbell}` : ''].filter(Boolean).join(' · ')
}

// The note in a `dropoffNotes` text with admin's floor and doorbell line taken off the front, and whether a line was
// there. The line comes off only when it is exactly this order's own line, made again from its floor and doorbell,
// which the rider already reads in the address. A first line that differs (the restaurant corrected the floor by hand
// in its edit, or a note that merely starts with "Floor: ") is the restaurant's words and stays, so the rider reads
// it (row 266's review). An order with no floor or doorbell keeps the whole text, as that line is then the only place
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
  if (firstLine !== ownLine) return { note: text, hadLine: false }
  return { note: breakAt === -1 ? '' : text.slice(breakAt + 1).trim(), hadLine: true }
}

// What a restaurant's edit writes to `dropoffSellerNotes`: undefined (Prisma then leaves the column as it is) when
// the edit leaves the note out, when it leaves the note as it was, or when the two fields did not say the same note
// before it (a restaurant system that keeps a customer's note and its own apart, so the edit is the customer's note
// only). Otherwise the edited note without this order's floor line, whole, so the rider reads the note the restaurant
// now sees.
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
  const after = noteBehindFloorLine(sentDropoffNotes, order)
  // An edit that sends the note back as it was (it changed some other field) keeps the rider's copy, which may hold
  // more than the admin text had room for behind the line: only a changed note replaces it.
  if (after.note === before.note) return undefined
  // Never cut: both columns are VarChar(255) and the text sent must fit `dropoffNotes`, so what is left of it always
  // fits the rider's copy. A longer text is refused before it gets here (note-limits.ts), never saved shortened.
  return after.note
}

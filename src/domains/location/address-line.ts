import { LocationEntity } from './entities/location.entity'
import { streetLine } from './street-line'

type AddressParts = Pick<
  LocationEntity,
  'street' | 'houseNumber' | 'addressLine1' | 'addressLine2' | 'formattedAddress' | 'area' | 'city'
>

// The text without the spaces around it; '' for null.
const clean = (text: string | null): string => text?.trim() ?? ''

// True when `whole` begins with `piece` as whole words: "Ερμού 5, Βόλος" begins with "Ερμού 5" and "Ερμού 50" does not.
const beginsWith = (whole: string, piece: string): boolean =>
  whole === piece || (/^[\s,]/.test(whole.slice(piece.length)) && whole.startsWith(piece))

// Row 364: a whole address on one line for dispatch: the street with its number, the second line, the neighbourhood and
// the town ("Κουμουνδούρου 20, Μεταμόρφωση, Βόλος"). Null when nothing is known. A house number may show twice, never
// be missing. Admin screens only: it says where a customer lives.
export function addressLine(location: AddressParts): string | null {
  const street = clean(location.street)
  const houseNumber = clean(location.houseNumber)
  const secondLine = clean(location.addressLine2)
  const area = clean(location.area)
  const town = clean(location.city)

  let parts = [streetLine({ street, houseNumber }), secondLine, area, town]
  if (!street || !houseNumber) {
    // The number may stand only in the first line or in the address as it was saved, so everything known is shown. A
    // piece is left out only when another one begins with it, which loses nothing.
    const saved = clean(location.formattedAddress)
    const known = [street, clean(location.addressLine1), secondLine, saved]
    const needed = known.filter(
      (piece, index) =>
        !known.some((other, i) => i !== index && beginsWith(other, piece) && (other !== piece || i < index))
    )
    // A number with no street always stands first by itself: "25" is not the "25" of "25 Μαρτίου". The saved address
    // names the town itself, and sometimes the neighbourhood.
    parts = [street ? '' : houseNumber, ...needed, saved.includes(area) ? '' : area, saved ? '' : town]
  }
  const line = parts.filter(Boolean).join(', ')
  return line || null
}

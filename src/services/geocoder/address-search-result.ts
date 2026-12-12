// Spec 0073 (AC-1, AC-2): what an address search passes on from the address service's answer. Only the
// fields the restaurant portal reads, in Nominatim's own shape, so the portal's row 239 helpers keep
// working unchanged. Everything else the service sends (its licence line, osm ids, bounding box, class)
// stops here.

// The parts of an address the portal reads. Each is text when the service knows it, else absent.
export interface AddressParts {
  house_number?: string
  road?: string
  city?: string
  town?: string
  village?: string
  suburb?: string
  neighbourhood?: string
  city_district?: string
  state?: string
  postcode?: string
  country_code?: string
}

// One place found. `lat` and `lon` stay text, as the service sends them and the portal reads them.
export interface AddressSearchResult {
  place_id: number
  lat: string
  lon: string
  display_name: string
  address: AddressParts
}

// The address parts copied, in one list, so a part is added in one place.
// `(keyof AddressParts)[]` means "a list of the field names of AddressParts": a misspelt name fails to compile.
export const ADDRESS_PARTS: (keyof AddressParts)[] = [
  'house_number',
  'road',
  'city',
  'town',
  'village',
  'suburb',
  'neighbourhood',
  'city_district',
  'state',
  'postcode',
  'country_code',
]

const isText = (value: unknown): value is string => typeof value === 'string'

// A coordinate as the service writes it: text that reads as a finite number.
const isCoordinate = (value: unknown): value is string => isText(value) && Number.isFinite(Number.parseFloat(value))

// One entry of the service's answer, cut down to the fields above, or null when it lacks what the portal
// needs to show and place it (an id, a point and a line of text). An address part that is not text is
// left out rather than refusing the whole entry.
export function toAddressSearchResult(entry: unknown): AddressSearchResult | null {
  if (typeof entry !== 'object' || entry === null) {
    return null
  }
  // `as Record<string, unknown>` reads the entry as an object with any keys whose values are not yet
  // known; each one is checked before it is used.
  const raw = entry as Record<string, unknown>
  const placeId = raw.place_id
  if (typeof placeId !== 'number' || !Number.isFinite(placeId)) {
    return null
  }
  if (!isCoordinate(raw.lat) || !isCoordinate(raw.lon) || !isText(raw.display_name)) {
    return null
  }
  const address: AddressParts = {}
  const rawAddress =
    typeof raw.address === 'object' && raw.address !== null ? (raw.address as Record<string, unknown>) : {}
  for (const part of ADDRESS_PARTS) {
    const value = rawAddress[part]
    if (isText(value)) {
      address[part] = value
    }
  }
  return { place_id: placeId, lat: raw.lat, lon: raw.lon, display_name: raw.display_name, address }
}

import { LocationEntity } from './entities/location.entity'

// Row 279: the street with its house number, for an address line a person reads. A partner may send the number inside
// the street or in its own field, and the two are joined as they came. A street that already holds its number then
// reads "Ermou 120 120": the operator's rule is that twice is better than missing, and no check of the street's text
// can tell that repeat from "Parodos 3" at number 3. Never for an offer's area, which shows no number (`dropoffAreaFor`).
// `Pick` takes just these two fields from LocationEntity, so any object that has them can be passed.
export function streetLine(location: Pick<LocationEntity, 'street' | 'houseNumber'>): string {
  return [location.street, location.houseNumber].filter(Boolean).join(' ')
}

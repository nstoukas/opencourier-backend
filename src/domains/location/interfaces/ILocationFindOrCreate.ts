import { EnumCountryCode } from '@prisma/types'

export interface ILocationFindOrCreate {
  // The street in its first entry; none when it is left out or empty (row 332).
  streetAddress?: string[]
  city: string
  zipCode: string
  state: string
  countryCode: EnumCountryCode
  latitude: number
  longitude: number
  houseNumber?: string
}

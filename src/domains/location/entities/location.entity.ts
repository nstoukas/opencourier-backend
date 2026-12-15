import { EnumCountryCode, Location } from '@prisma/types'

// Spec 0078 (AC-2): `isAreaOnly` is left out of the entity on purpose. Only the customer eraser's own query and
// `findByAddress` read it, so a row carrying just a neighbourhood looks like any other row everywhere else.
// `Omit<Location, 'isAreaOnly'>` is the Location type without that one field.
export type LocationColumns = Omit<Location, 'isAreaOnly'>

export class LocationEntity implements LocationColumns {
  id: string
  addressLine1: string | null
  addressLine2: string | null
  city: string | null
  state: string | null
  street: string | null
  zipCode: string | null
  countryCode: EnumCountryCode
  stateCode: string | null
  houseNumber: string | null
  longitude: number
  latitude: number
  formattedAddress: string | null
  // Spec 0072: the neighbourhood's Greek name from the reverse lookup, or null. Readers show it through
  // dropoffAreaFor (src/domains/delivery/dropoff-area.ts), never as it is.
  area: string | null

  createdAt: Date
  updatedAt: Date

  constructor(data: LocationColumns) {
    this.id = data.id
    this.addressLine1 = data.addressLine1
    this.addressLine2 = data.addressLine2
    this.city = data.city
    this.state = data.state
    this.street = data.street
    this.zipCode = data.zipCode
    this.countryCode = data.countryCode
    this.stateCode = data.stateCode
    this.houseNumber = data.houseNumber
    this.longitude = data.longitude
    this.latitude = data.latitude
    this.formattedAddress = data.formattedAddress
    this.area = data.area

    this.createdAt = data.createdAt
    this.updatedAt = data.updatedAt
  }
}

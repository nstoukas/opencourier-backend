import { Prisma } from '@prisma/types'

export type LocationFindByAddressArgs = Partial<
  Pick<Prisma.LocationWhereInput, 'street' | 'zipCode' | 'state' | 'countryCode' | 'city' | 'latitude' | 'longitude'>
> & {
  // Row 279: always given, so no caller can forget it; null means the address came with no number.
  houseNumber: string | null
}

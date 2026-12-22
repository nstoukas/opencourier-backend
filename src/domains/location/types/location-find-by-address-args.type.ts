import { Prisma } from '@prisma/types'

export type LocationFindByAddressArgs = Partial<
  Pick<Prisma.LocationWhereInput, 'zipCode' | 'state' | 'countryCode' | 'city' | 'latitude' | 'longitude'>
> & {
  // Row 331: always given, like the number below; null means the address came with no street.
  street: string | null
  // Row 279: always given, so no caller can forget it; null means the address came with no number.
  houseNumber: string | null
}

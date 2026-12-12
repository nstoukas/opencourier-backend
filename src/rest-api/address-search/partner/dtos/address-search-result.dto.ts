import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger'
import { AddressParts, AddressSearchResult } from 'src/services/geocoder/address-search-result'

// The API description of one search answer (spec 0073, AC-1). The route returns the service's objects as
// they are; these classes only tell Swagger their shape. `implements` makes TypeScript check that the
// class has every field of the interface, so the two cannot drift apart.
export class AddressPartsDto implements AddressParts {
  @ApiPropertyOptional() house_number?: string
  @ApiPropertyOptional() road?: string
  @ApiPropertyOptional() city?: string
  @ApiPropertyOptional() town?: string
  @ApiPropertyOptional() village?: string
  @ApiPropertyOptional() suburb?: string
  @ApiPropertyOptional() neighbourhood?: string
  @ApiPropertyOptional() city_district?: string
  @ApiPropertyOptional() state?: string
  @ApiPropertyOptional() postcode?: string
  @ApiPropertyOptional() country_code?: string
}

export class AddressSearchResultDto implements AddressSearchResult {
  @ApiProperty({ description: "The service's id for the place (the portal's list key)" })
  place_id!: number

  @ApiProperty({ description: 'Latitude, as text' })
  lat!: string

  @ApiProperty({ description: 'Longitude, as text' })
  lon!: string

  @ApiProperty({ description: 'The whole address on one line, Greek first' })
  display_name!: string

  @ApiProperty({ type: AddressPartsDto })
  address!: AddressPartsDto
}

import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger'
import { Type } from 'class-transformer'
import { IsIn, IsOptional, IsString, Matches, MaxLength } from 'class-validator'

// The two result counts the portal asks for: 10 for the search list, 1 for Show on map and the pickup
// fallback (spec 0073, AC-2).
export const ADDRESS_SEARCH_LIMITS = [1, 10]
export const ADDRESS_SEARCH_DEFAULT_LIMIT = 10
export const ADDRESS_SEARCH_MAX_LENGTH = 200

// The query string of GET /address-search. Anything else is refused with 400 before the service is asked.
export class AddressSearchArgs {
  @ApiProperty({ type: String, description: 'What was typed: any text with a letter or digit, up to 200 characters' })
  // A missing `q` fails @IsString (400). The global pipe converts by declared type, so a `q` sent twice
  // arrives joined into one text and is checked like any other.
  @IsString()
  @MaxLength(ADDRESS_SEARCH_MAX_LENGTH)
  // At least one character that is not a space: a blank search is the same as none.
  @Matches(/\S/, { message: 'q must not be empty' })
  q!: string

  @ApiPropertyOptional({
    type: Number,
    enum: ADDRESS_SEARCH_LIMITS,
    description: 'How many places, 1 or 10 (default 10)',
  })
  @IsOptional()
  // @Type turns the query string's text "1" into the number 1 before @IsIn checks it.
  @Type(() => Number)
  @IsIn(ADDRESS_SEARCH_LIMITS)
  limit?: number
}

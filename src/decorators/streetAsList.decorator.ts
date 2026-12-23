import { BadRequestException } from '@nestjs/common'
import { Transform } from 'class-transformer'
import { withoutUnstorable } from 'src/utils/storableText'

// Location.street is a VarChar(255).
const LONGEST_STREET = 255

/**
 * Reads the street of an address, sent as text or as a list of texts (row 332).
 *
 * The code stores the first entry of a list, so "Κοραή 5" sent as plain text was stored as "Κ", its first letter. Here
 * both become a list with the whole street in one entry (a street sent in several lines is joined with commas), or an
 * empty list when there is no street: null, an empty text, or only spaces. Tabs and line breaks become one space. Anything
 * else is refused, as is a street longer than the database keeps.
 *
 * `obj[key]` is the value as it was sent, before the global ValidationPipe turns it into something else. A street left out
 * altogether never comes through here, so the reader must allow for undefined.
 */
export function StreetAsList(): PropertyDecorator {
  return Transform(({ obj, key }) => {
    const sent: unknown = obj[key] ?? []
    const lines: unknown[] = Array.isArray(sent) ? sent : [sent]
    const texts = lines.map((line) => {
      if (typeof line !== 'string') {
        throw new BadRequestException(`${key} must be sent as text, or as a list of texts`)
      }
      // `\s+` is any run of spaces, tabs and line breaks.
      return withoutUnstorable(line).replace(/\s+/g, ' ').trim()
    })
    const street = texts.filter(Boolean).join(', ')
    if (street.length > LONGEST_STREET) {
      throw new BadRequestException(`${key} must be ${LONGEST_STREET} characters or fewer`)
    }
    return street ? [street] : []
  })
}

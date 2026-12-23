import { BadRequestException } from '@nestjs/common'
import { Transform } from 'class-transformer'

/**
 * Reads the street of an address, sent as text or as a list of texts (row 332).
 *
 * The code stores the first entry of a list, so "Κοραή 5" sent as plain text was stored as "Κ", its first letter. Here
 * both become a list with the whole street in one entry (a street sent in several lines is joined with commas), or an
 * empty list when there is no street: null, an empty text, or only spaces. Anything else is refused.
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
      return line.trim()
    })
    const street = texts.filter(Boolean).join(', ')
    return street ? [street] : []
  })
}

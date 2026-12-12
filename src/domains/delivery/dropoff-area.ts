import { Language } from 'src/localization/translate'
import { toLatin } from 'src/localization/elot743'

// Spec 0072 (AC-4, AC-5): the one rule for the drop off area a reader sees, used by every reader (the offer push, the
// courier offer list, Earnings, statements and the admin's time worked card). The location's neighbourhood when the
// lookup found one, else the co-op's town name setting, else nothing; in Latin letters (ELOT 743) when the reader's
// language is English, as stored when it is Greek.
//
// It takes only the stored `area` and the town, never a street, a house number or the location's `city`, so the
// customer's door can never reach a lock screen through it (spec 0003, AC-10). `''` means "nothing to show"; a reader
// whose field is nullable turns that into null.
export function dropoffAreaFor(
  area: string | null | undefined,
  townName: string | null | undefined,
  language: Language
): string {
  const name = area?.trim() || townName?.trim() || ''
  return language === 'en' ? toLatin(name) : name
}

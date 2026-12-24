import { CountryCode, parsePhoneNumberFromString } from 'libphonenumber-js'
import { DEFAULT_PHONE_REGION } from 'src/constants'

// Row 384: a Greek number written with a 0 before it, "+30 (0)691 234 5678", without that 0: no phone can dial it so. The
// library drops such a 0 for the countries that use one, and Greece is not one of them. `(?=...)` looks ahead without
// taking: the 0 goes only when a whole Greek number, 10 digits, follows it. The spaces and brackets around stay.
export function withoutExtraZero(typed: string): string {
  return typed.replace(/^(\s*(?:\+|00)\s*30[\s.-]*)(?:\(\s*0\s*\)|0)[\s.-]*(?=(?:[\s().-]*[0-9]){10}[\s().-]*$)/, '$1')
}

// Turns what a restaurant typed ("6912345678", "+30 691 234 5678", "0030 6912345678") into one
// stored form (E.164, "+306912345678"), so the same phone is always the same customer (spec 0005, AC-4).
// A number with no country code is read as Greek. Landlines and foreign numbers are accepted; only
// something that cannot be a phone number at all gives null.
// `as CountryCode` tells TypeScript the constant 'GR' is one of the library's country codes.
export function normalisePhone(input: string): string | null {
  const parsed = parsePhoneNumberFromString(withoutExtraZero(input), DEFAULT_PHONE_REGION as CountryCode)
  if (!parsed || !parsed.isPossible()) {
    return null
  }
  return parsed.number
}

// The digits every spelling of this phone ends with, for a first search in the database. The country code and a "0"
// written before the number ("+33 (0)6 12 34 56 78") are left out, because people write those in different ways, and
// what is left is as long as the country's numbers are: 10 digits in Greece, 9 in France, 7 for some German ones.
// `phone` is in the stored form (+30…), as normalisePhone answers it.
export function nationalDigits(phone: string): string {
  return parsePhoneNumberFromString(phone)?.nationalNumber ?? phone.replace(/\D/g, '')
}

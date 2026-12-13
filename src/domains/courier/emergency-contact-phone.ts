// Row 227: the rider's emergency contact is the number the co-op calls during an SOS, so it must be one a
// phone can dial from anywhere. The screen asks for the country code, so the number must start with +.
// Spaces, dashes, dots and brackets are allowed while typing and removed before saving, as for the
// dispatch line (src/domains/config/dispatch-phone-number.ts, row 72), so the stored number is exactly
// what gets dialled. Nothing else is checked: the rider is trusted with whose number it is.

// + then the country code (which never starts with 0) and the rest: 7 to 15 digits in all, the
// international limit (E.164). "123" and a number without its country code are refused.
const INTERNATIONAL_NUMBER = /^\+[1-9][0-9]{6,14}$/

// The refusal (400), coded EMERGENCY_PHONE_NOT_INTERNATIONAL in src/localization/error-sentences.ts.
export const EMERGENCY_PHONE_NOT_INTERNATIONAL_MESSAGE =
  'Write the number with + and the country code, for example +30 691 234 5678.'

// Returns the number as it will be stored: '' clears it (an empty or blank value stays allowed), null
// means it is not an international number.
export function normalizeEmergencyContactPhone(typed: string): string | null {
  const compact = typed.replace(/[\s().-]/g, '')
  if (compact === '') {
    return ''
  }
  return INTERNATIONAL_NUMBER.test(compact) ? compact : null
}

// Row 269: what an admin's edit of the rider page does to the emergency phone. The page sends the whole form, so the phone
// usually comes back as it was: that is never refused, even when the stored number is an old one that is not
// international (an unrelated edit, such as the rider's name, must still save; decision run8.21). Only a changed number
// is checked by the rule above.
export type EmergencyPhoneEdit =
  | { kind: 'unchanged' } // not sent, or the number stored
  | { kind: 'refused' } // a new number that is not international
  | { kind: 'set'; phone: string | null } // the number to store; null clears it

export function emergencyPhoneEdit(typed: string | null | undefined, stored: string | null): EmergencyPhoneEdit {
  if (typed === undefined) return { kind: 'unchanged' }
  const trimmed = (typed ?? '').trim()
  // The same number once spaces, dashes, dots and brackets are taken out of both sides: an old stored number may hold
  // them too, so stripping only the typed side would call it changed and refuse it.
  const strip = (phone: string) => phone.replace(/[\s().-]/g, '')
  if (strip(trimmed) === strip(stored ?? '')) return { kind: 'unchanged' }
  const normalized = normalizeEmergencyContactPhone(trimmed)
  if (normalized === null) return { kind: 'refused' }
  return { kind: 'set', phone: normalized || null }
}

// Row 227: the rider's emergency contact is the number the co-op calls during an SOS, so it must be one a
// phone can dial from anywhere. The screen asks for the country code, so the number must start with +.
// Spaces, dashes, dots and brackets are allowed while typing and removed before saving, as for the
// dispatch line (src/domains/config/dispatch-phone-number.ts, row 72), so the stored number is exactly
// what gets dialled. Nothing else is checked: the rider is trusted with whose number it is.

// + then the country code (which never starts with 0) and the rest: 7 to 15 digits in all, the
// international limit (E.164). "123" and a number without its country code are refused. `(?!300)`: so is any other
// Greek number that starts with 0, since none does (row 349). Italian ones do, and stay as typed.
const INTERNATIONAL_NUMBER = /^\+(?!300)[1-9][0-9]{6,14}$/

// The refusal (400), coded EMERGENCY_PHONE_NOT_INTERNATIONAL in src/localization/error-sentences.ts.
export const EMERGENCY_PHONE_NOT_INTERNATIONAL_MESSAGE =
  'Write the number with + and the country code, for example +30 691 234 5678.'

// Returns the number as it will be stored: '' clears it (an empty or blank value stays allowed), null
// means it is not an international number.
export function normalizeEmergencyContactPhone(typed: string): string | null {
  // Row 349: a Greek number written with a 0 before it, "+30 (0)691 234 5678", loses that 0, because no phone can dial it so.
  // `(?=...)` looks ahead without taking: the 0 goes only when a whole Greek number, 10 digits, follows it.
  const compact = typed.replace(/[\s().-]/g, '').replace(/^\+300(?=[0-9]{10}$)/, '+30')
  if (compact === '') {
    return ''
  }
  return INTERNATIONAL_NUMBER.test(compact) ? compact : null
}

// Row 349: a stored number as it is shown and dialled. One saved with the extra 0 before this rule comes out without it;
// any other old number is given as it is stored.
export function dialableEmergencyPhone(stored: string | null): string | null {
  return stored?.startsWith('+300') ? normalizeEmergencyContactPhone(stored) ?? stored : stored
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
  if (normalized === (stored ?? '')) return { kind: 'unchanged' } // the stored number, typed with the extra 0
  return { kind: 'set', phone: normalized || null }
}

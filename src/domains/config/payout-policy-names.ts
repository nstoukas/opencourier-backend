import { PayoutPolicyName } from 'src/shared-types/config'

// Row 390: what a payout policy is called, in Greek and in English, kept beside the menu of percentages. A name never
// decides pay: the code and its percentage do.
const POLICY_CODE = /^[A-Z0-9_]+$/
export const POLICY_NAME_MAX_LENGTH = 60

// The names as sent or stored, trimmed, or null when anything in them is not a code with a Greek and an English name.
export function payoutPolicyNamesOrNull(value: unknown): Record<string, PayoutPolicyName> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const names: Record<string, PayoutPolicyName> = {}
  for (const [code, name] of Object.entries(value)) {
    if (!POLICY_CODE.test(code) || typeof name !== 'object' || name === null) return null
    const el = nameTextOrNull(name.el)
    const en = nameTextOrNull(name.en)
    if (el === null || en === null) return null
    names[code] = { el, en }
  }
  return names
}

function nameTextOrNull(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const text = value.trim()
  return text !== '' && text.length <= POLICY_NAME_MAX_LENGTH ? text : null
}

// A policy's saved name in one language, or null when it has none.
export function savedPolicyName(
  names: Record<string, PayoutPolicyName> | undefined,
  code: string,
  lang: 'el' | 'en'
): string | null {
  // hasOwnProperty.call looks only at the names themselves, never at what every object inherits ('constructor').
  if (!names || !Object.prototype.hasOwnProperty.call(names, code)) return null
  return names[code]?.[lang] ?? null
}

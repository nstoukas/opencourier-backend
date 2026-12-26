import { ConfigKey } from 'src/shared-types/config'
import { KeptText, KnownCustomers, namesACustomer, textCode } from './kept-text'
import { secretCode } from './secret-code'

// Spec 0114: the settings texts an admin types that sit deep inside a value (a payout policy's names, the one tap chat
// replies), and the policies' own codes, which the dashboard builds from the English name. In the cleaned copy, one that
// holds a mobile, an email or a customer becomes a code. The settings are chosen by key, because the others hold the
// co-op's own phone and email. Pure functions, no database.

// Every text inside these is searched.
export const TEXT_SETTINGS: readonly string[] = [
  ConfigKey.REASSIGNMENT_PAYOUT_POLICY_NAMES,
  ConfigKey.CHAT_QUICK_REPLIES_DISPATCH,
  ConfigKey.CHAT_QUICK_REPLIES_DISPATCH_PARTNER,
  ConfigKey.CHAT_QUICK_REPLIES_COURIER,
]

// These hold policy codes: the first two as an object's keys, the last two as the whole value.
export const CODE_SETTINGS: readonly string[] = [
  ConfigKey.REASSIGNMENT_PAYOUT_POLICIES,
  ConfigKey.REASSIGNMENT_PAYOUT_POLICY_NAMES,
  ConfigKey.REASSIGNMENT_PAYOUT_DEFAULT_POLICY,
  ConfigKey.CANCELLATION_PAYOUT_POLICY,
]

// `new Set` drops the repeated key: the names are in both lists.
export const SEARCHED_SETTINGS: readonly string[] = [...new Set([...TEXT_SETTINGS, ...CODE_SETTINGS])]

// Where else a policy's code is kept: on the orders, the removal requests, the payments and the events.
export const POLICY_CODE_COLUMNS: readonly KeptText[] = [
  { table: 'Delivery', column: 'cancellationPayoutPolicy' },
  { table: 'DeliveryRemovalRequest', column: 'payPolicy' },
  { table: 'CourierCompensation', column: 'policy' },
  { table: 'DeliveryEvent', column: 'messageParams', param: 'policy' },
]

// One settings value as the database holds it.
export interface StoredSetting {
  table: 'Config' | 'SettingChange'
  // Config has no id: its key is its id.
  id: string
  key: string
  column: 'value' | 'oldValue' | 'newValue'
  // Config's is text, which for most settings is JSON. SettingChange's is real JSON, already read.
  value: unknown
}

export interface CleanedSetting {
  // The same row, with its value cleaned.
  setting: StoredSetting
  // The different texts and policy codes that were replaced. Both empty: nothing changed. Never logged.
  texts: Set<string>
  codes: Set<string>
}

// Plain text in Config, never JSON.
const PLAIN_TEXT_SETTINGS: readonly string[] = [
  ConfigKey.REASSIGNMENT_PAYOUT_DEFAULT_POLICY,
  ConfigKey.CANCELLATION_PAYOUT_POLICY,
]

// Already a code (textCode or policyCode): never judged again, so a second run changes nothing.
const ALREADY_A_CODE = /^(?:Ref [0-9a-f]{8}|POLICY_[0-9A-F]{8})$/

// The number the dashboard adds when a code is taken: RAIN_PAY_2.
const TAKEN_CODE_NUMBER = /_(?:[2-9]|[1-9][0-9]+)$/

// The code the dashboard gives a new policy with this English name. A copy of `newCode` in adminweb's
// src/utils/payoutPolicyForm.ts, without its number for a taken code: change both together. Empty when the name has no Latin
// letter or digit (the dashboard then uses POLICY).
function codeFromName(englishName: string): string {
  return (
    englishName
      // NFD splits "é" into "e" and its accent, and \u0300-\u036f are the accents, so "Café" is CAFE.
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toUpperCase()
      .replace(/[^A-Z0-9]+/g, '_')
      .replace(/^_|_$/g, '')
  )
}

// The name's code read as words, only for judging: a space for each underscore, and one between a letter and a digit that
// touch, so BONUS6941234567 is read as "BONUS 6941234567". `(?=...)` means "right before this", and `$&` is what was found.
function codeForm(text: string): string {
  return codeFromName(text)
    .replace(/_/g, ' ')
    .replace(/[A-Z](?=[0-9])|[0-9](?=[A-Z])/g, '$& ')
}

// Asked twice: of the text as typed, and of its code form. The second finds a number glued to a Latin word ("tel6941234567")
// or cut by signs the pattern does not know ("6941/234567"), so whatever is found in a policy's code is found in its name too.
function breaksTheRule(text: string, known: KnownCustomers): boolean {
  if (ALREADY_A_CODE.test(text)) return false
  return namesACustomer(text, null, known) || namesACustomer(codeForm(text), null, known)
}

// With one run's secret the same old code always gets the same new one, in the form the app accepts for a policy's code.
function policyCode(code: string, secret: Buffer): string {
  return `POLICY_${secretCode('POLICY', code, secret).toUpperCase()}`
}

// The policy codes to replace, each with its new code: those that break the rule themselves, and those built from an
// English name that does (an email leaves NIKOS_EXAMPLE_GR, which nothing else could recognise). `otherCodes` are the
// codes found outside the settings.
export function policyCodesToReplace(
  settings: readonly StoredSetting[],
  otherCodes: readonly string[],
  known: KnownCustomers,
  secret: Buffer
): Map<string, string> {
  const fromABadName = new Set(
    settings
      .flatMap(englishNamesIn)
      .filter(({ code, name }) => wasBuiltFrom(code, name) && breaksTheRule(name, known))
      .map(({ code }) => code)
  )
  const codes = new Set([...settings.flatMap(policyCodesIn), ...otherCodes])
  const bad = [...codes].filter(
    (code) => !ALREADY_A_CODE.test(code) && (fromABadName.has(code) || breaksTheRule(code, known))
  )
  return new Map(bad.map((code) => [code, policyCode(code, secret)]))
}

function wasBuiltFrom(code: string, englishName: string): boolean {
  const built = codeFromName(englishName)
  return built !== '' && (code === built || code.replace(TAKEN_CODE_NUMBER, '') === built)
}

// One settings value with its texts and policy codes replaced. It also answers what it replaced, so the same function
// makes the copy's second search. `codes` is policyCodesToReplace's answer.
export function cleanSetting(
  setting: StoredSetting,
  known: KnownCustomers,
  codes: ReadonlyMap<string, string>,
  secret: Buffer
): CleanedSetting {
  const found = { texts: new Set<string>(), codes: new Set<string>() }
  const newText = (text: string): string => {
    if (!breaksTheRule(text, known)) return text
    found.texts.add(text)
    return textCode(text, secret)
  }
  const newCode = (code: string): string => {
    const replacement = codes.get(code)
    if (replacement === undefined) return code
    found.codes.add(code)
    return replacement
  }
  const { content, isJson } = contentOf(setting)
  const cleaned = cleanContent(setting.key, content, newText, newCode)
  if (setting.key === ConfigKey.REASSIGNMENT_PAYOUT_POLICIES) {
    // A menu that is no menu but one broken text: it has no line of its own for texts, so it counts with its codes.
    found.texts.forEach((text) => found.codes.add(text))
    found.texts.clear()
  }
  const changed = found.texts.size > 0 || found.codes.size > 0
  // Unchanged keeps the exact stored text, spaces included.
  const value = !changed ? setting.value : isJson ? JSON.stringify(cleaned) : cleaned
  return { setting: { ...setting, value }, ...found }
}

function cleanContent(
  key: string,
  content: unknown,
  newText: (text: string) => string,
  newCode: (code: string) => string
): unknown {
  if (PLAIN_TEXT_SETTINGS.includes(key)) return typeof content === 'string' ? newCode(content) : content
  if (key === ConfigKey.REASSIGNMENT_PAYOUT_POLICIES) {
    // Its values are percentages.
    return isRecord(content) ? withNewKeys(content, newCode) : withNewTexts(content, newText)
  }
  const renamed =
    key === ConfigKey.REASSIGNMENT_PAYOUT_POLICY_NAMES && isRecord(content) ? withNewKeys(content, newCode) : content
  return withNewTexts(renamed, newText)
}

// Every text at any depth. The function calls itself for what is inside a list or an object. An object's keys stay.
function withNewTexts(value: unknown, newText: (text: string) => string): unknown {
  if (typeof value === 'string') return newText(value)
  if (Array.isArray(value)) return value.map((item) => withNewTexts(item, newText))
  if (!isRecord(value)) return value
  return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, withNewTexts(inner, newText)]))
}

function withNewKeys(value: Record<string, unknown>, newCode: (code: string) => string): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).map(([code, inner]) => [newCode(code), inner]))
}

function policyCodesIn(setting: StoredSetting): string[] {
  if (!CODE_SETTINGS.includes(setting.key)) return []
  const { content } = contentOf(setting)
  if (PLAIN_TEXT_SETTINGS.includes(setting.key)) return typeof content === 'string' ? [content] : []
  return isRecord(content) ? Object.keys(content) : []
}

function englishNamesIn(setting: StoredSetting): { code: string; name: string }[] {
  if (setting.key !== ConfigKey.REASSIGNMENT_PAYOUT_POLICY_NAMES) return []
  const { content } = contentOf(setting)
  if (!isRecord(content)) return []
  return Object.entries(content).flatMap(([code, names]) =>
    isRecord(names) && typeof names.en === 'string' ? [{ code, name: names.en }] : []
  )
}

// What a stored value means. `isJson`: it was read from JSON text, and must be saved as JSON text again. Text that should
// be JSON and isn't stays one text; the app reads it as "nothing saved".
function contentOf({ table, key, value }: StoredSetting): { content: unknown; isJson: boolean } {
  if (table !== 'Config' || typeof value !== 'string' || PLAIN_TEXT_SETTINGS.includes(key)) {
    return { content: value, isJson: false }
  }
  try {
    return { content: JSON.parse(value), isJson: true }
  } catch {
    return { content: value, isJson: false }
  }
}

// `value is ...` tells TypeScript that after a yes, the value may be read as an object with text keys.
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

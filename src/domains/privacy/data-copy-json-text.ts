import { INSTANCE_TIMEZONE } from 'src/constants'
import { dayjs } from 'src/core/utils/time'
import { formatMoney } from 'src/domains/statement/statement-labels'
import { translate } from 'src/localization/translate'
import { COPY_LABELS, CopyLanguage, CopySectionKey } from './data-copy'
import { FIGURES, GOALS, PREFERENCE, WEIGHTS, Words } from './data-copy-words'

// Row 388: a copy's row keeps its lists and figures as JSON text. This puts them in words for the PDF.

// `unknown`: JSON.parse can give anything, so each wording checks the shape first. Null: not the shape it expects.
type JsonWording = (parsed: unknown, language: CopyLanguage) => string | null

// The fields that hold JSON, by section and name, so a person's own text is never read as JSON.
const JSON_WORDINGS: Partial<Record<CopySectionKey, Record<string, JsonWording>>> = {
  settings: {
    // The areas are the rider's own words.
    preferredAreas: (parsed) => listText(parsed, textItem, ', '),
    deliveryPreferences: (parsed, language) => listText(parsed, (item) => preferenceText(item, language), ', '),
    foodPreferences: (parsed, language) => listText(parsed, (item) => preferenceText(item, language), ', '),
    earningGoals: (parsed, language) => figuresText(parsed, GOALS, language),
  },
  offerReasons: {
    weights: (parsed, language) => figuresText(parsed, WEIGHTS, language),
    values: (parsed, language) => figuresText(parsed, FIGURES, language),
  },
  splitRequests: {
    proposedLegs: (parsed, language) => listText(parsed, (leg) => legText(leg, language), ', '),
    finalLegs: (parsed, language) => listText(parsed, (leg) => legText(leg, language), ', '),
  },
  sos: { points: (parsed, language) => listText(parsed, (point) => pointText(point, language), ' | ') },
}

// A JSON field in words, '' when it holds nothing. Null: the field is not one of these. Text of an unexpected shape
// comes back as it was stored.
export function jsonText(key: CopySectionKey, field: string, value: string, language: CopyLanguage): string | null {
  const wording = JSON_WORDINGS[key]?.[field]
  if (!wording) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(value)
  } catch {
    return value
  }
  if (parsed === null) return ''
  return wording(parsed, language) ?? value
}

// Every item in words, or null when one of them can't be worded.
function listText(parsed: unknown, itemText: (item: unknown) => string | null, separator: string): string | null {
  if (!Array.isArray(parsed)) return null
  const texts = parsed.map(itemText)
  return texts.includes(null) ? null : texts.join(separator)
}

function textItem(item: unknown): string | null {
  return typeof item === 'string' ? item : null
}

function preferenceText(item: unknown, language: CopyLanguage): string | null {
  if (typeof item !== 'string') return null
  return PREFERENCE[item.toLowerCase()]?.[language] ?? item
}

// One leg of a split: its box size, "Large".
function legText(leg: unknown, language: CopyLanguage): string | null {
  if (!isPlainObject(leg) || typeof leg.boxSize !== 'string') return null
  const key = `server.enum.boxSize.${leg.boxSize}`
  const worded = translate(language, key)
  // A size the server has no words for reads as itself.
  return worded === key ? leg.boxSize : worded
}

// One SOS position, stored as [time, latitude, longitude, metres]: "11/11/2026 12:01:00, 39.361, 22.941 (±6 m)".
function pointText(point: unknown, language: CopyLanguage): string | null {
  if (!Array.isArray(point)) return null
  const [time, latitude, longitude, metres] = point as unknown[]
  if (typeof time !== 'string' || typeof latitude !== 'number' || typeof longitude !== 'number') return null
  const place = `${momentText(time, 'DD/MM/YYYY HH:mm:ss')}, ${latitude}, ${longitude}`
  if (typeof metres !== 'number') return place
  return `${place} (±${numberText(metres, language)} ${language === 'el' ? 'μ.' : 'm'})`
}

// "road time: 50, earnings: 30", leaving out what has no value. A key with no word reads as itself.
function figuresText(parsed: unknown, words: Words, language: CopyLanguage): string | null {
  if (!isPlainObject(parsed)) return null
  return Object.entries(parsed)
    .filter(([, value]) => value !== null)
    .map(([key, value]) => `${words[key]?.[language] ?? key}: ${figureText(key, value, language)}`)
    .join(', ')
}

function figureText(key: string, value: unknown, language: CopyLanguage): string {
  const labels = COPY_LABELS[language]
  if (typeof value === 'boolean') return value ? labels.yes : labels.no
  if (typeof value === 'number') {
    return key === 'centsPerHour' ? formatMoney(value, 'EUR', language) : numberText(value, language)
  }
  if (typeof value === 'string') return key === 'memberSince' ? momentText(value, 'DD/MM/YYYY') : value
  return JSON.stringify(value)
}

function numberText(value: number, language: CopyLanguage): string {
  return language === 'el' ? String(value).replace('.', ',') : String(value)
}

// A stored moment on the co-op's clock.
function momentText(time: string, format: string): string {
  return dayjs(new Date(time)).tz(INSTANCE_TIMEZONE).format(format)
}

// `value is ...` tells TypeScript that a value which passed this check can be read by key.
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

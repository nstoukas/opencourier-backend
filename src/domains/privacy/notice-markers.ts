// Spec 0078 (AC-23): the markers a privacy notice may hold, such as {{customerDetailsRetentionMonths}} or
// {{privacyEmail}}. A notice is stored with its markers, and each reader gets them filled with the live setting, so
// the notice stays true when a representative changes a period.
import { CodedSentence } from 'src/localization/coded-sentence'
import { Language } from 'src/localization/translate'

type PeriodUnit = 'MINUTE' | 'DAY' | 'MONTH' | 'YEAR'

// Each period marker and the unit its setting counts in. `as const` keeps the exact names as a type.
const PERIOD_MARKERS = {
  customerDetailsRetentionMonths: 'MONTH',
  unusedQuoteRetentionDays: 'DAY',
  caseTextRetentionMonths: 'MONTH',
  offerComparisonRetentionMonths: 'MONTH',
  recordsRetentionYears: 'YEAR',
  livePositionRetentionMinutes: 'MINUTE',
  chatRetentionDays: 'DAY',
  addressNoteRetentionDays: 'DAY',
  savedCustomerRetentionMonths: 'MONTH',
  sosLocationRetentionDays: 'DAY',
} as const

// The co-op's four details, typed by a representative on Instance configuration. They start empty.
export const DETAIL_MARKERS = [
  'privacyControllerName',
  'privacyControllerAddress',
  'privacyEmail',
  'privacyPhone',
] as const

// `keyof typeof X` is the union of X's key names; `(typeof X)[number]` is the union of an array's items.
export type PeriodMarker = keyof typeof PERIOD_MARKERS
export type DetailMarker = (typeof DETAIL_MARKERS)[number]

// The live values the markers are filled with.
export interface NoticeMarkerValues {
  periods: Record<PeriodMarker, number>
  details: Record<DetailMarker, string>
}

// Singular and plural, per language. The Greek singular is the accusative («1 μήνα»), because every sentence in the
// notices puts the period after a preposition or as an object (μετά από, για, αφού).
const UNIT_WORDS: Record<PeriodUnit, Record<Language, { one: string; many: string }>> = {
  MINUTE: { el: { one: 'λεπτό', many: 'λεπτά' }, en: { one: 'minute', many: 'minutes' } },
  DAY: { el: { one: 'ημέρα', many: 'ημέρες' }, en: { one: 'day', many: 'days' } },
  MONTH: { el: { one: 'μήνα', many: 'μήνες' }, en: { one: 'month', many: 'months' } },
  YEAR: { el: { one: 'χρόνο', many: 'χρόνια' }, en: { one: 'year', many: 'years' } },
}

// Matches {{anything}} without braces inside; group 1 is what stands between the braces.
const MARKER_PATTERN = /\{\{([^{}]*)\}\}/g

function isPeriodMarker(name: string): name is PeriodMarker {
  return Object.prototype.hasOwnProperty.call(PERIOD_MARKERS, name)
}

function isDetailMarker(name: string): name is DetailMarker {
  return (DETAIL_MARKERS as readonly string[]).includes(name)
}

// The text a marker stands for in one language: "6 months", «6 μήνες», "24 hours", or the detail as typed. '' when the detail is
// empty. Null for a name that is no marker.
function markerText(name: string, values: NoticeMarkerValues, language: Language): string | null {
  if (isPeriodMarker(name)) {
    const amount = values.periods[name]
    // Row 402: whole hours from two up read as hours ("24 hours", not "1440 minutes").
    if (PERIOD_MARKERS[name] === 'MINUTE' && amount >= 120 && amount % 60 === 0) {
      return `${amount / 60} ${language === 'el' ? 'ώρες' : 'hours'}`
    }
    const words = UNIT_WORDS[PERIOD_MARKERS[name]][language]
    return `${amount} ${amount === 1 ? words.one : words.many}`
  }
  if (isDetailMarker(name)) return values.details[name].trim()
  return null
}

// Every marker in the order it first appears, each once, as written between the braces.
function markersIn(text: string): string[] {
  const names = [...text.matchAll(MARKER_PATTERN)].map((match) => match[1] ?? '')
  return [...new Set(names)]
}

// The notice as a reader sees it. A marker with no value, or a name that is no marker, stays as written: a draft
// shows the gap instead of a sentence with a hole in it, and approval refuses both (approvalRefusal below).
export function fillMarkers(text: string, values: NoticeMarkerValues, language: Language): string {
  return text.replace(MARKER_PATTERN, (whole, name: string) => markerText(name, values, language) || whole)
}

// Every marker with its text in both languages, for the admin's editor and preview.
export function allMarkers(values: NoticeMarkerValues): { name: string; el: string; en: string }[] {
  const names = [...Object.keys(PERIOD_MARKERS), ...DETAIL_MARKERS]
  return names.map((name) => ({
    name,
    el: markerText(name, values, 'el') ?? '',
    en: markerText(name, values, 'en') ?? '',
  }))
}

// AC-23: why a draft can't be approved yet, or null when it can. Checked in this order, so the admin fixes one thing
// at a time: a blank language, then a marker that does not exist, then a marker whose setting is empty.
export function approvalRefusal(
  contentEl: string,
  contentEn: string,
  values: NoticeMarkerValues
): CodedSentence | null {
  if (contentEl.trim() === '') {
    return { code: 'NOTICE_GREEK_BLANK', params: {}, message: 'The Greek text is empty. Write both before approving.' }
  }
  if (contentEn.trim() === '') {
    return {
      code: 'NOTICE_ENGLISH_BLANK',
      params: {},
      message: 'The English text is empty. Write both before approving.',
    }
  }
  const markers = markersIn(`${contentEl}\n${contentEn}`)
  const unknown = markers.find((name) => !isPeriodMarker(name) && !isDetailMarker(name))
  if (unknown !== undefined) {
    return {
      code: 'NOTICE_MARKER_UNKNOWN',
      params: { marker: unknown },
      message: `The marker ${unknown} does not exist. Correct it or remove it.`,
    }
  }
  const empty = markers.find((name) => markerText(name, values, 'en') === '')
  if (empty !== undefined) {
    return {
      code: 'NOTICE_MARKER_EMPTY',
      params: { marker: empty },
      message: `The marker ${empty} has no value yet. Fill it in under Settings first.`,
    }
  }
  return null
}

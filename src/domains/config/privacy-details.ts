// Spec 0078 (AC-23): the co-op's four details, which the privacy notices print through their markers
// ({{privacyControllerName}} and the rest). A representative types them on Instance configuration; they start empty.
import { BadRequestException, HttpStatus } from '@nestjs/common'
import { CodedSentence, refusalBody } from 'src/localization/coded-sentence'
import { DETAIL_MARKERS, DetailMarker } from 'src/domains/privacy/notice-markers'
import { withoutExtraZero } from 'src/utils/phone'

// Long enough for a cooperative's full legal name or a full address, short enough for one line of a notice.
const PRIVACY_DETAIL_MAX_LENGTH = 200

// Digits only after spaces, dashes, dots and brackets are taken out, an optional leading +, at most 15 digits (the
// international limit). The number is kept as typed, spaces included, because people read it in the notice.
// `(?!\+300)`: a Greek number that still has a 0 after its +30 can't be dialled (row 384).
const PHONE_NUMBER = /^(?!\+300)\+?[0-9]{3,15}$/
// Something before and after one @, and a dot in the part after it. Enough to catch a typo, not a full check.
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

// One detail as it will be stored, or the coded refusal that says why it can't be. Trimmed, and a line break with the
// blanks around it becomes ", ", so a pasted two line address reads as one line. '' clears it (allowed only while no
// notice is approved, checked in the save).
function normalizePrivacyDetail(setting: DetailMarker, typed: string): string | CodedSentence {
  // `filter(Boolean)` drops the empty lines. Cut at the breaks and trimmed, because one pattern doing both is slow on a long
  // run of spaces.
  const lines = typed.split(/[\r\n\u2028\u2029]+/).map((line) => line.trim())
  const oneLine = lines.filter(Boolean).join(', ')
  // Row 384: "+30 (0)24210 12345" is stored and printed as "+30 24210 12345".
  const isPhone = setting === 'privacyPhone' && oneLine.length <= PRIVACY_DETAIL_MAX_LENGTH
  const value = isPhone ? withoutExtraZero(oneLine) : oneLine
  if (value === '') return ''
  if ([...value].length > PRIVACY_DETAIL_MAX_LENGTH) {
    return {
      code: 'PRIVACY_DETAIL_TOO_LONG',
      params: { setting, max: PRIVACY_DETAIL_MAX_LENGTH },
      message: `${setting} can be at most ${PRIVACY_DETAIL_MAX_LENGTH} characters.`,
    }
  }
  if (setting === 'privacyEmail' && !EMAIL.test(value)) {
    return {
      code: 'PRIVACY_EMAIL_INVALID',
      params: { setting },
      message: 'privacyEmail must be an email address, for example privacy@example.coop',
    }
  }
  if (setting === 'privacyPhone' && !PHONE_NUMBER.test(value.replace(/[\s().-]/g, ''))) {
    return {
      code: 'PRIVACY_PHONE_INVALID',
      params: { setting },
      message: 'privacyPhone must be a phone number: digits, optionally starting with +, for example +30 24210 12345',
    }
  }
  return value
}

// The details a settings save sends, each as it will be stored, only those it sends (`Partial<Record<...>>`). Throws the
// coded refusal (400) for the first one that can't be stored.
export function privacyDetailsToSave(
  data: Partial<Record<DetailMarker, unknown>>
): Partial<Record<DetailMarker, string>> {
  const toSave: Partial<Record<DetailMarker, string>> = {}
  for (const setting of DETAIL_MARKERS) {
    const typed = data[setting]
    if (typed === undefined) continue
    // A JSON null, which @IsOptional lets through, clears the detail like ''.
    const normalized = normalizePrivacyDetail(setting, typeof typed === 'string' ? typed : '')
    if (typeof normalized !== 'string') throw new BadRequestException(refusalBody(HttpStatus.BAD_REQUEST, normalized))
    toSave[setting] = normalized
  }
  return toSave
}

// The first detail this save empties: sent as '' while it holds something now. A full form that resends an empty
// detail unchanged empties nothing.
export function emptiedPrivacyDetail(
  toSave: Partial<Record<DetailMarker, string>>,
  before: Record<string, unknown>
): DetailMarker | undefined {
  return DETAIL_MARKERS.find((setting) => toSave[setting] === '' && before[setting] !== '')
}

// AC-23: an approved notice prints these details, so emptying one would leave a hole in what people read.
export function privacyDetailInUseRefusal(setting: DetailMarker): CodedSentence {
  return {
    code: 'PRIVACY_DETAIL_IN_USE',
    params: { setting },
    message: `${setting} can't be emptied while a privacy notice is approved: the notices print it.`,
  }
}

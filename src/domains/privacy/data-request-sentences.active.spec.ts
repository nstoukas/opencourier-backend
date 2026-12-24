import { ACCOUNT_SENTENCES } from 'src/domains/courier/account-upkeep'
import { el } from 'src/localization/el'
import { en } from 'src/localization/en'
import { codeForSentence, ERROR_SENTENCE_CODES } from 'src/localization/error-sentences'
import { translate } from 'src/localization/translate'
import { DATA_REQUEST_SENTENCES } from './data-request-rules'

// Spec 0078 slice 3 and spec 0054 (AC-6): every refusal an admin reads about a request has a code, worded in English and
// Greek, and the restaurant's chat line exists in both languages with no name and no number in it.

const CODES: Record<keyof typeof DATA_REQUEST_SENTENCES, string> = {
  notFound: 'DATA_REQUEST_NOT_FOUND',
  phone: 'DATA_REQUEST_PHONE',
  subject: 'DATA_REQUEST_SUBJECT',
  receivedDay: 'DATA_REQUEST_RECEIVED_DAY',
  closed: 'DATA_REQUEST_CLOSED',
  identity: 'DATA_REQUEST_IDENTITY',
  format: 'DATA_REQUEST_FORMAT',
  confirm: 'DATA_REQUEST_CONFIRM',
  notErasure: 'DATA_REQUEST_NOT_ERASURE',
  riderActive: 'DATA_REQUEST_RIDER_ACTIVE',
  restaurantOpen: 'DATA_REQUEST_RESTAURANT_OPEN',
  outcome: 'DATA_REQUEST_OUTCOME',
  identityWasConfirmed: 'DATA_REQUEST_IDENTITY_WAS_CONFIRMED',
  stillWaiting: 'DATA_REQUEST_STILL_WAITING',
}

const errors = (language: typeof en | typeof el) => language.server.error as Record<string, string>

describe('the coded sentences of data requests (spec 0078 slice 3, spec 0054 AC-6)', () => {
  const cases = [
    ...Object.entries(DATA_REQUEST_SENTENCES).map(
      ([key, sentence]) => [sentence, CODES[key as keyof typeof DATA_REQUEST_SENTENCES]] as const
    ),
    [ACCOUNT_SENTENCES.needsEmail, 'ACCOUNT_NEEDS_EMAIL'] as const,
  ]

  test('every sentence has a code', () => {
    expect(Object.keys(CODES).sort()).toEqual(Object.keys(DATA_REQUEST_SENTENCES).sort())
  })

  test.each(cases)('%j answers with the code %s, worded in English and Greek', (sentence, code) => {
    expect(ERROR_SENTENCE_CODES).toContainEqual([sentence, code])
    expect(codeForSentence(sentence)).toBe(code)
    expect(errors(en)[code]).toBe(sentence)
    const greek = errors(el)[code] ?? ''
    expect(greek.trim().length).toBeGreaterThan(0)
    expect(greek).not.toBe(sentence)
    expect(greek).toMatch(/[\u0370-\u03ff]/)
  })

  test("the restaurant's chat line is in both languages, and names nobody and no number", () => {
    for (const language of ['el', 'en'] as const) {
      const line = translate(language, 'server.chat.SAVED_CUSTOMER_ERASED')
      expect(line).not.toBe('server.chat.SAVED_CUSTOMER_ERASED')
      expect(line.trim().length).toBeGreaterThan(0)
      expect(line).not.toMatch(/\d|\{\{/)
    }
    expect(translate('el', 'server.chat.SAVED_CUSTOMER_ERASED')).toMatch(/[\u0370-\u03ff]/)
  })
})

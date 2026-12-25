import { translate } from 'src/localization/translate'
import * as reasons from './webhook-answer'
import { webhookAnswerSentence } from './webhook-answer'

// Row 387: a stored webhook reason as a code and values, so the admin page can say it in Greek.

const GREEK = /[Α-Ωα-ω]/

describe('webhookAnswerSentence', () => {
  // The literal texts: rows stored before this row hold exactly these.
  test.each([
    ['no address', 'WEBHOOK_NO_ADDRESS', {}],
    ['cannot sign', 'WEBHOOK_CANNOT_SIGN', {}],
    ['internal error', 'WEBHOOK_INTERNAL_ERROR', {}],
    ['connection refused', 'WEBHOOK_CONNECTION_REFUSED', {}],
    ['address not found', 'WEBHOOK_ADDRESS_NOT_FOUND', {}],
    ['connection error', 'WEBHOOK_CONNECTION_ERROR', {}],
    // Row 412.
    ['address not public', 'WEBHOOK_NOT_PUBLIC', {}],
    ['no answer in 5 s', 'WEBHOOK_NO_ANSWER', { seconds: 5 }],
    // A row stored under another timeout still reads right.
    ['no answer in 8 s', 'WEBHOOK_NO_ANSWER', { seconds: 8 }],
    ['redirect 301', 'WEBHOOK_REDIRECT', { status: 301 }],
  ])('%s', (stored, code, params) => {
    expect(webhookAnswerSentence(stored)).toEqual({ code, params })
    // English reads as the stored text; Greek is Greek and keeps the number.
    expect(translate('en', `server.notice.${code}`, params)).toBe(stored)
    const greek = translate('el', `server.notice.${code}`, params)
    expect(greek).toMatch(GREEK)
    for (const value of Object.values(params)) expect(greek).toContain(String(value))
  })

  test.each([null, '', 'HTTP 500', 'constructor', 'toString', 'no answer in x s', 'redirect', 'Connection refused'])(
    '%s has no code, so the page shows the stored text',
    (stored) => {
      expect(webhookAnswerSentence(stored)).toBeNull()
    }
  )

  test('every fixed reason the sender stores has a code', () => {
    const stored = [
      reasons.NO_ADDRESS,
      reasons.CANNOT_SIGN,
      reasons.INTERNAL_ERROR,
      reasons.NO_ANSWER,
      reasons.CONNECTION_REFUSED,
      reasons.ADDRESS_NOT_FOUND,
      reasons.CONNECTION_ERROR,
      reasons.NOT_PUBLIC,
    ]
    expect(stored.filter((text) => webhookAnswerSentence(text) === null)).toEqual([])
  })
})

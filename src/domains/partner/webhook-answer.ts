import { SentenceParams } from 'src/localization/coded-sentence'

// Spec 0079: the short reasons a webhook try can end with, as stored in `lastAnswer`. Never a body: a restaurant's
// server may answer anything. "HTTP 500" and "redirect 301" are built from the answer's status by the sender.

// How long one try waits for the restaurant's server (row 288's limit, kept).
export const WEBHOOK_TIMEOUT_MS = 5000

export const NO_ADDRESS = 'no address'
export const CANNOT_SIGN = 'cannot sign'
export const INTERNAL_ERROR = 'internal error'
export const NO_ANSWER = `no answer in ${WEBHOOK_TIMEOUT_MS / 1000} s`
export const CONNECTION_REFUSED = 'connection refused'
export const ADDRESS_NOT_FOUND = 'address not found'
// Row 412: the address leads into the server's own network, so nothing was sent.
export const NOT_PUBLIC = 'address not public'
export const CONNECTION_ERROR = 'connection error'

// Stored reason → its code, a key of `server.notice` in src/localization/en.ts and el.ts.
// A Map, not an object, so a stored text like "constructor" can never match something built in.
const FIXED_REASON_CODES = new Map<string, string>([
  [NO_ADDRESS, 'WEBHOOK_NO_ADDRESS'],
  [CANNOT_SIGN, 'WEBHOOK_CANNOT_SIGN'],
  [INTERNAL_ERROR, 'WEBHOOK_INTERNAL_ERROR'],
  [CONNECTION_REFUSED, 'WEBHOOK_CONNECTION_REFUSED'],
  [ADDRESS_NOT_FOUND, 'WEBHOOK_ADDRESS_NOT_FOUND'],
  [NOT_PUBLIC, 'WEBHOOK_NOT_PUBLIC'],
  [CONNECTION_ERROR, 'WEBHOOK_CONNECTION_ERROR'],
])

// Row 387: a stored reason as a code and values, so the admin page can say it in Greek. Worked out when the row is read,
// so rows stored before this read right too. Null for "HTTP 500" and anything unknown: the page shows the stored text.
export function webhookAnswerSentence(stored: string | null): { code: string; params: SentenceParams } | null {
  if (stored === null) return null
  const fixed = FIXED_REASON_CODES.get(stored)
  if (fixed) return { code: fixed, params: {} }
  // The seconds come out of the stored text, not the constant: an older row may have waited another time.
  // `(\d+)` captures the digits; `?.[1]` reads them, or undefined when the text does not match.
  const seconds = /^no answer in (\d+) s$/.exec(stored)?.[1]
  if (seconds) return { code: 'WEBHOOK_NO_ANSWER', params: { seconds: Number(seconds) } }
  const status = /^redirect (\d+)$/.exec(stored)?.[1]
  if (status) return { code: 'WEBHOOK_REDIRECT', params: { status: Number(status) } }
  return null
}

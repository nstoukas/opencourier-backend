// Spec 0079: the refusals about a restaurant's webhook (its own system's address, its signing secret and its
// messages). Each has a code in src/localization/error-sentences.ts and words in en.ts and el.ts.
export const WEBHOOK_SENTENCES = {
  addressInvalid:
    'The webhook address must be a whole web address (http:// or https://), at most 255 characters, with no user name or password.',
  addressNotHttps: 'On this instance a webhook address must start with https://.',
  addressNotPublic: "This webhook address is not on the public internet, so it can't be used.",
  addressMissing: 'Give this restaurant a webhook address first.',
  signingUnavailable: "Messages can't be signed: the server's WEBHOOK_SECRET_KEY is missing or wrong.",
  messageNotFound: 'This message does not exist.',
  messageNotGivenUp: 'Only a message that was given up can be sent again.',
} as const

// The column holds 255 characters.
const WEBHOOK_ADDRESS_MAX_LENGTH = 255

export type WebhookAddressCheck = { ok: true; address: string | null } | { ok: false; sentence: string }

// AC-10: trimmed, '' means none; a URL that parses, http or https, no user or password, at most 255 characters;
// https only when `httpsOnly` (production), because a message carries the customer's name and phone.
export function checkWebhookAddress(input: string | null, httpsOnly: boolean): WebhookAddressCheck {
  if (input === null) return { ok: true, address: null }
  const address = input.trim()
  if (address === '') return { ok: true, address: null }
  if (address.length > WEBHOOK_ADDRESS_MAX_LENGTH) return { ok: false, sentence: WEBHOOK_SENTENCES.addressInvalid }

  let url: URL
  try {
    url = new URL(address)
  } catch {
    return { ok: false, sentence: WEBHOOK_SENTENCES.addressInvalid }
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, sentence: WEBHOOK_SENTENCES.addressInvalid }
  }
  if (url.username !== '' || url.password !== '') return { ok: false, sentence: WEBHOOK_SENTENCES.addressInvalid }
  if (httpsOnly && url.protocol !== 'https:') return { ok: false, sentence: WEBHOOK_SENTENCES.addressNotHttps }
  return { ok: true, address }
}

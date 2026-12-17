import { Injectable, Logger } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'crypto'

// Spec 0079: the server's key that encrypts each restaurant's signing secret. 32 random bytes in base64
// (`openssl rand -base64 32`). Missing or the wrong length: nothing is signed, and the admin page says why.
const WEBHOOK_SECRET_KEY = 'WEBHOOK_SECRET_KEY'

// How long the previous secret still signs after a new one is made, so the restaurant can switch over.
export const PREVIOUS_SECRET_VALID_MS = 24 * 60 * 60 * 1000

const KEY_BYTES = 32
const IV_BYTES = 12
// The stored form's version, so a later change of cipher can still read old rows.
const STORED_PREFIX = 'v1'

// A new secret: `whsec_` and 32 random bytes in base64url (letters, digits, `-` and `_`).
export function makeWebhookSecret(): string {
  return `whsec_${randomBytes(32).toString('base64url')}`
}

// The header value: `t=<unix seconds>,v1=<hex>`, one `v1` per secret given (the current first, then the previous
// one while it still signs). Each is HMAC-SHA256 over "<t>.<exact body>", so a restaurant checks the body it received.
export function signatureHeader(unixSeconds: number, body: string, secrets: string[]): string {
  const signed = `${unixSeconds}.${body}`
  const parts = secrets.map((secret) => `v1=${createHmac('sha256', secret).update(signed).digest('hex')}`)
  return [`t=${unixSeconds}`, ...parts].join(',')
}

// The key, or null when it is missing or not 32 bytes once decoded. `Buffer.from(x, 'base64')` never throws: it
// skips characters it can't read, so the length is the check.
function parseSecretKey(value: string | undefined): Buffer | null {
  if (!value) return null
  const key = Buffer.from(value.trim(), 'base64')
  return key.length === KEY_BYTES ? key : null
}

// Whether the server's key is set and 32 bytes. ConfigModule loads `.env` into `process.env`, so this reads the same
// value WebhookSecretService reads; the admin answer uses it to say "signing unavailable" (AC-9).
export function isWebhookKeyUsable(): boolean {
  return parseSecretKey(process.env[WEBHOOK_SECRET_KEY]) !== null
}

export type WebhookSigning = 'SIGNED' | 'UNSIGNED' | 'UNAVAILABLE'

// AC-11: null without an address; UNAVAILABLE when the key is not usable; else SIGNED when a secret is stored.
export function webhookSigningOf(
  partner: { webhookUrl: string | null; webhookSecretCreatedAt?: Date | null },
  keyUsable: boolean
): WebhookSigning | null {
  if (!partner.webhookUrl) return null
  if (!keyUsable) return 'UNAVAILABLE'
  return partner.webhookSecretCreatedAt ? 'SIGNED' : 'UNSIGNED'
}

// AES-256-GCM, a fresh IV each time. GCM's tag makes a damaged or altered text fail to decrypt rather than come
// back as a wrong secret.
function encryptWithKey(key: Buffer, secret: string): string {
  const iv = randomBytes(IV_BYTES)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const ciphertext = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return [STORED_PREFIX, iv.toString('base64'), tag.toString('base64'), ciphertext.toString('base64')].join(':')
}

// Null when the text is not ours or does not decrypt with this key (the key changed, the row is damaged).
function decryptWithKey(key: Buffer, stored: string): string | null {
  const parts = stored.split(':')
  if (parts.length !== 4 || parts[0] !== STORED_PREFIX) return null
  try {
    const iv = Buffer.from(parts[1] ?? '', 'base64')
    const tag = Buffer.from(parts[2] ?? '', 'base64')
    const ciphertext = Buffer.from(parts[3] ?? '', 'base64')
    const decipher = createDecipheriv('aes-256-gcm', key, iv)
    decipher.setAuthTag(tag)
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8')
  } catch {
    return null
  }
}

// The key read once at startup (AC-9): a backend without it still starts, logs one warning, and signs nothing.
@Injectable()
export class WebhookSecretService {
  private readonly logger = new Logger(WebhookSecretService.name)
  private readonly key: Buffer | null

  constructor(configService: ConfigService) {
    this.key = parseSecretKey(configService.get<string>(WEBHOOK_SECRET_KEY))
    if (!this.key) {
      this.logger.warn(
        `${WEBHOOK_SECRET_KEY} is missing or not 32 bytes: messages to restaurants' systems are not signed, and no secret can be made`
      )
    }
  }

  isUsable(): boolean {
    return this.key !== null
  }

  // Throws when the key is not usable; callers check isUsable() first and answer 503.
  encrypt(secret: string): string {
    if (!this.key) throw new Error('The webhook secret key is not usable')
    return encryptWithKey(this.key, secret)
  }

  // Null without a usable key, or when the text does not decrypt.
  decrypt(stored: string): string | null {
    return this.key ? decryptWithKey(this.key, stored) : null
  }
}

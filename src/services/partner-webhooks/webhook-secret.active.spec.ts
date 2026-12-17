import { Logger } from '@nestjs/common'
import { createDecipheriv, createHmac } from 'crypto'
import { makeKey, secretService } from './partner-webhook-fixtures.spec'
import {
  isWebhookKeyUsable,
  makeWebhookSecret,
  PREVIOUS_SECRET_VALID_MS,
  signatureHeader,
  webhookSigningOf,
} from './webhook-secret'

// Spec 0079 (AC-7, AC-8, AC-9): a restaurant's signing secret, how it is kept, and how a message is signed.
describe('webhook secrets (spec 0079)', () => {
  let warnings: string[]

  beforeEach(() => {
    warnings = []
    jest.spyOn(Logger.prototype, 'warn').mockImplementation((line: unknown) => void warnings.push(String(line)))
  })

  afterEach(() => jest.restoreAllMocks())

  test('a secret is whsec_ and 32 random bytes in base64url, a new one each time', () => {
    const one = makeWebhookSecret()
    const two = makeWebhookSecret()
    expect(one).toMatch(/^whsec_[A-Za-z0-9_-]{43}$/)
    expect(Buffer.from(one.slice(6), 'base64url')).toHaveLength(32)
    expect(one).not.toBe(two)
  })

  describe('AC-7: the header', () => {
    const body = '{"messageId":"msg-1","sequence":1,"note":"Ελένη"}'

    test('t=<seconds>,v1=<hex>, v1 the HMAC-SHA256 of "<t>.<exact body>" with the secret', () => {
      const expected = createHmac('sha256', 'whsec_a').update(`1765965600.${body}`).digest('hex')
      expect(signatureHeader(1765965600, body, ['whsec_a'])).toBe(`t=1765965600,v1=${expected}`)
    })

    test('a second v1 for a second secret, in the order given (current, then previous)', () => {
      const v1 = (secret: string) => createHmac('sha256', secret).update(`42.${body}`).digest('hex')
      expect(signatureHeader(42, body, ['whsec_new', 'whsec_old'])).toBe(`t=42,v1=${v1('whsec_new')},v1=${v1('whsec_old')}`)
    })

    test('one changed character of the body changes the signature', () => {
      expect(signatureHeader(42, body, ['s'])).not.toBe(signatureHeader(42, body.replace('1', '2'), ['s']))
      expect(signatureHeader(42, body, ['s'])).not.toBe(signatureHeader(43, body, ['s']).replace('t=43', 't=42'))
    })
  })

  describe('AC-8, AC-9: kept encrypted with WEBHOOK_SECRET_KEY', () => {
    test('stored as v1:<iv>:<tag>:<ciphertext>, AES-256-GCM with a fresh 12 byte IV, and read back', () => {
      const key = makeKey()
      const service = secretService(key)
      const secret = makeWebhookSecret()

      const stored = service.encrypt(secret)
      const again = service.encrypt(secret)

      expect(stored).not.toContain(secret)
      expect(stored).not.toContain(secret.slice(6))
      const [version, iv, tag, ciphertext] = stored.split(':')
      expect(version).toBe('v1')
      expect(Buffer.from(iv!, 'base64')).toHaveLength(12)
      expect(Buffer.from(tag!, 'base64')).toHaveLength(16)
      // Decrypted here independently, with node's crypto and the key itself.
      const decipher = createDecipheriv('aes-256-gcm', Buffer.from(key, 'base64'), Buffer.from(iv!, 'base64'))
      decipher.setAuthTag(Buffer.from(tag!, 'base64'))
      expect(Buffer.concat([decipher.update(Buffer.from(ciphertext!, 'base64')), decipher.final()]).toString()).toBe(secret)
      expect(again).not.toBe(stored)
      expect(service.decrypt(stored)).toBe(secret)
      expect(service.isUsable()).toBe(true)
      expect(warnings).toEqual([])
    })

    test.each([
      ['missing', undefined],
      ['empty', ''],
      ['16 bytes', Buffer.alloc(16, 1).toString('base64')],
      ['33 bytes', Buffer.alloc(33, 1).toString('base64')],
      ['not base64 at all', 'this is not a key'],
    ])('a key that is %s is not usable: one warning, nothing encrypted, nothing decrypted', (_how, key) => {
      const service = secretService(key)
      expect(service.isUsable()).toBe(false)
      expect(warnings).toHaveLength(1)
      expect(warnings[0]).toContain('WEBHOOK_SECRET_KEY')
      expect(() => service.encrypt('whsec_x')).toThrow()
      expect(service.decrypt(secretService(makeKey()).encrypt('whsec_x'))).toBeNull()
    })

    test('a secret that does not decrypt (another key, damaged text, not ours) reads as null, never a wrong secret', () => {
      const stored = secretService(makeKey()).encrypt('whsec_x')
      const service = secretService(makeKey())
      expect(service.decrypt(stored)).toBeNull()

      const ours = secretService(makeKey())
      const good = ours.encrypt('whsec_x')
      const [v, iv, tag, text] = good.split(':')
      const flipped = Buffer.from(text!, 'base64')
      flipped[0] = flipped[0]! ^ 1
      expect(ours.decrypt([v, iv, tag, flipped.toString('base64')].join(':'))).toBeNull()
      expect(ours.decrypt(`v2:${iv}:${tag}:${text}`)).toBeNull()
      expect(ours.decrypt('whsec_x')).toBeNull()
    })

    test('the admin answer reads the same key from the environment', () => {
      const before = process.env.WEBHOOK_SECRET_KEY
      try {
        process.env.WEBHOOK_SECRET_KEY = makeKey()
        expect(isWebhookKeyUsable()).toBe(true)
        process.env.WEBHOOK_SECRET_KEY = Buffer.alloc(16).toString('base64')
        expect(isWebhookKeyUsable()).toBe(false)
        delete process.env.WEBHOOK_SECRET_KEY
        expect(isWebhookKeyUsable()).toBe(false)
      } finally {
        if (before === undefined) delete process.env.WEBHOOK_SECRET_KEY
        else process.env.WEBHOOK_SECRET_KEY = before
      }
    })
  })

  test('AC-11: signed, unsigned, unavailable, or null without an address', () => {
    const made = new Date()
    expect(webhookSigningOf({ webhookUrl: null, webhookSecretCreatedAt: made }, true)).toBeNull()
    expect(webhookSigningOf({ webhookUrl: 'https://a.example', webhookSecretCreatedAt: made }, false)).toBe('UNAVAILABLE')
    expect(webhookSigningOf({ webhookUrl: 'https://a.example', webhookSecretCreatedAt: made }, true)).toBe('SIGNED')
    expect(webhookSigningOf({ webhookUrl: 'https://a.example', webhookSecretCreatedAt: null }, true)).toBe('UNSIGNED')
  })

  test('the previous secret signs for 24 hours', () => {
    expect(PREVIOUS_SECRET_VALID_MS).toBe(24 * 60 * 60 * 1000)
  })
})

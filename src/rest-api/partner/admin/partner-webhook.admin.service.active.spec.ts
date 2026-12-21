import { ConflictException, Logger, ServiceUnavailableException, UnprocessableEntityException } from '@nestjs/common'
import { PartnerWebhookMessage } from '@prisma/types'
import { PartnerEntity } from 'src/domains/partner/entities/partner.entity'
import { NewWebhookSecret, PartnerWebhookTarget } from 'src/domains/partner/interfaces/IPartnerRepository'
import { RESTAURANT_ERASED_SENTENCE } from 'src/domains/partner/partner-availability'
import { checkWebhookAddress, WEBHOOK_SENTENCES } from 'src/domains/partner/webhook-address'
import * as errors from 'src/errors'
import { codeForSentence } from 'src/localization/error-sentences'
import { PartnerWebhookMessageRepository } from 'src/persistence/repositories/partner-webhook-message.repository'
import { PartnerRepository } from 'src/persistence/repositories/partner.repository'
import { PrismaService } from 'src/services/prisma/prisma.service'
import { makeKey, messageRow, secretService } from 'src/services/partner-webhooks/partner-webhook-fixtures.spec'
import { PartnerWebhookSenderService } from 'src/services/partner-webhooks/partner-webhook-sender.service'
import { WebhookSecretService } from 'src/services/partner-webhooks/webhook-secret'
import { PartnerAdminDto } from './dtos/partner.admin.dto'
import { PartnerWebhookAdminService } from './partner-webhook.admin.service'

// Spec 0079: an admin's side of a restaurant's webhook. The real service and the real secret service, its
// repositories faked.

const NOW = new Date('2026-12-17T10:00:00Z')
const DAY = 24 * 60 * 60 * 1000

function partner(overrides: Partial<PartnerEntity> = {}): PartnerEntity {
  return new PartnerEntity({
    id: 'partner-1',
    name: 'Nosh',
    logo: null,
    phoneNumber: null,
    webhookUrl: null,
    webhookSecretCreatedAt: null,
    webhookPreviousSecretUntil: null,
    usualPrepMinutes: 15,
    busyExtraMinutes: null,
    pausedUntil: null,
    disabledAt: null,
    disabledReason: null,
    userId: 'user-1',
    pickupLocationId: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  } as never)
}

describe('AC-10: checkWebhookAddress', () => {
  test.each([
    ['  https://own.example/hook  ', false, 'https://own.example/hook'],
    ['https://own.example/hook?token=abc', true, 'https://own.example/hook?token=abc'],
    ['http://own.example/hook', false, 'http://own.example/hook'],
    ['http://localhost:4000/hook', false, 'http://localhost:4000/hook'],
    [`https://own.example/${'a'.repeat(255 - 'https://own.example/'.length)}`, true, null],
  ])('%p (https only: %p) is kept, trimmed', (input, httpsOnly, kept) => {
    const result = checkWebhookAddress(input, httpsOnly)
    expect(result).toEqual({ ok: true, address: kept ?? input })
  })

  test.each([null, '', '   '])('%p means no address', (input) => {
    expect(checkWebhookAddress(input, true)).toEqual({ ok: true, address: null })
  })

  test.each([
    ['not a url', false],
    ['own.example/hook', false],
    ['ftp://own.example/hook', false],
    ['javascript:alert(1)', false],
    ['https://user:pass@own.example/hook', false],
    ['https://user@own.example/hook', false],
    ['https://:pass@own.example/hook', false],
    [`https://own.example/${'a'.repeat(256 - 'https://own.example/'.length)}`, false],
  ])('%p is refused as invalid', (input, httpsOnly) => {
    expect(checkWebhookAddress(input, httpsOnly)).toEqual({ ok: false, sentence: WEBHOOK_SENTENCES.addressInvalid })
  })

  test('a long address is measured after trimming', () => {
    const exact = `https://own.example/${'a'.repeat(255 - 'https://own.example/'.length)}`
    expect(checkWebhookAddress(`   ${exact}   `, true)).toEqual({ ok: true, address: exact })
  })

  test('http is refused when https only (production)', () => {
    expect(checkWebhookAddress('http://own.example/hook', true)).toEqual({
      ok: false,
      sentence: WEBHOOK_SENTENCES.addressNotHttps,
    })
  })

  test('each refusal has its code', () => {
    expect(codeForSentence(WEBHOOK_SENTENCES.addressInvalid)).toBe('WEBHOOK_ADDRESS_INVALID')
    expect(codeForSentence(WEBHOOK_SENTENCES.addressNotHttps)).toBe('WEBHOOK_ADDRESS_NOT_HTTPS')
    expect(codeForSentence(WEBHOOK_SENTENCES.addressMissing)).toBe('WEBHOOK_ADDRESS_MISSING')
    expect(codeForSentence(WEBHOOK_SENTENCES.signingUnavailable)).toBe('WEBHOOK_SIGNING_UNAVAILABLE')
    expect(codeForSentence(WEBHOOK_SENTENCES.messageNotFound)).toBe('WEBHOOK_MESSAGE_NOT_FOUND')
    expect(codeForSentence(WEBHOOK_SENTENCES.messageNotGivenUp)).toBe('WEBHOOK_MESSAGE_NOT_GIVEN_UP')
  })
})

describe('PartnerWebhookAdminService (spec 0079)', () => {
  const KEY = makeKey()
  let secrets: WebhookSecretService
  let target: PartnerWebhookTarget | null
  let partners: {
    findWebhookTarget: jest.Mock
    update: jest.Mock
    saveNewWebhookSecret: jest.Mock
    findByIdOrThrow: jest.Mock
  }
  let messages: { findById: jest.Mock; resend: jest.Mock; summaryForPartner: jest.Mock; findForDelivery: jest.Mock }
  let sender: { wake: jest.Mock }
  let logged: string[]
  let nodeEnv: string | undefined

  const service = () =>
    new PartnerWebhookAdminService(
      partners as unknown as PartnerRepository,
      messages as unknown as PartnerWebhookMessageRepository,
      secrets,
      sender as unknown as PartnerWebhookSenderService
    )

  beforeEach(() => {
    nodeEnv = process.env.NODE_ENV
    logged = []
    for (const level of ['log', 'warn', 'error'] as const) {
      jest.spyOn(Logger.prototype, level).mockImplementation(((line: unknown) => void logged.push(String(line))) as never)
    }
    secrets = secretService(KEY)
    target = {
      personalErasedAt: null,
      webhookUrl: 'https://own.example/hook',
      webhookSecretEncrypted: null,
      webhookSecretCreatedAt: null,
      webhookPreviousSecretEncrypted: null,
      webhookPreviousSecretUntil: null,
    }
    partners = {
      findWebhookTarget: jest.fn(async () => target),
      update: jest.fn(async () => partner()),
      saveNewWebhookSecret: jest.fn(() => Promise.resolve(true)),
      findByIdOrThrow: jest.fn(async () => partner()),
    }
    messages = {
      findById: jest.fn(),
      resend: jest.fn().mockResolvedValue(true),
      summaryForPartner: jest.fn().mockResolvedValue({}),
      findForDelivery: jest.fn().mockResolvedValue([]),
    }
    sender = { wake: jest.fn() }
  })

  afterEach(() => {
    process.env.NODE_ENV = nodeEnv
    jest.restoreAllMocks()
  })

  describe('AC-8, AC-10: an address saved through the restaurant edit', () => {
    test('on a restaurant with no secret: the trimmed address, a new secret stored encrypted, and that secret once', () => {
      const { data, newWebhookSecret } = service().addressUpdate(partner(), '  https://own.example/hook ', 'admin-7', NOW)

      expect(newWebhookSecret).toMatch(/^whsec_[A-Za-z0-9_-]{43}$/)
      expect(data).toEqual({
        webhookUrl: 'https://own.example/hook',
        webhookSecretEncrypted: expect.stringMatching(/^v1:/),
        webhookSecretCreatedAt: NOW,
        webhookPreviousSecretEncrypted: null,
        webhookPreviousSecretUntil: null,
      })
      expect(data.webhookSecretEncrypted).not.toContain(newWebhookSecret!.slice(6))
      expect(secrets.decrypt(data.webhookSecretEncrypted!)).toBe(newWebhookSecret)
    })

    test('changing the address of a restaurant that has a secret keeps the secret', () => {
      const signed = partner({ webhookUrl: 'https://old.example/hook', webhookSecretCreatedAt: new Date(NOW.getTime() - DAY) })
      const { data, newWebhookSecret } = service().addressUpdate(signed, 'https://new.example/hook', 'admin-7', NOW)
      expect(data).toEqual({ webhookUrl: 'https://new.example/hook' })
      expect(newWebhookSecret).toBeNull()
    })

    test.each([null, '', '   '])('%p removes the address and clears all four secret columns', (input) => {
      const signed = partner({ webhookUrl: 'https://old.example/hook', webhookSecretCreatedAt: NOW })
      const { data, newWebhookSecret } = service().addressUpdate(signed, input, 'admin-7', NOW)
      expect(data).toEqual({
        webhookUrl: null,
        webhookSecretEncrypted: null,
        webhookSecretCreatedAt: null,
        webhookPreviousSecretEncrypted: null,
        webhookPreviousSecretUntil: null,
      })
      expect(newWebhookSecret).toBeNull()
    })

    test('AC-9: without a usable key the address is kept with no secret and no newWebhookSecret', () => {
      secrets = secretService(Buffer.alloc(16).toString('base64'))
      const { data, newWebhookSecret } = service().addressUpdate(partner(), 'https://own.example/hook', 'admin-7', NOW)
      expect(data).toEqual({ webhookUrl: 'https://own.example/hook' })
      expect(newWebhookSecret).toBeNull()
    })

    test('a refused address is 422 with the sentence that carries its code', () => {
      const refusal = (() => {
        try {
          service().addressUpdate(partner(), 'https://user:pass@own.example/hook', 'admin-7', NOW)
        } catch (error) {
          return error
        }
      })() as UnprocessableEntityException
      expect(refusal).toBeInstanceOf(UnprocessableEntityException)
      expect(refusal.getStatus()).toBe(422)
      expect(codeForSentence(refusal.message)).toBe('WEBHOOK_ADDRESS_INVALID')
      expect(partners.update).not.toHaveBeenCalled()
    })

    test('only production insists on https', () => {
      process.env.NODE_ENV = 'production'
      expect(() => service().addressUpdate(partner(), 'http://own.example/hook', 'admin-7', NOW)).toThrow(
        UnprocessableEntityException
      )
      expect(service().addressUpdate(partner(), 'https://own.example/hook', 'admin-7', NOW).data.webhookUrl).toBe(
        'https://own.example/hook'
      )
      process.env.NODE_ENV = 'development'
      expect(service().addressUpdate(partner(), 'http://own.example/hook', 'admin-7', NOW).data.webhookUrl).toBe(
        'http://own.example/hook'
      )
    })

    // Row 291 review: addressUpdate only prepares the lines; logSaved writes them once the caller has saved the row.
    test('AC-17: logged with the admin and the restaurant, never the address or the secret', () => {
      const set = service().addressUpdate(partner(), 'https://own.example/hook?token=T0KEN', 'admin-7', NOW)
      const removed = service().addressUpdate(partner({ webhookUrl: 'https://own.example/hook?token=T0KEN' }), null, 'admin-7', NOW)
      const { newWebhookSecret, data } = set
      // Nothing is logged before the save.
      expect(logged).toEqual([])

      service().logSaved(set)
      service().logSaved(removed)
      const all = logged.join('\n')
      expect(all).toContain('Admin admin-7 set a new webhook address for partner partner-1')
      expect(all).toContain('Admin admin-7 made a webhook secret for partner partner-1')
      expect(all).toContain('Admin admin-7 removed the webhook address of partner partner-1')
      for (const never of ['T0KEN', 'own.example', newWebhookSecret!, data.webhookSecretEncrypted!]) {
        expect(all).not.toContain(never)
      }
    })
  })

  describe('AC-8, AC-9: a new secret', () => {
    test('the first secret: stored encrypted, shown once, no previous one', async () => {
      const made = await service().makeSecret('partner-1', 'admin-7', NOW)

      expect(made).toEqual({ secret: expect.stringMatching(/^whsec_/), createdAt: NOW, previousValidUntil: null })
      const written = partners.saveNewWebhookSecret.mock.calls[0]![1]
      expect(partners.saveNewWebhookSecret.mock.calls[0]![0]).toBe('partner-1')
      expect(partners.update).not.toHaveBeenCalled()
      expect(written).toEqual({
        webhookSecretEncrypted: expect.stringMatching(/^v1:/),
        webhookSecretCreatedAt: NOW,
        webhookPreviousSecretEncrypted: null,
        webhookPreviousSecretUntil: null,
      })
      expect(secrets.decrypt(written.webhookSecretEncrypted)).toBe(made.secret)
      expect(JSON.stringify(written)).not.toContain(made.secret)
    })

    test('a new secret moves the current one to previous, which still signs for 24 hours', async () => {
      const current = secrets.encrypt('whsec_current')
      target = { ...target!, webhookSecretEncrypted: current, webhookSecretCreatedAt: new Date(NOW.getTime() - 3 * DAY) }

      const made = await service().makeSecret('partner-1', 'admin-7', NOW)

      expect(made.previousValidUntil).toEqual(new Date(NOW.getTime() + DAY))
      expect(partners.saveNewWebhookSecret.mock.calls[0]![1]).toMatchObject({
        webhookSecretCreatedAt: NOW,
        webhookPreviousSecretEncrypted: current,
        webhookPreviousSecretUntil: new Date(NOW.getTime() + DAY),
      })
      expect(partners.update).not.toHaveBeenCalled()
      expect(logged.join('\n')).toContain('Admin admin-7 replaced the webhook secret of partner partner-1')
    })

    test('a second new secret within those 24 hours replaces the previous one at once (the oldest stops)', async () => {
      const first = secrets.encrypt('whsec_first')
      const second = secrets.encrypt('whsec_second')
      target = {
        ...target!,
        webhookSecretEncrypted: second,
        webhookSecretCreatedAt: new Date(NOW.getTime() - 60_000),
        webhookPreviousSecretEncrypted: first,
        webhookPreviousSecretUntil: new Date(NOW.getTime() + DAY - 60_000),
      }

      await service().makeSecret('partner-1', 'admin-7', NOW)

      const written = partners.saveNewWebhookSecret.mock.calls[0]![1]
      expect(written.webhookPreviousSecretEncrypted).toBe(second)
      expect(written.webhookPreviousSecretUntil).toEqual(new Date(NOW.getTime() + DAY))
      expect(JSON.stringify(written)).not.toContain(first)
      expect(partners.update).not.toHaveBeenCalled()
    })

    test('an unknown restaurant is 404; one without an address is 422 WEBHOOK_ADDRESS_MISSING', async () => {
      target = null
      await expect(service().makeSecret('nope', 'admin-7', NOW)).rejects.toBeInstanceOf(errors.NotFoundException)

      target = { ...partnerTargetWithout() }
      const refusal = await service()
        .makeSecret('partner-1', 'admin-7', NOW)
        .catch((error) => error)
      expect(refusal).toBeInstanceOf(UnprocessableEntityException)
      expect(codeForSentence(refusal.message)).toBe('WEBHOOK_ADDRESS_MISSING')
      expect(partners.saveNewWebhookSecret).not.toHaveBeenCalled()
      expect(partners.update).not.toHaveBeenCalled()
    })

    test.each([
      ['missing', undefined],
      ['16 bytes', Buffer.alloc(16).toString('base64')],
    ])('AC-9: a key that is %s answers 503 WEBHOOK_SIGNING_UNAVAILABLE and writes nothing', async (_how, key) => {
      secrets = secretService(key)
      const refusal = await service()
        .makeSecret('partner-1', 'admin-7', NOW)
        .catch((error) => error)
      expect(refusal).toBeInstanceOf(ServiceUnavailableException)
      expect(refusal.getStatus()).toBe(503)
      expect(codeForSentence(refusal.message)).toBe('WEBHOOK_SIGNING_UNAVAILABLE')
      expect(partners.saveNewWebhookSecret).not.toHaveBeenCalled()
      expect(partners.update).not.toHaveBeenCalled()
    })

    test('AC-17: the log names the admin and the restaurant, never the secret or its stored form', async () => {
      const made = await service().makeSecret('partner-1', 'admin-7', NOW)
      const all = logged.join('\n')
      expect(all).toContain('Admin admin-7 made a webhook secret for partner partner-1')
      expect(all).not.toContain(made.secret)
      expect(all).not.toContain(partners.saveNewWebhookSecret.mock.calls[0]![1].webhookSecretEncrypted)
    })

    // Spec 0079 AC-8, spec 0078 AC-19: a restaurant whose name was erased gets no new secret, even when the erase
    // also cleared its webhook address or when the signing key is missing.
    test.each([
      ['with an address left on the row', 'https://own.example/hook', KEY],
      ['with no address (cleared by the erase)', null, KEY],
      ['with no address and no signing key', null, undefined],
      ['with an address and no signing key', 'https://own.example/hook', undefined],
    ])(
      'AC-8, spec 0078 AC-19: an erased restaurant (%s) answers 409 RESTAURANT_ERASED, writes nothing and logs nothing',
      async (_case, webhookUrl, key) => {
        secrets = secretService(key)
        // Clear any startup warning emitted by constructing secretService(undefined) before the call under test.
        logged.length = 0
        target = {
          ...partnerTargetWithout(),
          personalErasedAt: new Date('2026-12-01T10:00:00Z'),
          webhookUrl,
        }

        const refusal = await service()
          .makeSecret('partner-1', 'admin-7', NOW)
          .catch((error) => error)

        expect(refusal).toBeInstanceOf(ConflictException)
        expect(refusal.getStatus()).toBe(409)
        expect(refusal.message).toBe(RESTAURANT_ERASED_SENTENCE)
        expect(codeForSentence(refusal.message)).toBe('RESTAURANT_ERASED')
        expect(partners.saveNewWebhookSecret).not.toHaveBeenCalled()
        expect(partners.update).not.toHaveBeenCalled()
        expect(logged).toEqual([])
      }
    )

    test('AC-8, spec 0078 AC-19: a disabled restaurant whose name was not erased still gets a secret', async () => {
      // Only personalErasedAt blocks a secret; a disabled restaurant keeps personalErasedAt as null until erased.
      target = {
        ...partnerTargetWithout(),
        personalErasedAt: null,
        webhookUrl: 'https://own.example/hook',
      }

      const made = await service().makeSecret('partner-1', 'admin-7', NOW)

      expect(made).toEqual({ secret: expect.stringMatching(/^whsec_/), createdAt: NOW, previousValidUntil: null })
      expect(partners.saveNewWebhookSecret).toHaveBeenCalledTimes(1)
      expect(partners.update).not.toHaveBeenCalled()
    })

    // Spec 0079 AC-8: if the conditional write takes 0 rows because something changed between read and write,
    // the restaurant is read again: an erase, removed address or missing row returns its real reason after one try,
    // while another admin's concurrent secret is retried (at most 3 tries) so both secrets sign.
    describe('AC-8: conditional write misses (changed between read and write)', () => {
      // In-memory store matching PartnerRepository.saveNewWebhookSecret: checks the three conditions, then writes.
      function createCompareAndSwapStore(initial: PartnerWebhookTarget) {
        let stored: PartnerWebhookTarget = { ...initial }
        // Hold the first two reads until both have seen the initial row so two concurrent calls truly overlap.
        let initialReads = 0
        let releaseInitialReads!: () => void
        const bothHaveRead = new Promise<void>((resolve) => {
          releaseInitialReads = resolve
        })

        partners.findWebhookTarget.mockImplementation(async () => {
          const snapshot = { ...stored }
          initialReads += 1
          if (initialReads === 2) releaseInitialReads()
          if (initialReads <= 2) await bothHaveRead
          return snapshot
        })
        partners.saveNewWebhookSecret.mockImplementation(async (_partnerId: string, next: NewWebhookSecret) => {
          if (
            stored.personalErasedAt !== null ||
            stored.webhookUrl === null ||
            stored.webhookSecretEncrypted !== next.webhookPreviousSecretEncrypted
          ) {
            return false
          }
          stored = { ...stored, ...next }
          return true
        })

        return () => stored
      }

      test('two overlapping calls with no initial secret: both succeed, the first becomes previous and both decrypt to what each admin was shown', async () => {
        const readStore = createCompareAndSwapStore(target!)
        const svc = service()

        const [firstAdmin, secondAdmin] = await Promise.all([
          svc.makeSecret('partner-1', 'admin-1', NOW),
          svc.makeSecret('partner-1', 'admin-2', NOW),
        ])

        expect(firstAdmin.secret).toMatch(/^whsec_/)
        expect(secondAdmin.secret).toMatch(/^whsec_/)
        expect(firstAdmin.secret).not.toBe(secondAdmin.secret)

        const stored = readStore()
        expect(stored.webhookSecretEncrypted).toMatch(/^v1:/)
        expect(stored.webhookPreviousSecretEncrypted).toMatch(/^v1:/)
        const storedCurrent = secrets.decrypt(stored.webhookSecretEncrypted!)
        const storedPrevious = secrets.decrypt(stored.webhookPreviousSecretEncrypted!)

        const earlierAnswer = [firstAdmin, secondAdmin].find((answer) => answer.secret === storedPrevious)
        const laterAnswer = [firstAdmin, secondAdmin].find((answer) => answer.secret === storedCurrent)
        expect(earlierAnswer).toBeDefined()
        expect(laterAnswer).toBeDefined()
        expect(earlierAnswer!.previousValidUntil).toBeNull()
        expect(laterAnswer!.previousValidUntil).toEqual(new Date(NOW.getTime() + DAY))
        expect(stored.webhookSecretCreatedAt).toEqual(NOW)
        expect(stored.webhookPreviousSecretUntil).toEqual(new Date(NOW.getTime() + DAY))

        // Two initial reads plus one re-read on retry; one win, one miss, then the retry win.
        expect(partners.findWebhookTarget).toHaveBeenCalledTimes(3)
        expect(partners.saveNewWebhookSecret).toHaveBeenCalledTimes(3)
        expect(logged).toHaveLength(2)
        expect(logged[0]).toMatch(/^Admin admin-[12] made a webhook secret for partner partner-1$/)
        expect(logged[1]).toMatch(/^Admin admin-[12] replaced the webhook secret of partner partner-1$/)
        expect(logged[0]).not.toBe(logged[1])
        const allLogs = logged.join('\n')
        for (const never of [
          firstAdmin.secret,
          secondAdmin.secret,
          stored.webhookSecretEncrypted!,
          stored.webhookPreviousSecretEncrypted!,
        ]) {
          expect(allLogs).not.toContain(never)
        }
      })

      test('two overlapping calls when a secret already exists: both succeed, the store keeps the two new secrets and drops the old one', async () => {
        const priorEncrypted = secrets.encrypt('whsec_prior')
        const readStore = createCompareAndSwapStore({
          ...target!,
          webhookSecretEncrypted: priorEncrypted,
          webhookSecretCreatedAt: new Date(NOW.getTime() - DAY),
        })
        const svc = service()

        const [firstAdmin, secondAdmin] = await Promise.all([
          svc.makeSecret('partner-1', 'admin-1', NOW),
          svc.makeSecret('partner-1', 'admin-2', NOW),
        ])

        expect(firstAdmin.secret).not.toBe(secondAdmin.secret)
        expect(firstAdmin.previousValidUntil).toEqual(new Date(NOW.getTime() + DAY))
        expect(secondAdmin.previousValidUntil).toEqual(new Date(NOW.getTime() + DAY))

        const stored = readStore()
        const storedCurrent = secrets.decrypt(stored.webhookSecretEncrypted!)
        const storedPrevious = secrets.decrypt(stored.webhookPreviousSecretEncrypted!)
        expect(new Set([storedCurrent, storedPrevious])).toEqual(new Set([firstAdmin.secret, secondAdmin.secret]))
        expect(stored.webhookSecretEncrypted).not.toBe(priorEncrypted)
        expect(stored.webhookPreviousSecretEncrypted).not.toBe(priorEncrypted)
        expect(stored.webhookPreviousSecretUntil).toEqual(new Date(NOW.getTime() + DAY))
        expect(logged).toHaveLength(2)
        expect(logged[0]).toMatch(/^Admin admin-[12] replaced the webhook secret of partner partner-1$/)
        expect(logged[1]).toMatch(/^Admin admin-[12] replaced the webhook secret of partner partner-1$/)
      })

      test('succeeds on the third try after two misses, reading the latest secret before each retry', async () => {
        const afterFirstMiss = secrets.encrypt('whsec_other_1')
        const afterSecondMiss = secrets.encrypt('whsec_other_2')
        partners.findWebhookTarget
          .mockResolvedValueOnce(target)
          .mockResolvedValueOnce({ ...target!, webhookSecretEncrypted: afterFirstMiss })
          .mockResolvedValueOnce({ ...target!, webhookSecretEncrypted: afterSecondMiss })
        partners.saveNewWebhookSecret
          .mockResolvedValueOnce(false)
          .mockResolvedValueOnce(false)
          .mockResolvedValueOnce(true)

        const made = await service().makeSecret('partner-1', 'admin-7', NOW)

        expect(made).toEqual({
          secret: expect.stringMatching(/^whsec_/),
          createdAt: NOW,
          previousValidUntil: new Date(NOW.getTime() + DAY),
        })
        expect(partners.findWebhookTarget).toHaveBeenCalledTimes(3)
        expect(partners.saveNewWebhookSecret).toHaveBeenCalledTimes(3)
        expect(partners.saveNewWebhookSecret.mock.calls[0]![1].webhookPreviousSecretEncrypted).toBeNull()
        expect(partners.saveNewWebhookSecret.mock.calls[1]![1].webhookPreviousSecretEncrypted).toBe(afterFirstMiss)
        expect(partners.saveNewWebhookSecret.mock.calls[2]![1].webhookPreviousSecretEncrypted).toBe(afterSecondMiss)
        expect(secrets.decrypt(partners.saveNewWebhookSecret.mock.calls[2]![1].webhookSecretEncrypted)).toBe(made.secret)
        expect(logged).toEqual(['Admin admin-7 replaced the webhook secret of partner partner-1'])
      })

      test('write always misses while reads stay fine: answers 409 after exactly 3 tries, no secret in the answer, logs nothing', async () => {
        partners.findWebhookTarget.mockResolvedValue(target)
        partners.saveNewWebhookSecret.mockResolvedValue(false)

        const refusal = await service()
          .makeSecret('partner-1', 'admin-7', NOW)
          .catch((error) => error)

        expect(refusal).toBeInstanceOf(ConflictException)
        expect(refusal.getStatus()).toBe(409)
        expect(refusal.getResponse()).not.toHaveProperty('secret')
        expect(JSON.stringify(refusal.getResponse())).not.toContain('whsec_')
        expect(partners.findWebhookTarget).toHaveBeenCalledTimes(3)
        expect(partners.saveNewWebhookSecret).toHaveBeenCalledTimes(3)
        expect(logged).toEqual([])
      })

      test('erased since the read: answers 409 RESTAURANT_ERASED after one try, returns no secret, logs nothing', async () => {
        partners.findWebhookTarget
          .mockResolvedValueOnce(target)
          .mockResolvedValueOnce({ ...partnerTargetWithout(), personalErasedAt: NOW, webhookUrl: null })
        partners.saveNewWebhookSecret.mockResolvedValueOnce(false)

        const refusal = await service()
          .makeSecret('partner-1', 'admin-7', NOW)
          .catch((error) => error)

        expect(refusal).toBeInstanceOf(ConflictException)
        expect(refusal.getStatus()).toBe(409)
        expect(refusal.message).toBe(RESTAURANT_ERASED_SENTENCE)
        expect(codeForSentence(refusal.message)).toBe('RESTAURANT_ERASED')
        expect(JSON.stringify(refusal.getResponse())).not.toContain('whsec_')
        expect(partners.findWebhookTarget).toHaveBeenCalledTimes(2)
        expect(partners.saveNewWebhookSecret).toHaveBeenCalledTimes(1)
        expect(logged).toEqual([])
      })

      test('address removed since the read: answers 422 WEBHOOK_ADDRESS_MISSING after one try, returns no secret, logs nothing', async () => {
        partners.findWebhookTarget
          .mockResolvedValueOnce(target)
          .mockResolvedValueOnce({ ...partnerTargetWithout(), personalErasedAt: null, webhookUrl: null })
        partners.saveNewWebhookSecret.mockResolvedValueOnce(false)

        const refusal = await service()
          .makeSecret('partner-1', 'admin-7', NOW)
          .catch((error) => error)

        expect(refusal).toBeInstanceOf(UnprocessableEntityException)
        expect(refusal.getStatus()).toBe(422)
        expect(refusal.message).toBe(WEBHOOK_SENTENCES.addressMissing)
        expect(codeForSentence(refusal.message)).toBe('WEBHOOK_ADDRESS_MISSING')
        expect(JSON.stringify(refusal.getResponse())).not.toContain('whsec_')
        expect(partners.findWebhookTarget).toHaveBeenCalledTimes(2)
        expect(partners.saveNewWebhookSecret).toHaveBeenCalledTimes(1)
        expect(logged).toEqual([])
      })

      test('restaurant gone since the read: answers 404 after one try, returns no secret, logs nothing', async () => {
        partners.findWebhookTarget.mockResolvedValueOnce(target).mockResolvedValueOnce(null)
        partners.saveNewWebhookSecret.mockResolvedValueOnce(false)

        const refusal = await service()
          .makeSecret('partner-1', 'admin-7', NOW)
          .catch((error) => error)

        expect(refusal).toBeInstanceOf(errors.NotFoundException)
        expect(refusal.getStatus()).toBe(404)
        expect(JSON.stringify(refusal.getResponse())).not.toContain('whsec_')
        expect(partners.findWebhookTarget).toHaveBeenCalledTimes(2)
        expect(partners.saveNewWebhookSecret).toHaveBeenCalledTimes(1)
        expect(logged).toEqual([])
      })
    })
  })

  function partnerTargetWithout(): PartnerWebhookTarget {
    return {
      personalErasedAt: null,
      webhookUrl: null,
      webhookSecretEncrypted: null,
      webhookSecretCreatedAt: null,
      webhookPreviousSecretEncrypted: null,
      webhookPreviousSecretUntil: null,
    }
  }

  describe('AC-11: the restaurant page figures', () => {
    test('given up in the last 7 days, the newest 100; an unknown restaurant is 404', async () => {
      await service().messagesOf('partner-1', NOW)
      expect(messages.summaryForPartner).toHaveBeenCalledWith('partner-1', new Date(NOW.getTime() - 7 * DAY), 100)

      partners.findByIdOrThrow.mockRejectedValue(new errors.NotFoundException('Partner not found'))
      await expect(service().messagesOf('nope', NOW)).rejects.toBeInstanceOf(errors.NotFoundException)
    })
  })

  describe('AC-13: Send again', () => {
    const givenUp = (overrides: Partial<PartnerWebhookMessage> = {}) =>
      messageRow({ id: 'msg-9', partnerId: 'partner-1', status: 'GIVEN_UP', tries: 5, givenUpAt: NOW, ...overrides })

    test('a given up message of this restaurant waits again, the admin and the time kept, and the sender woken', async () => {
      const after = givenUp({ status: 'WAITING', tries: 0, nextTryAt: NOW, resentAt: NOW, resentByUserId: 'admin-7' })
      messages.findById.mockResolvedValueOnce(givenUp()).mockResolvedValueOnce(after)

      await expect(service().resend('partner-1', 'msg-9', 'admin-7', NOW)).resolves.toBe(after)

      expect(messages.resend).toHaveBeenCalledWith('msg-9', 'partner-1', 'admin-7', NOW)
      expect(sender.wake).toHaveBeenCalledTimes(1)
      expect(logged.join('\n')).toContain('Admin admin-7 sent webhook message msg-9 of partner partner-1 again')
    })

    test.each([
      ['another restaurant\'s message', () => givenUp({ partnerId: 'partner-2' })],
      ['an unknown message', () => null],
    ])('%s is 404 WEBHOOK_MESSAGE_NOT_FOUND, and nothing changes', async (_how, row) => {
      messages.findById.mockResolvedValue(row())
      const refusal = await service()
        .resend('partner-1', 'msg-9', 'admin-7', NOW)
        .catch((error) => error)
      expect(refusal).toBeInstanceOf(errors.NotFoundException)
      expect(refusal.getStatus()).toBe(404)
      expect(codeForSentence(refusal.message)).toBe('WEBHOOK_MESSAGE_NOT_FOUND')
      expect(messages.resend).not.toHaveBeenCalled()
      expect(sender.wake).not.toHaveBeenCalled()
    })

    test('a message that is not given up (delivered, or still waiting) is 409 WEBHOOK_MESSAGE_NOT_GIVEN_UP', async () => {
      messages.findById.mockResolvedValue(givenUp({ status: 'DELIVERED' }))
      messages.resend.mockResolvedValue(false)
      const refusal = await service()
        .resend('partner-1', 'msg-9', 'admin-7', NOW)
        .catch((error) => error)
      expect(refusal).toBeInstanceOf(ConflictException)
      expect(refusal.getStatus()).toBe(409)
      expect(codeForSentence(refusal.message)).toBe('WEBHOOK_MESSAGE_NOT_GIVEN_UP')
      expect(sender.wake).not.toHaveBeenCalled()
    })

    // Spec 0079 AC-13 & API table (22 Dec review finding 3): the updated row is read before waking the sender,
    // so even an instant sender that finishes the row inside wake() still lets resend answer with WAITING.
    test.each([
      ['DELIVERED', { status: 'DELIVERED' as const, tries: 1, deliveredAt: NOW, lastAnswer: null }],
      ['GIVEN_UP', { status: 'GIVEN_UP' as const, tries: 0, givenUpAt: NOW, lastAnswer: 'no address' }],
    ])('returns the row as WAITING even when wake() instantly changes the stored row to %s', async (afterStatus, afterWake) => {
      let stored = givenUp()
      messages.findById.mockImplementation(() => Promise.resolve({ ...stored }))
      messages.resend.mockImplementation(() => {
        stored = { ...stored, status: 'WAITING', tries: 0, nextTryAt: NOW, givenUpAt: null, resentAt: NOW, resentByUserId: 'admin-7' }
        return Promise.resolve(true)
      })
      sender.wake.mockImplementation(() => {
        // Simulate an instant sender finishing the message synchronously when woken.
        stored = { ...stored, ...afterWake }
      })

      const answer = await service().resend('partner-1', 'msg-9', 'admin-7', NOW)

      expect(answer).toMatchObject({
        id: 'msg-9',
        status: 'WAITING',
        tries: 0,
        resentAt: NOW,
        resentByUserId: 'admin-7',
      })
      expect(sender.wake).toHaveBeenCalledTimes(1)
      expect(stored.status).toBe(afterStatus)
    })
  })
})

// AC-8: the restaurant's admin answer carries whether it is signed and the two dates, never a secret, current or
// previous, in clear or encrypted. Built from a whole database row, as every repository read gives one.
describe("the admin restaurant answer (spec 0079, AC-8, AC-11)", () => {
  const before = process.env.WEBHOOK_SECRET_KEY
  afterEach(() => {
    if (before === undefined) delete process.env.WEBHOOK_SECRET_KEY
    else process.env.WEBHOOK_SECRET_KEY = before
  })

  async function answerFor(row: Record<string, unknown>) {
    const prisma = { partner: { findUnique: jest.fn().mockResolvedValue(row) } }
    const entity = await new PartnerRepository(prisma as unknown as PrismaService).findById('partner-1')
    return JSON.parse(JSON.stringify(new PartnerAdminDto(entity!)))
  }

  const row = {
    id: 'partner-1',
    name: 'Nosh',
    logo: null,
    phoneNumber: null,
    webhookUrl: 'https://own.example/hook',
    webhookSecretEncrypted: 'v1:IVcurrent:TAGcurrent:CIPHERcurrent',
    webhookSecretCreatedAt: new Date(Date.now() - 60_000),
    webhookPreviousSecretEncrypted: 'v1:IVprevious:TAGprevious:CIPHERprevious',
    webhookPreviousSecretUntil: new Date(Date.now() + DAY - 60_000),
    usualPrepMinutes: 15,
    busyExtraMinutes: null,
    pausedUntil: null,
    disabledAt: null,
    disabledReason: null,
    personalErasedAt: null,
    userId: 'user-1',
    pickupLocationId: null,
    createdAt: NOW,
    updatedAt: NOW,
  }

  test('signed: the dates, no secret', async () => {
    process.env.WEBHOOK_SECRET_KEY = makeKey()
    const answer = await answerFor(row)
    expect(answer.webhookSigning).toBe('SIGNED')
    expect(answer.webhookSecretCreatedAt).toBe(row.webhookSecretCreatedAt.toISOString())
    expect(answer.webhookPreviousSecretUntil).toBe(row.webhookPreviousSecretUntil.toISOString())
    const text = JSON.stringify(answer)
    for (const never of ['CIPHER', 'IVcurrent', 'TAGprevious', 'webhookSecretEncrypted', 'webhookPreviousSecretEncrypted']) {
      expect(text).not.toContain(never)
    }
  })

  test('unavailable without a usable key; unsigned with no secret; null with no address; no previous date once it stopped', async () => {
    delete process.env.WEBHOOK_SECRET_KEY
    expect((await answerFor(row)).webhookSigning).toBe('UNAVAILABLE')

    process.env.WEBHOOK_SECRET_KEY = makeKey()
    const unsigned = await answerFor({ ...row, webhookSecretEncrypted: null, webhookSecretCreatedAt: null })
    expect(unsigned.webhookSigning).toBe('UNSIGNED')
    expect((await answerFor({ ...row, webhookUrl: null })).webhookSigning).toBeNull()
    const stopped = await answerFor({ ...row, webhookPreviousSecretUntil: new Date(Date.now() - 1000) })
    expect(stopped.webhookPreviousSecretUntil).toBeNull()
  })
})

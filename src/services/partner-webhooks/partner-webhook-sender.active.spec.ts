import { HttpService } from '@nestjs/axios'
import { Logger } from '@nestjs/common'
import { PartnerWebhookMessage, Prisma } from '@prisma/types'
import { AxiosError } from 'axios'
import { createHmac } from 'crypto'
import { readFileSync } from 'fs'
import { join } from 'path'
import { PartnerWebhookTarget } from 'src/domains/partner/interfaces/IPartnerRepository'
import { DeliveryRepository } from 'src/persistence/repositories/delivery.repository'
import { PartnerRepository } from 'src/persistence/repositories/partner.repository'
import { FakeOutbox, makeKey, PostCall, secretService } from './partner-webhook-fixtures.spec'
import { PartnerWebhookPayloadService } from './partner-webhook-payload.service'
import {
  outcomeOf,
  PartnerWebhookSenderService,
  WEBHOOK_CLAIM_MS,
  WEBHOOK_MAX_IN_FLIGHT,
  WEBHOOK_MAX_PER_FAILING_RESTAURANT,
  WEBHOOK_MAX_PER_RESTAURANT,
  WEBHOOK_MAX_TRIES,
  WEBHOOK_RETRY_GAPS_MS,
  WEBHOOK_TICK_MS,
  WEBHOOK_TIMEOUT_MS,
} from './partner-webhook-sender.service'
import { WebhookSecretService } from './webhook-secret'

// Spec 0079: the sender that posts the waiting messages. Driven by calling run() (its timer never starts under Jest),
// on an outbox kept in memory and a post that is a mock, so every answer a restaurant's server can give is played.

const URL = 'https://own.example/hooks/TOKEN-IN-PATH'
const CUSTOMER = 'Eleni Papadopoulou'
const SECOND = 1000
const MINUTE = 60 * SECOND

describe('PartnerWebhookSenderService (spec 0079)', () => {
  let outbox: FakeOutbox
  let target: PartnerWebhookTarget | null
  let post: jest.Mock
  let findDelivery: jest.Mock
  let buildPayload: jest.Mock
  let secrets: WebhookSecretService
  let logged: string[]

  const sender = () =>
    new PartnerWebhookSenderService(
      outbox.repository(),
      { findWebhookTarget: jest.fn(async () => target) } as unknown as PartnerRepository,
      { findByIdOrThrow: findDelivery } as unknown as DeliveryRepository,
      { buildPayload } as unknown as PartnerWebhookPayloadService,
      secrets,
      { axiosRef: { post } } as unknown as HttpService
    )

  const calls = () => post.mock.calls as PostCall[]
  const answer = (status: number, data: unknown = '') => post.mockResolvedValue({ status, data })

  beforeEach(() => {
    logged = []
    for (const level of ['log', 'warn', 'error', 'debug'] as const) {
      jest.spyOn(Logger.prototype, level).mockImplementation((...args: unknown[]) => void logged.push(args.join(' ')))
    }
    outbox = new FakeOutbox()
    target = {
      webhookUrl: URL,
      webhookSecretEncrypted: null,
      webhookSecretCreatedAt: null,
      webhookPreviousSecretEncrypted: null,
      webhookPreviousSecretUntil: null,
    }
    post = jest.fn().mockResolvedValue({ status: 200, data: 'ok' })
    findDelivery = jest.fn(async (id: string) => ({ id, dropoffName: CUSTOMER }))
    // Row 288's body, with the customer in it (the restaurant may read it; no log may).
    buildPayload = jest.fn(async (event: PartnerWebhookMessage, delivery: { id: string }, partnerId: string) => ({
      eventType: 'delivery_status_changed',
      event: event.eventType,
      deliveryId: delivery.id,
      partnerId,
      oldStatus: event.oldStatus,
      newStatus: event.newStatus,
      delivery: { id: delivery.id, dropoff: { dropoffName: CUSTOMER, dropoffPhoneNumber: '+306912345678' } },
      courier: null,
    }))
    secrets = secretService(undefined)
  })

  afterEach(() => {
    jest.useRealTimers()
    jest.restoreAllMocks()
  })

  describe('the timer', () => {
    test('never starts by itself under Jest (NODE_ENV test); start() ticks every 2 s and stop() ends it', () => {
      const setIntervalSpy = jest.spyOn(global, 'setInterval')
      const clearIntervalSpy = jest.spyOn(global, 'clearInterval')
      const service = sender()

      service.onApplicationBootstrap()
      expect(setIntervalSpy).not.toHaveBeenCalled()

      service.start()
      service.start()
      expect(setIntervalSpy).toHaveBeenCalledTimes(1)
      expect(setIntervalSpy.mock.calls[0]![1]).toBe(2000)
      expect(WEBHOOK_TICK_MS).toBe(2000)

      service.onModuleDestroy()
      expect(clearIntervalSpy).toHaveBeenCalledTimes(1)
    })

    test('starts on boot outside tests', () => {
      const setIntervalSpy = jest.spyOn(global, 'setInterval')
      const before = process.env.NODE_ENV
      process.env.NODE_ENV = 'production'
      const service = sender()
      try {
        service.onApplicationBootstrap()
        expect(setIntervalSpy).toHaveBeenCalledTimes(1)
      } finally {
        service.stop()
        process.env.NODE_ENV = before
      }
    })

    test('a tick runs a whole run: a due message is posted', async () => {
      let tick: () => void = () => undefined
      const unref = jest.fn()
      jest.spyOn(global, 'setInterval').mockImplementation(((fn: () => void) => {
        tick = fn
        return { unref } as unknown as NodeJS.Timeout
      }) as never)
      jest.spyOn(global, 'clearInterval').mockImplementation(() => undefined)
      outbox.add()
      const service = sender()
      service.start()
      // `unref`: the timer alone never keeps the process alive.
      expect(unref).toHaveBeenCalledTimes(1)

      tick()
      for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve))
      service.stop()

      expect(post).toHaveBeenCalledTimes(1)
      expect(outbox.rows[0]!.status).toBe('DELIVERED')
    })
  })

  describe('AC-3: the caps of one run', () => {
    test('asks for at most 20 rows, 5 per restaurant, 1 for a restaurant already failing, due at the time read', async () => {
      const before = Date.now()
      await sender().run()

      expect(outbox.findDueCalls).toHaveLength(1)
      expect(outbox.findDueCalls[0]!.limits).toEqual({ total: 20, perRestaurant: 5, perFailingRestaurant: 1 })
      expect(outbox.findDueCalls[0]!.now.getTime()).toBeGreaterThanOrEqual(before)
      expect([WEBHOOK_MAX_IN_FLIGHT, WEBHOOK_MAX_PER_RESTAURANT, WEBHOOK_MAX_PER_FAILING_RESTAURANT]).toEqual([20, 5, 1])
    })

    test('the posts of one run go out together, not one after the other', async () => {
      for (let i = 0; i < 3; i++) outbox.add({ deliveryId: `del-${i}` })
      let open = 0
      let most = 0
      post.mockImplementation(async () => {
        open += 1
        most = Math.max(most, open)
        await new Promise((resolve) => setTimeout(resolve, 20))
        open -= 1
        return { status: 200 }
      })

      await sender().run()

      expect(post).toHaveBeenCalledTimes(3)
      expect(most).toBe(3)
    })

    test('a wake during a run returns at once; the run in progress takes the new row, or the next one does', async () => {
      outbox.add()
      let release: () => void = () => undefined
      post.mockImplementationOnce(() => new Promise((resolve) => (release = () => resolve({ status: 200 }))))
      const service = sender()

      const first = service.run()
      await new Promise((resolve) => setImmediate(resolve))
      expect(post).toHaveBeenCalledTimes(1)

      outbox.add({ deliveryId: 'del-2' })
      service.wake()
      await service.run()
      expect(outbox.findDueCalls).toHaveLength(1)

      release()
      await first
      await service.run()
      expect(post).toHaveBeenCalledTimes(2)
      expect(outbox.rows.map((row) => row.status)).toEqual(['DELIVERED', 'DELIVERED'])
    })

    test('a failing run never throws: it is logged, and the next run works', async () => {
      const service = sender()
      const repository = (service as unknown as { messageRepository: { findDue: jest.Mock } }).messageRepository
      const realFindDue = repository.findDue
      repository.findDue = jest.fn().mockRejectedValueOnce(new Error('database away'))
      await expect(service.run()).resolves.toBeUndefined()
      expect(logged.join('\n')).toContain('Could not send the waiting webhook messages')

      repository.findDue = realFindDue
      outbox.add()
      await service.run()
      expect(post).toHaveBeenCalledTimes(1)
    })
  })

  describe('AC-15: the claim', () => {
    test('a row is claimed before its post: nextTryAt moved 60 s ahead, on the value read', async () => {
      const row = outbox.add()
      const read = row.nextTryAt
      let nextTryAtDuringPost: Date | null = null
      post.mockImplementation(async () => {
        nextTryAtDuringPost = outbox.get(row.id).nextTryAt
        return { status: 500 }
      })

      await sender().run()

      expect(WEBHOOK_CLAIM_MS).toBe(60_000)
      expect(nextTryAtDuringPost!.getTime() - outbox.findDueCalls[0]!.now.getTime()).toBe(60_000)
      expect(nextTryAtDuringPost!.getTime()).toBeGreaterThan(read.getTime())
    })

    test('two senders (two backend instances) running at once post a due row once', async () => {
      outbox.add()
      post.mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10))
        return { status: 200 }
      })

      await Promise.all([sender().run(), sender().run()])

      expect(post).toHaveBeenCalledTimes(1)
      expect(outbox.rows[0]!.status).toBe('DELIVERED')
      expect(outbox.rows[0]!.tries).toBe(1)
    })

    test('a row whose claim did not match (another run took it) is not posted', async () => {
      const row = outbox.add()
      // Another run moved it between this run's read and its claim.
      outbox.due = () => [{ id: row.id, partnerId: row.partnerId, nextTryAt: new Date(row.nextTryAt.getTime() - 1) }]

      await sender().run()

      expect(post).not.toHaveBeenCalled()
      expect(outbox.get(row.id).tries).toBe(0)
    })

    test('an outcome is written only while the row is as this run claimed it: a run that outlived its claim changes nothing', async () => {
      const row = outbox.add()
      post.mockImplementation(async () => {
        // Meanwhile the claim ran out and another run tried and delivered it.
        Object.assign(outbox.get(row.id), { status: 'DELIVERED', tries: 1, nextTryAt: new Date(0) })
        return { status: 500 }
      })

      await sender().run()

      expect(outbox.get(row.id)).toMatchObject({ status: 'DELIVERED', tries: 1, lastAnswer: null })
      expect(logged.join('\n')).not.toContain('failed (HTTP 500)')
    })

    test('an outcome write that throws leaves the claim, is logged, and the other rows still end', async () => {
      outbox.add()
      outbox.add({ deliveryId: 'del-2' })
      const service = sender()
      const repository = (service as unknown as { messageRepository: { writeOutcome: (...a: unknown[]) => unknown } })
        .messageRepository
      const real = repository.writeOutcome
      let first = true
      repository.writeOutcome = async (...args: unknown[]) => {
        if (first) {
          first = false
          throw new Error('database away')
        }
        return real(...args)
      }

      await expect(service.run()).resolves.toBeUndefined()

      expect(outbox.rows.map((row) => row.status).sort()).toEqual(['DELIVERED', 'WAITING'])
      const stuck = outbox.rows.find((row) => row.status === 'WAITING')!
      expect(stuck.tries).toBe(0)
      expect(stuck.nextTryAt.getTime()).toBeGreaterThan(Date.now() + 50 * SECOND)
    })

    test('the sender uses no Redis, no queue and no cache: its dependencies and its file say so', () => {
      const dependencies = (Reflect.getMetadata('design:paramtypes', PartnerWebhookSenderService) as { name: string }[]).map(
        (type) => type.name
      )
      expect(dependencies).toEqual([
        'PartnerWebhookMessageRepository',
        'PartnerRepository',
        'DeliveryRepository',
        'PartnerWebhookPayloadService',
        'WebhookSecretService',
        'HttpService',
      ])
      for (const file of ['partner-webhook-sender.service.ts', 'partner-webhooks.service.ts']) {
        const source = readFileSync(join(__dirname, file), 'utf8')
        const imports = source.split('\n').filter((line) => line.startsWith('import '))
        expect(imports.length).toBeGreaterThan(3)
        expect([file, imports.filter((line) => /redis|bull|cache|taskBus|queue/i.test(line))]).toEqual([file, []])
      }
    })
  })

  describe('AC-4: what each post carries', () => {
    test('the body is row 288\'s plus messageId, sequence and occurredAt; the header names the message', async () => {
      const occurredAt = new Date('2026-12-17T09:58:00.123Z')
      const row = outbox.add({ sequence: 3, occurredAt, deliveryId: 'del-77', partnerId: 'partner-9' })

      await sender().run()

      expect(post).toHaveBeenCalledTimes(1)
      const [url, body, config] = calls()[0]!
      expect(url).toBe(URL)
      expect(typeof body).toBe('string')
      const parsed = JSON.parse(body)
      expect(parsed).toMatchObject({
        eventType: 'delivery_status_changed',
        event: 'ACCEPTED',
        deliveryId: 'del-77',
        partnerId: 'partner-9',
        oldStatus: 'ASSIGNING_COURIER',
        newStatus: 'ACCEPTED',
        messageId: row.id,
        sequence: 3,
        occurredAt: '2026-12-17T09:58:00.123Z',
      })
      expect(config.headers).toEqual({
        'Content-Type': 'application/json',
        'User-Agent': 'OpenCourier-Webhooks/1',
        'X-OpenCourier-Message-Id': row.id,
      })
      // The event fields come from the row (not from any event object), the body is built at send time.
      expect(buildPayload).toHaveBeenCalledWith(expect.objectContaining({ eventType: 'ACCEPTED' }), expect.anything(), 'partner-9')
      expect(findDelivery).toHaveBeenCalledWith('del-77')
    })

    test('redirects are never followed, every status is read as an answer, and the post has a 5 s stop', async () => {
      outbox.add()
      const timeouts: number[] = []
      const real = AbortSignal.timeout.bind(AbortSignal)
      jest.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
        timeouts.push(ms)
        return real(ms)
      })

      await sender().run()

      const config = calls()[0]![2]
      expect(config.maxRedirects).toBe(0)
      expect((config.validateStatus as (s: number) => boolean)(500)).toBe(true)
      expect(config.signal).toBeInstanceOf(AbortSignal)
      // Row 291 review: the answer comes as a stream, so its body is never read.
      expect(config.responseType).toBe('stream')
      expect(timeouts).toEqual([5000])
      expect(WEBHOOK_TIMEOUT_MS).toBe(5000)
    })
  })

  describe('AC-5: how each try ends', () => {
    test.each([200, 201, 202, 204, 299])('an answer %s marks it DELIVERED', async (status) => {
      const row = outbox.add()
      answer(status)
      await sender().run()
      expect(outbox.get(row.id)).toMatchObject({ status: 'DELIVERED', tries: 1, lastAnswer: null })
      expect(outbox.get(row.id).deliveredAt).toBeInstanceOf(Date)
    })

    test.each([
      [500, 'HTTP 500'],
      [404, 'HTTP 404'],
      [199, 'HTTP 199'],
      [400, 'HTTP 400'],
      [301, 'redirect 301'],
      [302, 'redirect 302'],
      [307, 'redirect 307'],
    ])('an answer %s is a failed try with "%s", tried again 30 s later', async (status, lastAnswer) => {
      const row = outbox.add()
      answer(status, `<html>${CUSTOMER}</html>`)
      const before = Date.now()

      await sender().run()

      const after = outbox.get(row.id)
      expect(after).toMatchObject({ status: 'WAITING', tries: 1, lastAnswer })
      const gap = after.nextTryAt.getTime() - after.lastTryAt!.getTime()
      expect(gap).toBe(30_000)
      expect(after.lastTryAt!.getTime()).toBeGreaterThanOrEqual(before)
    })

    const failure = (code: string) => Object.assign(new Error(`connect ${code} ${URL}`), { code })
    test.each([
      ['the time ran out (axios cancels)', new AxiosError('canceled', 'ERR_CANCELED'), 'no answer in 5 s'],
      ['the time ran out (abort)', Object.assign(new Error('timed out'), { name: 'TimeoutError' }), 'no answer in 5 s'],
      ['the connection was refused', failure('ECONNREFUSED'), 'connection refused'],
      ['the address is unknown', failure('ENOTFOUND'), 'address not found'],
      ['the connection reset', failure('ECONNRESET'), 'connection error'],
      ['something else', new Error(`boom ${URL}`), 'connection error'],
    ])('%s: a failed try named "%s", never the error\'s own words', async (_how, error, lastAnswer) => {
      const row = outbox.add()
      post.mockRejectedValue(error)

      await sender().run()

      expect(outbox.get(row.id)).toMatchObject({ status: 'WAITING', tries: 1, lastAnswer })
      expect(logged.join('\n')).not.toContain('TOKEN-IN-PATH')
    })

    test('building the body fails: a failed try with "internal error", and it never holds the order for ever', async () => {
      jest.useFakeTimers('modern')
      const start = new Date('2026-12-17T10:00:00Z')
      jest.setSystemTime(start)
      const row = outbox.add({ nextTryAt: start })
      // A Prisma error whose message repeats the order's details, as Prisma's can: named by class and code only.
      findDelivery.mockRejectedValue(new Prisma.NotFoundError(`No Delivery found for ${CUSTOMER}`, '5.3.1'))
      const service = sender()

      for (const at of [0, 30 * SECOND, 150 * SECOND, 450 * SECOND, 1050 * SECOND]) {
        jest.setSystemTime(new Date(start.getTime() + at))
        await service.run()
      }

      expect(outbox.get(row.id)).toMatchObject({ status: 'GIVEN_UP', tries: 5, lastAnswer: 'internal error' })
      expect(post).not.toHaveBeenCalled()
      expect(logged.join('\n')).not.toContain(CUSTOMER)
    })

    // Row 291 review: this is the one place that handles the customer's name and phone, so the error is named by its
    // class and code (describeError), never its message, whatever kind of error it is.
    test.each([
      ['a plain Error', new Error(`could not read ${CUSTOMER} +306912345678`), 'could not be built: Error'],
      [
        'an Error with a code',
        Object.assign(new TypeError(`bad field for ${CUSTOMER} +306912345678`), { code: 'E_BUILD' }),
        'could not be built: TypeError E_BUILD',
      ],
    ])('building the body throws %s: logged by its name and code, never its message', async (_kind, error, line) => {
      const row = outbox.add()
      buildPayload.mockRejectedValue(error)

      await sender().run()

      const all = logged.join('\n')
      expect(all).toContain(`Webhook message ${row.id} ${line}`)
      expect(all).not.toContain(CUSTOMER)
      expect(all).not.toContain('6912345678')
      expect(outbox.get(row.id)).toMatchObject({ status: 'WAITING', tries: 1, lastAnswer: 'internal error' })
    })

    // Row 291 review: only the status is used; the answer's stream is closed at once, whatever the status.
    test.each([200, 500])('an answer %s: its body stream is destroyed, never read', async (status) => {
      const row = outbox.add()
      const data = { destroy: jest.fn(), on: jest.fn(), pipe: jest.fn(), read: jest.fn() }
      post.mockResolvedValue({ status, data })

      await sender().run()

      expect(data.destroy).toHaveBeenCalledTimes(1)
      expect(data.on).not.toHaveBeenCalled()
      expect(data.pipe).not.toHaveBeenCalled()
      expect(data.read).not.toHaveBeenCalled()
      expect(outbox.get(row.id).status).toBe(status === 200 ? 'DELIVERED' : 'WAITING')
    })

    test('a server that keeps failing is tried at 0 s, 30 s, 2.5 min, 7.5 min and 17.5 min, then GIVEN_UP with its last answer', async () => {
      jest.useFakeTimers('modern')
      const start = new Date('2026-12-17T10:00:00Z')
      jest.setSystemTime(start)
      const row = outbox.add({ nextTryAt: start })
      answer(503)
      const service = sender()
      const triedAt: number[] = []
      post.mockImplementation(async () => {
        triedAt.push(Date.now() - start.getTime())
        return { status: triedAt.length === 5 ? 502 : 503 }
      })

      // A run every 2 s, as the timer does, for 20 minutes.
      for (let at = 0; at <= 20 * MINUTE; at += WEBHOOK_TICK_MS) {
        jest.setSystemTime(new Date(start.getTime() + at))
        await service.run()
      }

      expect(triedAt).toEqual([0, 30 * SECOND, 150 * SECOND, 450 * SECOND, 1050 * SECOND])
      expect(outbox.get(row.id)).toMatchObject({ status: 'GIVEN_UP', tries: 5, lastAnswer: 'HTTP 502' })
      expect(outbox.get(row.id).givenUpAt).toEqual(new Date(start.getTime() + 1050 * SECOND))
    })

    test('the gaps after each failed try, and the give up after the 5th (outcomeOf)', () => {
      const at = new Date('2026-12-17T10:00:00Z')
      const failed = { kind: 'FAILED' as const, lastAnswer: 'HTTP 500' }
      expect(WEBHOOK_RETRY_GAPS_MS).toEqual([30_000, 120_000, 300_000, 600_000])
      expect(WEBHOOK_MAX_TRIES).toBe(5)

      const gaps = [0, 1, 2, 3].map((tries) => {
        const outcome = outcomeOf({ tries }, failed, at)
        expect(outcome).toMatchObject({ kind: 'RETRY', tries: tries + 1, lastAnswer: 'HTTP 500' })
        return (outcome as { nextTryAt: Date }).nextTryAt.getTime() - at.getTime()
      })
      expect(gaps).toEqual([30_000, 120_000, 300_000, 600_000])

      expect(outcomeOf({ tries: 4 }, failed, at)).toEqual({ kind: 'GIVEN_UP', at, tries: 5, lastAnswer: 'HTTP 500' })
      expect(outcomeOf({ tries: 2 }, { kind: 'DELIVERED' }, at)).toEqual({ kind: 'DELIVERED', at })
    })
  })

  describe('AC-6: no address at the time of the try', () => {
    test.each([
      ['removed', () => (target = { ...target!, webhookUrl: null })],
      ['the restaurant is gone', () => (target = null)],
    ])('%s: GIVEN_UP at once with "no address", nothing posted, no try counted', async (_how, change) => {
      const row = outbox.add({ tries: 2 })
      change()

      await sender().run()

      expect(post).not.toHaveBeenCalled()
      expect(outbox.get(row.id)).toMatchObject({ status: 'GIVEN_UP', tries: 2, lastAnswer: 'no address' })
      expect(outbox.get(row.id).givenUpAt).toBeInstanceOf(Date)
    })

    test('the address is read at the try, not when the row was written', async () => {
      outbox.add()
      target = { ...target!, webhookUrl: 'https://moved.example/new-hook' }
      await sender().run()
      expect(calls()[0]![0]).toBe('https://moved.example/new-hook')
    })

    test('a disabled restaurant that still has an address keeps receiving its messages', async () => {
      // The real repository on a fake Prisma: the row says disabled, the sender posts anyway.
      const prisma = {
        partner: {
          findUnique: jest.fn(async () => ({
            webhookUrl: URL,
            webhookSecretEncrypted: null,
            webhookSecretCreatedAt: null,
            webhookPreviousSecretEncrypted: null,
            webhookPreviousSecretUntil: null,
          })),
        },
      }
      const row = outbox.add()
      const service = new PartnerWebhookSenderService(
        outbox.repository(),
        new PartnerRepository(prisma as never),
        { findByIdOrThrow: findDelivery } as unknown as DeliveryRepository,
        { buildPayload } as unknown as PartnerWebhookPayloadService,
        secrets,
        { axiosRef: { post } } as unknown as HttpService
      )

      await service.run()

      expect(post).toHaveBeenCalledTimes(1)
      expect(outbox.get(row.id).status).toBe('DELIVERED')
      // Nothing about being disabled is even read.
      expect(JSON.stringify(prisma.partner.findUnique.mock.calls[0])).not.toMatch(/disabled|pausedUntil/)
    })
  })

  describe('AC-7, AC-9: the signature', () => {
    const KEY = makeKey()
    const hmac = (secret: string, t: string, body: string) => createHmac('sha256', secret).update(`${t}.${body}`).digest('hex')

    function signedBy(current: string, previous?: { secret: string; until: Date }) {
      secrets = secretService(KEY)
      target = {
        ...target!,
        webhookSecretEncrypted: secrets.encrypt(current),
        webhookSecretCreatedAt: new Date(),
        webhookPreviousSecretEncrypted: previous ? secrets.encrypt(previous.secret) : null,
        webhookPreviousSecretUntil: previous?.until ?? null,
      }
    }

    test('t=<unix seconds>,v1=<HMAC-SHA256 of "<t>.<exact body>">, over the very text that is posted', async () => {
      signedBy('whsec_current')
      outbox.add()
      const before = Math.floor(Date.now() / 1000)

      await sender().run()

      const [, body, config] = calls()[0]!
      const header = config.headers['X-OpenCourier-Signature']!
      const match = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(header)
      expect(match).not.toBeNull()
      const t = match![1]!
      expect(Number(t)).toBeGreaterThanOrEqual(before)
      expect(Number(t)).toBeLessThanOrEqual(Math.floor(Date.now() / 1000))
      expect(match![2]).toBe(hmac('whsec_current', t, body))
      // Not a signature of the body alone, nor of the body parsed and written again.
      expect(match![2]).not.toBe(createHmac('sha256', 'whsec_current').update(body).digest('hex'))
    })

    test('for 24 hours after a new secret, a second v1 made with the previous one', async () => {
      signedBy('whsec_new', { secret: 'whsec_old', until: new Date(Date.now() + 23 * 60 * MINUTE) })
      outbox.add()

      await sender().run()

      const [, body, config] = calls()[0]!
      const parts = config.headers['X-OpenCourier-Signature']!.split(',')
      const t = parts[0]!.slice(2)
      expect(parts).toEqual([`t=${t}`, `v1=${hmac('whsec_new', t, body)}`, `v1=${hmac('whsec_old', t, body)}`])
    })

    test('after those 24 hours, only the current one signs', async () => {
      signedBy('whsec_new', { secret: 'whsec_old', until: new Date(Date.now() - SECOND) })
      outbox.add()

      await sender().run()

      const [, body, config] = calls()[0]!
      const parts = config.headers['X-OpenCourier-Signature']!.split(',')
      expect(parts).toEqual([parts[0], `v1=${hmac('whsec_new', parts[0]!.slice(2), body)}`])
    })

    test('a previous secret that no longer decrypts is left out; the current one still signs', async () => {
      signedBy('whsec_new', { secret: 'whsec_old', until: new Date(Date.now() + MINUTE) })
      target = { ...target!, webhookPreviousSecretEncrypted: 'v1:damaged:text:here' }
      outbox.add()

      await sender().run()

      expect(calls()[0]![2].headers['X-OpenCourier-Signature']!.split(',')).toHaveLength(2)
    })

    test('a restaurant with an address and no secret gets the post with no signature header', async () => {
      secrets = secretService(KEY)
      outbox.add()
      await sender().run()
      expect(calls()[0]![2].headers).not.toHaveProperty('X-OpenCourier-Signature')
    })

    test.each([
      ['the server has no key', () => (secrets = secretService(undefined))],
      ['the key is 16 bytes', () => (secrets = secretService(Buffer.alloc(16, 7).toString('base64')))],
      ['the key changed since the secret was made', () => (secrets = secretService(makeKey()))],
      ['the stored text is damaged', () => (target = { ...target!, webhookSecretEncrypted: 'v1:AAAA:BBBB:CCCC' })],
    ])('AC-9, %s: a restaurant that has a secret gets nothing unsigned; the try fails with "cannot sign"', async (_how, breakIt) => {
      signedBy('whsec_current')
      breakIt()
      const row = outbox.add()

      await sender().run()

      expect(post).not.toHaveBeenCalled()
      expect(outbox.get(row.id)).toMatchObject({ status: 'WAITING', tries: 1, lastAnswer: 'cannot sign' })
    })
  })

  describe('AC-17: what is logged and stored', () => {
    test('ids, the sequence, statuses and the short reason; never the body, a header value, the address or a secret', async () => {
      const KEY = makeKey()
      secrets = secretService(KEY)
      target = { ...target!, webhookSecretEncrypted: secrets.encrypt('whsec_never_logged'), webhookSecretCreatedAt: new Date() }
      const delivered = outbox.add({ deliveryId: 'del-a' })
      const failed = outbox.add({ deliveryId: 'del-b' })
      const givenUp = outbox.add({ deliveryId: 'del-c', tries: 4 })
      post.mockImplementation(async (_url: string, body: string) => {
        if (body.includes('del-a')) return { status: 200, data: `thanks ${CUSTOMER}` }
        if (body.includes('del-b')) return { status: 500, data: `error for ${CUSTOMER}` }
        return { status: 418, data: `teapot ${CUSTOMER}` }
      })

      await sender().run()

      const all = logged.join('\n')
      expect(all).toContain(`Webhook message ${delivered.id} (delivery del-a, partner partner-1, #1) delivered`)
      expect(all).toContain(`Webhook message ${failed.id} (delivery del-b, partner partner-1, #1) failed (HTTP 500), try 1`)
      expect(all).toContain(`Webhook message ${givenUp.id} (delivery del-c, partner partner-1, #1) given up after 5 tries: HTTP 418`)
      const header = calls()[0]![2].headers['X-OpenCourier-Signature']!
      for (const never of [CUSTOMER, '6912345678', 'TOKEN-IN-PATH', 'whsec_never_logged', target!.webhookSecretEncrypted!, header, header.split('v1=')[1]!]) {
        expect(all).not.toContain(never)
        expect(JSON.stringify(outbox.rows)).not.toContain(never)
      }
      expect(outbox.rows.map((row) => row.lastAnswer)).toEqual([null, 'HTTP 500', 'HTTP 418'])
    })
  })
})

import { HttpService } from '@nestjs/axios'
import { Logger } from '@nestjs/common'
import { EnumDeliveryEventType, EnumDeliveryStatus } from '@prisma/types'
import { readFileSync } from 'fs'
import { createServer, IncomingMessage, Server, ServerResponse } from 'http'
import { AddressInfo } from 'net'
import { join } from 'path'
import { DeliveryEntity } from 'src/domains/delivery/entities/delivery.entity'
import { PartnerRepository } from 'src/persistence/repositories/partner.repository'
import { DeliveryRepository } from 'src/persistence/repositories/delivery.repository'
import { DeliveryEventService } from 'src/services/delivery-event/delivery-event.service'
import { FakeOutbox, makeKey, secretService } from './partner-webhook-fixtures.spec'
import { PartnerWebhookPayloadService } from './partner-webhook-payload.service'
import { PartnerWebhookSenderService, WEBHOOK_TIMEOUT_MS } from './partner-webhook-sender.service'
import { PartnerWebhookService } from './partner-webhooks.service'
import { WebhookSecretService } from './webhook-secret'
import { createHmac } from 'crypto'

// Row 288 review (H1) made the rider's step wait at most 5 s for a restaurant's system. Spec 0079 (AC-1) takes the
// post out of the step: the step writes a waiting message and goes on, and the sender posts it later. Here the real
// HttpService posts to a small listener of this test's own, through the real step that saves a status change, tells
// the restaurant and then tells the rider, and through the real sender.

const CUSTOMER = 'Eleni Papadopoulou'

describe("a restaurant's system that never answers never holds up a rider, an admin or a restaurant (spec 0079, AC-1)", () => {
  let server: Server
  let address: string
  let answer: (req: IncomingMessage, res: ServerResponse, body: string) => void
  const received: { url: string; headers: IncomingMessage['headers']; body: string }[] = []

  const delivery = new DeliveryEntity({
    id: 'del-288',
    partnerId: 'partner-288',
    courierId: 'rider-288',
    status: EnumDeliveryStatus.DROPPED_OFF,
    createdAt: new Date(),
    dropoffName: CUSTOMER,
    dropoffPhoneNumber: '+306912345678',
  } as any)

  let logged: string[]
  let tellRider: jest.Mock
  let outbox: FakeOutbox
  let secrets: WebhookSecretService
  let secretEncrypted: string | null
  let sender: PartnerWebhookSenderService
  let steps: DeliveryEventService

  beforeAll(async () => {
    server = createServer((req, res) => {
      let body = ''
      req.on('data', (chunk) => (body += chunk))
      req.on('end', () => {
        received.push({ url: req.url ?? '', headers: req.headers, body })
        answer(req, res, body)
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    address = `http://127.0.0.1:${(server.address() as AddressInfo).port}/secret-hook-path`
  })

  afterAll(async () => {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  })

  beforeEach(() => {
    received.length = 0
    logged = []
    tellRider = jest.fn().mockResolvedValue(undefined)
    for (const level of ['log', 'warn', 'error'] as const) {
      jest.spyOn(Logger.prototype, level).mockImplementation(((...args: unknown[]) => void logged.push(args.join(' '))) as never)
    }
    jest.spyOn(console, 'log').mockImplementation((...args) => void logged.push(args.join(' ')))
    outbox = new FakeOutbox()
    secrets = secretService(undefined)
    secretEncrypted = null

    const partners = {
      findWebhookTarget: async () => ({
        webhookUrl: address,
        webhookSecretEncrypted: secretEncrypted,
        webhookSecretCreatedAt: secretEncrypted ? new Date() : null,
        webhookPreviousSecretEncrypted: null,
        webhookPreviousSecretUntil: null,
      }),
    } as unknown as PartnerRepository
    sender = new PartnerWebhookSenderService(
      outbox.repository(),
      partners,
      { findByIdOrThrow: async () => delivery } as unknown as DeliveryRepository,
      {
        buildPayload: async (event: { eventType: string }) => ({
          event: event.eventType,
          delivery: { dropoff: { dropoffName: CUSTOMER } },
        }),
      } as unknown as PartnerWebhookPayloadService,
      // Read through a getter, so a test can give the server a key after the sender is built.
      new Proxy({} as WebhookSecretService, {
        get: (_t, name: keyof WebhookSecretService) => (secrets[name] as (...a: unknown[]) => unknown).bind(secrets),
      }),
      new HttpService()
    )
    const webhooks = new PartnerWebhookService(partners, outbox.repository(), sender)
    // Only what a saved status change uses; the service itself takes far more.
    steps = Object.assign(Object.create(DeliveryEventService.prototype), {
      logger: new Logger('DeliveryEventService'),
      deliveryRepository: { updateIfMatches: async () => true, findByIdOrThrow: async () => delivery },
      saveDeliveryEvent: async () => undefined,
      partnerWebhookService: webhooks,
      courierRepository: { findByIdOrThrow: async () => ({ id: 'rider-288', userId: 'user-288' }) },
      websocketDispatcher: { dispatchDeliveryStatusUpdated: tellRider },
    })
  })

  afterEach(async () => {
    // End any post still hanging, and let the sender's run finish, so nothing leaks into the next test.
    server.closeAllConnections()
    for (let i = 0; i < 200 && (sender as unknown as { running: boolean }).running; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    jest.restoreAllMocks()
  })

  const receiverNeverAnswers = () => (answer = () => undefined)

  // The rider's Accept and Delivered: the whole step that saves the status, tells the restaurant, tells the rider.
  const riderStep = (type: EnumDeliveryEventType, newStatus: EnumDeliveryStatus, oldStatus: EnumDeliveryStatus) =>
    (steps as any).updateDeliveryAndSendNotifications({ deliveryId: 'del-288', type }, newStatus, oldStatus)
  // A decline, an admin's hand offer and a cancel each end their own path with this same call (`await
  // this.notifyPartner(...)`), with these events.
  const tellRestaurant = (type: EnumDeliveryEventType, newStatus: EnumDeliveryStatus, oldStatus: EnumDeliveryStatus) =>
    (steps as any).notifyPartner('partner-288', newStatus, oldStatus, { deliveryId: 'del-288', type })

  async function until(check: () => boolean, ms = 2000): Promise<void> {
    for (let waited = 0; !check() && waited < ms; waited += 10) await new Promise((resolve) => setTimeout(resolve, 10))
  }

  test.each([
    ['a rider\'s Accept', () => riderStep(EnumDeliveryEventType.ACCEPTED, EnumDeliveryStatus.ACCEPTED, EnumDeliveryStatus.ASSIGNING_COURIER)],
    ['a rider\'s Delivered', () => riderStep(EnumDeliveryEventType.DROPPED_OFF, EnumDeliveryStatus.DROPPED_OFF, EnumDeliveryStatus.ON_THE_WAY)],
  ])(
    '%s finishes in well under a second and the rider is told, while the post to the restaurant still hangs',
    async (_act, act) => {
      receiverNeverAnswers()
      const started = Date.now()

      const saved = await act()

      expect(Date.now() - started).toBeLessThan(1000)
      expect(saved).toBe(delivery)
      expect(tellRider).toHaveBeenCalledTimes(1)
      expect(tellRider.mock.calls[0][0]).toBe('user-288')
      // The message was written, and the sender (woken, not awaited) posts it on its own.
      expect(outbox.rows).toHaveLength(1)
      await until(() => received.length === 1)
      expect(received[0]!.url).toBe('/secret-hook-path')
      expect(outbox.rows[0]!.status).toBe('WAITING')
    },
    8000
  )

  test.each([
    ["a rider's Decline", EnumDeliveryEventType.REJECTED, EnumDeliveryStatus.ASSIGNING_COURIER, EnumDeliveryStatus.ASSIGNING_COURIER],
    ["an admin's hand offer", EnumDeliveryEventType.CONFIRMED, EnumDeliveryStatus.ASSIGNING_COURIER, EnumDeliveryStatus.ASSIGNING_COURIER],
    ['a cancel', EnumDeliveryEventType.CANCELED, EnumDeliveryStatus.CANCELED, EnumDeliveryStatus.ACCEPTED],
  ])('%s: telling the restaurant finishes in well under a second', async (_act, type, newStatus, oldStatus) => {
    receiverNeverAnswers()
    const started = Date.now()

    await tellRestaurant(type, newStatus, oldStatus)

    expect(Date.now() - started).toBeLessThan(1000)
    expect(outbox.rows.map((row) => [row.eventType, row.oldStatus, row.newStatus])).toEqual([[type, oldStatus, newStatus]])
    // The sender, woken and not awaited, is the one that posts.
    await until(() => received.length === 1)
    expect(received).toHaveLength(1)
  }, 8000)

  test('the step itself makes no HTTP call: with the sender asleep, nothing reaches the restaurant', async () => {
    receiverNeverAnswers()
    const wake = jest.spyOn(sender, 'wake').mockImplementation(() => undefined)
    const post = jest.spyOn((sender as unknown as { httpService: HttpService }).httpService.axiosRef, 'post')

    await riderStep(EnumDeliveryEventType.PICKED_UP, EnumDeliveryStatus.PICKED_UP, EnumDeliveryStatus.DISPATCHED)
    await new Promise((resolve) => setTimeout(resolve, 100))

    expect(wake).toHaveBeenCalledTimes(1)
    expect(post).not.toHaveBeenCalled()
    expect(received).toEqual([])
    expect(outbox.rows).toHaveLength(1)
  })

  test('a failure to write the message is logged by ids and never fails the step', async () => {
    jest.spyOn(outbox, 'add').mockImplementation(() => {
      throw new Error('database away')
    })

    const saved = await riderStep(EnumDeliveryEventType.DROPPED_OFF, EnumDeliveryStatus.DROPPED_OFF, EnumDeliveryStatus.ON_THE_WAY)

    expect(saved).toBe(delivery)
    expect(tellRider).toHaveBeenCalledTimes(1)
    expect(logged.join('\n')).toContain('Error recording the webhook message for delivery del-288 to partner partner-288')
  })

  // AC-2: the same filter as before decides which events reach restaurants at all.
  test.each([
    EnumDeliveryEventType.OFFERED,
    EnumDeliveryEventType.OFFER_EXPIRED,
    EnumDeliveryEventType.OFFER_WITHDRAWN,
    EnumDeliveryEventType.NO_COURIER_AVAILABLE,
  ])('%s never makes a message', async (type) => {
    await tellRestaurant(type, EnumDeliveryStatus.ASSIGNING_COURIER, EnumDeliveryStatus.ASSIGNING_COURIER)
    expect(outbox.rows).toEqual([])
  })

  test('a rider\'s late tap keeps its own time on the message', async () => {
    const tappedAt = new Date(Date.now() - 90_000)
    await (steps as any).notifyPartner('partner-288', EnumDeliveryStatus.DROPPED_OFF, EnumDeliveryStatus.ON_THE_WAY, {
      deliveryId: 'del-288',
      type: EnumDeliveryEventType.DROPPED_OFF,
      occurredAt: tappedAt,
    })
    expect(outbox.rows[0]!.occurredAt).toEqual(tappedAt)
    await until(() => received.length === 1)
  })

  test('AC-2: the nine paths that tell a restaurant all go through notifyPartner, which only writes the message', () => {
    const source = readFileSync(join(__dirname, '../delivery-event/delivery-event.service.ts'), 'utf8')
    expect(source.match(/this\.notifyPartner\(/g)).toHaveLength(9)
    expect(source.match(/this\.partnerWebhookService\.\w+/g)).toEqual(['this.partnerWebhookService.recordStatusChange'])
  })

  describe('the sender, posting for real', () => {
    const tryNow = async () => {
      await (steps as any).notifyPartner('partner-288', EnumDeliveryStatus.DROPPED_OFF, EnumDeliveryStatus.ON_THE_WAY, {
        deliveryId: 'del-288',
        type: EnumDeliveryEventType.DROPPED_OFF,
      })
      // The wake's own run.
      await until(() => !(sender as unknown as { running: boolean }).running && outbox.rows[0]!.tries > 0, 3000)
    }

    // The clock of AbortSignal.timeout can't be faked, so the wait asked for is written down and a short one is used.
    function shortenTheWait(): number[] {
      const asked: number[] = []
      const real = AbortSignal.timeout.bind(AbortSignal)
      jest.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
        asked.push(ms)
        return real(100)
      })
      return asked
    }

    test('the limit of one try is 5 seconds', () => {
      expect(WEBHOOK_TIMEOUT_MS).toBe(5000)
    })

    // A server that sends nothing at all, not even its status line, within 5 s.
    test('one that takes the call and never answers: the try ends with "no answer in 5 s", logged by ids only', async () => {
      receiverNeverAnswers()
      const asked = shortenTheWait()

      await tryNow()

      expect(received).toHaveLength(1)
      expect(asked).toEqual([5000])
      expect(outbox.rows[0]).toMatchObject({ status: 'WAITING', tries: 1, lastAnswer: 'no answer in 5 s' })
      expect(logged.join('\n')).toContain('(delivery del-288, partner partner-288, #1) failed (no answer in 5 s), try 1')
      expect(logged.join('\n')).not.toMatch(/Eleni|6912345678|secret-hook-path/)
    }, 5000)

    // Row 291 review: the answer's body is never read, only its status. So a server that sends its status line in time
    // is judged by it even if its body never ends, and the backend closes the answer at once instead of waiting 5 s.
    // The real 5 s stop is kept here (not shortened), so "at once" is measured against it.
    describe('one that sends its status in time and a body that never ends: judged by the status, closed at once', () => {
      const bodies: [string, (res: ServerResponse) => void][] = [
        ['starts its body and never ends it', (res) => res.write('{"ok":')],
        [
          'keeps sending a little and never ends',
          (res) => {
            const drip = setInterval(() => res.write('.'), 20)
            res.on('close', () => clearInterval(drip))
          },
        ],
      ]
      const statuses: [number, Record<string, unknown>, string][] = [
        [200, { status: 'DELIVERED', tries: 1, lastAnswer: null }, '(delivery del-288, partner partner-288, #1) delivered'],
        [500, { status: 'WAITING', tries: 1, lastAnswer: 'HTTP 500' }, '(delivery del-288, partner partner-288, #1) failed (HTTP 500), try 1'],
      ]
      const cases = bodies.flatMap(([how, body]) => statuses.map(([status, row, line]) => [status, how, body, row, line] as const))

      test.each(cases)(
        'an answer %s that %s',
        async (status, _how, body, row, line) => {
          let headSentAt = 0
          let closedAt = 0
          answer = (_req, res) => {
            res.on('close', () => (closedAt = Date.now()))
            res.writeHead(status, { 'Content-Type': 'application/json' })
            headSentAt = Date.now()
            body(res)
          }
          const started = Date.now()

          await tryNow()

          expect(received).toHaveLength(1)
          expect(outbox.rows[0]).toMatchObject(row)
          expect(Date.now() - started).toBeLessThan(1500)
          // The backend closed the connection itself, right after the status, while the body was still coming.
          await until(() => closedAt > 0, 1500)
          expect(closedAt).toBeGreaterThan(0)
          expect(closedAt - headSentAt).toBeLessThan(1000)
          expect(logged.join('\n')).toContain(line)
          expect(logged.join('\n')).not.toMatch(/Eleni|6912345678|secret-hook-path|no answer/)
        },
        10_000
      )
    })

    // Row 291 review: a large answer costs the backend nothing, because its body is never read. The server writes up
    // to 32 MB as fast as the connection takes it; the backend closes the answer long before the end.
    test('one that answers 200 with a 32 MB body: DELIVERED at once, and the body is never read to its end', async () => {
      const TOTAL = 32 * 1024 * 1024
      const chunk = Buffer.alloc(64 * 1024, 'x')
      let written = 0
      let finished = false
      let closedAt = 0
      answer = (_req, res) => {
        res.on('finish', () => (finished = true))
        res.on('close', () => (closedAt = Date.now()))
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(TOTAL) })
        const pump = () => {
          while (written < TOTAL && !res.destroyed) {
            written += chunk.length
            if (!res.write(chunk)) return void res.once('drain', pump)
          }
          if (written >= TOTAL) res.end()
        }
        pump()
      }
      const started = Date.now()

      await tryNow()

      expect(outbox.rows[0]).toMatchObject({ status: 'DELIVERED', tries: 1 })
      expect(Date.now() - started).toBeLessThan(1500)
      await until(() => closedAt > 0, 1500)
      expect(closedAt).toBeGreaterThan(0)
      expect(finished).toBe(false)
      expect(written).toBeLessThan(TOTAL)
    }, 10_000)

    test('one that answers 200 in time: DELIVERED, the exact body and the message id received', async () => {
      answer = (_req, res) => res.writeHead(200).end('ok')

      await tryNow()

      expect(outbox.rows[0]).toMatchObject({ status: 'DELIVERED', tries: 1 })
      expect(received[0]!.headers['x-opencourier-message-id']).toBe(outbox.rows[0]!.id)
      expect(received[0]!.headers['content-type']).toBe('application/json')
      expect(received[0]!.headers['user-agent']).toBe('OpenCourier-Webhooks/1')
      expect(JSON.parse(received[0]!.body)).toMatchObject({ messageId: outbox.rows[0]!.id, sequence: 1 })
      expect(logged.filter((line) => /error/i.test(line))).toEqual([])
    })

    test('a redirect is not followed: one request only, a failed try "redirect 302"', async () => {
      answer = (_req, res) => res.writeHead(302, { Location: `${address}-elsewhere` }).end()

      await tryNow()

      expect(received.map((r) => r.url)).toEqual(['/secret-hook-path'])
      expect(outbox.rows[0]).toMatchObject({ status: 'WAITING', tries: 1, lastAnswer: 'redirect 302' })
    })

    test('nobody listening: a failed try "connection refused"', async () => {
      const closed = createServer()
      await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve))
      const port = (closed.address() as AddressInfo).port
      await new Promise((resolve) => closed.close(resolve))
      address = `http://127.0.0.1:${port}/hook`
      try {
        await tryNow()
        expect(outbox.rows[0]).toMatchObject({ status: 'WAITING', tries: 1, lastAnswer: 'connection refused' })
      } finally {
        address = `http://127.0.0.1:${(server.address() as AddressInfo).port}/secret-hook-path`
      }
    })

    test('AC-7: the restaurant checks the signature over the very bytes it received', async () => {
      const key = makeKey()
      secrets = secretService(key)
      secretEncrypted = secrets.encrypt('whsec_restaurant_copy')
      answer = (_req, res) => res.writeHead(204).end()

      await tryNow()

      const { headers, body } = received[0]!
      const [t, v1] = String(headers['x-opencourier-signature']).split(',')
      const expected = createHmac('sha256', 'whsec_restaurant_copy').update(`${t!.slice(2)}.${body}`).digest('hex')
      expect(v1).toBe(`v1=${expected}`)
      expect(outbox.rows[0]!.status).toBe('DELIVERED')
    })
  })
})

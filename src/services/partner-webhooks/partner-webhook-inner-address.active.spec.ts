import { HttpService } from '@nestjs/axios'
import { Logger } from '@nestjs/common'
import * as http from 'http'
import * as net from 'net'
import { AddressInfo } from 'net'
import * as publicIp from 'src/domains/partner/public-ip'
import { DeliveryRepository } from 'src/persistence/repositories/delivery.repository'
import { PartnerRepository } from 'src/persistence/repositories/partner.repository'
import { FakeOutbox, secretService } from './partner-webhook-fixtures.spec'
import { PartnerWebhookPayloadService } from './partner-webhook-payload.service'
import { PartnerWebhookSenderService, WEBHOOK_RETRY_GAPS_MS } from './partner-webhook-sender.service'

// Row 412: in production nothing is posted into the server's own network. The real sender and the real axios post to
// real local servers, so "refused" means no connection arrived. DNS is stubbed for made up names; "localhost" is
// answered by the machine itself. NODE_ENV is switched inside each test and put back after it.

// The real `dns` module object, whose lookups can be replaced for one test.
const dns = require('dns') as typeof import('dns')

const PATH = '/hooks/SECRET-PATH'
const NAME = 'hooks.example.test'

describe('a production webhook cannot reach inside the server (row 412)', () => {
  let receiver: http.Server
  let port: number
  // TCP connections and whole requests that reached the receiver.
  let connections: number
  let requests: string[]
  let outbox: FakeOutbox
  let url: string
  let logged: string[]
  let sender: PartnerWebhookSenderService
  const envBefore = { ...process.env }
  const PROXY_NAMES = ['http_proxy', 'HTTP_PROXY', 'https_proxy', 'HTTPS_PROXY', 'no_proxy', 'NO_PROXY']

  beforeAll(async () => {
    receiver = http.createServer((req, res) => {
      requests.push(req.url ?? '')
      req.resume()
      req.on('end', () => res.writeHead(200).end('ok'))
    })
    receiver.on('connection', () => connections++)
    // No host given: both 127.0.0.1 and ::1 reach it.
    await new Promise<void>((resolve) => receiver.listen(0, resolve))
    port = (receiver.address() as AddressInfo).port
  })

  afterAll(async () => {
    receiver.closeAllConnections()
    await new Promise((resolve) => receiver.close(resolve))
  })

  beforeEach(() => {
    connections = 0
    requests = []
    logged = []
    for (const name of PROXY_NAMES) delete process.env[name]
    for (const level of ['log', 'warn', 'error', 'debug'] as const) {
      jest.spyOn(Logger.prototype, level).mockImplementation((...args: unknown[]) => void logged.push(args.join(' ')))
    }
    outbox = new FakeOutbox()
    sender = new PartnerWebhookSenderService(
      outbox.repository(),
      {
        findWebhookTarget: async () => ({
          webhookUrl: url,
          webhookSecretEncrypted: null,
          webhookSecretCreatedAt: null,
          webhookPreviousSecretEncrypted: null,
          webhookPreviousSecretUntil: null,
        }),
      } as unknown as PartnerRepository,
      { findByIdOrThrow: async () => ({ id: 'del-1' }) } as unknown as DeliveryRepository,
      { buildPayload: async () => ({ event: 'ACCEPTED' }) } as unknown as PartnerWebhookPayloadService,
      secretService(undefined),
      new HttpService()
    )
    logged.length = 0
  })

  afterEach(() => {
    jest.restoreAllMocks()
    for (const name of ['NODE_ENV', ...PROXY_NAMES]) {
      if (envBefore[name] === undefined) delete process.env[name]
      else process.env[name] = envBefore[name]
    }
    receiver.closeAllConnections()
  })

  const production = () => (process.env.NODE_ENV = 'production')

  // What Node is told when it connects to `name`, in whichever of the two forms it asks. Other names go to real DNS.
  function connectAnswers(name: string, address: string) {
    const real = dns.lookup
    return jest.spyOn(dns, 'lookup').mockImplementation(((
      host: string,
      options: any,
      done: (...a: unknown[]) => void
    ) => {
      if (host !== name) return (real as any)(host, options, done)
      const family = net.isIP(address)
      if (options?.all) done(null, [{ address, family }])
      else done(null, address, family)
    }) as never)
  }

  // One run of the sender on one new message.
  async function send(to: string) {
    url = to
    const row = outbox.add({ deliveryId: `del-${outbox.rows.length + 1}` })
    await sender.run()
    return outbox.get(row.id)
  }

  const refused = { status: 'WAITING', tries: 1, lastAnswer: 'address not public' }

  test.each([
    'http://127.0.0.1:PORT',
    'http://[::1]:PORT',
    'http://2130706433:PORT',
    'http://0x7f.1:PORT',
    'http://[::ffff:127.0.0.1]:PORT',
    'http://0.0.0.0:PORT',
    'http://localhost:PORT',
    'https://127.0.0.1:PORT',
    'https://[::1]:PORT',
    'https://localhost:PORT',
  ])('%s: no connection is made, and the reason is "address not public"', async (address) => {
    production()

    const row = await send(address.replace('PORT', String(port)) + PATH)

    expect(row).toMatchObject(refused)
    expect(connections).toBe(0)
    expect(requests).toEqual([])
  })

  // Rebinding: the name may have been public when it was saved; what counts is what it answers when connecting.
  test.each(['http', 'https'])(
    '%s: a name that answers an inner address at connect time is refused',
    async (scheme) => {
      production()
      const lookup = connectAnswers(NAME, '127.0.0.1')

      const row = await send(`${scheme}://${NAME}:${port}${PATH}`)

      expect(lookup).toHaveBeenCalled()
      expect(row).toMatchObject(refused)
      expect(connections).toBe(0)
    }
  )

  describe('with Node asking for one address instead of all of them', () => {
    const before = net.getDefaultAutoSelectFamily()
    beforeEach(() => net.setDefaultAutoSelectFamily(false))
    afterEach(() => net.setDefaultAutoSelectFamily(before))

    test('an inner name is still refused', async () => {
      production()
      const lookup = connectAnswers(NAME, '127.0.0.1')

      const row = await send(`http://${NAME}:${port}${PATH}`)

      expect(lookup).toHaveBeenCalled()
      expect(row).toMatchObject(refused)
      expect(connections).toBe(0)
    })

    // The loopback address is called public here only, so that the checked agents have somewhere local to deliver to.
    test('a name that passes the check is delivered', async () => {
      production()
      jest.spyOn(publicIp, 'isPublicIp').mockReturnValue(true)
      connectAnswers(NAME, '127.0.0.1')

      const row = await send(`http://${NAME}:${port}${PATH}`)

      expect(row).toMatchObject({ status: 'DELIVERED', tries: 1 })
      expect(requests).toEqual([PATH])
    })
  })

  test('an address that passes the check is delivered in production, through the check', async () => {
    production()
    const check = jest.spyOn(publicIp, 'isPublicIp').mockReturnValue(true)
    connectAnswers(NAME, '127.0.0.1')

    const row = await send(`http://${NAME}:${port}${PATH}`)

    expect(row).toMatchObject({ status: 'DELIVERED', tries: 1 })
    expect(requests).toEqual([PATH])
    expect(check).toHaveBeenCalledWith('127.0.0.1')
  })

  test('a connection that other code left open to the same server is not used', async () => {
    // Other code, through Node's shared agent, which keeps the connection (Node 19 and later).
    try {
      await new Promise<void>((resolve, reject) => {
        http
          .get(`http://localhost:${port}/other`, (res) => {
            res.resume()
            res.on('end', () => setImmediate(resolve))
          })
          .on('error', reject)
      })
      // The control: one open connection to that server waits in the shared pool.
      expect(Object.values(http.globalAgent.freeSockets).flat().length).toBeGreaterThan(0)
      production()

      const row = await send(`http://localhost:${port}${PATH}`)

      expect(row).toMatchObject(refused)
      expect(requests).toEqual(['/other'])
    } finally {
      http.globalAgent.destroy()
    }
  })

  test('an http_proxy setting does not take the message around the check', async () => {
    const proxied: string[] = []
    const proxy = http.createServer((req, res) => {
      proxied.push(req.url ?? '')
      req.resume()
      req.on('end', () => res.writeHead(200).end('ok'))
    })
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve))
    process.env.http_proxy = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`
    connectAnswers(NAME, '127.0.0.1')
    try {
      // The control: outside production the post does go to the proxy, so the setting is in force.
      expect(await send(`http://${NAME}:${port}${PATH}`)).toMatchObject({ status: 'DELIVERED' })
      expect(proxied).toHaveLength(1)
      production()

      const row = await send(`http://${NAME}:${port}${PATH}`)

      expect(row).toMatchObject(refused)
      expect(proxied).toHaveLength(1)
      expect(connections).toBe(0)
    } finally {
      proxy.closeAllConnections()
      await new Promise((resolve) => proxy.close(resolve))
    }
  })

  test.each(['development', 'test'])('NODE_ENV %s: a receiver on localhost still gets the message', async (env) => {
    process.env.NODE_ENV = env

    const byName = await send(`http://localhost:${port}${PATH}`)
    const byIp = await send(`http://127.0.0.1:${port}${PATH}`)

    expect([byName.status, byIp.status]).toEqual(['DELIVERED', 'DELIVERED'])
    expect(requests).toEqual([PATH, PATH])
  })

  test('a blocked message is retried with the normal gaps, given up at the 5th try, and the next one then goes', async () => {
    production()
    url = `http://${NAME}:${port}${PATH}`
    connectAnswers(NAME, '127.0.0.1')
    const first = outbox.add({ sequence: 1 })
    const second = outbox.add({ sequence: 2 })
    // The order rule of the real query: only an order's oldest waiting message is due.
    outbox.due = (now) => {
      const head = outbox.rows.find((row) => row.status === 'WAITING')
      return head && head.nextTryAt <= now
        ? [{ id: head.id, partnerId: head.partnerId, nextTryAt: head.nextTryAt }]
        : []
    }

    for (let attempt = 1; attempt <= 4; attempt++) {
      await sender.run()
      const row = outbox.get(first.id)
      expect(row).toMatchObject({ status: 'WAITING', tries: attempt, lastAnswer: 'address not public' })
      expect(row.nextTryAt.getTime() - row.lastTryAt!.getTime()).toBe(WEBHOOK_RETRY_GAPS_MS[attempt - 1])
      expect(outbox.get(second.id).tries).toBe(0)
      // The wait is over.
      outbox.rows[0]!.nextTryAt = new Date()
    }
    await sender.run()
    expect(outbox.get(first.id)).toMatchObject({ status: 'GIVEN_UP', tries: 5, lastAnswer: 'address not public' })
    expect(connections).toBe(0)

    // The restaurant's address now passes the check.
    jest.spyOn(publicIp, 'isPublicIp').mockReturnValue(true)
    await sender.run()
    expect(outbox.get(second.id)).toMatchObject({ status: 'DELIVERED', tries: 1 })
    expect(requests).toEqual([PATH])

    // The logs name the message by ids and the reason, never where it was going.
    const text = logged.join('\n')
    expect(text).toContain('(delivery del-1, partner partner-1, #1) failed (address not public), try 1')
    expect(text).toContain('given up after 5 tries: address not public')
    expect(text).not.toMatch(new RegExp(`example\\.test|127\\.0\\.0\\.1|SECRET-PATH|${port}|http:`))
  })
})

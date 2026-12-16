import { HttpService } from '@nestjs/axios'
import { EnumDeliveryEventType, EnumDeliveryStatus } from '@prisma/types'
import { createServer, Server, ServerResponse } from 'http'
import { AddressInfo } from 'net'
import { DeliveryEntity } from 'src/domains/delivery/entities/delivery.entity'
import { DeliveryEventService } from 'src/services/delivery-event/delivery-event.service'
import { PartnerWebhookService, WEBHOOK_TIMEOUT_MS } from './partner-webhooks.service'

// Row 288 review (H1): the rider's step waits for the post to the restaurant's own system, so a system that takes the
// call and never answers used to freeze it. The real axios posts here to a small listener of this test's own, through
// the real step that saves a status change, tells the restaurant and then tells the rider.
describe("a restaurant's system that never answers does not hold up the rider", () => {
  let server: Server
  let address: string
  let answer: (res: ServerResponse) => void
  const received = jest.fn()

  const delivery = new DeliveryEntity({
    id: 'del-288',
    partnerId: 'partner-288',
    courierId: 'rider-288',
    status: EnumDeliveryStatus.DROPPED_OFF,
    createdAt: new Date(),
    dropoffName: 'Eleni Papadopoulou',
    dropoffPhoneNumber: '+306912345678',
  } as any)

  const logged: string[] = []
  const tellRider = jest.fn()
  let steps: DeliveryEventService

  beforeAll(async () => {
    server = createServer((req, res) => {
      received(req.url)
      req.resume()
      answer(res)
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    address = `http://127.0.0.1:${(server.address() as AddressInfo).port}/secret-hook-path`
  })

  afterAll(async () => {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  })

  beforeEach(() => {
    received.mockClear()
    tellRider.mockReset().mockResolvedValue(undefined)
    logged.length = 0
    jest.spyOn(console, 'log').mockImplementation((...args) => void logged.push(args.join(' ')))

    const webhooks = new PartnerWebhookService(
      { findById: async () => ({ id: 'partner-288', webhookUrl: address }) } as any,
      { findByIdOrThrow: async () => delivery } as any,
      new HttpService(),
      { getByIds: async () => [] } as any,
      { getByIdWithSettings: async () => ({ courier: { id: 'rider-288' }, courierSettings: null }) } as any,
      { instanceConfig: { getRestaurantHistoryDays: async () => 30 } } as any,
      { findOutcomesForDeliveries: async () => new Map() } as any,
      { findCancellationChargesForPartner: async () => new Map() } as any
    )
    // Only what a saved status change uses; the service itself takes far more.
    steps = Object.assign(Object.create(DeliveryEventService.prototype), {
      logger: { log: (line: string) => logged.push(line), error: (line: string) => logged.push(line) },
      deliveryRepository: { updateIfMatches: async () => true, findByIdOrThrow: async () => delivery },
      saveDeliveryEvent: async () => undefined,
      partnerWebhookService: webhooks,
      courierRepository: { findByIdOrThrow: async () => ({ id: 'rider-288', userId: 'user-288' }) },
      websocketDispatcher: { dispatchDeliveryStatusUpdated: tellRider },
    })
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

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

  const dropOff = () =>
    (steps as any).updateDeliveryAndSendNotifications(
      { deliveryId: 'del-288', type: EnumDeliveryEventType.DROPPED_OFF },
      EnumDeliveryStatus.DROPPED_OFF,
      EnumDeliveryStatus.ON_THE_WAY
    )

  test('the limit is 5 seconds', () => {
    expect(WEBHOOK_TIMEOUT_MS).toBe(5000)
  })

  test.each([
    ['takes the call and never answers', () => undefined],
    [
      'starts an answer and never ends it',
      (res: ServerResponse) => {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.write('{"ok":')
      },
    ],
    [
      'keeps sending a little and never ends',
      (res: ServerResponse) => {
        res.writeHead(200, { 'Content-Type': 'text/plain' })
        const drip = setInterval(() => res.write('.'), 20)
        res.on('close', () => clearInterval(drip))
      },
    ],
  ])(
    'one that %s: the wait ends, it is logged by ids only, and the rider is told',
    async (_how, behaviour) => {
      answer = behaviour
      const asked = shortenTheWait()

      const saved = await dropOff()

      expect(received).toHaveBeenCalledWith('/secret-hook-path')
      expect(asked).toEqual([5000])
      expect(saved).toBe(delivery)
      expect(tellRider).toHaveBeenCalledTimes(1)
      expect(tellRider.mock.calls[0][0]).toBe('user-288')

      const failure = logged.filter((line) => line.startsWith('Error sending event notification'))
      expect(failure).toHaveLength(1)
      expect(failure[0]).toContain('delivery del-288 to partner partner-288')
      expect(logged.join('\n')).not.toMatch(/Eleni|6912345678|secret-hook-path/)
    },
    3000
  )

  test('one that answers in time is no failure', async () => {
    answer = (res) => res.writeHead(200).end('ok')

    await dropOff()

    expect(logged).toContain('Webhook to partner partner-288 answered 200')
    expect(logged.filter((line) => line.startsWith('Error'))).toEqual([])
    expect(tellRider).toHaveBeenCalledTimes(1)
  })
})

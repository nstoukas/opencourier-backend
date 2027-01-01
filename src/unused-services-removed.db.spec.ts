import { ConfigService } from '@nestjs/config'
import { EnumDeliveryEventType, EnumDeliveryIssueReason, EnumDeliveryStatus, EnumUserRole } from '@prisma/types'
import { freshDatabase } from 'src/persistence/test-database.spec'
import { addDelivery, addRider, addUser } from 'src/persistence/test-rows.spec'
import { wholeServer } from 'src/persistence/whole-server.spec'

// Scope row 439:
// 1. The whole server builds and serves requests with ABLY_API_KEY, STRIPE_* and GCP_* absent.
// 2. The eight deleted rider routes answer 404 to a signed-in rider, while the eight live rider
//    delivery routes still answer and move the job forward.

// Ensure any ABLY_*, STRIPE_* or GCP_* variables in the shell environment are also cleared before
// AppModule compiles. Emptying (not deleting) keeps @nestjs/config from re-reading a local .env file.
for (const key of Object.keys(process.env)) {
  if (/^(ABLY_|STRIPE_|GCP_)/.test(key)) process.env[key] = ''
}

describe('Whole server without Ably, Stripe or GCP and deleted rider routes (row 439)', () => {
  const database = freshDatabase()
  const server = wholeServer(database)

  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => {})
    jest.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  async function signedInRider() {
    const user = await addUser(database.prisma, {
      role: [EnumUserRole.COURIER],
      email: 'rider-439@coop.test',
    })
    const rider = await addRider(database.prisma, { userId: user.id })
    const client = await server.as(user)
    return { user, rider, client }
  }

  test('whole server starts with ABLY_API_KEY, STRIPE_* and GCP_* absent and answers HTTP', async () => {
    const config = server.app.get(ConfigService, { strict: false })

    // None of the removed third-party settings are present in ConfigService.
    const removedKeys = new Set([
      'ABLY_API_KEY',
      'STRIPE_PUBLISHABLE_KEY',
      'STRIPE_SECRET_KEY',
      'STRIPE_WEBHOOK_SECRET',
      'STRIPE_TEST_MERCHANT_CONNECT_ID',
      'GCP_PROJECT_NAME',
      'GCP_BUCKET_NAME',
      'GCP_LOCATION',
      ...Object.keys(process.env).filter((key) => /^(ABLY_|STRIPE_|GCP_)/.test(key)),
    ])
    for (const key of removedKeys) {
      expect(config.get<string>(key) || '').toBe('')
    }

    const { user, client } = await signedInRider()
    const me = await client.get('/api/courier/v1/auth/me')
    expect(me.status).toBe(200)
    expect(me.body.result.id).toBe(user.id)
  })

  test('the eight deleted rider routes answer 404 to a signed-in rider', async () => {
    const { rider, client } = await signedInRider()
    // Use a real delivery assigned to this rider so putting back a deleted handler (e.g. report-issue)
    // would handle the request instead of returning 404 for a missing delivery.
    const delivery = await addDelivery(database.prisma, {
      courierId: rider.id,
      status: EnumDeliveryStatus.ACCEPTED,
    })

    const deletedRequests = [
      ['PATCH report-issue', () => client.patch(`/api/courier/v1/deliveries/${delivery.id}/report-issue`, { undeliverableAction: 'RETURN', undeliverableReason: 'test' })],
      ['PATCH cancel', () => client.patch(`/api/courier/v1/deliveries/${delivery.id}/cancel`)],
      ['POST mark-as-on-the-way', () => client.post(`/api/courier/v1/deliveries/${delivery.id}/mark-as-on-the-way`)],
      ['POST config/app-version', () => client.post('/api/courier/v1/config/app-version', { version: '1.0.0' })],
      ['GET auth/ably-token', () => client.get('/api/courier/v1/auth/ably-token')],
      ['POST payouts', () => client.post('/api/courier/v1/payouts', { amount: 100 })],
      ['GET payouts/connect/initiate', () => client.get('/api/courier/v1/payouts/connect/initiate')],
      ['GET payouts/connect/callback', () => client.get('/api/courier/v1/payouts/connect/callback')],
    ] as const

    for (const [label, send] of deletedRequests) {
      const response = await send()
      expect({ label, status: response.status }).toEqual({ label, status: 404 })
    }
  })

  test('the eight live rider delivery routes still answer (not 404) and record events', async () => {
    const { rider, client } = await signedInRider()
    const offeredAt = new Date()
    const offerExpiresAt = new Date(offeredAt.getTime() + 60_000)

    const job = await addDelivery(database.prisma, {
      matchedCourierId: rider.id,
      status: EnumDeliveryStatus.ASSIGNING_COURIER,
      offeredAt,
      offerExpiresAt,
    })
    const declinedOffer = await addDelivery(database.prisma, {
      matchedCourierId: rider.id,
      status: EnumDeliveryStatus.ASSIGNING_COURIER,
      offeredAt,
      offerExpiresAt,
    })

    // Decline the second offer first, then accept the first and walk it through every live rider step.
    const liveRequests = [
      ['POST reject', () => client.post(`/api/courier/v1/deliveries/${declinedOffer.id}/reject`)],
      ['POST accept', () => client.post(`/api/courier/v1/deliveries/${job.id}/accept`)],
      [
        'POST issues',
        () =>
          client.post(`/api/courier/v1/deliveries/${job.id}/issues`, {
            reason: EnumDeliveryIssueReason.WRONG_ADDRESS,
            note: 'Wrong street number',
          }),
      ],
      ['POST mark-as-dispatched', () => client.post(`/api/courier/v1/deliveries/${job.id}/mark-as-dispatched`, {})],
      ['POST arrived-at-pickup', () => client.post(`/api/courier/v1/deliveries/${job.id}/arrived-at-pickup`, {})],
      ['POST mark-as-picked-up', () => client.post(`/api/courier/v1/deliveries/${job.id}/mark-as-picked-up`, {})],
      ['POST arrived-at-dropoff', () => client.post(`/api/courier/v1/deliveries/${job.id}/arrived-at-dropoff`, {})],
      ['POST mark-as-delivered', () => client.post(`/api/courier/v1/deliveries/${job.id}/mark-as-delivered`, {})],
    ] as const

    for (const [label, send] of liveRequests) {
      const response = await send()
      expect({ label, is404: response.status === 404 }).toEqual({ label, is404: false })
      expect({ label, status: response.status }).toEqual({ label, status: 201 })
    }

    // Confirm the job reached DROPPED_OFF and emitted its DeliveryEvents.
    const finalDelivery = await database.prisma.delivery.findUniqueOrThrow({ where: { id: job.id } })
    expect(finalDelivery.status).toBe(EnumDeliveryStatus.DROPPED_OFF)

    const events = await database.prisma.deliveryEvent.findMany({
      where: { deliveryId: job.id },
      orderBy: { createdAt: 'asc' },
    })
    expect(events.map((e) => e.type)).toEqual(
      expect.arrayContaining([
        EnumDeliveryEventType.ACCEPTED,
        EnumDeliveryEventType.DISPATCHED,
        EnumDeliveryEventType.ARRIVED_AT_PICKUP_LOCATION,
        EnumDeliveryEventType.PICKED_UP,
        EnumDeliveryEventType.ARRIVED_AT_DROPOFF_LOCATION,
        EnumDeliveryEventType.DROPPED_OFF,
      ])
    )
  })
})

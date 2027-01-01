import {
  EnumCourierStatus,
  EnumDeliveryEventType,
  EnumDeliveryStatus,
  EnumUserRole,
} from '@prisma/types'
import { freshDatabase } from 'src/persistence/test-database.spec'
import { addDelivery, addRestaurant, addRider, addUser } from 'src/persistence/test-rows.spec'
import { wholeServer } from 'src/persistence/whole-server.spec'

// Scope row 441: outside production (here NODE_ENV='test', set by whole-server-env.spec.ts), both admin testing
// routes stay mounted and work as before.
describe('Testing routes stay on when NODE_ENV is test over real HTTP (row 441)', () => {
  const database = freshDatabase()
  const server = wholeServer(database)

  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => {})
    jest.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  async function signedInAdmin() {
    const admin = await addUser(database.prisma, {
      role: [EnumUserRole.ADMIN],
      email: 'admin-test-441@coop.test',
    })
    return server.as(admin)
  }

  test('create-test-delivery is mounted and answers 400 to an empty body from an admin', async () => {
    const client = await signedInAdmin()

    const response = await client.post('/api/admin/v1/testing/create-test-delivery', {})

    expect(response.status).toBe(400)
  })

  test('match-delivery-to-courier makes a real offer on a waiting delivery with a free rider and emits OFFERED', async () => {
    const { prisma } = database
    const client = await signedInAdmin()
    const partner = await addRestaurant(prisma)
    const rider = await addRider(prisma, {
      status: EnumCourierStatus.ONLINE,
      position: { latitude: 39.36, longitude: 22.94 },
      currentLocationAt: new Date(),
    })
    const waitingDelivery = await addDelivery(prisma, {
      partnerId: partner.id,
      status: EnumDeliveryStatus.ASSIGNING_COURIER,
      matchedCourierId: null,
      courierId: null,
    })

    const response = await client.post(`/api/admin/v1/testing/match-delivery-to-courier/${waitingDelivery.id}`)

    expect(response.status).toBe(201)

    const updated = await prisma.delivery.findUniqueOrThrow({ where: { id: waitingDelivery.id } })
    expect(updated.matchedCourierId).toBe(rider.id)
    expect(updated.offeredAt).not.toBeNull()

    const events = await prisma.deliveryEvent.findMany({ where: { deliveryId: waitingDelivery.id } })
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          deliveryId: waitingDelivery.id,
          type: EnumDeliveryEventType.OFFERED,
          courierId: rider.id,
        }),
      ])
    )
  })

  test('match-delivery-to-courier answers its own 404 "No couriers are available." (not Nest Cannot POST) when no rider is free', async () => {
    const { prisma } = database
    const client = await signedInAdmin()
    const waitingDelivery = await addDelivery(prisma, {
      status: EnumDeliveryStatus.ASSIGNING_COURIER,
      matchedCourierId: null,
      courierId: null,
    })

    const response = await client.post(`/api/admin/v1/testing/match-delivery-to-courier/${waitingDelivery.id}`)

    expect(response.status).toBe(404)
    expect(response.body.result[0].message).toBe('No couriers are available.')

    const events = await prisma.deliveryEvent.findMany({ where: { deliveryId: waitingDelivery.id } })
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          deliveryId: waitingDelivery.id,
          type: EnumDeliveryEventType.NO_COURIER_AVAILABLE,
        }),
      ])
    )
  })
})

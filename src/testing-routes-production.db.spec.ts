// Load AppModule once as production without editing whole-server.spec.ts: set NODE_ENV to 'production'
// only while AppModule's module list is evaluated, then set it back to 'test' for the rest of the run.
jest.mock('src/app.module', () => {
  process.env.NODE_ENV = 'production'
  try {
    return jest.requireActual('src/app.module')
  } finally {
    process.env.NODE_ENV = 'test'
  }
})

import {
  EnumCountryCode,
  EnumCourierStatus,
  EnumDeliverableAction,
  EnumDeliveryStatus,
  EnumUndeliverableAction,
  EnumUserRole,
} from '@prisma/types'
import { freshDatabase } from 'src/persistence/test-database.spec'
import { addDelivery, addRestaurant, addRider, addUser } from 'src/persistence/test-rows.spec'
import { wholeServer } from 'src/persistence/whole-server.spec'

// Scope row 441: with NODE_ENV=production, both admin testing routes do not exist (Nest 404 "Cannot POST ...")
// and never create a delivery or send an offer, while real admin routes keep working.
describe('Testing routes are off in production over real HTTP (row 441)', () => {
  const database = freshDatabase()
  const server = wholeServer(database)

  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => {})
    jest.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  function validCreateTestDeliveryBody(partnerId: string) {
    const address = {
      streetAddress: 'Iasonos 10',
      city: 'Volos',
      state: 'Thessaly',
      zipCode: '38221',
      countryCode: EnumCountryCode.GR,
    }
    return {
      partnerId,
      pickupName: 'Taverna Nosh',
      pickupAddress: address,
      pickupPhoneNumber: '+302421012345',
      dropoffName: 'Nikos Dimas',
      dropoffAddress: address,
      dropoffPhoneNumber: '+306912345678',
      pickupBusinessName: 'Taverna Nosh OE',
      pickupLatitude: 39.362,
      pickupLongitude: 22.945,
      pickupNotes: 'Kitchen entrance',
      pickupVerification: {
        signature: false,
        signatureRequirement: {
          enabled: false,
          collectSignerName: false,
          collectSignerRelationship: false,
        },
        barcodes: [],
        identification: {
          minAge: 18,
          noSobrietyCheck: true,
        },
        picture: false,
      },
      dropoffBusinessName: '',
      dropoffLatitude: 39.365,
      dropoffLongitude: 22.948,
      deliverableAction: EnumDeliverableAction.MEET_AT_DOOR,
      undeliverableAction: EnumUndeliverableAction.LEAVE_AT_DOOR,
      orderReference: 'ORD-441-PROD',
      orderTotalValue: 1250,
      pickupReadyAt: '2026-12-03T12:00:00.000Z',
      pickupDeadlineAt: '2026-12-03T12:30:00.000Z',
      dropoffReadyAt: '2026-12-03T12:15:00.000Z',
      dropoffDeadlineAt: '2026-12-03T13:00:00.000Z',
    }
  }

  test('both admin testing routes answer 404 "Cannot POST ..." with no rows added, while another admin route works', async () => {
    const { prisma } = database
    const admin = await addUser(prisma, {
      role: [EnumUserRole.ADMIN],
      email: 'admin-prod-441@coop.test',
    })
    const partner = await addRestaurant(prisma)
    // Put a real free ONLINE rider and a real waiting delivery in the database so that if the route WERE mounted,
    // match-delivery-to-courier would succeed and emit an OFFERED event rather than returning its own 404.
    await addRider(prisma, {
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

    const deliveriesBefore = await prisma.delivery.count()
    const eventsBefore = await prisma.deliveryEvent.count()
    const client = await server.as(admin)

    const matchPath = `/api/admin/v1/testing/match-delivery-to-courier/${waitingDelivery.id}`
    const matchRes = await client.post(matchPath)
    expect(matchRes.status).toBe(404)
    expect(matchRes.body.result[0].message).toBe(`Cannot POST ${matchPath}`)

    const createPath = '/api/admin/v1/testing/create-test-delivery'
    const createRes = await client.post(createPath, validCreateTestDeliveryBody(partner.id))
    expect(createRes.status).toBe(404)
    expect(createRes.body.result[0].message).toBe(`Cannot POST ${createPath}`)

    // Neither testing request created a Delivery or DeliveryEvent, nor matched the waiting delivery.
    expect(await prisma.delivery.count()).toBe(deliveriesBefore)
    expect(await prisma.deliveryEvent.count()).toBe(eventsBefore)
    const unchanged = await prisma.delivery.findUniqueOrThrow({ where: { id: waitingDelivery.id } })
    expect(unchanged.matchedCourierId).toBeNull()
    expect(unchanged.offeredAt).toBeNull()
    expect(server.sent.sockets).toHaveLength(0)

    // Another real admin route is still mounted and answers normally (not 404).
    const meRes = await client.get('/api/admin/v1/auth/me')
    expect(meRes.status).not.toBe(404)
    expect(meRes.status).toBe(200)
    expect(meRes.body.result.id).toBe(admin.id)
  })
})

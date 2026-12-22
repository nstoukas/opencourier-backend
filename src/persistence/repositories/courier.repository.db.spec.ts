import { EnumCourierStatus, EnumDeliveryStatus, EnumFoodOutcome } from '@prisma/types'
import { freshDatabase } from '../test-database.spec'
import { addDelivery, addRider } from '../test-rows.spec'
import { CourierRepository } from './courier.repository'

// Scope row 303 & spec 0080: heldBoxDeliveriesWhere compares Delivery.cancelledAt (stored as UTC without a time zone)
// with Postgres's bare NOW(). The test server runs on Europe/Athens on purpose (2 h ahead in winter, 3 h in summer), so
// rows 30 minutes either side of the RETURN_TRIP_HELD_HOURS cut-off fail immediately if the connection loses UTC.

// Fixed at 24 hours rather than derived from RETURN_TRIP_HELD_HOURS, so changing the constant or the SQL interval fails these tests.
const MINUTE_MS = 60 * 1000
const EXPECTED_HELD_HOURS = 24
const CUTOFF_MINUTES = EXPECTED_HELD_HOURS * 60
const VOLOS_POINT = { latitude: 39.36, longitude: 22.94 }

// Relative to the real clock because the query compares against Postgres's NOW().
function minutesBeforeRealNow(minutes: number): Date {
  return new Date(Date.now() - minutes * MINUTE_MS)
}

describe('CourierRepository heldBoxDeliveriesWhere on a real Postgres (row 303)', () => {
  const database = freshDatabase()

  describe('heldBoxUnits', () => {
    test('counts food from a delivery cancelled after pickup 30 minutes inside RETURN_TRIP_HELD_HOURS', async () => {
      const { prisma } = database
      const rider = await addRider(prisma)
      await addDelivery(prisma, {
        courierId: rider.id,
        status: EnumDeliveryStatus.CANCELED,
        cancelledFromStatus: EnumDeliveryStatus.PICKED_UP,
        foodOutcome: null,
        boxUnits: 40,
        cancelledAt: minutesBeforeRealNow(CUTOFF_MINUTES - 30),
      })

      const held = await new CourierRepository(prisma).heldBoxUnits(rider.id)

      expect(held).toBe(40)
    })

    test('stops counting food from a delivery cancelled after pickup 30 minutes outside RETURN_TRIP_HELD_HOURS', async () => {
      const { prisma } = database
      const rider = await addRider(prisma)
      await addDelivery(prisma, {
        courierId: rider.id,
        status: EnumDeliveryStatus.CANCELED,
        cancelledFromStatus: EnumDeliveryStatus.PICKED_UP,
        foodOutcome: null,
        boxUnits: 40,
        cancelledAt: minutesBeforeRealNow(CUTOFF_MINUTES + 30),
      })

      const held = await new CourierRepository(prisma).heldBoxUnits(rider.id)

      expect(held).toBe(0)
    })

    test('applies the same cut-off to a cancelled-after-pickup delivery later marked FAILED', async () => {
      const { prisma } = database
      const rider = await addRider(prisma)
      // Inside the window: still counts.
      await addDelivery(prisma, {
        courierId: rider.id,
        status: EnumDeliveryStatus.FAILED,
        cancelledFromStatus: EnumDeliveryStatus.ON_THE_WAY,
        foodOutcome: null,
        boxUnits: 35,
        cancelledAt: minutesBeforeRealNow(CUTOFF_MINUTES - 30),
      })
      // Outside the window: no longer counts.
      await addDelivery(prisma, {
        courierId: rider.id,
        status: EnumDeliveryStatus.FAILED,
        cancelledFromStatus: EnumDeliveryStatus.ON_THE_WAY,
        foodOutcome: null,
        boxUnits: 25,
        cancelledAt: minutesBeforeRealNow(CUTOFF_MINUTES + 30),
      })

      const held = await new CourierRepository(prisma).heldBoxUnits(rider.id)

      expect(held).toBe(35)
    })

    test('ignores cancelled-after-pickup food once a foodOutcome is recorded', async () => {
      const { prisma } = database
      const rider = await addRider(prisma)
      await addDelivery(prisma, {
        courierId: rider.id,
        status: EnumDeliveryStatus.CANCELED,
        cancelledFromStatus: EnumDeliveryStatus.PICKED_UP,
        foodOutcome: EnumFoodOutcome.RETURNED,
        boxUnits: 45,
        cancelledAt: minutesBeforeRealNow(CUTOFF_MINUTES - 30),
      })

      const held = await new CourierRepository(prisma).heldBoxUnits(rider.id)

      expect(held).toBe(0)
    })

    test('ignores a delivery cancelled before pickup even inside the window', async () => {
      const { prisma } = database
      const rider = await addRider(prisma)
      await addDelivery(prisma, {
        courierId: rider.id,
        status: EnumDeliveryStatus.CANCELED,
        cancelledFromStatus: EnumDeliveryStatus.ACCEPTED,
        foodOutcome: null,
        boxUnits: 50,
        cancelledAt: minutesBeforeRealNow(CUTOFF_MINUTES - 30),
      })

      const held = await new CourierRepository(prisma).heldBoxUnits(rider.id)

      expect(held).toBe(0)
    })

    test('counts ongoing deliveries and open offers, and ignores other riders', async () => {
      const { prisma } = database
      const rider = await addRider(prisma)
      const otherRider = await addRider(prisma)

      // Ongoing delivery held by this rider.
      await addDelivery(prisma, {
        courierId: rider.id,
        status: EnumDeliveryStatus.PICKED_UP,
        boxUnits: 30,
      })
      // Open offer sent to this rider.
      await addDelivery(prisma, {
        matchedCourierId: rider.id,
        courierId: null,
        status: EnumDeliveryStatus.ASSIGNING_COURIER,
        boxUnits: 20,
      })
      // Another rider's delivery must not count here.
      await addDelivery(prisma, {
        courierId: otherRider.id,
        status: EnumDeliveryStatus.PICKED_UP,
        boxUnits: 40,
      })

      const held = await new CourierRepository(prisma).heldBoxUnits(rider.id)

      expect(held).toBe(50)
    })
  })

  describe('findNearestAvailableCourier with return-trip box capacity', () => {
    test('excludes a rider whose box is filled by food cancelled after pickup 30 minutes inside the cut-off', async () => {
      const { prisma } = database
      const rider = await addRider(prisma, {
        status: EnumCourierStatus.ONLINE,
        position: VOLOS_POINT,
        currentLocationAt: new Date(),
      })
      // 60 units of food still in the box leaves only 40 units of room (box holds 100).
      await addDelivery(prisma, {
        courierId: rider.id,
        status: EnumDeliveryStatus.CANCELED,
        cancelledFromStatus: EnumDeliveryStatus.PICKED_UP,
        foodOutcome: null,
        boxUnits: 60,
        cancelledAt: minutesBeforeRealNow(CUTOFF_MINUTES - 30),
      })

      const match = await new CourierRepository(prisma).findNearestAvailableCourier({
        location: VOLOS_POINT,
        maxDistanceInKM: 5,
        boxUnits: 50,
      })

      expect(match).toBeNull()
    })

    test('matches the rider again once the cancelled-after-pickup delivery is 30 minutes past the cut-off', async () => {
      const { prisma } = database
      const rider = await addRider(prisma, {
        status: EnumCourierStatus.ONLINE,
        position: VOLOS_POINT,
        currentLocationAt: new Date(),
      })
      await addDelivery(prisma, {
        courierId: rider.id,
        status: EnumDeliveryStatus.CANCELED,
        cancelledFromStatus: EnumDeliveryStatus.PICKED_UP,
        foodOutcome: null,
        boxUnits: 60,
        cancelledAt: minutesBeforeRealNow(CUTOFF_MINUTES + 30),
      })

      const match = await new CourierRepository(prisma).findNearestAvailableCourier({
        location: VOLOS_POINT,
        maxDistanceInKM: 5,
        boxUnits: 50,
      })

      expect(match?.courier.id).toBe(rider.id)
    })
  })
})

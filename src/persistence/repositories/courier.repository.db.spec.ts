import {
  EnumCourierStatus,
  EnumCourierStatusChangeCause,
  EnumDeliveryStatus,
  EnumFoodOutcome,
  Prisma,
} from '@prisma/types'
import { crossScriptKey } from 'src/rest-api/common/cross-script'
import { foldSearchText } from 'src/rest-api/common/search-fold'
import { PrismaService } from 'src/services/prisma/prisma.service'
import { freshDatabase, waitForLockWaiter } from '../test-database.spec'
import { addDelivery, addLocation, addRestaurant, addRider, addSos, addUser } from '../test-rows.spec'
import { CourierRepository } from './courier.repository'
import { DispatchBoardRepository } from './dispatch-board.repository'

// Scope row 303 & spec 0080: heldBoxDeliveriesWhere compares Delivery.cancelledAt (stored as UTC without a time zone)
// with Postgres's bare NOW(). The test server runs on Europe/Athens on purpose (2 h ahead in winter, 3 h in summer), so
// rows 30 minutes either side of the RETURN_TRIP_HELD_HOURS cut-off fail immediately if the connection loses UTC.

// Fixed at 24 hours rather than derived from RETURN_TRIP_HELD_HOURS, so changing the constant or the SQL interval fails these tests.
const MINUTE_MS = 60 * 1000
const EXPECTED_HELD_HOURS = 24
const CUTOFF_MINUTES = EXPECTED_HELD_HOURS * 60
const VOLOS_POINT = { latitude: 39.36, longitude: 22.94 }

// What Postgres's own clock says, to the millisecond, as the columns keep it. Its container can run a little ahead of or
// behind this machine, so a time Postgres writes or compares with is only ever checked against this one.
async function postgresNow(prisma: Pick<PrismaService, '$queryRaw'>): Promise<Date> {
  const [row] = await prisma.$queryRaw<Array<{ now: Date }>>`
    SELECT (clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3) AS "now"
  `
  if (!row) throw new Error('Postgres gave no time')
  return row.now
}

// Asked inside each test, so a slow run can't age it.
async function minutesBeforePostgresNow(prisma: PrismaService, minutes: number): Promise<Date> {
  return new Date((await postgresNow(prisma)).getTime() - minutes * MINUTE_MS)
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
        cancelledAt: await minutesBeforePostgresNow(prisma, CUTOFF_MINUTES - 30),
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
        cancelledAt: await minutesBeforePostgresNow(prisma, CUTOFF_MINUTES + 30),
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
        cancelledAt: await minutesBeforePostgresNow(prisma, CUTOFF_MINUTES - 30),
      })
      // Outside the window: no longer counts.
      await addDelivery(prisma, {
        courierId: rider.id,
        status: EnumDeliveryStatus.FAILED,
        cancelledFromStatus: EnumDeliveryStatus.ON_THE_WAY,
        foodOutcome: null,
        boxUnits: 25,
        cancelledAt: await minutesBeforePostgresNow(prisma, CUTOFF_MINUTES + 30),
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
        cancelledAt: await minutesBeforePostgresNow(prisma, CUTOFF_MINUTES - 30),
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
        cancelledAt: await minutesBeforePostgresNow(prisma, CUTOFF_MINUTES - 30),
      })

      const held = await new CourierRepository(prisma).heldBoxUnits(rider.id)

      expect(held).toBe(0)
    })

    // Spec 0043 (cross check 3): food picked up is in the box until an outcome is recorded; before pickup there is none.
    test.each<[EnumDeliveryStatus, number]>([
      [EnumDeliveryStatus.ACCEPTED, 0],
      [EnumDeliveryStatus.DISPATCHED, 0],
      [EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION, 0],
      [EnumDeliveryStatus.PICKED_UP, 40],
      [EnumDeliveryStatus.ON_THE_WAY, 40],
      [EnumDeliveryStatus.COURIER_ARRIVED_AT_DROPOFF_LOCATION, 40],
    ])('a delivery cancelled from %s holds %i units', async (cancelledFromStatus, units) => {
      const { prisma } = database
      const rider = await addRider(prisma)
      await addReturnTrip(prisma, rider.id, { cancelledFromStatus, boxUnits: 40 })

      expect(await new CourierRepository(prisma).heldBoxUnits(rider.id)).toBe(units)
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

      // Nor an order still waiting for any rider, another rider's open offer, or food another rider takes back.
      await addDelivery(prisma, { status: EnumDeliveryStatus.ASSIGNING_COURIER, boxUnits: 60 })
      await addDelivery(prisma, {
        matchedCourierId: otherRider.id,
        status: EnumDeliveryStatus.ASSIGNING_COURIER,
        boxUnits: 60,
      })
      await addReturnTrip(prisma, otherRider.id, { boxUnits: 60 })

      const repository = new CourierRepository(prisma)

      expect(await repository.heldBoxUnits(rider.id)).toBe(50)
      expect(await repository.liveDeliveryCount(rider.id)).toBe(2)
      expect(await repository.heldDeliveryCount(rider.id)).toBe(2)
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
        cancelledAt: await minutesBeforePostgresNow(prisma, CUTOFF_MINUTES - 30),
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
        cancelledAt: await minutesBeforePostgresNow(prisma, CUTOFF_MINUTES + 30),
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

// Row 351: every raw query of this repository, on a real Postgres. Each expected answer comes from the rules (specs 0022,
// 0031, 0038, 0040, 0043, 0046, 0048, 0051, 0066 and 0078), never from the SQL. What is decided outside these queries
// is tested where it lives: which candidate is offered the job (fairness, road time) and dispatch stops.

const KM_PER_LATITUDE_DEGREE = 111.03 // At Volos.
const KM_PER_LONGITUDE_DEGREE = 86.2 // At Volos: a degree of longitude is shorter this far north.

// A point `north` and `east` kilometres from the pickup (minus for south and west), to within about 10 metres.
function kmFromPickup(north: number, east = 0) {
  return {
    latitude: VOLOS_POINT.latitude + north / KM_PER_LATITUDE_DEGREE,
    longitude: VOLOS_POINT.longitude + east / KM_PER_LONGITUDE_DEGREE,
  }
}

type RiderFields = NonNullable<Parameters<typeof addRider>[1]>

// A rider the rules call free: Online, 1 km from the pickup, a position one minute old, an empty box.
async function addFreeRider(prisma: PrismaService, fields: RiderFields = {}) {
  return addRider(prisma, {
    status: EnumCourierStatus.ONLINE,
    position: kmFromPickup(1),
    currentLocationAt: await minutesBeforePostgresNow(prisma, 1),
    ...fields,
  })
}

// The six statuses of a job under way, written out here so that a change to the app's own list is noticed.
const ON_A_JOB: EnumDeliveryStatus[] = [
  EnumDeliveryStatus.ACCEPTED,
  EnumDeliveryStatus.DISPATCHED,
  EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION,
  EnumDeliveryStatus.PICKED_UP,
  EnumDeliveryStatus.ON_THE_WAY,
  EnumDeliveryStatus.COURIER_ARRIVED_AT_DROPOFF_LOCATION,
]

// Food this rider is taking back to the restaurant after a cancellation: in the box, but no job.
async function addReturnTrip(
  prisma: PrismaService,
  courierId: string,
  fields: Partial<Prisma.DeliveryUncheckedCreateInput> = {}
) {
  return addDelivery(prisma, {
    courierId,
    status: EnumDeliveryStatus.CANCELED,
    cancelledFromStatus: EnumDeliveryStatus.PICKED_UP,
    cancelledAt: await minutesBeforePostgresNow(prisma, 10),
    ...fields,
  })
}

type NearestArgs = Parameters<CourierRepository['findNearestAvailableCandidates']>[0]

// The order being matched: from the Volos pickup, within 5 km, 50 box units, positions at most 10 minutes old.
const ORDER: NearestArgs = {
  location: VOLOS_POINT,
  maxDistanceInKM: 5,
  boxUnits: 50,
  positionMaxAgeMinutes: 10,
}

// One situation of a rider, and whether the rules let them be offered ORDER.
interface Situation {
  what: string
  offered: boolean
  rider?: RiderFields
  // Rows around the rider. What it returns is added to the order.
  setUp?: (prisma: PrismaService, riderId: string) => Promise<Partial<NearestArgs> | void>
}

// Rules that hold for a free rider and for an add on alike.
const SHARED_SITUATIONS: Situation[] = [
  { what: 'Online, near, with room', offered: true },
  { what: 'on Last call', offered: true, rider: { status: EnumCourierStatus.LAST_CALL } },
  { what: 'Offline', offered: false, rider: { status: EnumCourierStatus.OFFLINE } },
  { what: 'without a position', offered: false, rider: { position: undefined } },
  {
    what: 'without a position, with no distance set',
    offered: false,
    rider: { position: undefined },
    setUp: async () => ({ maxDistanceInKM: null }),
  },
  { what: 'deactivated', offered: false, rider: { deactivatedAt: new Date('2026-12-01T10:00:00Z') } },
  { what: 'in an SOS', offered: false, setUp: async (prisma, courierId) => void (await addSos(prisma, { courierId })) },
  {
    what: 'safe after an SOS',
    offered: true,
    setUp: async (prisma, courierId) => void (await addSos(prisma, { courierId, safeAt: new Date() })),
  },
  {
    what: 'whose SOS was a false alarm',
    offered: true,
    setUp: async (prisma, courierId) => void (await addSos(prisma, { courierId, falseAlarmAt: new Date() })),
  },
  {
    what: 'whose SOS an admin closed',
    offered: true,
    setUp: async (prisma, courierId) => void (await addSos(prisma, { courierId, closedAt: new Date() })),
  },
  {
    what: 'free while another rider is in an SOS',
    offered: true,
    setUp: async (prisma) => void (await addSos(prisma)),
  },
  {
    what: 'on the skip list',
    offered: false,
    setUp: async (_prisma, riderId) => ({ excludeCourierIds: ['other', riderId] }),
  },
  { what: 'not on the skip list', offered: true, setUp: async () => ({ excludeCourierIds: ['other'] }) },
  { what: 'just inside the distance', offered: true, rider: { position: kmFromPickup(4.95) } },
  { what: 'just past the distance', offered: false, rider: { position: kmFromPickup(5.05) } },
  {
    what: 'far away with no distance set',
    offered: true,
    rider: { position: kmFromPickup(60) },
    setUp: async () => ({ maxDistanceInKM: null }),
  },
  {
    // The first leg was cancelled after pickup, and its food is on its way back.
    what: 'still holding another leg of the same order',
    offered: false,
    setUp: async (prisma, courierId) => {
      const partnerId = (await addRestaurant(prisma)).id
      const leg = { partnerId, orderReference: 'A 12', legCount: 2 }
      await addReturnTrip(prisma, courierId, { ...leg, legNumber: 1, boxUnits: 1 })
      return { siblingOfDeliveryId: (await addDelivery(prisma, { ...leg, legNumber: 2 })).id }
    },
  },
  {
    what: 'while another rider holds the other leg of the order',
    offered: true,
    setUp: async (prisma) => {
      const partnerId = (await addRestaurant(prisma)).id
      const leg = { partnerId, orderReference: 'A 12', legCount: 2 }
      const courierId = (await addRider(prisma)).id
      await addDelivery(prisma, { ...leg, legNumber: 1, courierId, status: EnumDeliveryStatus.ACCEPTED })
      return { siblingOfDeliveryId: (await addDelivery(prisma, { ...leg, legNumber: 2 })).id }
    },
  },
  {
    what: 'who finished another leg of the same order',
    offered: true,
    setUp: async (prisma, courierId) => {
      const partnerId = (await addRestaurant(prisma)).id
      const leg = { partnerId, orderReference: 'A 12', legCount: 2 }
      await addDelivery(prisma, { ...leg, legNumber: 1, courierId, status: EnumDeliveryStatus.DROPPED_OFF })
      return { siblingOfDeliveryId: (await addDelivery(prisma, { ...leg, legNumber: 2 })).id }
    },
  },
  {
    what: "holding a leg of another restaurant's order with the same reference",
    offered: true,
    setUp: async (prisma, courierId) => {
      const leg = { orderReference: 'A 12', legCount: 2 }
      await addReturnTrip(prisma, courierId, { ...leg, legNumber: 1, boxUnits: 1 })
      return { siblingOfDeliveryId: (await addDelivery(prisma, { ...leg, legNumber: 2 })).id }
    },
  },
  {
    what: 'holding a leg of another order of the same restaurant',
    offered: true,
    setUp: async (prisma, courierId) => {
      const partnerId = (await addRestaurant(prisma)).id
      await addReturnTrip(prisma, courierId, {
        partnerId,
        orderReference: 'A 11',
        legCount: 2,
        legNumber: 1,
        boxUnits: 1,
      })
      const order = await addDelivery(prisma, { partnerId, orderReference: 'A 12', legCount: 2, legNumber: 2 })
      return { siblingOfDeliveryId: order.id }
    },
  },
  {
    what: 'holding a leg of the same reference, when the order itself is a single one',
    offered: true,
    setUp: async (prisma, courierId) => {
      const partnerId = (await addRestaurant(prisma)).id
      await addReturnTrip(prisma, courierId, {
        partnerId,
        orderReference: 'A 12',
        legCount: 2,
        legNumber: 1,
        boxUnits: 1,
      })
      return { siblingOfDeliveryId: (await addDelivery(prisma, { partnerId, orderReference: 'A 12' })).id }
    },
  },
  {
    what: 'holding a single order of the same reference, when the order itself is a leg',
    offered: true,
    setUp: async (prisma, courierId) => {
      const partnerId = (await addRestaurant(prisma)).id
      await addReturnTrip(prisma, courierId, { partnerId, orderReference: 'A 12', boxUnits: 1 })
      const order = await addDelivery(prisma, { partnerId, orderReference: 'A 12', legCount: 2, legNumber: 2 })
      return { siblingOfDeliveryId: order.id }
    },
  },
  {
    // Two single orders a restaurant happened to call the same are no legs.
    what: 'holding a single order with the same reference',
    offered: true,
    setUp: async (prisma, courierId) => {
      const partnerId = (await addRestaurant(prisma)).id
      await addReturnTrip(prisma, courierId, { partnerId, orderReference: 'A 12', boxUnits: 1 })
      return { siblingOfDeliveryId: (await addDelivery(prisma, { partnerId, orderReference: 'A 12' })).id }
    },
  },
]

// What makes a rider busy, and what does not (scope row 62, spec 0043). Only for a free rider: an add on wants a job.
const FREE_RIDER_SITUATIONS: Situation[] = [
  ...ON_A_JOB.map((status) => ({
    what: `on a job (${status})`,
    offered: false,
    // One unit, so the box is not what leaves the rider out.
    setUp: async (prisma: PrismaService, courierId: string) =>
      void (await addDelivery(prisma, { courierId, status, boxUnits: 1 })),
  })),
  ...[EnumDeliveryStatus.DROPPED_OFF, EnumDeliveryStatus.CANCELED, EnumDeliveryStatus.FAILED].map((status) => ({
    what: `whose last job ended (${status})`,
    offered: true,
    // The name of the rider it was offered to stays on a finished job.
    setUp: async (prisma: PrismaService, courierId: string) =>
      void (await addDelivery(prisma, { courierId, matchedCourierId: courierId, status })),
  })),
  {
    what: 'whose open offer was cancelled',
    offered: true,
    setUp: async (prisma, matchedCourierId) =>
      void (await addDelivery(prisma, { matchedCourierId, status: EnumDeliveryStatus.CANCELED })),
  },
  {
    what: 'with an offer not answered yet',
    offered: false,
    setUp: async (prisma, matchedCourierId) =>
      void (await addDelivery(prisma, { matchedCourierId, status: EnumDeliveryStatus.ASSIGNING_COURIER, boxUnits: 1 })),
  },
  {
    what: 'who took an offer this very moment',
    offered: false,
    setUp: async (prisma, courierId) =>
      void (await addDelivery(prisma, {
        matchedCourierId: courierId,
        courierId,
        status: EnumDeliveryStatus.ASSIGNING_COURIER,
        boxUnits: 1,
      })),
  },
  {
    what: 'whose old offer another rider took',
    offered: true,
    setUp: async (prisma, matchedCourierId) => {
      const courierId = (await addRider(prisma)).id
      const taken = { matchedCourierId, courierId, boxUnits: 60 }
      await addDelivery(prisma, { ...taken, status: EnumDeliveryStatus.ASSIGNING_COURIER })
      await addDelivery(prisma, { ...taken, status: EnumDeliveryStatus.PICKED_UP })
    },
  },
  {
    what: 'free while another rider is on a job',
    offered: true,
    setUp: async (prisma) =>
      void (await addDelivery(prisma, {
        courierId: (await addRider(prisma)).id,
        status: EnumDeliveryStatus.PICKED_UP,
      })),
  },
  {
    what: 'free while an order waits for a rider',
    offered: true,
    setUp: async (prisma) =>
      void (await addDelivery(prisma, { status: EnumDeliveryStatus.ASSIGNING_COURIER, boxUnits: 60 })),
  },
  {
    what: 'free while another rider has an open offer',
    offered: true,
    setUp: async (prisma) =>
      void (await addDelivery(prisma, {
        matchedCourierId: (await addRider(prisma)).id,
        status: EnumDeliveryStatus.ASSIGNING_COURIER,
        boxUnits: 60,
      })),
  },
  {
    what: 'free while another rider is taking food back',
    offered: true,
    setUp: async (prisma) => void (await addReturnTrip(prisma, (await addRider(prisma)).id, { boxUnits: 60 })),
  },
  {
    what: 'whose box this order fills exactly',
    offered: true,
    setUp: async (prisma, courierId) => void (await addReturnTrip(prisma, courierId, { boxUnits: 50 })),
  },
  {
    what: 'whose box is one unit too full',
    offered: false,
    setUp: async (prisma, courierId) => void (await addReturnTrip(prisma, courierId, { boxUnits: 51 })),
  },
  {
    what: 'with a full box, when the order has no size',
    offered: true,
    setUp: async (prisma, courierId) => {
      await addReturnTrip(prisma, courierId, { boxUnits: 100 })
      return { boxUnits: undefined }
    },
  },
]

async function theirOrder(prisma: PrismaService, riderId: string, { setUp }: Situation): Promise<NearestArgs> {
  return { ...ORDER, ...(await setUp?.(prisma, riderId)) }
}

describe('Row 351: who is offered an order', () => {
  const database = freshDatabase()
  const repository = () => new CourierRepository(database.prisma)
  const situations = [...SHARED_SITUATIONS, ...FREE_RIDER_SITUATIONS]
  const named = (list: Situation[]) =>
    list.map((one): [string, Situation] => [`${one.offered ? 'offers' : 'leaves out'} a rider ${one.what}`, one])

  describe('the nearest free riders', () => {
    test.each(named(situations))('%s', async (_name, situation) => {
      const rider = await addFreeRider(database.prisma, situation.rider)
      const order = await theirOrder(database.prisma, rider.id, situation)

      const found = await repository().findNearestAvailableCandidates(order, 10)

      expect(found.map((one) => one.courierId)).toEqual(situation.offered ? [rider.id] : [])
    })

    test('come nearest first, whatever order they joined in, and no more than asked for', async () => {
      const { prisma } = database
      const far = await addFreeRider(prisma, { position: kmFromPickup(3) })
      const near = await addFreeRider(prisma, { position: kmFromPickup(0, -1) })
      const middle = await addFreeRider(prisma, { position: kmFromPickup(-2) })
      const ids = async (limit: number) =>
        (await repository().findNearestAvailableCandidates(ORDER, limit)).map((one) => one.courierId)

      expect(await ids(10)).toEqual([near.id, middle.id, far.id])
      expect(await ids(2)).toEqual([near.id, middle.id])
    })

    test('a rider left out takes no place from the next one', async () => {
      const { prisma } = database
      const busy = await addFreeRider(prisma, { position: kmFromPickup(0.5) })
      await addDelivery(prisma, { courierId: busy.id, status: EnumDeliveryStatus.ACCEPTED })
      const free = await addFreeRider(prisma, { position: kmFromPickup(2) })

      const found = await repository().findNearestAvailableCandidates(ORDER, 1)

      expect(found.map((one) => one.courierId)).toEqual([free.id])
    })

    // The query also cuts by a rough box before it measures: that box must not lose anyone the distance allows.
    test('the distance is the same in every direction', async () => {
      const { prisma } = database
      const diagonal = Math.SQRT1_2
      const directions = [
        [1, 0],
        [-1, 0],
        [0, 1],
        [0, -1],
        [diagonal, diagonal],
        [diagonal, -diagonal],
        [-diagonal, diagonal],
        [-diagonal, -diagonal],
      ] as const
      const inside: string[] = []
      for (const [north, east] of directions) {
        inside.push((await addFreeRider(prisma, { position: kmFromPickup(4.9 * north, 4.9 * east) })).id)
        await addFreeRider(prisma, { position: kmFromPickup(5.1 * north, 5.1 * east) })
      }

      const found = await repository().findNearestAvailableCandidates(ORDER, 100)

      expect(found.map((one) => one.courierId).sort()).toEqual(inside.sort())
    })

    test('each says where the rider is and how far, in metres', async () => {
      const position = kmFromPickup(2, 1)
      await addFreeRider(database.prisma, { position })

      const [found] = await repository().findNearestAvailableCandidates(ORDER, 1)

      expect(found?.courierLocation.latitude).toBeCloseTo(position.latitude, 6)
      expect(found?.courierLocation.longitude).toBeCloseTo(position.longitude, 6)
      // 2 km north and 1 km east: the square root of 5.
      expect(Math.abs((found?.distance ?? 0) - 2236)).toBeLessThan(15)
    })

    test('findNearestAvailableCourier gives the nearest one, whole, or nobody', async () => {
      const { prisma } = database
      expect(await repository().findNearestAvailableCourier(ORDER)).toBeNull()
      await addFreeRider(prisma, { position: kmFromPickup(3) })
      const near = await addFreeRider(prisma, { firstName: 'Eleni', position: VOLOS_POINT })

      const match = await repository().findNearestAvailableCourier(ORDER)

      expect(match?.courier).toMatchObject({ id: near.id, firstName: 'Eleni' })
      expect(match?.distance).toBeCloseTo(0, 3)
      expect(match?.courierLocation).toEqual(VOLOS_POINT)
      expect(match?.pickupLocation).toEqual(VOLOS_POINT)
    })
  })

  describe('the most senior free rider', () => {
    test.each(named(situations))('%s', async (_name, situation) => {
      const rider = await addFreeRider(database.prisma, situation.rider)
      const order = await theirOrder(database.prisma, rider.id, situation)

      const found = await repository().findMostSeniorAvailableCourier(order)

      expect(found?.courier.id ?? null).toBe(situation.offered ? rider.id : null)
    })

    test('is the free one who joined first, not the nearest nor the first row', async () => {
      const { prisma } = database
      const joined = (year: number) => new Date(`${year}-05-01T10:00:00Z`)
      await addFreeRider(prisma, { createdAt: joined(2025), position: VOLOS_POINT })
      const senior = await addFreeRider(prisma, { createdAt: joined(2023), position: kmFromPickup(3) })
      await addFreeRider(prisma, { createdAt: joined(2024), position: kmFromPickup(1) })
      // Joined before everyone, but is not working.
      await addFreeRider(prisma, { createdAt: joined(2022), status: EnumCourierStatus.OFFLINE })

      const found = await repository().findMostSeniorAvailableCourier(ORDER)

      expect(found?.courier.id).toBe(senior.id)
      expect(Math.abs((found?.distance ?? 0) - 3000)).toBeLessThan(15)
      expect(found?.courierLocation.latitude).toBeCloseTo(kmFromPickup(3).latitude, 6)
      expect(found?.courierLocation.longitude).toBeCloseTo(VOLOS_POINT.longitude, 6)
      expect(found?.pickupLocation).toEqual(VOLOS_POINT)
    })
  })

  // Spec 0066 (AC-1): the same age rule in every automatic read.
  describe('the age of the position', () => {
    const ages: Array<[string, number | null, number | undefined, boolean]> = [
      ['9 minutes old, limit 10', 9, 10, true],
      ['11 minutes old, limit 10', 11, 10, false],
      ['of unknown age, limit 10', null, 10, false],
      ['a day old, limit off (0)', 24 * 60, 0, true],
      ['a day old, no limit given', 24 * 60, undefined, true],
    ]

    test.each(ages)('%s', async (_what, age, positionMaxAgeMinutes, offered) => {
      const { prisma } = database
      const currentLocationAt = age === null ? null : await minutesBeforePostgresNow(prisma, age)
      const free = await addFreeRider(prisma, { currentLocationAt })
      const onJob = await addFreeRider(prisma, { currentLocationAt })
      await addDelivery(prisma, { courierId: onJob.id, status: EnumDeliveryStatus.ACCEPTED })
      const order = { ...ORDER, positionMaxAgeMinutes }

      const nearest = await repository().findNearestAvailableCandidates(order, 10)
      const senior = await repository().findMostSeniorAvailableCourier(order)
      const addOn = await repository().findAddOnCandidates(order, 10)

      expect(nearest.map((one) => one.courierId)).toEqual(offered ? [free.id] : [])
      expect(senior?.courier.id ?? null).toBe(offered ? free.id : null)
      expect(addOn.map((one) => one.courierId)).toEqual(offered ? [onJob.id] : [])
    })
  })

  // Spec 0066 (AC-3): only riders whom nothing but the old position leaves out.
  describe('the count of riders left out for an old position', () => {
    test.each(
      situations.map((one): [string, Situation] => [
        `${one.offered ? 'counts' : 'does not count'} a rider ${one.what}`,
        one,
      ])
    )('%s', async (_name, situation) => {
      const rider = await addFreeRider(database.prisma, {
        currentLocationAt: await minutesBeforePostgresNow(database.prisma, 11),
        ...situation.rider,
      })
      const order = await theirOrder(database.prisma, rider.id, situation)

      expect(await repository().countLeftOutForPosition(order)).toBe(situation.offered ? 1 : 0)
    })

    test('counts old and unknown positions, never a fresh one, and nobody when the limit is off', async () => {
      const { prisma } = database
      await addFreeRider(prisma, { currentLocationAt: await minutesBeforePostgresNow(prisma, 11) })
      await addFreeRider(prisma, { currentLocationAt: null })
      await addFreeRider(prisma, { currentLocationAt: await minutesBeforePostgresNow(prisma, 9) })

      expect(await repository().countLeftOutForPosition(ORDER)).toBe(2)
      expect(await repository().countLeftOutForPosition({ ...ORDER, positionMaxAgeMinutes: 0 })).toBe(0)
    })
  })
})

// Spec 0048: a second order for a rider who already has one job.
describe('Row 351: who is offered an add on', () => {
  const database = freshDatabase()
  const repository = () => new CourierRepository(database.prisma)
  const riderIds = async (...args: Parameters<CourierRepository['findAddOnCandidates']>) =>
    (await repository().findAddOnCandidates(...args)).map((one) => one.courierId)

  test.each(
    SHARED_SITUATIONS.map((one): [string, Situation] => [
      `${one.offered ? 'offers' : 'leaves out'} a rider with one job, ${one.what}`,
      one,
    ])
  )('%s', async (_name, situation) => {
    const { prisma } = database
    const rider = await addFreeRider(prisma, situation.rider)
    const job = await addDelivery(prisma, { courierId: rider.id, status: EnumDeliveryStatus.ACCEPTED, boxUnits: 1 })
    const order = await theirOrder(prisma, rider.id, situation)

    const found = await repository().findAddOnCandidates(order, 10)

    expect(found.map(({ courierId, jobId }) => ({ courierId, jobId }))).toEqual(
      situation.offered ? [{ courierId: rider.id, jobId: job.id }] : []
    )
  })

  test.each(ON_A_JOB)('a job %s counts, unless the co-op’s moment leaves that status out', async (status) => {
    const rider = await addFreeRider(database.prisma)
    await addDelivery(database.prisma, { courierId: rider.id, status })

    expect(await riderIds(ORDER, 10)).toEqual([rider.id])
    expect(await riderIds(ORDER, 10, [status])).toEqual([rider.id])
    expect(
      await riderIds(
        ORDER,
        10,
        ON_A_JOB.filter((other) => other !== status)
      )
    ).toEqual([])
  })

  const small = { boxUnits: 1 }
  test.each<[string, (prisma: PrismaService, riderId: string) => Promise<unknown>]>([
    ['no job', async () => undefined],
    ['a finished job', (prisma, courierId) => addDelivery(prisma, { ...small, courierId, status: 'DROPPED_OFF' })],
    [
      'two jobs',
      async (prisma, courierId) => {
        await addDelivery(prisma, { ...small, courierId, status: 'ACCEPTED' })
        await addDelivery(prisma, { ...small, courierId, status: 'PICKED_UP' })
      },
    ],
    [
      'only an offer not answered yet',
      (prisma, matchedCourierId) => addDelivery(prisma, { ...small, matchedCourierId, status: 'ASSIGNING_COURIER' }),
    ],
    [
      'a job and an offer not answered yet',
      async (prisma, riderId) => {
        await addDelivery(prisma, { ...small, courierId: riderId, status: 'ACCEPTED' })
        await addDelivery(prisma, { ...small, matchedCourierId: riderId, status: 'ASSIGNING_COURIER' })
      },
    ],
    [
      'a job and an offer taken this very moment',
      async (prisma, riderId) => {
        await addDelivery(prisma, { ...small, courierId: riderId, status: 'ACCEPTED' })
        await addDelivery(prisma, {
          ...small,
          courierId: riderId,
          matchedCourierId: riderId,
          status: 'ASSIGNING_COURIER',
        })
      },
    ],
  ])('leaves out a rider with %s', async (_what, setUp) => {
    const rider = await addFreeRider(database.prisma)
    await setUp(database.prisma, rider.id)

    expect(await riderIds(ORDER, 10)).toEqual([])
  })

  test('offers a rider with one job who is also taking food back, while all of it fits', async () => {
    const { prisma } = database
    const rider = await addFreeRider(prisma)
    await addDelivery(prisma, { courierId: rider.id, status: EnumDeliveryStatus.ACCEPTED, boxUnits: 30 })
    await addReturnTrip(prisma, rider.id, { boxUnits: 20 })

    expect(await riderIds({ ...ORDER, boxUnits: 50 }, 10)).toEqual([rider.id])
    expect(await riderIds({ ...ORDER, boxUnits: 51 }, 10)).toEqual([])
  })

  test('offers a rider with one job and a full box, when the order has no size', async () => {
    const { prisma } = database
    const rider = await addFreeRider(prisma)
    await addDelivery(prisma, { courierId: rider.id, status: EnumDeliveryStatus.ACCEPTED, boxUnits: 100 })

    expect(await riderIds({ ...ORDER, boxUnits: undefined }, 10)).toEqual([rider.id])
  })

  // Spec 0046 (AC-4): no rider holds two legs of the same order at once.
  test('leaves out a rider whose one job is itself another leg of the order, and offers them any other', async () => {
    const { prisma } = database
    const partnerId = (await addRestaurant(prisma)).id
    const leg = { partnerId, orderReference: 'A 12', legCount: 2, boxUnits: 1 }
    const rider = await addFreeRider(prisma)
    await addDelivery(prisma, { ...leg, legNumber: 1, courierId: rider.id, status: EnumDeliveryStatus.ACCEPTED })
    const secondLeg = await addDelivery(prisma, { ...leg, legNumber: 2 })
    const otherOrder = await addDelivery(prisma, { ...leg, orderReference: 'A 13', legNumber: 2 })

    expect(await riderIds({ ...ORDER, siblingOfDeliveryId: secondLeg.id }, 10)).toEqual([])
    expect(await riderIds({ ...ORDER, siblingOfDeliveryId: otherOrder.id }, 10)).toEqual([rider.id])
  })

  test('at the same restaurant: only a job from that restaurant and that pickup point', async () => {
    const { prisma } = database
    const [kitchen, otherKitchen] = [await addRestaurant(prisma), await addRestaurant(prisma)]
    const [door, otherDoor] = [await addLocation(prisma), await addLocation(prisma)]
    const riderWithJobAt = async (partnerId: string, pickupLocationId: string, km: number) => {
      const rider = await addFreeRider(prisma, { position: kmFromPickup(km) })
      await addDelivery(prisma, {
        courierId: rider.id,
        status: EnumDeliveryStatus.ACCEPTED,
        partnerId,
        pickupLocationId,
      })
      return rider
    }
    // The two others are nearer, so either would take the one place if the rule let them in.
    await riderWithJobAt(otherKitchen.id, door.id, 1)
    await riderWithJobAt(kitchen.id, otherDoor.id, 2)
    const there = await riderWithJobAt(kitchen.id, door.id, 3)

    const sameRestaurantAs = { partnerId: kitchen.id, pickupLocationId: door.id }
    expect(await riderIds({ ...ORDER, sameRestaurantAs }, 10)).toEqual([there.id])
    expect(await riderIds({ ...ORDER, sameRestaurantAs }, 1)).toEqual([there.id])
    expect(await riderIds(ORDER, 10)).toHaveLength(3)
  })

  test('nearest first, no more than asked for, each with the rider’s place and distance', async () => {
    const { prisma } = database
    const add = async (km: number) => {
      const rider = await addFreeRider(prisma, { position: kmFromPickup(km) })
      await addDelivery(prisma, { courierId: rider.id, status: EnumDeliveryStatus.ACCEPTED })
      return rider.id
    }
    const [far, near, middle] = [await add(3), await add(1), await add(2)]

    expect(await riderIds(ORDER, 10)).toEqual([near, middle, far])
    expect(await riderIds(ORDER, 2)).toEqual([near, middle])
    const [first] = await repository().findAddOnCandidates(ORDER, 1)
    expect(Math.abs((first?.distance ?? 0) - 1000)).toBeLessThan(10)
    expect(first?.courierLocation.latitude).toBeCloseTo(kmFromPickup(1).latitude, 6)
    expect(first?.courierLocation.longitude).toBeCloseTo(VOLOS_POINT.longitude, 6)
  })
})

describe('Row 351: what a rider holds', () => {
  const database = freshDatabase()

  test('jobs and offers count to the limit of two; food being taken back counts only in the box', async () => {
    const { prisma } = database
    const repository = new CourierRepository(prisma)
    const riderId = (await addRider(prisma)).id
    const job = await addDelivery(prisma, { courierId: riderId, status: EnumDeliveryStatus.ON_THE_WAY, boxUnits: 1 })
    const offer = { matchedCourierId: riderId, status: EnumDeliveryStatus.ASSIGNING_COURIER }
    await addDelivery(prisma, { ...offer, boxUnits: 2 })
    await addDelivery(prisma, { ...offer, courierId: riderId, boxUnits: 4 })
    const returning = await addReturnTrip(prisma, riderId, { boxUnits: 8 })
    // None of these is held: ended, another rider's, and an offer another rider took.
    const otherId = (await addRider(prisma)).id
    await addDelivery(prisma, { ...offer, courierId: riderId, status: EnumDeliveryStatus.DROPPED_OFF })
    await addDelivery(prisma, { ...offer, status: EnumDeliveryStatus.CANCELED })
    await addDelivery(prisma, { courierId: otherId, status: EnumDeliveryStatus.ACCEPTED })
    await addDelivery(prisma, { ...offer, courierId: otherId })

    expect(await repository.liveDeliveryCount(riderId)).toBe(3)
    expect(await repository.heldDeliveryCount(riderId)).toBe(4)
    expect(await repository.heldBoxUnits(riderId)).toBe(15)
    // The order being given does not count against itself.
    expect(await repository.liveDeliveryCount(riderId, job.id)).toBe(2)
    expect(await repository.heldDeliveryCount(riderId, job.id)).toBe(3)
    expect(await repository.heldDeliveryCount(riderId, returning.id)).toBe(3)
  })

  test.each(ON_A_JOB)('a job %s is held in every sense', async (status) => {
    const { prisma } = database
    const repository = new CourierRepository(prisma)
    const courierId = (await addRider(prisma)).id
    await addDelivery(prisma, { courierId, status, boxUnits: 30 })

    expect(await repository.liveDeliveryCount(courierId)).toBe(1)
    expect(await repository.heldDeliveryCount(courierId)).toBe(1)
    expect(await repository.heldBoxUnits(courierId)).toBe(30)
  })

  test('a rider with nothing holds nothing', async () => {
    const repository = new CourierRepository(database.prisma)
    const riderId = (await addRider(database.prisma)).id

    expect(await repository.liveDeliveryCount(riderId)).toBe(0)
    expect(await repository.heldDeliveryCount(riderId)).toBe(0)
    expect(await repository.heldBoxUnits(riderId)).toBe(0)
  })
})

describe('Row 351: the stored position of a rider', () => {
  const database = freshDatabase()
  const repository = () => new CourierRepository(database.prisma)
  // Both halves of a stored position: they are written and erased together.
  const stored = async (id: string) => ({
    place: await repository().getCurrentLocation(id),
    at: (await database.prisma.courier.findUniqueOrThrow({ where: { id } })).currentLocationAt,
  })
  const ERASED = { place: null, at: null }
  const NEW_PLACE = { latitude: 39.3712, longitude: 22.9512 }

  // Who holds an active delivery (spec 0038, AC-14), so an Offline rider's position is still needed.
  const HOLDING: Array<[string, boolean, (prisma: PrismaService, riderId: string) => Promise<unknown>]> = [
    ['nothing', false, async () => undefined],
    ['a job', true, (prisma, courierId) => addDelivery(prisma, { courierId, status: 'PICKED_UP' })],
    [
      'an open offer',
      true,
      (prisma, matchedCourierId) => addDelivery(prisma, { matchedCourierId, status: 'ASSIGNING_COURIER' }),
    ],
    [
      'a finished job',
      false,
      (prisma, courierId) => addDelivery(prisma, { courierId, matchedCourierId: courierId, status: 'DROPPED_OFF' }),
    ],
    ['food being taken back', false, (prisma, courierId) => addReturnTrip(prisma, courierId)],
  ]

  test('reads as latitude and longitude, and as unknown when there is none', async () => {
    const rider = await addRider(database.prisma, { position: NEW_PLACE })
    await addRider(database.prisma, { position: VOLOS_POINT })

    expect(await repository().getCurrentLocation(rider.id)).toEqual(NEW_PLACE)
    expect(await repository().getCurrentLocation((await addRider(database.prisma)).id)).toBeNull()
    expect(await repository().getCurrentLocation('nobody')).toBeNull()
  })

  test.each([EnumCourierStatus.ONLINE, EnumCourierStatus.LAST_CALL])(
    'is stored with its time while the rider is %s, for that rider only',
    async (status) => {
      const rider = await addRider(database.prisma, { status })
      const other = await addRider(database.prisma, { status })

      const before = await postgresNow(database.prisma)
      expect(await repository().updateCurrentLocationById(rider.id, NEW_PLACE)).toBe(true)
      const after = await postgresNow(database.prisma)

      const { place, at } = await stored(rider.id)
      expect(place).toEqual(NEW_PLACE)
      expect(at?.getTime()).toBeGreaterThanOrEqual(before.getTime())
      expect(at?.getTime()).toBeLessThanOrEqual(after.getTime())
      expect(await stored(other.id)).toEqual(ERASED)
    }
  )

  test.each(HOLDING)('of an Offline rider holding %s: stored %p', async (_what, kept, hold) => {
    const rider = await addRider(database.prisma, { status: EnumCourierStatus.OFFLINE })
    await hold(database.prisma, rider.id)
    // Another rider's job says nothing about this one.
    await addDelivery(database.prisma, { courierId: (await addRider(database.prisma)).id, status: 'PICKED_UP' })

    expect(await repository().updateCurrentLocationById(rider.id, NEW_PLACE)).toBe(kept)

    expect((await stored(rider.id)).place).toEqual(kept ? NEW_PLACE : null)
  })

  test.each(HOLDING)(
    'when an Offline rider holds %s: kept %p, by the sweep and by going Offline',
    async (_what, kept, hold) => {
      const { prisma } = database
      const position = { position: NEW_PLACE, currentLocationAt: await minutesBeforePostgresNow(prisma, 5) }
      const offline = await addRider(prisma, { ...position, status: EnumCourierStatus.OFFLINE })
      const goingOffline = await addRider(prisma, { ...position, status: EnumCourierStatus.ONLINE })
      await hold(prisma, offline.id)
      await hold(prisma, goingOffline.id)

      await repository().clearLocationIfOfflineAndFree()
      // Online still, so the sweep left this one alone.
      expect((await stored(goingOffline.id)).place).toEqual(NEW_PLACE)
      await repository().changeStatus(goingOffline.id, EnumCourierStatus.OFFLINE, EnumCourierStatusChangeCause.RIDER)

      const expected = kept ? { place: NEW_PLACE, at: position.currentLocationAt } : ERASED
      expect(await stored(offline.id)).toEqual(expected)
      expect(await stored(goingOffline.id)).toEqual(expected)
    }
  )

  test('the sweep of one rider leaves the others', async () => {
    const position = {
      position: NEW_PLACE,
      currentLocationAt: await minutesBeforePostgresNow(database.prisma, 5),
      status: EnumCourierStatus.OFFLINE,
    }
    const one = await addRider(database.prisma, position)
    const other = await addRider(database.prisma, position)

    await repository().clearLocationIfOfflineAndFree(one.id)

    expect(await stored(one.id)).toEqual(ERASED)
    expect((await stored(other.id)).place).toEqual(NEW_PLACE)
  })

  // Spec 0078 (AC-10): whatever the status, with or without a job.
  test('a position the phone stopped refreshing is erased, after being counted the same way', async () => {
    const { prisma } = database
    const add = async (minutes: number | null, status: EnumCourierStatus) =>
      addRider(prisma, {
        position: NEW_PLACE,
        currentLocationAt: minutes === null ? null : await minutesBeforePostgresNow(prisma, minutes),
        status,
      })
    const fresh = await add(59, EnumCourierStatus.ONLINE)
    const silent = await add(61, EnumCourierStatus.ONLINE)
    const silentOffline = await add(61, EnumCourierStatus.OFFLINE)
    const silentOnJob = await add(61, EnumCourierStatus.LAST_CALL)
    await addDelivery(prisma, { courierId: silentOnJob.id, status: EnumDeliveryStatus.ON_THE_WAY })
    const unknownAge = await add(null, EnumCourierStatus.ONLINE)
    // Has no position, so there is nothing to erase or count.
    await addRider(prisma, { currentLocationAt: await minutesBeforePostgresNow(prisma, 61) })

    expect(await repository().countSilentPositions(60)).toBe(4)
    expect(await repository().clearSilentPositions(60)).toBe(4)

    for (const { id } of [silent, silentOffline, silentOnJob, unknownAge]) expect(await stored(id)).toEqual(ERASED)
    expect((await stored(fresh.id)).place).toEqual(NEW_PLACE)
    expect(await repository().countSilentPositions(60)).toBe(0)
  })
})

// Spec 0040 (AC-1): the record of a rider's status is what their hours are worked out from.
describe('Row 351: a change of status and its record', () => {
  const database = freshDatabase()
  const repository = () => new CourierRepository(database.prisma)
  const { ONLINE, OFFLINE, LAST_CALL } = EnumCourierStatus
  const { RIDER, ADMIN } = EnumCourierStatusChangeCause
  const statusOf = async (id: string) => (await database.prisma.courier.findUniqueOrThrow({ where: { id } })).status

  test.each([
    [ONLINE, OFFLINE],
    [OFFLINE, ONLINE],
    [ONLINE, LAST_CALL],
  ])('%s to %s: the new status and one row that says who and when', async (fromStatus, toStatus) => {
    const { prisma } = database
    const currentLocationAt = new Date('2026-12-01T10:00:00Z')
    const rider = await addRider(prisma, {
      status: fromStatus,
      updatedAt: new Date('2026-01-01T10:00:00Z'),
      position: VOLOS_POINT,
      currentLocationAt,
    })
    const other = await addRider(prisma, { status: fromStatus })
    const admin = await addUser(prisma)

    const before = await postgresNow(prisma)
    const result = await repository().changeStatus(rider.id, toStatus, ADMIN, admin.id)
    const after = await postgresNow(prisma)

    expect(await statusOf(rider.id)).toBe(toStatus)
    expect(await statusOf(other.id)).toBe(fromStatus)
    // Spec 0038: the stored position stays, with its time, unless the rider is now Offline.
    expect(await repository().getCurrentLocation(rider.id)).toEqual(toStatus === OFFLINE ? null : VOLOS_POINT)
    const { currentLocationAt: storedAt } = await prisma.courier.findUniqueOrThrow({ where: { id: rider.id } })
    expect(storedAt).toEqual(toStatus === OFFLINE ? null : currentLocationAt)
    const rows = await prisma.courierStatusChange.findMany()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ courierId: rider.id, fromStatus, toStatus, cause: ADMIN, adminUserId: admin.id })
    expect(rows[0]?.createdAt.getTime()).toBeGreaterThanOrEqual(before.getTime())
    expect(rows[0]?.createdAt.getTime()).toBeLessThanOrEqual(after.getTime())
    expect(result).toEqual({ changed: true, fromStatus, changedAt: rows[0]?.createdAt })
    const { updatedAt } = await prisma.courier.findUniqueOrThrow({ where: { id: rider.id } })
    if (toStatus === OFFLINE) {
      expect(updatedAt.getTime()).toBeGreaterThanOrEqual(before.getTime())
      expect(updatedAt.getTime()).toBeLessThanOrEqual(after.getTime())
    } else {
      // Written by Prisma with this machine's clock, so only that it moved is checked.
      expect(updatedAt.getTime()).toBeGreaterThan(rider.updatedAt.getTime())
    }
  })

  test('the same status again leaves no row; Offline again still erases a position left behind', async () => {
    const { prisma } = database
    const rider = await addRider(prisma, { status: OFFLINE, position: VOLOS_POINT, currentLocationAt: new Date() })

    expect(await repository().changeStatus(rider.id, OFFLINE, RIDER)).toEqual({ changed: false, fromStatus: OFFLINE })

    expect(await repository().getCurrentLocation(rider.id)).toBeNull()
    expect(await prisma.courierStatusChange.count()).toBe(0)
  })

  test('a record that cannot be written takes the status back with it', async () => {
    const { prisma } = database
    const rider = await addRider(prisma, { status: ONLINE })

    // No such admin, so the row is refused.
    await expect(repository().changeStatus(rider.id, OFFLINE, ADMIN, 'nobody')).rejects.toThrow()

    expect(await statusOf(rider.id)).toBe(ONLINE)
    expect(await prisma.courierStatusChange.count()).toBe(0)
  })

  test('an unknown rider is refused', async () => {
    await expect(repository().changeStatus('nobody', OFFLINE, RIDER)).rejects.toThrow('Courier not found')
  })

  test('two changes at once run one after the other: the second reads what the first left, and is recorded later', async () => {
    const { prisma } = database
    const rider = await addRider(prisma, { status: ONLINE })
    let second: Promise<unknown> | undefined
    let finished = false
    let firstDoneAt = new Date(0)

    // The first change holds the rider's row until this function returns.
    await prisma.$transaction(async (tx) => {
      await tx.courier.update({ where: { id: rider.id }, data: { status: LAST_CALL } })
      second = repository()
        .changeStatus(rider.id, OFFLINE, RIDER)
        .finally(() => (finished = true))
      await waitForLockWaiter(prisma, () => finished)
      // Longer than a millisecond, so "later" can be told from "at its start".
      await new Promise((resolve) => setTimeout(resolve, 50))
      firstDoneAt = await postgresNow(tx)
    })

    expect(await second).toMatchObject({ changed: true, fromStatus: LAST_CALL })
    const row = await prisma.courierStatusChange.findFirstOrThrow()
    expect(row.fromStatus).toBe(LAST_CALL)
    expect(firstDoneAt.getTime()).toBeGreaterThan(0)
    expect(row.createdAt.getTime()).toBeGreaterThanOrEqual(firstDoneAt.getTime())
  })
})

// Spec 0051 (row 108 review): what an accept asks right after it took the offer.
describe('Row 351: whether a rider was deactivated meanwhile', () => {
  const database = freshDatabase()
  const repository = () => new CourierRepository(database.prisma)

  test('says so for a deactivated rider only', async () => {
    const deactivated = await addRider(database.prisma, { deactivatedAt: new Date() })
    const active = await addRider(database.prisma)

    expect(await repository().isDeactivatedWaitingForLock(deactivated.id)).toBe(true)
    expect(await repository().isDeactivatedWaitingForLock(active.id)).toBe(false)
    expect(await repository().isDeactivatedWaitingForLock('nobody')).toBe(false)
  })

  test('waits for a deactivation still under way, and reads its result', async () => {
    const { prisma } = database
    const rider = await addRider(prisma)
    let answer: Promise<boolean> | undefined
    let finished = false

    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "Courier" WHERE "id" = ${rider.id} FOR UPDATE`
      answer = repository()
        .isDeactivatedWaitingForLock(rider.id)
        .finally(() => (finished = true))
      await waitForLockWaiter(prisma, () => finished)
      await tx.courier.update({ where: { id: rider.id }, data: { deactivatedAt: new Date() } })
    })

    expect(await answer).toBe(true)
  })

  test('two accepts asking at once do not wait for each other', async () => {
    const { prisma } = database
    const rider = await addRider(prisma)

    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "Courier" WHERE "id" = ${rider.id} FOR SHARE`
      // Had it waited, it would wait for this very transaction, which ends after it: the test would time out.
      expect(await repository().isDeactivatedWaitingForLock(rider.id)).toBe(false)
    })
  })
})

// Row 261: a rider found by a name typed in the other script.
describe('Row 351: riders by name across scripts', () => {
  const database = freshDatabase()
  const search = (typed: string) =>
    new CourierRepository(database.prisma).findIdsByCrossScriptKey(crossScriptKey(foldSearchText(typed)))

  test.each([
    ['Σοφία', 'sofia'],
    ['Sofia', 'σοφια'],
    ['Χρήστος', 'Christos'],
    ['Γιάννης', 'giannis'],
    ['Κωνσταντίνος', 'Konstantinos'],
    ['Ευαγγελία', 'evangelia'],
    ['Μπάμπης', 'babis'],
    ['Φώτης', 'photis'],
  ])('a rider stored as %s is found by %s, and nobody else', async (firstName, typed) => {
    const rider = await addRider(database.prisma, { firstName, lastName: 'Α' })
    await addRider(database.prisma, { firstName: 'Zoe', lastName: 'Α' })

    expect(await search(typed)).toEqual([rider.id])
  })

  test('a phone keeps its repeated digits', async () => {
    const rider = await addRider(database.prisma, { phoneNumber: '+306911223344' })
    await addRider(database.prisma, { phoneNumber: '+306912340000' })

    expect(await search('911223344')).toEqual([rider.id])
    expect(await search('91234')).not.toContain(rider.id)
  })

  test.each(['%', '_', '\\'])('a typed %s is a plain character, not a pattern', async (typed) => {
    await addRider(database.prisma, { firstName: 'Nikos' })
    const rider = await addRider(database.prisma, { firstName: `Ni${typed}kos` })

    expect(await search(typed)).toEqual([rider.id])
  })
})

// Row 440: matching stays fast as orders pile up. Runs on a real Postgres so the indexes, query plans and every
// EnumDeliveryStatus branch of the busy/box rules are verified against the real database, never by comparing SQL text.
describe('Row 440: matching indexes, query plan and status-by-status busy rule', () => {
  const database = freshDatabase()
  const repository = () => new CourierRepository(database.prisma)
  const board = () => new DispatchBoardRepository(database.prisma)

  const ALL_DELIVERY_STATUSES: EnumDeliveryStatus[] = [
    EnumDeliveryStatus.CREATED,
    EnumDeliveryStatus.ASSIGNING_COURIER,
    EnumDeliveryStatus.ACCEPTED,
    EnumDeliveryStatus.DISPATCHED,
    EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION,
    EnumDeliveryStatus.PICKED_UP,
    EnumDeliveryStatus.ON_THE_WAY,
    EnumDeliveryStatus.COURIER_ARRIVED_AT_DROPOFF_LOCATION,
    EnumDeliveryStatus.DROPPED_OFF,
    EnumDeliveryStatus.CANCELED,
    EnumDeliveryStatus.FAILED,
  ]

  // Inserts many finished deliveries in one statement so Postgres statistics see finished orders as the vast majority.
  async function seedFinishedHistory(prisma: PrismaService, riderId: string, count: number) {
    const partnerId = (await addRestaurant(prisma)).id
    const locationId = (await addLocation(prisma)).id
    await prisma.$executeRaw`
      INSERT INTO "DeliveryQuote" ("id", "quoteRangeFrom", "quoteRangeTo", "baseFee", "distanceFee", "currency",
        "duration", "distance", "updatedAt", "pickupLocationId", "dropoffLocationId", "partnerId")
      SELECT 'hist-q-' || n, 350, 350, 250, 100, 'EUR', 10, 2, NOW(), ${locationId}, ${locationId}, ${partnerId}
      FROM generate_series(1, ${count}::int) AS n
    `
    await prisma.$executeRaw`
      INSERT INTO "Delivery" ("id", "pickupName", "pickupPhoneNumber", "pickupBusinessName", "dropoffName",
        "dropoffPhoneNumber", "dropoffNotes", "boxSize", "boxUnits", "currencyCode", "pickupLocationId",
        "dropoffLocationId", "partnerId", "deliveryQuoteId", "orderReference", "status", "courierId",
        "matchedCourierId", "createdAt", "updatedAt")
      SELECT 'hist-d-' || n, 'Kitchen', '+302421000000', 'Kitchen', 'Customer', '+306900000000',
        '', 'SMALL', 25, 'EUR', ${locationId}, ${locationId}, ${partnerId}, 'hist-q-' || n, 'H ' || n,
        'DROPPED_OFF'::"EnumDeliveryStatus", ${riderId}, ${riderId}, NOW(), NOW()
      FROM generate_series(1, ${count}::int) AS n
    `
    await prisma.$executeRawUnsafe('ANALYZE "Delivery"')
    await prisma.$executeRawUnsafe('ANALYZE "Courier"')
  }

  test('pg_indexes keeps Delivery_status_idx on status and has no index on matchedCourierId', async () => {
    const rows = await database.prisma.$queryRaw<Array<{ indexname: string; indexdef: string }>>`
      SELECT "indexname", "indexdef"
      FROM pg_indexes
      WHERE "schemaname" = 'public' AND "tablename" = 'Delivery'
      ORDER BY "indexname"
    `
    const byName = new Map(rows.map((row) => [row.indexname, row.indexdef]))

    expect(byName.get('Delivery_status_idx')).toContain('(status)')
    // Check index definitions rather than only the dropped name, so the same index under another name also fails.
    const matchedCourierIndexes = rows.filter((row) => /\bmatchedCourierId\b/i.test(row.indexdef))
    expect(matchedCourierIndexes).toEqual([])
  })

  interface ExplainPlanNode {
    'Relation Name'?: string
    'Index Name'?: string
    Plans?: ExplainPlanNode[]
    [key: string]: unknown
  }

  // Collects every node in a JSON EXPLAIN tree that scans `table` (or one of its indexes, since Postgres's
  // Bitmap Index Scan reports Index Name without Relation Name), stripping nested children so Courier filters stay separate.
  function nodesForTable(node: ExplainPlanNode, table: string): ExplainPlanNode[] {
    const matches = node['Relation Name'] === table || node['Index Name']?.startsWith(`${table}_`) === true
    const own = matches ? [{ ...node, Plans: undefined }] : []
    const children = (node.Plans ?? []).flatMap((child) => nodesForTable(child, table))
    return [...own, ...children]
  }

  // Runs a real CourierRepository method through a thin Proxy that records the exact Prisma.Sql sent to $queryRaw,
  // then asks Postgres for its EXPLAIN plan (text and JSON) with seqscan off — never a hand-copied query.
  async function explainRepositoryQuery(
    prisma: PrismaService,
    run: (repo: CourierRepository) => Promise<unknown>
  ): Promise<{ text: string; deliveryNodes: ExplainPlanNode[] }> {
    let captured: Prisma.Sql | undefined
    const capturingPrisma = new Proxy(prisma, {
      get(target, prop, receiver) {
        if (prop === '$queryRaw') {
          return (first: Prisma.Sql | TemplateStringsArray, ...rest: unknown[]) => {
            captured = Array.isArray(first) ? Prisma.sql(first as TemplateStringsArray, ...rest) : (first as Prisma.Sql)
            return target.$queryRaw(captured)
          }
        }
        const value = Reflect.get(target, prop, receiver)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })

    await run(new CourierRepository(capturingPrisma))
    if (!captured) throw new Error('Expected the repository method to send a raw SQL query')

    return prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('SET LOCAL enable_seqscan = off')
      const textRows = await tx.$queryRaw<Array<{ 'QUERY PLAN': string }>>(Prisma.sql`EXPLAIN ${captured}`)
      const jsonRows = await tx.$queryRaw<Array<{ 'QUERY PLAN': Array<{ Plan: ExplainPlanNode }> }>>(
        Prisma.sql`EXPLAIN (FORMAT JSON) ${captured}`
      )
      const rootPlan = jsonRows[0]?.['QUERY PLAN']?.[0]?.Plan
      if (!rootPlan) throw new Error('Postgres returned no JSON query plan')
      return {
        text: textRows.map((row) => row['QUERY PLAN']).join('\n'),
        deliveryNodes: nodesForTable(rootPlan, 'Delivery'),
      }
    })
  }

  test('the real query plans of the busy lookup, box lookup and findAddOnCandidates use Delivery_status_idx and never compare Delivery.status as text', async () => {
    const { prisma } = database
    const rider = await addFreeRider(prisma)
    await seedFinishedHistory(prisma, rider.id, 200)

    // Busy lookup: liveDeliveriesWhere directly (liveDeliveryCount) and correlated inside the matcher (findNearestAvailableCandidates).
    const liveCountPlan = await explainRepositoryQuery(prisma, (repo) => repo.liveDeliveryCount(rider.id))
    const nearestBusyPlan = await explainRepositoryQuery(prisma, (repo) =>
      repo.findNearestAvailableCandidates({ ...ORDER, boxUnits: undefined }, 10)
    )
    // Box lookup: all three branches of heldBoxDeliveriesWhere (heldBoxUnits).
    const boxPlan = await explainRepositoryQuery(prisma, (repo) => repo.heldBoxUnits(rider.id))
    // Add-on lookup: the LATERAL Delivery job filter plus liveDeliveryCountSql and boxRoomCondition.
    const addOnPlan = await explainRepositoryQuery(prisma, (repo) => repo.findAddOnCandidates(ORDER, 10))

    // Single-table Delivery queries must not cast status to text anywhere in their plan.
    expect(liveCountPlan.text).toContain('Delivery_status_idx')
    expect(liveCountPlan.text).not.toContain('(status)::text')
    expect(boxPlan.text).toContain('Delivery_status_idx')
    expect(boxPlan.text).not.toContain('(status)::text')

    // For every query (including multi-table joins where Courier.status is separate), every Delivery scan node
    // must use Delivery_status_idx and never compare Delivery.status as text.
    for (const { deliveryNodes } of [liveCountPlan, nearestBusyPlan, boxPlan, addOnPlan]) {
      expect(deliveryNodes.length).toBeGreaterThan(0)
      const serialized = JSON.stringify(deliveryNodes)
      expect(serialized).toContain('Delivery_status_idx')
      expect(serialized).not.toContain('(status)::text')
    }
  })

  test('gives the exact same ordered offers and counts with and without the status index', async () => {
    const { prisma } = database
    const joined = (day: number) => new Date(Date.UTC(2024, 0, day, 10, 0, 0))
    const nearFree = await addFreeRider(prisma, { position: kmFromPickup(0.5), createdAt: joined(5) })
    const midFree = await addFreeRider(prisma, { position: kmFromPickup(1.5), createdAt: joined(2) })
    const farFree = await addFreeRider(prisma, { position: kmFromPickup(2.5), createdAt: joined(1) })
    const busyJob = await addFreeRider(prisma, { position: kmFromPickup(0.2), createdAt: joined(3) })
    const busyOffer = await addFreeRider(prisma, { position: kmFromPickup(0.3), createdAt: joined(4) })
    const staleRider = await addFreeRider(prisma, {
      position: kmFromPickup(0.4),
      currentLocationAt: await minutesBeforePostgresNow(prisma, 15),
    })
    const returnFood = await addFreeRider(prisma, { position: kmFromPickup(2.0), createdAt: joined(6) })
    const addOnRider = await addFreeRider(prisma, { position: kmFromPickup(1.0), createdAt: joined(7) })

    await addDelivery(prisma, { courierId: busyJob.id, status: EnumDeliveryStatus.ON_THE_WAY, boxUnits: 30 })
    await addDelivery(prisma, {
      matchedCourierId: busyOffer.id,
      status: EnumDeliveryStatus.ASSIGNING_COURIER,
      boxUnits: 20,
    })
    await addReturnTrip(prisma, returnFood.id, { boxUnits: 60 })
    await addDelivery(prisma, { courierId: addOnRider.id, status: EnumDeliveryStatus.ACCEPTED, boxUnits: 25 })
    // Finished orders carrying matchedCourierId must not disturb any free rider.
    for (const rider of [nearFree, midFree, farFree]) {
      await addDelivery(prisma, {
        courierId: rider.id,
        matchedCourierId: rider.id,
        status: EnumDeliveryStatus.DROPPED_OFF,
        boxUnits: 40,
      })
    }

    const riders = [nearFree, midFree, farFree, busyJob, busyOffer, staleRider, returnFood, addOnRider]
    const askAll = async () => ({
      nearest: (await repository().findNearestAvailableCandidates(ORDER, 20)).map((one) => one.courierId),
      senior: (await repository().findMostSeniorAvailableCourier(ORDER))?.courier.id ?? null,
      addOns: (await repository().findAddOnCandidates(ORDER, 20)).map((one) => ({
        courierId: one.courierId,
        jobId: one.jobId,
      })),
      leftOut: await repository().countLeftOutForPosition(ORDER),
      held: await Promise.all(
        riders.map(async (rider) => ({
          id: rider.id,
          box: await repository().heldBoxUnits(rider.id),
          live: await repository().liveDeliveryCount(rider.id),
          held: await repository().heldDeliveryCount(rider.id),
        }))
      ),
      board: (await board().findWorkingCouriers(10))
        .map((one) => ({ id: one.id, busy: one.busy, reachable: one.reachable }))
        .sort((a, b) => a.id.localeCompare(b.id)),
    })

    const withIndex = await askAll()

    await prisma.$executeRawUnsafe('DROP INDEX "Delivery_status_idx"')

    const withoutIndex = await askAll()

    expect(withIndex.nearest).toEqual([nearFree.id, midFree.id, farFree.id])
    expect(withIndex.senior).toBe(farFree.id)
    expect(withIndex.leftOut).toBe(1)
    expect(withoutIndex).toEqual(withIndex)
  })

  test('covers every single value of EnumDeliveryStatus', () => {
    expect([...ALL_DELIVERY_STATUSES].sort()).toEqual([...Object.values(EnumDeliveryStatus)].sort())
  })

  describe('each EnumDeliveryStatus one by one, holding a delivery as courierId only', () => {
    test.each(ALL_DELIVERY_STATUSES)('%s', async (status) => {
      const { prisma } = database
      const expectedBusy = ON_A_JOB.includes(status)
      const rider = await addFreeRider(prisma)
      const staleRider = await addFreeRider(prisma, {
        currentLocationAt: await minutesBeforePostgresNow(prisma, 15),
      })

      // cancelledFromStatus is null so CANCELED/FAILED here represents a non-return-trip order.
      await addDelivery(prisma, { courierId: rider.id, matchedCourierId: null, status, boxUnits: 25 })
      await addDelivery(prisma, { courierId: staleRider.id, matchedCourierId: null, status, boxUnits: 25 })

      const nearest = await repository().findNearestAvailableCandidates(ORDER, 10)
      const senior = await repository().findMostSeniorAvailableCourier(ORDER)
      const leftOut = await repository().countLeftOutForPosition(ORDER)
      const boxUnits = await repository().heldBoxUnits(rider.id)
      const liveCount = await repository().liveDeliveryCount(rider.id)
      const boardRow = (await board().findWorkingCouriers(10)).find((one) => one.id === rider.id)

      expect(nearest.map((one) => one.courierId)).toEqual(expectedBusy ? [] : [rider.id])
      expect(senior?.courier.id ?? null).toBe(expectedBusy ? null : rider.id)
      expect(leftOut).toBe(expectedBusy ? 0 : 1)
      expect(boxUnits).toBe(expectedBusy ? 25 : 0)
      expect(liveCount).toBe(expectedBusy ? 1 : 0)
      expect(boardRow?.busy).toBe(expectedBusy)
    })
  })

  describe('each EnumDeliveryStatus one by one, delivery only offered as matchedCourierId', () => {
    test.each(ALL_DELIVERY_STATUSES)('%s', async (status) => {
      const { prisma } = database
      const expectedBusy = status === EnumDeliveryStatus.ASSIGNING_COURIER
      const rider = await addFreeRider(prisma)
      const staleRider = await addFreeRider(prisma, {
        currentLocationAt: await minutesBeforePostgresNow(prisma, 15),
      })

      await addDelivery(prisma, { courierId: null, matchedCourierId: rider.id, status, boxUnits: 25 })
      await addDelivery(prisma, { courierId: null, matchedCourierId: staleRider.id, status, boxUnits: 25 })

      const nearest = await repository().findNearestAvailableCandidates(ORDER, 10)
      const senior = await repository().findMostSeniorAvailableCourier(ORDER)
      const leftOut = await repository().countLeftOutForPosition(ORDER)
      const boxUnits = await repository().heldBoxUnits(rider.id)
      const liveCount = await repository().liveDeliveryCount(rider.id)
      const boardRow = (await board().findWorkingCouriers(10)).find((one) => one.id === rider.id)

      expect(nearest.map((one) => one.courierId)).toEqual(expectedBusy ? [] : [rider.id])
      expect(senior?.courier.id ?? null).toBe(expectedBusy ? null : rider.id)
      expect(leftOut).toBe(expectedBusy ? 0 : 1)
      expect(boxUnits).toBe(expectedBusy ? 25 : 0)
      expect(liveCount).toBe(expectedBusy ? 1 : 0)
      expect(boardRow?.busy).toBe(expectedBusy)
    })
  })

  test('all statuses side by side: nearest, most senior, left out, box units and board busy all match the rule', async () => {
    const { prisma } = database
    const heldRiders: Array<{ status: EnumDeliveryStatus; id: string; busy: boolean }> = []
    const offeredRiders: Array<{ status: EnumDeliveryStatus; id: string; busy: boolean }> = []

    // One fresh rider per status as courierId and one per status as matchedCourierId, at strictly increasing distances
    // and strictly increasing join times so nearest and most senior have deterministic expected winners.
    for (let index = 0; index < ALL_DELIVERY_STATUSES.length; index++) {
      const status = ALL_DELIVERY_STATUSES[index]!
      const heldRider = await addFreeRider(prisma, {
        position: kmFromPickup(0.1 + index * 0.1),
        createdAt: new Date(Date.UTC(2024, 0, 1 + index)),
      })
      await addDelivery(prisma, { courierId: heldRider.id, matchedCourierId: null, status, boxUnits: 20 })
      heldRiders.push({ status, id: heldRider.id, busy: ON_A_JOB.includes(status) })

      const offeredRider = await addFreeRider(prisma, {
        position: kmFromPickup(2.0 + index * 0.1),
        createdAt: new Date(Date.UTC(2024, 1, 1 + index)),
      })
      await addDelivery(prisma, { courierId: null, matchedCourierId: offeredRider.id, status, boxUnits: 20 })
      offeredRiders.push({ status, id: offeredRider.id, busy: status === EnumDeliveryStatus.ASSIGNING_COURIER })

      // Stale-position counterparts to verify countLeftOutForPosition across every status at once.
      const staleHeld = await addFreeRider(prisma, {
        position: kmFromPickup(0.1),
        currentLocationAt: await minutesBeforePostgresNow(prisma, 15),
      })
      await addDelivery(prisma, { courierId: staleHeld.id, matchedCourierId: null, status, boxUnits: 20 })
      const staleOffered = await addFreeRider(prisma, {
        position: kmFromPickup(0.1),
        currentLocationAt: await minutesBeforePostgresNow(prisma, 15),
      })
      await addDelivery(prisma, { courierId: null, matchedCourierId: staleOffered.id, status, boxUnits: 20 })
    }

    const expectedFreeFresh = [...heldRiders, ...offeredRiders].filter((one) => !one.busy).map((one) => one.id)
    const nearest = await repository().findNearestAvailableCandidates(ORDER, 50)
    const senior = await repository().findMostSeniorAvailableCourier(ORDER)
    const leftOut = await repository().countLeftOutForPosition(ORDER)
    const boardRows = new Map((await board().findWorkingCouriers(10)).map((one) => [one.id, one]))

    // 5 free held statuses (CREATED, ASSIGNING_COURIER, DROPPED_OFF, CANCELED, FAILED) + 10 free offered statuses = 15.
    expect(expectedFreeFresh).toHaveLength(15)
    expect(nearest.map((one) => one.courierId)).toEqual(expectedFreeFresh)
    expect(senior?.courier.id).toBe(heldRiders[0]!.id) // CREATED joined first and is free.
    expect(leftOut).toBe(15)

    for (const rider of [...heldRiders, ...offeredRiders]) {
      expect(await repository().heldBoxUnits(rider.id)).toBe(rider.busy ? 20 : 0)
      expect(boardRows.get(rider.id)?.busy).toBe(rider.busy)
    }
  })

  test.each([EnumDeliveryStatus.DROPPED_OFF, EnumDeliveryStatus.CANCELED, EnumDeliveryStatus.FAILED])(
    'a finished %s order that still carries matchedCourierId never makes a rider busy',
    async (status) => {
      const { prisma } = database
      const withBothIds = await addFreeRider(prisma, { position: kmFromPickup(0.5) })
      const withMatchedOnly = await addFreeRider(prisma, { position: kmFromPickup(1.0) })
      await addDelivery(prisma, { courierId: withBothIds.id, matchedCourierId: withBothIds.id, status, boxUnits: 30 })
      await addDelivery(prisma, { courierId: null, matchedCourierId: withMatchedOnly.id, status, boxUnits: 30 })

      const nearest = await repository().findNearestAvailableCandidates(ORDER, 10)
      const boardRows = new Map((await board().findWorkingCouriers(10)).map((one) => [one.id, one]))

      expect(nearest.map((one) => one.courierId)).toEqual([withBothIds.id, withMatchedOnly.id])
      expect(await repository().heldBoxUnits(withBothIds.id)).toBe(0)
      expect(await repository().heldBoxUnits(withMatchedOnly.id)).toBe(0)
      expect(await repository().liveDeliveryCount(withBothIds.id)).toBe(0)
      expect(await repository().liveDeliveryCount(withMatchedOnly.id)).toBe(0)
      expect(boardRows.get(withBothIds.id)?.busy).toBe(false)
      expect(boardRows.get(withMatchedOnly.id)?.busy).toBe(false)
    }
  )
})

import { EnumCourierStatus, EnumDeliveryStatus } from '@prisma/types'
import { DISPATCH_MAP_POSITION_MAX_AGE_MINUTES } from 'src/constants'
import { PrismaService } from 'src/services/prisma/prisma.service'
import { freshDatabase } from '../test-database.spec'
import { addDelivery, addRider, addSos } from '../test-rows.spec'
import { DispatchBoardRepository } from './dispatch-board.repository'

// Row 440 & spec 0080: DispatchBoardRepository.findWorkingCouriers runs its raw SQL on a real Postgres, checking the
// shared busy rule (jobs, open offers, active SOS) alongside map position freshness and reachability.
const VOLOS_POINT = { latitude: 39.36, longitude: 22.94 }
const MINUTE_MS = 60 * 1000

const ON_A_JOB: EnumDeliveryStatus[] = [
  EnumDeliveryStatus.ACCEPTED,
  EnumDeliveryStatus.DISPATCHED,
  EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION,
  EnumDeliveryStatus.PICKED_UP,
  EnumDeliveryStatus.ON_THE_WAY,
  EnumDeliveryStatus.COURIER_ARRIVED_AT_DROPOFF_LOCATION,
]

async function minutesBeforePostgresNow(prisma: PrismaService, minutes: number): Promise<Date> {
  const [row] = await prisma.$queryRaw<Array<{ now: Date }>>`
    SELECT (clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3) AS "now"
  `
  if (!row) throw new Error('Postgres gave no time')
  return new Date(row.now.getTime() - minutes * MINUTE_MS)
}

describe('DispatchBoardRepository.findWorkingCouriers on a real Postgres (row 440)', () => {
  const database = freshDatabase()
  const board = () => new DispatchBoardRepository(database.prisma)

  async function addWorkingRider(
    overrides: NonNullable<Parameters<typeof addRider>[1]> = {}
  ) {
    return addRider(database.prisma, {
      firstName: 'Eleni',
      lastName: 'Nikou',
      status: EnumCourierStatus.ONLINE,
      position: VOLOS_POINT,
      currentLocationAt: await minutesBeforePostgresNow(database.prisma, 1),
      ...overrides,
    })
  }

  test.each(ON_A_JOB)('busy is true for a rider on an ongoing job (%s)', async (status) => {
    const rider = await addWorkingRider()
    await addDelivery(database.prisma, { courierId: rider.id, status })

    const [row] = await board().findWorkingCouriers(10)

    expect(row).toMatchObject({ id: rider.id, name: 'Eleni Nikou', status: EnumCourierStatus.ONLINE, busy: true })
  })

  test('busy is true for an open offer and for a just-taken offer still in ASSIGNING_COURIER', async () => {
    const openOfferRider = await addWorkingRider({ firstName: 'Open', lastName: 'Offer' })
    const takenOfferRider = await addWorkingRider({ firstName: 'Taken', lastName: 'Offer' })

    await addDelivery(database.prisma, {
      matchedCourierId: openOfferRider.id,
      courierId: null,
      status: EnumDeliveryStatus.ASSIGNING_COURIER,
    })
    await addDelivery(database.prisma, {
      matchedCourierId: takenOfferRider.id,
      courierId: takenOfferRider.id,
      status: EnumDeliveryStatus.ASSIGNING_COURIER,
    })

    const rows = new Map((await board().findWorkingCouriers(10)).map((one) => [one.id, one]))

    expect(rows.get(openOfferRider.id)?.busy).toBe(true)
    expect(rows.get(takenOfferRider.id)?.busy).toBe(true)
  })

  test('busy is true for an active SOS and false once the SOS is safe, false alarm or closed', async () => {
    const activeSos = await addWorkingRider()
    const safeSos = await addWorkingRider()
    const falseAlarmSos = await addWorkingRider()
    const closedSos = await addWorkingRider()

    await addSos(database.prisma, { courierId: activeSos.id })
    await addSos(database.prisma, { courierId: safeSos.id, safeAt: new Date() })
    await addSos(database.prisma, { courierId: falseAlarmSos.id, falseAlarmAt: new Date() })
    await addSos(database.prisma, { courierId: closedSos.id, closedAt: new Date() })

    const rows = new Map((await board().findWorkingCouriers(10)).map((one) => [one.id, one]))

    expect(rows.get(activeSos.id)?.busy).toBe(true)
    expect(rows.get(safeSos.id)?.busy).toBe(false)
    expect(rows.get(falseAlarmSos.id)?.busy).toBe(false)
    expect(rows.get(closedSos.id)?.busy).toBe(false)
  })

  test.each([EnumDeliveryStatus.DROPPED_OFF, EnumDeliveryStatus.CANCELED, EnumDeliveryStatus.FAILED])(
    'busy is false for a finished %s order that still carries matchedCourierId',
    async (status) => {
      const withMatchedOnly = await addWorkingRider()
      const withMatchedAndCourier = await addWorkingRider()

      await addDelivery(database.prisma, { matchedCourierId: withMatchedOnly.id, courierId: null, status })
      await addDelivery(database.prisma, {
        matchedCourierId: withMatchedAndCourier.id,
        courierId: withMatchedAndCourier.id,
        status,
      })

      const rows = new Map((await board().findWorkingCouriers(10)).map((one) => [one.id, one]))

      expect(rows.get(withMatchedOnly.id)?.busy).toBe(false)
      expect(rows.get(withMatchedAndCourier.id)?.busy).toBe(false)
    }
  )

  test("busy is false for a free rider, an offer another rider took, or another rider's work and SOS", async () => {
    const freeRider = await addWorkingRider()
    const otherRider = await addWorkingRider()

    // Offer originally sent to freeRider, but otherRider already took it.
    await addDelivery(database.prisma, {
      matchedCourierId: freeRider.id,
      courierId: otherRider.id,
      status: EnumDeliveryStatus.ASSIGNING_COURIER,
    })
    await addDelivery(database.prisma, { courierId: otherRider.id, status: EnumDeliveryStatus.PICKED_UP })
    await addSos(database.prisma, { courierId: otherRider.id })

    const rows = new Map((await board().findWorkingCouriers(10)).map((one) => [one.id, one]))

    expect(rows.get(freeRider.id)?.busy).toBe(false)
    expect(rows.get(otherRider.id)?.busy).toBe(true)
  })

  test('lists ONLINE and LAST_CALL riders only, with map coordinates and reachability by position age', async () => {
    const { prisma } = database
    const freshOnline = await addWorkingRider({
      status: EnumCourierStatus.ONLINE,
      currentLocationAt: await minutesBeforePostgresNow(prisma, 1),
    })
    const staleLastCall = await addWorkingRider({
      status: EnumCourierStatus.LAST_CALL,
      currentLocationAt: await minutesBeforePostgresNow(prisma, DISPATCH_MAP_POSITION_MAX_AGE_MINUTES + 5),
    })
    const deactivated = await addWorkingRider({
      status: EnumCourierStatus.ONLINE,
      deactivatedAt: new Date(),
    })
    await addWorkingRider({ status: EnumCourierStatus.OFFLINE })

    const rows = new Map((await board().findWorkingCouriers(10)).map((one) => [one.id, one]))

    expect(rows.size).toBe(3)
    expect(rows.get(freshOnline.id)).toMatchObject({
      busy: false,
      reachable: true,
      latitude: VOLOS_POINT.latitude,
      longitude: VOLOS_POINT.longitude,
    })
    expect(rows.get(staleLastCall.id)).toMatchObject({
      status: EnumCourierStatus.LAST_CALL,
      busy: false,
      reachable: false,
      latitude: null,
      longitude: null,
    })
    expect(rows.get(deactivated.id)?.reachable).toBe(false)

    // With positionMaxAgeMinutes = 0 (age limit off), a rider with an old position is still reachable for matching.
    const rowsAgeOff = new Map((await board().findWorkingCouriers(0)).map((one) => [one.id, one]))
    expect(rowsAgeOff.get(staleLastCall.id)?.reachable).toBe(true)
  })
})

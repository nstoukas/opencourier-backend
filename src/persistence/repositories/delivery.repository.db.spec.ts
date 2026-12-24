import { EnumDeliveryStatus } from '@prisma/types'
import { freshDatabase } from '../test-database.spec'
import { addDelivery, addRider, NOW } from '../test-rows.spec'
import { DeliveryRepository } from './delivery.repository'

// Row 367: the automatic matchers offer only to a rider busy with nothing, but they read that before they write. Two
// matchings at once could both read the rider as free, so the claim asks again under the rider's row lock. Only a real
// Postgres has that lock and runs that count.
describe('DeliveryRepository.claimOfferWithinBox with freeRiderOnly on a real Postgres (row 367)', () => {
  const database = freshDatabase()

  const waitingOrder = () => addDelivery(database.prisma, { status: EnumDeliveryStatus.ASSIGNING_COURIER })

  // The claim as the offer step makes it: only while nobody is offered or holds the order.
  function claim(deliveryId: string, riderId: string, freeRiderOnly: boolean) {
    return new DeliveryRepository(database.prisma).claimOfferWithinBox(
      deliveryId,
      riderId,
      { status: EnumDeliveryStatus.ASSIGNING_COURIER, matchedCourierId: null, courierId: null },
      { matchedCourierId: riderId, offeredAt: NOW },
      freeRiderOnly
    )
  }

  const offeredTo = async (riderId: string) =>
    (await database.prisma.delivery.findMany({ where: { matchedCourierId: riderId } })).map((row) => row.id)

  // Both claims are started while this test holds the rider's row, and released only once both wait for it, so they
  // really are in flight together and not one after the other by luck.
  async function claimBothAtOnce(riderId: string, deliveryIds: string[], freeRiderOnly: boolean) {
    const { prisma } = database
    let claims: Array<ReturnType<typeof claim>> = []
    await prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "Courier" WHERE "id" = ${riderId} FOR UPDATE`
        claims = deliveryIds.map((id) => claim(id, riderId, freeRiderOnly))
        let waiting = 0
        for (let tries = 0; waiting < deliveryIds.length; tries++) {
          if (tries === 500) throw new Error(`Only ${waiting} claims waited for the rider's row`)
          const rows = await prisma.$queryRaw<Array<{ waiting: number }>>`
            SELECT count(DISTINCT l.pid)::int AS waiting
            FROM pg_locks l
            JOIN pg_stat_activity a ON a.pid = l.pid
            WHERE NOT l.granted AND a.datname = current_database()
          `
          waiting = rows[0]?.waiting ?? 0
          await new Promise((resolve) => setTimeout(resolve, 5))
        }
      },
      { timeout: 20000 }
    )
    return Promise.all(claims)
  }

  test('two orders claimed for one free rider at the same moment: one lands, the other answers RIDER_BUSY', async () => {
    const rider = await addRider(database.prisma)
    const orders = [await waitingOrder(), await waitingOrder()]

    const outcomes = await claimBothAtOnce(
      rider.id,
      orders.map((order) => order.id),
      true
    )

    expect([...outcomes].sort()).toEqual(['CLAIMED', 'RIDER_BUSY'])
    expect(await offeredTo(rider.id)).toEqual([orders[outcomes.indexOf('CLAIMED')]!.id])
  })

  // What the flag is for: without it the limit is two held, so both land.
  test('with the flag off both land', async () => {
    const rider = await addRider(database.prisma)
    const orders = [await waitingOrder(), await waitingOrder()]

    const outcomes = await claimBothAtOnce(
      rider.id,
      orders.map((order) => order.id),
      false
    )

    expect(outcomes).toEqual(['CLAIMED', 'CLAIMED'])
    expect(await offeredTo(rider.id)).toHaveLength(2)
  })

  test.each<
    [string, (riderId: string) => { courierId?: string; matchedCourierId?: string; status: EnumDeliveryStatus }]
  >([
    ['a job', (id) => ({ courierId: id, matchedCourierId: id, status: EnumDeliveryStatus.ACCEPTED })],
    ['an open offer', (id) => ({ matchedCourierId: id, status: EnumDeliveryStatus.ASSIGNING_COURIER })],
    [
      'a taken offer not yet ACCEPTED',
      (id) => ({ courierId: id, matchedCourierId: id, status: EnumDeliveryStatus.ASSIGNING_COURIER }),
    ],
  ])('a rider with %s answers RIDER_BUSY and nothing is written', async (_what, held) => {
    const rider = await addRider(database.prisma)
    await addDelivery(database.prisma, held(rider.id))
    const order = await waitingOrder()

    expect(await claim(order.id, rider.id, true)).toBe('RIDER_BUSY')

    const after = await database.prisma.delivery.findUniqueOrThrow({ where: { id: order.id } })
    expect(after.matchedCourierId).toBeNull()
    expect(after.offeredAt).toBeNull()
  })

  test("a free rider is claimed for: a finished job and another rider's work don't count", async () => {
    const rider = await addRider(database.prisma)
    const other = await addRider(database.prisma)
    await addDelivery(database.prisma, { courierId: rider.id, status: EnumDeliveryStatus.DROPPED_OFF })
    await addDelivery(database.prisma, { courierId: other.id, status: EnumDeliveryStatus.ACCEPTED })
    const order = await waitingOrder()

    expect(await claim(order.id, rider.id, true)).toBe('CLAIMED')
    expect(await offeredTo(rider.id)).toContain(order.id)
  })

  test('an order already offered to this rider is not counted against itself', async () => {
    const rider = await addRider(database.prisma)
    const order = await addDelivery(database.prisma, {
      status: EnumDeliveryStatus.ASSIGNING_COURIER,
      matchedCourierId: rider.id,
    })

    const outcome = await new DeliveryRepository(database.prisma).claimOfferWithinBox(
      order.id,
      rider.id,
      { status: EnumDeliveryStatus.ASSIGNING_COURIER, matchedCourierId: rider.id, courierId: null },
      { offeredAt: NOW },
      true
    )

    expect(outcome).toBe('CLAIMED')
  })
})

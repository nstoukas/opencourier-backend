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

// Row 440: claim limits (third delivery and full box) run against a real Postgres using the updated deliveryStatusIn SQL.
describe('DeliveryRepository claim limits on a real Postgres (row 440)', () => {
  const database = freshDatabase()
  const repository = () => new DeliveryRepository(database.prisma)

  const waitingOrder = (boxUnits = 25) =>
    addDelivery(database.prisma, { status: EnumDeliveryStatus.ASSIGNING_COURIER, boxUnits })

  const claimWhere = {
    status: EnumDeliveryStatus.ASSIGNING_COURIER,
    matchedCourierId: null,
    courierId: null,
  }

  test.each<
    [
      string,
      (riderId: string) => Array<{ courierId?: string | null; matchedCourierId?: string | null; status: EnumDeliveryStatus }>
    ]
  >([
    [
      'two ongoing jobs',
      (id) => [
        { courierId: id, matchedCourierId: id, status: EnumDeliveryStatus.ACCEPTED },
        { courierId: id, matchedCourierId: id, status: EnumDeliveryStatus.PICKED_UP },
      ],
    ],
    [
      'one ongoing job and one open offer',
      (id) => [
        { courierId: id, matchedCourierId: id, status: EnumDeliveryStatus.ON_THE_WAY },
        { courierId: null, matchedCourierId: id, status: EnumDeliveryStatus.ASSIGNING_COURIER },
      ],
    ],
    [
      'two open offers',
      (id) => [
        { courierId: null, matchedCourierId: id, status: EnumDeliveryStatus.ASSIGNING_COURIER },
        { courierId: null, matchedCourierId: id, status: EnumDeliveryStatus.ASSIGNING_COURIER },
      ],
    ],
    [
      'one ongoing job and one taken offer not yet ACCEPTED',
      (id) => [
        { courierId: id, matchedCourierId: id, status: EnumDeliveryStatus.DISPATCHED },
        { courierId: id, matchedCourierId: id, status: EnumDeliveryStatus.ASSIGNING_COURIER },
      ],
    ],
  ])('refuses a third delivery with TWO_HELD when the rider holds %s, and writes nothing', async (_what, held) => {
    const rider = await addRider(database.prisma)
    for (const delivery of held(rider.id)) {
      await addDelivery(database.prisma, { ...delivery, boxUnits: 10 })
    }
    const third = await waitingOrder(10)

    const outcome = await repository().claimOfferWithinBox(
      third.id,
      rider.id,
      claimWhere,
      { matchedCourierId: rider.id, offeredAt: NOW },
      false
    )
    // Even an admin override (allowOverCapacity: true) cannot bypass the limit of two live deliveries.
    const adminAttempt = await repository().claimForRiderWithinBox(
      third.id,
      rider.id,
      claimWhere,
      { matchedCourierId: rider.id, offeredAt: NOW },
      true
    )

    expect(outcome).toBe('TWO_HELD')
    expect(adminAttempt.outcome).toBe('TWO_HELD')
    const after = await database.prisma.delivery.findUniqueOrThrow({ where: { id: third.id } })
    expect(after.matchedCourierId).toBeNull()
    expect(after.offeredAt).toBeNull()
  })

  test('refuses a delivery with BOX_FULL when held box units plus the order exceed 100, and writes nothing', async () => {
    const rider = await addRider(database.prisma)
    await addDelivery(database.prisma, {
      courierId: rider.id,
      matchedCourierId: rider.id,
      status: EnumDeliveryStatus.PICKED_UP,
      boxUnits: 60,
    })
    const tooBig = await waitingOrder(41)

    const result = await repository().claimForRiderWithinBox(
      tooBig.id,
      rider.id,
      claimWhere,
      { matchedCourierId: rider.id, offeredAt: NOW },
      false
    )

    expect(result).toEqual({ outcome: 'BOX_FULL', heldUnits: 60, deliveryUnits: 41 })
    const after = await database.prisma.delivery.findUniqueOrThrow({ where: { id: tooBig.id } })
    expect(after.matchedCourierId).toBeNull()
    expect(after.offeredAt).toBeNull()
  })

  test('counts open-offer box units and return-trip food toward BOX_FULL, and allows exactly 100 units', async () => {
    const { prisma } = database
    const riderWithOffer = await addRider(prisma)
    await addDelivery(prisma, {
      matchedCourierId: riderWithOffer.id,
      courierId: null,
      status: EnumDeliveryStatus.ASSIGNING_COURIER,
      boxUnits: 60,
    })
    const exactFit = await waitingOrder(40)
    const oneTooMany = await waitingOrder(41)

    expect(
      await repository().claimOfferWithinBox(
        oneTooMany.id,
        riderWithOffer.id,
        claimWhere,
        { matchedCourierId: riderWithOffer.id, offeredAt: NOW },
        false
      )
    ).toBe('BOX_FULL')

    expect(
      await repository().claimOfferWithinBox(
        exactFit.id,
        riderWithOffer.id,
        claimWhere,
        { matchedCourierId: riderWithOffer.id, offeredAt: NOW },
        false
      )
    ).toBe('CLAIMED')

    // Return-trip food (cancelled after pickup with no food outcome yet) also fills the box.
    const riderReturningFood = await addRider(prisma)
    await addDelivery(prisma, {
      courierId: riderReturningFood.id,
      status: EnumDeliveryStatus.CANCELED,
      cancelledFromStatus: EnumDeliveryStatus.PICKED_UP,
      cancelledAt: new Date(),
      foodOutcome: null,
      boxUnits: 70,
    })
    const overBox = await waitingOrder(35)

    const result = await repository().claimForRiderWithinBox(
      overBox.id,
      riderReturningFood.id,
      claimWhere,
      { matchedCourierId: riderReturningFood.id, offeredAt: NOW },
      false
    )
    expect(result).toEqual({ outcome: 'BOX_FULL', heldUnits: 70, deliveryUnits: 35 })

    // Admin override (allowOverCapacity: true) claims past 100 units and reports the locked totals.
    const override = await repository().claimForRiderWithinBox(
      overBox.id,
      riderReturningFood.id,
      claimWhere,
      { matchedCourierId: riderReturningFood.id, offeredAt: NOW },
      true
    )
    expect(override).toEqual({ outcome: 'CLAIMED', heldUnits: 70, deliveryUnits: 35 })
  })

  test('finished orders with matchedCourierId set do not count toward TWO_HELD or BOX_FULL', async () => {
    const rider = await addRider(database.prisma)
    for (const status of [EnumDeliveryStatus.DROPPED_OFF, EnumDeliveryStatus.CANCELED, EnumDeliveryStatus.FAILED]) {
      await addDelivery(database.prisma, {
        courierId: rider.id,
        matchedCourierId: rider.id,
        status,
        boxUnits: 80,
      })
    }
    const next = await waitingOrder(50)

    const outcome = await repository().claimOfferWithinBox(
      next.id,
      rider.id,
      claimWhere,
      { matchedCourierId: rider.id, offeredAt: NOW },
      false
    )

    expect(outcome).toBe('CLAIMED')
  })

  test('claimStackWithinBox enforces both TWO_HELD and BOX_FULL on a real Postgres', async () => {
    const { prisma } = database
    const busyRider = await addRider(prisma)
    await addDelivery(prisma, { courierId: busyRider.id, status: EnumDeliveryStatus.ACCEPTED, boxUnits: 10 })
    const first = await waitingOrder(20)
    const second = await waitingOrder(20)

    expect(
      await repository().claimStackWithinBox(
        busyRider.id,
        { deliveryId: first.id, data: { matchedCourierId: busyRider.id, offeredAt: NOW } },
        { deliveryId: second.id, data: { matchedCourierId: busyRider.id, offeredAt: NOW } }
      )
    ).toBe('TWO_HELD')

    const freeRider = await addRider(prisma)
    const heavyA = await waitingOrder(60)
    const heavyB = await waitingOrder(41)

    expect(
      await repository().claimStackWithinBox(
        freeRider.id,
        { deliveryId: heavyA.id, data: { matchedCourierId: freeRider.id, offeredAt: NOW } },
        { deliveryId: heavyB.id, data: { matchedCourierId: freeRider.id, offeredAt: NOW } }
      )
    ).toBe('BOX_FULL')

    expect(
      await repository().claimStackWithinBox(
        freeRider.id,
        { deliveryId: first.id, data: { matchedCourierId: freeRider.id, offeredAt: NOW } },
        { deliveryId: second.id, data: { matchedCourierId: freeRider.id, offeredAt: NOW } }
      )
    ).toBe('CLAIMED')
  })
})

import { EnumDeliveryEventType } from '@prisma/types'
import { freshDatabase } from '../test-database.spec'
import { addDelivery, addEvent, minutesAgo } from '../test-rows.spec'
import { DeliveryEventRepository } from './delivery-event.repository'

// Spec 0081 (AC-5, AC-7): DeliveryEventRepository.findLatestSuccessfulOccurredAt on a real Postgres.
// Proves it returns the occurredAt of the newest successful row (never a failed row) and null when none matches.
describe('DeliveryEventRepository.findLatestSuccessfulOccurredAt on a real Postgres (Spec 0081)', () => {
  const database = freshDatabase()

  test('returns the occurredAt of the newest successful matching row, distinct from its createdAt', async () => {
    const { prisma } = database
    const repo = new DeliveryEventRepository(prisma)
    const delivery = await addDelivery(prisma)

    const earlierOccurred = minutesAgo(50)
    const newerOccurred = minutesAgo(35)

    // Older successful CANCELED event
    await addEvent(prisma, {
      deliveryId: delivery.id,
      type: EnumDeliveryEventType.CANCELED,
      transitionSuccessful: true,
      occurredAt: earlierOccurred,
      createdAt: minutesAgo(45),
    })
    // Newer successful CANCELED event whose occurredAt is distinct from its createdAt
    await addEvent(prisma, {
      deliveryId: delivery.id,
      type: EnumDeliveryEventType.CANCELED,
      transitionSuccessful: true,
      occurredAt: newerOccurred,
      createdAt: minutesAgo(20),
    })

    const result = await repo.findLatestSuccessfulOccurredAt(delivery.id, [EnumDeliveryEventType.CANCELED])
    expect(result).toEqual(newerOccurred)
  })

  test('never returns a failed row (transitionSuccessful: false), even when newer than a successful row', async () => {
    const { prisma } = database
    const repo = new DeliveryEventRepository(prisma)
    const delivery = await addDelivery(prisma)

    const successfulOccurred = minutesAgo(40)
    const failedOccurred = minutesAgo(5)

    await addEvent(prisma, {
      deliveryId: delivery.id,
      type: EnumDeliveryEventType.CANCELED,
      transitionSuccessful: true,
      occurredAt: successfulOccurred,
      createdAt: minutesAgo(30),
    })
    // A newer failed row of the same type must be ignored.
    await addEvent(prisma, {
      deliveryId: delivery.id,
      type: EnumDeliveryEventType.CANCELED,
      transitionSuccessful: false,
      occurredAt: failedOccurred,
      createdAt: minutesAgo(2),
    })

    const result = await repo.findLatestSuccessfulOccurredAt(delivery.id, [EnumDeliveryEventType.CANCELED])
    expect(result).toEqual(successfulOccurred)
  })

  test('returns null when only failed rows exist for the delivery and types', async () => {
    const { prisma } = database
    const repo = new DeliveryEventRepository(prisma)
    const delivery = await addDelivery(prisma)

    await addEvent(prisma, {
      deliveryId: delivery.id,
      type: EnumDeliveryEventType.FOOD_NOT_RETURNED,
      transitionSuccessful: false,
      occurredAt: minutesAgo(10),
      createdAt: minutesAgo(10),
    })

    const result = await repo.findLatestSuccessfulOccurredAt(delivery.id, [
      EnumDeliveryEventType.FOOD_RETURNED,
      EnumDeliveryEventType.FOOD_NOT_RETURNED,
    ])
    expect(result).toBeNull()
  })

  test('matches across multiple types, ignores other types and other deliveries, and returns null with none', async () => {
    const { prisma } = database
    const repo = new DeliveryEventRepository(prisma)
    const delivery = await addDelivery(prisma)
    const otherDelivery = await addDelivery(prisma)

    // No events yet -> null
    expect(
      await repo.findLatestSuccessfulOccurredAt(delivery.id, [
        EnumDeliveryEventType.FOOD_RETURNED,
        EnumDeliveryEventType.FOOD_NOT_RETURNED,
      ])
    ).toBeNull()

    // An event on another delivery and a non-matching type on this delivery must not match.
    await addEvent(prisma, {
      deliveryId: otherDelivery.id,
      type: EnumDeliveryEventType.FOOD_RETURNED,
      transitionSuccessful: true,
      occurredAt: minutesAgo(1),
      createdAt: minutesAgo(1),
    })
    await addEvent(prisma, {
      deliveryId: delivery.id,
      type: EnumDeliveryEventType.PICKED_UP,
      transitionSuccessful: true,
      occurredAt: minutesAgo(2),
      createdAt: minutesAgo(2),
    })

    expect(
      await repo.findLatestSuccessfulOccurredAt(delivery.id, [
        EnumDeliveryEventType.FOOD_RETURNED,
        EnumDeliveryEventType.FOOD_NOT_RETURNED,
      ])
    ).toBeNull()

    // Add both FOOD_NOT_RETURNED (older) and FOOD_RETURNED (newer) on this delivery; newest successful wins.
    const firstFoodOccurred = minutesAgo(25)
    const secondFoodOccurred = minutesAgo(15)
    await addEvent(prisma, {
      deliveryId: delivery.id,
      type: EnumDeliveryEventType.FOOD_NOT_RETURNED,
      transitionSuccessful: true,
      occurredAt: firstFoodOccurred,
      createdAt: minutesAgo(20),
    })
    await addEvent(prisma, {
      deliveryId: delivery.id,
      type: EnumDeliveryEventType.FOOD_RETURNED,
      transitionSuccessful: true,
      occurredAt: secondFoodOccurred,
      createdAt: minutesAgo(10),
    })

    const result = await repo.findLatestSuccessfulOccurredAt(delivery.id, [
      EnumDeliveryEventType.FOOD_RETURNED,
      EnumDeliveryEventType.FOOD_NOT_RETURNED,
    ])
    expect(result).toEqual(secondFoodOccurred)
  })
})

// Row 348: which of a list of orders a rider ever picked up.
describe('DeliveryEventRepository.findPickedUpIds on a real Postgres (row 348)', () => {
  const database = freshDatabase()

  test('names only the asked orders with a successful PICKED_UP, whatever happened to them afterwards', async () => {
    const { prisma } = database
    const repo = new DeliveryEventRepository(prisma)
    const [pickedUpTwice, refused, neverPickedUp, notAsked] = [
      await addDelivery(prisma, { status: 'ASSIGNING_COURIER' }),
      await addDelivery(prisma, { status: 'DISPATCHED' }),
      await addDelivery(prisma, { status: 'ASSIGNING_COURIER' }),
      await addDelivery(prisma),
    ]
    // Picked up, given to another rider, and picked up by that one too.
    await addEvent(prisma, { deliveryId: pickedUpTwice.id, type: EnumDeliveryEventType.PICKED_UP })
    await addEvent(prisma, { deliveryId: pickedUpTwice.id, type: EnumDeliveryEventType.PICKED_UP })
    await addEvent(prisma, { deliveryId: pickedUpTwice.id, type: EnumDeliveryEventType.CANCELED })
    await addEvent(prisma, {
      deliveryId: refused.id,
      type: EnumDeliveryEventType.PICKED_UP,
      transitionSuccessful: false,
    })
    await addEvent(prisma, { deliveryId: neverPickedUp.id, type: EnumDeliveryEventType.ARRIVED_AT_PICKUP_LOCATION })
    await addEvent(prisma, { deliveryId: notAsked.id, type: EnumDeliveryEventType.PICKED_UP })

    const found = await repo.findPickedUpIds([pickedUpTwice.id, refused.id, neverPickedUp.id])

    expect([...found]).toEqual([pickedUpTwice.id])
    expect(await repo.findPickedUpIds([])).toEqual(new Set())
  })
})

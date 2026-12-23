import { EnumDeliveryEventType, EnumDeliveryStatus } from '@prisma/types'
import { PrismaService } from 'src/services/prisma/prisma.service'
import { freshDatabase } from '../test-database.spec'
import { addDelivery, addDeliveryIssue, addEvent, daysAgo, NOW } from '../test-rows.spec'
import { CustomerErasureRepository } from './customer-erasure.repository'
import { LocationRepository } from './location.repository'

// Row 328: CustomerErasureRepository's due list, its count and the waiting figure on a real Postgres. A delivery's
// period counts from its real end, whatever is recorded on it later.

const ENDED = daysAgo(200)
const LATE = daysAgo(1)
// "Ended before the cutoff" is strict, so these two cutoffs bracket the exact moment the delivery ended.
const AT_END = ENDED
const JUST_AFTER_END = new Date(ENDED.getTime() + 1)

function repository(prisma: PrismaService): CustomerErasureRepository {
  return new CustomerErasureRepository(prisma, new LocationRepository(prisma))
}

// An event as the backend saves it on a delivery: with the status it leaves the delivery in.
function record(
  prisma: PrismaService,
  deliveryId: string,
  type: EnumDeliveryEventType,
  occurredAt: Date,
  newStatus: EnumDeliveryStatus = 'CANCELED'
) {
  return addEvent(prisma, { deliveryId, type, occurredAt, newStatus })
}

async function cancelledDelivery(prisma: PrismaService, endedAt: Date = ENDED) {
  const delivery = await addDelivery(prisma, { status: 'CANCELED', cancelledAt: endedAt, updatedAt: LATE })
  await record(prisma, delivery.id, 'CANCELED', endedAt)
  return delivery
}

// What each of the three reads says about these deliveries at one cutoff.
async function due(prisma: PrismaService, cutoff: Date) {
  return {
    ids: await repository(prisma).findDueIds(cutoff, null, 100),
    count: await repository(prisma).countDue(cutoff),
  }
}

describe('CustomerErasureRepository: what is recorded later does not restart the period (row 328)', () => {
  const database = freshDatabase()

  const LATE_RECORDS: [string, EnumDeliveryEventType[]][] = [
    ['a late food answer', ['FOOD_RETURNED']],
    ['a corrected food answer', ['FOOD_RETURNED', 'FOOD_NOT_RETURNED']],
    ["a return trip's pay", ['COURIER_PAID_FOR_RETURN_TRIP']],
  ]

  test.each(LATE_RECORDS)('%s: due on the same day as a cancelled delivery without it', async (_name, types) => {
    const { prisma } = database
    const plain = await cancelledDelivery(prisma)
    const later = await cancelledDelivery(prisma)
    for (const type of types) await record(prisma, later.id, type, LATE)

    expect(await due(prisma, AT_END)).toEqual({ ids: [], count: 0 })
    expect(await due(prisma, JUST_AFTER_END)).toEqual({ ids: [plain.id, later.id].sort(), count: 2 })
  })

  test.each(LATE_RECORDS)('%s: a waiting delivery keeps the day it really ended', async (_name, types) => {
    const { prisma } = database
    const delivery = await cancelledDelivery(prisma)
    for (const type of types) await record(prisma, delivery.id, type, LATE)
    await addDeliveryIssue(prisma, { deliveryId: delivery.id })

    const waiting = { count: 1, oldestEndedAt: ENDED }
    expect(await repository(prisma).findWaiting(JUST_AFTER_END)).toEqual(waiting)
    // A cutoff after the late record too: the delivery is listed either way, and its date must still be the end.
    expect(await repository(prisma).findWaiting(NOW)).toEqual(waiting)
  })

  test('a delivery that really ended after the cutoff is not due and does not wait', async () => {
    const { prisma } = database
    const delivery = await cancelledDelivery(prisma, daysAgo(10))
    await record(prisma, delivery.id, 'COURIER_PAID_FOR_RETURN_TRIP', LATE)
    const held = await cancelledDelivery(prisma, daysAgo(10))
    await addDeliveryIssue(prisma, { deliveryId: held.id })

    expect(await due(prisma, daysAgo(180))).toEqual({ ids: [], count: 0 })
    expect(await repository(prisma).findWaiting(daysAgo(180))).toEqual({ count: 0, oldestEndedAt: null })
  })

  test('a cancelled delivery that failed later counts from the failure', async () => {
    const { prisma } = database
    const delivery = await cancelledDelivery(prisma)
    await prisma.delivery.update({ where: { id: delivery.id }, data: { status: 'FAILED' } })
    await record(prisma, delivery.id, 'FAILED', daysAgo(10), 'FAILED')

    expect(await due(prisma, daysAgo(180))).toEqual({ ids: [], count: 0 })
    expect(await due(prisma, daysAgo(9))).toEqual({ ids: [delivery.id], count: 1 })
  })

  test('with no ending event cancelledAt counts, even when a later pay event exists', async () => {
    const { prisma } = database
    const delivery = await addDelivery(prisma, { status: 'CANCELED', cancelledAt: ENDED, updatedAt: LATE })
    await record(prisma, delivery.id, 'COURIER_PAID_FOR_RETURN_TRIP', LATE)

    expect(await due(prisma, AT_END)).toEqual({ ids: [], count: 0 })
    expect(await due(prisma, JUST_AFTER_END)).toEqual({ ids: [delivery.id], count: 1 })

    await addDeliveryIssue(prisma, { deliveryId: delivery.id })
    expect(await repository(prisma).findWaiting(NOW)).toEqual({ count: 1, oldestEndedAt: ENDED })
  })

  test('with no ending event an older pay event does not make a newly cancelled delivery due', async () => {
    const { prisma } = database
    const delivery = await addDelivery(prisma, { status: 'CANCELED', cancelledAt: daysAgo(10), updatedAt: LATE })
    await record(prisma, delivery.id, 'COURIER_PAID_FOR_CANCELLATION', daysAgo(190))

    expect(await due(prisma, daysAgo(180))).toEqual({ ids: [], count: 0 })
  })
})

describe('CustomerErasureRepository: one erase (spec 0078)', () => {
  const database = freshDatabase()

  // The delivery is locked, its events are locked and the address note is changed by raw SQL, so only a real Postgres
  // can show that the three statements work.
  test('the customer goes, and the address note and the moved pin no longer lead to their door', async () => {
    const { prisma } = database
    const delivery = await addDelivery(prisma, {
      status: 'CANCELED',
      cancelledAt: ENDED,
      dropoffName: 'Μαρία',
      dropoffPhoneNumber: '+306900000000',
    })
    await record(prisma, delivery.id, 'CANCELED', ENDED)
    await addEvent(prisma, {
      deliveryId: delivery.id,
      type: 'DROPOFF_POINT_CORRECTED',
      messageCode: 'DROPOFF_POINT_CORRECTED',
      messageParams: { from: '39.36001, 22.94001', to: '39.36002, 22.94002' },
      message: 'moved to 39.36002, 22.94002',
    })
    const written = daysAgo(200)
    const about = { actor: 'COURIER' as const, note: 'Στενή σκάλα', latitude: 39.36, longitude: 22.94 }
    const note = await prisma.locationNote.create({ data: { ...about, deliveryId: delivery.id, updatedAt: written } })
    const other = await addDelivery(prisma)
    const otherNote = await prisma.locationNote.create({ data: { ...about, deliveryId: other.id } })

    expect(await repository(prisma).eraseCustomer(delivery.id, 'Βόλος', NOW)).toBe(true)

    const erased = await prisma.delivery.findUniqueOrThrow({ where: { id: delivery.id } })
    expect(erased).toMatchObject({ dropoffName: '', dropoffPhoneNumber: '', customerErasedAt: NOW })
    const move = await prisma.deliveryEvent.findFirstOrThrow({ where: { type: 'DROPOFF_POINT_CORRECTED' } })
    expect(move.messageParams).toMatchObject({ from: '', to: '', pointErased: true })
    expect(move.message).not.toContain('39.36')
    // The note stays for the next rider and must not read as edited.
    const kept = await prisma.locationNote.findUniqueOrThrow({ where: { id: note.id } })
    expect(kept).toMatchObject({ note: 'Στενή σκάλα', deliveryId: null, updatedAt: written })
    const untouched = await prisma.locationNote.findUniqueOrThrow({ where: { id: otherNote.id } })
    expect(untouched.deliveryId).toBe(other.id)
  })
})

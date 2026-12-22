import { freshDatabase } from '../test-database.spec'
import { addDelivery, addMessage, addRestaurant, daysAgo, minutesAgo, NOW } from '../test-rows.spec'
import { DueLimits, PartnerWebhookMessageRepository } from './partner-webhook-message.repository'

// Spec 0080 (AC-6, AC-7): the outbox's raw SQL on a real Postgres. Run by `corepack yarn test:db`, which needs Docker.

describe('PartnerWebhookMessageRepository on a real Postgres (spec 0080)', () => {
  const database = freshDatabase()

  // Small limits so a handful of rows prove each rule of findDue.
  const LIMITS: DueLimits = { total: 4, perRestaurant: 2, perFailingRestaurant: 1 }

  // The night's cut offs: delivered messages stay 7 days, given up ones 30.
  const DELIVERED_BEFORE = daysAgo(7)
  const GIVEN_UP_BEFORE = daysAgo(30)

  describe('AC-6: findDue', () => {
    test('returns only WAITING rows, ignoring DELIVERED and GIVEN_UP even when due', async () => {
      const { prisma } = database
      const restaurant = await addRestaurant(prisma)
      const waitingOrder = await addDelivery(prisma, { partnerId: restaurant.id })
      const deliveredOrder = await addDelivery(prisma, { partnerId: restaurant.id })
      const givenUpOrder = await addDelivery(prisma, { partnerId: restaurant.id })

      const waiting = await addMessage(prisma, waitingOrder, { status: 'WAITING', nextTryAt: minutesAgo(5) })
      await addMessage(prisma, deliveredOrder, {
        status: 'DELIVERED',
        nextTryAt: minutesAgo(10),
        deliveredAt: minutesAgo(10),
      })
      await addMessage(prisma, givenUpOrder, {
        status: 'GIVEN_UP',
        nextTryAt: minutesAgo(10),
        givenUpAt: minutesAgo(10),
      })

      const due = await new PartnerWebhookMessageRepository(prisma).findDue(NOW, {
        total: 5,
        perRestaurant: 5,
        perFailingRestaurant: 1,
      })

      expect(due.map((row) => row.id)).toEqual([waiting.id])
    })

    test('returns only due rows, and a row due exactly at now counts', async () => {
      const { prisma } = database
      const restaurant = await addRestaurant(prisma)
      const pastOrder = await addDelivery(prisma, { partnerId: restaurant.id })
      const exactOrder = await addDelivery(prisma, { partnerId: restaurant.id })
      const futureOrder = await addDelivery(prisma, { partnerId: restaurant.id })

      const past = await addMessage(prisma, pastOrder, { nextTryAt: minutesAgo(5) })
      const exact = await addMessage(prisma, exactOrder, { nextTryAt: NOW })
      // One second in the future is not due yet.
      await addMessage(prisma, futureOrder, { nextTryAt: new Date(NOW.getTime() + 1000) })

      const due = await new PartnerWebhookMessageRepository(prisma).findDue(NOW, {
        total: 5,
        perRestaurant: 5,
        perFailingRestaurant: 1,
      })

      expect(due.map((row) => row.id)).toEqual([past.id, exact.id])
    })

    test('never returns a row whose order has an earlier WAITING row, while other orders and finished earlier rows are unaffected', async () => {
      const { prisma } = database
      const restaurant = await addRestaurant(prisma)

      // Order 1: seq 1 still waits (in the future), so seq 2 (due now) must stay behind it.
      const blockedOrder = await addDelivery(prisma, { partnerId: restaurant.id })
      await addMessage(prisma, blockedOrder, {
        sequence: 1,
        status: 'WAITING',
        nextTryAt: new Date(NOW.getTime() + 60_000),
      })
      await addMessage(prisma, blockedOrder, { sequence: 2, status: 'WAITING', nextTryAt: minutesAgo(5) })

      // Order 2: seq 1 is already DELIVERED, so seq 2 is free to go.
      const unblockedOrder = await addDelivery(prisma, { partnerId: restaurant.id })
      await addMessage(prisma, unblockedOrder, {
        sequence: 1,
        status: 'DELIVERED',
        nextTryAt: minutesAgo(10),
        deliveredAt: minutesAgo(10),
      })
      const unblocked = await addMessage(prisma, unblockedOrder, {
        sequence: 2,
        status: 'WAITING',
        nextTryAt: minutesAgo(4),
      })

      // Order 3: a different order of the same restaurant is unaffected by Order 1's earlier waiting row.
      const otherOrder = await addDelivery(prisma, { partnerId: restaurant.id })
      const other = await addMessage(prisma, otherOrder, { sequence: 1, status: 'WAITING', nextTryAt: minutesAgo(3) })

      const due = await new PartnerWebhookMessageRepository(prisma).findDue(NOW, {
        total: 5,
        perRestaurant: 5,
        perFailingRestaurant: 1,
      })

      expect(due.map((row) => row.id)).toEqual([unblocked.id, other.id])
    })

    test('caps each healthy restaurant at perRestaurant, taking its oldest due rows', async () => {
      const { prisma } = database
      const restaurant = await addRestaurant(prisma)
      const order1 = await addDelivery(prisma, { partnerId: restaurant.id })
      const order2 = await addDelivery(prisma, { partnerId: restaurant.id })
      const order3 = await addDelivery(prisma, { partnerId: restaurant.id })

      const oldest = await addMessage(prisma, order1, { nextTryAt: minutesAgo(30) })
      const middle = await addMessage(prisma, order2, { nextTryAt: minutesAgo(20) })
      await addMessage(prisma, order3, { nextTryAt: minutesAgo(10) })

      const due = await new PartnerWebhookMessageRepository(prisma).findDue(NOW, LIMITS)

      expect(due.map((row) => row.id)).toEqual([oldest.id, middle.id])
    })

    test('per-restaurant cap keeps the messages due longest, not those written first', async () => {
      const { prisma } = database
      const restaurant = await addRestaurant(prisma)
      const order1 = await addDelivery(prisma, { partnerId: restaurant.id })
      const order2 = await addDelivery(prisma, { partnerId: restaurant.id })
      const order3 = await addDelivery(prisma, { partnerId: restaurant.id })

      // Added newest due first so id order is the opposite of nextTryAt order, as when an earlier row is retried later.
      await addMessage(prisma, order1, { nextTryAt: minutesAgo(10) })
      const middle = await addMessage(prisma, order2, { nextTryAt: minutesAgo(20) })
      const oldest = await addMessage(prisma, order3, { nextTryAt: minutesAgo(30) })

      const due = await new PartnerWebhookMessageRepository(prisma).findDue(NOW, LIMITS)

      expect(due.map((row) => row.id)).toEqual([oldest.id, middle.id])
    })

    test('uses the lower cap for a restaurant with a failed try waiting, even when that failed row is not due yet', async () => {
      const { prisma } = database

      // Failing restaurant: has a WAITING row with tries > 0 scheduled in the future, plus two due rows.
      const failingRestaurant = await addRestaurant(prisma, { name: 'Failing Kitchen' })
      const failedOrder = await addDelivery(prisma, { partnerId: failingRestaurant.id })
      await addMessage(prisma, failedOrder, {
        status: 'WAITING',
        tries: 1,
        nextTryAt: new Date(NOW.getTime() + 60_000),
      })
      const failingDue1 = await addMessage(prisma, await addDelivery(prisma, { partnerId: failingRestaurant.id }), {
        nextTryAt: minutesAgo(20),
      })
      await addMessage(prisma, await addDelivery(prisma, { partnerId: failingRestaurant.id }), {
        nextTryAt: minutesAgo(15),
      })

      // Healthy restaurant: its old failed row was GIVEN_UP (no longer WAITING), so it keeps the full perRestaurant cap.
      const healthyRestaurant = await addRestaurant(prisma, { name: 'Healthy Kitchen' })
      await addMessage(prisma, await addDelivery(prisma, { partnerId: healthyRestaurant.id }), {
        status: 'GIVEN_UP',
        tries: 5,
        nextTryAt: minutesAgo(30),
        givenUpAt: minutesAgo(30),
      })
      const healthyDue1 = await addMessage(prisma, await addDelivery(prisma, { partnerId: healthyRestaurant.id }), {
        nextTryAt: minutesAgo(10),
      })
      const healthyDue2 = await addMessage(prisma, await addDelivery(prisma, { partnerId: healthyRestaurant.id }), {
        nextTryAt: minutesAgo(5),
      })

      const due = await new PartnerWebhookMessageRepository(prisma).findDue(NOW, LIMITS)

      expect(due.map((row) => row.id)).toEqual([failingDue1.id, healthyDue1.id, healthyDue2.id])
    })

    test('never returns more than the total limit', async () => {
      const { prisma } = database
      const r1 = await addRestaurant(prisma, { name: 'Kitchen 1' })
      const r2 = await addRestaurant(prisma, { name: 'Kitchen 2' })
      const r3 = await addRestaurant(prisma, { name: 'Kitchen 3' })

      const m1 = await addMessage(prisma, await addDelivery(prisma, { partnerId: r1.id }), {
        nextTryAt: minutesAgo(60),
      })
      const m2 = await addMessage(prisma, await addDelivery(prisma, { partnerId: r1.id }), {
        nextTryAt: minutesAgo(50),
      })
      const m3 = await addMessage(prisma, await addDelivery(prisma, { partnerId: r2.id }), {
        nextTryAt: minutesAgo(40),
      })
      const m4 = await addMessage(prisma, await addDelivery(prisma, { partnerId: r2.id }), {
        nextTryAt: minutesAgo(30),
      })
      await addMessage(prisma, await addDelivery(prisma, { partnerId: r3.id }), { nextTryAt: minutesAgo(20) })
      await addMessage(prisma, await addDelivery(prisma, { partnerId: r3.id }), { nextTryAt: minutesAgo(10) })

      const due = await new PartnerWebhookMessageRepository(prisma).findDue(NOW, LIMITS)

      expect(due.map((row) => row.id)).toEqual([m1.id, m2.id, m3.id, m4.id])
    })

    test('returns rows oldest nextTryAt first', async () => {
      const { prisma } = database
      const r1 = await addRestaurant(prisma, { name: 'Kitchen A' })
      const r2 = await addRestaurant(prisma, { name: 'Kitchen B' })
      const r3 = await addRestaurant(prisma, { name: 'Kitchen C' })

      // Added out of timestamp order so insertion order differs from nextTryAt order.
      const newest = await addMessage(prisma, await addDelivery(prisma, { partnerId: r1.id }), {
        nextTryAt: minutesAgo(10),
      })
      const oldest = await addMessage(prisma, await addDelivery(prisma, { partnerId: r2.id }), {
        nextTryAt: minutesAgo(30),
      })
      const middle = await addMessage(prisma, await addDelivery(prisma, { partnerId: r3.id }), {
        nextTryAt: minutesAgo(20),
      })

      const due = await new PartnerWebhookMessageRepository(prisma).findDue(NOW, LIMITS)

      expect(due.map((row) => row.id)).toEqual([oldest.id, middle.id, newest.id])
    })

    test('applies per-restaurant caps BEFORE the total limit so one backlog cannot starve another restaurant', async () => {
      const { prisma } = database
      const busy = await addRestaurant(prisma, { name: 'Backlog Kitchen' })
      const quiet = await addRestaurant(prisma, { name: 'Quiet Kitchen' })

      // Backlog restaurant has 5 older due rows (all older than Quiet Kitchen's rows).
      const busy1 = await addMessage(prisma, await addDelivery(prisma, { partnerId: busy.id }), {
        nextTryAt: minutesAgo(50),
      })
      const busy2 = await addMessage(prisma, await addDelivery(prisma, { partnerId: busy.id }), {
        nextTryAt: minutesAgo(45),
      })
      await addMessage(prisma, await addDelivery(prisma, { partnerId: busy.id }), { nextTryAt: minutesAgo(40) })
      await addMessage(prisma, await addDelivery(prisma, { partnerId: busy.id }), { nextTryAt: minutesAgo(35) })
      await addMessage(prisma, await addDelivery(prisma, { partnerId: busy.id }), { nextTryAt: minutesAgo(30) })

      // Quiet restaurant has 2 newer due rows that must still fill the remaining 2 slots of total=4.
      const quiet1 = await addMessage(prisma, await addDelivery(prisma, { partnerId: quiet.id }), {
        nextTryAt: minutesAgo(20),
      })
      const quiet2 = await addMessage(prisma, await addDelivery(prisma, { partnerId: quiet.id }), {
        nextTryAt: minutesAgo(10),
      })

      const due = await new PartnerWebhookMessageRepository(prisma).findDue(NOW, LIMITS)

      expect(due.map((row) => row.id)).toEqual([busy1.id, busy2.id, quiet1.id, quiet2.id])
    })
  })

  describe('AC-7: deleteOld and countOld', () => {
    test('an order loses its messages only when ALL are past their cut off; a waiting or recent message keeps all of them', async () => {
      const { prisma } = database
      const repo = new PartnerWebhookMessageRepository(prisma)

      // Order 1: one old delivered + one waiting -> keeps both.
      const withWaiting = await addDelivery(prisma)
      await addMessage(prisma, withWaiting, { sequence: 1, status: 'DELIVERED', deliveredAt: daysAgo(10) })
      await addMessage(prisma, withWaiting, { sequence: 2, status: 'WAITING' })

      // Order 2: one old delivered + one recent delivered -> keeps both (bool_and, never bool_or).
      const mixedAge = await addDelivery(prisma)
      await addMessage(prisma, mixedAge, { sequence: 1, status: 'DELIVERED', deliveredAt: daysAgo(10) })
      await addMessage(prisma, mixedAge, { sequence: 2, status: 'DELIVERED', deliveredAt: daysAgo(2) })

      // Order 3: every message is old -> both go.
      const allOld = await addDelivery(prisma)
      await addMessage(prisma, allOld, { sequence: 1, status: 'DELIVERED', deliveredAt: daysAgo(10) })
      await addMessage(prisma, allOld, { sequence: 2, status: 'DELIVERED', deliveredAt: daysAgo(8) })

      const count = await repo.countOld(DELIVERED_BEFORE, GIVEN_UP_BEFORE)
      expect(count).toEqual({ messages: 2, orders: 1 })
      // countOld deletes nothing.
      expect(await prisma.partnerWebhookMessage.count()).toBe(6)

      const deleted = await repo.deleteOld(DELIVERED_BEFORE, GIVEN_UP_BEFORE)
      expect(deleted).toBe(count.messages)

      const left = await prisma.partnerWebhookMessage.findMany({
        orderBy: [{ deliveryId: 'asc' }, { sequence: 'asc' }],
      })
      expect(left.map((message) => message.deliveryId).sort()).toEqual(
        [withWaiting.id, withWaiting.id, mixedAge.id, mixedAge.id].sort()
      )
    })

    test('DELIVERED and GIVEN_UP each use their own cut off, including a GIVEN_UP message between the two cut offs', async () => {
      const { prisma } = database
      const repo = new PartnerWebhookMessageRepository(prisma)

      // DELIVERED at 10 days ago: past the 7-day delivered cut off (but inside 30 days) -> goes.
      const deliveredOld = await addDelivery(prisma)
      await addMessage(prisma, deliveredOld, { sequence: 1, status: 'DELIVERED', deliveredAt: daysAgo(10) })

      // GIVEN_UP at 10 days ago: between the two cut offs (older than 7d, newer than 30d) -> stays.
      const givenUpBetween = await addDelivery(prisma)
      await addMessage(prisma, givenUpBetween, { sequence: 1, status: 'GIVEN_UP', givenUpAt: daysAgo(10) })

      // GIVEN_UP at 35 days ago: past the 30-day given-up cut off -> goes.
      const givenUpOld = await addDelivery(prisma)
      await addMessage(prisma, givenUpOld, { sequence: 1, status: 'GIVEN_UP', givenUpAt: daysAgo(35) })

      // Mixed order where DELIVERED (10d) and GIVEN_UP (35d) are both past their own cut offs -> both go.
      const bothOld = await addDelivery(prisma)
      await addMessage(prisma, bothOld, { sequence: 1, status: 'DELIVERED', deliveredAt: daysAgo(10) })
      await addMessage(prisma, bothOld, { sequence: 2, status: 'GIVEN_UP', givenUpAt: daysAgo(35) })

      // Mixed order where DELIVERED (10d) is old but GIVEN_UP (10d) is not past 30d -> both stay.
      const mixedBlocked = await addDelivery(prisma)
      await addMessage(prisma, mixedBlocked, { sequence: 1, status: 'DELIVERED', deliveredAt: daysAgo(10) })
      await addMessage(prisma, mixedBlocked, { sequence: 2, status: 'GIVEN_UP', givenUpAt: daysAgo(10) })

      const count = await repo.countOld(DELIVERED_BEFORE, GIVEN_UP_BEFORE)
      expect(count).toEqual({ messages: 4, orders: 3 })
      expect(await prisma.partnerWebhookMessage.count()).toBe(7)

      const deleted = await repo.deleteOld(DELIVERED_BEFORE, GIVEN_UP_BEFORE)
      expect(deleted).toBe(count.messages)

      const left = await prisma.partnerWebhookMessage.findMany()
      expect(left.map((message) => message.deliveryId).sort()).toEqual(
        [givenUpBetween.id, mixedBlocked.id, mixedBlocked.id].sort()
      )
    })

    test('a message exactly at its cut off stays', async () => {
      const { prisma } = database
      const repo = new PartnerWebhookMessageRepository(prisma)

      const deliveredExact = await addDelivery(prisma)
      await addMessage(prisma, deliveredExact, {
        sequence: 1,
        status: 'DELIVERED',
        deliveredAt: DELIVERED_BEFORE,
      })

      const givenUpExact = await addDelivery(prisma)
      await addMessage(prisma, givenUpExact, {
        sequence: 1,
        status: 'GIVEN_UP',
        givenUpAt: GIVEN_UP_BEFORE,
      })

      // One millisecond earlier than each cut off does go.
      const deliveredJustBefore = await addDelivery(prisma)
      await addMessage(prisma, deliveredJustBefore, {
        sequence: 1,
        status: 'DELIVERED',
        deliveredAt: new Date(DELIVERED_BEFORE.getTime() - 1),
      })

      const givenUpJustBefore = await addDelivery(prisma)
      await addMessage(prisma, givenUpJustBefore, {
        sequence: 1,
        status: 'GIVEN_UP',
        givenUpAt: new Date(GIVEN_UP_BEFORE.getTime() - 1),
      })

      const count = await repo.countOld(DELIVERED_BEFORE, GIVEN_UP_BEFORE)
      expect(count).toEqual({ messages: 2, orders: 2 })
      expect(await prisma.partnerWebhookMessage.count()).toBe(4)

      const deleted = await repo.deleteOld(DELIVERED_BEFORE, GIVEN_UP_BEFORE)
      expect(deleted).toBe(count.messages)

      const left = await prisma.partnerWebhookMessage.findMany()
      expect(left.map((message) => message.deliveryId).sort()).toEqual([deliveredExact.id, givenUpExact.id].sort())
    })

    test('countOld counts messages and distinct orders across multiple orders and deletes nothing', async () => {
      const { prisma } = database
      const repo = new PartnerWebhookMessageRepository(prisma)

      const orderA = await addDelivery(prisma)
      await addMessage(prisma, orderA, { sequence: 1, status: 'DELIVERED', deliveredAt: daysAgo(12) })
      await addMessage(prisma, orderA, { sequence: 2, status: 'DELIVERED', deliveredAt: daysAgo(11) })
      await addMessage(prisma, orderA, { sequence: 3, status: 'DELIVERED', deliveredAt: daysAgo(10) })

      const orderB = await addDelivery(prisma)
      await addMessage(prisma, orderB, { sequence: 1, status: 'GIVEN_UP', givenUpAt: daysAgo(40) })
      await addMessage(prisma, orderB, { sequence: 2, status: 'GIVEN_UP', givenUpAt: daysAgo(35) })

      const recentOrder = await addDelivery(prisma)
      await addMessage(prisma, recentOrder, { sequence: 1, status: 'DELIVERED', deliveredAt: daysAgo(1) })

      const count = await repo.countOld(DELIVERED_BEFORE, GIVEN_UP_BEFORE)
      expect(count).toEqual({ messages: 5, orders: 2 })
      expect(await prisma.partnerWebhookMessage.count()).toBe(6)

      const deleted = await repo.deleteOld(DELIVERED_BEFORE, GIVEN_UP_BEFORE)
      expect(deleted).toBe(5)
      expect(await prisma.partnerWebhookMessage.count()).toBe(1)
    })
  })
})

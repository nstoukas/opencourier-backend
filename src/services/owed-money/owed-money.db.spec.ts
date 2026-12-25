import { Logger } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { InstanceConfigDomainService } from 'src/domains/config/instance-config.domain.service'
import { ConfigRepository } from 'src/persistence/repositories/config.repository'
import { DeliveryEventRepository } from 'src/persistence/repositories/delivery-event.repository'
import { OwedMoneyRepository } from 'src/persistence/repositories/owed-money.repository'
import { SettingChangeRepository } from 'src/persistence/repositories/setting-change.repository'
import { freshDatabase } from 'src/persistence/test-database.spec'
import {
  addCompensation,
  addDelivery,
  addEvent,
  addQuote,
  addRemovalRequest,
  addRider,
  addSplitRequest,
  daysAgo,
  minutesAgo,
  NOW,
} from 'src/persistence/test-rows.spec'
import { PrismaService } from 'src/services/prisma/prisma.service'
import { ConfigKey } from 'src/shared-types'
import { OwedMoneyKind, OWED_MONEY_SHOWN_FROM } from './owed-money'
import { OwedMoneyService } from './owed-money.service'

// Spec 0109: which money counts as unfinished, on a real Postgres ("What counts as unfinished" and AC-11), and what a
// setting was at a past moment, saved through the real settings save (AC-4).
describe('OwedMoneyService on a real Postgres (spec 0109)', () => {
  const database = freshDatabase()

  // The window every test asks for, unless it is about the edges.
  const FROM = daysAgo(30)
  const TO = daysAgo(1)
  const EARNED = daysAgo(3)

  function settingsFor(prisma: PrismaService) {
    const file = { get: jest.fn(() => 'STATIC') } as unknown as ConfigService
    return new InstanceConfigDomainService(new ConfigRepository(prisma), file, new SettingChangeRepository(prisma))
  }

  function owedFor(prisma: PrismaService) {
    return new OwedMoneyService(
      new OwedMoneyRepository(prisma),
      new DeliveryEventRepository(prisma),
      new ConfigDomainService(new ConfigRepository(prisma), settingsFor(prisma))
    )
  }

  const find = (kind: OwedMoneyKind, from = FROM, to = TO) =>
    owedFor(database.prisma).findUnfinishedOfKind(kind, from, to)

  const setSetting = (key: ConfigKey, value: string, type = 'number') =>
    database.prisma.config.upsert({ where: { key }, create: { key, value, type }, update: { value, type } })

  const addCharge = (deliveryId: string, partnerId: string) =>
    database.prisma.partnerCharge.create({
      data: { partnerId, deliveryId, amount: 500, currencyCode: 'EUR', reason: 'CANCELLATION' },
    })

  // A cancelled order, paid for nothing yet.
  async function cancelled(fields: Parameters<typeof addDelivery>[1] = {}) {
    const rider = await addRider(database.prisma)
    return addDelivery(database.prisma, {
      status: 'CANCELED',
      courierId: rider.id,
      cancelledAt: EARNED,
      cancelledFromStatus: 'ACCEPTED',
      cancelledBy: 'CUSTOMER',
      totalCost: 500,
      totalCompensation: 400,
      ...fields,
    })
  }

  const cancellationAward = (deliveryId: string, courierId: string) =>
    addCompensation(database.prisma, { deliveryId, courierId, reason: 'CANCELLATION', cancellationOf: deliveryId })

  const paidEvent = (deliveryId: string) =>
    addEvent(database.prisma, { deliveryId, type: 'COURIER_PAID_FOR_CANCELLATION' })

  describe('cancellations', () => {
    test('AC-11: no award means the rider is still owed', async () => {
      const order = await cancelled()
      await expect(find('CANCELLATION')).resolves.toMatchObject([
        { deliveryId: order.id, riderOwed: true, courierId: order.courierId, earnedAt: EARNED },
      ])
    })

    test('an award without its event leaves only the records unfinished', async () => {
      const order = await cancelled()
      await cancellationAward(order.id, order.courierId!)
      await expect(find('CANCELLATION')).resolves.toMatchObject([{ riderOwed: false }])
    })

    test('a restaurant cancellation with no charge leaves only the records unfinished', async () => {
      const order = await cancelled({ cancelledBy: 'RESTAURANT' })
      await cancellationAward(order.id, order.courierId!)
      await paidEvent(order.id)
      await expect(find('CANCELLATION')).resolves.toMatchObject([{ riderOwed: false }])
      await addCharge(order.id, order.partnerId!)
      await expect(find('CANCELLATION')).resolves.toEqual([])
    })

    test('AC-3: award and event both there means nothing is unfinished', async () => {
      const order = await cancelled()
      await cancellationAward(order.id, order.courierId!)
      await paidEvent(order.id)
      await expect(find('CANCELLATION')).resolves.toEqual([])
    })

    test('AC-11: a removal approved after pickup for an unpaid reason, of this rider, owes nothing', async () => {
      const order = await cancelled()
      await addRemovalRequest(database.prisma, {
        deliveryId: order.id,
        courierId: order.courierId!,
        status: 'APPROVED',
        afterPickup: true,
        paidToRider: false,
      })
      await expect(find('CANCELLATION')).resolves.toEqual([])
    })

    test('AC-11: the unpaid removal does not excuse a missing restaurant charge', async () => {
      const order = await cancelled({ cancelledBy: 'RESTAURANT' })
      await addRemovalRequest(database.prisma, {
        deliveryId: order.id,
        courierId: order.courierId!,
        status: 'APPROVED',
        afterPickup: true,
        paidToRider: false,
      })
      await expect(find('CANCELLATION')).resolves.toMatchObject([{ riderOwed: false }])
    })

    test.each([
      ['an earlier rider', { status: 'APPROVED', afterPickup: true, paidToRider: false }, false],
      ['this rider, before pickup', { status: 'APPROVED', afterPickup: false, paidToRider: false }, true],
      ['this rider, a paid reason', { status: 'APPROVED', afterPickup: true, paidToRider: true }, true],
      ['this rider, declined', { status: 'DECLINED', afterPickup: true, paidToRider: false }, true],
    ] as const)(
      'AC-9: an unpaid-looking removal of %s still leaves the rider owed',
      async (_name, removal, sameRider) => {
        const order = await cancelled()
        const courierId = sameRider ? order.courierId! : (await addRider(database.prisma)).id
        await addRemovalRequest(database.prisma, { deliveryId: order.id, courierId, ...removal })
        await expect(find('CANCELLATION')).resolves.toMatchObject([{ riderOwed: true }])
      }
    )

    test('a cancellation before anyone accepted is not money', async () => {
      await cancelled({ cancelledFromStatus: 'ASSIGNING_COURIER' })
      await expect(find('CANCELLATION')).resolves.toEqual([])
    })
  })

  // Row 405: an order can hold the waits of two riders, so only the marked wait's own award counts. The marked wait is
  // the newest one that ended by the time of the mark, here rider B's; A's ended 10 minutes earlier.
  describe('waits', () => {
    const minutesFromMark = (n: number) => new Date(EARNED.getTime() + n * 60_000)

    type Step = 'ARRIVED_AT_PICKUP_LOCATION' | 'WAIT_UNDISPATCHED' | 'PICKED_UP'
    async function twoWaits({ bEndSaved = true }: { bEndSaved?: boolean } = {}) {
      const riderA = (await addRider(database.prisma)).id
      const riderB = (await addRider(database.prisma)).id
      const order = await addDelivery(database.prisma, { waitPayOwedAt: EARNED, courierId: riderB })
      const step = (type: Step, courierId: string, minute: number) => {
        const at = minutesFromMark(minute)
        return addEvent(database.prisma, { deliveryId: order.id, type, courierId, occurredAt: at, createdAt: at })
      }
      await step('ARRIVED_AT_PICKUP_LOCATION', riderA, -30)
      const aEnd = await step('WAIT_UNDISPATCHED', riderA, -10)
      await step('ARRIVED_AT_PICKUP_LOCATION', riderB, -8)
      const bEnd = bEndSaved ? await step('PICKED_UP', riderB, 0) : null
      // Written after the mark unless the test says otherwise: a late payment.
      const pay = (end: { id: string } | null, courierId: string, minute = 60) =>
        addCompensation(database.prisma, {
          deliveryId: order.id,
          courierId,
          reason: 'WAITING',
          waitOf: `${order.id}:${end!.id}`,
          createdAt: minutesFromMark(minute),
        })
      return { order, riderA, riderB, aEnd, bEnd, step, pay }
    }

    const owed = async () => (await find('WAIT')).map((item) => [item.deliveryId, item.riderOwed])

    test('a marked wait with no award is owed, and names no rider', async () => {
      const { order } = await twoWaits()
      await expect(find('WAIT')).resolves.toMatchObject([{ deliveryId: order.id, riderOwed: true, courierId: null }])
    })

    test('row 405: A paid after the mark does not pay the marked wait of B', async () => {
      const { order, riderA, aEnd, pay } = await twoWaits()
      await pay(aEnd, riderA)
      await expect(owed()).resolves.toEqual([[order.id, true]])
    })

    // No event and no restaurant charge is on record here.
    test.each([0, 60])(
      'row 405: the marked wait’s own award, written %s min after the mark, leaves only records unfinished',
      async (minute) => {
        const { order, riderB, bEnd, pay } = await twoWaits()
        await pay(bEnd, riderB, minute)
        await expect(owed()).resolves.toEqual([[order.id, false]])
      }
    )

    test('row 405: B’s end was never saved: still owed, though A was paid after the mark', async () => {
      const { order, riderA, aEnd, pay } = await twoWaits({ bEndSaved: false })
      await pay(aEnd, riderA)
      await expect(owed()).resolves.toEqual([[order.id, true]])
    })

    test('row 405: a wait that ended after the mark is not the marked one', async () => {
      const { order, riderA, riderB, bEnd, step, pay } = await twoWaits()
      await step('ARRIVED_AT_PICKUP_LOCATION', riderA, 2)
      await step('PICKED_UP', riderA, 20)
      await pay(bEnd, riderB)
      await expect(owed()).resolves.toEqual([[order.id, false]])
    })

    test('row 405: waits that cannot be read count as owed, are logged, and leave other orders alone', async () => {
      const broken = await twoWaits()
      const fine = await twoWaits()
      await broken.pay(broken.bEnd, broken.riderB)
      await fine.pay(fine.bEnd, fine.riderB)
      const real = DeliveryEventRepository.prototype.findWaitEvents
      const read = jest
        .spyOn(DeliveryEventRepository.prototype, 'findWaitEvents')
        .mockImplementation(function (this: DeliveryEventRepository, id: string) {
          return id === broken.order.id ? Promise.reject(new Error('database down')) : real.call(this, id)
        })
      const errors = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {})

      await expect(owed()).resolves.toEqual(
        expect.arrayContaining([
          [broken.order.id, true],
          [fine.order.id, false],
        ])
      )
      expect(errors).toHaveBeenCalledTimes(1)
      expect(errors).toHaveBeenCalledWith(expect.stringContaining(broken.order.id))
      read.mockRestore()
      errors.mockRestore()
    })
  })

  describe('split waits', () => {
    const split = (fields: Parameters<typeof addSplitRequest>[1] = {}) =>
      addSplitRequest(database.prisma, { status: 'CONFIRMED', answeredAt: EARNED, waitOwedAt: EARNED, ...fields })

    test('owed until an award carries this request id, then records only', async () => {
      const request = await split()
      await expect(find('SPLIT_WAIT')).resolves.toMatchObject([
        { requestId: request.id, riderOwed: true, courierId: request.courierId, earnedAt: EARNED },
      ])
      await addCompensation(database.prisma, {
        deliveryId: request.deliveryId,
        courierId: request.courierId,
        reason: 'WAITING',
        splitWaitOf: request.id,
      })
      await expect(find('SPLIT_WAIT')).resolves.toMatchObject([{ riderOwed: false }])
    })

    test('with no answer time the mark is when it was earned', async () => {
      await split({ answeredAt: null })
      await expect(find('SPLIT_WAIT')).resolves.toMatchObject([{ earnedAt: EARNED }])
    })

    test('the window is judged by the answer, not by a later mark', async () => {
      await split({ answeredAt: daysAgo(31), waitOwedAt: EARNED })
      await expect(find('SPLIT_WAIT')).resolves.toEqual([])
    })

    test('no mark means nothing is owed', async () => {
      await split({ waitOwedAt: null })
      await expect(find('SPLIT_WAIT')).resolves.toEqual([])
    })
  })

  describe('approved removals', () => {
    const removal = (fields: Parameters<typeof addRemovalRequest>[1] = {}) =>
      addRemovalRequest(database.prisma, {
        status: 'APPROVED',
        decidedAt: EARNED,
        afterPickup: false,
        paidToRider: true,
        ...fields,
      })

    test('before pickup with a paid reason and no award, the rider is owed', async () => {
      const request = await removal()
      await expect(find('REMOVAL')).resolves.toMatchObject([
        { requestId: request.id, riderOwed: true, courierId: request.courierId, earnedAt: EARNED },
      ])
    })

    test.each([
      ['an unpaid reason', { paidToRider: false }],
      ['after pickup', { afterPickup: true }],
    ])('AC-11: %s leaves only records unfinished', async (_name, fields) => {
      await removal(fields)
      await expect(find('REMOVAL')).resolves.toMatchObject([{ riderOwed: false }])
    })

    test('with its award but not settled, only records are unfinished', async () => {
      const request = await removal()
      await addCompensation(database.prisma, {
        deliveryId: request.deliveryId,
        courierId: request.courierId,
        reason: 'REMOVAL',
        removalOf: request.id,
      })
      await expect(find('REMOVAL')).resolves.toMatchObject([{ riderOwed: false }])
    })

    test.each([
      ['settled', { settledAt: EARNED }],
      ['not approved', { status: 'DECLINED' as const }],
    ])('a removal that is %s is not listed', async (_name, fields) => {
      await removal(fields)
      await expect(find('REMOVAL')).resolves.toEqual([])
    })
  })

  describe('return trips', () => {
    async function trip(distanceFee = 350, fields: Parameters<typeof addDelivery>[1] = {}) {
      const rider = await addRider(database.prisma)
      const quote = await addQuote(database.prisma, { distanceFee })
      return addDelivery(database.prisma, {
        status: 'CANCELED',
        courierId: rider.id,
        deliveryQuoteId: quote.id,
        foodOutcome: 'RETURNED',
        foodOutcomeAt: EARNED,
        ...fields,
      })
    }

    test('a trip worth money with no award is owed; with the award but no event, records only', async () => {
      const order = await trip()
      await expect(find('RETURN_TRIP')).resolves.toMatchObject([
        { deliveryId: order.id, riderOwed: true, courierId: order.courierId, earnedAt: EARNED },
      ])
      await addCompensation(database.prisma, {
        deliveryId: order.id,
        courierId: order.courierId!,
        reason: 'RETURN_TRIP',
        returnOf: order.id,
      })
      await expect(find('RETURN_TRIP')).resolves.toMatchObject([{ riderOwed: false }])
      await addEvent(database.prisma, { deliveryId: order.id, type: 'COURIER_PAID_FOR_RETURN_TRIP' })
      await expect(find('RETURN_TRIP')).resolves.toEqual([])
    })

    test('AC-11: a trip worth 0 is not owed', async () => {
      await trip(0)
      await expect(find('RETURN_TRIP')).resolves.toEqual([])
    })

    test('AC-4, AC-11: worth is judged at the percent of that time, both ways', async () => {
      // 0% until 2 days ago, 100% since: a trip 3 days ago was worth nothing.
      await setSetting(ConfigKey.RETURN_TRIP_PAY_PERCENT, '100')
      await database.prisma.settingChange.create({
        data: { key: ConfigKey.RETURN_TRIP_PAY_PERCENT, oldValue: 0, newValue: 100, createdAt: daysAgo(2) },
      })
      await trip()
      await expect(find('RETURN_TRIP')).resolves.toEqual([])

      // And one from 36 hours ago, after the change, is worth money.
      const after = await trip(350, { foodOutcomeAt: minutesAgo(36 * 60) })
      await expect(find('RETURN_TRIP')).resolves.toMatchObject([{ deliveryId: after.id }])
    })

    test('AC-2: the whole list is read: 250 worthless trips older than one that is owed', async () => {
      const worthless = await addQuote(database.prisma, { distanceFee: 0 })
      const rider = await addRider(database.prisma)
      const first = await addDelivery(database.prisma, {
        courierId: rider.id,
        foodOutcome: 'RETURNED',
        foodOutcomeAt: daysAgo(20),
        deliveryQuoteId: worthless.id,
      })
      // Each order has its own quote (a quote belongs to one order).
      for (let i = 0; i < 250; i++) {
        const quote = await addQuote(database.prisma, {
          distanceFee: 0,
          pickupLocationId: first.pickupLocationId,
          dropoffLocationId: first.dropoffLocationId,
        })
        await addDelivery(database.prisma, {
          courierId: rider.id,
          partnerId: first.partnerId,
          pickupLocationId: first.pickupLocationId,
          dropoffLocationId: first.dropoffLocationId,
          deliveryQuoteId: quote.id,
          foodOutcome: 'RETURNED',
          foodOutcomeAt: new Date(daysAgo(20).getTime() + i * 1000),
        })
      }
      const owed = await trip()
      await expect(find('RETURN_TRIP')).resolves.toMatchObject([{ deliveryId: owed.id }])
    }, 120_000)
  })

  describe('jobs taken away', () => {
    // Rider lost the job earlier and was paid for it, then delivered it.
    async function delivered(reason: 'DISPATCH_STOP' | 'REASSIGNMENT' = 'DISPATCH_STOP', sameRider = true) {
      const rider = await addRider(database.prisma)
      const other = sameRider ? rider : await addRider(database.prisma)
      const order = await addDelivery(database.prisma, {
        status: 'DROPPED_OFF',
        courierId: rider.id,
        dropoffReadyAt: EARNED,
      })
      await addEvent(database.prisma, { deliveryId: order.id, type: 'DROPPED_OFF' })
      const award = await addCompensation(database.prisma, { deliveryId: order.id, courierId: other.id, reason })
      return { order, rider, award }
    }

    test('an unsettled stop payout of the rider who delivered is unfinished, and no pay is owed', async () => {
      const { order, rider } = await delivered()
      await expect(find('TAKEN_AWAY')).resolves.toMatchObject([
        { deliveryId: order.id, riderOwed: false, courierId: rider.id, earnedAt: EARNED },
      ])
    })

    test('AC-11: a Reassign payout counts only when its reassign landed', async () => {
      const { order, award } = await delivered('REASSIGNMENT')
      await addEvent(database.prisma, {
        deliveryId: order.id,
        type: 'REASSIGNED',
        transitionSuccessful: false,
        messageParams: { awardId: award.id },
      })
      await expect(find('TAKEN_AWAY')).resolves.toEqual([])
      await addEvent(database.prisma, {
        deliveryId: order.id,
        type: 'REASSIGNED',
        messageParams: { awardId: award.id },
      })
      await expect(find('TAKEN_AWAY')).resolves.toHaveLength(1)
    })

    test('another rider payout is left alone', async () => {
      await delivered('DISPATCH_STOP', false)
      await expect(find('TAKEN_AWAY')).resolves.toEqual([])
    })

    test('a settled payout is finished', async () => {
      const { award } = await delivered()
      await database.prisma.courierCompensation.update({ where: { id: award.id }, data: { settledAt: NOW } })
      await expect(find('TAKEN_AWAY')).resolves.toEqual([])
    })

    test('two payouts on one order are listed once', async () => {
      const { order, rider } = await delivered()
      await addCompensation(database.prisma, { deliveryId: order.id, courierId: rider.id, reason: 'DISPATCH_STOP' })
      await expect(find('TAKEN_AWAY')).resolves.toHaveLength(1)
    })
  })

  // One unfinished item of each of the six kinds, all earned at the same moment.
  async function oneOfEach(at: Date) {
    const prisma = database.prisma
    await cancelled({ cancelledAt: at })
    await addDelivery(prisma, { waitPayOwedAt: at })
    await addSplitRequest(prisma, { status: 'CONFIRMED', answeredAt: at, waitOwedAt: at })
    await addRemovalRequest(prisma, { status: 'APPROVED', decidedAt: at, paidToRider: true, afterPickup: false })
    await addDelivery(prisma, { courierId: (await addRider(prisma)).id, foodOutcome: 'RETURNED', foodOutcomeAt: at })
    const rider = await addRider(prisma)
    const dropped = await addDelivery(prisma, { status: 'DROPPED_OFF', courierId: rider.id, dropoffReadyAt: at })
    await addEvent(prisma, { deliveryId: dropped.id, type: 'DROPPED_OFF' })
    await addCompensation(prisma, { deliveryId: dropped.id, courierId: rider.id, reason: 'DISPATCH_STOP' })
  }

  const SIX = ['CANCELLATION', 'WAIT', 'SPLIT_WAIT', 'REMOVAL', 'RETURN_TRIP', 'TAKEN_AWAY']
  const kindsBetween = async (from: Date, to: Date) =>
    (await owedFor(database.prisma).findUnfinished(from, to)).map((item) => item.kind)

  test('AC-1: every kind includes both edges of the window and nothing outside it', async () => {
    await oneOfEach(EARNED)
    await expect(kindsBetween(EARNED, EARNED)).resolves.toEqual(SIX)
    await expect(kindsBetween(new Date(EARNED.getTime() + 1), TO)).resolves.toEqual([])
    await expect(kindsBetween(FROM, new Date(EARNED.getTime() - 1))).resolves.toEqual([])
  })

  test('AC-11: nothing earned before 1 December 2026 is shown', async () => {
    await oneOfEach(new Date(OWED_MONEY_SHOWN_FROM.getTime() - 1))
    await expect(kindsBetween(OWED_MONEY_SHOWN_FROM, TO)).resolves.toEqual([])
    await oneOfEach(OWED_MONEY_SHOWN_FROM)
    await expect(kindsBetween(OWED_MONEY_SHOWN_FROM, TO)).resolves.toEqual(SIX)
  })

  test('AC-2: oldest first within a kind', async () => {
    const newer = await cancelled({ cancelledAt: daysAgo(2) })
    const older = await cancelled({ cancelledAt: daysAgo(9) })
    const found = await find('CANCELLATION')
    expect(found.map((item) => item.deliveryId)).toEqual([older.id, newer.id])
  })

  describe('AC-4: each setting at a past moment, saved through the settings save', () => {
    const pause = () => new Promise((resolve) => setTimeout(resolve, 30))

    const menu = (half: number) => ({ FULL_COMPENSATION: 100, HALF_COMPENSATION: half })
    const cases = [
      ['waitPayEnabled', [false, true, false], (s: InstanceConfigDomainService, at?: Date) => s.getWaitPayEnabled(at)],
      ['waitPayFreeMinutes', [3, 4, 5], (s: InstanceConfigDomainService, at?: Date) => s.getWaitPayFreeMinutes(at)],
      [
        'waitPayCentsPerMinute',
        [11, 12, 0],
        (s: InstanceConfigDomainService, at?: Date) => s.getWaitPayCentsPerMinute(at),
      ],
      [
        'returnTripPayPercent',
        [40, 50, 0],
        (s: InstanceConfigDomainService, at?: Date) => s.getReturnTripPayPercent(at),
      ],
      [
        'reassignmentPayoutPolicies',
        [menu(10), menu(20), menu(30)],
        (s: InstanceConfigDomainService, at?: Date) => s.getReassignmentPayoutPolicies(at),
      ],
      [
        'cancellationPayoutPolicy',
        ['HALF_COMPENSATION', 'FULL_COMPENSATION', 'HALF_COMPENSATION'],
        (s: InstanceConfigDomainService, at?: Date) => s.getCancellationPayoutPolicy(at),
      ],
    ] as const

    test.each(cases)('AC-4: %s, changed once, twice and never since', async (name, values, read) => {
      const service = settingsFor(database.prisma)
      const save = (value: unknown) => service.setInstanceConfigSettings({ [name]: value } as any)
      // The menu has to hold the rules the cancellation case saves.
      if (name === 'cancellationPayoutPolicy') {
        await service.setInstanceConfigSettings({ reassignmentPayoutPolicies: menu(50) } as any)
      }
      await save(values[0])
      await pause()
      const first = new Date()
      await pause()
      // Never changed since.
      await expect(read(service, first)).resolves.toEqual(values[0])
      // Changed once since.
      await save(values[1])
      await expect(read(service, first)).resolves.toEqual(values[0])
      await pause()
      const second = new Date()
      await pause()
      // Changed twice since the first moment, once since the second.
      await save(values[2])
      await expect(read(service, first)).resolves.toEqual(values[0])
      await expect(read(service, second)).resolves.toEqual(values[1])
      await expect(read(service)).resolves.toEqual(values[2])
    })

    test('AC-4: another setting, or a removal reason change, is not mistaken for this one', async () => {
      await setSetting(ConfigKey.WAIT_PAY_CENTS_PER_MINUTE, '30')
      await database.prisma.settingChange.createMany({
        data: [
          { key: ConfigKey.WAIT_PAY_FREE_MINUTES, oldValue: 7, newValue: 8, createdAt: daysAgo(2) },
          {
            key: ConfigKey.WAIT_PAY_CENTS_PER_MINUTE,
            subject: 'some-reason',
            oldValue: 99,
            newValue: 1,
            createdAt: daysAgo(2),
          },
        ],
      })
      await expect(settingsFor(database.prisma).getWaitPayCentsPerMinute(EARNED)).resolves.toBe(30)
    })
  })
})

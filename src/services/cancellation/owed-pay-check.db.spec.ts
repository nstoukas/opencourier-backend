import { Logger } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { InstanceConfigDomainService } from 'src/domains/config/instance-config.domain.service'
import { DeliveryDomainService } from 'src/domains/delivery/delivery.domain.service'
import { ConfigRepository } from 'src/persistence/repositories/config.repository'
import { CourierCompensationRepository } from 'src/persistence/repositories/courier-compensation.repository'
import { CourierRepository } from 'src/persistence/repositories/courier.repository'
import { DeliveryEventRepository } from 'src/persistence/repositories/delivery-event.repository'
import { DeliveryRepository } from 'src/persistence/repositories/delivery.repository'
import { OwedMoneyRepository } from 'src/persistence/repositories/owed-money.repository'
import { PartnerChargeRepository } from 'src/persistence/repositories/partner-charge.repository'
import { RemovalRequestRepository } from 'src/persistence/repositories/removal-request.repository'
import { SettingChangeRepository } from 'src/persistence/repositories/setting-change.repository'
import { SplitRequestRepository } from 'src/persistence/repositories/split-request.repository'
import { freshDatabase } from 'src/persistence/test-database.spec'
import {
  addCompensation,
  addDelivery,
  addEvent,
  addQuote,
  addRemovalRequest,
  addRider,
  addSplitRequest,
  addUser,
} from 'src/persistence/test-rows.spec'
import { LeaveWaitCourierService } from 'src/rest-api/delivery/courier/leave-wait.courier.service'
import { DeliveryEventService } from 'src/services/delivery-event/delivery-event.service'
import { OwedMoneyService } from 'src/services/owed-money/owed-money.service'
import { RemovalRequestService } from 'src/services/removal-request/removal-request.service'
import { ConfigKey } from 'src/shared-types'
import { CancellationSweepService } from './cancellation-sweep.service'

// Spec 0109: the hourly check end to end, with the real settle functions, repositories and settings on a real Postgres.
// Only what sends messages outward is a stand in. The real clock is used, because the database stamps `createdAt` with it.
const DAY = 24 * 60 * 60 * 1000
const MINUTE = 60 * 1000

// An object on which any method exists and answers nothing: for the sockets, pushes and webhooks.
const silent = () => {
  const made: Record<string | symbol, jest.Mock> = {}
  return new Proxy(made, {
    get: (target, name) => (name === 'then' ? undefined : (target[name] ??= jest.fn().mockResolvedValue(undefined))),
  }) as any
}

describe('owed-pay-check on a real Postgres (spec 0109)', () => {
  const database = freshDatabase()

  let now: Date
  // Three days ago: when everything below was earned.
  let earned: Date
  let errors: jest.SpyInstance

  beforeEach(() => {
    now = new Date()
    earned = new Date(now.getTime() - 3 * DAY)
    errors = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {})
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {})
  })

  // Delay pay is on unless a test says otherwise (row 405: the settle reads it for each wait).
  beforeEach(async () => {
    await setSetting(ConfigKey.WAIT_PAY_ENABLED, true)
  })

  afterEach(() => jest.restoreAllMocks())

  // `calculation` works out a new rider's amounts, which only a reassignment asks for.
  function build(calculation: any = silent()) {
    const { prisma } = database
    const settingChanges = new SettingChangeRepository(prisma)
    const configRepository = new ConfigRepository(prisma)
    const configDomain = new ConfigDomainService(
      configRepository,
      new InstanceConfigDomainService(configRepository, { get: jest.fn() } as unknown as ConfigService, settingChanges)
    )
    const deliveries = new DeliveryRepository(prisma)
    const events = new DeliveryEventRepository(prisma)
    const removals = new RemovalRequestRepository(prisma)
    const deliveryEvents = new DeliveryEventService(
      { get: jest.fn() } as unknown as ConfigService,
      silent(),
      new CourierRepository(prisma),
      deliveries,
      events,
      silent(),
      silent(),
      silent(),
      silent(),
      calculation,
      silent(),
      configDomain,
      silent(),
      silent(),
      silent(),
      silent(),
      new CourierCompensationRepository(prisma),
      new PartnerChargeRepository(prisma),
      removals,
      undefined,
      new SplitRequestRepository(prisma)
    )
    const owedMoney = new OwedMoneyService(new OwedMoneyRepository(prisma), events, configDomain)
    const check = new CancellationSweepService(
      deliveries,
      deliveryEvents,
      silent(),
      silent(),
      removals,
      new RemovalRequestService(removals, deliveries, events, deliveryEvents, configDomain),
      undefined,
      events,
      owedMoney
    )
    return { check, configDomain, deliveries, deliveryEvents, owedMoney, settingChanges }
  }

  async function setSetting(key: ConfigKey, value: unknown) {
    const type = typeof value
    const stored = type === 'object' ? JSON.stringify(value) : String(value)
    await database.prisma.config.upsert({
      where: { key },
      create: { key, type, value: stored },
      update: { type, value: stored },
    })
  }

  // A change saved two days ago, so after everything was earned.
  async function changedSince(key: ConfigKey, oldValue: any, newValue: any) {
    await setSetting(key, newValue)
    await database.prisma.settingChange.create({
      data: { key, oldValue, newValue, createdAt: new Date(now.getTime() - 2 * DAY) },
    })
  }

  // Every pay setting was changed after the money was earned, each to a value that would pay something else.
  async function ratesChangedSince() {
    await changedSince(ConfigKey.WAIT_PAY_ENABLED, true, false)
    await changedSince(ConfigKey.WAIT_PAY_FREE_MINUTES, 5, 60)
    await changedSince(ConfigKey.WAIT_PAY_CENTS_PER_MINUTE, 10, 0)
    await changedSince(ConfigKey.RETURN_TRIP_PAY_PERCENT, 80, 10)
    await changedSince(ConfigKey.CANCELLATION_PAYOUT_POLICY, 'HALF_COMPENSATION', 'FULL_COMPENSATION')
    await changedSince(
      ConfigKey.REASSIGNMENT_PAYOUT_POLICIES,
      { FULL_COMPENSATION: 100, HALF_COMPENSATION: 40 },
      { FULL_COMPENSATION: 100, HALF_COMPENSATION: 90 }
    )
  }

  const rider = async () => (await addRider(database.prisma)).id

  async function cancellation(courierId?: string) {
    return addDelivery(database.prisma, {
      status: 'CANCELED',
      courierId: courierId ?? (await rider()),
      cancelledAt: earned,
      cancelledFromStatus: 'ACCEPTED',
      cancelledBy: 'RESTAURANT',
      totalCost: 500,
      totalCompensation: 1000,
    })
  }

  // Arrived when the food was due, left 17 minutes later.
  async function wait({ minutes = 17, arrival = true, promised = true } = {}) {
    const courierId = await rider()
    const end = new Date(earned.getTime() + minutes * MINUTE)
    const order = await addDelivery(database.prisma, {
      status: 'DROPPED_OFF',
      courierId,
      promisedReadyAt: promised ? earned : null,
      waitPayOwedAt: end,
    })
    if (arrival) {
      await addEvent(database.prisma, {
        deliveryId: order.id,
        type: 'ARRIVED_AT_PICKUP_LOCATION',
        courierId,
        occurredAt: earned,
      })
    }
    await addEvent(database.prisma, { deliveryId: order.id, type: 'PICKED_UP', courierId, occurredAt: end })
    return order
  }

  async function splitWait() {
    const order = await addDelivery(database.prisma, { status: 'DROPPED_OFF' })
    return addSplitRequest(database.prisma, {
      deliveryId: order.id,
      status: 'CONFIRMED',
      createdAt: new Date(earned.getTime() - 6.5 * MINUTE),
      answeredAt: earned,
      waitOwedAt: earned,
    })
  }

  async function removal() {
    const order = await addDelivery(database.prisma, { status: 'ASSIGNING_COURIER' })
    const request = await addRemovalRequest(database.prisma, {
      deliveryId: order.id,
      status: 'APPROVED',
      decidedAt: earned,
      paidToRider: true,
      chargedToRestaurant: true,
      afterPickup: false,
      payAmount: 350,
      payPolicy: 'FULL_COMPENSATION',
    })
    await addEvent(database.prisma, {
      deliveryId: order.id,
      type: 'REMOVAL_APPROVED',
      occurredAt: earned,
      createdAt: earned,
    })
    return request
  }

  async function returnTrip() {
    const quote = await addQuote(database.prisma, { distanceFee: 350 })
    return addDelivery(database.prisma, {
      status: 'CANCELED',
      courierId: await rider(),
      deliveryQuoteId: quote.id,
      foodOutcome: 'RETURNED',
      foodOutcomeAt: earned,
    })
  }

  async function takenAway() {
    const courierId = await rider()
    const order = await addDelivery(database.prisma, { status: 'DROPPED_OFF', courierId, dropoffReadyAt: earned })
    await addEvent(database.prisma, { deliveryId: order.id, type: 'DROPPED_OFF' })
    return addCompensation(database.prisma, { deliveryId: order.id, courierId, reason: 'DISPATCH_STOP', amount: 200 })
  }

  const awardsOf = (deliveryId: string) => database.prisma.courierCompensation.findMany({ where: { deliveryId } })
  const chargesOf = (deliveryId: string) => database.prisma.partnerCharge.findMany({ where: { deliveryId } })
  const eventsOf = async (deliveryId: string, type: string) =>
    (await database.prisma.deliveryEvent.findMany({ where: { deliveryId } })).filter((event) => event.type === type)
  const waitMark = async (id: string) =>
    (await database.prisma.delivery.findUniqueOrThrow({ where: { id } })).waitPayOwedAt
  const everything = async () => ({
    awards: await database.prisma.courierCompensation.count(),
    events: await database.prisma.deliveryEvent.count(),
    charges: await database.prisma.partnerCharge.count(),
  })

  test('AC-1, AC-3, AC-4, AC-7, AC-8: six kinds earned 3 days ago are each written once, at the rates of that day', async () => {
    await ratesChangedSince()
    const cancelled = await cancellation()
    const waited = await wait()
    const split = await splitWait()
    const removed = await removal()
    const returned = await returnTrip()
    const taken = await takenAway()
    const { check, owedMoney } = build()
    const startedAt = new Date(Date.now() - 1000)

    await check.checkOwedPay(now)

    // The rule then: half of the menu then, 40% of 1000. Now it would be 1000.
    expect(await awardsOf(cancelled.id)).toMatchObject([{ reason: 'CANCELLATION', amount: 400 }])
    expect(await eventsOf(cancelled.id, 'COURIER_PAID_FOR_CANCELLATION')).toHaveLength(1)
    expect(await chargesOf(cancelled.id)).toMatchObject([{ reason: 'CANCELLATION', amount: 500 }])

    // 17 minutes less 5 free, at 10 cents, though the rate is 0 now (AC-5).
    expect(await awardsOf(waited.id)).toMatchObject([{ reason: 'WAITING', amount: 120, waitMinutes: 12 }])
    expect(await eventsOf(waited.id, 'COURIER_PAID_FOR_WAIT')).toHaveLength(1)
    expect(await chargesOf(waited.id)).toMatchObject([{ amount: 120 }])
    expect(await waitMark(waited.id)).toBeNull()

    // 6 whole minutes at 10 cents, though wait pay is off now.
    expect(await awardsOf(split.deliveryId)).toMatchObject([{ policy: 'SPLIT_WAIT', amount: 60 }])
    expect(await eventsOf(split.deliveryId, 'COURIER_PAID_FOR_WAIT')).toHaveLength(1)
    expect(await chargesOf(split.deliveryId)).toMatchObject([{ amount: 60 }])

    expect(await awardsOf(removed.deliveryId)).toMatchObject([{ reason: 'REMOVAL', amount: 350 }])
    expect(await eventsOf(removed.deliveryId, 'COURIER_PAID_FOR_REMOVAL')).toHaveLength(1)
    expect(await chargesOf(removed.deliveryId)).toMatchObject([{ reason: 'REMOVAL', amount: 350 }])

    // 80% of 350, not 10%.
    expect(await awardsOf(returned.id)).toMatchObject([{ reason: 'RETURN_TRIP', amount: 280 }])
    expect(await eventsOf(returned.id, 'COURIER_PAID_FOR_RETURN_TRIP')).toHaveLength(1)

    const settled = await database.prisma.courierCompensation.findUniqueOrThrow({ where: { id: taken.id } })
    expect(settled.settledAt).not.toBeNull()
    expect(await eventsOf(taken.deliveryId, 'COURIER_PAY_SETTLED')).toHaveLength(1)

    // AC-7: late pay and late charges count on the day they are written.
    const written = [
      ...(await database.prisma.courierCompensation.findMany({ where: { id: { not: taken.id } } })),
      ...(await database.prisma.partnerCharge.findMany()),
    ]
    for (const row of written) expect(row.createdAt.getTime()).toBeGreaterThanOrEqual(startedAt.getTime())

    await expect(owedMoney.findUnfinished(new Date(now.getTime() - 30 * DAY), now)).resolves.toEqual([])
    const after = await everything()
    await check.checkOwedPay(now)
    await expect(everything()).resolves.toEqual(after)
    expect(errors).not.toHaveBeenCalled()
  })

  test('AC-6: while the settings record cannot be read nothing is worked out, and the next run pays', async () => {
    await ratesChangedSince()
    const cancelled = await cancellation()
    const waited = await wait()
    const split = await splitWait()
    const returned = await returnTrip()
    const { check, settingChanges } = build()
    const read = jest.spyOn(settingChanges, 'findChangesSince').mockRejectedValue(new Error('record unreadable'))

    await check.checkOwedPay(now)

    for (const id of [cancelled.id, waited.id, split.deliveryId, returned.id]) {
      expect(await awardsOf(id)).toEqual([])
    }
    expect(await waitMark(waited.id)).not.toBeNull()
    const request = await database.prisma.splitRequest.findUniqueOrThrow({ where: { id: split.id } })
    expect(request.waitOwedAt).toEqual(earned)
    expect(errors).toHaveBeenCalledWith(expect.stringContaining('record unreadable'), expect.anything())

    read.mockRestore()
    await check.checkOwedPay(now)
    expect(await awardsOf(cancelled.id)).toMatchObject([{ amount: 400 }])
    expect(await awardsOf(waited.id)).toMatchObject([{ amount: 120 }])
    expect(await awardsOf(split.deliveryId)).toMatchObject([{ amount: 60 }])
    expect(await awardsOf(returned.id)).toMatchObject([{ amount: 280 }])
  })

  test('AC-4: the first write too uses the rate in force when it was earned', async () => {
    await ratesChangedSince()
    const returned = await returnTrip()
    await build().deliveryEvents.settleReturnTrip(returned.id)
    expect(await awardsOf(returned.id)).toMatchObject([{ amount: 280 }])
  })

  test('AC-5: a rate that was already 0 when the wait ended writes nothing and clears the mark', async () => {
    await changedSince(ConfigKey.WAIT_PAY_FREE_MINUTES, 5, 5)
    await changedSince(ConfigKey.WAIT_PAY_CENTS_PER_MINUTE, 0, 10)
    const waited = await wait()
    await build().check.checkOwedPay(now)
    expect(await awardsOf(waited.id)).toEqual([])
    expect(await waitMark(waited.id)).toBeNull()
  })

  test('AC-5: a whole wait with 0 paid minutes at the rates of its time clears the mark and says so', async () => {
    // 5 free minutes now would pay it; 30 were in force then.
    await changedSince(ConfigKey.WAIT_PAY_FREE_MINUTES, 30, 5)
    await setSetting(ConfigKey.WAIT_PAY_CENTS_PER_MINUTE, 10)
    const waited = await wait()
    await build().check.checkOwedPay(now)
    expect(await awardsOf(waited.id)).toEqual([])
    expect(await waitMark(waited.id)).toBeNull()
    expect(Logger.prototype.warn).toHaveBeenCalledWith(expect.stringContaining('WAIT_PAY_NOTHING_OWED'))
  })

  test.each([
    ['the arrival is missing from the record', { arrival: false }],
    // The known difference from the spec: without a promised time the minutes cannot be worked out.
    ['the order has no promised time', { promised: false, minutes: 3 }],
  ])('AC-5: the mark stays when %s', async (_name, shape) => {
    await setSetting(ConfigKey.WAIT_PAY_FREE_MINUTES, 5)
    await setSetting(ConfigKey.WAIT_PAY_CENTS_PER_MINUTE, 10)
    const waited = await wait(shape)
    await build().check.checkOwedPay(now)
    expect(await awardsOf(waited.id)).toEqual([])
    expect(await waitMark(waited.id)).not.toBeNull()
  })

  test('AC-1, AC-9: rider A was removed unpaid before pickup; B took the order, it was cancelled, B is paid', async () => {
    await setSetting(ConfigKey.CANCELLATION_PAYOUT_POLICY, 'FULL_COMPENSATION')
    const riderA = await rider()
    const riderB = await rider()
    const order = await cancellation(riderB)
    await addRemovalRequest(database.prisma, {
      deliveryId: order.id,
      courierId: riderA,
      status: 'APPROVED',
      decidedAt: new Date(earned.getTime() - MINUTE),
      paidToRider: false,
      afterPickup: false,
      settledAt: earned,
    })
    const { check, owedMoney } = build()
    await expect(owedMoney.findUnfinished(new Date(now.getTime() - 30 * DAY), now)).resolves.toMatchObject([
      { kind: 'CANCELLATION', riderOwed: true, courierId: riderB },
    ])
    await check.checkOwedPay(now)
    expect(await awardsOf(order.id)).toMatchObject([{ courierId: riderB, amount: 1000 }])
  })

  test('AC-1: money earned 23 hours or 31 days ago is left alone by the hourly check', async () => {
    await setSetting(ConfigKey.CANCELLATION_PAYOUT_POLICY, 'FULL_COMPENSATION')
    earned = new Date(now.getTime() - 23 * 60 * MINUTE)
    const tooNew = await cancellation()
    earned = new Date(now.getTime() - 31 * DAY)
    const tooOld = await cancellation()
    await build().check.checkOwedPay(now)
    expect(await awardsOf(tooNew.id)).toEqual([])
    expect(await awardsOf(tooOld.id)).toEqual([])
  })

  // Row 405: two riders on one order. A arrives when the food is due and leaves 17 minutes later (12 paid minutes at 5
  // free). B arrives at minute 20 and takes the food at minute `bEnd` (10 paid minutes at minute 30).
  const minute = (n: number) => new Date(earned.getTime() + n * MINUTE)

  async function twoRiders({ bEnd = 30 }: { bEnd?: number } = {}) {
    const riderA = await rider()
    const riderB = await rider()
    const order = await addDelivery(database.prisma, {
      status: 'DROPPED_OFF',
      courierId: riderB,
      promisedReadyAt: earned,
      waitPayOwedAt: minute(17),
    })
    const step = (
      type: 'ARRIVED_AT_PICKUP_LOCATION' | 'WAIT_UNDISPATCHED' | 'PICKED_UP',
      courierId: string,
      at: Date
    ) => addEvent(database.prisma, { deliveryId: order.id, type, courierId, occurredAt: at, createdAt: at })
    await step('ARRIVED_AT_PICKUP_LOCATION', riderA, minute(0))
    const aEnd = await step('WAIT_UNDISPATCHED', riderA, minute(17))
    return {
      order,
      riderA,
      riderB,
      aEnd,
      bArrives: () => step('ARRIVED_AT_PICKUP_LOCATION', riderB, minute(20)),
      // The write that ends B's wait replaces A's mark.
      bPicksUp: async () => {
        const end = await step('PICKED_UP', riderB, minute(bEnd))
        await markAt(order.id, minute(bEnd))
        return end
      },
    }
  }

  const markAt = (id: string, at: Date) =>
    database.prisma.delivery.update({ where: { id }, data: { waitPayOwedAt: at } })

  // The next write of a payout fails, as a database that is down for a moment would.
  const failNextPayout = () =>
    jest.spyOn(CourierCompensationRepository.prototype, 'create').mockRejectedValueOnce(new Error('database down'))

  const waitSettings = async () => {
    await setSetting(ConfigKey.WAIT_PAY_FREE_MINUTES, 5)
    await setSetting(ConfigKey.WAIT_PAY_CENTS_PER_MINUTE, 10)
  }

  // A change saved at `minute(19)`: after A's wait ended, before B's did.
  async function changedBetween(key: ConfigKey, oldValue: any, newValue: any) {
    await setSetting(key, newValue)
    await database.prisma.settingChange.create({ data: { key, oldValue, newValue, createdAt: minute(19) } })
  }

  const paid = async (deliveryId: string) => ({
    awards: (
      await database.prisma.courierCompensation.findMany({ where: { deliveryId }, orderBy: { amount: 'asc' } })
    ).map((award) => ({ courierId: award.courierId, amount: award.amount, minutes: award.waitMinutes })),
    events: (await eventsOf(deliveryId, 'COURIER_PAID_FOR_WAIT')).map((event) => event.courierId).sort(),
    charges: (await chargesOf(deliveryId)).map((charge) => charge.amount).sort((a, b) => a - b),
  })

  test('row 405: A was not paid and B replaced the mark: both are paid once, and a second run writes nothing', async () => {
    await waitSettings()
    const { order, riderA, riderB, aEnd, bArrives, bPicksUp } = await twoRiders()
    const { check, deliveryEvents } = build()
    failNextPayout()
    await deliveryEvents.settleWaitPay(order.id)
    expect((await paid(order.id)).awards).toEqual([])
    expect(await waitMark(order.id)).toEqual(minute(17))
    errors.mockClear()

    await bArrives()
    const bEnd = await bPicksUp()
    await check.checkOwedPay(now)

    expect(await paid(order.id)).toEqual({
      awards: [
        { courierId: riderB, amount: 100, minutes: 10 },
        { courierId: riderA, amount: 120, minutes: 12 },
      ],
      events: [riderA, riderB].sort(),
      charges: [100, 120],
    })
    const keys = (await awardsOf(order.id)).map((award) => award.waitOf).sort()
    expect(keys).toEqual([`${order.id}:${aEnd.id}`, `${order.id}:${bEnd.id}`].sort())
    expect(await waitMark(order.id)).toBeNull()
    expect(errors).not.toHaveBeenCalled()

    const after = await everything()
    await check.checkOwedPay(now)
    await deliveryEvents.settleWaitPay(order.id)
    await expect(everything()).resolves.toEqual(after)
  })

  test('row 405: a failure at the second payout keeps the mark, and the next run pays only what is missing', async () => {
    await waitSettings()
    const { order, bArrives, bPicksUp } = await twoRiders()
    await bArrives()
    await bPicksUp()
    const { deliveryEvents, owedMoney } = build()
    const real = CourierCompensationRepository.prototype.create
    let writes = 0
    const spy = jest
      .spyOn(CourierCompensationRepository.prototype, 'create')
      .mockImplementation(function (this: CourierCompensationRepository, ...args: Parameters<typeof real>) {
        writes += 1
        return writes === 2 ? Promise.reject(new Error('database down')) : real.apply(this, args)
      })

    await deliveryEvents.settleWaitPay(order.id)
    // Oldest first: A's is written.
    expect((await paid(order.id)).awards).toMatchObject([{ amount: 120 }])
    expect(await waitMark(order.id)).toEqual(minute(30))
    // A's late award does not make the board say B was paid.
    const unfinished = await owedMoney.findUnfinishedOfKind('WAIT', new Date(0), now)
    expect(unfinished).toMatchObject([{ deliveryId: order.id, riderOwed: true }])

    spy.mockRestore()
    await deliveryEvents.settleWaitPay(order.id)
    expect((await paid(order.id)).awards).toMatchObject([{ amount: 100 }, { amount: 120 }])
    expect((await paid(order.id)).charges).toEqual([100, 120])
    expect(await waitMark(order.id)).toBeNull()
  })

  test('row 405: B waited 0 paid minutes: A is still paid, the mark is cleared, once', async () => {
    await waitSettings()
    // 40 seconds after arriving.
    const { order, riderA, bArrives, bPicksUp } = await twoRiders({ bEnd: 20 + 40 / 60 })
    await bArrives()
    await bPicksUp()
    const { check, deliveryEvents } = build()

    await check.checkOwedPay(now)

    expect(await paid(order.id)).toEqual({
      awards: [{ courierId: riderA, amount: 120, minutes: 12 }],
      events: [riderA],
      charges: [120],
    })
    expect(await waitMark(order.id)).toBeNull()
    const after = await everything()
    await deliveryEvents.settleWaitPay(order.id)
    await expect(everything()).resolves.toEqual(after)
  })

  test.each([
    ['off when A left, on when B took the food', false, true, 100],
    ['on when A left, off when B took the food', true, false, 120],
  ])('row 405: delay pay %s: only the wait it was on for is paid', async (_name, before, after, amount) => {
    await waitSettings()
    await changedBetween(ConfigKey.WAIT_PAY_ENABLED, before, after)
    const { order, riderA, riderB, bArrives, bPicksUp } = await twoRiders()
    await bArrives()
    await bPicksUp()

    await build().check.checkOwedPay(now)

    const courierId = before ? riderA : riderB
    expect((await paid(order.id)).awards).toMatchObject([{ courierId, amount }])
    expect((await paid(order.id)).charges).toEqual([amount])
    expect(await waitMark(order.id)).toBeNull()
  })

  test('row 405, AC-4: rate and free minutes changed between the two ends: each wait at its own', async () => {
    await changedBetween(ConfigKey.WAIT_PAY_FREE_MINUTES, 5, 25)
    await changedBetween(ConfigKey.WAIT_PAY_CENTS_PER_MINUTE, 10, 20)
    const { order, riderA, riderB, bArrives, bPicksUp } = await twoRiders()
    await bArrives()
    await bPicksUp()

    await build().check.checkOwedPay(now)

    // A: 12 minutes at 10. B: minutes 25 to 30 at 20.
    expect((await paid(order.id)).awards).toEqual([
      { courierId: riderB, amount: 100, minutes: 5 },
      { courierId: riderA, amount: 120, minutes: 12 },
    ])
  })

  test('row 405: B has only just arrived: A is paid and the mark is cleared', async () => {
    await waitSettings()
    const { order, riderA, bArrives } = await twoRiders()
    await bArrives()

    await build().check.checkOwedPay(now)

    expect((await paid(order.id)).awards).toEqual([{ courierId: riderA, amount: 120, minutes: 12 }])
    expect(await waitMark(order.id)).toBeNull()
    expect(errors).not.toHaveBeenCalled()
  })

  test.each([
    ['A is paid', true, [120]],
    ['A earned nothing', false, []],
  ])(
    'row 405: the mark is B’s but B’s end was never saved (%s): the mark stays and says so',
    async (_n, on, charges) => {
      await waitSettings()
      if (!on) await changedBetween(ConfigKey.WAIT_PAY_ENABLED, false, true)
      const { order, bArrives } = await twoRiders()
      await bArrives()
      await markAt(order.id, minute(30))

      await build().deliveryEvents.settleWaitPay(order.id)

      expect((await paid(order.id)).charges).toEqual(charges)
      expect((await paid(order.id)).awards).toHaveLength(charges.length)
      expect(await waitMark(order.id)).toEqual(minute(30))
      expect(errors).toHaveBeenCalledWith(expect.stringContaining('WAIT_PAY_NOT_ON_TRAIL'))
    }
  )

  // Row 405: B's wait is written while A's cannot be, however often the check runs.
  test('row 405: one rider’s wait that always fails to save does not hold back the other’s', async () => {
    await waitSettings()
    const { order, riderA, riderB, bArrives, bPicksUp } = await twoRiders()
    await bArrives()
    await bPicksUp()
    const { check, deliveryEvents } = build()
    const real = CourierCompensationRepository.prototype.create
    const failing = jest
      .spyOn(CourierCompensationRepository.prototype, 'create')
      .mockImplementation(function (this: CourierCompensationRepository, ...args: Parameters<typeof real>) {
        return args[0].courierId === riderA ? Promise.reject(new Error('database down')) : real.apply(this, args)
      })
    const onlyB = {
      awards: [{ courierId: riderB, amount: 100, minutes: 10 }],
      events: [riderB],
      charges: [100],
    }

    await check.checkOwedPay(now)
    expect(await paid(order.id)).toEqual(onlyB)
    expect(await waitMark(order.id)).toEqual(minute(30))
    expect(errors).toHaveBeenCalledWith(expect.stringContaining('WAIT_PAY_SETTLE_FAILED'), expect.anything())
    const afterFirst = await everything()

    await check.checkOwedPay(now)
    await deliveryEvents.settleWaitPay(order.id)
    await expect(everything()).resolves.toEqual(afterFirst)
    expect(await waitMark(order.id)).toEqual(minute(30))

    failing.mockRestore()
    await check.checkOwedPay(now)
    expect(await paid(order.id)).toEqual({
      awards: [
        { courierId: riderB, amount: 100, minutes: 10 },
        { courierId: riderA, amount: 120, minutes: 12 },
      ],
      events: [riderA, riderB].sort(),
      charges: [100, 120],
    })
    expect(await waitMark(order.id)).toBeNull()
    const afterAll = await everything()
    await deliveryEvents.settleWaitPay(order.id)
    await expect(everything()).resolves.toEqual(afterAll)
  })

  // Row 405: the acts that end a wait and mark it, run for real, so the mark and the event get the times the server gives
  // them. An event later than its mark would read as a wait that never ended, and the mark would stay for ever.
  type Deliveries = ReturnType<typeof build>['deliveryEvents']
  type Act = (service: Deliveries, orderId: string, riderId: string, newRiderId: string) => Promise<unknown>
  const read = (id: string) => new DeliveryRepository(database.prisma).findByIdOrThrow(id)

  const ACTS: [string, string, Act][] = [
    [
      'an admin presses Picked up, with no time sent',
      'PICKED_UP',
      (service, deliveryId) =>
        service.processDeliveryEvent({ deliveryId, type: 'PICKED_UP', actor: 'ADMIN', source: 'OPENCOURIER' } as any),
    ],
    [
      'an admin reassigns the order',
      'REASSIGNED',
      (service, deliveryId, riderId, newRiderId) =>
        service.processDeliveryEvent({
          deliveryId,
          type: 'REASSIGNED',
          actor: 'ADMIN',
          source: 'OPENCOURIER',
          courierId: newRiderId,
          droppedCourierId: riderId,
        } as any),
    ],
    [
      'the rider leaves after the limit',
      'WAIT_UNDISPATCHED',
      async (service, deliveryId, riderId) => service.leaveWait(await read(deliveryId), riderId, new Date()),
    ],
    [
      'a removal is approved',
      'REMOVAL_APPROVED',
      async (service, deliveryId, riderId) =>
        service.removeRiderBeforePickup(await read(deliveryId), riderId, 'Vehicle broke down'),
    ],
    [
      'a dispatch stop returns the order',
      'RETURNED_TO_WAITING',
      (service, deliveryId, riderId) =>
        service.returnToWaitingForDispatchStop(deliveryId, riderId, 'ADMIN', { message: 'Dispatch stopped' } as any),
    ],
  ]

  // A rider who arrived 17 minutes ago, when the food was due, so 12 minutes at 10 cents are owed at 5 free.
  async function arrivedOrder({ arrival = true, promised = true } = {}) {
    await waitSettings()
    const riderId = await rider()
    const newRiderId = await rider()
    const arrivedAt = new Date(Date.now() - 17 * MINUTE)
    const order = await addDelivery(database.prisma, {
      status: 'COURIER_ARRIVED_AT_PICKUP_LOCATION',
      courierId: riderId,
      promisedReadyAt: promised ? arrivedAt : null,
      arrivedAtPickupAt: arrival ? arrivedAt : null,
    })
    if (arrival) {
      await addEvent(database.prisma, {
        deliveryId: order.id,
        type: 'ARRIVED_AT_PICKUP_LOCATION',
        courierId: riderId,
        occurredAt: arrivedAt,
      })
    }
    return { order, riderId, newRiderId }
  }

  // A reassignment asks for the new rider's amounts.
  const amounts = { totalCost: 500, totalCompensation: 400, fee: 50, feePercentage: 10 }
  const buildForActs = () => build({ calculateDeliveryAmountsForMatchedCourier: async () => amounts })

  test.each(ACTS)('row 405: %s: the wait is paid once and the mark cleared', async (_name, endType, act) => {
    const { order, riderId, newRiderId } = await arrivedOrder()
    // A slow database: every write starts 20 ms late, so a time taken after the mark is surely later than it, not
    // now and then in the same millisecond.
    const slow = <T extends (...args: any[]) => Promise<any>>(real: T) =>
      async function (this: unknown, ...args: Parameters<T>) {
        await new Promise((resolve) => setTimeout(resolve, 20))
        return real.apply(this, args)
      } as any
    const { updateIfMatches, inTransaction } = DeliveryRepository.prototype
    jest.spyOn(DeliveryRepository.prototype, 'inTransaction').mockImplementation(slow(inTransaction))
    const writes = jest.spyOn(DeliveryRepository.prototype, 'updateIfMatches').mockImplementation(slow(updateIfMatches))
    const { deliveryEvents } = buildForActs()

    await act(deliveryEvents, order.id, riderId, newRiderId)

    // The mark, as the settle's clearing write names it, or as it still stands.
    const cleared = writes.mock.calls.find(([, , data]) => data.waitPayOwedAt === null)
    const mark = (cleared?.[1].waitPayOwedAt as Date | undefined) ?? (await waitMark(order.id))!
    const [end] = await eventsOf(order.id, endType as any)
    expect(end!.occurredAt.getTime()).toBeLessThanOrEqual(mark.getTime())
    expect(await paid(order.id)).toEqual({
      awards: [{ courierId: riderId, amount: 120, minutes: 12 }],
      events: [riderId],
      charges: [120],
    })
    expect(await waitMark(order.id)).toBeNull()
    expect(errors).not.toHaveBeenCalledWith(expect.stringContaining('WAIT_PAY_NOT_ON_TRAIL'))
  })

  // Row 406: the wait pay settings, and only those, cannot be read. Everything else the act reads still can.
  function waitSettingsUnreadable() {
    const real = ConfigRepository.prototype.getByKey
    return jest
      .spyOn(ConfigRepository.prototype, 'getByKey')
      .mockImplementation(function (this: ConfigRepository, key: ConfigKey) {
        return key.startsWith('waitPay') ? Promise.reject(new Error('settings unreadable')) : real.call(this, key)
      })
  }

  // A setting saved after the wait ended.
  async function changedAfter(key: ConfigKey, oldValue: any, newValue: any) {
    await setSetting(key, newValue)
    await database.prisma.settingChange.create({ data: { key, oldValue, newValue, createdAt: new Date() } })
  }

  // The hourly check two days on, when this wait is old enough for it.
  const inTwoDays = () => new Date(Date.now() + 2 * DAY)

  // The act with the settings unreadable: it goes through, and leaves the mark for a retry.
  async function endsUnreadable(act: Act, endType: string) {
    const made = await arrivedOrder()
    const unreadable = waitSettingsUnreadable()
    const built = buildForActs()

    await act(built.deliveryEvents, made.order.id, made.riderId, made.newRiderId)

    expect(await eventsOf(made.order.id, endType as any)).toMatchObject([{ transitionSuccessful: true }])
    expect(await read(made.order.id)).not.toMatchObject({ status: 'COURIER_ARRIVED_AT_PICKUP_LOCATION' })
    expect(await awardsOf(made.order.id)).toEqual([])
    expect(await waitMark(made.order.id)).not.toBeNull()
    expect(errors).toHaveBeenCalledWith(expect.stringContaining('Could not read the delay pay settings'))
    return { ...made, ...built, unreadable }
  }

  test.each(ACTS)(
    'row 406: %s while the settings cannot be read: marked, then paid once at the rate of its own time',
    async (_name, endType, act) => {
      const { order, riderId, check, deliveryEvents, unreadable } = await endsUnreadable(act, endType)

      // Still unreadable: the retry pays nothing and keeps the mark.
      await check.checkOwedPay(inTwoDays())
      expect(await awardsOf(order.id)).toEqual([])
      expect(await waitMark(order.id)).not.toBeNull()

      unreadable.mockRestore()
      await changedAfter(ConfigKey.WAIT_PAY_CENTS_PER_MINUTE, 10, 20)
      await check.checkOwedPay(inTwoDays())

      expect(await paid(order.id)).toEqual({
        awards: [{ courierId: riderId, amount: 120, minutes: 12 }],
        events: [riderId],
        charges: [120],
      })
      expect(await waitMark(order.id)).toBeNull()
      const after = await everything()
      await check.checkOwedPay(inTwoDays())
      await deliveryEvents.settleWaitPay(order.id)
      await expect(everything()).resolves.toEqual(after)
    }
  )

  test.each(ACTS)(
    'row 406: %s while the settings cannot be read, delay pay off at that time: nothing paid, mark cleared',
    async (_name, endType, act) => {
      const { order, check, unreadable } = await endsUnreadable(act, endType)

      unreadable.mockRestore()
      // It was off when the wait ended and switched on afterwards.
      await changedAfter(ConfigKey.WAIT_PAY_ENABLED, false, true)
      await check.checkOwedPay(inTwoDays())

      expect(await paid(order.id)).toEqual({ awards: [], events: [], charges: [] })
      expect(await waitMark(order.id)).toBeNull()
    }
  )

  test.each(
    ACTS.flatMap(([name, endType, act]) => [
      [name, 'no arrival', { arrival: false }, endType, act] as const,
      [name, 'no promised time', { promised: false }, endType, act] as const,
    ])
  )('row 406: %s with %s, settings unreadable: no mark', async (_name, _what, missing, endType, act) => {
    const { order, riderId, newRiderId } = await arrivedOrder(missing)
    waitSettingsUnreadable()

    await act(buildForActs().deliveryEvents, order.id, riderId, newRiderId)

    expect(await eventsOf(order.id, endType as any)).toMatchObject([{ transitionSuccessful: true }])
    expect(await waitMark(order.id)).toBeNull()
    expect(await awardsOf(order.id)).toEqual([])
  })

  // AC-4, AC-5: a rider taps Picked up, or leaves, with no signal, and the step reaches the server later. What the wait
  // earned is decided by the settings at the tap. Run through the services the rider's own endpoints call.
  type Step = (built: ReturnType<typeof build>, orderId: string, riderId: string, tapAgeMs?: number) => Promise<unknown>
  const STEPS: [string, string, Step][] = [
    [
      'Picked up',
      'PICKED_UP',
      ({ deliveries, deliveryEvents, configDomain }, orderId, _riderId, tapAgeMs) =>
        new DeliveryDomainService(
          deliveries,
          silent(),
          silent(),
          deliveryEvents,
          new CourierRepository(database.prisma),
          new CourierCompensationRepository(database.prisma),
          configDomain,
          silent()
        ).markAsPickedUp(orderId, tapAgeMs === undefined ? undefined : { receivedAt: new Date(), tapAgeMs }),
    ],
    [
      'Leave',
      'WAIT_UNDISPATCHED',
      ({ deliveries, deliveryEvents, configDomain }, orderId, riderId, tapAgeMs) =>
        new LeaveWaitCourierService(
          deliveries,
          configDomain,
          deliveryEvents,
          new SplitRequestRepository(database.prisma)
        ).leave(orderId, riderId, tapAgeMs),
    ],
  ]

  const TAP_AGE = 10 * MINUTE

  // Arrived when the food was due and tapped 17 minutes later, so 12 minutes are paid at 5 free. `tapAge` is how long
  // the tap has been on its way.
  async function tappedAfter17Minutes(tapAge = TAP_AGE) {
    await waitSettings()
    const riderId = await rider()
    const arrivedAt = new Date(Date.now() - tapAge - 17 * MINUTE)
    const order = await addDelivery(database.prisma, {
      status: 'COURIER_ARRIVED_AT_PICKUP_LOCATION',
      courierId: riderId,
      createdAt: new Date(arrivedAt.getTime() - 30 * MINUTE),
      promisedReadyAt: arrivedAt,
      arrivedAtPickupAt: arrivedAt,
    })
    await addEvent(database.prisma, {
      deliveryId: order.id,
      type: 'ARRIVED_AT_PICKUP_LOCATION',
      courierId: riderId,
      occurredAt: arrivedAt,
      createdAt: arrivedAt,
    })
    return { order, riderId }
  }

  async function changedMinutesAgo(minutes: number, key: ConfigKey, oldValue: any, newValue: any) {
    await setSetting(key, newValue)
    await database.prisma.settingChange.create({
      data: { key, oldValue, newValue, createdAt: new Date(Date.now() - minutes * MINUTE) },
    })
  }

  // Every write that set the "pay is owed" mark. Read from the writes, because a settle that finds nothing owed clears
  // a wrong mark again at once.
  function watchMarks() {
    const writes = jest.spyOn(DeliveryRepository.prototype, 'updateIfMatches')
    return () => writes.mock.calls.filter(([, , data]) => data.waitPayOwedAt instanceof Date)
  }

  const PAID_AT_THE_TAP = (riderId: string) => ({
    awards: [{ courierId: riderId, amount: 120, minutes: 12 }],
    events: [riderId],
    charges: [120],
  })
  const NOTHING = { awards: [], events: [], charges: [] }

  // [what changed, the key, the value that pays, the value that pays nothing]
  const CHANGES: [string, ConfigKey, unknown, unknown][] = [
    ['delay pay on or off', ConfigKey.WAIT_PAY_ENABLED, true, false],
    ['the rate', ConfigKey.WAIT_PAY_CENTS_PER_MINUTE, 10, 0],
    ['the free minutes', ConfigKey.WAIT_PAY_FREE_MINUTES, 5, 60],
  ]
  const STEPS_AND_CHANGES = STEPS.flatMap(([step, endType, act]) =>
    CHANGES.map(([what, key, pays, paysNothing]) => ({ step, endType, act, what, key, pays, paysNothing }))
  )

  test.each(STEPS_AND_CHANGES)(
    'AC-4, AC-5: $step tapped without signal, $what changed to pay nothing before it arrives: paid once as at the tap',
    async ({ act, endType, key, pays, paysNothing }) => {
      const { order, riderId } = await tappedAfter17Minutes()
      await changedMinutesAgo(3, key, pays, paysNothing)
      const built = build()
      const marks = watchMarks()

      await act(built, order.id, riderId, TAP_AGE)

      expect(await eventsOf(order.id, endType)).toMatchObject([{ transitionSuccessful: true }])
      expect(marks()).toHaveLength(1)
      expect(await paid(order.id)).toEqual(PAID_AT_THE_TAP(riderId))
      expect(await waitMark(order.id)).toBeNull()

      const after = await everything()
      await built.deliveryEvents.settleWaitPay(order.id)
      await built.check.checkOwedPay(inTwoDays())
      await expect(everything()).resolves.toEqual(after)
    }
  )

  test.each(STEPS_AND_CHANGES)(
    'AC-4, AC-5: $step tapped without signal, $what changed to pay only after the tap: never marked, nothing paid',
    async ({ act, endType, key, pays, paysNothing }) => {
      const { order, riderId } = await tappedAfter17Minutes()
      await changedMinutesAgo(3, key, paysNothing, pays)
      const built = build()
      const marks = watchMarks()

      await act(built, order.id, riderId, TAP_AGE)

      expect(await eventsOf(order.id, endType)).toMatchObject([{ transitionSuccessful: true }])
      expect(marks()).toEqual([])
      expect(await waitMark(order.id)).toBeNull()
      await built.check.checkOwedPay(inTwoDays())
      expect(await paid(order.id)).toEqual(NOTHING)
    }
  )

  test.each(STEPS)(
    'row 406, AC-6: %s arrives late while the record of changes cannot be read: marked, then paid once as at the tap',
    async (_step, endType, act) => {
      const { order, riderId } = await tappedAfter17Minutes()
      // Off now, so only the unreadable record can tell that it was on at the tap.
      await changedMinutesAgo(3, ConfigKey.WAIT_PAY_ENABLED, true, false)
      const built = build()
      const read = jest.spyOn(built.settingChanges, 'findChangesSince').mockRejectedValue(new Error('record unreadable'))

      await act(built, order.id, riderId, TAP_AGE)

      expect(await eventsOf(order.id, endType)).toMatchObject([{ transitionSuccessful: true }])
      expect(await waitMark(order.id)).not.toBeNull()
      expect(await paid(order.id)).toEqual(NOTHING)

      read.mockRestore()
      await built.check.checkOwedPay(inTwoDays())
      expect(await paid(order.id)).toEqual(PAID_AT_THE_TAP(riderId))
      expect(await waitMark(order.id)).toBeNull()
    }
  )

  test.each(STEPS)('AC-4: %s sent online, no setting changed: paid at once', async (_step, _endType, act) => {
    const { order, riderId } = await tappedAfter17Minutes(0)
    await act(build(), order.id, riderId)
    expect(await paid(order.id)).toEqual(PAID_AT_THE_TAP(riderId))
    expect(await waitMark(order.id)).toBeNull()
  })

  test.each(STEPS_AND_CHANGES)(
    'AC-4: $step sent online, $what changed to pay nothing during the wait: never marked, nothing paid',
    async ({ act, key, pays, paysNothing }) => {
      const { order, riderId } = await tappedAfter17Minutes(0)
      await changedMinutesAgo(3, key, pays, paysNothing)
      const marks = watchMarks()
      await act(build(), order.id, riderId)
      expect(marks()).toEqual([])
      expect(await paid(order.id)).toEqual(NOTHING)
    }
  )

  test('spec 0107: each late payment names the admin whose act earned it, and nobody when there was none', async () => {
    await ratesChangedSince()
    const { prisma } = database
    const maria = await addUser(prisma)

    // One of each kind, with the admin's act on record; `by` null is the same thing done with no admin.
    async function sixKinds(by: string | null) {
      const cancelled = await cancellation()
      await addEvent(prisma, { deliveryId: cancelled.id, type: 'CANCELED', adminUserId: by })
      const waited = await wait()
      await prisma.deliveryEvent.updateMany({
        where: { deliveryId: waited.id, type: 'PICKED_UP' },
        data: { adminUserId: by },
      })
      const split = await splitWait()
      await prisma.splitRequest.update({ where: { id: split.id }, data: { answeredByUserId: by } })
      const removed = await removal()
      await prisma.deliveryRemovalRequest.update({ where: { id: removed.id }, data: { decidedByUserId: by } })
      const returned = await returnTrip()
      await addEvent(prisma, { deliveryId: returned.id, type: 'FOOD_RETURNED', adminUserId: by })
      const taken = await takenAway()
      await prisma.deliveryEvent.updateMany({
        where: { deliveryId: taken.deliveryId, type: 'DROPPED_OFF' },
        data: { adminUserId: by },
      })
      return [cancelled.id, waited.id, split.deliveryId, removed.deliveryId, returned.id, taken.deliveryId]
    }

    const byMaria = await sixKinds(maria.id)
    const byNobody = await sixKinds(null)
    await build().check.checkOwedPay(now)

    const written = async (deliveryIds: string[]) =>
      (
        await prisma.deliveryEvent.findMany({
          where: {
            deliveryId: { in: deliveryIds },
            type: {
              in: [
                'COURIER_PAID_FOR_CANCELLATION',
                'COURIER_PAID_FOR_WAIT',
                'COURIER_PAID_FOR_REMOVAL',
                'PARTNER_CHARGED_FOR_REMOVAL',
                'COURIER_PAID_FOR_RETURN_TRIP',
                'COURIER_PAY_SETTLED',
              ],
            },
          },
        })
      )
        .map((event) => `${event.type} ${event.adminUserId ?? 'nobody'}`)
        .sort()
    const types = [
      'COURIER_PAID_FOR_CANCELLATION',
      'COURIER_PAID_FOR_REMOVAL',
      'COURIER_PAID_FOR_RETURN_TRIP',
      'COURIER_PAID_FOR_WAIT',
      'COURIER_PAID_FOR_WAIT',
      'COURIER_PAY_SETTLED',
      'PARTNER_CHARGED_FOR_REMOVAL',
    ]
    await expect(written(byMaria)).resolves.toEqual(types.map((type) => `${type} ${maria.id}`))
    await expect(written(byNobody)).resolves.toEqual(types.map((type) => `${type} nobody`))
    expect(errors).not.toHaveBeenCalled()
  })

  test('AC-4, AC-6: a split wait closed while wait pay was off writes nothing and clears its stamp, though it is on now', async () => {
    await changedSince(ConfigKey.WAIT_PAY_ENABLED, false, true)
    await setSetting(ConfigKey.WAIT_PAY_CENTS_PER_MINUTE, 10)
    // Stamped all the same, as the close does when it cannot read the settings.
    const split = await splitWait()
    await build().check.checkOwedPay(now)
    expect(await awardsOf(split.deliveryId)).toEqual([])
    expect(await eventsOf(split.deliveryId, 'COURIER_PAID_FOR_WAIT')).toEqual([])
    expect(await chargesOf(split.deliveryId)).toEqual([])
    const request = await database.prisma.splitRequest.findUniqueOrThrow({ where: { id: split.id } })
    expect(request.waitOwedAt).toBeNull()
    expect(errors).not.toHaveBeenCalled()
  })
})

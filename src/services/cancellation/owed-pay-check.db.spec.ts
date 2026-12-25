import { Logger } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { InstanceConfigDomainService } from 'src/domains/config/instance-config.domain.service'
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
} from 'src/persistence/test-rows.spec'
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

  afterEach(() => jest.restoreAllMocks())

  function build() {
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
      silent(),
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
    return { check, deliveryEvents, owedMoney, settingChanges }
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
})

import { CourierCompensationRepository } from 'src/persistence/repositories/courier-compensation.repository'
import { PartnerChargeRepository } from 'src/persistence/repositories/partner-charge.repository'
import { freshDatabase } from 'src/persistence/test-database.spec'
import {
  addCompensation,
  addDataRequest,
  addDelivery,
  addDispatchStop,
  addEvent,
  addRemovalRequest,
  addRestaurant,
  addReviewRequest,
  addRider,
  addRiderDevice,
  addRiderSetting,
  addSplitRequest,
  addUser,
} from 'src/persistence/test-rows.spec'
import { Client, wholeServer } from 'src/persistence/whole-server.spec'
import { CancellationSweepService } from 'src/services/cancellation/cancellation-sweep.service'
import { DeliveryEventService } from 'src/services/delivery-event/delivery-event.service'
import { DispatchStopService } from 'src/services/dispatch-stop/dispatch-stop.service'
import { PartnerWebhookSenderService } from 'src/services/partner-webhooks/partner-webhook-sender.service'
import { SplitRequestService } from 'src/services/split-request/split-request.service'
import { TaskBusService } from 'src/services/taskBus/taskBus.service'
import { runAsAdmin } from './acting-admin'

// Spec 0107 (AC-1 to AC-6, AC-15): who each saved event names, asked of the whole server over HTTP and a real Postgres.
// Only the queue, Redis, the map server, push and sockets are stand ins (`whole-server.spec.ts`).

const MINUTE = 60_000
const ago = (minutes: number) => new Date(Date.now() - minutes * MINUTE)
// The sweeps leave the newest minute alone, so they are run as if two minutes had passed.
const inTwoMinutes = () => new Date(Date.now() + 2 * MINUTE)

describe('The admin behind each event, through the whole server (Spec 0107)', () => {
  const database = freshDatabase()
  const server = wholeServer(database)

  let maria: { id: string }
  let nikos: { id: string }
  let asMaria: Client
  let asNikos: Client

  beforeEach(async () => {
    const { prisma } = database
    const admins = await Promise.all([
      addUser(prisma, { email: 'maria@coop.test', username: 'maria-login', displayName: 'Μαρία' }),
      addUser(prisma, { email: 'nikos@coop.test', username: 'nikos-login' }),
    ])
    maria = admins[0]
    nikos = admins[1]
    asMaria = await server.as(admins[0])
    asNikos = await server.as(admins[1])
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  // A real provider of the running server.
  // `abstract new`: also classes TypeScript would not let us build.
  function the<T>(provider: abstract new (...args: any[]) => T): T {
    return server.app.get<T>(provider as never, { strict: false })
  }

  // The delivery's events in the order they were saved, each as "TYPE ACTOR who".
  async function trail(deliveryId: string): Promise<string[]> {
    const names = new Map([
      [maria.id, 'maria'],
      [nikos.id, 'nikos'],
    ])
    const rows = await database.prisma.deliveryEvent.findMany({
      where: { deliveryId },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    })
    return rows.map((row) => {
      const who = row.adminUserId ? names.get(row.adminUserId) ?? row.adminUserId : 'nobody'
      return `${row.type}${row.transitionSuccessful ? '' : '(failed)'} ${row.actor} ${who}`
    })
  }

  // A request may answer before its last event is saved, so the check is tried until it holds, for five seconds.
  async function soon(check: () => Promise<void>): Promise<void> {
    const giveUpAt = Date.now() + 5000
    for (;;) {
      try {
        return await check()
      } catch (error) {
        if (Date.now() > giveUpAt) throw error
        await new Promise((resolve) => setTimeout(resolve, 25))
      }
    }
  }
  const expectTrail = (deliveryId: string, lines: string[]) =>
    soon(async () => expect((await trail(deliveryId)).sort()).toEqual([...lines].sort()))

  // A rider who can be offered work.
  async function freeRider(fields: Parameters<typeof addRider>[1] = {}) {
    const rider = await addRider(database.prisma, {
      status: 'ONLINE',
      currentLocationAt: new Date(),
      position: { latitude: 39.361, longitude: 22.941 },
      ...fields,
    })
    await addRiderSetting(database.prisma, { courierId: rider.id })
    return rider
  }

  const job = (fields: Parameters<typeof addDelivery>[1]) =>
    addDelivery(database.prisma, {
      pay: 400,
      totalCompensation: 400,
      fee: 50,
      totalCost: 450,
      createdAt: ago(90),
      ...fields,
    })

  // This rider, signed in to the courier app.
  const signedIn = async (rider: { userId: string }) =>
    server.as(
      await database.prisma.user.update({
        where: { id: rider.userId },
        data: { email: `${rider.userId}@riders.test` },
      })
    )

  const waitPayOn = () => database.prisma.config.update({ where: { key: 'waitPayEnabled' }, data: { value: 'true' } })

  // Reads the answer's status, with the body in the failure message.
  async function ok(test: PromiseLike<{ status: number; body: unknown }>) {
    const { status, body } = await test
    if (status !== 200 && status !== 201) throw new Error(`Answered ${status}: ${JSON.stringify(body)}`)
    return body as { result: any }
  }
  const submit = (as: Client, id: string, body: object) =>
    ok(as.post(`/api/admin/v1/deliveries/${id}/submit-event`, { deliveryId: id, ...body }))

  describe('An admin’s request (AC-1, AC-2)', () => {
    test('a cancel after pickup: the cancel and the payment it sets off name the same admin', async () => {
      const rider = await addRider(database.prisma)
      const { id } = await job({ status: 'PICKED_UP', courierId: rider.id })
      await submit(asMaria, id, { eventType: 'CANCELED', cancelledBy: 'RESTAURANT' })
      await expectTrail(id, ['CANCELED ADMIN maria', 'COURIER_PAID_FOR_CANCELLATION SYSTEM maria'])
    })

    test('a status change', async () => {
      const rider = await addRider(database.prisma)
      const { id } = await job({ status: 'ACCEPTED', courierId: rider.id })
      await submit(asMaria, id, { eventType: 'DISPATCHED' })
      await submit(asNikos, id, { eventType: 'PICKED_UP' })
      await expectTrail(id, ['DISPATCHED ADMIN maria', 'PICKED_UP ADMIN nikos'])
    })

    test('a reassign: the old rider’s payment and the new offer name the admin', async () => {
      const [from, to] = [await addRider(database.prisma), await freeRider()]
      const { id } = await job({ status: 'ACCEPTED', courierId: from.id })
      await ok(asMaria.post(`/api/admin/v1/deliveries/${id}/reassign`, { courierId: to.id }))
      await expectTrail(id, [
        'REASSIGNED ADMIN maria',
        'COURIER_PAID_FOR_REASSIGNMENT ADMIN maria',
        'OFFERED ADMIN maria',
      ])
    })

    test('a hand offer names the admin; the rider’s own accept after it does not (AC-3)', async () => {
      const rider = await freeRider({ deliverySetting: 'AUTO_ACCEPT' })
      const { id } = await job({ status: 'ASSIGNING_COURIER' })
      await submit(asMaria, id, { eventType: 'ACCEPTED', courierId: rider.id })
      const offered = ['CONFIRMED ADMIN maria', 'OFFERED ADMIN maria']
      await expectTrail(id, offered)
      const asRider = await signedIn(rider)
      await ok(asRider.post(`/api/courier/v1/deliveries/${id}/accept`, { automatic: true }))
      await expectTrail(id, [...offered, 'ACCEPTED COURIER nobody'])
    })

    test('a withdrawn offer: the next offer it sets off names the admin', async () => {
      const [first, next] = [await freeRider(), await freeRider()]
      const offeredAt = ago(1)
      const { id } = await job({ status: 'ASSIGNING_COURIER', matchedCourierId: first.id, offeredAt })
      await ok(
        asMaria.post(`/api/admin/v1/deliveries/${id}/withdraw-offer`, {
          courierId: first.id,
          offeredAt: offeredAt.toISOString(),
        })
      )
      await expectTrail(id, ['OFFER_WITHDRAWN ADMIN maria', 'OFFERED SYSTEM maria'])
      const now = await database.prisma.delivery.findUniqueOrThrow({ where: { id } })
      expect(now.matchedCourierId).toBe(next.id)
    })

    test('a cancel that frees a rider: the offer of another waiting order names the admin', async () => {
      const rider = await freeRider()
      const cancelled = await job({ status: 'ACCEPTED', courierId: rider.id })
      const waiting = await job({ status: 'ASSIGNING_COURIER' })
      await submit(asMaria, cancelled.id, { eventType: 'CANCELED', cancelledBy: 'COOP' })
      await expectTrail(waiting.id, ['OFFERED SYSTEM maria'])
    })

    test('finishing for the rider', async () => {
      const rider = await addRider(database.prisma)
      const { id } = await job({ status: 'ON_THE_WAY', courierId: rider.id, acceptedAt: ago(20) })
      await ok(
        asMaria.post(`/api/admin/v1/deliveries/${id}/finish-for-rider`, {
          reason: 'Phone died',
          deliveredAt: ago(1).toISOString(),
        })
      )
      await expectTrail(id, ['DROPPED_OFF ADMIN maria'])
    })

    test('food brought back: the return trip’s payment names the admin who recorded it', async () => {
      const rider = await addRider(database.prisma)
      const { id } = await job(cancelledAfterPickup(rider.id))
      await ok(
        asMaria.post(`/api/admin/v1/deliveries/${id}/food-outcome`, {
          outcome: 'RETURNED',
          note: 'Back at the shop',
          happenedAt: ago(1).toISOString(),
        })
      )
      await expectTrail(id, ['FOOD_RETURNED ADMIN maria', 'COURIER_PAID_FOR_RETURN_TRIP SYSTEM maria'])
    })

    test('a removal declined, and one approved with its payment, its charge and the next try', async () => {
      const rider = await addRider(database.prisma)
      const declined = await job({ status: 'ACCEPTED', courierId: rider.id })
      const no = await addRemovalRequest(database.prisma, { deliveryId: declined.id, courierId: rider.id })
      await ok(asNikos.post(`/api/admin/v1/removal-requests/${no.id}/decline`))
      await expectTrail(declined.id, ['REMOVAL_DECLINED ADMIN nikos'])

      const approved = await job({ status: 'ACCEPTED', courierId: rider.id })
      const yes = await addRemovalRequest(database.prisma, {
        deliveryId: approved.id,
        courierId: rider.id,
        chargedToRestaurant: true,
      })
      await ok(asMaria.post(`/api/admin/v1/removal-requests/${yes.id}/approve`, { pickedUp: false }))
      await expectTrail(approved.id, [
        'REMOVAL_APPROVED ADMIN maria',
        'COURIER_PAID_FOR_REMOVAL SYSTEM maria',
        'PARTNER_CHARGED_FOR_REMOVAL SYSTEM maria',
        'NO_COURIER_AVAILABLE SYSTEM maria',
      ])
    })

    test('a split refused, and one confirmed: every line of the kept leg and of the new one', async () => {
      const rider = await addRider(database.prisma)
      const refused = await atPickup(rider.id)
      await ok(asNikos.post(`/api/admin/v1/split-requests/${refused.request.id}/refuse`))
      await expectTrail(refused.id, ['SPLIT_REFUSED ADMIN nikos'])

      const split = await atPickup((await addRider(database.prisma)).id)
      await ok(asMaria.post(`/api/admin/v1/split-requests/${split.request.id}/confirm`))
      await soon(async () => expect(await trail(split.id)).toContain('SPLIT_CONFIRMED ADMIN maria'))
      for (const line of await trail(split.id)) expect(line).toMatch(/ maria$/)
      const leg = await newLeg()
      await expectTrail(leg.id, [
        'PARTNER_CHARGED_FOR_SPLIT SYSTEM maria',
        'CREATED ADMIN maria',
        'NO_COURIER_AVAILABLE SYSTEM maria',
      ])
    })

    test('a review answered with a pay correction (the one place that writes events around the repository)', async () => {
      const rider = await addRider(database.prisma)
      const { id } = await job({ status: 'DROPPED_OFF', courierId: rider.id })
      const review = await addReviewRequest(database.prisma, { deliveryId: id, courierId: rider.id, note: 'x' })
      await ok(
        asMaria.post(`/api/admin/v1/review-requests/${review.id}/answer`, {
          outcome: 'CHANGED',
          answer: 'Put right',
          correctionCents: 120,
        })
      )
      await expectTrail(id, ['REVIEW_ANSWERED ADMIN maria', 'COURIER_PAID_FOR_REVIEW ADMIN maria'])
    })

    test('a product report made by one admin and resolved by another', async () => {
      const { id } = await job({ status: 'DROPPED_OFF' })
      const made = await ok(
        asMaria.post(`/api/admin/v1/deliveries/${id}/product-reports`, { kind: 'WRONG_ITEM', itemName: 'Cola' })
      )
      await ok(asNikos.post(`/api/admin/v1/product-reports/${made.result.id}/resolve`))
      await expectTrail(id, ['PRODUCT_REPORTED ADMIN maria', 'PRODUCT_REPORT_RESOLVED ADMIN nikos'])
    })

    test('a stop by hand returning two jobs names the admin on every line; ended by another, the offers name that one', async () => {
      const riders = [await freeRider(), await freeRider()]
      const jobs = await Promise.all(riders.map((rider) => job({ status: 'ACCEPTED', courierId: rider.id })))
      const made = await ok(asMaria.post('/api/admin/v1/dispatch-stops', { reason: 'HEAT' }))
      const returned = ['RETURNED_TO_WAITING ADMIN maria', 'COURIER_PAID_FOR_DISPATCH_STOP ADMIN maria']
      for (const { id } of jobs) await expectTrail(id, returned)

      await ok(asNikos.post(`/api/admin/v1/dispatch-stops/${made.result.id}/end`))
      for (const { id } of jobs) await expectTrail(id, [...returned, 'OFFERED SYSTEM nikos'])
    })

    test('two admins at the same moment, eight orders each: every event has its own admin', async () => {
      const rider = await addRider(database.prisma)
      const jobs = await Promise.all(
        Array.from({ length: 16 }, () => job({ status: 'PICKED_UP', courierId: rider.id }))
      )
      await Promise.all(
        jobs.map(({ id }, index) =>
          submit(index % 2 ? asNikos : asMaria, id, { eventType: 'CANCELED', cancelledBy: 'COOP' })
        )
      )
      for (const [index, { id }] of jobs.entries()) {
        const who = index % 2 ? 'nikos' : 'maria'
        await expectTrail(id, [`CANCELED ADMIN ${who}`, `COURIER_PAID_FOR_CANCELLATION SYSTEM ${who}`])
      }
    })
  })

  describe('Nobody is named (AC-3, AC-6)', () => {
    test('a rider’s own steps, and the settling they set off', async () => {
      const rider = await addRider(database.prisma)
      const asRider = await signedIn(rider)
      const { id } = await job({ status: 'DISPATCHED', courierId: rider.id, acceptedAt: ago(30) })
      await ok(asRider.post(`/api/courier/v1/deliveries/${id}/arrived-at-pickup`))
      await ok(asRider.post(`/api/courier/v1/deliveries/${id}/mark-as-picked-up`))
      await expectTrail(id, ['ARRIVED_AT_PICKUP_LOCATION COURIER nobody', 'PICKED_UP COURIER nobody'])
    })

    test('a restaurant’s cancel and the payment it sets off, while an admin cancels another', async () => {
      const partnerUser = await addUser(database.prisma, { role: ['PARTNER'], email: 'shop@shop.test' })
      const partner = await addRestaurant(database.prisma, { userId: partnerUser.id })
      const asPartner = await server.as(partnerUser)
      const rider = await addRider(database.prisma)
      const theirs = await job({ status: 'ACCEPTED', courierId: rider.id, partnerId: partner.id })
      const other = await job({ status: 'PICKED_UP', courierId: rider.id })
      await Promise.all([
        ok(asPartner.post(`/api/partner/v1/deliveries/${theirs.id}/cancel`, { reason: 'x' })),
        submit(asMaria, other.id, { eventType: 'CANCELED', cancelledBy: 'COOP' }),
      ])
      await expectTrail(theirs.id, ['CANCELED PARTNER nobody', 'COURIER_PAID_FOR_CANCELLATION SYSTEM nobody'])
      await expectTrail(other.id, ['CANCELED ADMIN maria', 'COURIER_PAID_FOR_CANCELLATION SYSTEM maria'])
    })

    test('an offer that expires by itself, and the offer after it, even right after an admin’s act', async () => {
      const [first] = [await freeRider(), await freeRider()]
      const offeredAt = ago(5)
      const { id } = await job({
        status: 'ASSIGNING_COURIER',
        matchedCourierId: first.id,
        offeredAt,
        offerExpiresAt: ago(4),
      })
      const { id: other } = await job({ status: 'PICKED_UP', courierId: (await addRider(database.prisma)).id })
      await submit(asMaria, other, { eventType: 'CANCELED', cancelledBy: 'COOP' })
      await the(TaskBusService).executeTask('offer-expiry' as never, {
        deliveryId: id,
        courierId: first.id,
        offeredAt: offeredAt.toISOString(),
      })
      await expectTrail(id, ['OFFER_EXPIRED SYSTEM nobody', 'OFFERED SYSTEM nobody'])
    })
  })

  describe('Only what is asked of the admin side is an admin’s act (AC-1, AC-3)', () => {
    test('a login that is also a restaurant’s, cancelling there: nobody', async () => {
      const both = await addUser(database.prisma, { role: ['ADMIN', 'PARTNER'], email: 'both@coop.test' })
      const partner = await addRestaurant(database.prisma, { userId: both.id })
      const rider = await addRider(database.prisma)
      const { id } = await job({ status: 'ACCEPTED', courierId: rider.id, partnerId: partner.id })
      await ok((await server.as(both)).post(`/api/partner/v1/deliveries/${id}/cancel`, { reason: 'x' }))
      await expectTrail(id, ['CANCELED PARTNER nobody', 'COURIER_PAID_FOR_CANCELLATION SYSTEM nobody'])
    })

    test('a login that is also a rider’s, declining an offer: nobody, the next offer included', async () => {
      const both = await addUser(database.prisma, { role: ['ADMIN', 'COURIER'], email: 'both@coop.test' })
      const rider = await freeRider({ userId: both.id })
      await freeRider()
      const { id } = await job({ status: 'ASSIGNING_COURIER', matchedCourierId: rider.id, offeredAt: ago(1) })
      await ok((await server.as(both)).post(`/api/courier/v1/deliveries/${id}/reject`))
      await expectTrail(id, ['REJECTED COURIER nobody', 'OFFERED SYSTEM nobody'])
    })

    test('the same login on the admin side, in capitals too (the server answers any letter case)', async () => {
      const both = await addUser(database.prisma, { role: ['ADMIN', 'PARTNER'], email: 'both@coop.test' })
      await addRestaurant(database.prisma, { userId: both.id })
      const as = await server.as(both)
      const rider = await addRider(database.prisma)
      for (const base of ['/api/admin/v1', '/API/Admin/v1']) {
        const { id } = await job({ status: 'PICKED_UP', courierId: rider.id })
        await ok(
          as.post(`${base}/deliveries/${id}/submit-event`, {
            deliveryId: id,
            eventType: 'CANCELED',
            cancelledBy: 'COOP',
          })
        )
        await expectTrail(id, [`CANCELED ADMIN ${both.id}`, `COURIER_PAID_FOR_CANCELLATION SYSTEM ${both.id}`])
      }
    })
  })

  describe('Dispatch stops by the clock (AC-4, AC-15)', () => {
    const returned = (who: string) => [
      `RETURNED_TO_WAITING SYSTEM ${who}`,
      `COURIER_PAID_FOR_DISPATCH_STOP SYSTEM ${who}`,
    ]

    test('start, minute check and end by the clock name the admin who planned it', async () => {
      const [a, b] = [await freeRider(), await freeRider()]
      const first = await job({ status: 'ACCEPTED', courierId: a.id })
      const offer = await job({ status: 'ASSIGNING_COURIER', matchedCourierId: b.id, offeredAt: ago(1) })
      const stop = await addDispatchStop(database.prisma, {
        startsAt: ago(1),
        endsAt: new Date(Date.now() + 60 * MINUTE),
        createdByUserId: maria.id,
      })
      const stops = the(DispatchStopService)
      await stops.tick(new Date())
      await expectTrail(first.id, returned('maria'))
      await expectTrail(offer.id, ['OFFER_EXPIRED SYSTEM maria'])
      const started = await database.prisma.dispatchStop.findUniqueOrThrow({ where: { id: stop.id } })
      expect(started.startedAt).not.toBeNull()

      // An accept that slipped past the start: the next minute returns it.
      const late = await job({ status: 'ACCEPTED', courierId: b.id })
      await stops.tick(new Date())
      await expectTrail(late.id, returned('maria'))

      await database.prisma.dispatchStop.update({ where: { id: stop.id }, data: { endsAt: ago(0.01) } })
      await stops.tick(new Date())
      const all = (await Promise.all([first, offer, late].map(({ id }) => trail(id)))).flat()
      const after = all.filter((line) => line.startsWith('OFFERED') || line.startsWith('NO_COURIER'))
      expect(after).toHaveLength(3)
      for (const line of after) expect(line).toMatch(/ SYSTEM maria$/)
    })

    test('a planned stop ended by hand: its end names the admin who ended it', async () => {
      const rider = await freeRider()
      const { id } = await job({ status: 'ACCEPTED', courierId: rider.id })
      const stop = await addDispatchStop(database.prisma, {
        startsAt: ago(1),
        endsAt: new Date(Date.now() + 60 * MINUTE),
        createdByUserId: maria.id,
      })
      await the(DispatchStopService).tick(new Date())
      await ok(asNikos.post(`/api/admin/v1/dispatch-stops/${stop.id}/end`))
      await expectTrail(id, [...returned('maria'), 'OFFERED SYSTEM nikos'])
    })

    test('an end by hand that did not finish is finished by the clock in the name of who ended it', async () => {
      await freeRider()
      const { id } = await job({ status: 'ASSIGNING_COURIER' })
      const stop = await addDispatchStop(database.prisma, {
        startsAt: ago(30),
        startedAt: ago(30),
        createdByUserId: maria.id,
      })
      // The end is stored, then matching breaks before anything went out.
      const matching = jest
        .spyOn(the(DeliveryEventService), 'matchAllWaitingDeliveriesAfterStop')
        .mockRejectedValueOnce(new Error('the server stopped here'))
      await asNikos.post(`/api/admin/v1/dispatch-stops/${stop.id}/end`)
      expect(matching).toHaveBeenCalledTimes(1)
      expect(await trail(id)).toEqual([])

      await the(DispatchStopService).tick(new Date())
      await expectTrail(id, ['OFFERED SYSTEM nikos'])
    })

    test('a creator with no account: the order goes back, the rider is paid, nobody is named, one line says so (AC-15)', async () => {
      const rider = await addRider(database.prisma)
      const { id } = await job({ status: 'ACCEPTED', courierId: rider.id })
      const stop = await addDispatchStop(database.prisma, { startsAt: ago(1), createdByUserId: 'gone-admin' })
      const service = the(DispatchStopService)
      // `as any`: the logger is private.
      const warn = jest.spyOn((service as any).logger, 'warn')
      await service.tick(new Date())
      await expectTrail(id, returned('nobody'))
      const order = await database.prisma.delivery.findUniqueOrThrow({ where: { id } })
      expect(order).toMatchObject({ status: 'ASSIGNING_COURIER', courierId: null })
      expect(await database.prisma.courierCompensation.count({ where: { deliveryId: id } })).toBe(1)
      const lines = warn.mock.calls.map(([line]) => String(line)).filter((line) => line.includes(stop.id))
      expect(lines.length).toBeGreaterThan(0)
      // Started this tick and swept again in it (the start's own work, then the minute check).
      expect(new Set(lines).size).toBe(1)
    })

    test('an account that can’t be looked up never blocks the work either', async () => {
      const rider = await addRider(database.prisma)
      const { id } = await job({ status: 'ACCEPTED', courierId: rider.id })
      await addDispatchStop(database.prisma, { startsAt: ago(1), createdByUserId: maria.id })
      const service = the(DispatchStopService)
      jest.spyOn((service as any).userRepository, 'exists').mockRejectedValue(new Error('no answer'))
      await service.tick(new Date())
      await expectTrail(id, returned('nobody'))
    })
  })

  describe('Work the minute sweep finishes late (AC-5)', () => {
    const sweep = () => the(CancellationSweepService).sweep(inTwoMinutes())

    // The rider's payment can't be written, until `back()`.
    function paymentsDown() {
      const create = jest.spyOn(the(CourierCompensationRepository), 'create').mockRejectedValue(new Error('down'))
      return { back: () => create.mockRestore() }
    }

    test('cancellation pay names the admin who cancelled', async () => {
      const rider = await addRider(database.prisma)
      const { id } = await job({ status: 'PICKED_UP', courierId: rider.id })
      const payments = paymentsDown()
      await submit(asMaria, id, { eventType: 'CANCELED', cancelledBy: 'RESTAURANT' })
      await expectTrail(id, ['CANCELED ADMIN maria'])
      payments.back()
      await sweep()
      await expectTrail(id, ['CANCELED ADMIN maria', 'COURIER_PAID_FOR_CANCELLATION SYSTEM maria'])
    })

    test('two late cancellations in one sweep, by an admin and by a restaurant, keep apart', async () => {
      const rider = await addRider(database.prisma)
      const partnerUser = await addUser(database.prisma, { role: ['PARTNER'], email: 'shop@shop.test' })
      const partner = await addRestaurant(database.prisma, { userId: partnerUser.id })
      const byAdmin = await job({ status: 'PICKED_UP', courierId: rider.id })
      const byShop = await job({ status: 'ACCEPTED', courierId: rider.id, partnerId: partner.id })
      const payments = paymentsDown()
      await submit(asMaria, byAdmin.id, { eventType: 'CANCELED', cancelledBy: 'COOP' })
      await ok((await server.as(partnerUser)).post(`/api/partner/v1/deliveries/${byShop.id}/cancel`, { reason: 'x' }))
      payments.back()
      await sweep()
      await expectTrail(byAdmin.id, ['CANCELED ADMIN maria', 'COURIER_PAID_FOR_CANCELLATION SYSTEM maria'])
      await expectTrail(byShop.id, ['CANCELED PARTNER nobody', 'COURIER_PAID_FOR_CANCELLATION SYSTEM nobody'])
    })

    test('the return trip names the admin who recorded the food as brought back, not the one who cancelled', async () => {
      const rider = await addRider(database.prisma)
      const { id } = await job({ status: 'PICKED_UP', courierId: rider.id, acceptedAt: ago(40) })
      await submit(asMaria, id, { eventType: 'CANCELED', cancelledBy: 'CUSTOMER' })
      const cancelled = ['CANCELED ADMIN maria', 'COURIER_PAID_FOR_CANCELLATION SYSTEM maria']
      await expectTrail(id, cancelled)
      const payments = paymentsDown()
      await ok(
        asNikos.post(`/api/admin/v1/deliveries/${id}/food-outcome`, {
          outcome: 'RETURNED',
          note: 'Back',
          happenedAt: new Date().toISOString(),
        })
      )
      await expectTrail(id, [...cancelled, 'FOOD_RETURNED ADMIN nikos'])
      payments.back()
      await sweep()
      await expectTrail(id, [...cancelled, 'FOOD_RETURNED ADMIN nikos', 'COURIER_PAID_FOR_RETURN_TRIP SYSTEM nikos'])
    })

    test('two removals on one delivery by two admins, pay and charge both late: each its own admin', async () => {
      const { id } = await job({ status: 'ASSIGNING_COURIER' })
      const payments = paymentsDown()
      const charges = jest
        .spyOn(the(PartnerChargeRepository), 'createRemovalChargeOnce')
        .mockRejectedValue(new Error('down'))
      const requests: string[] = []
      for (const as of [asMaria, asNikos]) {
        const rider = await addRider(database.prisma)
        await database.prisma.delivery.update({ where: { id }, data: { status: 'ACCEPTED', courierId: rider.id } })
        const request = await addRemovalRequest(database.prisma, {
          deliveryId: id,
          courierId: rider.id,
          chargedToRestaurant: true,
        })
        requests.push(request.id)
        await ok(as.post(`/api/admin/v1/removal-requests/${request.id}/approve`, { pickedUp: false }))
      }
      expect((await trail(id)).filter((line) => /PAID|CHARGED/.test(line))).toEqual([])
      payments.back()
      charges.mockRestore()
      await sweep()
      const rows = await database.prisma.deliveryEvent.findMany({
        where: { deliveryId: id, type: { in: ['COURIER_PAID_FOR_REMOVAL', 'PARTNER_CHARGED_FOR_REMOVAL'] } },
      })
      expect(rows).toHaveLength(4)
      for (const [index, admin] of [maria, nikos].entries()) {
        const own = rows.filter((row) => JSON.stringify(row).includes(requests[index] ?? 'none'))
        expect(own.map((row) => [row.type, row.actor, row.adminUserId]).sort()).toEqual([
          ['COURIER_PAID_FOR_REMOVAL', 'SYSTEM', admin.id],
          ['PARTNER_CHARGED_FOR_REMOVAL', 'SYSTEM', admin.id],
        ])
      }
    })

    test('a split leg started late, and its charge, name the admin who confirmed that split', async () => {
      // An older split of the same order by another admin, and one by another admin after this one.
      const rider = await addRider(database.prisma)
      const split = await atPickup(rider.id)
      await addSplitRequest(database.prisma, {
        deliveryId: split.id,
        courierId: rider.id,
        status: 'CONFIRMED',
        answeredAt: ago(30),
        answeredByUserId: nikos.id,
      })
      const start = jest.spyOn(the(SplitRequestService) as any, 'startLeg').mockResolvedValue(false)
      await ok(asMaria.post(`/api/admin/v1/split-requests/${split.request.id}/confirm`))
      start.mockRestore()
      const leg = await newLeg()
      expect(await trail(leg.id)).toEqual([])
      await addSplitRequest(database.prisma, {
        deliveryId: split.id,
        courierId: rider.id,
        status: 'CONFIRMED',
        answeredAt: new Date(Date.now() + MINUTE),
        answeredByUserId: nikos.id,
      })
      await sweep()
      await expectTrail(leg.id, [
        'PARTNER_CHARGED_FOR_SPLIT SYSTEM maria',
        'CREATED SYSTEM maria',
        'NO_COURIER_AVAILABLE SYSTEM maria',
      ])
    })

    test('a split leg started late never names who split another restaurant’s order with the same reference', async () => {
      const rider = await addRider(database.prisma)
      const split = await atPickup(rider.id)
      const start = jest.spyOn(the(SplitRequestService) as any, 'startLeg').mockResolvedValue(false)
      await ok(asMaria.post(`/api/admin/v1/split-requests/${split.request.id}/confirm`))
      start.mockRestore()
      const leg = await newLeg()
      // Split a moment later than this one, by the other admin.
      const elsewhere = await job({
        status: 'COURIER_ARRIVED_AT_PICKUP_LOCATION',
        orderReference: leg.orderReference,
      })
      await addSplitRequest(database.prisma, {
        deliveryId: elsewhere.id,
        courierId: rider.id,
        status: 'CONFIRMED',
        answeredAt: leg.createdAt,
        answeredByUserId: nikos.id,
      })
      await sweep()
      await soon(async () => expect(await trail(leg.id)).toContain('CREATED SYSTEM maria'))
      for (const line of await trail(leg.id)) expect(line).toMatch(/ maria$/)
    })

    test('the pay for waiting on a split names the admin who answered it', async () => {
      const rider = await addRider(database.prisma)
      await waitPayOn()
      const split = await atPickup(rider.id, { createdAt: ago(40) })
      const payments = paymentsDown()
      await ok(asNikos.post(`/api/admin/v1/split-requests/${split.request.id}/refuse`))
      await expectTrail(split.id, ['SPLIT_REFUSED ADMIN nikos'])
      payments.back()
      await sweep()
      await expectTrail(split.id, ['SPLIT_REFUSED ADMIN nikos', 'COURIER_PAID_FOR_WAIT SYSTEM nikos'])
    })

    describe('waiting pay names whoever ended the wait', () => {
      beforeEach(waitPayOn)

      // At the counter for an hour.
      const waited = async () => {
        const rider = await addRider(database.prisma)
        const asRider = await signedIn(rider)
        const order = await job({
          status: 'COURIER_ARRIVED_AT_PICKUP_LOCATION',
          courierId: rider.id,
          acceptedAt: ago(70),
          arrivedAtPickupAt: ago(60),
          promisedReadyAt: ago(60),
        })
        await database.prisma.deliveryEvent.create({
          data: {
            deliveryId: order.id,
            courierId: rider.id,
            type: 'ARRIVED_AT_PICKUP_LOCATION',
            actor: 'COURIER',
            eventSource: 'OPENCOURIER',
            transitionSuccessful: true,
            newStatus: 'COURIER_ARRIVED_AT_PICKUP_LOCATION',
            occurredAt: ago(60),
            createdAt: ago(60),
          },
        })
        return { id: order.id, asRider }
      }

      test('an admin', async () => {
        const { id } = await waited()
        const payments = paymentsDown()
        await submit(asMaria, id, { eventType: 'PICKED_UP' })
        await soon(async () => expect(await trail(id)).toContain('PICKED_UP ADMIN maria'))
        expect((await trail(id)).filter((line) => line.includes('PAID'))).toEqual([])
        payments.back()
        await sweep()
        await soon(async () => expect(await trail(id)).toContain('COURIER_PAID_FOR_WAIT SYSTEM maria'))
      })

      test('an admin, paid at once', async () => {
        const { id } = await waited()
        await submit(asMaria, id, { eventType: 'PICKED_UP' })
        await soon(async () => expect(await trail(id)).toContain('COURIER_PAID_FOR_WAIT SYSTEM maria'))
      })

      test('a rider, paid during an admin’s cancel: the wait names nobody, the cancel’s pay the admin', async () => {
        const { id, asRider } = await waited()
        const payments = paymentsDown()
        await ok(asRider.post(`/api/courier/v1/deliveries/${id}/mark-as-picked-up`))
        await soon(async () => expect(await trail(id)).toContain('PICKED_UP COURIER nobody'))
        payments.back()
        await submit(asNikos, id, { eventType: 'CANCELED', cancelledBy: 'COOP' })
        await soon(async () => expect(await trail(id)).toContain('COURIER_PAID_FOR_CANCELLATION SYSTEM nikos'))
        // Paid there, or by the sweep after it: either way it is the rider's own wait.
        await sweep()
        await soon(async () => expect((await trail(id)).join()).toContain('COURIER_PAID_FOR_WAIT'))
        expect((await trail(id)).filter((line) => line.includes('WAIT'))).toEqual([
          'COURIER_PAID_FOR_WAIT SYSTEM nobody',
        ])
      })

      test('a rider’s own wait names nobody, whoever’s request pays it', async () => {
        const { id, asRider } = await waited()
        const payments = paymentsDown()
        await ok(asRider.post(`/api/courier/v1/deliveries/${id}/mark-as-picked-up`))
        payments.back()
        await runAsAdmin(nikos.id, () => the(DeliveryEventService).settleWaitPay(id))
        expect(await trail(id)).toContain('COURIER_PAID_FOR_WAIT SYSTEM nobody')
      })

      test('two waits on one order, the first a rider’s with its record still missing: an admin’s act names only its own', async () => {
        const { prisma } = database
        const { id } = await waited()
        const first = await addRider(prisma)
        // Before this rider, another one arrived, gave up after their wait and was paid, but the line was never saved.
        const step = { deliveryId: id, courierId: first.id, actor: 'COURIER' as const }
        await addEvent(prisma, {
          ...step,
          type: 'ARRIVED_AT_PICKUP_LOCATION',
          occurredAt: ago(85),
          createdAt: ago(85),
        })
        const left = await addEvent(prisma, {
          ...step,
          type: 'WAIT_UNDISPATCHED',
          occurredAt: ago(65),
          createdAt: ago(65),
        })
        await addCompensation(prisma, {
          deliveryId: id,
          courierId: first.id,
          reason: 'WAITING',
          policy: 'WAIT_PAY',
          waitMinutes: 3,
          waitOf: `${id}:${left.id}`,
        })
        await submit(asMaria, id, { eventType: 'PICKED_UP' })
        await soon(async () =>
          expect((await trail(id)).filter((line) => line.startsWith('COURIER_PAID')).sort()).toEqual([
            'COURIER_PAID_FOR_WAIT SYSTEM maria',
            'COURIER_PAID_FOR_WAIT SYSTEM nobody',
          ])
        )
      })

      test('a rider: nobody, in the same sweep that pays an admin’s (AC-6)', async () => {
        const byAdmin = await waited()
        const byRider = await waited()
        const payments = paymentsDown()
        await submit(asMaria, byAdmin.id, { eventType: 'PICKED_UP' })
        await ok(byRider.asRider.post(`/api/courier/v1/deliveries/${byRider.id}/mark-as-picked-up`))
        payments.back()
        await sweep()
        await soon(async () => expect(await trail(byRider.id)).toContain('COURIER_PAID_FOR_WAIT SYSTEM nobody'))
        await soon(async () => expect(await trail(byAdmin.id)).toContain('COURIER_PAID_FOR_WAIT SYSTEM maria'))
      })
    })

    test('settled pay names the admin who marked the order delivered', async () => {
      const rider = await addRider(database.prisma)
      const { id } = await job({ status: 'ACCEPTED', courierId: rider.id, acceptedAt: ago(30) })
      // Taken away by a stop and paid, then given back to the same rider, who picked it up.
      const stop = await ok(asNikos.post('/api/admin/v1/dispatch-stops', { reason: 'STORM' }))
      await ok(asNikos.post(`/api/admin/v1/dispatch-stops/${stop.result.id}/end`))
      await database.prisma.delivery.update({
        where: { id },
        data: { status: 'ON_THE_WAY', courierId: rider.id, matchedCourierId: null, acceptedAt: ago(10) },
      })
      const service = the(DeliveryEventService)
      const settle = jest.spyOn(service, 'settlePayoutsAtDropOffGuarded').mockResolvedValue(undefined)
      await ok(
        asMaria.post(`/api/admin/v1/deliveries/${id}/finish-for-rider`, {
          reason: 'Phone died',
          deliveredAt: new Date().toISOString(),
        })
      )
      settle.mockRestore()
      expect(await trail(id)).toContain('DROPPED_OFF ADMIN maria')
      expect((await trail(id)).filter((line) => line.includes('SETTLED'))).toEqual([])
      await sweep()
      await soon(async () => expect(await trail(id)).toContain('COURIER_PAY_SETTLED SYSTEM maria'))
    })
  })

  describe('What riders, restaurants and their systems are sent (AC-9)', () => {
    test('sockets, pushes, webhook messages and both sides’ answers hold neither the admin’s id nor any name', async () => {
      const { prisma } = database
      const partnerUser = await addUser(prisma, { role: ['PARTNER'], email: 'shop@shop.test' })
      const partner = await addRestaurant(prisma, { userId: partnerUser.id, webhookUrl: 'http://127.0.0.1:1/hook' })
      const rider = await freeRider()
      await addRiderDevice(prisma, { courierId: rider.id })
      const [asRider, asPartner] = [await signedIn(rider), await server.as(partnerUser)]

      const offered = await job({ status: 'ASSIGNING_COURIER', partnerId: partner.id })
      await submit(asMaria, offered.id, { eventType: 'ACCEPTED', courierId: rider.id })
      const newJobs = await ok(asRider.get('/api/courier/v1/deliveries/new'))
      expect(JSON.stringify(newJobs)).toContain(offered.id)
      await ok(asRider.post(`/api/courier/v1/deliveries/${offered.id}/accept`))
      const seen: unknown[] = [newJobs]
      for (const path of [`${offered.id}`, 'in-progress', `${offered.id}/route`]) {
        seen.push((await asRider.get(`/api/courier/v1/deliveries/${path}`)).body)
      }
      await submit(asMaria, offered.id, { eventType: 'CANCELED', cancelledBy: 'COOP' })
      await soon(async () => expect((await trail(offered.id)).at(-1)).toMatch(/COURIER_PAID/))
      for (const path of ['deliveries/cancelled-jobs', 'deliveries/taken-away', `earnings/deliveries/${offered.id}`]) {
        seen.push((await asRider.get(`/api/courier/v1/${path}`)).body)
      }
      for (const path of ['', `/${offered.id}`]) {
        const answer = await ok(asPartner.get(`/api/partner/v1/deliveries${path}`))
        expect(JSON.stringify(answer)).toContain(offered.id)
        seen.push(answer)
      }
      await soon(async () => {
        expect(server.sent.sockets.length).toBeGreaterThan(1)
        expect(server.sent.pushes.length).toBeGreaterThan(1)
      })
      const hooks = await prisma.partnerWebhookMessage.findMany({ where: { deliveryId: offered.id } })
      expect(hooks.length).toBeGreaterThan(0)
      // What is really posted to the restaurant's address, not only the row it is made from.
      for (const hook of hooks) seen.push(await (the(PartnerWebhookSenderService) as any).messageBody(hook))

      const everything = JSON.stringify([seen, server.sent, hooks])
      for (const secret of [maria.id, 'Μαρία', 'maria-login', 'maria@coop.test', 'adminUserId', 'adminLabel']) {
        expect(everything).not.toContain(secret)
      }
    })
  })

  test('a copy of a rider’s, a restaurant’s or a customer’s data holds no admin (AC-9)', async () => {
    const { prisma } = database
    const partner = await addRestaurant(prisma)
    const rider = await freeRider()
    const { id } = await job({
      status: 'ASSIGNING_COURIER',
      partnerId: partner.id,
      orderReference: 'COPY-1',
      dropoffPhoneNumber: '+306900000001',
    })
    await submit(asMaria, id, { eventType: 'ACCEPTED', courierId: rider.id })
    await ok((await signedIn(rider)).post(`/api/courier/v1/deliveries/${id}/accept`))
    await submit(asMaria, id, { eventType: 'CANCELED', cancelledBy: 'RESTAURANT' })
    await soon(async () => expect(await trail(id)).toContain('COURIER_PAID_FOR_CANCELLATION SYSTEM maria'))

    // Each with a word that shows this order, or its money, is in that copy.
    const subjects = [
      { shows: 'CANCELLATION', subject: { subjectKind: 'RIDER' as const, courierId: rider.id } },
      { shows: 'CANCELLATION', subject: { subjectKind: 'RESTAURANT' as const, partnerId: partner.id } },
      { shows: 'COPY-1', subject: { subjectKind: 'CUSTOMER' as const, phone: '+306900000001' } },
    ]
    for (const { shows, subject } of subjects) {
      // Opened by Nikos and asked for by Nikos, so Maria could only come from the delivery's events.
      const asked = await addDataRequest(prisma, { kind: 'ACCESS', identityConfirmedAt: new Date(), ...subject })
      const answer = await asNikos.get(`/api/admin/v1/data-requests/${asked.id}/export?format=json`).buffer(true)
      expect(answer.status).toBe(200)
      const copy = Buffer.isBuffer(answer.body) ? answer.body.toString('utf8') : answer.text
      expect(copy).toContain(shows)
      for (const secret of [maria.id, 'Μαρία', 'maria-login', 'maria@coop.test', 'adminUserId', 'adminLabel']) {
        expect(copy).not.toContain(secret)
      }
    }
  })

  // ---- The orders these tests start from ----

  // Cancelled after pickup, with nothing yet recorded about the food.
  function cancelledAfterPickup(courierId: string) {
    return {
      status: 'CANCELED' as const,
      courierId,
      acceptedAt: ago(40),
      cancelledAt: ago(10),
      cancelledFromStatus: 'PICKED_UP' as const,
      cancelledBy: 'CUSTOMER' as const,
      cancellationPayoutPolicy: 'FULL_COMPENSATION',
    }
  }

  // A rider at the counter who asked dispatch to split the order.
  async function atPickup(courierId: string, asked: { createdAt?: Date } = {}) {
    const order = await job({
      status: 'COURIER_ARRIVED_AT_PICKUP_LOCATION',
      courierId,
      orderReference: `S-${courierId.slice(-6)}`,
      acceptedAt: ago(60),
      arrivedAtPickupAt: ago(50),
    })
    const request = await addSplitRequest(database.prisma, {
      deliveryId: order.id,
      courierId,
      openFor: order.id,
      proposedLegs: [{ boxSize: 'SMALL' }, { boxSize: 'SMALL' }],
      ...asked,
    })
    return { id: order.id, request }
  }

  // The one leg a split made.
  function newLeg() {
    return database.prisma.delivery.findFirstOrThrow({ where: { delivery: { source: 'SPLIT' } } })
  }
})

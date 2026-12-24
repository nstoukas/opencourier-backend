import { UserRepository } from 'src/persistence/repositories/user.repository'
import { freshDatabase } from 'src/persistence/test-database.spec'
import { addDelivery, addRider, addRiderSetting, addUser } from 'src/persistence/test-rows.spec'
import { Client, wholeServer } from 'src/persistence/whole-server.spec'

// Spec 0108 (AC-1, AC-12): a dispatcher's acts carry their id and their name, through the whole server on a real Postgres.
describe('A dispatcher’s acts and name (Spec 0108)', () => {
  const database = freshDatabase()
  const server = wholeServer(database)
  const LABEL = 'Δέσποινα (despina@coop.test)'

  let admin: { id: string }
  let despina: { id: string }
  let asAdmin: Client
  let asDespina: Client

  beforeEach(async () => {
    const { prisma } = database
    const one = await addUser(prisma, { email: 'maria@coop.test', displayName: 'Μαρία' })
    const two = await addUser(prisma, { role: ['DISPATCHER'], email: 'despina@coop.test', displayName: 'Δέσποινα' })
    admin = one
    despina = two
    asAdmin = await server.as(one)
    asDespina = await server.as(two)
  })

  // Reads the answer's status, with the body in the failure message.
  async function ok(test: PromiseLike<{ status: number; body: any }>) {
    const { status, body } = await test
    if (status !== 200 && status !== 201) throw new Error(`Answered ${status}: ${JSON.stringify(body)}`)
    return body.result
  }

  async function freeRider() {
    const rider = await addRider(database.prisma, {
      status: 'ONLINE',
      currentLocationAt: new Date(),
      position: { latitude: 39.361, longitude: 22.941 },
    })
    await addRiderSetting(database.prisma, { courierId: rider.id })
    return rider
  }

  test('offer, reassign, cancel and food outcome: every event names the dispatcher', async () => {
    const [first, second] = [await freeRider(), await freeRider()]
    const { id } = await addDelivery(database.prisma, {
      status: 'ASSIGNING_COURIER',
      pay: 400,
      totalCompensation: 400,
      fee: 50,
      totalCost: 450,
    })
    const submit = (body: object) =>
      ok(asDespina.post(`/api/admin/v1/deliveries/${id}/submit-event`, { deliveryId: id, ...body }))

    await submit({ eventType: 'ACCEPTED', courierId: first.id })
    await submit({ eventType: 'ACCEPTED', courierId: first.id })
    await ok(asDespina.post(`/api/admin/v1/deliveries/${id}/reassign`, { courierId: second.id }))
    await submit({ eventType: 'ACCEPTED', courierId: second.id })
    await submit({ eventType: 'DISPATCHED' })
    await submit({ eventType: 'PICKED_UP' })
    await submit({ eventType: 'CANCELED', cancelledBy: 'RESTAURANT' })
    await ok(
      asDespina.post(`/api/admin/v1/deliveries/${id}/food-outcome`, {
        outcome: 'RETURNED',
        note: 'Back at the shop',
        happenedAt: new Date().toISOString(),
      })
    )

    // A request may answer before its last event is saved, so the rows are read until the last one is there.
    let rows = await database.prisma.deliveryEvent.findMany({ where: { deliveryId: id } })
    for (let tries = 0; tries < 200 && !rows.some((row) => row.type === 'COURIER_PAID_FOR_RETURN_TRIP'); tries++) {
      await new Promise((resolve) => setTimeout(resolve, 25))
      rows = await database.prisma.deliveryEvent.findMany({ where: { deliveryId: id } })
    }
    expect(rows.map((row) => row.type)).toEqual(
      expect.arrayContaining(['OFFERED', 'ACCEPTED', 'REASSIGNED', 'CANCELED', 'FOOD_RETURNED'])
    )
    // Nothing here was done by a rider or a restaurant, so no line is without her.
    expect(rows.filter((row) => row.adminUserId !== despina.id).map((row) => `${row.type} ${row.actor}`)).toEqual([])

    // And her name shows wherever an admin's does: on the order, and on History, which she may not open herself.
    const shown = await ok(asDespina.get(`/api/admin/v1/deliveries/${id}/events`))
    expect(new Set(shown.map((line: { adminLabel: string }) => line.adminLabel))).toEqual(new Set([LABEL]))
    const history = await ok(asAdmin.get(`/api/admin/v1/delivery-events?adminUserId=${despina.id}`))
    expect(history.events.length).toBeGreaterThan(0)
    expect(history.events[0].adminLabel).toBe(LABEL)
  })

  test('History’s picker lists dispatchers and closed logins, and marks only the closed ones', async () => {
    const closedAt = new Date('2026-12-01T10:00:00Z')
    const gone = await addUser(database.prisma, { role: ['DISPATCHER'], username: 'ωμέγα', closedAt })
    const left = await addUser(database.prisma, { username: 'ζωή', closedAt })
    await addUser(database.prisma, { role: ['COURIER'], username: 'rider' })
    await addUser(database.prisma, { role: ['PARTNER'], username: 'shop' })

    expect(await ok(asAdmin.get('/api/admin/v1/users/admins'))).toEqual([
      { id: despina.id, label: LABEL, closedAt: null },
      { id: left.id, label: 'ζωή', closedAt: closedAt.toISOString() },
      { id: admin.id, label: 'Μαρία (maria@coop.test)', closedAt: null },
      { id: gone.id, label: 'ωμέγα', closedAt: closedAt.toISOString() },
    ])
  })

  test('names by id: a dispatcher’s and a closed login’s are found, a rider’s is not', async () => {
    const closed = await addUser(database.prisma, { role: ['DISPATCHER'], username: 'gone', closedAt: new Date() })
    const rider = await addUser(database.prisma, { role: ['COURIER'], username: 'rider' })
    const ids = [despina.id, closed.id, rider.id]

    const found = await new UserRepository(database.prisma).findAdminLogins(ids)
    expect(found.map((one) => one.id).sort()).toEqual([despina.id, closed.id].sort())

    const labels = await ok(asDespina.get(`/api/admin/v1/users/admin-labels?ids=${ids.join(',')}`))
    expect(labels).toEqual(
      expect.arrayContaining([
        { id: despina.id, label: LABEL },
        { id: closed.id, label: 'gone' },
      ])
    )
    expect(labels).toHaveLength(2)
  })
})

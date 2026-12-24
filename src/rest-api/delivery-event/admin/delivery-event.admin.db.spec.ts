import { Prisma } from '@prisma/types'
import { ADMIN_CODE_PATTERN } from 'src/domains/privacy/cleaned-copy'
import { CleanedCopyService } from 'src/domains/privacy/cleaned-copy.service'
import { CleanedCopyRepository } from 'src/persistence/repositories/cleaned-copy.repository'
import { freshDatabase } from 'src/persistence/test-database.spec'
import { addDelivery, addEvent, addRestaurant, addRider, addUser } from 'src/persistence/test-rows.spec'
import { Client, wholeServer } from 'src/persistence/whole-server.spec'

// Spec 0107 (AC-7, AC-8, AC-10 to AC-14): the History route, the admins list and the delivery's own history, asked over HTTP of
// the whole server on a real Postgres; then what the database itself promises.

const HISTORY = '/api/admin/v1/delivery-events'

type Line = { id: string; adminLabel: string | null } & Record<string, unknown>
type Page = { events: Line[]; nextCursor: string | null }

describe('The History route (Spec 0107)', () => {
  const database = freshDatabase()
  const server = wholeServer(database)
  let maria: { id: string }
  let nikos: { id: string }
  let asMaria: Client
  let deliveryId: string

  beforeEach(async () => {
    const { prisma } = database
    const user = await addUser(prisma, { email: 'maria@coop.test', displayName: 'Μαρία' })
    maria = user
    nikos = await addUser(prisma, { username: 'nikos' })
    asMaria = await server.as(user)
    deliveryId = (await addDelivery(prisma, { orderReference: 'A 12', pickupBusinessName: 'Ψησταριά' })).id
  })

  const act = (fields: Partial<Prisma.DeliveryEventUncheckedCreateInput> = {}) =>
    addEvent(database.prisma, { deliveryId, actor: 'ADMIN', adminUserId: maria.id, ...fields })

  async function page(query: Record<string, string> = {}): Promise<Page> {
    const { status, body } = await asMaria.get(`${HISTORY}?${new URLSearchParams(query).toString()}`)
    if (status !== 200) throw new Error(`Answered ${status}: ${JSON.stringify(body)}`)
    return body.result
  }
  const idsOf = ({ events }: Page) => events.map(({ id }) => id)

  test('lists what is recorded as an admin’s, newest first: payment lines and lines of no known name too, never the server’s', async () => {
    const old = await act({ adminUserId: null, createdAt: new Date('2026-10-01T10:00:00Z') })
    const paid = await act({ type: 'COURIER_PAID_FOR_REASSIGNMENT', createdAt: new Date('2026-12-02T10:00:00Z') })
    const failed = await act({ transitionSuccessful: false, createdAt: new Date('2026-12-01T10:00:00Z') })
    for (const actor of ['SYSTEM', 'COURIER', 'PARTNER'] as const) {
      await act({ actor, adminUserId: actor === 'SYSTEM' ? maria.id : null })
    }
    const answer = await page()
    expect(idsOf(answer)).toEqual([paid.id, failed.id, old.id])
    expect(answer.events.map((line) => line.adminLabel)).toEqual([
      'Μαρία (maria@coop.test)',
      'Μαρία (maria@coop.test)',
      null,
    ])
    expect(answer.events[1]).toMatchObject({ transitionSuccessful: false })
  })

  test('each line says which order, and holds no customer; the answer holds no total', async () => {
    const order = await database.prisma.delivery.update({
      where: { id: deliveryId },
      data: { dropoffName: 'Κώστας Πελάτης', dropoffPhoneNumber: '+306900000009' },
    })
    await act({ message: 'Did it' })
    const answer = await page()
    expect(answer.events[0]).toMatchObject({
      deliveryId,
      orderReference: 'A 12',
      partnerId: order.partnerId,
      pickupBusinessName: 'Ψησταριά',
      message: 'Did it',
    })
    expect(JSON.stringify(answer)).not.toMatch(/Πελάτης|306900000009|dropoff/)
    expect(Object.keys(answer).sort()).toEqual(['events', 'nextCursor'])
  })

  test('one admin’s, and an unknown admin’s: an empty list', async () => {
    const hers = await act()
    await act({ adminUserId: nikos.id })
    await act({ adminUserId: null })
    expect(idsOf(await page({ adminUserId: maria.id }))).toEqual([hers.id])
    expect(await page({ adminUserId: 'nobody' })).toEqual({ events: [], nextCursor: null })
    // An empty field in the address is no filter.
    expect(idsOf(await page({ adminUserId: '', from: '', to: '', cursor: '' }))).toHaveLength(3)
  })

  // Each day's four edges: the last moment before it, its first, its last, and the first after it.
  test.each([
    ['winter', '2026-12-24', '2026-12-23T22:00:00.000Z', '2026-12-24T22:00:00.000Z'],
    ['summer', '2026-07-15', '2026-07-14T21:00:00.000Z', '2026-07-15T21:00:00.000Z'],
    ['clocks forward', '2026-03-29', '2026-03-28T22:00:00.000Z', '2026-03-29T21:00:00.000Z'],
    ['clocks back', '2026-10-25', '2026-10-24T21:00:00.000Z', '2026-10-25T22:00:00.000Z'],
  ])('the Athens day, both ends included, by when it was recorded: %s', async (_when, day, start, next) => {
    const at = (iso: string, ms = 0) => act({ createdAt: new Date(Date.parse(iso) + ms), occurredAt: new Date(0) })
    const before = await at(start, -1)
    const first = await at(start)
    const last = await at(next, -1)
    const after = await at(next)
    expect(idsOf(await page({ from: day, to: day }))).toEqual([last.id, first.id])
    expect(idsOf(await page({ from: day }))).toEqual([after.id, last.id, first.id])
    expect(idsOf(await page({ to: day }))).toEqual([last.id, first.id, before.id])
  })

  test('paging through 120 lines, 70 of them saved in one millisecond, skips and repeats none, and keeps the filters', async () => {
    const same = new Date('2026-12-24T10:00:00.123Z')
    await database.prisma.deliveryEvent.createMany({
      data: Array.from({ length: 120 }, (_, index) => ({
        deliveryId,
        actor: 'ADMIN' as const,
        adminUserId: maria.id,
        type: 'PICKED_UP' as const,
        eventSource: 'OPENCOURIER' as const,
        transitionSuccessful: true,
        createdAt: index < 70 ? same : new Date(same.getTime() - (index - 60) * 1000),
      })),
    })
    await act({ adminUserId: nikos.id, createdAt: same })
    const filters = { adminUserId: maria.id, from: '2026-12-24', to: '2026-12-24' }
    const pages: Page[] = [await page(filters)]
    for (let cursor = pages[0]?.nextCursor; cursor; cursor = pages[pages.length - 1]?.nextCursor) {
      pages.push(await page({ ...filters, cursor }))
      if (pages.length > 5) throw new Error('It never ends')
    }
    expect(pages.map((one) => one.events.length)).toEqual([50, 50, 20])
    const expected = await database.prisma.deliveryEvent.findMany({
      where: { adminUserId: maria.id },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    })
    expect(pages.flatMap(idsOf)).toEqual(expected.map(({ id }) => id))
    const lastShown = pages[0]?.events[49]
    expect(pages[0]?.nextCursor).toBe(`2026-12-24T10:00:00.123Z_${lastShown?.id}`)
  })

  test('exactly one full page has no next one', async () => {
    for (let index = 0; index < 50; index++) await act()
    const answer = await page()
    expect(answer.events).toHaveLength(50)
    expect(answer.nextCursor).toBeNull()
  })

  test('a line saved while someone is reading does not move the older pages', async () => {
    for (let index = 0; index < 51; index++) await act({ createdAt: new Date(Date.UTC(2026, 10, 1, 0, index)) })
    const first = await page()
    await act({ createdAt: new Date('2026-12-24T12:00:00Z') })
    const second = await page({ cursor: first.nextCursor ?? '' })
    expect(second.events).toHaveLength(1)
    expect(idsOf(first)).not.toContain(second.events[0]?.id)
  })

  test.each([
    'from=2026-02-30',
    'to=24/12/2026',
    'from=2026',
    'from=2026-12-25&to=2026-12-24',
    'cursor=nonsense',
    'cursor=2026-12-24T10:00:00.123Z_',
    'cursor=2026-13-24T10:00:00.123Z_abc',
    `adminUserId=${'x'.repeat(101)}`,
  ])('%s is refused with 400', async (query) => {
    expect((await asMaria.get(`${HISTORY}?${query}`)).status).toBe(400)
  })

  test('a rider and a restaurant get 403, on History and on the admins list; nobody signed in gets 401 (AC-12)', async () => {
    const { prisma } = database
    const riderUser = await addUser(prisma, { role: ['COURIER'], email: 'r@riders.test' })
    await addRider(prisma, { userId: riderUser.id })
    const shopUser = await addUser(prisma, { role: ['PARTNER'], email: 's@shop.test' })
    await addRestaurant(prisma, { userId: shopUser.id })
    for (const path of [HISTORY, '/api/admin/v1/users/admins']) {
      expect((await asMaria.get(path)).status).toBe(200)
      for (const user of [riderUser, shopUser]) {
        const answer = await (await server.as(user)).get(path)
        expect(answer.status).toBe(403)
        expect(JSON.stringify(answer.body)).not.toContain('maria')
      }
      expect((await asMaria.get(path).unset('Authorization')).status).toBe(401)
    }
  })

  test('the admins list: every ADMIN account, Greek order, capitals or not, each open one with closedAt null (spec 0108)', async () => {
    await addUser(database.prisma, { role: ['COURIER'], username: 'rider' })
    const both = await addUser(database.prisma, { role: ['PARTNER', 'ADMIN'], username: 'ΆΝΝΑ' })
    const zoe = await addUser(database.prisma, { username: 'ζωή' })
    const { body } = await asMaria.get('/api/admin/v1/users/admins')
    const greek = body.result.filter((one: { id: string }) => one.id !== nikos.id)
    expect(greek).toEqual([
      { id: both.id, label: 'ΆΝΝΑ', closedAt: null },
      { id: zoe.id, label: 'ζωή', closedAt: null },
      { id: maria.id, label: 'Μαρία (maria@coop.test)', closedAt: null },
    ])
    expect(body.result).toHaveLength(4)
  })

  test('a delivery’s own history names the admin as they are called now, on SYSTEM lines too, and nobody on an old one (AC-7, AC-8)', async () => {
    const rows = [
      await act({ adminUserId: null, createdAt: new Date('2026-01-01T00:00:00Z') }),
      await act({ createdAt: new Date('2026-12-01T00:00:00Z') }),
      await act({ actor: 'SYSTEM', createdAt: new Date('2026-12-02T00:00:00Z') }),
    ]
    await database.prisma.user.update({ where: { id: maria.id }, data: { displayName: 'Μαρία Π.' } })
    const { body } = await asMaria.get(`/api/admin/v1/deliveries/${deliveryId}/events`)
    expect(body.result.map((line: Line) => [line.id, line.adminLabel])).toEqual([
      [rows[0]?.id, null],
      [rows[1]?.id, 'Μαρία Π. (maria@coop.test)'],
      [rows[2]?.id, 'Μαρία Π. (maria@coop.test)'],
    ])
  })

  describe('the database', () => {
    test('refuses to delete an admin with a recorded act, and deletes one without (AC-13)', async () => {
      const { prisma } = database
      await act()
      await expect(prisma.user.delete({ where: { id: maria.id } })).rejects.toThrow(
        Prisma.PrismaClientKnownRequestError
      )
      await expect(prisma.$executeRaw`DELETE FROM "User" WHERE "id" = ${maria.id}`).rejects.toThrow()
      expect(await prisma.deliveryEvent.count({ where: { deliveryId } })).toBe(1)
      await prisma.user.delete({ where: { id: nikos.id } })
      expect(await prisma.user.findUnique({ where: { id: nikos.id } })).toBeNull()
    })

    test('refuses an id that is no account', async () => {
      await expect(act({ adminUserId: 'nobody' })).rejects.toThrow(Prisma.PrismaClientKnownRequestError)
    })
  })
})

describe('The cleaned copy (Spec 0107, AC-14)', () => {
  // The service only works on a database named as a copy.
  const database = freshDatabase({ suffix: '_cleancopy' })

  test('keeps the id, on an account with a code for a name and no login, and its own check passes', async () => {
    const { prisma } = database
    const admin = await addUser(prisma, { email: 'maria@coop.test', username: 'maria', displayName: 'Μαρία' })
    const event = await addEvent(prisma, { actor: 'ADMIN', adminUserId: admin.id })

    const report = await new CleanedCopyService(new CleanedCopyRepository(prisma)).make()

    expect(report.left).toEqual([])
    const after = await prisma.deliveryEvent.findUniqueOrThrow({
      where: { id: event.id },
      include: { adminUser: true },
    })
    expect(after.adminUserId).toBe(admin.id)
    expect(after.adminUser).toMatchObject({
      email: null,
      username: null,
      displayName: expect.stringMatching(ADMIN_CODE_PATTERN),
    })
  })
})

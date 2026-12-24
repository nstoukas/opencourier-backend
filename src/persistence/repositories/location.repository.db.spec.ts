import { Prisma } from '@prisma/types'
import { PrismaService } from 'src/services/prisma/prisma.service'
import { freshDatabase } from '../test-database.spec'
import { addDelivery, addLocation, addQuote, addRestaurant, daysAgo } from '../test-rows.spec'
import { LocationRepository } from './location.repository'

// Row 355: tidying up an address nothing uses never takes an order or a quote with it. On a real Postgres, because the
// danger is there: deleting a Location deletes every order, quote and note that points at it, and a check made before
// another connection's save is committed does not see that save.

// Everything that can point at an address, one writer each.
const USERS: Array<[string, (prisma: PrismaService, id: string) => Promise<{ id: string }>]> = [
  ['a quote, as its pickup', (prisma, pickupLocationId) => addQuote(prisma, { pickupLocationId })],
  ['a quote, as its drop off', (prisma, dropoffLocationId) => addQuote(prisma, { dropoffLocationId })],
  ['an order, as its pickup', (prisma, pickupLocationId) => addOrder(prisma, { pickupLocationId })],
  ['an order, as its drop off', (prisma, dropoffLocationId) => addOrder(prisma, { dropoffLocationId })],
  ['a restaurant, as its pickup', (prisma, pickupLocationId) => addRestaurant(prisma, { pickupLocationId })],
]

// An order whose quote has addresses of its own, so only the order points at the address in question.
async function addOrder(prisma: PrismaService, fields: Partial<Prisma.DeliveryUncheckedCreateInput>) {
  return addDelivery(prisma, { ...fields, deliveryQuoteId: (await addQuote(prisma)).id })
}

function addNote(prisma: PrismaService, locationId: string) {
  const updatedAt = daysAgo(30)
  return prisma.locationNote.create({
    data: { note: 'Ring twice', actor: 'COURIER', latitude: 39.36, longitude: 22.94, locationId, updatedAt },
  })
}

// Every row an address could take with it, by id, with the address each one names.
async function everything(prisma: PrismaService) {
  const [quotes, orders, restaurants, notes] = [
    await prisma.deliveryQuote.findMany({ orderBy: { id: 'asc' } }),
    await prisma.delivery.findMany({ orderBy: { id: 'asc' } }),
    await prisma.partner.findMany({ orderBy: { id: 'asc' } }),
    await prisma.locationNote.findMany({ orderBy: { id: 'asc' } }),
  ]
  return { quotes, orders, restaurants, notes }
}

// Waits until one connection to this test's database is held up by another one.
async function untilSomeoneWaits(prisma: PrismaService): Promise<void> {
  for (let tries = 0; tries < 2000; tries++) {
    const [row] = await prisma.$queryRaw<Array<{ waiting: number }>>`
      SELECT count(*)::int AS "waiting" FROM pg_stat_activity
      WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0
    `
    if (row && row.waiting > 0) return
  }
  throw new Error('Timed out waiting for one connection to hold up another')
}

describe('Row 355: LocationRepository on a real Postgres', () => {
  const database = freshDatabase()
  const repository = () => new LocationRepository(database.prisma)
  const addressExists = async (id: string) => (await database.prisma.location.count({ where: { id } })) === 1

  describe('deleteIfUnused', () => {
    test('an address nothing uses goes, alone', async () => {
      const { prisma } = database
      const unused = await addLocation(prisma)
      await addDelivery(prisma)
      const before = { ...(await everything(prisma)), addresses: await prisma.location.count() }

      expect(await repository().deleteIfUnused(unused.id)).toBe(true)

      expect(await addressExists(unused.id)).toBe(false)
      expect({ ...(await everything(prisma)), addresses: (await prisma.location.count()) + 1 }).toEqual(before)
      // Already gone the second time.
      expect(await repository().deleteIfUnused(unused.id)).toBe(false)
    })

    test.each([...USERS, ['an address note', addNote] as (typeof USERS)[number]])(
      'an address used by %s stays, and so does its user',
      async (_who, use) => {
        const { prisma } = database
        const address = await addLocation(prisma)
        await use(prisma, address.id)
        const before = await everything(prisma)

        expect(await repository().deleteIfUnused(address.id)).toBe(false)

        expect(await addressExists(address.id)).toBe(true)
        expect(await everything(prisma)).toEqual(before)
      }
    )

    test.each(USERS)('%s being saved at that moment is kept, with its address', async (_who, use) => {
      const { prisma } = database
      const address = await addLocation(prisma)
      let tidied: Promise<boolean> | undefined
      let saved: { id: string } | undefined

      // One connection has written its row but not committed it yet; the other starts to tidy up.
      await prisma.$transaction(async (tx) => {
        saved = await use(tx as PrismaService, address.id)
        tidied = repository().deleteIfUnused(address.id)
        await untilSomeoneWaits(prisma)
      })

      expect(await tidied).toBe(false)
      expect(await addressExists(address.id)).toBe(true)
      const { quotes, orders, restaurants } = await everything(prisma)
      const kept = [...quotes, ...orders, ...restaurants].find((row) => row.id === saved?.id)
      expect([kept?.pickupLocationId, kept && 'dropoffLocationId' in kept && kept.dropoffLocationId]).toContain(
        address.id
      )
    })

    test.each(USERS)('%s that comes after the delete is refused, and nothing else is lost', async (_who, use) => {
      const { prisma } = database
      const address = await addLocation(prisma)
      await addDelivery(prisma)
      const before = await everything(prisma)
      let late: Promise<unknown> | undefined

      // The address is deleted but not committed; the other connection saves in one transaction, as the app does.
      await prisma.$transaction(async (tx) => {
        expect(await repository().deleteIfUnused(address.id, tx)).toBe(true)
        late = prisma.$transaction((saveTx) => use(saveTx as PrismaService, address.id)).catch((error) => error)
        await untilSomeoneWaits(prisma)
      })

      // P2003 is Prisma's "the row it points at does not exist".
      expect(await late).toMatchObject({ code: 'P2003' })
      expect(await addressExists(address.id)).toBe(false)
      expect(await everything(prisma)).toEqual(before)
    })

    // The lock is worth something only while its transaction lasts: up to the delete, not just up to the check.
    test('a quote saved between the lock and the delete waits, and is refused', async () => {
      const { prisma } = database
      const address = await addLocation(prisma)
      const repo = repository()
      let late: Promise<unknown> | undefined
      // `lockAddress` is private, so the test names it as text. The real one still runs.
      const holder = repo as unknown as { lockAddress: (...args: unknown[]) => Promise<void> }
      const lockAddress = holder.lockAddress.bind(repo)
      jest.spyOn(holder, 'lockAddress').mockImplementation(async (...args) => {
        await lockAddress(...args)
        late = addQuote(prisma, { pickupLocationId: address.id }).catch((error) => error)
        await untilSomeoneWaits(prisma)
      })

      expect(await repo.deleteIfUnused(address.id)).toBe(true)

      expect(await late).toMatchObject({ code: 'P2003' })
      expect(await prisma.deliveryQuote.count()).toBe(0)
    })

    test("in the caller's transaction: undone with it", async () => {
      const address = await addLocation(database.prisma)

      const work = database.prisma.$transaction(async (tx) => {
        expect(await repository().deleteIfUnused(address.id, tx)).toBe(true)
        throw new Error('changed my mind')
      })

      await expect(work).rejects.toThrow('changed my mind')
      expect(await addressExists(address.id)).toBe(true)
    })
  })

  // Spec 0078 (AC-2): the address an erased order left behind.
  describe('removeErasedAddress', () => {
    test('goes, while its notes stay, no longer name it, and do not read as edited', async () => {
      const { prisma } = database
      const [address, other] = [await addLocation(prisma), await addLocation(prisma)]
      const note = await addNote(prisma, address.id)
      const otherNote = await addNote(prisma, other.id)

      expect(await prisma.$transaction((tx) => repository().removeErasedAddress(address.id, tx))).toBe(true)

      expect(await addressExists(address.id)).toBe(false)
      expect(await prisma.locationNote.findUnique({ where: { id: note.id } })).toEqual({ ...note, locationId: null })
      expect(await prisma.locationNote.findUnique({ where: { id: otherNote.id } })).toEqual(otherNote)
    })

    test.each(USERS)('stays, with its notes, when it is used by %s', async (_who, use) => {
      const { prisma } = database
      const address = await addLocation(prisma)
      await use(prisma, address.id)
      await addNote(prisma, address.id)
      const before = await everything(prisma)

      expect(await prisma.$transaction((tx) => repository().removeErasedAddress(address.id, tx))).toBe(false)

      expect(await addressExists(address.id)).toBe(true)
      expect(await everything(prisma)).toEqual(before)
    })
  })

  // Spec 0078 (AC-6): the nightly sweep of addresses nothing uses.
  test('removeUnusedAddress leaves an address claimed for a new quote at that moment', async () => {
    const { prisma } = database
    const old = { createdAt: daysAgo(40), updatedAt: daysAgo(40) }
    const [claimed, forgotten] = [await addLocation(prisma, old), await addLocation(prisma, old)]
    let swept: Promise<boolean> | undefined

    await prisma.$transaction(async (tx) => {
      await tx.location.update({ where: { id: claimed.id }, data: { updatedAt: new Date() } })
      swept = repository().removeUnusedAddress(claimed.id, daysAgo(30))
      await untilSomeoneWaits(prisma)
    })

    expect(await swept).toBe(false)
    expect(await addressExists(claimed.id)).toBe(true)
    expect(await repository().removeUnusedAddress(forgotten.id, daysAgo(30))).toBe(true)
    expect(await addressExists(forgotten.id)).toBe(false)
  })
})

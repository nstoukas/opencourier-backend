import { PrismaService } from 'src/services/prisma/prisma.service'
import { freshDatabase } from '../test-database.spec'
import { addRestaurant, addSavedCustomer } from '../test-rows.spec'
import { SavedCustomerFields, SavedCustomerRepository } from './saved-customer.repository'

// Scope row 366: the saved customers search finds a name whatever its accents, capitals and final sigma. Also runs the
// repository's other raw SQL on a real Postgres (spec 0080, AC-10): the last used time, and the retention delete.

const DAY_MS = 24 * 60 * 60 * 1000

// These queries ask the database's own clock, so their dates are counted from today and not from the tests' fixed NOW.
const daysBeforeToday = (days: number) => new Date(Date.now() - days * DAY_MS)

describe('SavedCustomerRepository on a real Postgres (row 366, spec 0080)', () => {
  const database = freshDatabase()

  // Counted from 1 in each test, or a phone made late in the file would hold the digits a search types ("50%").
  let lastPhone = 0
  beforeEach(() => {
    lastPhone = 0
  })

  // A customer of this restaurant with a phone of its own that no search here has the digits of.
  function addCustomer(partnerId: string, name: string, phone = `+30210000${String(++lastPhone).padStart(4, '0')}`) {
    return addSavedCustomer(database.prisma, { partnerId, name, phone })
  }

  // The names a search finds, sorted, after checking that the total says the same.
  async function namesFound(partnerId: string, search: string | null): Promise<string[]> {
    const { items, total } = await new SavedCustomerRepository(database.prisma).list(partnerId, search, 1, 50)
    expect(total).toBe(items.length)
    return items.map(({ name }) => name).sort()
  }

  describe('list: the search by name', () => {
    // [stored, typed]
    test.each([
      ['Ιωάννα', 'ΙΩΑΝΝΑ'],
      ['Ιωάννα', 'ιωαννα'],
      ['Ιωάννα', 'Ιωάννα'],
      ['ΙΩΑΝΝΑ', 'Ιωάννα'],
      ['ιωαννα', 'Ιωάννα'],
      ['Νίκος', 'ΝΙΚΟΣ'],
      ['ΝΙΚΟΣ', 'νίκος'],
      ['Νίκος', 'νικοσ'],
      // Part of a name, across the space between two words.
      ['Νίκος Δήμας', 'κος δημ'],
      ['Χαΐδω', 'χαιδω'],
      ['José Müller', 'JOSE MULLER'],
      ['JOSE MULLER', 'josé müller'],
      ['Nikos Dimas', 'nIKOS d'],
      // The same letters with the accent as a character of its own, as some phones send them.
      ['Ιωάννα', 'Ιωάννα'.normalize('NFD')],
      ['Ιωάννα'.normalize('NFD'), 'ιωαννα'],
    ])('stored %s is found by %s', async (stored, typed) => {
      const { id: partnerId } = await addRestaurant(database.prisma)
      await addCustomer(partnerId, stored)
      await addCustomer(partnerId, 'Someone Else')

      expect(await namesFound(partnerId, typed)).toEqual([stored])
    })

    // Saving trims only the ends of a name, so what stands between its words is as it was typed or pasted.
    describe.each([
      ['one space', 'Νίκος Δήμας Βόλου'],
      ['several spaces, in two places', 'Νίκος   Δήμας  Βόλου'],
      ['a tab', 'Νίκος\tΔήμας Βόλου'],
    ])('a name saved with %s between its words', (_what, stored) => {
      test.each(['Νίκος Δήμας Βόλου', 'νικος   δημας  βολου', 'ΝΙΚΟΣ\tΔΗΜΑΣ ΒΟΛΟΥ'])('is found by %j', async (typed) => {
        const { id: partnerId } = await addRestaurant(database.prisma)
        await addCustomer(partnerId, stored)
        // The space still counts: words run together are another name.
        await addCustomer(partnerId, 'ΝίκοςΔήμαςΒόλου')

        // Shown as it was saved.
        expect(await namesFound(partnerId, typed)).toEqual([stored])
      })
    })

    // [typed, the one name that holds it, a name a wildcard would find as well]
    test.each([
      ['50%Α', '50%α', '50 ευρώ α'],
      ['Α_Β', 'α_β', 'αγβ'],
      ['α\\β', 'Α\\Β', 'αβ'],
      ['%', 'εκπτωση 5%', 'Ιωάννα'],
      ['_', 'με_παύλα', 'Ιωάννα'],
      ['\\', 'πίσω\\κάθετος', 'Ιωάννα'],
      // Unescaped, this would mean a plain % and find the other name too.
      ['\\%', 'α\\%β', 'α%β'],
    ])('%s is searched as it is typed, never as a wildcard', async (typed, holds, other) => {
      const { id: partnerId } = await addRestaurant(database.prisma)
      await addCustomer(partnerId, holds)
      await addCustomer(partnerId, other)

      expect(await namesFound(partnerId, typed)).toEqual([holds])
    })

    test('a name nobody has finds no one', async () => {
      const { id: partnerId } = await addRestaurant(database.prisma)
      await addCustomer(partnerId, 'Ιωάννα')
      expect(await namesFound(partnerId, 'Μαρία')).toEqual([])
    })
  })

  describe('list: the search by phone', () => {
    async function twoCustomers(prisma: PrismaService) {
      const { id: partnerId } = await addRestaurant(prisma)
      await addCustomer(partnerId, 'Ιωάννα', '+306912345678')
      await addCustomer(partnerId, 'Νίκος', '+302421099999')
      return partnerId
    }

    test.each(['6912345678', '345', '+30 691 234 5678', '(691) 234-5678'])('%s finds its customer', async (typed) => {
      expect(await namesFound(await twoCustomers(database.prisma), typed)).toEqual(['Ιωάννα'])
    })

    test('one digit is not enough to search phones', async () => {
      expect(await namesFound(await twoCustomers(database.prisma), '6')).toEqual([])
    })

    test('digits find a name that holds them and a phone that holds them', async () => {
      const partnerId = await twoCustomers(database.prisma)
      await addCustomer(partnerId, 'Γραφείο 345')
      expect(await namesFound(partnerId, '345')).toEqual(['Γραφείο 345', 'Ιωάννα'])
    })
  })

  test.each([null, 'ιωαννα', '6912345678', '%'])(
    'list(%j) never shows or counts the customers of another restaurant',
    async (search) => {
      const { prisma } = database
      const mine = await addRestaurant(prisma)
      const other = await addRestaurant(prisma)
      await addCustomer(mine.id, 'Ιωάννα 5% δική μου', '+306912345678')
      await addCustomer(other.id, 'Ιωάννα 5% άλλου', '+306912345678')

      expect(await namesFound(mine.id, search)).toEqual(['Ιωάννα 5% δική μου'])
    }
  )

  test('list pages newest first, by last use or else the day added, and the total counts every page', async () => {
    const { prisma } = database
    const { id: partnerId } = await addRestaurant(prisma)
    const add = (name: string, phone: string, createdAt: Date, lastUsedAt: Date | null) =>
      addSavedCustomer(prisma, { partnerId, name, phone, createdAt, lastUsedAt })
    await add('Άννα παλιά', '+301', daysBeforeToday(90), daysBeforeToday(30))
    await add('ΑΝΝΑ νέα, ποτέ', '+302', daysBeforeToday(10), null)
    await add('αννα χθες', '+303', daysBeforeToday(80), daysBeforeToday(1))
    await add('Νίκος', '+304', daysBeforeToday(2), null)
    const repository = new SavedCustomerRepository(prisma)

    const first = await repository.list(partnerId, 'Άννα', 1, 2)
    const second = await repository.list(partnerId, 'Άννα', 2, 2)

    expect(first.items.map(({ name }) => name)).toEqual(['αννα χθες', 'ΑΝΝΑ νέα, ποτέ'])
    expect(second.items.map(({ name }) => name)).toEqual(['Άννα παλιά'])
    expect([first.total, second.total]).toEqual([3, 3])
  })

  describe('the last used time', () => {
    const fields: SavedCustomerFields = {
      name: 'Ιωάννα',
      phone: '+306912345678',
      notes: null,
      addressLine1: 'Ερμού 5',
      addressLine2: null,
      floor: null,
      doorbell: null,
      city: 'Βόλος',
      zipCode: null,
      latitude: 39.36,
      longitude: 22.94,
      formattedAddress: null,
    }
    const TWO_MINUTES_MS = 2 * 60 * 1000

    // Close to this machine's own clock: a time written in another zone would be hours away.
    function expectNow(time: Date | null | undefined) {
      expect(Math.abs((time?.getTime() ?? 0) - Date.now())).toBeLessThan(TWO_MINUTES_MS)
    }

    test('markUsed sets it to now for a customer never used and for one used before', async () => {
      const { prisma } = database
      const { id: partnerId } = await addRestaurant(prisma)
      const never = await addSavedCustomer(prisma, { partnerId, phone: '+301' })
      const before = await addSavedCustomer(prisma, { partnerId, phone: '+302', lastUsedAt: daysBeforeToday(40) })
      const repository = new SavedCustomerRepository(prisma)

      for (const { id } of [never, before]) {
        expect(await repository.markUsed(partnerId, id)).toBe(true)
        expectNow((await prisma.savedCustomer.findUniqueOrThrow({ where: { id } })).lastUsedAt)
      }
    })

    test('markUsed never moves it back', async () => {
      const { prisma } = database
      const tomorrow = daysBeforeToday(-1)
      const customer = await addSavedCustomer(prisma, { lastUsedAt: tomorrow })

      expect(await new SavedCustomerRepository(prisma).markUsed(customer.partnerId, customer.id)).toBe(true)
      expect(await prisma.savedCustomer.findUniqueOrThrow({ where: { id: customer.id } })).toMatchObject({
        lastUsedAt: tomorrow,
      })
    })

    test("markUsed answers false for another restaurant's customer and leaves it alone", async () => {
      const { prisma } = database
      const customer = await addSavedCustomer(prisma)
      const other = await addRestaurant(prisma)

      expect(await new SavedCustomerRepository(prisma).markUsed(other.id, customer.id)).toBe(false)
      expect((await prisma.savedCustomer.findUniqueOrThrow({ where: { id: customer.id } })).lastUsedAt).toBeNull()
    })

    test('an order saving an existing customer updates it and marks only that one used', async () => {
      const { prisma } = database
      const { id: partnerId } = await addRestaurant(prisma)
      const old = daysBeforeToday(40)
      const existing = await addSavedCustomer(prisma, { partnerId, phone: fields.phone, lastUsedAt: old })
      const bystander = await addSavedCustomer(prisma, { partnerId, phone: '+302421099999', lastUsedAt: old })

      const { customer, created } = await new SavedCustomerRepository(prisma).upsertByPhone(partnerId, fields, true)

      expect(created).toBe(false)
      expect(customer).toMatchObject({ id: existing.id, name: 'Ιωάννα' })
      expectNow(customer.lastUsedAt)
      const untouched = await prisma.savedCustomer.findUniqueOrThrow({ where: { id: bystander.id } })
      expect(untouched.lastUsedAt).toEqual(old)
    })
  })

  test('deleteUnusedForMonths deletes who nobody ordered for in that long, by last use or else the day added', async () => {
    const { prisma } = database
    const { id: partnerId } = await addRestaurant(prisma)
    const add = (name: string, phone: string, createdAt: Date, lastUsedAt: Date | null) =>
      addSavedCustomer(prisma, { partnerId, name, phone, createdAt, lastUsedAt })
    await add('used long ago', '+301', daysBeforeToday(500), daysBeforeToday(400))
    await add('added long ago, never used', '+302', daysBeforeToday(400), null)
    await add('added long ago, used lately', '+303', daysBeforeToday(500), daysBeforeToday(300))
    await add('added lately, never used', '+304', daysBeforeToday(300), null)

    expect(await new SavedCustomerRepository(prisma).deleteUnusedForMonths(12)).toBe(2)

    expect(await namesFound(partnerId, null)).toEqual(['added lately, never used', 'added long ago, used lately'])
  })
})

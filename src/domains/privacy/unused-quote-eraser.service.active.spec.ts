import { Logger } from '@nestjs/common'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { LocationDomainService } from 'src/domains/location/location.domain.service'
import { LocationRepository } from 'src/persistence/repositories/location.repository'
import { UnusedQuoteErasureRepository } from 'src/persistence/repositories/unused-quote-erasure.repository'
import { addDelivery, addressRow, FakeDatabase, Row } from './privacy-fixtures.spec'
import { UnusedQuoteEraserService } from './unused-quote-eraser.service'

const NOW = new Date('2026-12-16T02:40:00Z')
const HOUR_MS = 60 * 60 * 1000
const hoursAgo = (hours: number) => new Date(NOW.getTime() - hours * HOUR_MS)
const daysAgo = (days: number) => hoursAgo(24 * days)

describe('UnusedQuoteEraserService (spec 0078, AC-6)', () => {
  let db: FakeDatabase
  let days: number
  let service: UnusedQuoteEraserService

  beforeEach(() => {
    for (const level of ['log', 'error'] as const)
      jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined)
    days = 7
    db = new FakeDatabase()
    const prisma = db.prisma
    service = new UnusedQuoteEraserService(new UnusedQuoteErasureRepository(prisma), new LocationRepository(prisma), {
      instanceConfig: { getUnusedQuoteRetentionDays: async () => days },
    } as unknown as ConfigDomainService)
  })

  afterEach(() => jest.restoreAllMocks())

  const address = (id: string, createdAt = daysAgo(30)) =>
    db.add('location', addressRow(id, { createdAt, updatedAt: createdAt }))
  const quote = (id: string, createdAt: Date, extra: Partial<Row> = {}) => {
    if (!db.has('location', `door-${id}`)) address(`door-${id}`, createdAt)
    if (!db.has('location', 'restaurant')) address('restaurant')
    return db.add('deliveryQuote', {
      id,
      createdAt,
      dropoffName: 'Eleni Papadaki',
      dropoffPhoneNumber: '6912345678',
      pickupLocationId: 'restaurant',
      dropoffLocationId: `door-${id}`,
      // Never written by the app: null on a used quote too, so it must not be trusted.
      deliveryId: null,
      ...extra,
    })
  }
  // An order made 30 days ago, with its quote and its addresses, all older than the period.
  const order = (id: string, options: { dropoffLocationId?: string } = {}) => {
    const delivery = addDelivery(db, id, daysAgo(30), {}, options)
    Object.assign(db.get('deliveryQuote', `quote-${id}`), { createdAt: daysAgo(30), deliveryId: null })
    for (const row of db.tables.location ?? []) {
      row.createdAt = row.createdAt ?? daysAgo(30)
      row.updatedAt = row.updatedAt ?? row.createdAt
    }
    return delivery
  }

  describe('quotes', () => {
    test('one nobody ordered from goes after 7 days, and its address with it', async () => {
      quote('old', new Date(daysAgo(7).getTime() - 1000))
      quote('new', new Date(daysAgo(7).getTime() + 1000))
      db.add('partner', { id: 'p', pickupLocationId: 'restaurant' })

      expect(await service.eraseDue(NOW)).toBe(2)

      expect(db.has('deliveryQuote', 'old')).toBe(false)
      expect(db.has('location', 'door-old')).toBe(false)
      expect(db.has('deliveryQuote', 'new')).toBe(true)
      expect(db.has('location', 'door-new')).toBe(true)
    })

    test("the period is the co-op's setting", async () => {
      quote('q', daysAgo(8))
      days = 9
      await service.eraseDue(NOW)
      expect(db.has('deliveryQuote', 'q')).toBe(true)
      days = 1
      await service.eraseDue(NOW)
      expect(db.has('deliveryQuote', 'q')).toBe(false)
    })

    test('one a delivery was made from stays, however old, and the delivery and its addresses stay whole', async () => {
      order('d1')
      quote('old', daysAgo(30))
      const before = JSON.parse(JSON.stringify(db.tables))

      await service.eraseDue(NOW)

      expect(db.has('deliveryQuote', 'old')).toBe(false)
      expect(JSON.parse(JSON.stringify(db.get('delivery', 'd1')))).toEqual(before.delivery[0])
      expect(db.has('deliveryQuote', 'quote-d1')).toBe(true)
      expect(db.has('location', 'door-d1')).toBe(true)
      expect(db.has('location', 'restaurant')).toBe(true)
    })

    test('an order saved from the quote just before its lock keeps the quote, and is not taken along', async () => {
      quote('old', daysAgo(30))
      quote('other', daysAgo(30))
      // Another connection, between the list and the lock.
      db.onLock = (table, id) => {
        if (table === 'DeliveryQuote' && id === 'old')
          db.add('delivery', {
            id: 'just-saved',
            deliveryQuoteId: 'old',
            pickupLocationId: 'restaurant',
            dropoffLocationId: 'door-old',
          })
      }
      await service.eraseDue(NOW)
      expect(db.has('delivery', 'just-saved')).toBe(true)
      expect(db.has('deliveryQuote', 'old')).toBe(true)
      expect(db.has('location', 'door-old')).toBe(true)
      expect(db.has('deliveryQuote', 'other')).toBe(false)
    })

    test('each batch locks its quotes and deletes them in one transaction', async () => {
      quote('a', daysAgo(30))
      quote('b', daysAgo(30))
      await service.eraseDue(NOW)
      expect(db.log.slice(0, 5)).toEqual([
        'begin',
        'lock DeliveryQuote a',
        'lock DeliveryQuote b',
        'deliveryQuote.sql delete',
        'commit',
      ])
    })

    test('more than one batch of them go in one night', async () => {
      for (let i = 0; i < 1203; i++) quote(`q${i}`, daysAgo(30), { dropoffLocationId: 'restaurant' })
      await service.eraseDue(NOW)
      expect(db.tables.deliveryQuote).toEqual([])
    })
  })

  describe('addresses', () => {
    test('one nothing uses goes', async () => {
      address('left-behind')
      expect(await service.eraseDue(NOW)).toBe(1)
      expect(db.has('location', 'left-behind')).toBe(false)
    })

    const USERS: [string, (id: string) => void][] = [
      ['a delivery that drops off there', (id) => order('d1', { dropoffLocationId: id })],
      ['a delivery that picks up there', (id) => Object.assign(order('d1'), { pickupLocationId: id })],
      ['a young quote to it', (id) => quote('q', daysAgo(1), { dropoffLocationId: id })],
      ['a young quote from it', (id) => quote('q', daysAgo(1), { pickupLocationId: id })],
      ['a restaurant', (id) => db.add('partner', { id: 'p', pickupLocationId: id })],
      ['an address note', (id) => db.add('locationNote', { id: 'n', locationId: id, deliveryId: null })],
    ]
    test.each(USERS)('one used by %s stays, unchanged, and so does its user', async (_who, use) => {
      const before = { ...address('used') }
      use('used')
      const count = (table: string) => (db.tables[table] ?? []).length
      const users = ['delivery', 'deliveryQuote', 'partner', 'locationNote'].map(count)

      await service.eraseDue(NOW)

      expect(db.get('location', 'used')).toEqual(before)
      expect(['delivery', 'deliveryQuote', 'partner', 'locationNote'].map(count)).toEqual(users)
    })

    test('one shared by an unused quote and an order stays when the quote goes', async () => {
      address('shared')
      order('d1', { dropoffLocationId: 'shared' })
      quote('old', daysAgo(30), { dropoffLocationId: 'shared' })
      await service.eraseDue(NOW)
      expect(db.has('deliveryQuote', 'old')).toBe(false)
      expect(db.has('location', 'shared')).toBe(true)
      expect(db.has('delivery', 'd1')).toBe(true)
    })

    test('an order saved on it just before its lock keeps it', async () => {
      address('free')
      db.onLock = (table, id) => {
        if (table === 'Location' && id === 'free')
          db.add('delivery', {
            id: 'just-saved',
            deliveryQuoteId: null,
            pickupLocationId: null,
            dropoffLocationId: 'free',
          })
      }
      expect(await service.eraseDue(NOW)).toBe(0)
      expect(db.has('location', 'free')).toBe(true)
      expect(db.has('delivery', 'just-saved')).toBe(true)
    })

    test('one made a moment ago, for an order still being written, is left for the next night', async () => {
      address('fresh', new Date(NOW.getTime() - 1000))
      address('older', hoursAgo(2))
      await service.eraseDue(NOW)
      expect(db.has('location', 'fresh')).toBe(true)
      expect(db.has('location', 'older')).toBe(false)
    })

    // The same street and pin asked for again: `findOrCreate` hands the old row to a quote that is not saved yet.
    describe('an old one a new quote is about to use', () => {
      const ASKED = {
        streetAddress: ['Iasonos'],
        houseNumber: '12',
        zipCode: '38221',
        state: null,
        city: 'Volos',
        countryCode: 'GR',
        latitude: 39.361234,
        longitude: 22.944321,
      } as never
      let addresses: LocationDomainService

      beforeEach(() => {
        jest.useFakeTimers('modern')
        jest.setSystemTime(NOW)
        addresses = new LocationDomainService(new LocationRepository(db.prisma))
      })
      afterEach(() => jest.useRealTimers())

      test('is left for the next night, when the quote is saved or the hour has passed', async () => {
        address('asked-again')
        expect((await addresses.findOrCreate(ASKED)).id).toBe('asked-again')
        expect(await service.eraseDue(NOW)).toBe(0)
        expect(db.has('location', 'asked-again')).toBe(true)
        expect(await service.eraseDue(new Date(NOW.getTime() + 24 * HOUR_MS))).toBe(1)
      })

      test('is left also when it is handed out between the list and the lock', async () => {
        address('asked-again')
        db.onLock = (table) => {
          if (table === 'Location') db.get('location', 'asked-again').updatedAt = NOW
        }
        expect(await service.eraseDue(NOW)).toBe(0)
        expect(db.has('location', 'asked-again')).toBe(true)
      })

      test('is made anew when the sweep took it a moment before', async () => {
        address('asked-again')
        const found = jest.spyOn(LocationRepository.prototype, 'findByAddress')
        found.mockImplementationOnce(async () => {
          db.tables.location = []
          return { id: 'asked-again' } as never
        })
        const { id } = await addresses.findOrCreate(ASKED)
        expect(id).not.toBe('asked-again')
        expect(db.has('location', id)).toBe(true)
      })
    })

    test('more than one batch of them go in one night', async () => {
      for (let i = 0; i < 1203; i++) address(`l${String(i).padStart(5, '0')}`)
      expect(await service.eraseDue(NOW)).toBe(1203)
      expect(db.tables.location).toEqual([])
    })

    test('one that fails is passed over, the rest go, the run fails, the next night finishes', async () => {
      for (const id of ['l1', 'l2', 'l3']) address(id)
      db.failOn = (write, where) => write === 'location.deleteMany' && where.id === 'l2'
      await expect(service.eraseDue(NOW)).rejects.toThrow('unused addresses')
      expect((db.tables.location ?? []).map((row) => row.id)).toEqual(['l2'])
      db.failOn = null
      expect(await service.eraseDue(NOW)).toBe(1)
    })
  })

  test('quotes that fail do not stop the addresses', async () => {
    quote('old', daysAgo(30))
    address('left-behind')
    db.failOn = (write) => write === 'deliveryQuote.sql delete'
    await expect(service.eraseDue(NOW)).rejects.toThrow('unused quotes')
    expect(db.has('deliveryQuote', 'old')).toBe(true)
    expect(db.has('location', 'left-behind')).toBe(false)
  })

  test('running it again changes nothing, and the dry run before it counted the same and changed nothing', async () => {
    quote('old', daysAgo(30))
    db.add('partner', { id: 'p', pickupLocationId: 'restaurant' })
    address('left-behind')
    const before = JSON.stringify(db.tables)
    expect(await service.dryRun(NOW)).toEqual({ days: 7, quotes: 1, addresses: 1 })
    expect(JSON.stringify(db.tables)).toBe(before)
    // The quote, the address nothing used, and the one only the quote held.
    expect(await service.eraseDue(NOW)).toBe(3)
    const after = JSON.stringify(db.tables)
    expect(await service.eraseDue(NOW)).toBe(0)
    expect(JSON.stringify(db.tables)).toBe(after)
  })
})

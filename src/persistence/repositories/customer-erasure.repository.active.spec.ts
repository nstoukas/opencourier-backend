import { athensMonthsBefore } from 'src/domains/privacy/erasable-deliveries'
import {
  addDelivery,
  addEvent,
  addressRow,
  CUSTOMER_SECRETS,
  FakeDatabase,
  NEW_POINT,
  OLD_POINT,
} from 'src/domains/privacy/privacy-fixtures.spec'
import { CustomerErasureRepository } from './customer-erasure.repository'
import { LocationRepository } from './location.repository'

// Spec 0078 (AC-1 to AC-3), on a small database in memory (privacy-fixtures.spec.ts) that really applies the
// conditions and really deletes what hangs on a deleted address. The real SQL was run once on a copy of the dev
// database; no test here reaches Postgres.
const NOW = new Date('2026-12-16T02:40:00Z')
const CUTOFF = athensMonthsBefore(NOW, 6)
const OLD = new Date(CUTOFF.getTime() - 24 * 60 * 60 * 1000)
const RECENT = new Date(CUTOFF.getTime() + 24 * 60 * 60 * 1000)
const TOWN = 'Βόλος'

describe('CustomerErasureRepository (spec 0078)', () => {
  let db: FakeDatabase
  let repository: CustomerErasureRepository

  beforeEach(() => {
    db = new FakeDatabase()
    const prisma = db.prisma
    repository = new CustomerErasureRepository(prisma, new LocationRepository(prisma))
  })

  const erase = (id: string) => repository.eraseCustomer(id, TOWN, NOW)
  const locationOf = (table: string, id: string) => db.get('location', db.get(table, id).dropoffLocationId as string)
  const everythingStored = () => JSON.stringify(db.tables)

  describe('the customer goes, the record stays (AC-1)', () => {
    test('no customer text, phone, door or point is left in any row of the delivery, its quote or its address', async () => {
      addDelivery(db, 'd', OLD)
      for (const secret of CUSTOMER_SECRETS) expect(everythingStored()).toContain(secret)

      expect(await erase('d')).toBe(true)

      for (const secret of CUSTOMER_SECRETS) expect(everythingStored()).not.toContain(secret)
      expect(db.get('delivery', 'd').customerErasedAt).toEqual(NOW)
      expect(db.get('delivery', 'd')).toMatchObject({ dropoffName: '', dropoffPhoneNumber: '', customerNotes: [] })
      expect(db.get('deliveryQuote', 'quote-d')).toMatchObject({ dropoffName: null, dropoffPhoneNumber: null })
    })

    test('pay, price, status, rider, restaurant, reference, distance, times and every event are the same after', async () => {
      const ids = ['a', 'b', 'c']
      ids.forEach((id, index) => {
        addDelivery(db, id, OLD, { pay: 350 + index, tips: index, totalCompensation: 450 + index })
        addEvent(db, `${id}-accepted`, id, OLD, { type: 'ACCEPTED', newStatus: 'ACCEPTED', messageCode: 'ACCEPTED' })
      })
      const KEPT = [
        'id',
        'status',
        'pay',
        'fee',
        'feePercentage',
        'totalCost',
        'totalCompensation',
        'tips',
        'courierId',
        'partnerId',
        'orderReference',
        'externalId',
        'pickupName',
        'pickupBusinessName',
        'pickupPhoneNumber',
        'pickupLocationId',
        'deliveryQuoteId',
        'cancelledAt',
        'createdAt',
      ]
      const QUOTE_KEPT = ['id', 'baseFee', 'distanceFee', 'quoteRangeFrom', 'distance', 'duration', 'pickupLocationId']
      const record = () => ({
        deliveries: db.tables.delivery?.map((row) => KEPT.map((column) => row[column])),
        quotes: db.tables.deliveryQuote?.map((row) => QUOTE_KEPT.map((column) => row[column])),
        events: JSON.parse(JSON.stringify(db.tables.deliveryEvent)),
        paySum: db.tables.delivery?.reduce((sum, row) => sum + Number(row.pay) + Number(row.totalCompensation), 0),
      })
      const before = record()
      expect(before.events).toHaveLength(6)
      expect(before.paySum).toBe(350 + 351 + 352 + 450 + 451 + 452)

      for (const id of ids) expect(await erase(id)).toBe(true)

      expect(record()).toEqual(before)
    })

    test('a moved pin: no event, message or column holds the old or the new point, and the rest of it stays', async () => {
      addDelivery(db, 'd', OLD)
      addEvent(db, 'by-rider', 'd', OLD, {
        type: 'DROPOFF_POINT_CORRECTED',
        messageCode: 'DROPOFF_MOVED_BY_RIDER',
        messageParams: { metres: 640, from: OLD_POINT, to: NEW_POINT, outcome: 'UPDATED' },
        message: `Drop off pin moved 640 m by the rider, from ${OLD_POINT} to ${NEW_POINT}; saved customer updated`,
      })
      addEvent(db, 'by-restaurant', 'd', OLD, {
        type: 'DROPOFF_POINT_CORRECTED',
        messageCode: 'DROPOFF_MOVED_BY_RESTAURANT',
        messageParams: { metres: 70, from: OLD_POINT, to: NEW_POINT },
        message: `Drop off pin moved 70 m by the restaurant, from ${OLD_POINT} to ${NEW_POINT}`,
      })
      const eventsBefore = db.tables.deliveryEvent?.length

      await erase('d')

      expect(everythingStored()).not.toMatch(/39\.36\d|22\.94\d|22\.9487/)
      expect(db.tables.deliveryEvent).toHaveLength(eventsBefore ?? -1)
      expect(db.get('deliveryEvent', 'by-rider')).toMatchObject({
        type: 'DROPOFF_POINT_CORRECTED',
        occurredAt: OLD,
        messageCode: 'DROPOFF_MOVED_BY_RIDER',
        messageParams: { metres: 640, outcome: 'UPDATED', from: '', to: '', pointErased: true },
      })
      expect(db.get('deliveryEvent', 'by-rider').message).toContain('640 m')
      expect(db.get('deliveryEvent', 'by-restaurant').messageParams).toMatchObject({ metres: 70, pointErased: true })
    })

    test("another delivery's moved pin is left alone", async () => {
      addDelivery(db, 'd', OLD)
      addDelivery(db, 'other', RECENT)
      const params = { metres: 10, from: OLD_POINT, to: NEW_POINT }
      addEvent(db, 'other-move', 'other', RECENT, {
        type: 'DROPOFF_POINT_CORRECTED',
        messageCode: 'DROPOFF_MOVED_BY_RESTAURANT',
        messageParams: params,
      })
      await erase('d')
      expect(db.get('deliveryEvent', 'other-move').messageParams).toEqual(params)
    })
  })

  describe('only the neighbourhood is left of the address (AC-2)', () => {
    test('the delivery and its quote point at one area only row: name, town, country, rounded point, nothing else', async () => {
      addDelivery(db, 'd', OLD)
      await erase('d')

      const area = locationOf('delivery', 'd')
      expect(locationOf('deliveryQuote', 'quote-d').id).toBe(area.id)
      const { id: _id, ...kept } = area
      expect(kept).toEqual({
        isAreaOnly: true,
        area: 'Άγιος Κωνσταντίνος',
        city: 'Volos',
        countryCode: 'GR',
        latitude: 39.36,
        longitude: 22.94,
      })
      expect(db.has('location', 'door-d')).toBe(false)
    })

    test("an address with no stored neighbourhood keeps the co-op's town", async () => {
      db.add('location', addressRow('no-area', { area: null }))
      addDelivery(db, 'd', OLD, {}, { dropoffLocationId: 'no-area' })
      await erase('d')
      expect(locationOf('delivery', 'd').area).toBe(TOWN)
    })

    test('two erased deliveries of one neighbourhood share the row; another neighbourhood gets its own', async () => {
      addDelivery(db, 'a', OLD)
      addDelivery(db, 'b', OLD)
      db.add('location', addressRow('elsewhere', { area: 'Νέα Ιωνία' }))
      addDelivery(db, 'c', OLD, {}, { dropoffLocationId: 'elsewhere' })
      for (const id of ['a', 'b', 'c']) await erase(id)

      expect(locationOf('delivery', 'b').id).toBe(locationOf('delivery', 'a').id)
      expect(locationOf('delivery', 'c').id).not.toBe(locationOf('delivery', 'a').id)
    })

    test('a real address that happens to sit on the rounded point is never taken as the area row', async () => {
      db.add('location', addressRow('real-on-the-point', { latitude: 39.36, longitude: 22.94 }))
      addDelivery(db, 'd', OLD)
      await erase('d')
      expect(locationOf('delivery', 'd').id).not.toBe('real-on-the-point')
      expect(locationOf('delivery', 'd').isAreaOnly).toBe(true)
    })

    test('shared address: the new delivery on it keeps its full address and its customer', async () => {
      db.add('location', addressRow('shared'))
      addDelivery(db, 'old', OLD, {}, { dropoffLocationId: 'shared' })
      addDelivery(db, 'new', RECENT, {}, { dropoffLocationId: 'shared' })
      const [address, delivery, quote] = [
        { ...db.get('location', 'shared') },
        { ...db.get('delivery', 'new') },
        { ...db.get('deliveryQuote', 'quote-new') },
      ]

      expect(await erase('old')).toBe(true)

      expect(db.get('location', 'shared')).toEqual(address)
      expect(db.get('delivery', 'new')).toEqual(delivery)
      expect(db.get('deliveryQuote', 'quote-new')).toEqual(quote)
      expect(locationOf('delivery', 'old').isAreaOnly).toBe(true)
    })

    test('the shared address goes with the last delivery on it, and takes no delivery or quote along', async () => {
      db.add('location', addressRow('shared'))
      addDelivery(db, 'a', OLD, {}, { dropoffLocationId: 'shared' })
      addDelivery(db, 'b', OLD, {}, { dropoffLocationId: 'shared' })
      await erase('a')
      expect(db.has('location', 'shared')).toBe(true)
      await erase('b')
      expect(db.has('location', 'shared')).toBe(false)
      expect(db.tables.delivery).toHaveLength(2)
      expect(db.tables.deliveryQuote).toHaveLength(2)
    })

    test.each([
      ['an unused quote', 'deliveryQuote', { dropoffLocationId: 'shared', pickupLocationId: 'restaurant' }],
      ['a quote that picks up there', 'deliveryQuote', { dropoffLocationId: 'restaurant', pickupLocationId: 'shared' }],
      ['a restaurant', 'partner', { pickupLocationId: 'shared' }],
      ['a delivery that picks up there', 'delivery', { pickupLocationId: 'shared', dropoffLocationId: 'restaurant' }],
    ])('an address used by %s is not changed, and its address notes keep naming it', async (_who, table, uses) => {
      db.add('location', addressRow('shared'))
      addDelivery(db, 'd', OLD, {}, { dropoffLocationId: 'shared' })
      db.add(table, { id: 'user', ...uses })
      db.add('locationNote', { id: 'note', locationId: 'shared', deliveryId: null, note: 'The bell is at the back' })
      const before = { ...db.get('location', 'shared') }

      await erase('d')

      expect(db.get('location', 'shared')).toEqual(before)
      expect(db.has(table, 'user')).toBe(true)
      expect(db.get('locationNote', 'note').locationId).toBe('shared')
    })

    test('an address note outlives the address it was written for, with its own point, and does not look edited', async () => {
      addDelivery(db, 'd', OLD)
      const note = { note: 'The bell is at the back', latitude: 39.1, longitude: 22.1, createdAt: OLD, updatedAt: OLD }
      db.add('locationNote', { id: 'note', locationId: 'door-d', deliveryId: null, ...note })

      await erase('d')

      expect(db.has('location', 'door-d')).toBe(false)
      expect(db.get('locationNote', 'note')).toEqual({ id: 'note', locationId: null, deliveryId: null, ...note })
    })

    test('a note written on the erased delivery no longer names it, stays whole and does not look edited', async () => {
      // The address is still used by another order, so only the link to the delivery can go.
      db.add('location', addressRow('shared'))
      addDelivery(db, 'd', OLD, {}, { dropoffLocationId: 'shared' })
      addDelivery(db, 'recent', RECENT, {}, { dropoffLocationId: 'shared' })
      const note = { locationId: 'shared', latitude: 39.365678, longitude: 22.948765, createdAt: OLD, updatedAt: OLD }
      db.add('locationNote', { id: 'mine', deliveryId: 'd', ...note })
      db.add('locationNote', { id: 'other', deliveryId: 'recent', ...note })

      await erase('d')

      expect(db.get('locationNote', 'mine')).toEqual({ id: 'mine', deliveryId: null, ...note })
      expect(db.get('locationNote', 'other')).toEqual({ id: 'other', deliveryId: 'recent', ...note })
    })

    test.each([
      ['a', 'b'],
      ['b', 'a'],
    ])('the two old addresses are locked in one fixed order (delivery at %s, quote at %s)', async (door, quoted) => {
      // Two erases at once on crossed addresses would otherwise wait for each other for ever.
      db.add('location', addressRow('a'))
      db.add('location', addressRow('b'))
      addDelivery(db, 'd', OLD, {}, { dropoffLocationId: door })
      db.get('deliveryQuote', 'quote-d').dropoffLocationId = quoted

      await erase('d')

      // An address already locked is asked for again before its delete (row 355), which waits for nobody: only the order
      // in which each is first locked counts. A Set keeps each line once, where it first came.
      const locks = new Set(db.log.filter((line) => line.startsWith('lock Location')))
      expect([...locks]).toEqual(['lock Location a', 'lock Location b'])
    })

    test('a quote priced for another address (the pin moved since) loses that one too', async () => {
      addDelivery(db, 'd', OLD)
      db.add('location', addressRow('quoted', { area: 'Νέα Ιωνία', latitude: 39.371234 }))
      db.get('deliveryQuote', 'quote-d').dropoffLocationId = 'quoted'

      await erase('d')

      expect(db.has('location', 'door-d')).toBe(false)
      expect(db.has('location', 'quoted')).toBe(false)
      expect(locationOf('deliveryQuote', 'quote-d')).toMatchObject({ isAreaOnly: true, latitude: 39.37 })
    })

    test('a quote saved on the address just before its lock is seen, and kept with its address', async () => {
      addDelivery(db, 'd', OLD)
      db.onLock = (table, id) => {
        if (table === 'Location' && id === 'door-d') {
          db.add('deliveryQuote', { id: 'just-saved', dropoffLocationId: 'door-d', pickupLocationId: 'restaurant' })
        }
      }
      await erase('d')
      expect(db.has('deliveryQuote', 'just-saved')).toBe(true)
      expect(db.has('location', 'door-d')).toBe(true)
    })

    test('a new order for the same street or the same point never gets the area only row', async () => {
      addDelivery(db, 'd', OLD)
      await erase('d')
      const locations = new LocationRepository(db.prisma)
      for (const row of db.tables.location ?? []) {
        row.street ??= null
        row.houseNumber ??= null
      }

      // Neither the same street nor the same point with no street may match the erased area-only row.
      expect(
        await locations.findByAddress({ street: 'Iasonos', houseNumber: null, latitude: 39.36, longitude: 22.94 })
      ).toBeNull()
      expect(
        await locations.findByAddress({ street: null, houseNumber: null, latitude: 39.36, longitude: 22.94 })
      ).toBeNull()
      db.add('location', addressRow('real', { latitude: 39.36, longitude: 22.94, houseNumber: null }))
      expect(
        (await locations.findByAddress({ street: 'Iasonos', houseNumber: null, latitude: 39.36, longitude: 22.94 }))?.id
      ).toBe('real')
    })
  })

  describe('the order of the steps, and all or nothing', () => {
    test('locks the delivery first, moves both away, and only then locks and removes the address', async () => {
      addDelivery(db, 'd', OLD)
      await erase('d')
      const step = (name: string) => {
        expect(db.log).toContain(name)
        return db.log.indexOf(name)
      }
      expect(db.log.slice(0, 2)).toEqual(['begin', 'lock Delivery d'])
      expect(step('delivery.update')).toBeLessThan(step('lock Location door-d'))
      expect(step('deliveryQuote.update')).toBeLessThan(step('lock Location door-d'))
      expect(step('lock Location door-d')).toBeLessThan(step('location.deleteMany'))
      expect(step('locationNote.empty locationId')).toBeLessThan(step('location.deleteMany'))
      expect(db.log[db.log.length - 1]).toBe('commit')
    })

    test.each([
      'delivery.update',
      'deliveryQuote.update',
      'deliveryEvent.update',
      'locationNote.empty deliveryId',
      'location.deleteMany',
    ])('a failure at %s leaves the delivery whole, customer and address included', async (write) => {
      addDelivery(db, 'd', OLD)
      addEvent(db, 'move', 'd', OLD, {
        type: 'DROPOFF_POINT_CORRECTED',
        messageCode: 'DROPOFF_MOVED_BY_RESTAURANT',
        messageParams: { metres: 70, from: OLD_POINT, to: NEW_POINT },
      })
      const before = JSON.stringify(db.tables)
      db.failOn = (name) => name === write

      await expect(erase('d')).rejects.toThrow('the database went away')

      expect(JSON.stringify(db.tables)).toBe(before)
      db.failOn = null
      expect(await erase('d')).toBe(true)
    })

    test('a complaint filed after the list was read and before the lock stops the erasing', async () => {
      addDelivery(db, 'd', OLD)
      expect(await repository.findDueIds(CUTOFF, null, 500)).toEqual(['d'])
      db.onLock = () => {
        if (!db.has('complaint', 'late')) db.add('complaint', { id: 'late', deliveryId: 'd', status: 'OPEN' })
      }
      expect(await erase('d')).toBe(false)
      expect(db.get('delivery', 'd').dropoffName).toBe('Eleni Papadaki')
      expect(db.get('delivery', 'd').customerErasedAt).toBeNull()
    })

    test('a second run on the same delivery changes nothing', async () => {
      addDelivery(db, 'd', OLD)
      await erase('d')
      const after = JSON.stringify(db.tables)
      expect(await repository.eraseCustomer('d', TOWN, new Date(NOW.getTime() + 1000))).toBe(false)
      expect(JSON.stringify(db.tables)).toBe(after)
    })

    test('a delivery under way is never erased, even when asked for by id', async () => {
      addDelivery(db, 'd', OLD, { status: 'ON_THE_WAY' })
      expect(await erase('d')).toBe(false)
      expect(db.get('delivery', 'd').dropoffName).toBe('Eleni Papadaki')
    })
  })

  describe('the list of the night (AC-1, AC-3)', () => {
    const due = () => repository.findDueIds(CUTOFF, null, 500)

    test('six months and a day is due; a day less, under way, or an open case is not', async () => {
      addDelivery(db, 'a-old', OLD)
      addDelivery(db, 'b-recent', RECENT)
      addDelivery(db, 'c-under-way', OLD, { status: 'PICKED_UP' })
      addDelivery(db, 'd-open-case', OLD)
      db.add('deliveryIssue', { id: 'i', deliveryId: 'd-open-case', handledAt: null })

      expect(await due()).toEqual(['a-old'])
      expect(await repository.countDue(CUTOFF)).toBe(1)
    })

    test('a month counts by the Athens clock: one minute before the cutoff is due, one minute after is not', async () => {
      // NOW is 04:40 in Athens in winter, so six months ago is 04:40 in summer: 01:40 UTC, not 02:40.
      addDelivery(db, 'a', new Date('2026-06-16T01:39:00Z'))
      addDelivery(db, 'b', new Date('2026-06-16T01:41:00Z'))
      expect(await due()).toEqual(['a'])
    })

    test('the old delivery with an open complaint goes the night after it is decided', async () => {
      addDelivery(db, 'd', OLD)
      db.add('complaint', { id: 'c', deliveryId: 'd', status: 'AWAITING_REPLY' })
      expect(await due()).toEqual([])
      db.get('complaint', 'c').status = 'DECIDED'
      expect(await due()).toEqual(['d'])
    })

    test('the list comes in order, by the page, and goes on after the last one read', async () => {
      for (const id of ['d3', 'd1', 'd2']) addDelivery(db, id, OLD)
      expect(await repository.findDueIds(CUTOFF, null, 2)).toEqual(['d1', 'd2'])
      expect(await repository.findDueIds(CUTOFF, 'd2', 2)).toEqual(['d3'])
    })
  })

  describe('deliveries waiting on a case (AC-3)', () => {
    test('counts only the ones past the period, with the date the oldest ended', async () => {
      const older = new Date(OLD.getTime() - 60 * 60 * 1000)
      addDelivery(db, 'a', OLD)
      addDelivery(db, 'b', older)
      addDelivery(db, 'recent', RECENT)
      addDelivery(db, 'no-case', older)
      for (const id of ['a', 'b', 'recent']) db.add('complaint', { id: `c-${id}`, deliveryId: id, status: 'OPEN' })

      expect(await repository.findWaiting(CUTOFF)).toEqual({ count: 2, oldestEndedAt: older })
    })

    test('uses the newest ending event, then cancelledAt, then updatedAt', async () => {
      const first = new Date(OLD.getTime() - 60 * 60 * 1000)
      addDelivery(db, 'd', first)
      addEvent(db, 'later-end', 'd', OLD, { newStatus: 'FAILED' })
      db.add('complaint', { id: 'c', deliveryId: 'd', status: 'OPEN' })
      expect((await repository.findWaiting(CUTOFF)).oldestEndedAt).toEqual(OLD)

      db.tables.deliveryEvent = []
      db.get('delivery', 'd').updatedAt = first
      expect((await repository.findWaiting(CUTOFF)).oldestEndedAt).toEqual(first)
      db.get('delivery', 'd').cancelledAt = OLD
      expect((await repository.findWaiting(CUTOFF)).oldestEndedAt).toEqual(OLD)
    })

    test('nothing waiting answers 0 and no date', async () => {
      addDelivery(db, 'd', OLD)
      expect(await repository.findWaiting(CUTOFF)).toEqual({ count: 0, oldestEndedAt: null })
    })
  })
})

import { PrismaService } from 'src/services/prisma/prisma.service'
import {
  escapeLikePattern,
  SavedCustomerFields,
  SavedCustomerRepository,
} from './saved-customer.repository'

describe('SavedCustomerRepository (AC-3, AC-5, AC-7, Invariant lastUsedAt)', () => {
  let repository: SavedCustomerRepository
  let mockPrisma: any

  const partnerId = 'partner-volos-1'
  const customerId = 'cust-1'

  const sampleFields: SavedCustomerFields = {
    name: 'Nikos Dimas',
    phone: '+306912345678',
    notes: '2nd floor',
    addressLine1: 'Iasonos 10',
    addressLine2: null,
    floor: null,
    doorbell: null,
    city: 'Volos',
    zipCode: '38221',
    latitude: 39.362,
    longitude: 22.945,
    formattedAddress: 'Iasonos 10, Volos',
  }

  beforeEach(() => {
    mockPrisma = {
      savedCustomer: {
        findMany: jest.fn(),
        count: jest.fn(),
        findFirst: jest.fn(),
        findUnique: jest.fn(),
        create: jest.fn(),
        upsert: jest.fn(),
        updateMany: jest.fn(),
        deleteMany: jest.fn(),
      },
      $transaction: jest.fn(async (arg) => {
        if (typeof arg === 'function') {
          return arg(mockPrisma)
        }
        return Promise.all(arg)
      }),
      $executeRaw: jest.fn(),
    }

    repository = new SavedCustomerRepository(mockPrisma as unknown as PrismaService)
  })

  describe('escapeLikePattern (AC-3)', () => {
    it('escapes %, _ and \\ with backslashes so Prisma contains does not treat them as wildcards', () => {
      expect(escapeLikePattern('%')).toBe('\\%')
      expect(escapeLikePattern('_')).toBe('\\_')
      expect(escapeLikePattern('\\')).toBe('\\\\')
      expect(escapeLikePattern('100%_clean\\path')).toBe('100\\%\\_clean\\\\path')
      expect(escapeLikePattern('plain text')).toBe('plain text')
    })
  })

  describe('list (AC-3, AC-5)', () => {
    it('scopes list to partnerId, orders by lastUsedAt desc then id desc, and applies pagination', async () => {
      const mockItems = [{ id: customerId, partnerId, ...sampleFields }]
      mockPrisma.savedCustomer.findMany.mockResolvedValue(mockItems)
      mockPrisma.savedCustomer.count.mockResolvedValue(1)

      const result = await repository.list(partnerId, null, 2, 10)

      expect(mockPrisma.savedCustomer.findMany).toHaveBeenCalledWith({
        where: { partnerId },
        orderBy: [{ lastUsedAt: { sort: 'desc', nulls: 'first' } }, { createdAt: 'desc' }, { id: 'desc' }],
        skip: 10,
        take: 10,
      })
      expect(mockPrisma.savedCustomer.count).toHaveBeenCalledWith({
        where: { partnerId },
      })
      expect(result).toEqual({ items: mockItems, total: 1 })
    })

    it('escapes wildcards in name search and omits phone clause when search has fewer than 2 digits', async () => {
      mockPrisma.savedCustomer.findMany.mockResolvedValue([])
      mockPrisma.savedCustomer.count.mockResolvedValue(0)

      await repository.list(partnerId, 'robe_%1', 1, 20)

      expect(mockPrisma.savedCustomer.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            partnerId,
            OR: [
              { name: { contains: 'robe\\_\\%1', mode: 'insensitive' } },
            ],
          },
        })
      )
    })

    it('includes digits-only phone search in OR clause when search holds 2 or more digits', async () => {
      mockPrisma.savedCustomer.findMany.mockResolvedValue([])
      mockPrisma.savedCustomer.count.mockResolvedValue(0)

      await repository.list(partnerId, 'Tel: 69 12!', 1, 20)

      expect(mockPrisma.savedCustomer.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            partnerId,
            OR: [
              { name: { contains: 'Tel: 69 12!', mode: 'insensitive' } },
              { phone: { contains: '6912' } },
            ],
          },
        })
      )
    })

    it('matches search "+30" by name and by digits "30" in the phone clause (Job 8)', async () => {
      mockPrisma.savedCustomer.findMany.mockResolvedValue([])
      mockPrisma.savedCustomer.count.mockResolvedValue(0)

      await repository.list(partnerId, '+30', 1, 20)

      expect(mockPrisma.savedCustomer.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            partnerId,
            OR: [
              { name: { contains: '+30', mode: 'insensitive' } },
              { phone: { contains: '30' } },
            ],
          },
        })
      )
    })
  })

  describe('findOwned (AC-5)', () => {
    it('scopes lookup by both id and partnerId', async () => {
      mockPrisma.savedCustomer.findFirst.mockResolvedValue({ id: customerId, partnerId })

      const res = await repository.findOwned(partnerId, customerId)
      expect(mockPrisma.savedCustomer.findFirst).toHaveBeenCalledWith({
        where: { id: customerId, partnerId },
      })
      expect(res?.id).toBe(customerId)
    })
  })

  describe('findIdByPhone (AC-4, AC-5)', () => {
    it('uses compound unique partnerId_phone to find existing customer id', async () => {
      mockPrisma.savedCustomer.findUnique.mockResolvedValue({ id: customerId })

      const id = await repository.findIdByPhone(partnerId, '+306912345678')
      expect(mockPrisma.savedCustomer.findUnique).toHaveBeenCalledWith({
        where: { partnerId_phone: { partnerId, phone: '+306912345678' } },
        select: { id: true },
      })
      expect(id).toBe(customerId)
    })

    it('returns null if no customer found with that phone', async () => {
      mockPrisma.savedCustomer.findUnique.mockResolvedValue(null)
      const id = await repository.findIdByPhone(partnerId, '+306912345678')
      expect(id).toBeNull()
    })
  })

  describe('create (AC-4, AC-5)', () => {
    it('creates customer record with partnerId in data', async () => {
      mockPrisma.savedCustomer.create.mockResolvedValue({ id: customerId, partnerId, ...sampleFields })

      const result = await repository.create(partnerId, sampleFields, false)
      expect(mockPrisma.savedCustomer.create).toHaveBeenCalledWith({
        data: { ...sampleFields, partnerId, lastUsedAt: null },
      })
      expect(result.id).toBe(customerId)
    })
  })

  describe('upsertByPhone (AC-1, AC-4, Invariant lastUsedAt)', () => {
    it('upserts on partnerId_phone compound unique without markUsed', async () => {
      mockPrisma.savedCustomer.findUnique.mockResolvedValue(null) // new customer
      mockPrisma.savedCustomer.upsert.mockResolvedValue({ id: customerId, partnerId, ...sampleFields })

      const result = await repository.upsertByPhone(partnerId, sampleFields, false)

      expect(mockPrisma.savedCustomer.upsert).toHaveBeenCalledWith({
        where: { partnerId_phone: { partnerId, phone: sampleFields.phone } },
        create: { ...sampleFields, partnerId, lastUsedAt: null },
        update: sampleFields,
      })
      expect(mockPrisma.$executeRaw).not.toHaveBeenCalled()
      expect(result.created).toBe(true)
    })

    it('applies markUsed via GREATEST SQL when markUsed is true', async () => {
      mockPrisma.savedCustomer.findUnique.mockResolvedValue({ id: customerId }) // existing
      mockPrisma.savedCustomer.upsert.mockResolvedValue({ id: customerId, partnerId, ...sampleFields })
      mockPrisma.savedCustomer.findFirst.mockResolvedValue({ id: customerId, partnerId, ...sampleFields })
      mockPrisma.$executeRaw.mockResolvedValue(1)

      const result = await repository.upsertByPhone(partnerId, sampleFields, true)

      expect(mockPrisma.$executeRaw).toHaveBeenCalled()
      const rawStrings = mockPrisma.$executeRaw.mock.calls[0][0]
      const sqlText = Array.isArray(rawStrings) ? rawStrings.join('?') : String(rawStrings)
      expect(sqlText).toContain('GREATEST("lastUsedAt", now() AT TIME ZONE \'UTC\')')
      expect(sqlText).toContain('"partnerId" =')
      expect(result.created).toBe(false)
    })

    it('does not mark a just created customer used a second time even when markUsed is true', async () => {
      mockPrisma.savedCustomer.findUnique.mockResolvedValue(null) // newly created customer
      mockPrisma.savedCustomer.upsert.mockResolvedValue({ id: customerId, partnerId, ...sampleFields })

      const result = await repository.upsertByPhone(partnerId, sampleFields, true)

      expect(mockPrisma.savedCustomer.upsert).toHaveBeenCalled()
      // Does not call markUsedInTransaction ($executeRaw): the insert already set lastUsedAt
      expect(mockPrisma.$executeRaw).not.toHaveBeenCalled()
      expect(result.created).toBe(true)
      expect(result.customer.id).toBe(customerId)
    })
  })

  describe('update (AC-4, AC-5, Invariant lastUsedAt)', () => {
    it('uses updateMany scoped to { id, partnerId } and returns null if count is 0', async () => {
      mockPrisma.savedCustomer.updateMany.mockResolvedValue({ count: 0 })

      const result = await repository.update(partnerId, customerId, { name: 'New Name' }, false)

      expect(mockPrisma.savedCustomer.updateMany).toHaveBeenCalledWith({
        where: { id: customerId, partnerId },
        data: { name: 'New Name' },
      })
      expect(mockPrisma.$executeRaw).not.toHaveBeenCalled()
      expect(result).toBeNull()
    })

    it('does not touch lastUsedAt when markUsed is false', async () => {
      mockPrisma.savedCustomer.updateMany.mockResolvedValue({ count: 1 })
      mockPrisma.savedCustomer.findFirst.mockResolvedValue({ id: customerId, partnerId, name: 'New Name' })

      const result = await repository.update(partnerId, customerId, { name: 'New Name' }, false)

      expect(mockPrisma.$executeRaw).not.toHaveBeenCalled()
      expect(mockPrisma.savedCustomer.findFirst).toHaveBeenCalledWith({
        where: { id: customerId, partnerId },
      })
      expect(result?.name).toBe('New Name')
    })

    it('updates lastUsedAt with GREATEST when markUsed is true', async () => {
      mockPrisma.savedCustomer.updateMany.mockResolvedValue({ count: 1 })
      mockPrisma.savedCustomer.findFirst.mockResolvedValue({ id: customerId, partnerId, name: 'New Name' })
      mockPrisma.$executeRaw.mockResolvedValue(1)

      await repository.update(partnerId, customerId, { name: 'New Name' }, true)

      expect(mockPrisma.$executeRaw).toHaveBeenCalled()
      const rawStrings = mockPrisma.$executeRaw.mock.calls[0][0]
      const sqlText = Array.isArray(rawStrings) ? rawStrings.join('?') : String(rawStrings)
      expect(sqlText).toContain('GREATEST("lastUsedAt", now() AT TIME ZONE \'UTC\')')
      expect(sqlText).toContain('WHERE "id" =')
      expect(sqlText).toContain('"partnerId" =')
    })

    it('handles empty fields with markUsed: true by checking ownership with a read, marking used and returning customer', async () => {
      mockPrisma.savedCustomer.updateMany.mockResolvedValue({ count: 0 })
      // First findFirst checks ownership; second findFirst (in markUsedInTransaction) returns the customer
      mockPrisma.savedCustomer.findFirst
        .mockResolvedValueOnce({ id: customerId })
        .mockResolvedValueOnce({ id: customerId, partnerId, ...sampleFields })
      mockPrisma.$executeRaw.mockResolvedValue(1)

      const result = await repository.update(partnerId, customerId, {}, true)

      expect(mockPrisma.savedCustomer.updateMany).not.toHaveBeenCalled()
      expect(mockPrisma.savedCustomer.findFirst).toHaveBeenCalledWith({
        where: { id: customerId, partnerId },
        select: { id: true },
      })
      expect(mockPrisma.$executeRaw).toHaveBeenCalled()
      expect(result?.id).toBe(customerId)
    })

    it('handles empty fields with markUsed: false (empty body) by checking ownership and returning customer without touching lastUsedAt', async () => {
      mockPrisma.savedCustomer.updateMany.mockResolvedValue({ count: 0 })
      mockPrisma.savedCustomer.findFirst
        .mockResolvedValueOnce({ id: customerId })
        .mockResolvedValueOnce({ id: customerId, partnerId, ...sampleFields })

      const result = await repository.update(partnerId, customerId, {}, false)

      expect(mockPrisma.savedCustomer.updateMany).not.toHaveBeenCalled()
      expect(mockPrisma.$executeRaw).not.toHaveBeenCalled()
      expect(result?.id).toBe(customerId)
    })

    it('returns null when updating with empty fields for a foreign or unknown customer id', async () => {
      mockPrisma.savedCustomer.updateMany.mockResolvedValue({ count: 0 })
      mockPrisma.savedCustomer.findFirst.mockResolvedValue(null)

      const result = await repository.update(partnerId, 'unknown-or-foreign-id', {}, true)

      expect(mockPrisma.savedCustomer.updateMany).not.toHaveBeenCalled()
      expect(mockPrisma.$executeRaw).not.toHaveBeenCalled()
      expect(result).toBeNull()
    })
  })

  describe('markUsed (AC-5, Invariant lastUsedAt)', () => {
    it('executes raw SQL with GREATEST and partnerId scoping', async () => {
      mockPrisma.$executeRaw.mockResolvedValue(1)

      const result = await repository.markUsed(partnerId, customerId)

      expect(mockPrisma.$executeRaw).toHaveBeenCalled()
      const rawStrings = mockPrisma.$executeRaw.mock.calls[0][0]
      const sqlText = Array.isArray(rawStrings) ? rawStrings.join('?') : String(rawStrings)
      expect(sqlText).toContain('UPDATE "SavedCustomer"')
      expect(sqlText).toContain('SET "lastUsedAt" = GREATEST("lastUsedAt", now() AT TIME ZONE \'UTC\')')
      expect(sqlText).toContain('"partnerId" =')
      expect(result).toBe(true)
    })

    it('returns false when no row was updated (foreign or missing id)', async () => {
      mockPrisma.$executeRaw.mockResolvedValue(0)
      const result = await repository.markUsed(partnerId, 'missing-id')
      expect(result).toBe(false)
    })
  })

  describe('delete (AC-5)', () => {
    it('uses deleteMany scoped to { id, partnerId } and returns true if deleted', async () => {
      mockPrisma.savedCustomer.deleteMany.mockResolvedValue({ count: 1 })

      const result = await repository.delete(partnerId, customerId)

      expect(mockPrisma.savedCustomer.deleteMany).toHaveBeenCalledWith({
        where: { id: customerId, partnerId },
      })
      expect(result).toBe(true)
    })

    it('returns false when deleteMany count is 0 (foreign or missing id)', async () => {
      mockPrisma.savedCustomer.deleteMany.mockResolvedValue({ count: 0 })
      const result = await repository.delete(partnerId, 'foreign-id')
      expect(result).toBe(false)
    })
  })

  describe('deleteUnusedForMonths (AC-7)', () => {
    it('executes a single DELETE statement with make_interval inside WHERE clause', async () => {
      mockPrisma.$executeRaw.mockResolvedValue(5)

      const count = await repository.deleteUnusedForMonths(12)

      expect(mockPrisma.$executeRaw).toHaveBeenCalled()
      const rawStrings = mockPrisma.$executeRaw.mock.calls[0][0]
      const sqlText = Array.isArray(rawStrings) ? rawStrings.join('?') : String(rawStrings)
      expect(sqlText).toContain('DELETE FROM "SavedCustomer"')
      expect(sqlText).toContain('WHERE COALESCE("lastUsedAt", "createdAt") < (now() AT TIME ZONE \'UTC\') - make_interval(months =>')
      expect(count).toBe(5)
    })
  })

  describe('findByPhone (Spec 0016 AC-10)', () => {
    it('queries findUnique by partnerId_phone compound key', async () => {
      const mockCustomer = { id: customerId, partnerId, ...sampleFields }
      mockPrisma.savedCustomer.findUnique.mockResolvedValue(mockCustomer)

      const result = await repository.findByPhone(partnerId, '+306912345678')

      expect(mockPrisma.savedCustomer.findUnique).toHaveBeenCalledWith({
        where: { partnerId_phone: { partnerId, phone: '+306912345678' } },
      })
      expect(result).toEqual(mockCustomer)
    })
  })

  describe('movePointIfUnchanged (Spec 0016 AC-10)', () => {
    // Row 99 (decision 99.1): the rider's move also stamps pinMovedByRiderAt with the time of the move.
    it('moves only the point and stamps pinMovedByRiderAt with now, only when the point matches the read point, never touching lastUsedAt', async () => {
      const now = new Date('2026-11-03T12:32:00.000Z')
      jest.useFakeTimers()
      jest.setSystemTime(now)
      try {
        mockPrisma.savedCustomer.updateMany.mockResolvedValue({ count: 1 })

        const fromPoint = { latitude: 39.362, longitude: 22.945 }
        const toPoint = { latitude: 39.364, longitude: 22.948 }

        const result = await repository.movePointIfUnchanged(partnerId, customerId, fromPoint, toPoint)

        expect(mockPrisma.savedCustomer.updateMany).toHaveBeenCalledWith({
          where: {
            id: customerId,
            partnerId,
            latitude: fromPoint.latitude,
            longitude: fromPoint.longitude,
          },
          data: {
            latitude: toPoint.latitude,
            longitude: toPoint.longitude,
            pinMovedByRiderAt: now,
          },
        })
        expect(result).toBe(true)
      } finally {
        jest.useRealTimers()
      }
    })

    it('stamps pinMovedByRiderAt only through the conditional write: the mark is in data, the read point is in where (Row 99)', async () => {
      mockPrisma.savedCustomer.updateMany.mockResolvedValue({ count: 0 })

      const fromPoint = { latitude: 39.362, longitude: 22.945 }
      const toPoint = { latitude: 39.364, longitude: 22.948 }

      const result = await repository.movePointIfUnchanged(partnerId, customerId, fromPoint, toPoint)

      // One write only: no separate unconditional write could stamp the mark on a customer whose
      // point the restaurant changed in between.
      expect(mockPrisma.savedCustomer.updateMany).toHaveBeenCalledTimes(1)
      const { where, data } = mockPrisma.savedCustomer.updateMany.mock.calls[0][0]
      expect(where).toEqual({ id: customerId, partnerId, latitude: 39.362, longitude: 22.945 })
      expect(data.pinMovedByRiderAt).toBeInstanceOf(Date)
      expect(where).not.toHaveProperty('pinMovedByRiderAt')
      expect(result).toBe(false)
    })

    it('returns false when updateMany matches 0 rows (point was changed in between or deleted)', async () => {
      mockPrisma.savedCustomer.updateMany.mockResolvedValue({ count: 0 })

      const result = await repository.movePointIfUnchanged(
        partnerId,
        customerId,
        { latitude: 39.362, longitude: 22.945 },
        { latitude: 39.364, longitude: 22.948 }
      )

      expect(result).toBe(false)
    })
  })

  // Row 99 (decision 99.1, amended after review): only a deliberate edit (update with markUsed false:
  // the Customers dialog, or a representative in admin) that sets a different point clears the rider's
  // mark. An order's save (upsertByPhone, or update with markUsed true) never clears it, because its
  // form may hold the point from before the rider's move.
  describe('pinMovedByRiderAt on a restaurant\'s write (Row 99)', () => {
    const storedPoint = { latitude: 39.362, longitude: 22.945 }
    const scopedPointRead = {
      where: { id: customerId, partnerId },
      select: { latitude: true, longitude: true },
    }

    // findUnique answers by what it is asked for. The point is given only to a read scoped by both
    // the id and this restaurant, so a read that drops partnerId sees no customer.
    function storedCustomer(point: { latitude: number; longitude: number } | null) {
      mockPrisma.savedCustomer.findUnique.mockImplementation(async (args: any) => {
        if (point === null) return null
        if (args?.select?.latitude || args?.select?.longitude) {
          const where = args?.where ?? {}
          const scoped = where.id === customerId && where.partnerId === partnerId
          return scoped ? { ...point } : null
        }
        if (args?.select?.id) return { id: customerId }
        return { id: customerId, partnerId, ...sampleFields, ...point }
      })
    }

    function pointReads() {
      return mockPrisma.savedCustomer.findUnique.mock.calls.filter(
        ([args]: any[]) => args?.select?.latitude || args?.select?.longitude
      )
    }

    describe('update with markUsed false (a deliberate edit)', () => {
      beforeEach(() => {
        mockPrisma.savedCustomer.updateMany.mockResolvedValue({ count: 1 })
        mockPrisma.savedCustomer.findFirst.mockResolvedValue({ id: customerId, partnerId, ...sampleFields })
        mockPrisma.$executeRaw.mockResolvedValue(1)
        storedCustomer(storedPoint)
      })

      function writtenData() {
        expect(mockPrisma.savedCustomer.updateMany).toHaveBeenCalledTimes(1)
        return mockPrisma.savedCustomer.updateMany.mock.calls[0][0].data
      }

      it('clears pinMovedByRiderAt when the edit changes the latitude', async () => {
        await repository.update(partnerId, customerId, { latitude: 39.37, longitude: storedPoint.longitude }, false)

        expect(writtenData()).toEqual({ latitude: 39.37, longitude: storedPoint.longitude, pinMovedByRiderAt: null })
      })

      it('clears pinMovedByRiderAt when the edit changes only the longitude', async () => {
        await repository.update(partnerId, customerId, { longitude: 22.95 }, false)

        expect(writtenData()).toEqual({ longitude: 22.95, pinMovedByRiderAt: null })
      })

      it('clears it to null, never to a time', async () => {
        await repository.update(partnerId, customerId, { latitude: 39.37, longitude: 22.95 }, false)

        expect(writtenData().pinMovedByRiderAt).toBeNull()
      })

      it('reads the point before, scoped by both id and partnerId', async () => {
        await repository.update(partnerId, customerId, { latitude: 39.37, longitude: 22.95 }, false)

        expect(pointReads()).toHaveLength(1)
        expect(mockPrisma.savedCustomer.findUnique).toHaveBeenCalledWith(scopedPointRead)
      })

      it('keeps the write scoped to { id, partnerId } when it clears the mark', async () => {
        await repository.update(partnerId, customerId, { latitude: 39.37, longitude: 22.95 }, false)

        expect(mockPrisma.savedCustomer.updateMany.mock.calls[0][0].where).toEqual({ id: customerId, partnerId })
      })

      it('keeps pinMovedByRiderAt when the edit sends the same point back', async () => {
        await repository.update(
          partnerId,
          customerId,
          { name: 'Nikos D.', latitude: storedPoint.latitude, longitude: storedPoint.longitude },
          false
        )

        const data = writtenData()
        expect(data).toEqual({ name: 'Nikos D.', latitude: storedPoint.latitude, longitude: storedPoint.longitude })
        expect(data).not.toHaveProperty('pinMovedByRiderAt')
      })

      it('keeps pinMovedByRiderAt when the edit carries no point fields', async () => {
        await repository.update(partnerId, customerId, { name: 'Nikos D.', floor: '2' }, false)

        const data = writtenData()
        expect(data).toEqual({ name: 'Nikos D.', floor: '2' })
        expect(data).not.toHaveProperty('pinMovedByRiderAt')
      })
    })

    describe('update with markUsed true (an order saving the customer)', () => {
      beforeEach(() => {
        mockPrisma.savedCustomer.updateMany.mockResolvedValue({ count: 1 })
        mockPrisma.savedCustomer.findFirst.mockResolvedValue({ id: customerId, partnerId, ...sampleFields })
        mockPrisma.$executeRaw.mockResolvedValue(1)
        storedCustomer(storedPoint)
      })

      it('never clears pinMovedByRiderAt, even when the order sets a different point', async () => {
        await repository.update(partnerId, customerId, { latitude: 39.37, longitude: 22.95 }, true)

        expect(mockPrisma.savedCustomer.updateMany).toHaveBeenCalledTimes(1)
        const data = mockPrisma.savedCustomer.updateMany.mock.calls[0][0].data
        expect(data).toEqual({ latitude: 39.37, longitude: 22.95 })
        expect(data).not.toHaveProperty('pinMovedByRiderAt')
      })

      it('does not read the point before at all', async () => {
        await repository.update(partnerId, customerId, { latitude: 39.37, longitude: 22.95 }, true)

        expect(pointReads()).toHaveLength(0)
      })
    })

    describe('upsertByPhone (an order saving the customer)', () => {
      beforeEach(() => {
        mockPrisma.savedCustomer.upsert.mockImplementation(async (args: any) => ({
          id: customerId,
          partnerId,
          ...args.create,
        }))
        mockPrisma.savedCustomer.findFirst.mockResolvedValue({ id: customerId, partnerId, ...sampleFields })
        mockPrisma.$executeRaw.mockResolvedValue(1)
      })

      function upsertArgs() {
        expect(mockPrisma.savedCustomer.upsert).toHaveBeenCalledTimes(1)
        return mockPrisma.savedCustomer.upsert.mock.calls[0][0]
      }

      it('keeps pinMovedByRiderAt when the order saves a different point', async () => {
        storedCustomer(storedPoint)

        const result = await repository.upsertByPhone(
          partnerId,
          { ...sampleFields, latitude: 39.37, longitude: 22.95 },
          true
        )

        const args = upsertArgs()
        expect(args.update).toEqual({ ...sampleFields, latitude: 39.37, longitude: 22.95 })
        expect(args.update).not.toHaveProperty('pinMovedByRiderAt')
        expect(args.create).not.toHaveProperty('pinMovedByRiderAt')
        expect(result.created).toBe(false)
      })

      it('keeps pinMovedByRiderAt when only the longitude differs', async () => {
        storedCustomer(storedPoint)

        await repository.upsertByPhone(partnerId, { ...sampleFields, longitude: 22.95 }, false)

        const args = upsertArgs()
        expect(args.update).not.toHaveProperty('pinMovedByRiderAt')
        expect(args.create).not.toHaveProperty('pinMovedByRiderAt')
      })

      it('keeps pinMovedByRiderAt when the order saves the same (corrected) point', async () => {
        storedCustomer(storedPoint)

        const result = await repository.upsertByPhone(
          partnerId,
          { ...sampleFields, latitude: storedPoint.latitude, longitude: storedPoint.longitude },
          true
        )

        const args = upsertArgs()
        expect(args.update).toEqual({ ...sampleFields, ...storedPoint })
        expect(args.update).not.toHaveProperty('pinMovedByRiderAt')
        expect(result.created).toBe(false)
      })

      it('gives a new customer no pinMovedByRiderAt', async () => {
        storedCustomer(null)

        const result = await repository.upsertByPhone(partnerId, sampleFields, true)

        const args = upsertArgs()
        // Row 245: an order made this customer, so it starts used (a time, not null).
        expect(args.create).toEqual({ ...sampleFields, partnerId, lastUsedAt: expect.any(Date) })
        expect(args.create).not.toHaveProperty('pinMovedByRiderAt')
        expect(args.update).not.toHaveProperty('pinMovedByRiderAt')
        expect(result.created).toBe(true)
        expect(result.customer).not.toHaveProperty('pinMovedByRiderAt')
      })
    })
  })
})

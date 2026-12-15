import { Logger } from '@nestjs/common'
import { Prisma } from '@prisma/types'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { CustomerErasureRepository } from 'src/persistence/repositories/customer-erasure.repository'
import { LocationRepository } from 'src/persistence/repositories/location.repository'
import { CustomerEraserService } from './customer-eraser.service'
import { athensMonthsBefore } from './erasable-deliveries'
import { addDelivery, CUSTOMER_SECRETS, FakeDatabase } from './privacy-fixtures.spec'

const NOW = new Date('2026-12-16T02:40:00Z')
const DAY_MS = 24 * 60 * 60 * 1000
const endedMonthsAgo = (months: number) => new Date(athensMonthsBefore(NOW, months).getTime() - DAY_MS)

describe('CustomerEraserService (spec 0078, AC-1, AC-3)', () => {
  let logged: string[]
  let months: number
  const settings = () =>
    ({
      instanceConfig: {
        getCustomerDetailsRetentionMonths: jest.fn(async () => months),
        getTownName: jest.fn(async () => 'Βόλος'),
      },
    } as unknown as ConfigDomainService)

  beforeEach(() => {
    months = 6
    logged = []
    for (const level of ['log', 'warn', 'error'] as const) {
      jest.spyOn(Logger.prototype, level).mockImplementation((...words: unknown[]) => {
        logged.push(words.map(String).join(' '))
      })
    }
  })

  afterEach(() => jest.restoreAllMocks())

  describe('on the fake database', () => {
    let db: FakeDatabase
    let service: CustomerEraserService
    const customerOf = (id: string) => db.get('delivery', id).dropoffName

    beforeEach(() => {
      db = new FakeDatabase()
      const prisma = db.prisma
      service = new CustomerEraserService(
        new CustomerErasureRepository(prisma, new LocationRepository(prisma)),
        settings()
      )
    })

    test('erases the one that ended 6 months and a day ago, and leaves the one of 5 months and a day', async () => {
      addDelivery(db, 'old', endedMonthsAgo(6))
      addDelivery(db, 'newer', endedMonthsAgo(5))

      expect(await service.eraseDue(NOW)).toBe(1)

      expect(customerOf('old')).toBe('')
      expect(customerOf('newer')).toBe('Eleni Papadaki')
    })

    test("the period is the co-op's setting, not a fixed 6", async () => {
      addDelivery(db, 'd', endedMonthsAgo(6))
      months = 7
      expect(await service.eraseDue(NOW)).toBe(0)
      months = 3
      expect(await service.eraseDue(NOW)).toBe(1)
    })

    test('running it again the same night erases nothing more', async () => {
      addDelivery(db, 'd', endedMonthsAgo(6))
      expect(await service.eraseDue(NOW)).toBe(1)
      const after = JSON.stringify(db.tables)
      expect(await service.eraseDue(NOW)).toBe(0)
      expect(JSON.stringify(db.tables)).toBe(after)
    })

    test('one that fails in the middle: the others are erased, the run fails, the next night finishes', async () => {
      for (const id of ['d1', 'd2', 'd3']) addDelivery(db, id, endedMonthsAgo(6))
      db.failOn = (write, where) => write === 'delivery.update' && where.id === 'd2'

      await expect(service.eraseDue(NOW)).rejects.toThrow('1 deliveries could not be erased; 2 were')
      expect(['d1', 'd2', 'd3'].map(customerOf)).toEqual(['', 'Eleni Papadaki', ''])

      db.failOn = null
      expect(await service.eraseDue(NOW)).toBe(1)
      expect(customerOf('d2')).toBe('')
    })

    test('no log line names the customer, their phone or their door, when it works and when it fails', async () => {
      addDelivery(db, 'd1', endedMonthsAgo(6))
      addDelivery(db, 'd2', endedMonthsAgo(6))
      db.failOn = (write, where) => {
        // What a real database error can say: it repeats the row it could not write.
        if (write === 'delivery.update' && where.id === 'd2') {
          throw new Prisma.PrismaClientKnownRequestError('Invalid row: Eleni Papadaki, 6912345678, Iasonos 12', {
            code: 'P2010',
            clientVersion: 'test',
          })
        }
        return false
      }
      await expect(service.eraseDue(NOW)).rejects.toThrow()

      const lines = logged.join('\n')
      expect(lines).toContain('d2')
      for (const secret of CUSTOMER_SECRETS) expect(lines).not.toContain(secret)
    })

    test('the dry run counts the same and changes nothing', async () => {
      addDelivery(db, 'due', endedMonthsAgo(6))
      addDelivery(db, 'held', endedMonthsAgo(8))
      db.add('complaint', { id: 'c', deliveryId: 'held', status: 'OPEN' })
      const before = JSON.stringify(db.tables)

      expect(await service.dryRun(NOW)).toEqual({
        months: 6,
        due: 1,
        waiting: { count: 1, oldestEndedAt: endedMonthsAgo(8) },
      })

      expect(JSON.stringify(db.tables)).toBe(before)
      expect(await service.eraseDue(NOW)).toBe(1)
    })

    test('the deliveries waiting are the ones past the same period', async () => {
      addDelivery(db, 'held', endedMonthsAgo(6))
      db.add('splitRequest', { id: 's', deliveryId: 'held', status: 'OPEN' })
      expect(await service.waitingOnACase(NOW)).toEqual({ count: 1, oldestEndedAt: endedMonthsAgo(6) })
      months = 12
      expect(await service.waitingOnACase(NOW)).toEqual({ count: 0, oldestEndedAt: null })
    })
  })

  describe('a backlog larger than one batch', () => {
    const repositoryWith = (ids: string[], erase: (id: string) => Promise<boolean>) => ({
      findDueIds: jest.fn(async (_cutoff: Date, afterId: string | null, take: number) =>
        ids.filter((id) => afterId === null || id > afterId).slice(0, take)
      ),
      eraseCustomer: jest.fn(erase),
    })
    const ids = Array.from({ length: 1203 }, (_, i) => `d${String(i).padStart(5, '0')}`)
    const run = (repository: ReturnType<typeof repositoryWith>) =>
      new CustomerEraserService(repository as unknown as CustomerErasureRepository, settings()).eraseDue(NOW)

    test('works through all of it, at most 500 at a time', async () => {
      const repository = repositoryWith(ids, async () => true)
      expect(await run(repository)).toBe(1203)
      expect(repository.findDueIds.mock.calls.map(([, , take]) => take)).toEqual([500, 500, 500])
      expect(repository.eraseCustomer).toHaveBeenCalledTimes(1203)
    })

    test('a whole batch that fails is passed over, asked once each, and does not loop', async () => {
      const repository = repositoryWith(ids, async (id) => {
        if (id < 'd00500') throw new Error('broken')
        return true
      })
      await expect(run(repository)).rejects.toThrow('500 deliveries could not be erased; 703 were')
      expect(repository.eraseCustomer).toHaveBeenCalledTimes(1203)
    })

    test('one that had nothing left to erase is not counted', async () => {
      const repository = repositoryWith(ids.slice(0, 3), async (id) => id !== 'd00001')
      expect(await run(repository)).toBe(2)
    })
  })
})

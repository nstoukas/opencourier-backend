import { EnumDeliveryEventType, EnumDeliveryStatus, Prisma } from '@prisma/types'
import { PrismaService } from 'src/services/prisma/prisma.service'
import { PartnerWebhookMessageRepository } from './partner-webhook-message.repository'

// Spec 0079: the outbox's reads and writes. Only Prisma is faked. The two raw statements (the sender's due rows and
// the retention delete) are read as text, as the matching SQL is (decision 61.20): no test here runs SQL on a database.

const NOW = new Date('2026-12-17T10:00:00Z')

describe('PartnerWebhookMessageRepository (spec 0079)', () => {
  let prisma: {
    partnerWebhookMessage: {
      aggregate: jest.Mock
      create: jest.Mock
      updateMany: jest.Mock
      findUnique: jest.Mock
      findMany: jest.Mock
      count: jest.Mock
    }
    $queryRaw: jest.Mock
    $executeRaw: jest.Mock
  }
  let repository: PartnerWebhookMessageRepository

  beforeEach(() => {
    prisma = {
      partnerWebhookMessage: {
        aggregate: jest.fn().mockResolvedValue({ _max: { sequence: null, deliveredAt: null } }),
        create: jest.fn(async ({ data }) => ({ id: 'msg-new', ...data })),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
      },
      $queryRaw: jest.fn().mockResolvedValue([]),
      $executeRaw: jest.fn().mockResolvedValue(0),
    }
    repository = new PartnerWebhookMessageRepository(prisma as unknown as PrismaService)
  })

  // The statement a tagged template call made, with its whitespace folded, and the values put in it.
  function statement(mock: jest.Mock): { text: string; values: unknown[] } {
    const [strings, ...values] = mock.mock.calls[0] as [TemplateStringsArray, ...unknown[]]
    const sql = Prisma.sql(strings, ...values)
    return { text: sql.text.replace(/\s+/g, ' ').trim(), values: sql.values }
  }

  const change = {
    deliveryId: 'del-1',
    partnerId: 'partner-1',
    eventType: EnumDeliveryEventType.PICKED_UP,
    oldStatus: EnumDeliveryStatus.DISPATCHED,
    newStatus: EnumDeliveryStatus.PICKED_UP,
    occurredAt: new Date('2026-12-17T09:59:58Z'),
  }

  describe('AC-2: create numbers an order\'s rows 1, 2, 3', () => {
    test('the first row of an order is 1, due now, every time from the app\'s clock', async () => {
      await repository.create(change, NOW)

      expect(prisma.partnerWebhookMessage.aggregate).toHaveBeenCalledWith({
        where: { deliveryId: 'del-1' },
        _max: { sequence: true },
      })
      expect(prisma.partnerWebhookMessage.create).toHaveBeenCalledWith({
        data: { ...change, sequence: 1, nextTryAt: NOW, createdAt: NOW },
      })
    })

    test('the next row is one more than the highest of that order', async () => {
      prisma.partnerWebhookMessage.aggregate.mockResolvedValue({ _max: { sequence: 2 } })
      await repository.create(change, NOW)
      expect(prisma.partnerWebhookMessage.create.mock.calls[0]![0].data.sequence).toBe(3)
    })

    const clash = () => new Prisma.PrismaClientKnownRequestError('Unique constraint failed', { code: 'P2002', clientVersion: '5' })

    test('a clash on (deliveryId, sequence) reads the highest again and tries once more, never reusing a number', async () => {
      prisma.partnerWebhookMessage.aggregate
        .mockResolvedValueOnce({ _max: { sequence: 1 } })
        .mockResolvedValueOnce({ _max: { sequence: 2 } })
      prisma.partnerWebhookMessage.create.mockRejectedValueOnce(clash())

      const row = await repository.create(change, NOW)

      expect(prisma.partnerWebhookMessage.create.mock.calls.map((call) => call[0].data.sequence)).toEqual([2, 3])
      expect(row.sequence).toBe(3)
    })

    test('a second clash, or any other error, is the caller\'s (notifyPartner logs it)', async () => {
      prisma.partnerWebhookMessage.create.mockRejectedValueOnce(clash()).mockRejectedValueOnce(clash())
      await expect(repository.create(change, NOW)).rejects.toMatchObject({ code: 'P2002' })
      expect(prisma.partnerWebhookMessage.create).toHaveBeenCalledTimes(2)

      prisma.partnerWebhookMessage.create.mockReset().mockRejectedValueOnce(new Error('database away'))
      await expect(repository.create(change, NOW)).rejects.toThrow('database away')
      expect(prisma.partnerWebhookMessage.create).toHaveBeenCalledTimes(1)
    })
  })

  describe('AC-3, AC-4: the due rows', () => {
    test('waiting and due, never behind a lower waiting row of the same order, capped per restaurant, oldest first, at most the total', async () => {
      await repository.findDue(NOW, { total: 20, perRestaurant: 5, perFailingRestaurant: 1 })

      const { text, values } = statement(prisma.$queryRaw)
      // Waiting and due by the app's clock.
      expect(text).toContain(`WHERE m."status" = 'WAITING' AND m."nextTryAt" <= $1`)
      // AC-4: not while an earlier row of the same order still waits (an admin's Send again included).
      expect(text).toContain(
          `NOT EXISTS ( SELECT 1 FROM "PartnerWebhookMessage" earlier WHERE earlier."deliveryId" = m."deliveryId" AND earlier."status" = 'WAITING' AND earlier."sequence" < m."sequence" )`
      )
      // AC-3: each restaurant's due rows numbered oldest first, kept up to its cap.
      expect(text).toContain(`ROW_NUMBER() OVER (PARTITION BY m."partnerId" ORDER BY m."nextTryAt", m."id") AS "place"`)
      // A restaurant is failing while any of its rows waits with a failed try.
      expect(text).toContain(
        `failing AS ( SELECT DISTINCT f."partnerId" FROM "PartnerWebhookMessage" f WHERE f."status" = 'WAITING' AND f."tries" > 0 )`
      )
      expect(text).toContain(`LEFT JOIN failing ON failing."partnerId" = due."partnerId"`)
      expect(text).toContain(
        `WHERE due."place" <= CASE WHEN failing."partnerId" IS NULL THEN $2::int ELSE $3::int END`
      )
      // The caps come before the limit, so one restaurant's backlog cannot fill a run.
      expect(text.indexOf('due."place" <=')).toBeLessThan(text.indexOf('LIMIT'))
      expect(text).toMatch(/ORDER BY due\."nextTryAt", due\."id" LIMIT \$4::int$/)
      expect(values).toEqual([NOW, 5, 1, 20])
    })

    test('answers what the database read', async () => {
      const rows = [{ id: 'msg-1', partnerId: 'partner-1', nextTryAt: NOW }]
      prisma.$queryRaw.mockResolvedValue(rows)
      await expect(repository.findDue(NOW, { total: 20, perRestaurant: 5, perFailingRestaurant: 1 })).resolves.toBe(rows)
    })
  })

  describe('AC-15: the claim and the outcome are conditional writes', () => {
    const read = new Date('2026-12-17T09:59:59Z')
    const until = new Date('2026-12-17T10:01:00Z')

    test('a claim moves nextTryAt only on a row still waiting with the value read', async () => {
      await expect(repository.claim('msg-1', read, until)).resolves.toBe(true)
      expect(prisma.partnerWebhookMessage.updateMany).toHaveBeenCalledWith({
        where: { id: 'msg-1', status: 'WAITING', nextTryAt: read },
        data: { nextTryAt: until },
      })

      prisma.partnerWebhookMessage.updateMany.mockResolvedValue({ count: 0 })
      await expect(repository.claim('msg-1', read, until)).resolves.toBe(false)
    })

    test('DELIVERED: status, the time, one more try, and no last answer, only where the claim still stands', async () => {
      await expect(repository.writeOutcome('msg-1', until, { kind: 'DELIVERED', at: NOW })).resolves.toBe(true)
      expect(prisma.partnerWebhookMessage.updateMany).toHaveBeenCalledWith({
        where: { id: 'msg-1', status: 'WAITING', nextTryAt: until },
        data: { status: 'DELIVERED', tries: { increment: 1 }, lastTryAt: NOW, lastAnswer: null, deliveredAt: NOW },
      })
    })

    test('a failed try waits: tries, the answer and the next try, the status left as it is', async () => {
      const nextTryAt = new Date(NOW.getTime() + 30_000)
      await repository.writeOutcome('msg-1', until, { kind: 'RETRY', at: NOW, tries: 1, lastAnswer: 'HTTP 500', nextTryAt })
      expect(prisma.partnerWebhookMessage.updateMany).toHaveBeenCalledWith({
        where: { id: 'msg-1', status: 'WAITING', nextTryAt: until },
        data: { tries: 1, lastTryAt: NOW, lastAnswer: 'HTTP 500', nextTryAt },
      })
    })

    test('GIVEN_UP keeps the last answer and the time given up', async () => {
      prisma.partnerWebhookMessage.updateMany.mockResolvedValue({ count: 0 })
      await expect(
        repository.writeOutcome('msg-1', until, { kind: 'GIVEN_UP', at: NOW, tries: 5, lastAnswer: 'no answer in 5 s' })
      ).resolves.toBe(false)
      expect(prisma.partnerWebhookMessage.updateMany).toHaveBeenCalledWith({
        where: { id: 'msg-1', status: 'WAITING', nextTryAt: until },
        data: { status: 'GIVEN_UP', tries: 5, lastTryAt: NOW, lastAnswer: 'no answer in 5 s', givenUpAt: NOW },
      })
    })
  })

  describe('AC-13: Send again', () => {
    test('only a GIVEN_UP row of that restaurant: WAITING, 0 tries, due now, and who and when', async () => {
      await expect(repository.resend('msg-1', 'partner-1', 'admin-7', NOW)).resolves.toBe(true)
      expect(prisma.partnerWebhookMessage.updateMany).toHaveBeenCalledWith({
        where: { id: 'msg-1', partnerId: 'partner-1', status: 'GIVEN_UP' },
        data: {
          status: 'WAITING',
          tries: 0,
          nextTryAt: NOW,
          givenUpAt: null,
          resentAt: NOW,
          resentByUserId: 'admin-7',
        },
      })

      prisma.partnerWebhookMessage.updateMany.mockResolvedValue({ count: 0 })
      await expect(repository.resend('msg-1', 'partner-1', 'admin-7', NOW)).resolves.toBe(false)
    })
  })

  describe('AC-11, AC-12: the admin reads', () => {
    test("an order's messages in sequence", async () => {
      await repository.findForDelivery('del-1')
      expect(prisma.partnerWebhookMessage.findMany).toHaveBeenCalledWith({
        where: { deliveryId: 'del-1' },
        orderBy: { sequence: 'asc' },
      })
    })

    test("a restaurant's figures: last delivered, waiting, given up since, and the newest given up", async () => {
      const since = new Date('2026-12-10T10:00:00Z')
      const delivered = new Date('2026-12-17T09:00:00Z')
      prisma.partnerWebhookMessage.aggregate.mockResolvedValue({ _max: { deliveredAt: delivered } })
      prisma.partnerWebhookMessage.count.mockResolvedValueOnce(4).mockResolvedValueOnce(2)
      prisma.partnerWebhookMessage.findMany.mockResolvedValue(['row'])

      const summary = await repository.summaryForPartner('partner-1', since, 100)

      expect(summary).toEqual({ lastDeliveredAt: delivered, waitingCount: 4, givenUpCount: 2, givenUp: ['row'] })
      expect(prisma.partnerWebhookMessage.aggregate).toHaveBeenCalledWith({
        where: { partnerId: 'partner-1', status: 'DELIVERED' },
        _max: { deliveredAt: true },
      })
      expect(prisma.partnerWebhookMessage.count.mock.calls).toEqual([
        [{ where: { partnerId: 'partner-1', status: 'WAITING' } }],
        [{ where: { partnerId: 'partner-1', status: 'GIVEN_UP', givenUpAt: { gte: since } } }],
      ])
      expect(prisma.partnerWebhookMessage.findMany).toHaveBeenCalledWith({
        where: { partnerId: 'partner-1', status: 'GIVEN_UP', givenUpAt: { gte: since } },
        orderBy: [{ givenUpAt: 'desc' }, { id: 'desc' }],
        take: 100,
      })
    })
  })

  describe('AC-14: retention deletes an order\'s rows together', () => {
    const deliveredBefore = new Date('2026-12-10T10:00:00Z')
    const givenUpBefore = new Date('2026-11-17T10:00:00Z')
    const oldOrdersWhere =
      '"deliveryId" IN ( SELECT "deliveryId" FROM "PartnerWebhookMessage" GROUP BY "deliveryId" HAVING bool_and( ("status" = \'DELIVERED\' AND "deliveredAt" < $1) OR ("status" = \'GIVEN_UP\' AND "givenUpAt" < $2) ) )'

    test('only orders whose every row is past its cut off: delivered before one time, or given up before the other', async () => {
      prisma.$executeRaw.mockResolvedValue(3)

      await expect(repository.deleteOld(deliveredBefore, givenUpBefore)).resolves.toBe(3)

      const { text, values } = statement(prisma.$executeRaw)
      expect(text).toBe(`DELETE FROM "PartnerWebhookMessage" WHERE ${oldOrdersWhere}`)
      expect(values).toEqual([deliveredBefore, givenUpBefore])
    })

    test('countOld counts messages and distinct orders with the exact same WHERE rule as deleteOld, and writes nothing', async () => {
      prisma.$queryRaw.mockResolvedValue([{ messages: 5, orders: 2 }])

      await expect(repository.countOld(deliveredBefore, givenUpBefore)).resolves.toEqual({ messages: 5, orders: 2 })
      await repository.deleteOld(deliveredBefore, givenUpBefore)

      const countSql = statement(prisma.$queryRaw)
      const deleteSql = statement(prisma.$executeRaw)
      expect(countSql.text).toBe(
        `SELECT COUNT(*)::int AS "messages", COUNT(DISTINCT "deliveryId")::int AS "orders" FROM "PartnerWebhookMessage" WHERE ${oldOrdersWhere}`
      )
      expect(countSql.values).toEqual([deliveredBefore, givenUpBefore])
      // Both queries must keep the exact same order filter so the dry run never disagrees with the nightly delete.
      expect(countSql.text.slice(countSql.text.indexOf('WHERE '))).toBe(
        deleteSql.text.slice(deleteSql.text.indexOf('WHERE '))
      )
      expect(countSql.values).toEqual(deleteSql.values)
    })

    test('countOld alone makes no write call ($executeRaw is untouched)', async () => {
      prisma.$queryRaw.mockResolvedValue([{ messages: 0, orders: 0 }])

      await expect(repository.countOld(deliveredBefore, givenUpBefore)).resolves.toEqual({ messages: 0, orders: 0 })

      expect(prisma.$executeRaw).not.toHaveBeenCalled()
    })

    test('countOld falls back to zeros if the query returns no rows', async () => {
      prisma.$queryRaw.mockResolvedValue([])

      await expect(repository.countOld(deliveredBefore, givenUpBefore)).resolves.toEqual({ messages: 0, orders: 0 })
    })

    test('countOld surfaces a database error to the caller', async () => {
      prisma.$queryRaw.mockRejectedValue(new Error('database away'))

      await expect(repository.countOld(deliveredBefore, givenUpBefore)).rejects.toThrow('database away')
    })
  })
})

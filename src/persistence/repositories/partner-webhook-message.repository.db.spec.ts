import { freshDatabase } from '../test-database.spec'
import { addDelivery, addMessage, daysAgo } from '../test-rows.spec'
import { PartnerWebhookMessageRepository } from './partner-webhook-message.repository'

// Spec 0080: the outbox's raw SQL on a real Postgres. Run by `corepack yarn test:db`, which needs Docker.

describe('PartnerWebhookMessageRepository on a real Postgres (spec 0080)', () => {
  const database = freshDatabase()

  // The night's cut offs: delivered messages stay 7 days, given up ones 30.
  const DELIVERED_BEFORE = daysAgo(7)
  const GIVEN_UP_BEFORE = daysAgo(30)

  describe('AC-7: old messages', () => {
    test('an order with a message still waiting keeps all of them; one with only old ones loses all', async () => {
      const { prisma } = database
      const waiting = await addDelivery(prisma)
      await addMessage(prisma, waiting, { sequence: 1, status: 'DELIVERED', deliveredAt: daysAgo(10) })
      await addMessage(prisma, waiting, { sequence: 2, status: 'WAITING' })
      const finished = await addDelivery(prisma)
      await addMessage(prisma, finished, { sequence: 1, status: 'DELIVERED', deliveredAt: daysAgo(10) })

      const deleted = await new PartnerWebhookMessageRepository(prisma).deleteOld(DELIVERED_BEFORE, GIVEN_UP_BEFORE)

      expect(deleted).toBe(1)
      const left = await prisma.partnerWebhookMessage.findMany({ orderBy: { sequence: 'asc' } })
      expect(left.map((message) => message.deliveryId)).toEqual([waiting.id, waiting.id])
    })
  })
})

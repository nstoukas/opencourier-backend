import { Injectable } from '@nestjs/common'
import {
  EnumDeliveryEventType,
  EnumDeliveryStatus,
  EnumPartnerWebhookStatus,
  PartnerWebhookMessage,
  Prisma,
} from '@prisma/types'
import { PrismaService } from '../../services/prisma/prisma.service'
import { EntityRepository } from '../EntityRepository'

export interface NewWebhookMessage {
  deliveryId: string
  partnerId: string
  eventType: EnumDeliveryEventType
  oldStatus: EnumDeliveryStatus
  newStatus: EnumDeliveryStatus
  occurredAt: Date
}

// A due row as the sender's query reads it: enough to claim it.
export interface DueWebhookMessage {
  id: string
  partnerId: string
  nextTryAt: Date
}

export interface DueLimits {
  total: number
  perRestaurant: number
  perFailingRestaurant: number
}

// What the nightly delete would take: how many messages, and of how many orders.
export interface OldWebhookMessages {
  messages: number
  orders: number
}

// The outcome of one try, written only if the row is still as the run claimed it.
export type WebhookOutcome =
  | { kind: 'DELIVERED'; at: Date }
  | { kind: 'RETRY'; at: Date; tries: number; lastAnswer: string; nextTryAt: Date }
  | { kind: 'GIVEN_UP'; at: Date; tries: number; lastAnswer: string }

// Spec 0079: the outbox of messages to restaurants' own systems. No log line here, as in the other repositories.
@Injectable()
export class PartnerWebhookMessageRepository extends EntityRepository {
  constructor(prisma: PrismaService) {
    super(prisma)
  }

  // AC-2: the next number of this order (1 when it has none). Two status changes of one order at the same moment
  // would read the same highest number; the unique (deliveryId, sequence) refuses the second, which reads again
  // once. Retention deletes an order's rows only all together (AC-14), so the highest is never lost while the
  // order can still change.
  async create(message: NewWebhookMessage, now: Date): Promise<PartnerWebhookMessage> {
    try {
      return await this.createOnce(message, now)
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        return this.createOnce(message, now)
      }
      throw error
    }
  }

  private async createOnce(message: NewWebhookMessage, now: Date): Promise<PartnerWebhookMessage> {
    const highest = await this.prisma.partnerWebhookMessage.aggregate({
      where: { deliveryId: message.deliveryId },
      _max: { sequence: true },
    })
    return this.prisma.partnerWebhookMessage.create({
      data: {
        ...message,
        sequence: (highest._max.sequence ?? 0) + 1,
        // The app's clock, never a database default: every comparison the sender makes uses the app's clock.
        nextTryAt: now,
        createdAt: now,
      },
    })
  }

  // The rows a run may try now (AC-3, AC-4): waiting and due; never one whose order has a lower waiting row; at most
  // `perRestaurant` per restaurant, or `perFailingRestaurant` for one that already has a failed try waiting; then the
  // oldest first, up to `total`. The caps are applied before the limit, so one restaurant's backlog can't fill a run.
  async findDue(now: Date, limits: DueLimits): Promise<DueWebhookMessage[]> {
    return this.prisma.$queryRaw<DueWebhookMessage[]>`
      WITH due AS (
        SELECT m."id", m."partnerId", m."nextTryAt",
               ROW_NUMBER() OVER (PARTITION BY m."partnerId" ORDER BY m."nextTryAt", m."id") AS "place"
        FROM "PartnerWebhookMessage" m
        WHERE m."status" = 'WAITING'
          AND m."nextTryAt" <= ${now}
          AND NOT EXISTS (
            SELECT 1 FROM "PartnerWebhookMessage" earlier
            WHERE earlier."deliveryId" = m."deliveryId"
              AND earlier."status" = 'WAITING'
              AND earlier."sequence" < m."sequence"
          )
      ),
      failing AS (
        SELECT DISTINCT f."partnerId"
        FROM "PartnerWebhookMessage" f
        WHERE f."status" = 'WAITING' AND f."tries" > 0
      )
      SELECT due."id", due."partnerId", due."nextTryAt"
      FROM due
      LEFT JOIN failing ON failing."partnerId" = due."partnerId"
      WHERE due."place" <= CASE WHEN failing."partnerId" IS NULL
                                THEN ${limits.perRestaurant}::int
                                ELSE ${limits.perFailingRestaurant}::int END
      ORDER BY due."nextTryAt", due."id"
      LIMIT ${limits.total}::int
    `
  }

  // AC-15: a row is posted only by the run whose claim matched (the row is still waiting and still due at the time
  // that run read). Moving `nextTryAt` forward is the claim; a crash after it makes the row due again then.
  async claim(id: string, nextTryAtRead: Date, claimUntil: Date): Promise<boolean> {
    const { count } = await this.prisma.partnerWebhookMessage.updateMany({
      where: { id, status: EnumPartnerWebhookStatus.WAITING, nextTryAt: nextTryAtRead },
      data: { nextTryAt: claimUntil },
    })
    return count === 1
  }

  async findById(id: string): Promise<PartnerWebhookMessage | null> {
    return this.prisma.partnerWebhookMessage.findUnique({ where: { id } })
  }

  // Written only while the row is as the run claimed it, so a run that outlived its claim changes nothing.
  async writeOutcome(id: string, claimedUntil: Date, outcome: WebhookOutcome): Promise<boolean> {
    const where = { id, status: EnumPartnerWebhookStatus.WAITING, nextTryAt: claimedUntil }
    let data: Prisma.PartnerWebhookMessageUpdateManyMutationInput
    if (outcome.kind === 'DELIVERED') {
      data = {
        status: EnumPartnerWebhookStatus.DELIVERED,
        tries: { increment: 1 },
        lastTryAt: outcome.at,
        lastAnswer: null,
        deliveredAt: outcome.at,
      }
    } else if (outcome.kind === 'RETRY') {
      data = {
        tries: outcome.tries,
        lastTryAt: outcome.at,
        lastAnswer: outcome.lastAnswer,
        nextTryAt: outcome.nextTryAt,
      }
    } else {
      data = {
        status: EnumPartnerWebhookStatus.GIVEN_UP,
        tries: outcome.tries,
        lastTryAt: outcome.at,
        lastAnswer: outcome.lastAnswer,
        givenUpAt: outcome.at,
      }
    }
    const { count } = await this.prisma.partnerWebhookMessage.updateMany({ where, data })
    return count === 1
  }

  // AC-11: the restaurant page's figures, and its newest given up messages since `since`.
  async summaryForPartner(partnerId: string, since: Date, take: number) {
    const [lastDelivered, waitingCount, givenUpCount, givenUp] = await Promise.all([
      this.prisma.partnerWebhookMessage.aggregate({
        where: { partnerId, status: EnumPartnerWebhookStatus.DELIVERED },
        _max: { deliveredAt: true },
      }),
      this.prisma.partnerWebhookMessage.count({ where: { partnerId, status: EnumPartnerWebhookStatus.WAITING } }),
      this.prisma.partnerWebhookMessage.count({
        where: { partnerId, status: EnumPartnerWebhookStatus.GIVEN_UP, givenUpAt: { gte: since } },
      }),
      this.prisma.partnerWebhookMessage.findMany({
        where: { partnerId, status: EnumPartnerWebhookStatus.GIVEN_UP, givenUpAt: { gte: since } },
        orderBy: [{ givenUpAt: 'desc' }, { id: 'desc' }],
        take,
      }),
    ])
    return { lastDeliveredAt: lastDelivered._max.deliveredAt, waitingCount, givenUpCount, givenUp }
  }

  // AC-12: an order's messages, in sequence.
  async findForDelivery(deliveryId: string): Promise<PartnerWebhookMessage[]> {
    return this.prisma.partnerWebhookMessage.findMany({ where: { deliveryId }, orderBy: { sequence: 'asc' } })
  }

  // AC-13: a given up message of this restaurant waits again, due at once, with fresh tries. False when it was not
  // given up (or no longer is) when the write ran.
  async resend(id: string, partnerId: string, adminUserId: string, now: Date): Promise<boolean> {
    const { count } = await this.prisma.partnerWebhookMessage.updateMany({
      where: { id, partnerId, status: EnumPartnerWebhookStatus.GIVEN_UP },
      data: {
        status: EnumPartnerWebhookStatus.WAITING,
        tries: 0,
        nextTryAt: now,
        givenUpAt: null,
        resentAt: now,
        resentByUserId: adminUserId,
      },
    })
    return count === 1
  }

  // AC-14: an order's rows go together, once every one of them is past its cut off; an order with a waiting row
  // keeps all of them. Returns how many rows went.
  async deleteOld(deliveredBefore: Date, givenUpBefore: Date): Promise<number> {
    return this.prisma.$executeRaw`
      DELETE FROM "PartnerWebhookMessage"
      WHERE ${this.ofOldOrders(deliveredBefore, givenUpBefore)}
    `
  }

  // What deleteOld would delete now, changing nothing: for the dry run (scripts/privacyRetentionDryRun.ts).
  async countOld(deliveredBefore: Date, givenUpBefore: Date): Promise<OldWebhookMessages> {
    // `::int`: Postgres counts in bigint, which Prisma would hand over as a BigInt, not a number.
    const [counts] = await this.prisma.$queryRaw<OldWebhookMessages[]>`
      SELECT COUNT(*)::int AS "messages", COUNT(DISTINCT "deliveryId")::int AS "orders"
      FROM "PartnerWebhookMessage"
      WHERE ${this.ofOldOrders(deliveredBefore, givenUpBefore)}
    `
    // A count always answers one row; the zeros only tell TypeScript so.
    return counts ?? { messages: 0, orders: 0 }
  }

  // `Prisma.sql` makes a piece of SQL to put inside a bigger query, its values still sent apart from the text. The
  // delete and the count share this one, so they can't come to mean different messages.
  private ofOldOrders(deliveredBefore: Date, givenUpBefore: Date): Prisma.Sql {
    return Prisma.sql`"deliveryId" IN (
        SELECT "deliveryId" FROM "PartnerWebhookMessage"
        GROUP BY "deliveryId"
        HAVING bool_and(
          ("status" = 'DELIVERED' AND "deliveredAt" < ${deliveredBefore})
          OR ("status" = 'GIVEN_UP' AND "givenUpAt" < ${givenUpBefore})
        )
      )`
  }
}

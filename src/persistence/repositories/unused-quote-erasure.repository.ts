import { Injectable } from '@nestjs/common'
import { Prisma } from '@prisma/types'
import { PrismaService } from '../../services/prisma/prisma.service'
import { EntityRepository } from '../EntityRepository'

// Spec 0078 (AC-6): a quote nobody ordered from holds a customer's address, and sometimes a name and a phone.
@Injectable()
export class UnusedQuoteErasureRepository extends EntityRepository {
  constructor(prisma: PrismaService) {
    super(prisma)
  }

  // Deletes the next batch of quotes made before the cutoff that no delivery uses, and answers how many went.
  //
  // The order is a safety rule, because deleting a quote deletes the delivery made from it:
  // 1. Lock the quotes. Saving a delivery needs its quote's row too, so one being saved right now finishes first, and a
  //    later one waits.
  // 2. Only then delete, and ask again in that same statement whether a delivery uses the quote. A delete alone would
  //    wait for the order being saved and then go on with what it had read before it, taking the order along.
  async deleteBatch(cutoff: Date, take: number): Promise<number> {
    return this.prisma.$transaction(async (tx) => {
      const quotes = await tx.$queryRaw<{ id: string }[]>`
        SELECT "DeliveryQuote"."id" FROM "DeliveryQuote"
        WHERE ${this.unusedBefore(cutoff)}
        ORDER BY "DeliveryQuote"."id" LIMIT ${take}
        FOR UPDATE OF "DeliveryQuote"
      `
      if (quotes.length === 0) return 0
      // `Prisma.join` writes the ids as one list of values, each sent apart from the SQL text.
      return tx.$executeRaw`
        DELETE FROM "DeliveryQuote"
        WHERE "DeliveryQuote"."id" IN (${Prisma.join(quotes.map((quote) => quote.id))}) AND ${this.unusedBefore(cutoff)}
      `
    })
  }

  async countDue(cutoff: Date): Promise<number> {
    const [row] = await this.prisma.$queryRaw<{ count: number }[]>`
      SELECT COUNT(*)::int AS "count" FROM "DeliveryQuote" WHERE ${this.unusedBefore(cutoff)}
    `
    return row?.count ?? 0
  }

  // Used means a delivery holds the quote's id in `deliveryQuoteId`. The quote's own `deliveryId` column is never
  // written, so it would call every quote unused.
  private unusedBefore(cutoff: Date): Prisma.Sql {
    return Prisma.sql`"DeliveryQuote"."createdAt" < ${cutoff}
      AND NOT EXISTS (SELECT 1 FROM "Delivery" WHERE "Delivery"."deliveryQuoteId" = "DeliveryQuote"."id")`
  }
}

import { Injectable } from '@nestjs/common'
import { Prisma, SavedCustomer } from '@prisma/types'

import { foldSearchText } from '../../rest-api/common/search-fold'
import { PrismaService } from '../../services/prisma/prisma.service'
import { EntityRepository } from '../EntityRepository'

// What a restaurant can set on a saved customer (spec 0005). Already checked and normalised by
// SavedCustomerDomainService: the phone is E.164, empty optional texts are null.
export type SavedCustomerFields = {
  name: string
  phone: string
  notes: string | null
  addressLine1: string
  addressLine2: string | null
  floor: string | null
  doorbell: string | null
  city: string
  zipCode: string | null
  latitude: number
  longitude: number
  formattedAddress: string | null
}

// Every query here is scoped to one restaurant (`partnerId` in the WHERE), so a restaurant can
// never read or change another's customers: a miss looks exactly like an unknown id (AC-5).
@Injectable()
export class SavedCustomerRepository extends EntityRepository {
  constructor(prisma: PrismaService) {
    super(prisma)
  }

  // A page of the restaurant's customers, newest first by the day each was last used, or added when no
  // order has used it yet: a customer just added starts at the top and sinks like any other (row 245).
  // `search` matches the name anywhere, whatever its accents and capitals (row 366), or, when it holds 2 or more digits, the
  // phone's digits. The list page and the order form's search both come here.
  async list(
    partnerId: string,
    search: string | null,
    page: number,
    perPage: number
  ): Promise<{ items: SavedCustomer[]; total: number }> {
    // Row 245: Prisma's orderBy cannot sort on COALESCE, so this one query is written in SQL.
    // `Prisma.sql` builds a piece of SQL whose ${...} values are sent as parameters, never pasted in,
    // so a search can never change the query. `Prisma.empty` is a piece with nothing in it.
    let searchSql = Prisma.empty
    if (search !== null) {
      const digits = search.replace(/\D/g, '')
      // Wildcards are escaped (escapeLikePattern), or a search for "%" would list everyone. A stored
      // phone is "+" and digits only, so its digits contain the typed ones exactly when the phone
      // contains them. A search with fewer than 2 digits never matches by phone.
      // Row 366: `oc_search_fold` (spec 0025) and `foldSearchText` drop accents and capitals by the same rule, so
      // "ιωαννα" and "ΙΩΑΝΝΑ" both find "Ιωάννα". `foldSearchText` also makes several spaces one, so the stored name
      // gets the same (`\\s+` is any run of spaces).
      const byName = Prisma.sql`oc_search_fold(regexp_replace("name", '\\s+', ' ', 'g')) LIKE ${
        '%' + escapeLikePattern(foldSearchText(search)) + '%'
      }`
      searchSql =
        digits.length >= 2
          ? Prisma.sql`AND (${byName} OR "phone" LIKE ${'%' + digits + '%'})`
          : Prisma.sql`AND ${byName}`
    }
    const where = Prisma.sql`WHERE "partnerId" = ${partnerId} ${searchSql}`

    // `$transaction([...])` with a list runs both reads in one transaction, so the count and the
    // page agree with each other. COALESCE takes the first value that is not null. `id` breaks
    // ties, so paging never shows a customer twice or skips one.
    const [items, counted] = await this.prisma.$transaction([
      this.prisma.$queryRaw<SavedCustomer[]>`
        SELECT * FROM "SavedCustomer" ${where}
        ORDER BY COALESCE("lastUsedAt", "createdAt") DESC, "id" DESC
        LIMIT ${perPage} OFFSET ${(page - 1) * perPage}`,
      // count(*) is a bigint in PostgreSQL; ::int makes it a plain number.
      this.prisma.$queryRaw<{ total: number }[]>`SELECT count(*)::int AS total FROM "SavedCustomer" ${where}`,
    ])
    return { items, total: counted[0]?.total ?? 0 }
  }

  async findOwned(partnerId: string, id: string): Promise<SavedCustomer | null> {
    return this.prisma.savedCustomer.findFirst({ where: { id, partnerId } })
  }

  async findIdByPhone(partnerId: string, phone: string): Promise<string | null> {
    // `partnerId_phone` is the name Prisma gives the compound unique (partnerId, phone).
    const found = await this.prisma.savedCustomer.findUnique({
      where: { partnerId_phone: { partnerId, phone } },
      select: { id: true },
    })
    return found?.id ?? null
  }

  // Spec 0016: the customer a delivery was for, by the restaurant and the customer's phone (E.164).
  async findByPhone(partnerId: string, phone: string): Promise<SavedCustomer | null> {
    return this.prisma.savedCustomer.findUnique({ where: { partnerId_phone: { partnerId, phone } } })
  }

  // Spec 0016: moves only the map point, and only if it is still exactly the point read (`from`), so
  // a restaurant's edit made in between always wins. lastUsedAt is not touched. False on a miss.
  async movePointIfUnchanged(
    partnerId: string,
    id: string,
    from: { latitude: number; longitude: number },
    to: { latitude: number; longitude: number }
  ): Promise<boolean> {
    const result = await this.prisma.savedCustomer.updateMany({
      where: { id, partnerId, latitude: from.latitude, longitude: from.longitude },
      // Row 99: the restaurant sees that a rider moved it, and when.
      data: { latitude: to.latitude, longitude: to.longitude, pinMovedByRiderAt: new Date() },
    })
    return result.count === 1
  }

  // A new customer. Throws Prisma's unique error (P2002) when the restaurant already has this phone.
  // Row 245: it counts as used only when an order made it (`markUsed`); one added by hand is never used.
  async create(partnerId: string, fields: SavedCustomerFields, markUsed: boolean): Promise<SavedCustomer> {
    return this.prisma.savedCustomer.create({ data: { ...fields, partnerId, lastUsedAt: firstUse(markUsed) } })
  }

  // Saves a customer from an order: a new one, or the one with this phone updated (AC-1, AC-4).
  // Prisma runs the upsert as one INSERT ... ON CONFLICT ("partnerId","phone") DO UPDATE (checked on
  // 2026-10-26 with query logging), so two orders saving the same new phone at once end as one
  // customer, and both succeed.
  async upsertByPhone(
    partnerId: string,
    fields: SavedCustomerFields,
    markUsed: boolean
  ): Promise<{ customer: SavedCustomer; created: boolean }> {
    return this.prisma.$transaction(async (tx) => {
      // Only to answer `created`. In a race both callers can read "none" and both report created;
      // the table still ends with one row.
      const existing = await tx.savedCustomer.findUnique({
        where: { partnerId_phone: { partnerId, phone: fields.phone } },
        select: { id: true },
      })
      // Row 99: an order's save never clears pinMovedByRiderAt (decision 99.1, amended): its form may
      // hold the point from before the rider's move, so only a deliberate edit (`update`) clears it.
      const saved = await tx.savedCustomer.upsert({
        where: { partnerId_phone: { partnerId, phone: fields.phone } },
        create: { ...fields, partnerId, lastUsedAt: firstUse(markUsed) },
        update: fields,
      })
      // A customer created just now got its last used time in the insert, so only an existing one is touched.
      const customer = markUsed && existing !== null ? await markUsedInTransaction(tx, partnerId, saved.id) : saved
      return { customer: customer ?? saved, created: existing === null }
    })
  }

  // Changes the fields given (undefined = leave as is). Null when the id is not this restaurant's.
  // Throws Prisma's unique error (P2002) when the new phone is another customer's.
  async update(
    partnerId: string,
    id: string,
    fields: Partial<SavedCustomerFields>,
    markUsed: boolean
  ): Promise<SavedCustomer | null> {
    return this.prisma.$transaction(async (tx) => {
      if (Object.keys(fields).length > 0) {
        // Row 99: markUsed means an order is saving this customer, and an order never clears the
        // rider's mark (its form may be stale); a deliberate edit (markUsed false) that moves the point does.
        const clearMark = markUsed ? {} : clearRiderMoveIfPointChanged(await pointBefore(tx, { id, partnerId }), fields)
        // updateMany, not update: it takes a non-unique WHERE, so ownership is part of the write.
        const { count } = await tx.savedCustomer.updateMany({
          where: { id, partnerId },
          data: { ...fields, ...clearMark },
        })
        if (count === 0) {
          return null
        }
      } else {
        // Nothing to change (only markUsed was sent): Prisma would run no UPDATE and report 0 rows,
        // which would read as "not yours". Check the customer is this restaurant's instead.
        const owned = await tx.savedCustomer.findFirst({ where: { id, partnerId }, select: { id: true } })
        if (!owned) {
          return null
        }
      }
      if (markUsed) {
        return markUsedInTransaction(tx, partnerId, id)
      }
      return tx.savedCustomer.findFirst({ where: { id, partnerId } })
    })
  }

  // An order used this customer. False when the id is not this restaurant's.
  async markUsed(partnerId: string, id: string): Promise<boolean> {
    const changed = await this.prisma.$executeRaw`
      UPDATE "SavedCustomer"
      SET "lastUsedAt" = GREATEST("lastUsedAt", now() AT TIME ZONE 'UTC')
      WHERE "id" = ${id} AND "partnerId" = ${partnerId}`
    return changed > 0
  }

  // A real delete: the row holds the address too, so nothing about the customer is left (AC-2).
  // Past deliveries keep their own copy and are not touched. False when the id is not this restaurant's.
  async delete(partnerId: string, id: string): Promise<boolean> {
    const { count } = await this.prisma.savedCustomer.deleteMany({ where: { id, partnerId } })
    return count > 0
  }

  // The retention rule (AC-7): deletes every customer nobody has ordered for in `months` months, in
  // one statement, so a customer used while it runs is judged on its new date and survives.
  // Row 245: a customer never used (lastUsedAt null) is judged on the day it was added, so it is kept
  // exactly as long as one used on that day. COALESCE takes the first value that is not null.
  async deleteUnusedForMonths(months: number): Promise<number> {
    return this.prisma.$executeRaw`
      DELETE FROM "SavedCustomer"
      WHERE COALESCE("lastUsedAt", "createdAt") < (now() AT TIME ZONE 'UTC') - make_interval(months => ${months}::int)`
  }
}

// `lastUsedAt` only ever moves forward (GREATEST), even if two writes land out of order. PostgreSQL's
// GREATEST skips nulls, so a customer never used before gets now.
// The column is a timestamp without time zone holding UTC, as Prisma writes it, hence AT TIME ZONE.
// Returns the row as it now is, or null if it is not this restaurant's.
async function markUsedInTransaction(
  tx: Prisma.TransactionClient,
  partnerId: string,
  id: string
): Promise<SavedCustomer | null> {
  await tx.$executeRaw`
    UPDATE "SavedCustomer"
    SET "lastUsedAt" = GREATEST("lastUsedAt", now() AT TIME ZONE 'UTC')
    WHERE "id" = ${id} AND "partnerId" = ${partnerId}`
  return tx.savedCustomer.findFirst({ where: { id, partnerId } })
}

// Row 245: the last used time a new customer starts with: now when an order made it, else null
// (never used).
function firstUse(markUsed: boolean): Date | null {
  return markUsed ? new Date() : null
}

// Makes `%`, `_` and `\` match themselves in a LIKE pattern (backslash is PostgreSQL's default
// escape character). Exported for the tests.
export function escapeLikePattern(text: string): string {
  return text.replace(/[\\%_]/g, (character) => `\\${character}`)
}

// Row 99: the point a saved customer had before a restaurant's write, or null when it is new.
async function pointBefore(
  tx: Prisma.TransactionClient,
  where: Prisma.SavedCustomerWhereUniqueInput
): Promise<{ latitude: number; longitude: number } | null> {
  return tx.savedCustomer.findUnique({ where, select: { latitude: true, longitude: true } })
}

// Row 99: a restaurant (or a representative in admin) that deliberately sets a different point has
// dealt with the rider's move, so its mark goes. Saving the same point again keeps it.
// Exact comparison on purpose: the Customers dialog sends the stored point back as JSON doubles,
// which round trip byte for byte, so an edit of only the name or floor never reads as a move.
function clearRiderMoveIfPointChanged(
  before: { latitude: number; longitude: number } | null,
  fields: Partial<{ latitude: number; longitude: number }>
): { pinMovedByRiderAt?: null } {
  if (!before) return {}
  const latitude = fields.latitude ?? before.latitude
  const longitude = fields.longitude ?? before.longitude
  return latitude !== before.latitude || longitude !== before.longitude ? { pinMovedByRiderAt: null } : {}
}

import { Injectable } from '@nestjs/common'
import { DeliveryEvent, Prisma } from '@prisma/types'
import { ADMIN_CODE_PATTERN, PICKUP_ADDRESS_COLUMNS } from 'src/domains/privacy/cleaned-copy'
import { EventMessageParams } from 'src/shared-types/event-messages'
import { PrismaService } from '../../services/prisma/prisma.service'
import { EntityRepository } from '../EntityRepository'

// One column as the database describes it.
export interface ColumnInfo {
  table: string
  column: string
  // information_schema's name for its type: 'text', 'character varying', 'ARRAY', 'jsonb', 'double precision', ...
  dataType: string
  nullable: boolean
}

export type EventToClean = Pick<DeliveryEvent, 'id' | 'messageCode' | 'message'> & {
  messageParams: EventMessageParams | null
}

// An address of a person, written the usual ways. Only its count per column is ever read, never the value.
const EMAIL_PATTERN = '[a-z0-9._%+-]+@[a-z0-9.-]+\\.[a-z]{2,}'

// The folded search copy, worked out the way the database's triggers do it (migration 20261103060000_add_search_fold).
// A copy that differs from this still holds an old name or phone. If a later migration changes a trigger, the check
// fails here until this is changed too.
const REFOLDED: Record<string, Prisma.Sql> = {
  Delivery: Prisma.sql`oc_search_fold("orderReference") || E'\\n' || oc_search_fold("dropoffName") || E'\\n' || oc_search_fold("pickupBusinessName")`,
  Courier: Prisma.sql`oc_search_fold("firstName") || E'\\n' || oc_search_fold("lastName") || E'\\n' || oc_search_fold("phoneNumber") || E'\\n' || oc_search_digits("phoneNumber")`,
}

// A table or column name, quoted for SQL. The names come from the register and the database's own list, and are
// checked here as well, since they can't be sent as values.
function ident(name: string): Prisma.Sql {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`Not a plain name: ${name}`)
  return Prisma.raw(`"${name}"`)
}

// What a cleared column holds: null where it may, else the empty value of its type.
function emptyValueOf(column: ColumnInfo): Prisma.Sql {
  if (column.nullable) return Prisma.sql`NULL`
  if (column.dataType === 'text' || column.dataType === 'character varying') return Prisma.sql`''`
  if (column.dataType === 'ARRAY') return Prisma.sql`'{}'`
  throw new Error(`${column.table}.${column.column} can't be null and has no empty value (${column.dataType})`)
}

function isNumber(column: ColumnInfo): boolean {
  return ['double precision', 'real', 'numeric'].includes(column.dataType)
}

function pickupAddressIds(): Prisma.Sql {
  const selects = PICKUP_ADDRESS_COLUMNS.map(
    ([table, column]) => Prisma.sql`SELECT ${ident(column)} FROM ${ident(table)} WHERE ${ident(column)} IS NOT NULL`
  )
  return Prisma.join(selects, ' UNION ')
}

// Spec 0078 (AC-27): the writes and the checks of the cleaned copy. It is only ever run on a restored throwaway
// database (CleanedCopyService refuses any other). Nothing here reads a personal value back out, only counts and ids.
@Injectable()
export class CleanedCopyRepository extends EntityRepository {
  constructor(prisma: PrismaService) {
    super(prisma)
  }

  async databaseName(): Promise<string> {
    const [row] = await this.prisma.$queryRaw<{ name: string }[]>`SELECT current_database() AS "name"`
    return row?.name ?? ''
  }

  // Every column of every table, except Prisma's own record of its migrations.
  async columns(): Promise<ColumnInfo[]> {
    const rows = await this.prisma.$queryRaw<{ table: string; column: string; dataType: string; nullable: string }[]>`
      SELECT c.table_name AS "table", c.column_name AS "column", c.data_type AS "dataType", c.is_nullable AS "nullable"
      FROM information_schema.columns c
      JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name
      WHERE c.table_schema = 'public' AND t.table_type = 'BASE TABLE' AND c.table_name <> '_prisma_migrations'
      ORDER BY c.table_name, c.ordinal_position
    `
    return rows.map((row) => ({ ...row, nullable: row.nullable === 'YES' }))
  }

  // ---- The writes ----

  async deleteRows(table: string): Promise<number> {
    return this.prisma.$executeRaw`DELETE FROM ${ident(table)}`
  }

  // Every row with something left in these columns: they are emptied and the erased marker is set where it is empty.
  async clear(table: string, columns: ColumnInfo[], marker: string | undefined): Promise<number> {
    const sets = columns.map((column) => Prisma.sql`${ident(column.column)} = ${emptyValueOf(column)}`)
    const left = columns.map((column) => Prisma.sql`${ident(column.column)} IS DISTINCT FROM ${emptyValueOf(column)}`)
    if (marker) {
      sets.push(Prisma.sql`${ident(marker)} = COALESCE(${ident(marker)}, now())`)
      left.push(Prisma.sql`${ident(marker)} IS NULL`)
    }
    return this.prisma.$executeRaw`
      UPDATE ${ident(table)} SET ${Prisma.join(sets, ', ')} WHERE ${Prisma.join(left, ' OR ')}
    `
  }

  // Every address that is not a restaurant's pickup keeps only its neighbourhood: the text goes, the point is rounded.
  async makeAreaOnly(columns: ColumnInfo[]): Promise<number> {
    const sets = columns.map((column) =>
      isNumber(column)
        ? Prisma.sql`${ident(column.column)} = round(${ident(column.column)}::numeric, 2)::double precision`
        : Prisma.sql`${ident(column.column)} = ${emptyValueOf(column)}`
    )
    return this.prisma.$executeRaw`
      UPDATE "Location" SET ${Prisma.join(sets, ', ')}, "isAreaOnly" = true
      WHERE "id" NOT IN (${pickupAddressIds()}) AND (${this.addressLeft(columns)})
    `
  }

  async findFormerRiders(): Promise<{ id: string; firstName: string; lastName: string }[]> {
    return this.prisma.courier.findMany({
      where: { deactivatedAt: { not: null } },
      select: { id: true, firstName: true, lastName: true },
      orderBy: { id: 'asc' },
    })
  }

  async renameRider(id: string, firstName: string): Promise<void> {
    await this.prisma.courier.update({ where: { id }, data: { firstName, lastName: '' } })
  }

  // The admin names or logins in this column that are not a code yet.
  async findAdminLabels(table: string, column: string): Promise<string[]> {
    const rows = await this.prisma.$queryRaw<{ label: string }[]>`
      SELECT DISTINCT ${ident(column)} AS "label" FROM ${ident(table)}
      WHERE ${ident(column)} IS NOT NULL AND ${ident(column)} !~ ${ADMIN_CODE_PATTERN}
    `
    return rows.map((row) => row.label)
  }

  async replaceAdminLabel(table: string, column: string, label: string, code: string): Promise<number> {
    return this.prisma.$executeRaw`UPDATE ${ident(table)} SET ${ident(column)} = ${code} WHERE ${ident(
      column
    )} = ${label}`
  }

  // The next events still holding a note, a door, an admin's name, or a sentence with no code, by id after `afterId`.
  async findEventsToClean(afterId: string | null, take: number): Promise<EventToClean[]> {
    return this.prisma.$queryRaw<EventToClean[]>`
      SELECT "id", "messageCode", "messageParams", "message" FROM "DeliveryEvent"
      WHERE (${this.eventTextLeft()}) ${afterId ? Prisma.sql`AND "id" > ${afterId}` : Prisma.empty}
      ORDER BY "id" LIMIT ${take}
    `
  }

  async updateEventText(id: string, messageParams: EventMessageParams | null, message: string): Promise<void> {
    await this.prisma.deliveryEvent.update({
      where: { id },
      data: { messageParams: messageParams ?? Prisma.DbNull, message },
    })
  }

  // ---- The checks: each answers how many rows still hold something they should not ----

  async countRows(table: string): Promise<number> {
    return this.count(Prisma.sql`SELECT COUNT(*)::int AS "count" FROM ${ident(table)}`)
  }

  async countNotCleared(table: string, column: ColumnInfo): Promise<number> {
    return this.count(Prisma.sql`
      SELECT COUNT(*)::int AS "count" FROM ${ident(table)} WHERE ${ident(
      column.column
    )} IS DISTINCT FROM ${emptyValueOf(column)}
    `)
  }

  async countMarkerMissing(table: string, marker: string): Promise<number> {
    return this.count(Prisma.sql`SELECT COUNT(*)::int AS "count" FROM ${ident(table)} WHERE ${ident(marker)} IS NULL`)
  }

  async countAddressesLeft(columns: ColumnInfo[]): Promise<number> {
    return this.count(Prisma.sql`
      SELECT COUNT(*)::int AS "count" FROM "Location"
      WHERE "id" NOT IN (${pickupAddressIds()}) AND (${this.addressLeft(columns)} OR NOT "isAreaOnly")
    `)
  }

  async countNotAdminCode(table: string, column: string): Promise<number> {
    return this.count(Prisma.sql`
      SELECT COUNT(*)::int AS "count" FROM ${ident(table)}
      WHERE ${ident(column)} IS NOT NULL AND ${ident(column)} !~ ${ADMIN_CODE_PATTERN}
    `)
  }

  async countEventTextLeft(): Promise<number> {
    return this.count(Prisma.sql`SELECT COUNT(*)::int AS "count" FROM "DeliveryEvent" WHERE ${this.eventTextLeft()}`)
  }

  // Answers null for a table whose fold this code does not know: the caller refuses it.
  async countNotRefolded(table: string, column: string): Promise<number | null> {
    const fold = REFOLDED[table]
    if (!fold) return null
    return this.count(Prisma.sql`
      SELECT COUNT(*)::int AS "count" FROM ${ident(table)} WHERE ${ident(column)} IS DISTINCT FROM (${fold})
    `)
  }

  async countEmails(table: string, column: string): Promise<number> {
    return this.count(Prisma.sql`
      SELECT COUNT(*)::int AS "count" FROM ${ident(table)} WHERE ${ident(column)}::text ~* ${EMAIL_PATTERN}
    `)
  }

  private async count(query: Prisma.Sql): Promise<number> {
    const [row] = await this.prisma.$queryRaw<{ count: number }[]>(query)
    return row?.count ?? 0
  }

  // A Location row still holding a door: any text left, or a point not yet rounded.
  private addressLeft(columns: ColumnInfo[]): Prisma.Sql {
    const left = columns.map((column) =>
      isNumber(column)
        ? Prisma.sql`${ident(column.column)} IS DISTINCT FROM round(${ident(
            column.column
          )}::numeric, 2)::double precision`
        : Prisma.sql`${ident(column.column)} IS DISTINCT FROM ${emptyValueOf(column)}`
    )
    return Prisma.join(left, ' OR ')
  }

  // `->>` reads one value of a Json column as text. An event with no code is from before spec 0054 and has only its
  // English sentence.
  private eventTextLeft(): Prisma.Sql {
    return Prisma.sql`
      ("messageCode" IS NULL AND COALESCE("message", '') <> '')
      OR ("messageCode" IS NOT NULL AND (
        COALESCE("messageParams"->>'note', '') <> ''
        OR COALESCE("messageParams"->>'from', '') <> ''
        OR COALESCE("messageParams"->>'to', '') <> ''
        OR ("messageParams"->>'admin' IS NOT NULL AND "messageParams"->>'admin' !~ ${ADMIN_CODE_PATTERN})
      ))
    `
  }
}

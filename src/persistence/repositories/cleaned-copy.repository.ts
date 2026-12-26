import { Injectable } from '@nestjs/common'
import { DeliveryEvent, Prisma } from '@prisma/types'
import { ADMIN_CODE_PATTERN, PICKUP_ADDRESS_COLUMNS, WHO_CANCELLED_CODES } from 'src/domains/privacy/cleaned-copy'
import { SEARCHED_SETTINGS, StoredSetting } from 'src/domains/privacy/kept-settings'
import {
  CUSTOMER_SOURCES,
  CustomerRow,
  EMAIL_PATTERN,
  GREEK_MOBILE_PATTERN,
  KeptText,
} from 'src/domains/privacy/kept-text'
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

// False for a column that can't be null and whose type has no empty value here: it can't be cleared.
export function hasEmptyValue({ nullable, dataType }: ColumnInfo): boolean {
  return nullable || ['text', 'character varying', 'ARRAY'].includes(dataType)
}

// What a cleared column holds: null where it may, else the empty value of its type.
function emptyValueOf(column: ColumnInfo): Prisma.Sql {
  if (column.nullable) return Prisma.sql`NULL`
  if (column.dataType === 'text' || column.dataType === 'character varying') return Prisma.sql`''`
  if (column.dataType === 'ARRAY') return Prisma.sql`'{}'`
  throw new Error(`${column.table}.${column.column} can't be null and has no empty value (${column.dataType})`)
}

// A point's numbers: rounded, never emptied.
export function isNumber(column: ColumnInfo): boolean {
  return ['double precision', 'real', 'numeric'].includes(column.dataType)
}

function pickupAddressIds(): Prisma.Sql {
  const selects = PICKUP_ADDRESS_COLUMNS.map(
    ([table, column]) => Prisma.sql`SELECT ${ident(column)} FROM ${ident(table)} WHERE ${ident(column)} IS NOT NULL`
  )
  return Prisma.join(selects, ' UNION ')
}

// How long one whole run may take (spec 0116). Prisma's own limit is 5 seconds, far too short for a real copy.
// Change it, and the words "one hour" must change too: in CleanedCopyService.make and at the head of the script.
export const CLEANING_TIME_LIMIT_MS = 60 * 60 * 1000

// Spec 0078 (AC-27): the writes and the checks of the cleaned copy. It is only ever run on a restored throwaway
// database (CleanedCopyService refuses any other). Names, labels and texts are read into memory to be cleaned or searched
// for; nothing here logs one, and the service reports counts, column names and ids only.
@Injectable()
export class CleanedCopyRepository extends EntityRepository {
  constructor(prisma: PrismaService) {
    super(prisma)
  }

  // Runs all of `work` in one transaction: everything it writes is saved together at its end, or nothing is. `work` must use
  // the repository it is given and never this one, which would write outside the transaction.
  // `<T>` stands for whatever type `work` answers, so this answers the same type.
  async allOrNothing<T>(work: (repository: CleanedCopyRepository) => Promise<T>): Promise<T> {
    return this.prisma.$transaction(
      // `as` tells TypeScript to trust us about a type. A transaction has everything this class uses but `$transaction`
      // itself, so never call allOrNothing on the inner repository.
      (tx) => work(new CleanedCopyRepository(tx as PrismaService)),
      { timeout: CLEANING_TIME_LIMIT_MS }
    )
  }

  // An advisory lock is a named lock Postgres keeps for us, here until the transaction ends. "try" answers at once: false
  // when another run holds it. Two runs at once would have two secrets, so one text could end with two codes.
  // Ask it only on the repository allOrNothing gives: outside a transaction the lock ends at once and holds nothing.
  async takeRunLock(): Promise<boolean> {
    const [row] = await this.prisma.$queryRaw<{ taken: boolean }[]>`
      SELECT pg_try_advisory_xact_lock(hashtext('cleaned-copy')) AS "taken"
    `
    return row?.taken ?? false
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

  // ---- Asked while the database still knows its customers ----

  // Every customer name and phone the database still holds, from the sources it has.
  async findCustomers(sources: typeof CUSTOMER_SOURCES): Promise<CustomerRow[]> {
    if (sources.length === 0) return []
    const selects = sources.map(
      ({ table, name, phone }) =>
        Prisma.sql`SELECT ${name ? ident(name) : Prisma.sql`NULL`}::text AS "name", ${ident(
          phone
        )}::text AS "phone" FROM ${ident(table)}`
    )
    // UNION, not UNION ALL: each pair once.
    return this.prisma.$queryRaw<CustomerRow[]>(Prisma.join(selects, ' UNION '))
  }

  async findRestaurantNames(): Promise<string[]> {
    const rows = await this.prisma.$queryRaw<{ name: string }[]>`SELECT DISTINCT "name" FROM "Partner"`
    return rows.map((row) => row.name)
  }

  // The next rows of one kept text, by id after `afterId`, each with the name on its own delivery when it is a reference.
  async findKeptText(
    { table, column, param, onItsDelivery }: KeptText,
    afterId: string | null,
    take: number
  ): Promise<{ id: string; text: string; customer: string | null }[]> {
    const text = param ? Prisma.sql`${ident(column)}->>${param}` : ident(column)
    const customer = onItsDelivery ? Prisma.sql`"dropoffName"` : Prisma.sql`NULL::text`
    return this.prisma.$queryRaw`
      SELECT "id", ${text} AS "text", ${customer} AS "customer" FROM ${ident(table)}
      WHERE COALESCE(${text}, '') <> '' ${afterId ? Prisma.sql`AND "id" > ${afterId}` : Prisma.empty}
      ORDER BY "id" LIMIT ${take}
    `
  }

  // Every different text one column, or one value inside it, holds.
  async findDifferentTexts({ table, column, param }: KeptText): Promise<string[]> {
    const text = param ? Prisma.sql`${ident(column)}->>${param}` : ident(column)
    const rows = await this.prisma.$queryRaw<{ text: string }[]>`
      SELECT DISTINCT ${text} AS "text" FROM ${ident(table)} WHERE COALESCE(${text}, '') <> ''
    `
    return rows.map((row) => row.text)
  }

  // The settings whose texts and policy codes are searched (spec 0114): as they are now, and every old and new value in
  // their history. Few rows, so all at once. A value that was never there (a first save has no old one) is left out.
  async findSettings(): Promise<StoredSetting[]> {
    const keys = Prisma.join([...SEARCHED_SETTINGS])
    const now = await this.prisma.$queryRaw<{ key: string; value: string }[]>`
      SELECT "key", "value" FROM "Config" WHERE "key" IN (${keys}) ORDER BY "key"
    `
    const history = await this.prisma.$queryRaw<{ id: string; key: string; oldValue: unknown; newValue: unknown }[]>`
      SELECT "id", "key", "oldValue", "newValue" FROM "SettingChange" WHERE "key" IN (${keys}) ORDER BY "id"
    `
    return [
      ...now.map(({ key, value }): StoredSetting => ({ table: 'Config', id: key, key, column: 'value', value })),
      ...history.flatMap(({ id, key, oldValue, newValue }): StoredSetting[] => [
        { table: 'SettingChange', id, key, column: 'oldValue', value: oldValue },
        { table: 'SettingChange', id, key, column: 'newValue', value: newValue },
      ]),
    ].filter(({ value }) => value !== null)
  }

  // ---- The writes ----

  // One after the other. That all of them are saved or none is the work of the run's one transaction (allOrNothing).
  async replaceSettings(settings: readonly StoredSetting[]): Promise<void> {
    for (const { table, id, column, value } of settings) {
      if (table === 'Config') {
        await this.prisma.$executeRaw`UPDATE "Config" SET "value" = ${value} WHERE "key" = ${id}`
      } else {
        await this.prisma.$executeRaw`
          UPDATE "SettingChange" SET ${ident(column)} = ${JSON.stringify(value)}::jsonb WHERE "id" = ${id}
        `
      }
    }
  }

  // Every row holding exactly this text gets the same code. With a `param`, only that value inside the Json column changes:
  // `jsonb_set` is Postgres's function for it. It takes only `jsonb`, so a `json` column (ShiftSlotChange's) is read as
  // `jsonb` first, and Postgres turns the answer back as it saves it.
  async replaceKeptText({ table, column, param }: KeptText, text: string, code: string): Promise<number> {
    const name = ident(column)
    const current = param ? Prisma.sql`${name}->>${param}` : name
    const replaced = param
      ? Prisma.sql`jsonb_set(${name}::jsonb, ARRAY[${param}]::text[], to_jsonb(${code}::text))`
      : Prisma.sql`${code}`
    return this.prisma.$executeRaw`UPDATE ${ident(table)} SET ${name} = ${replaced} WHERE ${current} = ${text}`
  }

  // The events whose values hold exactly this text under `param`. Their sentence repeats it, so it is written again.
  async findEventsHolding(param: string, text: string): Promise<EventToClean[]> {
    return this.prisma.$queryRaw<EventToClean[]>`
      SELECT "id", "messageCode", "messageParams", "message" FROM "DeliveryEvent"
      WHERE "messageParams"->>${param} = ${text} ORDER BY "id"
    `
  }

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
  // An address with nothing left to take still gets the mark: countAddressesLeft asks for it too.
  async makeAreaOnly(columns: ColumnInfo[]): Promise<number> {
    const sets = columns.map((column) =>
      isNumber(column)
        ? Prisma.sql`${ident(column.column)} = round(${ident(column.column)}::numeric, 2)::double precision`
        : Prisma.sql`${ident(column.column)} = ${emptyValueOf(column)}`
    )
    return this.prisma.$executeRaw`
      UPDATE "Location" SET ${Prisma.join(sets, ', ')}, "isAreaOnly" = true
      WHERE "id" NOT IN (${pickupAddressIds()}) AND (${this.addressLeft(columns)} OR NOT "isAreaOnly")
    `
  }

  async findFormerRiders(): Promise<{ id: string; firstName: string; lastName: string }[]> {
    return this.prisma.courier.findMany({
      where: { deactivatedAt: { not: null } },
      select: { id: true, firstName: true, lastName: true },
      orderBy: { id: 'asc' },
    })
  }

  // Raw, like every write here: Prisma's own update would also move `updatedAt` and ask for columns an older backup lacks.
  async renameRider(id: string, firstName: string): Promise<void> {
    await this.prisma.$executeRaw`UPDATE "Courier" SET "firstName" = ${firstName}, "lastName" = '' WHERE "id" = ${id}`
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
    const params = messageParams ? Prisma.sql`${JSON.stringify(messageParams)}::jsonb` : Prisma.sql`NULL`
    await this.prisma.$executeRaw`
      UPDATE "DeliveryEvent" SET "messageParams" = ${params}, "message" = ${message} WHERE "id" = ${id}
    `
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

  async countMobiles(table: string, column: string): Promise<number> {
    return this.count(Prisma.sql`
      SELECT COUNT(*)::int AS "count" FROM ${ident(table)} WHERE ${ident(column)}::text ~ ${GREEK_MOBILE_PATTERN}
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
      (COALESCE("messageCode", '') = '' AND COALESCE("message", '') <> '')
      OR (COALESCE("messageCode", '') <> '' AND (
        COALESCE("messageParams"->>'note', '') <> ''
        OR ("messageCode" NOT IN (${Prisma.join(WHO_CANCELLED_CODES)}) AND (
          COALESCE("messageParams"->>'from', '') <> '' OR COALESCE("messageParams"->>'to', '') <> ''
        ))
        OR ("messageParams"->>'admin' IS NOT NULL AND "messageParams"->>'admin' !~ ${ADMIN_CODE_PATTERN})
      ))
    `
  }
}

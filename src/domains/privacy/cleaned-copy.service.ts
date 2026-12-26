import { Injectable } from '@nestjs/common'
import { Prisma } from '@prisma/types'
import { renderEventMessage } from 'src/localization/translate'
import {
  CleanedCopyRepository,
  ColumnInfo,
  hasEmptyValue,
  isNumber,
} from 'src/persistence/repositories/cleaned-copy.repository'
import {
  adminCode,
  CleanedCopyRule,
  cleanedEventText,
  columnsUnder,
  columnsWithoutRule,
  ERASED_MARKERS,
  formerRiderName,
  tablesUnder,
} from './cleaned-copy'
import {
  CUSTOMER_SOURCES,
  KEPT_TYPED_TEXT,
  KeptText,
  KnownCustomers,
  knownCustomers,
  namesACustomer,
  textCode,
} from './kept-text'
import { PERSONAL_DATA_REGISTER } from './personal-data-register'

// The cleaned copy is made only in a database whose name ends so: a restored throwaway, never the live one.
const CLEAN_COPY_SUFFIX = '_cleancopy'

// Kept whole on purpose, so the email and mobile scans leave them: the co-op's own settings and notices hold the co-op's own
// address, and PostGIS's table of map projections is not data. The notes and labels inside SettingChange are not left: the
// kept text rule (KEPT_TYPED_TEXT) searches them, replaces them and searches again (spec 0113).
const SCAN_SKIPPED = new Set(['Config', 'SettingChange', 'PrivacyNoticeVersion', 'spatial_ref_sys'])

const TEXT_TYPES = new Set(['text', 'character varying', 'jsonb', 'json', 'ARRAY'])

// Types that can't hold a written name or address. A type in neither list stops the command: it would be scanned by
// nobody. USER-DEFINED is this database's enums and PostGIS points; bytea is the photo of a door, always cleared.
const OTHER_TYPES = new Set([
  'USER-DEFINED',
  'bigint',
  'boolean',
  'bytea',
  'date',
  'double precision',
  'integer',
  'numeric',
  'real',
  'smallint',
  'timestamp with time zone',
  'timestamp without time zone',
])

// Columns the statements name themselves, so a backup without them can't be cleaned.
const NEEDED_COLUMNS = ['Location.isAreaOnly', 'Courier.deactivatedAt', 'DeliveryEvent.messageCode']

const EVENT_BATCH = 1000
const KEPT_TEXT_BATCH = 1000

// A reason the command refused before changing anything.
export class CleanedCopyRefused extends Error {}

export interface CleanedCopyReport {
  // What each step changed, by name, in rows.
  changed: { step: string; rows: number }[]
  // What the check found left, by column, in rows; for a kept text, in different texts. Empty means the copy is clean.
  left: { what: string; rows: number }[]
}

// Spec 0078 (AC-27): turns a restored throwaway database into the cleaned copy kept for 5 years, then checks its own
// result. The rules are in cleaned-copy.ts, column by column, following the personal data register. Running it twice
// changes nothing more. Reports counts and column names only, never a value.
@Injectable()
export class CleanedCopyService {
  constructor(private readonly repository: CleanedCopyRepository) {}

  async make(): Promise<CleanedCopyReport> {
    const columns = await this.refuseUnlessSafe()
    const customerText = await this.replaceCustomerText(columns)
    const changed = [...customerText.changed, ...(await this.clean(columns))]
    return { changed, left: [...customerText.left, ...(await this.check(columns))] }
  }

  // Everything that can stop the command is asked before the first write.
  private async refuseUnlessSafe(): Promise<Map<string, ColumnInfo>> {
    const name = await this.repository.databaseName()
    if (!name.endsWith(CLEAN_COPY_SUFFIX)) {
      throw new CleanedCopyRefused(
        `Refused: the database "${name}" does not end in ${CLEAN_COPY_SUFFIX}. Run this only on a restored throwaway copy.`
      )
    }
    refuseUnlessRulesMatch()
    const columns = await this.repository.columns()
    const notInRegister = columns.filter(({ table, column }) => !registerColumns(table).has(column)).map(nameOf)
    if (notInRegister.length > 0) {
      throw new CleanedCopyRefused(
        `Refused: this database has columns the personal data register does not list: ${notInRegister.join(', ')}. ` +
          'Run the version of the backend that made this backup, or list them first.'
      )
    }
    const byName = new Map(columns.map((column) => [nameOf(column), column]))
    const problems = [...missingColumns(byName), ...columnsItCannotClean(byName)]
    if (problems.length > 0) {
      throw new CleanedCopyRefused(`Refused: this database can't be cleaned. ${problems.join('. ')}.`)
    }
    return byName
  }

  // First of the writes, while the database still knows its customers: once their names are cleared, nothing could find
  // one in an order reference any more. Every text that names a customer becomes a code (textCode), then the search is
  // made again, as part of the copy's own check.
  private async replaceCustomerText(columns: Map<string, ColumnInfo>): Promise<CleanedCopyReport> {
    const has = (table: string, ...names: (string | undefined)[]) =>
      names.every((name) => name === undefined || columns.has(`${table}.${name}`))
    const sources = CUSTOMER_SOURCES.filter(({ table, name, phone }) => has(table, name, phone))
    const known = knownCustomers(await this.repository.findCustomers(sources))
    const restaurants = new Set(await this.repository.findRestaurantNames())
    const report: CleanedCopyReport = { changed: [], left: [] }
    for (const kept of KEPT_TYPED_TEXT.filter(({ table, column }) => has(table, column))) {
      const name = [kept.table, kept.column, kept.param].filter(Boolean).join('.')
      let rows = 0
      const stays = kept.restaurantNamesStay ? restaurants : new Set<string>()
      for (const text of await this.textsNamingACustomer(kept, known, stays)) rows += await this.replaceText(kept, text)
      report.changed.push({ step: `${name}: texts replaced by a code`, rows })
      const left = (await this.textsNamingACustomer(kept, known, stays)).size
      if (left > 0) report.left.push({ what: `${name}: a customer's name, a phone or an email`, rows: left })
    }
    return report
  }

  // The different texts of one column that name a customer, but for those in `stays`. Never logged.
  private async textsNamingACustomer(kept: KeptText, known: KnownCustomers, stays: Set<string>): Promise<Set<string>> {
    const found = new Set<string>()
    let afterId: string | null = null
    // "What findKeptText answers, once awaited": the type is read from the method, so it is never written twice.
    let batch: Awaited<ReturnType<CleanedCopyRepository['findKeptText']>>
    do {
      batch = await this.repository.findKeptText(kept, afterId, KEPT_TEXT_BATCH)
      for (const { id, text, customer } of batch) {
        afterId = id
        if (!stays.has(text) && namesACustomer(text, customer, known)) found.add(text)
      }
    } while (batch.length === KEPT_TEXT_BATCH)
    return found
  }

  // By text, not by row: a leg whose own customer was erased earlier still shares its order's reference.
  private async replaceText(kept: KeptText, text: string): Promise<number> {
    const code = textCode(text)
    // Only an event repeats its values in a sentence, which must then be written again.
    if (kept.table !== 'DeliveryEvent' || !kept.param) return this.repository.replaceKeptText(kept, text, code)
    const events = await this.repository.findEventsHolding(kept.param, text)
    for (const { id, messageCode, messageParams } of events) {
      const params = { ...messageParams, [kept.param]: code }
      await this.repository.updateEventText(
        id,
        params,
        messageCode ? renderEventMessage('en', messageCode, params) : ''
      )
    }
    return events.length
  }

  // Each step answers what it changed. The order matters only for the rows deleted first: nothing then clears them.
  private async clean(columns: Map<string, ColumnInfo>): Promise<CleanedCopyReport['changed']> {
    const repository = this.repository
    const changed: CleanedCopyReport['changed'] = []
    for (const table of tablesIn(columns, 'ROWS_DELETED')) {
      changed.push({ step: `${table}: rows deleted`, rows: await repository.deleteRows(table) })
    }
    for (const table of tablesIn(columns, 'CLEAR')) {
      const rows = await repository.clear(table, present(columns, table, 'CLEAR'), markerOf(columns, table))
      changed.push({ step: `${table}: cleared`, rows })
    }
    const address = present(columns, 'Location', 'AREA_ONLY')
    if (address.length > 0) changed.push({ step: 'Location: area only', rows: await repository.makeAreaOnly(address) })
    changed.push({ step: 'Courier: former riders renamed', rows: await this.renameFormerRiders() })
    for (const { table, column } of columnsIn(columns, 'ADMIN_CODE')) {
      changed.push({ step: `${table}.${column}: admin codes`, rows: await this.codeAdmins(table, column) })
    }
    changed.push({ step: 'DeliveryEvent: texts cleaned', rows: await this.cleanEvents() })
    return changed
  }

  private async renameFormerRiders(): Promise<number> {
    const riders = await this.repository.findFormerRiders()
    const named = riders.filter(stillNamed)
    for (const rider of named) await this.repository.renameRider(rider.id, formerRiderName(rider.id))
    return named.length
  }

  private async codeAdmins(table: string, column: string): Promise<number> {
    let rows = 0
    for (const label of await this.repository.findAdminLabels(table, column)) {
      rows += await this.repository.replaceAdminLabel(table, column, label, adminCode(label))
    }
    return rows
  }

  private async cleanEvents(): Promise<number> {
    let cleaned = 0
    let afterId: string | null = null
    let batch: Awaited<ReturnType<CleanedCopyRepository['findEventsToClean']>>
    do {
      batch = await this.repository.findEventsToClean(afterId, EVENT_BATCH)
      for (const event of batch) {
        afterId = event.id
        const text = cleanedEventText(event.messageCode, event.messageParams, event.message)
        if (!text) continue
        await this.repository.updateEventText(event.id, text.messageParams, text.message)
        cleaned++
      }
    } while (batch.length === EVENT_BATCH)
    return cleaned
  }

  // Asks every rule again, on every row, and scans every text column for an email address or a Greek mobile. One check at a time, in a
  // fixed order, so the report reads the same every run.
  private async check(columns: Map<string, ColumnInfo>): Promise<CleanedCopyReport['left']> {
    const checks = [
      ...rowsAndClearedChecks(this.repository, columns),
      ...peopleChecks(this.repository, columns),
      ...textChecks(this.repository, columns),
    ]
    const left: CleanedCopyReport['left'] = []
    for (const [what, rows] of checks) {
      const count = await rows()
      if (count === null || count > 0) left.push({ what, rows: count ?? 0 })
    }
    return left
  }
}

// What a check is called, and how many rows it finds still holding something. Null means a fold this code does not
// know, which counts as not clean.
type Check = [string, () => Promise<number | null>]

function rowsAndClearedChecks(repository: CleanedCopyRepository, columns: Map<string, ColumnInfo>): Check[] {
  const checks: Check[] = tablesIn(columns, 'ROWS_DELETED').map((table) => [
    `${table}: rows`,
    () => repository.countRows(table),
  ])
  for (const { table, info } of columnsIn(columns, 'CLEAR')) {
    checks.push([`${table}.${info.column}`, () => repository.countNotCleared(table, info)])
  }
  for (const table of tablesIn(columns, 'CLEAR')) {
    const marker = markerOf(columns, table)
    if (marker) checks.push([`${table}.${marker} empty`, () => repository.countMarkerMissing(table, marker)])
  }
  const address = present(columns, 'Location', 'AREA_ONLY')
  if (address.length > 0) {
    checks.push(['Location: addresses not area only', () => repository.countAddressesLeft(address)])
  }
  return checks
}

function peopleChecks(repository: CleanedCopyRepository, columns: Map<string, ColumnInfo>): Check[] {
  const checks: Check[] = [
    ['Courier: former riders still named', async () => (await repository.findFormerRiders()).filter(stillNamed).length],
  ]
  for (const { table, column } of columnsIn(columns, 'ADMIN_CODE')) {
    checks.push([`${table}.${column} not a code`, () => repository.countNotAdminCode(table, column)])
  }
  return checks
}

function textChecks(repository: CleanedCopyRepository, columns: Map<string, ColumnInfo>): Check[] {
  const checks: Check[] = [
    ['DeliveryEvent: notes, doors, admins or sentences left', () => repository.countEventTextLeft()],
  ]
  for (const { table, column } of columnsIn(columns, 'REFOLDED')) {
    checks.push([
      `${table}.${column} not refolded (or no known fold)`,
      () => repository.countNotRefolded(table, column),
    ])
  }
  for (const { table, column } of scanned(columns)) {
    checks.push([`${table}.${column}: an email address`, () => repository.countEmails(table, column)])
    checks.push([`${table}.${column}: a mobile number`, () => repository.countMobiles(table, column)])
  }
  return checks
}

// A former rider whose name is not the code yet.
function stillNamed(rider: { id: string; firstName: string; lastName: string }): boolean {
  return rider.firstName !== formerRiderName(rider.id) || rider.lastName !== ''
}

// The rules in cleaned-copy.ts against the register.
function refuseUnlessRulesMatch(): void {
  const { missing, unknown } = columnsWithoutRule()
  if (missing.length > 0 || unknown.length > 0) {
    throw new CleanedCopyRefused(
      `Refused: the cleaned copy rules do not match the personal data register. No rule: ${
        missing.join(', ') || 'none'
      }. ` + `A rule for no such column: ${unknown.join(', ') || 'none'}.`
    )
  }
}

function scanned(columns: Map<string, ColumnInfo>): ColumnInfo[] {
  return [...columns.values()].filter((column) => !SCAN_SKIPPED.has(column.table) && TEXT_TYPES.has(column.dataType))
}

function nameOf({ table, column }: ColumnInfo): string {
  return `${table}.${column}`
}

function missingColumns(columns: Map<string, ColumnInfo>): string[] {
  return NEEDED_COLUMNS.filter((name) => !columns.has(name)).map((name) => `It has no ${name}`)
}

// Found here instead of halfway through: a column with no empty value, and a type neither scan knows.
function columnsItCannotClean(columns: Map<string, ColumnInfo>): string[] {
  const cleared = columnsIn(columns, 'CLEAR').map(({ info }) => info)
  // A point's numbers are rounded, not emptied.
  const addresses = present(columns, 'Location', 'AREA_ONLY').filter((column) => !isNumber(column))
  const noEmptyValue = [...cleared, ...addresses].filter((column) => !hasEmptyValue(column))
  const unknownType = [...columns.values()].filter(
    ({ dataType }) => !TEXT_TYPES.has(dataType) && !OTHER_TYPES.has(dataType)
  )
  return [
    ...noEmptyValue.map((column) => `${nameOf(column)} can't be null and has no empty value (${column.dataType})`),
    ...unknownType.map((column) => `${nameOf(column)} has a type this command does not know (${column.dataType})`),
  ]
}

function registerColumns(table: string): Set<string> {
  const kinds = (PERSONAL_DATA_REGISTER as Record<string, Record<string, readonly string[]> | undefined>)[table] ?? {}
  return new Set(Object.values(kinds).flat())
}

// The tables with a column under this rule that this database really has (an older backup may lack a new column).
function tablesIn(columns: Map<string, ColumnInfo>, rule: CleanedCopyRule): Prisma.ModelName[] {
  return tablesUnder(rule).filter((table) => present(columns, table, rule).length > 0)
}

function present(columns: Map<string, ColumnInfo>, table: Prisma.ModelName, rule: CleanedCopyRule): ColumnInfo[] {
  return columnsUnder(table, rule).flatMap((column) => {
    const info = columns.get(`${table}.${column}`)
    return info ? [info] : []
  })
}

// Every column under this rule, across tables, that this database really has.
function columnsIn(
  columns: Map<string, ColumnInfo>,
  rule: CleanedCopyRule
): { table: Prisma.ModelName; column: string; info: ColumnInfo }[] {
  return tablesUnder(rule).flatMap((table) =>
    present(columns, table, rule).map((info) => ({ table, column: info.column, info }))
  )
}

function markerOf(columns: Map<string, ColumnInfo>, table: Prisma.ModelName): string | undefined {
  const marker = ERASED_MARKERS[table]
  return marker && columns.has(`${table}.${marker}`) ? marker : undefined
}

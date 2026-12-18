import { Injectable } from '@nestjs/common'
import { Prisma } from '@prisma/types'
import { CleanedCopyRepository, ColumnInfo } from 'src/persistence/repositories/cleaned-copy.repository'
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
import { PERSONAL_DATA_REGISTER } from './personal-data-register'

// The cleaned copy is made only in a database whose name ends so: a restored throwaway, never the live one.
const CLEAN_COPY_SUFFIX = '_cleancopy'

// Kept whole on purpose, so the email scan leaves them: the co-op's own settings and notices hold the co-op's own
// address, and PostGIS's table of map projections is not data.
const EMAIL_SCAN_SKIPPED = new Set(['Config', 'SettingChange', 'PrivacyNoticeVersion', 'spatial_ref_sys'])

const TEXT_TYPES = new Set(['text', 'character varying', 'jsonb', 'json', 'ARRAY'])

const EVENT_BATCH = 1000

// A reason the command refused before changing anything.
export class CleanedCopyRefused extends Error {}

export interface CleanedCopyReport {
  // What each step changed, by name, in rows.
  changed: { step: string; rows: number }[]
  // What the check found left, by column, in rows. Empty means the copy is clean.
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
    const changed = await this.clean(columns)
    return { changed, left: await this.check(columns) }
  }

  // Everything that can stop the command is asked before the first write.
  private async refuseUnlessSafe(): Promise<Map<string, ColumnInfo>> {
    const name = await this.repository.databaseName()
    if (!name.endsWith(CLEAN_COPY_SUFFIX)) {
      throw new CleanedCopyRefused(
        `Refused: the database "${name}" does not end in ${CLEAN_COPY_SUFFIX}. Run this only on a restored throwaway copy.`
      )
    }
    const { missing, unknown } = columnsWithoutRule()
    if (missing.length > 0 || unknown.length > 0) {
      throw new CleanedCopyRefused(
        `Refused: the cleaned copy rules do not match the personal data register. No rule: ${
          missing.join(', ') || 'none'
        }. ` + `A rule for no such column: ${unknown.join(', ') || 'none'}.`
      )
    }
    const columns = await this.repository.columns()
    const notInRegister = columns
      .filter(({ table, column }) => !registerColumns(table).has(column))
      .map(({ table, column }) => `${table}.${column}`)
    if (notInRegister.length > 0) {
      throw new CleanedCopyRefused(
        `Refused: this database has columns the personal data register does not list: ${notInRegister.join(', ')}. ` +
          'Run the version of the backend that made this backup, or list them first.'
      )
    }
    return new Map(columns.map((column) => [`${column.table}.${column.column}`, column]))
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

  // Asks every rule again, on every row, and scans every text column for an email address. One check at a time, in a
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
  for (const { table, column } of emailScanned(columns)) {
    checks.push([`${table}.${column}: an email address`, () => repository.countEmails(table, column)])
  }
  return checks
}

// A former rider whose name is not the code yet.
function stillNamed(rider: { id: string; firstName: string; lastName: string }): boolean {
  return rider.firstName !== formerRiderName(rider.id) || rider.lastName !== ''
}

function emailScanned(columns: Map<string, ColumnInfo>): ColumnInfo[] {
  return [...columns.values()].filter(
    (column) => !EMAIL_SCAN_SKIPPED.has(column.table) && TEXT_TYPES.has(column.dataType)
  )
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

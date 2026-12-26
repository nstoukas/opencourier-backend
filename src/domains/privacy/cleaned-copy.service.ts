import { Injectable } from '@nestjs/common'
import { Prisma } from '@prisma/types'
import { renderEventMessage } from 'src/localization/translate'
import {
  CLEANING_TIME_LIMIT_MS,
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
  CleanedSetting,
  cleanSetting,
  CODE_SETTINGS,
  POLICY_CODE_COLUMNS,
  policyCodesToReplace,
  StoredSetting,
  TEXT_SETTINGS,
} from './kept-settings'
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
import { newSecret } from './secret-code'

// The cleaned copy is made only in a database whose name ends so: a restored throwaway, never the live one.
const CLEAN_COPY_SUFFIX = '_cleancopy'

// Kept whole on purpose, so the email and mobile scans leave them: the co-op's own settings and notices hold the co-op's own
// address, and PostGIS's table of map projections is not data. Some texts inside the settings are searched by other rules,
// which replace them and search again: the notes and labels in SettingChange (KEPT_TYPED_TEXT, spec 0113), and in both
// Config and SettingChange the payout policies' names and codes and the chat replies (kept-settings.ts, spec 0114).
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

// The settings as they are now, then their history.
// `StoredSetting['table']` is the type of that one field, so the two names are written only once.
const SETTING_TABLES: readonly StoredSetting['table'][] = ['Config', 'SettingChange']

// What the report says of the texts and of the policy codes in the settings.
const SETTING_WORDS = {
  texts: { replaced: 'texts replaced by a code', left: "a customer's name, a phone or an email" },
  codes: {
    replaced: 'policy codes replaced',
    left: "a policy code with a customer's name, a phone or an email",
  },
}

const EVENT_BATCH = 1000
const KEPT_TEXT_BATCH = 1000

// A reason the command refused or stopped, in words for the person running it. Nothing was changed.
export class CleanedCopyRefused extends Error {}

// What every step of one run shares (spec 0116). `repository` is the one inside the run's transaction, so a step never uses
// `this.repository`. `secret` is the one its codes are made with: never save, print or send it to the database.
interface Run {
  repository: CleanedCopyRepository
  secret: Buffer
}

export interface CleanedCopyReport {
  // What each step changed, by name, in rows.
  changed: { step: string; rows: number }[]
  // What the check found left, by column, in rows; for a kept text or a policy code, in different ones. Empty means the copy is clean.
  left: { what: string; rows: number }[]
}

// Spec 0078 (AC-27): turns a restored throwaway database into the cleaned copy kept for 5 years, then checks its own
// result. The rules are in cleaned-copy.ts, column by column, following the personal data register. Running it twice
// changes nothing more. The whole run is one transaction (spec 0116): one that stops leaves the database as it was.
// Reports counts and column names only, never a value.
@Injectable()
export class CleanedCopyService {
  constructor(private readonly repository: CleanedCopyRepository) {}

  async make(): Promise<CleanedCopyReport> {
    const columns = await this.refuseUnlessSafe()
    const startedAt = Date.now()
    try {
      // The report comes back only after everything is saved, also when something was left.
      return await this.repository.allOrNothing((repository) => this.cleanAndCheck(repository, columns))
    } catch (error) {
      // Past the limit Prisma undoes the run, but its own error would not say why.
      if (Date.now() - startedAt >= CLEANING_TIME_LIMIT_MS) {
        throw new CleanedCopyRefused('Stopped: the cleaning took longer than one hour. Nothing was saved.')
      }
      throw error
    }
  }

  // The whole run, inside its transaction. An error anywhere in it undoes everything.
  private async cleanAndCheck(
    repository: CleanedCopyRepository,
    columns: Map<string, ColumnInfo>
  ): Promise<CleanedCopyReport> {
    if (!(await repository.takeRunLock())) {
      throw new CleanedCopyRefused('Refused: another run is cleaning this database now. Wait for it to end.')
    }
    const run: Run = { repository, secret: newSecret() }
    const customerText = await this.replaceCustomerText(run, columns)
    const changed = [...customerText.changed, ...(await this.clean(run, columns))]
    return { changed, left: [...customerText.left, ...(await this.check(run, columns))] }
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
  private async replaceCustomerText(run: Run, columns: Map<string, ColumnInfo>): Promise<CleanedCopyReport> {
    const sources = CUSTOMER_SOURCES.filter(({ table, name, phone }) => hasColumns(columns, table, name, phone))
    const known = knownCustomers(await run.repository.findCustomers(sources))
    const restaurants = new Set(await run.repository.findRestaurantNames())
    const report: CleanedCopyReport = { changed: [], left: [] }
    for (const kept of KEPT_TYPED_TEXT.filter(({ table, column }) => hasColumns(columns, table, column))) {
      const name = placeOf(kept)
      let rows = 0
      const stays = kept.restaurantNamesStay ? restaurants : new Set<string>()
      for (const text of await this.textsNamingACustomer(run, kept, known, stays)) {
        rows += await this.replaceText(run, kept, text, textCode(text, run.secret))
      }
      report.changed.push({ step: `${name}: texts replaced by a code`, rows })
      const left = (await this.textsNamingACustomer(run, kept, known, stays)).size
      if (left > 0) report.left.push({ what: `${name}: a customer's name, a phone or an email`, rows: left })
    }
    const settings = await this.replaceInSettings(run, columns, known)
    return { changed: [...report.changed, ...settings.changed], left: [...report.left, ...settings.left] }
  }

  // Spec 0114: the policies' names and the chat replies in the settings and their history, and the policies' codes there
  // and on the orders, requests, payments and events. The names in the settings prove a code was built from an email, so the
  // list of codes is made before those names are replaced. The second search uses the same secret, or it would name other
  // codes.
  private async replaceInSettings(
    run: Run,
    columns: Map<string, ColumnInfo>,
    known: KnownCustomers
  ): Promise<CleanedCopyReport> {
    const { repository, secret } = run
    const places = POLICY_CODE_COLUMNS.filter(({ table, column }) => hasColumns(columns, table, column))
    const before = await repository.findSettings()
    const codesBefore = await policyCodesByPlace(repository, places)
    const codes = policyCodesToReplace(before, [...codesBefore.values()].flat(), known, secret)

    const rowsByPlace = new Map<string, number>()
    for (const place of places) {
      let rows = 0
      for (const [code, newCode] of codes) rows += await this.replaceText(run, place, code, newCode)
      rowsByPlace.set(placeOf(place), rows)
    }
    const cleaned = before.map((setting) => cleanSetting(setting, known, codes, secret)).filter(isChanged)
    if (cleaned.length > 0) await repository.replaceSettings(cleaned.map(({ setting }) => setting))

    // The second search. The first list of codes is asked for as well: once its name is replaced, nothing else could tell
    // that a code was built from an email.
    const after = await repository.findSettings()
    const codesAfter = await policyCodesByPlace(repository, places)
    const badCodes = new Map([...codes, ...policyCodesToReplace(after, [...codesAfter.values()].flat(), known, secret)])
    const stillThere = after.map((setting) => cleanSetting(setting, known, badCodes, secret)).filter(isChanged)
    return settingsReport(cleaned, rowsByPlace, stillThere, (place) =>
      (codesAfter.get(place) ?? []).filter((code) => badCodes.has(code))
    )
  }

  // The different texts of one column that name a customer, but for those in `stays`. Never logged.
  private async textsNamingACustomer(
    { repository }: Run,
    kept: KeptText,
    known: KnownCustomers,
    stays: Set<string>
  ): Promise<Set<string>> {
    const found = new Set<string>()
    let afterId: string | null = null
    // "What findKeptText answers, once awaited": the type is read from the method, so it is never written twice.
    let batch: Awaited<ReturnType<CleanedCopyRepository['findKeptText']>>
    do {
      batch = await repository.findKeptText(kept, afterId, KEPT_TEXT_BATCH)
      for (const { id, text, customer } of batch) {
        afterId = id
        if (!stays.has(text) && namesACustomer(text, customer, known)) found.add(text)
      }
    } while (batch.length === KEPT_TEXT_BATCH)
    return found
  }

  // By text, not by row: a leg whose own customer was erased earlier still shares its order's reference.
  private async replaceText({ repository }: Run, kept: KeptText, text: string, code: string): Promise<number> {
    // Only an event repeats its values in a sentence, which must then be written again.
    if (kept.table !== 'DeliveryEvent' || !kept.param) return repository.replaceKeptText(kept, text, code)
    const events = await repository.findEventsHolding(kept.param, text)
    for (const { id, messageCode, messageParams } of events) {
      const params = { ...messageParams, [kept.param]: code }
      await repository.updateEventText(id, params, messageCode ? renderEventMessage('en', messageCode, params) : '')
    }
    return events.length
  }

  // Each step answers what it changed. The order matters only for the rows deleted first: nothing then clears them.
  private async clean(run: Run, columns: Map<string, ColumnInfo>): Promise<CleanedCopyReport['changed']> {
    const { repository } = run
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
    changed.push({ step: 'Courier: former riders renamed', rows: await this.renameFormerRiders(run) })
    for (const { table, column } of columnsIn(columns, 'ADMIN_CODE')) {
      changed.push({ step: `${table}.${column}: admin codes`, rows: await this.codeAdmins(run, table, column) })
    }
    changed.push({ step: 'DeliveryEvent: texts cleaned', rows: await this.cleanEvents(run) })
    return changed
  }

  private async renameFormerRiders({ repository }: Run): Promise<number> {
    const riders = await repository.findFormerRiders()
    const named = riders.filter(stillNamed)
    for (const rider of named) await repository.renameRider(rider.id, formerRiderName(rider.id))
    return named.length
  }

  private async codeAdmins({ repository, secret }: Run, table: string, column: string): Promise<number> {
    let rows = 0
    for (const label of await repository.findAdminLabels(table, column)) {
      rows += await repository.replaceAdminLabel(table, column, label, adminCode(label, secret))
    }
    return rows
  }

  private async cleanEvents({ repository, secret }: Run): Promise<number> {
    let cleaned = 0
    let afterId: string | null = null
    let batch: Awaited<ReturnType<CleanedCopyRepository['findEventsToClean']>>
    do {
      batch = await repository.findEventsToClean(afterId, EVENT_BATCH)
      for (const event of batch) {
        afterId = event.id
        const text = cleanedEventText(event.messageCode, event.messageParams, event.message, secret)
        if (!text) continue
        await repository.updateEventText(event.id, text.messageParams, text.message)
        cleaned++
      }
    } while (batch.length === EVENT_BATCH)
    return cleaned
  }

  // Asks every rule again, on every row, and scans every text column for an email address or a Greek mobile. One check at a time, in a
  // fixed order, so the report reads the same every run.
  private async check({ repository }: Run, columns: Map<string, ColumnInfo>): Promise<CleanedCopyReport['left']> {
    const checks = [
      ...rowsAndClearedChecks(repository, columns),
      ...peopleChecks(repository, columns),
      ...textChecks(repository, columns),
    ]
    const left: CleanedCopyReport['left'] = []
    for (const [what, rows] of checks) {
      const count = await rows()
      if (count === null || count > 0) left.push({ what, rows: count ?? 0 })
    }
    return left
  }
}

// The different policy codes in each of these places, by the place's name.
async function policyCodesByPlace(
  repository: CleanedCopyRepository,
  places: readonly KeptText[]
): Promise<Map<string, string[]>> {
  const codes = new Map<string, string[]>()
  for (const place of places) codes.set(placeOf(place), await repository.findDifferentTexts(place))
  return codes
}

// The lines about the settings and the policy codes, always all twenty and in this order (spec 0114). A row counts once in
// a line, also when both its old and its new value changed.
function settingsReport(
  cleaned: readonly CleanedSetting[],
  codeRowsByPlace: ReadonlyMap<string, number>,
  stillThere: readonly CleanedSetting[],
  codesLeftIn: (place: string) => string[]
): CleanedCopyReport {
  const report: CleanedCopyReport = { changed: [], left: [] }
  const add = (place: string, kind: keyof typeof SETTING_WORDS, rows: number, left: number) => {
    const words = SETTING_WORDS[kind]
    report.changed.push({ step: `${place}: ${words.replaced}`, rows })
    if (left > 0) report.left.push({ what: `${place}: ${words.left}`, rows: left })
  }
  const addSettings = (kind: keyof typeof SETTING_WORDS, keys: readonly string[]) => {
    for (const table of SETTING_TABLES) {
      for (const key of keys) {
        const here = ({ setting }: CleanedSetting) => setting.table === table && setting.key === key
        const rows = new Set(cleaned.filter((one) => here(one) && one[kind].size > 0).map(({ setting }) => setting.id))
        const left = new Set(stillThere.filter(here).flatMap((one) => [...one[kind]]))
        add(`${table}.${key}`, kind, rows.size, left.size)
      }
    }
  }
  addSettings('texts', TEXT_SETTINGS)
  addSettings('codes', CODE_SETTINGS)
  for (const place of POLICY_CODE_COLUMNS.map(placeOf)) {
    add(place, 'codes', codeRowsByPlace.get(place) ?? 0, codesLeftIn(place).length)
  }
  return report
}

function isChanged({ texts, codes }: CleanedSetting): boolean {
  return texts.size > 0 || codes.size > 0
}

// How the report names a kept text: its table, its column, and the value inside it.
function placeOf({ table, column, param }: KeptText): string {
  return [table, column, param].filter(Boolean).join('.')
}

// Does this database have all of them? An older backup may lack a new column.
function hasColumns(columns: Map<string, ColumnInfo>, table: string, ...names: (string | undefined)[]): boolean {
  return names.every((name) => name === undefined || columns.has(`${table}.${name}`))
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

import { createHash } from 'crypto'
import { renderEventMessage } from 'src/localization/translate'
import { CleanedCopyRepository, ColumnInfo, EventToClean } from 'src/persistence/repositories/cleaned-copy.repository'
import { foldSearchText } from 'src/rest-api/common/search-fold'
import { PrismaService } from 'src/services/prisma/prisma.service'
import { ConfigKey } from 'src/shared-types/config'
import { EventMessageParams } from 'src/shared-types/event-messages'
import { SHIFT_DATE_KEY } from 'src/shared-types/rider-facing-settings'
import * as cleanedCopyRules from './cleaned-copy'
import { ADMIN_CODE_PATTERN, PICKUP_ADDRESS_COLUMNS, WHO_CANCELLED_CODES } from './cleaned-copy'
import { CleanedCopyRefused, CleanedCopyService } from './cleaned-copy.service'
import { SEARCHED_SETTINGS, StoredSetting } from './kept-settings'
import { GREEK_MOBILE_PATTERN, KEPT_TYPED_TEXT } from './kept-text'
import { PERSONAL_DATA_REGISTER } from './personal-data-register'

// Spec 0078 (AC-27, AC-29, Value sourcing "a former rider's number") & spec 0116 (row 425): end-to-end tests of
// CleanedCopyService over a small in-memory fake of CleanedCopyRepository that really holds rows, so skipping any
// step leaves data behind.

type Row = Record<string, unknown>

const EMAIL_RE = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i
const ADMIN_CODE_RE = new RegExp(ADMIN_CODE_PATTERN)
const REF_CODE_RE = /^Ref [0-9a-f]{8}$/
const FIXED_SECRET = Buffer.from('01'.repeat(32), 'hex')

function plainHash8(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex').slice(0, 8)
}

function plainRef(text: string): string {
  return `Ref ${plainHash8(text)}`
}

function plainAdmin(label: string): string {
  return `Admin ${plainHash8(label)}`
}

// Column metadata overrides for columns that cannot be null or are non-text types, matching prisma/schema.prisma.
const COLUMN_TYPES: Record<string, { dataType: string; nullable: boolean }> = {
  'User.email': { dataType: 'text', nullable: true },
  'User.password': { dataType: 'text', nullable: true },
  'User.username': { dataType: 'text', nullable: true },
  'User.apiKeyHash': { dataType: 'text', nullable: true },
  'User.displayName': { dataType: 'text', nullable: true },
  'Courier.firstName': { dataType: 'text', nullable: false },
  'Courier.lastName': { dataType: 'text', nullable: false },
  'Courier.phoneNumber': { dataType: 'text', nullable: true },
  'Courier.currentLocation': { dataType: 'USER-DEFINED', nullable: true },
  'Courier.currentLocationAt': { dataType: 'timestamp without time zone', nullable: true },
  'Courier.searchFold': { dataType: 'text', nullable: false },
  'Courier.deactivatedAt': { dataType: 'timestamp without time zone', nullable: true },
  'Delivery.dropoffName': { dataType: 'text', nullable: false },
  'Delivery.dropoffPhoneNumber': { dataType: 'text', nullable: false },
  'Delivery.pickupName': { dataType: 'text', nullable: false },
  'Delivery.pickupPhoneNumber': { dataType: 'text', nullable: false },
  'Delivery.pickupBusinessName': { dataType: 'text', nullable: true },
  'Delivery.customerNotes': { dataType: 'ARRAY', nullable: false },
  'Delivery.dropoffVerification': { dataType: 'json', nullable: true },
  'Delivery.pickupVerification': { dataType: 'json', nullable: true },
  'Delivery.returnVerification': { dataType: 'json', nullable: true },
  'Delivery.externalUserInfo': { dataType: 'jsonb', nullable: true },
  'Delivery.orderItems': { dataType: 'json', nullable: true },
  // Kept columns, one of each type the email scan must read (types as prisma/schema.prisma makes them in Postgres).
  'User.language': { dataType: 'character varying', nullable: false },
  'ShiftSlotChange.before': { dataType: 'json', nullable: true },
  'ShiftSlotChange.after': { dataType: 'json', nullable: true },
  'SettingChange.oldValue': { dataType: 'jsonb', nullable: true },
  'SettingChange.newValue': { dataType: 'jsonb', nullable: true },
  'RemovalReason.label': { dataType: 'character varying', nullable: false },
  'RemovalReason.labelEl': { dataType: 'character varying', nullable: true },
  'DeliveryRemovalRequest.label': { dataType: 'character varying', nullable: false },
  'DeliveryRemovalRequest.labelEl': { dataType: 'character varying', nullable: true },
  'OfferReason.weights': { dataType: 'jsonb', nullable: true },
  'Delivery.stopSequence': { dataType: 'jsonb', nullable: true },
  'Delivery.deliveryTypes': { dataType: 'ARRAY', nullable: false },
  'Delivery.dropoffCorrectedLatitude': { dataType: 'double precision', nullable: true },
  'Delivery.dropoffCorrectedLongitude': { dataType: 'double precision', nullable: true },
  'Delivery.customerErasedAt': { dataType: 'timestamp without time zone', nullable: true },
  'Delivery.orderReference': { dataType: 'text', nullable: true },
  'Delivery.searchFold': { dataType: 'text', nullable: false },
  'Delivery.pay': { dataType: 'integer', nullable: false },
  'Delivery.fee': { dataType: 'integer', nullable: false },
  'DeliveryQuote.dropoffName': { dataType: 'text', nullable: true },
  'DeliveryQuote.dropoffPhoneNumber': { dataType: 'text', nullable: true },
  'DeliveryQuote.pickupName': { dataType: 'text', nullable: true },
  'DeliveryQuote.pickupPhoneNumber': { dataType: 'text', nullable: true },
  'Location.addressLine1': { dataType: 'text', nullable: true },
  'Location.addressLine2': { dataType: 'text', nullable: true },
  'Location.street': { dataType: 'text', nullable: true },
  'Location.houseNumber': { dataType: 'text', nullable: true },
  'Location.zipCode': { dataType: 'text', nullable: true },
  'Location.formattedAddress': { dataType: 'text', nullable: true },
  'Location.latitude': { dataType: 'double precision', nullable: false },
  'Location.longitude': { dataType: 'double precision', nullable: false },
  'Location.isAreaOnly': { dataType: 'boolean', nullable: false },
  'DeliveryEvent.message': { dataType: 'text', nullable: true },
  'DeliveryEvent.messageCode': { dataType: 'text', nullable: true },
  'DeliveryEvent.messageParams': { dataType: 'jsonb', nullable: true },
  'OfferReason.candidates': { dataType: 'jsonb', nullable: true },
  'OfferReason.values': { dataType: 'jsonb', nullable: false },
  'Complaint.text': { dataType: 'text', nullable: false },
  'Complaint.textErasedAt': { dataType: 'timestamp without time zone', nullable: true },
  'ReviewRequest.note': { dataType: 'text', nullable: false },
  'ReviewRequest.textErasedAt': { dataType: 'timestamp without time zone', nullable: true },
  'DeliveryRemovalRequest.note': { dataType: 'text', nullable: true },
  'DeliveryRemovalRequest.textErasedAt': { dataType: 'timestamp without time zone', nullable: true },
  'DeliveryIssue.note': { dataType: 'text', nullable: true },
  'DeliveryIssue.textErasedAt': { dataType: 'timestamp without time zone', nullable: true },
  'ProductReport.note': { dataType: 'text', nullable: true },
  'ProductReport.textErasedAt': { dataType: 'timestamp without time zone', nullable: true },
  'SplitRequest.adminNote': { dataType: 'text', nullable: true },
  'SplitRequest.textErasedAt': { dataType: 'timestamp without time zone', nullable: true },
  'SosIncident.note': { dataType: 'text', nullable: true },
  'SosIncident.textErasedAt': { dataType: 'timestamp without time zone', nullable: true },
  'PartnerBill.billedByLabel': { dataType: 'text', nullable: false },
  'PartnerBill.undoneByLabel': { dataType: 'text', nullable: true },
  'PartnerBill.undoReason': { dataType: 'text', nullable: true },
  'Config.value': { dataType: 'text', nullable: false },
}

// Builds a full ColumnInfo list matching the real personal data register.
function registerSchema(): ColumnInfo[] {
  const columns: ColumnInfo[] = []
  for (const [table, kinds] of Object.entries(PERSONAL_DATA_REGISTER)) {
    for (const column of Object.values(kinds).flat()) {
      const override = COLUMN_TYPES[`${table}.${column}`]
      columns.push({
        table,
        column,
        dataType: override?.dataType ?? 'text',
        nullable: override?.nullable ?? true,
      })
    }
  }
  return columns
}

function emptyValue(column: ColumnInfo): unknown {
  if (column.nullable) return null
  if (column.dataType === 'ARRAY') return []
  return ''
}

function sameValue(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((v, i) => v === b[i])
  return (a ?? null) === (b ?? null)
}

function round2(value: unknown): number {
  return Math.round(Number(value) * 100) / 100
}

function expectedDeliveryFold(row: Row): string {
  return [row.orderReference, row.dropoffName, row.pickupBusinessName]
    .map((v) => foldSearchText(String(v ?? '')))
    .join('\n')
}

function expectedCourierFold(row: Row): string {
  const phone = String(row.phoneNumber ?? '')
  return [
    foldSearchText(String(row.firstName ?? '')),
    foldSearchText(String(row.lastName ?? '')),
    foldSearchText(phone),
    phone.replace(/[^0-9]/g, ''),
  ].join('\n')
}

// What Postgres's `->>` answers for one key of a Json column: the value as text, SQL NULL (here null) for a missing key or
// a JSON null, and the JSON text of anything that is not a string.
function arrowText(params: unknown, key: string): string | null {
  if (typeof params !== 'object' || params === null || Array.isArray(params)) return null
  const value = (params as Record<string, unknown>)[key]
  if (value === undefined || value === null) return null
  return typeof value === 'string' ? value : JSON.stringify(value)
}

// The database's own question for "does this event still hold something" (eventTextLeft in the repository), written
// from the SQL's meaning and not from the TypeScript rule: COALESCE(x, '') <> '' on `->>`, and `!~` on the admin.
function isDirtyEvent(row: Row): boolean {
  const code = (row.messageCode as string | null) ?? ''
  const message = (row.message as string | null) ?? ''
  if (code === '') return message !== ''
  const params = row.messageParams
  const filled = (key: string) => (arrowText(params, key) ?? '') !== ''
  const admin = arrowText(params, 'admin')
  const hasDoor = !WHO_CANCELLED_CODES.includes(code) && (filled('from') || filled('to'))
  return filled('note') || hasDoor || (admin !== null && !ADMIN_CODE_RE.test(admin))
}

// In-memory fake of CleanedCopyRepository that stores real rows per table and runs the same writes and checks.
class FakeCleanedCopyRepository {
  dbName = 'volos_2026_cleancopy'
  schema: ColumnInfo[] = registerSchema()
  tables: Record<string, Row[]> = {}
  writes = 0
  updatedEventIds: string[] = []
  // Fault switches so clause (g) tests can leave one thing behind and prove check() catches it.
  refoldTriggersEnabled = true
  skipDeleteTables = new Set<string>()
  skipClearColumns = new Set<string>()
  skipMarkersForTables = new Set<string>()
  skipAreaOnly = false
  skipRenameRiders = false
  skipAdminColumns = new Set<string>()
  skipEventUpdates = false
  unknownFoldTables = new Set<string>()
  // What the steps were asked to do, so a test can see a table or column that should have been skipped.
  deletedTables: string[] = []
  clearCalls: { table: string; columns: string[]; marker: string | undefined }[] = []
  areaOnlyColumns: string[] = []
  // Events the database's query would find although cleanedEventText has nothing to change in them.
  alsoFound = new Set<string>()
  findCalls = 0
  keptTextReads = 0
  // The name of the first write the service made, and the ordered log of writes.
  firstWrite: string | null = null
  writeLog: string[] = []
  // Fault switches for clauses C and spec 0114: a replacement that does nothing, as if the write were skipped.
  skipKeptTextReplacement = false
  skipSettingsReplacement = false
  maxFindCalls = Infinity
  // Spec 0116: track transactions, lock attempts, and an optional hook that runs after work() to simulate commit.
  allOrNothingCalls = 0
  takeRunLockCalls = 0
  runLockAvailable = true
  onCommit?: () => Promise<void>

  async allOrNothing<T>(work: (repository: CleanedCopyRepository) => Promise<T>): Promise<T> {
    this.allOrNothingCalls++
    const result = await work(this as unknown as CleanedCopyRepository)
    if (this.onCommit) await this.onCommit()
    return result
  }

  async takeRunLock(): Promise<boolean> {
    this.takeRunLockCalls++
    return this.runLockAvailable
  }

  rows(table: string): Row[] {
    return (this.tables[table] ??= [])
  }

  add(table: string, row: Row): Row {
    this.rows(table).push(row)
    return row
  }

  get(table: string, id: string): Row {
    const row = this.rows(table).find((r) => r.id === id)
    if (!row) throw new Error(`${table} ${id} not found`)
    return row
  }

  private refold(table: string, row: Row): void {
    if (!this.refoldTriggersEnabled) return
    if (table === 'Delivery') row.searchFold = expectedDeliveryFold(row)
    if (table === 'Courier') row.searchFold = expectedCourierFold(row)
  }

  private pickupLocationIds(): Set<unknown> {
    const ids = new Set<unknown>()
    for (const [table, column] of PICKUP_ADDRESS_COLUMNS) {
      for (const row of this.rows(table)) {
        if (row[column] !== null && row[column] !== undefined) ids.add(row[column])
      }
    }
    return ids
  }

  async databaseName(): Promise<string> {
    return this.dbName
  }

  async columns(): Promise<ColumnInfo[]> {
    return this.schema
  }

  async deleteRows(table: string): Promise<number> {
    this.writes++
    this.firstWrite ??= 'deleteRows'
    this.deletedTables.push(table)
    if (this.skipDeleteTables.has(table)) return 0
    const count = this.rows(table).length
    this.tables[table] = []
    return count
  }

  async clear(table: string, columns: ColumnInfo[], marker: string | undefined): Promise<number> {
    this.writes++
    this.firstWrite ??= 'clear'
    this.clearCalls.push({ table, columns: columns.map((column) => column.column), marker })
    let changed = 0
    for (const row of this.rows(table)) {
      const needsClear = columns.some(
        (col) => !this.skipClearColumns.has(`${table}.${col.column}`) && !sameValue(row[col.column], emptyValue(col))
      )
      const needsMarker = Boolean(marker && !this.skipMarkersForTables.has(table) && !row[marker])
      if (!needsClear && !needsMarker) continue
      for (const col of columns) {
        if (!this.skipClearColumns.has(`${table}.${col.column}`)) row[col.column] = emptyValue(col)
      }
      if (marker && !this.skipMarkersForTables.has(table) && !row[marker])
        row[marker] = new Date('2026-12-18T00:00:00Z')
      this.refold(table, row)
      changed++
    }
    return changed
  }

  async makeAreaOnly(columns: ColumnInfo[]): Promise<number> {
    this.writes++
    this.firstWrite ??= 'makeAreaOnly'
    this.areaOnlyColumns = columns.map((column) => column.column)
    if (this.skipAreaOnly) return 0
    const pickups = this.pickupLocationIds()
    let changed = 0
    for (const row of this.rows('Location')) {
      if (pickups.has(row.id)) continue
      const dirty =
        !row.isAreaOnly ||
        columns.some((col) =>
          col.dataType === 'double precision'
            ? row[col.column] !== round2(row[col.column])
            : !sameValue(row[col.column], emptyValue(col))
        )
      if (!dirty) continue
      for (const col of columns) {
        row[col.column] = col.dataType === 'double precision' ? round2(row[col.column]) : emptyValue(col)
      }
      row.isAreaOnly = true
      changed++
    }
    return changed
  }

  async findFormerRiders(): Promise<{ id: string; firstName: string; lastName: string }[]> {
    return this.rows('Courier')
      .filter((row) => row.deactivatedAt !== null && row.deactivatedAt !== undefined)
      .map((row) => ({
        id: String(row.id),
        firstName: String(row.firstName),
        lastName: String(row.lastName),
      }))
      .sort((a, b) => a.id.localeCompare(b.id))
  }

  async renameRider(id: string, firstName: string): Promise<void> {
    this.writes++
    this.firstWrite ??= 'renameRider'
    if (this.skipRenameRiders) return
    const row = this.get('Courier', id)
    row.firstName = firstName
    row.lastName = ''
    this.refold('Courier', row)
  }

  async findAdminLabels(table: string, column: string): Promise<string[]> {
    const labels = new Set<string>()
    for (const row of this.rows(table)) {
      const value = row[column]
      if (typeof value === 'string' && !ADMIN_CODE_RE.test(value)) labels.add(value)
    }
    return [...labels]
  }

  async replaceAdminLabel(table: string, column: string, label: string, code: string): Promise<number> {
    this.writes++
    this.firstWrite ??= 'replaceAdminLabel'
    if (this.skipAdminColumns.has(`${table}.${column}`)) return 0
    let count = 0
    for (const row of this.rows(table)) {
      if (row[column] === label) {
        row[column] = code
        count++
      }
    }
    return count
  }

  async findEventsToClean(afterId: string | null, take: number): Promise<EventToClean[]> {
    // A loop that never ends must fail the test, not hang it.
    if (++this.findCalls > this.maxFindCalls) throw new Error('The event loop did not stop')
    return this.rows('DeliveryEvent')
      .filter(
        (row) => (isDirtyEvent(row) || this.alsoFound.has(String(row.id))) && (!afterId || String(row.id) > afterId)
      )
      .sort((a, b) => String(a.id).localeCompare(String(b.id)))
      .slice(0, take)
      .map((row) => ({
        id: String(row.id),
        messageCode: (row.messageCode as string | null) ?? null,
        messageParams: (row.messageParams as EventMessageParams | null) ?? null,
        message: (row.message as string | null) ?? null,
      }))
  }

  async updateEventText(id: string, messageParams: EventMessageParams | null, message: string): Promise<void> {
    this.writes++
    this.firstWrite ??= 'updateEventText'
    this.writeLog.push(`updateEventText:${id}`)
    if (this.skipEventUpdates) return
    this.updatedEventIds.push(id)
    const row = this.get('DeliveryEvent', id)
    row.messageParams = messageParams
    row.message = message
  }

  async countRows(table: string): Promise<number> {
    return this.rows(table).length
  }

  async countNotCleared(table: string, column: ColumnInfo): Promise<number> {
    return this.rows(table).filter((row) => !sameValue(row[column.column], emptyValue(column))).length
  }

  async countMarkerMissing(table: string, marker: string): Promise<number> {
    return this.rows(table).filter((row) => !row[marker]).length
  }

  async countAddressesLeft(columns: ColumnInfo[]): Promise<number> {
    const pickups = this.pickupLocationIds()
    return this.rows('Location').filter((row) => {
      if (pickups.has(row.id)) return false
      if (!row.isAreaOnly) return true
      return columns.some((col) =>
        col.dataType === 'double precision'
          ? row[col.column] !== round2(row[col.column])
          : !sameValue(row[col.column], emptyValue(col))
      )
    }).length
  }

  async countNotAdminCode(table: string, column: string): Promise<number> {
    return this.rows(table).filter((row) => {
      const value = row[column]
      return typeof value === 'string' && !ADMIN_CODE_RE.test(value)
    }).length
  }

  async countEventTextLeft(): Promise<number> {
    return this.rows('DeliveryEvent').filter(isDirtyEvent).length
  }

  async countNotRefolded(table: string, column: string): Promise<number | null> {
    if (this.unknownFoldTables.has(table)) return null
    if (table === 'Delivery') {
      return this.rows('Delivery').filter((row) => row[column] !== expectedDeliveryFold(row)).length
    }
    if (table === 'Courier') {
      return this.rows('Courier').filter((row) => row[column] !== expectedCourierFold(row)).length
    }
    return null
  }

  async findCustomers(
    sources: readonly { table: string; name?: string; phone: string }[]
  ): Promise<{ name: string | null; phone: string | null }[]> {
    return sources.flatMap(({ table, name, phone }) =>
      this.rows(table).map((row) => ({
        name: name ? (row[name] as string | null) ?? null : null,
        phone: (row[phone] as string | null) ?? null,
      }))
    )
  }

  async findRestaurantNames(): Promise<string[]> {
    return [...new Set(this.rows('Partner').map((row) => String(row.name)))]
  }

  async findKeptText(
    { table, column, param, onItsDelivery }: { table: string; column: string; param?: string; onItsDelivery?: boolean },
    afterId: string | null,
    take: number
  ): Promise<{ id: string; text: string; customer: string | null }[]> {
    this.keptTextReads++
    return this.rows(table)
      .map((row) => ({
        row,
        text: param ? arrowText(row[column], param) : (row[column] as string | null | undefined) ?? null,
      }))
      .filter(({ text, row }) => (text ?? '') !== '' && (!afterId || String(row.id) > afterId))
      .sort((a, b) => String(a.row.id).localeCompare(String(b.row.id)))
      .slice(0, take)
      .map(({ row, text }) => ({
        id: String(row.id),
        text: String(text),
        // The name on the text's own delivery: its own row for a Delivery, the delivery it names for another table.
        customer: onItsDelivery
          ? ((row.dropoffName ?? this.rows('Delivery').find((d) => d.id === row.deliveryId)?.dropoffName ?? null) as
              | string
              | null)
          : null,
      }))
  }

  async findDifferentTexts({ table, column, param }: { table: string; column: string; param?: string }): Promise<string[]> {
    const texts = new Set<string>()
    for (const row of this.rows(table)) {
      const value = param ? arrowText(row[column], param) : (row[column] as string | null | undefined) ?? null
      if (value !== null && value !== '') texts.add(value)
    }
    return [...texts]
  }

  async findSettings(): Promise<StoredSetting[]> {
    const now = this.rows('Config')
      .filter((row) => SEARCHED_SETTINGS.includes(String(row.key)))
      .sort((a, b) => String(a.key).localeCompare(String(b.key)))
      .map(
        (row): StoredSetting => ({
          table: 'Config',
          id: String(row.key),
          key: String(row.key),
          column: 'value',
          value: row.value,
        })
      )
    const history = this.rows('SettingChange')
      .filter((row) => SEARCHED_SETTINGS.includes(String(row.key)))
      .sort((a, b) => String(a.id).localeCompare(String(b.id)))
      .flatMap((row): StoredSetting[] => [
        { table: 'SettingChange', id: String(row.id), key: String(row.key), column: 'oldValue', value: row.oldValue },
        { table: 'SettingChange', id: String(row.id), key: String(row.key), column: 'newValue', value: row.newValue },
      ])
    return [...now, ...history].filter(({ value }) => value !== null && value !== undefined)
  }

  async replaceSettings(settings: readonly StoredSetting[]): Promise<void> {
    this.writes++
    this.firstWrite ??= 'replaceSettings'
    this.writeLog.push('replaceSettings')
    if (this.skipSettingsReplacement) return
    for (const { table, id, column, value } of settings) {
      if (table === 'Config') {
        const row = this.rows('Config').find((r) => r.key === id)
        if (row) row.value = value
      } else {
        const row = this.rows('SettingChange').find((r) => r.id === id)
        if (row) row[column] = value
      }
    }
  }

  // Every row holding exactly this text gets the code, and the database's trigger writes the search copy again.
  // With a `param`, only that key inside the JSON object changes, matching Postgres `jsonb_set`.
  async replaceKeptText(
    { table, column, param }: { table: string; column: string; param?: string },
    text: string,
    code: string
  ): Promise<number> {
    this.writes++
    this.firstWrite ??= 'replaceKeptText'
    this.writeLog.push(`replaceKeptText:${[table, column, param].filter(Boolean).join('.')}`)
    if (this.skipKeptTextReplacement) return 0
    const rows = this.rows(table).filter((row) =>
      param ? arrowText(row[column], param) === text : row[column] === text
    )
    for (const row of rows) {
      if (param) {
        row[column] = { ...(row[column] as Record<string, unknown>), [param]: code }
      } else {
        row[column] = code
      }
      this.refold(table, row)
    }
    return rows.length
  }

  async findEventsHolding(param: string, text: string): Promise<EventToClean[]> {
    return this.rows('DeliveryEvent')
      .filter((row) => arrowText(row.messageParams, param) === text)
      .sort((a, b) => String(a.id).localeCompare(String(b.id)))
      .map((row) => ({
        id: String(row.id),
        messageCode: (row.messageCode as string | null) ?? null,
        messageParams: (row.messageParams as EventMessageParams | null) ?? null,
        message: (row.message as string | null) ?? null,
      }))
  }

  // A Greek mobile as the spec words it: 69 and eight more digits, a country code and spaces or dashes allowed, not inside a longer number or word.
  async countMobiles(table: string, column: string): Promise<number> {
    const mobile = new RegExp(GREEK_MOBILE_PATTERN)
    return this.rows(table).filter((row) => {
      const value = row[column]
      if (value === null || value === undefined) return false
      return mobile.test(typeof value === 'string' ? value : JSON.stringify(value))
    }).length
  }

  async countEmails(table: string, column: string): Promise<number> {
    return this.rows(table).filter((row) => {
      const value = row[column]
      if (value === null || value === undefined) return false
      const text = typeof value === 'string' ? value : JSON.stringify(value)
      return EMAIL_RE.test(text)
    }).length
  }
}

// Seeds a realistic database snapshot with personal data across every category and kept financial/record fields.
function seedCopy(repo: FakeCleanedCopyRepository): void {
  repo.add('Config', { key: 'privacyEmail', type: 'STRING', value: 'privacy@coop.gr' })
  repo.add('User', {
    id: 'u-admin',
    email: 'maria@coop.gr',
    password: 'hashed-password',
    username: 'maria',
    apiKeyHash: 'api-hash-1',
    displayName: 'Maria Admin',
  })
  repo.add('Courier', {
    id: 'courier-left-1',
    firstName: 'Nikos',
    lastName: 'Georgiou',
    phoneNumber: '+306900000001',
    emergencyContactName: 'Anna',
    emergencyContactPhone: '+306900000002',
    stripeAccountId: 'acct_123',
    currentLocation: 'POINT(22.94 39.36)',
    currentLocationAt: new Date('2026-12-10T10:00:00Z'),
    deactivatedAt: new Date('2026-01-15T10:00:00Z'),
    searchFold: 'nikos\ngeorgiou\n+306900000001\n306900000001',
  })
  repo.add('Courier', {
    id: 'courier-active-1',
    firstName: 'Maria',
    lastName: 'Kosta',
    phoneNumber: '+306900000003',
    emergencyContactName: 'Petros',
    emergencyContactPhone: '+306900000004',
    stripeAccountId: 'acct_456',
    currentLocation: 'POINT(22.95 39.37)',
    currentLocationAt: new Date('2026-12-17T10:00:00Z'),
    deactivatedAt: null,
    searchFold: 'maria\nkosta\n+306900000003\n306900000003',
  })
  repo.add('Location', {
    id: 'loc-pickup',
    addressLine1: 'Dimitriados 1',
    addressLine2: null,
    street: 'Dimitriados',
    houseNumber: '1',
    zipCode: '38333',
    formattedAddress: 'Dimitriados 1, Volos 38333',
    area: 'Κέντρο',
    city: 'Volos',
    latitude: 39.350111,
    longitude: 22.930222,
    isAreaOnly: false,
  })
  repo.add('Location', {
    id: 'loc-customer',
    addressLine1: 'Iasonos 12',
    addressLine2: '3rd floor',
    street: 'Iasonos',
    houseNumber: '12',
    zipCode: '38221',
    formattedAddress: 'Iasonos 12, Volos 38221',
    area: 'Άγιος Κωνσταντίνος',
    city: 'Volos',
    latitude: 39.361234,
    longitude: 22.944321,
    isAreaOnly: false,
  })
  repo.add('Partner', {
    id: 'partner-1',
    name: 'Nosh',
    logo: 'nosh.png',
    phoneNumber: '+302421000001',
    webhookUrl: 'https://nosh.example.gr/hook?secret=abc',
    webhookSecretEncrypted: 'v1:iv1:tag1:cipher1',
    webhookPreviousSecretEncrypted: 'v1:iv0:tag0:cipher0',
    disabledReason: 'Seasonal break',
    pickupLocationId: 'loc-pickup',
  })
  repo.add('DeliveryQuote', {
    id: 'quote-1',
    dropoffName: 'Eleni Papadaki',
    dropoffPhoneNumber: '+306912345678',
    pickupName: 'Giorgos at Nosh',
    pickupPhoneNumber: '+302421000001',
    pickupLocationId: 'loc-pickup',
    dropoffLocationId: 'loc-customer',
    baseFee: 200,
    distanceFee: 150,
  })
  repo.add('Delivery', {
    id: 'del-1',
    status: 'DROPPED_OFF',
    pay: 350,
    fee: 35,
    totalCost: 385,
    orderReference: 'N-1042',
    pickupLocationId: 'loc-pickup',
    dropoffLocationId: 'loc-customer',
    pickupBusinessName: 'Nosh',
    pickupName: 'Giorgos at Nosh',
    pickupPhoneNumber: '+302421000001',
    dropoffName: 'Eleni Papadaki',
    dropoffPhoneNumber: '+306912345678',
    dropoffBusinessName: 'Papadaki Law',
    dropoffNotes: 'Ring twice',
    dropoffSellerNotes: 'Blue gate',
    dropoffVerification: { note: 'ID' },
    dropoffFloor: '3',
    dropoffDoorbell: 'PAPADAKI',
    dropoffCorrectedLatitude: 39.365678,
    dropoffCorrectedLongitude: 22.948765,
    customerNotes: ['No onions'],
    undeliverableReason: 'Nobody home',
    pickupNotes: 'Bag 2',
    pickupVerification: { pin: '4411' },
    returnVerification: { note: 'back' },
    externalUserInfo: { id: 'crm-1' },
    orderItems: [{ name: 'Moussaka' }],
    imageType: 'image/jpeg',
    imageName: 'door.jpg',
    imageData: 'bytes',
    customerErasedAt: null,
    searchFold: 'n-1042\neleni papadaki\nnosh',
  })
  repo.add('OfferReason', {
    id: 'or-1',
    values: { distanceKm: 1.2 },
    candidates: [{ courierId: 'courier-active-1', score: 0.8 }],
  })
  repo.add('Complaint', {
    id: 'comp-1',
    text: 'Eleni complained',
    riderReply: 'Wait was long',
    outcome: 'Spoke with customer',
    withdrawnReason: null,
    photoKey: 'complaints/comp-1.jpg',
    textErasedAt: null,
  })
  repo.add('CourierCompensation', {
    id: 'cc-1',
    amount: 150,
    reason: 'WAIT',
    message: 'Long wait for Eleni',
  })
  repo.add('PartnerBill', {
    id: 'bill-1',
    month: '2026-11',
    billedByLabel: 'Maria (maria@coop.gr)',
    undoneByLabel: 'Kostas (kostas@coop.gr)',
    undoReason: 'Wrong charge for Eleni',
  })
  repo.add('PartnerBill', {
    id: 'bill-2',
    month: '2026-12',
    billedByLabel: 'Maria (maria@coop.gr)',
    undoneByLabel: null,
    undoReason: null,
  })
  repo.add('ChatMessage', { id: 'msg-1', body: 'Where is Eleni?' })
  repo.add('SavedCustomer', { id: 'sc-1', name: 'Eleni Papadaki', phone: '+306912345678' })
  repo.add('LocationNote', { id: 'ln-1', note: 'Broken bell', latitude: 39.3612, longitude: 22.9443 })
  repo.add('LocationNoteFlag', { id: 'lnf-1', reason: 'Names a person' })
  repo.add('SosLocationPoint', { id: 'sos-1', latitude: 39.3612, longitude: 22.9443 })
  repo.add('CourierDevice', { id: 'dev-1', token: 'fcm-token-secret' })
  repo.add('CourierSetting', { id: 'cs-1', deliveryPolygon: 'POLYGON(...)' })
  repo.add('Comment', { id: 'cmt-1', text: 'A comment' })
  repo.add('DataRequest', { id: 'dr-1', phone: '+306912345678' })

  repo.add('DeliveryEvent', {
    id: 'ev-1',
    messageCode: 'OFFER_WITHDRAWN_BY_ADMIN_WITH_REASON',
    messageParams: { admin: 'Maria (maria@coop.gr)', courierId: 'courier-active-1', note: 'Rider called Eleni' },
    message: 'Withdrawn by Maria (maria@coop.gr): Rider called Eleni',
  })
  repo.add('DeliveryEvent', {
    id: 'ev-2',
    messageCode: 'DROPOFF_MOVED_BY_RIDER',
    messageParams: { metres: 95, from: '39.361234, 22.944321', to: '39.365678, 22.948765', outcome: 'UPDATED' },
    message: 'Moved 95 m from 39.361234, 22.944321 to 39.365678, 22.948765',
  })
  repo.add('DeliveryEvent', {
    id: 'ev-3',
    messageCode: null,
    messageParams: null,
    message: 'Legacy sentence naming Eleni',
  })
  repo.add('DeliveryEvent', {
    id: 'ev-4',
    messageCode: 'CANCELLATION_PAY',
    messageParams: {
      courierId: 'courier-active-1',
      amount: 350,
      currency: 'EUR',
      policy: 'FULL_COMPENSATION',
      cancelledBy: 'PARTNER',
    },
    message: 'Paid 3.50 EUR',
  })
}

describe('CleanedCopyService (spec 0078, AC-27)', () => {
  afterEach(() => {
    jest.restoreAllMocks()
  })

  describe('safety refusals before any write', () => {
    test.each(['opencourier', 'opencourier_cleancopy_live', ''])(
      'refuses database "%s" (does not end in _cleancopy) and makes no writes',
      async (badName) => {
        const repo = new FakeCleanedCopyRepository()
        seedCopy(repo)
        repo.dbName = badName
        const snapshot = JSON.stringify(repo.tables)
        const service = new CleanedCopyService(repo as unknown as CleanedCopyRepository)

        await expect(service.make()).rejects.toThrow(CleanedCopyRefused)
        await expect(service.make()).rejects.toThrow(badName)
        expect(repo.allOrNothingCalls).toBe(0)
        expect(repo.writes).toBe(0)
        expect(JSON.stringify(repo.tables)).toBe(snapshot)
      }
    )

    test('refuses with no write when the database has a column the register does not list, naming the column', async () => {
      const repo = new FakeCleanedCopyRepository()
      seedCopy(repo)
      repo.schema.push({ table: 'Partner', column: 'webhookSecret', dataType: 'text', nullable: true })
      const snapshot = JSON.stringify(repo.tables)
      const service = new CleanedCopyService(repo as unknown as CleanedCopyRepository)

      await expect(service.make()).rejects.toThrow(CleanedCopyRefused)
      await expect(service.make()).rejects.toThrow('Partner.webhookSecret')
      expect(repo.allOrNothingCalls).toBe(0)
      expect(repo.writes).toBe(0)
      expect(JSON.stringify(repo.tables)).toBe(snapshot)
    })

    test('refuses with no write when the register has a personal column with no rule or a rule has no column', async () => {
      const repo = new FakeCleanedCopyRepository()
      seedCopy(repo)
      const snapshot = JSON.stringify(repo.tables)
      jest
        .spyOn(cleanedCopyRules, 'columnsWithoutRule')
        .mockReturnValue({ missing: ['Partner.taxId'], unknown: ['Delivery.oldField'] })
      const service = new CleanedCopyService(repo as unknown as CleanedCopyRepository)

      let caught: Error | null = null
      try {
        await service.make()
      } catch (error) {
        caught = error as Error
      }
      expect(caught).toBeInstanceOf(CleanedCopyRefused)
      expect(caught?.message).toContain('Partner.taxId')
      expect(caught?.message).toContain('Delivery.oldField')
      expect(repo.allOrNothingCalls).toBe(0)
      expect(repo.writes).toBe(0)
      expect(JSON.stringify(repo.tables)).toBe(snapshot)
    })
  })

  describe('cleaning a copy and running it twice', () => {
    test('cleans personal data, keeps names of current riders/restaurants and pay/bills/event codes, and passes its own check', async () => {
      const repo = new FakeCleanedCopyRepository()
      seedCopy(repo)
      const service = new CleanedCopyService(repo as unknown as CleanedCopyRepository)

      const report = await service.make()

      expect(report.left).toEqual([])

      // Deleted tables are empty.
      for (const table of [
        'ChatMessage',
        'SavedCustomer',
        'LocationNote',
        'LocationNoteFlag',
        'SosLocationPoint',
        'CourierDevice',
        'CourierSetting',
        'Comment',
      ]) {
        expect(repo.rows(table)).toEqual([])
      }

      // Customer details, logins, phones, emails and free text are cleared.
      expect(repo.get('Delivery', 'del-1')).toMatchObject({
        dropoffName: '',
        dropoffPhoneNumber: '',
        dropoffBusinessName: null,
        dropoffNotes: null,
        dropoffFloor: null,
        dropoffDoorbell: null,
        dropoffCorrectedLatitude: null,
        dropoffCorrectedLongitude: null,
        customerNotes: [],
        pickupName: '',
        pickupPhoneNumber: '',
        // Restaurant name, pay, fee, status and orderReference stay.
        pickupBusinessName: 'Nosh',
        status: 'DROPPED_OFF',
        pay: 350,
        fee: 35,
        totalCost: 385,
        orderReference: 'N-1042',
      })
      expect(repo.get('Delivery', 'del-1').customerErasedAt).toBeInstanceOf(Date)
      expect(repo.get('Complaint', 'comp-1')).toMatchObject({
        text: '',
        riderReply: null,
        outcome: null,
        photoKey: null,
      })
      expect(repo.get('Complaint', 'comp-1').textErasedAt).toBeInstanceOf(Date)
      expect(repo.get('CourierCompensation', 'cc-1')).toMatchObject({ amount: 150, reason: 'WAIT', message: null })
      expect(repo.get('OfferReason', 'or-1')).toMatchObject({ values: { distanceKm: 1.2 }, candidates: null })
      expect(repo.get('DataRequest', 'dr-1').phone).toBeNull()

      // Customer address is area-only; restaurant pickup address stays whole.
      expect(repo.get('Location', 'loc-customer')).toMatchObject({
        addressLine1: null,
        addressLine2: null,
        street: null,
        houseNumber: null,
        zipCode: null,
        formattedAddress: null,
        area: 'Άγιος Κωνσταντίνος',
        latitude: 39.36,
        longitude: 22.94,
        isAreaOnly: true,
      })
      expect(repo.get('Location', 'loc-pickup')).toMatchObject({
        addressLine1: 'Dimitriados 1',
        street: 'Dimitriados',
        houseNumber: '1',
        latitude: 39.350111,
        longitude: 22.930222,
        isAreaOnly: false,
      })

      // Former rider gets SHA-256 code literal; current rider and restaurant keep their names.
      expect(repo.get('Courier', 'courier-left-1')).toMatchObject({
        firstName: 'Former rider 36aab3a6',
        lastName: '',
        phoneNumber: null,
        currentLocation: null,
      })
      expect(repo.get('Courier', 'courier-active-1')).toMatchObject({
        firstName: 'Maria',
        lastName: 'Kosta',
        phoneNumber: null,
        currentLocation: null,
      })
      expect(repo.get('Partner', 'partner-1')).toMatchObject({
        name: 'Nosh',
        logo: 'nosh.png',
        phoneNumber: null,
        webhookUrl: null,
        webhookSecretEncrypted: null,
        webhookPreviousSecretEncrypted: null,
        disabledReason: null,
      })

      // Admin labels become secret-backed codes (same label -> same code within one run, never plain SHA-256).
      const adminUserRow = repo.get('User', 'u-admin')
      expect(adminUserRow).toMatchObject({
        email: null,
        password: null,
        username: null,
        apiKeyHash: null,
      })
      expect(String(adminUserRow.displayName)).toMatch(ADMIN_CODE_RE)
      expect(adminUserRow.displayName).not.toBe(plainAdmin('Maria Admin'))

      const bill1 = repo.get('PartnerBill', 'bill-1')
      const mariaBillCode = String(bill1.billedByLabel)
      const kostasBillCode = String(bill1.undoneByLabel)
      expect(mariaBillCode).toMatch(ADMIN_CODE_RE)
      expect(kostasBillCode).toMatch(ADMIN_CODE_RE)
      expect(mariaBillCode).not.toBe(plainAdmin('Maria (maria@coop.gr)'))
      expect(kostasBillCode).not.toBe(plainAdmin('Kostas (kostas@coop.gr)'))
      expect(mariaBillCode).not.toBe(kostasBillCode)
      expect(mariaBillCode).not.toBe(adminUserRow.displayName)
      expect(bill1.undoReason).toBeNull()
      expect(repo.get('PartnerBill', 'bill-2').billedByLabel).toBe(mariaBillCode)

      // Events: note/door/admin cleaned, no-code sentence emptied, clean event untouched.
      expect(repo.get('DeliveryEvent', 'ev-1').messageParams).toEqual({
        admin: mariaBillCode,
        courierId: 'courier-active-1',
        note: '',
        noteErased: true,
      })
      expect(repo.get('DeliveryEvent', 'ev-2').messageParams).toEqual({
        metres: 95,
        from: '',
        to: '',
        pointErased: true,
        outcome: 'UPDATED',
      })
      expect(repo.get('DeliveryEvent', 'ev-3').message).toBe('')
      expect(repo.updatedEventIds).toEqual(['ev-1', 'ev-2', 'ev-3'])
      expect(repo.updatedEventIds).not.toContain('ev-4')
    })

    test('a second run changes nothing and keeps codes intact', async () => {
      const repo = new FakeCleanedCopyRepository()
      seedCopy(repo)
      const service = new CleanedCopyService(repo as unknown as CleanedCopyRepository)

      const first = await service.make()
      expect(first.left).toEqual([])
      const afterFirst = JSON.stringify(repo.tables)
      repo.updatedEventIds = []

      const second = await service.make()

      expect(second.left).toEqual([])
      expect(second.changed.every((step) => step.rows === 0)).toBe(true)
      expect(repo.updatedEventIds).toEqual([])
      expect(JSON.stringify(repo.tables)).toBe(afterFirst)
    })

    test('marks a non-pickup address with no text, an already rounded point and isAreaOnly false, and a second run writes none', async () => {
      const repo = new FakeCleanedCopyRepository()
      seedCopy(repo)
      repo.add('Location', {
        id: 'loc-pin-only',
        addressLine1: null,
        addressLine2: null,
        street: null,
        houseNumber: null,
        zipCode: null,
        formattedAddress: null,
        area: 'Άγιος Κωνσταντίνος',
        city: 'Volos',
        latitude: 39.36,
        longitude: 22.94,
        isAreaOnly: false,
      })
      const service = new CleanedCopyService(repo as unknown as CleanedCopyRepository)

      const first = await service.make()

      expect(first.left).toEqual([])
      expect(repo.get('Location', 'loc-pin-only').isAreaOnly).toBe(true)
      expect(first.changed).toContainEqual({ step: 'Location: area only', rows: 2 })
      // Pickup address stays untouched with isAreaOnly false.
      expect(repo.get('Location', 'loc-pickup').isAreaOnly).toBe(false)

      const second = await service.make()
      expect(second.left).toEqual([])
      expect(second.changed).toContainEqual({ step: 'Location: area only', rows: 0 })
    })

    test('event cleaning pages past the first batch of 1000 events', async () => {
      const repo = new FakeCleanedCopyRepository()
      const total = 1050
      for (let i = 1; i <= total; i++) {
        repo.add('DeliveryEvent', {
          id: `ev-${String(i).padStart(4, '0')}`,
          messageCode: 'ADMIN_NOTE',
          messageParams: { note: `Note ${i}` },
          message: `Note ${i}`,
        })
      }
      const service = new CleanedCopyService(repo as unknown as CleanedCopyRepository)

      const report = await service.make()

      expect(report.left).toEqual([])
      const eventStep = report.changed.find((step) => step.step === 'DeliveryEvent: texts cleaned')
      expect(eventStep?.rows).toBe(total)
      expect(repo.updatedEventIds).toHaveLength(total)
      expect(repo.rows('DeliveryEvent').every((row) => !isDirtyEvent(row))).toBe(true)
    })
  })

  describe('self-check reports anything left behind (clause g)', () => {
    test('reports an email planted in a kept column (Location.city) while ignoring Config', async () => {
      const repo = new FakeCleanedCopyRepository()
      seedCopy(repo)
      // Not one of the texts that are replaced by a code (clause C): an email in orderReference would be replaced.
      repo.get('Location', 'loc-customer').city = 'kitchen@example.gr'
      const service = new CleanedCopyService(repo as unknown as CleanedCopyRepository)

      const report = await service.make()

      expect(report.left).toEqual([{ what: 'Location.city: an email address', rows: 1 }])
    })

    test('reports an address not made area-only', async () => {
      const repo = new FakeCleanedCopyRepository()
      seedCopy(repo)
      repo.skipAreaOnly = true
      const service = new CleanedCopyService(repo as unknown as CleanedCopyRepository)

      const report = await service.make()

      expect(report.left).toContainEqual({ what: 'Location: addresses not area only', rows: 1 })
    })

    test('reports a former rider who kept their name', async () => {
      const repo = new FakeCleanedCopyRepository()
      seedCopy(repo)
      repo.skipRenameRiders = true
      const service = new CleanedCopyService(repo as unknown as CleanedCopyRepository)

      const report = await service.make()

      expect(report.left).toContainEqual({ what: 'Courier: former riders still named', rows: 1 })
    })

    test('renames a former rider whose first name is already the code but whose last name is still there', async () => {
      const repo = new FakeCleanedCopyRepository()
      seedCopy(repo)
      Object.assign(repo.get('Courier', 'courier-left-1'), { firstName: 'Former rider 36aab3a6', lastName: 'Pappas' })
      const service = new CleanedCopyService(repo as unknown as CleanedCopyRepository)

      const report = await service.make()

      expect(repo.get('Courier', 'courier-left-1')).toMatchObject({ firstName: 'Former rider 36aab3a6', lastName: '' })
      expect(report.left).not.toContainEqual(expect.objectContaining({ what: 'Courier: former riders still named' }))
    })

    test('reports that same rider in left when the rename is skipped', async () => {
      const repo = new FakeCleanedCopyRepository()
      seedCopy(repo)
      Object.assign(repo.get('Courier', 'courier-left-1'), { firstName: 'Former rider 36aab3a6', lastName: 'Pappas' })
      repo.skipRenameRiders = true
      const service = new CleanedCopyService(repo as unknown as CleanedCopyRepository)

      const report = await service.make()

      expect(report.left).toContainEqual({ what: 'Courier: former riders still named', rows: 1 })
    })

    test('reports an admin label not turned into a code', async () => {
      const repo = new FakeCleanedCopyRepository()
      seedCopy(repo)
      repo.skipAdminColumns.add('PartnerBill.billedByLabel')
      const service = new CleanedCopyService(repo as unknown as CleanedCopyRepository)

      const report = await service.make()

      expect(report.left).toContainEqual({ what: 'PartnerBill.billedByLabel not a code', rows: 2 })
    })

    test('reports event text left behind', async () => {
      const repo = new FakeCleanedCopyRepository()
      seedCopy(repo)
      repo.skipEventUpdates = true
      const service = new CleanedCopyService(repo as unknown as CleanedCopyRepository)

      const report = await service.make()

      expect(report.left).toContainEqual({ what: 'DeliveryEvent: notes, doors, admins or sentences left', rows: 3 })
    })

    test('reports a search copy that was not refolded', async () => {
      const repo = new FakeCleanedCopyRepository()
      seedCopy(repo)
      repo.refoldTriggersEnabled = false
      const service = new CleanedCopyService(repo as unknown as CleanedCopyRepository)

      const report = await service.make()

      expect(report.left).toContainEqual({ what: 'Delivery.searchFold not refolded (or no known fold)', rows: 1 })
      expect(report.left).toContainEqual({ what: 'Courier.searchFold not refolded (or no known fold)', rows: 2 })
    })

    test('reports rows left in a table whose rows should be deleted', async () => {
      const repo = new FakeCleanedCopyRepository()
      seedCopy(repo)
      repo.skipDeleteTables.add('ChatMessage')
      const service = new CleanedCopyService(repo as unknown as CleanedCopyRepository)

      const report = await service.make()

      expect(report.left).toContainEqual({ what: 'ChatMessage: rows', rows: 1 })
    })

    test('reports a missing erased date marker', async () => {
      const repo = new FakeCleanedCopyRepository()
      seedCopy(repo)
      repo.skipMarkersForTables.add('Delivery')
      const service = new CleanedCopyService(repo as unknown as CleanedCopyRepository)

      const report = await service.make()

      expect(report.left).toContainEqual({ what: 'Delivery.customerErasedAt empty', rows: 1 })
    })

    test('reports a CLEAR column that still holds a value', async () => {
      const repo = new FakeCleanedCopyRepository()
      seedCopy(repo)
      repo.skipClearColumns.add('Delivery.dropoffName')
      const service = new CleanedCopyService(repo as unknown as CleanedCopyRepository)

      const report = await service.make()

      expect(report.left).toContainEqual({ what: 'Delivery.dropoffName', rows: 1 })
    })

    test('reports an unknown fold answering null as not clean', async () => {
      const repo = new FakeCleanedCopyRepository()
      seedCopy(repo)
      repo.unknownFoldTables.add('Delivery')
      const service = new CleanedCopyService(repo as unknown as CleanedCopyRepository)

      const report = await service.make()

      expect(report.left).toContainEqual({ what: 'Delivery.searchFold not refolded (or no known fold)', rows: 0 })
    })
  })

  describe('email scan reads every text type, in every table but the three kept on purpose', () => {
    // One kept column of each type the database reports, as prisma/schema.prisma makes them: the scan must look in all.
    const keptColumns: [string, string, string][] = [
      ['Location', 'city', 'text'],
      ['User', 'language', 'character varying'],
      ['ShiftSlotChange', 'before', 'json'],
      ['OfferReason', 'weights', 'jsonb'],
      ['Delivery', 'deliveryTypes', 'ARRAY'],
    ]
    // Not one of the texts replaced by a code (clause C), or an email in it would be replaced before the scan.
    const EMAIL = 'kitchen@example.gr'

    function plant(repo: FakeCleanedCopyRepository, table: string, column: string): void {
      if (table === 'Location') repo.get(table, 'loc-customer')[column] = EMAIL
      else if (table === 'ShiftSlotChange') repo.add(table, { id: 'ssc-1', before: { slot: EMAIL }, after: null })
      else if (table === 'OfferReason') repo.get(table, 'or-1').weights = { note: EMAIL }
      else if (table === 'User') repo.get(table, 'u-admin').language = EMAIL
      else if (column === 'deliveryTypes') repo.get(table, 'del-1').deliveryTypes = [EMAIL]
      else repo.get(table, 'del-1')[column] = EMAIL
    }

    test.each(keptColumns)('finds an email planted in %s.%s (%s)', async (table, column, dataType) => {
      const repo = new FakeCleanedCopyRepository()
      seedCopy(repo)
      expect(repo.schema.find((c) => c.table === table && c.column === column)?.dataType).toBe(dataType)
      plant(repo, table, column)

      const report = await new CleanedCopyService(repo as unknown as CleanedCopyRepository).make()

      expect(report.left).toContainEqual({ what: `${table}.${column}: an email address`, rows: 1 })
    })

    test('finds an email in a kept value of an event (messageParams.awardId), so DeliveryEvent is scanned', async () => {
      const repo = new FakeCleanedCopyRepository()
      seedCopy(repo)
      repo.add('DeliveryEvent', {
        id: 'ev-5',
        messageCode: 'COURIER_PAID_FOR_REASSIGNMENT',
        messageParams: { courierId: 'courier-active-1', amount: 350, currency: 'EUR', policy: 'FULL_COMPENSATION', awardId: EMAIL },
        message: 'Paid 3.50 EUR',
      })

      const report = await new CleanedCopyService(repo as unknown as CleanedCopyRepository).make()

      expect(report.left).toContainEqual({ what: 'DeliveryEvent.messageParams: an email address', rows: 1 })
    })

    test("the same email in Config or SettingChange is not looked for: the co-op's own address stays", async () => {
      const repo = new FakeCleanedCopyRepository()
      seedCopy(repo)

      const report = await new CleanedCopyService(repo as unknown as CleanedCopyRepository).make()

      expect(report.left.filter((entry) => entry.what.startsWith('Config.'))).toEqual([])
    })
  })

  describe('a backup that lacks a column the rules name', () => {
    const lacking = (repo: FakeCleanedCopyRepository, ...dropped: string[]) => {
      repo.schema = repo.schema.filter((c) => !dropped.includes(`${c.table}.${c.column}`))
    }
    const run = (repo: FakeCleanedCopyRepository) =>
      new CleanedCopyService(repo as unknown as CleanedCopyRepository).make()

    test('without the erased marker column: the table is cleared with no marker and the run still passes its check', async () => {
      const repo = new FakeCleanedCopyRepository()
      seedCopy(repo)
      lacking(repo, 'Complaint.textErasedAt')

      const report = await run(repo)

      expect(repo.clearCalls.find((call) => call.table === 'Complaint')?.marker).toBeUndefined()
      expect(repo.clearCalls.find((call) => call.table === 'Delivery')?.marker).toBe('customerErasedAt')
      expect(report.left).toEqual([])
      expect(report.changed.map((step) => step.step)).toContain('Complaint: cleared')
    })

    test('without a whole table: no step is run for it and the run still passes its check', async () => {
      const repo = new FakeCleanedCopyRepository()
      seedCopy(repo)
      lacking(repo, 'CourierDevice.token')

      const report = await run(repo)

      expect(repo.deletedTables).not.toContain('CourierDevice')
      expect(repo.deletedTables).toContain('ChatMessage')
      expect(report.changed.map((step) => step.step)).not.toContain('CourierDevice: rows deleted')
      expect(report.left).toEqual([])
    })

    test('without one cleared column: the others are cleared, that one is not asked for, and the check passes', async () => {
      const repo = new FakeCleanedCopyRepository()
      seedCopy(repo)
      lacking(repo, 'Delivery.imageData')

      const report = await run(repo)

      const delivery = repo.clearCalls.find((call) => call.table === 'Delivery')
      expect(delivery?.columns).not.toContain('imageData')
      expect(delivery?.columns).toContain('imageType')
      expect(repo.get('Delivery', 'del-1').dropoffName).toBe('')
      expect(report.left).toEqual([])
    })

    test('without one address column: the other address columns are made area only, and the check passes', async () => {
      const repo = new FakeCleanedCopyRepository()
      seedCopy(repo)
      lacking(repo, 'Location.addressLine2')

      const report = await run(repo)

      expect(repo.areaOnlyColumns).not.toContain('addressLine2')
      expect(repo.areaOnlyColumns).toContain('addressLine1')
      expect(report.left).toEqual([])
    })
  })

  describe('events the query finds but have nothing to change (clause h)', () => {
    const stuckEvent = (id: string) => ({
      id,
      messageCode: 'CANCELLATION_PAY',
      messageParams: { courierId: 'courier-active-1', amount: 350, currency: 'EUR' },
      message: 'Paid 3.50 EUR',
    })
    const noteEvent = (id: string) => ({
      id,
      messageCode: 'REASSIGNED_WITH_NOTE',
      messageParams: { note: 'Eleni asked for the side door' },
      message: 'Reassigned: Eleni asked for the side door',
    })
    const seedEvents = (repo: FakeCleanedCopyRepository, rows: Row[]) => {
      seedCopy(repo)
      repo.tables.DeliveryEvent = []
      for (const row of rows) repo.add('DeliveryEvent', row)
      repo.alsoFound = new Set(rows.filter((row) => String(row.id).startsWith('stuck')).map((row) => String(row.id)))
      repo.maxFindCalls = 10
    }
    const pad = (n: number) => String(n).padStart(4, '0')

    test('a whole first batch of them does not make the loop run for ever, and the events after it are cleaned', async () => {
      const repo = new FakeCleanedCopyRepository()
      const stuck = Array.from({ length: 1000 }, (_, i) => stuckEvent(`stuck-${pad(i)}`))
      seedEvents(repo, [...stuck, noteEvent('zz-1'), noteEvent('zz-2'), noteEvent('zz-3')])

      const report = await new CleanedCopyService(repo as unknown as CleanedCopyRepository).make()

      expect(repo.updatedEventIds).toEqual(['zz-1', 'zz-2', 'zz-3'])
      expect(JSON.stringify(repo.tables.DeliveryEvent)).not.toContain('side door')
      expect(report.changed).toContainEqual({ step: 'DeliveryEvent: texts cleaned', rows: 3 })
      expect(report.left).toEqual([])
    })

    test('one in the middle of a short batch does not stop the events after it', async () => {
      const repo = new FakeCleanedCopyRepository()
      seedEvents(repo, [noteEvent('a-1'), stuckEvent('stuck-1'), noteEvent('b-1')])

      await new CleanedCopyService(repo as unknown as CleanedCopyRepository).make()

      expect(repo.updatedEventIds).toEqual(['a-1', 'b-1'])
    })

    test('one stuck event on the very edge of a batch, with real ones either side, all get cleaned', async () => {
      const repo = new FakeCleanedCopyRepository()
      const before = Array.from({ length: 999 }, (_, i) => noteEvent(`a-${pad(i)}`))
      seedEvents(repo, [...before, stuckEvent('stuck-edge'), noteEvent('c-1')])

      await new CleanedCopyService(repo as unknown as CleanedCopyRepository).make()

      expect(repo.updatedEventIds).toHaveLength(1000)
      expect(repo.updatedEventIds[999]).toBe('c-1')
    })
  })

  describe('the check also finds a Greek mobile in any scanned text column (clause D)', () => {
    const MOBILE = 'call 698 765 4321'
    const columnsOfEveryType: [string, string, string][] = [
      ['Location', 'city', 'text'],
      ['User', 'language', 'character varying'],
      ['ShiftSlotChange', 'before', 'json'],
      ['OfferReason', 'weights', 'jsonb'],
      ['Delivery', 'deliveryTypes', 'ARRAY'],
    ]

    function plant(repo: FakeCleanedCopyRepository, table: string, column: string): void {
      if (table === 'Location') repo.get(table, 'loc-customer')[column] = MOBILE
      else if (table === 'ShiftSlotChange') repo.add(table, { id: 'ssc-1', before: { slot: MOBILE }, after: null })
      else if (table === 'OfferReason') repo.get(table, 'or-1').weights = { note: MOBILE }
      else if (table === 'User') repo.get(table, 'u-admin').language = MOBILE
      else if (column === 'deliveryTypes') repo.get(table, 'del-1').deliveryTypes = [MOBILE]
      else repo.get(table, 'del-1')[column] = MOBILE
    }

    test.each(columnsOfEveryType)(
      'finds a mobile planted in %s.%s (%s), as it does an email',
      async (table, column) => {
        const repo = new FakeCleanedCopyRepository()
        seedCopy(repo)
        plant(repo, table, column)

        const report = await new CleanedCopyService(repo as unknown as CleanedCopyRepository).make()

        expect(report.left).toContainEqual({ what: `${table}.${column}: a mobile number`, rows: 1 })
      }
    )

    test('finds a mobile in a kept value of an event', async () => {
      const repo = new FakeCleanedCopyRepository()
      seedCopy(repo)
      repo.add('DeliveryEvent', {
        id: 'ev-6',
        messageCode: 'COURIER_PAID_FOR_REASSIGNMENT',
        messageParams: { courierId: 'courier-active-1', policy: 'FULL_COMPENSATION', awardId: MOBILE },
        message: 'Paid',
      })

      const report = await new CleanedCopyService(repo as unknown as CleanedCopyRepository).make()

      expect(report.left).toContainEqual({ what: 'DeliveryEvent.messageParams: a mobile number', rows: 1 })
    })

    test('a mobile in Config is not looked for, and a clean copy reports none', async () => {
      const repo = new FakeCleanedCopyRepository()
      seedCopy(repo)
      repo.add('Config', { key: 'supportPhone', type: 'STRING', value: MOBILE })

      const report = await new CleanedCopyService(repo as unknown as CleanedCopyRepository).make()

      expect(report.left.filter((entry) => entry.what.includes('a mobile number'))).toEqual([])
    })
  })

  describe('refuses before any write when it cannot clean (clause E)', () => {
    const refused = async (repo: FakeCleanedCopyRepository): Promise<string> => {
      const snapshot = JSON.stringify(repo.tables)
      const caught = await new CleanedCopyService(repo as unknown as CleanedCopyRepository).make().then(
        () => null,
        (error: unknown) => error as Error
      )
      expect(caught).toBeInstanceOf(CleanedCopyRefused)
      expect(repo.allOrNothingCalls).toBe(0)
      expect(repo.writes).toBe(0)
      expect(JSON.stringify(repo.tables)).toBe(snapshot)
      return (caught as Error).message
    }
    const change = (repo: FakeCleanedCopyRepository, name: string, changes: Partial<ColumnInfo>) => {
      const column = repo.schema.find((c) => `${c.table}.${c.column}` === name)
      if (!column) throw new Error(`${name} is not in the test schema`)
      Object.assign(column, changes)
    }

    test('a column that must be cleared, cannot be null and has no empty value', async () => {
      const repo = new FakeCleanedCopyRepository()
      seedCopy(repo)
      change(repo, 'Delivery.dropoffCorrectedLatitude', { dataType: 'integer', nullable: false })

      expect(await refused(repo)).toContain('Delivery.dropoffCorrectedLatitude')
    })

    test('an address column that is not a number, cannot be null and has no empty value', async () => {
      const repo = new FakeCleanedCopyRepository()
      seedCopy(repo)
      change(repo, 'Location.zipCode', { dataType: 'integer', nullable: false })

      expect(await refused(repo)).toContain('Location.zipCode')
    })

    test('Location.latitude and longitude, not null numbers that are rounded, do NOT cause a refusal', async () => {
      const repo = new FakeCleanedCopyRepository()
      seedCopy(repo)
      change(repo, 'Location.latitude', { dataType: 'double precision', nullable: false })
      change(repo, 'Location.longitude', { dataType: 'double precision', nullable: false })

      const report = await new CleanedCopyService(repo as unknown as CleanedCopyRepository).make()

      expect(report.left).toEqual([])
      expect(repo.get('Location', 'loc-customer')).toMatchObject({ latitude: 39.36, longitude: 22.94 })
    })

    test('a column type the command does not know, named with its type', async () => {
      const repo = new FakeCleanedCopyRepository()
      seedCopy(repo)
      change(repo, 'Courier.firstName', { dataType: 'money' })

      const message = await refused(repo)

      expect(message).toContain('Courier.firstName')
      expect(message).toContain('money')
    })

    test.each(['Location.isAreaOnly', 'Courier.deactivatedAt', 'DeliveryEvent.messageCode'])(
      'a database without %s',
      async (name) => {
        const repo = new FakeCleanedCopyRepository()
        seedCopy(repo)
        repo.schema = repo.schema.filter((c) => `${c.table}.${c.column}` !== name)

        expect(await refused(repo)).toContain(name)
      }
    )

    test('every problem is named at once, not one per run', async () => {
      const repo = new FakeCleanedCopyRepository()
      seedCopy(repo)
      change(repo, 'Courier.firstName', { dataType: 'money' })
      repo.schema = repo.schema.filter((c) => !(c.table === 'Courier' && c.column === 'deactivatedAt'))

      const message = await refused(repo)

      expect(message).toContain('Courier.firstName')
      expect(message).toContain('Courier.deactivatedAt')
    })
  })

  describe('events: the SQL rule and the TypeScript rule agree (clause F)', () => {
    // [description, messageCode, messageParams, message]
    const EVENTS: [string, string | null, unknown, string | null][] = [
      ['no code, a sentence', null, null, 'Delivered to Eleni'],
      ['an empty code, a sentence', '', null, 'Delivered to Eleni'],
      ['an empty code, params and a sentence', '', { note: 'x' }, 'Delivered to Eleni'],
      ['no code, no sentence', null, null, null],
      ['no code, an empty sentence', null, null, ''],
      ['an empty code, an empty sentence', '', null, ''],
      ['a code with nothing personal', 'CANCELLATION_PAY', { amount: 350, currency: 'EUR' }, 'Paid'],
      ['a code and no params', 'CANCELLATION_PAY', null, 'Paid'],
      ['a text note', 'REASSIGNED_WITH_NOTE', { note: 'side door' }, 'Reassigned'],
      ['an empty note', 'REASSIGNED_WITH_NOTE', { note: '' }, 'Reassigned'],
      ['a null note', 'REASSIGNED_WITH_NOTE', { note: null }, 'Reassigned'],
      ['a number as note', 'REASSIGNED_WITH_NOTE', { note: 5 }, 'Reassigned'],
      ['zero as note', 'REASSIGNED_WITH_NOTE', { note: 0 }, 'Reassigned'],
      ['an object as note', 'REASSIGNED_WITH_NOTE', { note: { text: 'side door' } }, 'Reassigned'],
      ['a list as note', 'REASSIGNED_WITH_NOTE', { note: ['side door'] }, 'Reassigned'],
      ['true as note', 'REASSIGNED_WITH_NOTE', { note: true }, 'Reassigned'],
      ['a text from', 'DROPOFF_MOVED_BY_RIDER', { metres: 5, from: '39.36, 22.94', to: '' }, 'Moved'],
      ['a text to', 'DROPOFF_MOVED_BY_RIDER', { metres: 5, from: '', to: '39.36, 22.94' }, 'Moved'],
      ['restaurant pin move with from only', 'DROPOFF_MOVED_BY_RESTAURANT', { metres: 5, from: '39.36, 22.94', to: '' }, 'Moved'],
      ['restaurant pin move with to only', 'DROPOFF_MOVED_BY_RESTAURANT', { metres: 5, from: '', to: '39.36, 22.94' }, 'Moved'],
      ['a number as from', 'DROPOFF_MOVED_BY_RIDER', { metres: 5, from: 39.36, to: '' }, 'Moved'],
      ['an object as to', 'DROPOFF_MOVED_BY_RIDER', { metres: 5, from: '', to: { lat: 39.36 } }, 'Moved'],
      ['empty from and to', 'DROPOFF_MOVED_BY_RIDER', { metres: 5, from: '', to: '' }, 'Moved'],
      [
        'CANCELLATION_CORRECTED with note',
        'CANCELLATION_CORRECTED',
        { from: 'UNKNOWN', to: 'RESTAURANT', note: 'side door' },
        'Corrected',
      ],
      [
        'CANCELLATION_CORRECTED with erased note',
        'CANCELLATION_CORRECTED',
        { from: 'UNKNOWN', to: 'RESTAURANT', note: '', noteErased: true },
        'Corrected',
      ],
      [
        'CANCELLATION_CORRECTED_CHARGE_ADDED with note',
        'CANCELLATION_CORRECTED_CHARGE_ADDED',
        { from: 'COOP', to: 'RESTAURANT', amount: 480, currency: 'EUR', chargeId: 'ch-1', note: 'side door' },
        'Corrected',
      ],
      [
        'CANCELLATION_CORRECTED_CHARGE_ADDED with erased note',
        'CANCELLATION_CORRECTED_CHARGE_ADDED',
        { from: 'COOP', to: 'RESTAURANT', amount: 480, currency: 'EUR', chargeId: 'ch-1', note: '', noteErased: true },
        'Corrected',
      ],
      [
        'CANCELLATION_CORRECTED_CHARGE_WAIVED with note',
        'CANCELLATION_CORRECTED_CHARGE_WAIVED',
        { from: 'RESTAURANT', to: 'CUSTOMER', amount: 420, currency: 'EUR', chargeId: 'ch-2', note: 'side door' },
        'Corrected',
      ],
      [
        'CANCELLATION_CORRECTED_CHARGE_WAIVED with erased note',
        'CANCELLATION_CORRECTED_CHARGE_WAIVED',
        {
          from: 'RESTAURANT',
          to: 'CUSTOMER',
          amount: 420,
          currency: 'EUR',
          chargeId: 'ch-2',
          note: '',
          noteErased: true,
        },
        'Corrected',
      ],
      [
        'CANCELLATION_CORRECTED_CHARGE_PUT_BACK with note',
        'CANCELLATION_CORRECTED_CHARGE_PUT_BACK',
        { from: 'CUSTOMER', to: 'RESTAURANT', amount: 390, currency: 'EUR', chargeId: 'ch-3', note: 'side door' },
        'Corrected',
      ],
      [
        'CANCELLATION_CORRECTED_CHARGE_PUT_BACK with erased note',
        'CANCELLATION_CORRECTED_CHARGE_PUT_BACK',
        {
          from: 'CUSTOMER',
          to: 'RESTAURANT',
          amount: 390,
          currency: 'EUR',
          chargeId: 'ch-3',
          note: '',
          noteErased: true,
        },
        'Corrected',
      ],
      ['an admin name', 'OFFER_WITHDRAWN_BY_ADMIN', { admin: 'Maria (maria@coop.gr)' }, 'Withdrawn'],
      ['an admin code', 'OFFER_WITHDRAWN_BY_ADMIN', { admin: 'Admin 0a1b2c3d' }, 'Withdrawn'],
      ['an admin that is a number', 'OFFER_WITHDRAWN_BY_ADMIN', { admin: 12 }, 'Withdrawn'],
      ['an admin that is an object', 'OFFER_WITHDRAWN_BY_ADMIN', { admin: { name: 'Maria' } }, 'Withdrawn'],
      ['an empty admin', 'OFFER_WITHDRAWN_BY_ADMIN', { admin: '' }, 'Withdrawn'],
      ['a null admin', 'OFFER_WITHDRAWN_BY_ADMIN', { admin: null }, 'Withdrawn'],
    ]

    const sqlSaysLeft = (messageCode: string | null, messageParams: unknown, message: string | null) =>
      isDirtyEvent({ id: 'e', messageCode, messageParams, message } as Row)

    test.each(EVENTS)(
      '%s: the query finds it exactly when the cleaner has something to do',
      (_name, code, params, message) => {
        const cleaned = cleanedCopyRules.cleanedEventText(
          code,
          params as EventMessageParams | null,
          message,
          FIXED_SECRET
        )

        expect(cleaned !== null).toBe(sqlSaysLeft(code, params, message))
      }
    )

    test.each(EVENTS)('%s: after the cleaner, the query finds nothing more', (_name, code, params, message) => {
      const cleaned = cleanedCopyRules.cleanedEventText(
        code,
        params as EventMessageParams | null,
        message,
        FIXED_SECRET
      )
      if (!cleaned) return

      expect(sqlSaysLeft(code, cleaned.messageParams, cleaned.message)).toBe(false)
    })

    test('the run cleans every event the query finds, whatever the type of its values, and passes its check', async () => {
      const repo = new FakeCleanedCopyRepository()
      seedCopy(repo)
      repo.tables.DeliveryEvent = []
      EVENTS.forEach(([, code, params, message], index) => {
        repo.add('DeliveryEvent', {
          id: `ev-${String(index).padStart(2, '0')}`,
          messageCode: code,
          messageParams: params,
          message,
        })
      })

      const report = await new CleanedCopyService(repo as unknown as CleanedCopyRepository).make()

      expect(report.left).toEqual([])
      expect(JSON.stringify(repo.tables.DeliveryEvent)).not.toMatch(/side door|Eleni|maria@coop|39\.36/)
      expect(repo.rows('DeliveryEvent').every((row) => !isDirtyEvent(row))).toBe(true)
    })

    test('an event with an empty code loses its sentence, like one with no code', async () => {
      const repo = new FakeCleanedCopyRepository()
      seedCopy(repo)
      repo.add('DeliveryEvent', { id: 'ev-empty', messageCode: '', messageParams: null, message: 'Delivered to Eleni' })

      await new CleanedCopyService(repo as unknown as CleanedCopyRepository).make()

      expect(repo.get('DeliveryEvent', 'ev-empty').message).toBe('')
    })

    test('make() cleans a cancellation correction event while keeping from, to and charge fields, and passes its own check', async () => {
      const repo = new FakeCleanedCopyRepository()
      seedCopy(repo)
      repo.add('DeliveryEvent', {
        id: 'ev-corr',
        messageCode: 'CANCELLATION_CORRECTED_CHARGE_WAIVED',
        messageParams: {
          from: 'RESTAURANT',
          to: 'CUSTOMER',
          amount: 420,
          currency: 'EUR',
          chargeId: 'ch-1',
          note: 'Customer Eleni called',
        },
        message: 'Old correction sentence',
      })

      const service = new CleanedCopyService(repo as unknown as CleanedCopyRepository)
      const first = await service.make()

      expect(first.left).toEqual([])
      const cleaned = repo.get('DeliveryEvent', 'ev-corr')
      expect(cleaned.messageParams).toEqual({
        from: 'RESTAURANT',
        to: 'CUSTOMER',
        amount: 420,
        currency: 'EUR',
        chargeId: 'ch-1',
        note: '',
        noteErased: true,
      })
      expect(cleaned.messageParams).not.toHaveProperty('pointErased')
      expect(String(cleaned.message)).toContain('the restaurant')
      expect(String(cleaned.message)).toContain('the customer')
      expect(String(cleaned.message)).toContain('(text erased)')
      expect(String(cleaned.message)).not.toContain('Eleni')
      expect(String(cleaned.message)).not.toContain('server.enum')
      expect(String(cleaned.message)).not.toContain('(erased)')

      // A second run finds nothing left and makes no further update to the event.
      const updatesAfterFirst = repo.updatedEventIds.length
      const second = await service.make()
      expect(second.left).toEqual([])
      expect(repo.updatedEventIds.length).toBe(updatesAfterFirst)
    })
  })

  describe('a kept text that names a customer becomes a code (clause C1 to C3)', () => {
    const run = (repo: FakeCleanedCopyRepository) =>
      new CleanedCopyService(repo as unknown as CleanedCopyRepository).make()
    // A copy where no customer is known any more: the four sources hold nobody.
    const nobodyKnown = (repo: FakeCleanedCopyRepository) => {
      seedCopy(repo)
      Object.assign(repo.get('Delivery', 'del-1'), { dropoffName: '', dropoffPhoneNumber: '' })
      Object.assign(repo.get('DeliveryQuote', 'quote-1'), { dropoffName: null, dropoffPhoneNumber: null })
      Object.assign(repo.get('SavedCustomer', 'sc-1'), { name: '', phone: '' })
      Object.assign(repo.get('DataRequest', 'dr-1'), { phone: null })
    }
    const stepFor = (report: { changed: { step: string; rows: number }[] }, name: string) =>
      report.changed.find((change) => change.step.startsWith(`${name}:`))

    // Each searched text: its name in the report, where to put a value in it, and how to read it back.
    const KEPT: {
      name: string
      put: (repo: FakeCleanedCopyRepository, value: string) => void
      read: (repo: FakeCleanedCopyRepository) => unknown
    }[] = [
      ...['orderReference', 'externalId', 'externalStoreId', 'idempotencyKey'].map((column) => ({
        name: `Delivery.${column}`,
        put: (repo: FakeCleanedCopyRepository, value: string) => void (repo.get('Delivery', 'del-1')[column] = value),
        read: (repo: FakeCleanedCopyRepository) => repo.get('Delivery', 'del-1')[column],
      })),
      {
        name: 'Delivery.pickupBusinessName',
        put: (repo: FakeCleanedCopyRepository, value: string) =>
          void (repo.get('Delivery', 'del-1').pickupBusinessName = value),
        read: (repo: FakeCleanedCopyRepository) => repo.get('Delivery', 'del-1').pickupBusinessName,
      },
      {
        name: 'ProductReport.itemName',
        put: (repo, value) => void repo.add('ProductReport', { id: 'pr-1', deliveryId: 'del-1', itemName: value }),
        read: (repo) => repo.get('ProductReport', 'pr-1').itemName,
      },
      {
        name: 'PartnerBill.reference',
        put: (repo, value) => void repo.add('PartnerBill', { id: 'bill-ref', reference: value }),
        read: (repo) => repo.get('PartnerBill', 'bill-ref').reference,
      },
      {
        name: 'Payout.description',
        put: (repo, value) => void repo.add('Payout', { id: 'po-1', description: value }),
        read: (repo) => repo.get('Payout', 'po-1').description,
      },
      {
        name: 'Payout.statementDescriptor',
        put: (repo, value) => void repo.add('Payout', { id: 'po-2', statementDescriptor: value }),
        read: (repo) => repo.get('Payout', 'po-2').statementDescriptor,
      },
      {
        name: 'Refund.description',
        put: (repo, value) => void repo.add('Refund', { id: 'rf-1', description: value }),
        read: (repo) => repo.get('Refund', 'rf-1').description,
      },
    ]
    const addItemEvent = (repo: FakeCleanedCopyRepository, itemName: string) =>
      repo.add('DeliveryEvent', {
        id: 'ev-item',
        deliveryId: 'del-1',
        messageCode: 'PRODUCT_REPORTED_ITEM',
        messageParams: { kind: 'MISSING', itemName, source: 'RIDER' },
        message: `Reported MISSING: ${itemName} (RIDER)`,
      })

    test.each(KEPT.map((kept) => [kept.name, kept] as const))(
      '%s: a known customer\'s full name makes the text "Ref " and 8 hex characters, and the run does not refuse',
      async (name, kept) => {
        const repo = new FakeCleanedCopyRepository()
        seedCopy(repo)
        kept.put(repo, 'Eleni Papadaki')

        const report = await run(repo)

        const value = String(kept.read(repo))
        expect(value).toMatch(REF_CODE_RE)
        expect(value).not.toBe(plainRef('Eleni Papadaki'))
        expect(stepFor(report, name)?.rows).toBe(1)
        expect(report.left).toEqual([])
      }
    )

    test('the itemName value of an event: only that value is replaced, and its sentence is written again with the code', async () => {
      const repo = new FakeCleanedCopyRepository()
      seedCopy(repo)
      addItemEvent(repo, 'Eleni Papadaki')

      const report = await run(repo)

      const event = repo.get('DeliveryEvent', 'ev-item')
      const itemCode = String((event.messageParams as { itemName?: unknown }).itemName)
      expect(itemCode).toMatch(REF_CODE_RE)
      expect(itemCode).not.toBe(plainRef('Eleni Papadaki'))
      expect(event.messageParams).toEqual({ kind: 'MISSING', itemName: itemCode, source: 'RIDER' })
      expect(String(event.message)).toContain(itemCode)
      expect(String(event.message)).not.toContain('Eleni')
      expect(stepFor(report, 'DeliveryEvent.messageParams.itemName')?.rows).toBe(1)
      expect(report.left).toEqual([])
    })

    test('an event whose itemName names nobody is left as it is, sentence included', async () => {
      const repo = new FakeCleanedCopyRepository()
      seedCopy(repo)
      addItemEvent(repo, 'Pizza Margherita')

      await run(repo)

      expect(repo.get('DeliveryEvent', 'ev-item')).toMatchObject({
        messageParams: { kind: 'MISSING', itemName: 'Pizza Margherita', source: 'RIDER' },
        message: 'Reported MISSING: Pizza Margherita (RIDER)',
      })
    })

    test('a mobile or an email in a kept text becomes a code even when no customer is known any more', async () => {
      const repo = new FakeCleanedCopyRepository()
      nobodyKnown(repo)
      repo.get('Delivery', 'del-1').orderReference = 'Μαρία 6912345678'
      repo.add('PartnerBill', { id: 'bill-ref-1', reference: 'call 698 765 4321' })
      repo.add('Refund', { id: 'rf-1', description: 'kitchen@example.gr' })

      const report = await run(repo)

      const delCode = String(repo.get('Delivery', 'del-1').orderReference)
      const billCode = String(repo.get('PartnerBill', 'bill-ref-1').reference)
      const refundCode = String(repo.get('Refund', 'rf-1').description)
      expect(delCode).toMatch(REF_CODE_RE)
      expect(billCode).toMatch(REF_CODE_RE)
      expect(refundCode).toMatch(REF_CODE_RE)
      expect(delCode).not.toBe(plainRef('Μαρία 6912345678'))
      expect(billCode).not.toBe(plainRef('call 698 765 4321'))
      expect(refundCode).not.toBe(plainRef('kitchen@example.gr'))
      expect(new Set([delCode, billCode, refundCode]).size).toBe(3)
      expect(report.left).toEqual([])
    })

    test.each([
      ['Delivery', 'name', 'Order Zoe Alexiou'],
      ['Delivery', 'phone', 'call 24210 55501'],
      ['DeliveryQuote', 'name', 'Order Zoe Alexiou'],
      ['DeliveryQuote', 'phone', 'call 24210 55501'],
      ['SavedCustomer', 'name', 'Order Zoe Alexiou'],
      ['SavedCustomer', 'phone', 'call 24210 55501'],
      ['DataRequest', 'phone', 'call 24210 55501'],
    ])('a customer known only from %s (%s) is found: "%s"', async (source, _kind, text) => {
      const repo = new FakeCleanedCopyRepository()
      nobodyKnown(repo)
      // The text sits on another delivery, so it is the known customer and not the delivery's own that finds it.
      repo.add('Delivery', { id: 'del-2', orderReference: text, dropoffName: '' })
      const zoe = { name: 'Zoe Alexiou', phone: '24210 55501' }
      if (source === 'Delivery')
        Object.assign(repo.get('Delivery', 'del-1'), { dropoffName: zoe.name, dropoffPhoneNumber: zoe.phone })
      if (source === 'DeliveryQuote')
        Object.assign(repo.get('DeliveryQuote', 'quote-1'), { dropoffName: zoe.name, dropoffPhoneNumber: zoe.phone })
      if (source === 'SavedCustomer')
        Object.assign(repo.get('SavedCustomer', 'sc-1'), { name: zoe.name, phone: zoe.phone })
      if (source === 'DataRequest') Object.assign(repo.get('DataRequest', 'dr-1'), { phone: zoe.phone })

      await run(repo)

      const replaced = String(repo.get('Delivery', 'del-2').orderReference)
      expect(replaced).toMatch(REF_CODE_RE)
      expect(replaced).not.toBe(plainRef(text))
    })

    test('with nobody known the same texts stay', async () => {
      const repo = new FakeCleanedCopyRepository()
      nobodyKnown(repo)
      repo.add('Delivery', { id: 'del-2', orderReference: 'Order Zoe Alexiou call 24210 55501', dropoffName: '' })

      await run(repo)

      expect(repo.get('Delivery', 'del-2').orderReference).toBe('Order Zoe Alexiou call 24210 55501')
    })

    test("the same text gets the same code, so two legs of one order share a reference, also when only one leg's customer is still known", async () => {
      const repo = new FakeCleanedCopyRepository()
      seedCopy(repo)
      // One word of the customer's name: only the first leg's own customer still says so, the second leg's was erased.
      repo.get('Delivery', 'del-1').orderReference = 'Eleni #12'
      repo.add('Delivery', { id: 'del-2', orderReference: 'Eleni #12', dropoffName: '' })

      await run(repo)

      const leg1 = String(repo.get('Delivery', 'del-1').orderReference)
      const leg2 = String(repo.get('Delivery', 'del-2').orderReference)
      expect(leg1).toMatch(REF_CODE_RE)
      expect(leg1).not.toBe(plainRef('Eleni #12'))
      expect(leg2).toBe(leg1)
    })

    test('it is the first write, made while the customers are still known', async () => {
      const repo = new FakeCleanedCopyRepository()
      seedCopy(repo)
      repo.get('Delivery', 'del-1').orderReference = 'Eleni #12'

      await run(repo)

      expect(repo.firstWrite).toBe('replaceKeptText')
      expect(String(repo.get('Delivery', 'del-1').orderReference)).toMatch(REF_CODE_RE)
      expect(repo.get('Delivery', 'del-1').orderReference).not.toBe(plainRef('Eleni #12'))
      // And the customer was cleared after, as ever.
      expect(repo.get('Delivery', 'del-1').dropoffName).toBe('')
    })

    test('the search is made again: a text still found is in left, so the copy is not clean', async () => {
      const repo = new FakeCleanedCopyRepository()
      seedCopy(repo)
      repo.get('Delivery', 'del-1').orderReference = 'Eleni Papadaki'
      repo.skipKeptTextReplacement = true

      const report = await run(repo)

      expect(report.left).toContainEqual({ what: expect.stringContaining('Delivery.orderReference'), rows: 1 })
    })

    test('a clean copy reports one line per searched text with its number of rows, 0 included', async () => {
      const repo = new FakeCleanedCopyRepository()
      seedCopy(repo)

      const report = await run(repo)

      const allNames = KEPT_TYPED_TEXT.map(({ table, column, param }) => [table, column, param].filter(Boolean).join('.'))
      for (const name of allNames) {
        expect(stepFor(report, name)).toEqual({ step: `${name}: texts replaced by a code`, rows: 0 })
      }
      // 26 kept-text columns from spec 0078/0113 plus 8 settings text lines from spec 0114.
      expect(report.changed.filter((change) => change.step.endsWith(': texts replaced by a code'))).toHaveLength(34)
    })

    test('a second run replaces nothing more and changes nothing', async () => {
      const repo = new FakeCleanedCopyRepository()
      seedCopy(repo)
      repo.get('Delivery', 'del-1').orderReference = 'Eleni #12'
      repo.add('PartnerBill', { id: 'bill-ref-1', reference: 'Eleni Papadaki' })
      addItemEvent(repo, 'Eleni Papadaki')
      await run(repo)
      const afterFirst = JSON.stringify(repo.tables)

      const second = await run(repo)

      expect(JSON.stringify(repo.tables)).toBe(afterFirst)
      expect(second.left).toEqual([])
      const keptSteps = second.changed.filter((c) => c.step.endsWith(': texts replaced by a code'))
      expect(keptSteps).toHaveLength(34)
      for (const change of keptSteps) expect(change.rows).toBe(0)
    })

    test('only the four references on the delivery use its own customer: an item name or a bill reference with one word stays', async () => {
      const repo = new FakeCleanedCopyRepository()
      seedCopy(repo)
      repo.get('Delivery', 'del-1').externalStoreId = 'Eleni #12'
      repo.add('ProductReport', { id: 'pr-1', deliveryId: 'del-1', itemName: 'Eleni special' })
      repo.add('PartnerBill', { id: 'bill-ref-1', reference: 'Eleni' })
      addItemEvent(repo, 'Eleni special')

      await run(repo)

      expect(String(repo.get('Delivery', 'del-1').externalStoreId)).toMatch(REF_CODE_RE)
      expect(repo.get('Delivery', 'del-1').externalStoreId).not.toBe(plainRef('Eleni #12'))
      expect(repo.get('ProductReport', 'pr-1').itemName).toBe('Eleni special')
      expect(repo.get('PartnerBill', 'bill-ref-1').reference).toBe('Eleni')
      expect(repo.get('DeliveryEvent', 'ev-item').messageParams).toMatchObject({ itemName: 'Eleni special' })
    })

    test("a dish that shares one word with a customer's name stays; the full name inside an item is replaced", async () => {
      const repo = new FakeCleanedCopyRepository()
      seedCopy(repo)
      repo.add('Delivery', { id: 'del-m', dropoffName: 'Μαργαρίτα Κώστα', orderReference: 'N-9' })
      repo.add('ProductReport', { id: 'pr-dish', deliveryId: 'del-m', itemName: 'Πίτσα Μαργαρίτα' })
      repo.add('ProductReport', { id: 'pr-name', deliveryId: 'del-1', itemName: 'Pizza Eleni Papadaki' })

      await run(repo)

      expect(repo.get('ProductReport', 'pr-dish').itemName).toBe('Πίτσα Μαργαρίτα')
      expect(String(repo.get('ProductReport', 'pr-name').itemName)).toMatch(REF_CODE_RE)
      expect(repo.get('ProductReport', 'pr-name').itemName).not.toBe(plainRef('Pizza Eleni Papadaki'))
    })

    test('an order number beside a date, an ordinary reference and a code already made are left alone', async () => {
      const repo = new FakeCleanedCopyRepository()
      seedCopy(repo)
      repo.add('PartnerBill', { id: 'b-1', reference: '#6912 18/12/26' })
      repo.add('PartnerBill', { id: 'b-2', reference: 'INV-2026-12' })
      repo.add('PartnerBill', { id: 'b-3', reference: 'Ref 1a2b3c4d' })

      const report = await run(repo)

      expect(
        repo
          .rows('PartnerBill')
          .filter((row) => String(row.id).startsWith('b-'))
          .map((row) => row.reference)
      ).toEqual(['#6912 18/12/26', 'INV-2026-12', 'Ref 1a2b3c4d'])
      expect(report.left).toEqual([])
    })

    test('a customer called "Test Ref" has "Ref 12" replaced by a code and still passes the self-check cleanly', async () => {
      const repo = new FakeCleanedCopyRepository()
      seedCopy(repo)
      repo.add('Delivery', { id: 'del-ref', dropoffName: 'Test Ref', orderReference: 'Ref 12', dropoffPhoneNumber: '' })

      const report = await run(repo)

      expect(repo.get('Delivery', 'del-ref').orderReference).toMatch(/^Ref [0-9a-f]{8}$/)
      expect(report.left).toEqual([])
      const second = await run(repo)
      expect(second.left).toEqual([])
      expect(stepFor(second, 'Delivery.orderReference')?.rows).toBe(0)
    })

    test('reads every row of a kept text, past the first batch of 1000', async () => {
      const repo = new FakeCleanedCopyRepository()
      seedCopy(repo)
      for (let i = 1; i <= 1500; i++) {
        repo.add('Delivery', {
          id: `d-${String(i).padStart(4, '0')}`,
          orderReference: `ref ${i}`,
          dropoffName: 'Someone Else',
        })
      }
      repo.get('Delivery', 'd-1100').orderReference = 'Eleni Papadaki'
      repo.get('Delivery', 'd-1400').orderReference = 'Eleni Papadaki'

      const report = await run(repo)

      // By text: both rows hold the one text, so one text is replaced in two rows with the same code.
      const firstCode = String(repo.get('Delivery', 'd-1100').orderReference)
      expect(firstCode).toMatch(REF_CODE_RE)
      expect(firstCode).not.toBe(plainRef('Eleni Papadaki'))
      expect(repo.get('Delivery', 'd-1400').orderReference).toBe(firstCode)
      expect(stepFor(report, 'Delivery.orderReference')?.rows).toBe(2)
      expect(repo.keptTextReads).toBeGreaterThanOrEqual(2)
    })

    test('a very long text is answered, within a generous limit', async () => {
      const repo = new FakeCleanedCopyRepository()
      seedCopy(repo)
      repo.get('Delivery', 'del-1').orderReference = Array.from({ length: 20_000 }, (_, i) => String(i % 97)).join(' ')
      const started = Date.now()

      await run(repo)

      expect(Date.now() - started).toBeLessThan(15_000)
    })

    test('every other column is only checked at the end: a mobile in Location.city makes the copy not clean, unchanged', async () => {
      const repo = new FakeCleanedCopyRepository()
      seedCopy(repo)
      repo.get('Location', 'loc-customer').city = 'Volos 698 765 4321'

      const report = await run(repo)

      expect(report.left).toContainEqual({ what: 'Location.city: a mobile number', rows: 1 })
      expect(repo.get('Location', 'loc-customer').city).toBe('Volos 698 765 4321')
    })
  })

  describe('the restaurant name typed on an order (the eleventh searched text)', () => {
    const run = (repo: FakeCleanedCopyRepository) =>
      new CleanedCopyService(repo as unknown as CleanedCopyRepository).make()
    const pickupName = (repo: FakeCleanedCopyRepository, id = 'del-1') => repo.get('Delivery', id).pickupBusinessName
    const stepFor = (report: { changed: { step: string; rows: number }[] }, name: string) =>
      report.changed.find((change) => change.step.startsWith(`${name}:`))

    test.each([
      ['a Greek mobile', 'call 698 765 4321'],
      ['an email address', 'kitchen@example.gr'],
      ["a known customer's phone", 'call 24210 55501'],
      ["a known customer's full name", 'Eleni Papadaki'],
      ['a full name inside a longer text', 'Eleni Papadaki Grill'],
    ])('%s in it becomes a code, and the copy is clean', async (_name, text) => {
      const repo = new FakeCleanedCopyRepository()
      seedCopy(repo)
      Object.assign(repo.get('DeliveryQuote', 'quote-1'), { dropoffPhoneNumber: '24210 55501' })
      repo.get('Delivery', 'del-1').pickupBusinessName = text

      const report = await run(repo)

      expect(String(pickupName(repo))).toMatch(REF_CODE_RE)
      expect(pickupName(repo)).not.toBe(plainRef(text))
      expect(stepFor(report, 'Delivery.pickupBusinessName')?.rows).toBe(1)
      expect(report.left).toEqual([])
    })

    test("the delivery's own customer's first name alone does not count there: it may be a restaurant's name", async () => {
      const repo = new FakeCleanedCopyRepository()
      seedCopy(repo)
      repo.get('Delivery', 'del-1').pickupBusinessName = 'Eleni'

      const report = await run(repo)

      expect(pickupName(repo)).toBe('Eleni')
      expect(report.left).toEqual([])
    })

    describe("a text that is exactly a restaurant's own name", () => {
      // A restaurant that orders for itself: its name is also a customer's full name.
      const restaurantCalledLikeACustomer = (repo: FakeCleanedCopyRepository) => {
        seedCopy(repo)
        repo.add('Partner', { id: 'partner-eleni', name: 'Eleni Papadaki', pickupLocationId: 'loc-pickup' })
        repo.add('Delivery', {
          id: 'del-2',
          pickupBusinessName: 'Eleni Papadaki',
          orderReference: 'N-2',
          dropoffName: '',
        })
        repo.get('Delivery', 'del-1').pickupBusinessName = 'Eleni Papadaki'
      }

      test('stays on every order, also when a customer has that same name, and is not reported in left', async () => {
        const repo = new FakeCleanedCopyRepository()
        restaurantCalledLikeACustomer(repo)

        const report = await run(repo)

        expect(pickupName(repo, 'del-1')).toBe('Eleni Papadaki')
        expect(pickupName(repo, 'del-2')).toBe('Eleni Papadaki')
        expect(stepFor(report, 'Delivery.pickupBusinessName')?.rows).toBe(0)
        expect(report.left).toEqual([])
      })

      test('a text that only contains it is replaced', async () => {
        const repo = new FakeCleanedCopyRepository()
        restaurantCalledLikeACustomer(repo)
        repo.add('Delivery', {
          id: 'del-3',
          pickupBusinessName: 'Eleni Papadaki Grill',
          orderReference: 'N-3',
          dropoffName: '',
        })

        await run(repo)

        expect(String(pickupName(repo, 'del-3'))).toMatch(REF_CODE_RE)
        expect(pickupName(repo, 'del-3')).not.toBe(plainRef('Eleni Papadaki Grill'))
        expect(pickupName(repo, 'del-1')).toBe('Eleni Papadaki')
      })

      test('the exception is for this column only: an orderReference that equals it and names a customer is replaced', async () => {
        const repo = new FakeCleanedCopyRepository()
        restaurantCalledLikeACustomer(repo)
        repo.get('Delivery', 'del-2').orderReference = 'Eleni Papadaki'

        await run(repo)

        expect(String(repo.get('Delivery', 'del-2').orderReference)).toMatch(REF_CODE_RE)
        expect(repo.get('Delivery', 'del-2').orderReference).not.toBe(plainRef('Eleni Papadaki'))
        expect(pickupName(repo, 'del-2')).toBe('Eleni Papadaki')
      })

      test("the restaurant's own name in Partner is never changed", async () => {
        const repo = new FakeCleanedCopyRepository()
        restaurantCalledLikeACustomer(repo)

        await run(repo)

        expect(repo.get('Partner', 'partner-eleni').name).toBe('Eleni Papadaki')
        expect(repo.get('Partner', 'partner-1').name).toBe('Nosh')
      })

      test('a restaurant name that names nobody stays too', async () => {
        const repo = new FakeCleanedCopyRepository()
        seedCopy(repo)

        await run(repo)

        expect(pickupName(repo)).toBe('Nosh')
      })
    })
  })

  describe("admins' shift date notes and removal reason labels (spec 0113)", () => {
    const run = (repo: FakeCleanedCopyRepository) =>
      new CleanedCopyService(repo as unknown as CleanedCopyRepository).make()

    test('replaces a shift date note in ShiftDateChange, ShiftSlotChange and SettingChange while keeping all other JSON keys and without treating history rows as events', async () => {
      const repo = new FakeCleanedCopyRepository()
      seedCopy(repo)
      const note = 'Κλειστά, πάρτε τον Νίκο 6941234567'

      repo.add('ShiftDateChange', {
        id: 'sdc-1',
        date: '2026-12-28',
        closed: false,
        riderCap: 2,
        note,
        changedByUserId: 'u-admin',
      })
      repo.add('ShiftSlotChange', {
        id: 'ssc-1',
        action: 'DATE_CHANGED',
        changedByUserId: 'u-admin',
        before: { date: '2026-12-28', startMinute: 600, endMinute: 900, closed: true, riderCap: null, note },
        after: { date: '2026-12-28', startMinute: 600, endMinute: 900, closed: false, riderCap: 2, note },
      })
      repo.add('SettingChange', {
        id: 'sc-shift-1',
        key: SHIFT_DATE_KEY,
        changedByUserId: 'u-admin',
        oldValue: { date: '2026-12-28', startMinute: 600, endMinute: 900, closed: true, riderCap: null, note },
        newValue: { date: '2026-12-28', startMinute: 600, endMinute: 900, closed: false, riderCap: 2, note },
      })

      const report = await run(repo)

      expect(report.left).toEqual([])
      const code = String(repo.get('ShiftDateChange', 'sdc-1').note)
      expect(code).toMatch(REF_CODE_RE)
      expect(code).not.toBe(plainRef(note))
      expect(repo.get('ShiftDateChange', 'sdc-1')).toMatchObject({
        date: '2026-12-28',
        closed: false,
        riderCap: 2,
        note: code,
        changedByUserId: 'u-admin',
      })
      expect(repo.get('ShiftSlotChange', 'ssc-1')).toMatchObject({
        before: { date: '2026-12-28', startMinute: 600, endMinute: 900, closed: true, riderCap: null, note: code },
        after: { date: '2026-12-28', startMinute: 600, endMinute: 900, closed: false, riderCap: 2, note: code },
      })
      expect(repo.get('SettingChange', 'sc-shift-1')).toMatchObject({
        oldValue: { date: '2026-12-28', startMinute: 600, endMinute: 900, closed: true, riderCap: null, note: code },
        newValue: { date: '2026-12-28', startMinute: 600, endMinute: 900, closed: false, riderCap: 2, note: code },
      })
    })

    test('replaces removal reason labels independently for English and Greek and rewrites DeliveryEvent sentences from the cleaned params', async () => {
      const repo = new FakeCleanedCopyRepository()
      seedCopy(repo)
      const dirtyEl = 'Βλάβη, κάλεσε 6941234567'
      const dirtyEn = 'Call Nikos 6947654321'

      repo.add('DeliveryEvent', {
        id: 'ev-rem-el',
        deliveryId: 'del-1',
        messageCode: 'REMOVAL_REQUESTED',
        messageParams: { label: 'Bike breakdown', labelEl: dirtyEl },
        message: 'Removal requested: Bike breakdown',
      })
      repo.add('DeliveryEvent', {
        id: 'ev-rem-en',
        deliveryId: 'del-1',
        messageCode: 'REMOVAL_REQUESTED',
        messageParams: { label: dirtyEn, labelEl: 'Βλάβη μηχανής' },
        message: `Removal requested: ${dirtyEn}`,
      })
      repo.add('SettingChange', {
        id: 'sc-rem-1',
        key: 'removalReason',
        oldValue: { label: 'Bike breakdown', labelEl: dirtyEl, paidToRider: true },
        newValue: { label: dirtyEn, labelEl: 'Βλάβη μηχανής', paidToRider: false },
      })

      const report = await run(repo)

      expect(report.left).toEqual([])
      const evEl = repo.get('DeliveryEvent', 'ev-rem-el')
      const elCode = String((evEl.messageParams as { labelEl?: unknown }).labelEl)
      expect(elCode).toMatch(REF_CODE_RE)
      expect(elCode).not.toBe(plainRef(dirtyEl))
      expect(evEl.messageParams).toEqual({ label: 'Bike breakdown', labelEl: elCode })
      expect(evEl.message).toBe(
        renderEventMessage('en', 'REMOVAL_REQUESTED', evEl.messageParams as EventMessageParams)
      )

      const evEn = repo.get('DeliveryEvent', 'ev-rem-en')
      const enCode = String((evEn.messageParams as { label?: unknown }).label)
      expect(enCode).toMatch(REF_CODE_RE)
      expect(enCode).not.toBe(plainRef(dirtyEn))
      expect(enCode).not.toBe(elCode)
      expect(evEn.messageParams).toEqual({ label: enCode, labelEl: 'Βλάβη μηχανής' })
      expect(evEn.message).toBe(
        renderEventMessage('en', 'REMOVAL_REQUESTED', evEn.messageParams as EventMessageParams)
      )
      expect(String(evEn.message)).toContain(enCode)
      expect(String(evEn.message)).not.toContain('6947654321')

      expect(repo.get('SettingChange', 'sc-rem-1')).toMatchObject({
        oldValue: { label: 'Bike breakdown', labelEl: elCode, paidToRider: true },
        newValue: { label: enCode, labelEl: 'Βλάβη μηχανής', paidToRider: false },
      })
    })

    test('with skipKeptTextReplacement, reports SettingChange.oldValue.note and a label place with the count of DIFFERENT texts (not rows), marks not clean, and leaks no text (AC-5)', async () => {
      const repo = new FakeCleanedCopyRepository()
      seedCopy(repo)
      repo.skipKeptTextReplacement = true

      const repeatedNote = 'Κλειστά, πάρτε τον Νίκο 6941234567'
      const secondNote = 'Γράψτε στο nikos@example.gr'
      const repeatedLabel = 'Κάλεσε 6949999999'
      const secondLabel = 'Email maria@example.gr'

      // Same text in two rows, another text in a third -> 2 different texts, not 3 rows.
      repo.add('SettingChange', { id: 'sc-n1', key: SHIFT_DATE_KEY, oldValue: { note: repeatedNote }, newValue: null })
      repo.add('SettingChange', { id: 'sc-n2', key: SHIFT_DATE_KEY, oldValue: { note: repeatedNote }, newValue: null })
      repo.add('SettingChange', { id: 'sc-n3', key: SHIFT_DATE_KEY, oldValue: { note: secondNote }, newValue: null })

      repo.add('SettingChange', { id: 'sc-l1', key: 'removalReason', oldValue: null, newValue: { labelEl: repeatedLabel } })
      repo.add('SettingChange', { id: 'sc-l2', key: 'removalReason', oldValue: null, newValue: { labelEl: repeatedLabel } })
      repo.add('SettingChange', { id: 'sc-l3', key: 'removalReason', oldValue: null, newValue: { labelEl: secondLabel } })

      repo.add('RemovalReason', { id: 'rr-1', label: 'Safe 1', labelEl: repeatedLabel })
      repo.add('RemovalReason', { id: 'rr-2', label: 'Safe 2', labelEl: repeatedLabel })
      repo.add('RemovalReason', { id: 'rr-3', label: 'Safe 3', labelEl: secondLabel })

      const report = await run(repo)

      expect(report.left.length).toBeGreaterThan(0)
      expect(report.left).toContainEqual({
        what: "SettingChange.oldValue.note: a customer's name, a phone or an email",
        rows: 2,
      })
      expect(report.left).toContainEqual({
        what: "SettingChange.newValue.labelEl: a customer's name, a phone or an email",
        rows: 2,
      })
      expect(report.left).toContainEqual({
        what: "RemovalReason.labelEl: a customer's name, a phone or an email",
        rows: 2,
      })

      const serialized = JSON.stringify(report)
      for (const secret of [
        repeatedNote,
        secondNote,
        repeatedLabel,
        secondLabel,
        '6941234567',
        '6949999999',
        'nikos@example.gr',
        'maria@example.gr',
      ]) {
        expect(serialized).not.toContain(secret)
      }
    })

    test('keeps the stricter pattern on spec 0113 notes and the final scan: a mobile glued to a Latin word stays untouched and clean (spec 0114 Consequences)', async () => {
      const repo = new FakeCleanedCopyRepository()
      seedCopy(repo)
      const gluedBefore = 'Bonus6941234567'
      const gluedAfter = 'Bonus 6941234567x'

      repo.add('ShiftDateChange', {
        id: 'sdc-glued',
        date: '2026-12-29',
        closed: false,
        riderCap: 2,
        note: gluedBefore,
        changedByUserId: 'u-admin',
      })
      repo.add('SettingChange', {
        id: 'sc-shift-glued',
        key: SHIFT_DATE_KEY,
        changedByUserId: 'u-admin',
        oldValue: { date: '2026-12-29', note: gluedBefore },
        newValue: { date: '2026-12-29', note: gluedAfter },
      })

      const report = await run(repo)

      expect(report.left).toEqual([])
      expect(repo.get('ShiftDateChange', 'sdc-glued').note).toBe(gluedBefore)
      expect(repo.get('SettingChange', 'sc-shift-glued')).toMatchObject({
        oldValue: { date: '2026-12-29', note: gluedBefore },
        newValue: { date: '2026-12-29', note: gluedAfter },
      })
    })

    test('cleans a backup that does not have the ShiftDateChange table without error (AC-6)', async () => {
      const repo = new FakeCleanedCopyRepository()
      seedCopy(repo)
      repo.schema = repo.schema.filter((c) => c.table !== 'ShiftDateChange')
      const dirtyLabel = 'Κάλεσε 6941234567'
      repo.add('RemovalReason', { id: 'rr-old', label: 'Other', labelEl: dirtyLabel })

      const report = await run(repo)

      expect(report.left).toEqual([])
      expect(report.changed.some((c) => c.step.startsWith('ShiftDateChange.'))).toBe(false)
      expect(String(repo.get('RemovalReason', 'rr-old').labelEl)).toMatch(REF_CODE_RE)
      expect(repo.get('RemovalReason', 'rr-old').labelEl).not.toBe(plainRef(dirtyLabel))
    })
  })

  describe('payout policy names, chat replies and policy codes (spec 0114)', () => {
    const run = (repo: FakeCleanedCopyRepository) =>
      new CleanedCopyService(repo as unknown as CleanedCopyRepository).make()

    test('prints the 26 kept-text lines followed by exactly the twenty spec 0114 lines in order, also at 0 (AC-5)', async () => {
      const repo = new FakeCleanedCopyRepository()
      seedCopy(repo)

      const report = await run(repo)

      expect(report.left).toEqual([])
      // Written out by hand from the spec's "Report lines" section so a deleted key in the source fails this test.
      expect(report.changed.slice(26, 46)).toEqual([
        { step: 'Config.reassignmentPayoutPolicyNames: texts replaced by a code', rows: 0 },
        { step: 'Config.chatQuickRepliesDispatch: texts replaced by a code', rows: 0 },
        { step: 'Config.chatQuickRepliesDispatchPartner: texts replaced by a code', rows: 0 },
        { step: 'Config.chatQuickRepliesCourier: texts replaced by a code', rows: 0 },
        { step: 'SettingChange.reassignmentPayoutPolicyNames: texts replaced by a code', rows: 0 },
        { step: 'SettingChange.chatQuickRepliesDispatch: texts replaced by a code', rows: 0 },
        { step: 'SettingChange.chatQuickRepliesDispatchPartner: texts replaced by a code', rows: 0 },
        { step: 'SettingChange.chatQuickRepliesCourier: texts replaced by a code', rows: 0 },
        { step: 'Config.reassignmentPayoutPolicies: policy codes replaced', rows: 0 },
        { step: 'Config.reassignmentPayoutPolicyNames: policy codes replaced', rows: 0 },
        { step: 'Config.reassignmentPayoutDefaultPolicy: policy codes replaced', rows: 0 },
        { step: 'Config.cancellationPayoutPolicy: policy codes replaced', rows: 0 },
        { step: 'SettingChange.reassignmentPayoutPolicies: policy codes replaced', rows: 0 },
        { step: 'SettingChange.reassignmentPayoutPolicyNames: policy codes replaced', rows: 0 },
        { step: 'SettingChange.reassignmentPayoutDefaultPolicy: policy codes replaced', rows: 0 },
        { step: 'SettingChange.cancellationPayoutPolicy: policy codes replaced', rows: 0 },
        { step: 'Delivery.cancellationPayoutPolicy: policy codes replaced', rows: 0 },
        { step: 'DeliveryRemovalRequest.payPolicy: policy codes replaced', rows: 0 },
        { step: 'CourierCompensation.policy: policy codes replaced', rows: 0 },
        { step: 'DeliveryEvent.messageParams.policy: policy codes replaced', rows: 0 },
      ])
    })

    test('with replacing switched off, reports each place with the number of DIFFERENT texts or codes, is not clean, and leaks no text or code (AC-5)', async () => {
      const repo = new FakeCleanedCopyRepository()
      seedCopy(repo)
      repo.skipSettingsReplacement = true
      repo.skipKeptTextReplacement = true
      repo.skipEventUpdates = true

      const code1 = 'BONUS_6941234567'
      const code2 = 'NIKOS_EXAMPLE_GR'
      const badText1 = 'Μπόνους 6941234567'
      const badText2 = 'nikos@example.gr'
      const chat1 = 'Κάλεσε 6942222222'
      const chat2 = 'mail dispatch@example.gr'

      // Config: put duplicates so counts prove DIFFERENT texts/codes, not total occurrences.
      repo.add('Config', {
        key: ConfigKey.REASSIGNMENT_PAYOUT_POLICIES,
        type: 'JSON',
        value: JSON.stringify({ FULL_COMPENSATION: 100, [code1]: 75, [code2]: 50 }),
      })
      repo.add('Config', {
        key: ConfigKey.REASSIGNMENT_PAYOUT_POLICY_NAMES,
        type: 'JSON',
        value: JSON.stringify({
          // badText1 appears twice (el and en of another policy), badText2 once -> 2 different texts, 2 different codes.
          [code1]: { el: badText1, en: 'Bonus 6941234567' },
          [code2]: { el: badText1, en: badText2 },
        }),
      })
      repo.add('Config', {
        key: ConfigKey.REASSIGNMENT_PAYOUT_DEFAULT_POLICY,
        type: 'STRING',
        value: code1,
      })
      repo.add('Config', {
        key: ConfigKey.CANCELLATION_PAYOUT_POLICY,
        type: 'STRING',
        value: code2,
      })
      // Repeated chat1 twice + chat2 once in each list -> 2 different texts per list.
      for (const key of [
        ConfigKey.CHAT_QUICK_REPLIES_DISPATCH,
        ConfigKey.CHAT_QUICK_REPLIES_DISPATCH_PARTNER,
        ConfigKey.CHAT_QUICK_REPLIES_COURIER,
      ]) {
        repo.add('Config', {
          key,
          type: 'JSON',
          value: JSON.stringify([{ el: chat1, en: chat1 }, { el: chat2, en: 'Safe' }]),
        })
      }

      // SettingChange: repeat the same texts/codes across oldValue, newValue and two rows -> counts stay DIFFERENT ones.
      repo.add('SettingChange', {
        id: 'sc-pol-1',
        key: ConfigKey.REASSIGNMENT_PAYOUT_POLICIES,
        oldValue: { [code1]: 80 },
        newValue: { [code1]: 75, [code2]: 50 },
      })
      repo.add('SettingChange', {
        id: 'sc-names-1',
        key: ConfigKey.REASSIGNMENT_PAYOUT_POLICY_NAMES,
        oldValue: { [code1]: { el: badText1, en: badText1 } },
        newValue: { [code1]: { el: badText1, en: badText2 }, [code2]: { el: badText1, en: badText2 } },
      })
      repo.add('SettingChange', {
        id: 'sc-def-1',
        key: ConfigKey.REASSIGNMENT_PAYOUT_DEFAULT_POLICY,
        oldValue: code1,
        newValue: code2,
      })
      repo.add('SettingChange', {
        id: 'sc-def-2',
        key: ConfigKey.REASSIGNMENT_PAYOUT_DEFAULT_POLICY,
        oldValue: code1,
        newValue: code1,
      })
      repo.add('SettingChange', {
        id: 'sc-can-1',
        key: ConfigKey.CANCELLATION_PAYOUT_POLICY,
        oldValue: code1,
        newValue: code1,
      })
      for (const [idx, key] of [
        ConfigKey.CHAT_QUICK_REPLIES_DISPATCH,
        ConfigKey.CHAT_QUICK_REPLIES_DISPATCH_PARTNER,
        ConfigKey.CHAT_QUICK_REPLIES_COURIER,
      ].entries()) {
        repo.add('SettingChange', {
          id: `sc-chat-${idx}-a`,
          key,
          oldValue: [chat1, chat1],
          newValue: [chat1, chat2],
        })
        repo.add('SettingChange', {
          id: `sc-chat-${idx}-b`,
          key,
          oldValue: [chat2],
          newValue: null,
        })
      }

      // Non-settings places: 3 rows with 2 different bad codes each.
      repo.get('Delivery', 'del-1').cancellationPayoutPolicy = code1
      repo.add('Delivery', { id: 'del-2', cancellationPayoutPolicy: code1, dropoffName: '' })
      repo.add('Delivery', { id: 'del-3', cancellationPayoutPolicy: code2, dropoffName: '' })

      repo.add('DeliveryRemovalRequest', { id: 'rr-1', payPolicy: code1, label: 'Safe' })
      repo.add('DeliveryRemovalRequest', { id: 'rr-2', payPolicy: code1, label: 'Safe' })
      repo.add('DeliveryRemovalRequest', { id: 'rr-3', payPolicy: code2, label: 'Safe' })

      repo.get('CourierCompensation', 'cc-1').policy = code1
      repo.add('CourierCompensation', { id: 'cc-2', policy: code1 })
      repo.add('CourierCompensation', { id: 'cc-3', policy: code2 })

      repo.add('DeliveryEvent', {
        id: 'ev-pol-1',
        messageCode: 'CANCELLATION_PAY',
        messageParams: { courierId: 'c1', amount: 350, currency: 'EUR', policy: code1, cancelledBy: 'RESTAURANT' },
        message: 'Paid',
      })
      repo.add('DeliveryEvent', {
        id: 'ev-pol-2',
        messageCode: 'CANCELLATION_PAY',
        messageParams: { courierId: 'c1', amount: 350, currency: 'EUR', policy: code1, cancelledBy: 'RESTAURANT' },
        message: 'Paid',
      })
      repo.add('DeliveryEvent', {
        id: 'ev-pol-3',
        messageCode: 'CANCELLATION_PAY',
        messageParams: { courierId: 'c1', amount: 350, currency: 'EUR', policy: code2, cancelledBy: 'RESTAURANT' },
        message: 'Paid',
      })

      const report = await run(repo)

      expect(report.left.length).toBeGreaterThan(0)
      const expectedLeft = [
        // 8 text places (Config.reassignmentPayoutPolicyNames has badText1, 'Bonus 6941234567', badText2 = 3 different texts)
        { what: "Config.reassignmentPayoutPolicyNames: a customer's name, a phone or an email", rows: 3 },
        { what: "Config.chatQuickRepliesDispatch: a customer's name, a phone or an email", rows: 2 },
        { what: "Config.chatQuickRepliesDispatchPartner: a customer's name, a phone or an email", rows: 2 },
        { what: "Config.chatQuickRepliesCourier: a customer's name, a phone or an email", rows: 2 },
        { what: "SettingChange.reassignmentPayoutPolicyNames: a customer's name, a phone or an email", rows: 2 },
        { what: "SettingChange.chatQuickRepliesDispatch: a customer's name, a phone or an email", rows: 2 },
        { what: "SettingChange.chatQuickRepliesDispatchPartner: a customer's name, a phone or an email", rows: 2 },
        { what: "SettingChange.chatQuickRepliesCourier: a customer's name, a phone or an email", rows: 2 },
        // 12 code places
        { what: "Config.reassignmentPayoutPolicies: a policy code with a customer's name, a phone or an email", rows: 2 },
        { what: "Config.reassignmentPayoutPolicyNames: a policy code with a customer's name, a phone or an email", rows: 2 },
        { what: "Config.reassignmentPayoutDefaultPolicy: a policy code with a customer's name, a phone or an email", rows: 1 },
        { what: "Config.cancellationPayoutPolicy: a policy code with a customer's name, a phone or an email", rows: 1 },
        { what: "SettingChange.reassignmentPayoutPolicies: a policy code with a customer's name, a phone or an email", rows: 2 },
        { what: "SettingChange.reassignmentPayoutPolicyNames: a policy code with a customer's name, a phone or an email", rows: 2 },
        { what: "SettingChange.reassignmentPayoutDefaultPolicy: a policy code with a customer's name, a phone or an email", rows: 2 },
        { what: "SettingChange.cancellationPayoutPolicy: a policy code with a customer's name, a phone or an email", rows: 1 },
        { what: "Delivery.cancellationPayoutPolicy: a policy code with a customer's name, a phone or an email", rows: 2 },
        { what: "DeliveryRemovalRequest.payPolicy: a policy code with a customer's name, a phone or an email", rows: 2 },
        { what: "CourierCompensation.policy: a policy code with a customer's name, a phone or an email", rows: 2 },
        { what: "DeliveryEvent.messageParams.policy: a policy code with a customer's name, a phone or an email", rows: 2 },
      ]
      for (const entry of expectedLeft) {
        expect(report.left).toContainEqual(entry)
      }

      // No text, phone, email or policy code may appear anywhere in the report.
      const serialized = JSON.stringify(report)
      for (const secret of [
        code1,
        code2,
        badText1,
        badText2,
        'Bonus 6941234567',
        chat1,
        chat2,
        '6941234567',
        '6942222222',
        'nikos@example.gr',
        'dispatch@example.gr',
      ]) {
        expect(serialized).not.toContain(secret)
      }
    })

    test('two changed values (oldValue and newValue) in one SettingChange row count as one row, and a row with both text and code counts once in each line', async () => {
      const repo = new FakeCleanedCopyRepository()
      seedCopy(repo)

      repo.add('SettingChange', {
        id: 'sc-both-names',
        key: ConfigKey.REASSIGNMENT_PAYOUT_POLICY_NAMES,
        oldValue: { BONUS_6941234567: { el: 'Μπόνους 6941234567', en: 'Bonus 6941234567' } },
        newValue: { BONUS_6941234567: { el: 'Μπόνους 6949999999', en: 'Bonus 6941234567' } },
      })
      repo.add('SettingChange', {
        id: 'sc-both-chat',
        key: ConfigKey.CHAT_QUICK_REPLIES_DISPATCH,
        oldValue: [{ el: 'Κάλεσε 6941111111', en: 'Safe' }],
        newValue: [{ el: 'Κάλεσε 6942222222', en: 'Safe' }],
      })
      repo.add('SettingChange', {
        id: 'sc-both-default',
        key: ConfigKey.REASSIGNMENT_PAYOUT_DEFAULT_POLICY,
        oldValue: 'BONUS_6941234567',
        newValue: 'BONUS_6948888888',
      })

      const report = await run(repo)
      const countOf = (step: string) => report.changed.find((c) => c.step === step)?.rows

      expect(report.left).toEqual([])
      expect(countOf('SettingChange.reassignmentPayoutPolicyNames: texts replaced by a code')).toBe(1)
      expect(countOf('SettingChange.reassignmentPayoutPolicyNames: policy codes replaced')).toBe(1)
      expect(countOf('SettingChange.chatQuickRepliesDispatch: texts replaced by a code')).toBe(1)
      expect(countOf('SettingChange.reassignmentPayoutDefaultPolicy: policy codes replaced')).toBe(1)
    })

    test('writes the settings after the orders, removal requests, payments and events', async () => {
      const repo = new FakeCleanedCopyRepository()
      seedCopy(repo)
      const code = 'NIKOS_EXAMPLE_GR'

      repo.add('Config', {
        key: ConfigKey.REASSIGNMENT_PAYOUT_POLICY_NAMES,
        type: 'JSON',
        value: JSON.stringify({ [code]: { el: 'Νίκος', en: 'nikos@example.gr' } }),
      })
      repo.get('Delivery', 'del-1').cancellationPayoutPolicy = code
      repo.add('DeliveryRemovalRequest', { id: 'rr-order', payPolicy: code, label: 'Safe' })
      repo.get('CourierCompensation', 'cc-1').policy = code
      repo.add('DeliveryEvent', {
        id: 'ev-order',
        messageCode: 'CANCELLATION_PAY',
        messageParams: { courierId: 'courier-active-1', amount: 350, currency: 'EUR', policy: code, cancelledBy: 'RESTAURANT' },
        message: 'Paid',
      })

      const report = await run(repo)
      expect(report.left).toEqual([])

      const settingsAt = repo.writeLog.indexOf('replaceSettings')
      const deliveryAt = repo.writeLog.indexOf('replaceKeptText:Delivery.cancellationPayoutPolicy')
      const removalAt = repo.writeLog.indexOf('replaceKeptText:DeliveryRemovalRequest.payPolicy')
      const compensationAt = repo.writeLog.indexOf('replaceKeptText:CourierCompensation.policy')
      const eventAt = repo.writeLog.indexOf('updateEventText:ev-order')

      expect(settingsAt).toBeGreaterThan(-1)
      expect(deliveryAt).toBeGreaterThan(-1)
      expect(removalAt).toBeGreaterThan(-1)
      expect(compensationAt).toBeGreaterThan(-1)
      expect(eventAt).toBeGreaterThan(-1)
      expect(deliveryAt).toBeLessThan(settingsAt)
      expect(removalAt).toBeLessThan(settingsAt)
      expect(compensationAt).toBeLessThan(settingsAt)
      expect(eventAt).toBeLessThan(settingsAt)
    })

    test('a code from the first search that is still somewhere counts as left even after its email name in settings has been replaced (AC-5)', async () => {
      const repo = new FakeCleanedCopyRepository()
      seedCopy(repo)
      // Settings ARE written (so nikos@example.gr becomes a Ref code and no longer proves NIKOS_EXAMPLE_GR),
      // while replacing in CourierCompensation and DeliveryEvent is skipped.
      repo.skipKeptTextReplacement = true
      repo.skipEventUpdates = true

      const emailCode = 'NIKOS_EXAMPLE_GR'
      repo.add('Config', {
        key: ConfigKey.REASSIGNMENT_PAYOUT_POLICY_NAMES,
        type: 'JSON',
        value: JSON.stringify({ [emailCode]: { el: 'Παλιό', en: 'nikos@example.gr' } }),
      })
      repo.get('CourierCompensation', 'cc-1').policy = emailCode
      repo.add('DeliveryEvent', {
        id: 'ev-email-left',
        messageCode: 'CANCELLATION_PAY',
        messageParams: {
          courierId: 'courier-active-1',
          amount: 350,
          currency: 'EUR',
          policy: emailCode,
          cancelledBy: 'RESTAURANT',
        },
        message: 'Paid',
      })

      const report = await run(repo)

      // Confirm the settings row really was replaced (the email name is gone from Config).
      const configNames = repo.rows('Config').find((r) => r.key === ConfigKey.REASSIGNMENT_PAYOUT_POLICY_NAMES)
      expect(String(configNames?.value)).not.toContain('nikos@example.gr')
      expect(String(configNames?.value)).not.toContain(emailCode)

      // Even without the email name, the second search still catches the email code left in payment and event.
      expect(report.left).toContainEqual({
        what: "CourierCompensation.policy: a policy code with a customer's name, a phone or an email",
        rows: 1,
      })
      expect(report.left).toContainEqual({
        what: "DeliveryEvent.messageParams.policy: a policy code with a customer's name, a phone or an email",
        rows: 1,
      })
      expect(JSON.stringify(report)).not.toContain(emailCode)
    })

    test('with replacing switched off, reports glued policy names, chat replies and codes in left without leaking them (AC-5)', async () => {
      const repo = new FakeCleanedCopyRepository()
      seedCopy(repo)
      repo.skipSettingsReplacement = true
      repo.skipKeptTextReplacement = true
      repo.skipEventUpdates = true

      const gluedCode = 'BONUS6941234567'
      const gluedName = 'Bonus6941234567'
      const gluedChat = 'Πάρε tel6941234567'

      repo.add('Config', {
        key: ConfigKey.REASSIGNMENT_PAYOUT_POLICY_NAMES,
        type: 'JSON',
        value: JSON.stringify({ [gluedCode]: { el: 'Ασφαλές', en: gluedName } }),
      })
      repo.add('Config', {
        key: ConfigKey.CHAT_QUICK_REPLIES_DISPATCH,
        type: 'JSON',
        value: JSON.stringify([{ el: gluedChat, en: 'Safe' }]),
      })
      repo.get('CourierCompensation', 'cc-1').policy = gluedCode

      const report = await run(repo)

      expect(report.left).toContainEqual({
        what: "Config.reassignmentPayoutPolicyNames: a customer's name, a phone or an email",
        rows: 1,
      })
      expect(report.left).toContainEqual({
        what: "Config.reassignmentPayoutPolicyNames: a policy code with a customer's name, a phone or an email",
        rows: 1,
      })
      expect(report.left).toContainEqual({
        what: "Config.chatQuickRepliesDispatch: a customer's name, a phone or an email",
        rows: 1,
      })
      expect(report.left).toContainEqual({
        what: "CourierCompensation.policy: a policy code with a customer's name, a phone or an email",
        rows: 1,
      })
      const serialized = JSON.stringify(report)
      expect(serialized).not.toContain(gluedCode)
      expect(serialized).not.toContain(gluedName)
      expect(serialized).not.toContain(gluedChat)
      expect(serialized).not.toContain('6941234567')
    })
  })

  describe('single transaction, run lock, time limit, and commit ordering (spec 0116, AC-2, AC-5, AC-7, AC-8)', () => {
    test('refuses at once with the exact sentence and makes no writes when takeRunLock returns false (AC-8)', async () => {
      const repo = new FakeCleanedCopyRepository()
      seedCopy(repo)
      repo.runLockAvailable = false
      const snapshot = JSON.stringify(repo.tables)
      const service = new CleanedCopyService(repo as unknown as CleanedCopyRepository)

      const caught = await service.make().then(
        () => null,
        (error: unknown) => error as Error
      )

      expect(caught).toBeInstanceOf(CleanedCopyRefused)
      expect(caught?.message).toBe('Refused: another run is cleaning this database now. Wait for it to end.')
      expect(repo.allOrNothingCalls).toBe(1)
      expect(repo.takeRunLockCalls).toBe(1)
      expect(repo.writes).toBe(0)
      expect(JSON.stringify(repo.tables)).toBe(snapshot)
    })

    test.each([
      ['at the exact one-hour limit (3600000 ms)', 3600000],
      ['past the one-hour limit (3600001 ms)', 3600001],
    ])(
      'an error %s throws CleanedCopyRefused with the plain time-limit sentence (AC-5)',
      async (_label, elapsedMs) => {
        const repo = new FakeCleanedCopyRepository()
        seedCopy(repo)
        let now = 10_000_000
        jest.spyOn(Date, 'now').mockImplementation(() => now)
        const prismaTimeoutError = new Error('Transaction API error: Transaction already closed')
        jest.spyOn(repo, 'allOrNothing').mockImplementation(async () => {
          now += elapsedMs
          throw prismaTimeoutError
        })
        const service = new CleanedCopyService(repo as unknown as CleanedCopyRepository)

        const caught = await service.make().then(
          () => null,
          (error: unknown) => error as Error
        )

        expect(caught).toBeInstanceOf(CleanedCopyRefused)
        expect(caught?.message).toBe('Stopped: the cleaning took longer than one hour. Nothing was saved.')
      }
    )

    test.each([
      ['1 ms before the one-hour limit (3599999 ms)', 3599999],
      ['well before the limit (2000 ms)', 2000],
    ])('an error %s rethrows the very same error instance unchanged (AC-5)', async (_label, elapsedMs) => {
      const repo = new FakeCleanedCopyRepository()
      seedCopy(repo)
      let now = 10_000_000
      jest.spyOn(Date, 'now').mockImplementation(() => now)
      const originalError = new Error('connection dropped')
      jest.spyOn(repo, 'allOrNothing').mockImplementation(async () => {
        now += elapsedMs
        throw originalError
      })
      const service = new CleanedCopyService(repo as unknown as CleanedCopyRepository)

      const caught = await service.make().then(
        () => null,
        (error: unknown) => error
      )

      expect(caught).toBe(originalError)
      expect(caught).not.toBeInstanceOf(CleanedCopyRefused)
    })

    test('returns the final report only after the transaction is saved, also when something is left (AC-7)', async () => {
      const repo = new FakeCleanedCopyRepository()
      seedCopy(repo)
      // Plant a mobile in a scanned-only column so report.left is non-empty.
      repo.get('Partner', 'partner-1').logo = '694 123 45 67'

      let markReached!: () => void
      const commitReached = new Promise<void>((resolve) => {
        markReached = resolve
      })
      let releaseCommit!: () => void
      const commitGate = new Promise<void>((resolve) => {
        releaseCommit = resolve
      })
      repo.onCommit = async () => {
        markReached()
        await commitGate
      }

      const service = new CleanedCopyService(repo as unknown as CleanedCopyRepository)
      let settled = false
      const runPromise = service.make().then((report) => {
        settled = true
        return report
      })

      await commitReached
      // Give the event loop a turn to make sure make() did not resolve before commitGate.
      await new Promise((resolve) => setImmediate(resolve))
      expect(settled).toBe(false)

      releaseCommit()
      const report = await runPromise
      expect(settled).toBe(true)
      expect(report.left).toContainEqual({ what: 'Partner.logo: a mobile number', rows: 1 })
    })

    test('if committing the transaction fails after work() built the report, make() rejects and returns no report', async () => {
      const repo = new FakeCleanedCopyRepository()
      seedCopy(repo)
      const commitFailure = new Error('commit failed on disk')
      repo.onCommit = async () => {
        throw commitFailure
      }
      const service = new CleanedCopyService(repo as unknown as CleanedCopyRepository)

      const caught = await service.make().then(
        () => null,
        (error: unknown) => error
      )

      expect(caught).toBe(commitFailure)
    })

    test('two runs on equal data produce different Ref, POLICY_ and Admin codes, while Former rider stays identical (AC-2, AC-9)', async () => {
      const setup = () => {
        const repo = new FakeCleanedCopyRepository()
        seedCopy(repo)
        repo.get('Delivery', 'del-1').orderReference = 'Eleni 6941234567'
        repo.add('Config', {
          key: ConfigKey.REASSIGNMENT_PAYOUT_POLICIES,
          type: 'JSON',
          value: JSON.stringify({ BONUS_6941234567: 75 }),
        })
        repo.get('CourierCompensation', 'cc-1').policy = 'BONUS_6941234567'
        return repo
      }

      const repo1 = setup()
      const repo2 = setup()
      await new CleanedCopyService(repo1 as unknown as CleanedCopyRepository).make()
      await new CleanedCopyService(repo2 as unknown as CleanedCopyRepository).make()

      expect(repo1.get('Delivery', 'del-1').orderReference).not.toBe(repo2.get('Delivery', 'del-1').orderReference)
      expect(repo1.get('CourierCompensation', 'cc-1').policy).not.toBe(repo2.get('CourierCompensation', 'cc-1').policy)
      expect(repo1.get('User', 'u-admin').displayName).not.toBe(repo2.get('User', 'u-admin').displayName)
      expect(repo1.get('Courier', 'courier-left-1').firstName).toBe('Former rider 36aab3a6')
      expect(repo2.get('Courier', 'courier-left-1').firstName).toBe('Former rider 36aab3a6')
    })
  })

  describe('CleanedCopyRepository guards', () => {
    test('countNotRefolded returns null for a table whose fold it does not know', async () => {
      const queryRaw = jest.fn()
      const prisma = { $queryRaw: queryRaw } as unknown as PrismaService
      const repository = new CleanedCopyRepository(prisma)

      expect(await repository.countNotRefolded('Partner', 'searchFold')).toBeNull()
      expect(queryRaw).not.toHaveBeenCalled()
    })

    test('rejects an unsafe SQL identifier before touching Prisma', async () => {
      const executeRaw = jest.fn()
      const prisma = { $executeRaw: executeRaw } as unknown as PrismaService
      const repository = new CleanedCopyRepository(prisma)

      await expect(repository.deleteRows('Delivery; DROP TABLE User')).rejects.toThrow('Not a plain name')
      expect(executeRaw).not.toHaveBeenCalled()
    })
  })
})

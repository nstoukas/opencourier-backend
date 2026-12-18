import { CleanedCopyRepository, ColumnInfo, EventToClean } from 'src/persistence/repositories/cleaned-copy.repository'
import { foldSearchText } from 'src/rest-api/common/search-fold'
import { PrismaService } from 'src/services/prisma/prisma.service'
import { EventMessageParams } from 'src/shared-types/event-messages'
import * as cleanedCopyRules from './cleaned-copy'
import { ADMIN_CODE_PATTERN, PICKUP_ADDRESS_COLUMNS } from './cleaned-copy'
import { CleanedCopyRefused, CleanedCopyService } from './cleaned-copy.service'
import { PERSONAL_DATA_REGISTER } from './personal-data-register'

// Spec 0078 (AC-27, AC-29, Value sourcing "a former rider's number"): end-to-end tests of CleanedCopyService over a
// small in-memory fake of CleanedCopyRepository that really holds rows, so skipping any step leaves data behind.

type Row = Record<string, unknown>

const EMAIL_RE = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i
const ADMIN_CODE_RE = new RegExp(ADMIN_CODE_PATTERN)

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
  'Location.addressLine1': { dataType: 'text', nullable: false },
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

function isDirtyEvent(row: Row): boolean {
  const code = row.messageCode as string | null
  const message = row.message as string | null
  if (!code) return Boolean(message && message !== '')
  const params = (row.messageParams ?? {}) as EventMessageParams
  return (
    (typeof params.note === 'string' && params.note !== '') ||
    (typeof params.from === 'string' && params.from !== '') ||
    (typeof params.to === 'string' && params.to !== '') ||
    (typeof params.admin === 'string' && !ADMIN_CODE_RE.test(params.admin))
  )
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
  maxFindCalls = Infinity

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
    this.deletedTables.push(table)
    if (this.skipDeleteTables.has(table)) return 0
    const count = this.rows(table).length
    this.tables[table] = []
    return count
  }

  async clear(table: string, columns: ColumnInfo[], marker: string | undefined): Promise<number> {
    this.writes++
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
    this.areaOnlyColumns = columns.map((column) => column.column)
    if (this.skipAreaOnly) return 0
    const pickups = this.pickupLocationIds()
    let changed = 0
    for (const row of this.rows('Location')) {
      if (pickups.has(row.id)) continue
      const dirty = columns.some((col) =>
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
        addressLine1: '',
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
        disabledReason: null,
      })

      // Admin labels become deterministic codes (same label -> same code).
      expect(repo.get('User', 'u-admin')).toMatchObject({
        email: null,
        password: null,
        username: null,
        apiKeyHash: null,
        displayName: 'Admin 28842c64',
      })
      expect(repo.get('PartnerBill', 'bill-1')).toMatchObject({
        billedByLabel: 'Admin 556d124e',
        undoneByLabel: 'Admin c6ccfea9',
        undoReason: null,
      })
      expect(repo.get('PartnerBill', 'bill-2').billedByLabel).toBe('Admin 556d124e')

      // Events: note/door/admin cleaned, no-code sentence emptied, clean event untouched.
      expect(repo.get('DeliveryEvent', 'ev-1').messageParams).toEqual({
        admin: 'Admin 556d124e',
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
    test('reports an email planted in a kept column (Delivery.orderReference) while ignoring Config', async () => {
      const repo = new FakeCleanedCopyRepository()
      seedCopy(repo)
      repo.get('Delivery', 'del-1').orderReference = 'eleni@example.gr'
      const service = new CleanedCopyService(repo as unknown as CleanedCopyRepository)

      const report = await service.make()

      // The database trigger copies orderReference into Delivery.searchFold, so the email is honestly found twice.
      expect(report.left).toHaveLength(2)
      expect(report.left).toEqual(
        expect.arrayContaining([
          { what: 'Delivery.searchFold: an email address', rows: 1 },
          { what: 'Delivery.orderReference: an email address', rows: 1 },
        ])
      )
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
      ['Delivery', 'orderReference', 'text'],
      ['User', 'language', 'character varying'],
      ['ShiftSlotChange', 'before', 'json'],
      ['OfferReason', 'weights', 'jsonb'],
      ['Delivery', 'deliveryTypes', 'ARRAY'],
    ]
    const EMAIL = 'eleni@example.gr'

    function plant(repo: FakeCleanedCopyRepository, table: string, column: string): void {
      if (table === 'ShiftSlotChange') repo.add(table, { id: 'ssc-1', before: { slot: EMAIL }, after: null })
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

    test('finds an email in a kept value of an event (messageParams.policy), so DeliveryEvent is scanned', async () => {
      const repo = new FakeCleanedCopyRepository()
      seedCopy(repo)
      repo.add('DeliveryEvent', {
        id: 'ev-5',
        messageCode: 'CANCELLATION_PAY',
        messageParams: { courierId: 'courier-active-1', amount: 350, currency: 'EUR', policy: EMAIL },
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

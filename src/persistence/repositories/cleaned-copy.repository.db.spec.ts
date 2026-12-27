import { createHash, createHmac, randomBytes } from 'crypto'
import { Prisma } from '@prisma/types'
import { Client } from 'pg'
import {
  ADMIN_CODE_PATTERN,
  adminCode,
  CleanedCopyRule,
  columnsUnder,
  ERASED_MARKERS,
  formerRiderName,
  PICKUP_ADDRESS_COLUMNS,
  tablesUnder,
} from 'src/domains/privacy/cleaned-copy'
import { CleanedCopyRefused, CleanedCopyService } from 'src/domains/privacy/cleaned-copy.service'
import {
  CUSTOMER_SOURCES,
  CustomerRow,
  EMAIL_PATTERN,
  KEPT_TYPED_TEXT,
  knownCustomers,
  namesACustomer,
} from 'src/domains/privacy/kept-text'
import { PERSONAL_DATA_REGISTER } from 'src/domains/privacy/personal-data-register'
import * as secretCodeModule from 'src/domains/privacy/secret-code'
import { renderEventMessage } from 'src/localization/translate'
import { PrismaService } from 'src/services/prisma/prisma.service'
import { ConfigKey } from 'src/shared-types/config'
import { EventMessageParams } from 'src/shared-types/event-messages'
import { SHIFT_DATE_KEY } from 'src/shared-types/rider-facing-settings'
import { template } from '../../../test-db/database.json'
import { freshDatabase, testDatabaseAddress } from '../test-database.spec'
import {
  addAddressNote,
  addAddressNoteFlag,
  addAvailabilityChange,
  addBill,
  addChatMessage,
  addComment,
  addCompensation,
  addComplaint,
  addDashboardLoginChange,
  addDataRequest,
  addDelivery,
  addDeliveryIssue,
  addDispatchStop,
  addEvent,
  addLocation,
  addMessage,
  addOfferReason,
  addPayment,
  addPayout,
  addProductReport,
  addQuote,
  addRefund,
  addRemovalReason,
  addRemovalRequest,
  addRestaurant,
  addReviewRequest,
  addRider,
  addRiderAccountChange,
  addRiderDevice,
  addRiderLogin,
  addRiderSetting,
  addSavedCustomer,
  addSettingChange,
  addShiftDateChange,
  addShiftSlot,
  addShiftSlotChange,
  addSos,
  addSosPoint,
  addSplitRequest,
  addStripePaymentData,
  addTransfer,
  addUser,
  addWeatherSupplement,
  addWeatherSupplementEndChange,
  daysAgo,
  minutesAgo,
  NOW,
} from '../test-rows.spec'
import {
  EMAIL_BOUNDARY_SHOULD_MATCH,
  EMAIL_BOUNDARY_SHOULD_NOT_MATCH,
  EMAIL_SHOULD_MATCH,
  EMAIL_SHOULD_NOT_MATCH,
  GREEK_MOBILE_SHOULD_MATCH,
  GREEK_MOBILE_SHOULD_NOT_MATCH,
  LONG_REPEATED_PIECES,
} from './cleaned-copy-patterns.spec'
import { CleanedCopyRepository, ColumnInfo } from './cleaned-copy.repository'

// Spec 0080 (AC-8, AC-9): the real CleanedCopyService on the real CleanedCopyRepository against a throwaway Postgres.
// Run by `corepack yarn test:db`, which needs Docker.

// Every CleanedCopyRule value listed once; a `Record<CleanedCopyRule, true>` means TypeScript fails if a new rule is added.
const ALL_RULES_MAP: Record<CleanedCopyRule, true> = {
  ROWS_DELETED: true,
  CLEAR: true,
  KEEP: true,
  AREA_ONLY: true,
  FORMER_RIDER_NAME: true,
  ADMIN_CODE: true,
  EVENT_TEXT: true,
  REFOLDED: true,
}
const ALL_RULES = Object.keys(ALL_RULES_MAP) as CleanedCopyRule[]

const TEXT_OR_JSON_TYPES = new Set(['text', 'character varying', 'json', 'jsonb', 'ARRAY'])
const REF_CODE_RE = /^Ref [0-9a-f]{8}$/
const POLICY_CODE_RE = /^POLICY_[0-9A-F]{8}$/
const ADMIN_CODE_RE = new RegExp(ADMIN_CODE_PATTERN)
const FIXED_SECRET = Buffer.from('01'.repeat(32), 'hex')

function plainHash8(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex').slice(0, 8)
}

function expectedHmac8(kind: 'Ref' | 'POLICY' | 'Admin', value: string, secret: Buffer): string {
  return createHmac('sha256', secret).update(`${kind}:${value}`, 'utf8').digest('hex').slice(0, 8)
}

// One SHA-256 fingerprint per public base table (all columns, deterministic row order) so before/after comparisons
// catch any write left behind in any table.
async function fingerprintAllTables(prisma: PrismaService): Promise<Record<string, string>> {
  const tables = await prisma.$queryRaw<{ table: string }[]>`
    SELECT table_name AS "table"
    FROM information_schema.tables
    WHERE table_schema = 'public'
      AND table_type = 'BASE TABLE'
      AND table_name <> '_prisma_migrations'
    ORDER BY table_name
  `
  const fingerprints: Record<string, string> = {}
  for (const { table } of tables) {
    const rows = await prisma.$queryRaw<{ row: string }[]>(
      Prisma.sql`SELECT t::text AS "row" FROM ${Prisma.raw(`"${table}"`)} t ORDER BY t::text COLLATE "C"`
    )
    const hash = createHash('sha256')
    hash.update(`${rows.length}\n`, 'utf8')
    for (const { row } of rows) {
      hash.update(`${row.length}:${row}\n`, 'utf8')
    }
    fingerprints[table] = hash.digest('hex')
  }
  return fingerprints
}

// Opens another PrismaService connected to the same throwaway test database (never touches DB_URL or dev).
async function connectToSameDatabase(
  prisma: PrismaService,
  options: Prisma.PrismaClientOptions = {}
): Promise<PrismaService> {
  const [row] = await prisma.$queryRaw<{ name: string }[]>`SELECT current_database() AS "name"`
  if (!row?.name) throw new Error('Could not read current_database()')
  const address = testDatabaseAddress()
  address.pathname = `/${row.name}`
  address.searchParams.set('connection_limit', '5')
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => {})
  let client: PrismaService
  try {
    client = new PrismaService({ ...options, datasources: { postgres: { url: address.toString() } } })
  } finally {
    warn.mockRestore()
  }
  await client.$connect()
  return client
}

// Creates a second isolated throwaway *_cleancopy database on the test server and drops it on exit.
async function withSecondCleanCopyDatabase(work: (prisma: PrismaService) => Promise<void>): Promise<void> {
  const dbName = `test_${randomBytes(8).toString('hex')}_cleancopy`
  const admin = new Client({ connectionString: testDatabaseAddress().toString() })
  await admin.connect()
  let client: PrismaService | undefined
  try {
    await admin.query(`CREATE DATABASE "${dbName}" TEMPLATE "${template}"`)
    const address = testDatabaseAddress()
    address.pathname = `/${dbName}`
    address.searchParams.set('connection_limit', '5')
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      client = new PrismaService({ datasources: { postgres: { url: address.toString() } } })
    } finally {
      warn.mockRestore()
    }
    await client.$connect()
    await work(client)
  } finally {
    try {
      if (client) await client.$disconnect()
    } finally {
      await admin.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`)
      await admin.end()
    }
  }
}

interface SchemaColumn {
  table: string
  column: string
  dataType: string
  nullable: string
}

// Reads table/column metadata directly from Postgres information_schema without touching the repository or service.
async function readInformationSchema(prisma: PrismaService): Promise<SchemaColumn[]> {
  return prisma.$queryRaw<SchemaColumn[]>`
    SELECT c.table_name AS "table",
           c.column_name AS "column",
           c.data_type AS "dataType",
           c.is_nullable AS "nullable"
    FROM information_schema.columns c
    JOIN information_schema.tables t
      ON t.table_schema = c.table_schema AND t.table_name = c.table_name
    WHERE c.table_schema = 'public'
      AND t.table_type = 'BASE TABLE'
      AND c.table_name <> '_prisma_migrations'
    ORDER BY c.table_name, c.ordinal_position
  `
}

// Primary key column of every public base table (so Config's `key`, spatial_ref_sys's `srid` and every `id` table work
// without typing a list by hand).
async function readPrimaryKeys(prisma: PrismaService): Promise<Map<string, string>> {
  const rows = await prisma.$queryRaw<{ table: string; column: string }[]>`
    SELECT kcu.table_name AS "table", kcu.column_name AS "column"
    FROM information_schema.table_constraints tc
    JOIN information_schema.key_column_usage kcu
      ON tc.constraint_schema = kcu.constraint_schema
     AND tc.constraint_name = kcu.constraint_name
     AND tc.table_name = kcu.table_name
    WHERE tc.table_schema = 'public'
      AND tc.constraint_type = 'PRIMARY KEY'
    ORDER BY kcu.table_name, kcu.ordinal_position
  `
  return new Map(rows.map((row) => [row.table, row.column]))
}

// Tables whose rows vanish because a parent in ROWS_DELETED cascades to them (e.g. LocationNoteReaction -> LocationNote).
async function readDeletedTables(prisma: PrismaService): Promise<Set<string>> {
  const deleted = new Set<string>(tablesUnder('ROWS_DELETED'))
  const edges = await prisma.$queryRaw<{ childTable: string; parentTable: string }[]>`
    SELECT child.relname AS "childTable", parent.relname AS "parentTable"
    FROM pg_constraint con
    JOIN pg_class child ON child.oid = con.conrelid
    JOIN pg_class parent ON parent.oid = con.confrelid
    JOIN pg_namespace ns ON ns.oid = child.relnamespace
    WHERE ns.nspname = 'public' AND con.contype = 'f' AND con.confdeltype = 'c'
  `
  let added = true
  while (added) {
    added = false
    for (const { childTable, parentTable } of edges) {
      if (deleted.has(parentTable) && !deleted.has(childTable)) {
        deleted.add(childTable)
        added = true
      }
    }
  }
  return deleted
}

// Every column that must stay as it was after cleaning, taken straight from CLEANED_COPY_RULES (KEEP) and
// PERSONAL_DATA_REGISTER (RECORD and PERSON_ID) so any new column joins by itself (row 304).
function keptColumnsByTable(deletedTables: Set<string>): Map<Prisma.ModelName, string[]> {
  const result = new Map<Prisma.ModelName, string[]>()
  for (const table of (Object.keys(PERSONAL_DATA_REGISTER) as Prisma.ModelName[]).sort()) {
    if (deletedTables.has(table)) continue
    const register = PERSONAL_DATA_REGISTER[table]
    const columns = [
      ...new Set([
        ...columnsUnder(table, 'KEEP'),
        ...(register.RECORD ?? []),
        ...(register.PERSON_ID ?? []),
      ]),
    ]
    if (columns.length > 0) result.set(table, columns)
  }
  return result
}

// True when a column's serialized Postgres text value is real, non-null and telling for its type (so comparing before
// and after catches a cleaning step that blanks, zeroes or drops it).
function hasTellingValue(dataType: string, value: string | null): boolean {
  if (value === null) return false
  if (dataType === 'text' || dataType === 'character varying') return value !== ''
  if (['integer', 'bigint', 'smallint', 'double precision', 'real', 'numeric'].includes(dataType)) {
    return Number(value) !== 0
  }
  if (dataType === 'ARRAY') return value !== '{}'
  if (dataType === 'json' || dataType === 'jsonb') return !['null', '{}', '[]'].includes(value)
  if (dataType === 'boolean') return value === 'true'
  return true
}

// Sorts JSON object keys recursively so two JSON values can be compared by value regardless of key order.
function canonicalJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalJson)
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value as Record<string, unknown>)
        .sort()
        .map((key) => [key, canonicalJson((value as Record<string, unknown>)[key])])
    )
  }
  return value
}

// Reads every requested column of one table as text, keyed by its primary key.
async function snapshotTable(
  prisma: PrismaService,
  table: string,
  pkColumn: string,
  columns: string[]
): Promise<Map<string, Record<string, string | null>>> {
  const selectList = Prisma.join(
    [
      Prisma.sql`${Prisma.raw(`"${pkColumn}"`)}::text AS "__pk"`,
      ...columns.map((col) => Prisma.sql`${Prisma.raw(`"${col}"`)}::text AS ${Prisma.raw(`"${col}"`)}`),
    ],
    ', '
  )
  const rows = await prisma.$queryRaw<Record<string, string | null>[]>(
    Prisma.sql`SELECT ${selectList} FROM ${Prisma.raw(`"${table}"`)} ORDER BY ${Prisma.raw(`"${pkColumn}"`)}`
  )
  const byPk = new Map<string, Record<string, string | null>>()
  for (const row of rows) {
    const pk = row.__pk!
    byPk.set(pk, row)
  }
  return byPk
}

// Seeds one coherent database story with a unique lower-case ASCII planted value in every column that
// CLEANED_COPY_RULES clears, deletes, recodes or rounds, plus one customer-naming row and one safe row for every entry
// of KEPT_TYPED_TEXT. Returns the planted texts that must vanish and the ids/values of what must remain.
async function seedDatabase(prisma: PrismaService) {
  const planted: string[] = []
  const plant = (value: string): string => {
    planted.push(value)
    return value
  }

  // Two-word customer name used in Delivery.dropoffName and embedded inside the customer-naming KEPT_TYPED_TEXT rows.
  const customerFullName = plant('plantcust alpha')
  const restaurantName = 'Volos Test Kitchen'

  // Admin user holding planted login/identity fields.
  const adminEmail = plant('plant-user-email@example.test')
  const adminDisplayName = plant('plant-user-displayname')
  const adminUser = await addUser(prisma, {
    role: ['ADMIN'],
    email: adminEmail,
    password: plant('plant-user-password'),
    username: plant('plant-user-username'),
    apiKeyHash: plant('plant-user-apikeyhash'),
    displayName: adminDisplayName,
    language: 'el',
    apiKeyCreatedAt: daysAgo(20),
    apiKeyRemovedByResetAt: daysAgo(15),
    credentialsChangedAt: daysAgo(12),
  })
  const partnerUser = await addUser(prisma, {
    role: ['PARTNER'],
    language: 'el',
  })

  // Spec 0108 (AC-25): a dispatcher whose login an admin changed and then closed, with every column of the record filled.
  const dispatcherDisplayName = plant('plant-dispatcher-displayname')
  const dispatcherUser = await addUser(prisma, {
    role: ['DISPATCHER'],
    email: plant('plant-dispatcher-email@example.test'),
    password: plant('plant-dispatcher-password'),
    username: plant('plant-dispatcher-username'),
    displayName: dispatcherDisplayName,
    closedAt: daysAgo(2),
  })
  await addDashboardLoginChange(prisma, {
    userId: dispatcherUser.id,
    actorUserId: adminUser.id,
    kind: 'ROLE_CHANGED',
    oldRole: 'ADMIN',
    newRole: 'DISPATCHER',
    createdAt: daysAgo(3),
  })

  // Three distinct pickup locations (one per PICKUP_ADDRESS_COLUMNS entry), one customer dropoff location,
  // and one already area-only location (so Location.isAreaOnly is compared unchanged as both false and true).
  const partnerPickupLocation = await addLocation(prisma, {
    addressLine1: 'Keep Partner Pickup 1',
    addressLine2: 'Suite A',
    street: 'Dimitriados',
    houseNumber: '11',
    zipCode: '38221',
    formattedAddress: 'Dimitriados 11, Volos 38221',
    area: 'KeepPartnerArea',
    city: 'Volos',
    state: 'Thessaly',
    stateCode: 'TH',
    latitude: 39.351234,
    longitude: 22.931234,
    isAreaOnly: false,
  })
  const deliveryPickupLocation = await addLocation(prisma, {
    addressLine1: 'Keep Delivery Pickup 2',
    street: 'Iasonos',
    houseNumber: '22',
    zipCode: '38221',
    formattedAddress: 'Iasonos 22, Volos 38221',
    area: 'KeepDeliveryPickupArea',
    city: 'Volos',
    state: 'Thessaly',
    stateCode: 'TH',
    latitude: 39.352345,
    longitude: 22.932345,
    isAreaOnly: false,
  })
  const quotePickupLocation = await addLocation(prisma, {
    addressLine1: 'Keep Quote Pickup 3',
    street: 'Argonafton',
    houseNumber: '33',
    zipCode: '38221',
    formattedAddress: 'Argonafton 33, Volos 38221',
    area: 'KeepQuotePickupArea',
    city: 'Volos',
    state: 'Thessaly',
    stateCode: 'TH',
    latitude: 39.353456,
    longitude: 22.933456,
    isAreaOnly: false,
  })
  const customerLocation = await addLocation(prisma, {
    addressLine1: plant('plant-loc-addr1'),
    addressLine2: plant('plant-loc-addr2'),
    street: plant('plant-loc-street'),
    houseNumber: plant('plant-loc-housenum'),
    zipCode: plant('plant-loc-zip'),
    formattedAddress: plant('plant-loc-formatted'),
    area: 'KeepCustomerArea',
    city: 'KeepCustomerCity',
    state: 'Thessaly',
    stateCode: 'TH',
    latitude: 39.361234,
    longitude: 22.944321,
    isAreaOnly: false,
  })
  await addLocation(prisma, {
    addressLine1: null,
    addressLine2: null,
    street: null,
    houseNumber: null,
    zipCode: null,
    formattedAddress: null,
    area: 'KeepAlreadyAreaOnly',
    city: 'Volos',
    state: 'Thessaly',
    stateCode: 'TH',
    latitude: 39.36,
    longitude: 22.94,
    isAreaOnly: true,
  })

  // Restaurant: KEEP name & logo, CLEAR phone/webhook/disabledReason.
  const partner = await addRestaurant(prisma, {
    name: restaurantName,
    logo: 'keep-partner-logo.png',
    phoneNumber: plant('+306910000005'),
    webhookUrl: plant('https://plant-partner-webhook.example.test/hook'),
    webhookSecretEncrypted: plant('plant-partner-webhooksecret'),
    webhookPreviousSecretEncrypted: plant('plant-partner-webhookprevsecret'),
    disabledReason: plant('plant-partner-disabledreason'),
    pickupLocationId: partnerPickupLocation.id,
    userId: partnerUser.id,
    usualPrepMinutes: 20,
    busyExtraMinutes: 15,
    pausedUntil: daysAgo(1),
    disabledAt: daysAgo(2),
    personalErasedAt: daysAgo(3),
    webhookSecretCreatedAt: daysAgo(4),
    webhookPreviousSecretUntil: daysAgo(1),
  })

  await addAvailabilityChange(prisma, {
    partnerId: partner.id,
    actorUserId: adminUser.id,
    extraMinutes: 15,
    pausedUntil: daysAgo(1),
    reason: plant('plant-pac-reason'),
  })

  // Current rider (deactivatedAt null -> name stays; phone, emergency contact, stripe, position cleared).
  const currentRider = await addRider(prisma, {
    firstName: 'KeepCurrentFirst',
    lastName: 'KeepCurrentLast',
    node_uri: 'https://volos.example.test',
    status: 'ONLINE',
    deliverySetting: 'AUTO_ACCEPT',
    rejectedOffers: ['keep-rejected-offer'],
    stripeAccountStatus: 'ENABLED',
    phoneNumber: plant('+306910000001'),
    emergencyContactName: plant('plant-courier-emergname'),
    emergencyContactPhone: plant('+306910000002'),
    stripeAccountId: plant('plant-courier-stripeacct'),
    position: { latitude: 39.361234, longitude: 22.944321 },
    currentLocationAt: NOW,
  })

  // Former rider (deactivatedAt set -> name becomes Former rider <code8> and lastName '').
  const formerRider = await addRider(prisma, {
    firstName: plant('plant-former-first'),
    lastName: plant('plant-former-last'),
    phoneNumber: plant('+306910000003'),
    emergencyContactName: plant('plant-former-emergname'),
    emergencyContactPhone: plant('+306910000004'),
    stripeAccountId: plant('plant-former-stripeacct'),
    position: { latitude: 39.371234, longitude: 22.954321 },
    currentLocationAt: daysAgo(10),
    deactivatedAt: daysAgo(10),
    deactivatedByUserId: adminUser.id,
    personalErasedAt: daysAgo(5),
  })

  const statusChange = await prisma.courierStatusChange.create({
    data: {
      courierId: currentRider.id,
      fromStatus: 'OFFLINE',
      toStatus: 'ONLINE',
      cause: 'ADMIN',
      adminUserId: adminUser.id,
      createdAt: daysAgo(2),
    },
  })

  // ROWS_DELETED tables: every ruled column populated.
  await addRiderSetting(prisma, {
    courierId: currentRider.id,
    deliveryPolygon: 'POLYGON((22.91 39.35, 22.95 39.35, 22.95 39.38, 22.91 39.35))',
    vehicleType: 'SCOOTER',
    preferredAreas: [plant('plant-cs-prefarea')],
    shiftAvailability: { monday: [plant('plant-cs-shift')] },
    deliveryPreferences: [plant('plant-cs-delivpref')],
    foodPreferences: [plant('plant-cs-foodpref')],
    earningGoals: { note: plant('plant-cs-earninggoal') },
    deliverySpeed: 'RUSH',
    restaurantTypes: [plant('plant-cs-resttype')],
    cuisineTypes: [plant('plant-cs-cuisine')],
    preferredRestaurantPartners: [plant('plant-cs-prefpartner')],
    dietaryRestrictions: [plant('plant-cs-dietary')],
    payRate: { note: plant('plant-cs-payrate') },
  })
  await addRiderLogin(prisma, { courierId: currentRider.id, phoneModel: plant('plant-courierlogin-phonemodel') })
  await addRiderDevice(prisma, {
    courierId: currentRider.id,
    token: plant('plant-courierdevice-token'),
  })
  await addRiderAccountChange(prisma, {
    courierId: currentRider.id,
    actorUserId: adminUser.id,
    actorIsRider: true,
    field: 'phoneNumber',
    oldValue: plant('plant-cac-oldvalue'),
    newValue: plant('plant-cac-newvalue'),
    reason: plant('plant-cac-reason'),
  })
  await addSavedCustomer(prisma, {
    partnerId: partner.id,
    name: plant('plant-sc-name'),
    phone: plant('+306910000006'),
    notes: plant('plant-sc-notes'),
    addressLine1: plant('plant-sc-addr1'),
    addressLine2: plant('plant-sc-addr2'),
    city: plant('plant-sc-city'),
    zipCode: plant('plant-sc-zip'),
    latitude: 39.367891,
    longitude: 22.947891,
    formattedAddress: plant('plant-sc-formatted'),
    floor: plant('plant-sc-floor'),
    doorbell: plant('plant-sc-doorbell'),
  })

  // Spec 0112: a harsh weather period and an end-time change, with every column populated so cleaned-copy verifies them.
  const weatherSupplement = await addWeatherSupplement(prisma, {
    weather: 'RAIN',
    percent: 20,
    startsAt: daysAgo(3),
    endsAt: daysAgo(2),
    startedByUserId: adminUser.id,
    endedAt: daysAgo(2),
    endedByUserId: adminUser.id,
  })
  await addWeatherSupplementEndChange(prisma, {
    weatherSupplementId: weatherSupplement.id,
    oldEndsAt: daysAgo(2),
    newEndsAt: daysAgo(1),
    changedByUserId: adminUser.id,
    createdAt: daysAgo(3),
  })

  // Quotes: dirtyQuote links quotePickupLocation (protects it via DeliveryQuote.pickupLocationId) and customerLocation.
  const dirtyQuote = await addQuote(prisma, {
    partnerId: partner.id,
    pickupLocationId: quotePickupLocation.id,
    dropoffLocationId: customerLocation.id,
    quote: 495,
    feePercentage: 10,
    weatherPercent: 20,
    weatherFee: 70,
    weatherSupplementId: weatherSupplement.id,
    expiresAt: daysAgo(1),
    pickupReadyAt: daysAgo(2),
    pickupDeadlineAt: daysAgo(2),
    dropoffReadyAt: daysAgo(2),
    dropoffEta: daysAgo(2),
    dropoffDeadlineAt: daysAgo(2),
    orderTotalValue: 1850,
    dropoffName: plant('plant-quote-dropoffname'),
    dropoffPhoneNumber: plant('+306910000009'),
    pickupName: plant('plant-quote-pickupname'),
    pickupPhoneNumber: plant('+306910000010'),
  })
  const cleanQuote = await addQuote(prisma, {
    partnerId: partner.id,
    pickupLocationId: quotePickupLocation.id,
    dropoffLocationId: customerLocation.id,
    quote: 400,
    feePercentage: 10,
    expiresAt: daysAgo(1),
    pickupReadyAt: daysAgo(2),
    pickupDeadlineAt: daysAgo(2),
    dropoffReadyAt: daysAgo(2),
    dropoffEta: daysAgo(2),
    dropoffDeadlineAt: daysAgo(2),
    orderTotalValue: 1200,
  })

  // Deliveries:
  // 1) dirtyDelivery holds planted values in every CLEAR column AND customer-naming texts in all 5 Delivery KEPT_TYPED_TEXT columns.
  //    Its pickupLocationId is deliveryPickupLocation (protects it via Delivery.pickupLocationId).
  const dirtyKeptOrderRef = plant(`plantkept-orderref ${customerFullName}`)
  const dirtyKeptExtId = plant(`plantkept-extid ${customerFullName}`)
  const dirtyKeptExtStore = plant(`plantkept-extstore ${customerFullName}`)
  const dirtyKeptIdempKey = plant(`plantkept-idempkey ${customerFullName}`)
  const dirtyKeptPickupBiz = plant(`plantkept-pickupbiz ${customerFullName}`)

  const dirtyDelivery = await addDelivery(prisma, {
    partnerId: partner.id,
    courierId: currentRider.id,
    matchedCourierId: currentRider.id,
    rejectedByCouriers: [formerRider.id],
    pickupLocationId: deliveryPickupLocation.id,
    dropoffLocationId: customerLocation.id,
    deliveryQuoteId: dirtyQuote.id,
    pickupReadyAt: minutesAgo(90),
    pickupDeadlineAt: minutesAgo(75),
    dropoffReadyAt: minutesAgo(60),
    dropoffEta: minutesAgo(50),
    dropoffDeadlineAt: minutesAgo(40),
    dropoffPointCorrectedAt: minutesAgo(45),
    acceptedAt: minutesAgo(85),
    handBackUntil: minutesAgo(80),
    readyAt: minutesAgo(70),
    foodReadyAt: minutesAgo(68),
    promisedReadyAt: minutesAgo(72),
    arrivedAtPickupAt: minutesAgo(69),
    undispatchedAt: minutesAgo(82),
    waitPayOwedAt: minutesAgo(65),
    boxSize: 'MEDIUM',
    boxUnits: 50,
    boxSizeAssumed: true,
    deliverableAction: 'MEET_AT_DOOR',
    undeliverableAction: 'RETURN',
    deliveryTypes: ['FOOD'],
    pickupTypes: ['HOT'],
    requiresDropoffSignature: true,
    requiresId: true,
    orderTotalValue: 1850,
    legNumber: 1,
    legCount: 2,
    status: 'DROPPED_OFF',
    dropoffName: customerFullName,
    dropoffPhoneNumber: plant('+306910000007'),
    dropoffBusinessName: plant('plant-del-dropoffbiz'),
    dropoffNotes: plant('plant-del-dropoffnotes'),
    dropoffSellerNotes: plant('plant-del-sellernotes'),
    dropoffVerification: { note: plant('plant-del-dropoffverif') },
    dropoffFloor: plant('plant-del-floor'),
    dropoffDoorbell: plant('plant-del-doorbell'),
    dropoffCorrectedLatitude: 39.369876,
    dropoffCorrectedLongitude: 22.949876,
    customerNotes: [plant('plant-del-custnote')],
    undeliverableReason: plant('plant-del-undeliv'),
    pickupNotes: plant('plant-del-pickupnotes'),
    pickupVerification: { note: plant('plant-del-pickupverif') },
    returnVerification: { note: plant('plant-del-returnverif') },
    externalUserInfo: { note: plant('plant-del-extuserinfo') },
    orderItems: [{ name: plant('plant-del-orderitem') }],
    imageType: plant('plant-del-imagetype'),
    imageName: plant('plant-del-imagename'),
    imageData: Buffer.from('plant-del-imagedata'),
    pickupName: plant('plant-del-pickupname'),
    pickupPhoneNumber: plant('+306910000008'),
    orderReference: dirtyKeptOrderRef,
    externalId: dirtyKeptExtId,
    externalStoreId: dirtyKeptExtStore,
    idempotencyKey: dirtyKeptIdempKey,
    pickupBusinessName: dirtyKeptPickupBiz,
    pay: 450,
    fee: 45,
    feePercentage: 10,
    tips: 125,
    totalCost: 495,
    totalCompensation: 575,
    offeredAt: minutesAgo(88),
    offerExpiresAt: minutesAgo(86),
    offerGroupId: 'keep-offer-group-1',
    stopSequence: [{ kind: 'PICKUP', stop: 1 }],
    addOnExtraMetres: 320,
    addOnExtraSeconds: 95,
    cancelledBy: 'RESTAURANT',
    cancelledFromStatus: 'ACCEPTED',
    cancelledAt: minutesAgo(30),
    cancellationPayoutPolicy: 'FULL_COMPENSATION',
    foodOutcome: 'RETURNED',
    foodOutcomeAt: minutesAgo(25),
    customerErasedAt: null,
  })

  // 2) cleanDelivery holds "names nobody" texts in all 5 Delivery KEPT_TYPED_TEXT columns, plus an already-set
  //    customerErasedAt so Delivery.customerErasedAt is also compared unchanged before and after cleaning.
  const safeOrderRef = 'safe-order-ref-101'
  const safeExtId = 'safe-ext-id-102'
  const safeExtStore = 'safe-ext-store-103'
  const safeIdempKey = 'safe-idemp-key-104'
  const cleanDelivery = await addDelivery(prisma, {
    partnerId: partner.id,
    courierId: currentRider.id,
    pickupLocationId: deliveryPickupLocation.id,
    dropoffLocationId: customerLocation.id,
    deliveryQuoteId: cleanQuote.id,
    orderReference: safeOrderRef,
    externalId: safeExtId,
    externalStoreId: safeExtStore,
    idempotencyKey: safeIdempKey,
    pickupBusinessName: restaurantName,
    customerErasedAt: daysAgo(2),
  })
  await prisma.deliveryQuote.update({ where: { id: cleanQuote.id }, data: { deliveryId: cleanDelivery.id } })

  // Events covering every EVENT_TEXT branch (admin, note, from/to, legacy sentence without code)
  // plus both KEPT_TYPED_TEXT rows for DeliveryEvent.messageParams.itemName.
  const eventAdminLabel = plant('plant-event-admin')
  const eventWithAdminAndNote = await addEvent(prisma, {
    // Spec 0107: the admin behind an event, a plain link that the cleaned copy keeps.
    adminUserId: adminUser.id,
    deliveryId: dirtyDelivery.id,
    courierId: currentRider.id,
    type: 'OFFER_WITHDRAWN',
    messageCode: 'OFFER_WITHDRAWN_BY_ADMIN_WITH_REASON',
    messageParams: {
      admin: eventAdminLabel,
      courierId: currentRider.id,
      note: plant('plant-event-note'),
    },
    message: `Withdrawn by ${eventAdminLabel}: plant-event-note`,
  })

  const eventWithPinMove = await addEvent(prisma, {
    deliveryId: dirtyDelivery.id,
    courierId: currentRider.id,
    type: 'DROPOFF_POINT_CORRECTED',
    messageCode: 'DROPOFF_MOVED_BY_RIDER',
    messageParams: {
      metres: 95,
      from: plant('plant-event-from'),
      to: plant('plant-event-to'),
      outcome: 'UPDATED',
    },
    message: 'Moved 95 m from plant-event-from to plant-event-to',
  })

  const legacyEvent = await addEvent(prisma, {
    deliveryId: dirtyDelivery.id,
    type: 'PICKED_UP',
    messageCode: null,
    messageParams: Prisma.DbNull,
    message: plant('plant-event-legacy-sentence'),
  })

  const dirtyKeptEventItem = plant(`plantkept-eventitem ${customerFullName}`)
  const eventWithCustomerItem = await addEvent(prisma, {
    deliveryId: dirtyDelivery.id,
    type: 'PRODUCT_REPORTED',
    messageCode: 'PRODUCT_REPORTED_ITEM',
    messageParams: { kind: 'WRONG_ITEM', itemName: dirtyKeptEventItem, source: 'COURIER' },
    message: `Reported WRONG_ITEM: ${dirtyKeptEventItem} (COURIER)`,
  })

  const safeEventItem = 'safe-event-item-spanakopita'
  const eventWithSafeItem = await addEvent(prisma, {
    deliveryId: cleanDelivery.id,
    courierId: currentRider.id,
    oldStatus: 'ASSIGNING_COURIER',
    newStatus: 'ACCEPTED',
    type: 'PRODUCT_REPORTED',
    messageCode: 'PRODUCT_REPORTED_ITEM',
    messageParams: { kind: 'WRONG_ITEM', itemName: safeEventItem, source: 'COURIER' },
    message: `Reported WRONG_ITEM: ${safeEventItem} (COURIER)`,
  })

  // Spec 0113: removal events covering both customer-naming and safe label / labelEl.
  const dirtyKeptEventLabel = plant(`plantkept-evlbl ${customerFullName}`)
  const dirtyKeptEventLabelEl = plant(`plantkept-evlblel ${customerFullName}`)
  const safeEventLabel = 'safe-event-label'
  const safeEventLabelEl = 'ασφαλής-ετικέτα'
  const eventWithCustomerRemovalLabel = await addEvent(prisma, {
    deliveryId: dirtyDelivery.id,
    courierId: currentRider.id,
    type: 'REMOVAL_REQUESTED',
    messageCode: 'REMOVAL_REQUESTED',
    messageParams: { label: dirtyKeptEventLabel, labelEl: dirtyKeptEventLabelEl },
    message: `Removal requested: ${dirtyKeptEventLabel}`,
  })
  const eventWithSafeRemovalLabel = await addEvent(prisma, {
    deliveryId: cleanDelivery.id,
    courierId: currentRider.id,
    type: 'REMOVAL_REQUESTED',
    messageCode: 'REMOVAL_REQUESTED',
    messageParams: { label: safeEventLabel, labelEl: safeEventLabelEl },
    message: `Removal requested: ${safeEventLabel}`,
  })

  // OfferReason: KEEP values, CLEAR candidates.
  const offerEvent = await addEvent(prisma, {
    deliveryId: cleanDelivery.id,
    courierId: currentRider.id,
    type: 'OFFERED',
    messageCode: 'ADMIN_OFFERED',
    messageParams: { courierId: currentRider.id },
    message: `Offered to ${currentRider.id}`,
  })
  const offerReason = await addOfferReason(prisma, {
    deliveryEventId: offerEvent.id,
    weights: { fairness: 0.6, distance: 0.4 },
    values: { keepMetric: 42 },
    score: 0.85,
    candidateCount: 5,
    ridersInRange: 4,
    leftOutNoRecentPosition: 1,
    kind: 'SINGLE',
    candidates: [{ note: plant('plant-offerreason-cand') }],
  })

  // Address notes, flags, reactions (deleted with LocationNote) and deletion log (kept).
  const addressNote = await addAddressNote(prisma, {
    locationId: customerLocation.id,
    deliveryId: dirtyDelivery.id,
    courierId: currentRider.id,
    note: plant('plant-locnote-note'),
    latitude: 39.365432,
    longitude: 22.945432,
  })
  await addAddressNoteFlag(prisma, {
    locationNoteId: addressNote.id,
    courierId: currentRider.id,
    reason: plant('plant-locnoteflag-reason'),
  })
  await prisma.locationNoteReaction.create({
    data: {
      locationNoteId: addressNote.id,
      courierId: currentRider.id,
      reaction: 'UPVOTE',
    },
  })
  await prisma.addressNoteDeletion.create({
    data: {
      adminUserId: adminUser.id,
      locationNoteId: addressNote.id,
      createdAt: daysAgo(1),
    },
  })

  // Cases with CLEAR + ERASED_MARKERS: each table has a row with textErasedAt null (cleaned by make())
  // and a pre-erased row with textErasedAt set (so textErasedAt itself is also compared unchanged).
  // Complaint.photoKey requires filedBy RIDER (CHECK constraint Complaint_photo_only_from_rider).
  const complaint = await addComplaint(prisma, {
    deliveryId: dirtyDelivery.id,
    filedBy: 'RIDER',
    filerCourierId: currentRider.id,
    about: 'RESTAURANT',
    status: 'DECIDED',
    finding: 'UPHELD',
    text: plant('plant-complaint-text'),
    riderReply: plant('plant-complaint-reply'),
    repliedAt: daysAgo(3),
    replyEnteredByUserId: adminUser.id,
    replyEnteredForRider: true,
    outcome: plant('plant-complaint-outcome'),
    decidedAt: daysAgo(2),
    decidedByUserId: adminUser.id,
    withdrawnReason: plant('plant-complaint-withdrawn'),
    withdrawnAt: daysAgo(1),
    withdrawnByUserId: adminUser.id,
    photoKey: plant('plant-complaint-photokey'),
    textErasedAt: null,
  })
  // Additional rows cover mutually exclusive filer/about columns (CHECK Complaint_filer_matches_filedBy / about_rider).
  await addComplaint(prisma, {
    deliveryId: cleanDelivery.id,
    filedBy: 'RESTAURANT',
    filerPartnerId: partner.id,
    about: 'RIDER',
    aboutCourierId: currentRider.id,
    status: 'OPEN',
    openFor: 'keep-open-complaint',
    text: '',
    textErasedAt: daysAgo(1),
  })
  await addComplaint(prisma, {
    deliveryId: cleanDelivery.id,
    filedBy: 'ADMIN',
    filerAdminId: adminUser.id,
    about: 'RESTAURANT',
    status: 'OPEN',
    text: '',
    textErasedAt: daysAgo(1),
  })

  const reviewRequest = await addReviewRequest(prisma, {
    courierId: currentRider.id,
    deliveryId: dirtyDelivery.id,
    openFor: 'keep-open-review',
    answeredAt: daysAgo(2),
    outcome: 'STANDS',
    answeredByUserId: adminUser.id,
    withdrawnAt: daysAgo(1),
    note: plant('plant-review-note'),
    answer: plant('plant-review-answer'),
    textErasedAt: null,
  })
  await addReviewRequest(prisma, {
    courierId: currentRider.id,
    deliveryId: cleanDelivery.id,
    note: '',
    textErasedAt: daysAgo(1),
  })

  const safeReqLabel = 'Other'
  const safeReqLabelEl = 'Άλλο'
  const dirtyKeptReqLabel = plant(`plantkept-reqlbl ${customerFullName}`)
  const dirtyKeptReqLabelEl = plant(`plantkept-reqlblel ${customerFullName}`)
  const removalRequest = await addRemovalRequest(prisma, {
    deliveryId: dirtyDelivery.id,
    courierId: currentRider.id,
    label: safeReqLabel,
    labelEl: safeReqLabelEl,
    paidToRider: true,
    chargedToRestaurant: true,
    openFor: 'keep-open-removal',
    decidedAt: daysAgo(2),
    decidedByUserId: adminUser.id,
    payAmount: 250,
    payPolicy: 'FULL_COMPENSATION',
    afterPickup: true,
    settledAt: daysAgo(1),
    note: plant('plant-removal-note'),
    decisionNote: plant('plant-removal-decision'),
    textErasedAt: null,
  })
  const dirtyLabelRemovalRequest = await addRemovalRequest(prisma, {
    deliveryId: cleanDelivery.id,
    courierId: currentRider.id,
    label: dirtyKeptReqLabel,
    labelEl: dirtyKeptReqLabelEl,
    textErasedAt: daysAgo(1),
  })

  const deliveryIssue = await addDeliveryIssue(prisma, {
    deliveryId: dirtyDelivery.id,
    courierId: currentRider.id,
    handledAt: daysAgo(1),
    handledByUserId: adminUser.id,
    note: plant('plant-issue-note'),
    textErasedAt: null,
  })
  await addDeliveryIssue(prisma, {
    deliveryId: cleanDelivery.id,
    courierId: currentRider.id,
    textErasedAt: daysAgo(1),
  })

  // ProductReport: CLEAR note/resolution + KEPT_TYPED_TEXT itemName (one naming customer, one naming nobody).
  const dirtyKeptProductItem = plant(`plantkept-pritem ${customerFullName}`)
  const safeProductItem = 'safe-pr-item-moussaka'
  const dirtyProductReport = await addProductReport(prisma, {
    deliveryId: dirtyDelivery.id,
    itemName: dirtyKeptProductItem,
    note: plant('plant-pr-note'),
    resolution: plant('plant-pr-resolution'),
    resolvedAt: daysAgo(1),
    resolvedByUserId: adminUser.id,
    textErasedAt: null,
  })
  const cleanProductReport = await addProductReport(prisma, {
    deliveryId: cleanDelivery.id,
    itemName: safeProductItem,
    textErasedAt: daysAgo(1),
  })

  const splitRequest = await addSplitRequest(prisma, {
    deliveryId: dirtyDelivery.id,
    courierId: currentRider.id,
    proposedLegs: ['SMALL', 'MEDIUM'],
    finalLegs: ['SMALL', 'LARGE'],
    openFor: 'keep-open-split',
    answeredAt: daysAgo(2),
    answeredByUserId: adminUser.id,
    waitOwedAt: daysAgo(1),
    adminNote: plant('plant-split-adminnote'),
    textErasedAt: null,
  })
  await addSplitRequest(prisma, {
    deliveryId: cleanDelivery.id,
    courierId: currentRider.id,
    proposedLegs: ['SMALL'],
    textErasedAt: daysAgo(1),
  })

  const sosIncident = await addSos(prisma, {
    courierId: currentRider.id,
    deliveryId: dirtyDelivery.id,
    safeAt: daysAgo(3),
    falseAlarmAt: daysAgo(2),
    closedAt: daysAgo(1),
    closedByUserId: adminUser.id,
    outcome: 'RIDER_SAFE',
    pointsDeletedAt: daysAgo(1),
    note: plant('plant-sos-note'),
    textErasedAt: null,
  })
  await addSos(prisma, {
    courierId: currentRider.id,
    clientId: 'test-phone-pre-erased',
    deliveryId: cleanDelivery.id,
    textErasedAt: daysAgo(1),
  })
  await addSosPoint(prisma, {
    incidentId: sosIncident.id,
    latitude: 39.364321,
    longitude: 22.944321,
    accuracyMetres: 12.5,
    recordedAt: NOW,
  })

  // ChatThread (kept; one courier thread and one partner thread cover CHECK ChatThread_exactly_one_party),
  // plus ChatMessage and Comment (ROWS_DELETED).
  const chatThread = await prisma.chatThread.create({
    data: { courierId: currentRider.id, lastMessageAt: NOW, dispatchLastReadAt: NOW },
  })
  await prisma.chatThread.create({
    data: { partnerId: partner.id, lastMessageAt: NOW, dispatchLastReadAt: NOW },
  })
  await addChatMessage(prisma, {
    threadId: chatThread.id,
    deliveryId: dirtyDelivery.id,
    body: plant('plant-chat-body'),
  })
  await addComment(prisma, {
    courierId: currentRider.id,
    text: plant('plant-comment-text'),
  })

  // Shifts (kept whole).
  const shiftSlot = await prisma.shiftSlot.create({
    data: {
      weekday: 3,
      startMinute: 600,
      endMinute: 900,
      riderCap: 4,
      minRiders: 2,
      removedAt: daysAgo(1),
    },
  })
  // Spec 0111 & 0113: safe rows cover the CHECK constraint that closed rows have riderCap null, and a dirty row
  // covers ShiftDateChange.note in KEPT_TYPED_TEXT.
  const safeShiftDateNote = 'Christmas holiday'
  const dirtyKeptShiftDateNote = plant(`plantkept-shiftdate ${customerFullName}`)
  const cleanShiftDateChange = await prisma.shiftDateChange.create({
    data: {
      shiftSlotId: shiftSlot.id,
      date: '2026-12-25',
      closed: true,
      riderCap: null,
      note: safeShiftDateNote,
      changedByUserId: adminUser.id,
    },
  })
  await prisma.shiftDateChange.create({
    data: {
      shiftSlotId: shiftSlot.id,
      date: '2026-12-26',
      closed: false,
      riderCap: 2,
      note: 'Quiet day',
      changedByUserId: adminUser.id,
    },
  })
  const dirtyShiftDateChange = await prisma.shiftDateChange.create({
    data: {
      shiftSlotId: shiftSlot.id,
      date: '2026-12-27',
      closed: false,
      riderCap: 3,
      note: dirtyKeptShiftDateNote,
      changedByUserId: adminUser.id,
    },
  })
  const safeShiftBeforeNote = 'safe-shift-before-note'
  const safeShiftAfterNote = 'safe-shift-after-note'
  const dirtyKeptShiftBeforeNote = plant(`plantkept-shiftbefore ${customerFullName}`)
  const dirtyKeptShiftAfterNote = plant(`plantkept-shiftafter ${customerFullName}`)
  const cleanShiftSlotChange = await prisma.shiftSlotChange.create({
    data: {
      shiftSlotId: shiftSlot.id,
      action: 'DATE_CHANGED',
      changedByUserId: adminUser.id,
      before: { date: '2026-12-25', startMinute: 600, endMinute: 900, closed: true, riderCap: null, note: safeShiftBeforeNote },
      after: { date: '2026-12-25', startMinute: 600, endMinute: 900, closed: false, riderCap: 4, note: safeShiftAfterNote },
    },
  })
  const dirtyShiftSlotChange = await prisma.shiftSlotChange.create({
    data: {
      shiftSlotId: shiftSlot.id,
      action: 'DATE_CHANGED',
      changedByUserId: adminUser.id,
      before: { date: '2026-12-27', startMinute: 600, endMinute: 900, closed: true, riderCap: null, note: dirtyKeptShiftBeforeNote },
      after: { date: '2026-12-27', startMinute: 600, endMinute: 900, closed: false, riderCap: 3, note: dirtyKeptShiftAfterNote },
    },
  })
  const shiftBooking = await prisma.shiftBooking.create({
    data: {
      shiftSlotId: shiftSlot.id,
      courierId: currentRider.id,
      date: '2026-12-17',
      startsAt: minutesAgo(180),
      endsAt: minutesAgo(60),
      capAtBooking: 4,
      swapOfferedAt: minutesAgo(200),
      endedAt: minutesAgo(60),
    },
  })
  await prisma.shiftBookingEvent.create({
    data: {
      shiftBookingId: shiftBooking.id,
      type: 'WENT_OFFLINE_MID_SHIFT',
      courierId: currentRider.id,
      otherCourierId: formerRider.id,
      adminUserId: adminUser.id,
      courierStatusChangeId: statusChange.id,
      cause: 'ADMIN',
      offlineAt: minutesAgo(120),
      followedUpAt: minutesAgo(110),
      followedUpByUserId: adminUser.id,
    },
  })

  // Money records.
  await addCompensation(prisma, {
    deliveryId: dirtyDelivery.id,
    courierId: currentRider.id,
    cancellationOf: dirtyDelivery.id,
    waitOf: dirtyDelivery.id,
    removalOf: removalRequest.id,
    returnOf: dirtyDelivery.id,
    reviewOf: reviewRequest.id,
    splitWaitOf: splitRequest.id,
    waitMinutes: 12,
    stopReturnOf: dirtyDelivery.id,
    settledAt: daysAgo(1),
    message: plant('plant-comp-message'),
  })

  const billBilledBy = plant('plant-bill-billedby')
  const billUndoneBy = plant('plant-bill-undoneby')
  const dirtyKeptBillRef = plant(`plantkept-billref ${customerFullName}`)
  const safeBillRef = 'safe-bill-ref-2026-12'
  const dirtyBill = await addBill(prisma, {
    partnerId: partner.id,
    billedByUserId: adminUser.id,
    billedByLabel: billBilledBy,
    undoneByUserId: adminUser.id,
    undoneByLabel: billUndoneBy,
    undoneAt: daysAgo(1),
    undoReason: plant('plant-bill-undoreason'),
    reference: dirtyKeptBillRef,
  })
  const cleanBill = await addBill(prisma, {
    partnerId: partner.id,
    billedByUserId: adminUser.id,
    billedByLabel: billBilledBy,
    reference: safeBillRef,
  })

  const partnerCharge = await prisma.partnerCharge.create({
    data: {
      partnerId: partner.id,
      deliveryId: cleanDelivery.id,
      cancellationOf: cleanDelivery.id,
      waitOf: cleanDelivery.id,
      removalOf: removalRequest.id,
      splitLegOf: cleanDelivery.id,
      splitWaitOf: splitRequest.id,
      amount: 350,
      currencyCode: 'EUR',
      reason: 'CANCELLATION',
      invoicedAt: daysAgo(1),
      billId: cleanBill.id,
      waitMinutes: 12,
    },
  })
  // Spec 0110: a second charge, waived. It can't be the one above: the database refuses a waived charge in an open bill.
  await prisma.partnerCharge.create({
    data: {
      partnerId: partner.id,
      deliveryId: cleanDelivery.id,
      amount: 120,
      currencyCode: 'EUR',
      reason: 'WAITING',
      waivedAt: daysAgo(1),
      waivedCause: 'ADMIN',
      waivedByUserId: adminUser.id,
      waivedByLabel: plant('plant-charge-waivedby'),
      waiveReason: plant('plant-charge-waivereason'),
    },
  })
  await prisma.partnerBillLine.create({
    data: {
      billId: cleanBill.id,
      chargeId: partnerCharge.id,
    },
  })
  await prisma.statementDownload.create({
    data: {
      adminUserId: adminUser.id,
      courierId: currentRider.id,
      month: '2026-12',
      format: 'CSV',
    },
  })
  await prisma.earning.create({
    data: {
      courierId: currentRider.id,
      total: 5000,
      pending: 1000,
      received: 4000,
      payoutMethod: 'BANK',
    },
  })

  const payment = await addPayment(prisma, {
    deliveryId: cleanDelivery.id,
    capturedAt: daysAgo(2),
    canceledAt: daysAgo(1),
  })

  const dirtyKeptPayoutDesc = plant(`plantkept-payoutdesc ${customerFullName}`)
  const dirtyKeptPayoutStmt = plant(`plantkept-payoutstmt ${customerFullName}`)
  const safePayoutDesc = 'safe-payout-desc-dec'
  const safePayoutStmt = 'safe-payout-stmt-dec'
  const dirtyPayout = await addPayout(prisma, {
    paymentId: payment.id,
    courierId: currentRider.id,
    description: dirtyKeptPayoutDesc,
    statementDescriptor: dirtyKeptPayoutStmt,
  })
  const cleanPayout = await addPayout(prisma, {
    paymentId: payment.id,
    courierId: currentRider.id,
    description: safePayoutDesc,
    statementDescriptor: safePayoutStmt,
  })

  const dirtyKeptRefundDesc = plant(`plantkept-refunddesc ${customerFullName}`)
  const safeRefundDesc = 'safe-refund-desc-dec'
  const dirtyRefund = await addRefund(prisma, {
    paymentId: payment.id,
    refundId: 're_keep_dirty_1',
    reason: 'REQUESTED_BY_CUSTOMER',
    status: 'SUCCEEDED',
    description: dirtyKeptRefundDesc,
  })
  const cleanRefund = await addRefund(prisma, {
    paymentId: payment.id,
    refundId: 're_keep_clean_2',
    reason: 'DUPLICATE',
    status: 'SUCCEEDED',
    description: safeRefundDesc,
  })

  await addTransfer(prisma, {
    paymentId: payment.id,
    courierId: currentRider.id,
    amountReversed: 25,
    reversed: true,
    destination: plant('plant-transfer-dest'),
    destinationPayment: plant('plant-transfer-destpay'),
  })
  await addStripePaymentData(prisma, {
    paymentId: payment.id,
    latestChargeId: 'ch_keep_1',
    paymentMethodId: plant('plant-stripe-pm'),
  })

  // Co-op settings, records, privacy and webhooks (kept whole except DispatchStop.reasonText and DataRequest.phone).
  await prisma.config.create({
    data: { key: 'keep_config_key', type: 'STRING', value: 'keep-config-value' },
  })
  const safeReasonLabel = 'Keep test reason'
  const safeReasonLabelEl = 'Δοκιμαστικός λόγος'
  const dirtyKeptReasonLabel = plant(`plantkept-rrlbl ${customerFullName}`)
  const dirtyKeptReasonLabelEl = plant(`plantkept-rrlblel ${customerFullName}`)
  const cleanRemovalReason = await prisma.removalReason.create({
    data: {
      label: safeReasonLabel,
      labelEl: safeReasonLabelEl,
      paidToRider: true,
      chargedToRestaurant: true,
      needsNote: true,
      position: 99,
      removedAt: daysAgo(1),
    },
  })
  const dirtyRemovalReason = await prisma.removalReason.create({
    data: {
      label: dirtyKeptReasonLabel,
      labelEl: dirtyKeptReasonLabelEl,
      paidToRider: true,
      chargedToRestaurant: false,
      needsNote: false,
      position: 100,
    },
  })

  const safeSettingOldNote = 'safe-set-old-note'
  const safeSettingNewNote = 'safe-set-new-note'
  const dirtyKeptSettingOldNote = plant(`plantkept-setoldnote ${customerFullName}`)
  const dirtyKeptSettingNewNote = plant(`plantkept-setnewnote ${customerFullName}`)
  const safeSettingOldLabel = 'safe-set-old-label'
  const safeSettingOldLabelEl = 'ασφαλής-παλιά'
  const safeSettingNewLabel = 'safe-set-new-label'
  const safeSettingNewLabelEl = 'ασφαλής-νέα'
  const dirtyKeptSettingOldLabel = plant(`plantkept-setoldlbl ${customerFullName}`)
  const dirtyKeptSettingOldLabelEl = plant(`plantkept-setoldlblel ${customerFullName}`)
  const dirtyKeptSettingNewLabel = plant(`plantkept-setnewlbl ${customerFullName}`)
  const dirtyKeptSettingNewLabelEl = plant(`plantkept-setnewlblel ${customerFullName}`)

  await prisma.settingChange.create({
    data: {
      key: 'keep_config_key',
      subject: 'volos',
      oldValue: { v: 1 },
      newValue: { v: 2 },
      changedByUserId: adminUser.id,
      reason: 'co-op vote',
    },
  })
  const cleanNoteSettingChange = await prisma.settingChange.create({
    data: {
      key: SHIFT_DATE_KEY,
      subject: shiftSlot.id,
      oldValue: { date: '2026-12-25', closed: true, riderCap: null, note: safeSettingOldNote },
      newValue: { date: '2026-12-25', closed: false, riderCap: 4, note: safeSettingNewNote },
      changedByUserId: adminUser.id,
    },
  })
  const dirtyNoteSettingChange = await prisma.settingChange.create({
    data: {
      key: SHIFT_DATE_KEY,
      subject: shiftSlot.id,
      oldValue: { date: '2026-12-27', closed: true, riderCap: null, note: dirtyKeptSettingOldNote },
      newValue: { date: '2026-12-27', closed: false, riderCap: 3, note: dirtyKeptSettingNewNote },
      changedByUserId: adminUser.id,
    },
  })
  const cleanLabelSettingChange = await prisma.settingChange.create({
    data: {
      key: 'removalReason',
      subject: cleanRemovalReason.id,
      oldValue: { label: safeSettingOldLabel, labelEl: safeSettingOldLabelEl, paidToRider: true },
      newValue: { label: safeSettingNewLabel, labelEl: safeSettingNewLabelEl, paidToRider: false },
      changedByUserId: adminUser.id,
    },
  })
  const dirtyLabelSettingChange = await prisma.settingChange.create({
    data: {
      key: 'removalReason',
      subject: dirtyRemovalReason.id,
      oldValue: { label: dirtyKeptSettingOldLabel, labelEl: dirtyKeptSettingOldLabelEl, paidToRider: true },
      newValue: { label: dirtyKeptSettingNewLabel, labelEl: dirtyKeptSettingNewLabelEl, paidToRider: false },
      changedByUserId: adminUser.id,
    },
  })
  await addDispatchStop(prisma, {
    endsAt: NOW,
    createdByUserId: adminUser.id,
    startedAt: minutesAgo(60),
    endedAt: minutesAgo(10),
    endedByUserId: adminUser.id,
    cancelledAt: minutesAgo(5),
    cancelledByUserId: adminUser.id,
    endWorkDoneAt: minutesAgo(8),
    reasonText: plant('plant-stop-reasontext'),
  })
  await prisma.privacyNoticeVersion.create({
    data: {
      audience: 'RIDER',
      contentEl: 'Κείμενο ενημέρωσης',
      contentEn: 'Privacy notice text',
      approvedAt: daysAgo(5),
      approvedByUserId: adminUser.id,
      showAgain: true,
    },
  })
  // DataRequest.phone is only allowed while OPEN and CUSTOMER; two closed rows cover courierId, partnerId, and closure columns.
  const openCustomerRequest = await addDataRequest(prisma, {
    subjectKind: 'CUSTOMER',
    status: 'OPEN',
    identityConfirmedAt: daysAgo(1),
    phone: plant('+306910000011'),
  })
  await addDataRequest(prisma, {
    subjectKind: 'RIDER',
    courierId: currentRider.id,
    status: 'CLOSED',
    outcome: 'REFUSED',
    refusalReason: 'IDENTITY_NOT_CONFIRMED',
    identityConfirmedAt: daysAgo(2),
    closedAt: daysAgo(1),
    closedByUserId: adminUser.id,
  })
  await addDataRequest(prisma, {
    subjectKind: 'RESTAURANT',
    partnerId: partner.id,
    status: 'CLOSED',
    outcome: 'DONE',
    closedAt: daysAgo(1),
    closedByUserId: adminUser.id,
  })
  await prisma.dataRequestAction.create({
    data: {
      requestId: openCustomerRequest.id,
      adminUserId: adminUser.id,
      action: 'SEARCHED',
      counts: { deliveries: 2 },
    },
  })
  await prisma.erasedRecord.create({
    data: {
      requestId: openCustomerRequest.id,
      recordType: 'DELIVERY',
      recordId: cleanDelivery.id,
      erasedAt: daysAgo(1),
    },
  })
  await prisma.retentionRun.create({
    data: {
      job: 'customer-erasure',
      startedAt: daysAgo(1),
      finishedAt: NOW,
      succeeded: true,
      erasedCount: 7,
    },
  })
  await addMessage(prisma, cleanDelivery, {
    tries: 2,
    lastTryAt: minutesAgo(30),
    lastAnswer: '200 OK',
    deliveredAt: minutesAgo(30),
    givenUpAt: minutesAgo(20),
    resentAt: minutesAgo(10),
    resentByUserId: adminUser.id,
  })

  return {
    planted,
    restaurantName,
    adminUser,
    adminDisplayName,
    dispatcherUser,
    dispatcherDisplayName,
    partner,
    partnerPickupLocation,
    deliveryPickupLocation,
    quotePickupLocation,
    customerLocation,
    currentRider,
    formerRider,
    dirtyQuote,
    dirtyDelivery,
    cleanDelivery,
    offerReason,
    complaint,
    reviewRequest,
    removalRequest,
    deliveryIssue,
    dirtyProductReport,
    cleanProductReport,
    splitRequest,
    sosIncident,
    eventAdminLabel,
    eventWithAdminAndNote,
    eventWithPinMove,
    legacyEvent,
    eventWithCustomerItem,
    eventWithSafeItem,
    billBilledBy,
    billUndoneBy,
    dirtyBill,
    cleanBill,
    dirtyPayout,
    cleanPayout,
    dirtyRefund,
    cleanRefund,
    cleanShiftDateChange,
    dirtyShiftDateChange,
    cleanShiftSlotChange,
    dirtyShiftSlotChange,
    cleanRemovalReason,
    dirtyRemovalReason,
    dirtyLabelRemovalRequest,
    eventWithCustomerRemovalLabel,
    eventWithSafeRemovalLabel,
    cleanNoteSettingChange,
    dirtyNoteSettingChange,
    cleanLabelSettingChange,
    dirtyLabelSettingChange,
    dirtyKept: {
      orderReference: dirtyKeptOrderRef,
      externalId: dirtyKeptExtId,
      externalStoreId: dirtyKeptExtStore,
      idempotencyKey: dirtyKeptIdempKey,
      pickupBusinessName: dirtyKeptPickupBiz,
      productItem: dirtyKeptProductItem,
      eventItem: dirtyKeptEventItem,
      billReference: dirtyKeptBillRef,
      payoutDesc: dirtyKeptPayoutDesc,
      payoutStmt: dirtyKeptPayoutStmt,
      refundDesc: dirtyKeptRefundDesc,
      shiftDateNote: dirtyKeptShiftDateNote,
      shiftBeforeNote: dirtyKeptShiftBeforeNote,
      shiftAfterNote: dirtyKeptShiftAfterNote,
      settingOldNote: dirtyKeptSettingOldNote,
      settingNewNote: dirtyKeptSettingNewNote,
      reasonLabel: dirtyKeptReasonLabel,
      reasonLabelEl: dirtyKeptReasonLabelEl,
      reqLabel: dirtyKeptReqLabel,
      reqLabelEl: dirtyKeptReqLabelEl,
      eventLabel: dirtyKeptEventLabel,
      eventLabelEl: dirtyKeptEventLabelEl,
      settingOldLabel: dirtyKeptSettingOldLabel,
      settingOldLabelEl: dirtyKeptSettingOldLabelEl,
      settingNewLabel: dirtyKeptSettingNewLabel,
      settingNewLabelEl: dirtyKeptSettingNewLabelEl,
    },
    safeKept: {
      orderReference: safeOrderRef,
      externalId: safeExtId,
      externalStoreId: safeExtStore,
      idempotencyKey: safeIdempKey,
      pickupBusinessName: restaurantName,
      productItem: safeProductItem,
      eventItem: safeEventItem,
      billReference: safeBillRef,
      payoutDesc: safePayoutDesc,
      payoutStmt: safePayoutStmt,
      refundDesc: safeRefundDesc,
      shiftDateNote: safeShiftDateNote,
      shiftBeforeNote: safeShiftBeforeNote,
      shiftAfterNote: safeShiftAfterNote,
      settingOldNote: safeSettingOldNote,
      settingNewNote: safeSettingNewNote,
      reasonLabel: safeReasonLabel,
      reasonLabelEl: safeReasonLabelEl,
      reqLabel: safeReqLabel,
      reqLabelEl: safeReqLabelEl,
      eventLabel: safeEventLabel,
      eventLabelEl: safeEventLabelEl,
      settingOldLabel: safeSettingOldLabel,
      settingOldLabelEl: safeSettingOldLabelEl,
      settingNewLabel: safeSettingNewLabel,
      settingNewLabelEl: safeSettingNewLabelEl,
    },
  }
}

describe('CleanedCopyService and CleanedCopyRepository on a real Postgres (spec 0080)', () => {
  // CleanedCopyService refuses any database whose name does not end in `_cleancopy`.
  const database = freshDatabase({ suffix: '_cleancopy' })

  describe('AC-8: coverage guard and full cleaned copy run', () => {
    test('every table and column with a rule, every erased marker, and every KEPT_TYPED_TEXT entry is populated before cleaning', async () => {
      const { prisma } = database
      await seedDatabase(prisma)

      const schema = await readInformationSchema(prisma)
      const byName = new Map(schema.map((col) => [`${col.table}.${col.column}`, col]))

      // 1) Every table that has ANY rule or KEPT_TYPED_TEXT entry must have at least one row.
      const ruledTables = new Set<Prisma.ModelName>([
        ...ALL_RULES.flatMap((rule) => tablesUnder(rule)),
        ...KEPT_TYPED_TEXT.map((entry) => entry.table),
      ])
      const emptyTables: string[] = []
      for (const table of [...ruledTables].sort()) {
        const [row] = await prisma.$queryRaw<{ count: number }[]>(
          Prisma.sql`SELECT COUNT(*)::int AS "count" FROM ${Prisma.raw(`"${table}"`)}`
        )
        if ((row?.count ?? 0) === 0) emptyTables.push(table)
      }
      expect(emptyTables).toEqual([])

      // 2) Every ruled column must hold a non-empty value on at least one row before cleaning.
      const pickupIds = Prisma.sql`
        SELECT "pickupLocationId" FROM "Partner" WHERE "pickupLocationId" IS NOT NULL
        UNION SELECT "pickupLocationId" FROM "Delivery" WHERE "pickupLocationId" IS NOT NULL
        UNION SELECT "pickupLocationId" FROM "DeliveryQuote" WHERE "pickupLocationId" IS NOT NULL
      `
      const emptyColumns: string[] = []
      for (const rule of ALL_RULES) {
        for (const table of tablesUnder(rule)) {
          for (const column of columnsUnder(table, rule)) {
            const info = byName.get(`${table}.${column}`)
            if (!info) {
              emptyColumns.push(`${table}.${column} (missing in schema)`)
              continue
            }
            const col = Prisma.raw(`"${column}"`)
            let condition: Prisma.Sql
            if (rule === 'AREA_ONLY' && ['double precision', 'real', 'numeric'].includes(info.dataType)) {
              // Customer address coordinates must not already be rounded to 2 decimals.
              condition = Prisma.sql`"id" NOT IN (${pickupIds}) AND ${col} IS DISTINCT FROM round(${col}::numeric, 2)::double precision`
            } else if (info.dataType === 'text' || info.dataType === 'character varying') {
              condition = Prisma.sql`COALESCE(${col}, '') <> ''`
            } else if (info.dataType === 'ARRAY') {
              condition = Prisma.sql`cardinality(${col}) > 0`
            } else if (info.dataType === 'json' || info.dataType === 'jsonb') {
              condition = Prisma.sql`${col} IS NOT NULL AND ${col}::text NOT IN ('null', '{}', '[]')`
            } else {
              condition = Prisma.sql`${col} IS NOT NULL`
            }
            const [row] = await prisma.$queryRaw<{ count: number }[]>(
              Prisma.sql`SELECT COUNT(*)::int AS "count" FROM ${Prisma.raw(`"${table}"`)} WHERE ${condition}`
            )
            if ((row?.count ?? 0) === 0) emptyColumns.push(`${table}.${column} (${rule})`)
          }
        }
      }
      expect(emptyColumns).toEqual([])

      // 3) Every table with an ERASED_MARKERS column must have a row with that marker still NULL before cleaning.
      const preMarked: string[] = []
      for (const [table, marker] of Object.entries(ERASED_MARKERS)) {
        if (!marker) continue
        const [row] = await prisma.$queryRaw<{ count: number }[]>(
          Prisma.sql`SELECT COUNT(*)::int AS "count" FROM ${Prisma.raw(`"${table}"`)} WHERE ${Prisma.raw(
            `"${marker}"`
          )} IS NULL`
        )
        if ((row?.count ?? 0) === 0) preMarked.push(`${table}.${marker}`)
      }
      expect(preMarked).toEqual([])

      // 4) Every KEPT_TYPED_TEXT entry must have at least one row naming a customer AND one row naming nobody.
      const repository = new CleanedCopyRepository(prisma)
      const known = knownCustomers(
        await repository.findCustomers([
          { table: 'Delivery', name: 'dropoffName', phone: 'dropoffPhoneNumber' },
          { table: 'DeliveryQuote', name: 'dropoffName', phone: 'dropoffPhoneNumber' },
          { table: 'SavedCustomer', name: 'name', phone: 'phone' },
          { table: 'DataRequest', phone: 'phone' },
        ])
      )
      const restaurants = new Set(await repository.findRestaurantNames())
      const missingKeptCases: string[] = []
      for (const entry of KEPT_TYPED_TEXT) {
        const label = [entry.table, entry.column, entry.param].filter(Boolean).join('.')
        const rows = await repository.findKeptText(entry, null, 100)
        const stays = entry.restaurantNamesStay ? restaurants : new Set<string>()
        const hasCustomer = rows.some((r) => !stays.has(r.text) && namesACustomer(r.text, r.customer, known))
        const hasSafe = rows.some((r) => stays.has(r.text) || !namesACustomer(r.text, r.customer, known))
        if (!hasCustomer) missingKeptCases.push(`${label}: missing customer-naming row`)
        if (!hasSafe) missingKeptCases.push(`${label}: missing safe row`)
      }
      expect(missingKeptCases).toEqual([])
    })

    test('wipes every planted value across all tables, preserves what is kept, leaves report.left empty, and is idempotent on a second run', async () => {
      const { prisma } = database
      const seeded = await seedDatabase(prisma)
      const repository = new CleanedCopyRepository(prisma)
      const service = new CleanedCopyService(repository)

      const first = await service.make()

      // (4a) Service's own checks report nothing left.
      expect(first.left).toEqual([])

      // (1) None of the planted texts appear in ANY text, varchar, json, jsonb, or ARRAY column of ANY table,
      //     read directly from Postgres information_schema (never through the service or repository).
      const schema = await readInformationSchema(prisma)
      const textColumnsByTable = new Map<string, string[]>()
      for (const col of schema) {
        if (!TEXT_OR_JSON_TYPES.has(col.dataType)) continue
        const list = textColumnsByTable.get(col.table) ?? []
        list.push(col.column)
        textColumnsByTable.set(col.table, list)
      }

      const leaked: string[] = []
      for (const [table, cols] of textColumnsByTable) {
        const selectList = Prisma.join(
          cols.map((col) => Prisma.sql`${Prisma.raw(`"${col}"`)}::text AS ${Prisma.raw(`"${col}"`)}`),
          ', '
        )
        const rows = await prisma.$queryRaw<Record<string, string | null>[]>(
          Prisma.sql`SELECT ${selectList} FROM ${Prisma.raw(`"${table}"`)}`
        )
        for (const row of rows) {
          for (const col of cols) {
            const value = row[col]
            if (!value) continue
            const lower = value.toLowerCase()
            for (const secret of seeded.planted) {
              if (lower.includes(secret)) leaked.push(`${table}.${col} still holds "${secret}"`)
            }
          }
        }
      }
      expect(leaked).toEqual([])

      // (2) Direct checks on every rule category and non-text column types.
      // 2a) Every ROWS_DELETED table is empty.
      for (const table of tablesUnder('ROWS_DELETED')) {
        const [row] = await prisma.$queryRaw<{ count: number }[]>(
          Prisma.sql`SELECT COUNT(*)::int AS "count" FROM ${Prisma.raw(`"${table}"`)}`
        )
        expect({ table, rows: row?.count }).toEqual({ table, rows: 0 })
      }

      // 2b) Every CLEAR column is at its exact empty value (NULL, '', or '{}').
      const schemaByName = new Map(schema.map((col) => [`${col.table}.${col.column}`, col]))
      for (const table of tablesUnder('CLEAR')) {
        for (const column of columnsUnder(table, 'CLEAR')) {
          const info = schemaByName.get(`${table}.${column}`)!
          const emptySql =
            info.nullable === 'YES' ? Prisma.sql`NULL` : info.dataType === 'ARRAY' ? Prisma.sql`'{}'` : Prisma.sql`''`
          const [row] = await prisma.$queryRaw<{ count: number }[]>(
            Prisma.sql`SELECT COUNT(*)::int AS "count" FROM ${Prisma.raw(`"${table}"`)} WHERE ${Prisma.raw(
              `"${column}"`
            )} IS DISTINCT FROM ${emptySql}`
          )
          expect({ column: `${table}.${column}`, notEmpty: row?.count }).toEqual({
            column: `${table}.${column}`,
            notEmpty: 0,
          })
        }
      }

      // 2c) Non-text cleared columns checked explicitly (bytea, PostGIS point, timestamps, floats, arrays, markers).
      const cleanedDelivery = await prisma.delivery.findUniqueOrThrow({ where: { id: seeded.dirtyDelivery.id } })
      expect(cleanedDelivery.imageData).toBeNull()
      expect(cleanedDelivery.dropoffCorrectedLatitude).toBeNull()
      expect(cleanedDelivery.dropoffCorrectedLongitude).toBeNull()
      expect(cleanedDelivery.customerNotes).toEqual([])
      expect(cleanedDelivery.customerErasedAt).not.toBeNull()

      const [riderPoint] = await prisma.$queryRaw<{ hasLocation: boolean; currentLocationAt: Date | null }[]>`
        SELECT ("currentLocation" IS NOT NULL) AS "hasLocation", "currentLocationAt"
        FROM "Courier" WHERE "id" = ${seeded.currentRider.id}
      `
      expect(riderPoint).toEqual({ hasLocation: false, currentLocationAt: null })

      // 2d) Every ERASED_MARKERS column is populated on every row.
      for (const [table, marker] of Object.entries(ERASED_MARKERS)) {
        if (!marker) continue
        const [row] = await prisma.$queryRaw<{ count: number }[]>(
          Prisma.sql`SELECT COUNT(*)::int AS "count" FROM ${Prisma.raw(`"${table}"`)} WHERE ${Prisma.raw(
            `"${marker}"`
          )} IS NULL`
        )
        expect({ marker: `${table}.${marker}`, missing: row?.count }).toEqual({
          marker: `${table}.${marker}`,
          missing: 0,
        })
      }

      // 2e) Customer address: text cleared, map point rounded to 2 decimals, isAreaOnly = true, area/city kept.
      const cleanedCustomerLoc = await prisma.location.findUniqueOrThrow({ where: { id: seeded.customerLocation.id } })
      expect(cleanedCustomerLoc).toMatchObject({
        addressLine1: null,
        addressLine2: null,
        street: null,
        houseNumber: null,
        zipCode: null,
        formattedAddress: null,
        latitude: 39.36,
        longitude: 22.94,
        isAreaOnly: true,
        area: 'KeepCustomerArea',
        city: 'KeepCustomerCity',
      })

      // 2f) Former rider renamed; admin labels coded; events cleaned; customer-naming KEPT_TYPED_TEXT coded.
      const cleanedFormerRider = await prisma.courier.findUniqueOrThrow({ where: { id: seeded.formerRider.id } })
      expect(cleanedFormerRider.firstName).toBe(formerRiderName(seeded.formerRider.id))
      expect(cleanedFormerRider.lastName).toBe('')

      const cleanedAdmin = await prisma.user.findUniqueOrThrow({ where: { id: seeded.adminUser.id } })
      expect(cleanedAdmin.displayName).toMatch(ADMIN_CODE_RE)
      expect(cleanedAdmin.displayName).not.toBe(`Admin ${plainHash8(seeded.adminDisplayName)}`)
      // Spec 0108 (AC-25): a dispatcher's name and login go as an admin's do. The close and the record of it stay.
      const cleanedDispatcher = await prisma.user.findUniqueOrThrow({ where: { id: seeded.dispatcherUser.id } })
      expect(cleanedDispatcher).toMatchObject({
        email: null,
        password: null,
        username: null,
        role: ['DISPATCHER'],
        closedAt: seeded.dispatcherUser.closedAt,
      })
      expect(cleanedDispatcher.displayName).toMatch(ADMIN_CODE_RE)
      expect(cleanedDispatcher.displayName).not.toBe(`Admin ${plainHash8(seeded.dispatcherDisplayName)}`)
      expect(cleanedDispatcher.displayName).not.toBe(cleanedAdmin.displayName)
      expect(await prisma.dashboardLoginChange.count({ where: { userId: seeded.dispatcherUser.id } })).toBe(1)

      const cleanedDirtyBill = await prisma.partnerBill.findUniqueOrThrow({ where: { id: seeded.dirtyBill.id } })
      const cleanedCleanBill = await prisma.partnerBill.findUniqueOrThrow({ where: { id: seeded.cleanBill.id } })
      expect(cleanedDirtyBill.billedByLabel).toMatch(ADMIN_CODE_RE)
      expect(cleanedDirtyBill.billedByLabel).not.toBe(`Admin ${plainHash8(seeded.billBilledBy)}`)
      expect(cleanedCleanBill.billedByLabel).toBe(cleanedDirtyBill.billedByLabel)
      expect(cleanedDirtyBill.undoneByLabel).toMatch(ADMIN_CODE_RE)
      expect(cleanedDirtyBill.undoneByLabel).not.toBe(`Admin ${plainHash8(seeded.billUndoneBy)}`)
      expect(cleanedDirtyBill.undoneByLabel).not.toBe(cleanedDirtyBill.billedByLabel)

      const cleanedAdminEvent = await prisma.deliveryEvent.findUniqueOrThrow({
        where: { id: seeded.eventWithAdminAndNote.id },
      })
      expect(cleanedAdminEvent.messageParams).toMatchObject({
        note: '',
        noteErased: true,
      })
      const cleanedEventAdmin = (cleanedAdminEvent.messageParams as { admin?: unknown }).admin
      expect(String(cleanedEventAdmin)).toMatch(ADMIN_CODE_RE)
      expect(cleanedEventAdmin).not.toBe(`Admin ${plainHash8(seeded.eventAdminLabel)}`)

      const cleanedPinEvent = await prisma.deliveryEvent.findUniqueOrThrow({
        where: { id: seeded.eventWithPinMove.id },
      })
      expect(cleanedPinEvent.messageParams).toMatchObject({ from: '', to: '', pointErased: true })

      const cleanedLegacyEvent = await prisma.deliveryEvent.findUniqueOrThrow({ where: { id: seeded.legacyEvent.id } })
      expect(cleanedLegacyEvent.message).toBe('')

      // Customer-naming KEPT_TYPED_TEXT rows replaced with secret-backed `Ref <hex8>` codes (never plain SHA-256).
      const expectRefCode = (actual: unknown, original: string) => {
        expect(typeof actual).toBe('string')
        expect(actual).toMatch(REF_CODE_RE)
        expect(actual).not.toBe(`Ref ${plainHash8(original)}`)
      }
      expectRefCode(cleanedDelivery.orderReference, seeded.dirtyKept.orderReference)
      expectRefCode(cleanedDelivery.externalId, seeded.dirtyKept.externalId)
      expectRefCode(cleanedDelivery.externalStoreId, seeded.dirtyKept.externalStoreId)
      expectRefCode(cleanedDelivery.idempotencyKey, seeded.dirtyKept.idempotencyKey)
      expectRefCode(cleanedDelivery.pickupBusinessName, seeded.dirtyKept.pickupBusinessName)
      expectRefCode(
        (await prisma.productReport.findUniqueOrThrow({ where: { id: seeded.dirtyProductReport.id } })).itemName,
        seeded.dirtyKept.productItem
      )
      expectRefCode(
        (
          (await prisma.deliveryEvent.findUniqueOrThrow({ where: { id: seeded.eventWithCustomerItem.id } }))
            .messageParams as { itemName?: unknown }
        ).itemName,
        seeded.dirtyKept.eventItem
      )
      expectRefCode(cleanedDirtyBill.reference, seeded.dirtyKept.billReference)
      const cleanedDirtyPayout = await prisma.payout.findUniqueOrThrow({ where: { id: seeded.dirtyPayout.id } })
      expectRefCode(cleanedDirtyPayout.description, seeded.dirtyKept.payoutDesc)
      expectRefCode(cleanedDirtyPayout.statementDescriptor, seeded.dirtyKept.payoutStmt)
      expectRefCode(
        (await prisma.refund.findUniqueOrThrow({ where: { id: seeded.dirtyRefund.id } })).description,
        seeded.dirtyKept.refundDesc
      )
      // Spec 0113: all fifteen shift date note and removal reason label places replaced with secret-backed Ref codes.
      expectRefCode(
        (await prisma.shiftDateChange.findUniqueOrThrow({ where: { id: seeded.dirtyShiftDateChange.id } })).note,
        seeded.dirtyKept.shiftDateNote
      )
      const cleanedDirtyShiftSlotChange = await prisma.shiftSlotChange.findUniqueOrThrow({
        where: { id: seeded.dirtyShiftSlotChange.id },
      })
      const dirtyBefore = cleanedDirtyShiftSlotChange.before as Record<string, unknown>
      expectRefCode(dirtyBefore.note, seeded.dirtyKept.shiftBeforeNote)
      expect(dirtyBefore).toEqual({
        date: '2026-12-27',
        startMinute: 600,
        endMinute: 900,
        closed: true,
        riderCap: null,
        note: dirtyBefore.note,
      })
      const dirtyAfter = cleanedDirtyShiftSlotChange.after as Record<string, unknown>
      expectRefCode(dirtyAfter.note, seeded.dirtyKept.shiftAfterNote)
      expect(dirtyAfter).toEqual({
        date: '2026-12-27',
        startMinute: 600,
        endMinute: 900,
        closed: false,
        riderCap: 3,
        note: dirtyAfter.note,
      })
      const cleanedDirtyNoteSetting = await prisma.settingChange.findUniqueOrThrow({
        where: { id: seeded.dirtyNoteSettingChange.id },
      })
      const dirtySettingOldNote = (cleanedDirtyNoteSetting.oldValue as Record<string, unknown>).note
      expectRefCode(dirtySettingOldNote, seeded.dirtyKept.settingOldNote)
      expect(cleanedDirtyNoteSetting.oldValue).toEqual({
        date: '2026-12-27',
        closed: true,
        riderCap: null,
        note: dirtySettingOldNote,
      })
      const dirtySettingNewNote = (cleanedDirtyNoteSetting.newValue as Record<string, unknown>).note
      expectRefCode(dirtySettingNewNote, seeded.dirtyKept.settingNewNote)
      expect(cleanedDirtyNoteSetting.newValue).toEqual({
        date: '2026-12-27',
        closed: false,
        riderCap: 3,
        note: dirtySettingNewNote,
      })
      const cleanedDirtyReason = await prisma.removalReason.findUniqueOrThrow({
        where: { id: seeded.dirtyRemovalReason.id },
      })
      expectRefCode(cleanedDirtyReason.label, seeded.dirtyKept.reasonLabel)
      expectRefCode(cleanedDirtyReason.labelEl, seeded.dirtyKept.reasonLabelEl)
      const cleanedDirtyReq = await prisma.deliveryRemovalRequest.findUniqueOrThrow({
        where: { id: seeded.dirtyLabelRemovalRequest.id },
      })
      expectRefCode(cleanedDirtyReq.label, seeded.dirtyKept.reqLabel)
      expectRefCode(cleanedDirtyReq.labelEl, seeded.dirtyKept.reqLabelEl)
      const cleanedDirtyRemEvent = await prisma.deliveryEvent.findUniqueOrThrow({
        where: { id: seeded.eventWithCustomerRemovalLabel.id },
      })
      const dirtyEventParams = cleanedDirtyRemEvent.messageParams as { label?: unknown; labelEl?: unknown }
      expectRefCode(dirtyEventParams.label, seeded.dirtyKept.eventLabel)
      expectRefCode(dirtyEventParams.labelEl, seeded.dirtyKept.eventLabelEl)
      expect(cleanedDirtyRemEvent.messageParams).toEqual({
        label: dirtyEventParams.label,
        labelEl: dirtyEventParams.labelEl,
      })
      expect(cleanedDirtyRemEvent.message).toBe(
        renderEventMessage('en', 'REMOVAL_REQUESTED', cleanedDirtyRemEvent.messageParams as EventMessageParams)
      )
      const cleanedDirtyLabelSetting = await prisma.settingChange.findUniqueOrThrow({
        where: { id: seeded.dirtyLabelSettingChange.id },
      })
      const dirtyOldLabelVal = cleanedDirtyLabelSetting.oldValue as Record<string, unknown>
      expectRefCode(dirtyOldLabelVal.label, seeded.dirtyKept.settingOldLabel)
      expectRefCode(dirtyOldLabelVal.labelEl, seeded.dirtyKept.settingOldLabelEl)
      expect(cleanedDirtyLabelSetting.oldValue).toEqual({
        label: dirtyOldLabelVal.label,
        labelEl: dirtyOldLabelVal.labelEl,
        paidToRider: true,
      })
      const dirtyNewLabelVal = cleanedDirtyLabelSetting.newValue as Record<string, unknown>
      expectRefCode(dirtyNewLabelVal.label, seeded.dirtyKept.settingNewLabel)
      expectRefCode(dirtyNewLabelVal.labelEl, seeded.dirtyKept.settingNewLabelEl)
      expect(cleanedDirtyLabelSetting.newValue).toEqual({
        label: dirtyNewLabelVal.label,
        labelEl: dirtyNewLabelVal.labelEl,
        paidToRider: false,
      })

      // (3) What is kept is unchanged: KEEP columns, current rider's name, all three pickup addresses, safe typed texts.
      const cleanedPartner = await prisma.partner.findUniqueOrThrow({ where: { id: seeded.partner.id } })
      expect(cleanedPartner.name).toBe(seeded.restaurantName)
      expect(cleanedPartner.logo).toBe('keep-partner-logo.png')

      expect(cleanedDelivery.dropoffLocationId).toBe(seeded.customerLocation.id)
      expect(cleanedDelivery.pay).toBe(450)
      expect(cleanedDelivery.fee).toBe(45)
      expect(cleanedDelivery.totalCost).toBe(495)

      const cleanedQuote = await prisma.deliveryQuote.findUniqueOrThrow({ where: { id: seeded.dirtyQuote.id } })
      expect(cleanedQuote.dropoffLocationId).toBe(seeded.customerLocation.id)

      const cleanedOfferReason = await prisma.offerReason.findUniqueOrThrow({ where: { id: seeded.offerReason.id } })
      expect(cleanedOfferReason.values).toEqual({ keepMetric: 42 })
      expect(cleanedOfferReason.candidates).toBeNull()

      const cleanedCurrentRider = await prisma.courier.findUniqueOrThrow({ where: { id: seeded.currentRider.id } })
      expect(cleanedCurrentRider.firstName).toBe('KeepCurrentFirst')
      expect(cleanedCurrentRider.lastName).toBe('KeepCurrentLast')

      // Every pickup address (via Partner, Delivery, and DeliveryQuote) stayed whole with its exact unrounded point.
      expect(await prisma.location.findUniqueOrThrow({ where: { id: seeded.partnerPickupLocation.id } })).toMatchObject(
        {
          addressLine1: 'Keep Partner Pickup 1',
          street: 'Dimitriados',
          houseNumber: '11',
          zipCode: '38221',
          formattedAddress: 'Dimitriados 11, Volos 38221',
          latitude: 39.351234,
          longitude: 22.931234,
          isAreaOnly: false,
        }
      )
      expect(
        await prisma.location.findUniqueOrThrow({ where: { id: seeded.deliveryPickupLocation.id } })
      ).toMatchObject({
        addressLine1: 'Keep Delivery Pickup 2',
        latitude: 39.352345,
        longitude: 22.932345,
        isAreaOnly: false,
      })
      expect(await prisma.location.findUniqueOrThrow({ where: { id: seeded.quotePickupLocation.id } })).toMatchObject({
        addressLine1: 'Keep Quote Pickup 3',
        latitude: 39.353456,
        longitude: 22.933456,
        isAreaOnly: false,
      })

      // Every KEPT_TYPED_TEXT "names nobody" row is unchanged.
      const cleanedSafeDelivery = await prisma.delivery.findUniqueOrThrow({ where: { id: seeded.cleanDelivery.id } })
      expect(cleanedSafeDelivery.orderReference).toBe(seeded.safeKept.orderReference)
      expect(cleanedSafeDelivery.externalId).toBe(seeded.safeKept.externalId)
      expect(cleanedSafeDelivery.externalStoreId).toBe(seeded.safeKept.externalStoreId)
      expect(cleanedSafeDelivery.idempotencyKey).toBe(seeded.safeKept.idempotencyKey)
      expect(cleanedSafeDelivery.pickupBusinessName).toBe(seeded.safeKept.pickupBusinessName)
      expect(
        (await prisma.productReport.findUniqueOrThrow({ where: { id: seeded.cleanProductReport.id } })).itemName
      ).toBe(seeded.safeKept.productItem)
      expect(
        (await prisma.deliveryEvent.findUniqueOrThrow({ where: { id: seeded.eventWithSafeItem.id } })).messageParams
      ).toMatchObject({ itemName: seeded.safeKept.eventItem })
      expect(cleanedCleanBill.reference).toBe(seeded.safeKept.billReference)
      const cleanedSafePayout = await prisma.payout.findUniqueOrThrow({ where: { id: seeded.cleanPayout.id } })
      expect(cleanedSafePayout.description).toBe(seeded.safeKept.payoutDesc)
      expect(cleanedSafePayout.statementDescriptor).toBe(seeded.safeKept.payoutStmt)
      expect((await prisma.refund.findUniqueOrThrow({ where: { id: seeded.cleanRefund.id } })).description).toBe(
        seeded.safeKept.refundDesc
      )
      expect(
        (await prisma.shiftDateChange.findUniqueOrThrow({ where: { id: seeded.cleanShiftDateChange.id } })).note
      ).toBe(seeded.safeKept.shiftDateNote)
      const cleanedSafeShiftSlotChange = await prisma.shiftSlotChange.findUniqueOrThrow({
        where: { id: seeded.cleanShiftSlotChange.id },
      })
      expect(cleanedSafeShiftSlotChange.before).toMatchObject({ note: seeded.safeKept.shiftBeforeNote })
      expect(cleanedSafeShiftSlotChange.after).toMatchObject({ note: seeded.safeKept.shiftAfterNote })
      const cleanedSafeNoteSetting = await prisma.settingChange.findUniqueOrThrow({
        where: { id: seeded.cleanNoteSettingChange.id },
      })
      expect(cleanedSafeNoteSetting.oldValue).toMatchObject({ note: seeded.safeKept.settingOldNote })
      expect(cleanedSafeNoteSetting.newValue).toMatchObject({ note: seeded.safeKept.settingNewNote })
      const cleanedSafeReason = await prisma.removalReason.findUniqueOrThrow({
        where: { id: seeded.cleanRemovalReason.id },
      })
      expect(cleanedSafeReason.label).toBe(seeded.safeKept.reasonLabel)
      expect(cleanedSafeReason.labelEl).toBe(seeded.safeKept.reasonLabelEl)
      const cleanedSafeReq = await prisma.deliveryRemovalRequest.findUniqueOrThrow({
        where: { id: seeded.removalRequest.id },
      })
      expect(cleanedSafeReq.label).toBe(seeded.safeKept.reqLabel)
      expect(cleanedSafeReq.labelEl).toBe(seeded.safeKept.reqLabelEl)
      const cleanedSafeRemEvent = await prisma.deliveryEvent.findUniqueOrThrow({
        where: { id: seeded.eventWithSafeRemovalLabel.id },
      })
      expect(cleanedSafeRemEvent.messageParams).toEqual({
        label: seeded.safeKept.eventLabel,
        labelEl: seeded.safeKept.eventLabelEl,
      })
      const cleanedSafeLabelSetting = await prisma.settingChange.findUniqueOrThrow({
        where: { id: seeded.cleanLabelSettingChange.id },
      })
      expect(cleanedSafeLabelSetting.oldValue).toEqual({
        label: seeded.safeKept.settingOldLabel,
        labelEl: seeded.safeKept.settingOldLabelEl,
        paidToRider: true,
      })
      expect(cleanedSafeLabelSetting.newValue).toEqual({
        label: seeded.safeKept.settingNewLabel,
        labelEl: seeded.safeKept.settingNewLabelEl,
        paidToRider: false,
      })

      // (4b) A second run changes 0 rows in EVERY step and still leaves nothing behind.
      const second = await service.make()
      expect(second.left).toEqual([])
      expect(second.changed.length).toBeGreaterThan(0)
      expect(second.changed.filter((step) => step.rows !== 0)).toEqual([])
    })

    test('leaves every KEEP, RECORD, and PERSON_ID column unchanged across every surviving table (row 304)', async () => {
      const { prisma } = database
      await seedDatabase(prisma)
      const repository = new CleanedCopyRepository(prisma)
      const service = new CleanedCopyService(repository)

      const schema = await readInformationSchema(prisma)
      const schemaByName = new Map(schema.map((col) => [`${col.table}.${col.column}`, col]))
      const primaryKeys = await readPrimaryKeys(prisma)
      const deletedTables = await readDeletedTables(prisma)
      const keptByTable = keptColumnsByTable(deletedTables)

      // Work out which individual cells make() is defined to change (purely from the rules, before make() runs):
      // 1) Customer-naming rows of KEPT_TYPED_TEXT columns: plain columns replace the whole cell, while JSON columns
      //    with a `param` replace ONLY that key and must keep every other key equal by value.
      const expectedChanges = new Set<string>()
      const expectedJsonParamChanges = new Map<string, Set<string>>()
      const known = knownCustomers(await repository.findCustomers(CUSTOMER_SOURCES))
      const restaurants = new Set(await repository.findRestaurantNames())
      for (const entry of KEPT_TYPED_TEXT) {
        const stays = entry.restaurantNamesStay ? restaurants : new Set<string>()
        const rows = await repository.findKeptText(entry, null, 1000)
        for (const row of rows) {
          if (!stays.has(row.text) && namesACustomer(row.text, row.customer, known)) {
            const cellKey = `${entry.table}.${row.id}.${entry.column}`
            if (entry.param) {
              const params = expectedJsonParamChanges.get(cellKey) ?? new Set<string>()
              params.add(entry.param)
              expectedJsonParamChanges.set(cellKey, params)
            } else {
              expectedChanges.add(cellKey)
            }
          }
        }
      }

      // 2) Pickup location ids from PICKUP_ADDRESS_COLUMNS (their isAreaOnly must stay false; non-pickup false flips to true).
      const pickupUnion = Prisma.join(
        PICKUP_ADDRESS_COLUMNS.map(
          ([table, col]) =>
            Prisma.sql`SELECT ${Prisma.raw(`"${col}"`)}::text AS "id" FROM ${Prisma.raw(`"${table}"`)} WHERE ${Prisma.raw(
              `"${col}"`
            )} IS NOT NULL`
        ),
        ' UNION '
      )
      const pickupIds = new Set((await prisma.$queryRaw<{ id: string }[]>(pickupUnion)).map((row) => row.id))

      // Snapshot every KEEP, RECORD, and PERSON_ID column of every surviving table BEFORE cleaning.
      const before = new Map<Prisma.ModelName, Map<string, Record<string, string | null>>>()
      const comparedColumns = new Set<string>()
      const unpopulatedColumns: string[] = []

      for (const [table, columns] of keptByTable) {
        const pkColumn = primaryKeys.get(table)
        expect(pkColumn).toBeDefined()
        const rows = await snapshotTable(prisma, table, pkColumn!, columns)
        before.set(table, rows)

        const marker = ERASED_MARKERS[table]
        for (const column of columns) {
          const info = schemaByName.get(`${table}.${column}`)
          expect(info).toBeDefined()
          let sawTellingUnchangedValue = false

          for (const [pk, row] of rows) {
            const value = row[column] ?? null
            // 3) NULL erased markers are populated by clear(); non-pickup Location.isAreaOnly=false is set to true.
            if (column === marker && value === null) {
              expectedChanges.add(`${table}.${pk}.${column}`)
              continue
            }
            if (table === 'Location' && column === 'isAreaOnly' && !pickupIds.has(pk) && value === 'false') {
              expectedChanges.add(`${table}.${pk}.${column}`)
              continue
            }
            if (expectedChanges.has(`${table}.${pk}.${column}`)) continue

            comparedColumns.add(`${table}.${column}`)
            if (hasTellingValue(info!.dataType, value)) {
              sawTellingUnchangedValue = true
            }
          }

          if (!sawTellingUnchangedValue) {
            unpopulatedColumns.push(`${table}.${column} (${info!.dataType})`)
          }
        }
      }

      // Must fail if the rules produced no column to compare, or if any kept column lacked a telling non-null value.
      expect(comparedColumns.size).toBeGreaterThan(0)
      expect(expectedJsonParamChanges.size).toBeGreaterThan(0)
      expect(unpopulatedColumns).toEqual([])

      const report = await service.make()
      expect(report.left).toEqual([])

      // Re-read every surviving table AFTER cleaning and verify every compared cell is unchanged.
      const changes: string[] = []
      const seenRefCodes = new Map<string, string>()
      for (const [table, columns] of keptByTable) {
        const pkColumn = primaryKeys.get(table)!
        const beforeRows = before.get(table)!
        const afterRows = await snapshotTable(prisma, table, pkColumn, columns)

        if (afterRows.size !== beforeRows.size) {
          changes.push(`${table}: row count changed from ${beforeRows.size} to ${afterRows.size}`)
        }
        for (const [pk, beforeRow] of beforeRows) {
          const afterRow = afterRows.get(pk)
          if (!afterRow) {
            changes.push(`${table} [${pk}]: row disappeared`)
            continue
          }
          for (const column of columns) {
            const cellKey = `${table}.${pk}.${column}`
            if (expectedChanges.has(cellKey)) continue
            const prev = beforeRow[column] ?? null
            const next = afterRow[column] ?? null
            const changedParams = expectedJsonParamChanges.get(cellKey)
            if (changedParams) {
              // For JSON columns with a `param` entry, every OTHER key must stay equal by value (wiping the JSON fails).
              let prevObj: unknown
              let nextObj: unknown
              try {
                prevObj = prev === null ? null : JSON.parse(prev)
                nextObj = next === null ? null : JSON.parse(next)
              } catch {
                changes.push(`${table}.${column} [${pk}]: invalid JSON after cleaning (${JSON.stringify(next)})`)
                continue
              }
              if (
                typeof prevObj !== 'object' ||
                prevObj === null ||
                Array.isArray(prevObj) ||
                typeof nextObj !== 'object' ||
                nextObj === null ||
                Array.isArray(nextObj)
              ) {
                changes.push(`${table}.${column} [${pk}]: expected JSON object, got ${JSON.stringify(next)}`)
                continue
              }
              const prevRecord = prevObj as Record<string, unknown>
              const nextRecord = nextObj as Record<string, unknown>
              const prevKeys = Object.keys(prevRecord).sort()
              const nextKeys = Object.keys(nextRecord).sort()
              if (JSON.stringify(prevKeys) !== JSON.stringify(nextKeys)) {
                changes.push(
                  `${table}.${column} [${pk}]: keys changed from ${JSON.stringify(prevKeys)} to ${JSON.stringify(nextKeys)}`
                )
                continue
              }
              for (const key of prevKeys) {
                if (changedParams.has(key)) {
                  const original = String(prevRecord[key])
                  const actual = nextRecord[key]
                  if (typeof actual !== 'string' || !REF_CODE_RE.test(actual)) {
                    changes.push(
                      `${table}.${column}.${key} [${pk}]: expected Ref code, got ${JSON.stringify(actual)}`
                    )
                  } else if (actual === `Ref ${plainHash8(original)}`) {
                    changes.push(`${table}.${column}.${key} [${pk}]: got plain SHA-256 code ${actual}`)
                  } else {
                    const prior = seenRefCodes.get(original)
                    if (prior && prior !== actual) {
                      changes.push(`${table}.${column}.${key} [${pk}]: inconsistent code ${actual} vs ${prior}`)
                    }
                    seenRefCodes.set(original, actual)
                  }
                } else if (
                  JSON.stringify(canonicalJson(prevRecord[key])) !== JSON.stringify(canonicalJson(nextRecord[key]))
                ) {
                  changes.push(
                    `${table}.${column}.${key} [${pk}]: ${JSON.stringify(prevRecord[key])} -> ${JSON.stringify(nextRecord[key])}`
                  )
                }
              }
              continue
            }
            if (prev !== next) {
              changes.push(`${table}.${column} [${pk}]: ${JSON.stringify(prev)} -> ${JSON.stringify(next)}`)
            }
          }
        }
      }

      expect(changes).toEqual([])
    })
  })

  describe('AC-9: the check methods find dirty rows before cleaning and 0 after', () => {
    test('every count method reports > 0 before make() and 0 after, for every ruled table and column', async () => {
      const { prisma } = database
      await seedDatabase(prisma)
      const repository = new CleanedCopyRepository(prisma)
      const service = new CleanedCopyService(repository)

      const columns = await repository.columns()
      const byName = new Map<string, ColumnInfo>(columns.map((col) => [`${col.table}.${col.column}`, col]))

      const areaOnlyColumns = columnsUnder('Location', 'AREA_ONLY').map((col) => byName.get(`Location.${col}`)!)

      // Record every check BEFORE cleaning.
      const rowsBefore = new Map<string, number>()
      for (const table of tablesUnder('ROWS_DELETED')) {
        rowsBefore.set(table, await repository.countRows(table))
      }

      const clearedBefore = new Map<string, number>()
      for (const table of tablesUnder('CLEAR')) {
        for (const column of columnsUnder(table, 'CLEAR')) {
          clearedBefore.set(
            `${table}.${column}`,
            await repository.countNotCleared(table, byName.get(`${table}.${column}`)!)
          )
        }
      }

      const markersBefore = new Map<string, number>()
      for (const table of tablesUnder('CLEAR')) {
        const marker = ERASED_MARKERS[table]
        if (marker) markersBefore.set(`${table}.${marker}`, await repository.countMarkerMissing(table, marker))
      }

      const adminsBefore = new Map<string, number>()
      for (const table of tablesUnder('ADMIN_CODE')) {
        for (const column of columnsUnder(table, 'ADMIN_CODE')) {
          adminsBefore.set(`${table}.${column}`, await repository.countNotAdminCode(table, column))
        }
      }

      const addressesBefore = await repository.countAddressesLeft(areaOnlyColumns)
      const eventsBefore = await repository.countEventTextLeft()
      const emailsBefore = await repository.countEmails('User', 'email')
      const mobilesBefore = await repository.countMobiles('Delivery', 'dropoffPhoneNumber')

      // Clean the database.
      const report = await service.make()
      expect(report.left).toEqual([])

      // Assert > 0 before and 0 after for every table and column, one assertion each naming what failed.
      for (const table of tablesUnder('ROWS_DELETED')) {
        const after = await repository.countRows(table)
        expect({ check: `countRows(${table})`, foundBefore: (rowsBefore.get(table) ?? 0) > 0, after }).toEqual({
          check: `countRows(${table})`,
          foundBefore: true,
          after: 0,
        })
      }

      for (const table of tablesUnder('CLEAR')) {
        for (const column of columnsUnder(table, 'CLEAR')) {
          const key = `${table}.${column}`
          const after = await repository.countNotCleared(table, byName.get(key)!)
          expect({ check: `countNotCleared(${key})`, foundBefore: (clearedBefore.get(key) ?? 0) > 0, after }).toEqual({
            check: `countNotCleared(${key})`,
            foundBefore: true,
            after: 0,
          })
        }
      }

      for (const table of tablesUnder('CLEAR')) {
        const marker = ERASED_MARKERS[table]
        if (!marker) continue
        const key = `${table}.${marker}`
        const after = await repository.countMarkerMissing(table, marker)
        expect({
          check: `countMarkerMissing(${key})`,
          foundBefore: (markersBefore.get(key) ?? 0) > 0,
          after,
        }).toEqual({
          check: `countMarkerMissing(${key})`,
          foundBefore: true,
          after: 0,
        })
      }

      for (const table of tablesUnder('ADMIN_CODE')) {
        for (const column of columnsUnder(table, 'ADMIN_CODE')) {
          const key = `${table}.${column}`
          const after = await repository.countNotAdminCode(table, column)
          expect({ check: `countNotAdminCode(${key})`, foundBefore: (adminsBefore.get(key) ?? 0) > 0, after }).toEqual({
            check: `countNotAdminCode(${key})`,
            foundBefore: true,
            after: 0,
          })
        }
      }

      const addressesAfter = await repository.countAddressesLeft(areaOnlyColumns)
      expect({
        check: 'countAddressesLeft(Location)',
        foundBefore: addressesBefore > 0,
        after: addressesAfter,
      }).toEqual({ check: 'countAddressesLeft(Location)', foundBefore: true, after: 0 })

      const eventsAfter = await repository.countEventTextLeft()
      expect({ check: 'countEventTextLeft(DeliveryEvent)', foundBefore: eventsBefore > 0, after: eventsAfter }).toEqual(
        {
          check: 'countEventTextLeft(DeliveryEvent)',
          foundBefore: true,
          after: 0,
        }
      )

      const emailsAfter = await repository.countEmails('User', 'email')
      expect({ check: 'countEmails(User.email)', foundBefore: emailsBefore > 0, after: emailsAfter }).toEqual({
        check: 'countEmails(User.email)',
        foundBefore: true,
        after: 0,
      })

      const mobilesAfter = await repository.countMobiles('Delivery', 'dropoffPhoneNumber')
      expect({
        check: 'countMobiles(Delivery.dropoffPhoneNumber)',
        foundBefore: mobilesBefore > 0,
        after: mobilesAfter,
      }).toEqual({
        check: 'countMobiles(Delivery.dropoffPhoneNumber)',
        foundBefore: true,
        after: 0,
      })
    })

    test('countNotRefolded reports 1 when the fold trigger is disabled and an old searchFold is written, for Delivery and Courier', async () => {
      const { prisma } = database
      const repository = new CleanedCopyRepository(prisma)

      const delivery = await addDelivery(prisma, {
        orderReference: 'REF-1',
        dropoffName: 'Eleni',
        pickupBusinessName: 'Nosh',
      })
      const rider = await addRider(prisma, {
        firstName: 'Nikos',
        lastName: 'Georgiou',
        phoneNumber: '+306910000099',
      })

      // Triggers keep searchFold in step on every normal write.
      expect(await repository.countNotRefolded('Delivery', 'searchFold')).toBe(0)
      expect(await repository.countNotRefolded('Courier', 'searchFold')).toBe(0)

      // Disable the triggers so we can write a stale searchFold, proving countNotRefolded really detects it.
      await prisma.$executeRaw`ALTER TABLE "Delivery" DISABLE TRIGGER delivery_search_fold`
      await prisma.$executeRaw`UPDATE "Delivery" SET "searchFold" = 'stale delivery fold' WHERE "id" = ${delivery.id}`
      await prisma.$executeRaw`ALTER TABLE "Delivery" ENABLE TRIGGER delivery_search_fold`

      await prisma.$executeRaw`ALTER TABLE "Courier" DISABLE TRIGGER courier_search_fold`
      await prisma.$executeRaw`UPDATE "Courier" SET "searchFold" = 'stale courier fold' WHERE "id" = ${rider.id}`
      await prisma.$executeRaw`ALTER TABLE "Courier" ENABLE TRIGGER courier_search_fold`

      expect(await repository.countNotRefolded('Delivery', 'searchFold')).toBe(1)
      expect(await repository.countNotRefolded('Courier', 'searchFold')).toBe(1)
    })
  })

  describe('targeted repository rules on real rows (spec 0080, AC-8, AC-9)', () => {
    // Helper: reads the real Location AREA_ONLY column definitions from the database.
    async function areaOnlyColumnsOf(repository: CleanedCopyRepository): Promise<ColumnInfo[]> {
      const byName = new Map((await repository.columns()).map((col) => [`${col.table}.${col.column}`, col]))
      return columnsUnder('Location', 'AREA_ONLY').map((col) => byName.get(`Location.${col}`)!)
    }

    // Helper: collects all pages from a cursor-paged query, stopping early if a broken cursor loops.
    async function readAllPages<T extends { id: string }>(
      fetchPage: (afterId: string | null) => Promise<T[]>,
      maxPages = 10
    ): Promise<T[]> {
      const collected: T[] = []
      let afterId: string | null = null
      for (let page = 0; page < maxPages; page++) {
        const batch = await fetchPage(afterId)
        if (batch.length === 0) break
        collected.push(...batch)
        afterId = batch[batch.length - 1]!.id
      }
      return collected
    }

    test('pickupAddressIds skips NULL pickupLocationId so NOT IN still cleans customer addresses', async () => {
      const { prisma } = database
      const repository = new CleanedCopyRepository(prisma)
      const areaOnlyColumns = await areaOnlyColumnsOf(repository)

      // A restaurant with no pickup address puts a NULL in Partner.pickupLocationId; without WHERE ... IS NOT NULL,
      // Postgres NOT IN (...) evaluates to UNKNOWN and skips every customer address.
      await addRestaurant(prisma, { pickupLocationId: null })
      const pickupLocation = await addLocation(prisma, {
        addressLine1: '10 Pickup St',
        latitude: 39.351234,
        longitude: 22.931234,
        isAreaOnly: false,
      })
      await addRestaurant(prisma, { pickupLocationId: pickupLocation.id })
      const customerLocation = await addLocation(prisma, {
        addressLine1: '20 Customer St',
        latitude: 39.361234,
        longitude: 22.944321,
        isAreaOnly: false,
      })

      expect(await repository.countAddressesLeft(areaOnlyColumns)).toBe(1)
      expect(await repository.makeAreaOnly(areaOnlyColumns)).toBe(1)
      expect(await repository.countAddressesLeft(areaOnlyColumns)).toBe(0)

      const cleanedCustomer = await prisma.location.findUniqueOrThrow({ where: { id: customerLocation.id } })
      expect(cleanedCustomer.addressLine1).toBeNull()
      expect(cleanedCustomer.latitude).toBe(39.36)
      expect(cleanedCustomer.longitude).toBe(22.94)
      expect(cleanedCustomer.isAreaOnly).toBe(true)

      const untouchedPickup = await prisma.location.findUniqueOrThrow({ where: { id: pickupLocation.id } })
      expect(untouchedPickup.addressLine1).toBe('10 Pickup St')
      expect(untouchedPickup.isAreaOnly).toBe(false)
    })

    test('clear keeps an already-set erased marker date (COALESCE) while still clearing remaining text', async () => {
      const { prisma } = database
      const repository = new CleanedCopyRepository(prisma)
      const dropoffNameCol = (await repository.columns()).find(
        (col) => col.table === 'Delivery' && col.column === 'dropoffName'
      )!

      const originalDate = daysAgo(5)
      const alreadyMarked = await addDelivery(prisma, {
        dropoffName: 'Still holds a name',
        customerErasedAt: originalDate,
      })
      const unmarked = await addDelivery(prisma, {
        dropoffName: '',
        customerErasedAt: null,
      })

      const updated = await repository.clear('Delivery', [dropoffNameCol], 'customerErasedAt')
      expect(updated).toBe(2)

      const reloadedMarked = await prisma.delivery.findUniqueOrThrow({ where: { id: alreadyMarked.id } })
      expect(reloadedMarked.dropoffName).toBe('')
      expect(reloadedMarked.customerErasedAt).toEqual(originalDate)

      const reloadedUnmarked = await prisma.delivery.findUniqueOrThrow({ where: { id: unmarked.id } })
      expect(reloadedUnmarked.customerErasedAt).not.toBeNull()
    })

    test('countAddressesLeft and makeAreaOnly include an address with empty text and rounded point when isAreaOnly is false', async () => {
      const { prisma } = database
      const repository = new CleanedCopyRepository(prisma)
      const areaOnlyColumns = await areaOnlyColumnsOf(repository)

      // No street text and coordinates already at 2 decimals, so only isAreaOnly = false marks it as uncleaned.
      const unmarkedArea = await addLocation(prisma, {
        addressLine1: null,
        addressLine2: null,
        street: null,
        houseNumber: null,
        zipCode: null,
        formattedAddress: null,
        latitude: 39.36,
        longitude: 22.94,
        isAreaOnly: false,
      })

      expect(await repository.countAddressesLeft(areaOnlyColumns)).toBe(1)
      expect(await repository.makeAreaOnly(areaOnlyColumns)).toBe(1)

      const updated = await prisma.location.findUniqueOrThrow({ where: { id: unmarkedArea.id } })
      expect(updated.isAreaOnly).toBe(true)
      expect(await repository.countAddressesLeft(areaOnlyColumns)).toBe(0)
      expect(await repository.makeAreaOnly(areaOnlyColumns)).toBe(0)
    })

    test('findEventsToClean pages in id order after afterId without repeating an earlier no-code event', async () => {
      const { prisma } = database
      const repository = new CleanedCopyRepository(prisma)
      const delivery = await addDelivery(prisma)

      // Putting a legacy no-code event on the first page catches both removing `AND "id" > afterId` AND removing the
      // brackets around eventTextLeft() (where OR would let the no-code branch escape `AND "id" >`).
      await addEvent(prisma, {
        id: 'ev-1',
        deliveryId: delivery.id,
        messageCode: null,
        messageParams: Prisma.DbNull,
        message: 'Legacy sentence with no code',
      })
      await addEvent(prisma, {
        id: 'ev-2',
        deliveryId: delivery.id,
        messageCode: 'ADMIN_NOTE',
        messageParams: { note: 'Admin note' },
        message: 'Admin note',
      })
      await addEvent(prisma, {
        id: 'ev-3',
        deliveryId: delivery.id,
        messageCode: 'DROPOFF_MOVED_BY_RIDER',
        messageParams: { metres: 40, from: '39.36, 22.94', outcome: 'UPDATED' },
        message: 'Moved 40 m',
      })
      // Clean event that must never be returned on any page.
      await addEvent(prisma, {
        id: 'ev-4',
        deliveryId: delivery.id,
        messageCode: 'HANDED_BACK',
        messageParams: Prisma.DbNull,
        message: 'Handed back',
      })

      const seen = await readAllPages((afterId) => repository.findEventsToClean(afterId, 2))
      expect(seen.map((event) => event.id)).toEqual(['ev-1', 'ev-2', 'ev-3'])
    })

    test('findKeptText pages in id order for a plain column and a Json param, skipping empty and null values', async () => {
      const { prisma } = database
      const repository = new CleanedCopyRepository(prisma)

      // Plain column with onItsDelivery: true (reads dropoffName as customer).
      const d1 = await addDelivery(prisma, { id: 'del-1', orderReference: 'Ref A', dropoffName: 'Maria' })
      await addDelivery(prisma, { id: 'del-2', orderReference: 'Ref B', dropoffName: 'Nikos' })
      await addDelivery(prisma, { id: 'del-3', orderReference: 'Ref C', dropoffName: '' })
      await addDelivery(prisma, { id: 'del-4', orderReference: '' })
      await addDelivery(prisma, { id: 'del-5', orderReference: null })

      const plainRows = await readAllPages((afterId) =>
        repository.findKeptText({ table: 'Delivery', column: 'orderReference', onItsDelivery: true }, afterId, 2)
      )
      expect(plainRows).toEqual([
        { id: 'del-1', text: 'Ref A', customer: 'Maria' },
        { id: 'del-2', text: 'Ref B', customer: 'Nikos' },
        { id: 'del-3', text: 'Ref C', customer: '' },
      ])

      // Json param entry (`messageParams->>'itemName'`).
      await addEvent(prisma, {
        id: 'evt-1',
        deliveryId: d1.id,
        messageCode: 'PRODUCT_REPORTED_ITEM',
        messageParams: { kind: 'WRONG_ITEM', itemName: 'Item 1', source: 'COURIER' },
      })
      await addEvent(prisma, {
        id: 'evt-2',
        deliveryId: d1.id,
        messageCode: 'PRODUCT_REPORTED_ITEM',
        messageParams: { kind: 'WRONG_ITEM', itemName: 'Item 2', source: 'COURIER' },
      })
      await addEvent(prisma, {
        id: 'evt-3',
        deliveryId: d1.id,
        messageCode: 'PRODUCT_REPORTED_ITEM',
        messageParams: { kind: 'WRONG_ITEM', itemName: 'Item 3', source: 'COURIER' },
      })
      // Empty string, missing key, and SQL NULL params must never be returned.
      await addEvent(prisma, {
        id: 'evt-4',
        deliveryId: d1.id,
        messageCode: 'PRODUCT_REPORTED_ITEM',
        messageParams: { kind: 'WRONG_ITEM', itemName: '', source: 'COURIER' },
      })
      await addEvent(prisma, {
        id: 'evt-5',
        deliveryId: d1.id,
        messageCode: 'NO_COURIER_AVAILABLE',
        messageParams: {},
      })
      await addEvent(prisma, {
        id: 'evt-6',
        deliveryId: d1.id,
        messageCode: 'HANDED_BACK',
        messageParams: Prisma.DbNull,
      })

      const paramRows = await readAllPages((afterId) =>
        repository.findKeptText({ table: 'DeliveryEvent', column: 'messageParams', param: 'itemName' }, afterId, 2)
      )
      expect(paramRows).toEqual([
        { id: 'evt-1', text: 'Item 1', customer: null },
        { id: 'evt-2', text: 'Item 2', customer: null },
        { id: 'evt-3', text: 'Item 3', customer: null },
      ])
    })

    test.each([
      {
        field: 'note',
        messageCode: 'ADMIN_NOTE',
        messageParams: { note: 'Private admin note' },
        message: 'Private admin note',
        expectedAfter: { note: '', noteErased: true },
      },
      {
        field: 'from (DROPOFF_MOVED_BY_RIDER)',
        messageCode: 'DROPOFF_MOVED_BY_RIDER',
        messageParams: { metres: 60, from: '39.361, 22.941', outcome: 'UPDATED' },
        message: 'Moved 60 m from 39.361, 22.941',
        expectedAfter: { from: '', to: '', pointErased: true },
      },
      {
        field: 'to (DROPOFF_MOVED_BY_RIDER)',
        messageCode: 'DROPOFF_MOVED_BY_RIDER',
        messageParams: { metres: 60, to: '39.362, 22.942', outcome: 'UPDATED' },
        message: 'Moved 60 m to 39.362, 22.942',
        expectedAfter: { from: '', to: '', pointErased: true },
      },
      {
        field: 'from (DROPOFF_MOVED_BY_RESTAURANT)',
        messageCode: 'DROPOFF_MOVED_BY_RESTAURANT',
        messageParams: { metres: 45, from: '39.361, 22.941' },
        message: 'Moved 45 m from 39.361, 22.941',
        expectedAfter: { from: '', to: '', pointErased: true },
      },
      {
        field: 'to (DROPOFF_MOVED_BY_RESTAURANT)',
        messageCode: 'DROPOFF_MOVED_BY_RESTAURANT',
        messageParams: { metres: 45, to: '39.362, 22.942' },
        message: 'Moved 45 m to 39.362, 22.942',
        expectedAfter: { from: '', to: '', pointErased: true },
      },
      {
        field: 'admin',
        messageCode: 'OFFER_WITHDRAWN_BY_ADMIN',
        messageParams: { admin: 'Eleni', courierId: 'courier-1' },
        message: 'Withdrawn by Eleni',
        expectedAfter: { admin: expect.stringMatching(ADMIN_CODE_RE), courierId: 'courier-1' },
      },
    ])(
      'eventTextLeft finds, counts, and cleans an event holding ONLY $field',
      async ({ messageCode, messageParams, message, expectedAfter }) => {
        const { prisma } = database
        const repository = new CleanedCopyRepository(prisma)
        const service = new CleanedCopyService(repository)

        const event = await addEvent(prisma, { messageCode, messageParams, message })

        expect(await repository.countEventTextLeft()).toBe(1)
        const found = await repository.findEventsToClean(null, 10)
        expect(found.map((row) => row.id)).toEqual([event.id])

        const report = await service.make()
        expect(report.left).toEqual([])
        expect(await repository.countEventTextLeft()).toBe(0)
        expect(await repository.findEventsToClean(null, 10)).toEqual([])

        const cleaned = await prisma.deliveryEvent.findUniqueOrThrow({ where: { id: event.id } })
        expect(cleaned.messageParams).toMatchObject(expectedAfter)
      }
    )

    // Spec 0110 (AC-11, bug 1): the four cancellation correction codes are found while they hold a note, keep `from`
    // and `to` (and charge fields) when cleaned, and then countEventTextLeft is 0.
    test('eventTextLeft finds the four cancellation correction codes while they hold a note, keeps from and to when cleaned, and then counts 0', async () => {
      const { prisma } = database
      const repository = new CleanedCopyRepository(prisma)
      const service = new CleanedCopyService(repository)
      const delivery = await addDelivery(prisma)

      const cases = [
        {
          id: 'ev-corr-1',
          messageCode: 'CANCELLATION_CORRECTED',
          messageParams: { from: 'UNKNOWN', to: 'RESTAURANT', note: 'Customer Eleni called' },
          expectedKept: { from: 'UNKNOWN', to: 'RESTAURANT' },
          fromWord: 'not recorded',
          toWord: 'the restaurant',
        },
        {
          id: 'ev-corr-2',
          messageCode: 'CANCELLATION_CORRECTED_CHARGE_ADDED',
          messageParams: {
            from: 'COOP',
            to: 'RESTAURANT',
            amount: 480,
            currency: 'EUR',
            chargeId: 'ch-1',
            note: 'Store closed early',
          },
          expectedKept: { from: 'COOP', to: 'RESTAURANT', amount: 480, currency: 'EUR', chargeId: 'ch-1' },
          fromWord: 'the co-op',
          toWord: 'the restaurant',
        },
        {
          id: 'ev-corr-3',
          messageCode: 'CANCELLATION_CORRECTED_CHARGE_WAIVED',
          messageParams: {
            from: 'RESTAURANT',
            to: 'CUSTOMER',
            amount: 420,
            currency: 'EUR',
            chargeId: 'ch-2',
            note: 'Customer called to cancel',
          },
          expectedKept: { from: 'RESTAURANT', to: 'CUSTOMER', amount: 420, currency: 'EUR', chargeId: 'ch-2' },
          fromWord: 'the restaurant',
          toWord: 'the customer',
        },
        {
          id: 'ev-corr-4',
          messageCode: 'CANCELLATION_CORRECTED_CHARGE_PUT_BACK',
          messageParams: {
            from: 'CUSTOMER',
            to: 'RESTAURANT',
            amount: 390,
            currency: 'EUR',
            chargeId: 'ch-3',
            note: 'Wrong correction',
          },
          expectedKept: { from: 'CUSTOMER', to: 'RESTAURANT', amount: 390, currency: 'EUR', chargeId: 'ch-3' },
          fromWord: 'the customer',
          toWord: 'the restaurant',
        },
      ]

      for (const item of cases) {
        await addEvent(prisma, {
          id: item.id,
          deliveryId: delivery.id,
          type: 'CANCELLATION_CORRECTED',
          messageCode: item.messageCode,
          messageParams: item.messageParams,
          message: `Old sentence: ${item.messageParams.note}`,
        })
      }

      // All four are found while holding a note.
      expect(await repository.countEventTextLeft()).toBe(4)
      const foundBefore = await repository.findEventsToClean(null, 10)
      expect(foundBefore.map((row) => row.id)).toEqual(cases.map((c) => c.id))

      const report = await service.make()
      expect(report.left).toEqual([])
      expect(await repository.countEventTextLeft()).toBe(0)
      expect(await repository.findEventsToClean(null, 10)).toEqual([])

      for (const item of cases) {
        const cleaned = await prisma.deliveryEvent.findUniqueOrThrow({ where: { id: item.id } })
        expect(cleaned.messageParams).toEqual({ ...item.expectedKept, note: '', noteErased: true })
        expect(cleaned.messageParams).not.toHaveProperty('pointErased')
        expect(cleaned.message).toContain(item.fromWord)
        expect(cleaned.message).toContain(item.toWord)
        expect(cleaned.message).toContain('(text erased)')
        expect(cleaned.message).not.toContain(item.messageParams.note)
        expect(cleaned.message).not.toContain('server.enum')
        expect(cleaned.message).not.toContain('(erased)')
      }
    })

    test('eventTextLeft ignores events that are already clean', async () => {
      const { prisma } = database
      const repository = new CleanedCopyRepository(prisma)
      const delivery = await addDelivery(prisma)

      // Empty strings for note/from/to.
      await addEvent(prisma, {
        deliveryId: delivery.id,
        messageCode: 'DROPOFF_MOVED_BY_RIDER',
        messageParams: { note: '', from: '', to: '', pointErased: true },
        message: 'Moved',
      })
      // Empty params object (no personal keys).
      await addEvent(prisma, {
        deliveryId: delivery.id,
        messageCode: 'NO_COURIER_AVAILABLE',
        messageParams: {},
        message: 'No courier available',
      })
      // Admin label already replaced by an admin code.
      await addEvent(prisma, {
        deliveryId: delivery.id,
        messageCode: 'OFFER_WITHDRAWN_BY_ADMIN',
        messageParams: { admin: adminCode('Eleni', FIXED_SECRET), courierId: 'courier-1' },
        message: 'Withdrawn by Admin',
      })
      // Null messageParams with a code.
      await addEvent(prisma, {
        deliveryId: delivery.id,
        messageCode: 'HANDED_BACK',
        messageParams: Prisma.DbNull,
        message: 'Handed back',
      })
      // No code and already empty message.
      await addEvent(prisma, {
        deliveryId: delivery.id,
        messageCode: null,
        messageParams: Prisma.DbNull,
        message: '',
      })

      expect(await repository.countEventTextLeft()).toBe(0)
      expect(await repository.findEventsToClean(null, 10)).toEqual([])
    })

    test('updateEventText stores SQL NULL, not JSON null, when messageParams is null', async () => {
      const { prisma } = database
      const repository = new CleanedCopyRepository(prisma)
      const event = await addEvent(prisma, {
        messageCode: null,
        messageParams: { note: 'old' },
        message: 'Old legacy message',
      })

      await repository.updateEventText(event.id, null, '')

      // Check SQL NULL directly: a JSON `'null'::jsonb` value has `"messageParams" IS NULL` = false.
      const [row] = await prisma.$queryRaw<{ isSqlNull: boolean; message: string }[]>`
        SELECT ("messageParams" IS NULL) AS "isSqlNull", "message" FROM "DeliveryEvent" WHERE "id" = ${event.id}
      `
      expect(row).toEqual({ isSqlNull: true, message: '' })
    })

    test('findCustomers returns each CUSTOMER_SOURCES entry as stored, null when unnamed, and deduplicates pairs across tables', async () => {
      const { prisma } = database
      const repository = new CleanedCopyRepository(prisma)

      // Work out the expected rows directly from CUSTOMER_SOURCES so adding or editing a source is always checked.
      const entries = CUSTOMER_SOURCES.map((source, index) => ({
        source,
        expected: {
          name: source.name ? `Customer ${source.table}` : null,
          phone: `+30691000010${index}`,
        } as CustomerRow,
      }))

      // Seed DeliveryQuote first so Delivery can reuse its deliveryQuoteId without creating an extra blank quote row.
      const quoteEntry = entries.find((entry) => entry.source.table === 'DeliveryQuote')
      let sharedQuoteId: string | undefined
      if (quoteEntry) {
        const quote = await addQuote(prisma, {
          dropoffName: quoteEntry.expected.name,
          dropoffPhoneNumber: quoteEntry.expected.phone,
          // Distinct pickup phone so swapping dropoffPhoneNumber for pickupPhoneNumber fails the check.
          pickupPhoneNumber: '+306999999991',
        })
        sharedQuoteId = quote.id
      }

      for (const { source, expected } of entries) {
        switch (source.table) {
          case 'DeliveryQuote':
            break
          case 'Delivery':
            await addDelivery(prisma, {
              deliveryQuoteId: sharedQuoteId,
              dropoffName: expected.name ?? '',
              dropoffPhoneNumber: expected.phone ?? '',
              pickupPhoneNumber: '+306999999992',
            })
            break
          case 'SavedCustomer':
            await addSavedCustomer(prisma, {
              name: expected.name ?? '',
              phone: expected.phone ?? '',
            })
            break
          case 'DataRequest':
            await addDataRequest(prisma, {
              subjectKind: 'CUSTOMER',
              status: 'OPEN',
              phone: expected.phone,
            })
            break
          default:
            throw new Error(`No test seeder for CUSTOMER_SOURCES table "${source.table}"`)
        }
      }

      // Each source on its own returns the exact stored name (or null) and phone.
      for (const { source, expected } of entries) {
        expect(await repository.findCustomers([source])).toEqual([expected])
      }

      // Add a duplicate of Delivery's pair into SavedCustomer so the same (name, phone) lives in two tables.
      const deliveryEntry = entries.find((entry) => entry.source.table === 'Delivery')!
      await addSavedCustomer(prisma, {
        name: deliveryEntry.expected.name ?? '',
        phone: deliveryEntry.expected.phone ?? '',
      })

      const sortRows = (rows: CustomerRow[]) =>
        [...rows].sort((a, b) => `${a.name ?? ''}|${a.phone ?? ''}`.localeCompare(`${b.name ?? ''}|${b.phone ?? ''}`))

      // Asking all sources at once returns every pair once (UNION, not UNION ALL).
      const all = await repository.findCustomers(CUSTOMER_SOURCES)
      expect(sortRows(all)).toEqual(sortRows(entries.map((entry) => entry.expected)))
    })

    test('replaceKeptText changes every row holding the exact text and leaves longer texts untouched', async () => {
      const { prisma } = database
      const repository = new CleanedCopyRepository(prisma)

      const first = await addDelivery(prisma, { orderReference: 'Eleni #12' })
      const second = await addDelivery(prisma, { orderReference: 'Eleni #12' })
      const longer = await addDelivery(prisma, { orderReference: 'Eleni #120' })

      const changed = await repository.replaceKeptText(
        { table: 'Delivery', column: 'orderReference' },
        'Eleni #12',
        'Ref 11223344'
      )
      expect(changed).toBe(2)

      expect((await prisma.delivery.findUniqueOrThrow({ where: { id: first.id } })).orderReference).toBe('Ref 11223344')
      expect((await prisma.delivery.findUniqueOrThrow({ where: { id: second.id } })).orderReference).toBe(
        'Ref 11223344'
      )
      expect((await prisma.delivery.findUniqueOrThrow({ where: { id: longer.id } })).orderReference).toBe('Eleni #120')
    })

    test('renameRider and updateEventText leave updatedAt unchanged', async () => {
      const { prisma } = database
      const repository = new CleanedCopyRepository(prisma)
      const past = daysAgo(5)

      const rider = await addRider(prisma, {
        firstName: 'Nikos',
        lastName: 'Papadopoulos',
        deactivatedAt: past,
        updatedAt: past,
      })
      const event = await addEvent(prisma, {
        messageCode: 'ADMIN_NOTE',
        messageParams: { note: 'secret' },
        message: 'secret',
        updatedAt: past,
      })

      await repository.renameRider(rider.id, 'Former rider 12345678')
      await repository.updateEventText(event.id, { note: '', noteErased: true }, 'Cleaned')

      const updatedRider = await prisma.courier.findUniqueOrThrow({ where: { id: rider.id } })
      expect(updatedRider.firstName).toBe('Former rider 12345678')
      expect(updatedRider.lastName).toBe('')
      expect(updatedRider.updatedAt).toEqual(past)

      const updatedEvent = await prisma.deliveryEvent.findUniqueOrThrow({ where: { id: event.id } })
      expect(updatedEvent.messageParams).toEqual({ note: '', noteErased: true })
      expect(updatedEvent.message).toBe('Cleaned')
      expect(updatedEvent.updatedAt).toEqual(past)
    })

    test('countNotCleared counts non-empty rows for a nullable column and a not-nullable column', async () => {
      const { prisma } = database
      const repository = new CleanedCopyRepository(prisma)
      const byName = new Map((await repository.columns()).map((col) => [`${col.table}.${col.column}`, col]))

      const dropoffNotesCol = byName.get('Delivery.dropoffNotes')! // nullable text: empty value is NULL
      const dropoffNameCol = byName.get('Delivery.dropoffName')! // not-nullable text: empty value is ''
      expect(dropoffNotesCol.nullable).toBe(true)
      expect(dropoffNameCol.nullable).toBe(false)

      await addDelivery(prisma, { dropoffNotes: null, dropoffName: '' })
      // Empty string in a nullable column is NOT NULL, so it still counts as not cleared.
      await addDelivery(prisma, { dropoffNotes: '', dropoffName: 'Eleni' })
      await addDelivery(prisma, { dropoffNotes: 'Leave at door', dropoffName: '' })

      expect(await repository.countNotCleared('Delivery', dropoffNotesCol)).toBe(2)
      expect(await repository.countNotCleared('Delivery', dropoffNameCol)).toBe(1)
    })

    test('replaceAdminLabel changes only rows holding the given label and leaves other labels and nulls untouched', async () => {
      const { prisma } = database
      const repository = new CleanedCopyRepository(prisma)

      const firstEleni = await addBill(prisma, { undoneByLabel: 'Eleni' })
      const secondEleni = await addBill(prisma, { undoneByLabel: 'Eleni' })
      const otherAdmin = await addBill(prisma, { undoneByLabel: 'Nikos' })
      const noLabel = await addBill(prisma, { undoneByLabel: null })

      const changed = await repository.replaceAdminLabel('PartnerBill', 'undoneByLabel', 'Eleni', 'Admin 0a1b2c3d')
      expect(changed).toBe(2)

      expect((await prisma.partnerBill.findUniqueOrThrow({ where: { id: firstEleni.id } })).undoneByLabel).toBe(
        'Admin 0a1b2c3d'
      )
      expect((await prisma.partnerBill.findUniqueOrThrow({ where: { id: secondEleni.id } })).undoneByLabel).toBe(
        'Admin 0a1b2c3d'
      )
      expect((await prisma.partnerBill.findUniqueOrThrow({ where: { id: otherAdmin.id } })).undoneByLabel).toBe('Nikos')
      expect((await prisma.partnerBill.findUniqueOrThrow({ where: { id: noLabel.id } })).undoneByLabel).toBeNull()
    })

    test('countEmails matches an email address written in CAPITALS (case-insensitive ~*)', async () => {
      const { prisma } = database
      const repository = new CleanedCopyRepository(prisma)

      await addDelivery(prisma, { orderReference: 'ELENI@EXAMPLE.GR' })
      await addDelivery(prisma, { orderReference: 'ORDER-1042' })

      expect(await repository.countEmails('Delivery', 'orderReference')).toBe(1)
    })

    test('findEventsHolding returns only events whose param equals the exact text, not prefix matches', async () => {
      const { prisma } = database
      const repository = new CleanedCopyRepository(prisma)
      const delivery = await addDelivery(prisma)

      const exact = await addEvent(prisma, {
        id: 'ev-exact',
        deliveryId: delivery.id,
        messageCode: 'PRODUCT_REPORTED_ITEM',
        messageParams: { kind: 'WRONG_ITEM', itemName: 'Pizza Eleni', source: 'COURIER' },
        message: 'Reported WRONG_ITEM: Pizza Eleni (COURIER)',
      })
      // Starts with the exact text and has more after it; must not match.
      await addEvent(prisma, {
        id: 'ev-longer',
        deliveryId: delivery.id,
        messageCode: 'PRODUCT_REPORTED_ITEM',
        messageParams: { kind: 'WRONG_ITEM', itemName: 'Pizza Eleni Special', source: 'COURIER' },
        message: 'Reported WRONG_ITEM: Pizza Eleni Special (COURIER)',
      })
      await addEvent(prisma, {
        id: 'ev-null',
        deliveryId: delivery.id,
        messageCode: 'HANDED_BACK',
        messageParams: Prisma.DbNull,
        message: 'Handed back',
      })

      const found = await repository.findEventsHolding('itemName', 'Pizza Eleni')
      expect(found.map((event) => event.id)).toEqual([exact.id])
      expect(found[0]).toMatchObject({
        id: exact.id,
        messageCode: 'PRODUCT_REPORTED_ITEM',
        messageParams: { kind: 'WRONG_ITEM', itemName: 'Pizza Eleni', source: 'COURIER' },
      })
    })

    test('eventTextLeft finds, counts, and cleans an event whose messageCode is empty string (not null) with an English sentence', async () => {
      const { prisma } = database
      const repository = new CleanedCopyRepository(prisma)
      const service = new CleanedCopyService(repository)
      const delivery = await addDelivery(prisma)

      // Empty string (not NULL) must count as having no messageCode, just like NULL.
      const dirty = await addEvent(prisma, {
        deliveryId: delivery.id,
        messageCode: '',
        messageParams: Prisma.DbNull,
        message: 'Legacy sentence with empty messageCode',
      })
      // Empty string code with an already-empty message is clean and must not be counted.
      await addEvent(prisma, {
        deliveryId: delivery.id,
        messageCode: '',
        messageParams: Prisma.DbNull,
        message: '',
      })

      expect(await repository.countEventTextLeft()).toBe(1)
      const found = await repository.findEventsToClean(null, 10)
      expect(found.map((event) => event.id)).toEqual([dirty.id])

      const report = await service.make()
      expect(report.left).toEqual([])
      expect(await repository.countEventTextLeft()).toBe(0)
      expect(await repository.findEventsToClean(null, 10)).toEqual([])

      const cleaned = await prisma.deliveryEvent.findUniqueOrThrow({ where: { id: dirty.id } })
      expect(cleaned.message).toBe('')
    })

    test('countEmails in Postgres agrees with the shared email pattern list', async () => {
      const { prisma } = database
      const repository = new CleanedCopyRepository(prisma)
      const delivery = await addDelivery(prisma, { orderReference: '' })

      const cases = [
        ...EMAIL_SHOULD_MATCH.map((text) => ({ text, expected: 1 })),
        ...EMAIL_SHOULD_NOT_MATCH.map((text) => ({ text, expected: 0 })),
      ]

      // Each text runs on a real row through countEmails so Postgres uses the shipped ~* operator and EMAIL_PATTERN.
      const mismatches: { text: string; expected: number; actual: number }[] = []
      for (const { text, expected } of cases) {
        await prisma.delivery.update({ where: { id: delivery.id }, data: { orderReference: text } })
        const actual = await repository.countEmails('Delivery', 'orderReference')
        if (actual !== expected) mismatches.push({ text, expected, actual })
      }
      expect(mismatches).toEqual([])
    })

    // Row 429 (2c): Postgres ~* with the lookbehind EMAIL_PATTERN must give the exact same answers as JavaScript
    // across every boundary (start, end, space, brackets, colon, slash, Greek letter, second @) and local-part symbol.
    test('countEmails in Postgres agrees with JavaScript EMAIL_PATTERN on every boundary and local-part character (row 429)', async () => {
      const { prisma } = database
      const repository = new CleanedCopyRepository(prisma)
      const delivery = await addDelivery(prisma, { orderReference: '' })
      const jsPattern = new RegExp(EMAIL_PATTERN, 'i')

      const cases = [
        ...EMAIL_BOUNDARY_SHOULD_MATCH.map((text) => ({ text, expected: 1 })),
        ...EMAIL_BOUNDARY_SHOULD_NOT_MATCH.map((text) => ({ text, expected: 0 })),
      ]

      const mismatches: { text: string; expected: number; pgActual: number; jsActual: number }[] = []
      for (const { text, expected } of cases) {
        await prisma.delivery.update({ where: { id: delivery.id }, data: { orderReference: text } })
        const pgActual = await repository.countEmails('Delivery', 'orderReference')
        const jsActual = jsPattern.test(text) ? 1 : 0
        if (pgActual !== expected || pgActual !== jsActual) {
          mismatches.push({ text, expected, pgActual, jsActual })
        }
      }
      expect(mismatches).toEqual([])
    })

    test('countMobiles in Postgres agrees with the shared Greek mobile pattern list', async () => {
      const { prisma } = database
      const repository = new CleanedCopyRepository(prisma)
      const delivery = await addDelivery(prisma, { orderReference: '' })

      const cases = [
        ...GREEK_MOBILE_SHOULD_MATCH.map((text) => ({ text, expected: 1 })),
        ...GREEK_MOBILE_SHOULD_NOT_MATCH.map((text) => ({ text, expected: 0 })),
      ]

      // Each text runs on a real row through countMobiles so Postgres uses the shipped ~ operator and GREEK_MOBILE_PATTERN.
      const mismatches: { text: string; expected: number; actual: number }[] = []
      for (const { text, expected } of cases) {
        await prisma.delivery.update({ where: { id: delivery.id }, data: { orderReference: text } })
        const actual = await repository.countMobiles('Delivery', 'orderReference')
        if (actual !== expected) mismatches.push({ text, expected, actual })
      }
      expect(mismatches).toEqual([])
    })

    test('clear writes erased markers with now() within a minute of real UTC time, and preserves an earlier marker (row 303)', async () => {
      const { prisma } = database
      const repository = new CleanedCopyRepository(prisma)
      const earlier = new Date('2026-06-01T08:00:00.000Z')

      const unmarkedDelivery = await addDelivery(prisma, {
        dropoffName: 'Maria Papadopoulou',
        customerErasedAt: null,
      })
      const alreadyMarkedDelivery = await addDelivery(prisma, {
        dropoffName: '',
        customerErasedAt: earlier,
      })
      const unmarkedComplaint = await addComplaint(prisma, {
        deliveryId: unmarkedDelivery.id,
        text: 'Customer note to clear',
        textErasedAt: null,
      })

      const columns = await repository.columns()
      const byName = new Map<string, ColumnInfo>(columns.map((col) => [`${col.table}.${col.column}`, col]))
      const ONE_MINUTE_MS = 60_000

      // clear() sets the TIMESTAMP(3) marker with Postgres's bare now(); on our Europe/Athens test server, losing UTC
      // would stamp a wall-clock time two or three hours ahead of real UTC Date.now().
      const before = Date.now()
      await repository.clear('Delivery', [byName.get('Delivery.dropoffName')!], 'customerErasedAt')
      await repository.clear('Complaint', [byName.get('Complaint.text')!], 'textErasedAt')
      const after = Date.now()

      const cleanedDelivery = await prisma.delivery.findUniqueOrThrow({ where: { id: unmarkedDelivery.id } })
      const preservedDelivery = await prisma.delivery.findUniqueOrThrow({ where: { id: alreadyMarkedDelivery.id } })
      const cleanedComplaint = await prisma.complaint.findUniqueOrThrow({ where: { id: unmarkedComplaint.id } })

      expect(cleanedDelivery.customerErasedAt).toBeInstanceOf(Date)
      expect(cleanedDelivery.customerErasedAt!.getTime()).toBeGreaterThanOrEqual(before - ONE_MINUTE_MS)
      expect(cleanedDelivery.customerErasedAt!.getTime()).toBeLessThanOrEqual(after + ONE_MINUTE_MS)

      expect(cleanedComplaint.textErasedAt).toBeInstanceOf(Date)
      expect(cleanedComplaint.textErasedAt!.getTime()).toBeGreaterThanOrEqual(before - ONE_MINUTE_MS)
      expect(cleanedComplaint.textErasedAt!.getTime()).toBeLessThanOrEqual(after + ONE_MINUTE_MS)

      // COALESCE keeps a marker that was already set before clear() ran.
      expect(preservedDelivery.customerErasedAt?.getTime()).toBe(earlier.getTime())
    })
  })

  describe("spec 0113: admins' shift date notes and removal reason labels on real Postgres", () => {
    test('shift date closed with a mobile note then edited: all five places hold the same code, json and jsonb preserve other keys, who and when stay unchanged, and report.left is empty (AC-1, AC-2, AC-3)', async () => {
      const { prisma } = database
      const repository = new CleanedCopyRepository(prisma)
      const service = new CleanedCopyService(repository)

      // Confirm ShiftSlotChange.before/after are `json` (not `jsonb`), so this exercises the ::jsonb cast on real Postgres.
      const columns = await repository.columns()
      const typeOf = (table: string, column: string) =>
        columns.find((c) => c.table === table && c.column === column)?.dataType
      expect(typeOf('ShiftSlotChange', 'before')).toBe('json')
      expect(typeOf('ShiftSlotChange', 'after')).toBe('json')
      expect(typeOf('SettingChange', 'oldValue')).toBe('jsonb')
      expect(typeOf('SettingChange', 'newValue')).toBe('jsonb')

      const admin = await addUser(prisma, { role: ['ADMIN'] })
      const slot = await addShiftSlot(prisma, { weekday: 5, startMinute: 600, endMinute: 900, riderCap: 4 })
      const note = 'Κλειστά, πάρτε τον Νίκο 6941234567'
      const createdAt = daysAgo(4)
      const updatedAt = daysAgo(2)

      const dateChange = await addShiftDateChange(prisma, {
        shiftSlotId: slot.id,
        date: '2026-12-28',
        closed: false,
        riderCap: 2,
        note,
        changedByUserId: admin.id,
        createdAt,
        updatedAt,
      })
      const beforeSnapshot = {
        date: '2026-12-28',
        startMinute: 600,
        endMinute: 900,
        closed: true,
        riderCap: null,
        note,
      }
      const afterSnapshot = {
        date: '2026-12-28',
        startMinute: 600,
        endMinute: 900,
        closed: false,
        riderCap: 2,
        note,
      }
      const slotChange = await addShiftSlotChange(prisma, {
        shiftSlotId: slot.id,
        action: 'DATE_CHANGED',
        changedByUserId: admin.id,
        before: beforeSnapshot,
        after: afterSnapshot,
        createdAt: updatedAt,
      })
      const settingChange = await addSettingChange(prisma, {
        key: SHIFT_DATE_KEY,
        subject: slot.id,
        changedByUserId: admin.id,
        oldValue: beforeSnapshot,
        newValue: afterSnapshot,
        createdAt: updatedAt,
      })

      const report = await service.make()

      expect(report.left).toEqual([])

      const cleanedDate = await prisma.shiftDateChange.findUniqueOrThrow({ where: { id: dateChange.id } })
      const code = cleanedDate.note!
      expect(code).toMatch(REF_CODE_RE)
      expect(code).not.toBe(`Ref ${plainHash8(note)}`)
      expect(cleanedDate).toMatchObject({
        date: '2026-12-28',
        closed: false,
        riderCap: 2,
        note: code,
        changedByUserId: admin.id,
        createdAt,
        updatedAt,
      })

      const cleanedSlotChange = await prisma.shiftSlotChange.findUniqueOrThrow({ where: { id: slotChange.id } })
      expect(cleanedSlotChange.changedByUserId).toBe(admin.id)
      expect(cleanedSlotChange.createdAt).toEqual(updatedAt)
      expect(cleanedSlotChange.before).toEqual({ ...beforeSnapshot, note: code })
      expect(cleanedSlotChange.after).toEqual({ ...afterSnapshot, note: code })

      const cleanedSetting = await prisma.settingChange.findUniqueOrThrow({ where: { id: settingChange.id } })
      expect(cleanedSetting.changedByUserId).toBe(admin.id)
      expect(cleanedSetting.createdAt).toEqual(updatedAt)
      expect(cleanedSetting.oldValue).toEqual({ ...beforeSnapshot, note: code })
      expect(cleanedSetting.newValue).toEqual({ ...afterSnapshot, note: code })
    })

    test('removal reason with a mobile in labelEl only: labelEl is a code in all places, label is untouched, and events match renderEventMessage (AC-1 to AC-4)', async () => {
      const { prisma } = database
      const service = new CleanedCopyService(new CleanedCopyRepository(prisma))

      const admin = await addUser(prisma, { role: ['ADMIN'] })
      const rider = await addRider(prisma)
      const delivery = await addDelivery(prisma, { courierId: rider.id })
      const cleanEn = 'Bike breakdown'
      const dirtyEl = 'Βλάβη, κάλεσε 6941234567'

      const reason = await addRemovalReason(prisma, {
        label: cleanEn,
        labelEl: dirtyEl,
        paidToRider: true,
        chargedToRestaurant: false,
      })
      const request = await addRemovalRequest(prisma, {
        deliveryId: delivery.id,
        courierId: rider.id,
        reasonId: reason.id,
        label: cleanEn,
        labelEl: dirtyEl,
        paidToRider: true,
        chargedToRestaurant: false,
      })
      const reqEvent = await addEvent(prisma, {
        deliveryId: delivery.id,
        courierId: rider.id,
        type: 'REMOVAL_REQUESTED',
        messageCode: 'REMOVAL_REQUESTED',
        messageParams: { label: cleanEn, labelEl: dirtyEl },
        message: `Removal requested: ${cleanEn}`,
      })
      const payEvent = await addEvent(prisma, {
        deliveryId: delivery.id,
        courierId: rider.id,
        type: 'COURIER_PAID_FOR_REMOVAL',
        messageCode: 'COURIER_PAID_FOR_REMOVAL',
        messageParams: {
          courierId: rider.id,
          amount: 300,
          currency: 'EUR',
          policy: 'FULL_COMPENSATION',
          label: cleanEn,
          labelEl: dirtyEl,
          requestId: request.id,
        },
        message: 'Stale sentence to be rewritten',
      })
      const settingChange = await addSettingChange(prisma, {
        key: 'removalReason',
        subject: reason.id,
        changedByUserId: admin.id,
        oldValue: { label: cleanEn, labelEl: dirtyEl, paidToRider: false, chargedToRestaurant: false },
        newValue: { label: cleanEn, labelEl: dirtyEl, paidToRider: true, chargedToRestaurant: false },
      })

      const report = await service.make()

      expect(report.left).toEqual([])
      const cleanedReason = await prisma.removalReason.findUniqueOrThrow({ where: { id: reason.id } })
      const elCode = cleanedReason.labelEl!
      expect(elCode).toMatch(REF_CODE_RE)
      expect(elCode).not.toBe(`Ref ${plainHash8(dirtyEl)}`)
      expect(cleanedReason).toMatchObject({
        label: cleanEn,
        labelEl: elCode,
        paidToRider: true,
        chargedToRestaurant: false,
      })
      expect(await prisma.deliveryRemovalRequest.findUniqueOrThrow({ where: { id: request.id } })).toMatchObject({
        label: cleanEn,
        labelEl: elCode,
        paidToRider: true,
        chargedToRestaurant: false,
      })
      const cleanedReqEvent = await prisma.deliveryEvent.findUniqueOrThrow({ where: { id: reqEvent.id } })
      expect(cleanedReqEvent.messageParams).toEqual({ label: cleanEn, labelEl: elCode })
      expect(cleanedReqEvent.message).toBe(
        renderEventMessage('en', 'REMOVAL_REQUESTED', cleanedReqEvent.messageParams as EventMessageParams)
      )

      const cleanedPayEvent = await prisma.deliveryEvent.findUniqueOrThrow({ where: { id: payEvent.id } })
      expect(cleanedPayEvent.messageParams).toEqual({
        courierId: rider.id,
        amount: 300,
        currency: 'EUR',
        policy: 'FULL_COMPENSATION',
        label: cleanEn,
        labelEl: elCode,
        requestId: request.id,
      })
      expect(cleanedPayEvent.message).toBe(
        renderEventMessage('en', 'COURIER_PAID_FOR_REMOVAL', cleanedPayEvent.messageParams as EventMessageParams)
      )

      const cleanedSetting = await prisma.settingChange.findUniqueOrThrow({ where: { id: settingChange.id } })
      expect(cleanedSetting.oldValue).toEqual({
        label: cleanEn,
        labelEl: elCode,
        paidToRider: false,
        chargedToRestaurant: false,
      })
      expect(cleanedSetting.newValue).toEqual({
        label: cleanEn,
        labelEl: elCode,
        paidToRider: true,
        chargedToRestaurant: false,
      })
    })

    test('removal reason with a mobile in the English label only: label is a code, labelEl is untouched, and the event sentence shows the code and not the number (AC-1 to AC-4)', async () => {
      const { prisma } = database
      const service = new CleanedCopyService(new CleanedCopyRepository(prisma))

      const rider = await addRider(prisma)
      const delivery = await addDelivery(prisma, { courierId: rider.id })
      const dirtyEn = 'Call Nikos 6941234567'
      const cleanEl = 'Βλάβη μηχανής'

      const reason = await addRemovalReason(prisma, { label: dirtyEn, labelEl: cleanEl })
      const request = await addRemovalRequest(prisma, {
        deliveryId: delivery.id,
        courierId: rider.id,
        reasonId: reason.id,
        label: dirtyEn,
        labelEl: cleanEl,
      })
      const event = await addEvent(prisma, {
        deliveryId: delivery.id,
        courierId: rider.id,
        type: 'REMOVAL_APPROVED',
        messageCode: 'REMOVAL_APPROVED',
        messageParams: { label: dirtyEn, labelEl: cleanEl },
        message: `Removal approved: ${dirtyEn}`,
      })
      const settingChange = await addSettingChange(prisma, {
        key: 'removalReason',
        subject: reason.id,
        changedByUserId: undefined,
        oldValue: { label: dirtyEn, labelEl: cleanEl, paidToRider: true },
        newValue: { label: dirtyEn, labelEl: cleanEl, paidToRider: false },
      })

      const report = await service.make()

      expect(report.left).toEqual([])
      const cleanedReason = await prisma.removalReason.findUniqueOrThrow({ where: { id: reason.id } })
      const enCode = cleanedReason.label
      expect(enCode).toMatch(REF_CODE_RE)
      expect(enCode).not.toBe(`Ref ${plainHash8(dirtyEn)}`)
      expect(cleanedReason).toMatchObject({
        label: enCode,
        labelEl: cleanEl,
      })
      expect(await prisma.deliveryRemovalRequest.findUniqueOrThrow({ where: { id: request.id } })).toMatchObject({
        label: enCode,
        labelEl: cleanEl,
      })
      const cleanedEvent = await prisma.deliveryEvent.findUniqueOrThrow({ where: { id: event.id } })
      expect(cleanedEvent.messageParams).toEqual({ label: enCode, labelEl: cleanEl })
      expect(cleanedEvent.message).toBe(
        renderEventMessage('en', 'REMOVAL_APPROVED', cleanedEvent.messageParams as EventMessageParams)
      )
      expect(cleanedEvent.message).toContain(enCode)
      expect(cleanedEvent.message).not.toContain('6941234567')

      const cleanedSetting = await prisma.settingChange.findUniqueOrThrow({ where: { id: settingChange.id } })
      expect(cleanedSetting.oldValue).toEqual({ label: enCode, labelEl: cleanEl, paidToRider: true })
      expect(cleanedSetting.newValue).toEqual({ label: enCode, labelEl: cleanEl, paidToRider: false })
    })

    test.each([
      {
        kind: 'an email address',
        note: 'Κλειστά, γράψτε nikos@example.gr',
        label: 'Mail nikos@example.gr',
        seedCustomer: false,
      },
      {
        kind: "a known customer's full name",
        note: 'Κλειστά για Ελένη Παπαδάκη',
        label: 'Για Ελένη Παπαδάκη',
        seedCustomer: true,
      },
    ])('replaces a note and a label holding $kind in all places and leaves report.left empty (AC-1)', async ({
      note,
      label,
      seedCustomer,
    }) => {
      const { prisma } = database
      const service = new CleanedCopyService(new CleanedCopyRepository(prisma))

      const rider = await addRider(prisma)
      const delivery = await addDelivery(prisma, {
        courierId: rider.id,
        dropoffName: seedCustomer ? 'Ελένη Παπαδάκη' : '',
      })
      const slot = await addShiftSlot(prisma)
      const dateChange = await addShiftDateChange(prisma, { shiftSlotId: slot.id, note })
      const slotChange = await addShiftSlotChange(prisma, {
        shiftSlotId: slot.id,
        before: { date: '2026-12-25', note },
        after: { date: '2026-12-25', note },
      })
      const noteSetting = await addSettingChange(prisma, {
        key: SHIFT_DATE_KEY,
        oldValue: { date: '2026-12-25', note },
        newValue: { date: '2026-12-25', note },
      })
      const reason = await addRemovalReason(prisma, { label, labelEl: 'Ασφαλής' })
      const request = await addRemovalRequest(prisma, {
        deliveryId: delivery.id,
        courierId: rider.id,
        reasonId: reason.id,
        label,
        labelEl: 'Ασφαλής',
      })
      const event = await addEvent(prisma, {
        deliveryId: delivery.id,
        courierId: rider.id,
        type: 'REMOVAL_REQUESTED',
        messageCode: 'REMOVAL_REQUESTED',
        messageParams: { label, labelEl: 'Ασφαλής' },
        message: `Removal requested: ${label}`,
      })
      const labelSetting = await addSettingChange(prisma, {
        key: 'removalReason',
        oldValue: { label, labelEl: 'Ασφαλής' },
        newValue: { label, labelEl: 'Ασφαλής' },
      })

      const report = await service.make()

      expect(report.left).toEqual([])
      const noteCode = (await prisma.shiftDateChange.findUniqueOrThrow({ where: { id: dateChange.id } })).note!
      const labelCode = (await prisma.removalReason.findUniqueOrThrow({ where: { id: reason.id } })).label
      expect(noteCode).toMatch(REF_CODE_RE)
      expect(noteCode).not.toBe(`Ref ${plainHash8(note)}`)
      expect(labelCode).toMatch(REF_CODE_RE)
      expect(labelCode).not.toBe(`Ref ${plainHash8(label)}`)
      expect(noteCode).not.toBe(labelCode)
      expect(await prisma.shiftSlotChange.findUniqueOrThrow({ where: { id: slotChange.id } })).toMatchObject({
        before: { date: '2026-12-25', note: noteCode },
        after: { date: '2026-12-25', note: noteCode },
      })
      expect(await prisma.settingChange.findUniqueOrThrow({ where: { id: noteSetting.id } })).toMatchObject({
        oldValue: { date: '2026-12-25', note: noteCode },
        newValue: { date: '2026-12-25', note: noteCode },
      })
      expect((await prisma.removalReason.findUniqueOrThrow({ where: { id: reason.id } })).label).toBe(labelCode)
      expect((await prisma.deliveryRemovalRequest.findUniqueOrThrow({ where: { id: request.id } })).label).toBe(
        labelCode
      )
      const cleanedEvent = await prisma.deliveryEvent.findUniqueOrThrow({ where: { id: event.id } })
      expect(cleanedEvent.messageParams).toEqual({ label: labelCode, labelEl: 'Ασφαλής' })
      expect(cleanedEvent.message).toBe(
        renderEventMessage('en', 'REMOVAL_REQUESTED', cleanedEvent.messageParams as EventMessageParams)
      )
      expect(await prisma.settingChange.findUniqueOrThrow({ where: { id: labelSetting.id } })).toMatchObject({
        oldValue: { label: labelCode, labelEl: 'Ασφαλής' },
        newValue: { label: labelCode, labelEl: 'Ασφαλής' },
      })
    })

    test("SettingChange keeps the co-op's own mobile and email under other keys, plus scalar and array JSON values (AC-3)", async () => {
      const { prisma } = database
      const service = new CleanedCopyService(new CleanedCopyRepository(prisma))

      const otherKeysRow = await addSettingChange(prisma, {
        key: 'dispatchPhoneNumber',
        oldValue: { phone: '+306941111111', email: 'coop@example.gr' },
        newValue: { phone: '+306942222222', email: 'info@example.gr' },
      })
      const scalarRow = await addSettingChange(prisma, {
        key: 'privacyEmail',
        oldValue: '+306943333333',
        newValue: 'privacy@example.gr',
      })
      const arrayRow = await addSettingChange(prisma, {
        key: 'contactList',
        oldValue: ['a@example.gr', '+306944444444'],
        newValue: ['b@example.gr', '+306945555555'],
      })
      // Also plant a dirty note row so replaceKeptText runs against SettingChange in the same make() call.
      const dirtyNote = 'Κλειστά 6946666666'
      const dirtyNoteRow = await addSettingChange(prisma, {
        key: SHIFT_DATE_KEY,
        oldValue: { note: dirtyNote },
        newValue: { note: dirtyNote },
      })

      const report = await service.make()

      expect(report.left).toEqual([])
      expect(await prisma.settingChange.findUniqueOrThrow({ where: { id: otherKeysRow.id } })).toMatchObject({
        oldValue: { phone: '+306941111111', email: 'coop@example.gr' },
        newValue: { phone: '+306942222222', email: 'info@example.gr' },
      })
      expect(await prisma.settingChange.findUniqueOrThrow({ where: { id: scalarRow.id } })).toMatchObject({
        oldValue: '+306943333333',
        newValue: 'privacy@example.gr',
      })
      expect(await prisma.settingChange.findUniqueOrThrow({ where: { id: arrayRow.id } })).toMatchObject({
        oldValue: ['a@example.gr', '+306944444444'],
        newValue: ['b@example.gr', '+306945555555'],
      })
      const cleanedDirtyNote = await prisma.settingChange.findUniqueOrThrow({ where: { id: dirtyNoteRow.id } })
      const dirtyNoteCode = (cleanedDirtyNote.oldValue as { note?: unknown }).note
      expect(String(dirtyNoteCode)).toMatch(REF_CODE_RE)
      expect(dirtyNoteCode).not.toBe(`Ref ${plainHash8(dirtyNote)}`)
      expect(cleanedDirtyNote).toMatchObject({
        oldValue: { note: dirtyNoteCode },
        newValue: { note: dirtyNoteCode },
      })
    })

    test('harmless texts ("Κλειστά για Χριστούγεννα 25-12-2026", an unknown landline) and a null note stay exactly as they were, null still null and not a missing key (AC-4)', async () => {
      const { prisma } = database
      const service = new CleanedCopyService(new CleanedCopyRepository(prisma))

      const slot = await addShiftSlot(prisma)
      const christmas = 'Κλειστά για Χριστούγεννα 25-12-2026'
      const landline = 'Γραφείο 2421098765'

      const dateChristmas = await addShiftDateChange(prisma, {
        shiftSlotId: slot.id,
        date: '2026-12-25',
        closed: true,
        riderCap: null,
        note: christmas,
      })
      const dateLandline = await addShiftDateChange(prisma, {
        shiftSlotId: slot.id,
        date: '2026-12-26',
        closed: false,
        riderCap: 2,
        note: landline,
      })
      const dateNull = await addShiftDateChange(prisma, {
        shiftSlotId: slot.id,
        date: '2026-12-27',
        closed: false,
        riderCap: 3,
        note: null,
      })
      const slotChange = await addShiftSlotChange(prisma, {
        shiftSlotId: slot.id,
        before: { date: '2026-12-25', closed: true, riderCap: null, note: christmas },
        after: { date: '2026-12-25', closed: false, riderCap: 2, note: null },
      })
      const settingChange = await addSettingChange(prisma, {
        key: SHIFT_DATE_KEY,
        oldValue: { date: '2026-12-26', note: landline },
        newValue: { date: '2026-12-27', note: null },
      })
      const reason = await addRemovalReason(prisma, { label: 'Holiday 25-12-2026', labelEl: null })
      const request = await addRemovalRequest(prisma, {
        reasonId: reason.id,
        label: 'Office 2421098765',
        labelEl: null,
      })

      const report = await service.make()

      expect(report.left).toEqual([])
      expect((await prisma.shiftDateChange.findUniqueOrThrow({ where: { id: dateChristmas.id } })).note).toBe(christmas)
      expect((await prisma.shiftDateChange.findUniqueOrThrow({ where: { id: dateLandline.id } })).note).toBe(landline)
      expect((await prisma.shiftDateChange.findUniqueOrThrow({ where: { id: dateNull.id } })).note).toBeNull()

      const cleanedSlotChange = await prisma.shiftSlotChange.findUniqueOrThrow({ where: { id: slotChange.id } })
      expect(cleanedSlotChange.before).toEqual({ date: '2026-12-25', closed: true, riderCap: null, note: christmas })
      const slotAfter = cleanedSlotChange.after as Record<string, unknown>
      expect(Object.prototype.hasOwnProperty.call(slotAfter, 'note')).toBe(true)
      expect(slotAfter).toEqual({ date: '2026-12-25', closed: false, riderCap: 2, note: null })

      const cleanedSetting = await prisma.settingChange.findUniqueOrThrow({ where: { id: settingChange.id } })
      expect(cleanedSetting.oldValue).toEqual({ date: '2026-12-26', note: landline })
      const settingNew = cleanedSetting.newValue as Record<string, unknown>
      expect(Object.prototype.hasOwnProperty.call(settingNew, 'note')).toBe(true)
      expect(settingNew).toEqual({ date: '2026-12-27', note: null })

      expect(await prisma.removalReason.findUniqueOrThrow({ where: { id: reason.id } })).toMatchObject({
        label: 'Holiday 25-12-2026',
        labelEl: null,
      })
      expect(await prisma.deliveryRemovalRequest.findUniqueOrThrow({ where: { id: request.id } })).toMatchObject({
        label: 'Office 2421098765',
        labelEl: null,
      })
    })

    test('replaceKeptText with a param changes only the row whose param holds the exact text, on both json and jsonb columns', async () => {
      const { prisma } = database
      const repository = new CleanedCopyRepository(prisma)
      const target = 'Call 6941234567'
      const code = 'Ref 11223344'

      // 1) jsonb column (SettingChange.oldValue)
      const scMatch = await addSettingChange(prisma, {
        key: SHIFT_DATE_KEY,
        oldValue: { note: target, closed: true },
      })
      const scDifferentKey = await addSettingChange(prisma, {
        key: 'removalReason',
        oldValue: { label: target, note: 'Keep me' },
      })
      const scLonger = await addSettingChange(prisma, {
        key: SHIFT_DATE_KEY,
        oldValue: { note: `${target} now`, closed: false },
      })

      expect(
        await repository.replaceKeptText({ table: 'SettingChange', column: 'oldValue', param: 'note' }, target, code)
      ).toBe(1)

      expect((await prisma.settingChange.findUniqueOrThrow({ where: { id: scMatch.id } })).oldValue).toEqual({
        note: code,
        closed: true,
      })
      expect((await prisma.settingChange.findUniqueOrThrow({ where: { id: scDifferentKey.id } })).oldValue).toEqual({
        label: target,
        note: 'Keep me',
      })
      expect((await prisma.settingChange.findUniqueOrThrow({ where: { id: scLonger.id } })).oldValue).toEqual({
        note: `${target} now`,
        closed: false,
      })

      // 2) json column (ShiftSlotChange.before)
      const slot = await addShiftSlot(prisma)
      const sscMatch = await addShiftSlotChange(prisma, {
        shiftSlotId: slot.id,
        before: { note: target, riderCap: 4 },
      })
      const sscDifferentKey = await addShiftSlotChange(prisma, {
        shiftSlotId: slot.id,
        before: { other: target, note: 'Keep me' },
      })
      const sscLonger = await addShiftSlotChange(prisma, {
        shiftSlotId: slot.id,
        before: { note: `${target} now`, riderCap: 2 },
      })

      expect(
        await repository.replaceKeptText({ table: 'ShiftSlotChange', column: 'before', param: 'note' }, target, code)
      ).toBe(1)

      expect((await prisma.shiftSlotChange.findUniqueOrThrow({ where: { id: sscMatch.id } })).before).toEqual({
        note: code,
        riderCap: 4,
      })
      expect((await prisma.shiftSlotChange.findUniqueOrThrow({ where: { id: sscDifferentKey.id } })).before).toEqual({
        other: target,
        note: 'Keep me',
      })
      expect((await prisma.shiftSlotChange.findUniqueOrThrow({ where: { id: sscLonger.id } })).before).toEqual({
        note: `${target} now`,
        riderCap: 2,
      })
    })

    test('a second run changes 0 rows in the kept text steps (AC-6)', async () => {
      const { prisma } = database
      const service = new CleanedCopyService(new CleanedCopyRepository(prisma))

      const slot = await addShiftSlot(prisma)
      const note = 'Κλειστά, πάρτε τον Νίκο 6941234567'
      const labelEl = 'Κάλεσε 6947654321'
      await addShiftDateChange(prisma, { shiftSlotId: slot.id, note })
      await addShiftSlotChange(prisma, { shiftSlotId: slot.id, before: { note }, after: { note } })
      await addSettingChange(prisma, { key: SHIFT_DATE_KEY, oldValue: { note }, newValue: { note } })
      await addRemovalReason(prisma, { label: 'Bike breakdown', labelEl })

      const first = await service.make()
      expect(first.left).toEqual([])
      const firstKept = first.changed.filter((step) => step.step.endsWith(': texts replaced by a code'))
      expect(firstKept.some((step) => step.rows > 0)).toBe(true)

      const second = await service.make()
      expect(second.left).toEqual([])
      const secondKept = second.changed.filter((step) => step.step.endsWith(': texts replaced by a code'))
      // 26 kept-text columns from spec 0078/0113 plus 8 settings text lines from spec 0114.
      expect(secondKept).toHaveLength(34)
      expect(secondKept.filter((step) => step.rows !== 0)).toEqual([])
    })

    test('a database without the ShiftDateChange table is cleaned without an error (AC-6)', async () => {
      const { prisma } = database
      const service = new CleanedCopyService(new CleanedCopyRepository(prisma))

      // Simulate a backup taken before ShiftDateChange existed (spec 0111).
      await prisma.$executeRaw`DROP TABLE "ShiftDateChange"`

      const dirtyNote = 'Κλειστά 6941234567'
      const dirtyLabel = 'Κάλεσε 6947654321'
      const setting = await addSettingChange(prisma, {
        key: SHIFT_DATE_KEY,
        oldValue: { note: dirtyNote },
        newValue: { note: dirtyNote },
      })
      const reason = await addRemovalReason(prisma, { label: 'Other', labelEl: dirtyLabel })

      const report = await service.make()

      expect(report.left).toEqual([])
      expect(report.changed.some((step) => step.step.startsWith('ShiftDateChange.'))).toBe(false)
      const cleanedSetting = await prisma.settingChange.findUniqueOrThrow({ where: { id: setting.id } })
      const noteCode = (cleanedSetting.oldValue as { note?: unknown }).note
      expect(String(noteCode)).toMatch(REF_CODE_RE)
      expect(noteCode).not.toBe(`Ref ${plainHash8(dirtyNote)}`)
      expect(cleanedSetting).toMatchObject({
        oldValue: { note: noteCode },
        newValue: { note: noteCode },
      })
      const cleanedLabel = (await prisma.removalReason.findUniqueOrThrow({ where: { id: reason.id } })).labelEl
      expect(cleanedLabel).toMatch(REF_CODE_RE)
      expect(cleanedLabel).not.toBe(`Ref ${plainHash8(dirtyLabel)}`)
    })
  })

  describe('spec 0114: payout policy names, chat replies and policy codes on real Postgres', () => {
    const putConfig = (prisma: PrismaService, key: string, value: string, type = 'JSON') =>
      prisma.config.upsert({ where: { key }, create: { key, type, value }, update: { type, value } })

    test('a policy with a mobile and one with an email: all twelve places hold the same new code, percentages and amounts stay, event sentences hold the new code, and nothing is left anywhere (AC-1 to AC-5)', async () => {
      const { prisma } = database
      const service = new CleanedCopyService(new CleanedCopyRepository(prisma))

      const admin = await addUser(prisma, { role: ['ADMIN'] })
      const rider = await addRider(prisma)
      const mobileCode = 'BONUS_6941234567'
      const emailCode = 'NIKOS_EXAMPLE_GR'
      const mobileEl = 'Μπόνους 6941234567'
      const mobileEn = 'Bonus 6941234567'
      const emailEl = 'Μπόνους Νίκου'
      const emailEn = 'nikos@example.gr'
      const changedAt = daysAgo(5)

      // 1-4: Config rows (menu, names, default policy, cancellation policy).
      await putConfig(
        prisma,
        ConfigKey.REASSIGNMENT_PAYOUT_POLICIES,
        JSON.stringify({ FULL_COMPENSATION: 100, [mobileCode]: 75, [emailCode]: 60 }),
        'JSON'
      )
      await putConfig(
        prisma,
        ConfigKey.REASSIGNMENT_PAYOUT_POLICY_NAMES,
        JSON.stringify({
          FULL_COMPENSATION: { el: 'Πλήρης αμοιβή', en: 'Full pay' },
          [mobileCode]: { el: mobileEl, en: mobileEn },
          [emailCode]: { el: emailEl, en: emailEn },
        }),
        'JSON'
      )
      await putConfig(prisma, ConfigKey.REASSIGNMENT_PAYOUT_DEFAULT_POLICY, mobileCode, 'STRING')
      await putConfig(prisma, ConfigKey.CANCELLATION_PAYOUT_POLICY, emailCode, 'STRING')

      // 5-8: SettingChange rows for all four policy code settings.
      const scPolicies = await addSettingChange(prisma, {
        key: ConfigKey.REASSIGNMENT_PAYOUT_POLICIES,
        changedByUserId: admin.id,
        createdAt: changedAt,
        oldValue: { FULL_COMPENSATION: 100, [mobileCode]: 75 },
        newValue: { FULL_COMPENSATION: 100, [mobileCode]: 75, [emailCode]: 60 },
      })
      const scNames = await addSettingChange(prisma, {
        key: ConfigKey.REASSIGNMENT_PAYOUT_POLICY_NAMES,
        changedByUserId: admin.id,
        createdAt: changedAt,
        oldValue: { [mobileCode]: { el: mobileEl, en: mobileEn } },
        newValue: { [mobileCode]: { el: mobileEl, en: mobileEn }, [emailCode]: { el: emailEl, en: emailEn } },
      })
      const scDefault = await addSettingChange(prisma, {
        key: ConfigKey.REASSIGNMENT_PAYOUT_DEFAULT_POLICY,
        changedByUserId: admin.id,
        createdAt: changedAt,
        oldValue: mobileCode,
        newValue: emailCode,
      })
      const scCancel = await addSettingChange(prisma, {
        key: ConfigKey.CANCELLATION_PAYOUT_POLICY,
        changedByUserId: admin.id,
        createdAt: changedAt,
        oldValue: emailCode,
        newValue: mobileCode,
      })

      // 9-12: Delivery, DeliveryRemovalRequest, CourierCompensation and DeliveryEvent for both policies.
      const delMobile = await addDelivery(prisma, {
        courierId: rider.id,
        status: 'CANCELED',
        cancellationPayoutPolicy: mobileCode,
      })
      const delEmail = await addDelivery(prisma, {
        courierId: rider.id,
        status: 'CANCELED',
        cancellationPayoutPolicy: emailCode,
      })
      const remMobile = await addRemovalRequest(prisma, {
        deliveryId: delMobile.id,
        courierId: rider.id,
        payPolicy: mobileCode,
      })
      const remEmail = await addRemovalRequest(prisma, {
        deliveryId: delEmail.id,
        courierId: rider.id,
        payPolicy: emailCode,
      })
      const compMobile = await addCompensation(prisma, {
        deliveryId: delMobile.id,
        courierId: rider.id,
        amount: 375,
        policy: mobileCode,
      })
      const compEmail = await addCompensation(prisma, {
        deliveryId: delEmail.id,
        courierId: rider.id,
        amount: 300,
        policy: emailCode,
      })
      // Fixed app word in CourierCompensation.policy must stay untouched.
      const compWait = await addCompensation(prisma, {
        deliveryId: delMobile.id,
        courierId: rider.id,
        amount: 120,
        reason: 'WAITING',
        policy: 'WAIT_PAY',
      })
      const evMobile = await addEvent(prisma, {
        deliveryId: delMobile.id,
        courierId: rider.id,
        type: 'CANCELED',
        messageCode: 'CANCELLATION_PAY',
        messageParams: {
          courierId: rider.id,
          amount: 375,
          currency: 'EUR',
          policy: mobileCode,
          cancelledBy: 'RESTAURANT',
        },
        message: `Courier ${rider.id} paid 375 EUR (cents) under ${mobileCode} for cancellation by the restaurant`,
      })
      const evEmail = await addEvent(prisma, {
        deliveryId: delEmail.id,
        courierId: rider.id,
        type: 'CANCELED',
        messageCode: 'CANCELLATION_PAY',
        messageParams: {
          courierId: rider.id,
          amount: 300,
          currency: 'EUR',
          policy: emailCode,
          cancelledBy: 'RESTAURANT',
        },
        message: `Courier ${rider.id} paid 300 EUR (cents) under ${emailCode} for cancellation by the restaurant`,
      })

      const report = await service.make()

      expect(report.left).toEqual([])

      // Read the new codes from Config.reassignmentPayoutDefaultPolicy and cancellationPayoutPolicy.
      const newMobileCode = (
        await prisma.config.findUniqueOrThrow({ where: { key: ConfigKey.REASSIGNMENT_PAYOUT_DEFAULT_POLICY } })
      ).value
      const newEmailCode = (
        await prisma.config.findUniqueOrThrow({ where: { key: ConfigKey.CANCELLATION_PAYOUT_POLICY } })
      ).value
      expect(newMobileCode).toMatch(/^POLICY_[0-9A-F]{8}$/)
      expect(newEmailCode).toMatch(/^POLICY_[0-9A-F]{8}$/)
      expect(newMobileCode).not.toBe(newEmailCode)

      // Menu keeps exact key order and percentages; every payment and setting still points to a key on it.
      const cleanedMenu = JSON.parse(
        (await prisma.config.findUniqueOrThrow({ where: { key: ConfigKey.REASSIGNMENT_PAYOUT_POLICIES } })).value
      ) as Record<string, number>
      expect(Object.keys(cleanedMenu)).toEqual(['FULL_COMPENSATION', newMobileCode, newEmailCode])
      expect(cleanedMenu).toEqual({ FULL_COMPENSATION: 100, [newMobileCode]: 75, [newEmailCode]: 60 })

      // Policy names: mobile and email names become secret-backed Ref codes; harmless Greek name stays.
      const cleanedNames = JSON.parse(
        (await prisma.config.findUniqueOrThrow({ where: { key: ConfigKey.REASSIGNMENT_PAYOUT_POLICY_NAMES } })).value
      ) as Record<string, { el: string; en: string }>
      const mobileElCode = cleanedNames[newMobileCode]?.el
      const mobileEnCode = cleanedNames[newMobileCode]?.en
      const emailEnCode = cleanedNames[newEmailCode]?.en
      expect(mobileElCode).toMatch(REF_CODE_RE)
      expect(mobileEnCode).toMatch(REF_CODE_RE)
      expect(emailEnCode).toMatch(REF_CODE_RE)
      expect(mobileElCode).not.toBe(`Ref ${plainHash8(mobileEl)}`)
      expect(mobileEnCode).not.toBe(`Ref ${plainHash8(mobileEn)}`)
      expect(emailEnCode).not.toBe(`Ref ${plainHash8(emailEn)}`)
      expect(new Set([mobileElCode, mobileEnCode, emailEnCode]).size).toBe(3)
      expect(cleanedNames).toEqual({
        FULL_COMPENSATION: { el: 'Πλήρης αμοιβή', en: 'Full pay' },
        [newMobileCode]: { el: mobileElCode, en: mobileEnCode },
        [newEmailCode]: { el: emailEl, en: emailEnCode },
      })

      // SettingChange rows: codes, texts, percentages, who and when.
      expect(await prisma.settingChange.findUniqueOrThrow({ where: { id: scPolicies.id } })).toMatchObject({
        changedByUserId: admin.id,
        createdAt: changedAt,
        oldValue: { FULL_COMPENSATION: 100, [newMobileCode]: 75 },
        newValue: { FULL_COMPENSATION: 100, [newMobileCode]: 75, [newEmailCode]: 60 },
      })
      expect(await prisma.settingChange.findUniqueOrThrow({ where: { id: scNames.id } })).toMatchObject({
        changedByUserId: admin.id,
        createdAt: changedAt,
        oldValue: { [newMobileCode]: { el: mobileElCode, en: mobileEnCode } },
        newValue: {
          [newMobileCode]: { el: mobileElCode, en: mobileEnCode },
          [newEmailCode]: { el: emailEl, en: emailEnCode },
        },
      })
      expect(await prisma.settingChange.findUniqueOrThrow({ where: { id: scDefault.id } })).toMatchObject({
        oldValue: newMobileCode,
        newValue: newEmailCode,
      })
      expect(await prisma.settingChange.findUniqueOrThrow({ where: { id: scCancel.id } })).toMatchObject({
        oldValue: newEmailCode,
        newValue: newMobileCode,
      })

      // Orders, removal requests, payments and events all use the same two new codes; amounts and WAIT_PAY stay.
      expect(
        (await prisma.delivery.findUniqueOrThrow({ where: { id: delMobile.id } })).cancellationPayoutPolicy
      ).toBe(newMobileCode)
      expect(
        (await prisma.delivery.findUniqueOrThrow({ where: { id: delEmail.id } })).cancellationPayoutPolicy
      ).toBe(newEmailCode)
      expect(
        (await prisma.deliveryRemovalRequest.findUniqueOrThrow({ where: { id: remMobile.id } })).payPolicy
      ).toBe(newMobileCode)
      expect(
        (await prisma.deliveryRemovalRequest.findUniqueOrThrow({ where: { id: remEmail.id } })).payPolicy
      ).toBe(newEmailCode)

      const cleanedCompMobile = await prisma.courierCompensation.findUniqueOrThrow({ where: { id: compMobile.id } })
      expect(cleanedCompMobile).toMatchObject({ policy: newMobileCode, amount: 375 })
      expect(cleanedMenu[cleanedCompMobile.policy!]).toBe(75)

      const cleanedCompEmail = await prisma.courierCompensation.findUniqueOrThrow({ where: { id: compEmail.id } })
      expect(cleanedCompEmail).toMatchObject({ policy: newEmailCode, amount: 300 })
      expect(cleanedMenu[cleanedCompEmail.policy!]).toBe(60)

      expect(await prisma.courierCompensation.findUniqueOrThrow({ where: { id: compWait.id } })).toMatchObject({
        policy: 'WAIT_PAY',
        amount: 120,
      })

      const cleanedEvMobile = await prisma.deliveryEvent.findUniqueOrThrow({ where: { id: evMobile.id } })
      expect(cleanedEvMobile.messageParams).toMatchObject({ policy: newMobileCode, amount: 375 })
      expect(cleanedEvMobile.message).toBe(
        renderEventMessage('en', 'CANCELLATION_PAY', cleanedEvMobile.messageParams as EventMessageParams)
      )
      expect(cleanedEvMobile.message).toContain(newMobileCode)

      const cleanedEvEmail = await prisma.deliveryEvent.findUniqueOrThrow({ where: { id: evEmail.id } })
      expect(cleanedEvEmail.messageParams).toMatchObject({ policy: newEmailCode, amount: 300 })
      expect(cleanedEvEmail.message).toBe(
        renderEventMessage('en', 'CANCELLATION_PAY', cleanedEvEmail.messageParams as EventMessageParams)
      )
      expect(cleanedEvEmail.message).toContain(newEmailCode)

      // Confirm none of the planted numbers, emails or old codes remain anywhere in any of these tables.
      const dump = JSON.stringify([
        await prisma.config.findMany(),
        await prisma.settingChange.findMany(),
        await prisma.delivery.findMany(),
        await prisma.deliveryRemovalRequest.findMany(),
        await prisma.courierCompensation.findMany(),
        await prisma.deliveryEvent.findMany(),
      ])
      for (const secret of ['6941234567', mobileCode, 'nikos@example.gr', emailCode]) {
        expect(dump).not.toContain(secret)
      }
    })

    test('spaced mobile, known customer full name, _2 suffix, slash/parens/dot/glued mobiles, harmless dates/prices, and FULL_COMPENSATION renamed (AC-1 to AC-4)', async () => {
      const { prisma } = database
      const service = new CleanedCopyService(new CleanedCopyRepository(prisma))

      const rider = await addRider(prisma)
      // Known customer full name for JOHN_SMITH.
      const delivery = await addDelivery(prisma, { courierId: rider.id, dropoffName: 'John Smith' })

      await putConfig(
        prisma,
        ConfigKey.REASSIGNMENT_PAYOUT_POLICIES,
        JSON.stringify({
          FULL_COMPENSATION: 100,
          BONUS_694_123_4567: 80,
          JOHN_SMITH: 70,
          NIKOS_EXAMPLE_GR_2: 65,
          BONUS_694_1234567: 60,
          WINTER_BONUS: 55,
          HOLIDAY_POLICY: 50,
        })
      )
      await putConfig(
        prisma,
        ConfigKey.REASSIGNMENT_PAYOUT_POLICY_NAMES,
        JSON.stringify({
          // Built-in code renamed to include a mobile: only the English name is replaced, code stays FULL_COMPENSATION.
          FULL_COMPENSATION: { el: 'Πλήρης αμοιβή', en: 'Full, call 6941234567' },
          BONUS_694_123_4567: { el: 'Μπόνους 694/1234567', en: 'Bonus 694 123 4567' },
          JOHN_SMITH: { el: 'Για John Smith', en: 'John Smith' },
          NIKOS_EXAMPLE_GR_2: { el: 'Νίκος6941234567', en: 'nikos@example.gr' },
          BONUS_694_1234567: { el: 'Μπόνους (694) 1234567', en: 'Bonus 694.1234567' },
          // Bad Greek name with harmless English name -> only Greek name replaced; code and English name stay.
          WINTER_BONUS: { el: 'Χειμερινό 6949876543', en: 'Winter bonus' },
          // Harmless date and price stay untouched.
          HOLIDAY_POLICY: { el: 'Κλειστά 25-12-2026', en: 'Έκπτωση 69,50 ευρώ' },
        })
      )

      const compFull = await addCompensation(prisma, { deliveryId: delivery.id, courierId: rider.id, policy: 'FULL_COMPENSATION' })
      const compSpaced = await addCompensation(prisma, { deliveryId: delivery.id, courierId: rider.id, policy: 'BONUS_694_123_4567' })
      const compCustomer = await addCompensation(prisma, { deliveryId: delivery.id, courierId: rider.id, policy: 'JOHN_SMITH' })
      const compSuffix = await addCompensation(prisma, { deliveryId: delivery.id, courierId: rider.id, policy: 'NIKOS_EXAMPLE_GR_2' })
      const compDot = await addCompensation(prisma, { deliveryId: delivery.id, courierId: rider.id, policy: 'BONUS_694_1234567' })
      const compWinter = await addCompensation(prisma, { deliveryId: delivery.id, courierId: rider.id, policy: 'WINTER_BONUS' })

      const report = await service.make()

      expect(report.left).toEqual([])
      const menu = JSON.parse(
        (await prisma.config.findUniqueOrThrow({ where: { key: ConfigKey.REASSIGNMENT_PAYOUT_POLICIES } })).value
      ) as Record<string, number>
      const names = JSON.parse(
        (await prisma.config.findUniqueOrThrow({ where: { key: ConfigKey.REASSIGNMENT_PAYOUT_POLICY_NAMES } })).value
      ) as Record<string, { el: string; en: string }>

      // Codes that must stay.
      expect((await prisma.courierCompensation.findUniqueOrThrow({ where: { id: compFull.id } })).policy).toBe('FULL_COMPENSATION')
      expect((await prisma.courierCompensation.findUniqueOrThrow({ where: { id: compWinter.id } })).policy).toBe('WINTER_BONUS')
      expect(menu.FULL_COMPENSATION).toBe(100)
      expect(menu.WINTER_BONUS).toBe(55)
      expect(menu.HOLIDAY_POLICY).toBe(50)
      expect(names.FULL_COMPENSATION?.el).toBe('Πλήρης αμοιβή')
      expect(names.FULL_COMPENSATION?.en).toMatch(REF_CODE_RE)
      expect(names.FULL_COMPENSATION?.en).not.toBe(`Ref ${plainHash8('Full, call 6941234567')}`)
      expect(names.WINTER_BONUS?.el).toMatch(REF_CODE_RE)
      expect(names.WINTER_BONUS?.el).not.toBe(`Ref ${plainHash8('Χειμερινό 6949876543')}`)
      expect(names.WINTER_BONUS?.en).toBe('Winter bonus')
      expect(names.HOLIDAY_POLICY).toEqual({ el: 'Κλειστά 25-12-2026', en: 'Έκπτωση 69,50 ευρώ' })

      // Codes that must be replaced and stay linked to their menu percentages.
      for (const [comp, expectedPercent, oldCode] of [
        [compSpaced, 80, 'BONUS_694_123_4567'],
        [compCustomer, 70, 'JOHN_SMITH'],
        [compSuffix, 65, 'NIKOS_EXAMPLE_GR_2'],
        [compDot, 60, 'BONUS_694_1234567'],
      ] as const) {
        const cleanedPolicy = (await prisma.courierCompensation.findUniqueOrThrow({ where: { id: comp.id } })).policy!
        expect(cleanedPolicy).toMatch(/^POLICY_[0-9A-F]{8}$/)
        expect(cleanedPolicy).not.toBe(oldCode)
        expect(menu[cleanedPolicy]).toBe(expectedPercent)
        expect(names[cleanedPolicy]?.el).toMatch(/^Ref [0-9a-f]{8}$/)
        expect(names[cleanedPolicy]?.en).toMatch(/^Ref [0-9a-f]{8}$/)
      }
    })

    test('an email name present only in the settings history still replaces the policy code everywhere (AC-2)', async () => {
      const { prisma } = database
      const service = new CleanedCopyService(new CleanedCopyRepository(prisma))

      const rider = await addRider(prisma)
      const delivery = await addDelivery(prisma, {
        courierId: rider.id,
        cancellationPayoutPolicy: 'NIKOS_EXAMPLE_GR',
      })
      const comp = await addCompensation(prisma, {
        deliveryId: delivery.id,
        courierId: rider.id,
        policy: 'NIKOS_EXAMPLE_GR',
      })

      // Current Config already renamed the policy to harmless words; only SettingChange.oldValue holds the email.
      await putConfig(prisma, ConfigKey.REASSIGNMENT_PAYOUT_POLICIES, JSON.stringify({ NIKOS_EXAMPLE_GR: 70 }))
      await putConfig(
        prisma,
        ConfigKey.REASSIGNMENT_PAYOUT_POLICY_NAMES,
        JSON.stringify({ NIKOS_EXAMPLE_GR: { el: 'Παλιό μπόνους', en: 'Old bonus' } })
      )
      const historyRow = await addSettingChange(prisma, {
        key: ConfigKey.REASSIGNMENT_PAYOUT_POLICY_NAMES,
        oldValue: { NIKOS_EXAMPLE_GR: { el: 'Μπόνους', en: 'nikos@example.gr' } },
        newValue: { NIKOS_EXAMPLE_GR: { el: 'Παλιό μπόνους', en: 'Old bonus' } },
      })

      const report = await service.make()

      expect(report.left).toEqual([])
      const newCode = (await prisma.courierCompensation.findUniqueOrThrow({ where: { id: comp.id } })).policy!
      expect(newCode).toMatch(/^POLICY_[0-9A-F]{8}$/)
      expect(
        (await prisma.delivery.findUniqueOrThrow({ where: { id: delivery.id } })).cancellationPayoutPolicy
      ).toBe(newCode)
      expect(
        JSON.parse(
          (await prisma.config.findUniqueOrThrow({ where: { key: ConfigKey.REASSIGNMENT_PAYOUT_POLICIES } })).value
        )
      ).toEqual({ [newCode]: 70 })
      expect(
        JSON.parse(
          (await prisma.config.findUniqueOrThrow({ where: { key: ConfigKey.REASSIGNMENT_PAYOUT_POLICY_NAMES } })).value
        )
      ).toEqual({ [newCode]: { el: 'Παλιό μπόνους', en: 'Old bonus' } })
      const cleanedHistory = await prisma.settingChange.findUniqueOrThrow({ where: { id: historyRow.id } })
      const cleanedHistoryOld = cleanedHistory.oldValue as Record<string, { el: string; en: string }>
      expect(cleanedHistoryOld[newCode]?.el).toBe('Μπόνους')
      expect(cleanedHistoryOld[newCode]?.en).toMatch(REF_CODE_RE)
      expect(cleanedHistoryOld[newCode]?.en).not.toBe(`Ref ${plainHash8('nikos@example.gr')}`)
      expect(cleanedHistory.newValue).toEqual({ [newCode]: { el: 'Παλιό μπόνους', en: 'Old bonus' } })
    })

    test('chat replies in each of the three lists and in the old plain-text shape are cleaned in Config and SettingChange (AC-1, AC-6)', async () => {
      const { prisma } = database
      const service = new CleanedCopyService(new CleanedCopyRepository(prisma))

      const dirtyDispatchEl = 'Πάρε 6941111111'
      const dirtyPartnerEn = 'Email kitchen@example.gr'
      const dirtyCourierPlain = 'Κάλεσε 6942222222'

      await putConfig(
        prisma,
        ConfigKey.CHAT_QUICK_REPLIES_DISPATCH,
        JSON.stringify([{ el: dirtyDispatchEl, en: 'On my way' }, { el: 'Κλειστά 25-12-2026', en: 'Closed' }])
      )
      await putConfig(
        prisma,
        ConfigKey.CHAT_QUICK_REPLIES_DISPATCH_PARTNER,
        JSON.stringify([{ el: 'Ετοιμάζεται', en: dirtyPartnerEn }])
      )
      // Old plain-text list shape: string[] instead of { el, en }[].
      await putConfig(
        prisma,
        ConfigKey.CHAT_QUICK_REPLIES_COURIER,
        JSON.stringify([dirtyCourierPlain, 'Φτάνω σε 5 λεπτά'])
      )

      const scDispatch = await addSettingChange(prisma, {
        key: ConfigKey.CHAT_QUICK_REPLIES_DISPATCH,
        oldValue: [dirtyDispatchEl, 'Safe old'],
        newValue: [{ el: dirtyDispatchEl, en: 'On my way' }],
      })
      const scPartner = await addSettingChange(prisma, {
        key: ConfigKey.CHAT_QUICK_REPLIES_DISPATCH_PARTNER,
        oldValue: [{ el: 'Ετοιμάζεται', en: dirtyPartnerEn }],
        newValue: Prisma.DbNull,
      })
      const scCourier = await addSettingChange(prisma, {
        key: ConfigKey.CHAT_QUICK_REPLIES_COURIER,
        oldValue: [dirtyCourierPlain],
        newValue: [{ el: dirtyCourierPlain, en: 'Arriving' }],
      })

      const report = await service.make()

      expect(report.left).toEqual([])
      const dispatchConfig = JSON.parse(
        (await prisma.config.findUniqueOrThrow({ where: { key: ConfigKey.CHAT_QUICK_REPLIES_DISPATCH } })).value
      ) as { el: string; en: string }[]
      const dispatchElCode = dispatchConfig[0]?.el
      expect(dispatchElCode).toMatch(REF_CODE_RE)
      expect(dispatchElCode).not.toBe(`Ref ${plainHash8(dirtyDispatchEl)}`)
      expect(dispatchConfig).toEqual([{ el: dispatchElCode, en: 'On my way' }, { el: 'Κλειστά 25-12-2026', en: 'Closed' }])

      const partnerConfig = JSON.parse(
        (await prisma.config.findUniqueOrThrow({ where: { key: ConfigKey.CHAT_QUICK_REPLIES_DISPATCH_PARTNER } }))
          .value
      ) as { el: string; en: string }[]
      const partnerEnCode = partnerConfig[0]?.en
      expect(partnerEnCode).toMatch(REF_CODE_RE)
      expect(partnerEnCode).not.toBe(`Ref ${plainHash8(dirtyPartnerEn)}`)
      expect(partnerConfig).toEqual([{ el: 'Ετοιμάζεται', en: partnerEnCode }])

      const courierConfig = JSON.parse(
        (await prisma.config.findUniqueOrThrow({ where: { key: ConfigKey.CHAT_QUICK_REPLIES_COURIER } })).value
      ) as string[]
      const courierPlainCode = courierConfig[0]
      expect(courierPlainCode).toMatch(REF_CODE_RE)
      expect(courierPlainCode).not.toBe(`Ref ${plainHash8(dirtyCourierPlain)}`)
      expect(courierConfig).toEqual([courierPlainCode, 'Φτάνω σε 5 λεπτά'])

      expect(await prisma.settingChange.findUniqueOrThrow({ where: { id: scDispatch.id } })).toMatchObject({
        oldValue: [dispatchElCode, 'Safe old'],
        newValue: [{ el: dispatchElCode, en: 'On my way' }],
      })
      expect(await prisma.settingChange.findUniqueOrThrow({ where: { id: scPartner.id } })).toMatchObject({
        oldValue: [{ el: 'Ετοιμάζεται', en: partnerEnCode }],
        newValue: null,
      })
      expect(await prisma.settingChange.findUniqueOrThrow({ where: { id: scCourier.id } })).toMatchObject({
        oldValue: [courierPlainCode],
        newValue: [{ el: courierPlainCode, en: 'Arriving' }],
      })
    })

    test("the co-op's own mobile and email in dispatchPhoneNumber, privacyPhone, privacyEmail and details stay untouched in Config and SettingChange, and a harmless names row keeps its exact text (AC-4)", async () => {
      const { prisma } = database
      const service = new CleanedCopyService(new CleanedCopyRepository(prisma))

      const detailsJson = JSON.stringify({
        name: 'Volos Co-op',
        rulesContent: 'Call +30 694 333 3333 or write info@coop.gr',
      })
      const oddSpacedNames = '{\n  "FULL_COMPENSATION" :   { "el" : "Πλήρης",  "en" : "Full" }\n}'

      await putConfig(prisma, ConfigKey.DISPATCH_PHONE_NUMBER, '+306941111111', 'STRING')
      await putConfig(prisma, ConfigKey.PRIVACY_PHONE, '+306942222222', 'STRING')
      await putConfig(prisma, ConfigKey.PRIVACY_EMAIL, 'privacy@coop.gr', 'STRING')
      await putConfig(prisma, ConfigKey.DETAILS, detailsJson, 'JSON')
      await putConfig(prisma, ConfigKey.REASSIGNMENT_PAYOUT_POLICY_NAMES, oddSpacedNames, 'JSON')

      const scDispatch = await addSettingChange(prisma, {
        key: ConfigKey.DISPATCH_PHONE_NUMBER,
        oldValue: '+306940000001',
        newValue: '+306941111111',
      })
      const scPrivacyPhone = await addSettingChange(prisma, {
        key: ConfigKey.PRIVACY_PHONE,
        oldValue: '+306940000002',
        newValue: '+306942222222',
      })
      const scPrivacyEmail = await addSettingChange(prisma, {
        key: ConfigKey.PRIVACY_EMAIL,
        oldValue: 'old@coop.gr',
        newValue: 'privacy@coop.gr',
      })
      const scDetails = await addSettingChange(prisma, {
        key: ConfigKey.DETAILS,
        oldValue: { name: 'Volos Co-op', rulesContent: 'Call 6944444444' },
        newValue: { name: 'Volos Co-op', rulesContent: 'Call +30 694 333 3333 or write info@coop.gr' },
      })

      const report = await service.make()

      expect(report.left).toEqual([])
      expect((await prisma.config.findUniqueOrThrow({ where: { key: ConfigKey.DISPATCH_PHONE_NUMBER } })).value).toBe(
        '+306941111111'
      )
      expect((await prisma.config.findUniqueOrThrow({ where: { key: ConfigKey.PRIVACY_PHONE } })).value).toBe(
        '+306942222222'
      )
      expect((await prisma.config.findUniqueOrThrow({ where: { key: ConfigKey.PRIVACY_EMAIL } })).value).toBe(
        'privacy@coop.gr'
      )
      expect((await prisma.config.findUniqueOrThrow({ where: { key: ConfigKey.DETAILS } })).value).toBe(detailsJson)
      expect(
        (await prisma.config.findUniqueOrThrow({ where: { key: ConfigKey.REASSIGNMENT_PAYOUT_POLICY_NAMES } })).value
      ).toBe(oddSpacedNames)

      expect(await prisma.settingChange.findUniqueOrThrow({ where: { id: scDispatch.id } })).toMatchObject({
        oldValue: '+306940000001',
        newValue: '+306941111111',
      })
      expect(await prisma.settingChange.findUniqueOrThrow({ where: { id: scPrivacyPhone.id } })).toMatchObject({
        oldValue: '+306940000002',
        newValue: '+306942222222',
      })
      expect(await prisma.settingChange.findUniqueOrThrow({ where: { id: scPrivacyEmail.id } })).toMatchObject({
        oldValue: 'old@coop.gr',
        newValue: 'privacy@coop.gr',
      })
      expect(await prisma.settingChange.findUniqueOrThrow({ where: { id: scDetails.id } })).toMatchObject({
        oldValue: { name: 'Volos Co-op', rulesContent: 'Call 6944444444' },
        newValue: { name: 'Volos Co-op', rulesContent: 'Call +30 694 333 3333 or write info@coop.gr' },
      })
    })

    test('a second run changes 0 rows across all settings and policy code steps (AC-6)', async () => {
      const { prisma } = database
      const service = new CleanedCopyService(new CleanedCopyRepository(prisma))

      const rider = await addRider(prisma)
      const delivery = await addDelivery(prisma, {
        courierId: rider.id,
        cancellationPayoutPolicy: 'BONUS_6941234567',
      })
      await addCompensation(prisma, { deliveryId: delivery.id, courierId: rider.id, policy: 'BONUS_6941234567' })
      await putConfig(prisma, ConfigKey.REASSIGNMENT_PAYOUT_POLICIES, JSON.stringify({ BONUS_6941234567: 75 }))
      await putConfig(
        prisma,
        ConfigKey.REASSIGNMENT_PAYOUT_POLICY_NAMES,
        JSON.stringify({ BONUS_6941234567: { el: 'Μπόνους 6941234567', en: 'Bonus 6941234567' } })
      )
      await putConfig(
        prisma,
        ConfigKey.CHAT_QUICK_REPLIES_DISPATCH,
        JSON.stringify([{ el: 'Κάλεσε 6941234567', en: 'Call' }])
      )

      const first = await service.make()
      expect(first.left).toEqual([])
      expect(first.changed.some((c) => c.step.endsWith(': policy codes replaced') && c.rows > 0)).toBe(true)

      const second = await service.make()
      expect(second.left).toEqual([])
      const textSteps = second.changed.filter((c) => c.step.endsWith(': texts replaced by a code'))
      const codeSteps = second.changed.filter((c) => c.step.endsWith(': policy codes replaced'))
      expect(textSteps).toHaveLength(34)
      expect(codeSteps).toHaveLength(12)
      expect([...textSteps, ...codeSteps].filter((c) => c.rows !== 0)).toEqual([])
    })

    test('cleans without error when there are no settings rows at all and when a Config value is not JSON (AC-6)', async () => {
      const { prisma } = database
      const service = new CleanedCopyService(new CleanedCopyRepository(prisma))

      // 1) No Config or SettingChange rows at all, with a bad policy code in CourierCompensation.
      await prisma.config.deleteMany()
      await prisma.settingChange.deleteMany()
      const rider = await addRider(prisma)
      const delivery = await addDelivery(prisma, { courierId: rider.id })
      const comp = await addCompensation(prisma, {
        deliveryId: delivery.id,
        courierId: rider.id,
        policy: 'BONUS_6941234567',
      })

      const emptySettingsReport = await service.make()
      expect(emptySettingsReport.left).toEqual([])
      expect((await prisma.courierCompensation.findUniqueOrThrow({ where: { id: comp.id } })).policy).toMatch(
        /^POLICY_[0-9A-F]{8}$/
      )

      // 2) Corrupt non-JSON values in Config: bad ones become Ref codes, harmless one keeps its exact text.
      const badNamesRaw = 'not-json call 6941234567'
      const badMenuRaw = 'not-json 6947654321'
      const safeChatRaw = '  not-json harmless text  '
      await putConfig(prisma, ConfigKey.REASSIGNMENT_PAYOUT_POLICY_NAMES, badNamesRaw)
      await putConfig(prisma, ConfigKey.REASSIGNMENT_PAYOUT_POLICIES, badMenuRaw)
      await putConfig(prisma, ConfigKey.CHAT_QUICK_REPLIES_DISPATCH, safeChatRaw)

      const nonJsonReport = await service.make()
      expect(nonJsonReport.left).toEqual([])
      const badNamesAfter = (
        await prisma.config.findUniqueOrThrow({ where: { key: ConfigKey.REASSIGNMENT_PAYOUT_POLICY_NAMES } })
      ).value
      const badMenuAfter = (
        await prisma.config.findUniqueOrThrow({ where: { key: ConfigKey.REASSIGNMENT_PAYOUT_POLICIES } })
      ).value
      expect(badNamesAfter).toMatch(REF_CODE_RE)
      expect(badNamesAfter).not.toBe(`Ref ${plainHash8(badNamesRaw)}`)
      expect(badMenuAfter).toMatch(REF_CODE_RE)
      expect(badMenuAfter).not.toBe(`Ref ${plainHash8(badMenuRaw)}`)
      expect(badNamesAfter).not.toBe(badMenuAfter)
      expect(
        (await prisma.config.findUniqueOrThrow({ where: { key: ConfigKey.CHAT_QUICK_REPLIES_DISPATCH } })).value
      ).toBe(safeChatRaw)
    })

    test('replaceSettings inside allOrNothing saves all or nothing: when one statement fails, earlier statements are rolled back', async () => {
      const { prisma } = database
      const repository = new CleanedCopyRepository(prisma)

      const originalConfig = JSON.stringify({ BONUS_6941234567: 75 })
      const originalHistory = { BONUS_6941234567: 75 }
      await putConfig(prisma, ConfigKey.REASSIGNMENT_PAYOUT_POLICIES, originalConfig)
      const sc = await addSettingChange(prisma, {
        key: ConfigKey.REASSIGNMENT_PAYOUT_POLICIES,
        oldValue: originalHistory,
        newValue: originalHistory,
      })

      // Statement 1 and 2 are valid writes; statement 3 names a column that does not exist, so Postgres fails it
      // and allOrNothing rolls back the earlier statements.
      await expect(
        repository.allOrNothing((txRepo) =>
          txRepo.replaceSettings([
            {
              table: 'Config',
              id: ConfigKey.REASSIGNMENT_PAYOUT_POLICIES,
              key: ConfigKey.REASSIGNMENT_PAYOUT_POLICIES,
              column: 'value',
              value: JSON.stringify({ POLICY_00000001: 75 }),
            },
            {
              table: 'SettingChange',
              id: sc.id,
              key: ConfigKey.REASSIGNMENT_PAYOUT_POLICIES,
              column: 'oldValue',
              value: { POLICY_00000001: 75 },
            },
            {
              table: 'SettingChange',
              id: sc.id,
              key: ConfigKey.REASSIGNMENT_PAYOUT_POLICIES,
              // Deliberately invalid column name (passes ident regex, fails in Postgres) to force transaction rollback.
              column: 'noSuchColumn' as 'newValue',
              value: { POLICY_00000001: 75 },
            },
          ])
        )
      ).rejects.toThrow()

      // Neither the Config row nor the SettingChange row was saved.
      expect(
        (await prisma.config.findUniqueOrThrow({ where: { key: ConfigKey.REASSIGNMENT_PAYOUT_POLICIES } })).value
      ).toBe(originalConfig)
      expect((await prisma.settingChange.findUniqueOrThrow({ where: { id: sc.id } })).oldValue).toEqual(originalHistory)
    })

    test('a run stopped at replaceSettings leaves nothing changed and a second run finishes cleaning the email policy code everywhere (AC-2, AC-3, spec 0116 AC-5)', async () => {
      const { prisma } = database
      const repository = new CleanedCopyRepository(prisma)
      const service = new CleanedCopyService(repository)

      const rider = await addRider(prisma)
      const emailCode = 'NIKOS_EXAMPLE_GR'
      const delivery = await addDelivery(prisma, {
        courierId: rider.id,
        status: 'CANCELED',
        cancellationPayoutPolicy: emailCode,
      })
      const comp = await addCompensation(prisma, {
        deliveryId: delivery.id,
        courierId: rider.id,
        amount: 300,
        policy: emailCode,
      })
      const event = await addEvent(prisma, {
        deliveryId: delivery.id,
        courierId: rider.id,
        type: 'CANCELED',
        messageCode: 'CANCELLATION_PAY',
        messageParams: {
          courierId: rider.id,
          amount: 300,
          currency: 'EUR',
          policy: emailCode,
          cancelledBy: 'RESTAURANT',
        },
        message: `Courier ${rider.id} paid 300 EUR (cents) under ${emailCode} for cancellation by the restaurant`,
      })
      await putConfig(prisma, ConfigKey.REASSIGNMENT_PAYOUT_POLICIES, JSON.stringify({ [emailCode]: 60 }))
      await putConfig(
        prisma,
        ConfigKey.REASSIGNMENT_PAYOUT_POLICY_NAMES,
        JSON.stringify({ [emailCode]: { el: 'Μπόνους Νίκου', en: 'nikos@example.gr' } })
      )
      await putConfig(prisma, ConfigKey.CANCELLATION_PAYOUT_POLICY, emailCode, 'STRING')

      // Fail the first run right at replaceSettings (spy on the prototype because the transaction uses its own repository).
      const spy = jest
        .spyOn(CleanedCopyRepository.prototype, 'replaceSettings')
        .mockRejectedValueOnce(new Error('stopped before settings'))
      try {
        await expect(service.make()).rejects.toThrow('stopped before settings')
      } finally {
        spy.mockRestore()
      }

      // Spec 0116: the whole transaction rolled back, so payments, events and settings all still hold the old code.
      expect((await prisma.courierCompensation.findUniqueOrThrow({ where: { id: comp.id } })).policy).toBe(emailCode)
      expect((await prisma.deliveryEvent.findUniqueOrThrow({ where: { id: event.id } })).messageParams).toMatchObject({
        policy: emailCode,
      })
      expect(
        (await prisma.config.findUniqueOrThrow({ where: { key: ConfigKey.CANCELLATION_PAYOUT_POLICY } })).value
      ).toBe(emailCode)

      // Restarting the command finishes cleaning everything to one consistent new code.
      const retryReport = await service.make()
      expect(retryReport.left).toEqual([])
      const codeFromSecondRun = (await prisma.courierCompensation.findUniqueOrThrow({ where: { id: comp.id } })).policy!
      expect(codeFromSecondRun).toMatch(POLICY_CODE_RE)
      expect(
        (await prisma.config.findUniqueOrThrow({ where: { key: ConfigKey.CANCELLATION_PAYOUT_POLICY } })).value
      ).toBe(codeFromSecondRun)
      expect(
        JSON.parse(
          (await prisma.config.findUniqueOrThrow({ where: { key: ConfigKey.REASSIGNMENT_PAYOUT_POLICIES } })).value
        )
      ).toEqual({ [codeFromSecondRun]: 60 })
      const cleanedNames = JSON.parse(
        (await prisma.config.findUniqueOrThrow({ where: { key: ConfigKey.REASSIGNMENT_PAYOUT_POLICY_NAMES } })).value
      ) as Record<string, { el: string; en: string }>
      expect(cleanedNames[codeFromSecondRun]?.el).toBe('Μπόνους Νίκου')
      expect(cleanedNames[codeFromSecondRun]?.en).toMatch(REF_CODE_RE)
      expect(cleanedNames[codeFromSecondRun]?.en).not.toBe(`Ref ${plainHash8('nikos@example.gr')}`)
      expect((await prisma.deliveryEvent.findUniqueOrThrow({ where: { id: event.id } })).messageParams).toMatchObject({
        policy: codeFromSecondRun,
      })
    })

    test('a policy with a mobile glued to a Latin word (Bonus6941234567 / BONUS6941234567) and chat reply Πάρε tel6941234567: all twelve places hold the same new code, payment stays on the menu with its percentage, nothing is left, and a second run changes 0 rows (AC-1 to AC-3, AC-6)', async () => {
      const { prisma } = database
      const service = new CleanedCopyService(new CleanedCopyRepository(prisma))

      const admin = await addUser(prisma, { role: ['ADMIN'] })
      const rider = await addRider(prisma)
      const gluedCode = 'BONUS6941234567'
      const gluedEn = 'Bonus6941234567'
      const gluedEl = 'Μπόνους Bonus6941234567'
      const gluedAfterEn = 'Bonus 6941234567x'
      const gluedChat = 'Πάρε tel6941234567'
      const changedAt = daysAgo(4)

      // 1-4: Config rows (menu, names, default policy, cancellation policy) plus chat replies.
      await putConfig(
        prisma,
        ConfigKey.REASSIGNMENT_PAYOUT_POLICIES,
        JSON.stringify({ FULL_COMPENSATION: 100, [gluedCode]: 75 }),
        'JSON'
      )
      await putConfig(
        prisma,
        ConfigKey.REASSIGNMENT_PAYOUT_POLICY_NAMES,
        JSON.stringify({
          FULL_COMPENSATION: { el: 'Πλήρης αμοιβή', en: gluedAfterEn },
          [gluedCode]: { el: gluedEl, en: gluedEn },
        }),
        'JSON'
      )
      await putConfig(prisma, ConfigKey.REASSIGNMENT_PAYOUT_DEFAULT_POLICY, gluedCode, 'STRING')
      await putConfig(prisma, ConfigKey.CANCELLATION_PAYOUT_POLICY, gluedCode, 'STRING')
      await putConfig(
        prisma,
        ConfigKey.CHAT_QUICK_REPLIES_DISPATCH,
        JSON.stringify([{ el: gluedChat, en: 'On my way' }]),
        'JSON'
      )

      // 5-8: SettingChange rows for all four policy code settings plus chat replies.
      const scPolicies = await addSettingChange(prisma, {
        key: ConfigKey.REASSIGNMENT_PAYOUT_POLICIES,
        changedByUserId: admin.id,
        createdAt: changedAt,
        oldValue: { FULL_COMPENSATION: 100 },
        newValue: { FULL_COMPENSATION: 100, [gluedCode]: 75 },
      })
      const scNames = await addSettingChange(prisma, {
        key: ConfigKey.REASSIGNMENT_PAYOUT_POLICY_NAMES,
        changedByUserId: admin.id,
        createdAt: changedAt,
        oldValue: { [gluedCode]: { el: gluedEl, en: gluedEn } },
        newValue: {
          FULL_COMPENSATION: { el: 'Πλήρης αμοιβή', en: gluedAfterEn },
          [gluedCode]: { el: gluedEl, en: gluedEn },
        },
      })
      const scDefault = await addSettingChange(prisma, {
        key: ConfigKey.REASSIGNMENT_PAYOUT_DEFAULT_POLICY,
        changedByUserId: admin.id,
        createdAt: changedAt,
        oldValue: 'FULL_COMPENSATION',
        newValue: gluedCode,
      })
      const scCancel = await addSettingChange(prisma, {
        key: ConfigKey.CANCELLATION_PAYOUT_POLICY,
        changedByUserId: admin.id,
        createdAt: changedAt,
        oldValue: gluedCode,
        newValue: gluedCode,
      })
      const scChat = await addSettingChange(prisma, {
        key: ConfigKey.CHAT_QUICK_REPLIES_DISPATCH,
        changedByUserId: admin.id,
        createdAt: changedAt,
        oldValue: [gluedChat],
        newValue: [{ el: gluedChat, en: 'On my way' }],
      })

      // 9-12: Delivery, DeliveryRemovalRequest, CourierCompensation and DeliveryEvent.
      const delivery = await addDelivery(prisma, {
        courierId: rider.id,
        status: 'CANCELED',
        cancellationPayoutPolicy: gluedCode,
      })
      const removal = await addRemovalRequest(prisma, {
        deliveryId: delivery.id,
        courierId: rider.id,
        payPolicy: gluedCode,
      })
      const comp = await addCompensation(prisma, {
        deliveryId: delivery.id,
        courierId: rider.id,
        amount: 375,
        policy: gluedCode,
      })
      const event = await addEvent(prisma, {
        deliveryId: delivery.id,
        courierId: rider.id,
        type: 'CANCELED',
        messageCode: 'CANCELLATION_PAY',
        messageParams: {
          courierId: rider.id,
          amount: 375,
          currency: 'EUR',
          policy: gluedCode,
          cancelledBy: 'RESTAURANT',
        },
        message: `Courier ${rider.id} paid 375 EUR (cents) under ${gluedCode} for cancellation by the restaurant`,
      })

      const report = await service.make()

      expect(report.left).toEqual([])

      const newCode = (
        await prisma.config.findUniqueOrThrow({ where: { key: ConfigKey.REASSIGNMENT_PAYOUT_DEFAULT_POLICY } })
      ).value
      expect(newCode).toMatch(/^POLICY_[0-9A-F]{8}$/)
      expect(
        (await prisma.config.findUniqueOrThrow({ where: { key: ConfigKey.CANCELLATION_PAYOUT_POLICY } })).value
      ).toBe(newCode)

      const cleanedMenu = JSON.parse(
        (await prisma.config.findUniqueOrThrow({ where: { key: ConfigKey.REASSIGNMENT_PAYOUT_POLICIES } })).value
      ) as Record<string, number>
      expect(cleanedMenu).toEqual({ FULL_COMPENSATION: 100, [newCode]: 75 })

      const cleanedNames = JSON.parse(
        (await prisma.config.findUniqueOrThrow({ where: { key: ConfigKey.REASSIGNMENT_PAYOUT_POLICY_NAMES } })).value
      ) as Record<string, { el: string; en: string }>
      const gluedAfterEnCode = cleanedNames.FULL_COMPENSATION?.en
      const gluedElCode = cleanedNames[newCode]?.el
      const gluedEnCode = cleanedNames[newCode]?.en
      expect(gluedAfterEnCode).toMatch(REF_CODE_RE)
      expect(gluedElCode).toMatch(REF_CODE_RE)
      expect(gluedEnCode).toMatch(REF_CODE_RE)
      expect(gluedAfterEnCode).not.toBe(`Ref ${plainHash8(gluedAfterEn)}`)
      expect(gluedElCode).not.toBe(`Ref ${plainHash8(gluedEl)}`)
      expect(gluedEnCode).not.toBe(`Ref ${plainHash8(gluedEn)}`)
      expect(cleanedNames).toEqual({
        FULL_COMPENSATION: { el: 'Πλήρης αμοιβή', en: gluedAfterEnCode },
        [newCode]: { el: gluedElCode, en: gluedEnCode },
      })

      const cleanedChat = JSON.parse(
        (await prisma.config.findUniqueOrThrow({ where: { key: ConfigKey.CHAT_QUICK_REPLIES_DISPATCH } })).value
      ) as { el: string; en: string }[]
      const gluedChatCode = cleanedChat[0]?.el
      expect(gluedChatCode).toMatch(REF_CODE_RE)
      expect(gluedChatCode).not.toBe(`Ref ${plainHash8(gluedChat)}`)
      expect(cleanedChat).toEqual([{ el: gluedChatCode, en: 'On my way' }])

      expect(await prisma.settingChange.findUniqueOrThrow({ where: { id: scPolicies.id } })).toMatchObject({
        oldValue: { FULL_COMPENSATION: 100 },
        newValue: { FULL_COMPENSATION: 100, [newCode]: 75 },
      })
      expect(await prisma.settingChange.findUniqueOrThrow({ where: { id: scNames.id } })).toMatchObject({
        oldValue: { [newCode]: { el: gluedElCode, en: gluedEnCode } },
        newValue: {
          FULL_COMPENSATION: { el: 'Πλήρης αμοιβή', en: gluedAfterEnCode },
          [newCode]: { el: gluedElCode, en: gluedEnCode },
        },
      })
      expect(await prisma.settingChange.findUniqueOrThrow({ where: { id: scDefault.id } })).toMatchObject({
        oldValue: 'FULL_COMPENSATION',
        newValue: newCode,
      })
      expect(await prisma.settingChange.findUniqueOrThrow({ where: { id: scCancel.id } })).toMatchObject({
        oldValue: newCode,
        newValue: newCode,
      })
      expect(await prisma.settingChange.findUniqueOrThrow({ where: { id: scChat.id } })).toMatchObject({
        oldValue: [gluedChatCode],
        newValue: [{ el: gluedChatCode, en: 'On my way' }],
      })

      expect((await prisma.delivery.findUniqueOrThrow({ where: { id: delivery.id } })).cancellationPayoutPolicy).toBe(
        newCode
      )
      expect((await prisma.deliveryRemovalRequest.findUniqueOrThrow({ where: { id: removal.id } })).payPolicy).toBe(
        newCode
      )

      const cleanedComp = await prisma.courierCompensation.findUniqueOrThrow({ where: { id: comp.id } })
      expect(cleanedComp).toMatchObject({ policy: newCode, amount: 375 })
      expect(cleanedMenu[cleanedComp.policy!]).toBe(75)

      const cleanedEvent = await prisma.deliveryEvent.findUniqueOrThrow({ where: { id: event.id } })
      expect(cleanedEvent.messageParams).toMatchObject({ policy: newCode, amount: 375 })
      expect(cleanedEvent.message).toBe(
        renderEventMessage('en', 'CANCELLATION_PAY', cleanedEvent.messageParams as EventMessageParams)
      )
      expect(cleanedEvent.message).toContain(newCode)

      // The mobile number and old code are nowhere in the six searched tables.
      const dump = JSON.stringify([
        await prisma.config.findMany(),
        await prisma.settingChange.findMany(),
        await prisma.delivery.findMany(),
        await prisma.deliveryRemovalRequest.findMany(),
        await prisma.courierCompensation.findMany(),
        await prisma.deliveryEvent.findMany(),
      ])
      expect(dump).not.toContain('6941234567')
      expect(dump).not.toContain(gluedCode)
      expect(dump).not.toContain(gluedChat)

      // A second run on the glued case changes 0 rows (AC-6).
      const second = await service.make()
      expect(second.left).toEqual([])
      const textSteps = second.changed.filter((c) => c.step.endsWith(': texts replaced by a code'))
      const codeSteps = second.changed.filter((c) => c.step.endsWith(': policy codes replaced'))
      expect(textSteps).toHaveLength(34)
      expect(codeSteps).toHaveLength(12)
      expect([...textSteps, ...codeSteps].filter((c) => c.rows !== 0)).toEqual([])
    })

    test('BONUS6941234567 with no saved name and nikos2@example.gr are replaced; harmless lookalikes and a glued shift note stay untouched and clean (AC-2, AC-4, Consequences)', async () => {
      const { prisma } = database
      const service = new CleanedCopyService(new CleanedCopyRepository(prisma))

      const rider = await addRider(prisma)
      const slot = await addShiftSlot(prisma)
      const delivery = await addDelivery(prisma, {
        courierId: rider.id,
        cancellationPayoutPolicy: 'BONUS6941234567',
      })
      const compNoName = await addCompensation(prisma, {
        deliveryId: delivery.id,
        courierId: rider.id,
        policy: 'BONUS6941234567',
      })
      const compEmailDigit = await addCompensation(prisma, {
        deliveryId: delivery.id,
        courierId: rider.id,
        policy: 'NIKOS2_EXAMPLE_GR',
      })
      const compSafeLong = await addCompensation(prisma, {
        deliveryId: delivery.id,
        courierId: rider.id,
        policy: 'X16987654321',
      })
      const compSafeRain = await addCompensation(prisma, {
        deliveryId: delivery.id,
        courierId: rider.id,
        policy: 'RAIN2026',
      })

      // BONUS6941234567 has NO entry in reassignmentPayoutPolicyNames; it breaks the rule by itself.
      await putConfig(
        prisma,
        ConfigKey.REASSIGNMENT_PAYOUT_POLICIES,
        JSON.stringify({
          BONUS6941234567: 75,
          NIKOS2_EXAMPLE_GR: 65,
          X16987654321: 60,
          BONUS69412345678: 55,
          T358_TEST: 50,
          RAIN2026: 40,
        })
      )
      await putConfig(
        prisma,
        ConfigKey.REASSIGNMENT_PAYOUT_POLICY_NAMES,
        JSON.stringify({
          NIKOS2_EXAMPLE_GR: { el: 'Νίκος 2', en: 'nikos2@example.gr' },
          X16987654321: { el: 'X16987654321', en: 'X16987654321' },
          BONUS69412345678: { el: 'Bonus69412345678', en: 'Bonus69412345678' },
          T358_TEST: { el: 'T358_TEST', en: 'T358_TEST' },
          RAIN2026: { el: 'Rain2026', en: 'RAIN2026' },
        })
      )
      const harmlessReplies = [
        { el: 'X16987654321', en: 'Bonus69412345678' },
        { el: 'T358_TEST', en: 'Rain2026' },
        { el: 'RAIN2026', en: 'Safe' },
      ]
      const rawHarmlessReplies = JSON.stringify(harmlessReplies)
      await putConfig(prisma, ConfigKey.CHAT_QUICK_REPLIES_COURIER, rawHarmlessReplies)

      // Spec 0114 Consequences: spec 0113 kept texts and the final scan keep the stricter pattern.
      const shiftNote = await addShiftDateChange(prisma, {
        shiftSlotId: slot.id,
        note: 'Bonus6941234567',
      })

      const report = await service.make()

      expect(report.left).toEqual([])

      const newGluedCode = (await prisma.courierCompensation.findUniqueOrThrow({ where: { id: compNoName.id } }))
        .policy!
      const newEmailDigitCode = (
        await prisma.courierCompensation.findUniqueOrThrow({ where: { id: compEmailDigit.id } })
      ).policy!
      expect(newGluedCode).toMatch(/^POLICY_[0-9A-F]{8}$/)
      expect(newEmailDigitCode).toMatch(/^POLICY_[0-9A-F]{8}$/)
      expect(newGluedCode).not.toBe(newEmailDigitCode)
      expect((await prisma.delivery.findUniqueOrThrow({ where: { id: delivery.id } })).cancellationPayoutPolicy).toBe(
        newGluedCode
      )

      // Harmless codes, names, chat replies, and the glued shift note stay exactly as they were.
      expect((await prisma.courierCompensation.findUniqueOrThrow({ where: { id: compSafeLong.id } })).policy).toBe(
        'X16987654321'
      )
      expect((await prisma.courierCompensation.findUniqueOrThrow({ where: { id: compSafeRain.id } })).policy).toBe(
        'RAIN2026'
      )
      expect(
        JSON.parse(
          (await prisma.config.findUniqueOrThrow({ where: { key: ConfigKey.REASSIGNMENT_PAYOUT_POLICIES } })).value
        )
      ).toEqual({
        [newGluedCode]: 75,
        [newEmailDigitCode]: 65,
        X16987654321: 60,
        BONUS69412345678: 55,
        T358_TEST: 50,
        RAIN2026: 40,
      })
      const cleanedNamesAfter = JSON.parse(
        (await prisma.config.findUniqueOrThrow({ where: { key: ConfigKey.REASSIGNMENT_PAYOUT_POLICY_NAMES } })).value
      ) as Record<string, { el: string; en: string }>
      const emailDigitEnCode = cleanedNamesAfter[newEmailDigitCode]?.en
      expect(emailDigitEnCode).toMatch(REF_CODE_RE)
      expect(emailDigitEnCode).not.toBe(`Ref ${plainHash8('nikos2@example.gr')}`)
      expect(cleanedNamesAfter).toEqual({
        [newEmailDigitCode]: { el: 'Νίκος 2', en: emailDigitEnCode },
        X16987654321: { el: 'X16987654321', en: 'X16987654321' },
        BONUS69412345678: { el: 'Bonus69412345678', en: 'Bonus69412345678' },
        T358_TEST: { el: 'T358_TEST', en: 'T358_TEST' },
        RAIN2026: { el: 'Rain2026', en: 'RAIN2026' },
      })
      expect(
        (await prisma.config.findUniqueOrThrow({ where: { key: ConfigKey.CHAT_QUICK_REPLIES_COURIER } })).value
      ).toBe(rawHarmlessReplies)
      expect((await prisma.shiftDateChange.findUniqueOrThrow({ where: { id: shiftNote.id } })).note).toBe(
        'Bonus6941234567'
      )
    })
  })

  describe('spec 0115: the ways of writing a mobile on real Postgres', () => {
    const putConfig = (prisma: PrismaService, key: string, value: string, type = 'JSON') =>
      prisma.config.upsert({ where: { key }, create: { key, type, value }, update: { type, value } })

    test('"694 123 45 67" in an order reference, shift date note, removal reason label, policy name and chat reply becomes a Ref code, harmless "6912 18-12-26" stays, and report.left is empty (AC-5)', async () => {
      const { prisma } = database
      const service = new CleanedCopyService(new CleanedCopyRepository(prisma))

      const dirtyOrderRef = 'Order 694 123 45 67'
      const dirtyShiftNote = 'Κλειστά 694 123 45 67'
      const dirtyReasonLabel = 'Call 694 123 45 67'
      const dirtyPolicyName = 'Bonus 694 123 45 67'
      const dirtyChatReply = 'Πάρε 694 123 45 67'
      const harmlessOrderDate = '6912 18-12-26'

      // Plant the new spaced mobile and the harmless order-number-plus-date across all five searched text kinds.
      const dirtyDelivery = await addDelivery(prisma, { orderReference: dirtyOrderRef })
      const harmlessDelivery = await addDelivery(prisma, { orderReference: harmlessOrderDate })
      const slot = await addShiftSlot(prisma)
      const dirtyShift = await addShiftDateChange(prisma, { shiftSlotId: slot.id, date: '2026-12-28', note: dirtyShiftNote })
      const harmlessShift = await addShiftDateChange(prisma, {
        shiftSlotId: slot.id,
        date: '2026-12-29',
        note: harmlessOrderDate,
      })
      const reason = await addRemovalReason(prisma, { label: dirtyReasonLabel, labelEl: harmlessOrderDate })
      await putConfig(prisma, ConfigKey.REASSIGNMENT_PAYOUT_POLICIES, JSON.stringify({ FULL_COMPENSATION: 100 }), 'JSON')
      await putConfig(
        prisma,
        ConfigKey.REASSIGNMENT_PAYOUT_POLICY_NAMES,
        JSON.stringify({ FULL_COMPENSATION: { el: 'Πλήρης αμοιβή', en: dirtyPolicyName } }),
        'JSON'
      )
      await putConfig(
        prisma,
        ConfigKey.CHAT_QUICK_REPLIES_DISPATCH,
        JSON.stringify([{ el: dirtyChatReply, en: 'On my way' }]),
        'JSON'
      )

      const report = await service.make()

      expect(report.left).toEqual([])

      const cleanedOrderRef = (await prisma.delivery.findUniqueOrThrow({ where: { id: dirtyDelivery.id } })).orderReference
      const cleanedShiftNote = (await prisma.shiftDateChange.findUniqueOrThrow({ where: { id: dirtyShift.id } })).note
      const cleanedReason = await prisma.removalReason.findUniqueOrThrow({ where: { id: reason.id } })
      const cleanedPolicyNames = JSON.parse(
        (await prisma.config.findUniqueOrThrow({ where: { key: ConfigKey.REASSIGNMENT_PAYOUT_POLICY_NAMES } })).value
      ) as Record<string, { el: string; en: string }>
      const cleanedChatReplies = JSON.parse(
        (await prisma.config.findUniqueOrThrow({ where: { key: ConfigKey.CHAT_QUICK_REPLIES_DISPATCH } })).value
      ) as { el: string; en: string }[]

      // Each planted mobile text became its secret-backed Ref + 8 hex digits code (never plain SHA-256).
      const producedCodes: string[] = []
      for (const [actual, original] of [
        [cleanedOrderRef, dirtyOrderRef],
        [cleanedShiftNote, dirtyShiftNote],
        [cleanedReason.label, dirtyReasonLabel],
        [cleanedPolicyNames.FULL_COMPENSATION?.en, dirtyPolicyName],
        [cleanedChatReplies[0]?.el, dirtyChatReply],
      ] as const) {
        expect(actual).toMatch(REF_CODE_RE)
        expect(actual).not.toBe(`Ref ${plainHash8(original)}`)
        producedCodes.push(actual!)
      }
      expect(new Set(producedCodes).size).toBe(5)

      // The harmless order number beside a date stayed untouched, and harmless sibling texts stayed too.
      expect((await prisma.delivery.findUniqueOrThrow({ where: { id: harmlessDelivery.id } })).orderReference).toBe(
        harmlessOrderDate
      )
      expect((await prisma.shiftDateChange.findUniqueOrThrow({ where: { id: harmlessShift.id } })).note).toBe(
        harmlessOrderDate
      )
      expect(cleanedReason.labelEl).toBe(harmlessOrderDate)
      expect(cleanedPolicyNames.FULL_COMPENSATION?.el).toBe('Πλήρης αμοιβή')
      expect(cleanedChatReplies[0]?.en).toBe('On my way')
    })

    test('"694 123 45 67" left in Partner.logo (scanned, never searched) is reported and not clean; a web address with slashes there is clean (AC-6)', async () => {
      const { prisma } = database
      const service = new CleanedCopyService(new CleanedCopyRepository(prisma))

      const restaurant = await addRestaurant(prisma, { logo: '694 123 45 67' })

      const dirtyReport = await service.make()
      expect(dirtyReport.left.length).toBeGreaterThan(0)
      expect(dirtyReport.left).toContainEqual({ what: 'Partner.logo: a mobile number', rows: 1 })

      // Replacing the logo with a web address holding digits between slashes makes the copy clean.
      await prisma.partner.update({
        where: { id: restaurant.id },
        data: { logo: 'https://x.gr/img/694/1234567.jpg' },
      })

      const cleanReport = await service.make()
      expect(cleanReport.left).toEqual([])
    })

    // AC-7 asks for 2 seconds on the co-op's own computer. GitHub's is several times slower (2068 ms once), so 10 here:
    // a time that grows with the square of the text would still take far longer.
    test('100,000 repeats of each short piece answer quickly in real Postgres (AC-7)', async () => {
      const { prisma } = database
      const repository = new CleanedCopyRepository(prisma)
      // DeliveryEvent.message is an unbounded, unindexed text column, so Postgres stores 100,000 repeats (over 1 MB).
      const event = await addEvent(prisma, { message: '' })

      for (const { piece, matches } of LONG_REPEATED_PIECES) {
        await prisma.deliveryEvent.update({
          where: { id: event.id },
          data: { message: piece.repeat(100_000) },
        })
        const started = Date.now()
        const count = await repository.countMobiles('DeliveryEvent', 'message')
        const elapsedMs = Date.now() - started
        expect(elapsedMs).toBeLessThan(10_000)
        expect(count).toBe(matches ? 1 : 0)
      }
    })
  })

  describe('spec 0116: a secret behind the codes and single-transaction run on real Postgres', () => {
    const putConfig = (prisma: PrismaService, key: string, value: string, type = 'JSON') =>
      prisma.config.upsert({ where: { key }, create: { key, type, value }, update: { type, value } })

    afterEach(() => {
      jest.restoreAllMocks()
    })

    test('AC-1 & AC-9: Ref, POLICY_ and Admin codes are never the plain SHA-256 of their values, while Former rider stays on plain SHA-256', async () => {
      const { prisma } = database
      const service = new CleanedCopyService(new CleanedCopyRepository(prisma))

      const refText = 'Order 6941234567'
      const policyOldCode = 'BONUS_6941234567'
      const policyNameEn = 'Bonus 6941234567'
      const adminLabel = 'Maria (maria@coop.gr)'
      const formerRiderId = 'rider-former-ac1'

      const admin = await addUser(prisma, { role: ['ADMIN'], displayName: adminLabel })
      await addRider(prisma, {
        id: formerRiderId,
        firstName: 'Nikos',
        lastName: 'Georgiou',
        deactivatedAt: daysAgo(5),
      })
      const rider = await addRider(prisma)
      const delivery = await addDelivery(prisma, {
        courierId: rider.id,
        orderReference: refText,
        cancellationPayoutPolicy: policyOldCode,
      })
      const comp = await addCompensation(prisma, {
        deliveryId: delivery.id,
        courierId: rider.id,
        policy: policyOldCode,
      })
      await putConfig(prisma, ConfigKey.REASSIGNMENT_PAYOUT_POLICIES, JSON.stringify({ [policyOldCode]: 75 }))
      await putConfig(
        prisma,
        ConfigKey.REASSIGNMENT_PAYOUT_POLICY_NAMES,
        JSON.stringify({ [policyOldCode]: { el: 'Μπόνους', en: policyNameEn } })
      )

      const report = await service.make()
      expect(report.left).toEqual([])

      const cleanedRef = (await prisma.delivery.findUniqueOrThrow({ where: { id: delivery.id } })).orderReference!
      const cleanedPolicy = (await prisma.courierCompensation.findUniqueOrThrow({ where: { id: comp.id } })).policy!
      const cleanedAdmin = (await prisma.user.findUniqueOrThrow({ where: { id: admin.id } })).displayName!
      const cleanedFormer = await prisma.courier.findUniqueOrThrow({ where: { id: formerRiderId } })

      expect(cleanedRef).toMatch(REF_CODE_RE)
      expect(cleanedPolicy).toMatch(POLICY_CODE_RE)
      expect(cleanedAdmin).toMatch(ADMIN_CODE_RE)

      expect(cleanedRef).not.toBe(`Ref ${plainHash8(refText)}`)
      expect(cleanedPolicy).not.toBe(`POLICY_${plainHash8(policyOldCode).toUpperCase()}`)
      expect(cleanedAdmin).not.toBe(`Admin ${plainHash8(adminLabel)}`)

      // Former rider code stays the fixed plain SHA-256 of the rider's id (AC-9).
      expect(cleanedFormer.firstName).toBe(`Former rider ${plainHash8(formerRiderId)}`)
      expect(cleanedFormer.firstName).toBe(formerRiderName(formerRiderId))
      expect(cleanedFormer.lastName).toBe('')
    })

    test('AC-2 & AC-9: two runs on two equal databases produce different Ref, POLICY_ and Admin codes, and the same Former rider code', async () => {
      const seedEqualData = async (prisma: PrismaService) => {
        await addUser(prisma, { id: 'u-ac2-admin', role: ['ADMIN'], displayName: 'Maria (maria@coop.gr)' })
        await addRider(prisma, {
          id: 'r-ac2-former',
          firstName: 'Nikos',
          lastName: 'Pappas',
          deactivatedAt: daysAgo(10),
        })
        await addRider(prisma, { id: 'r-ac2-active' })
        await addDelivery(prisma, {
          id: 'd-ac2-1',
          courierId: 'r-ac2-active',
          orderReference: 'Order 6941234567',
          cancellationPayoutPolicy: 'BONUS_6941234567',
        })
        await addCompensation(prisma, {
          id: 'c-ac2-1',
          deliveryId: 'd-ac2-1',
          courierId: 'r-ac2-active',
          policy: 'BONUS_6941234567',
        })
        await putConfig(prisma, ConfigKey.REASSIGNMENT_PAYOUT_POLICIES, JSON.stringify({ BONUS_6941234567: 75 }))
      }

      const runAndRead = async (prisma: PrismaService) => {
        await seedEqualData(prisma)
        const report = await new CleanedCopyService(new CleanedCopyRepository(prisma)).make()
        expect(report.left).toEqual([])
        return {
          ref: (await prisma.delivery.findUniqueOrThrow({ where: { id: 'd-ac2-1' } })).orderReference!,
          policy: (await prisma.courierCompensation.findUniqueOrThrow({ where: { id: 'c-ac2-1' } })).policy!,
          admin: (await prisma.user.findUniqueOrThrow({ where: { id: 'u-ac2-admin' } })).displayName!,
          formerRider: (await prisma.courier.findUniqueOrThrow({ where: { id: 'r-ac2-former' } })).firstName,
        }
      }

      const first = await runAndRead(database.prisma)
      let second!: typeof first
      await withSecondCleanCopyDatabase(async (secondPrisma) => {
        second = await runAndRead(secondPrisma)
      })

      expect(first.ref).toMatch(REF_CODE_RE)
      expect(second.ref).toMatch(REF_CODE_RE)
      expect(first.ref).not.toBe(second.ref)

      expect(first.policy).toMatch(POLICY_CODE_RE)
      expect(second.policy).toMatch(POLICY_CODE_RE)
      expect(first.policy).not.toBe(second.policy)

      expect(first.admin).toMatch(ADMIN_CODE_RE)
      expect(second.admin).toMatch(ADMIN_CODE_RE)
      expect(first.admin).not.toBe(second.admin)

      // Former rider stays fixed across copies.
      expect(first.formerRider).toBe(`Former rider ${plainHash8('r-ac2-former')}`)
      expect(second.formerRider).toBe(first.formerRider)
    })

    test('AC-3: the secret never appears (hex lower/upper or base64) in any table column, report, console output, error, or Prisma query/params', async () => {
      const { prisma } = database
      const sentinelText = 'sentinel-ac3-6941234567'
      const sentinelPolicy = 'BONUS_6941234567'
      const sentinelAdmin = 'Maria AC3 Admin'

      const admin = await addUser(prisma, { role: ['ADMIN'], displayName: sentinelAdmin })
      const rider = await addRider(prisma)
      const delivery = await addDelivery(prisma, {
        courierId: rider.id,
        orderReference: sentinelText,
        cancellationPayoutPolicy: sentinelPolicy,
      })
      await addCompensation(prisma, { deliveryId: delivery.id, courierId: rider.id, policy: sentinelPolicy })
      await putConfig(prisma, ConfigKey.REASSIGNMENT_PAYOUT_POLICIES, JSON.stringify({ [sentinelPolicy]: 75 }))
      await putConfig(
        prisma,
        ConfigKey.REASSIGNMENT_PAYOUT_POLICY_NAMES,
        JSON.stringify({ [sentinelPolicy]: { el: 'Μπόνους 6941234567', en: 'Bonus 6941234567' } })
      )

      // Spy on newSecret calling through so we learn the exact 32-byte secret the run generates.
      const secrets: Buffer[] = []
      const originalNewSecret = secretCodeModule.newSecret
      jest.spyOn(secretCodeModule, 'newSecret').mockImplementation(() => {
        const s = originalNewSecret()
        secrets.push(Buffer.from(s))
        return s
      })

      // Capture all console output during the run.
      const consoleLines: string[] = []
      for (const method of ['log', 'warn', 'error', 'info', 'debug'] as const) {
        jest.spyOn(console, method).mockImplementation((...args: unknown[]) => {
          consoleLines.push(args.map(String).join(' '))
        })
      }

      // Connect a second Prisma client with query event logging so we inspect every SQL query AND its parameters.
      const recordedQueries: { query: string; params: string }[] = []
      const loggedPrisma = await connectToSameDatabase(prisma, {
        log: [{ emit: 'event', level: 'query' }],
      })
      try {
        ;(
          loggedPrisma as unknown as {
            $on: (event: 'query', cb: (e: { query: string; params: string }) => void) => void
          }
        ).$on('query', (event) => {
          recordedQueries.push({ query: event.query, params: event.params })
        })

        const service = new CleanedCopyService(new CleanedCopyRepository(loggedPrisma))
        const report = await service.make()
        expect(report.left).toEqual([])

        expect(secrets).toHaveLength(1)
        const secret = secrets[0]!
        expect(secret.length).toBe(32)

        const hexLower = secret.toString('hex')
        const hexUpper = hexLower.toUpperCase()
        const base64 = secret.toString('base64')
        const base64NoPad = base64.replace(/=+$/, '')
        const needles = [hexLower, hexUpper, base64, base64NoPad]

        // Prove the query capture really works: a value we know was sent must appear in the captured query list.
        const writtenRefCode = (await prisma.delivery.findUniqueOrThrow({ where: { id: delivery.id } }))
          .orderReference!
        expect(writtenRefCode).toBe(`Ref ${expectedHmac8('Ref', sentinelText, secret)}`)
        const allQueriesText = recordedQueries.map((entry) => `${entry.query} ${entry.params}`).join('\n')
        expect(recordedQueries.length).toBeGreaterThan(0)
        expect(allQueriesText).toContain(sentinelText)
        expect(allQueriesText).toContain(writtenRefCode)
        expect(allQueriesText).toContain('cleaned-copy')

        // 1) Not in any query or its parameters.
        for (const needle of needles) {
          expect(allQueriesText).not.toContain(needle)
        }

        // 2) Not in the report.
        const reportText = JSON.stringify(report)
        for (const needle of needles) {
          expect(reportText).not.toContain(needle)
        }

        // 3) Not in any console output.
        const consoleText = consoleLines.join('\n')
        for (const needle of needles) {
          expect(consoleText).not.toContain(needle)
        }

        // 4) Not in ANY text, varchar, json, jsonb or ARRAY column of ANY table in the database.
        const schema = await readInformationSchema(prisma)
        const textColsByTable = new Map<string, string[]>()
        for (const col of schema) {
          if (!TEXT_OR_JSON_TYPES.has(col.dataType)) continue
          const list = textColsByTable.get(col.table) ?? []
          list.push(col.column)
          textColsByTable.set(col.table, list)
        }
        const leakedInDb: string[] = []
        for (const [table, cols] of textColsByTable) {
          const selectList = Prisma.join(
            cols.map((col) => Prisma.sql`${Prisma.raw(`"${col}"`)}::text AS ${Prisma.raw(`"${col}"`)}`),
            ', '
          )
          const rows = await prisma.$queryRaw<Record<string, string | null>[]>(
            Prisma.sql`SELECT ${selectList} FROM ${Prisma.raw(`"${table}"`)}`
          )
          for (const row of rows) {
            for (const col of cols) {
              const value = row[col]
              if (!value) continue
              for (const needle of needles) {
                if (value.includes(needle)) leakedInDb.push(`${table}.${col}`)
              }
            }
          }
        }
        expect(leakedInDb).toEqual([])
        // Also confirm the admin row really was rewritten using that secret.
        expect((await prisma.user.findUniqueOrThrow({ where: { id: admin.id } })).displayName).toBe(
          `Admin ${expectedHmac8('Admin', sentinelAdmin, secret)}`
        )

        // 5) Not in an error thrown mid-run (e.g. when a write fails).
        const failSpy = jest
          .spyOn(CleanedCopyRepository.prototype, 'replaceAdminLabel')
          .mockRejectedValueOnce(new Error('simulated write error'))
        try {
          await addUser(prisma, { role: ['ADMIN'], displayName: 'Second AC3 Admin' })
          const caught = await service.make().then(
            () => null,
            (error: unknown) => error as Error
          )
          expect(caught).toBeInstanceOf(Error)
          const secondSecret = secrets[1]!
          const secondHex = secondSecret.toString('hex')
          const secondNeedles = [
            secondHex,
            secondHex.toUpperCase(),
            secondSecret.toString('base64'),
            secondSecret.toString('base64').replace(/=+$/, ''),
          ]
          const errText = `${caught?.message ?? ''}\n${caught?.stack ?? ''}`
          for (const needle of secondNeedles) {
            expect(errText).not.toContain(needle)
          }
        } finally {
          failSpy.mockRestore()
        }
      } finally {
        await loggedPrisma.$disconnect()
      }
    })

    test('AC-4: one policy in all twelve places, two legs with one reference, one admin on user/bill/charge/event, and kind separation for the same text', async () => {
      const { prisma } = database
      const service = new CleanedCopyService(new CleanedCopyRepository(prisma))

      // One text used BOTH as the two legs' orderReference AND as the admin's label across all four admin places.
      const sharedText = 'Maria 6941234567'
      const otherRefText = 'Eleni 6947654321'
      const otherAdminLabel = 'Kostas (kostas@coop.gr)'
      const badPolicy = 'BONUS_6941234567'
      const otherBadPolicy = 'EXTRA_6947654321'

      // Admin places: User, PartnerBill (billedByLabel & undoneByLabel), PartnerCharge (waivedByLabel), DeliveryEvent.
      const adminUser = await addUser(prisma, { role: ['ADMIN'], displayName: sharedText })
      const otherAdmin = await addUser(prisma, { role: ['ADMIN'], displayName: otherAdminLabel })
      const partner = await addRestaurant(prisma)
      const rider = await addRider(prisma)

      // Two legs of one order sharing `sharedText` as orderReference, plus another order with a different ref.
      const leg1 = await addDelivery(prisma, {
        partnerId: partner.id,
        courierId: rider.id,
        legNumber: 1,
        legCount: 2,
        orderReference: sharedText,
        cancellationPayoutPolicy: badPolicy,
      })
      const leg2 = await addDelivery(prisma, {
        partnerId: partner.id,
        courierId: rider.id,
        legNumber: 2,
        legCount: 2,
        orderReference: sharedText,
        cancellationPayoutPolicy: otherBadPolicy,
      })
      const otherOrder = await addDelivery(prisma, {
        partnerId: partner.id,
        courierId: rider.id,
        orderReference: otherRefText,
      })

      const bill = await addBill(prisma, {
        partnerId: partner.id,
        billedByUserId: adminUser.id,
        billedByLabel: sharedText,
        undoneAt: daysAgo(1),
        undoneByUserId: adminUser.id,
        undoneByLabel: sharedText,
      })
      const charge = await prisma.partnerCharge.create({
        data: {
          partnerId: partner.id,
          deliveryId: leg1.id,
          amount: 150,
          currencyCode: 'EUR',
          reason: 'WAITING',
          waivedAt: daysAgo(1),
          waivedCause: 'ADMIN',
          waivedByUserId: adminUser.id,
          waivedByLabel: sharedText,
          waiveReason: 'Waived',
        },
      })
      const adminEvent = await addEvent(prisma, {
        deliveryId: leg1.id,
        courierId: rider.id,
        type: 'OFFER_WITHDRAWN',
        messageCode: 'OFFER_WITHDRAWN_BY_ADMIN_WITH_REASON',
        messageParams: { admin: sharedText, courierId: rider.id, note: 'Test note' },
        message: `Withdrawn by ${sharedText}: Test note`,
      })

      // Policy in ALL TWELVE places of spec 0114:
      // 1-4: Config rows
      await putConfig(
        prisma,
        ConfigKey.REASSIGNMENT_PAYOUT_POLICIES,
        JSON.stringify({ FULL_COMPENSATION: 100, [badPolicy]: 75, [otherBadPolicy]: 50 }),
        'JSON'
      )
      await putConfig(
        prisma,
        ConfigKey.REASSIGNMENT_PAYOUT_POLICY_NAMES,
        JSON.stringify({
          [badPolicy]: { el: 'Μπόνους 6941234567', en: 'Bonus 6941234567' },
          [otherBadPolicy]: { el: 'Έξτρα 6947654321', en: 'Extra 6947654321' },
        }),
        'JSON'
      )
      await putConfig(prisma, ConfigKey.REASSIGNMENT_PAYOUT_DEFAULT_POLICY, badPolicy, 'STRING')
      await putConfig(prisma, ConfigKey.CANCELLATION_PAYOUT_POLICY, badPolicy, 'STRING')

      // 5-8: SettingChange rows
      const scPolicies = await addSettingChange(prisma, {
        key: ConfigKey.REASSIGNMENT_PAYOUT_POLICIES,
        oldValue: { [badPolicy]: 75 },
        newValue: { [badPolicy]: 75, [otherBadPolicy]: 50 },
      })
      const scNames = await addSettingChange(prisma, {
        key: ConfigKey.REASSIGNMENT_PAYOUT_POLICY_NAMES,
        oldValue: { [badPolicy]: { el: 'Μπόνους 6941234567', en: 'Bonus 6941234567' } },
        newValue: { [badPolicy]: { el: 'Μπόνους 6941234567', en: 'Bonus 6941234567' } },
      })
      const scDefault = await addSettingChange(prisma, {
        key: ConfigKey.REASSIGNMENT_PAYOUT_DEFAULT_POLICY,
        oldValue: badPolicy,
        newValue: badPolicy,
      })
      const scCancel = await addSettingChange(prisma, {
        key: ConfigKey.CANCELLATION_PAYOUT_POLICY,
        oldValue: badPolicy,
        newValue: badPolicy,
      })

      // 9-12: Delivery (leg1 above), DeliveryRemovalRequest, CourierCompensation, DeliveryEvent
      const removalReq = await addRemovalRequest(prisma, {
        deliveryId: leg1.id,
        courierId: rider.id,
        payPolicy: badPolicy,
      })
      const comp = await addCompensation(prisma, {
        deliveryId: leg1.id,
        courierId: rider.id,
        policy: badPolicy,
      })
      const policyEvent = await addEvent(prisma, {
        deliveryId: leg1.id,
        courierId: rider.id,
        type: 'CANCELED',
        messageCode: 'CANCELLATION_PAY',
        messageParams: {
          courierId: rider.id,
          amount: 350,
          currency: 'EUR',
          policy: badPolicy,
          cancelledBy: 'RESTAURANT',
        },
        message: `Paid under ${badPolicy}`,
      })

      const report = await service.make()
      expect(report.left).toEqual([])

      // 1) Two legs share one Ref code, distinct from otherOrder.
      const leg1Ref = (await prisma.delivery.findUniqueOrThrow({ where: { id: leg1.id } })).orderReference!
      const leg2Ref = (await prisma.delivery.findUniqueOrThrow({ where: { id: leg2.id } })).orderReference!
      const otherRef = (await prisma.delivery.findUniqueOrThrow({ where: { id: otherOrder.id } })).orderReference!
      expect(leg1Ref).toMatch(REF_CODE_RE)
      expect(leg2Ref).toBe(leg1Ref)
      expect(otherRef).toMatch(REF_CODE_RE)
      expect(otherRef).not.toBe(leg1Ref)

      // 2) One policy holds the exact same POLICY_ code in all twelve places (and differs from otherBadPolicy).
      const policyCode = (
        await prisma.config.findUniqueOrThrow({ where: { key: ConfigKey.REASSIGNMENT_PAYOUT_DEFAULT_POLICY } })
      ).value
      expect(policyCode).toMatch(POLICY_CODE_RE)
      const otherPolicyCode = (await prisma.delivery.findUniqueOrThrow({ where: { id: leg2.id } }))
        .cancellationPayoutPolicy!
      expect(otherPolicyCode).toMatch(POLICY_CODE_RE)
      expect(otherPolicyCode).not.toBe(policyCode)

      const configPolicies = JSON.parse(
        (await prisma.config.findUniqueOrThrow({ where: { key: ConfigKey.REASSIGNMENT_PAYOUT_POLICIES } })).value
      ) as Record<string, number>
      expect(configPolicies[policyCode]).toBe(75)
      const configNames = JSON.parse(
        (await prisma.config.findUniqueOrThrow({ where: { key: ConfigKey.REASSIGNMENT_PAYOUT_POLICY_NAMES } })).value
      ) as Record<string, unknown>
      expect(configNames[policyCode]).toBeDefined()
      expect(
        (await prisma.config.findUniqueOrThrow({ where: { key: ConfigKey.CANCELLATION_PAYOUT_POLICY } })).value
      ).toBe(policyCode)

      expect((await prisma.settingChange.findUniqueOrThrow({ where: { id: scPolicies.id } })).oldValue).toEqual({
        [policyCode]: 75,
      })
      const scNamesOld = (await prisma.settingChange.findUniqueOrThrow({ where: { id: scNames.id } }))
        .oldValue as Record<string, unknown>
      expect(scNamesOld[policyCode]).toBeDefined()
      expect(await prisma.settingChange.findUniqueOrThrow({ where: { id: scDefault.id } })).toMatchObject({
        oldValue: policyCode,
        newValue: policyCode,
      })
      expect(await prisma.settingChange.findUniqueOrThrow({ where: { id: scCancel.id } })).toMatchObject({
        oldValue: policyCode,
        newValue: policyCode,
      })
      expect((await prisma.delivery.findUniqueOrThrow({ where: { id: leg1.id } })).cancellationPayoutPolicy).toBe(
        policyCode
      )
      expect((await prisma.deliveryRemovalRequest.findUniqueOrThrow({ where: { id: removalReq.id } })).payPolicy).toBe(
        policyCode
      )
      expect((await prisma.courierCompensation.findUniqueOrThrow({ where: { id: comp.id } })).policy).toBe(policyCode)
      const cleanedPolicyEvent = await prisma.deliveryEvent.findUniqueOrThrow({ where: { id: policyEvent.id } })
      expect(cleanedPolicyEvent.messageParams).toMatchObject({ policy: policyCode })
      expect(cleanedPolicyEvent.message).toContain(policyCode)

      // 3) One admin holds the exact same Admin code on User, PartnerBill, PartnerCharge, and DeliveryEvent.
      const adminUserCode = (await prisma.user.findUniqueOrThrow({ where: { id: adminUser.id } })).displayName!
      const otherAdminCode = (await prisma.user.findUniqueOrThrow({ where: { id: otherAdmin.id } })).displayName!
      expect(adminUserCode).toMatch(ADMIN_CODE_RE)
      expect(otherAdminCode).toMatch(ADMIN_CODE_RE)
      expect(otherAdminCode).not.toBe(adminUserCode)

      const cleanedBill = await prisma.partnerBill.findUniqueOrThrow({ where: { id: bill.id } })
      expect(cleanedBill.billedByLabel).toBe(adminUserCode)
      expect(cleanedBill.undoneByLabel).toBe(adminUserCode)
      expect((await prisma.partnerCharge.findUniqueOrThrow({ where: { id: charge.id } })).waivedByLabel).toBe(
        adminUserCode
      )
      const cleanedAdminEvent = await prisma.deliveryEvent.findUniqueOrThrow({ where: { id: adminEvent.id } })
      expect(cleanedAdminEvent.messageParams).toMatchObject({ admin: adminUserCode })
      expect(cleanedAdminEvent.message).toContain(adminUserCode)

      // 4) The exact same text as a Ref and as an Admin label gets DIFFERENT 8-character hex tails.
      expect(leg1Ref.slice('Ref '.length)).not.toBe(adminUserCode.slice('Admin '.length))
    })

    describe('AC-5: a failure at any of the five steps leaves every table unchanged, and a second run finishes clean', () => {
      async function seedRollbackData(prisma: PrismaService) {
        const admin = await addUser(prisma, { role: ['ADMIN'], displayName: 'Maria Admin' })
        const partner = await addRestaurant(prisma)
        const rider = await addRider(prisma)
        const leg1 = await addDelivery(prisma, {
          partnerId: partner.id,
          courierId: rider.id,
          orderReference: 'LegRef 6941234567',
          dropoffName: 'Eleni Papadaki',
          dropoffPhoneNumber: '+306912345678',
          cancellationPayoutPolicy: 'BONUS_6941234567',
        })
        const leg2 = await addDelivery(prisma, {
          partnerId: partner.id,
          courierId: rider.id,
          orderReference: 'LegRef 6941234567',
          dropoffName: 'Eleni Papadaki',
          dropoffPhoneNumber: '+306912345678',
          cancellationPayoutPolicy: 'BONUS_6941234567',
        })
        const comp = await addCompensation(prisma, {
          deliveryId: leg1.id,
          courierId: rider.id,
          policy: 'BONUS_6941234567',
        })
        const bill = await addBill(prisma, {
          partnerId: partner.id,
          billedByUserId: admin.id,
          billedByLabel: 'Maria Admin',
        })
        const event = await addEvent(prisma, {
          deliveryId: leg1.id,
          courierId: rider.id,
          type: 'OFFER_WITHDRAWN',
          messageCode: 'OFFER_WITHDRAWN_BY_ADMIN_WITH_REASON',
          messageParams: { admin: 'Maria Admin', courierId: rider.id, note: 'Customer called' },
          message: 'Withdrawn by Maria Admin: Customer called',
        })
        await addChatMessage(prisma, {
          deliveryId: leg1.id,
          senderUserId: admin.id,
          body: 'Message to delete',
        })
        await putConfig(prisma, ConfigKey.REASSIGNMENT_PAYOUT_POLICIES, JSON.stringify({ BONUS_6941234567: 75 }))
        await putConfig(
          prisma,
          ConfigKey.REASSIGNMENT_PAYOUT_POLICY_NAMES,
          JSON.stringify({ BONUS_6941234567: { el: 'Μπόνους 6941234567', en: 'Bonus 6941234567' } })
        )
        return { admin, leg1, leg2, comp, bill, event }
      }

      const failureSteps: [
        string,
        (onSawWrite: () => void) => jest.SpyInstance,
      ][] = [
        [
          'after the texts',
          (onSawWrite) =>
            jest.spyOn(CleanedCopyRepository.prototype, 'findSettings').mockImplementationOnce(async function (
              this: CleanedCopyRepository
            ) {
              // Prove kept-text writes already happened inside this transaction before we fail.
              const refs = await this.findDifferentTexts({ table: 'Delivery', column: 'orderReference' })
              if (refs.length === 1 && REF_CODE_RE.test(refs[0]!)) onSawWrite()
              throw new Error('forced failure after the texts')
            }),
        ],
        [
          'after the policy columns',
          (onSawWrite) =>
            jest.spyOn(CleanedCopyRepository.prototype, 'replaceSettings').mockImplementationOnce(async function (
              this: CleanedCopyRepository
            ) {
              // Prove policy columns were already rewritten inside this transaction before we fail.
              const policies = await this.findDifferentTexts({ table: 'CourierCompensation', column: 'policy' })
              if (policies.length === 1 && POLICY_CODE_RE.test(policies[0]!)) onSawWrite()
              throw new Error('forced failure after the policy columns')
            }),
        ],
        [
          'at the settings',
          (onSawWrite) => {
            const originalReplaceSettings = CleanedCopyRepository.prototype.replaceSettings
            return jest
              .spyOn(CleanedCopyRepository.prototype, 'replaceSettings')
              .mockImplementationOnce(async function (this: CleanedCopyRepository, settings) {
                // Actually write the first setting inside this transaction, verify it changed, then throw.
                await originalReplaceSettings.call(this, settings.slice(0, 1))
                const afterOne = await this.findSettings()
                const changed = afterOne.some((row) => JSON.stringify(row.value).includes('POLICY_'))
                if (changed) onSawWrite()
                throw new Error('forced failure at the settings')
              })
          },
        ],
        [
          'at the admin codes',
          (onSawWrite) => {
            const originalReplaceAdmin = CleanedCopyRepository.prototype.replaceAdminLabel
            let calls = 0
            return jest
              .spyOn(CleanedCopyRepository.prototype, 'replaceAdminLabel')
              .mockImplementation(async function (this: CleanedCopyRepository, table, column, label, code) {
                calls++
                if (calls === 1) return originalReplaceAdmin.call(this, table, column, label, code)
                // On the second admin column, prove the first admin column and earlier deletes already wrote in tx.
                const chatsLeft = await this.countRows('ChatMessage')
                const firstAdminLeft = await this.countNotAdminCode('PartnerBill', 'billedByLabel')
                const userAdminLeft = await this.countNotAdminCode('User', 'displayName')
                if (chatsLeft === 0 && (firstAdminLeft === 0 || userAdminLeft === 0)) onSawWrite()
                throw new Error('forced failure at the admin codes')
              })
          },
        ],
        [
          'in the last check',
          (onSawWrite) =>
            jest.spyOn(CleanedCopyRepository.prototype, 'countMobiles').mockImplementationOnce(async function (
              this: CleanedCopyRepository
            ) {
              // Prove the whole cleaning phase had written inside this transaction before the check fails.
              const chatsLeft = await this.countRows('ChatMessage')
              const adminLeft = await this.countNotAdminCode('User', 'displayName')
              if (chatsLeft === 0 && adminLeft === 0) onSawWrite()
              throw new Error('forced failure in the last check')
            }),
        ],
      ]

      test.each(failureSteps)(
        'failure %s rolls back every table identically, and a second run finishes clean with one code per text',
        async (label, installSpy) => {
          const { prisma } = database
          const seeded = await seedRollbackData(prisma)
          const service = new CleanedCopyService(new CleanedCopyRepository(prisma))

          const before = await fingerprintAllTables(prisma)
          let sawWriteInsideTx = false
          const spy = installSpy(() => {
            sawWriteInsideTx = true
          })
          try {
            await expect(service.make()).rejects.toThrow(`forced failure ${label}`)
          } finally {
            spy.mockRestore()
          }

          // Prove the failure really happened AFTER writes inside the transaction.
          expect(sawWriteInsideTx).toBe(true)

          // Every single table in Postgres must match its before-run fingerprint byte for byte.
          const afterFailure = await fingerprintAllTables(prisma)
          expect(afterFailure).toEqual(before)

          // Now run again without the fault: finishes clean with ONE consistent code for each duplicated text.
          const retry = await service.make()
          expect(retry.left).toEqual([])

          const ref1 = (await prisma.delivery.findUniqueOrThrow({ where: { id: seeded.leg1.id } })).orderReference!
          const ref2 = (await prisma.delivery.findUniqueOrThrow({ where: { id: seeded.leg2.id } })).orderReference!
          expect(ref1).toMatch(REF_CODE_RE)
          expect(ref2).toBe(ref1)

          const policy1 = (await prisma.delivery.findUniqueOrThrow({ where: { id: seeded.leg1.id } }))
            .cancellationPayoutPolicy!
          const policy2 = (await prisma.courierCompensation.findUniqueOrThrow({ where: { id: seeded.comp.id } }))
            .policy!
          const configPolicies = JSON.parse(
            (await prisma.config.findUniqueOrThrow({ where: { key: ConfigKey.REASSIGNMENT_PAYOUT_POLICIES } })).value
          ) as Record<string, number>
          expect(policy1).toMatch(POLICY_CODE_RE)
          expect(policy2).toBe(policy1)
          expect(configPolicies[policy1]).toBe(75)

          const admin1 = (await prisma.user.findUniqueOrThrow({ where: { id: seeded.admin.id } })).displayName!
          const admin2 = (await prisma.partnerBill.findUniqueOrThrow({ where: { id: seeded.bill.id } })).billedByLabel
          const admin3 = (
            (await prisma.deliveryEvent.findUniqueOrThrow({ where: { id: seeded.event.id } })).messageParams as {
              admin?: unknown
            }
          ).admin
          expect(admin1).toMatch(ADMIN_CODE_RE)
          expect(admin2).toBe(admin1)
          expect(admin3).toBe(admin1)
        }
      )
    })

    test('AC-6: a second run on a finished copy reports 0 on every step and leaves every table fingerprint identical', async () => {
      const { prisma } = database
      await seedDatabase(prisma)
      await putConfig(prisma, ConfigKey.REASSIGNMENT_PAYOUT_POLICIES, JSON.stringify({ BONUS_6941234567: 75 }))
      await putConfig(
        prisma,
        ConfigKey.REASSIGNMENT_PAYOUT_POLICY_NAMES,
        JSON.stringify({ BONUS_6941234567: { el: 'Μπόνους 6941234567', en: 'Bonus 6941234567' } })
      )

      const service = new CleanedCopyService(new CleanedCopyRepository(prisma))
      const first = await service.make()
      expect(first.left).toEqual([])

      const afterFirst = await fingerprintAllTables(prisma)

      const second = await service.make()
      expect(second.left).toEqual([])
      expect(second.changed.length).toBeGreaterThan(0)
      expect(second.changed.filter((step) => step.rows !== 0)).toEqual([])
      expect(await fingerprintAllTables(prisma)).toEqual(afterFirst)
    })

    test('AC-7: a Greek mobile left in Partner.logo reports not clean AND really saves all other changes', async () => {
      const { prisma } = database
      const service = new CleanedCopyService(new CleanedCopyRepository(prisma))

      const admin = await addUser(prisma, { role: ['ADMIN'], displayName: 'Maria Admin' })
      const partner = await addRestaurant(prisma, { logo: '694 123 45 67' })
      const rider = await addRider(prisma)
      const delivery = await addDelivery(prisma, {
        partnerId: partner.id,
        courierId: rider.id,
        dropoffName: 'Eleni Papadaki',
        dropoffPhoneNumber: '+306912345678',
        orderReference: 'Order 6941234567',
        cancellationPayoutPolicy: 'BONUS_6941234567',
      })
      const comp = await addCompensation(prisma, {
        deliveryId: delivery.id,
        courierId: rider.id,
        policy: 'BONUS_6941234567',
      })
      await addChatMessage(prisma, {
        deliveryId: delivery.id,
        senderUserId: admin.id,
        body: 'Should be deleted',
      })
      await putConfig(prisma, ConfigKey.REASSIGNMENT_PAYOUT_POLICIES, JSON.stringify({ BONUS_6941234567: 75 }))

      const report = await service.make()

      // Report names the left-over mobile ("not clean").
      expect(report.left).toContainEqual({ what: 'Partner.logo: a mobile number', rows: 1 })

      // All other cleaning changes really were committed to Postgres.
      expect(await prisma.chatMessage.count()).toBe(0)
      const cleanedDelivery = await prisma.delivery.findUniqueOrThrow({ where: { id: delivery.id } })
      expect(cleanedDelivery.dropoffName).toBe('')
      expect(cleanedDelivery.dropoffPhoneNumber).toBe('')
      expect(cleanedDelivery.orderReference).toMatch(REF_CODE_RE)
      expect(cleanedDelivery.cancellationPayoutPolicy).toMatch(POLICY_CODE_RE)
      expect((await prisma.courierCompensation.findUniqueOrThrow({ where: { id: comp.id } })).policy).toBe(
        cleanedDelivery.cancellationPayoutPolicy
      )
      expect((await prisma.user.findUniqueOrThrow({ where: { id: admin.id } })).displayName).toMatch(ADMIN_CODE_RE)
      // Partner.logo itself was untouched (it is scanned, never searched).
      expect((await prisma.partner.findUniqueOrThrow({ where: { id: partner.id } })).logo).toBe('694 123 45 67')
    })

    test('AC-8: a second run started while the first holds the advisory lock is refused at once, and only the first run’s codes are saved', async () => {
      const { prisma } = database
      const refText = 'Order 6941234567'
      const policyCode = 'BONUS_6941234567'
      const adminLabel = 'Maria Lock Admin'

      const admin = await addUser(prisma, { role: ['ADMIN'], displayName: adminLabel })
      const rider = await addRider(prisma)
      const delivery = await addDelivery(prisma, {
        courierId: rider.id,
        orderReference: refText,
        cancellationPayoutPolicy: policyCode,
      })
      await putConfig(prisma, ConfigKey.REASSIGNMENT_PAYOUT_POLICIES, JSON.stringify({ [policyCode]: 75 }))

      // Track every secret generated so we can verify only run 1 created one and its codes are the ones saved.
      const secrets: Buffer[] = []
      const originalNewSecret = secretCodeModule.newSecret
      jest.spyOn(secretCodeModule, 'newSecret').mockImplementation(() => {
        const s = originalNewSecret()
        secrets.push(Buffer.from(s))
        return s
      })

      // Pause the first run right after it has taken the advisory lock and replaced kept texts.
      let markFirstPaused!: () => void
      const firstPaused = new Promise<void>((resolve) => {
        markFirstPaused = resolve
      })
      let releaseFirst!: () => void
      const firstCanResume = new Promise<void>((resolve) => {
        releaseFirst = resolve
      })
      const originalFindSettings = CleanedCopyRepository.prototype.findSettings
      jest.spyOn(CleanedCopyRepository.prototype, 'findSettings').mockImplementationOnce(async function (
        this: CleanedCopyRepository
      ) {
        markFirstPaused()
        await firstCanResume
        return originalFindSettings.call(this)
      })

      const secondPrisma = await connectToSameDatabase(prisma)
      try {
        const firstRun = new CleanedCopyService(new CleanedCopyRepository(prisma)).make()
        await firstPaused

        // While the first run is paused mid-transaction, a second run on another connection is refused at once.
        const secondService = new CleanedCopyService(new CleanedCopyRepository(secondPrisma))
        const caught = await secondService.make().then(
          () => null,
          (error: unknown) => error as Error
        )
        expect(caught).toBeInstanceOf(CleanedCopyRefused)
        expect(caught?.message).toBe('Refused: another run is cleaning this database now. Wait for it to end.')
        // Run 2 stopped at takeRunLock() before ever creating a secret.
        expect(secrets).toHaveLength(1)

        // Let the first run finish and commit.
        releaseFirst()
        const firstReport = await firstRun
        expect(firstReport.left).toEqual([])

        // Only the first run's codes (derived from secrets[0]) are in the database.
        const firstSecret = secrets[0]!
        const cleanedDelivery = await prisma.delivery.findUniqueOrThrow({ where: { id: delivery.id } })
        expect(cleanedDelivery.orderReference).toBe(`Ref ${expectedHmac8('Ref', refText, firstSecret)}`)
        expect(cleanedDelivery.cancellationPayoutPolicy).toBe(
          `POLICY_${expectedHmac8('POLICY', policyCode, firstSecret).toUpperCase()}`
        )
        expect((await prisma.user.findUniqueOrThrow({ where: { id: admin.id } })).displayName).toBe(
          `Admin ${expectedHmac8('Admin', adminLabel, firstSecret)}`
        )

        // Once the first transaction ended, the advisory lock is free again.
        const lockFreeAfterCommit = await new CleanedCopyRepository(secondPrisma).allOrNothing((txRepo) =>
          txRepo.takeRunLock()
        )
        expect(lockFreeAfterCommit).toBe(true)
      } finally {
        releaseFirst()
        await secondPrisma.$disconnect()
      }
    })
  })
})

import { Prisma } from '@prisma/types'
import { PrismaService } from 'src/services/prisma/prisma.service'
import { readSql, SqlTables, writeSql } from './privacy-sql-fixtures.spec'

// Test fixtures for spec 0078 (row 46), with no test of their own: Jest runs only `*.active.spec.ts`. The name ends in
// `.spec.ts` so the guard tests that read all of src know this is not the app's code (the fake below names tables and
// raw SQL, which one of them forbids outside the repositories).
//
// A small database in memory that reads Prisma's `where` conditions for real, so a test asks "is this delivery
// found?" and not "was this object passed?". It also does what the real database does when a Location goes: every
// delivery, quote and note on it goes too. It knows only the operators the privacy code uses and throws on any other,
// so a condition it can't read fails a test instead of passing it. Raw SQL goes through privacy-sql-fixtures.spec.ts.
// The same rules were run once on a copy of the real database, because only Postgres can prove the SQL itself.

export type Row = Record<string, unknown> & { id: string }
type Where = Record<string, unknown>

interface Relation {
  table: string
  // 'many': the other table's column that points here. 'one': this row's own column.
  many?: string
  one?: string
}

const RELATIONS: Record<string, Record<string, Relation>> = {
  delivery: {
    deliveryEvent: { table: 'deliveryEvent', many: 'deliveryId' },
    complaints: { table: 'complaint', many: 'deliveryId' },
    reviewRequests: { table: 'reviewRequest', many: 'deliveryId' },
    removalRequests: { table: 'deliveryRemovalRequest', many: 'deliveryId' },
    splitRequests: { table: 'splitRequest', many: 'deliveryId' },
    issues: { table: 'deliveryIssue', many: 'deliveryId' },
    productReports: { table: 'productReport', many: 'deliveryId' },
    sosIncidents: { table: 'sosIncident', many: 'deliveryId' },
    dropoffLocation: { table: 'location', one: 'dropoffLocationId' },
    delivery: { table: 'deliveryQuote', one: 'deliveryQuoteId' },
  },
  deliveryQuote: { dropoffLocation: { table: 'location', one: 'dropoffLocationId' } },
  location: {
    pickupDelivery: { table: 'delivery', many: 'pickupLocationId' },
    dropoffDelivery: { table: 'delivery', many: 'dropoffLocationId' },
    pickupDeliveryQuotes: { table: 'deliveryQuote', many: 'pickupLocationId' },
    dropoffDeliveryQuotes: { table: 'deliveryQuote', many: 'dropoffLocationId' },
    partnerPickups: { table: 'partner', many: 'pickupLocationId' },
    locationNotes: { table: 'locationNote', many: 'locationId' },
  },
  deliveryEvent: { delivery: { table: 'delivery', one: 'deliveryId' } },
  courier: { user: { table: 'user', one: 'userId' } },
  partner: {
    deliveries: { table: 'delivery', many: 'partnerId' },
    // Slice 3 (AC-17, AC-19): the restaurant's login, for its language and its roles.
    user: { table: 'user', one: 'userId' },
    // Row 296: PartnerAvailabilityChangeRepository.enable loads PAGE_INCLUDE (user and pickupLocation).
    pickupLocation: { table: 'location', one: 'pickupLocationId' },
  },
  shiftBooking: { events: { table: 'shiftBookingEvent', many: 'shiftBookingId' } },
  dataRequest: {
    partner: { table: 'partner', one: 'partnerId' },
    courier: { table: 'courier', one: 'courierId' },
    closedBy: { table: 'user', one: 'closedByUserId' },
    actions: { table: 'dataRequestAction', many: 'requestId' },
    erasedRecords: { table: 'erasedRecord', many: 'requestId' },
  },
  dataRequestAction: { adminUser: { table: 'user', one: 'adminUserId' } },
  erasedRecord: { request: { table: 'dataRequest', one: 'requestId' } },
  savedCustomer: { partner: { table: 'partner', one: 'partnerId' } },
}

const TABLES = [
  ...new Set(Object.values(RELATIONS).flatMap((relations) => Object.values(relations).map((r) => r.table))),
  'courier',
  'courierAccountChange',
  'courierCompensation',
  'courierDevice',
  'courierLogin',
  'courierSetting',
  'courierStatusChange',
  'dataRequest',
  'dispatchStop',
  'offerReason',
  'partnerAvailabilityChange',
  'partnerBill',
  'partnerCharge',
  'retentionRun',
  'shiftBooking',
  'statementDownload',
  // Slice 3 (AC-17 to AC-19): what a request erases at once.
  'savedCustomer',
  'chatThread',
  'chatMessage',
  'comment',
  'locationNoteFlag',
  'locationNoteReaction',
]

// What the database itself fills in when a row is made without it.
const DEFAULTS: Record<string, () => Record<string, unknown>> = {
  retentionRun: () => ({ startedAt: new Date(), finishedAt: null, succeeded: null, erasedCount: null }),
  courierSetting: () => ({ preferredAreas: [], foodPreferences: [], deliverySpeed: 'REGULAR' }),
  dataRequest: () => ({
    status: 'OPEN',
    identityConfirmedAt: null,
    outcome: null,
    refusalReason: null,
    closedAt: null,
    closedByUserId: null,
    createdAt: new Date(),
  }),
  dataRequestAction: () => ({ counts: null, createdAt: new Date() }),
  erasedRecord: () => ({ erasedAt: null, createdAt: new Date() }),
  // Row 296: a rider who came back leaves such rows, and a later erase reads their `field`.
  courierAccountChange: () => ({ field: null, oldValue: null, newValue: null, reason: null, createdAt: new Date() }),
}

// The database's own rule (a CHECK): an upheld complaint has a note that is not blank, unless its text was erased.
function refuseUpheldWithoutNote(table: string, row: Row): void {
  if (table !== 'complaint' || row.finding !== 'UPHELD' || row.textErasedAt) return
  if (String(row.outcome ?? '').trim() === '') throw new Error('violates check constraint "Complaint_upheld_has_note"')
}

function comparable(value: unknown): unknown {
  // `Prisma.DbNull` is how Prisma asks for, or writes, an empty value in a Json column.
  if (value === Prisma.DbNull) return null
  return value instanceof Date ? value.getTime() : value
}

// One column against one condition. As in SQL, a comparison with an empty value is never true.
function columnMatches(value: unknown, condition: unknown): boolean {
  if (condition === Prisma.DbNull || condition === null || typeof condition !== 'object' || condition instanceof Date) {
    return comparable(value ?? null) === comparable(condition)
  }
  return Object.entries(condition).every(([operator, wanted]) => {
    const [have, want] = [comparable(value ?? null), comparable(wanted)] as [number | null, number]
    switch (operator) {
      case 'not':
        return have !== want
      case 'in':
        return (wanted as unknown[]).includes(value)
      case 'notIn':
        return !(wanted as unknown[]).includes(value)
      case 'lt':
        return have !== null && have < want
      case 'lte':
        return have !== null && have <= want
      case 'gt':
        return have !== null && have > want
      case 'gte':
        return have !== null && have >= want
      default:
        throw new Error(`The fake database does not know the operator ${operator}`)
    }
  })
}

export class FakeDatabase {
  tables: Record<string, Row[]> = Object.fromEntries(TABLES.map((table) => [table, []]))
  // What happened, in order: 'lock Delivery d1', 'delivery.update', 'location.deleteMany'.
  log: string[] = []
  // Runs when a row is locked, to play another connection that wrote just before the lock was taken.
  onLock: (table: string, id: string) => void = () => undefined
  // Throws on the named write, to play a failure in the middle of a transaction.
  failOn: ((write: string, where: Where) => boolean) | null = null
  private nextId = 1

  add(table: string, row: Row): Row {
    this.rows(table).push(row)
    return row
  }

  get(table: string, id: string): Row {
    const row = this.rows(table).find((r) => r.id === id)
    if (!row) throw new Error(`${table} ${id} is gone`)
    return row
  }

  has(table: string, id: string): boolean {
    return this.rows(table).some((r) => r.id === id)
  }

  // The fake standing in for PrismaService (and for the `tx` a transaction gets: the same object).
  get prisma(): PrismaService {
    const client: Record<string, unknown> = Object.fromEntries(TABLES.map((table) => [table, this.delegate(table)]))
    // A tagged template: `strings` are the fixed parts of the SQL, `values` what is put between them.
    client.$queryRaw = async (strings: TemplateStringsArray, ...values: unknown[]) =>
      readSql(this.sqlTables, Prisma.sql(strings, ...values))
    // Like the real database, and unlike a write through Prisma, this leaves `updatedAt` alone.
    client.$executeRaw = async (strings: TemplateStringsArray, ...values: unknown[]) =>
      writeSql(this.sqlTables, Prisma.sql(strings, ...values))
    // All or nothing: a throw puts every table back.
    client.$transaction = async (work: (tx: unknown) => Promise<unknown>) => {
      const before = Object.fromEntries(
        Object.entries(this.tables).map(([t, rows]) => [t, rows.map((r) => ({ ...r }))])
      )
      this.log.push('begin')
      try {
        const result = await work(client)
        this.log.push('commit')
        return result
      } catch (error) {
        this.tables = before
        this.log.push('rollback')
        throw error
      }
    }
    return client as unknown as PrismaService
  }

  private get sqlTables(): SqlTables {
    return {
      rows: (table) => this.rows(table),
      remove: (table, row) => this.remove(table, row),
      write: (name) => this.write(name, {}),
      lock: (model, id) => {
        this.log.push(`lock ${model} ${id}`)
        this.onLock(model, id)
      },
    }
  }

  private rows(table: string): Row[] {
    const rows = this.tables[table]
    if (!rows) throw new Error(`The fake database has no table ${table}`)
    return rows
  }

  private related(table: string, row: Row, relation: Relation): Row[] {
    return this.rows(relation.table).filter((other) =>
      relation.many ? other[relation.many] === row.id : other.id === row[relation.one ?? '']
    )
  }

  matches(table: string, row: Row, where: Where): boolean {
    return Object.entries(where).every(([key, condition]) => {
      // Prisma drops a condition that is `undefined`, which would silently widen a query. Refused here.
      if (condition === undefined) throw new Error(`${table}.${key} is undefined in a where`)
      const list = (Array.isArray(condition) ? condition : [condition]) as Where[]
      if (key === 'AND') return list.every((part) => this.matches(table, row, part))
      if (key === 'OR') return list.some((part) => this.matches(table, row, part))
      if (key === 'NOT') return list.every((part) => !this.matches(table, row, part))
      const relation = RELATIONS[table]?.[key]
      // A compound unique key (`recordType_recordId: { recordType, recordId }`) names its own columns inside.
      if (!relation && !(key in row) && isCompoundKey(key, condition))
        return this.matches(table, row, condition as Where)
      if (!relation) {
        if (!(key in row)) throw new Error(`The test row ${table} ${row.id} has no ${key}`)
        return columnMatches(row[key], condition)
      }
      const related = this.related(table, row, relation)
      // `{ partner: { … } }`: the one row this column names.
      if (relation.one) return related.some((other) => this.matches(relation.table, other, condition as Where))
      return Object.entries(condition as Where).every(([how, part]) => {
        const some = related.some((other) => this.matches(relation.table, other, part as Where))
        if (how === 'some') return some
        if (how === 'none') return !some
        throw new Error(`The fake database does not know the relation filter ${how}`)
      })
    })
  }

  private find(table: string, args: Where): Row[] {
    const found = this.rows(table).filter((row) => this.matches(table, row, (args.where ?? {}) as Where))
    const orders = [args.orderBy ?? []].flat() as Record<string, string>[]
    const keys = orders.flatMap((order) => Object.entries(order))
    found.sort((a, b) => {
      for (const [column, direction] of keys) {
        const [x, y] = [comparable(a[column]), comparable(b[column])] as [number, number]
        if (x !== y) return (x < y ? -1 : 1) * (direction === 'desc' ? -1 : 1)
      }
      return 0
    })
    return found.slice(0, (args.take as number | undefined) ?? found.length)
  }

  private read(table: string, row: Row, select?: Where, include?: Where): Where {
    if (!select) {
      // `include`: every column, and the relations it names that this fake knows (one it does not know is left out,
      // as before slice 3, when no include was read at all).
      const full: Where = { ...row }
      for (const [key, wanted] of Object.entries(include ?? {})) {
        const relation = RELATIONS[table]?.[key]
        if (relation && wanted) full[key] = this.readRelation(table, row, relation, wanted)
      }
      return full
    }
    return Object.fromEntries(
      Object.entries(select).map(([key, wanted]) => {
        const relation = RELATIONS[table]?.[key]
        if (!relation) return [key, row[key] ?? null]
        return [key, this.readRelation(table, row, relation, wanted)]
      })
    )
  }

  private readRelation(table: string, row: Row, relation: Relation, wanted: unknown): unknown {
    const args = wanted === true ? {} : (wanted as Where)
    const ids = this.related(table, row, relation).map((other) => other.id)
    // Restrict to this row's related ids before orderBy and take, as Postgres does per parent row.
    const scopedWhere = args.where ? { AND: [args.where, { id: { in: ids } }] } : { id: { in: ids } }
    const rows = this.find(relation.table, { ...args, where: scopedWhere })
    const read = rows.map((other) =>
      this.read(relation.table, other, args.select as Where | undefined, args.include as Where | undefined)
    )
    return relation.many ? read : read[0] ?? null
  }

  private readAs(table: string, row: Row, args: Where): Where {
    return this.read(table, row, args.select as Where | undefined, args.include as Where | undefined)
  }

  private remove(table: string, row: Row): void {
    if (table === 'shiftBooking' && this.rows('shiftBookingEvent').some((event) => event.shiftBookingId === row.id)) {
      throw new Error('violates foreign key constraint "ShiftBookingEvent_shiftBookingId_fkey"')
    }
    this.tables[table] = this.rows(table).filter((r) => r.id !== row.id)
    if (table === 'deliveryQuote') {
      this.rows('delivery')
        .filter((d) => d.deliveryQuoteId === row.id)
        .forEach((d) => this.remove('delivery', d))
    }
    // A note's flags and likes go with it (both cascade from LocationNote).
    if (table === 'locationNote') {
      for (const child of ['locationNoteFlag', 'locationNoteReaction']) {
        this.tables[child] = this.rows(child).filter((r) => r.locationNoteId !== row.id)
      }
    }
    if (table === 'dataRequest') {
      for (const child of ['dataRequestAction', 'erasedRecord']) {
        this.tables[child] = this.rows(child).filter((r) => r.requestId !== row.id)
      }
    }
    if (table !== 'location') return
    // Every foreign key onto Location cascades; a restaurant's pickup is set to null.
    for (const { table: other, many } of Object.values(RELATIONS.location ?? {})) {
      for (const child of this.rows(other).filter((r) => r[many ?? ''] === row.id)) {
        if (other === 'partner') child.pickupLocationId = null
        else this.remove(other, child)
      }
    }
  }

  private write(write: string, where: Where): void {
    this.log.push(write)
    if (this.failOn?.(write, where)) throw new Error('the database went away')
  }

  private assign(row: Row, data: Where): void {
    const next: Row = { ...row }
    for (const [key, value] of Object.entries(data)) next[key] = value === Prisma.DbNull ? null : value
    // Prisma's @updatedAt: any write through Prisma moves it.
    if ('updatedAt' in row && !('updatedAt' in data)) next.updatedAt = new Date()
    refuseUpheldWithoutNote(this.tableOf(row), next)
    Object.assign(row, next)
  }

  private tableOf(row: Row): string {
    return Object.keys(this.tables).find((table) => this.rows(table).includes(row)) ?? ''
  }

  private delegate(table: string) {
    return {
      findMany: async (args: Where) => this.find(table, args).map((row) => this.readAs(table, row, args)),
      findFirst: async (args: Where) => {
        const row = this.find(table, args)[0]
        return row ? this.readAs(table, row, args) : null
      },
      findUnique: async (args: Where) => {
        const row = this.find(table, args)[0]
        return row ? this.readAs(table, row, args) : null
      },
      findUniqueOrThrow: async (args: Where) => {
        const row = this.find(table, args)[0]
        if (!row) throw new Error(`${table} not found`)
        return this.readAs(table, row, args)
      },
      // Only what the code asks of it: the smallest value of one column.
      aggregate: async (args: { _min: Where }) => {
        const column = Object.keys(args._min)[0] ?? ''
        const smallest = this.find(table, { orderBy: { [column]: 'asc' } })[0]
        return { _min: { [column]: smallest?.[column] ?? null } }
      },
      count: async (args: Where) => this.find(table, args).length,
      create: async (args: Where) => {
        this.write(`${table}.create`, {})
        // `{ actions: { create: … } }`: rows of a list relation made with this one, pointing at it.
        const data: Where = { ...(args.data as Where) }
        const nested: [Relation, Where[]][] = []
        for (const [key, value] of Object.entries(data)) {
          const relation = RELATIONS[table]?.[key]
          if (relation?.many && value && typeof value === 'object' && 'create' in value) {
            nested.push([relation, [(value as { create: Where | Where[] }).create].flat()])
            delete data[key]
          }
        }
        const row = this.add(table, { id: `${table}-new-${this.nextId++}`, ...DEFAULTS[table]?.(), ...data })
        for (const [relation, children] of nested) {
          for (const child of children) {
            this.add(relation.table, {
              id: `${relation.table}-new-${this.nextId++}`,
              ...DEFAULTS[relation.table]?.(),
              ...child,
              [relation.many ?? '']: row.id,
            })
          }
        }
        return this.readAs(table, row, args)
      },
      update: async (args: Where) => {
        this.write(`${table}.update`, args.where as Where)
        const row = this.find(table, args)[0]
        if (!row) throw new Error(`Nothing to update in ${table}`)
        this.assign(row, args.data as Where)
        return this.readAs(table, row, args)
      },
      upsert: async (args: Where) => {
        const row = this.find(table, args)[0]
        this.write(`${table}.upsert`, args.where as Where)
        if (row) this.assign(row, args.update as Where)
        else this.add(table, { id: `${table}-new-${this.nextId++}`, ...DEFAULTS[table]?.(), ...(args.create as Where) })
      },
      updateMany: async (args: Where) => {
        this.write(`${table}.updateMany`, args.where as Where)
        const rows = this.find(table, args)
        rows.forEach((row) => this.assign(row, args.data as Where))
        return { count: rows.length }
      },
      deleteMany: async (args: Where) => {
        this.write(`${table}.deleteMany`, args.where as Where)
        const rows = this.find(table, args)
        rows.forEach((row) => this.remove(table, row))
        return { count: rows.length }
      },
    }
  }
}

// `recordType_recordId`, given as `{ recordType, recordId }`: each part of the name is a column inside.
function isCompoundKey(key: string, condition: unknown): boolean {
  if (!key.includes('_') || condition === null || typeof condition !== 'object') return false
  const parts = key.split('_')
  const columns = Object.keys(condition)
  return columns.length === parts.length && columns.every((column) => parts.includes(column))
}

// Texts that name the customer or their door. After erasing, no stored row may hold any of them.
export const CUSTOMER_SECRETS = [
  'Eleni Papadaki',
  '6912345678',
  'Papadaki Law Office',
  'Ring twice',
  'Blue gate',
  'Third floor',
  'PAPADAKI',
  'ID shown',
  'No onions',
  'Nobody home',
  'For Eleni',
  'bag PIN 4411',
  'returned to counter',
  'crm-eleni',
  'Moussaka for Eleni',
  'eleni-door.jpg',
  'photo-bytes',
  'Iasonos',
  '39.361234',
  '22.944321',
  '39.365678',
  '22.948765',
]

export const OLD_POINT = '39.361234, 22.944321'
export const NEW_POINT = '39.365678, 22.948765'

export function addressRow(id: string, overrides: Partial<Row> = {}): Row {
  return {
    id,
    addressLine1: 'Iasonos 12',
    addressLine2: 'Third floor',
    street: 'Iasonos',
    houseNumber: '12',
    zipCode: '38221',
    state: null,
    stateCode: null,
    formattedAddress: 'Iasonos 12, Volos 38221',
    city: 'Volos',
    countryCode: 'GR',
    area: 'Άγιος Κωνσταντίνος',
    latitude: 39.361234,
    longitude: 22.944321,
    isAreaOnly: false,
    ...overrides,
  }
}

// Shares no text and no point with the customer's address above.
export function restaurantAddressRow(id: string): Row {
  return addressRow(id, {
    addressLine1: 'Dimitriados 1',
    addressLine2: null,
    street: 'Dimitriados',
    houseNumber: '1',
    zipCode: '38333',
    formattedAddress: 'Dimitriados 1, Volos 38333',
    area: 'Κέντρο',
    latitude: 39.350111,
    longitude: 22.930222,
  })
}

// A delivered order with every customer field filled in, its quote, its ending event and its addresses.
export function addDelivery(
  db: FakeDatabase,
  id: string,
  endedAt: Date,
  overrides: Partial<Row> = {},
  options: { dropoffLocationId?: string; withEndingEvent?: boolean } = {}
): Row {
  const dropoffLocationId = options.dropoffLocationId ?? `door-${id}`
  if (!db.has('location', dropoffLocationId)) db.add('location', addressRow(dropoffLocationId))
  if (!db.has('location', 'restaurant')) {
    db.add('location', restaurantAddressRow('restaurant'))
    db.add('partner', { id: 'partner-1', name: 'Nosh', pickupLocationId: 'restaurant' })
  }
  db.add('deliveryQuote', {
    id: `quote-${id}`,
    dropoffName: 'Eleni Papadaki',
    dropoffPhoneNumber: '6912345678',
    pickupLocationId: 'restaurant',
    dropoffLocationId,
    baseFee: 200,
    distanceFee: 150,
    quoteRangeFrom: 385,
    distance: 2.4,
    duration: 420,
  })
  const delivery = db.add('delivery', {
    id,
    status: 'DROPPED_OFF',
    deliveryQuoteId: `quote-${id}`,
    pickupLocationId: 'restaurant',
    dropoffLocationId,
    pickupName: 'Nosh',
    pickupBusinessName: 'Nosh',
    pickupPhoneNumber: '2421000000',
    dropoffName: 'Eleni Papadaki',
    dropoffPhoneNumber: '+306912345678',
    dropoffBusinessName: 'Papadaki Law Office',
    dropoffNotes: 'Ring twice',
    dropoffSellerNotes: 'Blue gate',
    dropoffVerification: { note: 'ID shown' },
    dropoffFloor: 'Third floor',
    dropoffDoorbell: 'PAPADAKI',
    dropoffCorrectedLatitude: 39.365678,
    dropoffCorrectedLongitude: 22.948765,
    customerNotes: ['No onions'],
    undeliverableReason: 'Nobody home',
    pickupNotes: 'For Eleni',
    pickupVerification: { note: 'bag PIN 4411' },
    returnVerification: { note: 'returned to counter' },
    externalUserInfo: { id: 'crm-eleni' },
    orderItems: [{ name: 'Moussaka for Eleni' }],
    imageType: 'image/jpeg',
    imageName: 'eleni-door.jpg',
    imageData: 'photo-bytes',
    pay: 350,
    fee: 35,
    feePercentage: 10,
    totalCost: 385,
    totalCompensation: 450,
    tips: 100,
    courierId: 'rider-1',
    partnerId: 'partner-1',
    orderReference: 'N-1042',
    externalId: 'ext-77',
    cancelledAt: null,
    createdAt: new Date(endedAt.getTime() - 40 * 60 * 1000),
    updatedAt: endedAt,
    customerErasedAt: null,
    ...overrides,
  })
  if (options.withEndingEvent !== false) addEvent(db, `${id}-ended`, id, endedAt, { newStatus: 'DROPPED_OFF' })
  return delivery
}

export function addEvent(db: FakeDatabase, id: string, deliveryId: string, at: Date, extra: Partial<Row> = {}): Row {
  return db.add('deliveryEvent', {
    id,
    deliveryId,
    type: 'DROPPED_OFF',
    newStatus: null,
    transitionSuccessful: true,
    occurredAt: at,
    messageCode: null,
    messageParams: null,
    message: null,
    ...extra,
  })
}

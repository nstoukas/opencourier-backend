import {
  EnumCourierCompensationReason,
  EnumDeliveryEventType,
  EnumDeliveryStatus,
  EnumProductReportKind,
  EnumProductReportSource,
} from '@prisma/types'
import { PrismaService } from 'src/services/prisma/prisma.service'
import { copyJson, DataCopy } from 'src/domains/privacy/data-copy'
import { countedCents } from 'src/domains/time-worked/worked-shifts'
import { DataCopyRepository } from './data-copy.repository'

// Spec 0078 (AC-16, "What a copy holds"): what goes into a person's copy, and what never does. Written from the spec's
// table, its design note ("CourierCompensation.message stays out of every copy") and the critical scenario "Copy": a
// rider's file holds no customer name, phone or address and no other rider's name.
//
// The stand in for Prisma below holds whole rows, every column filled, other people's included, and answers a query
// the way Prisma does: it keeps only the rows the `where` asks for and only the columns the `select` names. So a column
// the repository starts to read (a customer's name on a rider's delivery, `candidates`, `message`) reaches the copy
// here exactly as it would in production, and the test fails.

type Row = Record<string, unknown>
type OrderByClause = Record<string, 'asc' | 'desc'>
type OrderBy = OrderByClause | OrderByClause[]
type SelectSpec = Row | { select?: Row; orderBy?: OrderBy }
type Args = { where?: Row; select?: Row; orderBy?: OrderBy }

function matches(row: Row, where: Row = {}): boolean {
  return Object.entries(where).every(([key, condition]) => {
    if (key === 'OR') return (condition as Row[]).some((part) => matches(row, part))
    if (condition !== null && typeof condition === 'object' && !(condition instanceof Date)) {
      const test = condition as { in?: unknown[]; is?: unknown }
      if ('in' in test) return (test.in ?? []).includes(row[key])
      if ('is' in test && test.is === null) return row[key] === null || row[key] === undefined
      // Nested relation filter such as `{ delivery: { partnerId } }`.
      if (row[key] !== null && typeof row[key] === 'object' && !(row[key] instanceof Date)) {
        return matches(row[key] as Row, condition as Row)
      }
      throw new Error(`The stand in does not read ${key}: ${JSON.stringify(condition)}`)
    }
    if (!(key in row)) throw new Error(`The test row has no ${key}`)
    return row[key] === condition
  })
}

// Sorts a copy of `rows` when the query asked for `orderBy` (object or array of clauses); leaves stored order alone when it did not.
function applyOrderBy(rows: Row[], orderBy: OrderBy | undefined): Row[] {
  if (!orderBy) return rows
  const clauses = Array.isArray(orderBy) ? orderBy : [orderBy]
  const entries = clauses.flatMap((clause) => Object.entries(clause))
  if (entries.length === 0) return rows
  return [...rows].sort((a, b) => {
    for (const [field, direction] of entries) {
      const av = a[field] instanceof Date ? (a[field] as Date).getTime() : String(a[field] ?? '')
      const bv = b[field] instanceof Date ? (b[field] as Date).getTime() : String(b[field] ?? '')
      if (av < bv) return direction === 'asc' ? -1 : 1
      if (av > bv) return direction === 'asc' ? 1 : -1
    }
    return 0
  })
}

// Only the columns `select` names, relations read with their own `select` and `orderBy`.
function project(row: unknown, select: Row | undefined): unknown {
  if (row === null || row === undefined) return null
  if (Array.isArray(row)) return row.map((one) => project(one, select))
  if (!select) return row
  return Object.fromEntries(
    Object.entries(select).map(([key, wanted]) => {
      const value = (row as Row)[key]
      if (wanted === true) return [key, value === undefined ? null : value]
      const spec = wanted as SelectSpec
      const ordered = Array.isArray(value) ? applyOrderBy(value as Row[], (spec as { orderBy?: OrderBy }).orderBy) : value
      return [key, project(ordered, (spec as { select?: Row }).select)]
    })
  )
}

function standIn(tables: Record<string, Row[]>): PrismaService {
  const delegate = (table: string) => {
    const rows = () => tables[table] ?? []
    const found = (args: Args) => applyOrderBy(rows().filter((row) => matches(row, args.where)), args.orderBy)
    return {
      findMany: async (args: Args) => found(args).map((row) => project(row, args.select)),
      findFirst: async (args: Args) => {
        const row = found(args)[0]
        return row ? project(row, args.select) : null
      },
      findUniqueOrThrow: async (args: Args) => {
        const row = found(args)[0]
        if (!row) throw new Error(`No ${table}`)
        return project(row, args.select)
      },
      count: async (args: Args) => found(args).length,
    }
  }
  return new Proxy({} as PrismaService, { get: (_target, table: string) => delegate(table) })
}

// The customer, their door, and the other people around them.
const CUSTOMER = ['Eleni Papadaki', '6912345678', 'Iasonos 12', 'PAPADAKI', 'Ring twice', 'No onions', 'Law Office']
const OTHER_RIDER = ['rider-2', 'Kostas', 'Rigas', '+306900000002']
const ADMIN = ['admin-1', 'Maria Admin', 'maria@coop.gr']
const SECRETS_OF_LOGINS = ['password-hash', 'key-hash', 'push-token', 'searchfold']

const at = (day: string) => new Date(`${day}T10:00:00Z`)

// A delivery as stored: the customer, the rider, the restaurant, the money.
const delivery = (id: string, extra: Row = {}): Row => ({
  id,
  createdAt: at('2026-11-03'),
  status: 'DROPPED_OFF',
  orderReference: 'N-1042',
  courierId: 'rider-1',
  courier: { id: 'rider-1', firstName: 'Nikos', lastName: 'Pappas' },
  partnerId: 'partner-1',
  pickupBusinessName: 'Nosh',
  pickupName: 'Nosh',
  dropoffName: 'Eleni Papadaki',
  dropoffPhoneNumber: '+306912345678',
  dropoffBusinessName: 'Papadaki Law Office',
  dropoffFloor: '3',
  dropoffDoorbell: 'PAPADAKI',
  dropoffNotes: 'Ring twice',
  dropoffSellerNotes: 'Regular, pays cash',
  customerNotes: ['No onions'],
  pay: 350,
  tips: 100,
  totalCompensation: 450,
  currencyCode: 'EUR',
  searchFold: 'searchfold eleni papadaki',
  dropoffLocation: { formattedAddress: 'Iasonos 12, Volos 38221', area: 'Άγιος Κωνσταντίνος', city: 'Volos' },
  ...extra,
})

function world(): Record<string, Row[]> {
  return {
    courier: [
      {
        id: 'rider-1',
        userId: 'user-rider-1',
        firstName: 'Nikos',
        lastName: 'Pappas',
        phoneNumber: '+306900000001',
        status: 'OFFLINE',
        emergencyContactName: 'Anna Pappa',
        emergencyContactPhone: '+306900000011',
        createdAt: at('2025-01-01'),
        deactivatedAt: null,
        stripeAccountId: 'acct_secret',
        user: {
          email: 'nikos@example.gr',
          username: 'nikos',
          language: 'en',
          password: 'password-hash',
          apiKeyHash: 'key-hash',
        },
        settings: {
          vehicleType: 'MOPED',
          preferredAreas: ['Κέντρο'],
          deliveryPreferences: null,
          foodPreferences: [],
          earningGoals: null,
          deliverySpeed: 'REGULAR',
        },
      },
    ],
    courierStatusChange: [
      {
        courierId: 'rider-1',
        createdAt: at('2026-11-01'),
        fromStatus: 'OFFLINE',
        toStatus: 'ONLINE',
        cause: 'RIDER',
        actorUserId: 'admin-1',
      },
    ],
    shiftBooking: [
      {
        courierId: 'rider-1',
        date: '2026-11-03',
        startsAt: at('2026-11-03'),
        endsAt: at('2026-11-04'),
        status: 'BOOKED',
      },
    ],
    delivery: [
      delivery('d-1'),
      delivery('d-2', { createdAt: at('2026-12-01') }),
      delivery('d-of-rider-2', {
        courierId: 'rider-2',
        courier: { id: 'rider-2', firstName: 'Kostas', lastName: 'Rigas' },
        dropoffName: 'Kostas customer',
      }),
    ],
    courierCompensation: [
      {
        courierId: 'rider-1',
        createdAt: at('2026-11-05'),
        amount: 307,
        currencyCode: 'EUR',
        reason: 'REASSIGNED',
        policy: 'FULL_COMPENSATION',
        settledAt: null,
        message: 'Moved from rider-2 Kostas Rigas',
        deliveryId: 'd-1',
      },
    ],
    offerReason: [
      {
        courierId: 'rider-1',
        createdAt: at('2026-11-03'),
        kind: 'SINGLE',
        strategy: 'FAIRNESS',
        score: 0.8,
        weights: { roadTime: 50, earnings: 30, waiting: 20 },
        values: {
          roadSeconds: 420,
          roadEstimated: false,
          centsPerHour: 940,
          earningsAssumed: false,
          earningsEqual: false,
          waitingSeconds: 600,
          straightMetres: 1200,
        },
        candidates: [{ courierId: 'rider-2', name: 'Kostas Rigas', score: 0.7 }],
      },
    ],
    complaint: [
      {
        createdAt: at('2026-11-06'),
        deliveryId: 'd-1',
        about: 'RIDER',
        filerCourierId: 'rider-2',
        filerPartnerId: null,
        aboutCourierId: 'rider-1',
        filerCourier: { firstName: 'Kostas' },
        category: 'OTHER',
        text: 'He took my offer',
        riderReply: 'No I did not',
        finding: 'NOT_UPHELD',
        outcome: 'Talked',
        decidedAt: at('2026-11-07'),
        decidedByUserId: 'admin-1',
        withdrawnReason: null,
      },
      {
        createdAt: at('2026-11-08'),
        deliveryId: 'd-1',
        about: 'CUSTOMER',
        filerCourierId: 'rider-1',
        filerPartnerId: null,
        aboutCourierId: null,
        category: 'RUDE',
        text: 'The customer shouted',
        riderReply: null,
        finding: 'UPHELD',
        outcome: 'Warned the restaurant',
        decidedAt: at('2026-11-09'),
        decidedByUserId: 'admin-1',
        withdrawnReason: null,
      },
      {
        createdAt: at('2026-11-10'),
        deliveryId: 'd-2',
        about: 'RIDER',
        filerCourierId: null,
        filerPartnerId: 'partner-1',
        aboutCourierId: 'rider-1',
        category: 'LATE',
        text: 'The food came late',
        riderReply: 'A road was closed',
        finding: null,
        outcome: null,
        decidedAt: null,
        withdrawnReason: null,
      },
    ],
    reviewRequest: [],
    deliveryRemovalRequest: [],
    deliveryIssue: [],
    splitRequest: [],
    sosIncident: [],
    chatThread: [
      { id: 'thread-rider-1', courierId: 'rider-1', partnerId: null },
      { id: 'thread-partner-1', courierId: null, partnerId: 'partner-1' },
    ],
    chatMessage: [
      {
        threadId: 'thread-rider-1',
        createdAt: at('2026-11-03'),
        senderKind: 'DISPATCH',
        senderUserId: 'admin-1',
        body: 'Where are you?',
        senderUser: { email: 'maria@coop.gr' },
      },
      {
        threadId: 'thread-rider-1',
        createdAt: at('2026-11-03'),
        senderKind: 'COURIER',
        senderUserId: 'user-rider-1',
        body: 'At the door',
      },
      {
        threadId: 'thread-partner-1',
        createdAt: at('2026-11-03'),
        senderKind: 'PARTNER',
        senderUserId: 'user-partner-1',
        body: 'Order ready',
      },
    ],
    comment: [
      {
        courierId: 'rider-1',
        createdAt: at('2026-11-04'),
        text: 'Nice quiet street',
        commentableId: 'note-9',
        likers: ['rider-2'],
      },
      {
        courierId: 'rider-2',
        createdAt: at('2026-11-05'),
        text: 'Kostas says the ramp is steep',
        commentableId: 'note-9',
        likers: [],
      },
    ],
    locationNote: [
      {
        courierId: 'rider-1',
        createdAt: at('2026-11-04'),
        note: 'Gate code at the back',
        latitude: 39.36,
        longitude: 22.94,
        locationId: 'door-1',
      },
    ],
    courierAccountChange: [
      {
        courierId: 'rider-1',
        createdAt: at('2026-11-02'),
        kind: 'FIELD_EDITED',
        field: 'phoneNumber',
        oldValue: '+306900000009',
        newValue: '+306900000001',
        reason: 'New phone',
        actorIsRider: false,
        actorUserId: 'admin-1',
        actorUser: { displayName: 'Maria Admin' },
      },
    ],
    deliveryQuote: [
      {
        id: 'q-unused',
        createdAt: at('2026-11-20'),
        dropoffName: 'Eleni Papadaki',
        dropoffPhoneNumber: '+306912345678',
        Delivery: null,
        partners: { name: 'Nosh' },
        dropoffLocation: { formattedAddress: 'Iasonos 12, Volos 38221' },
      },
      {
        id: 'quote-d-1',
        createdAt: at('2026-11-03'),
        dropoffName: 'Eleni Papadaki',
        dropoffPhoneNumber: '+306912345678',
        Delivery: { id: 'd-1' },
        partners: { name: 'Nosh' },
        dropoffLocation: { formattedAddress: 'Iasonos 12, Volos 38221' },
      },
    ],
    savedCustomer: [
      {
        id: 'sc-1',
        partnerId: 'partner-1',
        name: 'Eleni Papadaki',
        phone: '+306912345678',
        formattedAddress: 'Iasonos 12, Volos 38221',
        floor: '3',
        doorbell: 'PAPADAKI',
        notes: 'Ring twice',
        createdAt: at('2026-10-01'),
        lastUsedAt: at('2026-11-03'),
        partner: { name: 'Nosh' },
      },
      { id: 'sc-2', partnerId: 'partner-1', name: 'Someone else', phone: '+306900000077', partner: { name: 'Nosh' } },
    ],
    partner: [
      {
        id: 'partner-1',
        name: 'Nosh',
        phoneNumber: '+302421000000',
        webhookUrl: 'https://nosh.example/hook',
        // Spec 0079: the encrypted signing secrets, which never leave in a data copy.
        webhookSecretEncrypted: 'v1:iv-current:tag-current:ciphertext-current',
        webhookSecretCreatedAt: at('2026-11-20'),
        webhookPreviousSecretEncrypted: 'v1:iv-previous:tag-previous:ciphertext-previous',
        webhookPreviousSecretUntil: at('2026-11-21'),
        usualPrepMinutes: 15,
        createdAt: at('2025-01-01'),
        disabledAt: null,
        user: { email: 'nosh@example.gr', language: 'el', password: 'password-hash', apiKeyHash: 'key-hash' },
        pickupLocation: { formattedAddress: 'Dimitriados 1, Volos' },
      },
    ],
    partnerAvailabilityChange: [
      {
        partnerId: 'partner-1',
        createdAt: at('2026-11-01'),
        action: 'PAUSED',
        actorRole: 'ADMIN',
        actorUserId: 'admin-1',
        extraMinutes: null,
        pausedUntil: null,
        reason: 'Kitchen fire',
      },
    ],
    partnerCharge: [
      {
        partnerId: 'partner-1',
        createdAt: at('2026-11-03'),
        amount: 120,
        currencyCode: 'EUR',
        reason: 'DELIVERY',
        invoicedAt: null,
        deliveryId: 'd-1',
      },
    ],
    partnerBill: [
      {
        partnerId: 'partner-1',
        month: '2026-11',
        reference: 'B-11',
        createdAt: at('2026-12-01'),
        undoneAt: null,
        undoReason: null,
        createdByUserId: 'admin-1',
      },
    ],
  }
}

const text = (copy: DataCopy) => copyJson(copy, at('2026-12-17')).toString('utf8')
const rowsOf = (copy: DataCopy, key: string) => copy.sections.find((section) => section.key === key)?.rows ?? []

describe('DataCopyRepository (spec 0078, AC-16)', () => {
  const repository = new DataCopyRepository(standIn(world()))

  describe("a rider's copy", () => {
    let copy: DataCopy
    beforeAll(async () => {
      copy = await repository.riderCopy('rider-1')
    })

    test('holds their profile, settings, status changes, shifts, deliveries, pay, offer reasons, cases, chat, notes and account changes', () => {
      expect(copy.subjectKind).toBe('RIDER')
      expect(copy.language).toBe('en')
      expect(rowsOf(copy, 'profile')).toEqual([
        expect.objectContaining({
          firstName: 'Nikos',
          lastName: 'Pappas',
          phone: '+306900000001',
          email: 'nikos@example.gr',
          emergencyContactName: 'Anna Pappa',
        }),
      ])
      for (const key of [
        'settings',
        'statusChanges',
        'shifts',
        'pay',
        'offerReasons',
        'addressNotes',
        'accountChanges',
      ]) {
        expect([key, rowsOf(copy, key).length]).toEqual([key, 1])
      }
      expect(rowsOf(copy, 'deliveries')).toHaveLength(2)
      expect(rowsOf(copy, 'complaints')).toHaveLength(3)
      // Review ruling (minor 6): the comments they wrote, theirs only, with no one else's id (not who liked them).
      expect(rowsOf(copy, 'comments')).toEqual([{ date: at('2026-11-04'), text: 'Nice quiet street' }])
      expect(rowsOf(copy, 'chat')).toEqual([
        expect.objectContaining({ byThem: false, text: 'Where are you?' }),
        expect.objectContaining({ byThem: true, text: 'At the door' }),
      ])
    })

    test('each delivery holds the date, the restaurant, the area and the pay, and nothing of the customer', () => {
      // Row 295: total is totalCompensation (450) + tips (100) for a delivered job; accepted is null when none is recorded.
      expect(rowsOf(copy, 'deliveries')[0]).toEqual({
        date: at('2026-11-03'),
        restaurant: 'Nosh',
        area: 'Άγιος Κωνσταντίνος',
        status: 'DROPPED_OFF',
        pay: 350,
        tips: 100,
        total: 550,
        accepted: null,
        currency: 'EUR',
      })
      for (const secret of CUSTOMER) expect(text(copy)).not.toContain(secret)
      expect(text(copy)).not.toContain('+306912345678')
    })

    test('names no other rider and holds no id of theirs: not in complaints, offer reasons or pay rows', () => {
      for (const secret of OTHER_RIDER) expect(text(copy)).not.toContain(secret)
      // Who filed a complaint is said only as "you" or not.
      expect(rowsOf(copy, 'complaints').map((row) => row.filedByThem)).toEqual([false, true, false])
    })

    test('offer reasons come without `candidates` or `score`', () => {
      expect(rowsOf(copy, 'offerReasons')[0]).not.toHaveProperty('candidates')
      expect(rowsOf(copy, 'offerReasons')[0]).not.toHaveProperty('score')
      expect(text(copy)).not.toContain('candidates')
      expect(text(copy)).not.toContain('"score"')
      expect(text(copy)).not.toContain('0.8')
    })

    test("pay rows come without `message`, which can hold another rider's id", () => {
      // Row 295: unsettled pay row carries counted = amount and accepted = null when no accept is recorded.
      expect(rowsOf(copy, 'pay')[0]).toEqual({
        date: at('2026-11-05'),
        amount: 307,
        currency: 'EUR',
        reason: 'REASSIGNED',
        policy: 'FULL_COMPENSATION',
        settled: null,
        counted: 307,
        accepted: null,
      })
      expect(text(copy)).not.toContain('Moved from')
    })

    test('names no admin, and holds no password, key hash or search column', () => {
      for (const secret of [...ADMIN, ...SECRETS_OF_LOGINS, 'acct_secret']) expect(text(copy)).not.toContain(secret)
    })
  })

  describe("a customer's copy", () => {
    let copy: DataCopy
    beforeAll(async () => {
      copy = await repository.customerCopy({
        deliveryIds: ['d-1', 'd-2'],
        quoteIds: ['q-unused', 'quote-d-1'],
        savedCustomerIds: ['sc-1'],
      })
    })

    test('holds their details on each delivery, unused quotes, saved entries and complaints about them', () => {
      expect(copy.subjectKind).toBe('CUSTOMER')
      expect(rowsOf(copy, 'deliveries')).toHaveLength(2)
      expect(rowsOf(copy, 'deliveries')[0]).toMatchObject({
        name: 'Eleni Papadaki',
        phone: '+306912345678',
        address: 'Iasonos 12, Volos 38221',
        doorbell: 'PAPADAKI',
        restaurant: 'Nosh',
        status: 'DROPPED_OFF',
        customerNotes: 'No onions',
        // Review ruling (minor 6): what the restaurant wrote about the customer is the customer's data too.
        sellerNotes: 'Regular, pays cash',
      })
      // A quote someone ordered from holds the same as the order: only the unused one is listed.
      expect(rowsOf(copy, 'quotes')).toEqual([expect.objectContaining({ restaurant: 'Nosh', name: 'Eleni Papadaki' })])
      expect(rowsOf(copy, 'savedCustomers')).toEqual([
        expect.objectContaining({ restaurant: 'Nosh', notes: 'Ring twice' }),
      ])
      // Complaints about the customer only, never ones about the rider.
      expect(rowsOf(copy, 'complaintsAboutThem')).toEqual([
        {
          date: at('2026-11-08'),
          category: 'RUDE',
          text: 'The customer shouted',
          finding: 'UPHELD',
          outcome: 'Warned the restaurant',
          decided: at('2026-11-09'),
          photoHeld: false,
        },
      ])
    })

    test('hides the rider: no name, no id, no pay', () => {
      for (const secret of ['rider-1', 'Nikos', 'Pappas', 'rider-2', 'Kostas']) expect(text(copy)).not.toContain(secret)
      expect(text(copy)).not.toMatch(/"(pay|tips|total)"/)
      expect(text(copy)).not.toContain('searchfold')
    })

    test('another customer saved at the same restaurant is not in it', () => {
      expect(text(copy)).not.toContain('Someone else')
    })
  })

  describe("a restaurant's copy", () => {
    let copy: DataCopy
    beforeAll(async () => {
      copy = await repository.restaurantCopy('partner-1')
    })

    test('spec 0079 (AC-8): its webhook is the address only, never a signing secret, current or previous', () => {
      expect(text(copy)).toContain('https://nosh.example/hook')
      for (const secret of ['ciphertext-current', 'ciphertext-previous', 'iv-current', 'tag-previous', 'webhookSecret']) {
        expect(text(copy)).not.toContain(secret)
      }
    })

    test('holds its profile with a count of saved customers, never the customers themselves', () => {
      expect(rowsOf(copy, 'profile')).toEqual([
        expect.objectContaining({
          name: 'Nosh',
          email: 'nosh@example.gr',
          pickupAddress: 'Dimitriados 1, Volos',
          savedCustomers: 2,
        }),
      ])
      expect(text(copy)).not.toContain('Eleni Papadaki')
      expect(text(copy)).not.toContain('Someone else')
    })

    test('holds its availability, charges, bills, chat and the complaints it filed, with the rider hidden', () => {
      for (const key of ['availability', 'charges', 'bills', 'chat', 'complaintsFiled']) {
        expect([key, rowsOf(copy, key).length]).toEqual([key, 1])
      }
      expect(rowsOf(copy, 'complaintsFiled')[0]).toMatchObject({ text: 'The food came late' })
      for (const secret of ['rider-1', 'Nikos', 'Pappas', 'A road was closed', ...ADMIN, ...SECRETS_OF_LOGINS]) {
        expect(text(copy)).not.toContain(secret)
      }
    })

    // Spec 0110: the restaurant's own data copy includes waivedAt on its charges, without the reason or admin name.
    test('Spec 0110: includes waivedAt on waived charges in the restaurant data copy, never waiveReason or waivedByLabel', async () => {
      const db = world()
      const waivedAt = at('2026-11-05')
      db.partnerCharge = [
        {
          partnerId: 'partner-1',
          createdAt: at('2026-11-03'),
          amount: 420,
          currencyCode: 'EUR',
          reason: 'CANCELLATION',
          invoicedAt: null,
          deliveryId: 'd-1',
          waivedAt,
          waivedCause: 'ADMIN',
          waivedByUserId: 'admin-1',
          waivedByLabel: 'Secret Admin Name',
          waiveReason: 'Secret Waive Reason',
        },
      ]
      const waivedCopy = await new DataCopyRepository(standIn(db)).restaurantCopy('partner-1')
      expect(rowsOf(waivedCopy, 'charges')).toEqual([
        expect.objectContaining({ amount: 420, currency: 'EUR', reason: 'CANCELLATION', waived: waivedAt }),
      ])
      const rendered = text(waivedCopy)
      expect(rendered).not.toContain('Secret Waive Reason')
      expect(rendered).not.toContain('Secret Admin Name')
    })
  })

  describe('row 295: true pay, accept dates, photos, SOS order, product reports, flags and no other people', () => {
    test('clause (a): delivery total includes tips when delivered, is 0 when cancelled/failed/ongoing, and pay rows match countedCents', async () => {
      const db = world()
      db.delivery = [
        // Delivered with tips: total = totalCompensation + tips
        delivery('d-delivered', {
          status: EnumDeliveryStatus.DROPPED_OFF,
          totalCompensation: 420,
          tips: 80,
          createdAt: new Date('2026-11-01T10:00:00Z'),
        }),
        // Delivered with null totalCompensation and tips: falls back to 0 + tips
        delivery('d-null-comp', {
          status: EnumDeliveryStatus.DROPPED_OFF,
          totalCompensation: null,
          tips: 50,
          createdAt: new Date('2026-11-02T10:00:00Z'),
        }),
        // Cancelled: must count 0 even though pay/tips/totalCompensation are stored on the row
        delivery('d-canceled', {
          status: EnumDeliveryStatus.CANCELED,
          pay: 350,
          tips: 100,
          totalCompensation: 350,
          createdAt: new Date('2026-11-03T10:00:00Z'),
        }),
        // Failed: must count 0
        delivery('d-failed', {
          status: EnumDeliveryStatus.FAILED,
          pay: 300,
          tips: 40,
          totalCompensation: 300,
          createdAt: new Date('2026-11-04T10:00:00Z'),
        }),
        // Ongoing (not delivered yet): must count 0
        delivery('d-ongoing', {
          status: EnumDeliveryStatus.PICKED_UP,
          pay: 310,
          tips: 20,
          totalCompensation: 310,
          createdAt: new Date('2026-11-05T10:00:00Z'),
        }),
      ]
      const unsettledComp = {
        courierId: 'rider-1',
        deliveryId: 'd-canceled',
        createdAt: new Date('2026-11-03T11:00:00Z'),
        amount: 225,
        currencyCode: 'EUR',
        reason: EnumCourierCompensationReason.CANCELLATION,
        policy: 'PARTIAL',
        settledAt: null,
      }
      const settledComp = {
        courierId: 'rider-1',
        deliveryId: 'd-delivered',
        createdAt: new Date('2026-11-01T10:15:00Z'),
        amount: 150,
        currencyCode: 'EUR',
        reason: EnumCourierCompensationReason.REASSIGNMENT,
        policy: null,
        settledAt: new Date('2026-11-01T10:30:00Z'),
      }
      db.courierCompensation = [unsettledComp, settledComp]

      const copy = await new DataCopyRepository(standIn(db)).riderCopy('rider-1')
      const deliveries = rowsOf(copy, 'deliveries')
      expect(deliveries.map((d) => [d.status, d.total])).toEqual([
        [EnumDeliveryStatus.DROPPED_OFF, 500],
        [EnumDeliveryStatus.DROPPED_OFF, 50],
        [EnumDeliveryStatus.CANCELED, 0],
        [EnumDeliveryStatus.FAILED, 0],
        [EnumDeliveryStatus.PICKED_UP, 0],
      ])

      const payRows = rowsOf(copy, 'pay')
      // Ordered by createdAt ascending (Nov 1 settled row first, Nov 3 unsettled row second); both match countedCents.
      expect(payRows[0]).toMatchObject({ amount: 150, counted: countedCents(settledComp) })
      expect(payRows[0]?.counted).toBe(0)
      expect(payRows[1]).toMatchObject({ amount: 225, counted: countedCents(unsettledComp) })
      expect(payRows[1]?.counted).toBe(225)
    })

    test('clause (a): accepted date links deliveries and pay rows to successful ACCEPTED events and leaves null when none exist', async () => {
      const db = world()
      db.delivery = [
        delivery('d-cross-month', {
          status: EnumDeliveryStatus.DROPPED_OFF,
          createdAt: new Date('2026-10-31T20:00:00Z'),
          totalCompensation: 400,
          tips: 0,
        }),
        delivery('d-reaccepted', {
          status: EnumDeliveryStatus.DROPPED_OFF,
          createdAt: new Date('2026-11-05T10:00:00Z'),
          totalCompensation: 300,
          tips: 0,
        }),
        delivery('d-no-accept', {
          status: EnumDeliveryStatus.DROPPED_OFF,
          createdAt: new Date('2026-11-10T10:00:00Z'),
          totalCompensation: 250,
          tips: 50,
        }),
      ]
      const firstAccept = new Date('2026-11-05T10:05:00Z')
      const secondAccept = new Date('2026-11-05T11:05:00Z')
      const crossAccept = new Date('2026-10-31T21:40:00Z')
      db.deliveryEvent = [
        // Stored out of order on purpose to verify orderBy createdAt asc.
        {
          id: 'ev-reacc-2',
          deliveryId: 'd-reaccepted',
          courierId: 'rider-1',
          type: EnumDeliveryEventType.ACCEPTED,
          transitionSuccessful: true,
          occurredAt: secondAccept,
          createdAt: new Date('2026-11-05T11:05:01Z'),
        },
        {
          id: 'ev-reacc-1',
          deliveryId: 'd-reaccepted',
          courierId: 'rider-1',
          type: EnumDeliveryEventType.ACCEPTED,
          transitionSuccessful: true,
          occurredAt: firstAccept,
          createdAt: new Date('2026-11-05T10:05:01Z'),
        },
        // Failed accept transition must be ignored.
        {
          id: 'ev-cross-fail',
          deliveryId: 'd-cross-month',
          courierId: 'rider-1',
          type: EnumDeliveryEventType.ACCEPTED,
          transitionSuccessful: false,
          occurredAt: new Date('2026-11-02T09:00:00Z'),
          createdAt: new Date('2026-11-02T09:00:00Z'),
        },
        // Another rider's accept must be ignored.
        {
          id: 'ev-cross-other',
          deliveryId: 'd-cross-month',
          courierId: 'rider-2',
          type: EnumDeliveryEventType.ACCEPTED,
          transitionSuccessful: true,
          occurredAt: new Date('2026-11-02T10:00:00Z'),
          createdAt: new Date('2026-11-02T10:00:00Z'),
        },
        {
          id: 'ev-cross-1',
          deliveryId: 'd-cross-month',
          courierId: 'rider-1',
          type: EnumDeliveryEventType.ACCEPTED,
          transitionSuccessful: true,
          occurredAt: crossAccept,
          createdAt: new Date('2026-10-31T21:40:01Z'),
        },
      ]
      db.courierCompensation = [
        // Written BEFORE firstAccept: must fall back to the delivery's first accept (as Earnings does), never null.
        {
          courierId: 'rider-1',
          deliveryId: 'd-reaccepted',
          createdAt: new Date('2026-11-05T10:02:00Z'),
          amount: 60,
          currencyCode: 'EUR',
          reason: EnumCourierCompensationReason.REVIEW,
          policy: null,
          settledAt: null,
        },
        // Written between firstAccept and secondAccept: must link to firstAccept (as Earnings does).
        {
          courierId: 'rider-1',
          deliveryId: 'd-reaccepted',
          createdAt: new Date('2026-11-05T10:30:00Z'),
          amount: 100,
          currencyCode: 'EUR',
          reason: EnumCourierCompensationReason.REASSIGNMENT,
          policy: null,
          settledAt: null,
        },
        // Written after secondAccept: must link to secondAccept.
        {
          courierId: 'rider-1',
          deliveryId: 'd-reaccepted',
          createdAt: new Date('2026-11-05T11:30:00Z'),
          amount: 75,
          currencyCode: 'EUR',
          reason: EnumCourierCompensationReason.WAITING,
          policy: null,
          settledAt: null,
        },
        // Delivery with no accept on record: accepted is null.
        {
          courierId: 'rider-1',
          deliveryId: 'd-no-accept',
          createdAt: new Date('2026-11-10T12:00:00Z'),
          amount: 50,
          currencyCode: 'EUR',
          reason: EnumCourierCompensationReason.REVIEW,
          policy: null,
          settledAt: null,
        },
      ]

      const copy = await new DataCopyRepository(standIn(db)).riderCopy('rider-1')
      const deliveries = rowsOf(copy, 'deliveries')
      expect(deliveries.map((d) => d.accepted)).toEqual([crossAccept, secondAccept, null])
      // The delivery with no accept still carries its full total.
      expect(deliveries[2]?.total).toBe(300)

      const payRows = rowsOf(copy, 'pay')
      expect(payRows.map((p) => p.accepted)).toEqual([firstAccept, firstAccept, secondAccept, null])
    })

    test('clause (a): two accepts stored in the same moment are ordered by id ascending, as Earnings does', async () => {
      const db = world()
      const sameMoment = new Date('2026-11-05T10:05:00.000Z')
      const earlierIdOccurredAt = new Date('2026-10-31T21:30:00.000Z')
      const laterIdOccurredAt = new Date('2026-11-01T08:00:00.000Z')
      db.delivery = [
        delivery('d-same-moment', {
          status: EnumDeliveryStatus.DROPPED_OFF,
          createdAt: new Date('2026-10-31T21:00:00.000Z'),
          totalCompensation: 400,
          tips: 0,
        }),
      ]
      // Stored in reverse id order with identical createdAt so missing `{ id: 'asc' }` leaves ev-a last.
      db.deliveryEvent = [
        {
          id: 'ev-b',
          deliveryId: 'd-same-moment',
          courierId: 'rider-1',
          type: EnumDeliveryEventType.ACCEPTED,
          transitionSuccessful: true,
          occurredAt: laterIdOccurredAt,
          createdAt: sameMoment,
        },
        {
          id: 'ev-a',
          deliveryId: 'd-same-moment',
          courierId: 'rider-1',
          type: EnumDeliveryEventType.ACCEPTED,
          transitionSuccessful: true,
          occurredAt: earlierIdOccurredAt,
          createdAt: sameMoment,
        },
      ]
      db.courierCompensation = [
        // Written before the same-moment accepts: falls back to the first accept by id (ev-a).
        {
          courierId: 'rider-1',
          deliveryId: 'd-same-moment',
          createdAt: new Date('2026-11-05T10:00:00.000Z'),
          amount: 50,
          currencyCode: 'EUR',
          reason: EnumCourierCompensationReason.REVIEW,
          policy: null,
          settledAt: null,
        },
        // Written at the same moment: links to the last accept by id (ev-b).
        {
          courierId: 'rider-1',
          deliveryId: 'd-same-moment',
          createdAt: sameMoment,
          amount: 80,
          currencyCode: 'EUR',
          reason: EnumCourierCompensationReason.WAITING,
          policy: null,
          settledAt: null,
        },
      ]

      const copy = await new DataCopyRepository(standIn(db)).riderCopy('rider-1')
      // After sorting by [createdAt asc, id asc], ev-a is first and ev-b is last.
      expect(rowsOf(copy, 'deliveries')[0]?.accepted).toEqual(laterIdOccurredAt)
      expect(rowsOf(copy, 'pay').map((p) => p.accepted)).toEqual([earlierIdOccurredAt, laterIdOccurredAt])
    })

    test('clause (b): complaints record photoHeld true/false and never leak photoKey in rider or customer copies', async () => {
      const db = world()
      const secretKeyRider = 'complaints/secret-rider-photo-key-991.jpg'
      const secretKeyCustomer = 'complaints/secret-customer-photo-key-992.jpg'
      db.complaint = [
        {
          createdAt: at('2026-11-06'),
          deliveryId: 'd-1',
          about: 'RIDER',
          filerCourierId: 'rider-2',
          filerPartnerId: null,
          aboutCourierId: 'rider-1',
          category: 'OTHER',
          text: 'Complaint with photo',
          riderReply: null,
          finding: null,
          outcome: null,
          decidedAt: null,
          withdrawnReason: null,
          photoKey: secretKeyRider,
        },
        {
          createdAt: at('2026-11-07'),
          deliveryId: 'd-1',
          about: 'CUSTOMER',
          filerCourierId: 'rider-1',
          filerPartnerId: null,
          aboutCourierId: null,
          category: 'RUDE',
          text: 'Customer complaint with photo',
          riderReply: null,
          finding: 'UPHELD',
          outcome: 'Warned',
          decidedAt: at('2026-11-08'),
          withdrawnReason: null,
          photoKey: secretKeyCustomer,
        },
        {
          createdAt: at('2026-11-09'),
          deliveryId: 'd-2',
          about: 'CUSTOMER',
          filerCourierId: 'rider-1',
          filerPartnerId: null,
          aboutCourierId: null,
          category: 'OTHER',
          text: 'Customer complaint without photo',
          riderReply: null,
          finding: null,
          outcome: null,
          decidedAt: null,
          withdrawnReason: null,
          photoKey: null,
        },
      ]

      const repo = new DataCopyRepository(standIn(db))
      const rider = await repo.riderCopy('rider-1')
      const customer = await repo.customerCopy({ deliveryIds: ['d-1', 'd-2'], quoteIds: [], savedCustomerIds: [] })

      expect(rowsOf(rider, 'complaints').map((c) => [c.text, c.photoHeld])).toEqual([
        ['Complaint with photo', true],
        ['Customer complaint with photo', true],
        ['Customer complaint without photo', false],
      ])
      expect(rowsOf(customer, 'complaintsAboutThem').map((c) => [c.text, c.photoHeld])).toEqual([
        ['Customer complaint with photo', true],
        ['Customer complaint without photo', false],
      ])
      for (const secret of [secretKeyRider, secretKeyCustomer, 'photoKey']) {
        expect(text(rider)).not.toContain(secret)
        expect(text(customer)).not.toContain(secret)
      }
    })

    test('clause (d): SOS positions carry recordedAt time and come oldest first even when stored out of order', async () => {
      const db = world()
      const t1 = new Date('2026-11-12T10:01:00.000Z')
      const t2 = new Date('2026-11-12T10:03:00.000Z')
      const t3 = new Date('2026-11-12T10:05:00.000Z')
      db.sosIncident = [
        {
          courierId: 'rider-1',
          startedAt: new Date('2026-11-12T10:00:00.000Z'),
          safeAt: new Date('2026-11-12T10:06:00.000Z'),
          closedAt: new Date('2026-11-12T10:10:00.000Z'),
          outcome: 'RIDER_SAFE',
          note: 'Flat tyre on ring road',
          // Deliberately stored newest/middle/oldest to verify orderBy recordedAt asc is requested.
          points: [
            { recordedAt: t3, latitude: 39.363, longitude: 22.943, accuracyMetres: 15 },
            { recordedAt: t1, latitude: 39.361, longitude: 22.941, accuracyMetres: 8 },
            { recordedAt: t2, latitude: 39.362, longitude: 22.942, accuracyMetres: 12 },
          ],
        },
      ]

      const copy = await new DataCopyRepository(standIn(db)).riderCopy('rider-1')
      const sos = rowsOf(copy, 'sos')
      expect(sos).toHaveLength(1)
      expect(sos[0]?.pointsHeld).toBe(3)
      const parsed = JSON.parse(String(sos[0]?.points))
      expect(parsed).toEqual([
        [t1.toISOString(), 39.361, 22.941, 8],
        [t2.toISOString(), 39.362, 22.942, 12],
        [t3.toISOString(), 39.363, 22.943, 15],
      ])
    })

    test('clause (f): product reports appear in rider and restaurant copies (each own only) and rider sees own address note flags without note author', async () => {
      const db = world()
      db.productReport = [
        {
          createdAt: at('2026-11-11'),
          kind: EnumProductReportKind.MISSING_ITEM,
          source: EnumProductReportSource.COURIER,
          reporterUserId: 'user-rider-1',
          resolvedByUserId: 'planted-admin-pr-1',
          itemName: 'Greek salad',
          note: 'Missing from sealed bag',
          resolvedAt: at('2026-11-12'),
          resolution: 'Restaurant refunded customer',
          delivery: { partnerId: 'partner-1' },
        },
        {
          // An ADMIN product report filed by the SAME user (dual-role rider/admin): must stay out of rider-1's copy.
          createdAt: at('2026-11-12'),
          kind: EnumProductReportKind.WRONG_ITEM,
          source: EnumProductReportSource.ADMIN,
          reporterUserId: 'user-rider-1',
          resolvedByUserId: 'planted-admin-pr-admin',
          itemName: 'Admin role filed item',
          note: 'Filed while acting as admin',
          resolvedAt: null,
          resolution: null,
          delivery: { partnerId: 'partner-1' },
        },
        {
          // Another rider's report: must stay out of rider-1 AND partner-1 copies.
          createdAt: at('2026-11-13'),
          kind: EnumProductReportKind.WRONG_ITEM,
          source: EnumProductReportSource.COURIER,
          reporterUserId: 'user-rider-2',
          resolvedByUserId: 'planted-admin-pr-2',
          itemName: 'Other rider item',
          note: 'Kostas reported this',
          resolvedAt: null,
          resolution: null,
          delivery: { partnerId: 'partner-1' },
        },
        {
          // Partner-1's own report: in partner-1 copy, never in rider-1 copy.
          createdAt: at('2026-11-14'),
          kind: EnumProductReportKind.WRONG_ITEM,
          source: EnumProductReportSource.PARTNER,
          reporterUserId: 'user-partner-1',
          resolvedByUserId: 'planted-admin-pr-3',
          itemName: 'Pita gyros',
          note: 'Sent pork instead of chicken',
          resolvedAt: at('2026-11-15'),
          resolution: 'Replacement sent',
          delivery: { partnerId: 'partner-1' },
        },
        {
          // Another restaurant's report: must stay out of partner-1 copy.
          createdAt: at('2026-11-16'),
          kind: EnumProductReportKind.MISSING_ITEM,
          source: EnumProductReportSource.PARTNER,
          reporterUserId: 'user-partner-2',
          resolvedByUserId: 'planted-admin-pr-4',
          itemName: 'Other restaurant item',
          note: 'Other shop note',
          resolvedAt: null,
          resolution: null,
          delivery: { partnerId: 'partner-2' },
        },
      ]
      db.locationNoteFlag = [
        {
          createdAt: at('2026-11-17'),
          courierId: 'rider-1',
          reason: 'Old building demolished',
          locationNoteId: 'note-by-other',
          locationNote: {
            id: 'note-by-other',
            courierId: 'planted-note-author-id',
            note: 'Author private text that does not belong to flagger',
            courier: { firstName: 'PlantedNoteAuthorName' },
          },
        },
        {
          createdAt: at('2026-11-18'),
          courierId: 'rider-2',
          reason: 'Other rider flag reason',
          locationNoteId: 'note-1',
          locationNote: { id: 'note-1', courierId: 'rider-1', note: 'Gate code' },
        },
      ]

      const repo = new DataCopyRepository(standIn(db))
      const rider = await repo.riderCopy('rider-1')
      const restaurant = await repo.restaurantCopy('partner-1')

      // Rider gets only their own COURIER product report.
      expect(rowsOf(rider, 'productReports')).toEqual([
        {
          date: at('2026-11-11'),
          kind: EnumProductReportKind.MISSING_ITEM,
          item: 'Greek salad',
          note: 'Missing from sealed bag',
          answered: at('2026-11-12'),
          answer: 'Restaurant refunded customer',
        },
      ])
      expect(text(rider)).not.toContain('Admin role filed item')
      expect(text(rider)).not.toContain('Filed while acting as admin')
      expect(text(rider)).not.toContain('Other rider item')
      expect(text(rider)).not.toContain('Pita gyros')
      expect(text(rider)).not.toContain('planted-admin-pr-1')

      // Restaurant gets only its own PARTNER product report, never rider/admin reports on its deliveries or other shops.
      expect(rowsOf(restaurant, 'productReports')).toEqual([
        {
          date: at('2026-11-14'),
          kind: EnumProductReportKind.WRONG_ITEM,
          item: 'Pita gyros',
          note: 'Sent pork instead of chicken',
          answered: at('2026-11-15'),
          answer: 'Replacement sent',
        },
      ])
      expect(text(restaurant)).not.toContain('Admin role filed item')
      expect(text(restaurant)).not.toContain('Greek salad')
      expect(text(restaurant)).not.toContain('Other rider item')
      expect(text(restaurant)).not.toContain('Other restaurant item')
      expect(text(restaurant)).not.toContain('planted-admin-pr-3')

      // Rider gets only their own address note flags (date + reason), without the author or text of the flagged note.
      expect(rowsOf(rider, 'addressNoteFlags')).toEqual([
        { date: at('2026-11-17'), reason: 'Old building demolished' },
      ])
      for (const secret of [
        'planted-note-author-id',
        'PlantedNoteAuthorName',
        'Author private text',
        'Other rider flag reason',
      ]) {
        expect(text(rider)).not.toContain(secret)
      }
    })

    test('clause (g): hand-offer adminUserId, offer candidates, and every planted id of another person stay out of serialized copies', async () => {
      const db = world()
      const plantedAdminHandOffer = 'admin-hand-offer-777'
      const plantedAdminMixed = 'admin-mixed-offer-778'
      const plantedCandidateId = 'rider-candidate-888'
      const plantedCandidateName = 'Spyros Candidate'
      const plantedNoteAuthor = 'rider-note-author-999'
      const plantedPrAdmin = 'admin-pr-resolver-555'

      db.offerReason = [
        // Hand offer made by an admin: values only held adminUserId, so values becomes null.
        {
          courierId: 'rider-1',
          createdAt: at('2026-11-03'),
          kind: 'SINGLE',
          strategy: 'ADMIN',
          score: null,
          weights: null,
          values: { adminUserId: plantedAdminHandOffer },
          candidates: null,
        },
        // Automatic offer with real FAIRNESS matcher figures plus adminUserId + candidates: keeps own figures, drops admin & candidates.
        {
          courierId: 'rider-1',
          createdAt: at('2026-11-04'),
          kind: 'SINGLE',
          strategy: 'FAIRNESS',
          score: 0.91,
          weights: { roadTime: 50, earnings: 30, waiting: 20 },
          values: {
            roadSeconds: 420,
            roadEstimated: false,
            centsPerHour: 940,
            earningsAssumed: false,
            earningsEqual: false,
            waitingSeconds: 900,
            straightMetres: 1150,
            adminUserId: plantedAdminMixed,
          },
          candidates: [{ courierId: plantedCandidateId, name: plantedCandidateName, score: 0.72 }],
        },
      ]
      db.productReport = [
        {
          createdAt: at('2026-11-11'),
          kind: EnumProductReportKind.MISSING_ITEM,
          source: EnumProductReportSource.COURIER,
          reporterUserId: 'user-rider-1',
          resolvedByUserId: plantedPrAdmin,
          itemName: 'Cola',
          note: 'Missing',
          resolvedAt: at('2026-11-12'),
          resolution: 'Done',
          delivery: { partnerId: 'partner-1' },
        },
      ]
      db.locationNoteFlag = [
        {
          createdAt: at('2026-11-17'),
          courierId: 'rider-1',
          reason: 'Wrong gate',
          locationNoteId: 'note-x',
          locationNote: { courierId: plantedNoteAuthor, note: 'Secret author note' },
        },
      ]

      const rider = await new DataCopyRepository(standIn(db)).riderCopy('rider-1')
      const reasons = rowsOf(rider, 'offerReasons')
      expect(reasons[0]).toMatchObject({ strategy: 'ADMIN', values: null })
      expect(reasons[0]).not.toHaveProperty('score')
      expect(reasons[1]).toMatchObject({
        strategy: 'FAIRNESS',
        weights: JSON.stringify({ roadTime: 50, earnings: 30, waiting: 20 }),
        values: JSON.stringify({
          roadSeconds: 420,
          roadEstimated: false,
          centsPerHour: 940,
          earningsAssumed: false,
          earningsEqual: false,
          waitingSeconds: 900,
          straightMetres: 1150,
        }),
      })
      expect(reasons[1]).not.toHaveProperty('score')

      const serialized = text(rider)
      const forbidden = [
        '0.91',
        '"score"',
        'Score',
        'Βαθμολογία',
        plantedAdminHandOffer,
        plantedAdminMixed,
        'adminUserId',
        plantedCandidateId,
        plantedCandidateName,
        'candidates',
        plantedNoteAuthor,
        plantedPrAdmin,
        ...ADMIN,
        ...OTHER_RIDER,
        ...CUSTOMER,
        ...SECRETS_OF_LOGINS,
      ]
      for (const id of forbidden) {
        expect(serialized).not.toContain(id)
      }
    })

    test('clause (g): offer figures and weights follow whyYouFrom — score, other riders pay, scaled, zero/unlisted/add-on weights and unlisted keys stay out, while own figures and real weights stay', async () => {
      const db = world()
      // Planted unusual numbers so any leak into the serialized data copy is unmistakable.
      const assumedMeanPay = 17347
      const equalMeanPay = 28459
      const ownRiderPay = 1389

      db.offerReason = [
        // 1. FAIRNESS with earningsAssumed true, a 0 weight and an unlisted weight key:
        //    centsPerHour, score, zero weight and unlisted weight stay out; positive listed weights stay.
        {
          courierId: 'rider-1',
          createdAt: at('2026-11-01'),
          kind: 'SINGLE',
          strategy: 'FAIRNESS',
          score: 0.371,
          weights: { roadTime: 50, earnings: 30, waiting: 0, shift: 20, unlistedWeightKey: 77 },
          values: {
            roadSeconds: 480,
            roadEstimated: false,
            centsPerHour: assumedMeanPay,
            earningsAssumed: true,
            earningsEqual: false,
            waitingSeconds: 1320,
            straightMetres: 1200,
            scaled: { roadTime: 0.11, earnings: 0.987, waiting: 0.44 },
            unlistedFutureKey: 'unlisted-secret-42',
          },
          candidates: null,
        },
        // 2. FAIRNESS with earningsEqual true and ONLY zero/unlisted weights:
        //    centsPerHour and score stay out, and weights becomes null.
        {
          courierId: 'rider-1',
          createdAt: at('2026-11-02'),
          kind: 'SINGLE',
          strategy: 'FAIRNESS',
          score: 0.512,
          weights: { roadTime: 0, earnings: 0, secretWeightOnly: 45 },
          values: {
            roadSeconds: 360,
            roadEstimated: true,
            centsPerHour: equalMeanPay,
            earningsAssumed: false,
            earningsEqual: true,
            waitingSeconds: 600,
            straightMetres: 900,
            scaled: { roadTime: 0.22, earnings: 0, waiting: 0.777 },
          },
          candidates: null,
        },
        // 3. FAIRNESS with both flags false: rider's own centsPerHour and positive weights stay; score, scaled and unlisted stay out.
        {
          courierId: 'rider-1',
          createdAt: at('2026-11-03'),
          kind: 'SINGLE',
          strategy: 'FAIRNESS',
          score: 0.245,
          weights: { roadTime: 50, earnings: 30, waiting: 20 },
          values: {
            roadSeconds: 300,
            roadEstimated: false,
            centsPerHour: ownRiderPay,
            earningsAssumed: false,
            earningsEqual: false,
            waitingSeconds: 1800,
            straightMetres: 850,
            scaled: { roadTime: 0.05, earnings: 0.64, waiting: 0.31 },
            anotherUnlistedKey: 'unlisted-secret-99',
          },
          candidates: null,
        },
        // 4. ADD_ON offer with weights stored on the row:
        //    keeps only extraKm, extraMinutes and carryingFood; drops ALL weights (even positive ones), score, freeRiderFound, policy and unlisted keys.
        {
          courierId: 'rider-1',
          createdAt: at('2026-11-04'),
          kind: 'ADD_ON',
          strategy: 'FAIRNESS',
          score: 0.619,
          weights: { roadTime: 65, earnings: 35, unlistedAddOnWeight: 25 },
          values: {
            currentDeliveryId: 'd-1',
            extraKm: 1.4,
            extraMinutes: 4,
            carryingFood: true,
            roadSecondsToPickup: 185,
            policy: 'SHORTAGE_ONLY',
            freeRiderFound: true,
            unlistedAddOnKey: 'unlisted-addon-77',
          },
          candidates: null,
        },
        // 5. Unknown strategy: allow list knows no keys for it, so values becomes null.
        {
          courierId: 'rider-1',
          createdAt: at('2026-11-05'),
          kind: 'SINGLE',
          strategy: 'FUTURE_STRATEGY',
          score: null,
          weights: null,
          values: { roadSeconds: 200, secretFutureFigure: 99991 },
          candidates: null,
        },
      ]

      const rider = await new DataCopyRepository(standIn(db)).riderCopy('rider-1')
      const reasons = rowsOf(rider, 'offerReasons')
      expect(reasons).toHaveLength(5)
      for (const reason of reasons) {
        expect(reason).not.toHaveProperty('score')
      }

      // 1. earningsAssumed: true -> centsPerHour dropped, zero/unlisted weights dropped, real weights and own raw figures stay.
      expect(JSON.parse(String(reasons[0]?.weights))).toEqual({ roadTime: 50, earnings: 30, shift: 20 })
      expect(JSON.parse(String(reasons[0]?.values))).toEqual({
        roadSeconds: 480,
        roadEstimated: false,
        earningsAssumed: true,
        earningsEqual: false,
        waitingSeconds: 1320,
        straightMetres: 1200,
      })

      // 2. earningsEqual: true + only zero/unlisted weights -> centsPerHour dropped, weights becomes null.
      expect(reasons[1]?.weights).toBeNull()
      expect(JSON.parse(String(reasons[1]?.values))).toEqual({
        roadSeconds: 360,
        roadEstimated: true,
        earningsAssumed: false,
        earningsEqual: true,
        waitingSeconds: 600,
        straightMetres: 900,
      })

      // 3. Both false -> rider's own centsPerHour and real weights stay; score, scaled and unlisted keys stay out.
      expect(JSON.parse(String(reasons[2]?.weights))).toEqual({ roadTime: 50, earnings: 30, waiting: 20 })
      expect(JSON.parse(String(reasons[2]?.values))).toEqual({
        roadSeconds: 300,
        roadEstimated: false,
        centsPerHour: ownRiderPay,
        earningsAssumed: false,
        earningsEqual: false,
        waitingSeconds: 1800,
        straightMetres: 850,
      })

      // 4. ADD_ON -> any stored weights become null; only extraKm, extraMinutes, carryingFood stay.
      expect(reasons[3]?.weights).toBeNull()
      expect(JSON.parse(String(reasons[3]?.values))).toEqual({
        extraKm: 1.4,
        extraMinutes: 4,
        carryingFood: true,
      })

      // 5. Unknown strategy -> values and weights both null.
      expect(reasons[4]?.weights).toBeNull()
      expect(reasons[4]?.values).toBeNull()

      // Verify on the serialized JSON data file as a whole (unescaping nested JSON strings so key/value checks match).
      const serialized = text(rider).replace(/\\"/g, '"')
      expect(serialized).toContain(String(ownRiderPay))
      expect(serialized).toContain('"roadTime":50,"earnings":30,"shift":20')
      for (const forbidden of [
        '0.371',
        '0.512',
        '0.245',
        '0.619',
        '"score"',
        'Score',
        'Βαθμολογία',
        'unlistedWeightKey',
        'secretWeightOnly',
        'unlistedAddOnWeight',
        '"roadTime":65',
        '"waiting":0',
        String(assumedMeanPay),
        String(equalMeanPay),
        'scaled',
        '0.987',
        '0.777',
        'freeRiderFound',
        'SHORTAGE_ONLY',
        'roadSecondsToPickup',
        'unlistedFutureKey',
        'unlisted-secret-42',
        'anotherUnlistedKey',
        'unlisted-secret-99',
        'unlistedAddOnKey',
        'unlisted-addon-77',
        'secretFutureFigure',
        '99991',
      ]) {
        expect(serialized).not.toContain(forbidden)
      }
    })
  })

  describe('row 298: the jobs the rider accepted and no longer holds', () => {
    const when = (time: string) => new Date(`2026-11-12T${time}Z`)
    // One event as stored: the server received it a second after it happened. `id` follows the order they are written in.
    let written = 0
    const event = (
      deliveryId: string,
      type: EnumDeliveryEventType,
      courierId: string,
      time: string,
      extra: Row = {}
    ): Row => ({
      id: `ev-298-${String(++written).padStart(3, '0')}`,
      deliveryId,
      courierId,
      type,
      oldStatus: EnumDeliveryStatus.ACCEPTED,
      transitionSuccessful: true,
      occurredAt: when(time),
      createdAt: new Date(when(time).getTime() + 1000),
      ...extra,
    })
    const { ACCEPTED, HANDED_BACK, REMOVAL_APPROVED, REASSIGNED, RETURNED_TO_WAITING, WAIT_UNDISPATCHED, DROPPED_OFF } =
      EnumDeliveryEventType
    const copyOf = async (deliveries: Row[], events: Row[]) => {
      const db = world()
      db.delivery = deliveries
      db.deliveryEvent = events
      return new DataCopyRepository(standIn(db)).riderCopy('rider-1')
    }
    // A delivery now with another rider, who finished it.
    const lost = (id: string, extra: Row = {}): Row =>
      delivery(id, {
        courierId: 'rider-2',
        courier: { id: 'rider-2', firstName: 'Kostas', lastName: 'Rigas' },
        ...extra,
      })

    test('clause (a): every way a job ends is listed with its date, restaurant, area, accept, end and how, and nothing else', async () => {
      const place = (area: string | null, city: string | null = 'Volos') => ({
        formattedAddress: 'Iasonos 12, Volos 38221',
        area,
        city,
      })
      const copy = await copyOf(
        [
          lost('d-back', { createdAt: when('08:00:00'), dropoffLocation: place('Κέντρο') }),
          lost('d-removed', {
            createdAt: when('09:00:00'),
            pickupBusinessName: 'Grill House',
            dropoffLocation: place('Ανάληψη'),
          }),
          lost('d-moved', { createdAt: when('10:00:00'), dropoffLocation: place('Νέα Ιωνία') }),
          // No restaurant name typed on the order and no area: the pickup name and the city, as under Deliveries.
          lost('d-taken', {
            createdAt: when('11:00:00'),
            pickupBusinessName: null,
            pickupName: 'Souvlaki Bar',
            dropoffLocation: place(null),
          }),
          // Nobody has these two.
          delivery('d-stopped', {
            createdAt: when('12:00:00'),
            courierId: null,
            courier: null,
            status: 'ASSIGNING_COURIER',
          }),
          delivery('d-waited', { createdAt: when('13:00:00'), courierId: null, courier: null, dropoffLocation: null }),
        ],
        [
          event('d-back', ACCEPTED, 'rider-1', '08:05:00'),
          event('d-back', HANDED_BACK, 'rider-1', '08:15:00'),
          event('d-back', ACCEPTED, 'rider-2', '08:20:00'),
          event('d-back', DROPPED_OFF, 'rider-2', '08:50:00'),
          event('d-removed', ACCEPTED, 'rider-1', '09:05:00'),
          event('d-removed', REMOVAL_APPROVED, 'rider-1', '09:16:00'),
          event('d-moved', ACCEPTED, 'rider-1', '10:05:00'),
          event('d-moved', REASSIGNED, 'rider-1', '10:17:00'),
          event('d-moved', ACCEPTED, 'rider-2', '10:30:00'),
          event('d-taken', ACCEPTED, 'rider-1', '11:05:00'),
          event('d-taken', ACCEPTED, 'rider-2', '11:18:00'),
          event('d-taken', DROPPED_OFF, 'rider-2', '11:40:00'),
          event('d-stopped', ACCEPTED, 'rider-1', '12:05:00'),
          event('d-stopped', RETURNED_TO_WAITING, 'rider-1', '12:19:00'),
          event('d-waited', ACCEPTED, 'rider-1', '13:05:00'),
          event('d-waited', WAIT_UNDISPATCHED, 'rider-1', '13:20:00'),
        ]
      )
      // toEqual on whole rows: a seventh field fails here.
      expect(rowsOf(copy, 'jobsNotHeld')).toEqual([
        {
          date: when('08:00:00'),
          restaurant: 'Nosh',
          area: 'Κέντρο',
          accepted: when('08:05:00'),
          ended: when('08:15:00'),
          howEnded: 'HANDED_BACK',
        },
        {
          date: when('09:00:00'),
          restaurant: 'Grill House',
          area: 'Ανάληψη',
          accepted: when('09:05:00'),
          ended: when('09:16:00'),
          howEnded: 'REMOVED',
        },
        {
          date: when('10:00:00'),
          restaurant: 'Nosh',
          area: 'Νέα Ιωνία',
          accepted: when('10:05:00'),
          ended: when('10:17:00'),
          howEnded: 'REASSIGNED',
        },
        {
          date: when('11:00:00'),
          restaurant: 'Souvlaki Bar',
          area: 'Volos',
          accepted: when('11:05:00'),
          ended: when('11:18:00'),
          howEnded: 'REASSIGNED',
        },
        {
          date: when('12:00:00'),
          restaurant: 'Nosh',
          area: 'Άγιος Κωνσταντίνος',
          accepted: when('12:05:00'),
          ended: when('12:19:00'),
          howEnded: 'BACK_TO_WAITING',
        },
        {
          date: when('13:00:00'),
          restaurant: 'Nosh',
          area: null,
          accepted: when('13:05:00'),
          ended: when('13:20:00'),
          howEnded: 'BACK_TO_WAITING',
        },
      ])
      for (const row of rowsOf(copy, 'jobsNotHeld')) {
        expect(Object.keys(row).sort()).toEqual(['accepted', 'area', 'date', 'ended', 'howEnded', 'restaurant'])
      }
      // None of them is a delivery the rider holds.
      expect(rowsOf(copy, 'deliveries')).toEqual([])
      for (const secret of [...CUSTOMER, ...OTHER_RIDER]) expect(text(copy)).not.toContain(secret)
    })

    test('clause (d): what the rider was paid for such a job stays under Pay, and the job itself has no pay', async () => {
      const db = world()
      db.delivery = [lost('d-paid')]
      db.deliveryEvent = [
        event('d-paid', ACCEPTED, 'rider-1', '08:05:00'),
        event('d-paid', REASSIGNED, 'rider-1', '08:15:00'),
        event('d-paid', ACCEPTED, 'rider-2', '08:20:00'),
        event('d-paid', DROPPED_OFF, 'rider-2', '08:50:00'),
      ]
      const payout = (courierId: string, amount: number): Row => ({
        courierId,
        deliveryId: 'd-paid',
        createdAt: when('08:16:00'),
        amount,
        currencyCode: 'EUR',
        reason: EnumCourierCompensationReason.REASSIGNMENT,
        policy: 'FULL_COMPENSATION',
        settledAt: null,
      })
      db.courierCompensation = [payout('rider-1', 263), payout('rider-2', 7431)]
      const copy = await new DataCopyRepository(standIn(db)).riderCopy('rider-1')
      expect(rowsOf(copy, 'pay')).toEqual([
        {
          date: when('08:16:00'),
          amount: 263,
          currency: 'EUR',
          reason: 'REASSIGNMENT',
          policy: 'FULL_COMPENSATION',
          settled: null,
          counted: 263,
          accepted: when('08:05:00'),
        },
      ])
      const jobs = rowsOf(copy, 'jobsNotHeld')
      expect(jobs).toHaveLength(1)
      // No number at all on the job: no pay, tips, total or amount under any name.
      expect(Object.values(jobs[0] ?? {}).filter((value) => typeof value === 'number')).toEqual([])
      expect(text(copy)).not.toContain('7431')
    })

    test('clause (e): a job taken again and lost again is listed once, with the last accept and the last ending', async () => {
      const copy = await copyOf(
        [lost('d-twice', { createdAt: when('08:00:00') }), lost('d-once', { createdAt: when('08:30:00') })],
        [
          event('d-twice', ACCEPTED, 'rider-1', '08:05:00'),
          event('d-twice', HANDED_BACK, 'rider-1', '08:15:00'),
          // Another job in between, so the last one is not found by its place in the list.
          event('d-once', ACCEPTED, 'rider-1', '08:35:00'),
          event('d-once', HANDED_BACK, 'rider-1', '08:45:00'),
          event('d-twice', ACCEPTED, 'rider-1', '09:05:00'),
          event('d-twice', REMOVAL_APPROVED, 'rider-1', '09:25:00'),
        ]
      )
      const jobs = rowsOf(copy, 'jobsNotHeld')
      expect(jobs).toHaveLength(2)
      expect(jobs.filter((job) => (job.date as Date).getTime() === when('08:00:00').getTime())).toEqual([
        expect.objectContaining({ accepted: when('09:05:00'), ended: when('09:25:00'), howEnded: 'REMOVED' }),
      ])
      expect(jobs).toContainEqual(
        expect.objectContaining({ accepted: when('08:35:00'), ended: when('08:45:00'), howEnded: 'HANDED_BACK' })
      )
    })

    test('clause (e): a job taken again and held now is under Deliveries only', async () => {
      const copy = await copyOf(
        [delivery('d-again', { createdAt: when('08:00:00'), status: 'PICKED_UP' })],
        [
          event('d-again', ACCEPTED, 'rider-1', '08:05:00'),
          event('d-again', HANDED_BACK, 'rider-1', '08:15:00'),
          event('d-again', ACCEPTED, 'rider-1', '09:05:00'),
          event('d-again', EnumDeliveryEventType.PICKED_UP, 'rider-1', '09:25:00'),
        ]
      )
      expect(rowsOf(copy, 'jobsNotHeld')).toEqual([])
      expect(rowsOf(copy, 'deliveries')).toEqual([
        expect.objectContaining({ date: when('08:00:00'), status: 'PICKED_UP', accepted: when('09:05:00') }),
      ])
    })

    test("clause (f): a held delivery, a delivered one, a failed accept and another rider's accept are not listed", async () => {
      const copy = await copyOf(
        [
          delivery('d-held', { status: 'DISPATCHED' }),
          delivery('d-done'),
          lost('d-failed-accept'),
          lost('d-of-the-other'),
          // The one that is listed, so an empty section can't pass.
          lost('d-back', { createdAt: when('08:00:00') }),
        ],
        [
          event('d-held', ACCEPTED, 'rider-1', '07:05:00'),
          event('d-done', ACCEPTED, 'rider-1', '07:10:00'),
          event('d-done', DROPPED_OFF, 'rider-1', '07:40:00'),
          event('d-failed-accept', ACCEPTED, 'rider-1', '07:45:00', { transitionSuccessful: false }),
          event('d-failed-accept', ACCEPTED, 'rider-2', '07:46:00'),
          event('d-of-the-other', ACCEPTED, 'rider-2', '07:50:00'),
          event('d-of-the-other', HANDED_BACK, 'rider-2', '07:55:00'),
          event('d-back', ACCEPTED, 'rider-1', '08:05:00'),
          event('d-back', HANDED_BACK, 'rider-1', '08:15:00'),
          event('d-back', ACCEPTED, 'rider-2', '08:20:00'),
        ]
      )
      expect(rowsOf(copy, 'jobsNotHeld').map((job) => job.accepted)).toEqual([when('08:05:00')])
      expect(rowsOf(copy, 'deliveries')).toHaveLength(2)
    })

    test('clause (f): an ending or a second accept that failed changes nothing', async () => {
      const copy = await copyOf(
        [lost('d-failed-end'), lost('d-failed-again')],
        [
          event('d-failed-end', ACCEPTED, 'rider-1', '08:05:00'),
          event('d-failed-end', HANDED_BACK, 'rider-1', '08:10:00', { transitionSuccessful: false }),
          event('d-failed-end', REMOVAL_APPROVED, 'rider-1', '08:20:00'),
          event('d-failed-again', ACCEPTED, 'rider-1', '09:05:00'),
          event('d-failed-again', HANDED_BACK, 'rider-1', '09:10:00'),
          event('d-failed-again', ACCEPTED, 'rider-1', '09:30:00', { transitionSuccessful: false }),
        ]
      )
      expect(rowsOf(copy, 'jobsNotHeld')).toEqual([
        expect.objectContaining({ accepted: when('08:05:00'), ended: when('08:20:00'), howEnded: 'REMOVED' }),
        expect.objectContaining({ accepted: when('09:05:00'), ended: when('09:10:00'), howEnded: 'HANDED_BACK' }),
      ])
    })

    test("clause (f): with no ending of theirs on record the time is left out: the order's last event is someone else's", async () => {
      const copy = await copyOf(
        [lost('d-no-end'), lost('d-no-end-delivered')],
        [
          event('d-no-end', ACCEPTED, 'rider-1', '08:05:00'),
          event('d-no-end', EnumDeliveryEventType.PICKED_UP, 'rider-2', '19:47:13'),
          // Its only later event is the other rider's drop off.
          event('d-no-end-delivered', ACCEPTED, 'rider-1', '09:05:00'),
          event('d-no-end-delivered', DROPPED_OFF, 'rider-2', '20:53:29'),
        ]
      )
      expect(rowsOf(copy, 'jobsNotHeld')).toEqual([
        expect.objectContaining({ accepted: when('08:05:00'), ended: null, howEnded: 'ENDED' }),
        expect.objectContaining({ accepted: when('09:05:00'), ended: null, howEnded: 'ENDED' }),
      ])
      expect(text(copy)).not.toContain('19:47')
      expect(text(copy)).not.toContain('20:53')
    })

    test("clause (f): the rider's own accept is the last event of an order no longer theirs: ended, with no time", async () => {
      // Row 299: Earnings also says ENDED for this job, and the copy leaves out the end time.
      const copy = await copyOf(
        [delivery('d-accept-only', { courierId: null, courier: null, status: 'CANCELED' })],
        [event('d-accept-only', ACCEPTED, 'rider-1', '08:05:00')]
      )
      expect(
        rowsOf(copy, 'jobsNotHeld').map(({ accepted, ended, howEnded }) => ({ accepted, ended, howEnded }))
      ).toEqual([{ accepted: when('08:05:00'), ended: null, howEnded: 'ENDED' }])
    })

    test('row 299: a job another rider finished with no end of this rider on record reads ENDED with no time, never delivered', async () => {
      const copy = await copyOf(
        [lost('d-other-finished', { status: EnumDeliveryStatus.DROPPED_OFF })],
        [
          event('d-other-finished', ACCEPTED, 'rider-1', '08:05:00'),
          event('d-other-finished', DROPPED_OFF, 'rider-2', '08:40:00'),
        ]
      )
      const rows = rowsOf(copy, 'jobsNotHeld')
      expect(rows).toEqual([
        expect.objectContaining({ accepted: when('08:05:00'), ended: null, howEnded: 'ENDED' }),
      ])
      expect(rows[0]!.howEnded).not.toBe('DELIVERED')
      expect(rows[0]!.howEnded).not.toBe('DROPPED_OFF')
      expect(rowsOf(copy, 'deliveries')).toEqual([])
    })

    test('a split leg and a stack: each delivery is listed once, in the right section', async () => {
      const leg = (legNumber: number) => ({ orderReference: 'N-2000', legNumber, legCount: 2 })
      const copy = await copyOf(
        [
          // Two legs of one order: the first handed back, the second still with the rider.
          lost('d-leg-1', { createdAt: when('08:00:00'), ...leg(1) }),
          delivery('d-leg-2', { createdAt: when('08:00:01'), ...leg(2) }),
          // A stack of three taken with one tap: two lost, one kept.
          lost('d-stack-1', { createdAt: when('09:00:01') }),
          lost('d-stack-2', { createdAt: when('09:00:02') }),
          delivery('d-stack-3', { createdAt: when('09:00:03') }),
        ],
        [
          event('d-leg-1', ACCEPTED, 'rider-1', '08:05:00'),
          event('d-leg-2', ACCEPTED, 'rider-1', '08:05:00'),
          event('d-leg-1', HANDED_BACK, 'rider-1', '08:10:00'),
          event('d-stack-1', ACCEPTED, 'rider-1', '09:05:00'),
          event('d-stack-2', ACCEPTED, 'rider-1', '09:05:00'),
          event('d-stack-3', ACCEPTED, 'rider-1', '09:05:00'),
          event('d-stack-1', HANDED_BACK, 'rider-1', '09:10:00'),
          event('d-stack-2', REMOVAL_APPROVED, 'rider-1', '09:15:00'),
        ]
      )
      expect(rowsOf(copy, 'jobsNotHeld').map(({ date, ended, howEnded }) => ({ date, ended, howEnded }))).toEqual([
        { date: when('08:00:00'), ended: when('08:10:00'), howEnded: 'HANDED_BACK' },
        { date: when('09:00:01'), ended: when('09:10:00'), howEnded: 'HANDED_BACK' },
        { date: when('09:00:02'), ended: when('09:15:00'), howEnded: 'REMOVED' },
      ])
      expect(rowsOf(copy, 'deliveries').map((row) => row.date)).toEqual([when('08:00:01'), when('09:00:03')])
    })
  })
})

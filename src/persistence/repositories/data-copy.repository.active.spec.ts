import { PrismaService } from 'src/services/prisma/prisma.service'
import { copyJson, DataCopy } from 'src/domains/privacy/data-copy'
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
type Args = { where?: Row; select?: Row }

function matches(row: Row, where: Row = {}): boolean {
  return Object.entries(where).every(([key, condition]) => {
    if (key === 'OR') return (condition as Row[]).some((part) => matches(row, part))
    if (condition !== null && typeof condition === 'object' && !(condition instanceof Date)) {
      const test = condition as { in?: unknown[]; is?: unknown }
      if ('in' in test) return (test.in ?? []).includes(row[key])
      if ('is' in test && test.is === null) return row[key] === null || row[key] === undefined
      throw new Error(`The stand in does not read ${key}: ${JSON.stringify(condition)}`)
    }
    if (!(key in row)) throw new Error(`The test row has no ${key}`)
    return row[key] === condition
  })
}

// Only the columns `select` names, relations read with their own `select`.
function project(row: unknown, select: Row | undefined): unknown {
  if (row === null || row === undefined) return null
  if (Array.isArray(row)) return row.map((one) => project(one, select))
  if (!select) return row
  return Object.fromEntries(
    Object.entries(select).map(([key, wanted]) => {
      const value = (row as Row)[key]
      if (wanted === true) return [key, value === undefined ? null : value]
      return [key, project(value, (wanted as { select?: Row }).select)]
    })
  )
}

function standIn(tables: Record<string, Row[]>): PrismaService {
  const delegate = (table: string) => {
    const rows = () => tables[table] ?? []
    const found = (args: Args) => rows().filter((row) => matches(row, args.where))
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
        kind: 'OFFERED',
        strategy: 'FAIRNESS',
        score: 0.8,
        weights: { distance: 1 },
        values: { distance: 1.2 },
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
      expect(rowsOf(copy, 'deliveries')[0]).toEqual({
        date: at('2026-11-03'),
        restaurant: 'Nosh',
        area: 'Άγιος Κωνσταντίνος',
        status: 'DROPPED_OFF',
        pay: 350,
        tips: 100,
        total: 450,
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

    test('offer reasons come without `candidates`', () => {
      expect(rowsOf(copy, 'offerReasons')[0]).not.toHaveProperty('candidates')
      expect(text(copy)).not.toContain('candidates')
    })

    test("pay rows come without `message`, which can hold another rider's id", () => {
      expect(rowsOf(copy, 'pay')[0]).toEqual({
        date: at('2026-11-05'),
        amount: 307,
        currency: 'EUR',
        reason: 'REASSIGNED',
        policy: 'FULL_COMPENSATION',
        settled: null,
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
  })
})

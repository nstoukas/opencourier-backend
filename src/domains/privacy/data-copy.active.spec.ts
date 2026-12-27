import { execFileSync } from 'child_process'
import {
  EnumComplaintAbout,
  EnumCourierCompensationReason,
  EnumCourierStatus,
  EnumCourierStatusChangeCause,
  EnumDeliveryEventType,
  EnumDeliveryStatus,
  EnumProductReportKind,
  EnumProductReportSource,
} from '@prisma/types'
import { INSTANCE_TIMEZONE } from 'src/constants'
import { dayjs } from 'src/core/utils/time'
import { formatMoney, STATEMENT_LABELS } from 'src/domains/statement/statement-labels'
import {
  buildWorkedShifts,
  CompensationRow,
  JobDeliveryRow,
  JobEventRow,
  StatusChangeRow,
  WorkedJob,
} from 'src/domains/time-worked/worked-shifts'
import { translate } from 'src/localization/translate'
import { DataCopyRepository } from 'src/persistence/repositories/data-copy.repository'
import { PrismaService } from 'src/services/prisma/prisma.service'
import { COPY_LABELS, copyCounts, copyJson, DataCopy } from './data-copy'
import { dataCopyPdf } from './data-copy-pdf'

// Row 295 & spec 0078 (AC-16): end-to-end checks on the real DataCopyRepository -> real dataCopyPdf / copyJson pipeline.
// Only Prisma is a stand-in; PDF text is read back out of the real PDF bytes with `pdftotext` (no PDFKit mock).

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
      if (row[key] !== null && typeof row[key] === 'object' && !(row[key] instanceof Date)) {
        return matches(row[key] as Row, condition as Row)
      }
      throw new Error(`Unsupported filter on ${key}: ${JSON.stringify(condition)}`)
    }
    if (!(key in row)) throw new Error(`Fixture row is missing column ${key}`)
    return row[key] === condition
  })
}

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

function project(row: unknown, select: Row | undefined): unknown {
  if (row === null || row === undefined) return null
  if (Array.isArray(row)) return row.map((one) => project(one, select))
  if (!select) return row
  return Object.fromEntries(
    Object.entries(select).map(([key, wanted]) => {
      const value = (row as Row)[key]
      if (wanted === true) return [key, value === undefined ? null : value]
      const spec = wanted as SelectSpec
      const ordered = Array.isArray(value)
        ? applyOrderBy(value as Row[], (spec as { orderBy?: OrderBy }).orderBy)
        : value
      return [key, project(ordered, (spec as { select?: Row }).select)]
    })
  )
}

function prismaStandIn(tables: Record<string, Row[]>): PrismaService {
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
        if (!row) throw new Error(`No ${table} row matched`)
        return project(row, args.select)
      },
      count: async (args: Args) => found(args).length,
    }
  }
  return new Proxy({} as PrismaService, { get: (_target, table: string) => delegate(table) })
}

// Extracts UTF-8 text straight from the real PDF bytes, collapsing line wraps to single spaces for reliable assertions.
function readPdfText(pdf: Buffer): string {
  expect(pdf.subarray(0, 5).toString('latin1')).toBe('%PDF-')
  const raw = execFileSync('pdftotext', ['-enc', 'UTF-8', '-', '-'], { input: pdf, encoding: 'utf8' })
  return raw.replace(/\s+/g, ' ').trim()
}

const MONTH_NAMES = {
  en: 'January February March April May June July August September October November December'.split(' '),
  el: 'Ιανουάριος Φεβρουάριος Μάρτιος Απρίλιος Μάιος Ιούνιος Ιούλιος Αύγουστος Σεπτέμβριος Οκτώβριος Νοέμβριος Δεκέμβριος'.split(
    ' '
  ),
}

// "November 2026" → "2026-11". A name not in the list gives "…-00", which no expectation matches.
function monthKey(named: string, language: 'en' | 'el'): string {
  const [name = '', year] = named.split(' ')
  return `${year}-${String(MONTH_NAMES[language].indexOf(name) + 1).padStart(2, '0')}`
}

// Reads every "Month: November 2026 ... Total: <money>" line out of the Pay section of the PDF text.
function pdfMonthTotals(pdfText: string, language: 'en' | 'el'): Record<string, string> {
  const pattern =
    language === 'en'
      ? /Month: (\S+ \d{4}) · For deliveries: [^·]+ · Other pay: [^·]+ · Total: ([^ ]+)/g
      : /Μήνας: (\S+ \d{4}) · Για παραδόσεις: [^·]+ · Άλλες πληρωμές: [^·]+ · Σύνολο: ([^ ]+ €)/g
  const totals: Record<string, string> = {}
  for (const match of pdfText.matchAll(pattern)) {
    const [, month, total] = match
    // Row 388: the page names the month; the totals are keyed as Earnings keys them, "2026-11".
    if (month && total) totals[monthKey(month, language)] = total
  }
  return totals
}

// Runs the real Earnings engine (`buildWorkedShifts`) for one Athens calendar month (YYYY-MM) and sums its money.
function earningsMonthTotalCents(params: {
  courierId: string
  month: string
  deliveries: JobDeliveryRow[]
  events: JobEventRow[]
  compensations: CompensationRow[]
  statusChanges: StatusChangeRow[]
}): number {
  const rangeStart = dayjs.tz(`${params.month}-01`, INSTANCE_TIMEZONE).toDate()
  // Next calendar month's 1st at 00:00 Athens time (adding a month directly is an hour off on March/Oct DST under UTC).
  const nextMonthFirstDay = dayjs.utc(`${params.month}-01`).add(1, 'month').format('YYYY-MM-DD')
  const rangeEnd = dayjs.tz(nextMonthFirstDay, INSTANCE_TIMEZONE).toDate()
  // Pad the window by 1 day on either side so shifts/jobs crossing midnight stay intact.
  const windowStart = dayjs(rangeStart).subtract(1, 'day').toDate()
  const windowEnd = dayjs(rangeEnd).add(1, 'day').toDate()
  const deliveriesWithAnyJob = new Set(
    params.events
      .filter((ev) => ev.type === EnumDeliveryEventType.ACCEPTED && ev.courierId === params.courierId)
      .map((ev) => ev.deliveryId)
  )
  // Pass only events on deliveries this rider accepted at least once, as TimeWorkedService queries them.
  const relevantEvents = params.events.filter((ev) => deliveriesWithAnyJob.has(ev.deliveryId))
  const result = buildWorkedShifts({
    courierId: params.courierId,
    now: new Date('2026-12-31T23:59:59Z'),
    windowStart,
    windowEnd,
    rangeStart,
    rangeEnd,
    statusAtWindowStart: EnumCourierStatus.OFFLINE,
    statusChanges: params.statusChanges,
    events: relevantEvents,
    deliveries: params.deliveries,
    compensations: params.compensations,
    deliveriesWithAnyJob,
    recordedFrom: new Date('2026-01-01T00:00:00Z'),
    shiftBreakMinutes: 60,
    currencyCode: 'EUR',
    timezone: INSTANCE_TIMEZONE,
  })
  return result.days.reduce((sum, day) => sum + day.moneyCents, 0)
}

// Every job real Earnings shows this rider over the last quarter of 2026, with how and when each ended for them.
function earningsJobs(courierId: string, db: Record<string, Row[]>): WorkedJob[] {
  const accepted = new Set(
    (db.deliveryEvent ?? [])
      .filter(
        (ev) => ev.type === EnumDeliveryEventType.ACCEPTED && ev.courierId === courierId && ev.transitionSuccessful
      )
      .map((ev) => ev.deliveryId as string)
  )
  const start = new Date('2026-10-01T00:00:00Z')
  const end = new Date('2026-12-31T23:59:59Z')
  const result = buildWorkedShifts({
    courierId,
    now: end,
    windowStart: start,
    windowEnd: end,
    rangeStart: start,
    rangeEnd: end,
    statusAtWindowStart: EnumCourierStatus.OFFLINE,
    statusChanges: [],
    events: (db.deliveryEvent ?? []).filter(
      (ev) => ev.transitionSuccessful && accepted.has(ev.deliveryId as string)
    ) as unknown as JobEventRow[],
    deliveries: (db.delivery ?? []).filter((d) => accepted.has(d.id as string)) as unknown as JobDeliveryRow[],
    compensations: [],
    deliveriesWithAnyJob: accepted,
    recordedFrom: new Date('2026-01-01T00:00:00Z'),
    shiftBreakMinutes: 60,
    currencyCode: 'EUR',
    timezone: INSTANCE_TIMEZONE,
  })
  return [...result.allShifts.flatMap((shift) => shift.jobs), ...result.jobsInNoShift]
}

// Row 298: deliveries rider-1 took and no longer holds, one per way a job ends, each finished (or not) by someone else.
// What happened next is planted on every one of them: the other rider, their money, the drop off, the customer.
const FINISHER = 'planted-finisher-rider'
const FINISHER_DROP_OFF = '2026-11-12T19:47:13.000Z'
function jobsLost(): { deliveries: Row[]; events: Row[] } {
  const {
    ACCEPTED,
    HANDED_BACK,
    REMOVAL_APPROVED,
    REASSIGNED,
    RETURNED_TO_WAITING,
    WAIT_UNDISPATCHED,
    DROPPED_OFF,
    CANCELED,
  } = EnumDeliveryEventType
  const deliveries: Row[] = []
  const events: Row[] = []
  const time = (clock: string) => new Date(`2026-11-12T${clock}Z`)
  const add = (
    id: string,
    hour: string,
    // The events after the rider's accept at :05, each [type, who, when it happened, when the server got it].
    after: [EnumDeliveryEventType, string, string, string?][],
    status: EnumDeliveryStatus = EnumDeliveryStatus.DROPPED_OFF
  ) => {
    deliveries.push({
      id,
      createdAt: time(`${hour}:00:00`),
      status,
      orderReference: `PLANTED-REF-${id}`,
      courierId: FINISHER,
      partnerId: 'partner-1',
      pickupBusinessName: 'Nosh',
      pickupName: 'Nosh',
      dropoffName: 'Planted Customer',
      dropoffPhoneNumber: '+306955555555',
      dropoffBusinessName: 'Planted Office',
      dropoffFloor: 'planted-floor',
      dropoffDoorbell: 'PLANTEDBELL',
      dropoffNotes: 'Planted door note',
      dropoffSellerNotes: 'Planted seller note',
      customerNotes: ['Planted customer note'],
      pay: 7431,
      tips: 1291,
      totalCompensation: 8615,
      currencyCode: 'EUR',
      dropoffLocation: { formattedAddress: 'Plantedstreet 77, Volos', area: 'Νέα Ιωνία', city: 'Volos' },
    })
    const all: [EnumDeliveryEventType, string, string, string?][] = [[ACCEPTED, 'rider-1', `${hour}:05:00`], ...after]
    all.forEach(([type, courierId, happened, received], index) =>
      events.push({
        id: `ev-${id}-${index}`,
        deliveryId: id,
        courierId,
        type,
        oldStatus: EnumDeliveryStatus.ACCEPTED,
        transitionSuccessful: true,
        occurredAt: time(happened),
        createdAt: time(received ?? happened),
      })
    )
  }
  const finish: [EnumDeliveryEventType, string, string][] = [
    [ACCEPTED, FINISHER, '19:21:37'],
    [DROPPED_OFF, FINISHER, '19:47:13'],
  ]
  // The server got this hand back 40 seconds after the tap: the tap's time is the ending.
  add('l-back', '06', [[HANDED_BACK, 'rider-1', '06:15:10', '06:15:50'], ...finish])
  add('l-removed', '07', [[REMOVAL_APPROVED, 'rider-1', '07:16:00'], ...finish])
  add('l-moved', '08', [[REASSIGNED, 'rider-1', '08:17:00'], ...finish])
  add('l-taken', '09', [
    [ACCEPTED, FINISHER, '09:18:00'],
    [DROPPED_OFF, FINISHER, '19:47:13'],
  ])
  add('l-stopped', '10', [[RETURNED_TO_WAITING, 'rider-1', '10:19:00'], ...finish])
  // An order cancelled in the end, after the rider had left it.
  add(
    'l-waited',
    '11',
    [
      [WAIT_UNDISPATCHED, 'rider-1', '11:20:00'],
      [CANCELED, FINISHER, '19:47:13'],
    ],
    EnumDeliveryStatus.CANCELED
  )
  // An ending stamped before the accept (two clocks): never before the job began.
  add('l-clock', '12', [[HANDED_BACK, 'rider-1', '12:04:00', '12:06:00'], ...finish])
  // Taken twice, lost twice.
  add('l-twice', '13', [
    [HANDED_BACK, 'rider-1', '13:10:00'],
    [ACCEPTED, 'rider-1', '13:30:00'],
    [REASSIGNED, 'rider-1', '13:41:00'],
    ...finish,
  ])
  return { deliveries, events }
}

// A complete database fixture where EVERY section of customer, rider, and restaurant copies has at least one row.
function fullWorld(): Record<string, Row[]> {
  const dt = (iso: string) => new Date(iso)
  return {
    courier: [
      {
        id: 'rider-1',
        userId: 'user-rider-1',
        firstName: 'Nikos',
        lastName: 'Pappas',
        phoneNumber: '+306900000001',
        status: EnumCourierStatus.OFFLINE,
        emergencyContactName: 'Anna Pappa',
        emergencyContactPhone: '+306900000011',
        createdAt: dt('2025-01-01T08:00:00Z'),
        deactivatedAt: dt('2026-12-15T08:00:00Z'),
        user: { email: 'nikos@example.gr', username: 'nikos', language: 'el', password: 'secret-password-hash' },
        settings: {
          vehicleType: 'MOPED',
          preferredAreas: ['Κέντρο'],
          deliveryPreferences: ['NO_STAIRS'],
          foodPreferences: ['HOT'],
          earningGoals: { daily: 4000 },
          deliverySpeed: 'REGULAR',
        },
      },
    ],
    courierLogin: [
      {
        id: 'login-1',
        courierId: 'rider-1',
        platform: 'ANDROID',
        phoneModel: 'Samsung Galaxy A54',
        createdAt: dt('2026-11-01T08:00:00Z'),
        expiresAt: dt('2026-12-01T08:00:00Z'),
      },
      {
        id: 'login-2',
        courierId: 'rider-1',
        platform: 'IOS',
        phoneModel: 'iPhone',
        createdAt: dt('2026-11-05T10:30:00Z'),
        expiresAt: dt('2026-12-05T10:30:00Z'),
      },
    ],
    courierStatusChange: [
      {
        courierId: 'rider-1',
        createdAt: dt('2026-10-31T20:00:00Z'),
        fromStatus: EnumCourierStatus.OFFLINE,
        toStatus: EnumCourierStatus.ONLINE,
        cause: EnumCourierStatusChangeCause.RIDER,
        adminUserId: 'planted-admin-status-id',
      },
      {
        courierId: 'rider-1',
        createdAt: dt('2026-11-01T03:00:00Z'),
        fromStatus: EnumCourierStatus.ONLINE,
        toStatus: EnumCourierStatus.OFFLINE,
        cause: EnumCourierStatusChangeCause.RIDER,
        adminUserId: null,
      },
    ],
    shiftBooking: [
      {
        courierId: 'rider-1',
        date: '2026-11-01',
        startsAt: dt('2026-11-01T09:00:00Z'),
        endsAt: dt('2026-11-01T13:00:00Z'),
        status: 'BOOKED',
      },
    ],
    delivery: [
      {
        id: 'd-oct-to-nov',
        createdAt: dt('2026-10-31T21:20:00Z'),
        status: EnumDeliveryStatus.DROPPED_OFF,
        orderReference: 'ORD-1',
        courierId: 'rider-1',
        partnerId: 'partner-1',
        pickupBusinessName: 'Nosh',
        pickupName: 'Nosh',
        dropoffName: 'Eleni Customer',
        dropoffPhoneNumber: '+306912345678',
        dropoffBusinessName: 'Eleni Office',
        dropoffFloor: '2',
        dropoffDoorbell: 'ELENI',
        dropoffNotes: 'Ring once',
        dropoffSellerNotes: 'VIP',
        customerNotes: ['Extra napkins'],
        pay: 350,
        tips: 150,
        totalCompensation: 400,
        currencyCode: 'EUR',
        dropoffLocation: { formattedAddress: 'Iasonos 12, Volos', area: 'Κέντρο', city: 'Volos' },
      },
      {
        id: 'd-nov-midnight',
        createdAt: dt('2026-10-31T21:50:00Z'),
        status: EnumDeliveryStatus.DROPPED_OFF,
        orderReference: 'ORD-2',
        courierId: 'rider-1',
        partnerId: 'partner-1',
        pickupBusinessName: 'Nosh',
        pickupName: 'Nosh',
        dropoffName: 'Eleni Customer',
        dropoffPhoneNumber: '+306912345678',
        dropoffBusinessName: null,
        dropoffFloor: '1',
        dropoffDoorbell: 'ELENI',
        dropoffNotes: null,
        dropoffSellerNotes: null,
        customerNotes: [],
        pay: 350,
        tips: 50,
        totalCompensation: 350,
        currencyCode: 'EUR',
        dropoffLocation: { formattedAddress: 'Iasonos 12, Volos', area: 'Κέντρο', city: 'Volos' },
      },
      {
        id: 'd-nov-canceled',
        createdAt: dt('2026-11-05T10:00:00Z'),
        status: EnumDeliveryStatus.CANCELED,
        orderReference: 'ORD-3',
        courierId: 'rider-1',
        partnerId: 'partner-1',
        pickupBusinessName: 'Nosh',
        pickupName: 'Nosh',
        dropoffName: 'Other Customer',
        dropoffPhoneNumber: '+306900009999',
        dropoffBusinessName: null,
        dropoffFloor: null,
        dropoffDoorbell: null,
        dropoffNotes: null,
        dropoffSellerNotes: null,
        customerNotes: [],
        pay: 300,
        tips: 50,
        totalCompensation: 300,
        currencyCode: 'EUR',
        dropoffLocation: { formattedAddress: 'Analipseos 5, Volos', area: 'Ανάληψη', city: 'Volos' },
      },
      {
        id: 'd-nov-failed',
        createdAt: dt('2026-11-06T10:00:00Z'),
        status: EnumDeliveryStatus.FAILED,
        orderReference: 'ORD-4',
        courierId: 'rider-1',
        partnerId: 'partner-1',
        pickupBusinessName: 'Nosh',
        pickupName: 'Nosh',
        dropoffName: 'Other Customer',
        dropoffPhoneNumber: '+306900009999',
        dropoffBusinessName: null,
        dropoffFloor: null,
        dropoffDoorbell: null,
        dropoffNotes: null,
        dropoffSellerNotes: null,
        customerNotes: [],
        pay: 280,
        tips: 0,
        totalCompensation: 280,
        currencyCode: 'EUR',
        dropoffLocation: { formattedAddress: 'Analipseos 5, Volos', area: 'Ανάληψη', city: 'Volos' },
      },
      {
        id: 'd-dec-ok',
        createdAt: dt('2026-12-03T10:00:00Z'),
        status: EnumDeliveryStatus.DROPPED_OFF,
        orderReference: 'ORD-5',
        courierId: 'rider-1',
        partnerId: 'partner-1',
        pickupBusinessName: 'Nosh',
        pickupName: 'Nosh',
        dropoffName: 'Other Customer',
        dropoffPhoneNumber: '+306900009999',
        dropoffBusinessName: null,
        dropoffFloor: null,
        dropoffDoorbell: null,
        dropoffNotes: null,
        dropoffSellerNotes: null,
        customerNotes: [],
        pay: 500,
        tips: 0,
        totalCompensation: 500,
        currencyCode: 'EUR',
        dropoffLocation: { formattedAddress: 'Analipseos 5, Volos', area: 'Ανάληψη', city: 'Volos' },
      },
      // Hard job 1: accepted in Oct, lost (with REASSIGNMENT payout written before 2nd accept), accepted again in Nov and delivered.
      {
        id: 'd-reaccepted-cross-month',
        createdAt: dt('2026-10-31T21:30:00Z'),
        status: EnumDeliveryStatus.DROPPED_OFF,
        orderReference: 'ORD-6',
        courierId: 'rider-1',
        partnerId: 'partner-1',
        pickupBusinessName: 'Nosh',
        pickupName: 'Nosh',
        dropoffName: 'Other Customer',
        dropoffPhoneNumber: '+306900009999',
        dropoffBusinessName: null,
        dropoffFloor: null,
        dropoffDoorbell: null,
        dropoffNotes: null,
        dropoffSellerNotes: null,
        customerNotes: [],
        pay: 430,
        tips: 70,
        totalCompensation: 430,
        currencyCode: 'EUR',
        dropoffLocation: { formattedAddress: 'Analipseos 5, Volos', area: 'Ανάληψη', city: 'Volos' },
      },
      // Hard job 2: accepted by rider-1 in Nov, lost (payout written in Dec), finished by rider-2 (courierId is rider-2).
      {
        id: 'd-finished-by-other',
        createdAt: dt('2026-11-30T21:30:00Z'),
        status: EnumDeliveryStatus.DROPPED_OFF,
        orderReference: 'ORD-7',
        courierId: 'rider-2',
        partnerId: 'partner-1',
        pickupBusinessName: 'Nosh',
        pickupName: 'Nosh',
        dropoffName: 'Other Customer',
        dropoffPhoneNumber: '+306900009999',
        dropoffBusinessName: null,
        dropoffFloor: null,
        dropoffDoorbell: null,
        dropoffNotes: null,
        dropoffSellerNotes: null,
        customerNotes: [],
        pay: 450,
        tips: 50,
        totalCompensation: 450,
        currencyCode: 'EUR',
        dropoffLocation: { formattedAddress: 'Analipseos 5, Volos', area: 'Ανάληψη', city: 'Volos' },
      },
      // Unlinked payout delivery: rider-1 has NO ACCEPTED event on this delivery, only a REVIEW compensation below.
      {
        id: 'd-unlinked-payout',
        createdAt: dt('2026-10-31T21:40:00Z'),
        status: EnumDeliveryStatus.CANCELED,
        orderReference: 'ORD-8',
        courierId: 'rider-2',
        partnerId: 'partner-1',
        pickupBusinessName: 'Nosh',
        pickupName: 'Nosh',
        dropoffName: 'Other Customer',
        dropoffPhoneNumber: '+306900009999',
        dropoffBusinessName: null,
        dropoffFloor: null,
        dropoffDoorbell: null,
        dropoffNotes: null,
        dropoffSellerNotes: null,
        customerNotes: [],
        pay: 300,
        tips: 0,
        totalCompensation: 300,
        currencyCode: 'EUR',
        dropoffLocation: { formattedAddress: 'Analipseos 5, Volos', area: 'Ανάληψη', city: 'Volos' },
      },
    ],
    deliveryEvent: [
      // d-oct-to-nov: accepted 23:30 Athens on 31 Oct (21:30 UTC), dropped off 02:15 Athens on 1 Nov (00:15 UTC).
      {
        id: 'ev-1a',
        deliveryId: 'd-oct-to-nov',
        courierId: 'rider-1',
        type: EnumDeliveryEventType.ACCEPTED,
        oldStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
        transitionSuccessful: true,
        occurredAt: dt('2026-10-31T21:30:00Z'),
        createdAt: dt('2026-10-31T21:30:01Z'),
      },
      {
        id: 'ev-1b',
        deliveryId: 'd-oct-to-nov',
        courierId: 'rider-1',
        type: EnumDeliveryEventType.DROPPED_OFF,
        oldStatus: EnumDeliveryStatus.COURIER_ARRIVED_AT_DROPOFF_LOCATION,
        transitionSuccessful: true,
        occurredAt: dt('2026-11-01T00:15:00Z'),
        createdAt: dt('2026-11-01T00:15:01Z'),
      },
      // d-nov-midnight: created in Oct (21:50 UTC), accepted 00:10 Athens on 1 Nov (22:10 UTC),
      // returned to waiting by a dispatch stop (22:15 UTC), re-accepted 00:25 Athens on 1 Nov, dropped off 00:35 UTC.
      {
        id: 'ev-2a',
        deliveryId: 'd-nov-midnight',
        courierId: 'rider-1',
        type: EnumDeliveryEventType.ACCEPTED,
        oldStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
        transitionSuccessful: true,
        occurredAt: dt('2026-10-31T22:10:00Z'),
        createdAt: dt('2026-10-31T22:10:01Z'),
      },
      {
        id: 'ev-2b',
        deliveryId: 'd-nov-midnight',
        courierId: 'rider-1',
        type: EnumDeliveryEventType.RETURNED_TO_WAITING,
        oldStatus: EnumDeliveryStatus.ACCEPTED,
        transitionSuccessful: true,
        occurredAt: dt('2026-10-31T22:15:00Z'),
        createdAt: dt('2026-10-31T22:15:01Z'),
      },
      {
        id: 'ev-2c',
        deliveryId: 'd-nov-midnight',
        courierId: 'rider-1',
        type: EnumDeliveryEventType.ACCEPTED,
        oldStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
        transitionSuccessful: true,
        occurredAt: dt('2026-10-31T22:25:00Z'),
        createdAt: dt('2026-10-31T22:25:01Z'),
      },
      {
        id: 'ev-2d',
        deliveryId: 'd-nov-midnight',
        courierId: 'rider-1',
        type: EnumDeliveryEventType.DROPPED_OFF,
        oldStatus: EnumDeliveryStatus.COURIER_ARRIVED_AT_DROPOFF_LOCATION,
        transitionSuccessful: true,
        occurredAt: dt('2026-11-01T00:35:00Z'),
        createdAt: dt('2026-11-01T00:35:01Z'),
      },
      // d-nov-canceled: accepted 5 Nov, cancelled 5 Nov.
      {
        id: 'ev-3a',
        deliveryId: 'd-nov-canceled',
        courierId: 'rider-1',
        type: EnumDeliveryEventType.ACCEPTED,
        oldStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
        transitionSuccessful: true,
        occurredAt: dt('2026-11-05T10:05:00Z'),
        createdAt: dt('2026-11-05T10:05:01Z'),
      },
      {
        id: 'ev-3b',
        deliveryId: 'd-nov-canceled',
        courierId: 'rider-1',
        type: EnumDeliveryEventType.CANCELED,
        oldStatus: EnumDeliveryStatus.ACCEPTED,
        transitionSuccessful: true,
        occurredAt: dt('2026-11-05T10:15:00Z'),
        createdAt: dt('2026-11-05T10:15:01Z'),
      },
      // d-nov-failed: accepted 6 Nov, failed 6 Nov.
      {
        id: 'ev-4a',
        deliveryId: 'd-nov-failed',
        courierId: 'rider-1',
        type: EnumDeliveryEventType.ACCEPTED,
        oldStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
        transitionSuccessful: true,
        occurredAt: dt('2026-11-06T10:05:00Z'),
        createdAt: dt('2026-11-06T10:05:01Z'),
      },
      {
        id: 'ev-4b',
        deliveryId: 'd-nov-failed',
        courierId: 'rider-1',
        type: EnumDeliveryEventType.FAILED,
        oldStatus: EnumDeliveryStatus.PICKED_UP,
        transitionSuccessful: true,
        occurredAt: dt('2026-11-06T10:30:00Z'),
        createdAt: dt('2026-11-06T10:30:01Z'),
      },
      // d-dec-ok: accepted 3 Dec, dropped off 3 Dec.
      {
        id: 'ev-5a',
        deliveryId: 'd-dec-ok',
        courierId: 'rider-1',
        type: EnumDeliveryEventType.ACCEPTED,
        oldStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
        transitionSuccessful: true,
        occurredAt: dt('2026-12-03T10:05:00Z'),
        createdAt: dt('2026-12-03T10:05:01Z'),
      },
      {
        id: 'ev-5b',
        deliveryId: 'd-dec-ok',
        courierId: 'rider-1',
        type: EnumDeliveryEventType.DROPPED_OFF,
        oldStatus: EnumDeliveryStatus.COURIER_ARRIVED_AT_DROPOFF_LOCATION,
        transitionSuccessful: true,
        occurredAt: dt('2026-12-03T10:25:00Z'),
        createdAt: dt('2026-12-03T10:25:01Z'),
      },
      // d-reaccepted-cross-month: 1st accept 23:35 Athens on 31 Oct (21:35 UTC), reassigned 21:42 UTC,
      // 2nd accept 08:00 Athens on 1 Nov (06:00 UTC), dropped off 06:25 UTC.
      {
        id: 'ev-6a',
        deliveryId: 'd-reaccepted-cross-month',
        courierId: 'rider-1',
        type: EnumDeliveryEventType.ACCEPTED,
        oldStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
        transitionSuccessful: true,
        occurredAt: dt('2026-10-31T21:35:00Z'),
        createdAt: dt('2026-10-31T21:35:01Z'),
      },
      {
        id: 'ev-6b',
        deliveryId: 'd-reaccepted-cross-month',
        courierId: 'rider-1',
        type: EnumDeliveryEventType.REASSIGNED,
        oldStatus: EnumDeliveryStatus.ACCEPTED,
        transitionSuccessful: true,
        occurredAt: dt('2026-10-31T21:42:00Z'),
        createdAt: dt('2026-10-31T21:42:01Z'),
      },
      {
        id: 'ev-6c',
        deliveryId: 'd-reaccepted-cross-month',
        courierId: 'rider-1',
        type: EnumDeliveryEventType.ACCEPTED,
        oldStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
        transitionSuccessful: true,
        occurredAt: dt('2026-11-01T06:00:00Z'),
        createdAt: dt('2026-11-01T06:00:01Z'),
      },
      {
        id: 'ev-6d',
        deliveryId: 'd-reaccepted-cross-month',
        courierId: 'rider-1',
        type: EnumDeliveryEventType.DROPPED_OFF,
        oldStatus: EnumDeliveryStatus.COURIER_ARRIVED_AT_DROPOFF_LOCATION,
        transitionSuccessful: true,
        occurredAt: dt('2026-11-01T06:25:00Z'),
        createdAt: dt('2026-11-01T06:25:01Z'),
      },
      // d-finished-by-other: rider-1 accepts 23:40 Athens on 30 Nov (21:40 UTC), loses it 21:50 UTC;
      // rider-2 accepts and drops it off in Dec.
      {
        id: 'ev-7a',
        deliveryId: 'd-finished-by-other',
        courierId: 'rider-1',
        type: EnumDeliveryEventType.ACCEPTED,
        oldStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
        transitionSuccessful: true,
        occurredAt: dt('2026-11-30T21:40:00Z'),
        createdAt: dt('2026-11-30T21:40:01Z'),
      },
      {
        id: 'ev-7b',
        deliveryId: 'd-finished-by-other',
        courierId: 'rider-1',
        type: EnumDeliveryEventType.REASSIGNED,
        oldStatus: EnumDeliveryStatus.ACCEPTED,
        transitionSuccessful: true,
        occurredAt: dt('2026-11-30T21:50:00Z'),
        createdAt: dt('2026-11-30T21:50:01Z'),
      },
      {
        id: 'ev-7c',
        deliveryId: 'd-finished-by-other',
        courierId: 'rider-2',
        type: EnumDeliveryEventType.ACCEPTED,
        oldStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
        transitionSuccessful: true,
        occurredAt: dt('2026-12-01T00:10:00Z'),
        createdAt: dt('2026-12-01T00:10:01Z'),
      },
      {
        id: 'ev-7d',
        deliveryId: 'd-finished-by-other',
        courierId: 'rider-2',
        type: EnumDeliveryEventType.DROPPED_OFF,
        oldStatus: EnumDeliveryStatus.COURIER_ARRIVED_AT_DROPOFF_LOCATION,
        transitionSuccessful: true,
        occurredAt: dt('2026-12-01T00:30:00Z'),
        createdAt: dt('2026-12-01T00:30:01Z'),
      },
    ],
    courierCompensation: [
      // Spec 0068: DISPATCH_STOP payout on d-nov-midnight, settled when the same rider dropped it off -> counts 0.
      {
        id: 'comp-settled',
        courierId: 'rider-1',
        deliveryId: 'd-nov-midnight',
        createdAt: dt('2026-10-31T22:15:05Z'),
        amount: 120,
        currencyCode: 'EUR',
        reason: EnumCourierCompensationReason.DISPATCH_STOP,
        policy: 'FULL_COMPENSATION',
        waitMinutes: null,
        settledAt: dt('2026-11-01T00:35:00Z'),
        message: 'Settled from planted-other-rider-comp',
      },
      // Unsettled cancellation pay on d-nov-canceled: counts 200 in 2026-11.
      {
        id: 'comp-cancel',
        courierId: 'rider-1',
        deliveryId: 'd-nov-canceled',
        createdAt: dt('2026-11-05T10:16:00Z'),
        amount: 200,
        currencyCode: 'EUR',
        reason: EnumCourierCompensationReason.CANCELLATION,
        policy: 'HALF_COMPENSATION',
        waitMinutes: null,
        settledAt: null,
        message: 'Cancellation award',
      },
      // Unsettled wait pay on d-dec-ok: counts in 2026-12.
      {
        id: 'comp-dec-wait',
        courierId: 'rider-1',
        deliveryId: 'd-dec-ok',
        createdAt: dt('2026-12-03T10:15:00Z'),
        amount: 100,
        currencyCode: 'EUR',
        reason: EnumCourierCompensationReason.WAITING,
        policy: 'WAIT_PAY',
        waitMinutes: 8,
        settledAt: null,
        message: null,
      },
      // Unsettled WAITING payout on the 1st hold of d-reaccepted-cross-month (WAITING is never settled):
      // written before the 2nd accept (Nov), so it links to the 1st accept (2026-10) and counts 90 there.
      {
        id: 'comp-reaccepted-wait-oct',
        courierId: 'rider-1',
        deliveryId: 'd-reaccepted-cross-month',
        createdAt: dt('2026-10-31T21:41:00Z'),
        amount: 90,
        currencyCode: 'EUR',
        reason: EnumCourierCompensationReason.WAITING,
        policy: 'WAIT_PAY',
        waitMinutes: 6,
        settledAt: null,
        message: null,
      },
      // Spec 0068: REASSIGNMENT payout from the 1st hold of d-reaccepted-cross-month, settled at drop-off -> counts 0.
      {
        id: 'comp-reaccepted-settled',
        courierId: 'rider-1',
        deliveryId: 'd-reaccepted-cross-month',
        createdAt: dt('2026-10-31T21:42:05Z'),
        amount: 175,
        currencyCode: 'EUR',
        reason: EnumCourierCompensationReason.REASSIGNMENT,
        policy: 'FULL_COMPENSATION',
        waitMinutes: null,
        settledAt: dt('2026-11-01T06:25:00Z'),
        message: null,
      },
      // REASSIGNMENT payout on d-finished-by-other (written in Dec, 1st accept was 30 Nov Athens):
      // rider-2 finished the delivery (so never settled for rider-1), and it links to 2026-11.
      {
        id: 'comp-other-rider-job',
        courierId: 'rider-1',
        deliveryId: 'd-finished-by-other',
        createdAt: dt('2026-12-01T00:05:00Z'),
        amount: 180,
        currencyCode: 'EUR',
        reason: EnumCourierCompensationReason.REASSIGNMENT,
        policy: 'HALF_COMPENSATION',
        waitMinutes: null,
        settledAt: null,
        message: null,
      },
      // Unlinked payout on a delivery rider-1 never accepted, written at 23:45 Athens on 31 Oct (DST boundary):
      // counts in 2026-10 by its own createdAt in both Earnings and the data copy.
      {
        id: 'comp-unlinked-oct-dst',
        courierId: 'rider-1',
        deliveryId: 'd-unlinked-payout',
        createdAt: dt('2026-10-31T21:45:00Z'),
        amount: 145,
        currencyCode: 'EUR',
        reason: EnumCourierCompensationReason.REVIEW,
        policy: 'MANUAL_ADJUSTMENT',
        waitMinutes: null,
        settledAt: null,
        message: null,
      },
    ],
    offerReason: [
      {
        courierId: 'rider-1',
        createdAt: dt('2026-10-31T21:29:00Z'),
        kind: 'SINGLE',
        strategy: 'ADMIN',
        score: null,
        weights: null,
        values: { adminUserId: 'planted-admin-hand-offer-id' },
        candidates: null,
      },
      {
        courierId: 'rider-1',
        createdAt: dt('2026-11-05T10:04:00Z'),
        kind: 'SINGLE',
        strategy: 'FAIRNESS',
        score: 0.88,
        weights: { roadTime: 50, earnings: 30, waiting: 20 },
        values: {
          roadSeconds: 480,
          roadEstimated: false,
          centsPerHour: 940,
          earningsAssumed: false,
          earningsEqual: false,
          waitingSeconds: 1320,
          straightMetres: 1200,
        },
        candidates: [{ courierId: 'planted-candidate-rider-id', score: 0.65 }],
      },
    ],
    complaint: [
      {
        createdAt: dt('2026-11-06T12:00:00Z'),
        deliveryId: 'd-oct-to-nov',
        about: EnumComplaintAbout.CUSTOMER,
        filerCourierId: 'rider-1',
        filerPartnerId: null,
        aboutCourierId: null,
        category: 'RUDE',
        text: 'Customer photo complaint',
        riderReply: 'My reply text',
        finding: 'UPHELD',
        outcome: 'Warned',
        decidedAt: dt('2026-11-07T12:00:00Z'),
        withdrawnReason: 'None',
        photoKey: 'complaints/secret-photo-address-909.jpg',
      },
      {
        createdAt: dt('2026-11-08T12:00:00Z'),
        deliveryId: 'd-nov-midnight',
        about: EnumComplaintAbout.CUSTOMER,
        filerCourierId: 'rider-1',
        filerPartnerId: null,
        aboutCourierId: null,
        category: 'OTHER',
        text: 'Customer plain complaint',
        riderReply: null,
        finding: null,
        outcome: null,
        decidedAt: null,
        withdrawnReason: null,
        photoKey: null,
      },
      {
        createdAt: dt('2026-11-09T12:00:00Z'),
        deliveryId: 'd-dec-ok',
        about: EnumComplaintAbout.RIDER,
        filerCourierId: null,
        filerPartnerId: 'partner-1',
        aboutCourierId: 'rider-1',
        category: 'LATE',
        text: 'Partner filed complaint',
        riderReply: 'Traffic jam',
        finding: 'NO_FAULT',
        outcome: 'Closed',
        decidedAt: dt('2026-11-10T12:00:00Z'),
        withdrawnReason: 'Resolved',
        photoKey: null,
      },
    ],
    reviewRequest: [
      {
        courierId: 'rider-1',
        createdAt: dt('2026-11-07T09:00:00Z'),
        topic: 'PAY',
        note: 'Check wait pay',
        status: 'ANSWERED',
        outcome: 'STANDS',
        answer: 'Already included',
        answeredAt: dt('2026-11-08T09:00:00Z'),
      },
    ],
    deliveryRemovalRequest: [
      {
        courierId: 'rider-1',
        createdAt: dt('2026-11-08T09:00:00Z'),
        label: 'Flat tyre',
        note: 'Rear wheel flat',
        status: 'APPROVED',
        decisionNote: 'Approved by dispatch',
        payAmount: 150,
        decidedAt: dt('2026-11-08T09:10:00Z'),
      },
    ],
    deliveryIssue: [
      {
        courierId: 'rider-1',
        createdAt: dt('2026-11-09T09:00:00Z'),
        reason: 'WRONG_ADDRESS',
        note: 'Pin on wrong street',
        handledAt: dt('2026-11-09T09:20:00Z'),
      },
    ],
    splitRequest: [
      {
        courierId: 'rider-1',
        createdAt: dt('2026-11-10T09:00:00Z'),
        status: 'APPROVED',
        proposedLegs: 2,
        finalLegs: 2,
        adminNote: 'Too large for one box',
        answeredAt: dt('2026-11-10T09:05:00Z'),
      },
    ],
    sosIncident: [
      {
        courierId: 'rider-1',
        startedAt: dt('2026-11-11T10:00:00Z'),
        safeAt: dt('2026-11-11T10:08:00Z'),
        closedAt: dt('2026-11-11T10:15:00Z'),
        outcome: 'RIDER_SAFE',
        note: 'Minor slip',
        // Stored out of order on purpose: repository must request oldest first.
        points: [
          { recordedAt: dt('2026-11-11T10:05:00Z'), latitude: 39.365, longitude: 22.945, accuracyMetres: 10 },
          { recordedAt: dt('2026-11-11T10:01:00Z'), latitude: 39.361, longitude: 22.941, accuracyMetres: 6 },
        ],
      },
    ],
    chatThread: [
      { id: 'thread-rider-1', courierId: 'rider-1', partnerId: null },
      { id: 'thread-partner-1', courierId: null, partnerId: 'partner-1' },
    ],
    chatMessage: [
      {
        threadId: 'thread-rider-1',
        createdAt: dt('2026-11-01T09:00:00Z'),
        senderKind: 'COURIER',
        body: 'On my way',
      },
      {
        threadId: 'thread-partner-1',
        createdAt: dt('2026-11-01T09:05:00Z'),
        senderKind: 'PARTNER',
        body: 'Bag ready',
      },
    ],
    comment: [
      { courierId: 'rider-1', createdAt: dt('2026-11-02T09:00:00Z'), text: 'Easy parking' },
    ],
    locationNote: [
      {
        courierId: 'rider-1',
        createdAt: dt('2026-11-03T09:00:00Z'),
        note: 'Side entrance on oak street',
        latitude: 39.362,
        longitude: 22.942,
      },
    ],
    locationNoteFlag: [
      {
        courierId: 'rider-1',
        createdAt: dt('2026-11-04T09:00:00Z'),
        reason: 'Building is gone',
        locationNote: { courierId: 'planted-note-author-id', note: 'Hidden author text' },
      },
    ],
    productReport: [
      {
        createdAt: dt('2026-11-12T09:00:00Z'),
        kind: EnumProductReportKind.MISSING_ITEM,
        source: EnumProductReportSource.COURIER,
        reporterUserId: 'user-rider-1',
        resolvedByUserId: 'planted-admin-pr-resolver',
        itemName: 'Tzatziki',
        note: 'Left out of bag',
        resolvedAt: dt('2026-11-12T10:00:00Z'),
        resolution: 'Credited',
        delivery: { partnerId: 'partner-1' },
      },
      // Dual-role rider/admin report filed as ADMIN by the same userId: must stay out of rider-1's copy.
      {
        createdAt: dt('2026-11-12T11:00:00Z'),
        kind: EnumProductReportKind.WRONG_ITEM,
        source: EnumProductReportSource.ADMIN,
        reporterUserId: 'user-rider-1',
        resolvedByUserId: 'planted-admin-pr-resolver',
        itemName: 'PlantedAdminReportItem',
        note: 'Filed as admin',
        resolvedAt: null,
        resolution: null,
        delivery: { partnerId: 'partner-1' },
      },
      {
        createdAt: dt('2026-11-13T09:00:00Z'),
        kind: EnumProductReportKind.WRONG_ITEM,
        source: EnumProductReportSource.PARTNER,
        reporterUserId: 'user-partner-1',
        resolvedByUserId: 'planted-admin-pr-resolver',
        itemName: 'Moussaka',
        note: 'Wrong tray packed',
        resolvedAt: dt('2026-11-13T10:00:00Z'),
        resolution: 'Resent',
        delivery: { partnerId: 'partner-1' },
      },
    ],
    courierAccountChange: [
      {
        courierId: 'rider-1',
        createdAt: dt('2026-11-01T08:00:00Z'),
        kind: 'FIELD_EDITED',
        field: 'phoneNumber',
        oldValue: '+306900000000',
        newValue: '+306900000001',
        reason: 'New SIM',
        actorIsRider: false,
      },
    ],
    deliveryQuote: [
      {
        id: 'q-unused',
        createdAt: dt('2026-11-20T10:00:00Z'),
        dropoffName: 'Eleni Customer',
        dropoffPhoneNumber: '+306912345678',
        Delivery: null,
        partners: { name: 'Nosh' },
        dropoffLocation: { formattedAddress: 'Iasonos 12, Volos' },
      },
    ],
    savedCustomer: [
      {
        id: 'sc-1',
        partnerId: 'partner-1',
        name: 'Eleni Customer',
        phone: '+306912345678',
        formattedAddress: 'Iasonos 12, Volos',
        floor: '2',
        doorbell: 'ELENI',
        notes: 'Ring once',
        createdAt: dt('2026-10-01T10:00:00Z'),
        lastUsedAt: dt('2026-11-01T10:00:00Z'),
        partner: { name: 'Nosh' },
      },
    ],
    partner: [
      {
        id: 'partner-1',
        name: 'Nosh',
        phoneNumber: '+302421000000',
        webhookUrl: 'https://nosh.example/hook',
        usualPrepMinutes: 15,
        createdAt: dt('2025-01-01T08:00:00Z'),
        disabledAt: dt('2026-12-10T08:00:00Z'),
        user: { email: 'nosh@example.gr', language: 'el' },
        pickupLocation: { formattedAddress: 'Dimitriados 1, Volos' },
      },
    ],
    partnerAvailabilityChange: [
      {
        partnerId: 'partner-1',
        createdAt: dt('2026-11-01T11:00:00Z'),
        action: 'PAUSED',
        actorRole: 'ADMIN',
        extraMinutes: 10,
        pausedUntil: dt('2026-11-01T12:00:00Z'),
        reason: 'Busy kitchen',
      },
    ],
    partnerCharge: [
      {
        partnerId: 'partner-1',
        createdAt: dt('2026-11-02T11:00:00Z'),
        amount: 120,
        currencyCode: 'EUR',
        reason: 'WAITING',
        invoicedAt: dt('2026-12-01T11:00:00Z'),
      },
    ],
    partnerBill: [
      {
        partnerId: 'partner-1',
        month: '2026-11',
        reference: 'BILL-2026-11',
        createdAt: dt('2026-12-01T11:00:00Z'),
        undoneAt: dt('2026-12-02T11:00:00Z'),
        undoReason: 'Wrong tax id',
      },
    ],
  }
}

describe('DataCopy end-to-end (row 295, spec 0078 AC-16)', () => {
  test('clauses (a) & (e): PDF built from real DataCopyRepository matches real Earnings (buildWorkedShifts) for every month in EN and EL, including cross-month reassign+reaccept and a payout on a job another rider finished', async () => {
    const db = fullWorld()
    const repo = new DataCopyRepository(prismaStandIn(db))
    const copy = await repo.riderCopy('rider-1')

    // Feed the exact same database-shaped deliveries, events and compensations into real Earnings.
    const earningsDeliveries = (db.delivery ?? []) as unknown as JobDeliveryRow[]
    const earningsEvents = (db.deliveryEvent ?? []) as unknown as JobEventRow[]
    const earningsComps = (db.courierCompensation ?? []).filter(
      (c) => c.courierId === 'rider-1'
    ) as unknown as CompensationRow[]
    const earningsStatuses = (db.courierStatusChange ?? []).filter(
      (s) => s.courierId === 'rider-1'
    ) as unknown as StatusChangeRow[]

    const months = ['2026-10', '2026-11', '2026-12'] as const
    const earningsCentsByMonth = Object.fromEntries(
      months.map((month) => [
        month,
        earningsMonthTotalCents({
          courierId: 'rider-1',
          month,
          deliveries: earningsDeliveries,
          events: earningsEvents,
          compensations: earningsComps,
          statusChanges: earningsStatuses,
        }),
      ])
    )
    // Every month in the fixture must have real Earnings activity (guards against an empty world passing trivially).
    for (const month of months) {
      expect(earningsCentsByMonth[month]).toBeGreaterThan(0)
    }

    // Build real PDFs in English and Greek and read the text back out of the PDF bytes via pdftotext.
    const madeAt = new Date('2026-12-19T08:00:00Z')
    const enText = readPdfText(await dataCopyPdf(copy, 'en', 'Volos Riders Co-op', madeAt))
    const elText = readPdfText(await dataCopyPdf(copy, 'el', 'Συνεταιρισμός Βόλου', madeAt))

    // Each month's Delivered count: Oct 1, Nov 2 (d-nov-midnight + d-reaccepted-cross-month; cancelled/failed and rider-2's job count 0), Dec 1.
    expect(enText).toContain(COPY_LABELS.en.deliveriesByMonth)
    expect(enText).toContain(COPY_LABELS.en.payByMonth)
    expect(elText).toContain(COPY_LABELS.el.deliveriesByMonth)
    expect(elText).toContain(COPY_LABELS.el.payByMonth)
    expect(enText).toContain('Month: October 2026 · Delivered: 1')
    expect(enText).toContain('Month: November 2026 · Delivered: 2')
    expect(enText).toContain('Month: December 2026 · Delivered: 1')
    expect(elText).toContain('Μήνας: Οκτώβριος 2026 · Παραδόθηκαν: 1')
    expect(elText).toContain('Μήνας: Νοέμβριος 2026 · Παραδόθηκαν: 2')
    expect(elText).toContain('Μήνας: Δεκέμβριος 2026 · Παραδόθηκαν: 1')

    // Compare each month's Total in the PDF directly against what real Earnings computed (not written by hand).
    const expectedEn = Object.fromEntries(months.map((m) => [m, formatMoney(earningsCentsByMonth[m] ?? 0, 'EUR', 'en')]))
    const expectedEl = Object.fromEntries(months.map((m) => [m, formatMoney(earningsCentsByMonth[m] ?? 0, 'EUR', 'el')]))
    expect(pdfMonthTotals(enText, 'en')).toEqual(expectedEn)
    expect(pdfMonthTotals(elText, 'el')).toEqual(expectedEl)
  })

  test('clause (a): spring DST boundary, same-moment accepts ordered by id, and a payout written before the first accept all match real Earnings', async () => {
    const db = fullWorld()
    const dt = (iso: string) => new Date(iso)
    const sameMoment = dt('2026-04-01T08:00:00.000Z')

    db.courierStatusChange = [
      {
        courierId: 'rider-1',
        createdAt: dt('2026-03-31T19:00:00Z'),
        fromStatus: EnumCourierStatus.OFFLINE,
        toStatus: EnumCourierStatus.ONLINE,
        cause: EnumCourierStatusChangeCause.RIDER,
        adminUserId: null,
      },
      {
        courierId: 'rider-1',
        createdAt: dt('2026-04-01T12:00:00Z'),
        fromStatus: EnumCourierStatus.ONLINE,
        toStatus: EnumCourierStatus.OFFLINE,
        cause: EnumCourierStatusChangeCause.RIDER,
        adminUserId: null,
      },
    ]
    db.delivery = [
      // Same-moment accepts (stored out of id order: ev-c before ev-a) so tie-breaking by id picks ev-c (April) for drop-off
      // and ev-a (March) for a payout written before the same-moment accepts.
      {
        id: 'd-same-moment-dst',
        createdAt: dt('2026-03-31T20:00:00Z'),
        status: EnumDeliveryStatus.DROPPED_OFF,
        orderReference: 'ORD-DST-1',
        courierId: 'rider-1',
        partnerId: 'partner-1',
        pickupBusinessName: 'Nosh',
        pickupName: 'Nosh',
        pay: 410,
        tips: 0,
        totalCompensation: 410,
        currencyCode: 'EUR',
        dropoffLocation: { formattedAddress: 'Iasonos 12, Volos', area: 'Κέντρο', city: 'Volos' },
      },
      // Payout written in March BEFORE the first accept in April -> must land in April (first accept), never March.
      {
        id: 'd-pre-accept-payout',
        createdAt: dt('2026-03-31T20:50:00Z'),
        status: EnumDeliveryStatus.DROPPED_OFF,
        orderReference: 'ORD-DST-2',
        courierId: 'rider-1',
        partnerId: 'partner-1',
        pickupBusinessName: 'Nosh',
        pickupName: 'Nosh',
        pay: 300,
        tips: 0,
        totalCompensation: 300,
        currencyCode: 'EUR',
        dropoffLocation: { formattedAddress: 'Iasonos 12, Volos', area: 'Κέντρο', city: 'Volos' },
      },
      // Unlinked payout delivery for March/April spring-forward DST boundary (21:30 UTC 31 Mar = 00:30 Athens 1 Apr).
      {
        id: 'd-unlinked-spring-dst',
        createdAt: dt('2026-03-31T21:20:00Z'),
        status: EnumDeliveryStatus.CANCELED,
        orderReference: 'ORD-DST-3',
        courierId: 'rider-2',
        partnerId: 'partner-1',
        pickupBusinessName: 'Nosh',
        pickupName: 'Nosh',
        pay: 200,
        tips: 0,
        totalCompensation: 200,
        currencyCode: 'EUR',
        dropoffLocation: { formattedAddress: 'Iasonos 12, Volos', area: 'Κέντρο', city: 'Volos' },
      },
    ]
    db.deliveryEvent = [
      // Stored intentionally out of id order at identical createdAt (`sameMoment`).
      {
        id: 'ev-c',
        deliveryId: 'd-same-moment-dst',
        courierId: 'rider-1',
        type: EnumDeliveryEventType.ACCEPTED,
        oldStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
        transitionSuccessful: true,
        occurredAt: dt('2026-04-01T08:00:00Z'), // 2026-04 in Athens
        createdAt: sameMoment,
      },
      {
        id: 'ev-b',
        deliveryId: 'd-same-moment-dst',
        courierId: 'rider-1',
        type: EnumDeliveryEventType.REASSIGNED,
        oldStatus: EnumDeliveryStatus.ACCEPTED,
        transitionSuccessful: true,
        occurredAt: dt('2026-03-31T20:45:00Z'),
        createdAt: sameMoment,
      },
      {
        id: 'ev-a',
        deliveryId: 'd-same-moment-dst',
        courierId: 'rider-1',
        type: EnumDeliveryEventType.ACCEPTED,
        oldStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
        transitionSuccessful: true,
        occurredAt: dt('2026-03-31T20:30:00Z'), // 23:30 Athens on 31 Mar -> 2026-03
        createdAt: sameMoment,
      },
      {
        id: 'ev-d',
        deliveryId: 'd-same-moment-dst',
        courierId: 'rider-1',
        type: EnumDeliveryEventType.DROPPED_OFF,
        oldStatus: EnumDeliveryStatus.COURIER_ARRIVED_AT_DROPOFF_LOCATION,
        transitionSuccessful: true,
        occurredAt: dt('2026-04-01T08:20:00Z'),
        createdAt: dt('2026-04-01T08:20:01Z'),
      },
      // d-pre-accept-payout: first accept is in April (21:15 UTC 31 Mar = 00:15 Athens 1 Apr).
      {
        id: 'ev-pre-1',
        deliveryId: 'd-pre-accept-payout',
        courierId: 'rider-1',
        type: EnumDeliveryEventType.ACCEPTED,
        oldStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
        transitionSuccessful: true,
        occurredAt: dt('2026-03-31T21:15:00Z'),
        createdAt: dt('2026-03-31T21:15:01Z'),
      },
      {
        id: 'ev-pre-2',
        deliveryId: 'd-pre-accept-payout',
        courierId: 'rider-1',
        type: EnumDeliveryEventType.DROPPED_OFF,
        oldStatus: EnumDeliveryStatus.COURIER_ARRIVED_AT_DROPOFF_LOCATION,
        transitionSuccessful: true,
        occurredAt: dt('2026-03-31T21:40:00Z'),
        createdAt: dt('2026-03-31T21:40:01Z'),
      },
    ]
    db.courierCompensation = [
      // Written before the same-moment accepts on d-same-moment-dst -> falls back to ev-a (March 2026-03).
      {
        id: 'comp-before-same-moment',
        courierId: 'rider-1',
        deliveryId: 'd-same-moment-dst',
        createdAt: dt('2026-03-31T20:35:00Z'),
        amount: 115,
        currencyCode: 'EUR',
        reason: EnumCourierCompensationReason.REVIEW,
        policy: 'MANUAL_ADJUSTMENT',
        waitMinutes: null,
        settledAt: null,
        message: null,
      },
      // Written in March (20:55 UTC = 23:55 Athens 31 Mar) BEFORE d-pre-accept-payout's first accept in April:
      // must land on the first accept (2026-04), not its own March createdAt.
      {
        id: 'comp-before-first-accept',
        courierId: 'rider-1',
        deliveryId: 'd-pre-accept-payout',
        createdAt: dt('2026-03-31T20:55:00Z'),
        amount: 130,
        currencyCode: 'EUR',
        reason: EnumCourierCompensationReason.REVIEW,
        policy: 'MANUAL_ADJUSTMENT',
        waitMinutes: null,
        settledAt: null,
        message: null,
      },
      // Unlinked payout at 21:30 UTC on 31 Mar (= 00:30 Athens 1 Apr, UTC+3 after spring DST):
      // must land in 2026-04 (never 2026-03, even if machine TZ is UTC).
      {
        id: 'comp-unlinked-spring',
        courierId: 'rider-1',
        deliveryId: 'd-unlinked-spring-dst',
        createdAt: dt('2026-03-31T21:30:00Z'),
        amount: 160,
        currencyCode: 'EUR',
        reason: EnumCourierCompensationReason.REVIEW,
        policy: 'MANUAL_ADJUSTMENT',
        waitMinutes: null,
        settledAt: null,
        message: null,
      },
    ]

    const copy = await new DataCopyRepository(prismaStandIn(db)).riderCopy('rider-1')
    const months = ['2026-03', '2026-04'] as const
    const earningsCentsByMonth = Object.fromEntries(
      months.map((month) => [
        month,
        earningsMonthTotalCents({
          courierId: 'rider-1',
          month,
          deliveries: db.delivery as unknown as JobDeliveryRow[],
          events: db.deliveryEvent as unknown as JobEventRow[],
          compensations: db.courierCompensation as unknown as CompensationRow[],
          statusChanges: db.courierStatusChange as unknown as StatusChangeRow[],
        }),
      ])
    )
    // March has only comp-before-same-moment (115); April has both deliveries (410 + 300) + pre-accept payout (130) + unlinked spring payout (160).
    expect(earningsCentsByMonth['2026-03']).toBe(115)
    expect(earningsCentsByMonth['2026-04']).toBe(1000)

    const enText = readPdfText(await dataCopyPdf(copy, 'en', 'Volos Riders Co-op', dt('2026-12-19T08:00:00Z')))
    expect(pdfMonthTotals(enText, 'en')).toEqual({
      '2026-03': formatMoney(115, 'EUR', 'en'),
      '2026-04': formatMoney(1000, 'EUR', 'en'),
    })
  })

  test('clause (a): a delivered month that paid 0 cents shows under both Deliveries and Pay in the real PDF, while a cancelled-only month shows in neither', async () => {
    const db = fullWorld()
    const dt = (iso: string) => new Date(iso)
    db.delivery = [
      {
        id: 'd-zero-pay',
        createdAt: dt('2026-09-10T10:00:00Z'),
        status: EnumDeliveryStatus.DROPPED_OFF,
        orderReference: 'ORD-ZERO',
        courierId: 'rider-1',
        partnerId: 'partner-1',
        pickupBusinessName: 'Nosh',
        pickupName: 'Nosh',
        pay: 0,
        tips: 0,
        totalCompensation: 0,
        currencyCode: 'EUR',
        dropoffLocation: { formattedAddress: 'Iasonos 12, Volos', area: 'Κέντρο', city: 'Volos' },
      },
      {
        id: 'd-cancel-only',
        createdAt: dt('2026-10-10T10:00:00Z'),
        status: EnumDeliveryStatus.CANCELED,
        orderReference: 'ORD-CANC',
        courierId: 'rider-1',
        partnerId: 'partner-1',
        pickupBusinessName: 'Nosh',
        pickupName: 'Nosh',
        pay: 350,
        tips: 0,
        totalCompensation: 350,
        currencyCode: 'EUR',
        dropoffLocation: { formattedAddress: 'Iasonos 12, Volos', area: 'Κέντρο', city: 'Volos' },
      },
    ]
    db.deliveryEvent = [
      {
        id: 'ev-z1',
        deliveryId: 'd-zero-pay',
        courierId: 'rider-1',
        type: EnumDeliveryEventType.ACCEPTED,
        oldStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
        transitionSuccessful: true,
        occurredAt: dt('2026-09-10T10:05:00Z'),
        createdAt: dt('2026-09-10T10:05:01Z'),
      },
      {
        id: 'ev-c1',
        deliveryId: 'd-cancel-only',
        courierId: 'rider-1',
        type: EnumDeliveryEventType.ACCEPTED,
        oldStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
        transitionSuccessful: true,
        occurredAt: dt('2026-10-10T10:05:00Z'),
        createdAt: dt('2026-10-10T10:05:01Z'),
      },
    ]
    db.courierCompensation = []

    const copy = await new DataCopyRepository(prismaStandIn(db)).riderCopy('rider-1')
    const madeAt = dt('2026-12-19T08:00:00Z')
    const enText = readPdfText(await dataCopyPdf(copy, 'en', 'Co-op', madeAt))
    const elText = readPdfText(await dataCopyPdf(copy, 'el', 'Συνεταιρισμός', madeAt))

    expect(enText).toContain('Month: September 2026 · Delivered: 1')
    expect(enText).toContain('Month: September 2026 · For deliveries: €0.00 · Other pay: €0.00 · Total: €0.00')
    expect(enText).not.toContain('Month: October 2026')

    expect(elText).toContain('Μήνας: Σεπτέμβριος 2026 · Παραδόθηκαν: 1')
    expect(elText).toContain('Μήνας: Σεπτέμβριος 2026 · Για παραδόσεις: 0,00 € · Άλλες πληρωμές: 0,00 € · Σύνολο: 0,00 €')
    expect(elText).not.toContain('Μήνας: Οκτώβριος 2026')
  })

  test('clause (g): score, Score/Βαθμολογία, other riders pay, scaled values, zero/unlisted/add-on weights and unlisted keys stay out of data file and PDFs, while own figures and real weights stay', async () => {
    const db = fullWorld()
    // Unusual numbers so any leak in the JSON data file or extracted PDF text cannot hide.
    const assumedMeanPay = 17347
    const equalMeanPay = 28459
    const ownRiderPay = 1389
    const dt = (iso: string) => new Date(iso)

    db.offerReason = [
      // FAIRNESS with earningsAssumed true + zero weight + unlisted weight key:
      // score, centsPerHour, zero weight and unlisted weight stay out; positive listed weights stay.
      {
        courierId: 'rider-1',
        createdAt: dt('2026-11-01T10:00:00Z'),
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
          unlistedFairnessKey: 'unlisted-secret-42',
        },
        candidates: null,
      },
      // FAIRNESS with earningsEqual true + ONLY zero/unlisted weights:
      // score and centsPerHour stay out; weights becomes null.
      {
        courierId: 'rider-1',
        createdAt: dt('2026-11-02T10:00:00Z'),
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
      // FAIRNESS with both false: rider's own centsPerHour and real weights stay; score, scaled and unlisted stay out.
      {
        courierId: 'rider-1',
        createdAt: dt('2026-11-03T10:00:00Z'),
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
      // ADD_ON offer with stored score and weights: own extraKm/extraMinutes/carryingFood stay;
      // score, ALL stored weights, freeRiderFound, policy and unlisted keys stay out.
      {
        courierId: 'rider-1',
        createdAt: dt('2026-11-04T10:00:00Z'),
        kind: 'ADD_ON',
        strategy: 'FAIRNESS',
        score: 0.619,
        weights: { roadTime: 65, earnings: 35, unlistedAddOnWeight: 25 },
        values: {
          currentDeliveryId: 'd-oct-to-nov',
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
    ]

    const madeAt = new Date('2026-12-19T08:00:00Z')
    const copy = await new DataCopyRepository(prismaStandIn(db)).riderCopy('rider-1')
    const jsonText = copyJson(copy, madeAt).toString('utf8')
    const enPdfText = readPdfText(await dataCopyPdf(copy, 'en', 'Volos Riders Co-op', madeAt))
    const elPdfText = readPdfText(await dataCopyPdf(copy, 'el', 'Συνεταιρισμός Βόλου', madeAt))

    for (const output of [jsonText, enPdfText, elPdfText]) {
      // Strip whitespace and JSON-escaped quotes so PDF line wraps and nested JSON strings use the same token form.
      const compact = output.replace(/\s+/g, '').replace(/\\"/g, '"')
      // Planted scores, rating words, other riders' mean pay, scaled figures, zero/unlisted/add-on weights and unlisted keys must never appear.
      for (const forbidden of [
        '0.371',
        '0.512',
        '0.245',
        '0.619',
        '"score"',
        'Score',
        'score:',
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
        'unlistedFairnessKey',
        'unlisted-secret-42',
        'anotherUnlistedKey',
        'unlisted-secret-99',
        'unlistedAddOnKey',
        'unlisted-addon-77',
      ]) {
        expect(compact).not.toContain(forbidden)
      }

    }

    // Row 388: the PDF writes money as money, so a leaked figure would read as euros, and a scaled one with a comma.
    for (const output of [enPdfText, elPdfText]) {
      const compact = output.replace(/\s+/g, '')
      for (const forbidden of ['173.47', '173,47', '284.59', '284,59', '0,371', '0,512', '0,245', '0,619', '0,987', '0,777']) {
        expect(compact).not.toContain(forbidden)
      }
      for (const forbidden of ['roadtime:65', 'χρόνοςδιαδρομής:65', 'earnings:35', 'αποδοχές:35']) {
        expect(compact).not.toContain(forbidden)
      }
    }

    // The data file: the rider's own centsPerHour (when both flags are false), real weights and add-on figures stay.
    const compactJson = jsonText.replace(/\s+/g, '').replace(/\\"/g, '"')
    for (const kept of [
      String(ownRiderPay),
      '"roadTime":50,"earnings":30,"shift":20',
      '"roadTime":50,"earnings":30,"waiting":20',
      'extraKm',
      'extraMinutes',
      'carryingFood',
    ]) {
      expect(compactJson).toContain(kept)
    }

    // In the parsed JSON data file, check the exact values, weights, and absence of `score` on every offer row.
    const parsedJson = JSON.parse(jsonText) as { sections: { key: string; rows: Row[] }[] }
    const offerRows = parsedJson.sections.find((s) => s.key === 'offerReasons')?.rows ?? []
    expect(offerRows).toHaveLength(4)
    for (const row of offerRows) {
      expect(row).not.toHaveProperty('score')
    }
    expect(JSON.parse(String(offerRows[0]?.weights))).toEqual({ roadTime: 50, earnings: 30, shift: 20 })
    expect(JSON.parse(String(offerRows[0]?.values))).not.toHaveProperty('centsPerHour')
    expect(offerRows[1]?.weights).toBeNull()
    expect(JSON.parse(String(offerRows[1]?.values))).not.toHaveProperty('centsPerHour')
    expect(JSON.parse(String(offerRows[2]?.weights))).toEqual({ roadTime: 50, earnings: 30, waiting: 20 })
    expect(JSON.parse(String(offerRows[2]?.values))).toHaveProperty('centsPerHour', ownRiderPay)
    expect(offerRows[3]?.weights).toBeNull()
    expect(JSON.parse(String(offerRows[3]?.values))).toEqual({
      extraKm: 1.4,
      extraMinutes: 4,
      carryingFood: true,
    })

    // In the PDFs the same figures are there, in words (row 388).
    for (const kept of [
      'Weights: road time: 50, earnings: 30, your booked shift: 20',
      'Weights: road time: 50, earnings: 30, waiting: 20',
      'earnings per hour: €13.89',
      'extra km: 1.4',
      'extra minutes: 4',
      'you were carrying food: yes',
    ]) {
      expect(enPdfText).toContain(kept)
    }
    for (const kept of [
      'Συντελεστές: χρόνος διαδρομής: 50, αποδοχές: 30, η κλεισμένη βάρδιά σας: 20',
      'Συντελεστές: χρόνος διαδρομής: 50, αποδοχές: 30, αναμονή: 20',
      'αποδοχές ανά ώρα: 13,89 €',
      'επιπλέον χλμ: 1,4',
      'επιπλέον λεπτά: 4',
      'μεταφέρατε φαγητό: ναι',
    ]) {
      expect(elPdfText).toContain(kept)
    }
  })

  test('clauses (a) & (e): a delivered job with no accept on record falls back to its own createdAt month in the real PDF', async () => {
    const db = fullWorld()
    db.delivery = [
      ...(db.delivery ?? []),
      {
        id: 'd-legacy-no-accept',
        createdAt: new Date('2026-09-18T10:00:00Z'),
        status: EnumDeliveryStatus.DROPPED_OFF,
        orderReference: 'ORD-OLD',
        courierId: 'rider-1',
        partnerId: 'partner-1',
        pickupBusinessName: 'Nosh',
        pickupName: 'Nosh',
        pay: 320,
        tips: 80,
        totalCompensation: 320,
        currencyCode: 'EUR',
        dropoffLocation: { formattedAddress: 'Iasonos 12, Volos', area: 'Κέντρο', city: 'Volos' },
      },
    ]

    const copy = await new DataCopyRepository(prismaStandIn(db)).riderCopy('rider-1')
    const pdfText = readPdfText(await dataCopyPdf(copy, 'en', 'Co-op', new Date('2026-12-19T08:00:00Z')))
    expect(pdfText).toContain('Month: September 2026 · Delivered: 1')
    expect(pdfText).toContain('Month: September 2026 · For deliveries: €4.00 · Other pay: €0.00 · Total: €4.00')
  })

  test('clauses (b), (d), (e), (f) & (g): real repository -> real PDF text and JSON hold photos, ordered SOS times, product reports, flags and zero planted secrets', async () => {
    const db = fullWorld()
    const repo = new DataCopyRepository(prismaStandIn(db))
    const madeAt = new Date('2026-12-19T08:00:00Z')

    const rider = await repo.riderCopy('rider-1')
    const customer = await repo.customerCopy({
      deliveryIds: ['d-oct-to-nov', 'd-nov-midnight'],
      quoteIds: ['q-unused'],
      savedCustomerIds: ['sc-1'],
    })
    const restaurant = await repo.restaurantCopy('partner-1')

    const riderPdfEn = readPdfText(await dataCopyPdf(rider, 'en', 'Volos Co-op', madeAt))
    const riderPdfEl = readPdfText(await dataCopyPdf(rider, 'el', 'Συνεταιρισμός Βόλου', madeAt))
    const riderJson = copyJson(rider, madeAt).toString('utf8')

    const customerPdfEn = readPdfText(await dataCopyPdf(customer, 'en', 'Volos Co-op', madeAt))
    const customerJson = copyJson(customer, madeAt).toString('utf8')

    const restaurantPdfEl = readPdfText(await dataCopyPdf(restaurant, 'el', 'Συνεταιρισμός Βόλου', madeAt))
    const restaurantJson = copyJson(restaurant, madeAt).toString('utf8')

    // Clause (b): complaint with photo says one is held in PDF & JSON; without photo says no; photoKey in neither.
    expect(riderPdfEn).toContain('Customer photo complaint')
    expect(riderPdfEn).toContain('A photo is held: yes')
    expect(riderPdfEn).toContain('A photo is held: no')
    expect(riderPdfEl).toContain('Κρατείται φωτογραφία: ναι')
    expect(riderPdfEl).toContain('Κρατείται φωτογραφία: όχι')
    expect(customerPdfEn).toContain('A photo is held: yes')
    expect(customerPdfEn).toContain('A photo is held: no')
    expect(customerJson).toContain('"photoHeld": true')
    expect(customerJson).toContain('"photoHeld": false')
    for (const output of [riderPdfEn, riderPdfEl, riderJson, customerPdfEn, customerJson]) {
      expect(output).not.toContain('secret-photo-address-909.jpg')
    }

    // Clause (d): SOS positions carry their time and come oldest first (10:01 before 10:05) in both PDF and JSON. Row 388: the PDF writes Athens
    // date and time; the data file keeps the ISO times.
    for (const [output, earlier, later] of [
      [riderPdfEn, '11/11/2026 12:01:00', '11/11/2026 12:05:00'],
      [riderPdfEl, '11/11/2026 12:01:00', '11/11/2026 12:05:00'],
      [riderJson, '2026-11-11T10:01:00.000Z', '2026-11-11T10:05:00.000Z'],
    ] as const) {
      expect(output.indexOf(earlier)).toBeGreaterThan(-1)
      expect(output.indexOf(later)).toBeGreaterThan(output.indexOf(earlier))
    }

    // Clause (f): product reports (own only) and rider address note flags appear in both PDF and JSON.
    expect(riderPdfEn).toContain('Wrong or missing items you reported')
    expect(riderPdfEn).toContain('Tzatziki')
    expect(riderPdfEn).not.toContain('Moussaka')
    expect(riderPdfEn).toContain('Address notes you flagged')
    expect(riderPdfEn).toContain('Building is gone')

    expect(restaurantPdfEl).toContain('Λάθος προϊόντα ή ελλείψεις που αναφέρατε')
    expect(restaurantPdfEl).toContain('Moussaka')
    expect(restaurantPdfEl).not.toContain('Tzatziki')
    expect(restaurantJson).toContain('Moussaka')
    expect(restaurantJson).not.toContain('Tzatziki')

    // Clause (g): no planted id of another person, admin-filed product report, or matcher score leaks into PDF text or JSON.
    const plantedSecrets = [
      '0.88',
      '0.65',
      '"score"',
      'Score',
      'Βαθμολογία',
      'PlantedAdminReportItem',
      'planted-admin-hand-offer-id',
      'planted-admin-status-id',
      'planted-admin-pr-resolver',
      'planted-candidate-rider-id',
      'planted-note-author-id',
      'planted-other-rider-comp',
      'Hidden author text',
      'secret-password-hash',
      'Eleni Customer',
    ]
    for (const secret of plantedSecrets) {
      expect(riderJson).not.toContain(secret)
      expect(riderPdfEn).not.toContain(secret)
      expect(riderPdfEl).not.toContain(secret)
    }
  })

  describe('row 298: the jobs the rider no longer holds, real repository to real files', () => {
    const madeAt = new Date('2026-12-19T08:00:00Z')
    const jobsIn = (copy: DataCopy) => copy.sections.find((section) => section.key === 'jobsNotHeld')?.rows ?? []

    test('clause (b): each ending and its time are what real Earnings shows for the same job', async () => {
      const { deliveries, events } = jobsLost()
      const db: Record<string, Row[]> = { ...fullWorld(), delivery: deliveries, deliveryEvent: events }
      const copy = await new DataCopyRepository(prismaStandIn(db)).riderCopy('rider-1')

      // The last job on each delivery, by when Earnings says it was accepted.
      const last = new Map<string, WorkedJob>()
      for (const job of earningsJobs('rider-1', db)) {
        const seen = last.get(job.deliveryId)
        if (!seen || job.acceptedAt > seen.acceptedAt) last.set(job.deliveryId, job)
      }
      const shown = [...last.values()]
        .map((job) => ({ accepted: job.acceptedAt, ended: job.endedAt, howEnded: job.endLabel }))
        .sort((a, b) => a.accepted.getTime() - b.accepted.getTime())
      // Earnings really had every one of them, each ended, in four different ways (row 299 adds BACK_TO_WAITING).
      expect(shown).toHaveLength(deliveries.length)
      expect(shown.every((job) => job.ended !== null)).toBe(true)
      expect(new Set(shown.map((job) => job.howEnded))).toEqual(
        new Set(['HANDED_BACK', 'REMOVED', 'REASSIGNED', 'BACK_TO_WAITING'])
      )

      expect(jobsIn(copy).map(({ accepted, ended, howEnded }) => ({ accepted, ended, howEnded }))).toEqual(shown)
    })

    test('clause (c): nothing of what happened next is in the data file or in either PDF', async () => {
      const { deliveries, events } = jobsLost()
      // One more with no ending of theirs on record: the order's last event is the other rider's drop off.
      const noEnd = { ...deliveries[0], id: 'l-no-end', createdAt: new Date('2026-11-12T14:00:00Z') }
      const noEndEvents = [
        {
          ...events[0],
          id: 'ev-no-end-0',
          deliveryId: 'l-no-end',
          occurredAt: new Date('2026-11-12T14:05:00Z'),
          createdAt: new Date('2026-11-12T14:05:00Z'),
        },
        {
          ...events[0],
          id: 'ev-no-end-1',
          deliveryId: 'l-no-end',
          courierId: FINISHER,
          type: EnumDeliveryEventType.DROPPED_OFF,
          occurredAt: new Date(FINISHER_DROP_OFF),
          createdAt: new Date(FINISHER_DROP_OFF),
        },
      ]
      const full = fullWorld()
      const db: Record<string, Row[]> = {
        ...full,
        // Only these deliveries, so an order's final status found anywhere in a file is one of theirs.
        delivery: [...deliveries, noEnd],
        deliveryEvent: [...events, ...noEndEvents],
        courierCompensation: [
          ...(full.courierCompensation ?? []).map((row) => ({ ...row, courierId: FINISHER, amount: 6173 })),
        ],
      }
      const copy = await new DataCopyRepository(prismaStandIn(db)).riderCopy('rider-1')
      expect(jobsIn(copy)).toHaveLength(deliveries.length + 1)
      const json = copyJson(copy, madeAt).toString('utf8')
      const pdfEn = readPdfText(await dataCopyPdf(copy, 'en', 'Co-op', madeAt))
      const pdfEl = readPdfText(await dataCopyPdf(copy, 'el', 'Co-op', madeAt))
      // The jobs are really on both pages.
      expect(pdfEn.split(`${COPY_LABELS.en.fields.howEnded}:`)).toHaveLength(deliveries.length + 2)
      expect(pdfEl.split(`${COPY_LABELS.el.fields.howEnded}:`)).toHaveLength(deliveries.length + 2)

      const next = [
        FINISHER,
        // Their pay, tips and total, as cents and as money in either language.
        ...[
          '7431',
          '74.31',
          '74,31',
          '1291',
          '12.91',
          '12,91',
          '8615',
          '86.15',
          '86,15',
          '9906',
          '99.06',
          '99,06',
          '6173',
          '61.73',
          '61,73',
        ],
        // When they took it and dropped it off: stored, and as Athens shows it.
        ...['19:47', '21:47', '19:21', '21:21'],
        // How the order ended, as a code and in words.
        'DROPPED_OFF',
        'CANCELED',
        ...(['en', 'el'] as const).flatMap((lang) => [
          translate(lang, 'server.enum.deliveryStatus.DROPPED_OFF'),
          translate(lang, 'server.enum.deliveryStatus.CANCELED'),
          STATEMENT_LABELS[lang].ends.DELIVERED,
          STATEMENT_LABELS[lang].ends.CANCELLED,
        ]),
        // The customer, their door, and the order's own ids.
        ...['Planted', 'planted-floor', 'PLANTED', '6955555555', 'Plantedstreet'],
        ...deliveries.map((row) => String(row.id)),
      ]
      for (const [file, content] of Object.entries({ json, pdfEn, pdfEl })) {
        expect([file, next.filter((secret) => content.includes(secret))]).toEqual([file, []])
      }
    })

    test('clause (d): the monthly totals and the delivered counts are the same with and without these jobs', async () => {
      const { deliveries, events } = jobsLost()
      const full = fullWorld()
      const without = await new DataCopyRepository(prismaStandIn(full)).riderCopy('rider-1')
      const withJobs = await new DataCopyRepository(
        prismaStandIn({
          ...full,
          delivery: [...(full.delivery ?? []), ...deliveries],
          deliveryEvent: [...(full.deliveryEvent ?? []), ...events],
        })
      ).riderCopy('rider-1')
      expect(jobsIn(withJobs)).toHaveLength(jobsIn(without).length + deliveries.length)

      const monthLines = async (copy: DataCopy, lang: 'en' | 'el') => {
        const page = readPdfText(await dataCopyPdf(copy, lang, 'Co-op', madeAt))
        const counts = page.match(/(Month|Μήνας): \S+ \d{4} · (Delivered|Παραδόθηκαν): \d+/g) ?? []
        return { counts, totals: pdfMonthTotals(page, lang) }
      }
      for (const lang of ['en', 'el'] as const) {
        const before = await monthLines(without, lang)
        expect(before.counts).toHaveLength(3)
        expect(Object.keys(before.totals)).toHaveLength(3)
        expect(await monthLines(withJobs, lang)).toEqual(before)
      }
    })

    test('copyCounts, kept in the download record, counts these jobs apart from the deliveries', async () => {
      const { deliveries, events } = jobsLost()
      const full = fullWorld()
      const db: Record<string, Row[]> = {
        ...full,
        delivery: [...(full.delivery ?? []).filter((row) => row.id === 'd-dec-ok'), ...deliveries],
        deliveryEvent: [...(full.deliveryEvent ?? []).filter((row) => row.deliveryId === 'd-dec-ok'), ...events],
      }
      const counts = copyCounts(await new DataCopyRepository(prismaStandIn(db)).riderCopy('rider-1'))
      expect(counts.jobsNotHeld).toBe(deliveries.length)
      expect(counts.deliveries).toBe(1)
    })

    test('clause (g): the real PDFs word the section, and a job with no known end has no end line', async () => {
      const { deliveries, events } = jobsLost()
      const db: Record<string, Row[]> = {
        ...fullWorld(),
        delivery: deliveries.slice(0, 2),
        // The first job handed back; the second with no ending of theirs, only a later tap by the other rider.
        deliveryEvent: events
          .filter((ev) => ev.deliveryId === 'l-back' || ev.id === 'ev-l-removed-0' || ev.id === 'ev-l-removed-3')
          .map((ev) => (ev.id === 'ev-l-removed-3' ? { ...ev, type: EnumDeliveryEventType.PICKED_UP } : ev)),
      }
      const copy = await new DataCopyRepository(prismaStandIn(db)).riderCopy('rider-1')
      expect(jobsIn(copy).map((job) => job.howEnded)).toEqual(['HANDED_BACK', 'ENDED'])

      for (const lang of ['en', 'el'] as const) {
        const { sections, fields } = COPY_LABELS[lang]
        const { ends } = STATEMENT_LABELS[lang]
        const page = readPdfText(await dataCopyPdf(copy, lang, 'Co-op', madeAt))
        const part = page.slice(page.indexOf(sections.jobsNotHeld))
        // 06:15 UTC is 08:15 in Athens.
        expect(part).toContain(`${fields.ended}: 12/11/2026 08:15 · ${fields.howEnded}: ${ends.HANDED_BACK}`)
        expect(part).toContain(`${fields.accepted}: 12/11/2026 09:05 · ${fields.howEnded}: ${ends.ENDED}`)
        expect(page.split(`${fields.ended}:`)).toHaveLength(2)
        for (const raw of ['HANDED_BACK', 'howEnded:', 'ended:', 'jobsNotHeld']) expect(page).not.toContain(raw)
      }
    })

    test('row 299: real PDFs word BACK_TO_WAITING with its time, own-accept-only as ENDED with no time, and another rider finish never as delivered', async () => {
      const { deliveries, events } = jobsLost()
      const stopped = deliveries.find((d) => d.id === 'l-stopped')!
      const ownOnly = {
        ...deliveries[0],
        id: 'l-own-only-299',
        createdAt: new Date('2026-11-12T15:00:00Z'),
        courierId: null,
        status: EnumDeliveryStatus.CANCELED,
      }
      const otherFinished = {
        ...deliveries[0],
        id: 'l-other-done-299',
        createdAt: new Date('2026-11-12T16:00:00Z'),
        courierId: FINISHER,
        status: EnumDeliveryStatus.DROPPED_OFF,
      }
      const db: Record<string, Row[]> = {
        ...fullWorld(),
        delivery: [stopped, ownOnly, otherFinished],
        deliveryEvent: [
          ...events.filter((ev) => ev.deliveryId === 'l-stopped'),
          // Own accept only: no later event at all.
          {
            id: 'ev-299-own',
            deliveryId: 'l-own-only-299',
            courierId: 'rider-1',
            type: EnumDeliveryEventType.ACCEPTED,
            oldStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
            transitionSuccessful: true,
            occurredAt: new Date('2026-11-12T15:05:00Z'),
            createdAt: new Date('2026-11-12T15:05:00Z'),
          },
          // Another rider dropped it off with no end of this rider's on record.
          {
            id: 'ev-299-other-acc',
            deliveryId: 'l-other-done-299',
            courierId: 'rider-1',
            type: EnumDeliveryEventType.ACCEPTED,
            oldStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
            transitionSuccessful: true,
            occurredAt: new Date('2026-11-12T16:05:00Z'),
            createdAt: new Date('2026-11-12T16:05:00Z'),
          },
          {
            id: 'ev-299-other-drop',
            deliveryId: 'l-other-done-299',
            courierId: FINISHER,
            type: EnumDeliveryEventType.DROPPED_OFF,
            oldStatus: EnumDeliveryStatus.ON_THE_WAY,
            transitionSuccessful: true,
            occurredAt: new Date(FINISHER_DROP_OFF),
            createdAt: new Date(FINISHER_DROP_OFF),
          },
        ],
      }

      const copy = await new DataCopyRepository(prismaStandIn(db)).riderCopy('rider-1')
      expect(jobsIn(copy).map(({ ended, howEnded }) => ({ ended, howEnded }))).toEqual([
        { ended: new Date('2026-11-12T10:19:00Z'), howEnded: 'BACK_TO_WAITING' },
        { ended: null, howEnded: 'ENDED' },
        { ended: null, howEnded: 'ENDED' },
      ])

      const pdfEn = readPdfText(await dataCopyPdf(copy, 'en', 'Co-op', madeAt))
      const pdfEl = readPdfText(await dataCopyPdf(copy, 'el', 'Συνεταιρισμός', madeAt))

      // 10:19 UTC is 12:19 Athens; only the BACK_TO_WAITING job prints an end time (the two ENDED jobs omit it).
      expect(pdfEn).toContain('Ended for you: 12/11/2026 12:19 · How it ended for you: Back to waiting')
      expect(pdfEn.split('Ended for you:')).toHaveLength(2)
      expect(pdfEn).toContain('Accepted: 12/11/2026 17:05 · How it ended for you: Ended')
      expect(pdfEn).toContain('Accepted: 12/11/2026 18:05 · How it ended for you: Ended')
      expect(pdfEn).not.toContain('BACK_TO_WAITING')
      expect(pdfEn).not.toContain('How it ended for you: Delivered')

      expect(pdfEl).toContain(
        `${COPY_LABELS.el.fields.ended}: 12/11/2026 12:19 · Πώς τελείωσε για εσάς: Ξανά σε αναμονή`
      )
      expect(pdfEl.split(`${COPY_LABELS.el.fields.ended}:`)).toHaveLength(2)
      expect(pdfEl).toContain('Αποδοχή: 12/11/2026 17:05 · Πώς τελείωσε για εσάς: Τελείωσε')
      expect(pdfEl).toContain('Αποδοχή: 12/11/2026 18:05 · Πώς τελείωσε για εσάς: Τελείωσε')
      expect(pdfEl).not.toContain('BACK_TO_WAITING')
      expect(pdfEl).not.toContain('Πώς τελείωσε για εσάς: Παραδόθηκε')
    })
  })

  // Clause (c): guard that walks every section and every field of full copies made by the real DataCopyRepository.
  // Deleting any English or Greek label or adding an unlabelled field to any copy row MUST fail this test.
  describe('clause (c): every section and field a real copy can hold has both English and Greek labels', () => {
    let allCopies: DataCopy[]

    beforeAll(async () => {
      const repo = new DataCopyRepository(prismaStandIn(fullWorld()))
      allCopies = await Promise.all([
        repo.customerCopy({ deliveryIds: ['d-oct-to-nov'], quoteIds: ['q-unused'], savedCustomerIds: ['sc-1'] }),
        repo.riderCopy('rider-1'),
        repo.restaurantCopy('partner-1'),
      ])
    })

    // Row 388: the sweep over the three real copies, with stored values the schema really allows.
    test.each(['en', 'el'] as const)('row 388: no code, JSON or ISO date is left on any %s PDF', async (language) => {
      const db = fullWorld()
      const [rider] = db.courier ?? []
      Object.assign((rider as { settings: Row }).settings, {
        vehicleType: 'SCOOTER',
        deliveryPreferences: ['FRAGILE', 'LARGE_ORDERS'],
        earningGoals: { daily: 4000, weekly: 20000 },
      })
      db.deliveryRemovalRequest = (db.deliveryRemovalRequest ?? []).map((row) => ({ ...row, labelEl: 'Σκασμένο λάστιχο' }))
      db.splitRequest = (db.splitRequest ?? []).map((row) => ({
        ...row,
        status: 'CONFIRMED',
        proposedLegs: [{ boxSize: 'LARGE' }, { boxSize: 'SMALL' }],
        finalLegs: null,
      }))
      // A bill's reference is the co-op's own text; this one carries no date of its own.
      db.partnerBill = (db.partnerBill ?? []).map((row) => ({ ...row, reference: 'BILL-7' }))
      const repo = new DataCopyRepository(prismaStandIn(db))
      const copies = await Promise.all([
        repo.customerCopy({ deliveryIds: ['d-oct-to-nov'], quoteIds: ['q-unused'], savedCustomerIds: ['sc-1'] }),
        repo.riderCopy('rider-1'),
        repo.restaurantCopy('partner-1'),
      ])
      for (const copy of copies) {
        const page = readPdfText(await dataCopyPdf(copy, language, 'Co-op', new Date('2026-12-19T08:00:00Z')))
        expect(page.match(/[A-Z]{2,}_[A-Z_]+/g)).toBeNull()
        expect(page.match(/[{}[\]"]/g)).toBeNull()
        expect(page.match(/\bnull\b|\d{4}-\d{2}(-\d{2})?/g)).toBeNull()
        for (const code of ['ONLINE', 'OFFLINE', 'BOOKED', 'SINGLE', 'FAIRNESS', 'ADMIN', 'RUDE', 'UPHELD', 'ANSWERED']) {
          expect([code, new RegExp(`\\b${code}\\b`).test(page)]).toEqual([code, false])
        }
      }
    })

    test('row 388: a removal reason is kept in both languages in the data file and printed in one', async () => {
      const db = fullWorld()
      db.deliveryRemovalRequest = (db.deliveryRemovalRequest ?? []).map((row) => ({ ...row, labelEl: 'Σκασμένο λάστιχο' }))
      const rider = await new DataCopyRepository(prismaStandIn(db)).riderCopy('rider-1')
      const madeAt = new Date('2026-12-19T08:00:00Z')

      const file = copyJson(rider, madeAt).toString('utf8')
      expect(file).toContain('"reason": "Flat tyre"')
      expect(file).toContain('"reasonEl": "Σκασμένο λάστιχο"')
      // The file keeps its codes and ISO dates.
      expect(file).toContain('"status": "APPROVED"')
      expect(file).toContain('"date": "2026-11-01"')

      const greek = readPdfText(await dataCopyPdf(rider, 'el', 'Συνεταιρισμός', madeAt))
      const english = readPdfText(await dataCopyPdf(rider, 'en', 'Co-op', madeAt))
      expect(greek).toContain('Λόγος: Σκασμένο λάστιχο')
      expect(greek).not.toContain('Flat tyre')
      expect(english).toContain('Reason: Flat tyre')
      expect(english).not.toContain('Σκασμένο λάστιχο')
      expect(greek).not.toContain(COPY_LABELS.el.fields.reasonEl)
      expect(english).not.toContain(COPY_LABELS.en.fields.reasonEl)
    })

    test('walks every field of full customer, rider and restaurant copies and verifies both EN and EL labels exist', () => {
      const missingSectionLabels: string[] = []
      const missingFieldLabels: string[] = []
      const emptySections: string[] = []

      for (const copy of allCopies) {
        for (const section of copy.sections) {
          // Guard against a silent gap in the fixture: every section must produce at least one row to inspect.
          if (section.rows.length === 0) {
            emptySections.push(`${copy.subjectKind}.${section.key}`)
          }
          for (const lang of ['en', 'el'] as const) {
            const sectionLabel = COPY_LABELS[lang].sections[section.key]
            if (typeof sectionLabel !== 'string' || sectionLabel.trim() === '') {
              missingSectionLabels.push(`${lang}.sections.${section.key}`)
            }
          }
          for (const row of section.rows) {
            for (const field of Object.keys(row)) {
              for (const lang of ['en', 'el'] as const) {
                const fieldLabel = COPY_LABELS[lang].fields[field]
                if (typeof fieldLabel !== 'string' || fieldLabel.trim() === '') {
                  missingFieldLabels.push(`${lang}.fields.${field} (in ${copy.subjectKind}.${section.key})`)
                }
              }
            }
          }
        }
      }

      expect(emptySections).toEqual([])
      expect(missingSectionLabels).toEqual([])
      expect(missingFieldLabels).toEqual([])
    })

    test('row 298: the walk above sees a job the rider no longer holds, with all six fields filled', () => {
      const rows = allCopies[1]?.sections.find((section) => section.key === 'jobsNotHeld')?.rows ?? []
      expect(rows.length).toBeGreaterThan(0)
      expect(Object.keys(rows[0] ?? {}).sort()).toEqual(['accepted', 'area', 'date', 'ended', 'howEnded', 'restaurant'])
      expect(Object.values(rows[0] ?? {}).filter((value) => value === null || value === '')).toEqual([])
    })

    test('EN and EL label maps have identical section and field keys with no blank entries and no score label', () => {
      expect(Object.keys(COPY_LABELS.el.sections).sort()).toEqual(Object.keys(COPY_LABELS.en.sections).sort())
      expect(Object.keys(COPY_LABELS.el.fields).sort()).toEqual(Object.keys(COPY_LABELS.en.fields).sort())
      for (const lang of ['en', 'el'] as const) {
        expect(COPY_LABELS[lang].fields).not.toHaveProperty('score')
        for (const [k, v] of Object.entries(COPY_LABELS[lang].sections)) {
          expect([`${lang}.sections.${k}`, v.trim().length > 0]).toEqual([`${lang}.sections.${k}`, true])
        }
        for (const [k, v] of Object.entries(COPY_LABELS[lang].fields)) {
          expect([`${lang}.fields.${k}`, v.trim().length > 0]).toEqual([`${lang}.fields.${k}`, true])
          expect(v).not.toMatch(/\bscore\b/i)
          expect(v).not.toContain('Βαθμολογία')
        }
      }
    })

    test('Greek PDFs of all three full copies render Greek labels for settings, offer reasons, product reports and flags with no raw keys or score wording', async () => {
      const madeAt = new Date('2026-12-19T08:00:00Z')
      const greekPdfs = await Promise.all(
        allCopies.map(async (copy) => readPdfText(await dataCopyPdf(copy, 'el', 'Συνεταιρισμός', madeAt)))
      )
      const combinedGreek = greekPdfs.join('\n')

      // Settings & offer reason labels that were previously missing in Greek.
      for (const expectedGreek of [
        'Όχημα:',
        'Προτιμώμενες περιοχές:',
        'Προτιμήσεις παράδοσης:',
        'Προτιμήσεις φαγητού:',
        'Στόχοι αμοιβής:',
        'Ταχύτητα παράδοσης:',
        'Πώς επιλέχθηκε:',
        'Συντελεστές:',
        'Τα στοιχεία σας:',
        'Κρατείται φωτογραφία:',
        'Προϊόν:',
      ]) {
        expect(combinedGreek).toContain(expectedGreek)
      }

      // Neither raw internal field keys nor banned rating wording may appear on the Greek PDF pages.
      for (const forbidden of [
        'Βαθμολογία',
        'Score',
        'vehicleType:',
        'preferredAreas:',
        'deliveryPreferences:',
        'foodPreferences:',
        'earningGoals:',
        'deliverySpeed:',
        'strategy:',
        'score:',
        'weights:',
        'values:',
        'photoHeld:',
      ]) {
        expect(combinedGreek).not.toContain(forbidden)
      }
    })
  })
})

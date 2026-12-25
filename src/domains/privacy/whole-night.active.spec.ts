import { Logger } from '@nestjs/common'
import { ChatDomainService } from 'src/domains/chat/chat.domain.service'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { eventText } from 'src/domains/delivery-event/event-text'
import { CaseTextErasureRepository } from 'src/persistence/repositories/case-text-erasure.repository'
import { CustomerErasureRepository } from 'src/persistence/repositories/customer-erasure.repository'
import { DataRequestRepository } from 'src/persistence/repositories/data-request.repository'
import { DataSubjectRepository } from 'src/persistence/repositories/data-subject.repository'
import { FormerPeopleErasureRepository } from 'src/persistence/repositories/former-people-erasure.repository'
import { LocationRepository } from 'src/persistence/repositories/location.repository'
import { OldRecordsErasureRepository } from 'src/persistence/repositories/old-records-erasure.repository'
import { RetentionRunRepository } from 'src/persistence/repositories/retention-run.repository'
import { PartnerWebhookMessageRepository } from 'src/persistence/repositories/partner-webhook-message.repository'
import { UnusedQuoteErasureRepository } from 'src/persistence/repositories/unused-quote-erasure.repository'
import { CaseTextEraserService } from './case-text-eraser.service'
import { CustomerEraserService } from './customer-eraser.service'
import { FormerPeopleEraserService } from './former-people-eraser.service'
import { OldRecordsEraserService } from './old-records-eraser.service'
import { addDelivery, addEvent, addressRow, CUSTOMER_SECRETS, FakeDatabase, Row } from './privacy-fixtures.spec'
import { PrivacyRetentionService } from './privacy-retention.service'
import { RequestedErasureService } from './requested-erasure.service'
import { RetentionRunService } from './retention-run.service'
import { UnusedQuoteEraserService } from './unused-quote-eraser.service'

// The whole night of spec 0078 with every real eraser on one database, as `privacy-retention` runs it at 04:40.
const NOW = new Date('2026-12-16T02:40:00Z')
const yearsAgo = (years: number) => new Date(`${2026 - years}-12-01T18:00:00Z`)
const WORDS = 'he shouted at Maria on the stairs'

// Each job, what makes it fail, and how to see that it has erased its own thing.
const JOBS: [string, (write: string) => boolean, (db: FakeDatabase) => boolean][] = [
  // Slice 3 (AC-17): first, what a person asked to erase and could not go at once.
  ['requested-erasure', (write) => write === 'savedCustomer.deleteMany', (db) => !db.has('savedCustomer', 'sc-asked')],
  [
    'customer-details-retention',
    (write) => write === 'delivery.update',
    (db) => db.get('delivery', 'd1').customerErasedAt !== null,
  ],
  [
    'unused-quote-retention',
    (write) => write === 'deliveryQuote.sql delete',
    (db) => !db.has('deliveryQuote', 'unused'),
  ],
  ['case-text-retention', (write) => write === 'complaint.updateMany', (db) => db.get('complaint', 'c1').text === ''],
  [
    'offer-comparison-retention',
    (write) => write === 'offerReason.updateMany',
    (db) => db.get('offerReason', 'o3').candidates === null,
  ],
  [
    'old-records-retention',
    (write) => write === 'courierStatusChange.sql delete',
    (db) => !db.has('courierStatusChange', 's1'),
  ],
  [
    'former-people-retention',
    (write) => write === 'courier.update',
    (db) => db.get('courier', 'rider-1').firstName === 'Πρώην διανομέας',
  ],
  // Spec 0079 (AC-14): last, messages to restaurants' own systems, an order's rows together once all are old.
  [
    'partner-webhook-message-retention',
    (write) => write === 'partnerWebhookMessage.sql delete',
    () => !webhookMessages.some((row) => row.id === 'msg-old'),
  ],
]

// Spec 0079: the message rows. The fake database reads only the SQL of spec 0078, so the step's own statement is
// played here by a fake repository (the statement itself is checked in the repository's own test).
let webhookMessages: Row[] = []
function webhookMessageRepository(db: FakeDatabase) {
  return {
    deleteOld: async (deliveredBefore: Date, givenUpBefore: Date) => {
      if (db.failOn?.('partnerWebhookMessage.sql delete', {})) throw new Error('the database went away')
      const old = (row: Row) =>
        (row.status === 'DELIVERED' && (row.deliveredAt as Date) < deliveredBefore) ||
        (row.status === 'GIVEN_UP' && (row.givenUpAt as Date) < givenUpBefore)
      const orders = new Set(webhookMessages.map((row) => row.deliveryId))
      const gone = [...orders].filter((id) => webhookMessages.filter((row) => row.deliveryId === id).every(old))
      const before = webhookMessages.length
      webhookMessages = webhookMessages.filter((row) => !gone.includes(row.deliveryId))
      return before - webhookMessages.length
    },
  } as unknown as PartnerWebhookMessageRepository
}

describe('the whole night (spec 0078, AC-12)', () => {
  let db: FakeDatabase
  let night: PrivacyRetentionService
  let runs: RetentionRunService

  beforeEach(() => {
    for (const level of ['log', 'error', 'warn'] as const) {
      jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined)
    }
    jest.useFakeTimers('modern')
    jest.setSystemTime(NOW)
    db = new FakeDatabase()
    const prisma = db.prisma
    const settings = {
      instanceConfig: {
        getCustomerDetailsRetentionMonths: async () => 6,
        getUnusedQuoteRetentionDays: async () => 7,
        getCaseTextRetentionMonths: async () => 24,
        getOfferComparisonRetentionMonths: async () => 24,
        getRecordsRetentionYears: async () => 5,
        rememberRecordsErasedBefore: async () => undefined,
        getTownName: async () => 'Βόλος',
      },
    } as unknown as ConfigDomainService
    const locations = new LocationRepository(prisma)
    runs = new RetentionRunService(new RetentionRunRepository(prisma))
    night = new PrivacyRetentionService(
      new CustomerEraserService(new CustomerErasureRepository(prisma, locations), settings),
      new UnusedQuoteEraserService(new UnusedQuoteErasureRepository(prisma), locations, settings),
      new CaseTextEraserService(new CaseTextErasureRepository(prisma), settings, {
        delete: async () => undefined,
      } as never),
      new OldRecordsEraserService(new OldRecordsErasureRepository(prisma), settings),
      new FormerPeopleEraserService(new FormerPeopleErasureRepository(prisma), settings),
      new RequestedErasureService(
        new DataRequestRepository(prisma),
        new DataSubjectRepository(prisma),
        new CustomerErasureRepository(prisma, locations),
        new CaseTextErasureRepository(prisma),
        settings,
        { addRestaurantSystemLine: async () => undefined } as unknown as ChatDomainService,
        { delete: async () => undefined } as never
      ),
      runs,
      webhookMessageRepository(db),
      {} as never,
      { registerTaskHandler: () => undefined } as never
    )
    fill()
  })

  afterEach(() => {
    jest.useRealTimers()
    jest.restoreAllMocks()
  })

  // Orders of every age, of a rider and a restaurant who both left 6 years ago, with one thing due for each job.
  function fill(): void {
    // One order whose message was delivered 8 days ago (past its 7), one delivered yesterday (kept).
    webhookMessages = [
      { id: 'msg-old', deliveryId: 'd1', status: 'DELIVERED', deliveredAt: new Date(NOW.getTime() - 8 * 86_400_000) },
      { id: 'msg-new', deliveryId: 'd4', status: 'DELIVERED', deliveredAt: new Date(NOW.getTime() - 86_400_000) },
    ]
    for (const [i, years] of [6, 3, 1, 0].entries()) {
      const id = `d${i + 1}`
      addDelivery(db, id, yearsAgo(years), { createdAt: yearsAgo(years), tips: 100 + i })
      Object.assign(db.get('deliveryQuote', `quote-${id}`), {
        createdAt: yearsAgo(years),
        partnerId: 'partner-1',
        deliveryId: null,
      })
      addEvent(db, `${id}-note`, id, yearsAgo(years), {
        type: 'CANCELED',
        courierId: 'rider-1',
        ...eventText('REASSIGNED_WITH_NOTE', {
          droppedCourierId: 'rider-1',
          newCourierId: 'rider-2',
          policy: 'FULL_COMPENSATION',
          amount: 307,
          currency: 'EUR',
          note: WORDS,
          awardId: `award-${i}`,
        }),
      })
      db.add('courierCompensation', {
        id: `pay${i}`,
        courierId: 'rider-1',
        deliveryId: id,
        amount: 307 + i,
        currencyCode: 'EUR',
        message: WORDS,
        createdAt: yearsAgo(years),
        settledAt: null,
      })
      db.add('partnerCharge', {
        id: `charge${i}`,
        partnerId: 'partner-1',
        amount: 120 + i,
        createdAt: yearsAgo(years),
        waivedAt: null,
        waiveReason: null,
      })
      db.add('partnerBill', {
        id: `bill${i}`,
        partnerId: 'partner-1',
        createdAt: yearsAgo(years),
        undoneAt: null,
        undoReason: null,
      })
    }
    for (const row of db.tables.location ?? []) Object.assign(row, { createdAt: yearsAgo(6), updatedAt: yearsAgo(6) })
    db.add('location', addressRow('door-unused', { createdAt: yearsAgo(1), updatedAt: yearsAgo(1) }))
    db.add('deliveryQuote', {
      id: 'unused',
      createdAt: yearsAgo(1),
      partnerId: null,
      deliveryId: null,
      pickupLocationId: 'restaurant',
      dropoffLocationId: 'door-unused',
    })
    Object.assign(db.get('partner', 'partner-1'), { disabledAt: yearsAgo(6), personalErasedAt: null })
    db.add('complaint', {
      id: 'c1',
      deliveryId: 'd1',
      status: 'DECIDED',
      finding: 'UPHELD',
      text: WORDS,
      riderReply: WORDS,
      outcome: WORDS,
      withdrawnReason: null,
      photoKey: 'complaints/c1.jpg',
      decidedAt: yearsAgo(5),
      withdrawnAt: null,
      createdAt: yearsAgo(5),
      textErasedAt: null,
    })
    db.add('offerReason', {
      id: 'o3',
      deliveryId: 'd2',
      createdAt: yearsAgo(3),
      candidates: [{ courierId: 'rider-2' }],
      score: 1,
    })
    for (const [id, years] of [
      ['s1', 7],
      ['s2', 6],
    ] as const) {
      db.add('courierStatusChange', {
        id,
        courierId: 'rider-1',
        createdAt: yearsAgo(years),
        fromStatus: 'ONLINE',
        toStatus: 'OFFLINE',
      })
    }
    // Slice 3: a customer's request, closed, still waiting on one restaurant's saved entry.
    db.add('partner', { id: 'partner-2', name: 'Grill House', userId: null, disabledAt: null, personalErasedAt: null })
    db.add('savedCustomer', { id: 'sc-asked', partnerId: 'partner-2', name: 'Eleni Papadaki', phone: '+306912345678' })
    db.add('dataRequest', { id: 'req-1', subjectKind: 'CUSTOMER', status: 'CLOSED', phone: null, closedAt: NOW })
    db.add('erasedRecord', {
      id: 'er-1',
      requestId: 'req-1',
      recordType: 'SAVED_CUSTOMER',
      recordId: 'sc-asked',
      erasedAt: null,
    })
    db.add('user', { id: 'user-1', role: ['COURIER'], email: 'nikos@example.gr', username: null, password: 'hash' })
    db.add('courier', {
      id: 'rider-1',
      userId: 'user-1',
      firstName: 'Nikos',
      lastName: 'Pappas',
      phoneNumber: '+306900000001',
      deactivatedAt: yearsAgo(6),
      personalErasedAt: null,
    })
  }

  const rows = (table: string): Row[] => db.tables[table] ?? []
  const sum = (table: string, column: string) =>
    rows(table).reduce((total, row) => total + (Number(row[column]) || 0), 0)
  // Everything pay is made of, and the record members audit it by.
  const money = () => ({
    pay: sum('delivery', 'pay'),
    totalCompensation: sum('delivery', 'totalCompensation'),
    tips: sum('delivery', 'tips'),
    fee: sum('delivery', 'fee'),
    totalCost: sum('delivery', 'totalCost'),
    quotedBase: rows('delivery').reduce(
      (t, d) => t + Number(db.get('deliveryQuote', String(d.deliveryQuoteId)).baseFee),
      0
    ),
    quotedDistance: rows('delivery').reduce(
      (t, d) => t + Number(db.get('deliveryQuote', String(d.deliveryQuoteId)).distanceFee),
      0
    ),
    extraPay: sum('courierCompensation', 'amount'),
    charges: sum('partnerCharge', 'amount'),
    whose: rows('courierCompensation').map((row) => [row.id, row.courierId, row.deliveryId, row.amount]),
    deliveries: rows('delivery').map((row) => [row.id, row.status, row.courierId, row.partnerId, row.orderReference]),
    bills: rows('partnerBill').map((row) => row.id),
    events: rows('deliveryEvent').map((row) => {
      const params = (row.messageParams ?? {}) as Record<string, unknown>
      return [row.id, row.type, row.newStatus, row.occurredAt, row.messageCode, params.amount, params.awardId]
    }),
  })
  const latestRuns = () => Object.fromEntries(rows('retentionRun').map((run) => [run.job, run]))
  // The runs are the one thing every night adds.
  const everythingElse = () => JSON.stringify({ ...db.tables, retentionRun: [] })

  test('every sum of pay, every delivery, bill and event is the same before and after', async () => {
    const before = money()
    expect(before.pay).toBe(4 * 350)
    expect(before.events).toHaveLength(8)

    await night.runAll()

    expect(money()).toEqual(before)
    // And it was a real night: every job had erased something.
    for (const [job, , erased] of JOBS) expect([job, erased(db)]).toEqual([job, true])
  })

  test('nothing of the customer is left on the three orders past the period, the fourth is whole', async () => {
    await night.runAll()
    const order = (id: string) => JSON.stringify([db.get('delivery', id), db.get('deliveryQuote', `quote-${id}`)])
    for (const id of ['d1', 'd2', 'd3']) {
      for (const secret of CUSTOMER_SECRETS) expect(order(id)).not.toContain(secret)
    }
    expect(order('d4')).toContain('Eleni Papadaki')
    expect(rows('location').map((row) => row.id)).not.toContain('door-unused')
    expect(rows('location').map((row) => row.id)).toContain('door-d4')
  })

  test('each job leaves its own record: one start, one finish, success and how many', async () => {
    await night.runAll()
    expect(rows('retentionRun').map((run) => run.job)).toEqual(JOBS.map(([job]) => job))
    for (const run of rows('retentionRun')) {
      expect(run).toMatchObject({ startedAt: NOW, finishedAt: NOW, succeeded: true })
      expect(run.erasedCount).toBeGreaterThan(0)
    }
  })

  test('a second night changes nothing more, and records zeros', async () => {
    await night.runAll()
    const after = everythingElse()
    jest.setSystemTime(new Date(NOW.getTime() + 60 * 60 * 1000))
    await night.runAll()
    expect(everythingElse()).toBe(after)
    const second = rows('retentionRun').slice(JOBS.length)
    expect(second.map((run) => [run.job, run.succeeded, run.erasedCount])).toEqual(JOBS.map(([job]) => [job, true, 0]))
  })

  test.each(JOBS)(
    '%s failing does not stop the others, is recorded as failed, and finishes the next night',
    async (broken, fails) => {
      const before = money()
      db.failOn = (write) => fails(write)

      await expect(night.runAll()).rejects.toThrow(`Privacy retention failed for: ${broken}`)

      for (const [job, , erased] of JOBS) {
        expect([job, erased(db)]).toEqual([job, job !== broken])
        expect(latestRuns()[job]).toMatchObject({ succeeded: job !== broken })
      }
      expect(latestRuns()[broken]?.erasedCount).toBeNull()
      expect(money()).toEqual(before)

      db.failOn = null
      await night.runAll()
      for (const [job, , erased] of JOBS) expect([job, erased(db)]).toEqual([job, true])
      expect((await runs.jobStates(NOW)).find((state) => state.job === broken)).toMatchObject({
        warning: false,
        lastSuccessAt: NOW,
      })
    }
  )
})

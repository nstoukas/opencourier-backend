import { BadRequestException, Logger } from '@nestjs/common'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { OldRecordsErasureRepository } from 'src/persistence/repositories/old-records-erasure.repository'
import { TimeWorkedRepository } from 'src/persistence/repositories/time-worked.repository'
import { StatementService } from 'src/services/statement/statement.service'
import { parseDayRange, TimeWorkedService } from 'src/services/time-worked/time-worked.service'
import { athensMonthsBefore } from './erasable-deliveries'
import { OldRecordsEraserService } from './old-records-eraser.service'
import { FakeDatabase, Row } from './privacy-fixtures.spec'

// 04:40 in Athens on 16 December 2026, so 5 years back is 04:40 on 16 December 2021.
const NOW = new Date('2026-12-16T02:40:00Z')
const CUTOFF = new Date('2021-12-16T02:40:00Z')
const DAY_MS = 24 * 60 * 60 * 1000
const before = (date: Date, ms = DAY_MS) => new Date(date.getTime() - ms)
const after = (date: Date, ms = DAY_MS) => new Date(date.getTime() + ms)

describe('OldRecordsEraserService (spec 0078, AC-8, AC-9)', () => {
  let db: FakeDatabase
  let service: OldRecordsEraserService
  let settings: ConfigDomainService
  let years: number
  let comparisonMonths: number
  // The latest moment the job deleted up to, as the settings table keeps it.
  let erasedBefore: Date | null

  beforeEach(() => {
    for (const level of ['log', 'error', 'warn'] as const) {
      jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined)
    }
    years = 5
    comparisonMonths = 24
    erasedBefore = null
    db = new FakeDatabase()
    settings = {
      instanceConfig: {
        getRecordsRetentionYears: async () => years,
        getRecordsErasedBefore: async () => erasedBefore,
        rememberRecordsErasedBefore: async (cutoff: Date) => {
          db.log.push('remember')
          if (erasedBefore === null || erasedBefore < cutoff) erasedBefore = cutoff
        },
        getOfferComparisonRetentionMonths: async () => comparisonMonths,
        getShiftBreakMinutes: async () => 30,
        getCurrency: async () => 'EUR',
        getTownName: async () => 'Βόλος',
      },
    } as unknown as ConfigDomainService
    service = new OldRecordsEraserService(new OldRecordsErasureRepository(db.prisma), settings)
  })

  afterEach(() => jest.restoreAllMocks())

  const ids = (table: string) => (db.tables[table] ?? []).map((row) => row.id).sort()

  describe('the riders compared for an offer (AC-8)', () => {
    const reason = (id: string, createdAt: Date, extra: Partial<Row> = {}) =>
      db.add('offerReason', {
        id,
        deliveryEventId: `event-${id}`,
        deliveryId: 'd1',
        courierId: 'rider-1',
        strategy: 'FAIRNESS',
        weights: { waiting: 2 },
        values: { waitingMinutes: 12 },
        score: 0.7,
        candidateCount: 2,
        ridersInRange: 3,
        leftOutNoRecentPosition: 1,
        candidates: [{ courierId: 'rider-2', centsPerHour: 900 }],
        kind: 'SINGLE',
        createdAt,
        ...extra,
      })
    const LIMIT = athensMonthsBefore(NOW, 24)

    test('their list is emptied after 24 months; the rest of the reason, the counts too, stays', async () => {
      const old = { ...reason('old', before(LIMIT)) }
      const late = { ...reason('late', after(LIMIT)) }
      expect(await service.eraseComparisons(NOW)).toBe(1)
      expect(db.get('offerReason', 'old')).toEqual({ ...old, candidates: null })
      expect(db.get('offerReason', 'late')).toEqual(late)
    })

    test("the period is the co-op's setting, and an offer with no list is not counted", async () => {
      reason('r', before(LIMIT))
      reason('hand', before(LIMIT), { candidates: null })
      comparisonMonths = 25
      expect(await service.eraseComparisons(NOW)).toBe(0)
      comparisonMonths = 6
      expect(await service.eraseComparisons(NOW)).toBe(1)
    })

    test('a backlog larger than one batch goes in one night, and a second run finds nothing', async () => {
      for (let i = 0; i < 1203; i++) reason(`r${i}`, before(LIMIT))
      expect(await service.eraseComparisons(NOW)).toBe(1203)
      expect(await service.eraseComparisons(NOW)).toBe(0)
      expect(ids('offerReason')).toHaveLength(1203)
    })
  })

  // A change of a rider's status.
  const change = (id: string, courierId: string, at: Date, fromStatus: string, toStatus: string) =>
    db.add('courierStatusChange', {
      id,
      courierId,
      createdAt: at,
      fromStatus,
      toStatus,
      cause: 'RIDER',
      adminUserId: null,
    })

  describe('work records (AC-9)', () => {
    // [table, the date it counts from]
    const RECORDS = [
      ['offerReason', 'createdAt'],
      ['courierAccountChange', 'createdAt'],
      ['statementDownload', 'createdAt'],
      ['shiftBooking', 'endsAt'],
    ] as const

    test.each(RECORDS)('%s older than 5 years goes, a younger one stays', async (table, date) => {
      const add = (id: string, at: Date) => db.add(table, { id, createdAt: before(CUTOFF), [date]: at })
      add('old', before(CUTOFF, 1000))
      const young = { ...add('young', after(CUTOFF, 1000)) }
      expect(await service.eraseOldRecords(NOW)).toBe(1)
      expect(db.tables[table]).toEqual([young])
    })

    test("the period is the co-op's setting, for every kind", async () => {
      for (const [table, date] of RECORDS) db.add(table, { id: 'r', createdAt: before(CUTOFF), [date]: before(CUTOFF) })
      years = 6
      expect(await service.eraseOldRecords(NOW)).toBe(0)
      years = 5
      expect(await service.eraseOldRecords(NOW)).toBe(4)
    })

    test('a shift booking goes with its own events; the events of another stay', async () => {
      for (const [id, endsAt] of [
        ['old', before(CUTOFF)],
        ['young', after(CUTOFF)],
      ] as const) {
        db.add('shiftBooking', { id, endsAt, createdAt: before(CUTOFF) })
        db.add('shiftBookingEvent', { id: `${id}-1`, shiftBookingId: id, type: 'BOOKED', createdAt: before(CUTOFF) })
        db.add('shiftBookingEvent', { id: `${id}-2`, shiftBookingId: id, type: 'DROPPED', createdAt: after(CUTOFF) })
      }
      await service.eraseOldRecords(NOW)
      expect(ids('shiftBooking')).toEqual(['young'])
      expect(ids('shiftBookingEvent')).toEqual(['young-1', 'young-2'])
    })

    test('a backlog larger than one batch goes in one night, for every kind', async () => {
      for (const [table, date] of RECORDS) {
        for (let i = 0; i < 503; i++)
          db.add(table, { id: `${table}${i}`, createdAt: before(CUTOFF), [date]: before(CUTOFF) })
      }
      for (let i = 0; i < 504; i++) {
        change(`c${String(i).padStart(4, '0')}`, 'rider-1', before(CUTOFF, (600 - i) * DAY_MS), 'OFFLINE', 'ONLINE')
      }
      expect(await service.eraseOldRecords(NOW)).toBe(5 * 503)
      for (const [table] of RECORDS) expect(ids(table)).toEqual([])
      expect(ids('courierStatusChange')).toEqual(['c0503'])
    })

    test('deliveries, pay rows and bills are never deleted, however old', async () => {
      const ANCIENT = new Date('2015-01-01T10:00:00Z')
      for (const table of [
        'delivery',
        'deliveryQuote',
        'deliveryEvent',
        'courierCompensation',
        'partnerBill',
        'partnerCharge',
      ]) {
        db.add(table, { id: 'x', createdAt: ANCIENT, deliveryQuoteId: 'x', deliveryId: 'x', amount: 350 })
      }
      const all = JSON.stringify(db.tables)
      expect(await service.eraseOldRecords(NOW)).toBe(0)
      expect(await service.eraseComparisons(NOW)).toBe(0)
      expect(JSON.stringify(db.tables)).toBe(all)
    })

    describe('closed data requests', () => {
      const request = (id: string, extra: Partial<Row> = {}) => {
        db.add('dataRequest', {
          id,
          subjectKind: 'CUSTOMER',
          partnerId: null,
          status: 'CLOSED',
          closedAt: before(CUTOFF),
          createdAt: before(CUTOFF, 40 * DAY_MS),
          ...extra,
        })
        db.add('dataRequestAction', { id: `${id}-action`, requestId: id, action: 'OPENED' })
      }
      const erased = (requestId: string, erasedAt: Date | null) =>
        db.add('erasedRecord', {
          id: `${requestId}-record`,
          requestId,
          recordType: 'DELIVERY',
          recordId: requestId,
          erasedAt,
        })

      test('go with their actions and their list of erased records, 5 years after they closed', async () => {
        request('old')
        erased('old', before(CUTOFF))
        request('young', { closedAt: after(CUTOFF) })
        erased('young', before(CUTOFF))
        expect(await service.eraseOldRecords(NOW)).toBe(1)
        expect(ids('dataRequest')).toEqual(['young'])
        expect(ids('dataRequestAction')).toEqual(['young-action'])
        expect(ids('erasedRecord')).toEqual(['young-record'])
      })

      test('an open one stays, however old', async () => {
        request('open', { status: 'OPEN', closedAt: null })
        expect(await service.eraseOldRecords(NOW)).toBe(0)
      })

      test('one with a record still waiting to be erased stays, or the promise would go before it was kept', async () => {
        request('waiting')
        erased('waiting', null)
        expect(await service.eraseOldRecords(NOW)).toBe(0)
        db.get('erasedRecord', 'waiting-record').erasedAt = NOW
        expect(await service.eraseOldRecords(NOW)).toBe(1)
      })

      // Row 296 (e): a restaurant's closed request stays while its record is still waiting (erasedAt null);
      // once settled (either because the name went or because the restaurant came back), the 5-year rule deletes it.
      test("a restaurant's closed request stays while its record still waits, and goes once settled even if its name stays", async () => {
        db.add('partner', { id: 'partner-1', name: 'Nosh', personalErasedAt: null })
        request('shop', { subjectKind: 'RESTAURANT', partnerId: 'partner-1' })
        db.add('erasedRecord', {
          id: 'shop-record',
          requestId: 'shop',
          recordType: 'PARTNER',
          recordId: 'partner-1',
          erasedAt: null,
        })
        expect(await service.eraseOldRecords(NOW)).toBe(0)
        // Restaurant returned and settled its erase record (name still kept: personalErasedAt stays null).
        db.get('erasedRecord', 'shop-record').erasedAt = before(CUTOFF)
        expect(await service.eraseOldRecords(NOW)).toBe(1)
      })
    })

    test('how far it deletes is written down before anything goes; if that fails, nothing goes', async () => {
      db.add('offerReason', { id: 'r', createdAt: before(CUTOFF) })
      const remember = jest.spyOn(settings.instanceConfig, 'rememberRecordsErasedBefore')
      remember.mockRejectedValueOnce(new Error('the database went away'))
      await expect(service.eraseOldRecords(NOW)).rejects.toThrow('the database went away')
      expect(ids('offerReason')).toEqual(['r'])
      db.log = []
      await service.eraseOldRecords(NOW)
      expect(erasedBefore).toEqual(CUTOFF)
      expect(db.log[0]).toBe('remember')
      expect(ids('offerReason')).toEqual([])
    })

    test('one kind that fails does not stop the others', async () => {
      for (const [table, date] of RECORDS) db.add(table, { id: 'r', createdAt: before(CUTOFF), [date]: before(CUTOFF) })
      db.failOn = (write) => write === 'courierAccountChange.deleteMany'
      await expect(service.eraseOldRecords(NOW)).rejects.toThrow('account changes')
      expect(RECORDS.map(([table]) => ids(table))).toEqual([[], ['r'], [], []])
    })

    test('the dry run counts what the night then deletes, and deletes nothing', async () => {
      for (const [table, date] of RECORDS) {
        db.add(table, { id: 'r', createdAt: before(CUTOFF), [date]: before(CUTOFF), candidates: [{}] })
      }
      for (const n of [4, 3, 2]) change(`c${n}`, 'rider-1', before(CUTOFF, n * DAY_MS), 'OFFLINE', 'ONLINE')
      const all = JSON.stringify(db.tables)
      const dry = await service.dryRun(NOW)
      expect(JSON.stringify(db.tables)).toBe(all)
      expect(dry).toMatchObject({ comparisonMonths: 24, comparisons: 1, years: 5 })
      const total = Object.values(dry.due).reduce((sum, n) => sum + n, 0)
      expect(total).toBe(6)
      expect(await service.eraseOldRecords(NOW)).toBe(total)
    })
  })

  describe('status changes and the hours worked (AC-9)', () => {
    let time: TimeWorkedService
    const HOUR_MS = 60 * 60 * 1000

    beforeEach(() => {
      time = new TimeWorkedService(new TimeWorkedRepository(db.prisma), settings)
    })

    test("each rider's newest change before the cutoff is kept, and every one after it", async () => {
      change('a1', 'anna', before(CUTOFF, 900 * DAY_MS), 'OFFLINE', 'ONLINE')
      change('a2', 'anna', before(CUTOFF, 800 * DAY_MS), 'ONLINE', 'OFFLINE')
      change('a3', 'anna', before(CUTOFF, 1000), 'OFFLINE', 'ONLINE')
      change('a4', 'anna', after(CUTOFF, 1000), 'ONLINE', 'OFFLINE')
      // Has changed nothing for years: that one row says what he is.
      change('b1', 'babis', before(CUTOFF, 1500 * DAY_MS), 'OFFLINE', 'ONLINE')
      // Two in the same instant: the higher id is the later one, as time worked reads them.
      change('k1', 'kostas', before(CUTOFF), 'OFFLINE', 'ONLINE')
      change('k2', 'kostas', before(CUTOFF), 'ONLINE', 'OFFLINE')
      change('m1', 'maria', after(CUTOFF), 'OFFLINE', 'ONLINE')

      expect(await service.eraseOldRecords(NOW)).toBe(3)
      expect(ids('courierStatusChange')).toEqual(['a3', 'a4', 'b1', 'k2', 'm1'])
      expect(await service.eraseOldRecords(NOW)).toBe(0)
    })

    // Online from half an hour before the cutoff until 03:00 the next night, then a normal evening on the 18th.
    const ridersDays = () => {
      change('1', 'anna', before(CUTOFF, 40 * DAY_MS), 'OFFLINE', 'ONLINE')
      change('2', 'anna', before(CUTOFF, 39 * DAY_MS), 'ONLINE', 'OFFLINE')
      change('3', 'anna', before(CUTOFF, 30 * 60 * 1000), 'OFFLINE', 'ONLINE')
      change('4', 'anna', new Date('2021-12-17T01:00:00Z'), 'ONLINE', 'OFFLINE')
      const evening = new Date('2021-12-18T17:00:00Z')
      change('5', 'anna', evening, 'OFFLINE', 'ONLINE')
      change('6', 'anna', after(evening, 4 * HOUR_MS), 'ONLINE', 'OFFLINE')
      db.add('courierCompensation', {
        id: 'pay',
        courierId: 'anna',
        deliveryId: 'gone',
        amount: 350,
        currencyCode: 'EUR',
        reason: 'WAITING',
        waitMinutes: 12,
        createdAt: after(evening, HOUR_MS),
        settledAt: null,
      })
    }
    const week = () =>
      time.earnings(
        'anna',
        { from: '2021-12-17', to: '2021-12-19', reachFrom: null },
        { withAdminLabels: false, language: 'en' },
        NOW
      )

    test('the hours and the money of the kept days are the same before and after', async () => {
      ridersDays()
      const held = await week()
      const totals = await time.totals(parseDayRange('2021-12-17', '2021-12-19', 31), 'day', NOW)

      expect(await service.eraseOldRecords(NOW)).toBe(2)

      expect(await week()).toEqual(held)
      expect(await time.totals(parseDayRange('2021-12-17', '2021-12-19', 31), 'day', NOW)).toEqual(totals)
      // Real figures, not the same zeros twice: the kept change is what says she was Online at the cutoff.
      const worked = Object.fromEntries(held.days.map((day) => [day.date, day.workSeconds]))
      expect(worked['2021-12-17']).toBe(3 * 3600)
      expect(worked['2021-12-18']).toBe(4 * 3600)
      expect(totals.rows.map((row) => row.moneyCents).reduce((a, b) => a + b, 0)).toBe(350)
    })

    test('"recorded from" is the cutoff when the kept rows are older, and the oldest row when it is younger', async () => {
      ridersDays()
      expect(await time.recordedFrom(NOW)).toEqual(CUTOFF)
      await service.eraseOldRecords(NOW)
      expect(await time.recordedFrom(NOW)).toEqual(CUTOFF)
      const firstEver = after(CUTOFF, 30 * DAY_MS)
      db.tables.courierStatusChange = []
      change('only', 'anna', firstEver, 'OFFLINE', 'ONLINE')
      expect(await time.recordedFrom(NOW)).toEqual(firstEver)
    })

    test('with nothing ever recorded there is no such date', async () => {
      expect(await time.recordedFrom(NOW)).toBeNull()
    })

    const ask = (from: string, to: string) =>
      time.earnings('anna', { from, to, reachFrom: null }, { withAdminLabels: true, language: 'en' }, NOW)
    const OLD_RANGES: [string, string][] = [
      ['2021-11-01', '2021-11-30'],
      ['2021-12-15', '2021-12-15'],
      ['2016-01-01', '2016-01-31'],
      // Only the first days are too old: the sums would look whole and leave those days out.
      ['2021-12-16', '2021-12-19'],
      ['2021-12-01', '2021-12-31'],
    ]

    test.each(OLD_RANGES)(
      '%s to %s, which starts before the cutoff, is refused with a sentence, never answered with zero hours',
      async (from, to) => {
        ridersDays()
        await service.eraseOldRecords(NOW)
        // Asked one at a time: a second refusal nobody waits for yet would stop the whole test process.
        const asked = [() => ask(from, to), () => time.totals(parseDayRange(from, to, 31), 'day', NOW)]
        for (const askAgain of asked) {
          const refused = askAgain()
          await expect(refused).rejects.toBeInstanceOf(BadRequestException)
          await expect(refused).rejects.toThrow('The hours of these days are no longer kept. Choose later days.')
        }
      }
    )

    test('days after the cutoff are answered, from the very next one', async () => {
      ridersDays()
      await service.eraseOldRecords(NOW)
      await expect(ask('2021-12-17', '2021-12-17')).resolves.toMatchObject({ from: '2021-12-17', recordedFrom: CUTOFF })
      await expect(time.totals(parseDayRange('2022-01-01', '2022-01-31', 31), 'day', NOW)).resolves.toBeDefined()
    })

    test("the co-op's setting moves what is refused", async () => {
      await expect(ask('2024-06-01', '2024-06-30')).resolves.toBeDefined()
      years = 2
      await expect(ask('2024-06-01', '2024-06-30')).rejects.toBeInstanceOf(BadRequestException)
    })

    test('the first kept day is the day after the cutoff, or that day itself when the cutoff is a midnight', async () => {
      expect(await time.keptFrom(NOW)).toBe('2021-12-17')
      // Midnight in Athens, in winter and in summer time.
      expect(await time.keptFrom(new Date('2026-12-15T22:00:00Z'))).toBe('2021-12-16')
      expect(await time.keptFrom(new Date('2026-06-15T21:00:00Z'))).toBe('2021-06-16')
      // 29 February 2028 less 5 years is 28 February 2023, so the first whole day is 1 March.
      expect(await time.keptFrom(new Date('2028-02-29T10:00:00Z'))).toBe('2023-03-01')
    })

    test('every answer says that day, and a week it cuts starts its figures there and says so', async () => {
      ridersDays()
      const view = await ask('2021-12-17', '2021-12-19')
      expect(view.keptFrom).toBe('2021-12-17')
      expect(view.weeks).toMatchObject([{ weekStart: '2021-12-13', cutAtReach: true, workSeconds: 7 * 3600 }])
      expect((await ask('2022-01-03', '2022-01-09')).weeks).toMatchObject([{ cutAtReach: false }])
      const totals = await time.totals(parseDayRange('2022-01-01', '2022-01-31', 31), 'day', NOW)
      expect(totals.keptFrom).toBe('2021-12-17')
    })

    test('a longer period set later does not bring deleted years back as zero hours', async () => {
      ridersDays()
      await service.eraseOldRecords(NOW)
      years = 10
      expect(await time.keptFrom(NOW)).toBe('2021-12-17')
      expect(await time.recordedFrom(NOW)).toEqual(CUTOFF)
      await expect(ask('2020-03-01', '2020-03-31')).rejects.toBeInstanceOf(BadRequestException)
      await expect(time.totals(parseDayRange('2020-03-01', '2020-03-31', 31), 'day', NOW)).rejects.toThrow(
        'no longer kept'
      )
    })

    test('a longer period set before the job ever ran opens the older years, for nothing is gone', async () => {
      years = 10
      await expect(ask('2020-03-01', '2020-03-31')).resolves.toBeDefined()
    })

    test('no statement is offered for a month before the cutoff, however early the rider joined', async () => {
      ridersDays()
      db.add('courier', { id: 'anna', createdAt: new Date('2018-03-01T09:00:00Z') })
      await service.eraseOldRecords(NOW)
      const statements = new StatementService(time, settings, {} as never, db.prisma)
      const months = await statements.offeredMonths('anna', NOW)
      expect(months[0]).toBe('2026-11')
      // December 2021 lost its first half, so its pay would look like less than was paid: the first whole month leads.
      expect(months[months.length - 1]).toBe('2022-01')
      await expect(statements.file('anna', '2021-12', 'csv', 'en', NOW)).rejects.toBeInstanceOf(BadRequestException)
      // Two weeks earlier, before the night of the 1st had passed, December was still whole.
      erasedBefore = null
      expect(await statements.offeredMonths('anna', new Date('2026-11-30T22:00:00Z'))).toContain('2021-12')
      expect(await statements.offeredMonths('anna', new Date('2026-12-01T02:40:00Z'))).not.toContain('2021-12')
    })
  })
})

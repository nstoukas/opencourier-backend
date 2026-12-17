import { Logger } from '@nestjs/common'
import { RetentionRunRepository } from 'src/persistence/repositories/retention-run.repository'
import { FakeDatabase, Row } from './privacy-fixtures.spec'
import { RETENTION_JOBS, RetentionJob } from './retention-jobs'
import { RetentionRunService } from './retention-run.service'

const NOW = new Date('2026-12-16T09:00:00Z')
const HOUR_MS = 60 * 60 * 1000
const hoursAgo = (hours: number) => new Date(NOW.getTime() - hours * HOUR_MS)

describe('RetentionRunService (spec 0078, AC-12)', () => {
  let db: FakeDatabase
  let repository: RetentionRunRepository
  let service: RetentionRunService
  const JOB: RetentionJob = 'customer-details-retention'

  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined)
    // The database writes `startedAt` itself (a default), so the clock stands still at NOW.
    jest.useFakeTimers('modern')
    jest.setSystemTime(NOW)
    db = new FakeDatabase()
    const prisma = db.prisma
    const create = prisma.retentionRun.create
    prisma.retentionRun.create = ((args: { data: object }) =>
      create({
        data: { startedAt: new Date(), finishedAt: null, succeeded: null, erasedCount: null, ...args.data },
        select: { id: true },
      } as never)) as never
    repository = new RetentionRunRepository(prisma)
    service = new RetentionRunService(repository)
  })

  afterEach(() => {
    jest.useRealTimers()
    jest.restoreAllMocks()
  })

  const run = (id: string, startedAt: Date, extra: Partial<Row> = {}) =>
    db.add('retentionRun', { id, job: JOB, startedAt, finishedAt: null, succeeded: null, erasedCount: null, ...extra })
  const success = (id: string, at: Date, erasedCount = 1) =>
    run(id, at, { finishedAt: at, succeeded: true, erasedCount })
  const runs = () => db.tables.retentionRun ?? []
  const stateOf = async (job: RetentionJob = JOB) => (await service.jobStates(NOW)).find((s) => s.job === job)

  test('lists the four jobs that existed and the new ones', () => {
    expect([...RETENTION_JOBS].sort()).toEqual([
      'address-note-retention',
      'case-text-retention',
      'chat-retention',
      'customer-details-retention',
      'former-people-retention',
      'live-position-retention',
      'offer-comparison-retention',
      'old-records-retention',
      // Spec 0079 (AC-14).
      'partner-webhook-message-retention',
      'requested-erasure',
      'saved-customer-retention',
      'sos-location-retention',
      'unused-quote-retention',
    ])
  })

  describe('one run', () => {
    test('that worked: a start, a finish, success and how many', async () => {
      const answer = await service.record(JOB, async () => {
        expect(runs()).toEqual([
          expect.objectContaining({ job: JOB, startedAt: NOW, finishedAt: null, succeeded: null }),
        ])
        jest.setSystemTime(hoursAgo(-1))
        return 12
      })
      expect(answer).toBe(12)
      expect(runs()).toEqual([
        expect.objectContaining({ startedAt: NOW, finishedAt: hoursAgo(-1), succeeded: true, erasedCount: 12 }),
      ])
    })

    test('that erased nothing is a success with 0, not an empty count', async () => {
      await service.record(JOB, async () => 0)
      expect(await stateOf()).toEqual({ job: JOB, lastSuccessAt: NOW, lastErasedCount: 0, warning: false })
    })

    test('that threw: recorded as failed, with no count, and thrown on so the queue tries again', async () => {
      await expect(
        service.record(JOB, async () => {
          throw new Error('broken')
        })
      ).rejects.toThrow('broken')
      expect(runs()).toEqual([expect.objectContaining({ succeeded: false, erasedCount: null, finishedAt: NOW })])
    })

    test.each(['retentionRun.create', 'retentionRun.update'])(
      "the work still runs, once, when its record can't be written (%s)",
      async (write) => {
        db.failOn = (name) => name === write
        const work = jest.fn(async () => 3)
        expect(await service.record(JOB, work)).toBe(3)
        expect(work).toHaveBeenCalledTimes(1)
      }
    )
  })

  describe('the warning after 48 hours with no success', () => {
    test.each([
      ['47 hours ago', 47, false],
      ['exactly 48 hours ago', 48, false],
      ['49 hours ago', 49, true],
    ])('last success %s', async (_label, hours, warning) => {
      success('s', hoursAgo(hours), 5)
      expect(await stateOf()).toEqual({ job: JOB, lastSuccessAt: hoursAgo(hours), lastErasedCount: 5, warning })
    })

    test('failures since then do not count as life: the page still shows the last success', async () => {
      success('s', hoursAgo(50), 5)
      run('f', hoursAgo(2), { finishedAt: hoursAgo(2), succeeded: false })
      expect(await stateOf()).toMatchObject({ lastSuccessAt: hoursAgo(50), lastErasedCount: 5, warning: true })
    })

    test('the newest of several successes counts', async () => {
      success('old', hoursAgo(72), 1)
      success('new', hoursAgo(5), 2)
      expect(await stateOf()).toMatchObject({ lastSuccessAt: hoursAgo(5), lastErasedCount: 2, warning: false })
    })

    test('a job that never ran turns into a warning 48 hours after the first start of the server', async () => {
      await service.addMissingFirstRuns()
      expect(
        runs()
          .map((r) => r.job)
          .sort()
      ).toEqual([...RETENTION_JOBS].sort())

      for (const [hours, warning] of [
        [47, false],
        [49, true],
      ] as const) {
        const states = await service.jobStates(hoursAgo(-hours))
        expect(states).toHaveLength(RETENTION_JOBS.length)
        for (const state of states) {
          expect(state).toEqual({ job: state.job, lastSuccessAt: null, lastErasedCount: null, warning })
        }
      }
    })

    test('a job that only ever failed warns 48 hours after its first try, however often it tries', async () => {
      run('f1', hoursAgo(49), { finishedAt: hoursAgo(49), succeeded: false })
      run('f2', hoursAgo(1), { finishedAt: hoursAgo(1), succeeded: false })
      expect(await stateOf()).toEqual({ job: JOB, lastSuccessAt: null, lastErasedCount: null, warning: true })
    })

    test('starting the server again does not make a stopped job look young', async () => {
      run('first', hoursAgo(100))
      await service.addMissingFirstRuns()
      expect(runs().filter((r) => r.job === JOB)).toHaveLength(1)
      expect(await stateOf()).toMatchObject({ warning: true })
    })

    test('one stopped job does not make the others warn', async () => {
      for (const job of RETENTION_JOBS) {
        const at = job === 'chat-retention' ? hoursAgo(60) : hoursAgo(4)
        run(`s-${job}`, at, { job, finishedAt: at, succeeded: true, erasedCount: 0 })
      }
      expect((await service.jobStates(NOW)).filter((s) => s.warning).map((s) => s.job)).toEqual(['chat-retention'])
    })
  })

  test('a server that starts with no database says so in its log and starts anyway', async () => {
    db.failOn = () => true
    await expect(service.addMissingFirstRuns()).resolves.toBeUndefined()
  })

  test("rows older than 90 days go, except each job's newest success", async () => {
    const days = (n: number) => hoursAgo(24 * n)
    success('older-success', days(120))
    success('newest-success', days(100))
    run('old-failure', days(95), { succeeded: false })
    run('recent-failure', days(89), { succeeded: false })
    run('other-old', days(91), { job: 'chat-retention', succeeded: true, finishedAt: days(91) })

    expect(await service.deleteOldRuns(NOW)).toBe(2)
    expect(
      runs()
        .map((r) => r.id)
        .sort()
    ).toEqual(['newest-success', 'other-old', 'recent-failure'])
  })

  test('a job that never succeeded keeps its oldest row, so a restart after 90 days does not hide the warning', async () => {
    const days = (n: number) => hoursAgo(24 * n)
    run('first', days(100))
    run('old-failure', days(95), { succeeded: false })

    expect(await service.deleteOldRuns(NOW)).toBe(1)
    expect(runs().map((r) => r.id)).toEqual(['first'])

    await service.addMissingFirstRuns()
    expect(await stateOf()).toMatchObject({ lastSuccessAt: null, warning: true })
  })
})

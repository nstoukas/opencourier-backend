import { Logger } from '@nestjs/common'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { CourierRepository } from 'src/persistence/repositories/courier.repository'
import { RetentionRunRepository } from 'src/persistence/repositories/retention-run.repository'
import { WaitingOrderSweepService } from 'src/services/waiting-order-sweep/waiting-order-sweep.service'
import { LivePositionEraserService } from './live-position-eraser.service'
import { FakeDatabase } from './privacy-fixtures.spec'
import { RetentionRunService } from './retention-run.service'

const START = new Date('2026-12-16T18:00:00Z')
const MINUTE_MS = 60 * 1000
const HERE = { latitude: 39.36, longitude: 22.94 }
const JOB = 'live-position-retention'

describe('LivePositionEraserService (spec 0078, AC-10)', () => {
  let db: FakeDatabase
  let minutes: number
  let couriers: CourierRepository
  let runs: RetentionRunService
  let service: LivePositionEraserService
  let logged: string[]

  beforeEach(() => {
    logged = []
    for (const level of ['log', 'error'] as const) {
      jest.spyOn(Logger.prototype, level).mockImplementation((...words: unknown[]) => {
        logged.push(words.map(String).join(' '))
      })
    }
    jest.useFakeTimers('modern')
    jest.setSystemTime(START)
    minutes = 60
    db = new FakeDatabase()
    const prisma = db.prisma
    couriers = new CourierRepository(prisma)
    runs = new RetentionRunService(new RetentionRunRepository(prisma))
    service = new LivePositionEraserService(
      couriers,
      { instanceConfig: { getLivePositionRetentionMinutes: async () => minutes } } as unknown as ConfigDomainService,
      runs
    )
  })

  afterEach(() => {
    jest.useRealTimers()
    jest.restoreAllMocks()
  })

  const minutesLater = (n: number) => jest.setSystemTime(new Date(Date.now() + n * MINUTE_MS))
  // A rider whose phone reported `ago` minutes ago.
  const rider = (id: string, status: string, ago: number) =>
    db.add('courier', {
      id,
      status,
      currentLocation: 'POINT(22.94 39.36)',
      currentLocationAt: new Date(Date.now() - ago * MINUTE_MS),
    })
  const job = (courierId: string) =>
    db.add('delivery', { id: `job-${courierId}`, courierId, matchedCourierId: courierId, status: 'ON_THE_WAY' })
  const hasPosition = (id: string) => db.get('courier', id).currentLocation !== null

  const EVERYONE = ['ONLINE', 'LAST_CALL', 'OFFLINE'].flatMap((status) =>
    [false, true].map((withJob) => [status, withJob ? 'with a job' : 'with no job', withJob] as const)
  )

  test.each(EVERYONE)(
    '%s, %s: a phone silent for 61 minutes loses the position, for 59 it keeps it',
    async (status, _job, withJob) => {
      rider('silent', status, 61)
      rider('heard', status, 59)
      if (withJob) ['silent', 'heard'].forEach(job)

      await service.eraseStale()

      expect(db.get('courier', 'silent')).toMatchObject({ currentLocation: null, currentLocationAt: null, status })
      expect(hasPosition('heard')).toBe(true)
    }
  )

  test.each([
    ['with no job', false],
    ['with a job', true],
  ])(
    'a rider standing still for two hours, %s, whose phone reports every 4 minutes, keeps the position',
    async (_job, withJob) => {
      rider('waiting', 'ONLINE', 0)
      if (withJob) job('waiting')
      for (let minute = 1; minute <= 120; minute++) {
        minutesLater(1)
        if (minute % 4 === 0) expect(await couriers.updateCurrentLocationById('waiting', HERE)).toBe(true)
        await service.eraseStale()
        expect(hasPosition('waiting')).toBe(true)
      }
      // The phone dies: gone within a minute or two of the hour.
      let silent = 0
      while (hasPosition('waiting') && silent < 200) {
        minutesLater(1)
        silent++
        await service.eraseStale()
      }
      expect(silent).toBe(61)
    }
  )

  test('the phone that comes back is on the map again', async () => {
    rider('r', 'ONLINE', 70)
    await service.eraseStale()
    expect(hasPosition('r')).toBe(false)
    await couriers.updateCurrentLocationById('r', HERE)
    await service.eraseStale()
    expect(hasPosition('r')).toBe(true)
  })

  test("the period is the co-op's setting", async () => {
    rider('r', 'ONLINE', 90)
    minutes = 120
    await service.eraseStale()
    expect(hasPosition('r')).toBe(true)
    minutes = 60
    await service.eraseStale()
    expect(hasPosition('r')).toBe(false)
  })

  test('the rule that erases it at once when an Offline rider has no job is unchanged', async () => {
    rider('free', 'OFFLINE', 1)
    rider('busy', 'OFFLINE', 1)
    rider('online', 'ONLINE', 1)
    job('busy')
    await couriers.clearLocationIfOfflineAndFree()
    expect(['free', 'busy', 'online'].map(hasPosition)).toEqual([false, true, true])
  })

  test('keeps one run row, updated in place, with the time it last ran well', async () => {
    rider('r', 'ONLINE', 61)
    for (let i = 0; i < 5; i++) {
      await service.eraseStale()
      minutesLater(1)
    }
    const rows = (db.tables.retentionRun ?? []).filter((row) => row.job === JOB)
    expect(rows).toHaveLength(1)
    const state = (await runs.jobStates()).find((s) => s.job === JOB)
    expect(state).toMatchObject({ lastSuccessAt: new Date(START.getTime() + 4 * MINUTE_MS), warning: false })
  })

  test('a step that keeps failing leaves the last success to grow old, and warns after 48 hours', async () => {
    await service.eraseStale()
    db.failOn = (write) => write === 'courier.sql update'
    minutesLater(49 * 60)
    await expect(service.eraseStale()).resolves.toBeUndefined()
    const state = (await runs.jobStates()).find((s) => s.job === JOB)
    expect(state).toMatchObject({ lastSuccessAt: START, warning: true })
  })

  test('the log says how many, never whose phone was silent', async () => {
    rider('rider-nikos', 'ONLINE', 61)
    await service.eraseStale()
    expect(logged.join('\n')).toContain('Erased 1 rider positions')
    expect(logged.join('\n')).not.toContain('rider-nikos')
  })

  test('the dry run counts the same and erases nothing', async () => {
    rider('silent', 'ONLINE', 61)
    rider('heard', 'ONLINE', 5)
    expect(await service.dryRun()).toEqual({ minutes: 60, due: 1 })
    expect(hasPosition('silent')).toBe(true)
  })

  describe('in the waiting order sweep', () => {
    const sweepWith = (findLateOffers: () => Promise<never[]>, order: string[] = []) =>
      new WaitingOrderSweepService(
        {
          findLateOffers: async () => {
            order.push('late offers')
            return findLateOffers()
          },
          findWaitingForCourier: async () => {
            order.push('waiting orders')
            return []
          },
        } as never,
        {} as never,
        { findOn: async () => null } as never,
        {} as never,
        {} as never,
        {} as never,
        { registerTaskHandler: () => undefined } as never,
        service
      )

    test('every sweep erases the silent positions', async () => {
      rider('silent', 'ONLINE', 61)
      await sweepWith(async () => []).sweep(new Date())
      expect(hasPosition('silent')).toBe(false)
    })

    test('a sweep that can not read the offers still does, so orders in trouble never keep a position', async () => {
      rider('silent', 'ONLINE', 61)
      await sweepWith(async () => {
        throw new Error('broken')
      }).sweep(new Date())
      expect(hasPosition('silent')).toBe(false)
    })

    test('a failure of the erasing does not stop the sweep', async () => {
      const order: string[] = []
      db.failOn = () => true
      await expect(sweepWith(async () => [], order).sweep(new Date())).resolves.toBeUndefined()
      expect(order).toEqual(['late offers', 'waiting orders'])
    })
  })
})

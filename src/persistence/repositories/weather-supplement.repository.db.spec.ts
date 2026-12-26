import { EnumHarshWeather } from '@prisma/types'
import { freshDatabase, waitForLockWaiter } from '../test-database.spec'
import { addQuote, addWeatherSupplement, daysAgo, minutesAgo, NOW } from '../test-rows.spec'
import { WeatherSupplementRepository } from './weather-supplement.repository'

// Spec 0112 on a real Postgres: switching on/off and moving the end under the advisory lock, expiry at the end time,
// findSince, and the database CHECK/FK invariants. Run by `corepack yarn test:db`, which needs Docker.

// A promise the test opens by hand, so one transaction stays open while another waits on the lock.
function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

const HOUR_MS = 60 * 60 * 1000
const MINUTE_MS = 60 * 1000

describe('WeatherSupplementRepository on a real Postgres (spec 0112)', () => {
  const database = freshDatabase()
  let repository: WeatherSupplementRepository

  beforeEach(() => {
    repository = new WeatherSupplementRepository(database.prisma)
  })

  describe('switchOn and the advisory lock (AC-1, AC-2, AC-3, AC-5, AC-6)', () => {
    test('while the advisory lock is held by a transaction that switches the supplement on, a second admin waits and then answers ALREADY_ON with one row saved (AC-6)', async () => {
      const holdingLock = deferred()
      const release = deferred()
      let secondFinished = false

      // Hold the advisory lock directly in a transaction of our own (readPercent runs before the lock, so it cannot hold it).
      const firstTx = database.prisma.$transaction(
        async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('weather-supplement'))`
          const created = await tx.weatherSupplement.create({
            data: {
              weather: EnumHarshWeather.RAIN,
              percent: 20,
              startsAt: new Date(),
              endsAt: null,
              startedByUserId: 'admin-1',
            },
          })
          holdingLock.resolve()
          await release.promise
          return created
        },
        { timeout: 20_000 }
      )
      await holdingLock.promise

      const second = repository
        .switchOn({ weather: EnumHarshWeather.WIND, endsAt: null, startedByUserId: 'admin-2' }, () =>
          Promise.resolve(20)
        )
        .finally(() => {
          secondFinished = true
        })

      try {
        await waitForLockWaiter(database.prisma, () => secondFinished)
      } finally {
        release.resolve()
      }

      const firstRow = await firstTx
      const secondResult = await second

      expect(firstRow).toMatchObject({
        weather: EnumHarshWeather.RAIN,
        percent: 20,
        startedByUserId: 'admin-1',
        endsAt: null,
        endedAt: null,
      })
      expect(secondResult).toBe('ALREADY_ON')
      expect(await database.prisma.weatherSupplement.count()).toBe(1)
    })

    test('two concurrent switchOn calls held at the advisory lock race cleanly: one creates the period and the other answers ALREADY_ON (AC-6)', async () => {
      const holdingLock = deferred()
      const release = deferred()
      let anyFinished = false

      const gateTx = database.prisma.$transaction(
        async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('weather-supplement'))`
          holdingLock.resolve()
          await release.promise
        },
        { timeout: 20_000 }
      )
      await holdingLock.promise

      const first = repository
        .switchOn({ weather: EnumHarshWeather.RAIN, endsAt: null, startedByUserId: 'admin-1' }, () =>
          Promise.resolve(20)
        )
        .finally(() => {
          anyFinished = true
        })
      const second = repository
        .switchOn({ weather: EnumHarshWeather.WIND, endsAt: null, startedByUserId: 'admin-2' }, () =>
          Promise.resolve(20)
        )
        .finally(() => {
          anyFinished = true
        })

      // Wait until both switchOn transactions are genuinely parked on the advisory lock in Postgres.
      const hasAnyFinished = () => anyFinished
      try {
        for (let tries = 0; tries < 2000; tries++) {
          if (hasAnyFinished()) throw new Error('Expected both switchOn calls to wait for the open advisory lock')
          const rows = await database.prisma.$queryRaw<Array<{ waiting: number }>>`
            SELECT count(*)::int AS waiting
            FROM pg_locks l
            JOIN pg_stat_activity a ON a.pid = l.pid
            WHERE NOT l.granted AND a.datname = current_database()
          `
          if ((rows[0]?.waiting ?? 0) >= 2) break
          if (tries === 1999) throw new Error('Timed out waiting for both switchOn calls to block on the advisory lock')
        }
      } finally {
        release.resolve()
        await gateTx
      }

      const results = await Promise.all([first, second])
      const created = results.filter((r) => typeof r !== 'string')
      const refused = results.filter((r) => r === 'ALREADY_ON')

      expect(created).toHaveLength(1)
      expect(refused).toHaveLength(1)
      expect(await database.prisma.weatherSupplement.count()).toBe(1)
    })

    test('readPercent runs to completion BEFORE switchOn asks for the advisory lock', async () => {
      const holdingLock = deferred()
      const release = deferred()
      let readPercentFinished = false
      let switchOnFinished = false

      // Hold the advisory lock from another transaction so switchOn must park as soon as it asks for the lock.
      const holderTx = database.prisma.$transaction(
        async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('weather-supplement'))`
          holdingLock.resolve()
          await release.promise
        },
        { timeout: 20_000 }
      )
      await holdingLock.promise

      // Use a real DB query inside readPercent, matching ConfigRepository.getByKey.
      const switchOnPromise = repository
        .switchOn({ weather: EnumHarshWeather.RAIN, endsAt: null, startedByUserId: 'admin-1' }, async () => {
          await database.prisma.config.findFirst()
          readPercentFinished = true
          return 25
        })
        .finally(() => {
          switchOnFinished = true
        })

      try {
        // Once switchOn is blocked on the advisory lock, readPercent must already have finished.
        // If readPercent were moved inside underLock, switchOn would block first and readPercentFinished would be false.
        await waitForLockWaiter(database.prisma, () => switchOnFinished)
        expect(readPercentFinished).toBe(true)
        expect(switchOnFinished).toBe(false)
      } finally {
        release.resolve()
        await holderTx
        await switchOnPromise.catch(() => {})
      }

      const created = await switchOnPromise
      expect(created).toMatchObject({
        weather: EnumHarshWeather.RAIN,
        percent: 25,
        startedByUserId: 'admin-1',
      })
    })

    test('refuses PERCENT_NOT_SET when the setting is 0, writing nothing (AC-1)', async () => {
      const result = await repository.switchOn(
        { weather: EnumHarshWeather.RAIN, endsAt: null, startedByUserId: 'admin-1' },
        async () => 0
      )

      expect(result).toBe('PERCENT_NOT_SET')
      expect(await database.prisma.weatherSupplement.count()).toBe(0)
    })

    test('refuses END_NOT_IN_FUTURE when endsAt is in the past, writing nothing (AC-2)', async () => {
      const past = new Date(Date.now() - MINUTE_MS)
      const result = await repository.switchOn(
        { weather: EnumHarshWeather.HEAT, endsAt: past, startedByUserId: 'admin-1' },
        async () => 15
      )

      expect(result).toBe('END_NOT_IN_FUTURE')
      expect(await database.prisma.weatherSupplement.count()).toBe(0)
    })

    test('a period past its end time is off and a new one can start (AC-3)', async () => {
      const pastStart = new Date(Date.now() - 2 * HOUR_MS)
      const pastEnd = new Date(Date.now() - MINUTE_MS)
      await addWeatherSupplement(database.prisma, {
        weather: EnumHarshWeather.WIND,
        percent: 15,
        startsAt: pastStart,
        endsAt: pastEnd,
        endedAt: null,
      })

      expect(await repository.findOn(new Date())).toBeNull()

      const nextEnd = new Date(Date.now() + 2 * HOUR_MS)
      const created = await repository.switchOn(
        { weather: EnumHarshWeather.RAIN, endsAt: nextEnd, startedByUserId: 'admin-2' },
        async () => 25
      )

      expect(created).toMatchObject({
        weather: EnumHarshWeather.RAIN,
        percent: 25,
        endsAt: nextEnd,
        startedByUserId: 'admin-2',
      })
      expect(await database.prisma.weatherSupplement.count()).toBe(2)
    })
  })

  describe('changeEnd (AC-4)', () => {
    test('sets, moves and removes the end time, keeping each change in order', async () => {
      const created = await repository.switchOn(
        { weather: EnumHarshWeather.RAIN, endsAt: null, startedByUserId: 'admin-1' },
        async () => 20
      )
      if (typeof created === 'string') throw new Error(created)

      const firstEnd = new Date(Date.now() + HOUR_MS)
      const movedEnd = new Date(Date.now() + 3 * HOUR_MS)

      const set = await repository.changeEnd(created.id, firstEnd, 'admin-2')
      expect(set).toMatchObject({ endsAt: firstEnd })

      const moved = await repository.changeEnd(created.id, movedEnd, 'admin-3')
      expect(moved).toMatchObject({ endsAt: movedEnd })

      const removed = await repository.changeEnd(created.id, null, 'admin-1')
      if (typeof removed === 'string') throw new Error(removed)
      expect(removed.endsAt).toBeNull()
      expect(removed.endChanges).toHaveLength(3)
      expect(
        removed.endChanges.map((c) => ({
          oldEndsAt: c.oldEndsAt,
          newEndsAt: c.newEndsAt,
          changedByUserId: c.changedByUserId,
        }))
      ).toEqual([
        { oldEndsAt: null, newEndsAt: firstEnd, changedByUserId: 'admin-2' },
        { oldEndsAt: firstEnd, newEndsAt: movedEnd, changedByUserId: 'admin-3' },
        { oldEndsAt: movedEnd, newEndsAt: null, changedByUserId: 'admin-1' },
      ])
    })

    test('the same end time again writes no end-change row (both a timestamp and null)', async () => {
      const end = new Date(Date.now() + HOUR_MS)
      const created = await repository.switchOn(
        { weather: EnumHarshWeather.RAIN, endsAt: end, startedByUserId: 'admin-1' },
        async () => 20
      )
      if (typeof created === 'string') throw new Error(created)

      const sameTime = await repository.changeEnd(created.id, new Date(end.getTime()), 'admin-2')
      expect(sameTime).toMatchObject({ id: created.id, endsAt: end, endChanges: [] })
      expect(await database.prisma.weatherSupplementEndChange.count()).toBe(0)

      // Remove end (writes 1 row), then remove again (writes nothing).
      await repository.changeEnd(created.id, null, 'admin-2')
      const sameNull = await repository.changeEnd(created.id, null, 'admin-3')
      expect(sameNull).toMatchObject({ id: created.id, endsAt: null })
      expect(await database.prisma.weatherSupplementEndChange.count()).toBe(1)
    })

    test('refuses NOT_FOUND, ALREADY_OFF (switched off or past end), and END_NOT_IN_FUTURE', async () => {
      const future = new Date(Date.now() + HOUR_MS)
      const past = new Date(Date.now() - MINUTE_MS)

      expect(await repository.changeEnd('missing-id', future, 'admin-1')).toBe('NOT_FOUND')

      const expired = await addWeatherSupplement(database.prisma, {
        startsAt: new Date(Date.now() - 2 * HOUR_MS),
        endsAt: past,
      })
      expect(await repository.changeEnd(expired.id, future, 'admin-1')).toBe('ALREADY_OFF')

      const active = await repository.switchOn(
        { weather: EnumHarshWeather.RAIN, endsAt: null, startedByUserId: 'admin-1' },
        async () => 20
      )
      if (typeof active === 'string') throw new Error(active)
      expect(await repository.changeEnd(active.id, past, 'admin-1')).toBe('END_NOT_IN_FUTURE')

      await repository.switchOff(active.id, 'admin-1')
      expect(await repository.changeEnd(active.id, future, 'admin-1')).toBe('ALREADY_OFF')
    })
  })

  describe('switchOff (AC-3)', () => {
    test('ends an active period, records who ended it, and refuses a second switchOff or unknown id', async () => {
      expect(await repository.switchOff('missing-id', 'admin-1')).toBe('NOT_FOUND')

      const active = await repository.switchOn(
        { weather: EnumHarshWeather.COLD_SNOW, endsAt: null, startedByUserId: 'admin-1' },
        async () => 30
      )
      if (typeof active === 'string') throw new Error(active)

      const ended = await repository.switchOff(active.id, 'admin-2')
      if (typeof ended === 'string') throw new Error(ended)
      expect(ended.endedByUserId).toBe('admin-2')
      expect(ended.endedAt).toBeInstanceOf(Date)
      expect(await repository.findOn(new Date())).toBeNull()

      expect(await repository.switchOff(active.id, 'admin-2')).toBe('ALREADY_OFF')
    })

    test('refuses ALREADY_OFF for a period that already ended by its clock', async () => {
      const expired = await addWeatherSupplement(database.prisma, {
        startsAt: new Date(Date.now() - 2 * HOUR_MS),
        endsAt: new Date(Date.now() - MINUTE_MS),
      })

      expect(await repository.switchOff(expired.id, 'admin-1')).toBe('ALREADY_OFF')
    })
  })

  describe('findOn, findLatest and findSince (AC-3, AC-18)', () => {
    test('findOn treats endsAt equal to now as already off (AC-3)', async () => {
      const endAtNow = await addWeatherSupplement(database.prisma, {
        startsAt: minutesAgo(60),
        endsAt: NOW,
        endedAt: null,
      })

      expect(await repository.findOn(NOW)).toBeNull()
      // One millisecond before its end it is still on.
      expect((await repository.findOn(new Date(NOW.getTime() - 1)))?.id).toBe(endAtNow.id)
    })

    test('findSince returns periods still on or ended after since, newest first, leaving out older ones (AC-18)', async () => {
      const since = daysAgo(60)

      // Ended by hand before since -> excluded.
      await addWeatherSupplement(database.prisma, {
        startsAt: daysAgo(90),
        endedAt: daysAgo(61),
      })
      // Ended by hand exactly at since -> excluded.
      await addWeatherSupplement(database.prisma, {
        startsAt: daysAgo(80),
        endedAt: since,
      })
      // Ended by clock before since -> excluded.
      await addWeatherSupplement(database.prisma, {
        startsAt: daysAgo(75),
        endsAt: daysAgo(65),
        endedAt: null,
      })
      // Ended by clock exactly at since -> excluded.
      await addWeatherSupplement(database.prisma, {
        startsAt: daysAgo(70),
        endsAt: since,
        endedAt: null,
      })

      // Started before since, ended by hand after since -> included.
      const crossedManual = await addWeatherSupplement(database.prisma, {
        startsAt: daysAgo(62),
        endedAt: daysAgo(59),
      })
      // Ended by clock after since -> included.
      const endedByClock = await addWeatherSupplement(database.prisma, {
        startsAt: daysAgo(10),
        endsAt: daysAgo(9),
        endedAt: null,
      })
      // Still on with no planned end -> included.
      const openNow = await addWeatherSupplement(database.prisma, {
        startsAt: minutesAgo(30),
        endsAt: null,
        endedAt: null,
      })

      const found = await repository.findSince(since)
      expect(found.map((row) => row.id)).toEqual([openNow.id, endedByClock.id, crossedManual.id])
    })

    test('findLatest returns newest first up to limit', async () => {
      const oldest = await addWeatherSupplement(database.prisma, { startsAt: daysAgo(3) })
      const middle = await addWeatherSupplement(database.prisma, { startsAt: daysAgo(2) })
      const newest = await addWeatherSupplement(database.prisma, { startsAt: daysAgo(1) })

      const latest = await repository.findLatest(2)
      expect(latest.map((row) => row.id)).toEqual([newest.id, middle.id])
      expect(latest.map((row) => row.id)).not.toContain(oldest.id)
    })
  })

  describe('database CHECK and FK invariants', () => {
    test('refuses percent outside 1..50 on WeatherSupplement', async () => {
      await expect(addWeatherSupplement(database.prisma, { percent: 0 })).rejects.toThrow(
        'WeatherSupplement_percent_range'
      )
      await expect(addWeatherSupplement(database.prisma, { percent: 51 })).rejects.toThrow(
        'WeatherSupplement_percent_range'
      )
    })

    test('enforces DeliveryQuote weather checks and blocks deleting a referenced period', async () => {
      const period = await addWeatherSupplement(database.prisma, { percent: 20 })

      // Valid: percentage > 0 with a period, even when fee rounds to 0 on a tiny order.
      const tiny = await addQuote(database.prisma, {
        weatherPercent: 1,
        weatherFee: 0,
        weatherSupplementId: period.id,
      })
      expect(tiny.weatherSupplementId).toBe(period.id)

      // Invalid: percentage > 0 without a period id.
      await expect(
        addQuote(database.prisma, { weatherPercent: 20, weatherFee: 70, weatherSupplementId: null })
      ).rejects.toThrow('DeliveryQuote_weather_whole')

      // Invalid: fee > 0 with percentage 0.
      await expect(
        addQuote(database.prisma, { weatherPercent: 0, weatherFee: 70, weatherSupplementId: null })
      ).rejects.toThrow('DeliveryQuote_weather_whole')

      // Invalid: period id set with percentage 0.
      await expect(
        addQuote(database.prisma, { weatherPercent: 0, weatherFee: 0, weatherSupplementId: period.id })
      ).rejects.toThrow('DeliveryQuote_weather_whole')

      // Deleting a period referenced by a quote is blocked (ON DELETE RESTRICT).
      await expect(database.prisma.weatherSupplement.delete({ where: { id: period.id } })).rejects.toThrow()
    })
  })
})

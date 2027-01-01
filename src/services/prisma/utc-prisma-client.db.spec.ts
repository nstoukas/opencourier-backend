import { Client } from 'pg'
import { testDatabaseAddress } from 'src/persistence/test-database.spec'
import { PrismaService } from './prisma.service'
import { UtcPrismaClient } from './utc-prisma-client'

// Scope row 303: the test Postgres server runs on Europe/Athens on purpose. Every connection opened through
// UtcPrismaClient or PrismaService must negotiate UTC itself, keep existing connection options, override any
// conflicting TimeZone option, and preserve other URL parameters such as connection_limit.

// Track clients created per test so every connection pool is cleanly disconnected afterwards.
describe('UtcPrismaClient and PrismaService connection settings (row 303)', () => {
  const clientsToClose: Array<{ $disconnect(): Promise<void> }> = []

  afterEach(async () => {
    while (clientsToClose.length > 0) {
      const client = clientsToClose.pop()
      await client?.$disconnect()
    }
  })

  function track<T extends { $disconnect(): Promise<void> }>(client: T): T {
    clientsToClose.push(client)
    return client
  }

  // Prisma prints a long warning at the 10th client in one process; mute only the constructor call, as test-database.spec.ts does.
  function makeClient(url: string): UtcPrismaClient {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      return track(new UtcPrismaClient({ datasources: { postgres: { url } } }))
    } finally {
      warn.mockRestore()
    }
  }

  test('the Postgres server itself is on Europe/Athens while UtcPrismaClient and PrismaService both run on UTC', async () => {
    const serverUrl = testDatabaseAddress().toString()

    // Ask the server directly with a plain pg client (no options=-c TimeZone=UTC), so this test cannot pass on a UTC server.
    const pgClient = new Client({ connectionString: serverUrl })
    await pgClient.connect()
    try {
      const serverZone = await pgClient.query<{ TimeZone: string }>('SHOW TimeZone')
      expect(serverZone.rows).toEqual([{ TimeZone: 'Europe/Athens' }])
    } finally {
      await pgClient.end()
    }

    const utcClient = track(new UtcPrismaClient({ datasources: { postgres: { url: serverUrl } } }))
    const prismaService = track(new PrismaService({ datasources: { postgres: { url: serverUrl } } }))

    expect(await utcClient.$queryRaw`SHOW TimeZone`).toEqual([{ TimeZone: 'UTC' }])
    expect(await prismaService.$queryRaw`SHOW TimeZone`).toEqual([{ TimeZone: 'UTC' }])
  })

  test('every pooled connection is on UTC (several concurrent queries across distinct backend PIDs)', async () => {
    const address = testDatabaseAddress()
    address.searchParams.set('connection_limit', '4')
    const client = track(new UtcPrismaClient({ datasources: { postgres: { url: address.toString() } } }))

    // Run four queries at the same time with a short sleep so Prisma must open multiple pooled connections.
    const results = await Promise.all(
      Array.from(
        { length: 4 },
        () =>
          client.$queryRaw<Array<{ pid: number; tz: string }>>`
          SELECT pg_backend_pid() AS "pid", current_setting('TimeZone') AS "tz"
          FROM pg_sleep(0.2)
        `
      )
    )

    const pids = new Set(results.map(([row]) => row?.pid))
    const zones = results.map(([row]) => row?.tz)

    expect(pids.size).toBeGreaterThanOrEqual(3)
    expect(zones).toEqual(['UTC', 'UTC', 'UTC', 'UTC'])
  })

  test('keeps settings already in the URL options and overrides a TimeZone already there with UTC', async () => {
    const address = testDatabaseAddress()
    address.searchParams.set('options', '-c statement_timeout=7000 -c TimeZone=America/New_York')
    const client = track(new UtcPrismaClient({ datasources: { postgres: { url: address.toString() } } }))

    const [row] = await client.$queryRaw<Array<{ timeout: string; tz: string }>>`
      SELECT current_setting('statement_timeout') AS "timeout", current_setting('TimeZone') AS "tz"
    `

    expect(row).toEqual({ timeout: '7s', tz: 'UTC' })
  })

  test('preserves other URL parameters such as connection_limit and application_name', async () => {
    const address = testDatabaseAddress()
    // Cap the pool at 2 connections; running 4 concurrent sleeps must reuse those 2 PIDs (not open 4).
    address.searchParams.set('connection_limit', '2')
    address.searchParams.set('application_name', 'utc_param_check')
    const client = track(new UtcPrismaClient({ datasources: { postgres: { url: address.toString() } } }))

    const results = await Promise.all(
      Array.from(
        { length: 4 },
        () =>
          client.$queryRaw<Array<{ pid: number; app: string; tz: string }>>`
          SELECT pg_backend_pid() AS "pid",
                 current_setting('application_name') AS "app",
                 current_setting('TimeZone') AS "tz"
          FROM pg_sleep(0.15)
        `
      )
    )

    const pids = new Set(results.map(([row]) => row?.pid))

    expect(pids.size).toBe(2)
    expect(results.map(([row]) => row?.app)).toEqual([
      'utc_param_check',
      'utc_param_check',
      'utc_param_check',
      'utc_param_check',
    ])
    expect(results.map(([row]) => row?.tz)).toEqual(['UTC', 'UTC', 'UTC', 'UTC'])
  })

  describe('refuseUnlessOnUtc on a single-connection pool', () => {
    // Limit the pool to a single connection so SET TimeZone applies to the exact session refuseUnlessOnUtc inspects.
    async function clientWithSessionZone(zone: string): Promise<UtcPrismaClient> {
      const address = testDatabaseAddress()
      address.searchParams.set('connection_limit', '1')
      const client = makeClient(address.toString())
      await client.$connect()
      await client.$executeRawUnsafe(`SET TimeZone TO '${zone}'`)
      return client
    }

    test.each(['UTC', 'Etc/UTC', 'GMT'])('accepts permanent-UTC zone %s', async (zone) => {
      const client = await clientWithSessionZone(zone)

      await expect(client.refuseUnlessOnUtc()).resolves.toBeUndefined()
    })

    // Europe/London equals UTC only in winter (BST is UTC+1 in summer), so it must be refused just like Europe/Athens.
    test.each(['Europe/London', 'Europe/Athens'])('refuses non-UTC zone %s and names it', async (zone) => {
      const client = await clientWithSessionZone(zone)

      await expect(client.refuseUnlessOnUtc()).rejects.toThrow(`The database connection is on ${zone}, not UTC`)
    })
  })

  describe('summer TIMESTAMP(3) comparisons against Date parameters (EEST +3h)', () => {
    // On 2026-07-15, Europe/Athens is UTC+3 (EEST). Comparing a TIMESTAMP(3) value (no time zone) with a JS Date
    // parameter casts the stored timestamp in the session's time zone: on UTC 10:00 stays 10:00Z, while on
    // Europe/Athens 10:00 is read as 07:00Z (three hours earlier).
    const oneHourBefore = new Date('2026-07-15T09:00:00.000Z')
    const oneHourAfter = new Date('2026-07-15T11:00:00.000Z')
    // 2.5 hours before 10:00Z: distinguishes the 3-hour summer offset (07:00Z < 07:30Z) from winter's 2 hours (08:00Z > 07:30Z).
    const twoAndHalfHoursBefore = new Date('2026-07-15T07:30:00.000Z')

    interface SummerCheck {
      afterMinusOne: boolean
      beforePlusOne: boolean
      beforeMinusOne: boolean
      afterPlusOne: boolean
      afterMinusTwoAndHalf: boolean
    }

    async function compareSummerTimestamp(client: UtcPrismaClient): Promise<SummerCheck> {
      const [row] = await client.$queryRaw<SummerCheck[]>`
        SELECT
          (TIMESTAMP(3) '2026-07-15 10:00:00' > ${oneHourBefore}) AS "afterMinusOne",
          (TIMESTAMP(3) '2026-07-15 10:00:00' < ${oneHourAfter}) AS "beforePlusOne",
          (TIMESTAMP(3) '2026-07-15 10:00:00' < ${oneHourBefore}) AS "beforeMinusOne",
          (TIMESTAMP(3) '2026-07-15 10:00:00' > ${oneHourAfter}) AS "afterPlusOne",
          (TIMESTAMP(3) '2026-07-15 10:00:00' > ${twoAndHalfHoursBefore}) AS "afterMinusTwoAndHalf"
      `
      if (!row) throw new Error('Expected one comparison row from Postgres')
      return row
    }

    test('gives the right answer through UtcPrismaClient and the wrong one on a Europe/Athens session', async () => {
      const serverUrl = testDatabaseAddress().toString()
      const utcClient = makeClient(serverUrl)

      // Through UtcPrismaClient (UTC session), 2026-07-15 10:00 is between 09:00Z and 11:00Z and after 07:30Z.
      expect(await compareSummerTimestamp(utcClient)).toEqual({
        afterMinusOne: true,
        beforePlusOne: true,
        beforeMinusOne: false,
        afterPlusOne: false,
        afterMinusTwoAndHalf: true,
      })

      // On a single-connection session switched to Europe/Athens, Postgres reads 2026-07-15 10:00 as 07:00Z (+3h shift),
      // so it falls BEFORE both 09:00Z and 07:30Z.
      const address = testDatabaseAddress()
      address.searchParams.set('connection_limit', '1')
      const athensClient = makeClient(address.toString())
      await athensClient.$connect()
      await athensClient.$executeRaw`SET TimeZone TO 'Europe/Athens'`

      expect(await compareSummerTimestamp(athensClient)).toEqual({
        afterMinusOne: false,
        beforePlusOne: true,
        beforeMinusOne: true,
        afterPlusOne: false,
        afterMinusTwoAndHalf: false,
      })
    })
  })

  describe('plan_cache_mode=force_custom_plan (row 440)', () => {
    test('the server defaults to auto while UtcPrismaClient and PrismaService both answer force_custom_plan', async () => {
      const serverUrl = testDatabaseAddress().toString()

      // Confirm the server itself is on Postgres's default (auto), so this test cannot pass accidentally.
      const pgClient = new Client({ connectionString: serverUrl })
      await pgClient.connect()
      try {
        const serverMode = await pgClient.query<{ plan_cache_mode: string }>('SHOW plan_cache_mode')
        expect(serverMode.rows).toEqual([{ plan_cache_mode: 'auto' }])
      } finally {
        await pgClient.end()
      }

      const utcClient = makeClient(serverUrl)
      const prismaService = track(new PrismaService({ datasources: { postgres: { url: serverUrl } } }))

      expect(await utcClient.$queryRaw`SHOW plan_cache_mode`).toEqual([{ plan_cache_mode: 'force_custom_plan' }])
      expect(await prismaService.$queryRaw`SHOW plan_cache_mode`).toEqual([{ plan_cache_mode: 'force_custom_plan' }])
    })

    test('overrides an earlier plan_cache_mode option in the URL while keeping unrelated options and UTC', async () => {
      const address = testDatabaseAddress()
      address.searchParams.set('options', '-c statement_timeout=7000 -c plan_cache_mode=force_generic_plan')
      const client = makeClient(address.toString())

      const [row] = await client.$queryRaw<Array<{ timeout: string; mode: string; tz: string }>>`
        SELECT
          current_setting('statement_timeout') AS "timeout",
          current_setting('plan_cache_mode') AS "mode",
          current_setting('TimeZone') AS "tz"
      `

      expect(row).toEqual({ timeout: '7s', mode: 'force_custom_plan', tz: 'UTC' })
    })

    describe('plansForTheValues on a single-connection pool', () => {
      // Limit the pool to a single connection so SET plan_cache_mode applies to the exact session plansForTheValues reads.
      async function clientWithPlanCacheMode(mode: string): Promise<UtcPrismaClient> {
        const address = testDatabaseAddress()
        address.searchParams.set('connection_limit', '1')
        const client = makeClient(address.toString())
        await client.$connect()
        await client.$executeRawUnsafe(`SET plan_cache_mode TO '${mode}'`)
        return client
      }

      test('answers true through a normal UtcPrismaClient and PrismaService', async () => {
        const serverUrl = testDatabaseAddress().toString()
        const utcClient = makeClient(serverUrl)
        const prismaService = track(new PrismaService({ datasources: { postgres: { url: serverUrl } } }))

        await expect(utcClient.plansForTheValues()).resolves.toBe(true)
        await expect(prismaService.plansForTheValues()).resolves.toBe(true)
      })

      test.each(['auto', 'force_generic_plan'])(
        'answers false after the session is set to %s',
        async (mode) => {
          const client = await clientWithPlanCacheMode(mode)

          await expect(client.plansForTheValues()).resolves.toBe(false)
        }
      )

      test('answers true when the session is explicitly set to force_custom_plan', async () => {
        const client = await clientWithPlanCacheMode('force_custom_plan')

        await expect(client.plansForTheValues()).resolves.toBe(true)
      })
    })
  })
})

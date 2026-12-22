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
})

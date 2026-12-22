import { testDatabaseAddress } from 'src/persistence/test-database.spec'
import { PrismaService } from './prisma.service'

// Scope row 303 (second pass): PrismaService.onModuleInit must verify with Postgres (`SHOW TimeZone`) that the
// connection really is on UTC after connecting, and refuse to start if something (such as a connection pooler) left
// the session on another time zone.

describe('PrismaService startup UTC check on a real Postgres (row 303)', () => {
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

  test('onModuleInit resolves on a normal PrismaService connected to the Europe/Athens test server', async () => {
    const serverUrl = testDatabaseAddress().toString()
    const service = track(new PrismaService({ datasources: { postgres: { url: serverUrl } } }))

    await expect(service.onModuleInit()).resolves.toBeUndefined()
  })

  test('onModuleInit rejects naming the zone when the session is really on Europe/Athens, without leaking the address or password', async () => {
    const address = testDatabaseAddress()
    // Limit the pool to a single connection so SET TimeZone applies to the exact connection SHOW TimeZone reads.
    address.searchParams.set('connection_limit', '1')
    const url = address.toString()
    const service = track(new PrismaService({ datasources: { postgres: { url } } }))

    await service.$connect()
    await service.$executeRaw`SET TimeZone TO 'Europe/Athens'`

    let caught: Error | undefined
    try {
      await service.onModuleInit()
    } catch (error) {
      caught = error as Error
    }

    expect(caught).toBeInstanceOf(Error)
    expect(caught?.message).toBe('The database connection is on Europe/Athens, not UTC')
    // Make sure the password check below is meaningful rather than matching an empty string.
    expect(address.password.length).toBeGreaterThan(0)
    expect(caught?.message).not.toContain(url)
    expect(caught?.message).not.toContain(address.host)
    expect(caught?.message).not.toContain(address.hostname)
    expect(caught?.message).not.toContain(address.password)
  })

  test('onModuleInit rejects naming whatever non-UTC zone the session is actually on', async () => {
    const address = testDatabaseAddress()
    // Limit the pool to a single connection so SET TimeZone applies to the exact connection SHOW TimeZone reads.
    address.searchParams.set('connection_limit', '1')
    const service = track(new PrismaService({ datasources: { postgres: { url: address.toString() } } }))

    await service.$connect()
    await service.$executeRaw`SET TimeZone TO 'America/New_York'`

    await expect(service.onModuleInit()).rejects.toThrow('The database connection is on America/New_York, not UTC')
  })

  test.each(['Etc/UTC', 'GMT'])(
    'onModuleInit resolves on a single-connection pool whose session is set to %s',
    async (zone) => {
      const address = testDatabaseAddress()
      // Limit the pool to a single connection so SET TimeZone applies to the exact connection onModuleInit checks.
      address.searchParams.set('connection_limit', '1')
      const service = track(new PrismaService({ datasources: { postgres: { url: address.toString() } } }))

      await service.$connect()
      await service.$executeRawUnsafe(`SET TimeZone TO '${zone}'`)

      await expect(service.onModuleInit()).resolves.toBeUndefined()
    }
  )

  test('onModuleInit rejects naming Europe/London (equal to UTC only in winter)', async () => {
    const address = testDatabaseAddress()
    // Limit the pool to a single connection so SET TimeZone applies to the exact connection onModuleInit checks.
    address.searchParams.set('connection_limit', '1')
    const service = track(new PrismaService({ datasources: { postgres: { url: address.toString() } } }))

    await service.$connect()
    await service.$executeRaw`SET TimeZone TO 'Europe/London'`

    await expect(service.onModuleInit()).rejects.toThrow('The database connection is on Europe/London, not UTC')
  })
})

const mockConnect = jest.fn()
const mockDisconnect = jest.fn()
const mockQueryRaw = jest.fn()

// Replace PrismaClient with a lightweight fake so these tests run with no database or query engine.
jest.mock('@prisma/types', () => ({
  PrismaClient: class FakePrismaClient {
    $connect = (...args: unknown[]) => mockConnect(...args)
    $disconnect = (...args: unknown[]) => mockDisconnect(...args)
    $queryRaw = (...args: unknown[]) => mockQueryRaw(...args)
  },
}))

import { PrismaService } from './prisma.service'
import { UtcPrismaClient } from './utc-prisma-client'

const DUMMY_DB_URL = 'postgresql://user:pass@127.0.0.1:5432/app'

// Scope row 303: unit tests for UtcPrismaClient.refuseUnlessOnUtc and PrismaService.onModuleInit ordering and edge cases.
describe('PrismaService.onModuleInit and UtcPrismaClient.refuseUnlessOnUtc without a database (row 303)', () => {
  beforeEach(() => {
    mockConnect.mockReset()
    mockDisconnect.mockReset()
    mockQueryRaw.mockReset()
  })

  function createService(): PrismaService {
    return new PrismaService({ datasources: { postgres: { url: DUMMY_DB_URL } } })
  }

  test('resolves when current_setting(TimeZone) returns UTC, and runs the check after $connect', async () => {
    const callOrder: string[] = []
    mockConnect.mockImplementation(async () => {
      callOrder.push('$connect')
    })
    mockQueryRaw.mockImplementation(async () => {
      callOrder.push('$queryRaw')
      return [{ zone: 'UTC' }]
    })

    const service = createService()
    await expect(service.onModuleInit()).resolves.toBeUndefined()

    expect(callOrder).toEqual(['$connect', '$queryRaw'])
    expect(mockConnect).toHaveBeenCalledTimes(1)
    expect(mockQueryRaw).toHaveBeenCalledTimes(1)
  })

  test.each(['UTC', 'Etc/UTC', 'GMT'])('accepts permanent-UTC zone name %s', async (zone) => {
    mockConnect.mockResolvedValue(undefined)
    mockQueryRaw.mockResolvedValue([{ zone }])

    const service = createService()
    await expect(service.onModuleInit()).resolves.toBeUndefined()

    const client = new UtcPrismaClient({ datasources: { postgres: { url: DUMMY_DB_URL } } })
    await expect(client.refuseUnlessOnUtc()).resolves.toBeUndefined()
  })

  test('rejects with "an unknown time zone" when the zone query returns an empty result', async () => {
    mockConnect.mockResolvedValue(undefined)
    mockQueryRaw.mockResolvedValue([])

    const service = createService()

    await expect(service.onModuleInit()).rejects.toThrow('The database connection is on an unknown time zone, not UTC')
  })

  test('rejects with "an unknown time zone" when the row returned has no zone value', async () => {
    mockConnect.mockResolvedValue(undefined)
    mockQueryRaw.mockResolvedValue([{}])

    const service = createService()

    await expect(service.onModuleInit()).rejects.toThrow('The database connection is on an unknown time zone, not UTC')
  })

  test.each(['Europe/Athens', 'Europe/London'])(
    'rejects naming the zone when the database reports %s',
    async (zone) => {
      mockConnect.mockResolvedValue(undefined)
      mockQueryRaw.mockResolvedValue([{ zone }])

      const service = createService()

      await expect(service.onModuleInit()).rejects.toThrow(`The database connection is on ${zone}, not UTC`)
    }
  )

  test('passes on a failed $connect error and does not run the UTC check', async () => {
    const connectError = new Error('could not connect to database')
    mockConnect.mockRejectedValue(connectError)

    const service = createService()

    await expect(service.onModuleInit()).rejects.toBe(connectError)
    expect(mockQueryRaw).not.toHaveBeenCalled()
  })
})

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

const DUMMY_DB_URL = 'postgresql://user:pass@127.0.0.1:5432/app'

// Scope row 303 (second pass): unit tests for PrismaService.onModuleInit startup UTC check ordering and edge cases.
describe('PrismaService.onModuleInit without a database (row 303)', () => {
  beforeEach(() => {
    mockConnect.mockReset()
    mockDisconnect.mockReset()
    mockQueryRaw.mockReset()
  })

  function createService(): PrismaService {
    return new PrismaService({ datasources: { postgres: { url: DUMMY_DB_URL } } })
  }

  test('resolves when SHOW TimeZone returns UTC, and runs the check after $connect', async () => {
    const callOrder: string[] = []
    mockConnect.mockImplementation(async () => {
      callOrder.push('$connect')
    })
    mockQueryRaw.mockImplementation(async () => {
      callOrder.push('$queryRaw')
      return [{ TimeZone: 'UTC' }]
    })

    const service = createService()
    await expect(service.onModuleInit()).resolves.toBeUndefined()

    expect(callOrder).toEqual(['$connect', '$queryRaw'])
    expect(mockConnect).toHaveBeenCalledTimes(1)
    expect(mockQueryRaw).toHaveBeenCalledTimes(1)
  })

  test('rejects with "an unknown time zone" when SHOW TimeZone returns an empty result', async () => {
    mockConnect.mockResolvedValue(undefined)
    mockQueryRaw.mockResolvedValue([])

    const service = createService()

    await expect(service.onModuleInit()).rejects.toThrow('The database connection is on an unknown time zone, not UTC')
  })

  test('rejects with "an unknown time zone" when the row returned by SHOW TimeZone has no TimeZone value', async () => {
    mockConnect.mockResolvedValue(undefined)
    mockQueryRaw.mockResolvedValue([{}])

    const service = createService()

    await expect(service.onModuleInit()).rejects.toThrow('The database connection is on an unknown time zone, not UTC')
  })

  test('rejects naming the zone when SHOW TimeZone returns a zone other than UTC', async () => {
    mockConnect.mockResolvedValue(undefined)
    mockQueryRaw.mockResolvedValue([{ TimeZone: 'Europe/Athens' }])

    const service = createService()

    await expect(service.onModuleInit()).rejects.toThrow('The database connection is on Europe/Athens, not UTC')
  })

  test('passes on a failed $connect error and does not run the SHOW TimeZone check', async () => {
    const connectError = new Error('could not connect to database')
    mockConnect.mockRejectedValue(connectError)

    const service = createService()

    await expect(service.onModuleInit()).rejects.toBe(connectError)
    expect(mockQueryRaw).not.toHaveBeenCalled()
  })
})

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

import { Logger } from '@nestjs/common'
import { PrismaService } from './prisma.service'
import { UtcPrismaClient } from './utc-prisma-client'

const DUMMY_DB_URL = 'postgresql://user:pass@127.0.0.1:5432/app'

// Helper to inspect the SQL text passed to Prisma's tagged-template $queryRaw mock.
function sqlTextOf(firstArg: unknown): string {
  return Array.isArray(firstArg) ? firstArg.join('?') : String(firstArg)
}

// Scope row 303: unit tests for UtcPrismaClient.refuseUnlessOnUtc and PrismaService.onModuleInit ordering and edge cases.
describe('PrismaService.onModuleInit and UtcPrismaClient.refuseUnlessOnUtc without a database (row 303)', () => {
  beforeEach(() => {
    mockConnect.mockReset()
    mockDisconnect.mockReset()
    mockQueryRaw.mockReset()
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  function createService(): PrismaService {
    return new PrismaService({ datasources: { postgres: { url: DUMMY_DB_URL } } })
  }

  test('resolves when current_setting(TimeZone) returns UTC, and runs the UTC check then plan_cache_mode check after $connect', async () => {
    const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {})
    const callOrder: string[] = []
    mockConnect.mockImplementation(async () => {
      callOrder.push('$connect')
    })
    mockQueryRaw.mockImplementation(async (sql: unknown) => {
      const text = sqlTextOf(sql)
      if (text.includes('TimeZone')) {
        callOrder.push('TimeZone')
        return [{ zone: 'UTC' }]
      }
      if (text.includes('plan_cache_mode')) {
        callOrder.push('plan_cache_mode')
        return [{ mode: 'force_custom_plan' }]
      }
      throw new Error(`Unexpected query: ${text}`)
    })

    const service = createService()
    await expect(service.onModuleInit()).resolves.toBeUndefined()

    expect(callOrder).toEqual(['$connect', 'TimeZone', 'plan_cache_mode'])
    expect(mockConnect).toHaveBeenCalledTimes(1)
    expect(mockQueryRaw).toHaveBeenCalledTimes(2)
    expect(warnSpy).not.toHaveBeenCalled()
  })

  test.each(['UTC', 'Etc/UTC', 'GMT'])('accepts permanent-UTC zone name %s', async (zone) => {
    const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {})
    mockConnect.mockResolvedValue(undefined)
    mockQueryRaw.mockImplementation(async (sql: unknown) =>
      sqlTextOf(sql).includes('plan_cache_mode') ? [{ mode: 'force_custom_plan' }] : [{ zone }]
    )

    const service = createService()
    await expect(service.onModuleInit()).resolves.toBeUndefined()
    expect(warnSpy).not.toHaveBeenCalled()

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

// Scope row 440: unit tests for UtcPrismaClient.plansForTheValues and PrismaService.onModuleInit's plan_cache_mode warning.
describe('PrismaService.onModuleInit and UtcPrismaClient.plansForTheValues without a database (row 440)', () => {
  beforeEach(() => {
    mockConnect.mockReset()
    mockDisconnect.mockReset()
    mockQueryRaw.mockReset()
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  function createService(): PrismaService {
    return new PrismaService({ datasources: { postgres: { url: DUMMY_DB_URL } } })
  }

  test('plansForTheValues returns true only for force_custom_plan and false for auto, force_generic_plan or empty rows', async () => {
    const client = new UtcPrismaClient({ datasources: { postgres: { url: DUMMY_DB_URL } } })

    mockQueryRaw.mockResolvedValueOnce([{ mode: 'force_custom_plan' }])
    await expect(client.plansForTheValues()).resolves.toBe(true)

    for (const answer of [[{ mode: 'auto' }], [{ mode: 'force_generic_plan' }], [], [{}]]) {
      mockQueryRaw.mockResolvedValueOnce(answer)
      await expect(client.plansForTheValues()).resolves.toBe(false)
    }
  })

  test('onModuleInit logs nothing and resolves when plansForTheValues answers true', async () => {
    const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {})
    mockConnect.mockResolvedValue(undefined)
    mockQueryRaw
      .mockResolvedValueOnce([{ zone: 'UTC' }])
      .mockResolvedValueOnce([{ mode: 'force_custom_plan' }])

    const service = createService()
    await expect(service.onModuleInit()).resolves.toBeUndefined()

    expect(warnSpy).not.toHaveBeenCalled()
  })

  test.each([
    ['auto', [{ mode: 'auto' }]],
    ['force_generic_plan', [{ mode: 'force_generic_plan' }]],
    ['empty result', []],
  ])('onModuleInit logs exactly one warning and still resolves when plan_cache_mode returns %s', async (_label, answer) => {
    const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {})
    mockConnect.mockResolvedValue(undefined)
    mockQueryRaw.mockResolvedValueOnce([{ zone: 'UTC' }]).mockResolvedValueOnce(answer)

    const service = createService()
    await expect(service.onModuleInit()).resolves.toBeUndefined()

    expect(warnSpy).toHaveBeenCalledTimes(1)
    expect(String(warnSpy.mock.calls[0]?.[0])).toContain('plan_cache_mode')
  })

  test('onModuleInit rejects with the time zone error first and never checks plan_cache_mode or logs a warning', async () => {
    const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {})
    mockConnect.mockResolvedValue(undefined)
    mockQueryRaw
      .mockResolvedValueOnce([{ zone: 'Europe/Athens' }])
      .mockResolvedValueOnce([{ mode: 'auto' }])

    const service = createService()

    await expect(service.onModuleInit()).rejects.toThrow('The database connection is on Europe/Athens, not UTC')
    expect(mockQueryRaw).toHaveBeenCalledTimes(1)
    expect(warnSpy).not.toHaveBeenCalled()
  })
})

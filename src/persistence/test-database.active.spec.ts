import * as fs from 'fs'
import * as path from 'path'
import { Client } from 'pg'
import { PrismaService } from 'src/services/prisma/prisma.service'
import { image, user } from '../../test-db/database.json'
import { freshDatabase, testDatabaseAddress } from './test-database.spec'

// Spec 0080 (AC-3): the database tests delete everything they find, so they refuse any address but their own. Run by the
// normal `yarn test`, with no database: the refusal comes before anything connects.

const ROOT = path.resolve(__dirname, '../..')
const OWN = `postgresql://${user}:secret@127.0.0.1:49153/postgres`

describe('testDatabaseAddress (spec 0080, AC-3)', () => {
  const before = { ...process.env }

  afterEach(() => {
    process.env = { ...before }
  })

  function addressWith(testDbUrl: string | undefined): () => URL {
    delete process.env.TEST_DB_URL
    if (testDbUrl !== undefined) process.env.TEST_DB_URL = testDbUrl
    return testDatabaseAddress
  }

  test('gives the address of the throwaway server', () => {
    expect(addressWith(OWN)().toString()).toBe(OWN)
  })

  test.each([
    ['nothing is set', undefined],
    ['it is empty', ''],
    ['it is not an address', 'my database'],
    ["it is dev's own address", 'postgres://admin:secret@localhost:5442/opencourier-v2'],
    ["it is dev's address by number", 'postgres://admin:secret@127.0.0.1:5442/opencourier-v2'],
    ['the host is another machine', OWN.replace('127.0.0.1', 'db.example.org')],
    ['the user is another one', OWN.replace(user, 'someone')],
    ['there is no user', 'postgresql://127.0.0.1:49153/postgres'],
  ])('refuses when %s, and names the command to run', (_when, address) => {
    expect(addressWith(address)).toThrow('yarn test:db')
  })

  test('never falls back to DB_URL', () => {
    process.env.DB_URL = OWN
    expect(addressWith(undefined)).toThrow('TEST_DB_URL is not set')
  })

  test('a refusal never repeats the password', () => {
    expect(addressWith('postgres://admin:hunter2@localhost:5442/dev')).toThrow(
      expect.objectContaining({ message: expect.not.stringContaining('hunter2') })
    )
  })

  test('the test database runs the same Postgres image as dev', () => {
    const compose = fs.readFileSync(path.join(ROOT, 'docker-compose.db.yml'), 'utf8')
    expect(compose).toContain(`image: ${image}\n`)
  })
})

describe('freshDatabase cleanup after a failed start (row 304)', () => {
  const beforeEnv = { ...process.env }

  afterEach(() => {
    process.env = { ...beforeEnv }
    jest.restoreAllMocks()
  })

  // Captures the beforeEach and afterEach hooks that freshDatabase() registers, without running them in this describe.
  function captureHooks() {
    let runBeforeEach: (() => Promise<void>) | undefined
    let runAfterEach: (() => Promise<void>) | undefined
    const beforeSpy = jest.spyOn(global, 'beforeEach').mockImplementation((fn: any) => {
      runBeforeEach = fn
    })
    const afterSpy = jest.spyOn(global, 'afterEach').mockImplementation((fn: any) => {
      runAfterEach = fn
    })
    const database = freshDatabase()
    beforeSpy.mockRestore()
    afterSpy.mockRestore()
    return { database, runBeforeEach: runBeforeEach!, runAfterEach: runAfterEach! }
  }

  test('when beforeEach fails before creating a database, afterEach succeeds without a second error', async () => {
    delete process.env.TEST_DB_URL
    const { runBeforeEach, runAfterEach } = captureHooks()

    await expect(runBeforeEach()).rejects.toThrow('TEST_DB_URL is not set')
    // Without per-test guards, afterEach used to throw a TypeError on database.prisma.$disconnect().
    await expect(runAfterEach()).resolves.toBeUndefined()
  })

  test('when a second test fails to start after a first test succeeded, afterEach does not touch the first client or throw', async () => {
    process.env.TEST_DB_URL = OWN
    const executedSql: string[] = []
    let failConnect = false
    jest.spyOn(Client.prototype, 'connect').mockImplementation(async () => {
      if (failConnect) throw new Error('test database server is gone')
    })
    jest.spyOn(Client.prototype, 'query').mockImplementation((async (sql: string) => {
      executedSql.push(sql)
      return { rows: [] }
    }) as any)
    jest.spyOn(Client.prototype, 'end').mockImplementation(async () => undefined)

    const connectSpy = jest.spyOn(PrismaService.prototype, '$connect').mockResolvedValue(undefined)
    const disconnectSpy = jest.spyOn(PrismaService.prototype, '$disconnect').mockResolvedValue(undefined)

    const { runBeforeEach, runAfterEach } = captureHooks()

    // Test 1 succeeds normally.
    await runBeforeEach()
    await runAfterEach()
    expect(connectSpy).toHaveBeenCalledTimes(1)
    expect(disconnectSpy).toHaveBeenCalledTimes(1)
    expect(executedSql).toHaveLength(2)

    // Test 2 fails before creating its database (server vanished).
    failConnect = true
    await expect(runBeforeEach()).rejects.toThrow('test database server is gone')
    await expect(runAfterEach()).resolves.toBeUndefined()

    // Must not disconnect test 1's client a second time or run a DROP DATABASE against the dead server.
    expect(disconnectSpy).toHaveBeenCalledTimes(1)
    expect(executedSql).toHaveLength(2)
  })

  test('when Prisma $connect fails after CREATE DATABASE succeeded, afterEach still disconnects and drops the created database', async () => {
    process.env.TEST_DB_URL = OWN
    const executedSql: string[] = []
    jest.spyOn(Client.prototype, 'connect').mockImplementation(async () => undefined)
    jest.spyOn(Client.prototype, 'query').mockImplementation((async (sql: string) => {
      executedSql.push(sql)
      return { rows: [] }
    }) as any)
    jest.spyOn(Client.prototype, 'end').mockImplementation(async () => undefined)

    jest.spyOn(PrismaService.prototype, '$connect').mockRejectedValue(new Error('prisma connect failed'))
    const disconnectSpy = jest.spyOn(PrismaService.prototype, '$disconnect').mockResolvedValue(undefined)

    const { runBeforeEach, runAfterEach } = captureHooks()

    await expect(runBeforeEach()).rejects.toThrow('prisma connect failed')
    await expect(runAfterEach()).resolves.toBeUndefined()

    expect(disconnectSpy).toHaveBeenCalledTimes(1)
    expect(executedSql).toHaveLength(2)
    expect(executedSql[0]).toMatch(/^CREATE DATABASE "test_/)
    expect(executedSql[1]).toMatch(/^DROP DATABASE IF EXISTS "test_/)
  })
})

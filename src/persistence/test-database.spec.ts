import { randomBytes } from 'crypto'
import { Client } from 'pg'
import { PrismaService } from 'src/services/prisma/prisma.service'
import { template, user } from '../../test-db/database.json'

// Spec 0080: shared by the `*.db.spec.ts` files, which run on the throwaway Postgres of `yarn test:db`. This file ends in
// .spec.ts but holds no test of its own: neither Jest config runs it.

const HOST = '127.0.0.1'

// The address of the throwaway server, and the only way a test gets one. These tests delete and rewrite everything they
// find, so any address but that server's is refused before anything connects. It never looks at DB_URL.
export function testDatabaseAddress(): URL {
  const text = process.env.TEST_DB_URL
  if (!text) throw refusal('TEST_DB_URL is not set')
  // The address may hold a password, so the refusal never repeats it.
  if (!URL.canParse(text)) throw refusal('TEST_DB_URL is not an address')
  const address = new URL(text)
  // Checked by both: the dev database listens on this machine too, but has another user.
  if (address.hostname !== HOST) throw refusal(`its host is not ${HOST}`)
  if (address.username !== user) throw refusal('its user is not the test user')
  return address
}

function refusal(why: string): Error {
  return new Error(`Not the test database: ${why}. Run database tests with \`corepack yarn test:db\`.`)
}

export interface FreshDatabase {
  // Connected to this test's own database. Read it inside a test: it is another one for each.
  prisma: PrismaService
}

// Call it once at the top of a file or a `describe`. Each test then starts on its own empty, migrated database.
// `suffix` ends the database's name, for code that asks what it is called.
export function freshDatabase({ suffix = '' }: { suffix?: string } = {}): FreshDatabase {
  const database = {} as FreshDatabase
  // Per-test state: reset before each test so a failed start never trips afterEach with a second error
  // or touches the previous test's client or database (row 304).
  let createdName: string | undefined
  let currentClient: PrismaService | undefined

  beforeEach(async () => {
    createdName = undefined
    currentClient = undefined
    database.prisma = undefined as unknown as PrismaService
    const name = `test_${randomBytes(8).toString('hex')}${suffix}`
    await onServer(`CREATE DATABASE "${name}" TEMPLATE "${template}"`)
    createdName = name
    const address = testDatabaseAddress()
    address.pathname = `/${name}`
    // Few connections per test, so two test processes stay far below the server's limit.
    address.searchParams.set('connection_limit', '5')
    currentClient = clientFor(address.toString())
    database.prisma = currentClient
    await currentClient.$connect()
  })

  afterEach(async () => {
    const client = currentClient
    const name = createdName
    currentClient = undefined
    createdName = undefined
    database.prisma = undefined as unknown as PrismaService
    try {
      if (client) await client.$disconnect()
    } finally {
      // FORCE closes any connection a test left open.
      if (name) await onServer(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`)
    }
  })

  return database
}

// The address is passed in, so Prisma never reads DB_URL. Each test has a client of its own, and Prisma prints a long
// warning at the tenth in one file, with no setting to stop it: it is muted for this one line.
function clientFor(url: string): PrismaService {
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => {})
  try {
    return new PrismaService({ datasources: { postgres: { url } } })
  } finally {
    warn.mockRestore()
  }
}

// Making and dropping a database is done from another one, with a plain connection.
async function onServer(sql: string): Promise<void> {
  const client = new Client({ connectionString: testDatabaseAddress().toString() })
  await client.connect()
  try {
    await client.query(sql)
  } finally {
    await client.end()
  }
}

// For a test of two transactions at once. Polls pg_locks joined with pg_stat_activity for this test's database until a transaction blocks on a row lock.
// (A Postgres transactionid row-lock wait has pg_locks.database = NULL, so we filter by pg_stat_activity.datname.)
export async function waitForLockWaiter(prisma: PrismaService, hasFinished: () => boolean): Promise<void> {
  for (let tries = 0; tries < 2000; tries++) {
    if (hasFinished()) throw new Error('Expected a transaction to wait for the open lock')
    const rows = await prisma.$queryRaw<Array<{ waiting: number }>>`
      SELECT count(*)::int AS waiting
      FROM pg_locks l
      JOIN pg_stat_activity a ON a.pid = l.pid
      WHERE NOT l.granted AND a.datname = current_database()
    `
    if ((rows[0]?.waiting ?? 0) > 0) return
  }
  throw new Error('Timed out waiting for a transaction to block on a row lock')
}

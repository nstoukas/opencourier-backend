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
  let name: string

  beforeEach(async () => {
    name = `test_${randomBytes(8).toString('hex')}${suffix}`
    await onServer(`CREATE DATABASE "${name}" TEMPLATE "${template}"`)
    const address = testDatabaseAddress()
    address.pathname = `/${name}`
    // Few connections per test, so two test processes stay far below the server's limit.
    address.searchParams.set('connection_limit', '5')
    database.prisma = clientFor(address.toString())
    await database.prisma.$connect()
  })

  afterEach(async () => {
    await database.prisma.$disconnect()
    // FORCE closes any connection a test left open.
    await onServer(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`)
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

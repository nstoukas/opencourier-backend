import * as fs from 'fs'
import * as path from 'path'
import { image, user } from '../../test-db/database.json'
import { testDatabaseAddress } from './test-database.spec'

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

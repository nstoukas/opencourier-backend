import * as fs from 'fs'
import * as path from 'path'

const mockLoadEnv = jest.fn()
const capturedSuperOptions: Array<{ datasources?: { postgres?: { url?: string } }; [key: string]: unknown }> = []
const REPO_ROOT = path.resolve(__dirname, '../../..')

// Read the ENV DB_URL line from a Dockerfile so this test tracks the real hosting address format.
function readDockerfileDbUrl(filename: string): string {
  const contents = fs.readFileSync(path.join(REPO_ROOT, filename), 'utf8')
  const match = contents.match(/^ENV\s+DB_URL=(\S+)/m)
  if (!match?.[1]) {
    throw new Error(`Could not find ENV DB_URL in ${filename}`)
  }
  return match[1]
}

// Never read a real .env file during unit tests; each test controls what dotenv.config() puts into process.env.
jest.mock('dotenv', () => ({
  config: (...args: unknown[]) => mockLoadEnv(...args),
}))

// Capture the constructor options forwarded to PrismaClient without starting a query engine.
jest.mock('@prisma/types', () => ({
  PrismaClient: class FakePrismaClient {
    constructor(options?: { datasources?: { postgres?: { url?: string } }; [key: string]: unknown }) {
      capturedSuperOptions.push(options ?? {})
    }
  },
}))

import { UtcPrismaClient } from './utc-prisma-client'

describe('UtcPrismaClient URL handling without a database (row 303)', () => {
  const originalEnv = { ...process.env }

  beforeEach(() => {
    mockLoadEnv.mockReset()
    capturedSuperOptions.length = 0
    delete process.env.DB_URL
  })

  afterEach(() => {
    process.env = { ...originalEnv }
  })

  test('throws when the address is not a valid URL and never leaks the password in the error', () => {
    const secret = 's3cr3t-p4ssw0rd-never-log'
    process.env.DB_URL = `not a valid url with ${secret}`

    let caught: Error | undefined
    try {
      new UtcPrismaClient()
    } catch (error) {
      caught = error as Error
    }

    expect(caught).toBeInstanceOf(Error)
    expect(caught?.message).not.toContain(secret)
    expect(caught?.message).toBe('DB_URL is not a database address')
    expect(capturedSuperOptions).toHaveLength(0)
  })

  test('also refuses a malformed address passed directly without leaking its password', () => {
    const secret = 'direct-pass-hunter2'

    let caught: Error | undefined
    try {
      new UtcPrismaClient({ datasources: { postgres: { url: `://bad-host:${secret}` } } })
    } catch (error) {
      caught = error as Error
    }

    expect(caught).toBeInstanceOf(Error)
    expect(caught?.message).not.toContain(secret)
    expect(caught?.message).toBe('DB_URL is not a database address')
    expect(capturedSuperOptions).toHaveLength(0)
  })

  test('throws "DB_URL is not set" when DB_URL is missing from both the environment and .env', () => {
    expect(() => new UtcPrismaClient()).toThrow('DB_URL is not set')
    expect(mockLoadEnv).toHaveBeenCalledTimes(1)
    expect(capturedSuperOptions).toHaveLength(0)
  })

  test('loads .env before reading DB_URL when DB_URL is missing from process.env', () => {
    mockLoadEnv.mockImplementationOnce(() => {
      process.env.DB_URL = 'postgresql://user:pass@127.0.0.1:5432/from_dotenv'
    })

    new UtcPrismaClient()

    expect(mockLoadEnv).toHaveBeenCalledTimes(1)
    expect(capturedSuperOptions).toHaveLength(1)
    const forwarded = new URL(capturedSuperOptions[0]!.datasources!.postgres!.url!)
    expect(forwarded.pathname).toBe('/from_dotenv')
    expect(forwarded.searchParams.get('options')).toBe('-c TimeZone=UTC')
  })

  test('does not call dotenv when DB_URL is already present in process.env', () => {
    process.env.DB_URL = 'postgresql://user:pass@127.0.0.1:5432/from_env'

    new UtcPrismaClient()

    expect(mockLoadEnv).not.toHaveBeenCalled()
    const forwarded = new URL(capturedSuperOptions[0]!.datasources!.postgres!.url!)
    expect(forwarded.pathname).toBe('/from_env')
    expect(forwarded.searchParams.get('options')).toBe('-c TimeZone=UTC')
  })

  test('an address passed in options wins over DB_URL in process.env', () => {
    process.env.DB_URL = 'postgresql://env_user:env_pass@127.0.0.1:5432/env_db'

    new UtcPrismaClient({
      datasources: {
        postgres: { url: 'postgresql://explicit_user:explicit_pass@127.0.0.1:5432/explicit_db?connection_limit=5' },
      },
    })

    expect(mockLoadEnv).not.toHaveBeenCalled()
    expect(capturedSuperOptions).toHaveLength(1)
    const forwarded = new URL(capturedSuperOptions[0]!.datasources!.postgres!.url!)
    expect(forwarded.pathname).toBe('/explicit_db')
    expect(forwarded.username).toBe('explicit_user')
    expect(forwarded.searchParams.get('connection_limit')).toBe('5')
    expect(forwarded.searchParams.get('options')).toBe('-c TimeZone=UTC')
  })

  test('keeps existing options before appending -c TimeZone=UTC at the end so UTC wins', () => {
    new UtcPrismaClient({
      datasources: {
        postgres: {
          url: 'postgresql://user:pass@127.0.0.1:5432/app?options=-c%20statement_timeout%3D7000%20-c%20TimeZone%3DEurope%2FAthens&connection_limit=3',
        },
      },
    })

    const forwarded = new URL(capturedSuperOptions[0]!.datasources!.postgres!.url!)
    expect(forwarded.searchParams.get('options')).toBe(
      '-c statement_timeout=7000 -c TimeZone=Europe/Athens -c TimeZone=UTC'
    )
    expect(forwarded.searchParams.get('connection_limit')).toBe('3')
  })

  test.each(['Dockerfile', 'Dockerfile.chain-watcher'])(
    'keeps user, database name, and decoded Cloud SQL host parameter from %s while adding UTC',
    (dockerfile) => {
      const rawAddress = readDockerfileDbUrl(dockerfile)
      const original = new URL(rawAddress)
      // Confirm the Dockerfile address really has the Cloud SQL socket host parameter (/cloudsql/project:region:instance).
      expect(original.searchParams.get('host')).toMatch(/^\/cloudsql\/[^:]+:[^:]+:[^:]+$/)

      new UtcPrismaClient({ datasources: { postgres: { url: rawAddress } } })

      expect(capturedSuperOptions).toHaveLength(1)
      const forwarded = new URL(capturedSuperOptions[0]!.datasources!.postgres!.url!)
      expect(forwarded.username).toBe(original.username)
      expect(forwarded.password).toBe(original.password)
      expect(forwarded.pathname).toBe(original.pathname)
      expect(forwarded.searchParams.get('host')).toBe(original.searchParams.get('host'))
      expect(forwarded.searchParams.get('options')).toBe('-c TimeZone=UTC')
    }
  )

  test('keeps a password with percent-encoded characters so it decodes to the same password', () => {
    // Decodes to "p@ss#word/1%20": decoding @ (%40), # (%23), / (%2F), or % (%25) during rewrite would corrupt the URL or password.
    const encodedPassword = 'p%40ss%23word%2F1%2520'
    const rawAddress = `postgresql://app_user:${encodedPassword}@127.0.0.1:5432/app_db?host=/cloudsql/proj:reg:inst`
    const original = new URL(rawAddress)

    new UtcPrismaClient({ datasources: { postgres: { url: rawAddress } } })

    expect(capturedSuperOptions).toHaveLength(1)
    const forwarded = new URL(capturedSuperOptions[0]!.datasources!.postgres!.url!)
    expect(forwarded.username).toBe('app_user')
    expect(forwarded.hostname).toBe('127.0.0.1')
    expect(forwarded.port).toBe('5432')
    expect(forwarded.pathname).toBe('/app_db')
    expect(forwarded.password).toBe(encodedPassword)
    expect(decodeURIComponent(forwarded.password)).toBe(decodeURIComponent(original.password))
    expect(decodeURIComponent(forwarded.password)).toBe('p@ss#word/1%20')
    expect(forwarded.searchParams.get('host')).toBe('/cloudsql/proj:reg:inst')
    expect(forwarded.searchParams.get('options')).toBe('-c TimeZone=UTC')
  })
})

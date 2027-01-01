import { Prisma, PrismaClient } from '@prisma/types'
import { config as loadEnv } from 'dotenv'

// The backend stores times as UTC in columns that carry no time zone. When raw SQL compares one with a date from the app
// or with NOW(), Postgres reads the stored time in the connection's own zone. On a server set to Greek time that is two
// or three hours wrong, so every connection says UTC itself and never relies on the server (scope row 303).

// The second setting of every connection (row 440). Prisma asks the same statement many times, and after the fifth time
// Postgres may stop looking at the values and keep one general plan. For the busy rule that plan reads every delivery ever
// made, because it cannot know that the statuses asked for are the rare ones. This makes it plan for the real values each
// time, which costs about a millisecond at most.
const PLAN_FOR_THE_VALUES = '-c plan_cache_mode=force_custom_plan'

// `options` is Postgres's own way to give a connection its settings when it opens. Any already there are kept, and ours
// go last because the last one wins.
function withOurSettings(address: string): string {
  // The address may hold a password, so the error never repeats it.
  if (!URL.canParse(address)) throw new Error('DB_URL is not a database address')
  const url = new URL(address)
  const settings = url.searchParams.get('options')
  url.searchParams.set('options', [settings, PLAN_FOR_THE_VALUES, '-c TimeZone=UTC'].filter(Boolean).join(' '))
  return url.toString()
}

// Prisma would read DB_URL and .env by itself, but only after our constructor has run, so the same is done here first.
function addressFromEnv(): string {
  if (!process.env.DB_URL) loadEnv()
  if (!process.env.DB_URL) throw new Error('DB_URL is not set')
  return process.env.DB_URL
}

// Postgres's names for UTC that never have summer time. Not Europe/London: it equals UTC only in winter.
const UTC_NAMES = ['UTC', 'Etc/UTC', 'GMT']

// The one client that talks to our database: the server uses it through PrismaService, the scripts and seeds directly.
// It is a parent class because NestJS would try to inject the constructor's argument if PrismaService had this one.
export class UtcPrismaClient extends PrismaClient {
  constructor(options: Prisma.PrismaClientOptions = {}) {
    // "postgres" is the datasource's name in schema.prisma.
    const address = options.datasources?.postgres?.url ?? addressFromEnv()
    super({ ...options, datasources: { postgres: { url: withOurSettings(address) } } })
  }

  // We ask for UTC in the address, but something between us and Postgres, such as a connection pooler, may drop that.
  // Stored times would then be read hours wrong with no error anywhere. Asked by the server as it starts and by the
  // privacy scripts before they decide what is erased.
  async refuseUnlessOnUtc(): Promise<void> {
    const [session] = await this.$queryRaw<{ zone: string }[]>`SELECT current_setting('TimeZone') AS "zone"`
    if (!session || !UTC_NAMES.includes(session.zone)) {
      throw new Error(`The database connection is on ${session?.zone ?? 'an unknown time zone'}, not UTC`)
    }
  }

  // The same pooler would drop the plan setting too. The answers would still be right, only slow, so this is for the log
  // and never stops the start (row 440).
  async plansForTheValues(): Promise<boolean> {
    const [session] = await this.$queryRaw<{ mode: string }[]>`SELECT current_setting('plan_cache_mode') AS "mode"`
    return session?.mode === 'force_custom_plan'
  }
}

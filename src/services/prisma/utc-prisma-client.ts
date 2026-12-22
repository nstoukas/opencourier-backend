import { Prisma, PrismaClient } from '@prisma/types'
import { config as loadEnv } from 'dotenv'

// The backend stores times as UTC in columns that carry no time zone. When raw SQL compares one with a date from the app
// or with NOW(), Postgres reads the stored time in the connection's own zone. On a server set to Greek time that is two
// or three hours wrong, so every connection says UTC itself and never relies on the server (scope row 303).

// `options` is Postgres's own way to give a connection its settings when it opens. Any already there are kept, and ours
// goes last because the last one wins.
function withUtc(address: string): string {
  // The address may hold a password, so the error never repeats it.
  if (!URL.canParse(address)) throw new Error('DB_URL is not a database address')
  const url = new URL(address)
  const settings = url.searchParams.get('options')
  url.searchParams.set('options', [settings, '-c TimeZone=UTC'].filter(Boolean).join(' '))
  return url.toString()
}

// Prisma would read DB_URL and .env by itself, but only after our constructor has run, so the same is done here first.
function addressFromEnv(): string {
  if (!process.env.DB_URL) loadEnv()
  if (!process.env.DB_URL) throw new Error('DB_URL is not set')
  return process.env.DB_URL
}

// The one client that talks to our database: the server uses it through PrismaService, the scripts and seeds directly.
// It is a parent class because NestJS would try to inject the constructor's argument if PrismaService had this one.
export class UtcPrismaClient extends PrismaClient {
  constructor(options: Prisma.PrismaClientOptions = {}) {
    // "postgres" is the datasource's name in schema.prisma.
    const address = options.datasources?.postgres?.url ?? addressFromEnv()
    super({ ...options, datasources: { postgres: { url: withUtc(address) } } })
  }
}

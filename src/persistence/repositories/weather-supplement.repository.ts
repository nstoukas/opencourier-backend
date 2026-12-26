import { Injectable } from '@nestjs/common'
import { EnumHarshWeather, Prisma, WeatherSupplement, WeatherSupplementEndChange } from '@prisma/types'
import { isOnAt } from 'src/domains/weather-supplement/weather-supplement'
import { PrismaService } from '../../services/prisma/prisma.service'
import { EntityRepository } from '../EntityRepository'

export type WeatherSupplementWithChanges = WeatherSupplement & { endChanges: WeatherSupplementEndChange[] }

// A write answers the period, or why it did not happen. The caller turns a reason into its refusal.
export type WeatherSupplementWrite<Reason extends string> = WeatherSupplementWithChanges | Reason

// The database's half of isOnAt (weather-supplement.ts): the same rule, so change both together.
const ON_AT = (now: Date): Prisma.WeatherSupplementWhereInput => ({
  startsAt: { lte: now },
  endedAt: null,
  OR: [{ endsAt: null }, { endsAt: { gt: now } }],
})

const WITH_CHANGES = {
  endChanges: { orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] },
} satisfies Prisma.WeatherSupplementInclude

// Spec 0112: the periods in which the harsh weather supplement was on. Rows are never deleted.
@Injectable()
export class WeatherSupplementRepository extends EntityRepository {
  constructor(prisma: PrismaService) {
    super(prisma)
  }

  // The period on at `now`, if any (at most one: every write below holds the same lock).
  async findOn(now: Date): Promise<WeatherSupplementWithChanges | null> {
    return this.prisma.weatherSupplement.findFirst({
      where: ON_AT(now),
      orderBy: { startsAt: 'desc' },
      include: WITH_CHANGES,
    })
  }

  // The latest periods, newest first, the one on included.
  async findLatest(limit: number): Promise<WeatherSupplementWithChanges[]> {
    return this.prisma.weatherSupplement.findMany({ orderBy: { startsAt: 'desc' }, take: limit, include: WITH_CHANGES })
  }

  // Every period that was on at some moment since `since`, newest first: still on, or ended after it.
  async findSince(since: Date): Promise<WeatherSupplement[]> {
    return this.prisma.weatherSupplement.findMany({
      where: {
        OR: [{ endedAt: { gt: since } }, { endedAt: null, OR: [{ endsAt: null }, { endsAt: { gt: since } }] }],
      },
      orderBy: { startsAt: 'desc' },
    })
  }

  // Switches it on. The only method that makes a period, called only by an admin's request (binding value 5).
  // `readPercent` runs just before the lock: it needs a database connection of its own, and asking for a second one while
  // holding the lock could leave everybody waiting for each other when all connections are taken.
  async switchOn(
    data: { weather: EnumHarshWeather; endsAt: Date | null; startedByUserId: string },
    readPercent: () => Promise<number>
  ): Promise<WeatherSupplementWrite<'PERCENT_NOT_SET' | 'ALREADY_ON' | 'END_NOT_IN_FUTURE'>> {
    const percent = await readPercent()
    return this.underLock(async (tx) => {
      const now = new Date()
      if (await tx.weatherSupplement.findFirst({ where: ON_AT(now) })) return 'ALREADY_ON'
      if (percent <= 0) return 'PERCENT_NOT_SET'
      if (data.endsAt && data.endsAt <= now) return 'END_NOT_IN_FUTURE'
      return tx.weatherSupplement.create({ data: { ...data, percent, startsAt: now }, include: WITH_CHANGES })
    })
  }

  // Sets, moves or removes the end of the period that is on, and keeps the change (AC-4). The same end again writes nothing.
  async changeEnd(
    id: string,
    endsAt: Date | null,
    changedByUserId: string
  ): Promise<WeatherSupplementWrite<'NOT_FOUND' | 'ALREADY_OFF' | 'END_NOT_IN_FUTURE'>> {
    return this.underLock(async (tx) => {
      const now = new Date()
      const period = await tx.weatherSupplement.findUnique({ where: { id }, include: WITH_CHANGES })
      if (!period) return 'NOT_FOUND'
      if (!isOnAt(period, now)) return 'ALREADY_OFF'
      if (endsAt && endsAt <= now) return 'END_NOT_IN_FUTURE'
      // `?.getTime()` compares two moments (two Date objects are never equal with ===); no end on both sides is undefined.
      if (period.endsAt?.getTime() === endsAt?.getTime()) return period
      return tx.weatherSupplement.update({
        where: { id },
        data: { endsAt, endChanges: { create: { oldEndsAt: period.endsAt, newEndsAt: endsAt, changedByUserId } } },
        include: WITH_CHANGES,
      })
    })
  }

  // Switches it off now.
  async switchOff(id: string, endedByUserId: string): Promise<WeatherSupplementWrite<'NOT_FOUND' | 'ALREADY_OFF'>> {
    return this.underLock(async (tx) => {
      const now = new Date()
      const period = await tx.weatherSupplement.findUnique({ where: { id } })
      if (!period) return 'NOT_FOUND'
      if (!isOnAt(period, now)) return 'ALREADY_OFF'
      return tx.weatherSupplement.update({
        where: { id },
        data: { endedAt: now, endedByUserId },
        include: WITH_CHANGES,
      })
    })
  }

  // One lock for the three writes, its own and not the dispatch stop's. A second admin's press waits here, then reads
  // what the first one wrote. The database frees it when the transaction ends. `$executeRaw`, as the function returns void.
  private underLock<T>(work: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('weather-supplement'))`
      return work(tx)
    })
  }
}

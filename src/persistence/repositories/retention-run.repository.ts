import { Injectable } from '@nestjs/common'
import { RetentionRun } from '@prisma/types'
import { PrismaService } from '../../services/prisma/prisma.service'
import { EntityRepository } from '../EntityRepository'

// Spec 0078 (AC-12): the record of every run of an erasing job. Counts only, never whose data it was.
@Injectable()
export class RetentionRunRepository extends EntityRepository {
  constructor(prisma: PrismaService) {
    super(prisma)
  }

  async start(job: string): Promise<string> {
    const run = await this.prisma.retentionRun.create({ data: { job }, select: { id: true } })
    return run.id
  }

  async finish(id: string, result: { succeeded: boolean; erasedCount: number | null }): Promise<void> {
    await this.prisma.retentionRun.update({ where: { id }, data: { ...result, finishedAt: new Date() } })
  }

  // For a job that runs every minute: its one row says when it last ran well, instead of a new row each time.
  async saveInPlace(job: string, erasedCount: number, at: Date): Promise<void> {
    const data = { startedAt: at, finishedAt: at, succeeded: true, erasedCount }
    const updated = await this.prisma.retentionRun.updateMany({ where: { job }, data })
    if (updated.count === 0) await this.prisma.retentionRun.create({ data: { job, ...data } })
  }

  async findFirstRun(job: string): Promise<RetentionRun | null> {
    return this.prisma.retentionRun.findFirst({ where: { job }, orderBy: { startedAt: 'asc' } })
  }

  async findNewestSuccess(job: string): Promise<RetentionRun | null> {
    return this.prisma.retentionRun.findFirst({ where: { job, succeeded: true }, orderBy: { startedAt: 'desc' } })
  }

  async deleteOlderThan(cutoff: Date, keepIds: string[]): Promise<number> {
    const result = await this.prisma.retentionRun.deleteMany({
      where: { startedAt: { lt: cutoff }, id: { notIn: keepIds } },
    })
    return result.count
  }
}

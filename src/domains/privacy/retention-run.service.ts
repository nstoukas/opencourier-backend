import { Injectable, Logger, OnModuleInit } from '@nestjs/common'
import { RetentionRun } from '@prisma/types'
import { RetentionRunRepository } from 'src/persistence/repositories/retention-run.repository'
import { errorSummaryForLog } from 'src/utils/errorForLog'
import { RETENTION_JOBS, RETENTION_RUN_KEPT_DAYS, RETENTION_WARNING_HOURS, RetentionJob } from './retention-jobs'

const HOUR_MS = 60 * 60 * 1000

export interface RetentionJobState {
  job: RetentionJob
  lastSuccessAt: Date | null
  lastErasedCount: number | null
  warning: boolean
}

// AC-12: a job warns when its newest success, or its first row when it never succeeded, is older than 48 hours. No
// row at all means not even the startup row could be written, so it warns at once.
export function isRetentionWarning(
  newestSuccess: Pick<RetentionRun, 'finishedAt' | 'startedAt'> | null,
  firstRun: Pick<RetentionRun, 'startedAt'> | null,
  now: Date
): boolean {
  const since = newestSuccess ? newestSuccess.finishedAt ?? newestSuccess.startedAt : firstRun?.startedAt
  return since === undefined || now.getTime() - since.getTime() > RETENTION_WARNING_HOURS * HOUR_MS
}

// Spec 0078 (AC-12): records each run of an erasing job, so a job that stopped shows on the Privacy page instead of
// staying silent.
// `implements OnModuleInit` promises Nest an onModuleInit() method, which Nest calls once at startup.
@Injectable()
export class RetentionRunService implements OnModuleInit {
  private readonly logger = new Logger(RetentionRunService.name)

  constructor(private readonly retentionRunRepository: RetentionRunRepository) {}

  // Not awaited: startup must not wait for it.
  onModuleInit(): void {
    void this.addMissingFirstRuns()
  }

  // A job that never ran has nothing to grow old, so it gets a first row with no finish: 48 hours later it warns.
  async addMissingFirstRuns(): Promise<void> {
    try {
      for (const job of RETENTION_JOBS) {
        if ((await this.retentionRunRepository.findFirstRun(job)) === null) await this.retentionRunRepository.start(job)
      }
    } catch (error) {
      this.logger.error(`Could not add the first retention runs: ${errorSummaryForLog(error)}`)
    }
  }

  // Runs `work` (which answers how many records it erased) between a start and a finish row. A failure is recorded
  // and thrown on, so the queue tries again as before. A record that can't be written never stops the erasing: the
  // missing success then shows as a warning.
  async record(job: RetentionJob, work: () => Promise<number>): Promise<number> {
    const runId = await this.quietly(job, () => this.retentionRunRepository.start(job))
    try {
      const erasedCount = await work()
      await this.finish(job, runId, { succeeded: true, erasedCount })
      return erasedCount
    } catch (error) {
      await this.finish(job, runId, { succeeded: false, erasedCount: null })
      throw error
    }
  }

  // AC-10: the step that runs every minute keeps one row, written only when it went well. A failure leaves the last
  // success in place, so it grows old and warns like any other job.
  async recordInPlace(job: RetentionJob, erasedCount: number): Promise<void> {
    await this.quietly(job, () => this.retentionRunRepository.saveInPlace(job, erasedCount, new Date()))
  }

  async jobStates(now: Date = new Date()): Promise<RetentionJobState[]> {
    const states: RetentionJobState[] = []
    for (const job of RETENTION_JOBS) {
      const newestSuccess = await this.retentionRunRepository.findNewestSuccess(job)
      const firstRun = newestSuccess ? null : await this.retentionRunRepository.findFirstRun(job)
      states.push({
        job,
        lastSuccessAt: newestSuccess?.finishedAt ?? null,
        lastErasedCount: newestSuccess?.erasedCount ?? null,
        warning: isRetentionWarning(newestSuccess, firstRun, now),
      })
    }
    return states
  }

  // Rows older than 90 days, keeping each job's newest success, so "last success" never becomes "never". A job that
  // never succeeded keeps its oldest row instead: the warning counts from it, and without it the next restart would
  // write a fresh one and hide the warning for 48 hours.
  async deleteOldRuns(now: Date = new Date()): Promise<number> {
    const keepIds: string[] = []
    for (const job of RETENTION_JOBS) {
      const kept =
        (await this.retentionRunRepository.findNewestSuccess(job)) ??
        (await this.retentionRunRepository.findFirstRun(job))
      if (kept) keepIds.push(kept.id)
    }
    const cutoff = new Date(now.getTime() - RETENTION_RUN_KEPT_DAYS * 24 * HOUR_MS)
    return this.retentionRunRepository.deleteOlderThan(cutoff, keepIds)
  }

  private async finish(
    job: RetentionJob,
    runId: string | null,
    result: { succeeded: boolean; erasedCount: number | null }
  ): Promise<void> {
    if (runId !== null) await this.quietly(job, () => this.retentionRunRepository.finish(runId, result))
  }

  // `<T>` is a generic: whatever type `write` answers, this answers the same, or null when it failed.
  private async quietly<T>(job: RetentionJob, write: () => Promise<T>): Promise<T | null> {
    try {
      return await write()
    } catch (error) {
      this.logger.error(`Could not record a run of ${job}: ${errorSummaryForLog(error)}`)
      return null
    }
  }
}

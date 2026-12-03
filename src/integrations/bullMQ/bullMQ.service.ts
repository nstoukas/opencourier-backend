import { Injectable, Logger, OnModuleInit } from '@nestjs/common'
import { InjectQueue } from '@nestjs/bullmq'
import { Job, JobsOptions, JobType, Queue } from 'bullmq'
import { Redis } from 'ioredis'
import { MESSAGE_BUS_QUEUE, REDIS_REQUEST_WAIT_MS } from '../../constants'
import { boundRedisCommands, REDIS_COMMAND_TIMED_OUT } from '../../services/redis/redis-command-bound'
import { errorSummaryForLog } from '../../utils/errorForLog'
import dayjs from 'dayjs'

// Row 141: how every job on this queue is retried when its handler throws. Three tries in all, the
// second 5 seconds after the first fails and the third 10 seconds after that ('exponential' doubles the
// wait each time). Then the job stays in the failed list for 7 days, where its
// error is the summary BullMQProcessor gave it, never a Prisma message. Operational numbers, not pay or
// matching ones, so they live here rather than on Instance configuration (decision 141.1). The count is
// only a safety cap, shared by every job: a minute job failing all week keeps about 10,080 (row 141 review).
export const JOB_RETRY_OPTIONS = {
  attempts: 3,
  backoff: { type: 'exponential', delay: 5_000 },
  removeOnFail: { age: 7 * 24 * 60 * 60, count: 20_000 },
} as const

// Spec 0061 (AC-4): the lists a job waits or runs in. A job in any of them will still run (or is running).
export const PENDING_JOB_LISTS: JobType[] = ['delayed', 'waiting', 'active', 'prioritized']

// `implements OnModuleInit`: Nest calls onModuleInit once, after every provider is built.
@Injectable()
export class BullMQService implements OnModuleInit {
  private readonly logger = new Logger(BullMQService.name)

  // Spec 0061: true once the queue's own client carries the bound and the breaker (after its first `ready`).
  private queueBounded = false
  // Before that: a call already gave up, so the queue is known to be unreachable and later calls fail at once (the
  // breaker's rule for this one case; found live, where a decline's remove then add waited 2 s each).
  private gaveUpBeforeReady = false

  constructor(@InjectQueue(MESSAGE_BUS_QUEUE) private queue: Queue) {}

  // Spec 0061 (AC-2): bounds the commands of the connection this queue adds and removes jobs through, the
  // one a request waits on. The worker that runs the jobs has a connection of its own (built by
  // @nestjs/bullmq from the same options), which keeps BullMQ's settings: its blocking reads wait longer
  // than the bound on purpose. That is why the bound goes on this client and not in the queue's options,
  // which @nestjs/bullmq also hands to the worker.
  // `queue.client` answers once the connection is first ready, so this is not awaited: with Redis down at
  // startup, the app still starts, and the bound is put on as soon as the queue connects.
  onModuleInit(): void {
    this.queue.client
      .then((client) => {
        // BullMQ's type allows a Redis cluster too; this app only ever builds a plain Redis connection.
        if (client instanceof Redis) {
          boundRedisCommands(client, 'queue')
          this.queueBounded = true
        } else this.logger.warn('The queue connection is not a plain Redis client; its commands are not bounded')
      })
      .catch((error: unknown) => {
        this.logger.error(`Could not bound the queue's Redis commands: ${errorSummaryForLog(error)}`)
      })
  }

  // Review of row 195 (major): until the queue's connection has been `ready` once, BullMQ waits for that first `ready`
  // before sending any command, with no limit, and the bound above is not on yet (a backend started while Redis is
  // down). So until then each request's call gets the same limit from outside (the spec's fallback): it fails after
  // REDIS_REQUEST_WAIT_MS with the timeout's own error. The call left behind is not cancelled; it runs once Redis is
  // back, and its result is ignored (a late timer finds nothing to do, as spec 0061's Consequences say).
  private async withinBound<T>(call: () => Promise<T>): Promise<T> {
    if (this.queueBounded) return call()
    if (this.gaveUpBeforeReady) throw new Error(REDIS_COMMAND_TIMED_OUT)
    const pending = call()
    // The race below reads its outcome; this only keeps a late failure from being an unhandled rejection.
    pending.catch(() => undefined)
    let timer: NodeJS.Timeout | undefined
    const gaveUp = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        this.gaveUpBeforeReady = true
        reject(new Error(REDIS_COMMAND_TIMED_OUT))
      }, REDIS_REQUEST_WAIT_MS)
    })
    try {
      // `Promise.race` settles with whichever settles first: the call, or the limit.
      return await Promise.race([pending, gaveUp])
    } finally {
      clearTimeout(timer)
    }
  }

  // `jobId` names the job so it can be found and removed later (spec 0002). BullMQ ignores an add
  // whose jobId already exists, and refuses ids containing ':', so callers build ids with '-'.
  // Every job gets JOB_RETRY_OPTIONS (row 141); a caller can set only its delay and id, never its own retries.
  async addJob<T>(name: string, data: T, options?: { delay?: number; jobId?: string }) {
    await this.withinBound(() =>
      this.queue.add(name, data, { ...JOB_RETRY_OPTIONS, ...options, removeOnComplete: true })
    )
  }

  // Row 141: retried like every other job; it had its own 3 tries, 3 minutes apart, before.
  async addScheduledJob<T>(name: string, scheduleAt: Date, data: T) {
    await this.addJob(name, data, { delay: dayjs(scheduleAt).diff(dayjs(), 'millisecond') })
  }

  // `tz` (an IANA zone such as 'Europe/Athens') makes the cron pattern read local time, so a daily
  // job keeps its hour across summer time. Left out, the pattern reads the server's zone.
  // A fixed id schedule, after removing any older schedule with this name that differs: another time or
  // zone (spec 0053, cross check 10: a changed pattern would otherwise add a second schedule beside the
  // first, the stray schedule AGENTS.md warns about), or a next run saved without the retry options.
  // Row 141: BullMQ makes each run of a schedule from the run before it, options included, so a schedule
  // saved before the retry options existed would never retry unless it is replaced once. The same
  // schedule again changes nothing.
  async addRepeatableJob<T>(name: string, data: T, pattern: string, tz?: string) {
    const schedules = (await this.queue.getRepeatableJobs()).filter((schedule) => schedule.name === name)
    const savedWithOtherRetries = await this.hasRunWithOtherRetryOptions(name)
    for (const schedule of schedules) {
      if (savedWithOtherRetries || schedule.pattern !== pattern || (schedule.tz ?? undefined) !== tz) {
        await this.queue.removeRepeatableByKey(schedule.key)
        const why = savedWithOtherRetries ? 'saved with other retry options' : 'its time or zone changed'
        this.logger.log(`Replaced the ${name} schedule: ${why}`)
      }
    }
    await this.queue.add(name, data, {
      ...JOB_RETRY_OPTIONS,
      removeOnComplete: true,
      jobId: name,
      repeat: { pattern, jobId: name, tz },
    })
  }

  // Whether the next run of a schedule with this name waits in the queue (delayed, or waiting at the very moment it
  // falls due; agy's review) with retry options other than
  // today's (none at all, before row 141). All three are compared, so a later change to any of them
  // reaches the saved schedules too. `job &&`: a job removed while the list is read comes back undefined.
  private async hasRunWithOtherRetryOptions(name: string): Promise<boolean> {
    // BullMQ's type says Job, but its source can return undefined there (job.js, fromId).
    const pending: Array<Job | undefined> = await this.queue.getJobs(['delayed', 'waiting'])
    return pending.some((job) => job && job.name === name && Boolean(job.repeatJobKey) && !sameRetryOptions(job.opts))
  }

  // Spec 0061 (AC-4): the ids of every job that is delayed, waiting, running or prioritized, read in one
  // call. Throws when the queue cannot be read; the caller then treats every job as possibly pending.
  // `getRanges` reads the ids alone (review of row 195, minor 2): `getJobs` also loaded each job, and a retry timer
  // replaced between the two reads came back undefined and was missed. A Set drops an id seen in two lists.
  async findPendingJobIds(): Promise<string[]> {
    const ids = await this.withinBound(() => this.queue.getRanges(PENDING_JOB_LISTS, 0, -1))
    return [...new Set(ids)]
  }

  async getAllJobs() {
    return this.queue.getJobs()
  }

  async getFailedJobs() {
    return this.queue.getJobs('failed')
  }

  async removeAllJobs() {
    const failedJobs = await this.getAllJobs()
    await Promise.all(failedJobs.map((job) => job.remove()))
  }

  async removeDelayedJobs<T>(filter: (job: Job<T, unknown, string>) => boolean) {
    return this.withinBound(async () => {
      // A job removed while the list is read comes back undefined (row 141 review), whatever the type says.
      const pendingJobs: Array<Job<T, unknown, string> | undefined> = await this.queue.getJobs('delayed')
      const jobs = pendingJobs.filter((job): job is Job<T, unknown, string> => job !== undefined && filter(job))
      return Promise.all(jobs.map((job) => job.remove()))
    })
  }

  // Removes every job still waiting for its delay whose id starts with `prefix`. A job that is
  // already running is not delayed, so it is never touched here. A job waiting for its retry (row 141)
  // is delayed too, and is removed: right for the no courier retry, which a fresh timer replaces.
  async removeDelayedJobsWithIdPrefix(prefix: string) {
    return this.removeDelayedJobs((job) => typeof job.id === 'string' && job.id.startsWith(prefix))
  }

  async removeFailedJobs() {
    const failedJobs = await this.getFailedJobs()
    await Promise.all(failedJobs.map((job) => job.remove()))
  }
}

// The retry options a job was saved with, compared with today's JOB_RETRY_OPTIONS field by field. Not as JSON
// text: Redis gives the objects back with their keys in another order (`{"delay":5000,"type":...}`), so a text
// compare called every schedule stale and replaced them all on every start (seen live, row 141).
function sameRetryOptions(opts: JobsOptions): boolean {
  const backoff = typeof opts.backoff === 'object' ? opts.backoff : undefined
  const removeOnFail = typeof opts.removeOnFail === 'object' ? opts.removeOnFail : undefined
  // `KeepJobs` is either `{ age, count? }` or `{ count }`; `'age' in` tells TypeScript which one it is.
  const keptFor = removeOnFail && 'age' in removeOnFail ? removeOnFail.age : undefined
  return (
    opts.attempts === JOB_RETRY_OPTIONS.attempts &&
    backoff?.type === JOB_RETRY_OPTIONS.backoff.type &&
    backoff.delay === JOB_RETRY_OPTIONS.backoff.delay &&
    keptFor === JOB_RETRY_OPTIONS.removeOnFail.age &&
    removeOnFail?.count === JOB_RETRY_OPTIONS.removeOnFail.count
  )
}

import { Logger } from '@nestjs/common'
import { INSTANCE_TIMEZONE } from 'src/constants'
import { ChatRetentionService } from 'src/domains/chat/chat-retention.service'
import { AddressNoteRetentionService } from 'src/domains/location-note/address-note-retention.service'
import { SavedCustomerRetentionService } from 'src/domains/saved-customer/saved-customer-retention.service'
import { SosService } from 'src/services/sos/sos.service'
import { CaseTextEraserService } from './case-text-eraser.service'
import { CustomerEraserService } from './customer-eraser.service'
import { FormerPeopleEraserService } from './former-people-eraser.service'
import { OldRecordsEraserService } from './old-records-eraser.service'
import { PrivacyRetentionService } from './privacy-retention.service'
import { RequestedErasureService } from './requested-erasure.service'
import { RETENTION_JOBS, RetentionJob } from './retention-jobs'
import { RetentionRunService } from './retention-run.service'
import { UnusedQuoteEraserService } from './unused-quote-eraser.service'
import { PartnerWebhookMessageRepository } from 'src/persistence/repositories/partner-webhook-message.repository'

describe('The erasing jobs and their record (spec 0078, AC-12)', () => {
  // The task bus keeps each job's handler by name; the queue calls it when the job comes due.
  let handlers: Map<string, () => Promise<void>>
  let taskBus: never
  let bullMQ: { addRepeatableJob: jest.Mock }
  let recorded: { job: RetentionJob; outcome: number | string }[]
  let retentionRuns: { record: jest.Mock; deleteOldRuns: jest.Mock }
  // Slice 3 (AC-17): the night's first step, the erasures people asked for that could not go at once.
  let requested: { eraseWaiting: jest.Mock }
  // Spec 0079 (AC-14): the step that deletes old messages to restaurants' own systems.
  let webhookMessages: { deleteOld: jest.Mock }

  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined)
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined)
    handlers = new Map()
    taskBus = {
      registerTaskHandler: (name: string, handler: () => Promise<void>) => handlers.set(name, handler),
    } as never
    bullMQ = { addRepeatableJob: jest.fn().mockResolvedValue(undefined) }
    recorded = []
    retentionRuns = {
      record: jest.fn(async (job: RetentionJob, work: () => Promise<number>) => {
        try {
          const count = await work()
          recorded.push({ job, outcome: count })
          return count
        } catch (error) {
          recorded.push({ job, outcome: 'failed' })
          throw error
        }
      }),
      deleteOldRuns: jest.fn().mockResolvedValue(0),
    }
    requested = { eraseWaiting: jest.fn().mockResolvedValue(9) }
    webhookMessages = { deleteOld: jest.fn().mockResolvedValue(6) }
  })

  afterEach(() => jest.restoreAllMocks())

  // What the night's first step records (slice 3, AC-17): before the customers, so a delivery that ended since is erased
  // on the person's request first.
  const FIRST = { job: 'requested-erasure', outcome: 9 }
  // What the steps after the customers record, in the order of the night.
  const REST_OF_THE_NIGHT = [
    { job: 'unused-quote-retention', outcome: 1 },
    { job: 'case-text-retention', outcome: 2 },
    { job: 'offer-comparison-retention', outcome: 3 },
    { job: 'old-records-retention', outcome: 4 },
    { job: 'former-people-retention', outcome: 5 },
    // Spec 0079 (AC-14): messages to restaurants' own systems, with its own record.
    { job: 'partner-webhook-message-retention', outcome: 6 },
  ]
  const nightly = (eraseDue: () => Promise<number>) =>
    new PrivacyRetentionService(
      { eraseDue: jest.fn(eraseDue) } as unknown as CustomerEraserService,
      { eraseDue: async () => 1 } as unknown as UnusedQuoteEraserService,
      { eraseDue: async () => 2 } as unknown as CaseTextEraserService,
      { eraseComparisons: async () => 3, eraseOldRecords: async () => 4 } as unknown as OldRecordsEraserService,
      { eraseDue: async () => 5 } as unknown as FormerPeopleEraserService,
      requested as unknown as RequestedErasureService,
      retentionRuns as unknown as RetentionRunService,
      webhookMessages as unknown as PartnerWebhookMessageRepository,
      bullMQ as never,
      taskBus
    )
  const due = async (name: string) => {
    const handler = handlers.get(name)
    if (!handler) throw new Error(`No handler for ${name}`)
    await handler()
  }

  // The four jobs that existed before, each with what its own delete answers.
  const olderJobs = (answer: () => Promise<number>) => {
    const record = retentionRuns as unknown as RetentionRunService
    const settings = {
      instanceConfig: {
        getChatRetentionDays: async () => 90,
        getAddressNoteRetentionDays: async () => 182,
        getSosLocationRetentionDays: async () => 30,
      },
    } as never
    new ChatRetentionService({ deleteMessagesOlderThan: answer } as never, settings, bullMQ as never, taskBus, record)
    new AddressNoteRetentionService({ deleteExpired: answer } as never, settings, bullMQ as never, taskBus, record)
    new SavedCustomerRetentionService({ deleteUnused: answer } as never, bullMQ as never, taskBus, record)
    new SosService({ deleteOldPoints: answer } as never, {} as never, settings, bullMQ as never, taskBus, record)
  }
  const OLDER = ['address-note-retention', 'saved-customer-retention', 'sos-location-retention', 'chat-retention']

  describe('the new nightly job', () => {
    test('is scheduled at 04:40 Athens time under a fixed name', async () => {
      await nightly(async () => 0).schedule()
      expect(bullMQ.addRepeatableJob).toHaveBeenCalledWith('privacy-retention', {}, '40 4 * * *', INSTANCE_TIMEZONE)
      expect(INSTANCE_TIMEZONE).toBe('Europe/Athens')
    })

    test("a queue that can't be reached does not stop the server from starting", async () => {
      bullMQ.addRepeatableJob.mockRejectedValue(new Error('Connection is closed.'))
      await expect(nightly(async () => 0).schedule()).resolves.toBeUndefined()
    })

    test('when it comes due, erases the customers and records the run with its count', async () => {
      nightly(async () => 7)
      await due('privacy-retention')
      expect(recorded).toEqual([FIRST, { job: 'customer-details-retention', outcome: 7 }, ...REST_OF_THE_NIGHT])
      expect(retentionRuns.deleteOldRuns).toHaveBeenCalledTimes(1)
      // Every request's waiting records, not one request's.
      expect(requested.eraseWaiting).toHaveBeenCalledWith(null)
    })

    test('a failed step is recorded, the rest of the night still runs, and the queue is told', async () => {
      nightly(async () => {
        throw new Error('broken')
      })
      await expect(due('privacy-retention')).rejects.toThrow('customer-details-retention')
      expect(recorded).toEqual([FIRST, { job: 'customer-details-retention', outcome: 'failed' }, ...REST_OF_THE_NIGHT])
      expect(retentionRuns.deleteOldRuns).toHaveBeenCalledTimes(1)
    })

    test('a failed first step is recorded, and the rest of the night still runs', async () => {
      requested.eraseWaiting.mockRejectedValue(new Error('broken'))
      nightly(async () => 7)
      await expect(due('privacy-retention')).rejects.toThrow('requested-erasure')
      expect(recorded).toEqual([
        { job: 'requested-erasure', outcome: 'failed' },
        { job: 'customer-details-retention', outcome: 7 },
        ...REST_OF_THE_NIGHT,
      ])
    })

    test('spec 0079 (AC-14): messages are kept 7 days after delivery and 30 after giving up, counted from the night', async () => {
      jest.useFakeTimers('modern')
      jest.setSystemTime(new Date('2026-12-17T02:40:00Z'))
      try {
        nightly(async () => 0)
        await due('privacy-retention')
      } finally {
        jest.useRealTimers()
      }
      expect(webhookMessages.deleteOld).toHaveBeenCalledTimes(1)
      expect(webhookMessages.deleteOld).toHaveBeenCalledWith(
        new Date('2026-12-10T02:40:00Z'),
        new Date('2026-11-17T02:40:00Z')
      )
    })

    test('spec 0079: a failed message step is recorded as failed, and the night says so', async () => {
      webhookMessages.deleteOld.mockRejectedValue(new Error('broken'))
      nightly(async () => 7)
      await expect(due('privacy-retention')).rejects.toThrow('partner-webhook-message-retention')
      expect(recorded).toContainEqual({ job: 'partner-webhook-message-retention', outcome: 'failed' })
      expect(recorded).toContainEqual({ job: 'former-people-retention', outcome: 5 })
    })

    test("old records that can't be deleted do not make a good night fail", async () => {
      retentionRuns.deleteOldRuns.mockRejectedValue(new Error('broken'))
      nightly(async () => 1)
      await expect(due('privacy-retention')).resolves.toBeUndefined()
    })
  })

  describe('the four older jobs', () => {
    test('each records its run under its own name, with how many it deleted', async () => {
      olderJobs(async () => 4)
      for (const name of OLDER) await due(name)
      expect(recorded).toEqual(OLDER.map((job) => ({ job, outcome: 4 })))
    })

    test('each records a failure too, and still throws so the queue tries again', async () => {
      olderJobs(async () => {
        throw new Error('broken')
      })
      for (const name of OLDER) await expect(due(name)).rejects.toThrow('broken')
      expect(recorded).toEqual(OLDER.map((job) => ({ job, outcome: 'failed' })))
    })

    test('a failure of one never stops another', async () => {
      nightly(async () => 2)
      olderJobs(async () => {
        throw new Error('broken')
      })
      await Promise.allSettled([...handlers.values()].map((handler) => handler()))
      expect(recorded).toContainEqual({ job: 'customer-details-retention', outcome: 2 })
      expect(recorded).toHaveLength(OLDER.length + 2 + REST_OF_THE_NIGHT.length)
    })
  })

  test('every job the Privacy page lists really writes a record: none is listed that nobody runs', async () => {
    nightly(async () => 0)
    olderJobs(async () => 0)
    for (const handler of handlers.values()) await handler()
    // The live position step runs in the minute sweep instead, and keeps its one row through `recordInPlace`.
    const run = [...recorded.map((r) => r.job), 'live-position-retention']
    expect(run.sort()).toEqual([...RETENTION_JOBS].sort())
  })
})

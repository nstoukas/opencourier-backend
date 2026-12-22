import { EnumErasedRecordType, ErasedRecord } from '@prisma/types'
import { BullMQService } from 'src/integrations/bullMQ/bullMQ.service'
import { DeliveryState } from 'src/persistence/repositories/data-subject.repository'
import { PartnerWebhookMessageRepository } from 'src/persistence/repositories/partner-webhook-message.repository'
import { TaskBusService } from 'src/services/taskBus/taskBus.service'
import { CaseTextEraserService } from './case-text-eraser.service'
import { CustomerEraserService } from './customer-eraser.service'
import { FormerPeopleEraserService } from './former-people-eraser.service'
import { OldRecordsEraserService } from './old-records-eraser.service'
import { PrivacyRetentionService } from './privacy-retention.service'
import { RequestedErasureService } from './requested-erasure.service'
import { RetentionJob } from './retention-jobs'
import { RetentionRunService } from './retention-run.service'
import { UnusedQuoteEraserService } from './unused-quote-eraser.service'

// Scope row 293, spec 0078 (AC-12, AC-17) and spec 0079 (AC-14): scripts/privacyRetentionDryRun.ts, run with EVERY
// eraser, repository and PrismaService stood in for. No database, Redis or MinIO is reached.
// Every stand-in exposes only its read/dry-run method (no erase, delete or update method exists on them), so any
// accidental write would throw immediately.

// `mock` in the name is required so jest.mock factories below can read it.
const mockState = {
  disconnects: 0,
  refuseUnlessOnUtc: jest.fn(),
  findWaiting: jest.fn(),
  deliveryState: jest.fn(),
  customerDryRun: jest.fn(),
  unusedQuoteDryRun: jest.fn(),
  caseTextDryRun: jest.fn(),
  oldRecordsDryRun: jest.fn(),
  formerPeopleDryRun: jest.fn(),
  countOld: jest.fn(),
  livePositionDryRun: jest.fn(),
}

jest.mock('src/services/prisma/prisma.service', () => ({
  PrismaService: function () {
    return {
      refuseUnlessOnUtc: () => mockState.refuseUnlessOnUtc(),
      $disconnect: () => {
        mockState.disconnects++
        return Promise.resolve()
      },
    }
  },
}))
jest.mock('src/persistence/repositories/data-request.repository', () => ({
  DataRequestRepository: function () {
    return { findWaiting: (...args: unknown[]) => mockState.findWaiting(...args) }
  },
}))
jest.mock('src/persistence/repositories/data-subject.repository', () => ({
  DataSubjectRepository: function () {
    return { deliveryState: (...args: unknown[]) => mockState.deliveryState(...args) }
  },
}))
jest.mock('src/domains/privacy/customer-eraser.service', () => ({
  CustomerEraserService: function () {
    return { dryRun: () => mockState.customerDryRun() }
  },
}))
jest.mock('src/domains/privacy/unused-quote-eraser.service', () => ({
  UnusedQuoteEraserService: function () {
    return { dryRun: () => mockState.unusedQuoteDryRun() }
  },
}))
jest.mock('src/domains/privacy/case-text-eraser.service', () => ({
  CaseTextEraserService: function () {
    return { dryRun: () => mockState.caseTextDryRun() }
  },
}))
jest.mock('src/domains/privacy/old-records-eraser.service', () => ({
  OldRecordsEraserService: function () {
    return { dryRun: () => mockState.oldRecordsDryRun() }
  },
}))
jest.mock('src/domains/privacy/former-people-eraser.service', () => ({
  FormerPeopleEraserService: function () {
    return { dryRun: () => mockState.formerPeopleDryRun() }
  },
}))
jest.mock('src/persistence/repositories/partner-webhook-message.repository', () => ({
  PartnerWebhookMessageRepository: function () {
    return { countOld: (...args: unknown[]) => mockState.countOld(...args) }
  },
}))
jest.mock('src/domains/privacy/live-position-eraser.service', () => ({
  LivePositionEraserService: function () {
    return { dryRun: () => mockState.livePositionDryRun() }
  },
}))
jest.mock('src/domains/privacy/retention-run.service', () => ({ RetentionRunService: function () {} }))
jest.mock('src/persistence/repositories/case-text-erasure.repository', () => ({
  CaseTextErasureRepository: function () {},
}))
jest.mock('src/persistence/repositories/config.repository', () => ({ ConfigRepository: function () {} }))
jest.mock('src/persistence/repositories/courier.repository', () => ({ CourierRepository: function () {} }))
jest.mock('src/persistence/repositories/customer-erasure.repository', () => ({
  CustomerErasureRepository: function () {},
}))
jest.mock('src/persistence/repositories/former-people-erasure.repository', () => ({
  FormerPeopleErasureRepository: function () {},
}))
jest.mock('src/persistence/repositories/location.repository', () => ({ LocationRepository: function () {} }))
jest.mock('src/persistence/repositories/old-records-erasure.repository', () => ({
  OldRecordsErasureRepository: function () {},
}))
jest.mock('src/persistence/repositories/retention-run.repository', () => ({ RetentionRunRepository: function () {} }))
jest.mock('src/persistence/repositories/unused-quote-erasure.repository', () => ({
  UnusedQuoteErasureRepository: function () {},
}))
jest.mock('src/domains/config/config.domain.service', () => ({ ConfigDomainService: function () {} }))
jest.mock('src/domains/config/instance-config.domain.service', () => ({ InstanceConfigDomainService: function () {} }))
jest.mock('src/integrations/minioStorage/minioStorage.service', () => ({ MinioStorageService: function () {} }))
jest.mock('@nestjs/config', () => ({ ConfigService: function () {} }))

interface DryRunOutcome {
  exit: number | null
  lines: string[]
  err: string
}

// Captured before any test installs fake timers, so runDryRunScript can always wait for async main() to finish.
const realSetImmediate = setImmediate

// Loads a fresh copy of scripts/privacyRetentionDryRun.ts (which runs main() on load) and waits for it to finish.
async function runDryRunScript(): Promise<DryRunOutcome> {
  const lines: string[] = []
  const err: string[] = []
  const exits: number[] = []
  jest.spyOn(console, 'log').mockImplementation((...parts: unknown[]) => void lines.push(parts.join(' ')))
  jest.spyOn(console, 'error').mockImplementation((...parts: unknown[]) => void err.push(parts.map(String).join(' ')))
  jest.spyOn(process, 'exit').mockImplementation(((code?: number) => {
    exits.push(code ?? 0)
    return undefined as never
  }) as typeof process.exit)

  // `require`, not `import`: must run inside isolateModules so main() executes fresh on each test.
  jest.isolateModules(() => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
    require('../../../scripts/privacyRetentionDryRun')
  })
  // main() awaits only mocked promises, so two passes through the event loop let it finish including finally/catch.
  await new Promise((resolve) => realSetImmediate(resolve))
  await new Promise((resolve) => realSetImmediate(resolve))
  return { exit: exits[0] ?? null, lines, err: err.join('\n') }
}

// Asks the REAL PrivacyRetentionService.runAll() which job names it records, using stand-ins for every eraser.
// Never uses a typed list of step names, so adding a step to runAll() is automatically picked up here.
async function nightlyStepsFromRealJob(
  deleteOldMock: jest.Mock = jest.fn().mockResolvedValue(0)
): Promise<RetentionJob[]> {
  const jobs: RetentionJob[] = []
  const retentionRuns = {
    record: jest.fn(async (job: RetentionJob, work: () => Promise<number>) => {
      jobs.push(job)
      return work()
    }),
    deleteOldRuns: jest.fn().mockResolvedValue(0),
  }
  const service = new PrivacyRetentionService(
    { eraseDue: jest.fn().mockResolvedValue(0) } as unknown as CustomerEraserService,
    { eraseDue: jest.fn().mockResolvedValue(0) } as unknown as UnusedQuoteEraserService,
    { eraseDue: jest.fn().mockResolvedValue(0) } as unknown as CaseTextEraserService,
    {
      eraseComparisons: jest.fn().mockResolvedValue(0),
      eraseOldRecords: jest.fn().mockResolvedValue(0),
    } as unknown as OldRecordsEraserService,
    { eraseDue: jest.fn().mockResolvedValue(0) } as unknown as FormerPeopleEraserService,
    { eraseWaiting: jest.fn().mockResolvedValue(0) } as unknown as RequestedErasureService,
    retentionRuns as unknown as RetentionRunService,
    { deleteOld: deleteOldMock } as unknown as PartnerWebhookMessageRepository,
    { addRepeatableJob: jest.fn() } as unknown as BullMQService,
    { registerTaskHandler: jest.fn() } as unknown as TaskBusService
  )
  await service.runAll()
  return jobs
}

const { DELIVERY, QUOTE, SAVED_CUSTOMER } = EnumErasedRecordType
const CREATED = new Date('2026-12-20T09:00:00Z')

function waitingRecord(id: string, recordType: EnumErasedRecordType, recordId: string): ErasedRecord {
  return { id, requestId: 'req-1', recordType, recordId, createdAt: CREATED, erasedAt: null }
}

describe('scripts/privacyRetentionDryRun.ts (scope row 293)', () => {
  beforeEach(() => {
    mockState.disconnects = 0
    mockState.refuseUnlessOnUtc.mockReset().mockResolvedValue(undefined)
    mockState.findWaiting.mockReset().mockResolvedValue([])
    mockState.deliveryState.mockReset().mockResolvedValue('ERASABLE' satisfies DeliveryState)
    mockState.customerDryRun.mockReset().mockResolvedValue({
      months: 6,
      due: 12,
      waiting: { count: 0, oldestEndedAt: null },
    })
    mockState.unusedQuoteDryRun.mockReset().mockResolvedValue({ days: 7, quotes: 3, addresses: 2 })
    mockState.caseTextDryRun.mockReset().mockResolvedValue({
      months: 24,
      due: { complaints: 2, notes: 0, photos: 1 },
    })
    mockState.oldRecordsDryRun.mockReset().mockResolvedValue({
      comparisonMonths: 24,
      comparisons: 15,
      years: 5,
      due: { statusChanges: 0, offerReasons: 0 },
    })
    mockState.formerPeopleDryRun.mockReset().mockResolvedValue({ years: 5, riders: 1, restaurants: 2 })
    mockState.countOld.mockReset().mockResolvedValue({ messages: 9, orders: 4 })
    mockState.livePositionDryRun.mockReset().mockResolvedValue({ minutes: 60, due: 5 })
  })

  afterEach(() => {
    jest.useRealTimers()
    jest.restoreAllMocks()
  })

  test('prints one line starting with the name of EVERY step PrivacyRetentionService.runAll runs, in order, and disconnects', async () => {
    const nightlySteps = await nightlyStepsFromRealJob()
    expect(nightlySteps.length).toBeGreaterThan(0)

    const outcome = await runDryRunScript()

    expect(outcome.exit).toBeNull()
    expect(outcome.err).toBe('')
    expect(mockState.disconnects).toBe(1)

    // Each job name recorded by the real PrivacyRetentionService.runAll() must have one line starting with it.
    const matchedIndexes: number[] = []
    for (const step of nightlySteps) {
      const matches = outcome.lines
        .map((line, index) => ({ line, index }))
        .filter(({ line }) => line.startsWith(`${step}:`) || line.startsWith(`${step} (`))
      expect({ step, lines: matches.map((m) => m.line) }).toEqual({
        step,
        lines: [expect.any(String)],
      })
      if (matches[0]) matchedIndexes.push(matches[0].index)
    }
    // The dry run keeps the same order as the 04:40 job.
    expect(matchedIndexes).toEqual([...matchedIndexes].sort((a, b) => a - b))
  })

  test('prints webhook message counts (messages and orders) using the same 7-day and 30-day cutoffs as the 04:40 job', async () => {
    jest.useFakeTimers('modern')
    jest.setSystemTime(new Date('2026-12-22T02:40:00Z'))

    const deleteOldMock = jest.fn().mockResolvedValue(0)
    await nightlyStepsFromRealJob(deleteOldMock)

    mockState.countOld.mockResolvedValue({ messages: 11, orders: 4 })
    const outcome = await runDryRunScript()

    const expectedDeliveredBefore = new Date('2026-12-15T02:40:00Z')
    const expectedGivenUpBefore = new Date('2026-11-22T02:40:00Z')
    expect(mockState.countOld).toHaveBeenCalledTimes(1)
    expect(mockState.countOld).toHaveBeenCalledWith(expectedDeliveredBefore, expectedGivenUpBefore)
    // Dry run cutoffs agree with what PrivacyRetentionService.runAll() passes to deleteOld.
    expect(deleteOldMock).toHaveBeenCalledWith(expectedDeliveredBefore, expectedGivenUpBefore)
    expect(outcome.lines).toContain(
      'partner-webhook-message-retention (7 days after delivery, 30 after giving up): would delete 11 messages of 4 orders'
    )
    expect(outcome.exit).toBeNull()
    expect(mockState.disconnects).toBe(1)
  })

  test('prints requested-erasure due and waiting counts from the real requestedErasureDryRun helper', async () => {
    mockState.findWaiting.mockResolvedValue([
      waitingRecord('rec-1', DELIVERY, 'del-waiting'),
      waitingRecord('rec-2', DELIVERY, 'del-erasable'),
      waitingRecord('rec-3', DELIVERY, 'del-gone'),
      waitingRecord('rec-4', QUOTE, 'quote-1'),
      waitingRecord('rec-5', SAVED_CUSTOMER, 'saved-1'),
    ])
    mockState.deliveryState.mockImplementation((id: string): Promise<DeliveryState> => {
      if (id === 'del-waiting') return Promise.resolve('WAITING')
      if (id === 'del-gone') return Promise.resolve('GONE')
      return Promise.resolve('ERASABLE')
    })

    const outcome = await runDryRunScript()

    expect(mockState.findWaiting).toHaveBeenCalledWith([DELIVERY, QUOTE, SAVED_CUSTOMER], null, null, 500)
    expect(outcome.lines).toContain(
      'requested-erasure: would erase 4 records customers asked for, and leave 1 deliveries still under way or on an open case'
    )
    expect(outcome.exit).toBeNull()
    expect(mockState.disconnects).toBe(1)
  })

  test('prints the remaining lines including waiting open cases, zero counts as nothing, and live positions', async () => {
    const oldest = new Date('2026-05-01T12:00:00.000Z')
    mockState.customerDryRun.mockResolvedValue({
      months: 6,
      due: 12,
      waiting: { count: 2, oldestEndedAt: oldest },
    })
    mockState.countOld.mockResolvedValue({ messages: 0, orders: 0 })

    const outcome = await runDryRunScript()

    expect(outcome.lines).toContain(
      'customer-details-retention (6 months): would erase the customer from 12 deliveries'
    )
    expect(outcome.lines).toContain('waiting on an open case: 2, the oldest ended 2026-05-01T12:00:00.000Z')
    expect(outcome.lines).toContain('case-text-retention (24 months): would erase 2 complaints, 1 photos')
    expect(outcome.lines).toContain('old-records-retention (5 years): would delete nothing')
    expect(outcome.lines).toContain(
      'partner-webhook-message-retention (7 days after delivery, 30 after giving up): would delete 0 messages of 0 orders'
    )
    expect(outcome.lines).toContain(
      'live-position-retention (60 minutes, every minute): would erase 5 rider positions now'
    )
  })

  test('when a step throws, logs the error, exits 1, and still disconnects from the database', async () => {
    mockState.countOld.mockRejectedValue(new Error('database connection lost'))

    const outcome = await runDryRunScript()

    expect(outcome.exit).toBe(1)
    expect(outcome.err).toContain('database connection lost')
    expect(mockState.disconnects).toBe(1)
  })

  test('calls refuseUnlessOnUtc before any repository or eraser reads anything (row 303)', async () => {
    const order: string[] = []
    mockState.refuseUnlessOnUtc.mockImplementation(async () => {
      order.push('refuseUnlessOnUtc')
    })
    mockState.findWaiting.mockImplementation(async () => {
      order.push('findWaiting')
      return []
    })

    const outcome = await runDryRunScript()

    expect(outcome.exit).toBeNull()
    expect(order).toEqual(['refuseUnlessOnUtc', 'findWaiting'])
  })

  test('when refuseUnlessOnUtc rejects: reads nothing, prints no counts, disconnects, and exits 1 (row 303)', async () => {
    mockState.refuseUnlessOnUtc.mockRejectedValue(new Error('The database connection is on Europe/Athens, not UTC'))

    const outcome = await runDryRunScript()

    expect(mockState.findWaiting).not.toHaveBeenCalled()
    expect(mockState.deliveryState).not.toHaveBeenCalled()
    expect(mockState.customerDryRun).not.toHaveBeenCalled()
    expect(mockState.unusedQuoteDryRun).not.toHaveBeenCalled()
    expect(mockState.caseTextDryRun).not.toHaveBeenCalled()
    expect(mockState.oldRecordsDryRun).not.toHaveBeenCalled()
    expect(mockState.formerPeopleDryRun).not.toHaveBeenCalled()
    expect(mockState.countOld).not.toHaveBeenCalled()
    expect(mockState.livePositionDryRun).not.toHaveBeenCalled()
    expect(outcome.lines).toEqual([])
    expect(outcome.err).toContain('The database connection is on Europe/Athens, not UTC')
    expect(outcome.exit).toBe(1)
    expect(mockState.disconnects).toBe(1)
  })
})

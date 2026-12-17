import { Injectable, Logger, OnModuleInit } from '@nestjs/common'
import { INSTANCE_TIMEZONE } from 'src/constants'
import { BullMQService } from 'src/integrations/bullMQ/bullMQ.service'
import { TaskBusService } from 'src/services/taskBus/taskBus.service'
import { errorSummaryForLog } from 'src/utils/errorForLog'
import { CaseTextEraserService } from './case-text-eraser.service'
import { CustomerEraserService } from './customer-eraser.service'
import { FormerPeopleEraserService } from './former-people-eraser.service'
import { OldRecordsEraserService } from './old-records-eraser.service'
import { RequestedErasureService } from './requested-erasure.service'
import { RetentionJob } from './retention-jobs'
import { RetentionRunService } from './retention-run.service'
import { UnusedQuoteEraserService } from './unused-quote-eraser.service'
import { PartnerWebhookMessageRepository } from 'src/persistence/repositories/partner-webhook-message.repository'

const PRIVACY_RETENTION_JOB_NAME = 'privacy-retention'
// Every night at 04:40 Volos time, after the four older retention jobs.
const PRIVACY_RETENTION_JOB_PATTERN = '40 4 * * *'

// Spec 0079 (AC-14): how long messages to restaurants' own systems are kept, by how they ended.
export const WEBHOOK_DELIVERED_KEPT_DAYS = 7
export const WEBHOOK_GIVEN_UP_KEPT_DAYS = 30
const DAY_MS = 24 * 60 * 60 * 1000

// Spec 0078: the nightly job that runs the new erasing, one kind after the other, each with its own record.
@Injectable()
export class PrivacyRetentionService implements OnModuleInit {
  private readonly logger = new Logger(PrivacyRetentionService.name)

  constructor(
    private readonly customerEraserService: CustomerEraserService,
    private readonly unusedQuoteEraserService: UnusedQuoteEraserService,
    private readonly caseTextEraserService: CaseTextEraserService,
    private readonly oldRecordsEraserService: OldRecordsEraserService,
    private readonly formerPeopleEraserService: FormerPeopleEraserService,
    private readonly requestedErasureService: RequestedErasureService,
    private readonly retentionRunService: RetentionRunService,
    private readonly webhookMessageRepository: PartnerWebhookMessageRepository,
    private readonly bullMQService: BullMQService,
    private readonly taskBusService: TaskBusService
  ) {
    // When the job comes due, BullMQProcessor hands it to the task bus by name, which calls this.
    this.taskBusService.registerTaskHandler(PRIVACY_RETENTION_JOB_NAME, async () => {
      await this.runAll()
    })
  }

  // Not awaited, like the other retention jobs: startup must not wait for Redis.
  onModuleInit(): void {
    void this.schedule()
  }

  // A fixed id, so every backend instance that starts adds the same one schedule.
  async schedule(): Promise<void> {
    try {
      await this.bullMQService.addRepeatableJob(
        PRIVACY_RETENTION_JOB_NAME,
        {},
        PRIVACY_RETENTION_JOB_PATTERN,
        INSTANCE_TIMEZONE
      )
    } catch (error) {
      this.logger.error(`Could not schedule the privacy retention job: ${errorSummaryForLog(error)}`)
    }
  }

  // AC-12: a step that fails never stops the next one. When any failed, this throws at the end, so the queue tries
  // again; a step that already worked then finds nothing left to erase.
  async runAll(): Promise<void> {
    const steps: { job: RetentionJob; work: () => Promise<number> }[] = [
      // AC-17 first: what a request asked for and could not go at once, now that its delivery or case has ended.
      { job: 'requested-erasure', work: () => this.requestedErasureService.eraseWaiting(null) },
      { job: 'customer-details-retention', work: () => this.customerEraserService.eraseDue() },
      // After the customers, because erasing them frees addresses, which this step also sweeps.
      { job: 'unused-quote-retention', work: () => this.unusedQuoteEraserService.eraseDue() },
      { job: 'case-text-retention', work: () => this.caseTextEraserService.eraseDue() },
      { job: 'offer-comparison-retention', work: () => this.oldRecordsEraserService.eraseComparisons() },
      { job: 'old-records-retention', work: () => this.oldRecordsEraserService.eraseOldRecords() },
      { job: 'former-people-retention', work: () => this.formerPeopleEraserService.eraseDue() },
      { job: 'partner-webhook-message-retention', work: () => this.deleteOldWebhookMessages(new Date()) },
    ]
    const failed: RetentionJob[] = []
    for (const step of steps) {
      try {
        await this.retentionRunService.record(step.job, step.work)
      } catch (error) {
        failed.push(step.job)
        this.logger.error(`${step.job} failed: ${errorSummaryForLog(error)}`)
      }
    }
    try {
      await this.retentionRunService.deleteOldRuns()
    } catch (error) {
      this.logger.error(`Could not delete the old retention runs: ${errorSummaryForLog(error)}`)
    }
    if (failed.length > 0) throw new Error(`Privacy retention failed for: ${failed.join(', ')}`)
  }

  // Spec 0079 (AC-14): an order's messages go together, once all are past their period.
  private deleteOldWebhookMessages(now: Date): Promise<number> {
    return this.webhookMessageRepository.deleteOld(
      new Date(now.getTime() - WEBHOOK_DELIVERED_KEPT_DAYS * DAY_MS),
      new Date(now.getTime() - WEBHOOK_GIVEN_UP_KEPT_DAYS * DAY_MS)
    )
  }
}

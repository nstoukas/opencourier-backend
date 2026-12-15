import { Injectable, Logger, OnModuleInit } from '@nestjs/common'
import { INSTANCE_TIMEZONE } from 'src/constants'
import { RetentionRunService } from 'src/domains/privacy/retention-run.service'
import { BullMQService } from 'src/integrations/bullMQ/bullMQ.service'
import { TaskBusService } from 'src/services/taskBus/taskBus.service'
import { SavedCustomerDomainService } from './saved-customer.domain.service'
import { errorSummaryForLog } from 'src/utils/errorForLog'

const RETENTION_JOB_NAME = 'saved-customer-retention'
// Every day at 04:00 Volos time, when no restaurant is ordering.
const RETENTION_JOB_PATTERN = '0 4 * * *'
const RETENTION_JOB_TIME_ZONE = INSTANCE_TIMEZONE

// Deletes saved customers nobody has ordered for in savedCustomerRetentionMonths (spec 0005, AC-7).
// `implements OnModuleInit` promises Nest an onModuleInit() method, which Nest calls once at startup.
@Injectable()
export class SavedCustomerRetentionService implements OnModuleInit {
  private readonly logger = new Logger(SavedCustomerRetentionService.name)

  constructor(
    private readonly savedCustomerDomainService: SavedCustomerDomainService,
    private readonly bullMQService: BullMQService,
    private readonly taskBusService: TaskBusService,
    private readonly retentionRunService: RetentionRunService
  ) {
    // When the job comes due, BullMQProcessor hands it to the task bus by name, which calls this.
    this.taskBusService.registerTaskHandler(RETENTION_JOB_NAME, async () => {
      // Spec 0078 (AC-12): recorded, so a job that stopped shows on the Privacy page.
      await this.retentionRunService.record(RETENTION_JOB_NAME, () => this.savedCustomerDomainService.deleteUnused())
    })
  }

  // Not awaited: with Redis down, BullMQ's connection holds the command until Redis is back, and
  // startup must not wait for that. The schedule is added once Redis answers, or the error is logged.
  onModuleInit(): void {
    void this.schedule()
  }

  // The schedule has a fixed id, so every backend instance that starts adds the same one schedule.
  async schedule(): Promise<void> {
    try {
      await this.bullMQService.addRepeatableJob(RETENTION_JOB_NAME, {}, RETENTION_JOB_PATTERN, RETENTION_JOB_TIME_ZONE)
    } catch (error) {
      this.logger.error(`Could not schedule the saved customer retention job: ${errorSummaryForLog(error)}`)
    }
  }
}

import { ApiProperty } from '@nestjs/swagger'
import { RETENTION_JOBS, RetentionJob } from 'src/domains/privacy/retention-jobs'
import { RetentionJobState } from 'src/domains/privacy/retention-run.service'
import { WaitingDeliveries } from 'src/persistence/repositories/customer-erasure.repository'

// Spec 0078 (AC-12): one erasing job on the Privacy page.
export class RetentionJobAdminDto {
  @ApiProperty({ enum: RETENTION_JOBS })
  job!: RetentionJob

  // Null: it has never succeeded.
  @ApiProperty({ type: Date, nullable: true })
  lastSuccessAt!: Date | null

  // How many records the last success erased.
  @ApiProperty({ type: Number, nullable: true })
  lastErasedCount!: number | null

  // No success for 48 hours.
  @ApiProperty({ type: Boolean })
  warning!: boolean
}

// AC-3: ended deliveries past the period whose customer is kept until an open case closes.
export class DeliveriesWaitingAdminDto {
  @ApiProperty({ type: Number })
  count!: number

  // When the one waiting longest ended; null when none waits.
  @ApiProperty({ type: Date, nullable: true })
  oldestEndedAt!: Date | null
}

export class RetentionRunsAdminDto {
  @ApiProperty({ type: () => RetentionJobAdminDto, isArray: true })
  jobs: RetentionJobAdminDto[]

  // True when any job above warns: the sidebar item's mark.
  @ApiProperty({ type: Boolean })
  warning: boolean

  @ApiProperty({ type: () => DeliveriesWaitingAdminDto })
  deliveriesWaitingOnCase: DeliveriesWaitingAdminDto

  constructor(jobs: RetentionJobState[], waiting: WaitingDeliveries) {
    this.jobs = jobs
    this.warning = jobs.some((job) => job.warning)
    this.deliveriesWaitingOnCase = waiting
  }
}

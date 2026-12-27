import { Injectable, Logger } from '@nestjs/common'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { OldRecordsErasureRepository } from 'src/persistence/repositories/old-records-erasure.repository'
import { recordsCutoff } from 'src/domains/time-worked/time-worked-kept'
import { athensMonthsBefore } from './erasable-deliveries'
import { inBatches, RETENTION_BATCH_SIZE, runRetentionSteps } from './retention-steps'

export interface OldRecordsDryRun {
  comparisonMonths: number
  comparisons: number
  years: number
  due: Record<string, number>
}

// Spec 0078 (AC-8, AC-9): the other riders compared for an offer, after offerComparisonRetentionMonths, and the records of
// riders' work after recordsRetentionYears. Deliveries, pay and bills are never deleted. Logs counts only.
@Injectable()
export class OldRecordsEraserService {
  private readonly logger = new Logger(OldRecordsEraserService.name)

  constructor(
    private readonly oldRecordsErasureRepository: OldRecordsErasureRepository,
    private readonly configDomainService: ConfigDomainService
  ) {}

  // AC-8: answers how many offers lost the list of the other riders.
  async eraseComparisons(now: Date = new Date()): Promise<number> {
    const { cutoff } = await this.comparisonPeriod(now)
    return inBatches(() => this.oldRecordsErasureRepository.clearComparedRiders(cutoff, RETENTION_BATCH_SIZE))
  }

  // AC-9: answers how many records went. One kind failing never stops the others.
  async eraseOldRecords(now: Date = new Date()): Promise<number> {
    const { cutoff } = await this.recordsPeriod(now)
    // First, so time worked refuses these days from before the first of them is gone. If this fails, nothing is deleted.
    await this.configDomainService.instanceConfig.rememberRecordsErasedBefore(cutoff)
    const records = this.oldRecordsErasureRepository
    const take = RETENTION_BATCH_SIZE
    return runRetentionSteps(
      [
        { name: 'status changes', erase: () => inBatches(() => records.deleteStatusChanges(cutoff, take)) },
        { name: 'offer reasons', erase: () => inBatches(() => records.deleteOfferReasons(cutoff, take)) },
        { name: 'account changes', erase: () => inBatches(() => records.deleteAccountChanges(cutoff, take)) },
        { name: 'statement downloads', erase: () => inBatches(() => records.deleteStatementDownloads(cutoff, take)) },
        { name: 'shift bookings', erase: () => inBatches(() => records.deleteShiftBookings(cutoff, take)) },
        { name: 'closed data requests', erase: () => records.deleteDataRequests(cutoff) },
        // Spec 0117 (AC-14): these don't wait for the years. A phone whose login ended is signed out already.
        { name: 'ended sign ins', erase: () => inBatches(() => records.deleteEndedLogins(now, take)) },
      ],
      this.logger
    )
  }

  async dryRun(now: Date = new Date()): Promise<OldRecordsDryRun> {
    const comparison = await this.comparisonPeriod(now)
    const records = await this.recordsPeriod(now)
    return {
      comparisonMonths: comparison.months,
      comparisons: await this.oldRecordsErasureRepository.countComparisonsDue(comparison.cutoff),
      years: records.years,
      due: await this.oldRecordsErasureRepository.countOldRecords(records.cutoff, now),
    }
  }

  private async comparisonPeriod(now: Date): Promise<{ months: number; cutoff: Date }> {
    const months = await this.configDomainService.instanceConfig.getOfferComparisonRetentionMonths()
    return { months, cutoff: athensMonthsBefore(now, months) }
  }

  private async recordsPeriod(now: Date): Promise<{ years: number; cutoff: Date }> {
    const years = await this.configDomainService.instanceConfig.getRecordsRetentionYears()
    return { years, cutoff: recordsCutoff(now, years) }
  }
}

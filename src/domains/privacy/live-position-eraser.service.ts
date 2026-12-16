import { Injectable, Logger } from '@nestjs/common'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { CourierRepository } from 'src/persistence/repositories/courier.repository'
import { errorSummaryForLog } from 'src/utils/errorForLog'
import { RetentionRunService } from './retention-run.service'

// Spec 0078 (AC-10): a rider's position is erased once their phone has been silent for livePositionRetentionMinutes,
// whatever their status and with or without a job. A phone that reports, every 4 minutes even when the rider stands
// still, never loses it. Run by the waiting order sweep, every minute.
@Injectable()
export class LivePositionEraserService {
  private readonly logger = new Logger(LivePositionEraserService.name)

  constructor(
    private readonly courierRepository: CourierRepository,
    private readonly configDomainService: ConfigDomainService,
    private readonly retentionRunService: RetentionRunService
  ) {}

  // Never throws: the sweep's own work, finding orders that lost their timer, must go on. The run record then keeps the
  // last success, so a step that keeps failing turns into a warning.
  async eraseStale(): Promise<void> {
    try {
      const minutes = await this.configDomainService.instanceConfig.getLivePositionRetentionMinutes()
      const erased = await this.courierRepository.clearSilentPositions(minutes)
      // A count only: never whose phone was silent (value 5).
      if (erased > 0) this.logger.log(`Erased ${erased} rider positions not refreshed for ${minutes} minutes`)
      await this.retentionRunService.recordInPlace('live-position-retention', erased)
    } catch (error) {
      this.logger.error(`Could not erase old rider positions: ${errorSummaryForLog(error)}`)
    }
  }

  async dryRun(): Promise<{ minutes: number; due: number }> {
    const minutes = await this.configDomainService.instanceConfig.getLivePositionRetentionMinutes()
    return { minutes, due: await this.courierRepository.countSilentPositions(minutes) }
  }
}

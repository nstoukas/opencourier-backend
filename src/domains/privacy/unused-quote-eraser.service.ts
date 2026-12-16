import { Injectable, Logger } from '@nestjs/common'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { LocationRepository } from 'src/persistence/repositories/location.repository'
import { UnusedQuoteErasureRepository } from 'src/persistence/repositories/unused-quote-erasure.repository'
import { errorSummaryForLog } from 'src/utils/errorForLog'
import { inBatches, RETENTION_BATCH_SIZE, runRetentionSteps } from './retention-steps'

const HOUR_MS = 60 * 60 * 1000
// An address is saved, or an old one handed out again, a moment before the quote or the restaurant that uses it. One
// touched in the last hour is left for the next night, so the sweep never takes it from under an order being written.
const TOUCHED_ADDRESS_LEFT_MS = HOUR_MS

export interface UnusedQuoteDryRun {
  days: number
  quotes: number
  // Addresses nothing uses today; the ones only the quotes above hold go with them and are not counted here.
  addresses: number
}

// Spec 0078 (AC-6): deletes quotes nobody ordered from after unusedQuoteRetentionDays, and then every address nothing
// uses any more. Such an address stays behind when a pin is moved twice, when its last order is erased, or when an
// unused quote was the last thing on it. Logs counts and row ids only.
@Injectable()
export class UnusedQuoteEraserService {
  private readonly logger = new Logger(UnusedQuoteEraserService.name)

  constructor(
    private readonly unusedQuoteErasureRepository: UnusedQuoteErasureRepository,
    private readonly locationRepository: LocationRepository,
    private readonly configDomainService: ConfigDomainService
  ) {}

  // Answers how many quotes and addresses went. The addresses come last: deleting the quotes frees them.
  async eraseDue(now: Date = new Date()): Promise<number> {
    const { cutoff } = await this.period(now)
    return runRetentionSteps(
      [
        {
          name: 'unused quotes',
          erase: () => inBatches(() => this.unusedQuoteErasureRepository.deleteBatch(cutoff, RETENTION_BATCH_SIZE)),
        },
        { name: 'unused addresses', erase: () => this.eraseUnusedAddresses(now) },
      ],
      this.logger
    )
  }

  async dryRun(now: Date = new Date()): Promise<UnusedQuoteDryRun> {
    const { days, cutoff } = await this.period(now)
    return {
      days,
      quotes: await this.unusedQuoteErasureRepository.countDue(cutoff),
      addresses: await this.locationRepository.countUnused(untouchedSince(now)),
    }
  }

  // One at a time, each in its own transaction, through the same locked step the customer eraser uses: an order saved
  // on the address meanwhile keeps it.
  private async eraseUnusedAddresses(now: Date): Promise<number> {
    let erased = 0
    let failed = 0
    let afterId: string | null = null
    let ids: string[]
    do {
      ids = await this.locationRepository.findUnusedIds(untouchedSince(now), afterId, RETENTION_BATCH_SIZE)
      for (const id of ids) {
        afterId = id
        try {
          if (await this.locationRepository.removeUnusedAddress(id, untouchedSince(now))) erased++
        } catch (error) {
          failed++
          this.logger.error(`Could not remove the unused address ${id}: ${errorSummaryForLog(error)}`)
        }
      }
    } while (ids.length === RETENTION_BATCH_SIZE)
    if (failed > 0) throw new Error(`${failed} unused addresses could not be removed; ${erased} were`)
    return erased
  }

  private async period(now: Date): Promise<{ days: number; cutoff: Date }> {
    const days = await this.configDomainService.instanceConfig.getUnusedQuoteRetentionDays()
    return { days, cutoff: new Date(now.getTime() - days * 24 * HOUR_MS) }
  }
}

function untouchedSince(now: Date): Date {
  return new Date(now.getTime() - TOUCHED_ADDRESS_LEFT_MS)
}

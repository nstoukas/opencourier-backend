import { Injectable, Logger } from '@nestjs/common'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { CustomerErasureRepository, WaitingDeliveries } from 'src/persistence/repositories/customer-erasure.repository'
import { errorSummaryForLog } from 'src/utils/errorForLog'
import { athensMonthsBefore } from './erasable-deliveries'

// How many deliveries are listed at a time. Each is erased in its own transaction, so a stop in the middle loses
// nothing: the next run finds the rest.
const BATCH_SIZE = 500

export interface CustomerErasureDryRun {
  months: number
  due: number
  waiting: WaitingDeliveries
}

// Spec 0078 (AC-1 to AC-3): erases the customer from deliveries that ended more than customerDetailsRetentionMonths
// ago. Pay, distance, times, rider and every event stay. Logs ids and counts only, never a customer's detail.
@Injectable()
export class CustomerEraserService {
  private readonly logger = new Logger(CustomerEraserService.name)

  constructor(
    private readonly customerErasureRepository: CustomerErasureRepository,
    private readonly configDomainService: ConfigDomainService
  ) {}

  // Answers how many were erased. One delivery that fails does not stop the rest, but the run then throws at the
  // end, so it is recorded as failed and shows on the Privacy page.
  async eraseDue(now: Date = new Date()): Promise<number> {
    const { months, cutoff } = await this.period(now)
    const townName = await this.configDomainService.instanceConfig.getTownName()
    let erased = 0
    let failed = 0
    let afterId: string | null = null
    let ids: string[]
    do {
      ids = await this.customerErasureRepository.findDueIds(cutoff, afterId, BATCH_SIZE)
      for (const id of ids) {
        afterId = id
        try {
          if (await this.customerErasureRepository.eraseCustomer(id, townName, now)) erased++
        } catch (error) {
          failed++
          this.logger.error(`Could not erase the customer of delivery ${id}: ${errorSummaryForLog(error)}`)
        }
      }
    } while (ids.length === BATCH_SIZE)

    this.logger.log(`Erased the customer from ${erased} deliveries that ended more than ${months} months ago`)
    if (failed > 0) throw new Error(`The customer of ${failed} deliveries could not be erased; ${erased} were`)
    return erased
  }

  // What the next run would erase, changing nothing (spec 0078, "Risks").
  async dryRun(now: Date = new Date()): Promise<CustomerErasureDryRun> {
    const { months, cutoff } = await this.period(now)
    return {
      months,
      due: await this.customerErasureRepository.countDue(cutoff),
      waiting: await this.customerErasureRepository.findWaiting(cutoff),
    }
  }

  // AC-3: the deliveries an open case holds back, for the Privacy page.
  async waitingOnACase(now: Date = new Date()): Promise<WaitingDeliveries> {
    const { cutoff } = await this.period(now)
    return this.customerErasureRepository.findWaiting(cutoff)
  }

  private async period(now: Date): Promise<{ months: number; cutoff: Date }> {
    const months = await this.configDomainService.instanceConfig.getCustomerDetailsRetentionMonths()
    return { months, cutoff: athensMonthsBefore(now, months) }
  }
}

import { Injectable, Logger } from '@nestjs/common'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { recordsCutoff } from 'src/domains/time-worked/time-worked-kept'
import { FormerPeopleErasureRepository } from 'src/persistence/repositories/former-people-erasure.repository'
import { errorSummaryForLog } from 'src/utils/errorForLog'
import { runRetentionSteps } from './retention-steps'

export interface FormerPeopleDryRun {
  years: number
  riders: number
  restaurants: number
}

// Spec 0078 (AC-11, AC-19): recordsRetentionYears after a rider left, their name, phone and login go; the same for a
// restaurant that asked to be erased. Deliveries, pay and bills stay. Logs ids and counts only.
@Injectable()
export class FormerPeopleEraserService {
  private readonly logger = new Logger(FormerPeopleEraserService.name)

  constructor(
    private readonly formerPeopleErasureRepository: FormerPeopleErasureRepository,
    private readonly configDomainService: ConfigDomainService
  ) {}

  async eraseDue(now: Date = new Date()): Promise<number> {
    const { cutoff } = await this.period(now)
    const people = this.formerPeopleErasureRepository
    return runRetentionSteps(
      [
        {
          name: 'former riders',
          erase: async () =>
            this.eraseEach('rider', await people.findRidersDue(cutoff), (id) => people.eraseRider(id, cutoff, now)),
        },
        {
          name: 'former restaurants',
          erase: async () =>
            this.eraseEach('restaurant', await people.findRestaurantsDue(cutoff), (id) =>
              people.eraseRestaurant(id, cutoff, now)
            ),
        },
      ],
      this.logger
    )
  }

  async dryRun(now: Date = new Date()): Promise<FormerPeopleDryRun> {
    const { years, cutoff } = await this.period(now)
    return {
      years,
      riders: (await this.formerPeopleErasureRepository.findRidersDue(cutoff)).length,
      restaurants: (await this.formerPeopleErasureRepository.findRestaurantsDue(cutoff)).length,
    }
  }

  // One person failing never stops the next; the run is then marked as failed, so the warning can show.
  private async eraseEach(who: string, ids: string[], erase: (id: string) => Promise<boolean>): Promise<number> {
    let erased = 0
    let failed = 0
    for (const id of ids) {
      try {
        if (await erase(id)) erased++
      } catch (error) {
        failed++
        this.logger.error(`Could not erase former ${who} ${id}: ${errorSummaryForLog(error)}`)
      }
    }
    if (failed > 0) throw new Error(`${failed} could not be erased; ${erased} were`)
    return erased
  }

  private async period(now: Date): Promise<{ years: number; cutoff: Date }> {
    const years = await this.configDomainService.instanceConfig.getRecordsRetentionYears()
    return { years, cutoff: recordsCutoff(now, years) }
  }
}

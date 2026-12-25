import { Injectable, Logger } from '@nestjs/common'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { CaseTextErasureRepository } from 'src/persistence/repositories/case-text-erasure.repository'
import { StorageProvider } from 'src/services/storage/models/StorageProvider'
import { errorSummaryForLog } from 'src/utils/errorForLog'
import { athensMonthsBefore } from './erasable-deliveries'
import { RETENTION_BATCH_SIZE, runRetentionSteps } from './retention-steps'

export interface CaseTextDryRun {
  months: number
  due: Record<string, number>
}

// Spec 0078 (AC-7): erases people's own words, and a complaint's photo, caseTextRetentionMonths after the case closed.
// The case itself stays: its kind, codes, finding, dates, amounts and who decided. Logs ids and counts only.
@Injectable()
export class CaseTextEraserService {
  private readonly logger = new Logger(CaseTextEraserService.name)

  constructor(
    private readonly caseTextErasureRepository: CaseTextErasureRepository,
    private readonly configDomainService: ConfigDomainService,
    private readonly photoStorage: StorageProvider
  ) {}

  // Answers how many rows lost their words. One kind failing never stops the others.
  async eraseDue(now: Date = new Date()): Promise<number> {
    const { cutoff } = await this.period(now)
    const texts = this.caseTextErasureRepository
    return runRetentionSteps(
      [
        { name: 'complaint texts and photos', erase: () => this.eraseComplaints(cutoff, now) },
        { name: 'review request texts', erase: () => texts.eraseReviewRequests(cutoff, now) },
        { name: 'removal request texts', erase: () => texts.eraseRemovalRequests(cutoff, now) },
        { name: 'split request texts', erase: () => texts.eraseSplitRequests(cutoff, now) },
        { name: 'rider problem report texts', erase: () => texts.eraseDeliveryIssues(cutoff, now) },
        { name: 'product report texts', erase: () => texts.eraseProductReports(cutoff, now) },
        { name: 'SOS incident texts', erase: () => texts.eraseSosIncidents(cutoff, now) },
        { name: 'event notes', erase: () => this.eraseEventNotes(cutoff) },
        { name: 'pay messages', erase: () => texts.eraseCompensationMessages(cutoff) },
        { name: 'bill undo reasons', erase: () => texts.eraseBillUndoReasons(cutoff) },
        { name: 'waived charge reasons', erase: () => texts.eraseWaiveReasons(cutoff) },
        { name: 'restaurant availability reasons', erase: () => texts.eraseAvailabilityReasons(cutoff) },
        { name: 'dispatch stop reasons', erase: () => texts.eraseDispatchStopReasons(cutoff) },
        { name: 'account change reasons', erase: () => texts.eraseAccountChangeReasons(cutoff) },
      ],
      this.logger
    )
  }

  async dryRun(now: Date = new Date()): Promise<CaseTextDryRun> {
    const { months, cutoff } = await this.period(now)
    return { months, due: await this.caseTextErasureRepository.countDue(cutoff) }
  }

  // The photo first, its key and the words after. If deleting the photo fails, the key still says where it is and the
  // next night tries again; the other way round, a photo no row names would stay for good. A photo that is already
  // gone counts as deleted, so a stop between the two steps does no harm.
  private async eraseComplaints(cutoff: Date, now: Date): Promise<number> {
    let erased = 0
    let failed = 0
    let afterId: string | null = null
    let complaints: { id: string; photoKey: string | null }[]
    do {
      complaints = await this.caseTextErasureRepository.findComplaintsDue(cutoff, afterId, RETENTION_BATCH_SIZE)
      for (const { id, photoKey } of complaints) {
        afterId = id
        try {
          if (photoKey !== null) await this.photoStorage.delete(photoKey)
          await this.caseTextErasureRepository.eraseComplaint(id, now)
          erased++
        } catch (error) {
          failed++
          this.logger.error(`Could not erase the text of complaint ${id}: ${errorSummaryForLog(error)}`)
        }
      }
    } while (complaints.length === RETENTION_BATCH_SIZE)
    if (failed > 0) throw new Error(`${failed} complaints could not be erased; ${erased} were`)
    return erased
  }

  private async eraseEventNotes(cutoff: Date): Promise<number> {
    let erased = 0
    let failed = 0
    let afterId: string | null = null
    let ids: string[]
    do {
      ids = await this.caseTextErasureRepository.findEventNotesDue(cutoff, afterId, RETENTION_BATCH_SIZE)
      for (const id of ids) {
        afterId = id
        try {
          if (await this.caseTextErasureRepository.eraseEventNote(id)) erased++
        } catch (error) {
          failed++
          this.logger.error(`Could not erase the note of event ${id}: ${errorSummaryForLog(error)}`)
        }
      }
    } while (ids.length === RETENTION_BATCH_SIZE)
    if (failed > 0) throw new Error(`The notes of ${failed} events could not be erased; ${erased} were`)
    return erased
  }

  private async period(now: Date): Promise<{ months: number; cutoff: Date }> {
    const months = await this.configDomainService.instanceConfig.getCaseTextRetentionMonths()
    return { months, cutoff: athensMonthsBefore(now, months) }
  }
}

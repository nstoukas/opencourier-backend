import { Injectable, Logger } from '@nestjs/common'
import { EnumErasedRecordType, ErasedRecord } from '@prisma/types'
import { ChatDomainService } from 'src/domains/chat/chat.domain.service'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { languageOf, translate } from 'src/localization/translate'
import { CaseTextErasureRepository } from 'src/persistence/repositories/case-text-erasure.repository'
import { CustomerErasureRepository } from 'src/persistence/repositories/customer-erasure.repository'
import { DataRequestRepository } from 'src/persistence/repositories/data-request.repository'
import { DataSubjectRepository } from 'src/persistence/repositories/data-subject.repository'
import { StorageProvider } from 'src/services/storage/models/StorageProvider'
import { errorSummaryForLog } from 'src/utils/errorForLog'
import { savedCustomerLineId } from './requested-erasure'
import { RETENTION_BATCH_SIZE } from './retention-steps'

// The records a customer's request names. A rider's and a restaurant's wait for the record period, and the nightly job
// for former people marks them (AC-11, AC-19).
const CUSTOMER_RECORD_TYPES = [
  EnumErasedRecordType.DELIVERY,
  EnumErasedRecordType.QUOTE,
  EnumErasedRecordType.SAVED_CUSTOMER,
]

// Spec 0078 (AC-17): erases the records a customer's request listed, one by one. An erase calls it at once for its own
// request; the nightly job calls it for every request, so a delivery that was under way or had an open case goes the
// night after that ends, and a run that was cut off finishes. Logs ids and counts only.
@Injectable()
export class RequestedErasureService {
  private readonly logger = new Logger(RequestedErasureService.name)

  constructor(
    private readonly dataRequestRepository: DataRequestRepository,
    private readonly dataSubjectRepository: DataSubjectRepository,
    private readonly customerErasureRepository: CustomerErasureRepository,
    private readonly caseTextErasureRepository: CaseTextErasureRepository,
    private readonly configDomainService: ConfigDomainService,
    private readonly chatDomainService: ChatDomainService,
    private readonly photoStorage: StorageProvider
  ) {}

  // Answers how many records were erased. One that can't go yet stays on the list; one that fails is tried again on the
  // next run, and this throws at the end so the run is recorded as failed.
  async eraseWaiting(requestId: string | null, now: Date = new Date()): Promise<number> {
    const townName = await this.configDomainService.instanceConfig.getTownName()
    let erased = 0
    let failed = 0
    let afterId: string | null = null
    let batch: ErasedRecord[]
    do {
      batch = await this.dataRequestRepository.findWaiting(CUSTOMER_RECORD_TYPES, requestId, afterId, RETENTION_BATCH_SIZE)
      for (const record of batch) {
        afterId = record.id
        try {
          if (await this.eraseOne(record, townName, now)) erased++
        } catch (error) {
          failed++
          this.logger.error(`Could not erase requested ${record.recordType} ${record.recordId}: ${errorSummaryForLog(error)}`)
        }
      }
    } while (batch.length === RETENTION_BATCH_SIZE)
    if (failed > 0) throw new Error(`${failed} requested records could not be erased; ${erased} were`)
    return erased
  }

  // Answers true when the record is now erased and marked so.
  private async eraseOne(record: ErasedRecord, townName: string, now: Date): Promise<boolean> {
    switch (record.recordType) {
      case EnumErasedRecordType.SAVED_CUSTOMER:
        return this.eraseSavedCustomer(record, now)
      case EnumErasedRecordType.QUOTE:
        await this.dataSubjectRepository.eraseQuote(record.recordId)
        return this.dataRequestRepository.markErased(record.id, now)
      case EnumErasedRecordType.DELIVERY:
        return this.eraseDelivery(record, townName, now)
      default:
        return false
    }
  }

  // The restaurant hears it first, then the entry goes. A run cut off between the two sends nothing twice on the next
  // try (the line's id is fixed), and deletes then.
  private async eraseSavedCustomer(record: ErasedRecord, now: Date): Promise<boolean> {
    const saved = await this.dataSubjectRepository.findSavedCustomer(record.recordId)
    if (saved) {
      const line = translate(languageOf(saved.language), 'server.chat.SAVED_CUSTOMER_ERASED')
      await this.chatDomainService.addRestaurantSystemLine(saved.partnerId, line, savedCustomerLineId(record.id))
      await this.dataSubjectRepository.deleteSavedCustomer(record.recordId)
    }
    return this.dataRequestRepository.markErased(record.id, now)
  }

  // A delivery under way, or with an open case, waits. One the nightly job erased already still loses the words of its
  // closed cases now, which the nightly job leaves for their own period.
  private async eraseDelivery(record: ErasedRecord, townName: string, now: Date): Promise<boolean> {
    const deliveryId = record.recordId
    const state = await this.dataSubjectRepository.deliveryState(deliveryId)
    if (state === 'WAITING') return false
    if (state !== 'GONE') await this.eraseCaseWordsOf(deliveryId, now)
    // It may have stopped qualifying since (a case opened meanwhile): then it waits for the next run.
    if (state === 'ERASABLE' && !(await this.customerErasureRepository.eraseCustomer(deliveryId, townName, now))) {
      return false
    }
    return this.dataRequestRepository.markErased(record.id, now)
  }

  // What AC-7 would erase later, now: the words of the delivery's closed cases and of its events. A case still open
  // keeps them, and the nightly job erases them once it has closed for the period.
  private async eraseCaseWordsOf(deliveryId: string, now: Date): Promise<void> {
    const texts = this.caseTextErasureRepository
    // The *TextDue rules ask "closed before the cutoff"; a request erases everything closed up to now, this moment too.
    const cutoff = new Date(now.getTime() + 1)
    // The photo first, its key after: a photo no row names would stay for good. A missing photo counts as deleted.
    for (const { id, photoKey } of await texts.findComplaintsDue(cutoff, null, RETENTION_BATCH_SIZE, deliveryId)) {
      if (photoKey !== null) await this.photoStorage.delete(photoKey)
      await texts.eraseComplaint(id, now)
    }
    await texts.eraseReviewRequests(cutoff, now, deliveryId)
    await texts.eraseRemovalRequests(cutoff, now, deliveryId)
    await texts.eraseSplitRequests(cutoff, now, deliveryId)
    await texts.eraseDeliveryIssues(cutoff, now, deliveryId)
    await texts.eraseProductReports(cutoff, now, deliveryId)
    await texts.eraseSosIncidents(cutoff, now, deliveryId)
    // Events are not cases: their notes go whatever their age.
    for (const eventId of await texts.findEventNotesDue(cutoff, null, RETENTION_BATCH_SIZE, deliveryId)) {
      await texts.eraseEventNote(eventId)
    }
  }
}

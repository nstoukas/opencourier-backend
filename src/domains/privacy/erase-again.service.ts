import { Injectable, Logger } from '@nestjs/common'
import { EnumErasedRecordType } from '@prisma/types'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { CaseTextErasureRepository } from 'src/persistence/repositories/case-text-erasure.repository'
import { CustomerErasureRepository } from 'src/persistence/repositories/customer-erasure.repository'
import { ErasedRecordKey } from 'src/persistence/repositories/data-request.repository'
import { DataSubjectRepository } from 'src/persistence/repositories/data-subject.repository'
import { StorageProvider } from 'src/services/storage/models/StorageProvider'
import { errorSummaryForLog } from 'src/utils/errorForLog'
import { eraseCaseWordsOfDelivery } from './delivery-case-words'
import { NOT_ERASED_YET } from './erasable-deliveries'

// What erase again did, by record. `left` are the people the restored copy still shows as members (a rider not
// deactivated, a restaurant not disabled): their erase needs an admin to end the membership again first.
export interface EraseAgainResult {
  erased: number
  // Not in the restored copy at all: nothing to erase.
  gone: number
  left: ErasedRecordKey[]
  failed: ErasedRecordKey[]
}

type Outcome = 'ERASED' | 'GONE' | 'LEFT'

// Spec 0078 (AC-28): erasing again, after a restore, the records on the erased list (erased-list.ts). Every record on
// the list was really erased after the backup was made, so erase again repeats it whatever the restored copy says
// about the delivery (under way, a case still open): the operator's call, 18 December (decision 46.64). It writes no
// request and no action: the restored copy may not hold the request any more. Running it twice changes nothing more.
// Logs types and ids only.
@Injectable()
export class EraseAgainService {
  private readonly logger = new Logger(EraseAgainService.name)

  constructor(
    private readonly dataSubjectRepository: DataSubjectRepository,
    private readonly customerErasureRepository: CustomerErasureRepository,
    private readonly caseTextErasureRepository: CaseTextErasureRepository,
    private readonly configDomainService: ConfigDomainService,
    private readonly photoStorage: StorageProvider
  ) {}

  // One record that fails never stops the others; each is reported by type and id.
  async eraseAgain(records: ErasedRecordKey[], now: Date = new Date()): Promise<EraseAgainResult> {
    const townName = await this.configDomainService.instanceConfig.getTownName()
    const result: EraseAgainResult = { erased: 0, gone: 0, left: [], failed: [] }
    for (const record of records) {
      try {
        const outcome = await this.eraseOne(record, townName, now)
        if (outcome === 'ERASED') result.erased++
        else if (outcome === 'GONE') result.gone++
        else result.left.push(record)
      } catch (error) {
        result.failed.push(record)
        this.logger.error(`Could not erase ${record.recordType} ${record.recordId} again: ${errorSummaryForLog(error)}`)
      }
    }
    return result
  }

  private async eraseOne({ recordType, recordId }: ErasedRecordKey, townName: string, now: Date): Promise<Outcome> {
    switch (recordType) {
      case EnumErasedRecordType.DELIVERY:
        return this.eraseDelivery(recordId, townName, now)
      case EnumErasedRecordType.QUOTE:
        return (await this.dataSubjectRepository.eraseQuote(recordId)) === 'GONE' ? 'GONE' : 'ERASED'
      case EnumErasedRecordType.SAVED_CUSTOMER:
        // The restaurant was told when it really happened, so no chat line this time.
        return (await this.dataSubjectRepository.deleteSavedCustomer(recordId)) ? 'ERASED' : 'GONE'
      case EnumErasedRecordType.COURIER:
        return outcomeOf(await this.dataSubjectRepository.eraseRiderNow(recordId, now, nothingMore))
      case EnumErasedRecordType.PARTNER:
        return outcomeOf(await this.dataSubjectRepository.eraseRestaurantNow(recordId, now, nothingMore))
    }
  }

  private async eraseDelivery(deliveryId: string, townName: string, now: Date): Promise<Outcome> {
    const state = await this.dataSubjectRepository.deliveryState(deliveryId)
    if (state === 'GONE') return 'GONE'
    const texts = this.caseTextErasureRepository
    if (state === 'ERASED') {
      // Erased before the backup was made, so a case opened after that may really still be open: the request's own
      // rule, closed cases only.
      await eraseCaseWordsOfDelivery(texts, this.photoStorage, deliveryId, now, 'CLOSED')
      return 'ERASED'
    }
    await eraseCaseWordsOfDelivery(texts, this.photoStorage, deliveryId, now, 'EVERY')
    if (!(await this.customerErasureRepository.eraseCustomer(deliveryId, townName, now, NOT_ERASED_YET))) {
      throw new Error('the delivery could not be erased')
    }
    return 'ERASED'
  }
}

// A rider still active, or a restaurant still open, in the restored copy.
function outcomeOf(answer: 'MISSING' | 'ACTIVE' | 'OPEN' | object): Outcome {
  if (answer === 'MISSING') return 'GONE'
  if (answer === 'ACTIVE' || answer === 'OPEN') return 'LEFT'
  return 'ERASED'
}

// Erase again records nothing beside the erase itself.
function nothingMore(): Promise<void> {
  return Promise.resolve()
}

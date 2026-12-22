import { EnumErasedRecordType, ErasedRecord } from '@prisma/types'
import { DataRequestRepository } from 'src/persistence/repositories/data-request.repository'
import { DataSubjectRepository } from 'src/persistence/repositories/data-subject.repository'
import { CUSTOMER_RECORD_TYPES } from './requested-erasure'
import { RETENTION_BATCH_SIZE } from './retention-steps'

export interface RequestedErasureDryRun {
  // Records the next run would erase and mark so.
  due: number
  // Deliveries still under way or with an open case: they stay on the list.
  waiting: number
}

// What RequestedErasureService.eraseWaiting would do for every request, changing nothing. A plain function, not a method
// there, because that service also writes to restaurants' chats and deletes photos: a count needs neither.
export async function requestedErasureDryRun(
  dataRequestRepository: DataRequestRepository,
  dataSubjectRepository: DataSubjectRepository
): Promise<RequestedErasureDryRun> {
  const counts: RequestedErasureDryRun = { due: 0, waiting: 0 }
  let afterId: string | null = null
  let batch: ErasedRecord[]
  do {
    batch = await dataRequestRepository.findWaiting(CUSTOMER_RECORD_TYPES, null, afterId, RETENTION_BATCH_SIZE)
    for (const { id, recordType, recordId } of batch) {
      afterId = id
      // Only a delivery can wait. A saved customer or a quote always goes, and one already gone is only marked.
      const waits =
        recordType === EnumErasedRecordType.DELIVERY &&
        (await dataSubjectRepository.deliveryState(recordId)) === 'WAITING'
      if (waits) counts.waiting++
      else counts.due++
    }
  } while (batch.length === RETENTION_BATCH_SIZE)
  return counts
}

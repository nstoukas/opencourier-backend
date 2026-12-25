import { CaseTextErasureRepository } from 'src/persistence/repositories/case-text-erasure.repository'
import { StorageProvider } from 'src/services/storage/models/StorageProvider'
import { RETENTION_BATCH_SIZE } from './retention-steps'

// Which cases of the delivery lose their words. CLOSED: what AC-7 would erase later, now (a request, AC-17). EVERY:
// erase again after a restore, open ones too, because the backup can still show open a case that had closed before
// the real erase (AC-28).
export type CaseWordsScope = 'CLOSED' | 'EVERY'

// Spec 0078 (AC-17, AC-28): the words of one delivery's cases and of its events. The photo of a complaint goes first
// and its key after: a photo no row names would stay for good. A missing photo counts as deleted.
export async function eraseCaseWordsOfDelivery(
  texts: CaseTextErasureRepository,
  photoStorage: StorageProvider,
  deliveryId: string,
  now: Date,
  scope: CaseWordsScope
): Promise<void> {
  // The *TextDue rules ask "closed before the cutoff"; this erases everything closed up to now, this moment too.
  const cutoff = new Date(now.getTime() + 1)
  const complaints =
    scope === 'EVERY'
      ? await texts.findComplaintsOf(deliveryId)
      : await texts.findComplaintsDue(cutoff, null, RETENTION_BATCH_SIZE, deliveryId)
  for (const { id, photoKey } of complaints) {
    if (photoKey !== null) await photoStorage.delete(photoKey)
    await texts.eraseComplaint(id, now)
  }
  if (scope === 'EVERY') {
    await texts.eraseEveryCaseOf(deliveryId, now)
  } else {
    await texts.eraseReviewRequests(cutoff, now, deliveryId)
    await texts.eraseRemovalRequests(cutoff, now, deliveryId)
    await texts.eraseSplitRequests(cutoff, now, deliveryId)
    await texts.eraseDeliveryIssues(cutoff, now, deliveryId)
    await texts.eraseProductReports(cutoff, now, deliveryId)
    await texts.eraseSosIncidents(cutoff, now, deliveryId)
  }
  // Spec 0110: why a charge on this delivery was waived. Not a case either: it goes whatever its age.
  await texts.eraseWaiveReasons(cutoff, deliveryId)
  // Events are not cases: their notes go whatever their age.
  for (const eventId of await texts.findEventNotesDue(cutoff, null, RETENTION_BATCH_SIZE, deliveryId)) {
    await texts.eraseEventNote(eventId)
  }
}

export type TaskName =
  | 'scheduled-orders'
  | 'scheduled-calls'
  | 'cancel-order-payment'
  | 'schedule-force-pickup-fulfillment'
  // Spec 0002: ends one unanswered offer at its deadline, and retries a delivery nobody could take.
  | 'offer-expiry'
  | 'no-courier-retry'
  // Spec 0003: pushes an offer with no deadline again, louder, after 2 minutes unanswered.
  | 'offer-insist'
  // Spec 0005: every day, deletes saved customers unused for savedCustomerRetentionMonths.
  | 'saved-customer-retention'
  // Every minute: start and end dispatch stops whose time came (spec 0014).
  | 'dispatch-stop-tick'
  // Every minute: completes a cancelled job's pay or a restaurant's charge that failed (spec 0015).
  | 'cancellation-award-sweep'
  // Spec 0109: every hour, finishes pay and charges still missing more than a day after they were earned.
  | 'owed-pay-check'
  // Spec 0022: every day, deletes the SOS position points older than sosLocationRetentionDays.
  | 'sos-location-retention'
  // Spec 0034 (chat): every day, deletes chat messages older than chatRetentionDays.
  | 'chat-retention'
  // Spec 0053: every night, deletes address notes no rider upvoted within addressNoteRetentionDays.
  | 'address-note-retention'
  // Spec 0049: every minute, records Offline changes during a booked shift whose break limit has passed.
  | 'shift-offline-sweep'
  // Spec 0061: every minute, ends late offers and offers again waiting orders whose timer was lost.
  | 'waiting-order-sweep'
  // Spec 0078: every night, erases the customer from old deliveries (and, slice by slice, what else expires).
  | 'privacy-retention'

export abstract class TaskBusScheduler {
  abstract scheduleTask<T>(taskName: TaskName, scheduleAt: Date, payload: T): Promise<void>
  abstract cancelPendingTasks<T>(taskName: TaskName, payload: T): Promise<void[]>
}

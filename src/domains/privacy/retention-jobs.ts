// Spec 0078 (AC-12): every job that erases personal data on its own, by the name its runs are recorded under. The
// Privacy page lists exactly these, so a new job is added here too, or a stop of it shows nowhere.
// `as const` keeps the exact texts as the type, so RetentionJob below allows these names only.
export const RETENTION_JOBS = [
  // The four that existed before spec 0078, each on its own schedule.
  'address-note-retention',
  'saved-customer-retention',
  'sos-location-retention',
  'chat-retention',
  // Run by `privacy-retention`, every night at 04:40, in this order.
  'requested-erasure',
  'customer-details-retention',
  'unused-quote-retention',
  'case-text-retention',
  'offer-comparison-retention',
  'old-records-retention',
  'former-people-retention',
  // Spec 0079: messages to restaurants' own systems.
  'partner-webhook-message-retention',
  // Run by the waiting order sweep, every minute: one row, updated in place.
  'live-position-retention',
] as const

export type RetentionJob = (typeof RETENTION_JOBS)[number]

// A job with no success for this long shows a warning (AC-12): one missed night is not one yet, two are.
export const RETENTION_WARNING_HOURS = 48

// Runs older than this are deleted, keeping each job's newest success, or its oldest run when it has none.
export const RETENTION_RUN_KEPT_DAYS = 90

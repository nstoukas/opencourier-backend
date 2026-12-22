// Spec 0079 (AC-14): how long messages to restaurants' own systems are kept, by how they ended. The nightly job and the
// dry run (scripts/privacyRetentionDryRun.ts) both ask here, so they always mean the same messages.
export const WEBHOOK_DELIVERED_KEPT_DAYS = 7
export const WEBHOOK_GIVEN_UP_KEPT_DAYS = 30
const DAY_MS = 24 * 60 * 60 * 1000

export interface WebhookMessageCutoffs {
  deliveredBefore: Date
  givenUpBefore: Date
}

export function webhookMessageCutoffs(now: Date): WebhookMessageCutoffs {
  return {
    deliveredBefore: new Date(now.getTime() - WEBHOOK_DELIVERED_KEPT_DAYS * DAY_MS),
    givenUpBefore: new Date(now.getTime() - WEBHOOK_GIVEN_UP_KEPT_DAYS * DAY_MS),
  }
}

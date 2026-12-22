import {
  WEBHOOK_DELIVERED_KEPT_DAYS,
  WEBHOOK_GIVEN_UP_KEPT_DAYS,
  webhookMessageCutoffs,
} from './webhook-messages-kept'

// Spec 0079 (AC-14): the shared cut-off dates for old webhook messages, used by both the 04:40 job and the dry run.
describe('webhookMessageCutoffs (spec 0079, AC-14)', () => {
  test('keeps delivered messages for 7 days and given-up messages for 30 days', () => {
    expect(WEBHOOK_DELIVERED_KEPT_DAYS).toBe(7)
    expect(WEBHOOK_GIVEN_UP_KEPT_DAYS).toBe(30)
  })

  test('computes both cut-offs from the given clock without mutating it', () => {
    const now = new Date('2026-12-22T02:40:00Z')
    const beforeMs = now.getTime()

    const cutoffs = webhookMessageCutoffs(now)

    expect(cutoffs).toEqual({
      deliveredBefore: new Date('2026-12-15T02:40:00Z'),
      givenUpBefore: new Date('2026-11-22T02:40:00Z'),
    })
    expect(now.getTime()).toBe(beforeMs)
  })

  test('handles year boundaries accurately', () => {
    const now = new Date('2027-01-03T02:40:00Z')

    expect(webhookMessageCutoffs(now)).toEqual({
      deliveredBefore: new Date('2026-12-27T02:40:00Z'),
      givenUpBefore: new Date('2026-12-04T02:40:00Z'),
    })
  })
})

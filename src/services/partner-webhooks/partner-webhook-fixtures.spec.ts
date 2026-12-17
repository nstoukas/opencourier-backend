import { EnumDeliveryEventType, EnumDeliveryStatus, EnumPartnerWebhookStatus, PartnerWebhookMessage } from '@prisma/types'
import { randomBytes } from 'crypto'
import {
  DueLimits,
  DueWebhookMessage,
  NewWebhookMessage,
  PartnerWebhookMessageRepository,
  WebhookOutcome,
} from 'src/persistence/repositories/partner-webhook-message.repository'
import { WebhookSecretService } from './webhook-secret'

// Test fixtures for spec 0079 (row 291), with no test of their own (Jest runs only `*.active.spec.ts`).

// A whole PartnerWebhookMessage row, waiting and due now unless told otherwise.
export function messageRow(overrides: Partial<PartnerWebhookMessage> = {}): PartnerWebhookMessage {
  const now = new Date()
  return {
    id: 'msg-1',
    deliveryId: 'del-1',
    partnerId: 'partner-1',
    sequence: 1,
    eventType: EnumDeliveryEventType.ACCEPTED,
    oldStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
    newStatus: EnumDeliveryStatus.ACCEPTED,
    occurredAt: now,
    status: EnumPartnerWebhookStatus.WAITING,
    tries: 0,
    nextTryAt: now,
    lastTryAt: null,
    lastAnswer: null,
    deliveredAt: null,
    givenUpAt: null,
    resentAt: null,
    resentByUserId: null,
    createdAt: now,
    ...overrides,
  }
}

// A usable key (32 random bytes in base64) and a WebhookSecretService built on it, or on no key at all.
export const makeKey = () => randomBytes(32).toString('base64')
export function secretService(key: string | undefined): WebhookSecretService {
  return new WebhookSecretService({ get: () => key } as never)
}

// The outbox in memory, for driving the sender. It keeps the conditional writes of the real repository (a claim or
// an outcome changes a row only while it is as the caller read it), which is what the sender relies on. Which rows
// are due is simplified here to "waiting and due": the order rule and the caps are the SQL's own work, checked in the
// repository's test, so a test that needs them sets `due` itself.
export class FakeOutbox {
  rows: PartnerWebhookMessage[] = []
  // When set, answers findDue instead of the simple rule.
  due: ((now: Date, limits: DueLimits) => DueWebhookMessage[]) | null = null
  findDueCalls: { now: Date; limits: DueLimits }[] = []
  private nextId = 1

  add(overrides: Partial<PartnerWebhookMessage> = {}): PartnerWebhookMessage {
    const row = messageRow({ id: `msg-${this.nextId++}`, ...overrides })
    this.rows.push(row)
    return row
  }

  get(id: string): PartnerWebhookMessage {
    const row = this.rows.find((r) => r.id === id)
    if (!row) throw new Error(`message ${id} is gone`)
    return row
  }

  repository(): PartnerWebhookMessageRepository {
    return {
      create: async (message: NewWebhookMessage, now: Date) => {
        const highest = Math.max(0, ...this.rows.filter((r) => r.deliveryId === message.deliveryId).map((r) => r.sequence))
        return this.add({ ...message, sequence: highest + 1, nextTryAt: now, createdAt: now })
      },
      findDue: async (now: Date, limits: DueLimits) => {
        this.findDueCalls.push({ now, limits })
        if (this.due) return this.due(now, limits)
        return this.rows
          .filter((r) => r.status === EnumPartnerWebhookStatus.WAITING && r.nextTryAt <= now)
          .sort((a, b) => a.nextTryAt.getTime() - b.nextTryAt.getTime())
          .slice(0, limits.total)
          .map((r) => ({ id: r.id, partnerId: r.partnerId, nextTryAt: r.nextTryAt }))
      },
      claim: async (id: string, nextTryAtRead: Date, claimUntil: Date) => {
        const row = this.rows.find((r) => r.id === id)
        if (!row || row.status !== EnumPartnerWebhookStatus.WAITING || row.nextTryAt.getTime() !== nextTryAtRead.getTime()) {
          return false
        }
        row.nextTryAt = claimUntil
        return true
      },
      findById: async (id: string) => {
        const row = this.rows.find((r) => r.id === id)
        return row ? { ...row } : null
      },
      writeOutcome: async (id: string, claimedUntil: Date, outcome: WebhookOutcome) => {
        const row = this.rows.find((r) => r.id === id)
        if (!row || row.status !== EnumPartnerWebhookStatus.WAITING || row.nextTryAt.getTime() !== claimedUntil.getTime()) {
          return false
        }
        row.lastTryAt = outcome.at
        if (outcome.kind === 'DELIVERED') {
          Object.assign(row, { status: 'DELIVERED', tries: row.tries + 1, lastAnswer: null, deliveredAt: outcome.at })
        } else if (outcome.kind === 'RETRY') {
          Object.assign(row, { tries: outcome.tries, lastAnswer: outcome.lastAnswer, nextTryAt: outcome.nextTryAt })
        } else {
          Object.assign(row, {
            status: 'GIVEN_UP',
            tries: outcome.tries,
            lastAnswer: outcome.lastAnswer,
            givenUpAt: outcome.at,
          })
        }
        return true
      },
    } as unknown as PartnerWebhookMessageRepository
  }
}

// What a post's config looks like to a test.
export type PostCall = [url: string, body: string, config: { headers: Record<string, string>; [key: string]: unknown }]

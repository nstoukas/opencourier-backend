import { HttpService } from '@nestjs/axios'
import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common'
import { PartnerWebhookMessage } from '@prisma/types'
import { isAxiosError } from 'axios'
import { DeliveryRepository } from 'src/persistence/repositories/delivery.repository'
import {
  PartnerWebhookMessageRepository,
  WebhookOutcome,
} from 'src/persistence/repositories/partner-webhook-message.repository'
import { PartnerRepository } from 'src/persistence/repositories/partner.repository'
import {
  ADDRESS_NOT_FOUND,
  CANNOT_SIGN,
  CONNECTION_ERROR,
  CONNECTION_REFUSED,
  INTERNAL_ERROR,
  NO_ADDRESS,
  NO_ANSWER,
  NOT_PUBLIC,
  WEBHOOK_TIMEOUT_MS,
} from 'src/domains/partner/webhook-answer'
import { NOT_PUBLIC_ERROR_CODE, PUBLIC_ONLY_REQUEST, refuseInnerIp } from 'src/domains/partner/webhook-network'
import { PartnerWebhookTarget } from 'src/domains/partner/interfaces/IPartnerRepository'
import { describeError, errorSummaryForLog } from 'src/utils/errorForLog'
import { PartnerWebhookMessageBody } from './events/delivery-status-changed-event-payload'
import { PartnerWebhookPayloadService } from './partner-webhook-payload.service'
import { signatureHeader, WebhookSecretService } from './webhook-secret'

// Spec 0079: operational numbers, not pay or matching ones, so they live here rather than on Instance configuration
// (as JOB_RETRY_OPTIONS does, decision 141.1).
// How often the sender looks for due messages, besides being woken right after each new one.
export const WEBHOOK_TICK_MS = 2000
// How far a run moves a row's next try before posting it: the claim. A crash after it makes the row due again then.
export const WEBHOOK_CLAIM_MS = 60_000
export const WEBHOOK_MAX_TRIES = 5
// The wait after the 1st, 2nd, 3rd and 4th failed try: tries come at about 0 s, 30 s, 2.5 min, 7.5 min and 17.5 min.
export const WEBHOOK_RETRY_GAPS_MS = [30_000, 120_000, 300_000, 600_000] as const
// Posts in flight per run (and so per backend instance); per restaurant; and for a restaurant already failing.
export const WEBHOOK_MAX_IN_FLIGHT = 20
export const WEBHOOK_MAX_PER_RESTAURANT = 5
export const WEBHOOK_MAX_PER_FAILING_RESTAURANT = 1

// Row 387: the time limit and the short reasons live in webhook-answer.ts, which also gives each a code. Passed on from
// here (`export { }` of an imported name) for the callers that read them from this file.
export { WEBHOOK_TIMEOUT_MS, NO_ADDRESS, CANNOT_SIGN, INTERNAL_ERROR, NO_ANSWER }

type TryResult = { kind: 'DELIVERED' } | { kind: 'FAILED'; lastAnswer: string } | { kind: 'NO_ADDRESS' }

// Spec 0079: posts the messages waiting in PartnerWebhookMessage. It runs on a timer inside this process (no queue,
// no Redis), and right after each new message. Every row it posts was claimed first, so two runs, or two backend
// instances, never post the same row at the same moment.
// `implements OnApplicationBootstrap`: Nest calls onApplicationBootstrap once the whole app has started.
@Injectable()
export class PartnerWebhookSenderService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(PartnerWebhookSenderService.name)
  private timer: NodeJS.Timeout | null = null
  private running = false

  constructor(
    private readonly messageRepository: PartnerWebhookMessageRepository,
    private readonly partnerRepository: PartnerRepository,
    private readonly deliveryRepository: DeliveryRepository,
    private readonly payloadService: PartnerWebhookPayloadService,
    private readonly secretService: WebhookSecretService,
    private readonly httpService: HttpService
  ) {}

  // Not in Jest runs (Jest sets NODE_ENV to 'test'): a test calls run() itself, or start() when it wants the timer.
  onApplicationBootstrap(): void {
    if (process.env.NODE_ENV !== 'test') this.start()
  }

  onModuleDestroy(): void {
    this.stop()
  }

  start(): void {
    if (this.timer) return
    this.timer = setInterval(() => void this.run(), WEBHOOK_TICK_MS)
    // `unref`: the timer alone never keeps the process alive.
    this.timer.unref()
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  // Called right after a new message is written, never awaited by the caller (AC-1). A wake during a run returns at
  // once; that run, or the next tick, takes the new row.
  wake(): void {
    void this.run()
  }

  // One run: the due rows, claimed, posted in parallel, each outcome written. Never throws: it is called by a timer
  // and by wake(), and a failure is logged and tried again at the next tick.
  async run(): Promise<void> {
    if (this.running) return
    this.running = true
    try {
      const readAt = new Date()
      const due = await this.messageRepository.findDue(readAt, {
        total: WEBHOOK_MAX_IN_FLIGHT,
        perRestaurant: WEBHOOK_MAX_PER_RESTAURANT,
        perFailingRestaurant: WEBHOOK_MAX_PER_FAILING_RESTAURANT,
      })
      const claimedUntil = new Date(readAt.getTime() + WEBHOOK_CLAIM_MS)
      const claimed: string[] = []
      for (const row of due) {
        if (await this.messageRepository.claim(row.id, row.nextTryAt, claimedUntil)) claimed.push(row.id)
      }
      // `allSettled` waits for every try, whatever each one does; tryOne catches its own errors anyway.
      await Promise.allSettled(claimed.map((id) => this.tryOne(id, claimedUntil)))
    } catch (error) {
      this.logger.error(`Could not send the waiting webhook messages: ${errorSummaryForLog(error)}`)
    } finally {
      this.running = false
    }
  }

  private async tryOne(id: string, claimedUntil: Date): Promise<void> {
    try {
      const row = await this.messageRepository.findById(id)
      if (!row) return

      let result: TryResult
      try {
        result = await this.post(row)
      } catch (error) {
        // AC-5: building the body failed (the delivery read, the partner answer). Counted as a failed try, so it can
        // never hold the order's later messages for ever.
        // The name and code only: this is the one place that handles the customer's name and phone (row 291 review).
        this.logger.error(`Webhook message ${row.id} could not be built: ${describeError(error)}`)
        result = { kind: 'FAILED', lastAnswer: INTERNAL_ERROR }
      }

      const outcome = outcomeOf(row, result, new Date())
      const written = await this.messageRepository.writeOutcome(row.id, claimedUntil, outcome)
      if (written) this.logOutcome(row, outcome)
    } catch (error) {
      // The outcome could not be written: the claim stands, and the row is tried again once it runs out.
      this.logger.error(`Webhook message ${id}: ${errorSummaryForLog(error)}`)
    }
  }

  // One post. Throws only when the body can't be built; every answer of the server is a result.
  private async post(row: PartnerWebhookMessage): Promise<TryResult> {
    const target = await this.partnerRepository.findWebhookTarget(row.partnerId)
    // AC-6: removed, or erased (spec 0078 nulls the address).
    if (!target?.webhookUrl) return { kind: 'NO_ADDRESS' }

    const now = new Date()
    const secrets = this.signingSecrets(target, now)
    // AC-9: a restaurant that has a secret never gets an unsigned message.
    if (secrets === null) return { kind: 'FAILED', lastAnswer: CANNOT_SIGN }

    // Serialized once: this exact text is both signed and sent (AC-7).
    const body = JSON.stringify(await this.messageBody(row))
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'User-Agent': 'OpenCourier-Webhooks/1',
      'X-OpenCourier-Message-Id': row.id,
    }
    if (secrets.length > 0) {
      headers['X-OpenCourier-Signature'] = signatureHeader(Math.floor(now.getTime() / 1000), body, secrets)
    }
    return this.send(target.webhookUrl, body, headers)
  }

  // The secrets to sign with: none for a restaurant without one, the current one, plus the previous one while it
  // still signs. Null when the current one can't be read (no usable key, or it does not decrypt).
  private signingSecrets(target: PartnerWebhookTarget, now: Date): string[] | null {
    if (!target.webhookSecretEncrypted) return []
    const current = this.secretService.decrypt(target.webhookSecretEncrypted)
    if (!current) return null
    const previousSigns =
      target.webhookPreviousSecretEncrypted !== null &&
      target.webhookPreviousSecretUntil !== null &&
      target.webhookPreviousSecretUntil > now
    // A previous secret that no longer decrypts is left out; the current one still signs.
    const previous = previousSigns ? this.secretService.decrypt(target.webhookPreviousSecretEncrypted ?? '') : null
    return previous ? [current, previous] : [current]
  }

  // Row 288's body, built now (AC-4), with what lets a restaurant sort the messages and drop a duplicate.
  private async messageBody(row: PartnerWebhookMessage): Promise<PartnerWebhookMessageBody> {
    const delivery = await this.deliveryRepository.findByIdOrThrow(row.deliveryId)
    const payload = await this.payloadService.buildPayload(row, delivery, row.partnerId)
    return { ...payload, messageId: row.id, sequence: row.sequence, occurredAt: row.occurredAt.toISOString() }
  }

  private async send(url: string, body: string, headers: Record<string, string>): Promise<TryResult> {
    // Row 412: in production nothing is posted into the server's own network, whatever the name leads to by now. Elsewhere
    // a test receiver on localhost keeps working.
    const publicOnly = process.env.NODE_ENV === 'production'
    try {
      if (publicOnly) refuseInnerIp(url)
      const response = await this.httpService.axiosRef.post(url, body, {
        headers,
        // A redirect is never followed (it could bounce a customer's details to another host) and counts as failed.
        maxRedirects: 0,
        // Every status is an answer to read, not an error to throw.
        validateStatus: () => true,
        // An AbortSignal is a stop button handed to the request; this one presses itself after the time given. It
        // covers the whole post; axios's own `timeout` would wait for ever on a server that keeps sending a little.
        signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
        // Only the status is used, so the answer's body is never read: it arrives as a stream, closed at once below.
        // A server sending a huge answer then costs the backend nothing (row 291 review).
        responseType: 'stream',
        // `...` copies the settings in, or nothing at all outside production.
        ...(publicOnly ? PUBLIC_ONLY_REQUEST : {}),
      })
      // `?.`: a stream has destroy(); the call is skipped when there is no body object at all.
      response.data?.destroy?.()
      if (response.status >= 200 && response.status < 300) return { kind: 'DELIVERED' }
      const kind = response.status >= 300 && response.status < 400 ? 'redirect' : 'HTTP'
      return { kind: 'FAILED', lastAnswer: `${kind} ${response.status}` }
    } catch (error) {
      return { kind: 'FAILED', lastAnswer: connectionFailure(error) }
    }
  }

  // Ids, statuses and the short reason only (AC-17): the body carries the customer's name and phone.
  private logOutcome(row: PartnerWebhookMessage, outcome: WebhookOutcome): void {
    const which = `Webhook message ${row.id} (delivery ${row.deliveryId}, partner ${row.partnerId}, #${row.sequence})`
    if (outcome.kind === 'DELIVERED') this.logger.log(`${which} delivered`)
    else if (outcome.kind === 'RETRY') this.logger.log(`${which} failed (${outcome.lastAnswer}), try ${outcome.tries}`)
    else this.logger.warn(`${which} given up after ${outcome.tries} tries: ${outcome.lastAnswer}`)
  }
}

// AC-5, AC-6: what a try's result does to the row.
export function outcomeOf(row: Pick<PartnerWebhookMessage, 'tries'>, result: TryResult, at: Date): WebhookOutcome {
  if (result.kind === 'DELIVERED') return { kind: 'DELIVERED', at }
  // Nothing was posted, so no try is counted.
  if (result.kind === 'NO_ADDRESS') return { kind: 'GIVEN_UP', at, tries: row.tries, lastAnswer: NO_ADDRESS }
  const tries = row.tries + 1
  if (tries >= WEBHOOK_MAX_TRIES) return { kind: 'GIVEN_UP', at, tries, lastAnswer: result.lastAnswer }
  // `?? 600_000`: only matters if the tries were ever raised above the gaps listed (the last gap again).
  const gap = WEBHOOK_RETRY_GAPS_MS[tries - 1] ?? 600_000
  return { kind: 'RETRY', at, tries, lastAnswer: result.lastAnswer, nextTryAt: new Date(at.getTime() + gap) }
}

// A post that got no HTTP answer: the time ran out, or the connection failed. Named by its code, never its message.
function connectionFailure(error: unknown): string {
  const code = isAxiosError(error) ? error.code : (error as { code?: string } | null)?.code
  if (code === 'ERR_CANCELED' || (error instanceof Error && error.name === 'TimeoutError')) return NO_ANSWER
  if (code === 'ECONNREFUSED') return CONNECTION_REFUSED
  if (code === 'ENOTFOUND') return ADDRESS_NOT_FOUND
  if (code === NOT_PUBLIC_ERROR_CODE) return NOT_PUBLIC
  return CONNECTION_ERROR
}

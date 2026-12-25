import { ConflictException, Injectable, Logger, ServiceUnavailableException, UnprocessableEntityException } from '@nestjs/common'
import { PartnerWebhookMessage } from '@prisma/types'
import { PartnerEntity } from 'src/domains/partner/entities/partner.entity'
import { IPartnerUpdate, PartnerWebhookTarget } from 'src/domains/partner/interfaces/IPartnerRepository'
import { RESTAURANT_ERASED_SENTENCE } from 'src/domains/partner/partner-availability'
import { checkWebhookAddress, WEBHOOK_SENTENCES } from 'src/domains/partner/webhook-address'
import { leadsInside } from 'src/domains/partner/webhook-network'
import * as errors from 'src/errors'
import { PartnerWebhookMessageRepository } from 'src/persistence/repositories/partner-webhook-message.repository'
import { PartnerRepository } from 'src/persistence/repositories/partner.repository'
import { PartnerWebhookSenderService } from 'src/services/partner-webhooks/partner-webhook-sender.service'
import {
  makeWebhookSecret,
  PREVIOUS_SECRET_VALID_MS,
  WebhookSecretService,
} from 'src/services/partner-webhooks/webhook-secret'

// AC-11: how far back the restaurant page lists given up messages, and how many at most.
export const GIVEN_UP_SHOWN_DAYS = 7
export const GIVEN_UP_SHOWN_MAX = 100
// How often a new secret is tried when another change lands in the same moment.
const NEW_SECRET_ATTEMPTS = 3

// The address part of an admin's restaurant edit: what to write, and the secret made, if any (shown once).
export interface WebhookAddressUpdate {
  data: IPartnerUpdate
  newWebhookSecret: string | null
  // What to log once the write has happened (ids only); see logSaved.
  logLines: string[]
}

// Spec 0079: an admin's side of a restaurant's webhook: its address and signing secret, its messages, Send again.
// Logs carry ids only, never an address (it may hold a token) or a secret (AC-17).
@Injectable()
export class PartnerWebhookAdminService {
  private readonly logger = new Logger(PartnerWebhookAdminService.name)

  constructor(
    private readonly partnerRepository: PartnerRepository,
    private readonly messageRepository: PartnerWebhookMessageRepository,
    private readonly secretService: WebhookSecretService,
    private readonly sender: PartnerWebhookSenderService
  ) {}

  // AC-8, AC-10: a new address is checked; one saved on a restaurant without a secret gets one when the key is
  // usable (AC-9: else none, and the page says signing is unavailable); a changed address keeps the secret; no
  // address clears all four secret columns, so the next one gets a fresh secret.
  addressUpdate(partner: PartnerEntity, input: string | null, adminUserId: string, now: Date): WebhookAddressUpdate {
    const check = checkWebhookAddress(input, process.env.NODE_ENV === 'production')
    if (!check.ok) throw new UnprocessableEntityException(check.sentence)

    const data: IPartnerUpdate = { webhookUrl: check.address }
    let newWebhookSecret: string | null = null
    if (check.address === null) {
      data.webhookSecretEncrypted = null
      data.webhookSecretCreatedAt = null
      data.webhookPreviousSecretEncrypted = null
      data.webhookPreviousSecretUntil = null
    } else if (!partner.webhookSecretCreatedAt && this.secretService.isUsable()) {
      newWebhookSecret = makeWebhookSecret()
      data.webhookSecretEncrypted = this.secretService.encrypt(newWebhookSecret)
      data.webhookSecretCreatedAt = now
      data.webhookPreviousSecretEncrypted = null
      data.webhookPreviousSecretUntil = null
    }

    // Logged by the caller after the save (logSaved), so a refused or failed write never leaves a log line saying
    // it happened (row 291 review).
    const logLines: string[] = []
    if (check.address !== partner.webhookUrl) {
      logLines.push(
        check.address === null
          ? `Admin ${adminUserId} removed the webhook address of partner ${partner.id}`
          : `Admin ${adminUserId} set a new webhook address for partner ${partner.id}`
      )
    }
    if (newWebhookSecret) logLines.push(`Admin ${adminUserId} made a webhook secret for partner ${partner.id}`)
    return { data, newWebhookSecret, logLines }
  }

  // Row 412: in production an address that leads into the server's own network is refused. Apart from addressUpdate
  // because asking where a name leads (DNS) has to be awaited. Call it with the address addressUpdate accepted.
  async refuseInnerAddress(address: string): Promise<void> {
    if (process.env.NODE_ENV !== 'production') return
    if (await leadsInside(address)) throw new UnprocessableEntityException(WEBHOOK_SENTENCES.addressNotPublic)
  }

  // The lines addressUpdate prepared, once the restaurant's row is written.
  logSaved(update: WebhookAddressUpdate): void {
    for (const line of update.logLines) this.logger.log(line)
  }

  // AC-8: a new secret, shown once; the one it replaces still signs for 24 hours. A previous one still inside its
  // 24 hours is overwritten, so the oldest stops at once.
  async makeSecret(
    partnerId: string,
    adminUserId: string,
    now: Date
  ): Promise<{ secret: string; createdAt: Date; previousValidUntil: Date | null }> {
    // The write takes nothing when the restaurant changed since it was read: erased, its address removed, or another
    // admin's new secret in the same moment. It is then read again, which gives the reason, or a new try: the other
    // admin's secret becomes the previous one, so both secrets shown really sign.
    for (let attempt = 1; attempt <= NEW_SECRET_ATTEMPTS; attempt++) {
      const target = await this.targetForNewSecret(partnerId)
      if (!this.secretService.isUsable()) throw new ServiceUnavailableException(WEBHOOK_SENTENCES.signingUnavailable)

      const secret = makeWebhookSecret()
      const replaced = target.webhookSecretEncrypted
      const previousValidUntil = replaced ? new Date(now.getTime() + PREVIOUS_SECRET_VALID_MS) : null
      const saved = await this.partnerRepository.saveNewWebhookSecret(partnerId, {
        webhookSecretEncrypted: this.secretService.encrypt(secret),
        webhookSecretCreatedAt: now,
        webhookPreviousSecretEncrypted: replaced,
        webhookPreviousSecretUntil: previousValidUntil,
      })
      if (saved) {
        this.logger.log(
          replaced
            ? `Admin ${adminUserId} replaced the webhook secret of partner ${partnerId}`
            : `Admin ${adminUserId} made a webhook secret for partner ${partnerId}`
        )
        return { secret, createdAt: now, previousValidUntil }
      }
    }
    // Changed under every try, which takes several admins pressing at once.
    throw new ConflictException('The webhook secret was changed at the same moment. Try again.')
  }

  // The restaurant a new secret may be made for, or the reason there is none.
  private async targetForNewSecret(partnerId: string): Promise<PartnerWebhookTarget> {
    const target = await this.partnerRepository.findWebhookTarget(partnerId)
    if (!target) throw new errors.NotFoundException('Partner not found')
    // Row 296's rule: nothing new is written on a restaurant whose name was erased. Before the address, which the erase
    // took too, so the admin reads the real reason.
    if (target.personalErasedAt) throw new ConflictException(RESTAURANT_ERASED_SENTENCE)
    if (!target.webhookUrl) throw new UnprocessableEntityException(WEBHOOK_SENTENCES.addressMissing)
    return target
  }

  // AC-11.
  async messagesOf(partnerId: string, now: Date) {
    await this.partnerRepository.findByIdOrThrow(partnerId)
    const since = new Date(now.getTime() - GIVEN_UP_SHOWN_DAYS * 24 * 60 * 60 * 1000)
    return this.messageRepository.summaryForPartner(partnerId, since, GIVEN_UP_SHOWN_MAX)
  }

  // AC-13: only a given up message of this restaurant. The sender is woken, not awaited.
  async resend(partnerId: string, messageId: string, adminUserId: string, now: Date): Promise<PartnerWebhookMessage> {
    const message = await this.messageRepository.findById(messageId)
    if (!message || message.partnerId !== partnerId) throw new errors.NotFoundException(WEBHOOK_SENTENCES.messageNotFound)
    const resent = await this.messageRepository.resend(messageId, partnerId, adminUserId, now)
    if (!resent) throw new ConflictException(WEBHOOK_SENTENCES.messageNotGivenUp)
    this.logger.log(`Admin ${adminUserId} sent webhook message ${messageId} of partner ${partnerId} again`)
    // Read before the wake, which could finish the message first; the answer should show it waiting. (The sender's own
    // timer can still get there in between; then the answer shows how it ended, which is as true.)
    const updated = await this.messageRepository.findById(messageId)
    this.sender.wake()
    if (!updated) throw new errors.NotFoundException(WEBHOOK_SENTENCES.messageNotFound)
    return updated
  }

  // AC-12: the caller has checked the delivery exists.
  async messagesOfDelivery(deliveryId: string): Promise<PartnerWebhookMessage[]> {
    return this.messageRepository.findForDelivery(deliveryId)
  }
}

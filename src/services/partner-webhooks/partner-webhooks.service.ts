import { Injectable } from '@nestjs/common'
import { EnumDeliveryEventType, EnumDeliveryStatus } from '@prisma/types'
import { PartnerWebhookMessageRepository } from 'src/persistence/repositories/partner-webhook-message.repository'
import { PartnerRepository } from 'src/persistence/repositories/partner.repository'
import { PartnerWebhookSenderService } from './partner-webhook-sender.service'

export interface WebhookStatusChange {
  deliveryId: string
  partnerId: string
  eventType: EnumDeliveryEventType
  oldStatus: EnumDeliveryStatus
  newStatus: EnumDeliveryStatus
  // When the step happened: a rider's late tap carries it (spec 0009); otherwise now.
  occurredAt?: Date
}

// Spec 0079: a status change for a restaurant's own system. The rider's step only writes a row here and goes on
// (AC-1); PartnerWebhookSenderService posts it later, in order, signed, tried again when it fails.
@Injectable()
export class PartnerWebhookService {
  constructor(
    private readonly partnerRepository: PartnerRepository,
    private readonly messageRepository: PartnerWebhookMessageRepository,
    private readonly sender: PartnerWebhookSenderService
  ) {}

  // AC-2: a row only while the restaurant has an address; earlier events are never sent once one is added. The
  // sender is woken but not awaited, so the caller waits for one read and one insert, never for a network call.
  async recordStatusChange(change: WebhookStatusChange): Promise<void> {
    const target = await this.partnerRepository.findWebhookTarget(change.partnerId)
    if (!target?.webhookUrl) return

    const now = new Date()
    await this.messageRepository.create(
      {
        deliveryId: change.deliveryId,
        partnerId: change.partnerId,
        eventType: change.eventType,
        oldStatus: change.oldStatus,
        newStatus: change.newStatus,
        occurredAt: change.occurredAt ?? now,
      },
      now
    )
    this.sender.wake()
  }
}

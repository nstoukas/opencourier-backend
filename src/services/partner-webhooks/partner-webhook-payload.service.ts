import { Injectable } from '@nestjs/common'
import { EnumDeliveryEventType, EnumDeliveryStatus } from '@prisma/types'
import { instanceToPlain } from 'class-transformer'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { CourierDomainService } from 'src/domains/courier/courier.domain.service'
import { DeliveryEntity } from 'src/domains/delivery/entities/delivery.entity'
import { LocationDomainService } from 'src/domains/location/location.domain.service'
import { DeliveryQuoteRepository } from 'src/persistence/repositories/delivery-quote.repository'
import { DeliveryEventRepository } from 'src/persistence/repositories/delivery-event.repository'
import { PartnerChargeRepository } from 'src/persistence/repositories/partner-charge.repository'
import { SplitRequestRepository } from 'src/persistence/repositories/split-request.repository'
import { DeliveryPartnerDto } from 'src/rest-api/delivery/partner/dtos/delivery.partner.dto'
import {
  partnerDeliveryAnswer,
  readPartnerDeliveryRelations,
} from 'src/rest-api/delivery/partner/partner-delivery-answer'
import { isInPartnerHistory } from 'src/rest-api/delivery/partner/partner-history'
import { PartnerWebhookEventType } from './enums/partner-webhook-event-type.enum'
import {
  DeliveryStatusChangedEventPayload,
  PartnerWebhookDelivery,
} from './events/delivery-status-changed-event-payload'

// Spec 0079: the event a message announces, as its row stores it (copied from the event, not a link to its row).
export interface WebhookEventFields {
  eventType: EnumDeliveryEventType
  oldStatus: EnumDeliveryStatus
  newStatus: EnumDeliveryStatus
}

// Row 288: what leaves the co-op. Built when the message is sent (spec 0079), so the waiting row holds no customer
// data; the order part is therefore the order as it is now, while the event part is the one the message announces.
@Injectable()
export class PartnerWebhookPayloadService {
  constructor(
    private readonly locationDomainService: LocationDomainService,
    private readonly courierDomainService: CourierDomainService,
    private readonly configDomainService: ConfigDomainService,
    private readonly splitRequestRepository: SplitRequestRepository,
    private readonly partnerChargeRepository: PartnerChargeRepository,
    private readonly deliveryEventRepository: DeliveryEventRepository,
    // Spec 0112: optional only for the tests that build this service by hand; Nest always injects it.
    private readonly deliveryQuoteRepository?: DeliveryQuoteRepository
  ) {}

  // The delivery and the rider are the partner API's own answer (GET /deliveries/:id), so a restaurant's system
  // learns nothing the restaurant cannot already read.
  async buildPayload(
    event: WebhookEventFields,
    delivery: DeliveryEntity,
    partnerId: string
  ): Promise<DeliveryStatusChangedEventPayload> {
    const answer = await this.partnerApiAnswer(delivery, partnerId)

    return {
      eventType: PartnerWebhookEventType.DELIVERY_STATUS_CHANGED,
      event: event.eventType,
      deliveryId: delivery.id,
      partnerId,
      oldStatus: event.oldStatus,
      newStatus: event.newStatus,
      delivery: answer && withoutErasedBlanks(answer),
      courier: answer?.courier ?? null,
    }
  }

  // Null for an ended order past the restaurant's history period: the partner API answers 404 for it (spec 0017).
  private async partnerApiAnswer(delivery: DeliveryEntity, partnerId: string): Promise<DeliveryPartnerDto | null> {
    const historyDays = await this.configDomainService.instanceConfig.getRestaurantHistoryDays()
    if (!isInPartnerHistory(delivery, historyDays, new Date())) return null

    const order = await readPartnerDeliveryRelations(delivery, this.locationDomainService, this.courierDomainService)
    const answer = await partnerDeliveryAnswer(
      order,
      partnerId,
      this.splitRequestRepository,
      this.partnerChargeRepository,
      this.deliveryEventRepository,
      this.deliveryQuoteRepository
    )
    // `instanceToPlain` is the last step of every API answer (ClassSerializerInterceptor in main.ts): it drops what a
    // DTO hides with @Exclude(). The webhook takes the same step, so a field hidden there is hidden here too.
    return instanceToPlain(answer) as DeliveryPartnerDto
  }
}

// An erased customer's name and phone are stored as '' (spec 0078), which another system would save as a real name.
// Null says "none"; `customerErasedAt`, in the same answer, says why. Every other erased field is already null.
function withoutErasedBlanks(answer: DeliveryPartnerDto): PartnerWebhookDelivery {
  if (!answer.customerErasedAt) return answer
  return { ...answer, dropoff: { ...answer.dropoff, dropoffName: null, dropoffPhoneNumber: null } }
}

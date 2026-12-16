import { Injectable, Logger } from '@nestjs/common'
import { DeliveryStatusUpdateEvent } from 'src/shared-types/index'
import { PartnerWebhookEventType } from './enums/partner-webhook-event-type.enum'
import {
  DeliveryStatusChangedEventPayload,
  PartnerWebhookDelivery,
} from './events/delivery-status-changed-event-payload'
import { HttpService } from '@nestjs/axios'
import { AxiosResponse } from 'axios'
import { instanceToPlain } from 'class-transformer'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { CourierDomainService } from 'src/domains/courier/courier.domain.service'
import { DeliveryEntity } from 'src/domains/delivery/entities/delivery.entity'
import { LocationDomainService } from 'src/domains/location/location.domain.service'
import { DeliveryRepository } from 'src/persistence/repositories/delivery.repository'
import { PartnerChargeRepository } from 'src/persistence/repositories/partner-charge.repository'
import { PartnerRepository } from 'src/persistence/repositories/partner.repository'
import { SplitRequestRepository } from 'src/persistence/repositories/split-request.repository'
import { DeliveryPartnerDto } from 'src/rest-api/delivery/partner/dtos/delivery.partner.dto'
import {
  partnerDeliveryAnswer,
  readPartnerDeliveryRelations,
} from 'src/rest-api/delivery/partner/partner-delivery-answer'
import { isInPartnerHistory } from 'src/rest-api/delivery/partner/partner-history'

// Row 288 review: how long a restaurant's system may keep us waiting. The rider's own step (an accept, a drop off, a
// decline) waits for this post, so without a limit a server that never answers would freeze the rider's app.
export const WEBHOOK_TIMEOUT_MS = 5000

@Injectable()
export class PartnerWebhookService {
  private readonly logger = new Logger(PartnerWebhookService.name)
  constructor(
    private readonly partnerRepository: PartnerRepository,
    private readonly deliveryRepository: DeliveryRepository,
    private readonly httpService: HttpService,
    private readonly locationDomainService: LocationDomainService,
    private readonly courierDomainService: CourierDomainService,
    private readonly configDomainService: ConfigDomainService,
    private readonly splitRequestRepository: SplitRequestRepository,
    private readonly partnerChargeRepository: PartnerChargeRepository
  ) {}

  async sendDeliveryUpdatePartnerWebhook(event: DeliveryStatusUpdateEvent) {
    const delivery = await this.deliveryRepository.findByIdOrThrow(event.deliveryId)
    if (!delivery.partnerId) {
      this.logger.error(`Delivery ${delivery.id} has no partner`)
      return
    }

    const partner = await this.partnerRepository.findById(delivery.partnerId)

    if (!partner) {
      this.logger.error(`Partner ${delivery.partnerId} not found for delivery ${delivery.id}`)
      return
    }

    if (!partner.webhookUrl) {
      this.logger.error(`Partner ${partner.id} has no webhook URL`)
      return
    }

    const webhookPayload = await this.buildPayload(event, delivery, partner.id)

    // Send webhook request to partner. Logged by ids and statuses only: the payload carries the customer's
    // name, phone, floor and doorbell (spec 0016, AC-12; the rest of the logs are row 95).
    console.log(
      `Sending webhook to partner ${partner.id}: delivery ${delivery.id} ${event.oldStatus} -> ${event.status}`
    )

    const response: AxiosResponse = await this.httpService.axiosRef.post(partner.webhookUrl, webhookPayload, {
      // An AbortSignal is a stop button handed to the request; this one presses itself after the time given. It covers
      // the whole post; axios's own `timeout` would wait for ever on a server that keeps sending a little.
      signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
    })

    console.log(`Webhook to partner ${partner.id} answered ${response.status}`)
  }

  // Row 288: what leaves the co-op. The delivery and the rider are the partner API's own answer (GET
  // /deliveries/:id), so a restaurant's system learns nothing the restaurant cannot already read.
  async buildPayload(
    event: DeliveryStatusUpdateEvent,
    delivery: DeliveryEntity,
    partnerId: string
  ): Promise<DeliveryStatusChangedEventPayload> {
    const answer = await this.partnerApiAnswer(delivery, partnerId)

    return {
      eventType: PartnerWebhookEventType.DELIVERY_STATUS_CHANGED,
      event: event.event.type,
      deliveryId: delivery.id,
      partnerId,
      oldStatus: event.oldStatus,
      newStatus: event.status,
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
      this.partnerChargeRepository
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

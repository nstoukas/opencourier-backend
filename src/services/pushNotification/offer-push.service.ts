import { Injectable, Logger } from '@nestjs/common'
import { EnumDeliveryStatus } from '@prisma/types'
import { CHAT_PUSH_TTL_SECONDS, OFFER_INSIST_AFTER_SECONDS, PUSH_DEFAULT_TTL_SECONDS } from '../../constants'
import { BullMQService } from 'src/integrations/bullMQ/bullMQ.service'
import { CourierDeviceRepository } from 'src/persistence/repositories/courier-device.repository'
import { DeliveryRepository } from 'src/persistence/repositories/delivery.repository'
import {
  DispatchStopNoticeMessage, CourierStatusChangedMessage,
  FoodOutcomeByDispatchMessage,
  JobAcceptedByDispatchMessage,
  JobEditedMessage,
  JobFinishedByDispatchMessage,
  JobReadyUpdatedMessage,
  NotificationEventType,
  OfferEndedMessage,
  RemovalRequestDecidedMessage,
  SplitRequestDecidedMessage,
} from 'src/shared-types/notification'
import {
  OFFER_CARD_PAYLOAD_KEYS,
  OFFER_ENDED_PUSH_KEYS,
  OfferEndedPushKey,
  buildOfferCardPayload,
} from 'src/domains/delivery/offer-card-payload'
import { OfferTrip, UNKNOWN_OFFER_TRIP, offerTripFor } from 'src/domains/delivery/offer-trip'
import { AddOnOfferState, addOnJobIdOf, isAddOnOffer, isCarryingFood } from 'src/domains/delivery/add-on'
import { CourierRepository } from 'src/persistence/repositories/courier.repository'
import { OsrmRoutingService } from 'src/services/osrm/osrm-routing.service'
import { TaskBusService } from '../taskBus/taskBus.service'
import { PushNotificationService, PushSendResult } from './pushNotification.service'
import { errorSummaryForLog } from 'src/utils/errorForLog'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { DEFAULT_LANGUAGE, Language } from 'src/localization/translate'

// The payload of an offer-insist job names the exact offer it was set for, like an offer-expiry job,
// so a job left over from an offer that was answered, moved or ended finds nothing to re-send.
interface OfferInsistJobPayload {
  deliveryId: string
  courierId: string
  offeredAt: string // ISO time; jobs are stored as JSON, which has no Date
}

// The longest an offer alert waits for the co-op's routing before it goes with unknown trip figures
// (decision 100.1). Routing answers in milliseconds from its cache; this only bounds a hung server, so
// a locked phone hears of an offer at most this much later, never the full OSRM timeout.
export const OFFER_PUSH_TRIP_BUDGET_MS = 1500

// Job ids use '-', never ':' (BullMQ refuses ':' in custom ids).
const offerInsistJobId = (deliveryId: string, offeredAt: Date) => `offer-insist-${deliveryId}-${offeredAt.getTime()}`

// The push half of telling a rider about an offer (spec 0003). DeliveryEventService sends the socket
// message first and then calls newOffer() or offerEnded() here, at every place an offer goes out or
// ends, so a locked phone hears the same news the open app does.
//
// Push never decides anything. Offers are made, ended and recorded (OFFERED, OFFER_EXPIRED) exactly
// as without it; losing a push loses only the alert. So:
// - newOffer() and offerEnded() start the work and return at once; nothing waits for Google (AC-2).
// - Failures are logged by delivery id and FCM error code, never by rider.
// - Nothing is stored about a push being sent, delivered, opened or answered (AC-13, value 5). The
//   only writes are deleting tokens FCM reports dead, and the one insist timer below.
// - With push off (no service account, AC-11) both return before reading anything.
// Spec 0055 (decision 182.5): how long the push that dispatch finished a job waits for a phone that is off. The push that
// dispatch recorded cancelled food waits as long (spec 0081).
export const JOB_FINISHED_PUSH_TTL_SECONDS = 24 * 60 * 60

@Injectable()
export class OfferPushService {
  private readonly logger = new Logger(OfferPushService.name)

  constructor(
    private readonly pushNotificationService: PushNotificationService,
    private readonly courierDeviceRepository: CourierDeviceRepository,
    private readonly deliveryRepository: DeliveryRepository,
    private readonly bullMQService: BullMQService,
    private readonly taskBusService: TaskBusService,
    private readonly courierRepository: CourierRepository,
    private readonly osrmRoutingService: OsrmRoutingService,
    // Spec 0072: the town name shown when the drop off point has no neighbourhood. Optional only so tests that build
    // this service by hand keep compiling; Nest always injects it (ConfigDomainModule).
    private readonly configDomainService?: ConfigDomainService
  ) {
    // When the insist job comes due, BullMQProcessor hands it to the task bus by name, which calls
    // this handler. The arrow function keeps `this` pointing at this service.
    this.taskBusService.registerTaskHandler<OfferInsistJobPayload>('offer-insist', (payload) =>
      this.handleOfferInsistJob(payload)
    )
  }

  // A new offer went out to this rider (automatic, admin or reassignment). Fire and forget.
  newOffer(courierId: string, deliveryId: string): void {
    if (!this.pushNotificationService.isEnabled()) return
    // `void` marks the promise as deliberately not awaited; sendNewOffer never throws, and the
    // catch is only a last net so a surprise can never become an unhandled rejection.
    void this.sendNewOffer(courierId, deliveryId, false).catch((error) =>
      this.logger.error(`Offer push for delivery ${deliveryId} failed: ${errorSummaryForLog(error)}`)
    )
  }

  // An offer this rider held ended on the server (expired, rider offline, moved). Cancels the alert
  // and stops the ring on every phone of theirs (AC-6). Fire and forget.
  offerEnded(courierId: string, message: OfferEndedMessage): void {
    if (!this.pushNotificationService.isEnabled()) return
    void this.sendOfferEnded(courierId, message).catch((error) =>
      this.logger.error(`Offer ended push for delivery ${message.deliveryId} failed: ${errorSummaryForLog(error)}`)
    )
  }

  // A job this rider held was cancelled (spec 0015). Only the delivery id travels, and that the rider left it themselves
  // (row 377): the app reads the rest from its own route. Fire and forget, never throws.
  jobCancelled(courierId: string, deliveryId: string, leftSplit = false): void {
    if (!this.pushNotificationService.isEnabled()) return
    void this.sendJobCancelled(courierId, deliveryId, leftSplit).catch((error) =>
      this.logger.error(`Job cancelled push for delivery ${deliveryId} failed: ${errorSummaryForLog(error)}`)
    )
  }

  // Spec 0070 (AC-1, AC-9): a job this rider held was taken away. Ids and a kind code only (no names); the app words
  // its own notice (none for a stop, whose notice already rang) and reads the card from its route. Fire and forget.
  jobTakenAway(courierId: string, deliveryId: string, kind: 'REASSIGNED' | 'DISPATCH_STOP'): void {
    if (!this.pushNotificationService.isEnabled()) return
    void this.sendJobTakenAway(courierId, deliveryId, kind).catch((error) =>
      this.logger.error(`Job taken away push for delivery ${deliveryId} failed: ${errorSummaryForLog(error)}`)
    )
  }

  async sendJobTakenAway(courierId: string, deliveryId: string, kind: 'REASSIGNED' | 'DISPATCH_STOP'): Promise<void> {
    if (!this.pushNotificationService.isEnabled()) return
    try {
      const tokens = await this.courierDeviceRepository.findTokensForCourier(courierId)
      if (tokens.length === 0) return
      const data: Record<string, string> = { type: NotificationEventType.JOB_TAKEN_AWAY, deliveryId, kind }
      const result = await this.pushNotificationService.sendData(tokens, data, PUSH_DEFAULT_TTL_SECONDS)
      await this.handleSendResult(deliveryId, NotificationEventType.JOB_TAKEN_AWAY, result)
    } catch (error) {
      this.logger.error(`Job taken away push for delivery ${deliveryId} failed: ${errorSummaryForLog(error)}`)
    }
  }

  // The ready time of a job this rider holds moved, or the food is ready (spec 0023, AC-6). The same
  // fields as the live message, as strings ('' for unknown), so a locked phone can word its notice.
  // Fire and forget, never throws.
  jobReadyUpdated(courierId: string, message: JobReadyUpdatedMessage): void {
    if (!this.pushNotificationService.isEnabled()) return
    void this.sendJobReadyUpdated(courierId, message).catch((error) =>
      this.logger.error(`Ready updated push for delivery ${message.deliveryId} failed: ${errorSummaryForLog(error)}`)
    )
  }

  async sendJobReadyUpdated(courierId: string, message: JobReadyUpdatedMessage): Promise<void> {
    if (!this.pushNotificationService.isEnabled()) return
    try {
      const tokens = await this.courierDeviceRepository.findTokensForCourier(courierId)
      if (tokens.length === 0) return
      const data: Record<string, string> = {
        type: NotificationEventType.JOB_READY_UPDATED,
        deliveryId: message.deliveryId,
        restaurantName: message.restaurantName,
        readyAt: message.readyAt ?? '',
        foodReadyAt: message.foodReadyAt ?? '',
        delayMinutes: message.delayMinutes === null ? '' : String(message.delayMinutes),
      }
      const result = await this.pushNotificationService.sendData(tokens, data, PUSH_DEFAULT_TTL_SECONDS)
      await this.handleSendResult(message.deliveryId, NotificationEventType.JOB_READY_UPDATED, result)
    } catch (error) {
      this.logger.error(`Ready updated push for delivery ${message.deliveryId} failed: ${errorSummaryForLog(error)}`)
    }
  }

  // Row 164: the restaurant changed the notes or the times of a job this rider holds. The same fields as the live
  // message, as strings (`changed` joined with commas), so a locked phone can word its notice. Fire and forget,
  // never throws.
  jobEdited(courierId: string, message: JobEditedMessage): void {
    if (!this.pushNotificationService.isEnabled()) return
    void this.sendJobEdited(courierId, message).catch((error) =>
      this.logger.error(`Job edited push for delivery ${message.deliveryId} failed: ${errorSummaryForLog(error)}`)
    )
  }

  async sendJobEdited(courierId: string, message: JobEditedMessage): Promise<void> {
    if (!this.pushNotificationService.isEnabled()) return
    try {
      const tokens = await this.courierDeviceRepository.findTokensForCourier(courierId)
      if (tokens.length === 0) return
      const data: Record<string, string> = {
        type: NotificationEventType.JOB_EDITED,
        deliveryId: message.deliveryId,
        restaurantName: message.restaurantName,
        changed: message.changed.join(','),
        editedAt: message.editedAt,
      }
      const result = await this.pushNotificationService.sendData(tokens, data, PUSH_DEFAULT_TTL_SECONDS)
      await this.handleSendResult(message.deliveryId, NotificationEventType.JOB_EDITED, result)
    } catch (error) {
      this.logger.error(`Job edited push for delivery ${message.deliveryId} failed: ${errorSummaryForLog(error)}`)
    }
  }

  // Row 368: dispatch accepted this rider's offer for them. The live message's fields as strings (`handBackUntil` is '' when
  // there is no hand back), so a locked phone can word its notice. Fire and forget, never throws.
  jobAcceptedByDispatch(courierId: string, message: JobAcceptedByDispatchMessage): void {
    if (!this.pushNotificationService.isEnabled()) return
    void this.sendJobAcceptedByDispatch(courierId, message).catch((error) =>
      this.logger.error(`Job accepted push for delivery ${message.deliveryId} failed: ${errorSummaryForLog(error)}`)
    )
  }

  private async sendJobAcceptedByDispatch(courierId: string, message: JobAcceptedByDispatchMessage): Promise<void> {
    const tokens = await this.courierDeviceRepository.findTokensForCourier(courierId)
    if (tokens.length === 0) return
    const data: Record<string, string> = {
      type: NotificationEventType.JOB_ACCEPTED_BY_DISPATCH,
      deliveryId: message.deliveryId,
      shortId: message.shortId,
      restaurantName: message.restaurantName,
      acceptedAt: message.acceptedAt,
      handBackUntil: message.handBackUntil ?? '',
    }
    const result = await this.pushNotificationService.sendData(tokens, data, PUSH_DEFAULT_TTL_SECONDS)
    await this.handleSendResult(message.deliveryId, NotificationEventType.JOB_ACCEPTED_BY_DISPATCH, result)
  }

  // Spec 0055 (AC-10): dispatch marked this rider's job delivered for them. The live message's fields as strings
  // (`setOffline` as "true" or "false"), so a locked phone can word its notice. Fire and forget, never throws.
  jobFinishedByDispatch(courierId: string, message: JobFinishedByDispatchMessage): void {
    if (!this.pushNotificationService.isEnabled()) return
    void this.sendJobFinishedByDispatch(courierId, message).catch((error) =>
      this.logger.error(`Job finished push for delivery ${message.deliveryId} failed: ${errorSummaryForLog(error)}`)
    )
  }

  async sendJobFinishedByDispatch(courierId: string, message: JobFinishedByDispatchMessage): Promise<void> {
    if (!this.pushNotificationService.isEnabled()) return
    try {
      const tokens = await this.courierDeviceRepository.findTokensForCourier(courierId)
      if (tokens.length === 0) return
      const data: Record<string, string> = {
        type: NotificationEventType.JOB_FINISHED_BY_DISPATCH,
        deliveryId: message.deliveryId,
        shortId: message.shortId,
        finishedAt: message.finishedAt,
        setOffline: message.setOffline ? 'true' : 'false',
      }
      // Decision 182.5: kept for a day, since the rider's phone is usually off when dispatch finishes the job.
      const result = await this.pushNotificationService.sendData(tokens, data, JOB_FINISHED_PUSH_TTL_SECONDS)
      await this.handleSendResult(message.deliveryId, NotificationEventType.JOB_FINISHED_BY_DISPATCH, result)
    } catch (error) {
      this.logger.error(`Job finished push for delivery ${message.deliveryId} failed: ${errorSummaryForLog(error)}`)
    }
  }

  // Spec 0081 (AC-13): dispatch recorded for this rider what happened to cancelled food. Fire and forget, never throws.
  foodOutcomeByDispatch(courierId: string, message: FoodOutcomeByDispatchMessage): void {
    if (!this.pushNotificationService.isEnabled()) return
    void this.sendFoodOutcomeByDispatch(courierId, message).catch((error) =>
      this.logger.error(`Food outcome push for delivery ${message.deliveryId} failed: ${errorSummaryForLog(error)}`)
    )
  }

  private async sendFoodOutcomeByDispatch(courierId: string, message: FoodOutcomeByDispatchMessage): Promise<void> {
    const tokens = await this.courierDeviceRepository.findTokensForCourier(courierId)
    if (tokens.length === 0) return
    const data: Record<string, string> = {
      type: NotificationEventType.FOOD_OUTCOME_BY_DISPATCH,
      deliveryId: message.deliveryId,
      shortId: message.shortId,
      outcome: message.outcome,
    }
    const result = await this.pushNotificationService.sendData(tokens, data, JOB_FINISHED_PUSH_TTL_SECONDS)
    await this.handleSendResult(message.deliveryId, NotificationEventType.FOOD_OUTCOME_BY_DISPATCH, result)
  }

  // Spec 0047 (cross check 12): dispatch's answer to a split request, as removal answers are sent. Data only.
  splitRequestDecided(courierId: string, message: SplitRequestDecidedMessage): void {
    if (!this.pushNotificationService.isEnabled()) return
    void this.sendSplitRequestDecided(courierId, message).catch((error) =>
      this.logger.error(`Split decided push for delivery ${message.deliveryId} failed: ${errorSummaryForLog(error)}`)
    )
  }

  async sendSplitRequestDecided(courierId: string, message: SplitRequestDecidedMessage): Promise<void> {
    const tokens = await this.courierDeviceRepository.findTokensForCourier(courierId)
    if (tokens.length === 0) return
    const data: Record<string, string> = {
      type: NotificationEventType.SPLIT_REQUEST_DECIDED,
      deliveryId: message.deliveryId,
      outcome: message.outcome,
      adminNote: message.adminNote ?? '',
      legNumber: message.legNumber === null ? '' : String(message.legNumber),
      legCount: message.legCount === null ? '' : String(message.legCount),
      boxSize: message.boxSize ?? '',
    }
    const result = await this.pushNotificationService.sendData(tokens, data, PUSH_DEFAULT_TTL_SECONDS)
    await this.handleSendResult(message.deliveryId, NotificationEventType.SPLIT_REQUEST_DECIDED, result)
  }

  // Row 207: dispatch stopped or restarted, to this rider's phones. Data only, every value a string ('' for none, the
  // sentence's values as JSON text), so the phone words it in the rider's language. Five minutes to live, the default: a
  // phone that comes back later reads the stop from `dispatch-state` instead. Never throws; logs the stop id only.
  async sendDispatchStopNotice(courierId: string, message: DispatchStopNoticeMessage): Promise<void> {
    if (!this.pushNotificationService.isEnabled()) return
    try {
      const tokens = await this.courierDeviceRepository.findTokensForCourier(courierId)
      if (tokens.length === 0) return
      const data: Record<string, string> = {
        type: NotificationEventType.DISPATCH_STOP_CHANGED,
        kind: message.kind,
        stopId: message.stopId,
        message: message.message ?? '',
        messageCode: message.messageCode ?? '',
        messageParams: JSON.stringify(message.messageParams),
        sentAt: message.sentAt,
      }
      const result = await this.pushNotificationService.sendData(tokens, data, PUSH_DEFAULT_TTL_SECONDS)
      await this.handleSendResult(`dispatch stop ${message.stopId}`, NotificationEventType.DISPATCH_STOP_CHANGED, result)
    } catch (error) {
      this.logger.error(`Dispatch stop push for stop ${message.stopId} failed: ${errorSummaryForLog(error)}`)
    }
  }

  // Spec 0066 (row 209): the rider's status changed on the server, to all their phones, data only, so a phone asleep reads
  // the rider again and stops tracking after an admin's Offline. Never throws.
  async sendCourierStatusChanged(courierId: string, message: CourierStatusChangedMessage): Promise<void> {
    if (!this.pushNotificationService.isEnabled()) return
    try {
      const tokens = await this.courierDeviceRepository.findTokensForCourier(courierId)
      if (tokens.length === 0) return
      const data: Record<string, string> = {
        type: NotificationEventType.COURIER_STATUS_CHANGED,
        status: message.status,
        changedAt: message.changedAt,
      }
      const result = await this.pushNotificationService.sendData(tokens, data, PUSH_DEFAULT_TTL_SECONDS)
      await this.handleSendResult(`courier ${courierId} status`, NotificationEventType.COURIER_STATUS_CHANGED, result)
    } catch (error) {
      this.logger.error(`Status push for courier ${courierId} failed: ${errorSummaryForLog(error)}`)
    }
  }

  // A rider's removal request was answered (spec 0035, AC-11), to their own phones. Strings ('' for
  // unknown), as for jobReadyUpdated. Fire and forget, never throws; logs ids, never the sentence.
  removalRequestDecided(courierId: string, message: RemovalRequestDecidedMessage): void {
    if (!this.pushNotificationService.isEnabled()) return
    void this.sendRemovalRequestDecided(courierId, message).catch((error) =>
      this.logger.error(`Removal decided push for delivery ${message.deliveryId} failed: ${errorSummaryForLog(error)}`)
    )
  }

  async sendRemovalRequestDecided(courierId: string, message: RemovalRequestDecidedMessage): Promise<void> {
    if (!this.pushNotificationService.isEnabled()) return
    try {
      const tokens = await this.courierDeviceRepository.findTokensForCourier(courierId)
      if (tokens.length === 0) return
      const data: Record<string, string> = {
        type: NotificationEventType.REMOVAL_REQUEST_DECIDED,
        deliveryId: message.deliveryId,
        outcome: message.outcome,
        decisionNote: message.decisionNote ?? '',
        paid: String(message.paid),
        payAmount: message.payAmount === null ? '' : String(message.payAmount),
        currencyCode: message.currencyCode,
      }
      const result = await this.pushNotificationService.sendData(tokens, data, PUSH_DEFAULT_TTL_SECONDS)
      await this.handleSendResult(message.deliveryId, NotificationEventType.REMOVAL_REQUEST_DECIDED, result)
    } catch (error) {
      this.logger.error(`Removal decided push for delivery ${message.deliveryId} failed: ${errorSummaryForLog(error)}`)
    }
  }

  // Spec 0034 (chat), AC-11: dispatch wrote to this rider. Data only, with the thread id and no message
  // text, so nothing a rider or dispatch wrote passes through Google; the phone draws "New message from
  // Dispatch" itself. The caller decides whether to send (never to an Offline rider, AC-10). Fire and
  // forget, never throws; logs the thread id only.
  chatMessage(courierId: string, threadId: string): void {
    if (!this.pushNotificationService.isEnabled()) return
    void this.sendChatMessage(courierId, threadId).catch((error) =>
      this.logger.error(`Chat push for thread ${threadId} failed: ${errorSummaryForLog(error)}`)
    )
  }

  async sendChatMessage(courierId: string, threadId: string): Promise<void> {
    if (!this.pushNotificationService.isEnabled()) return
    try {
      const tokens = await this.courierDeviceRepository.findTokensForCourier(courierId)
      if (tokens.length === 0) return
      const data: Record<string, string> = { type: NotificationEventType.CHAT_MESSAGE, threadId }
      const result = await this.pushNotificationService.sendData(tokens, data, CHAT_PUSH_TTL_SECONDS)
      await this.handleSendResult(`chat thread ${threadId}`, NotificationEventType.CHAT_MESSAGE, result)
    } catch (error) {
      this.logger.error(`Chat push for thread ${threadId} failed: ${errorSummaryForLog(error)}`)
    }
  }

  // Spec 0038, AC-9: a person answered this rider's review request. Data only, with the request id and
  // never the answer, sent with the chat push's settings to every phone the rider is logged in on. The
  // caller decides whether to send (never to an Offline rider). Fire and forget, never throws.
  reviewAnswered(courierId: string, requestId: string): void {
    if (!this.pushNotificationService.isEnabled()) return
    void this.sendReviewAnswered(courierId, requestId).catch((error) =>
      this.logger.error(`Review answered push for request ${requestId} failed: ${errorSummaryForLog(error)}`)
    )
  }

  async sendReviewAnswered(courierId: string, requestId: string): Promise<void> {
    if (!this.pushNotificationService.isEnabled()) return
    try {
      const tokens = await this.courierDeviceRepository.findTokensForCourier(courierId)
      if (tokens.length === 0) return
      const data: Record<string, string> = { type: NotificationEventType.REVIEW_ANSWERED, requestId }
      const result = await this.pushNotificationService.sendData(tokens, data, CHAT_PUSH_TTL_SECONDS)
      await this.handleSendResult(`review request ${requestId}`, NotificationEventType.REVIEW_ANSWERED, result)
    } catch (error) {
      this.logger.error(`Review answered push for request ${requestId} failed: ${errorSummaryForLog(error)}`)
    }
  }

  // Spec 0052 (AC-4): a complaint about this rider needs their reply. Data only, with the complaint id and
  // never its words or who filed it, sent with the chat push's settings to every phone the rider is logged
  // in on. Sent whether the rider is Online or not: a reply is not work. Fire and forget, never throws.
  complaintNeedsReply(courierId: string, complaintId: string): void {
    if (!this.pushNotificationService.isEnabled()) return
    void this.sendComplaintNeedsReply(courierId, complaintId).catch((error) =>
      this.logger.error(`Complaint push for complaint ${complaintId} failed: ${errorSummaryForLog(error)}`)
    )
  }

  async sendComplaintNeedsReply(courierId: string, complaintId: string): Promise<void> {
    if (!this.pushNotificationService.isEnabled()) return
    try {
      const tokens = await this.courierDeviceRepository.findTokensForCourier(courierId)
      if (tokens.length === 0) return
      const data: Record<string, string> = { type: NotificationEventType.COMPLAINT_NEEDS_REPLY, complaintId }
      const result = await this.pushNotificationService.sendData(tokens, data, CHAT_PUSH_TTL_SECONDS)
      await this.handleSendResult(`complaint ${complaintId}`, NotificationEventType.COMPLAINT_NEEDS_REPLY, result)
    } catch (error) {
      this.logger.error(`Complaint push for complaint ${complaintId} failed: ${errorSummaryForLog(error)}`)
    }
  }

  async sendJobCancelled(courierId: string, deliveryId: string, leftSplit = false): Promise<void> {
    if (!this.pushNotificationService.isEnabled()) return
    try {
      const tokens = await this.courierDeviceRepository.findTokensForCourier(courierId)
      if (tokens.length === 0) return
      const data: Record<string, string> = { type: NotificationEventType.JOB_CANCELLED, deliveryId }
      // Sent only when true, so every other push stays as it was.
      if (leftSplit) data.leftSplit = 'true'
      const result = await this.pushNotificationService.sendData(tokens, data, PUSH_DEFAULT_TTL_SECONDS)
      await this.handleSendResult(deliveryId, NotificationEventType.JOB_CANCELLED, result)
    } catch (error) {
      this.logger.error(`Job cancelled push for delivery ${deliveryId} failed: ${errorSummaryForLog(error)}`)
    }
  }

  // The awaited form of newOffer(). Never throws.
  async sendNewOffer(courierId: string, deliveryId: string, insistent: boolean): Promise<void> {
    if (!this.pushNotificationService.isEnabled()) return

    try {
      const tokens = await this.courierDeviceRepository.findTokensForCourier(courierId)
      if (tokens.length === 0) return

      const source = await this.deliveryRepository.findOfferCardSourceOrThrow(deliveryId)
      // An offer already past its deadline gets no push, so it pays no routing wait either (row 100
      // review). Checked again below, after the wait, with the clock the message carries.
      if (source.delivery.offerExpiresAt && source.delivery.offerExpiresAt.getTime() <= Date.now()) return
      const trip = await this.tripFor(courierId, deliveryId, source.pickupLocation, source.dropoffLocation)
      // Read after the wait, so serverNow and the TTL count from when the message really goes.
      const now = new Date()
      const stack = await this.stackOf(courierId, source.delivery)
      const addOn = await this.addOnOf(courierId, source.delivery)
      // Row 81 (cross check 2): an add on offered while the rider carries food never rings insistently, so the
      // 2 minute louder re-send is not sent for it.
      if (insistent && addOn?.calm) return
      // Spec 0072 (AC-4, AC-5): the area in the offered rider's own language, with the co-op's town as the fallback.
      // Row 236 review: either read failing sends the alert anyway, in Greek or with no town (see the two helpers).
      const [language, townName] = await Promise.all([
        this.offeredRiderLanguage(courierId, deliveryId),
        this.townNameOrNone(deliveryId),
      ])
      const card = buildOfferCardPayload(
        { ...source, trip, stack, addOn },
        { serverNow: now, insistent, townName, language }
      )

      // Seconds left to the deadline, or the default with no deadline, so a stale offer never rings.
      const { offeredAt, offerExpiresAt } = source.delivery
      let ttlSeconds = PUSH_DEFAULT_TTL_SECONDS
      if (offerExpiresAt) {
        ttlSeconds = Math.floor((offerExpiresAt.getTime() - now.getTime()) / 1000)
        if (ttlSeconds <= 0) return // already past its deadline; the expiry job ends it
      }

      // The FCM data: the message type plus the allow listed card fields, copied key by key from
      // the allow list, so no other field can reach Google or a lock screen (AC-10).
      const data: Record<string, string> = { type: NotificationEventType.NEW_DELIVERY_OFFER }
      for (const key of OFFER_CARD_PAYLOAD_KEYS) {
        data[key] = card[key]
      }

      const result = await this.pushNotificationService.sendData(tokens, data, ttlSeconds)
      await this.handleSendResult(deliveryId, NotificationEventType.NEW_DELIVERY_OFFER, result)

      // An offer with no deadline rings until answered; after 2 minutes it is pushed again on the
      // louder channel (AC-7). Set once per offer, from the first push only. It is set even when
      // every send above failed: that later re-send is the retry, so a push lost now still gets a
      // second chance.
      if (!insistent && !offerExpiresAt && offeredAt && !addOn?.calm) {
        await this.scheduleInsist(deliveryId, courierId, offeredAt)
      }
    } catch (error) {
      this.logger.error(`Offer push for delivery ${deliveryId} failed: ${errorSummaryForLog(error)}`)
    }
  }

  // Spec 0072 (AC-5) and the row 236 review: the offered rider's language for the area line, or Greek (the default)
  // when the read fails, with one warning. The area is a display line and the alert is how a rider gets work, so a
  // failed read must never stop the alert (value 4). `return await` inside the `try` makes a rejected read land in
  // the `catch`; a plain `return` would hand the rejection to the caller uncaught.
  private async offeredRiderLanguage(courierId: string, deliveryId: string): Promise<Language> {
    try {
      return await this.courierRepository.findLanguage(courierId)
    } catch (error) {
      this.logger.warn(`Offer push for delivery ${deliveryId}: language read failed, sent in Greek: ${errorSummaryForLog(error)}`)
      return DEFAULT_LANGUAGE
    }
  }

  // Spec 0072 (AC-4) and the row 236 review: the co-op's town for the area line, or no town ('') when the read fails,
  // with one warning, for the same reason as above.
  private async townNameOrNone(deliveryId: string): Promise<string> {
    if (!this.configDomainService) return ''
    try {
      return await this.configDomainService.instanceConfig.getTownName()
    } catch (error) {
      this.logger.warn(`Offer push for delivery ${deliveryId}: town name read failed, sent with no town: ${errorSummaryForLog(error)}`)
      return ''
    }
  }

  // The awaited form of offerEnded(). Never throws.
  async sendOfferEnded(courierId: string, message: OfferEndedMessage): Promise<void> {
    if (!this.pushNotificationService.isEnabled()) return

    try {
      const tokens = await this.courierDeviceRepository.findTokensForCourier(courierId)
      if (tokens.length === 0) return

      // A `Record` over the key union: TypeScript refuses this object if it misses a key of the list or adds one.
      const values: Record<OfferEndedPushKey, string> = {
        deliveryId: message.deliveryId,
        reason: message.reason,
        // Row 155: push data is text only; '' when unknown, as for the other optional fields.
        offeredAt: message.offeredAt ?? '',
      }
      // Row 190: built from the named list, as the offer push is from OFFER_CARD_PAYLOAD_KEYS.
      const data: Record<string, string> = { type: NotificationEventType.OFFER_ENDED }
      for (const key of OFFER_ENDED_PUSH_KEYS) data[key] = values[key]
      const result = await this.pushNotificationService.sendData(tokens, data, PUSH_DEFAULT_TTL_SECONDS)
      await this.handleSendResult(message.deliveryId, NotificationEventType.OFFER_ENDED, result)
    } catch (error) {
      this.logger.error(`Offer ended push for delivery ${message.deliveryId} failed: ${errorSummaryForLog(error)}`)
    }
  }

  // The 2 minute re-send (AC-7). Runs only if the offer is still the very one the job was set for:
  // still waiting, still offered to this rider from the same moment, nobody took it, and still with
  // no deadline. Anything else means it was answered, moved or ended, and nothing is sent.
  async handleOfferInsistJob(payload: OfferInsistJobPayload): Promise<void> {
    const offeredAtMs = new Date(payload.offeredAt).getTime()
    if (Number.isNaN(offeredAtMs)) {
      this.logger.warn(`offer-insist job with a bad offeredAt ignored for delivery ${payload.deliveryId}`)
      return
    }

    // A failed lookup (the database briefly unreachable) fails the job, and BullMQ tries it again a few
    // seconds later (row 141); the processor logs the error's summary, never a Prisma message. Until the
    // last try, the alert keeps ringing on its first channel.
    const delivery = await this.deliveryRepository.findById(payload.deliveryId)
    const stillThisOffer =
      delivery?.status === EnumDeliveryStatus.ASSIGNING_COURIER &&
      delivery.matchedCourierId === payload.courierId &&
      delivery.courierId === null &&
      delivery.offeredAt?.getTime() === offeredAtMs &&
      delivery.offerExpiresAt === null
    if (!stillThisOffer) return

    await this.sendNewOffer(payload.courierId, payload.deliveryId, true)
  }

  // The card's trip for this offer (row 100), from the rider's stored location (the one the app sends
  // for dispatch; it is read here only to word this rider's own alert, never stored or logged, value
  // 5) and the co-op's routing. Never throws and never waits longer than OFFER_PUSH_TRIP_BUDGET_MS:
  // anything unknown is sent as unknown, and the alert then shows what the card shows without it.
  private async tripFor(
    courierId: string,
    deliveryId: string,
    pickup: { latitude: number; longitude: number } | null,
    dropoff: { latitude: number; longitude: number } | null
  ): Promise<OfferTrip> {
    // `setTimeout` inside a Promise makes a timer we can race against; it is cleared either way.
    let timer: NodeJS.Timeout | undefined
    const budget = new Promise<OfferTrip>((resolve) => {
      timer = setTimeout(() => resolve(UNKNOWN_OFFER_TRIP), OFFER_PUSH_TRIP_BUDGET_MS)
    })
    const work = (async () => {
      const rider = await this.courierRepository.getCurrentLocation(courierId).catch(() => null)
      return offerTripFor({ deliveryId, pickup, dropoff, rider }, this.osrmRoutingService)
    })().catch(() => UNKNOWN_OFFER_TRIP)
    try {
      return await Promise.race([work, budget])
    } finally {
      clearTimeout(timer)
    }
  }

  // Spec 0048 (cross check 11): for one order of an open stack, the pair's id and the other order, so the one
  // push names both. null for a single offer, or when the other order is no longer part of it (it ended or was
  // released, so this one is a single offer now). A failed read throws (review of row 80): the push is then not
  // sent at all, rather than sent as a single order whose lock screen Accept would take two; the open app still
  // has the offer from the socket, and a phone finds it on its next fetch.
  private async stackOf(
    courierId: string,
    delivery: { id: string; offerGroupId: string | null; offeredAt: Date | null }
  ): Promise<{ offerGroupId: string; partnerDeliveryId: string } | null> {
    if (!delivery.offerGroupId) return null
    const members = await this.deliveryRepository.findOpenGroupMembers(delivery.offerGroupId, courierId, delivery.offeredAt)
    const partner = members.find((member) => member.id !== delivery.id)
    return partner ? { offerGroupId: delivery.offerGroupId, partnerDeliveryId: partner.id } : null
  }

  // Row 81: for an open add on offer, whether the rider carries food already (the job its stop list names is
  // picked up), so the phone answers calmly (cross check 2). null for any other offer. A failed read of the
  // job counts as carrying: erring towards the calm alert is the safe direction.
  private async addOnOf(
    courierId: string,
    delivery: AddOnOfferState
  ): Promise<{ calm: boolean } | null> {
    if (!isAddOnOffer(delivery)) return null
    const jobId = addOnJobIdOf(delivery)
    try {
      const job = jobId ? await this.deliveryRepository.findById(jobId) : null
      if (!job || job.courierId !== courierId) return { calm: true }
      return { calm: isCarryingFood(job.status) }
    } catch (error) {
      this.logger.error(
        `Could not read the job of add on ${delivery.id}; sending it calmly: ${errorSummaryForLog(error)}`
      )
      return { calm: true }
    }
  }

  // Deletes dead tokens and logs other failures by delivery id and error code only.
  private async handleSendResult(deliveryId: string, type: NotificationEventType, result: PushSendResult) {
    if (result.failureCodes.length > 0) {
      this.logger.warn(`${type} push for delivery ${deliveryId} failed on some devices: ${result.failureCodes.join(', ')}`)
    }
    if (result.deadTokens.length > 0) {
      const removed = await this.courierDeviceRepository.deleteByTokens(result.deadTokens)
      this.logger.log(`Removed ${removed} push token(s) FCM reported as no longer registered`)
    }
  }

  private async scheduleInsist(deliveryId: string, courierId: string, offeredAt: Date): Promise<void> {
    try {
      await this.bullMQService.addJob<OfferInsistJobPayload>(
        'offer-insist',
        { deliveryId, courierId, offeredAt: offeredAt.toISOString() },
        // Retried and then kept in the failed list like every job (row 141); it holds only ids.
        { delay: OFFER_INSIST_AFTER_SECONDS * 1000, jobId: offerInsistJobId(deliveryId, offeredAt) }
      )
    } catch (error) {
      // Without the timer the alert just keeps ringing on its first channel.
      this.logger.error(`Could not set the insist timer of delivery ${deliveryId}: ${errorSummaryForLog(error)}`)
    }
  }
}

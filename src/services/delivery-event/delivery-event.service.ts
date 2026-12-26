import { CourierStatusNoticeService } from 'src/services/courier-status-notice/courier-status-notice.service'
import { OfferReasonRepository } from 'src/persistence/repositories/offer-reason.repository'
import { RIDER_DEACTIVATED_SENTENCE, RIDER_OFFLINE_SENTENCE } from 'src/domains/courier/account-upkeep'
import { SIBLING_LEG_HELD_SENTENCE } from 'src/domains/delivery/legs'
import {
  MAX_DELIVERIES_HELD,
  THIRD_DELIVERY_REFUSED_SENTENCE,
  stackPairBlockKey,
  stackStopsOf,
  stopParts,
} from 'src/domains/delivery/stack'
import { TwoOrderService, StackPlan, AddOnPlan } from 'src/services/two-order/two-order.service'
import { addOnFigures, addOnJobIdOf, addOnPart } from 'src/domains/delivery/add-on'
import { etaFrom, readRouteMinutes } from 'src/domains/delivery/dropoff-eta'
import { randomUUID } from 'crypto'
import { OfferReasonInput, addOnOfferReason, adminOfferReason, stackOfferReason } from 'src/domains/matching/offer-reason'
import {
  BoxOverCapacityException,
  OFFER_NOT_OPEN_SENTENCE,
  ORDER_CHANGED_WHILE_OFFERING_MESSAGE,
  ORDER_HAS_RIDER_MESSAGE,
} from 'src/errors'
import type {
  DeliveryProductReportedEvent,
  DeliveryProductReportResolvedEvent,
} from 'src/shared-types/delivery-events'
import type {
  DeliverySplitClosedEvent,
  DeliverySplitEvent,
  DeliveryPartnerSplitChargeVoidedEvent,
} from 'src/shared-types/delivery-events'
import { splitWaitMinutes } from 'src/domains/split/split'
import { SplitRequestRepository } from 'src/persistence/repositories/split-request.repository'
import type {
  FoodOutcomeByDispatchMessage,
  JobEditedField,
  JobAcceptedByDispatchMessage,
  JobEditedMessage,
  JobFinishedByDispatchMessage,
  JobReadyUpdatedMessage,
  RemovalRequestDecidedMessage,
  SplitRequestDecidedMessage,
} from 'src/shared-types/notification'
import { orderCodeOf } from 'src/shared-types/notification'
import { ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common'
import { OsrmRoutingService } from 'src/services/osrm/osrm-routing.service'
import { OnEvent } from '@nestjs/event-emitter'
import { ConfigService } from '@nestjs/config'
import {
  EnumCourierStatus,
  EnumCourierStatusChangeCause,
  EnumDeliveryEventSource,
  EnumDeliveryEventType,
  EnumDeliveryStatus,
  EnumEventActor,
  EnumCancelledBy,
  EnumCourierCompensationReason,
  EnumPartnerChargeReason,
  EnumFoodOutcome,
  EnumRemovalRequestStatus,
  EnumSplitRequestStatus,
  CourierCompensation,
  DeliveryRemovalRequest,
  Prisma,
} from '@prisma/types'
import { EnumCourierMatcherType } from 'src/shared-types/courier-matching'
import {
  DeliveryAcceptedEvent,
  DeliveryConfirmedEvent,
  DeliveryEvent,
  DeliveryRejectedEvent,
  DeliveryNoCourierAvailableEvent,
  DeliveryOfferedEvent,
  DeliveryOfferExpiredEvent,
  DeliveryOfferWithdrawnEvent,
  DeliveryReassignedEvent,
  DeliveryReturnedToWaitingEvent,
  DeliveryCourierPaidForDispatchStopEvent,
  DeliveryCourierPaidForReassignmentEvent,
  DeliveryCourierPaySettledEvent,
  DeliveryHandedBackEvent,
  DeliveryCourierPaidForCancellationEvent,
  DeliveryCourierPaidForWaitEvent,
  DeliveryWaitUndispatchedEvent,
  DeliveryRemovalApprovedEvent,
  DeliveryRemovalEvent,
  DeliveryCourierPaidForRemovalEvent,
  DeliveryPartnerChargedForRemovalEvent,
  DeliveryCourierPaidForReturnTripEvent,
  DeliveryAddOnJoinedEvent,
  DeliveryAddOnLeftEvent,
  DeliveryDropoffPointCorrectedEvent,
  DeliveryBoxEvent,
  DELIVERY_ONGOING_STATUSES,
  OfferEndedMessage,
  OfferEndedReason,
  STATE_MACHINE,
} from 'src/shared-types/index'
import { NEST_DELIVERY_EVENT_NAME } from './delivery-event.type'
import { runAsAdmin } from 'src/services/acting-admin/acting-admin'
import {
  CantUpdateDeliveryStatusError,
  DispatchStoppedError,
  DeliveryNotFoundException,
  DeliveryOfferAlreadyMatchedException,
  InconsistentDataError,
  OfferHasEndedException,
} from '../../errors'
import {
  DEFAULT_HAND_BACK_SECONDS,
  OFFER_EXPIRY_GRACE_SECONDS,
  PICKUP_ORDER_FORCED_FULFILL_DELAY_MINUTES,
  STACK_ACCEPT_GIVE_UP_MS,
} from '../../constants'
import { isRecordNotFoundError } from '../../prisma.util'
import { WebsocketDispatcher } from '../websocket/models/WebsocketDispatcher'
import { TaskBusScheduler } from '../taskBus/models/TaskBusScheduler'
import { TaskBusService } from '../taskBus/taskBus.service'
import { CourierRepository } from 'src/persistence/repositories/courier.repository'
import { DeliveryQuoteRepository } from 'src/persistence/repositories/delivery-quote.repository'
import { cancellationPayBase, payWithoutSupplement, supplementOfOrder } from 'src/domains/delivery-quote/rider-pay'
import { SOS_SENTENCES } from 'src/domains/sos/sos-incident-state'
import { DeliveryRepository } from 'src/persistence/repositories/delivery.repository'
import { DeliveryEventRepository } from 'src/persistence/repositories/delivery-event.repository'
import { IDeliveryUpdate } from 'src/domains/delivery/interfaces/IDeliveryUpdate'
// `cuid` 3 (already a dependency): the id format Prisma makes for DeliveryEvent rows. Deprecated on npm for cuid2, kept
// because it is the format this column holds.
import cuid from 'cuid'
import { isUniqueConstraintError } from 'src/prisma.util'
import { resolveReassignmentPayout } from 'src/domains/delivery/utils/reassignment-payout.util'
import { COMMIT_LOOKUP_GAP_MS, COMMIT_LOOKUP_TRIES, COMMIT_LOOKUP_WAIT_MS } from 'src/constants'
import { IDeliveryEventCreateInput } from 'src/domains/delivery-event/interfaces/IDeliveryEventCreateInput'
import { PartnerWebhookService } from '../partner-webhooks/partner-webhooks.service'
import { DeliveryEntity } from 'src/domains/delivery/entities/delivery.entity'
import { CourierMatch, DeliveryMatchingService } from '../delivery-matching/delivery-matching.service'
import { DeliveryCalculationService } from '../delivery-calculation/delivery-calculation.service'
import { IDeliveryAmountsCalculationsResult } from '../delivery-calculation/interfaces/IDeliveryAmountsCalculationsResult'
import { DeliveryCourierDto } from 'src/rest-api/delivery/courier/dtos/delivery.courier.dto'
import { BullMQService } from 'src/integrations/bullMQ/bullMQ.service'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { CacheService } from '../cache/cache.service'
import {
  SkipListClaim,
  addCourierToRejectedList,
  courierIdFromSkipListMember,
  getSkippedCouriersWithEnds,
  takeBackSkipListEntry,
} from '../cache/rejected-couriers'
import { OfferPushService } from '../pushNotification/offer-push.service'
import { occurredAtForTap, TAP_AGE_WORTH_A_LOOK_MS } from 'src/domains/delivery-event/utils/occurred-at.util'
import { DispatchStopRepository } from 'src/persistence/repositories/dispatch-stop.repository'
import { adminRefusedSentence } from 'src/domains/dispatch-stop/dispatch-stop-time'
import { CourierCompensationRepository } from 'src/persistence/repositories/courier-compensation.repository'
import { PartnerChargeRepository } from 'src/persistence/repositories/partner-charge.repository'
import { resolveCancellationPayout } from 'src/domains/delivery/utils/cancellation-payout.util'
import { eventLogLine } from 'src/domains/delivery-event/utils/event-log-line'
import {
  EndedWait,
  endedWaits,
  isMarkedWaitWhole,
  paidWaitMinutes,
  splitWindowsUntil,
  waitOfKey,
} from 'src/domains/delivery/wait-pay'
import { RemovalRequestRepository } from 'src/persistence/repositories/removal-request.repository'
import { returnTripPay } from 'src/domains/delivery/return-trip-pay'
import { EventText, eventPart, eventText, storedEventText } from 'src/domains/delivery-event/event-text'
import { EventPart } from 'src/shared-types/event-messages'
import { describeErrorForLog, errorNoteForRecord, errorSummaryForLog } from 'src/utils/errorForLog'

interface ForcePickupFulfillmentPayload {
  deliveryId: string
}

// Spec 0002 jobs. They run on the existing BullMQ `messageBus` queue, so they survive a restart.
// The payload of an offer-expiry job names the exact offer it was made for, so a job left over
// from an offer that was answered, re-offered or cancelled finds nothing to end.
interface OfferExpiryJobPayload {
  deliveryId: string
  courierId: string
  offeredAt: string // ISO time; jobs are stored as JSON, which has no Date
}

interface NoCourierRetryJobPayload {
  deliveryId: string
}

// Job ids use '-', never ':' (BullMQ refuses ':' in custom ids).
const offerExpiryJobId = (deliveryId: string, offeredAt: Date) => `offer-expiry-${deliveryId}-${offeredAt.getTime()}`
// Exported for the waiting order sweep (spec 0061), which looks for these ids in the queue.
export const noCourierRetryJobIdPrefix = (deliveryId: string) => `no-courier-retry-${deliveryId}-`

// The only events that start a round of matching. OFFERED and NO_COURIER_AVAILABLE are recorded
// by this service itself inside the ASSIGNING_COURIER case, so recording them never matches again.
const MATCHING_TRIGGERS: EnumDeliveryEventType[] = [
  EnumDeliveryEventType.CREATED,
  EnumDeliveryEventType.REJECTED,
  EnumDeliveryEventType.OFFER_EXPIRED,
]

// Internal dispatch events partners never receive as webhooks (row 61 review): they would tell a
// restaurant which rider was offered its delivery or let an offer pass, and partners have no use
// for them. The delivery's own status changes still reach partners as before.
const EVENTS_NOT_SENT_TO_PARTNERS: EnumDeliveryEventType[] = [
  EnumDeliveryEventType.OFFERED,
  EnumDeliveryEventType.OFFER_EXPIRED,
  // Spec 0058 (AC-8): an admin's withdraw names a rider, as an expiry does.
  EnumDeliveryEventType.OFFER_WITHDRAWN,
  EnumDeliveryEventType.NO_COURIER_AVAILABLE,
]

// Spec 0035: every removal event is written by its own path, never processed as an ordinary event.
// An admin cannot post one through the event route.
const REMOVAL_EVENT_TYPES: EnumDeliveryEventType[] = [
  EnumDeliveryEventType.REMOVAL_REQUESTED,
  EnumDeliveryEventType.REMOVAL_WITHDRAWN,
  EnumDeliveryEventType.REMOVAL_DECLINED,
  EnumDeliveryEventType.REMOVAL_APPROVED,
  EnumDeliveryEventType.COURIER_PAID_FOR_REMOVAL,
  EnumDeliveryEventType.PARTNER_CHARGED_FOR_REMOVAL,
  EnumDeliveryEventType.COURIER_PAID_FOR_RETURN_TRIP,
]

// Spec 0068: the payout records for a job taken away and their settling are written only inside the act's own
// transaction. An admin cannot post one through the event route.
const TAKEN_AWAY_PAY_EVENT_TYPES: EnumDeliveryEventType[] = [
  EnumDeliveryEventType.COURIER_PAID_FOR_DISPATCH_STOP,
  EnumDeliveryEventType.COURIER_PAID_FOR_REASSIGNMENT,
  EnumDeliveryEventType.COURIER_PAY_SETTLED,
]

// Spec 0038: the review events are written by the review request's own transaction, with null
// statuses. An admin cannot post one through the event route either.
const REVIEW_EVENT_TYPES: EnumDeliveryEventType[] = [
  EnumDeliveryEventType.REVIEW_REQUESTED,
  EnumDeliveryEventType.REVIEW_ANSWERED,
  EnumDeliveryEventType.COURIER_PAID_FOR_REVIEW,
]

// Spec 0110: written only by a correction of who cancelled, a waiver or a put back, each in its own transaction.
export const CHARGE_CORRECTION_EVENT_TYPES: EnumDeliveryEventType[] = [
  EnumDeliveryEventType.CANCELLATION_CORRECTED,
  EnumDeliveryEventType.PARTNER_CHARGE_WAIVED,
  EnumDeliveryEventType.PARTNER_CHARGE_PUT_BACK,
]

// Spec 0047: the split events are written by SplitRequestService and the close below, never processed as
// ordinary events. An admin cannot post one through the event route.
export const SPLIT_EVENT_TYPES: EnumDeliveryEventType[] = [
  EnumDeliveryEventType.SPLIT_REQUESTED,
  EnumDeliveryEventType.SPLIT_CONFIRMED,
  EnumDeliveryEventType.SPLIT_REFUSED,
  EnumDeliveryEventType.SPLIT_CLOSED,
  EnumDeliveryEventType.PARTNER_CHARGED_FOR_SPLIT,
  EnumDeliveryEventType.PARTNER_SPLIT_CHARGE_VOIDED,
]

// Spec 0043: the box events are written outside processDeliveryEvent, with no status change: by recordBoxEvent, or (row
// 210) a restaurant's size change and confirmation by writeWithEvents, with the edit's write. Refused on
// the event route, so an admin cannot post one and have it dropped silently.
export const BOX_EVENT_TYPES: EnumDeliveryEventType[] = [
  EnumDeliveryEventType.BOX_SIZE_ASSUMED,
  EnumDeliveryEventType.BOX_SIZE_CHANGED,
  // Spec 0057 (AC-7): refused on the event route like the other box events.
  EnumDeliveryEventType.BOX_SIZE_CONFIRMED,
  EnumDeliveryEventType.BOX_OVER_CAPACITY_CONFIRMED,
]

// Spec 0112: saved with the order's own row, and refused on the event route.
export const WEATHER_EVENT_TYPES: EnumDeliveryEventType[] = [EnumDeliveryEventType.WEATHER_SUPPLEMENT_ADDED]

// What one try at offering a delivery came to. NOT_WAITING: someone else offered or took it first.
// STOPPED: dispatch is stopped (spec 0014); no offer is made and nothing is recorded or retried.
// NOBODY_FOUND (spec 0066, AC-4): the matcher found no free rider at all; NO_COURIER: it found one but the offer was refused
// (an SOS, a full box, two held, another leg). Both mean "nobody now"; only the first records the count of riders left
// out for an old position, since after a refused match that count would not explain why nobody was offered.
type OfferStepResult = 'OFFERED' | 'NO_COURIER' | 'NOBODY_FOUND' | 'NOT_WAITING' | 'STOPPED' | 'NOT_DUE'

// Either way, nobody was offered this delivery now.
const isNobody = (result: OfferStepResult): boolean => result === 'NO_COURIER' || result === 'NOBODY_FOUND'

// How a DeliveryEvent row records its step (spec 0062 names it; saveDeliveryEvent always took this shape).
export type EventOutcome = {
  transitionSuccessful: boolean
  oldStatus?: EnumDeliveryStatus // the status the Delivery was actually in
  newStatus?: EnumDeliveryStatus // the status this event moved it to, or tried to
  // Spec 0054: a text that replaces the event's own (a failed row says why it failed).
  text?: EventText
}

// Spec 0062: how an act that ends an offer (a decline, an expiry, a withdraw) records its row: a success, and the status
// stays ASSIGNING_COURIER, as the state machine says for these events.
export function offerEndedOutcome(type: EnumDeliveryEventType): EventOutcome {
  return {
    transitionSuccessful: true,
    oldStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
    newStatus: STATE_MACHINE[EnumDeliveryStatus.ASSIGNING_COURIER].on[type] ?? EnumDeliveryStatus.ASSIGNING_COURIER,
  }
}

// Row 210: how a record with no status change saves its row (a ready signal, a restaurant's edit): a success, with the
// delivery's status as both old and new, as the record functions for these events always saved them.
export function unchangedStatusOutcome(status: EnumDeliveryStatus): EventOutcome {
  return { transitionSuccessful: true, oldStatus: status, newStatus: status }
}

// Row 210: one event row an act saves with its write, and how it records its step.
export type EventWithOutcome = { event: DeliveryEvent; outcome: EventOutcome }

// What the timing check of one offer came to (spec 0031): how long to hold it, and the words the
// OFFERED event adds. `note` is empty when the offer is not a timed one.
// `note`: what the OFFERED record says about the timing, as parts of its message (spec 0054).
type OfferTiming = { dueInMs: number; note: EventPart[] }

// Spec 0055 (AC-7): the failed row of an admin's finish for the rider that arrived after the delivery moved on, worded
// with the admin's name (from the finish's own message values), or null for any other event.
function adminFinishTooLateText(deliveryEvent: DeliveryEvent): EventText | null {
  if (deliveryEvent.actor !== EnumEventActor.ADMIN || deliveryEvent.messageCode !== 'DROPPED_OFF_BY_ADMIN') return null
  const params = (deliveryEvent.messageParams ?? {}) as Record<string, unknown>
  return eventText('ADMIN_FINISH_TOO_LATE', { admin: typeof params.admin === 'string' ? params.admin : '' })
}

@Injectable()
export class DeliveryEventService {
  private readonly logger = new Logger(DeliveryEventService.name)

  constructor(
    private readonly configService: ConfigService,
    // private readonly deliveryService: DeliveryService,
    private readonly websocketDispatcher: WebsocketDispatcher,
    private readonly courierRepository: CourierRepository,
    private readonly deliveryRepository: DeliveryRepository,
    // private readonly deliverySchedulerService: DeliverySchedulerService,
    private readonly deliveryEventRepository: DeliveryEventRepository,
    private readonly taskScheduler: TaskBusScheduler,
    private readonly taskBusService: TaskBusService,
    private readonly partnerWebhookService: PartnerWebhookService,
    private readonly deliveryMatchingService: DeliveryMatchingService,
    private readonly deliveryCalculationService: DeliveryCalculationService,
    private readonly bullMQService: BullMQService,
    private readonly configDomainService: ConfigDomainService,
    private readonly cacheService: CacheService,
    // Spec 0003: the push half of telling a rider about an offer (off unless Firebase is set up).
    private readonly offerPushService: OfferPushService,
    private readonly dispatchStopRepository: DispatchStopRepository,
    private readonly osrmRoutingService: OsrmRoutingService,
    // Spec 0015: the rider's pay and the restaurant's charge when a job is cancelled.
    private readonly courierCompensationRepository: CourierCompensationRepository,
    private readonly partnerChargeRepository: PartnerChargeRepository,
    // Spec 0035: closes an open removal request whatever ends the rider's job.
    private readonly removalRequestRepository: RemovalRequestRepository,
    // Spec 0044 (decision 12.6): last and optional for TypeScript only, so tests that build this service
    // with the older argument list still compile; Nest always injects it (the persistence module is global).
    private readonly offerReasonRepository?: OfferReasonRepository,
    // Spec 0047: optional for the same reason; closes an open split request whatever ends the rider's job.
    private readonly splitRequestRepository?: SplitRequestRepository,
    // Spec 0048: optional for the same reason; pairs a second waiting delivery into a stacked offer. Without
    // it every offer is a single one, as before stacks existed.
    private readonly twoOrderService?: TwoOrderService,
    // Spec 0066: optional for the same reason; tells the rider's phone that Last call ended at their accept.
    private readonly courierStatusNoticeService?: CourierStatusNoticeService,
    // Spec 0112: optional for the same reason; leaves the harsh weather supplement out of what the co-op pays.
    private readonly deliveryQuoteRepository?: DeliveryQuoteRepository
  ) {
    // When a delayed job comes due, BullMQProcessor hands it to the task bus by name, which calls
    // the handler registered here. Arrow functions keep `this` pointing at this service.
    this.taskBusService.registerTaskHandler<OfferExpiryJobPayload>('offer-expiry', (payload) =>
      this.handleOfferExpiryJob(payload)
    )
    this.taskBusService.registerTaskHandler<NoCourierRetryJobPayload>('no-courier-retry', (payload) =>
      this.handleNoCourierRetryJob(payload)
    )

    // this.taskBusService.registerTaskHandler(
    //   'schedule-force-pickup-fulfillment',
    //   (payload: ForcePickupFulfillmentPayload) => {
    //     return this.processForcePickupFulfillment(payload.deliveryId)
    //   }
    // )
  }

  // When a rider's job step happened, for a step the phone sent `tapAgeMs` after the tap (spec 0009,
  // AC-7): the server's receive time minus that age, never before the delivery's latest job step
  // (or its creation, when it has none) and never after it was received.
  async occurredAtForCourierTap(
    delivery: { id: string; createdAt: Date },
    tap: { receivedAt: Date; tapAgeMs: number }
  ): Promise<Date> {
    // A step that waited more than an hour is worth a look: the age is the rider's phone's claim
    // (decision 20.13). Ids and the age only, never personal data.
    if (tap.tapAgeMs > TAP_AGE_WORTH_A_LOOK_MS) {
      this.logger.warn(
        `Delivery ${delivery.id}: a rider's step arrived ${Math.round(tap.tapAgeMs / 60000)} min after its tap`
      )
    }
    const latestStep = await this.deliveryEventRepository.findLatestJobStepOccurredAt(delivery.id)
    return occurredAtForTap({
      receivedAt: tap.receivedAt,
      tapAgeMs: tap.tapAgeMs,
      floor: latestStep ?? delivery.createdAt,
    })
  }

  async processDeliveryEvent(originalEvent: DeliveryEvent): Promise<void> {
    // Ids and type only (row 95): the event's message is free text and stays on its DeliveryEvent row.
    this.logger.log(`Processing order event: ${eventLogLine(originalEvent)}`)
    const deliveryEvent = { ...originalEvent }
    const deliveryId = deliveryEvent.deliveryId

    let currentStatus: EnumDeliveryStatus | undefined
    let newStatus: EnumDeliveryStatus | undefined

    try {
      let dbDelivery: DeliveryEntity | null
      try {
        dbDelivery = await this.deliveryRepository.findByIdOrThrow(deliveryId)
      } catch (error) {
        if (error instanceof Error && isRecordNotFoundError(error)) {
          throw new InconsistentDataError(`Delivery with ID ${deliveryId} does not exist`)
        }
        throw error
      }

      currentStatus = dbDelivery.status
      newStatus = STATE_MACHINE[currentStatus].on[deliveryEvent.type]

      if (REMOVAL_EVENT_TYPES.includes(deliveryEvent.type)) {
        // Spec 0035: before the check below, so an admin's post is refused on the record even where
        // the state machine has no row for it. Thrown here, the catch saves a failed row.
        throw new CantUpdateDeliveryStatusError(`${deliveryEvent.type} is recorded by a removal request only`)
      }
      if (REVIEW_EVENT_TYPES.includes(deliveryEvent.type)) {
        throw new CantUpdateDeliveryStatusError(`${deliveryEvent.type} is recorded by a review request only`)
      }
      if (BOX_EVENT_TYPES.includes(deliveryEvent.type)) {
        throw new CantUpdateDeliveryStatusError(`${deliveryEvent.type} is recorded by the box model only`)
      }
      if (WEATHER_EVENT_TYPES.includes(deliveryEvent.type)) {
        throw new CantUpdateDeliveryStatusError(`${deliveryEvent.type} is recorded with the order itself only`)
      }
      if (SPLIT_EVENT_TYPES.includes(deliveryEvent.type)) {
        throw new CantUpdateDeliveryStatusError(`${deliveryEvent.type} is recorded by a split request only`)
      }
      if (CHARGE_CORRECTION_EVENT_TYPES.includes(deliveryEvent.type)) {
        throw new CantUpdateDeliveryStatusError(`${deliveryEvent.type} is recorded with its own act only`)
      }
      if (TAKEN_AWAY_PAY_EVENT_TYPES.includes(deliveryEvent.type)) {
        throw new CantUpdateDeliveryStatusError(`${deliveryEvent.type} is recorded with the act that paid it only`)
      }

      if (!newStatus) {
        this.logger.warn(
          `No transition exists for delivery ${deliveryId} from status ${currentStatus} via event ${deliveryEvent.type}`
        )
        // A rider's tapped step (it carries occurredAt) that no longer applies, such as a Delivered
        // sent after an admin cancelled, is kept as a failed row with its tap time, so the co-op can
        // see that the rider acted and when (spec 0009, decision 20.13). Every other event is still
        // dropped silently, as before.
        if (deliveryEvent.occurredAt) {
          await this.saveDeliveryEvent(deliveryEvent, {
            transitionSuccessful: false,
            oldStatus: currentStatus,
            // Spec 0055 (AC-7): an admin's finish for the rider is worded as the admin's, never as the rider's step.
            text:
              adminFinishTooLateText(deliveryEvent) ??
              eventText('TAP_TOO_LATE', { fromStatus: currentStatus, eventType: deliveryEvent.type }),
          })
        }
        return
      }

      if (deliveryEvent.type === EnumDeliveryEventType.HANDED_BACK) {
        // Spec 0020: written only by handBack, in one conditional write with its status.
        throw new CantUpdateDeliveryStatusError('HANDED_BACK is recorded by a rider hand back only')
      }

      if (deliveryEvent.type === EnumDeliveryEventType.WAIT_UNDISPATCHED) {
        // Spec 0033: written only by leaveWait, after the limit is checked, so an admin cannot post it.
        throw new CantUpdateDeliveryStatusError('WAIT_UNDISPATCHED is recorded by a rider leaving only')
      }

      if (deliveryEvent.type === EnumDeliveryEventType.RETURNED_TO_WAITING) {
        // Spec 0014: written only by returnToWaitingForDispatchStop, in one conditional write with
        // its status (row 29 review). Never processed as an ordinary event.
        throw new CantUpdateDeliveryStatusError('RETURNED_TO_WAITING is recorded by a dispatch stop only')
      }

      if (deliveryEvent.type === EnumDeliveryEventType.REASSIGNED) {
        const newCourierId = deliveryEvent.courierId
        if (!newCourierId) throw new NotFoundException('Courier ID is required for reassignment')
        // Spec 0064 (AC-4, cross check 2): the rider reassignDelivery read, awarded and skip listed, carried on the event.
        // The write below takes the job from that rider only, so a holder that changed since is a clean miss, never a
        // rider moved with no award. Spec 0035 (AC-20): the saved row names this rider.
        const droppedCourierId = deliveryEvent.droppedCourierId
        if (!droppedCourierId) throw new NotFoundException('The dropped courier ID is required for reassignment')
        // Read before the write, as before: the offer's push needs the new rider, and a rider who is not there fails
        // the reassignment here, with nothing moved.
        const newCourier = await this.courierRepository.findByIdOrThrow(newCourierId)
        // Spec 0035 (AC-19): the rider who was waiting is paid to the end of this move.
        const endedAt = new Date()
        deliveryEvent.occurredAt = endedAt
        const waitPayOwed = await this.isWaitPayOwedAfterMove(dbDelivery, endedAt)

        // Amounts for the new rider first, then the offer, so a failed calculation leaves the
        // delivery with its old rider rather than half moved (spec 0002, flow 1).
        const { totalCost, totalCompensation, fee, feePercentage } =
          await this.deliveryCalculationService.calculateDeliveryAmountsForMatchedCourier({
            deliveryId,
            courierId: newCourierId,
          })

        // Drop the old rider, offer to the new one. The new rider must still accept.
        // An admin's offer has no deadline (spec 0002, AC-3): offerExpiresAt stays null.
        // Written only if the delivery is still where it was read (same status, same rider), so a
        // status change the old rider sent meanwhile is not overwritten (row 61 review). A miss
        // throws, and the catch below records this REASSIGNED as a failed transition.
        // Spec 0064 (AC-4): one write, the new status included, and the REASSIGNED row in the same transaction
        // (writeWithEvent). Before it, the status went in a second write, so for a moment the delivery kept a rider's
        // status with no rider, and a rider's step could land in between.
        const now = new Date()
        // Spec 0068 (AC-2): the dropped rider's award (written by reassignDelivery just before) gets its pay record in this
        // same transaction, so a move that does not land leaves no record and the award is rolled back as before.
        const payout = deliveryEvent.payout ?? null
        const actor = deliveryEvent.actor
        const payRecord = payout
          ? async (tx: Prisma.TransactionClient) => {
              const paidEvent: DeliveryCourierPaidForReassignmentEvent = {
                deliveryId,
                type: EnumDeliveryEventType.COURIER_PAID_FOR_REASSIGNMENT,
                actor,
                source: EnumDeliveryEventSource.OPENCOURIER,
                courierId: droppedCourierId,
                ...eventText('COURIER_PAID_FOR_REASSIGNMENT', {
                  courierId: droppedCourierId,
                  amount: payout.amount,
                  currency: payout.currency,
                  policy: payout.policy,
                  awardId: payout.compensationId,
                }),
              }
              await this.saveRecordInTransaction(paidEvent, newStatus ?? EnumDeliveryStatus.ASSIGNING_COURIER, tx)
            }
          : undefined
        const moved = await this.writeWithEvents(
          deliveryId,
          { status: currentStatus, courierId: droppedCourierId },
          {
            status: newStatus,
            courierId: null,
            matchedCourierId: newCourierId,
            offeredAt: now,
            offerExpiresAt: null,
            // Spec 0048: the new rider's offer is a single one; the stack this job came from stays on its events.
            offerGroupId: null,
            stopSequence: Prisma.DbNull,
            // No rider holds it now (spec 0020): no accept time, no hand back.
            acceptedAt: null,
            handBackUntil: null,
            arrivedAtPickupAt: null,
            totalCost,
            totalCompensation,
            fee,
            feePercentage,
            // Spec 0035 (AC-19): pay is owed for the wait this move ended, marked in the same write.
            ...(waitPayOwed ? { waitPayOwedAt: now } : {}),
          },
          [{ event: deliveryEvent, outcome: { transitionSuccessful: true, oldStatus: currentStatus, newStatus } }],
          payRecord
        )
        if (!moved) {
          throw new CantUpdateDeliveryStatusError(
            `Delivery ${deliveryId} changed while it was being reassigned; nothing was moved`
          )
        }
        await this.followUpReassigned(deliveryEvent, {
          newCourier,
          droppedCourierId,
          oldStatus: currentStatus,
          newStatus,
          offerGroupId: dbDelivery.offerGroupId,
          waitPayOwed,
        })
        return
      }

      switch (newStatus) {
        case EnumDeliveryStatus.CREATED: {
          this.logger.log(`Delivery ${deliveryEvent.deliveryId} was created by: ${deliveryEvent.actor}`)

          break
        }
        case EnumDeliveryStatus.ASSIGNING_COURIER: {
          if (!MATCHING_TRIGGERS.includes(deliveryEvent.type)) {
            // OFFERED and NO_COURIER_AVAILABLE are written by this service inside this case, never
            // processed as events. One arriving here would start matching from its own record.
            this.logger.warn(
              `${deliveryEvent.type} is recorded by DeliveryEventService itself, not processed; ignored for delivery ${deliveryId}`
            )
            break
          }

          // A delivery already offered or taken cannot be matched again. Refused before anything is
          // saved, so the catch below records this event as failed (as it did before spec 0002).
          if (dbDelivery.matchedCourierId || dbDelivery.courierId) {
            throw new DeliveryOfferAlreadyMatchedException(
              `Delivery ${deliveryId} is already offered to ${dbDelivery.matchedCourierId ?? dbDelivery.courierId}`
            )
          }

          if (deliveryEvent.type === EnumDeliveryEventType.REJECTED) {
            this.logger.log(`Delivery ${deliveryEvent.deliveryId} was rejected by: ${deliveryEvent.courierId}`)
          }

          // The triggering event (CREATED, REJECTED, OFFER_EXPIRED) is saved first, whatever matching
          // finds. Before spec 0002 a decline that found nobody free was never saved at all.
          await this.updateDeliveryAndSendNotifications(deliveryEvent, newStatus, currentStatus)

          await this.offerOrWait(deliveryId)
          break
        }
        case EnumDeliveryStatus.ACCEPTED: {
          this.logger.log(`Delivery ${deliveryEvent.deliveryId} was accepted by: ${deliveryEvent.actor}`)

          const courierId = deliveryEvent.courierId
          if (!courierId) {
            throw new NotFoundException('Courier ID is required for dispatching')
          }

          // The accepted offer no longer has a deadline. offeredAt stays as the record of when it went out.
          // Written with the status in one conditional write (decision 32.17), so an accept that lost
          // the race to a cancel leaves no rider on the cancelled delivery.
          // Spec 0020: the accept time and the end of the free hand back, stored now so a later change
          // of the setting never moves a running minute (0 seconds: no hand back).
          // A setting that cannot be read must never cost a rider their accept (value 4): the
          // default window is used and the failure logged.
          let handBackSeconds = DEFAULT_HAND_BACK_SECONDS
          try {
            handBackSeconds = await this.configDomainService.instanceConfig.getHandBackSeconds()
          } catch (error) {
            this.logger.warn(
              `Could not read handBackSeconds while accepting ${deliveryEvent.deliveryId}: ${errorSummaryForLog(error)}`
            )
          }
          // Taken after the read, so a slow read does not shorten the window (row 71 review).
          const acceptedAt = new Date()
          await this.updateDeliveryAndSendNotifications(deliveryEvent, newStatus, currentStatus, {
            courierId,
            offerExpiresAt: null,
            acceptedAt,
            handBackUntil: handBackSeconds > 0 ? new Date(acceptedAt.getTime() + handBackSeconds * 1000) : null,
            // Spec 0033 (AC-7): someone took it, so the hold after a rider left is over.
            undispatchedAt: null,
          })

          const courier = await this.courierRepository.findByIdOrThrow(courierId)

          if (courier.status === EnumCourierStatus.LAST_CALL) {
            // Spec 0040 (AC-1): recorded as LAST_CALL_ACCEPTED. The accept is already saved, so a failure
            // here is logged and the accept kept: the rider stays on Last Call, which gets no new offers.
            try {
              const changed = await this.courierRepository.changeStatus(
                courierId,
                EnumCourierStatus.OFFLINE,
                EnumCourierStatusChangeCause.LAST_CALL_ACCEPTED
              )
              // Spec 0066 (AC-6): the rider's phone stops tracking at once, even asleep.
              await this.courierStatusNoticeService?.afterChange(
                courierId,
                EnumCourierStatus.OFFLINE,
                EnumCourierStatusChangeCause.LAST_CALL_ACCEPTED,
                changed
              )
            } catch (error) {
              this.logger.error(
                `Could not set courier ${courierId} Offline after their Last Call accept: ${errorSummaryForLog(error)}`
              )
            }
            // An Offline rider holds no offers (spec 0002, AC-6): any other open one moves on.
            await this.endOpenOffersForCourier(courierId)
          }
          break
        }
        case EnumDeliveryStatus.DISPATCHED: {
          this.logger.log(`Delivery ${deliveryEvent.deliveryId} was dispatched by: ${deliveryEvent.actor}`)

          const courierId = dbDelivery.courierId
          if (!courierId) {
            throw new NotFoundException('Courier ID is required for dispatching')
          }

          // With the status, in its conditional write (decision 32.17).
          await this.updateDeliveryAndSendNotifications(deliveryEvent, newStatus, currentStatus, { courierId })
          break
        }
        case EnumDeliveryStatus.ON_THE_WAY: {
          this.logger.log(`Delivery ${deliveryEvent.deliveryId} was marked as on the way  by: ${deliveryEvent.actor}`)

          const courierId = dbDelivery.courierId
          if (!courierId) {
            throw new NotFoundException('Courier ID is required for dispatching')
          }

          // With the status, in its conditional write (decision 32.17).
          await this.updateDeliveryAndSendNotifications(deliveryEvent, newStatus, currentStatus, { courierId })
          break
        }
        case EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION:
          this.logger.log(
            `Delivery ${deliveryEvent.deliveryId}, courier has arrived at pickup location: ${deliveryEvent.actor}`
          )

          // Spec 0033: the rider's clock at the restaurant starts here; the tap time if signal was bad.
          await this.updateDeliveryAndSendNotifications(deliveryEvent, newStatus, currentStatus, {
            arrivedAtPickupAt: deliveryEvent.occurredAt ?? new Date(),
          })
          break
        case EnumDeliveryStatus.PICKED_UP:
          this.logger.log(`Delivery ${deliveryEvent.deliveryId} was picked up by: ${deliveryEvent.actor}`)

          // Spec 0033: a delivery can change hands even after pickup, so the event names who picked it up.
          if (deliveryEvent.type === EnumDeliveryEventType.PICKED_UP) {
            deliveryEvent.courierId = dbDelivery.courierId
          }
          // The tap time when the step waited on the phone for signal (spec 0009, AC-12).
          const pickedUpAt = deliveryEvent.occurredAt ?? new Date()
          // Row 405: the event is saved after the mark below, so without this its time would be later than the mark's and
          // the wait would look as if it never ended.
          deliveryEvent.occurredAt = pickedUpAt
          const waitPayOwed = await this.isWaitPayOwed(dbDelivery, pickedUpAt)
          // Row 242: from pickup on, the estimated delivery time is the pickup moment plus the route minutes. It rides
          // in the status write, so a pickup that lost its race moves nothing, and the PICKED_UP record says why it moved.
          const routeMinutes = await readRouteMinutes(this.deliveryRepository, dbDelivery.deliveryQuoteId, this.logger)
          const dropoffEta = etaFrom(pickedUpAt, routeMinutes)
          await this.updateDeliveryAndSendNotifications(deliveryEvent, newStatus, currentStatus, {
            pickupReadyAt: pickedUpAt,
            ...(dropoffEta ? { dropoffEta } : {}),
            ...(waitPayOwed ? { waitPayOwedAt: new Date() } : {}),
          })
          if (waitPayOwed) await this.settleWaitPay(deliveryId)
          break
        case EnumDeliveryStatus.COURIER_ARRIVED_AT_DROPOFF_LOCATION:
          this.logger.log(
            `Delivery ${deliveryEvent.deliveryId}, courier has arrived at dropoff location: ${deliveryEvent.actor}`
          )

          await this.updateDeliveryAndSendNotifications(deliveryEvent, newStatus, currentStatus)
          break
        case EnumDeliveryStatus.DROPPED_OFF:
          this.logger.log(`Delivery ${deliveryEvent.deliveryId} was dropped off by: ${deliveryEvent.actor}`)

          // The tap time when the step waited on the phone for signal (spec 0009, AC-12).
          const droppedOff = await this.updateDeliveryAndSendNotifications(deliveryEvent, newStatus, currentStatus, {
            dropoffReadyAt: deliveryEvent.occurredAt ?? new Date(),
          })
          // Spec 0068 (AC-3, AC-7): one delivery pays one rider once. Before matching, and never able to undo the drop off.
          if (droppedOff.courierId) await this.settlePayoutsAtDropOffGuarded(deliveryEvent.deliveryId, droppedOff.courierId)
          // The rider is free again: offer them (or anyone) a delivery that is waiting (spec 0002, AC-7).
          await this.matchWaitingDeliveries()
          break
        case EnumDeliveryStatus.FAILED: {
          // The reason is free text and stays on the event row (row 95): the log names the delivery only.
          this.logger.log(`Delivery ${deliveryEvent.deliveryId} has failed`)

          await this.endDelivery(dbDelivery, deliveryEvent, newStatus, currentStatus)
          break
        }
        case EnumDeliveryStatus.CANCELED: {
          this.logger.log(`Delivery ${deliveryEvent.deliveryId} was canceled by: ${deliveryEvent.actor}`)

          await this.cancelDelivery(dbDelivery, deliveryEvent, currentStatus)
          break
        }
        default:
          this.logger.warn(`Received an unsupported order status event: ${eventLogLine(deliveryEvent)}`)
      }
    } catch (error) {
      this.logger.error(
        `Delivery status transition failed for event ${eventLogLine(deliveryEvent)}: ${errorSummaryForLog(error)}`,
        describeErrorForLog(error).stack
      )
      await this.saveDeliveryEvent(deliveryEvent, {
        transitionSuccessful: false,
        oldStatus: currentStatus, // the status the Delivery was in when the attempt failed
        newStatus, // the status the state machine said the attempt was heading for
        // The error's own sentence, a developer's English kept untranslated as a note. Row 143: never a Prisma
        // error's message, which can repeat the call's data (a name, a phone) into the audit record riders and
        // admins read; that one is noted by its name and code only (errorNoteForRecord).
        // Spec 0055 (AC-7): an admin's finish that lost its race at the write is worded as the admin's.
        text:
          (error instanceof CantUpdateDeliveryStatusError ? adminFinishTooLateText(deliveryEvent) : null) ??
          eventText('TRANSITION_FAILED', { note: errorNoteForRecord(error) }),
      })
    }
  }

  // Spec 0043 (AC-6, review fix): the offer is written under a lock on the rider with their box
  // measured inside it. Past a full box without `confirmOverCapacity` it answers 409 with the numbers;
  // confirmed, it returns the numbers measured at the write, for the record of the override.
  async offerDeliveryToCourierAsAdmin(
    deliveryId: string,
    courierId: string,
    message?: string,
    confirmOverCapacity = false,
    // Spec 0044 (AC-6): the admin, named in the offer's reason.
    adminUserId: string | null = null
  ): Promise<{ heldUnits: number; deliveryUnits: number }> {
    // A heat or storm stop binds admins too (spec 0014, AC-4, decision 29.1): restart dispatch first.
    await this.refuseIfDispatchStopped()
    const delivery = await this.deliveryRepository.findByIdOrThrow(deliveryId)

    if (!delivery.partnerId) {
      throw new DeliveryNotFoundException(`Delivery ${deliveryId} not found`)
    }

    if (delivery.courierId) {
      throw new CantUpdateDeliveryStatusError(ORDER_HAS_RIDER_MESSAGE)
    }

    if (
      delivery.status !== EnumDeliveryStatus.CREATED &&
      delivery.status !== EnumDeliveryStatus.ASSIGNING_COURIER
    ) {
      throw new CantUpdateDeliveryStatusError(
        `Delivery ${deliveryId} cannot be assigned manually from status ${delivery.status}`
      )
    }

    const courier = await this.courierRepository.findByIdOrThrow(courierId)
    const oldStatus = delivery.status
    const previousOffer = {
      matchedCourierId: delivery.matchedCourierId,
      offeredAt: delivery.offeredAt,
      offerExpiresAt: delivery.offerExpiresAt,
    }
    // The open offer this one replaces, if another rider holds one: they are told it moved (below).
    const replacedCourierId =
      delivery.status === EnumDeliveryStatus.ASSIGNING_COURIER &&
      delivery.matchedCourierId &&
      delivery.matchedCourierId !== courierId
        ? delivery.matchedCourierId
        : null

    // Amounts first, then the offer, so a failed calculation leaves no offer behind.
    const deliveryAmounts = await this.deliveryCalculationService.calculateDeliveryAmountsForMatchedCourier({
      deliveryId,
      courierId,
    })
    const { totalCost, totalCompensation, fee, feePercentage } = deliveryAmounts

    // The race rule (spec 0002) applies to the admin override too: written only if the delivery is
    // still as it was read (same status, nobody took it, the same offer or none open), and the
    // status goes in the same write, so a rider's accept landing in between can never be undone by
    // a later status write. An admin's offer never expires (AC-3), whatever the setting.
    const offeredAt = new Date()
    const claim = await this.deliveryRepository.claimForRiderWithinBox(
      deliveryId,
      courierId,
      {
        status: delivery.status,
        courierId: null,
        matchedCourierId: delivery.matchedCourierId,
        offeredAt: delivery.offeredAt,
      },
      {
        status: EnumDeliveryStatus.ASSIGNING_COURIER,
        matchedCourierId: courierId,
        offeredAt,
        offerExpiresAt: null,
        // Spec 0048: an admin's offer is a single one, even when it moves one order of an open stack.
        offerGroupId: null,
        stopSequence: Prisma.DbNull,
        totalCost,
        totalCompensation,
        fee,
        feePercentage,
      },
      confirmOverCapacity,
      undefined,
      // Row 219: an Offline rider is refused again under the rider's lock (the check before was a read).
      true
    )
    if (claim.outcome === 'BOX_FULL') {
      throw new BoxOverCapacityException(claim.heldUnits, claim.deliveryUnits)
    }
    // Spec 0048 (cross check 10): never a third delivery, and no confirm passes it.
    if (claim.outcome === 'TWO_HELD') {
      throw new ConflictException(THIRD_DELIVERY_REFUSED_SENTENCE)
    }
    // Spec 0051 (cross check 7): an admin cannot give work to a deactivated rider.
    if (claim.outcome === 'DEACTIVATED') {
      throw new ConflictException(RIDER_DEACTIVATED_SENTENCE)
    }
    // Row 219: the rider went Offline after the admin's check; measured under the lock.
    if (claim.outcome === 'OFFLINE') {
      throw new ConflictException(RIDER_OFFLINE_SENTENCE)
    }
    // Spec 0046 (AC-4): the rider holds another leg of this order, measured under the lock.
    if (claim.outcome === 'SIBLING_LEG') {
      throw new ConflictException(SIBLING_LEG_HELD_SENTENCE)
    }
    if (claim.outcome === 'NOT_WAITING') {
      throw new CantUpdateDeliveryStatusError(ORDER_CHANGED_WHILE_OFFERING_MESSAGE)
    }

    // Spec 0048 (AC-5): this order left an open stack, so the other order stays offered to its rider alone.
    if (delivery.offerGroupId) {
      await this.releaseStackPartners(delivery.offerGroupId, deliveryId)
    }

    try {
      const updatedDelivery = await this.deliveryRepository.findByIdOrThrow(deliveryId)

      const auditEvent: DeliveryConfirmedEvent = {
        deliveryId,
        type: EnumDeliveryEventType.CONFIRMED,
        actor: EnumEventActor.ADMIN,
        source: EnumDeliveryEventSource.OPENCOURIER,
        // The admin's own words, if any, travel untranslated as a note (spec 0054, cross check 5).
        ...(message
          ? eventText('ADMIN_OFFERED_WITH_NOTE', { courierId, note: message })
          : eventText('ADMIN_OFFERED', { courierId })),
      }

      await this.saveDeliveryEvent(auditEvent, {
        transitionSuccessful: true,
        oldStatus,
        newStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
      })
      await this.saveOfferedEvent(
        deliveryId,
        courierId,
        EnumEventActor.ADMIN,
        null,
        replacedCourierId,
        [],
        adminOfferReason(adminUserId)
      )
      // The delivery is no longer waiting, so its backstop retry is not needed.
      await this.removeNoCourierRetry(deliveryId)

      if (updatedDelivery.partnerId) {
        await this.notifyPartner(
          updatedDelivery.partnerId,
          EnumDeliveryStatus.ASSIGNING_COURIER,
          oldStatus,
          auditEvent
        )
      }

      await this.sendOfferToRider(courier, updatedDelivery)
    } catch (error) {
      // Give the previous offer back, but only if this admin offer is still the one in place (a rider
      // may have accepted it meanwhile, and that must stand).
      await this.deliveryRepository.updateIfMatches(
        deliveryId,
        { status: EnumDeliveryStatus.ASSIGNING_COURIER, matchedCourierId: courierId, offeredAt, courierId: null },
        previousOffer
      )
      throw error
    }

    // The rider whose open offer was replaced drops it from their screen now. Their own expiry job,
    // if any, finds the offer changed and does nothing. They are not put on the skip list: an admin
    // moved the offer, the rider did nothing (value 5).
    if (replacedCourierId) {
      try {
        const replacedCourier = await this.courierRepository.findById(replacedCourierId)
        if (replacedCourier) {
          await this.sendOfferEndedToRider(replacedCourier, {
            deliveryId,
            reason: 'MOVED',
            offeredAt: previousOffer.offeredAt?.toISOString() ?? null,
          })
        }
      } catch (error) {
        this.logger.error(
          `Could not tell courier ${replacedCourierId} that the offer of ${deliveryId} moved: ${errorSummaryForLog(
            error
          )}`
        )
      }
    }
    return { heldUnits: claim.heldUnits, deliveryUnits: claim.deliveryUnits }
  }

  // ---------------------------------------------------------------------------------------------
  // Offers that end on their own (spec 0002)
  // ---------------------------------------------------------------------------------------------

  // Called by both controllers that change a rider's status (the rider's own PATCH courier/status
  // and the admin courier update), after the new status is saved. Offline ends the rider's open
  // offers; any other status means they may take work, so waiting deliveries are matched again.
  async handleCourierStatusChanged(courierId: string, status: EnumCourierStatus): Promise<void> {
    if (status === EnumCourierStatus.OFFLINE) {
      await this.endOpenOffersForCourier(courierId)
      // Spec 0038 (AC-15): an open offer kept the rider busy when the Offline statement ran, so their
      // position stayed; with the offers ended, erase it now if they hold no job.
      try {
        await this.courierRepository.clearLocationIfOfflineAndFree(courierId)
      } catch (error) {
        this.logger.error(`Could not erase the position of Offline courier ${courierId}: ${errorSummaryForLog(error)}`)
      }
    } else {
      await this.matchWaitingDeliveries()
    }
  }

  // A rider went Offline (or logged out): every offer they still hold ends at once and moves on to
  // the next rider, automatic and admin offers alike, whether expiry is on or off (AC-6).
  // Called from the controllers, not from CourierDomainService.updateStatus, because this service
  // already depends on the courier domain through matching and the reverse would be a cycle.
  // Never throws: the rider's status change has already happened and must not be reported as failed.
  async endOpenOffersForCourier(courierId: string): Promise<void> {
    let openOffers: DeliveryEntity[]
    try {
      openOffers = await this.deliveryRepository.findOpenOffersForCourier(courierId)
    } catch (error) {
      this.logger.error(
        `Could not look up open offers of courier ${courierId}: ${errorSummaryForLog(error)}`,
        describeErrorForLog(error).stack
      )
      return
    }

    for (const delivery of openOffers) {
      try {
        await this.endOffer({
          deliveryId: delivery.id,
          courierId,
          offeredAt: delivery.offeredAt,
          reason: 'OFFLINE',
          text: eventText('RIDER_WENT_OFFLINE', {}),
        })
      } catch (error) {
        this.logger.error(
          `Could not end offer of delivery ${delivery.id}: ${errorSummaryForLog(error)}`,
          describeErrorForLog(error).stack
        )
      }
    }
  }

  // A rider became free (went Online, or finished a delivery): offer the longest waiting delivery
  // that someone can take (AC-7, flow 5). One rider coming free frees one moped, so the loop stops
  // at the first offer that goes out; the other waiting deliveries keep their backstop retries.
  // Never throws, for the same reason as above.
  async matchWaitingDeliveries(): Promise<void> {
    let waitingIds: string[]
    try {
      waitingIds = await this.deliveryRepository.findIdsWaitingForCourierOldestFirst()
    } catch (error) {
      this.logger.error(
        `Could not look up deliveries waiting for a rider: ${errorSummaryForLog(error)}`,
        describeErrorForLog(error).stack
      )
      return
    }

    for (const deliveryId of waitingIds) {
      let result: OfferStepResult
      try {
        result = await this.offerToNextCourier(deliveryId)
      } catch (error) {
        // Row 203: offered or taken meanwhile (another rider coming free, a sweep, an admin); nothing to report. The
        // matcher has logged which.
        if (error instanceof DeliveryOfferAlreadyMatchedException) continue
        this.logger.error(
          `Offering waiting delivery ${deliveryId} failed: ${errorSummaryForLog(error)}`,
          describeErrorForLog(error).stack
        )
        continue
      }
      // One offer per rider coming free (scope row 61 review): without this stop the same rider was
      // offered every waiting delivery in a row. The busy rule in the matcher now also counts an open
      // offer, so this is a second belt for two matchers running at once.
      if (result === 'OFFERED') break
      // Nobody for this one most likely means nobody for the rest. Not certain (a newer delivery may
      // sit near a rider the 20 km rule kept from this one), but every waiting delivery has its own
      // backstop retry pending, which finds that rider within noCourierRetrySeconds.
      if (isNobody(result)) break
      // Dispatch is stopped (spec 0014): nothing is offered to anyone until it restarts.
      if (result === 'STOPPED') break
    }
  }

  // The offer-expiry job (flow 2). Ends the offer only if it is still the very offer the job was
  // made for and its deadline has passed; any other state means it was answered, re-offered or
  // cancelled first, and the job does nothing (AC-5).
  async handleOfferExpiryJob(payload: OfferExpiryJobPayload): Promise<void> {
    const offeredAt = new Date(payload.offeredAt)
    if (Number.isNaN(offeredAt.getTime())) {
      this.logger.warn(`offer-expiry job with a bad offeredAt ignored: ${JSON.stringify(payload)}`)
      return
    }

    const delivery = await this.deliveryRepository.findById(payload.deliveryId)
    if (!delivery?.offeredAt || !delivery.offerExpiresAt) {
      return
    }

    // The deadline this offer was given, which is not necessarily today's setting.
    const seconds = Math.round((delivery.offerExpiresAt.getTime() - delivery.offeredAt.getTime()) / 1000)

    await this.endOffer({
      deliveryId: payload.deliveryId,
      courierId: payload.courierId,
      offeredAt,
      reason: 'EXPIRED',
      text: eventText('OFFER_EXPIRED_AFTER', { seconds }),
    })
  }

  // The backstop retry for a delivery nobody could take (flow 6). Riders leaving a skip list free
  // up on no event of their own, so this timer is what finds them.
  async handleNoCourierRetryJob(payload: NoCourierRetryJobPayload): Promise<void> {
    const delivery = await this.deliveryRepository.findById(payload.deliveryId)
    if (
      !delivery ||
      delivery.status !== EnumDeliveryStatus.ASSIGNING_COURIER ||
      delivery.matchedCourierId ||
      delivery.courierId
    ) {
      // Offered, taken or ended meanwhile: the chain of retries stops here.
      return
    }

    let result: OfferStepResult
    try {
      result = await this.offerToNextCourier(payload.deliveryId)
    } catch (error) {
      // Row 203: offered or taken between the check above and the matcher's read. Its own offer timer or rider looks after
      // it, so the chain of retries stops here, as it does above.
      if (error instanceof DeliveryOfferAlreadyMatchedException) return
      this.logger.error(
        `Retrying delivery ${payload.deliveryId} failed: ${errorSummaryForLog(error)}`,
        describeErrorForLog(error).stack
      )
      result = 'NO_COURIER'
    }

    // Still nobody: try again later. No new event, it is the same waiting spell.
    if (isNobody(result)) {
      await this.scheduleNoCourierRetry(payload.deliveryId)
    }
  }


  // Row 144: the co-op's skip time (offerSkipMinutes) in seconds, the unit the skip list's Redis key expires in.
  private async offerSkipSeconds(): Promise<number> {
    return (await this.configDomainService.instanceConfig.getOfferSkipMinutes()) * 60
  }

  // Ends one open offer with OFFER_EXPIRED (the deadline passed, or the rider went offline). The
  // conditional update is the race rule: it clears the offer only if the delivery is still offered
  // to this rider, by this very offer, and nobody has taken it. Returns how many offers it ended: 0 or
  // 1, or 2 for a stack. Spec 0048 (AC-5): a delivery of an open stack ends with its partner, the first
  // call ending both and any later one finding nothing to do (cross check 9: idempotent); each rider is
  // skip listed for each delivery on its own list, as for a single offer.
  private async endOffer(args: {
    deliveryId: string
    courierId: string
    offeredAt: Date | null
    reason: OfferEndedReason
    text: EventText
  }): Promise<number> {
    const { deliveryId, courierId, reason, text } = args

    const stillThisOffer: Prisma.DeliveryWhereInput = {
      status: EnumDeliveryStatus.ASSIGNING_COURIER,
      matchedCourierId: courierId,
      offeredAt: args.offeredAt,
      courierId: null,
    }
    if (reason === 'EXPIRED') {
      // Only an offer that has a deadline, and only once it has passed. An admin offer (no deadline)
      // can therefore never be ended by a job, stray or not (AC-3).
      stillThisOffer.offerExpiresAt = { lte: new Date() }
    }

    // Spec 0048: the deliveries this offer covers. A single offer is itself; an open stack is both of its
    // deliveries still offered to this rider by this offer, the earlier created first (cross check 9: it
    // is matched again first). A failed read ends this delivery alone, as before stacks existed.
    const ids = await this.idsCoveredByOffer(deliveryId, courierId, args.offeredAt)
    const isStack = ids.length > 1

    // Every write first, then the follow ups, so neither delivery of a stack is matched again while the
    // other still holds the rider.
    // Row 141 reviews: a write that throws does not stop the others, and what did end is still followed up,
    // so a stack whose second write failed never leaves the first cleared with no OFFER_EXPIRED row. Only a
    // call that ended nothing throws (the expiry job then retries). When one of a stack ended, the other's own
    // expiry job ends it (each delivery keeps its own timer), so the error is logged, not thrown: a throw would
    // only retry a job that now finds nothing to end, and make a dispatch stop miscount what it ended.
    const ended: string[] = []
    let failedWrite: { error: unknown } | null = null
    for (const id of ids) {
      // Spec 0062: each delivery's OFFER_EXPIRED is saved with its own write, in one transaction.
      const expiredEvent: DeliveryOfferExpiredEvent = {
        deliveryId: id,
        type: EnumDeliveryEventType.OFFER_EXPIRED,
        actor: EnumEventActor.SYSTEM,
        source: EnumDeliveryEventSource.OPENCOURIER,
        courierId,
        ...(isStack ? stackVariantOf(text) : text),
      }
      try {
        if (await this.endOneOffer(id, courierId, reason, stillThisOffer, expiredEvent)) ended.push(id)
      } catch (error) {
        failedWrite ??= { error }
      }
    }
    if (ended.length === 0) {
      if (failedWrite) throw failedWrite.error
      return 0
    }

    // Cross check 9: a stack declined or missed is not offered as the same pair again for stackPairBlockMinutes. Not
    // after Offline or a dispatch stop: the rider never judged the pair. Keyed on the pair, not on what this
    // call ended, so two expiry jobs that each ended one half still block it.
    if (isStack && reason === 'EXPIRED') await this.blockStackPair(ids)

    for (const id of ended) {
      await this.followUpEndedOffer(id, courierId, args.offeredAt, reason)
    }
    if (failedWrite) {
      this.logger.error(
        `Ended ${ended.length} of the ${ids.length} offers of delivery ${deliveryId}'s stack; the rest are left to their own expiry: ${errorSummaryForLog(failedWrite.error)}`
      )
    }
    return ended.length
  }

  // Spec 0058: an admin ends one delivery's open offer as their own act. Only the offer the admin saw (the rider and
  // the offer time they sent) is ended, through the same conditional write as an expiry: the rider goes on this
  // delivery's skip list (no decline is recorded, nothing is counted), a stack partner stays offered alone, the
  // rider's phones are told quietly, OFFER_WITHDRAWN is saved directly as a success, and matching runs again.
  async withdrawOfferAsAdmin(args: {
    deliveryId: string
    courierId: string
    offeredAt: Date | null
    admin: string
    note: string | null
    // Spec 0069 (AC-4): run after the open offer checks and before the write (the held job check, which may refuse), and
    // right after the write, before anything else (the admin's Offline step, which must not throw).
    beforeWrite?: () => Promise<void>
    beforeMatching?: () => Promise<void>
  }): Promise<void> {
    const { deliveryId, courierId, offeredAt, admin, note } = args
    const delivery = await this.deliveryRepository.findById(deliveryId)
    // agy GA review: the project's 404 (an ApiException), which ErrorLoggingInterceptor does not log as an error.
    if (!delivery) throw new DeliveryNotFoundException('Delivery not found')
    // AC-6: an open offer, and the very one the admin saw. `getTime` compares the moments (two Dates never ===).
    const sameOfferedAt =
      offeredAt === null ? delivery.offeredAt === null : delivery.offeredAt?.getTime() === offeredAt.getTime()
    if (
      delivery.status !== EnumDeliveryStatus.ASSIGNING_COURIER ||
      delivery.courierId !== null ||
      delivery.matchedCourierId !== courierId ||
      !sameOfferedAt
    ) {
      throw new ConflictException(OFFER_NOT_OPEN_SENTENCE)
    }
    // Spec 0069 (AC-4, agy review): after the 404 and the open offer check, so a missing order or an offer already gone
    // answers as it always did; before the write, so a refusal changes nothing.
    if (args.beforeWrite) await args.beforeWrite()

    // AC-6, AC-7: the write itself is the guarantee. An accept, an expiry or another withdraw landing first makes it
    // change nothing, and that is the same 409. `null` here is a real "is null" condition.
    const stillThisOffer: Prisma.DeliveryWhereInput = {
      status: EnumDeliveryStatus.ASSIGNING_COURIER,
      matchedCourierId: courierId,
      offeredAt,
      courierId: null,
    }
    // AC-1: saved as a success with the write itself (spec 0062: one transaction), never through processDeliveryEvent, so a
    // matcher offering the order to someone else in between can never turn the admin's act into a failed row.
    const withdrawnEvent: DeliveryOfferWithdrawnEvent = {
      deliveryId,
      type: EnumDeliveryEventType.OFFER_WITHDRAWN,
      actor: EnumEventActor.ADMIN,
      source: EnumDeliveryEventSource.OPENCOURIER,
      courierId,
      ...(note
        ? eventText('OFFER_WITHDRAWN_BY_ADMIN_WITH_REASON', { admin, courierId, note })
        : eventText('OFFER_WITHDRAWN_BY_ADMIN', { admin, courierId })),
    }
    if (!(await this.endOneOffer(deliveryId, courierId, 'WITHDRAWN', stillThisOffer, withdrawnEvent))) {
      throw new ConflictException(OFFER_NOT_OPEN_SENTENCE)
    }

    // AC-5: on a stack only this delivery's offer ended; the other order stays offered to the rider alone.
    if (delivery.offerGroupId) await this.releaseStackPartners(delivery.offerGroupId, deliveryId)

    // Spec 0069 (AC-4, agy review): the rider set Offline, if asked, at once, before the notice and before matching, so
    // the dead phone is never free and Online while the notice goes out.
    if (args.beforeMatching) await args.beforeMatching()

    // AC-4: the rider's phones drop the card and its alert, with no notice.
    try {
      const courier = await this.courierRepository.findById(courierId)
      if (courier) {
        await this.sendOfferEndedToRider(courier, {
          deliveryId,
          reason: 'WITHDRAWN',
          offeredAt: offeredAt?.toISOString() ?? null,
        })
      }
    } catch (error) {
      const why = errorSummaryForLog(error)
      this.logger.error(`Could not tell courier ${courierId} that the offer of ${deliveryId} was withdrawn: ${why}`)
    }

    // AC-3: matching again at once (a delivery a matcher already offered meanwhile is not matched twice), then the
    // backstop retry if nobody was offered it (also while a dispatch stop is on).
    try {
      await this.offerOrWait(deliveryId)
    } catch (error) {
      this.logger.error(`Matching after the withdraw of ${deliveryId} failed: ${errorSummaryForLog(error)}`)
    }
    await this.ensureBackstopIfStillWaiting(deliveryId)
  }

  // Spec 0048: which deliveries one offer to this rider covers (see endOffer). Never throws.
  private async idsCoveredByOffer(deliveryId: string, courierId: string, offeredAt: Date | null): Promise<string[]> {
    try {
      const delivery = await this.deliveryRepository.findById(deliveryId)
      if (!delivery?.offerGroupId) return [deliveryId]
      const members = await this.deliveryRepository.findOpenGroupMembers(delivery.offerGroupId, courierId, offeredAt)
      const ids = members.map((member) => member.id)
      return ids.includes(deliveryId) ? ids : [deliveryId]
    } catch (error) {
      this.logger.error(
        `Could not read the stack of delivery ${deliveryId}; ending its offer alone: ${errorSummaryForLog(error)}`
      )
      return [deliveryId]
    }
  }

  // The write half of ending one delivery's offer: the skip list, then the conditional clear. Returns
  // whether this call ended it. Throws only when the write itself fails (the skip entry taken back first, unless the
  // write landed all the same: row 196).
  private async endOneOffer(
    deliveryId: string,
    courierId: string,
    reason: OfferEndedReason,
    stillThisOffer: Prisma.DeliveryWhereInput,
    // Spec 0062: the act's record (OFFER_EXPIRED, or OFFER_WITHDRAWN for an admin's withdraw), saved with the write.
    event: DeliveryOfferExpiredEvent | DeliveryOfferWithdrawnEvent
  ): Promise<boolean> {
    // Skipped for this delivery like a decline (the same list, for the co-op's offerSkipMinutes). Added BEFORE the offer is
    // cleared, so a matcher running in between (a rider coming Online, a retry) cannot offer the
    // delivery straight back to this rider. Nothing else about the rider changes: no count, no
    // status change (value 5). A failed write here must not stop the delivery moving on, so it is
    // logged and the rider may simply be offered it again.
    // An offer ended because dispatch stopped is not the rider's miss (spec 0014, AC-5): no skip list.
    // The claim is the entry this call wrote (spec 0060), null when none was written.
    let claim: SkipListClaim | null = null
    if (reason !== 'STOPPED') {
      try {
        claim = await addCourierToRejectedList(this.cacheService, deliveryId, courierId, await this.offerSkipSeconds())
      } catch (error) {
        this.logger.error(
          `Could not add courier ${courierId} to the skip list of ${deliveryId}: ${errorSummaryForLog(error)}`
        )
      }
    }

    // Spec 0062: the clear and the act's record commit together, or neither does. The status stays ASSIGNING_COURIER
    // (STATE_MACHINE: an ended offer keeps looking for a rider).
    let ended: boolean
    try {
      ended = await this.writeWithEvent(
        deliveryId,
        stillThisOffer,
        {
          matchedCourierId: null,
          offeredAt: null,
          offerExpiresAt: null,
          // Spec 0048: an ended offer is no longer part of a stack.
          offerGroupId: null,
          stopSequence: Prisma.DbNull,
        },
        event,
        offerEndedOutcome(event.type)
      )
    } catch (error) {
      // Row 196: taken back only if the write did not land; the error goes on either way.
      if (claim) await this.undoSkipListEntryAfterThrownWrite(deliveryId, claim, 'offer end')
      throw error
    }
    if (!ended) {
      // The offer had already changed, so this rider's turn did not end here. Take back only the
      // entry this call wrote; one a racing decline wrote is not ours to remove (spec 0060).
      if (claim) await this.undoSkipListEntry(deliveryId, claim)
      this.logger.log(`Offer of delivery ${deliveryId} to courier ${courierId} had already changed; nothing ended`)
    }
    return ended
  }

  // Spec 0064 (AC-5): what follows a reassignment once its write and its REASSIGNED row committed together. Every step is
  // guarded (or never throws), so none can make processDeliveryEvent save a failed REASSIGNED row beside the successful
  // one. Never throws.
  private async followUpReassigned(
    event: DeliveryReassignedEvent,
    move: {
      newCourier: { id: string; userId: string }
      droppedCourierId: string
      oldStatus: EnumDeliveryStatus
      newStatus: EnumDeliveryStatus
      offerGroupId: string | null
      waitPayOwed: boolean
    }
  ): Promise<void> {
    const deliveryId = event.deliveryId
    // Spec 0048 (cross check 6): this job left its stack (the write took its link), so the order its rider keeps goes
    // on alone, with no stop sequence. Never throws. (Before spec 0064 this ran before the row was saved; nothing in it
    // depends on that order.)
    if (move.offerGroupId) await this.settleStackStops(move.offerGroupId, deliveryId)
    // Spec 0035 (AC-19): the wait this move ended, paid from the mark the write set. Never throws.
    if (move.waitPayOwed) await this.settleWaitPay(deliveryId)

    // Read once more for the notices and the offer. A failed read skips what needs the delivery, but not the offer's
    // record or its push (an admin's offer has no deadline, so nothing else would ever tell the rider).
    let delivery: DeliveryEntity | null = null
    try {
      delivery = await this.deliveryRepository.findByIdOrThrow(deliveryId)
    } catch (error) {
      this.logger.error(`Could not read delivery ${deliveryId} after its reassignment: ${errorSummaryForLog(error)}`)
    }

    // The restaurant's notice and the dropped rider's, as before. Both report the move that committed, so they are sent
    // even if something moved the delivery on since. Neither throws.
    if (delivery) {
      if (delivery.partnerId) await this.notifyPartner(delivery.partnerId, move.newStatus, move.oldStatus, event)
      await this.notifyCourier(move.droppedCourierId, delivery, move.newStatus, move.oldStatus, event)
    }
    // Spec 0070 (AC-1): the dropped rider's phone shows the taken away card, also when the app is closed. Never throws.
    this.offerPushService.jobTakenAway(move.droppedCourierId, deliveryId, 'REASSIGNED')

    // The new rider's offer record, with the admin's reason (spec 0044). The REASSIGNED row already names the new rider,
    // so a failure here loses the reason, not who was offered.
    try {
      await this.saveOfferedEvent(
        deliveryId,
        move.newCourier.id,
        EnumEventActor.ADMIN,
        null,
        null,
        [],
        adminOfferReason(event.adminUserId)
      )
    } catch (error) {
      this.logger.error(
        `Could not record the offer of reassigned delivery ${deliveryId} to courier ${move.newCourier.id}: ${errorSummaryForLog(
          error
        )}`
      )
    }

    if (!delivery) {
      // Push only: it needs ids, not the delivery. newOffer starts the work and returns at once.
      try {
        this.offerPushService.newOffer(move.newCourier.id, deliveryId)
      } catch (error) {
        this.logger.error(`Could not push the offer of delivery ${deliveryId}: ${errorSummaryForLog(error)}`)
      }
      return
    }
    // Cross check 4: a delivery cancelled or taken on since the commit gets no offer pushed for it. Review of row 205: nor
    // one the new rider already took (an accept writes courierId before ACCEPTED), so their phone is not offered it twice.
    if (
      delivery.status !== EnumDeliveryStatus.ASSIGNING_COURIER ||
      delivery.courierId !== null ||
      delivery.matchedCourierId !== move.newCourier.id
    ) {
      this.logger.log(`Delivery ${deliveryId} moved on before its reassignment's offer went out; not sent`)
      return
    }
    try {
      await this.sendOfferToRider(move.newCourier, delivery)
    } catch (error) {
      this.logger.error(
        `Could not send the offer of delivery ${deliveryId} to courier ${move.newCourier.id}: ${errorSummaryForLog(error)}`
      )
    }
  }

  // The follow up half, once the offer is gone and its OFFER_EXPIRED saved with it (spec 0062). Every step is guarded on
  // its own, so a failure in one (the rider lookup, the socket, matching) cannot leave the delivery with nobody looking for
  // a rider. OFFER_EXPIRED is never sent to restaurants, so there is no restaurant notice. Never throws.
  private async followUpEndedOffer(
    deliveryId: string,
    courierId: string,
    offeredAt: Date | null,
    reason: OfferEndedReason
  ): Promise<void> {
    // Tell the rider first, so their screen drops the offer before matching takes its time.
    try {
      const courier = await this.courierRepository.findById(courierId)
      if (courier) {
        await this.sendOfferEndedToRider(courier, { deliveryId, reason, offeredAt: offeredAt?.toISOString() ?? null })
      }
    } catch (error) {
      this.logger.error(
        `Could not tell courier ${courierId} that the offer of ${deliveryId} ended: ${errorSummaryForLog(error)}`
      )
    }

    // Offers the delivery to the next rider, like a decline (what processDeliveryEvent ran after saving it, before spec
    // 0062), unless something else (a cancel) moved it on meanwhile.
    if (!(await this.isStillLookingForRider(deliveryId))) return
    try {
      await this.offerOrWait(deliveryId)
    } catch (error) {
      this.logger.error(
        `Matching after the offer of delivery ${deliveryId} ended failed: ${errorSummaryForLog(error)}`,
        describeErrorForLog(error).stack
      )
    }

    // If that left the delivery waiting with nobody offered (matching failed, or nobody is free),
    // make sure a backstop retry is pending, so it is matched again later.
    await this.ensureBackstopIfStillWaiting(deliveryId)
  }

  // Review of row 201: processDeliveryEvent only matched a delivery still looking for a rider. Between an offer's end
  // and its follow up a cancel (or anything else) can move it on; matching it then would record NO_COURIER_AVAILABLE
  // and arm a retry on a cancelled order, and tell its restaurant it is looking for a rider again. A failed read
  // answers yes: matching reads the delivery itself and fails on its own.
  private async isStillLookingForRider(deliveryId: string): Promise<boolean> {
    try {
      const delivery = await this.deliveryRepository.findById(deliveryId)
      if (delivery && delivery.status !== EnumDeliveryStatus.ASSIGNING_COURIER) {
        this.logger.log(`Delivery ${deliveryId} moved on to ${delivery.status} before its offer's follow up; not matched`)
        return false
      }
    } catch (error) {
      this.logger.error(`Could not read delivery ${deliveryId} before matching it again: ${errorSummaryForLog(error)}`)
    }
    return true
  }

  // Spec 0048 (cross check 9): the two deliveries of a stack the rider declined or missed are not stacked
  // together again for the co-op's stackPairBlockMinutes (row 147); 0 means no block, so nothing is written
  // (Redis refuses an expiry of 0). Never throws: without the block they may simply be paired again.
  private async blockStackPair(ids: string[]): Promise<void> {
    const [one, other] = ids
    if (!one || !other) return
    try {
      const minutes = await this.configDomainService.instanceConfig.getStackPairBlockMinutes()
      if (minutes === 0) return
      await this.cacheService.save<boolean>(stackPairBlockKey(one, other), true, minutes * 60)
    } catch (error) {
      this.logger.error(
        `Could not keep deliveries ${one} and ${other} from being stacked again: ${errorSummaryForLog(error)}`
      )
    }
  }

  // Never throws. A failed read still sets the retry: the retry job checks the delivery itself and
  // does nothing if it is offered or taken by then.
  private async ensureBackstopIfStillWaiting(deliveryId: string): Promise<void> {
    try {
      const delivery = await this.deliveryRepository.findById(deliveryId)
      const stillWaiting =
        delivery?.status === EnumDeliveryStatus.ASSIGNING_COURIER && !delivery.matchedCourierId && !delivery.courierId
      if (!stillWaiting) return
    } catch (error) {
      this.logger.error(`Could not check whether delivery ${deliveryId} still waits: ${errorSummaryForLog(error)}`)
    }
    await this.scheduleNoCourierRetry(deliveryId)
  }

  // Row 196: after an act's conditional write threw. A write can throw after the database committed it (the connection
  // drops on the reply); then the act did take the rider off, and their entry must stay or they could be offered the order
  // straight back. So the delivery is read again: rider still on it (offered or holding) = the write did not land, the
  // entry is taken back as spec 0060 rules; rider off it = it landed (or another act took them off), the entry stays for
  // the full offerSkipMinutes. A failed read takes it back, as before row 196. The read shows the moment it ran; a write
  // that commits even later is not seen. Never throws.
  private async undoSkipListEntryAfterThrownWrite(
    deliveryId: string,
    claim: SkipListClaim,
    act: string
  ): Promise<void> {
    const courierId = courierIdFromSkipListMember(claim)
    let riderOn = true
    try {
      riderOn = await this.deliveryRepository.isRiderOnDelivery(deliveryId, courierId)
    } catch (error) {
      this.logger.error(`Could not read delivery ${deliveryId} after its write failed: ${errorSummaryForLog(error)}`)
    }
    if (!riderOn) {
      // Error, not warn: the act's write may have landed but threw, so its follow up (matching, notices) did not run.
      // Spec 0062 (AC-9): its event commits with the write, so if it landed its record is on the trail, and the minute
      // sweeps offer the order again and settle any wait pay.
      this.logger.error(
        `The ${act} write on delivery ${deliveryId} threw but courier ${courierId} is off the delivery: it may have landed (its record is then on the trail and the sweeps finish its matching and any wait pay), or another act took them off; they stay on its skip list`
      )
      return
    }
    await this.undoSkipListEntry(deliveryId, claim)
  }

  // Never throws: undoing a skip list entry is cleanup, and its failure only means the rider sits
  // out this one delivery for the co-op's skip time (offerSkipMinutes). Spec 0060: it takes back only the
  // entry the act wrote (its claim), never another act's entry for the same rider.
  private async undoSkipListEntry(deliveryId: string, claim: SkipListClaim): Promise<void> {
    try {
      await takeBackSkipListEntry(this.cacheService, deliveryId, claim)
    } catch (error) {
      // Review of row 189: the line names the rider the entry was for, so a stuck entry can be found.
      this.logger.error(
        `Could not take courier ${courierIdFromSkipListMember(claim)} back off the skip list of ${deliveryId}: ${errorSummaryForLog(error)}`
      )
    }
  }

  // For the admin test route (`testing/match-delivery-to-courier`); the partner one is gone (row 289). It
  // used to write matchedCourierId on its own, with no offeredAt, no OFFERED row and no timer; now it runs the same
  // offer step as real matching, so the invariant "offeredAt is set if and only if matchedCourierId is set" holds.
  // Returns the rider offered and the delivery, or undefined when nobody is free (which is recorded
  // like any other "nobody free", with its backstop retry).
  async offerWaitingDeliveryNow(deliveryId: string) {
    // The admin test route offers at once, like a hand offer: no hold (spec 0031).
    const result = await this.offerToNextCourier(deliveryId, { ignoreTiming: true })
    if (isNobody(result)) {
      await this.recordNoCourierAvailable(deliveryId, result === 'NOBODY_FOUND')
      return undefined
    }
    if (result === 'NOT_WAITING') {
      throw new CantUpdateDeliveryStatusError(`Delivery ${deliveryId} is not waiting for a rider`)
    }
    if (result === 'STOPPED') {
      await this.refuseIfDispatchStopped()
    }

    const delivery = await this.deliveryRepository.findByIdOrThrow(deliveryId)
    if (!delivery.matchedCourierId) return undefined // answered or moved on in the meantime
    const courier = await this.courierRepository.findByIdOrThrow(delivery.matchedCourierId)
    return { courier, delivery }
  }

  // Spec 0014, AC-4: an admin's hand offer, a reassignment or a test route during a stop answers
  // 409 with when dispatch restarts.
  async refuseIfDispatchStopped(): Promise<void> {
    const now = new Date()
    const stop = await this.dispatchStopRepository.findOn(now)
    if (stop) throw new DispatchStoppedError(adminRefusedSentence(stop, now))
  }

  // Spec 0022, AC-7: an admin's hand offer or a reassignment to a rider whose SOS is active answers
  // 409 with a sentence. The rider is offerable again once the SOS is not active.
  // A check before the write, not part of it (row 73 review): an SOS that starts in the same few
  // milliseconds slips past, and the worst case is an offer the rider lets expire. Accepted as is.
  // Spec 0051 (cross check 7): an admin hand offer, a reassign and an accept refuse a deactivated rider (409).
  // The claim checks again under the rider's lock; this answers first, in words.
  async refuseIfCourierDeactivated(courierId: string): Promise<void> {
    const courier = await this.courierRepository.findById(courierId)
    if (courier?.deactivatedAt) throw new ConflictException(RIDER_DEACTIVATED_SENTENCE)
  }

  // Spec 0046 (AC-4, cross check 3): an admin path that would give a rider a second leg of an order they
  // already hold a leg of answers 409 before anything is written. The hand offer checks again under the
  // rider's lock (claimForRiderWithinBox); confirmOverCapacity never lets it through.
  async refuseIfCourierHoldsSiblingLeg(courierId: string, deliveryId: string): Promise<void> {
    if (await this.deliveryRepository.holdsSiblingLeg(courierId, deliveryId)) {
      throw new ConflictException(SIBLING_LEG_HELD_SENTENCE)
    }
  }

  // Spec 0051 (row 108 review): after an accept's take. A deactivation holds the rider's row lock from its
  // checks to its commit; this read waits for it. Either the deactivation committed first (true here, and
  // the take is given back), or this read came first and the deactivation then sees the taken delivery as
  // a held job and is refused.
  async isCourierDeactivatedAfterTake(courierId: string): Promise<boolean> {
    return this.courierRepository.isDeactivatedWaitingForLock(courierId)
  }

  // Row 219: an admin's reassign or hand offer to an Offline rider answers 409 before anything is written, since the
  // rider would never see the job (with offer expiry off it would wait on them for good). Last call riders may still
  // take one, as matching allows. The hand offer checks again under the rider's lock (claimForRiderWithinBox). Reassign
  // does not: a rider going Offline between this read and its write (a few queries and a Redis write, up to about 2 s)
  // can still get the offer; accepted (agy's review of row 219), since the offer then shows as unanswered on the board
  // and an admin can withdraw it (row 220 makes that easier).
  async refuseIfCourierOffline(courierId: string): Promise<void> {
    const courier = await this.courierRepository.findById(courierId)
    if (courier?.status === EnumCourierStatus.OFFLINE) throw new ConflictException(RIDER_OFFLINE_SENTENCE)
  }

  // Row 219: a ConflictException, so the error filter adds the sentence's own code, COURIER_IN_SOS, and every app words
  // it in its reader's language (the project's CantUpdateDeliveryStatusError kept its generic code instead). The courier
  // app reads CANT_UPDATE_DELIVERY_STATUS only after the dispatched step, never on an accept (agy's review).
  async refuseIfCourierInSos(courierId: string): Promise<void> {
    if (await this.courierRepository.hasActiveSos(courierId)) {
      throw new ConflictException(SOS_SENTENCES.courierInSos)
    }
  }

  // Spec 0048 (cross check 10): an admin's hand offer or reassign answers 409 when the rider already holds
  // two deliveries besides this one. A read before the write, like refuseIfCourierInSos; the hand offer's
  // claim counts again under the rider's lock.
  async refuseIfCourierHoldsTwo(courierId: string, deliveryId: string): Promise<void> {
    if ((await this.courierRepository.liveDeliveryCount(courierId, deliveryId)) >= MAX_DELIVERIES_HELD) {
      throw new ConflictException(THIRD_DELIVERY_REFUSED_SENTENCE)
    }
  }

  // Spec 0048 (AC-5): the rider declines a stack, by either of its deliveries, and both end: each delivery
  // puts the rider on its own skip list (never the other's), each is cleared in its own conditional write,
  // the two are not stacked together again for stackPairBlockMinutes, and each gets its REJECTED event, which matches
  // it again, the earlier created first (cross check 9). Idempotent: a decline arriving after the stack
  // ended (expired, taken, moved) answers 409 "This offer has ended" and changes nothing.
  async declineStack(delivery: DeliveryEntity, courierId: string): Promise<void> {
    if (!delivery.offerGroupId) throw new OfferHasEndedException()
    const members = await this.deliveryRepository.findOpenGroupMembers(delivery.offerGroupId, courierId, delivery.offeredAt)
    if (!members.some((member) => member.id === delivery.id)) throw new OfferHasEndedException()

    const ended: { member: DeliveryEntity; rejected: DeliveryRejectedEvent }[] = []
    // Spec 0062 (AC-6): a write that throws does not stop the other, as in endOffer; kept by delivery id.
    const failedWrites = new Map<string, unknown>()
    for (const member of members) {
      // Before the offer is cleared, as for a single decline, so a matcher running in between cannot offer
      // it straight back to this rider. A failed write is logged: the decline must still go through.
      // The entry this decline wrote on this member (spec 0060), null when the add failed.
      let claim: SkipListClaim | null = null
      try {
        claim = await addCourierToRejectedList(this.cacheService, member.id, courierId, await this.offerSkipSeconds())
      } catch (error) {
        this.logger.error(
          `Could not add courier ${courierId} to the skip list of ${member.id}: ${errorSummaryForLog(error)}`
        )
      }
      // The stack's other delivery, named in the REJECTED_TOGETHER text.
      const otherId = members.find((other) => other.id !== member.id)?.id
      const rejected: DeliveryRejectedEvent = {
        deliveryId: member.id,
        type: EnumDeliveryEventType.REJECTED,
        actor: EnumEventActor.COURIER,
        courierId,
        source: EnumDeliveryEventSource.OPENCOURIER,
        ...(otherId
          ? eventText('REJECTED_TOGETHER', { courierId, deliveryId: member.id, otherDeliveryId: otherId })
          : eventText('REJECTED', { courierId, deliveryId: member.id })),
      }
      // Spec 0062: this delivery's clear and its REJECTED row commit together, or neither does.
      let declined = false
      try {
        declined = await this.writeWithEvent(
          member.id,
          {
            status: EnumDeliveryStatus.ASSIGNING_COURIER,
            matchedCourierId: courierId,
            offeredAt: delivery.offeredAt,
            courierId: null,
          },
          { matchedCourierId: null, offeredAt: null, offerExpiresAt: null, offerGroupId: null, stopSequence: Prisma.DbNull },
          rejected,
          offerEndedOutcome(EnumDeliveryEventType.REJECTED)
        )
      } catch (error) {
        // Row 196: taken back only if the write did not land.
        if (claim) await this.undoSkipListEntryAfterThrownWrite(member.id, claim, 'stack decline')
        failedWrites.set(member.id, error)
        continue
      }
      if (!declined && claim) await this.undoSkipListEntry(member.id, claim)
      if (declined) ended.push({ member, rejected })
    }
    if (ended.length > 1) await this.blockStackPair(ended.map(({ member }) => member.id))

    // Every write first, then each delivery's follow up, the earlier created first (cross check 9).
    for (const { member, rejected } of ended) {
      await this.followUpDecline(rejected, member.partnerId)
    }
    const tappedEnded = ended.some(({ member }) => member.id === delivery.id)
    // Review of row 201: every failure is logged before anything is thrown, except the tapped delivery's own, which
    // goes on to the rider.
    for (const [id, error] of failedWrites) {
      if (!tappedEnded && id === delivery.id) continue
      this.logger.error(`The stack decline could not end delivery ${id}; its own expiry ends it: ${errorSummaryForLog(error)}`)
    }
    if (!tappedEnded) {
      // The tapped delivery did not end: its own write's error if it threw, else the offer had ended.
      if (failedWrites.has(delivery.id)) throw failedWrites.get(delivery.id)
      throw new OfferHasEndedException()
    }
  }

  // Spec 0062 (AC-3): after a decline's write and its REJECTED row committed together, what processDeliveryEvent ran after
  // saving it: the restaurant told (the status stays ASSIGNING_COURIER), then matching. Never throws: the decline is
  // done, and no failed row is written for it. `partnerId` comes from the delivery the decline read before its write.
  async followUpDecline(rejected: DeliveryRejectedEvent, partnerId: string | null): Promise<void> {
    if (!(await this.isStillLookingForRider(rejected.deliveryId))) return
    if (partnerId) {
      try {
        await this.notifyPartner(
          partnerId,
          EnumDeliveryStatus.ASSIGNING_COURIER,
          EnumDeliveryStatus.ASSIGNING_COURIER,
          rejected
        )
      } catch (error) {
        this.logger.error(
          `Could not tell the restaurant that delivery ${rejected.deliveryId} was declined: ${errorSummaryForLog(error)}`
        )
      }
    }
    try {
      await this.offerOrWait(rejected.deliveryId)
    } catch (error) {
      this.logger.error(
        `Matching after the decline of delivery ${rejected.deliveryId} failed: ${errorSummaryForLog(error)}`,
        describeErrorForLog(error).stack
      )
    }
  }

  // Spec 0048 (cross check 8): the minute sweep's step. A stack the rider accepted whose second ACCEPTED did
  // not land (the process stopped, or the write lost a race and the first one stood) is completed here, a
  // minute later, so the rider who tapped accept is never left with half a pair (value 4: trust the rider).
  // Row 172: a single order too. `acceptDelivery` writes the rider's id, then checks the dispatch stop and the
  // rider's deactivation before ACCEPTED; a process that stopped in between left the order taken by nobody's
  // phone and skipped by matching. The same rule applies: completed, or given back to waiting.
  // Returns how many it completed. Never throws.
  async completeTakenAccepts(before: Date): Promise<number> {
    let taken: DeliveryEntity[]
    try {
      taken = await this.deliveryRepository.findTakenNotAccepted(before)
    } catch (error) {
      this.logger.error(`Could not look up accepts to complete: ${errorSummaryForLog(error)}`)
      return 0
    }
    let completed = 0
    for (const delivery of taken) {
      const courierId = delivery.courierId
      if (!courierId) continue
      try {
        // Review of row 80: the checks an accept makes after its take. A dispatch stop that began, or a
        // deactivation, since the rider's tap gives this order back to waiting instead of a job (value 3: no
        // rider takes work during a stop); so does an accept that has kept failing for STACK_ACCEPT_GIVE_UP_MS,
        // so the sweep does not try one row for ever. The backstop then matches it again.
        // Row 172 reviews: an active SOS too, as acceptDelivery checks before its take (decision 73.10). The age
        // test reads updatedAt, which the take stamps; any later write only makes the row look younger.
        const reason = await this.whyNotCompleteTake(delivery, courierId)
        if (reason) {
          // Decision 172.4 (reversing 172.1, Fable and agy reviews of row 172): the give back is on the record. Nobody
          // hears of it otherwise, unlike the accept's own give backs, which answer the rider at once. OFFER_EXPIRED
          // by SYSTEM keeps the status, names the rider and the reason, and starts matching again; it never skip
          // lists the rider, who did accept.
          const givenBackEvent: DeliveryOfferExpiredEvent = {
            deliveryId: delivery.id,
            type: EnumDeliveryEventType.OFFER_EXPIRED,
            actor: EnumEventActor.SYSTEM,
            source: EnumDeliveryEventSource.OPENCOURIER,
            courierId,
            ...eventText('ACCEPT_GIVEN_BACK', { courierId, reason }),
          }
          // Spec 0064 (AC-1): the clear and its OFFER_EXPIRED row commit together (writeWithEvent), or neither does. A
          // throw that did not commit reaches this loop's catch, and the next sweep finds the order still taken.
          const givenBack = await this.writeWithEvent(
            delivery.id,
            { status: EnumDeliveryStatus.ASSIGNING_COURIER, courierId },
            {
              courierId: null,
              matchedCourierId: null,
              offeredAt: null,
              offerExpiresAt: null,
              offerGroupId: null,
              stopSequence: Prisma.DbNull,
            },
            givenBackEvent,
            offerEndedOutcome(EnumDeliveryEventType.OFFER_EXPIRED)
          )
          if (givenBack) {
            this.logger.warn(
              `Accept of delivery ${delivery.id} by courier ${courierId} not completed (${reason}); the order waits for a rider again`
            )
            await this.followUpGivenBack(delivery.id, delivery.offerGroupId)
          }
          continue
        }
        // Fable review of row 172: read the row again just before ACCEPTED, so a give back made meanwhile (another
        // process, or the accept itself) is not overwritten by this sweep's ACCEPTED.
        const fresh = await this.deliveryRepository.findById(delivery.id)
        if (!fresh || fresh.status !== EnumDeliveryStatus.ASSIGNING_COURIER || fresh.courierId !== courierId) continue
        const accepted: DeliveryAcceptedEvent = {
          deliveryId: delivery.id,
          type: EnumDeliveryEventType.ACCEPTED,
          actor: EnumEventActor.SYSTEM,
          courierId,
          source: EnumDeliveryEventSource.OPENCOURIER,
          // Row 172: a single order has its own sentence; ACCEPTED_BY_SWEEP says "as part of two orders".
          ...eventText(delivery.offerGroupId ? 'ACCEPTED_BY_SWEEP' : 'ACCEPTED_ALONE_BY_SWEEP', {
            courierId,
            deliveryId: delivery.id,
          }),
        }
        await this.processDeliveryEvent(accepted)
        const after = await this.deliveryRepository.findById(delivery.id)
        if (after && after.status !== EnumDeliveryStatus.ASSIGNING_COURIER) completed += 1
      } catch (error) {
        this.logger.error(`Could not complete the accept of delivery ${delivery.id}: ${errorSummaryForLog(error)}`)
      }
    }
    return completed
  }

  // Spec 0064 (AC-2): what follows a give back once its clear and its OFFER_EXPIRED row committed. Before it, the row went
  // through processDeliveryEvent, which then matched the order. No restaurant notice (OFFER_EXPIRED is never sent to
  // restaurants) and no rider notice, as before. Never throws.
  private async followUpGivenBack(deliveryId: string, offerGroupId: string | null): Promise<void> {
    // agy review of row 80: the other order, already the rider's job, is alone now, so its four stop sequence is cleared
    // too (cross check 6). `offerGroupId` is from the row read before the write. Never throws.
    if (offerGroupId) await this.settleStackStops(offerGroupId, deliveryId)
    // Matched again, unless something else (a cancel) moved it on meanwhile.
    if (!(await this.isStillLookingForRider(deliveryId))) return
    try {
      await this.offerOrWait(deliveryId)
    } catch (error) {
      this.logger.error(
        `Matching after the give back of delivery ${deliveryId} failed: ${errorSummaryForLog(error)}`,
        describeErrorForLog(error).stack
      )
    }
    // If that left it waiting with nobody offered, a backstop retry matches it again later. Never throws.
    await this.ensureBackstopIfStillWaiting(deliveryId)
  }

  // Row 172: why the sweep gives a take back instead of completing it, or null to complete it. In this order: a
  // dispatch stop, an active SOS, a deactivation, then age (each a key of the server's acceptGivenBackReason
  // sentences). Age comes last (Fable's reread): after an outage longer than the limit it would otherwise hide an SOS
  // or a deactivation on the record.
  private async whyNotCompleteTake(
    delivery: DeliveryEntity,
    courierId: string
  ): Promise<'STOPPED' | 'FAILING' | 'SOS' | 'DEACTIVATED' | null> {
    if (await this.dispatchStopRepository.findOn(new Date())) return 'STOPPED'
    if (await this.courierRepository.hasActiveSos(courierId)) return 'SOS'
    if (await this.isCourierDeactivatedAfterTake(courierId)) return 'DEACTIVATED'
    if (Date.now() - delivery.updatedAt.getTime() > STACK_ACCEPT_GIVE_UP_MS) return 'FAILING'
    return null
  }

  // Spec 0048 (cross check 6): clears the group's stop sequence once its two deliveries are no longer with
  // one rider (settleStopSequence decides). Never throws: a sequence left behind is only advisory.
  private async settleStackStops(groupId: string, changedDeliveryId: string): Promise<void> {
    try {
      const cleared = await this.deliveryRepository.settleStopSequence(groupId)
      if (cleared > 0) this.logger.log(`Delivery ${changedDeliveryId} left its stack; the stop sequence was cleared`)
    } catch (error) {
      this.logger.error(
        `Could not settle the stop sequence of delivery ${changedDeliveryId}: ${errorSummaryForLog(error)}`
      )
    }
  }

  // Spec 0048 (AC-5): the other delivery of an open stack keeps its offer as a single one. Never throws.
  private async releaseStackPartners(groupId: string, exceptDeliveryId: string): Promise<void> {
    try {
      const released = await this.deliveryRepository.releaseOpenGroupPartners(groupId, exceptDeliveryId)
      if (released > 0) this.logger.log(`Delivery ${exceptDeliveryId} left its stack; the other order stays offered alone`)
    } catch (error) {
      this.logger.error(
        `Could not release the stack partner of delivery ${exceptDeliveryId}: ${errorSummaryForLog(error)}`
      )
    }
  }

  // Start of a dispatch stop (spec 0014, AC-5, step 1): every open offer ends, its rider told, with
  // no skip list entry. Never throws; returns how many ended.
  async endAllOpenOffersForDispatchStop(text: EventText): Promise<number> {
    let open: DeliveryEntity[]
    try {
      open = await this.deliveryRepository.findAllOpenOffers()
    } catch (error) {
      this.logger.error(`Could not look up open offers to end for a dispatch stop: ${errorSummaryForLog(error)}`)
      return 0
    }
    let ended = 0
    for (const delivery of open) {
      if (!delivery.matchedCourierId) continue
      try {
        const done = await this.endOffer({
          deliveryId: delivery.id,
          courierId: delivery.matchedCourierId,
          offeredAt: delivery.offeredAt,
          reason: 'STOPPED',
          text,
        })
        ended += done
      } catch (error) {
        this.logger.error(
          `Could not end the offer of delivery ${delivery.id} for a dispatch stop: ${errorSummaryForLog(error)}`
        )
      }
    }
    return ended
  }

  // Start of a dispatch stop (spec 0014, AC-5, step 2): one delivery held before pickup goes back to
  // waiting with nobody. Status and rider change in ONE conditional write on the status and rider
  // that were read, so a pickup (or any step) written first wins and nothing is returned; this is
  // the admin hand offer's pattern (row 29 review). Returns whether THIS call returned it, with the
  // amounts the rider is paid from, so the pay follows this write and never a later read.
  // Spec 0068: `payout` carries the co-op's reassignment payout menu and default policy (null: they could not be read)
  // and the payout row's message. The amount is worked out here from this read of the delivery, and the payout row and
  // its COURIER_PAID_FOR_DISPATCH_STOP record commit with the return. If that cannot be done, the return is made anyway
  // with no payout (the stop's safety comes first, AC-8) and `payoutFailed` tells the caller to log it.
  async returnToWaitingForDispatchStop(
    deliveryId: string,
    courierId: string,
    actor: EnumEventActor,
    text: EventText,
    payout: { menu: Record<string, number>; defaultPolicy: string; message: string } | null = null
  ): Promise<
    | { returned: false }
    | {
        returned: true
        payoutFailed: boolean
        totalCompensation: number | null
        weatherFee: number | null
        currencyCode: string
      }
  > {
    const delivery = await this.deliveryRepository.findById(deliveryId)
    const returnable: EnumDeliveryStatus[] = [
      EnumDeliveryStatus.ACCEPTED,
      EnumDeliveryStatus.DISPATCHED,
      EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION,
    ]
    if (!delivery || delivery.courierId !== courierId || !returnable.includes(delivery.status)) {
      return { returned: false }
    }
    const oldStatus = delivery.status
    // Spec 0035 (AC-19): the rider who was waiting is paid to the end of this move.
    const endedAt = new Date()
    const waitPayOwed = await this.isWaitPayOwedAfterMove(delivery, endedAt)
    const event: DeliveryReturnedToWaitingEvent = {
      deliveryId,
      type: EnumDeliveryEventType.RETURNED_TO_WAITING,
      actor,
      source: EnumDeliveryEventSource.OPENCOURIER,
      courierId,
      occurredAt: endedAt,
      ...text,
    }
    // Spec 0068 (AC-1, AC-8): the payout this return earns, from this read of the delivery. A broken payout setting
    // throws here: the return still goes ahead, with no payout.
    let award: { policy: string; amount: number } | null = null
    let payoutFailed = payout === null
    // Spec 0112 (AC-11): the co-op pays this, so it is a share of the job's pay without the harsh weather supplement. Null
    // while it is not known (the quote could not be read), which the log for a payment by hand then says.
    let weatherFee: number | null = null
    if (payout) {
      try {
        weatherFee = (await supplementOfOrder(this.deliveryQuoteRepository, delivery.deliveryQuoteId)).weatherFee
        const pay = payWithoutSupplement(delivery.totalCompensation, weatherFee)
        award = resolveReassignmentPayout(payout.menu, payout.defaultPolicy, undefined, pay)
      } catch (error) {
        payoutFailed = true
        this.logger.error(`The dispatch stop payout for delivery ${deliveryId} could not be worked out: ${errorSummaryForLog(error)}`)
      }
    }
    // Spec 0068: inside the return's transaction, after its RETURNED_TO_WAITING row (rowIds[0]): the payout row, named by
    // the return it pays for (`stopReturnOf`), and its pay record naming the rider and the amount.
    // Spec 0068 review: set once the transaction reached the payout step, so only a failure there (not a failed return
    // write before it) sends the job back without its payout.
    let payoutStepReached = false
    const payInTransaction = (paid: { policy: string; amount: number }, message: string) =>
      async (tx: Prisma.TransactionClient, rowIds: string[]) => {
        payoutStepReached = true
        const compensationId = cuid()
        await this.courierCompensationRepository.create(
          {
            id: compensationId,
            amount: paid.amount,
            currencyCode: delivery.currencyCode,
            reason: EnumCourierCompensationReason.DISPATCH_STOP,
            policy: paid.policy,
            message,
            courierId,
            deliveryId,
            stopReturnOf: rowIds[0],
          },
          tx
        )
        const paidEvent: DeliveryCourierPaidForDispatchStopEvent = {
          deliveryId,
          type: EnumDeliveryEventType.COURIER_PAID_FOR_DISPATCH_STOP,
          actor,
          source: EnumDeliveryEventSource.OPENCOURIER,
          courierId,
          ...eventText('COURIER_PAID_FOR_DISPATCH_STOP', {
            courierId,
            amount: paid.amount,
            currency: delivery.currencyCode,
            policy: paid.policy,
            awardId: compensationId,
          }),
        }
        await this.saveRecordInTransaction(paidEvent, EnumDeliveryStatus.ASSIGNING_COURIER, tx)
      }
    // Spec 0062: the write (with its wait pay stamp) and its RETURNED_TO_WAITING row commit together, or neither does, so
    // the wait pay sweep always finds both. A throw goes on to the dispatch stop, which logs it and moves on.
    const returnWith = (inTransaction?: (tx: Prisma.TransactionClient, rowIds: string[]) => Promise<void>) =>
      this.writeWithEvents(
        deliveryId,
        { status: oldStatus, courierId },
        {
          status: EnumDeliveryStatus.ASSIGNING_COURIER,
          courierId: null,
          matchedCourierId: null,
          offeredAt: null,
          offerExpiresAt: null,
          acceptedAt: null,
          handBackUntil: null,
          arrivedAtPickupAt: null,
          ...(waitPayOwed ? { waitPayOwedAt: new Date() } : {}),
        },
        [{ event, outcome: { transitionSuccessful: true, oldStatus, newStatus: EnumDeliveryStatus.ASSIGNING_COURIER } }],
        inTransaction
      )
    let written: boolean
    if (award && payout) {
      try {
        written = await returnWith(payInTransaction(award, payout.message))
      } catch (error) {
        // Not the payout: the return's own write failed. Thrown on, so the stop's next tick tries the paid return again.
        if (!payoutStepReached) throw error
        // AC-8: the payout's row or record failed and took the return down with it. Return the job anyway, unpaid.
        payoutFailed = true
        this.logger.error(
          `The dispatch stop payout for delivery ${deliveryId} failed to save; returning it without the payout: ${errorSummaryForLog(error)}`
        )
        written = await returnWith()
      }
    } else {
      written = await returnWith()
    }
    if (!written) return { returned: false }

    // From here the delivery is back to waiting, its record saved. Each step is guarded, so a failed notification
    // cannot hide the return (the payment still follows).
    if (waitPayOwed) await this.settleWaitPay(deliveryId)
    try {
      const updated = await this.deliveryRepository.findByIdOrThrow(deliveryId)
      if (updated.partnerId) {
        await this.notifyPartner(updated.partnerId, EnumDeliveryStatus.ASSIGNING_COURIER, oldStatus, event)
      }
      // The delivery no longer carries the rider's id, so tell them explicitly. No skip list: the
      // rider did nothing wrong.
      await this.notifyCourier(courierId, updated, EnumDeliveryStatus.ASSIGNING_COURIER, oldStatus, event)
    } catch (error) {
      this.logger.error(
        `Could not tell the restaurant or rider that delivery ${deliveryId} went back to waiting: ${errorSummaryForLog(
          error
        )}`
      )
    }
    // Spec 0070 (AC-1): the taken away card, also on a closed app (it makes no sound for a stop, AC-9). Outside the try
    // above, so a failed read never skips it (review). Never throws.
    this.offerPushService.jobTakenAway(courierId, deliveryId, 'DISPATCH_STOP')
    return {
      returned: true,
      payoutFailed,
      totalCompensation: delivery.totalCompensation,
      weatherFee,
      currencyCode: delivery.currencyCode,
    }
  }

  // Spec 0020 (AC-6): a rider gives back an order they accepted, inside the free window the caller
  // has checked. The shape of returnToWaitingForDispatchStop: the rider goes on the delivery's skip
  // list FIRST (so a matcher running in between cannot offer it straight back; undone if the write
  // misses), one conditional write on status and rider back to waiting, the event saved outside the
  // state machine's switch, the restaurant and the rider told, then a new offer round (or the no
  // courier spell and its retry). No pay and no charge either way (AC-7). A missed write (a cancel,
  // reassign, dispatch stop or second hand back got there first) is saved as a failed row (value 1).
  async handBack(deliveryId: string, courierId: string, oldStatus: EnumDeliveryStatus): Promise<boolean> {
    // The entry this act wrote (spec 0060), null when the add failed.
    let claim: SkipListClaim | null = null
    try {
      claim = await addCourierToRejectedList(this.cacheService, deliveryId, courierId, await this.offerSkipSeconds())
    } catch (error) {
      this.logger.error(
        `Could not put rider ${courierId} on the skip list of delivery ${deliveryId}: ${errorSummaryForLog(error)}`
      )
    }

    const event: DeliveryHandedBackEvent = {
      deliveryId,
      type: EnumDeliveryEventType.HANDED_BACK,
      actor: EnumEventActor.COURIER,
      source: EnumDeliveryEventSource.OPENCOURIER,
      courierId,
      // The window's length is a co-op setting, so the message names none (row 71 review).
      ...eventText('HANDED_BACK', {}),
    }

    // Spec 0062: the write and its HANDED_BACK row commit together, or neither does. Spec 0060 (AC-4): when it throws, the
    // entry is taken back before the error goes on, unless the write landed all the same (row 196).
    let written: boolean
    try {
      written = await this.writeWithEvent(
        deliveryId,
        { status: oldStatus, courierId },
        {
          status: EnumDeliveryStatus.ASSIGNING_COURIER,
          courierId: null,
          matchedCourierId: null,
          offeredAt: null,
          offerExpiresAt: null,
          acceptedAt: null,
          handBackUntil: null,
          arrivedAtPickupAt: null,
        },
        event,
        { transitionSuccessful: true, oldStatus, newStatus: EnumDeliveryStatus.ASSIGNING_COURIER }
      )
    } catch (error) {
      if (claim) await this.undoSkipListEntryAfterThrownWrite(deliveryId, claim, 'hand back')
      throw error
    }

    if (!written) {
      // agy review of row 144: the shared undo, which logs and never throws.
      if (claim) await this.undoSkipListEntry(deliveryId, claim)
      try {
        await this.saveDeliveryEvent(
          { ...event, ...eventText('HAND_BACK_REFUSED', {}) },
          { transitionSuccessful: false, oldStatus, newStatus: oldStatus }
        )
      } catch (error) {
        this.logger.error(
          `Could not record the refused HANDED_BACK for delivery ${deliveryId}: ${errorSummaryForLog(error)}`
        )
      }
      return false
    }

    try {
      const updated = await this.deliveryRepository.findByIdOrThrow(deliveryId)
      if (updated.partnerId) {
        await this.notifyPartner(updated.partnerId, EnumDeliveryStatus.ASSIGNING_COURIER, oldStatus, event)
      }
      // The delivery no longer carries the rider's id, so tell them explicitly.
      await this.notifyCourier(courierId, updated, EnumDeliveryStatus.ASSIGNING_COURIER, oldStatus, event)
    } catch (error) {
      this.logger.error(
        `Could not tell the restaurant or rider that delivery ${deliveryId} was handed back: ${errorSummaryForLog(
          error
        )}`
      )
    }
    // Straight back to matching; nobody free means the usual no courier spell and retry. The hand
    // back is done whatever happens here: a failure is logged and the backstop sweep still finds
    // the waiting delivery, so the rider is never answered 500 for an order they gave back (row 71
    // review).
    try {
      await this.offerOrWait(deliveryId)
    } catch (error) {
      this.logger.error(
        `Could not start matching after delivery ${deliveryId} was handed back: ${errorSummaryForLog(error)}`
      )
    }
    return true
  }

  // Spec 0033 (AC-6): a rider leaves a restaurant that kept them past the co-op's limit, which the
  // caller has checked. handBack's shape: the skip list first, one conditional write back to waiting,
  // the event saved outside the state machine's switch, the restaurant and rider told, then matching.
  // Unlike a hand back, the wait is paid. A missed write is saved as a failed row (value 1).
  async leaveWait(delivery: DeliveryEntity, courierId: string, occurredAt: Date): Promise<boolean> {
    const deliveryId = delivery.id
    const oldStatus = delivery.status
    const waitPayOwed = await this.isWaitPayOwed(delivery, occurredAt)

    // The entry this act wrote (spec 0060), null when the add failed.
    let claim: SkipListClaim | null = null
    try {
      claim = await addCourierToRejectedList(this.cacheService, deliveryId, courierId, await this.offerSkipSeconds())
    } catch (error) {
      this.logger.error(
        `Could not put rider ${courierId} on the skip list of delivery ${deliveryId}: ${errorSummaryForLog(error)}`
      )
    }

    const event: DeliveryWaitUndispatchedEvent = {
      deliveryId,
      type: EnumDeliveryEventType.WAIT_UNDISPATCHED,
      actor: EnumEventActor.COURIER,
      source: EnumDeliveryEventSource.OPENCOURIER,
      courierId,
      occurredAt,
      ...eventText('LEFT_AFTER_WAIT', {}),
    }

    // Spec 0062: the write (with its wait pay stamp) and its WAIT_UNDISPATCHED row commit together, or neither does, so the
    // wait pay sweep always finds both. Spec 0060 (AC-4): when it throws, the entry is taken back before the error goes
    // on, unless the write landed all the same (row 196).
    let written: boolean
    try {
      written = await this.writeWithEvent(
        deliveryId,
        { status: oldStatus, courierId },
        {
          status: EnumDeliveryStatus.ASSIGNING_COURIER,
          courierId: null,
          matchedCourierId: null,
          offeredAt: null,
          offerExpiresAt: null,
          acceptedAt: null,
          handBackUntil: null,
          arrivedAtPickupAt: null,
          undispatchedAt: occurredAt,
          ...(waitPayOwed ? { waitPayOwedAt: new Date() } : {}),
        },
        event,
        { transitionSuccessful: true, oldStatus, newStatus: EnumDeliveryStatus.ASSIGNING_COURIER }
      )
    } catch (error) {
      if (claim) await this.undoSkipListEntryAfterThrownWrite(deliveryId, claim, 'leave wait')
      throw error
    }

    if (!written) {
      // agy review of row 144: the shared undo, which logs and never throws.
      if (claim) await this.undoSkipListEntry(deliveryId, claim)
      try {
        await this.saveDeliveryEvent(
          { ...event, ...eventText('LEAVE_REFUSED', {}) },
          { transitionSuccessful: false, oldStatus, newStatus: oldStatus }
        )
      } catch (error) {
        this.logger.error(
          `Could not record the refused WAIT_UNDISPATCHED for delivery ${deliveryId}: ${errorSummaryForLog(error)}`
        )
      }
      return false
    }

    if (waitPayOwed) await this.settleWaitPay(deliveryId)
    try {
      const updated = await this.deliveryRepository.findByIdOrThrow(deliveryId)
      if (updated.partnerId) {
        await this.notifyPartner(updated.partnerId, EnumDeliveryStatus.ASSIGNING_COURIER, oldStatus, event)
      }
      // The delivery no longer carries the rider's id, so tell them explicitly.
      await this.notifyCourier(courierId, updated, EnumDeliveryStatus.ASSIGNING_COURIER, oldStatus, event)
    } catch (error) {
      this.logger.error(
        `Could not tell the restaurant or rider that the rider left delivery ${deliveryId}: ${errorSummaryForLog(
          error
        )}`
      )
    }
    // Held by the timing check until the food is due. The rider has left whatever happens here: the
    // backstop sweep still finds the waiting delivery.
    try {
      await this.offerOrWait(deliveryId)
    } catch (error) {
      this.logger.error(
        `Could not start matching after the rider left delivery ${deliveryId}: ${errorSummaryForLog(error)}`
      )
    }
    return true
  }

  // Spec 0033, AC-1 and AC-2: whether this wait earns delay pay, under the settings in force when it ended (spec 0109,
  // AC-4): a tap that waited for signal can arrive after a setting changed. Read before the status write, so the same
  // write can set the mark. True means "set the mark": also when the settings
  // cannot be read, because settleWaitPay works out later whether money is really owed.
  private async isWaitPayOwed(delivery: DeliveryEntity, endedAt: Date): Promise<boolean> {
    if (!delivery.arrivedAtPickupAt || !delivery.promisedReadyAt) return false
    try {
      const config = this.configDomainService.instanceConfig
      if (!(await config.getWaitPayEnabled(endedAt))) return false
      if ((await config.getWaitPayCentsPerMinute(endedAt)) <= 0) return false
      const freeMinutes = await config.getWaitPayFreeMinutes(endedAt)
      // Row 11 review: the split windows are left out here too, as the settle leaves them out. If the trail
      // cannot be read, nothing is left out: the wait is stamped and the settle, which reads the trail
      // again, decides (an unpaid rider is the worse mistake, value 4).
      let events: Awaited<ReturnType<DeliveryEventRepository['findWaitEvents']>> = []
      try {
        events = await this.deliveryEventRepository.findWaitEvents(delivery.id)
      } catch (error) {
        this.logger.error(`Could not read the split windows of delivery ${delivery.id}: ${errorSummaryForLog(error)}`)
      }
      return (
        paidWaitMinutes({
          arrivedAt: delivery.arrivedAtPickupAt,
          promisedReadyAt: delivery.promisedReadyAt,
          foodReadyAt: delivery.foodReadyAt,
          freeMinutes,
          endedAt,
          excluded: splitWindowsUntil(events, endedAt),
        }) > 0
      )
    } catch (error) {
      this.logger.error(
        `Could not read the delay pay settings for delivery ${delivery.id}: ${errorSummaryForLog(error)}`
      )
      // Row 406: marked all the same, because nothing retries a wait with no mark. The settle works out what it earned,
      // and clears the mark when that is nothing.
      return true
    }
  }

  // Spec 0035 (AC-19): whether a move off this delivery ends a wait that earns pay. Only from the
  // status where the rider was waiting: arrivedAtPickupAt can still be set after a pickup, which would
  // stamp a wait the trail cannot show.
  private async isWaitPayOwedAfterMove(delivery: DeliveryEntity, endedAt: Date): Promise<boolean> {
    if (delivery.status !== EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION) return false
    return this.isWaitPayOwed(delivery, endedAt)
  }

  // Row 405, spec 0109 (AC-4): what one ended wait earned, from the settings in force when it ended. 0 minutes or 0
  // cents when it earned nothing, or while delay pay was off.
  private async waitEarnings(delivery: DeliveryEntity, wait: EndedWait) {
    const nothing = { minutes: 0, centsPerMinute: 0 }
    const config = this.configDomainService.instanceConfig
    if (!delivery.promisedReadyAt || !(await config.getWaitPayEnabled(wait.endedAt))) return nothing
    const minutes = paidWaitMinutes({
      arrivedAt: wait.arrivedAt,
      promisedReadyAt: delivery.promisedReadyAt,
      foodReadyAt: delivery.foodReadyAt,
      freeMinutes: await config.getWaitPayFreeMinutes(wait.endedAt),
      endedAt: wait.endedAt,
      excluded: wait.excluded,
    })
    return { minutes, centsPerMinute: await config.getWaitPayCentsPerMinute(wait.endedAt) }
  }

  // Row 405: pays one ended wait, if it earned something and has no award yet. Answers the order's awards, with the new
  // one in them.
  private async payWait(
    delivery: DeliveryEntity,
    wait: EndedWait,
    awards: CourierCompensation[]
  ): Promise<CourierCompensation[]> {
    const deliveryId = delivery.id
    const waitOf = waitOfKey(deliveryId, wait.endEventId)
    if (awards.some((award) => award.waitOf === waitOf)) return awards
    const { minutes, centsPerMinute } = await this.waitEarnings(delivery, wait)
    if (minutes <= 0 || centsPerMinute <= 0) return awards
    const courierId = wait.courierId
    if (!courierId) {
      // Only a PICKED_UP saved before spec 0033 can have no rider.
      this.logger.warn(`Delivery ${deliveryId}: a wait ended with no rider on record, so it was not paid`)
      return awards
    }
    // Row 265: the rider's row and its COURIER_PAID_FOR_WAIT event in one transaction.
    const written = await this.savePayoutWithRecord(
      delivery.status,
      (tx) =>
        this.courierCompensationRepository.create(
          {
            amount: minutes * centsPerMinute,
            currencyCode: delivery.currencyCode,
            reason: EnumCourierCompensationReason.WAITING,
            policy: 'WAIT_PAY',
            message: `Waited ${minutes} min at ${centsPerMinute} cents a minute`,
            // Spec 0036: the same minutes as a number, so a restaurant's charge can say them.
            waitMinutes: minutes,
            courierId,
            deliveryId,
            waitOf,
          },
          tx
        ),
      (row) => waitPaidEvent(deliveryId, row, waitOf)
    )
    // Saved: add it. Refused as a duplicate (another writer got there first): read every award again.
    return written ? [...awards, written] : this.courierCompensationRepository.findWaitAwards(deliveryId)
  }

  // Spec 0033, AC-3, AC-4, AC-8. Pays the riders and charges the restaurant for the waits on an order, whichever
  // piece is still missing. Row 405: every ended wait, not only the newest, because a second rider's wait replaces the
  // mark of a first one that could not be paid. Safe to call any number of times (right after the wait and from the
  // sweeps). Never throws: waitPayOwedAt stays set on a failure, so the sweep tries again.
  async settleWaitPay(deliveryId: string): Promise<void> {
    try {
      const delivery = await this.deliveryRepository.findById(deliveryId)
      if (!delivery?.waitPayOwedAt) return

      const events = await this.deliveryEventRepository.findWaitEvents(deliveryId)
      // Spec 0107 (AC-5): the admin whose act ended a wait, read from the event that ended it (null when a rider did).
      const adminWhoEnded = (waitOf: string | null) =>
        events.find((event) => waitOfKey(deliveryId, event.id) === waitOf)?.adminUserId
      let awards = await this.courierCompensationRepository.findWaitAwards(deliveryId)

      let anyFailed = false
      for (const wait of endedWaits(events)) {
        try {
          const adminUserId = adminWhoEnded(waitOfKey(deliveryId, wait.endEventId))
          awards = await runAsAdmin(adminUserId, () => this.payWait(delivery, wait, awards))
        } catch (error) {
          // One rider's wait that cannot be written must not hold back the other's. The mark stays for it.
          anyFailed = true
          this.logger.error(
            `WAIT_PAY_SETTLE_FAILED ${JSON.stringify({ deliveryId, endEventId: wait.endEventId })}: ${errorSummaryForLog(error)}`,
            describeErrorForLog(error).stack
          )
        }
      }
      for (const award of awards) {
        await runAsAdmin(adminWhoEnded(award.waitOf), () => this.finishWaitPayment(delivery, award))
      }

      if (anyFailed) return

      // The status write said pay is owed, but the trail does not show that wait whole: an event was never saved. The
      // mark stays, so the sweeps keep trying (for 30 days, spec 0109) and the gap shows in the log and on the dispatch
      // board. The same without a promised time: the minutes cannot be worked out.
      if (!delivery.promisedReadyAt || !isMarkedWaitWhole(events, delivery.waitPayOwedAt)) {
        this.logger.error(`WAIT_PAY_NOT_ON_TRAIL ${JSON.stringify({ deliveryId })}`)
        return
      }
      // Every wait on the trail is paid, or earned nothing at the rates of its time (spec 0109, AC-5).
      if (awards.length === 0) this.logger.warn(`WAIT_PAY_NOTHING_OWED ${JSON.stringify({ deliveryId })}`)

      // Only the time that was read: a wait that became owed meanwhile keeps its own.
      await this.deliveryRepository.updateIfMatches(
        deliveryId,
        { waitPayOwedAt: delivery.waitPayOwedAt },
        { waitPayOwedAt: null }
      )
    } catch (error) {
      this.logger.error(
        `WAIT_PAY_SETTLE_FAILED ${JSON.stringify({ deliveryId })}: ${errorSummaryForLog(error)}`,
        describeErrorForLog(error).stack
      )
    }
  }

  // The event and the restaurant's charge of one paid wait, each read from what the rider was paid, so
  // the three always agree. Check, then write, as the cancellation award does (single worker). Row 265: a
  // new award already has its event (saved with it); the check still completes one saved before row 265.
  private async finishWaitPayment(delivery: DeliveryEntity, award: CourierCompensation): Promise<void> {
    const waitOf = award.waitOf
    if (!waitOf) return

    // The event's message carries `wait <waitOf>` below and this check reads it: keep that part as is.
    const paidMessages = await this.deliveryEventRepository.findWaitPaidMessages(delivery.id)
    if (!paidMessages.some((message) => message.includes(waitOf))) {
      await this.saveDeliveryEvent(waitPaidEvent(delivery.id, award, waitOf), {
        transitionSuccessful: true,
        oldStatus: delivery.status,
        newStatus: delivery.status,
      })
    }

    if (delivery.partnerId) {
      await this.partnerChargeRepository.createWaitChargeOnce({
        partnerId: delivery.partnerId,
        deliveryId: delivery.id,
        amount: award.amount,
        currencyCode: award.currencyCode,
        reason: EnumPartnerChargeReason.WAITING,
        waitOf,
        // Spec 0036: copied from the award, like the amount.
        waitMinutes: award.waitMinutes,
      })
    }
  }

  // End of a dispatch stop (spec 0014, AC-4): every waiting delivery, oldest first, gets an offer or
  // a recorded "nobody free" with its backstop. Not matchWaitingDeliveries, which offers one only.
  async matchAllWaitingDeliveriesAfterStop(): Promise<void> {
    let waitingIds: string[]
    try {
      waitingIds = await this.deliveryRepository.findIdsWaitingForCourierOldestFirst()
    } catch (error) {
      this.logger.error(`Could not look up waiting deliveries after a dispatch stop: ${errorSummaryForLog(error)}`)
      return
    }
    for (const deliveryId of waitingIds) {
      await this.offerOrWait(deliveryId)
    }
  }

  // An accept that took the offer and then did not go through gives the offer back with its old
  // deadline (DeliveryDomainService.acceptDelivery). The expiry job may have run meanwhile, found
  // the offer taken and done nothing, so a new timer is set for the same deadline; a deadline that
  // has already passed ends the offer after the grace. Two timers for one offer are harmless: the
  // second finds the offer gone and does nothing. Never throws.
  async rearmOfferExpiry(deliveryId: string, courierId: string, offeredAt: Date, offerExpiresAt: Date) {
    await this.scheduleOfferExpiry(
      deliveryId,
      courierId,
      offeredAt,
      offerExpiresAt.getTime() - Date.now(),
      `-rearm-${Date.now()}`
    )
  }

  // After a triggering event: offer to the next rider, or record that nobody is free and set the
  // backstop timer.
  async offerOrWait(deliveryId: string): Promise<void> {
    let result: OfferStepResult
    try {
      result = await this.offerToNextCourier(deliveryId)
    } catch (error) {
      // Row 200 (decision 195.3): the delivery is already offered or held, for example as the second delivery of a stack
      // offered a moment ago in the same loop (the waiting order sweep, the end of a dispatch stop). Its own offer timer
      // or its rider looks after it, so there is nothing to offer, nothing to report and no retry to arm. The matcher
      // has already logged which.
      if (error instanceof DeliveryOfferAlreadyMatchedException) return
      // The triggering event is already saved, so this is not a failed transition. Try again
      // later rather than leave the delivery with nobody looking at it.
      this.logger.error(
        `Offering delivery ${deliveryId} failed: ${errorSummaryForLog(error)}`,
        describeErrorForLog(error).stack
      )
      await this.scheduleNoCourierRetry(deliveryId)
      return
    }

    // STOPPED records nothing and arms no backstop: the end of the stop matches it again.
    if (isNobody(result)) {
      await this.recordNoCourierAvailable(deliveryId, result === 'NOBODY_FOUND')
    }
  }

  // The one "offer to the next rider" step, shared by the ASSIGNING_COURIER case, the backstop
  // retry and a rider becoming free. Amounts are worked out first; only when they succeed is the
  // offer written, in one conditional update with its start time and deadline, so a failure can
  // never leave an offer with no timer behind (flow 1).
  private async offerToNextCourier(
    deliveryId: string,
    options: { ignoreTiming?: boolean; secondLook?: boolean } = {}
  ): Promise<OfferStepResult> {
    // The one gate for every automatic offer (spec 0014, AC-4): while dispatch is stopped, nobody is
    // offered anything. The end of the stop matches every waiting delivery again.
    if (await this.dispatchStopRepository.findOn(new Date())) {
      this.logger.log(`Dispatch is stopped; delivery ${deliveryId} waits`)
      return 'STOPPED'
    }

    const match = await this.deliveryMatchingService.findCourierForDelivery(deliveryId)

    // No matcher offers work to a rider in an active SOS (spec 0022, AC-7; decision 73.11). The two
    // automatic matchers already leave such riders out in their SQL; this one check also covers the
    // STATIC matcher, which returns its hard coded test rider without asking whether they are free.
    // The delivery then waits as if no rider were free, and the backstop retry tries again.
    const riderInSos = match ? await this.courierRepository.hasActiveSos(match.courier.id) : false

    // Spec 0048 (row 81, AC-6, AC-3): with Add on offers on, one more order for a rider already on a job.
    // Looked for when no free rider was found (a shortage), or at every matching under WHENEVER_FITS, where a
    // fitting add on goes before the free rider (decision 81.3). Anything that keeps it from being written
    // leaves this delivery exactly where it was without add ons: offered to the free rider, or waiting.
    // The switch is read first (review nit), so with add ons off nothing more is read than before row 81.
    if (this.twoOrderService && (await this.configDomainService.instanceConfig.getAddOnOffersEnabled())) {
      const freeRiderFound = match !== undefined && !riderInSos
      const delivery = match?.delivery ?? (await this.deliveryRepository.findByIdOrThrow(deliveryId))
      const plan = await this.twoOrderService.findAddOn(delivery, freeRiderFound, async (courierId, secondsToPickup, pickupLocation) => {
        if (options.ignoreTiming === true) return true
        const addOnTiming = await this.offerTimingOf({
          courier: { id: courierId },
          delivery,
          pickupLocation,
          travelSeconds: secondsToPickup,
        })
        return addOnTiming.dueInMs <= 0
      })
      if (plan) {
        const added = await this.offerAddOn(delivery, plan)
        if (added !== 'NOT_ADDED') return added
      }
    }

    if (!match) {
      this.logger.log(`No courier found for delivery ${deliveryId}`)
      return 'NOBODY_FOUND'
    }
    const { courier } = match
    if (riderInSos) {
      this.logger.log(`Courier ${courier.id} has an active SOS; delivery ${deliveryId} is not offered to them`)
      return 'NO_COURIER'
    }

    // Spec 0031: with offers timed, hold this one until the chosen rider needs to leave. Checked here,
    // after the rider is chosen, so every path that offers passes through it (as the dispatch stop
    // above does), and each try chooses the rider and the time afresh.
    const timing =
      options.ignoreTiming === true ? { dueInMs: 0, note: [] } : await this.offerTimingOf(match)
    if (timing.dueInMs > 0) {
      const retrySeconds = await this.configDomainService.instanceConfig.getNoCourierRetrySeconds()
      // At most one retry period away, so a setting switched off or a rider coming free counts soon.
      // `Math.ceil`: road times are fractional and the job's delay is whole milliseconds.
      const delayMs = Math.ceil(Math.min(timing.dueInMs, retrySeconds * 1000))
      await this.scheduleNoCourierRetry(deliveryId, delayMs)
      this.logger.log(`Delivery ${deliveryId} is held; looking again in ${Math.round(delayMs / 1000)} s`)
      return 'NOT_DUE'
    }

    // Spec 0048 (AC-4): with Stacking on, a second waiting delivery (same restaurant, or another with both ready) may go to the
    // same rider in this offer. Asked only after the rider is chosen (scored on this pickup) and this
    // delivery is due; the other delivery must be due too (cross check 11). Anything that keeps the stack
    // from being written means this delivery is offered alone, below.
    if (this.twoOrderService) {
      const plan = await this.twoOrderService.findStackPartner(match.delivery, courier.id, async (candidate) => {
        if (options.ignoreTiming === true) return true
        // The first order's pickup and road time stand in for the candidate's: the same place for a pair from one
        // restaurant, and a pair from two restaurants needs both marked ready, so its offer is never held anyway.
        const candidateTiming = await this.offerTimingOf({
          courier,
          delivery: candidate,
          pickupLocation: match.pickupLocation,
          travelSeconds: match.travelSeconds,
        })
        return candidateTiming.dueInMs <= 0
      })
      if (plan) {
        const stacked = await this.offerStack(match, plan, timing.note)
        if (stacked !== 'ALONE') return stacked
      }
    }

    const { totalCost, totalCompensation, fee, feePercentage } =
      await this.deliveryCalculationService.calculateDeliveryAmountsForMatchedCourier({
        deliveryId,
        courierId: courier.id,
      })

    // Settings are read now, so a change later never moves a deadline already given (AC-10).
    const expiryEnabled = await this.configDomainService.instanceConfig.getOfferExpiryEnabled()
    const expirySeconds = expiryEnabled ? await this.configDomainService.instanceConfig.getOfferExpirySeconds() : null
    const offeredAt = new Date()
    const offerExpiresAt = expirySeconds !== null ? new Date(offeredAt.getTime() + expirySeconds * 1000) : null

    // Written only if the delivery is still waiting with nobody offered: a second matcher running
    // at the same moment (a retry and a rider coming Online, say) cannot offer it twice. Spec 0043
    // (AC-5): and only if it still fits in the rider's box, checked under a lock on the rider, which
    // also covers the STATIC matcher (it never asks whether its rider has room).
    const claim = await this.deliveryRepository.claimOfferWithinBox(
      deliveryId,
      courier.id,
      { status: EnumDeliveryStatus.ASSIGNING_COURIER, matchedCourierId: null, courierId: null },
      {
        matchedCourierId: courier.id,
        offeredAt,
        offerExpiresAt,
        totalCost,
        totalCompensation,
        fee,
        feePercentage,
        // Spec 0048: a single offer belongs to no stack, whatever link an earlier accepted stack left.
        offerGroupId: null,
        stopSequence: Prisma.DbNull,
      },
      // Row 367: every matcher but STATIC (the test matcher, which never asks) chose this rider as free.
      match.reason?.strategy !== EnumCourierMatcherType.STATIC
    )
    if (claim === 'RIDER_BUSY') {
      // Another matching gave this rider an order a moment ago. Another rider may be free, so look once more: the matchers
      // now read this one as busy. Only once, so two matchings can never keep each other going; then it waits for its retry.
      this.logger.log(`Courier ${courier.id} was given another order meanwhile; delivery ${deliveryId} is not offered to them`)
      return options.secondLook ? 'NO_COURIER' : this.offerToNextCourier(deliveryId, { ...options, secondLook: true })
    }
    if (claim === 'TWO_HELD') {
      // Spec 0048 (cross check 10): only the Static matcher can name a rider who holds two already. The limit
      // counts with the automatic matchers' busy rule, so they never choose a rider it refuses (review of row 80).
      this.logger.log(`Courier ${courier.id} already holds two deliveries; delivery ${deliveryId} is not offered to them`)
      return 'NO_COURIER'
    }
    if (claim === 'DEACTIVATED') {
      // Spec 0051: only the Static matcher can name a deactivated rider; the delivery waits as if none were free.
      this.logger.log(`Courier ${courier.id} is deactivated; delivery ${deliveryId} is not offered to them`)
      return 'NO_COURIER'
    }
    if (claim === 'SIBLING_LEG') {
      // Spec 0046 (AC-4): only the Static matcher can name a rider who holds another leg of this order (the
      // others skip busy riders). The leg waits as if none were free; the backstop tries again later.
      this.logger.log(`Courier ${courier.id} holds another leg of this order; delivery ${deliveryId} is not offered to them`)
      return 'NO_COURIER'
    }
    if (claim === 'BOX_FULL') {
      // The delivery waits as if no rider were free, and the backstop retry tries again.
      this.logger.log(`Courier ${courier.id} has no room in the box; delivery ${deliveryId} is not offered to them`)
      return 'NO_COURIER'
    }
    if (claim === 'NOT_WAITING') {
      this.logger.log(`Delivery ${deliveryId} was offered or taken meanwhile; not offering it to ${courier.id}`)
      return 'NOT_WAITING'
    }

    // A stop that began while this matching ran has already ended the open offers it could see, so
    // this one would survive it: look again, and take the claim back (row 29 review).
    if (await this.dispatchStopRepository.findOn(new Date())) {
      await this.deliveryRepository.updateIfMatches(
        deliveryId,
        { status: EnumDeliveryStatus.ASSIGNING_COURIER, matchedCourierId: courier.id, offeredAt, courierId: null },
        { matchedCourierId: null, offeredAt: null, offerExpiresAt: null }
      )
      this.logger.log(`Dispatch stopped while delivery ${deliveryId} was being offered; offer taken back`)
      return 'STOPPED'
    }

    this.logger.log(`Delivery ${deliveryId} is being offered to courier: ${courier.id}`)

    // From here the offer is written. Each step below is guarded on its own, so one failing cannot
    // skip the others, above all the expiry timer, which is what ends an offer nobody answers.
    try {
      await this.saveOfferedEvent(
        deliveryId,
        courier.id,
        EnumEventActor.SYSTEM,
        offerExpiresAt,
        null,
        timing.note,
        match.reason ?? null
      )
    } catch (error) {
      this.logger.error(
        `Could not record OFFERED for delivery ${deliveryId}: ${errorSummaryForLog(error)}`,
        describeErrorForLog(error).stack
      )
    }

    if (expirySeconds !== null) {
      await this.scheduleOfferExpiry(deliveryId, courier.id, offeredAt, expirySeconds * 1000)
    }
    await this.removeNoCourierRetry(deliveryId)

    try {
      const updatedDelivery = await this.deliveryRepository.findByIdOrThrow(deliveryId)
      this.logger.log(`Sending offer to courier: ${courier.id}`)
      await this.sendOfferToRider(courier, updatedDelivery)
    } catch (error) {
      // The phone still finds the offer on its next fetch of new deliveries.
      this.logger.error(
        `Could not send the offer of ${deliveryId} to courier ${courier.id}: ${errorSummaryForLog(error)}`
      )
    }
    return 'OFFERED'
  }

  // Spec 0048 (AC-4): offers `match.delivery` and `plan.partner` together to the chosen rider: one claim for
  // both under the rider's lock, the same offerGroupId, rider, offer time and deadline on each, each its own
  // amounts from its own quote (AC-9: stacking never changes what an order pays), and an OFFERED event per
  // delivery whose reason is kind STACK with the other delivery and the order of stops. 'ALONE' when the
  // claim did not land (the partner was taken meanwhile, say): the caller then offers the first delivery
  // on its own, exactly as without stacking.
  private async offerStack(
    match: CourierMatch,
    plan: StackPlan,
    timingNote: EventPart[]
  ): Promise<OfferStepResult | 'ALONE'> {
    const { courier } = match
    const first = match.delivery
    const second = plan.partner

    // Amounts first, then the offer, as for a single one (flow 1): each from its own quote, the rider's pay
    // its full base plus its own distance (value 3: full fee per order). If either cannot be worked out (a
    // missing quote, say), no stack: the first order goes out alone, as findStackPartner promises (review of
    // row 80), and its own calculation below then fails or succeeds exactly as without stacking.
    let firstAmounts: IDeliveryAmountsCalculationsResult
    let secondAmounts: IDeliveryAmountsCalculationsResult
    try {
      firstAmounts = await this.deliveryCalculationService.calculateDeliveryAmountsForMatchedCourier({
        deliveryId: first.id,
        courierId: courier.id,
      })
      secondAmounts = await this.deliveryCalculationService.calculateDeliveryAmountsForMatchedCourier({
        deliveryId: second.id,
        courierId: courier.id,
      })
    } catch (error) {
      this.logger.error(
        `Could not work out the pay of a stack of ${first.id} and ${second.id}; offering ${
          first.id
        } alone: ${errorSummaryForLog(error)}`
      )
      return 'ALONE'
    }
    const expiryEnabled = await this.configDomainService.instanceConfig.getOfferExpiryEnabled()
    const expirySeconds = expiryEnabled ? await this.configDomainService.instanceConfig.getOfferExpirySeconds() : null
    const offeredAt = new Date()
    const offerExpiresAt = expirySeconds !== null ? new Date(offeredAt.getTime() + expirySeconds * 1000) : null
    const offerGroupId = randomUUID()
    // Cross check 6: the order of the four stops, the same list on both, so the offer card and the job
    // screens draw one route through them. Copied into plain objects, the shape a Json column takes.
    const stopSequence = plan.sequence.stops.map((stop) => ({ deliveryId: stop.deliveryId, stop: stop.stop }))
    const offerOf = (amounts: typeof firstAmounts) => ({
      matchedCourierId: courier.id,
      offeredAt,
      offerExpiresAt,
      offerGroupId,
      stopSequence,
      totalCost: amounts.totalCost,
      totalCompensation: amounts.totalCompensation,
      fee: amounts.fee,
      feePercentage: amounts.feePercentage,
    })

    const claim = await this.deliveryRepository.claimStackWithinBox(
      courier.id,
      { deliveryId: first.id, data: offerOf(firstAmounts) },
      { deliveryId: second.id, data: offerOf(secondAmounts) }
    )
    if (claim !== 'CLAIMED') {
      this.logger.log(`Stack of deliveries ${first.id} and ${second.id} not written (${claim}); offering ${first.id} alone`)
      return 'ALONE'
    }

    // A stop that began while this matching ran: take both back (row 29 review), as for a single offer.
    if (await this.dispatchStopRepository.findOn(new Date())) {
      for (const id of [first.id, second.id]) {
        await this.deliveryRepository.updateIfMatches(
          id,
          { status: EnumDeliveryStatus.ASSIGNING_COURIER, matchedCourierId: courier.id, offeredAt, courierId: null },
          { matchedCourierId: null, offeredAt: null, offerExpiresAt: null, offerGroupId: null, stopSequence: Prisma.DbNull }
        )
      }
      this.logger.log(`Dispatch stopped while deliveries ${first.id} and ${second.id} were being offered; offer taken back`)
      return 'STOPPED'
    }

    this.logger.log(`Deliveries ${first.id} and ${second.id} are being offered together to courier: ${courier.id}`)
    const stops = stopParts(plan.sequence.stops)
    // The timing note goes on the first order's record only, as before.
    const pairs: [DeliveryEntity, DeliveryEntity, EventPart[]][] = [
      [first, second, timingNote],
      [second, first, []],
    ]
    // Spec 0066 (AC-3): counted once, for the delivery the matcher read, and carried by both rows; never for STATIC, which
    // leaves nobody out (agy review).
    const leftOutCount =
      match.reason && match.reason.strategy !== EnumCourierMatcherType.STATIC
        ? await this.leftOutForPosition(match.delivery.id)
        : 0
    for (const [delivery, partner, note] of pairs) {
      // The event says which order it was paired with and the stops, so members can audit each pairing
      // (value 1; scope row 80, Done when). Ids only, never an address.
      try {
        await this.saveOfferedEvent(
          delivery.id,
          courier.id,
          EnumEventActor.SYSTEM,
          offerExpiresAt,
          null,
          [...note, eventPart('STACK_PAIRED', { otherDeliveryId: partner.id, stops })],
          stackOfferReason(match.reason, partner.id, plan.sequence),
          leftOutCount
        )
      } catch (error) {
        this.logger.error(
          `Could not record OFFERED for delivery ${delivery.id}: ${errorSummaryForLog(error)}`,
          describeErrorForLog(error).stack
        )
      }
      // Each delivery keeps its own timer for the shared deadline; the first to run ends both (endOffer).
      if (expirySeconds !== null) {
        await this.scheduleOfferExpiry(delivery.id, courier.id, offeredAt, expirySeconds * 1000)
      }
      await this.removeNoCourierRetry(delivery.id)
    }

    // Both offers reach the open app, each carrying offerGroupId, so it shows them as one pair. Only the first
    // is pushed (cross check 11: one push per stack); the push names the other order, and a phone that wakes
    // to it loads both from the server.
    for (const id of [first.id, second.id]) {
      try {
        const updatedDelivery = await this.deliveryRepository.findByIdOrThrow(id)
        await this.sendOfferToRider(courier, updatedDelivery, id === first.id)
      } catch (error) {
        this.logger.error(`Could not send the offer of ${id} to courier ${courier.id}: ${errorSummaryForLog(error)}`)
      }
    }
    return 'OFFERED'
  }

  // Spec 0048 (row 81, AC-6): offers `delivery` to a rider already on a job, as one more order on the way. A
  // single offer of this one delivery (the job is never touched: AC-7), claimed under the rider's lock with
  // the check that the job is still the one thing they hold, its own amounts from its own quote (AC-9: the
  // added order pays in full), the stop list through both jobs (for the card and the route, AC-10), what it
  // adds in metres and seconds, and an OFFERED event whose reason is kind ADD_ON (value 1). Cross check 2: an
  // add on offered while the rider carries food gets twice the usual time to answer, and the push never
  // rings insistently (offer-push.service). Every add on has a deadline, Offer expiry on or off (81.14). 'NOT_ADDED' when nothing was written: the caller goes on as
  // without add ons.
  private async offerAddOn(delivery: DeliveryEntity, plan: AddOnPlan): Promise<OfferStepResult | 'NOT_ADDED'> {
    const { courierId, job, sequence } = plan
    let amounts: IDeliveryAmountsCalculationsResult
    try {
      amounts = await this.deliveryCalculationService.calculateDeliveryAmountsForMatchedCourier({
        deliveryId: delivery.id,
        courierId,
      })
    } catch (error) {
      this.logger.error(
        `Could not work out the pay of delivery ${delivery.id} as an add on; no add on: ${errorSummaryForLog(error)}`
      )
      return 'NOT_ADDED'
    }
    // Review fix (decision 81.14): an add on always has a deadline, the co-op's offerExpirySeconds, even while
    // Offer expiry is off for ordinary offers. Without one, a calm add on (no insistent ring, no reminders)
    // held the order away from every other rider, free ones included, until the busy rider looked. The
    // setting is editable in admin whether the switch is on or off; nothing is hard coded here.
    const baseSeconds = await this.configDomainService.instanceConfig.getOfferExpirySeconds()
    // Cross check 2: twice the time while carrying food, so the rider can stop before answering.
    const expirySeconds = plan.carryingFood ? baseSeconds * 2 : baseSeconds
    const offeredAt = new Date()
    const offerExpiresAt = new Date(offeredAt.getTime() + expirySeconds * 1000)
    const stopSequence = sequence.stops.map((stop) => ({ deliveryId: stop.deliveryId, stop: stop.stop }))

    const claim = await this.deliveryRepository.claimAddOnWithinBox(
      delivery.id,
      courierId,
      job.id,
      plan.jobStatuses,
      { status: EnumDeliveryStatus.ASSIGNING_COURIER, matchedCourierId: null, courierId: null },
      {
        matchedCourierId: courierId,
        offeredAt,
        offerExpiresAt,
        totalCost: amounts.totalCost,
        totalCompensation: amounts.totalCompensation,
        fee: amounts.fee,
        feePercentage: amounts.feePercentage,
        // Alone until accepted: the job joins it under one offerGroupId only then (joinAcceptedAddOn).
        offerGroupId: null,
        stopSequence,
        addOnExtraMetres: sequence.extraMetres,
        addOnExtraSeconds: sequence.extraSeconds,
      }
    )
    if (claim !== 'CLAIMED') {
      this.logger.log(`Add on of delivery ${delivery.id} to courier ${courierId} not written (${claim})`)
      return claim === 'NOT_WAITING' ? 'NOT_WAITING' : 'NOT_ADDED'
    }

    // A stop that began while this matching ran: take it back (row 29 review), as for a single offer.
    if (await this.dispatchStopRepository.findOn(new Date())) {
      await this.deliveryRepository.updateIfMatches(
        delivery.id,
        { status: EnumDeliveryStatus.ASSIGNING_COURIER, matchedCourierId: courierId, offeredAt, courierId: null },
        { matchedCourierId: null, offeredAt: null, offerExpiresAt: null, stopSequence: Prisma.DbNull }
      )
      this.logger.log(`Dispatch stopped while delivery ${delivery.id} was being offered as an add on; offer taken back`)
      return 'STOPPED'
    }

    this.logger.log(`Delivery ${delivery.id} is being offered to courier ${courierId} as an add on to delivery ${job.id}`)
    const figures = addOnFigures(sequence.extraMetres, sequence.extraSeconds)
    try {
      await this.saveOfferedEvent(
        delivery.id,
        courierId,
        EnumEventActor.SYSTEM,
        offerExpiresAt,
        null,
        [addOnPart(job.id, sequence, plan.carryingFood, plan.freeRiderFound)],
        addOnOfferReason({
          strategy: plan.strategy,
          currentDeliveryId: job.id,
          sequence,
          extraKm: figures?.extraKm ?? 0,
          extraMinutes: figures?.extraMinutes ?? 0,
          carryingFood: plan.carryingFood,
          candidateCount: plan.candidateCount,
          policy: plan.policy,
          freeRiderFound: plan.freeRiderFound,
        })
      )
    } catch (error) {
      this.logger.error(
        `Could not record OFFERED for delivery ${delivery.id}: ${errorSummaryForLog(error)}`,
        describeErrorForLog(error).stack
      )
    }
    await this.scheduleOfferExpiry(delivery.id, courierId, offeredAt, expirySeconds * 1000)
    await this.removeNoCourierRetry(delivery.id)

    try {
      const courier = await this.courierRepository.findById(courierId)
      const updatedDelivery = await this.deliveryRepository.findByIdOrThrow(delivery.id)
      if (courier) await this.sendOfferToRider(courier, updatedDelivery)
    } catch (error) {
      // The phone still finds the offer on its next fetch of new deliveries.
      this.logger.error(
        `Could not send the add on offer of ${delivery.id} to courier ${courierId}: ${errorSummaryForLog(error)}`
      )
    }
    return 'OFFERED'
  }

  // Row 81 (AC-10): an add on that left its offer. Accepted by the rider holding the job its stop list names:
  // the two become a pair (joinAcceptedAddOn). Ended any other way (cancelled, moved by an admin, accepted
  // for another rider): its stop list is cleared, since it names a job that is not its rider's. Never throws:
  // the list is only advisory.
  private async settleAddOnLeavingOffer(delivery: DeliveryEntity): Promise<void> {
    const jobId = addOnJobIdOf(delivery)
    if (!jobId) return
    try {
      const stops = delivery.stopSequence !== null ? stackStopsOf(delivery.stopSequence) : null
      if (delivery.status === EnumDeliveryStatus.ACCEPTED && delivery.courierId && stops) {
        // The job's status inside the join's transaction, or null when the join rolled back.
        const jobStatus = await this.deliveryRepository.joinAcceptedAddOn(delivery.id, jobId, delivery.courierId, stops)
        this.logger.log(
          jobStatus
            ? `Add on ${delivery.id} accepted; it rides with delivery ${jobId}`
            : `Add on ${delivery.id} accepted after delivery ${jobId} left its rider; it goes on alone`
        )
        // Row 146 (value 1): the job's own trail says a second order joined it, which changes when its food
        // arrives. Only after the join committed: a join that rolled back returns null and records nothing.
        if (jobStatus) {
          await this.recordAddOnJoined(jobId, delivery.id, delivery.courierId, jobStatus)
          // Review of row 149: the add on may have left between the join's commit and its record (a cancel in
          // that moment saw no join yet). Read it again; if it is no longer being worked, the job says so now.
          await this.recheckAddOnAfterJoin(delivery.id)
        }
        return
      }
      await this.deliveryRepository.updateIfMatches(delivery.id, { offerGroupId: null }, { stopSequence: Prisma.DbNull })
    } catch (error) {
      this.logger.error(`Could not settle the stop list of add on ${delivery.id}: ${errorSummaryForLog(error)}`)
    }
  }

  // Row 146: ADD_ON_JOINED on the job, naming the added delivery. No status change, so it is saved with the
  // job's status as both old and new (read inside the join's transaction, review of row 146), never through
  // processDeliveryEvent. Never throws: the join already happened, and a failed record is logged with both ids
  // so it can be written by hand.
  private async recordAddOnJoined(
    jobId: string,
    addOnId: string,
    courierId: string,
    jobStatus: EnumDeliveryStatus
  ): Promise<void> {
    try {
      const event: DeliveryAddOnJoinedEvent = {
        deliveryId: jobId,
        type: EnumDeliveryEventType.ADD_ON_JOINED,
        actor: EnumEventActor.SYSTEM,
        source: EnumDeliveryEventSource.OPENCOURIER,
        courierId,
        ...eventText('ADD_ON_JOINED', { courierId, addOnId }),
      }
      await this.saveDeliveryEvent(event, { transitionSuccessful: true, oldStatus: jobStatus, newStatus: jobStatus })
    } catch (error) {
      this.logger.error(
        `Could not record that add on ${addOnId} joined delivery ${jobId}: ${errorSummaryForLog(error)}`
      )
    }
  }

  // Review of row 149: the join's record and a leaving that raced it. Never throws: the join already happened.
  private async recheckAddOnAfterJoin(addOnId: string): Promise<void> {
    try {
      const addOn = await this.deliveryRepository.findById(addOnId)
      if (
        addOn &&
        !DELIVERY_ONGOING_STATUSES.includes(addOn.status) &&
        addOn.status !== EnumDeliveryStatus.DROPPED_OFF
      ) {
        await this.recordAddOnLeftIfJoined(addOnId)
      }
    } catch (error) {
      this.logger.error(`Could not check add on ${addOnId} again after its join: ${errorSummaryForLog(error)}`)
    }
  }

  // Row 149: ADD_ON_LEFT on the job this delivery last joined as an add on, if the pair has not already parted
  // on the record. Written only while the job is still being worked by the rider who took both, so a job that
  // ended, or went to another rider (the pair parted then, on the job's own trail), gets no line. Like the join,
  // no status change: saved with the job's status as both old and new, through saveDeliveryEvent.
  private async recordAddOnLeftIfJoined(addOnId: string): Promise<void> {
    const join = await this.deliveryEventRepository.findLatestAddOnJoinOf(addOnId)
    if (!join?.courierId) return
    if (await this.deliveryEventRepository.hasAddOnLeftSince(join.deliveryId, addOnId, join.createdAt)) return
    const job = await this.deliveryRepository.findById(join.deliveryId)
    if (!job || job.courierId !== join.courierId || !DELIVERY_ONGOING_STATUSES.includes(job.status)) return
    const event: DeliveryAddOnLeftEvent = {
      deliveryId: job.id,
      type: EnumDeliveryEventType.ADD_ON_LEFT,
      actor: EnumEventActor.SYSTEM,
      source: EnumDeliveryEventSource.OPENCOURIER,
      courierId: join.courierId,
      ...eventText('ADD_ON_LEFT', { courierId: join.courierId, addOnId }),
    }
    await this.saveDeliveryEvent(event, { transitionSuccessful: true, oldStatus: job.status, newStatus: job.status })
  }

  // Spec 0066 (row 209): the count of riders left out only for an old position, for a record. A count that cannot be
  // read is 0, so the offer's reason or the no rider record is always written.
  private async leftOutForPosition(deliveryId: string): Promise<number> {
    try {
      return await this.deliveryMatchingService.countLeftOutForPosition(deliveryId)
    } catch {
      // `catch {` with no name: the error itself is not needed, only that the count could not be read.
      return 0
    }
  }

  // The no rider record's record only value: the count when above 0, nothing otherwise, so an instance that never turns
  // the setting on stores the same params as before (row 209 review).
  private async leftOutRecord(deliveryId: string): Promise<Record<string, number>> {
    const count = await this.leftOutForPosition(deliveryId)
    return count > 0 ? { leftOutNoRecentPosition: count } : {}
  }

  // Row 262: the riders skipped for this order, as SKIPPED_UNTIL parts. Row 369: a rider an admin withdrew it from is left
  // out for the order's life (spec 0069), so they are named with no time (SKIPPED_FOR_GOOD), also when they are on the skip
  // list as well. `anyUntil`: whether somebody's time will pass. Never throws: a list that cannot be read is left out of
  // the sentence, and the record is still written.
  private async skippedForRecord(deliveryId: string): Promise<{ parts: EventPart[]; anyUntil: boolean }> {
    let withdrawn: string[] = []
    try {
      withdrawn = await this.deliveryEventRepository.findWithdrawnCourierIds(deliveryId)
    } catch (error) {
      this.logger.error(`Could not read the withdrawn riders of delivery ${deliveryId}: ${errorSummaryForLog(error)}`)
    }
    let timed: EventPart[] = []
    try {
      const skipped = await getSkippedCouriersWithEnds(this.cacheService, deliveryId)
      timed = skipped
        .filter(({ courierId }) => !withdrawn.includes(courierId))
        .map(({ courierId, until }) => eventPart('SKIPPED_UNTIL', { courierId, until: until.toISOString() }))
    } catch (error) {
      this.logger.error(`Could not read the skip list of delivery ${deliveryId}: ${errorSummaryForLog(error)}`)
    }
    const forGood = withdrawn.map((courierId) => eventPart('SKIPPED_FOR_GOOD', { courierId }))
    return { parts: [...timed, ...forGood], anyUntil: timed.length > 0 }
  }

  // Matching found nobody (flow 4): one NO_COURIER_AVAILABLE per waiting spell, then the backstop.
  // A spell starts when nobody is found and ends when an offer goes out, so a new
  // NO_COURIER_AVAILABLE is written unless the newer of the two is already NO_COURIER_AVAILABLE.
  // `countLeftOut`: the matcher found nobody (spec 0066, AC-4), so the record counts the riders left out for an old
  // position; after a refused match it carries no count.
  private async recordNoCourierAvailable(deliveryId: string, countLeftOut = false): Promise<void> {
    const latest = await this.deliveryEventRepository.findLatestOfTypes(deliveryId, [
      EnumDeliveryEventType.OFFERED,
      EnumDeliveryEventType.NO_COURIER_AVAILABLE,
    ])

    if (latest?.type !== EnumDeliveryEventType.NO_COURIER_AVAILABLE) {
      // Spec 0066 (row 209, AC-4): riders in range left out only for an old position, a count that only adminweb
      // shows; the sentence is today's for everyone.
      const recordOnly = countLeftOut ? await this.leftOutRecord(deliveryId) : {}
      // Row 262: after a hand back (or a decline, or a missed offer) the rider who gave it up sits out this order for
      // offerSkipMinutes. "No rider free" alone read as if nobody could take it, so while anyone is skipped the record
      // names them and says until when. Row 369: with only withdrawn riders no time will pass, so the sentence names none.
      const { parts: skipped, anyUntil } = await this.skippedForRecord(deliveryId)
      const text =
        skipped.length === 0
          ? eventText('NO_COURIER_AVAILABLE', {}, recordOnly)
          : eventText(
              anyUntil ? 'NO_COURIER_AVAILABLE_SKIPPING' : 'NO_COURIER_AVAILABLE_WITHDRAWN',
              { skipped },
              recordOnly
            )
      const noCourierEvent: DeliveryNoCourierAvailableEvent = {
        deliveryId,
        type: EnumDeliveryEventType.NO_COURIER_AVAILABLE,
        actor: EnumEventActor.SYSTEM,
        source: EnumDeliveryEventSource.OPENCOURIER,
        ...text,
      }
      await this.saveDeliveryEvent(noCourierEvent, {
        transitionSuccessful: true,
        oldStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
        newStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
      })
    }

    await this.scheduleNoCourierRetry(deliveryId)
  }

  // One OFFERED row per offer (AC-2): who was offered, by whom (SYSTEM or ADMIN), and the deadline.
  // `replacedCourierId` names the rider whose open offer an admin moved to this one, so the timeline
  // shows that offer ending without an OFFER_EXPIRED, which would read as the rider's miss.
  // `reason`: spec 0044 (AC-6), why this rider. Written beside the event, after it: an offer whose
  // reason cannot be written is still made (pay first), and the failure is logged as an error.
  private async saveOfferedEvent(
    deliveryId: string,
    courierId: string,
    actor: EnumEventActor,
    offerExpiresAt: Date | null,
    replacedCourierId: string | null = null,
    // Spec 0054: what else the record says (timing, the stack's partner and stops, the add on), as parts.
    notes: EventPart[] = [],
    reason: OfferReasonInput | null = null,
    // Spec 0066 (AC-3): a count worked out once by the caller (both rows of a stack offer carry the same one).
    leftOutCount?: number
  ): Promise<void> {
    const deadline = offerExpiresAt
      ? eventPart('OFFER_DEADLINE', { at: offerExpiresAt.toISOString() })
      : eventPart('OFFER_NO_DEADLINE', {})
    const replaced = replacedCourierId ? [eventPart('OFFER_MOVED_BY_ADMIN', { courierId: replacedCourierId })] : []
    const offeredEvent: DeliveryOfferedEvent = {
      deliveryId,
      type: EnumDeliveryEventType.OFFERED,
      actor,
      source: EnumDeliveryEventSource.OPENCOURIER,
      courierId,
      ...eventText('OFFERED', { courierId, deadline, extras: [...replaced, ...notes] }),
    }
    const saved = await this.saveDeliveryEvent(offeredEvent, {
      transitionSuccessful: true,
      oldStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
      newStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
    })
    if (!reason) {
      this.logger.error(`Offer of delivery ${deliveryId} to courier ${courierId} has no reason to record (spec 0044)`)
      return
    }
    try {
      if (!this.offerReasonRepository) throw new Error('OfferReasonRepository is not provided')
      // Spec 0066 (row 209, AC-3): an automatic offer counts the riders in range left out only for an old position.
      // STATIC (the test matcher) leaves nobody out, so it records no count (row 209 review).
      const counted = actor === EnumEventActor.SYSTEM && reason.strategy !== EnumCourierMatcherType.STATIC
      const leftOutNoRecentPosition = !counted ? 0 : leftOutCount ?? (await this.leftOutForPosition(deliveryId))
      await this.offerReasonRepository.create(saved.id, deliveryId, courierId, { ...reason, leftOutNoRecentPosition })
    } catch (error) {
      this.logger.error(`Could not record the offer reason for delivery ${deliveryId}: ${errorSummaryForLog(error)}`)
    }
  }

  // Spec 0031, AC-2, AC-5, AC-6: when this offer is due, and what its event says. Never throws, and
  // never carries a coordinate into the note or a log line (value 5): a route that cannot be worked
  // out means the offer goes now and says so, so a delivery is never stuck waiting on the router.
  private async offerTimingOf(match: {
    courier: { id: string }
    delivery: { readyAt: Date | null; foodReadyAt: Date | null; undispatchedAt: Date | null }
    pickupLocation: { latitude: number; longitude: number }
    travelSeconds?: number | null
  }): Promise<OfferTiming> {
    const config = this.configDomainService.instanceConfig
    if (!(await config.getOfferTimingEnabled())) {
      return match.delivery.undispatchedAt ? this.holdAfterRiderLeft(match.delivery) : { dueInMs: 0, note: [] }
    }
    const readyTime = match.delivery.foodReadyAt ?? match.delivery.readyAt
    if (!readyTime) return { dueInMs: 0, note: [] }

    // Only asked when the matcher did not work it out. A null from the matcher already means no route.
    const travelSeconds =
      match.travelSeconds !== undefined
        ? match.travelSeconds
        : await this.roadSecondsToPickup(match.courier.id, match.pickupLocation)
    if (travelSeconds === null) return { dueInMs: 0, note: [eventPart('TIMING_TRAVEL_UNKNOWN', { readyAt: readyTime.toISOString() })] }

    const leadMinutes = await config.getOfferLeadMinutes()
    const dueAt = readyTime.getTime() - travelSeconds * 1000 - leadMinutes * 60_000
    return {
      dueInMs: dueAt - Date.now(),
      note: [
        eventPart('TIMING_TRAVEL', {
          readyAt: readyTime.toISOString(),
          travelMinutes: Math.round(travelSeconds / 60),
          leadMinutes,
        }),
      ],
    }
  }

  // Spec 0033 (AC-7): a rider left this order because the food was late, so with Timed offers off it
  // is still not offered again until the food is ready or nearly due. No travel time here: that is
  // part of Timed offers. Food marked ready, or no ready time at all, goes out as usual.
  private async holdAfterRiderLeft(delivery: { readyAt: Date | null; foodReadyAt: Date | null }): Promise<OfferTiming> {
    if (delivery.foodReadyAt || !delivery.readyAt) return { dueInMs: 0, note: [] }
    const leadMinutes = await this.configDomainService.instanceConfig.getOfferLeadMinutes()
    return {
      dueInMs: delivery.readyAt.getTime() - leadMinutes * 60_000 - Date.now(),
      note: [eventPart('TIMING_LEAD', { readyAt: delivery.readyAt.toISOString(), leadMinutes })],
    }
  }

  private async roadSecondsToPickup(
    courierId: string,
    pickupLocation: { latitude: number; longitude: number }
  ): Promise<number | null> {
    try {
      const fromLocation = await this.courierRepository.getCurrentLocation(courierId)
      if (!fromLocation) return null
      const route = await this.osrmRoutingService.getRoute({ fromLocation, toLocation: pickupLocation })
      return route.durationSeconds
    } catch (error) {
      this.logger.warn(`No route for courier ${courierId} to the pickup: ${errorSummaryForLog(error)}`)
      return null
    }
  }

  // CANCELED or FAILED (flow 7): an open offer ends with the status change and the backstop goes.
  // A pending offer-expiry job finds the status changed and does nothing. If a rider was working the
  // delivery, they are free again.
  // Spec 0015. The CANCELED status write is conditional on the status and rider read when the event
  // came in (AC-14): a drop off, a pickup, a reassignment or another cancel that got there first
  // makes it miss, the throw below makes processDeliveryEvent save a failed transition, and nothing
  // is paid or charged. When it lands, cancelledFromStatus is truly where the cancellation came from.
  private async cancelDelivery(dbDelivery: DeliveryEntity, deliveryEvent: DeliveryEvent, oldStatus: EnumDeliveryStatus) {
    const cancelledBy =
      deliveryEvent.type === EnumDeliveryEventType.CANCELED && deliveryEvent.cancelledBy
        ? deliveryEvent.cancelledBy
        : EnumCancelledBy.COOP
    const clearOffer =
      oldStatus === EnumDeliveryStatus.ASSIGNING_COURIER
        ? { matchedCourierId: null, offeredAt: null, offerExpiresAt: null }
        : {}
    // The pay rule in force now, kept with the cancellation (decision 32.18), so an award the sweep
    // writes later pays under it even if a representative saves another rule meanwhile. A read that
    // fails never stops the cancel: the award then reads the rule when it is written, as before.
    let cancellationPayoutPolicy: string | null = null
    try {
      cancellationPayoutPolicy = await this.configDomainService.instanceConfig.getCancellationPayoutPolicy()
    } catch (error) {
      this.logger.warn(
        `Could not read cancellationPayoutPolicy while cancelling ${dbDelivery.id}: ${errorSummaryForLog(error)}`
      )
    }

    const written = await this.deliveryRepository.updateIfMatches(
      dbDelivery.id,
      { status: oldStatus, courierId: dbDelivery.courierId },
      {
        status: EnumDeliveryStatus.CANCELED,
        cancelledBy,
        cancelledFromStatus: oldStatus,
        cancelledAt: new Date(),
        cancellationPayoutPolicy,
        ...clearOffer,
        // Spec 0020 (AC-2): a cancelled order can no longer be handed back.
        acceptedAt: null,
        handBackUntil: null,
        arrivedAtPickupAt: null,
      }
    )
    if (!written) {
      throw new CantUpdateDeliveryStatusError(
        `Delivery ${dbDelivery.id} changed while it was being cancelled (it was ${oldStatus}); the cancellation did not take`
      )
    }

    await this.saveDeliveryEvent(deliveryEvent, {
      transitionSuccessful: true,
      oldStatus,
      newStatus: EnumDeliveryStatus.CANCELED,
    })

    // From here the delivery is cancelled. Each step below is guarded: none may undo that or skip
    // the next. The pay comes before the rider is told, so the card can show the amount at once.
    await this.settleCancellation(dbDelivery.id)

    try {
      const updated = await this.deliveryRepository.findByIdOrThrow(dbDelivery.id)
      if (updated.partnerId) {
        await this.notifyPartner(updated.partnerId, EnumDeliveryStatus.CANCELED, oldStatus, deliveryEvent)
      }
      if (updated.courierId) {
        await this.notifyCourier(updated.courierId, updated, EnumDeliveryStatus.CANCELED, oldStatus, deliveryEvent)
      }
    } catch (error) {
      this.logger.error(
        `Could not tell the restaurant or rider that delivery ${dbDelivery.id} was cancelled: ${errorSummaryForLog(
          error
        )}`
      )
    }
    if (dbDelivery.courierId && DELIVERY_ONGOING_STATUSES.includes(oldStatus)) {
      // The rider's phone: an alert of its own even when the app is closed (AC-7). Fire and forget.
      // Row 377: a rider who left an unanswered split is not told that somebody cancelled.
      const leftSplit = deliveryEvent.messageCode === 'SPLIT_LEFT_CANCELLED'
      this.offerPushService.jobCancelled(dbDelivery.courierId, dbDelivery.id, leftSplit)
    }
    // A rider offered it but not yet holding it drops the offer now, rather than ringing until the
    // expiry job finds the status changed (row 32 review). Not their miss: MOVED, no skip list.
    if (oldStatus === EnumDeliveryStatus.ASSIGNING_COURIER && dbDelivery.matchedCourierId) {
      try {
        const offeredCourier = await this.courierRepository.findById(dbDelivery.matchedCourierId)
        if (offeredCourier) {
          await this.sendOfferEndedToRider(offeredCourier, {
            deliveryId: dbDelivery.id,
            reason: 'MOVED',
            offeredAt: dbDelivery.offeredAt?.toISOString() ?? null,
          })
        }
      } catch (error) {
        this.logger.error(
          `Could not end the open offer of cancelled delivery ${dbDelivery.id}: ${errorSummaryForLog(error)}`
        )
      }
    }

    await this.removeNoCourierRetry(dbDelivery.id)
    if (dbDelivery.courierId) {
      await this.matchWaitingDeliveries()
    }
  }

  // Spec 0015. Pays the rider and charges the restaurant for a cancellation that came after a rider
  // accepted, whichever of the two is still missing. Safe to call any number of times (the inline
  // call above and the minute sweep): each half is written once. Never throws.
  async settleCancellation(deliveryId: string): Promise<void> {
    let delivery: DeliveryEntity | null
    try {
      delivery = await this.deliveryRepository.findById(deliveryId)
    } catch (error) {
      this.logger.error(`CANCELLATION_SETTLE_FAILED {"deliveryId":"${deliveryId}"}: ${errorSummaryForLog(error)}`)
      return
    }
    if (
      !delivery ||
      !delivery.cancelledAt ||
      !delivery.cancelledFromStatus ||
      !DELIVERY_ONGOING_STATUSES.includes(delivery.cancelledFromStatus)
    ) {
      return
    }
    if (delivery.courierId) {
      // Spec 0035 (AC-14): an approval after pickup sets the pay of this cancellation, for the amount
      // fixed at the approve; an unpaid reason pays nothing. Read first, so a failed read stops the
      // award: the sweep tries again, rather than paying under the wrong rule.
      let approved: DeliveryRemovalRequest | null
      try {
        approved = await this.removalRequestRepository.findApprovedAfterPickup(delivery.id, delivery.courierId)
      } catch (error) {
        this.logger.error(`REMOVAL_LOOKUP_FAILED {"deliveryId":"${delivery.id}"}: ${errorSummaryForLog(error)}`)
        return
      }
      const skipAward = approved !== null && !approved.paidToRider
      const awardDone = skipAward || (await this.awardCancellationPay(delivery, delivery.courierId, approved))
      if (approved && !approved.settledAt && awardDone) {
        // Caught here because this runs inside the cancel: a failed charge or stamp must not stop the
        // restaurant's webhook or the rider's cancelled job push. settledAt stays null for the sweep.
        try {
          await this.finishRemovalSettlement(delivery, approved)
        } catch (error) {
          this.logger.error(`REMOVAL_SETTLE_FAILED {"deliveryId":"${delivery.id}"}: ${errorSummaryForLog(error)}`)
        }
      }
    } else {
      // Should not happen (a rider is set on accept); say so rather than leave it quietly unpaid.
      this.logger.warn(
        `Delivery ${delivery.id} was cancelled from ${delivery.cancelledFromStatus} with no rider: no cancellation pay`
      )
    }
    if (delivery.cancelledBy === EnumCancelledBy.RESTAURANT) {
      await this.chargePartnerForCancellation(delivery)
    }
  }

  // The CourierCompensation row (unique by delivery) and its COURIER_PAID_FOR_CANCELLATION event, which reads what
  // the row paid (AC-1, AC-2). Row 265: a new row is saved with its event in one transaction (savePayoutWithRecord).
  // A row already there (an earlier call, the sweep, or a row saved before row 265 in two steps) gets its event only
  // if it has none. Never throws: a failure is logged with ids and amount only, and the sweep tries again (AC-10).
  // `approved`, when set (spec 0035), is the removal approval whose fixed amount pays this cancellation.
  // Returns whether the row and its event are both written.
  private async awardCancellationPay(
    delivery: DeliveryEntity,
    courierId: string,
    approved: DeliveryRemovalRequest | null = null
  ): Promise<boolean> {
    const logContext: Record<string, string | number | null> = {
      deliveryId: delivery.id,
      courierId,
      amount: null,
      policy: null,
    }
    try {
      let award = await this.courierCompensationRepository.findCancellationAward(delivery.id)
      if (!award) {
        // Spec 0035 (AC-14): the amount and rule fixed at the approve, when there was one.
        const { policy, amount } =
          approved && approved.payAmount !== null && approved.payPolicy
            ? { policy: approved.payPolicy, amount: approved.payAmount }
            : await this.cancellationPayoutThen(delivery)
        logContext.amount = amount
        logContext.policy = policy
        const weatherCents = await this.weatherCentsIn(delivery, { policy, amount })
        const written = await this.savePayoutWithRecord(
          delivery.status,
          (tx) =>
            this.courierCompensationRepository.create(
              {
                amount,
                currencyCode: delivery.currencyCode,
                reason: EnumCourierCompensationReason.CANCELLATION,
                policy,
                message: approved
                  ? `Paid for a job cancelled after a removal was approved (${approved.label})`
                  : `Paid for a job cancelled by ${delivery.cancelledBy ?? EnumCancelledBy.COOP}`,
                courierId,
                deliveryId: delivery.id,
                cancellationOf: delivery.id,
              },
              tx
            ),
          (row) => cancellationPaidEvent(delivery, row, weatherCents)
        )
        // Saved with its event: nothing is missing.
        if (written) return true
        // Another writer saved it first: read that row, and give it its event below if it has none.
        award = await this.courierCompensationRepository.findCancellationAward(delivery.id)
        if (!award) throw new Error(`The cancellation award of delivery ${delivery.id} was refused as a duplicate but is not there`)
      }
      logContext.amount = award.amount
      logContext.policy = award.policy

      // A row already there: its event, if missing. Check, then write: safe with one worker (BullMQ runs the sweep
      // one job at a time, and the sweep leaves the newest minute to this inline call). A second backend instance
      // would want a unique key on the event, due with the payments rows (row 32 review).
      const paidEvent = await this.deliveryEventRepository.findLatestOfTypes(delivery.id, [
        EnumDeliveryEventType.COURIER_PAID_FOR_CANCELLATION,
      ])
      if (!paidEvent) {
        const weatherCents = await this.weatherCentsIn(delivery, award)
        await this.recordCancellationEvent(cancellationPaidEvent(delivery, award, weatherCents), delivery.status)
      }
      return true
    } catch (error) {
      this.logger.error(
        `CANCELLATION_PAYOUT_FAILED ${JSON.stringify(logContext)}: ${errorSummaryForLog(error)}`,
        describeErrorForLog(error).stack
      )
      return false
    }
  }

  // The amount a cancellation with no removal approval behind it pays, from the settings in force when it was cancelled
  // (spec 0109, AC-4), however late this runs.
  private async cancellationPayoutThen(delivery: DeliveryEntity): Promise<{ policy: string; amount: number }> {
    // Always set here (settleCancellation checks it). `?? undefined` only turns the type's null into "now".
    const cancelledAt = delivery.cancelledAt ?? undefined
    const menu = await this.configDomainService.instanceConfig.getReassignmentPayoutPolicies(cancelledAt)
    // The rule stored with the cancellation (decision 32.18); a delivery cancelled before that column existed, or
    // whose read failed, takes the rule of that moment from the settings record.
    const storedPolicy =
      delivery.cancellationPayoutPolicy ??
      (await this.configDomainService.instanceConfig.getCancellationPayoutPolicy(cancelledAt))
    // Spec 0112 (AC-11): with the harsh weather supplement only when the restaurant is charged for it.
    const payBase = cancellationPayBase(
      delivery,
      await supplementOfOrder(this.deliveryQuoteRepository, delivery.deliveryQuoteId)
    )
    const { policy, amount, warnings } = resolveCancellationPayout(menu, storedPolicy, payBase)
    for (const warning of warnings) {
      this.logger.warn(`Cancellation pay for delivery ${delivery.id}: ${warning}`)
    }
    return { policy, amount }
  }

  // Spec 0112: how much of a cancellation's pay is the harsh weather supplement: what was paid, minus what the same policy
  // gives on the normal pay. 0 when the pay left it out. Kept on the pay record for the rider's Earnings and the matcher.
  private async weatherCentsIn(delivery: DeliveryEntity, paid: { policy: string; amount: number }): Promise<number> {
    const { weatherFee } = await supplementOfOrder(this.deliveryQuoteRepository, delivery.deliveryQuoteId)
    if (weatherFee === 0) return 0
    const menu = await this.configDomainService.instanceConfig.getReassignmentPayoutPolicies(
      delivery.cancelledAt ?? undefined
    )
    const normalPay = payWithoutSupplement(delivery.totalCompensation, weatherFee)
    const withoutIt = resolveCancellationPayout(menu, paid.policy, normalPay).amount
    return Math.min(weatherFee, Math.max(0, paid.amount - withoutIt))
  }

  // A restaurant's own cancellation after a rider accepted is charged to it, the delivery's price
  // (AC-6). Written once; never throws. Spec 0110: nothing is written when who cancelled was corrected meanwhile.
  private async chargePartnerForCancellation(delivery: DeliveryEntity): Promise<void> {
    if (!delivery.partnerId) {
      this.logger.warn(`Delivery ${delivery.id} was cancelled by the restaurant but has no partner: no charge recorded`)
      return
    }
    const amount = delivery.totalCost ?? 0
    try {
      if (await this.partnerChargeRepository.findByDeliveryId(delivery.id)) return
      if (delivery.totalCost === null) {
        this.logger.warn(`Delivery ${delivery.id} has no totalCost: the restaurant's cancellation charge is 0`)
      }
      await this.partnerChargeRepository.createOnce({
        partnerId: delivery.partnerId,
        deliveryId: delivery.id,
        amount,
        currencyCode: delivery.currencyCode,
        reason: EnumPartnerChargeReason.CANCELLATION,
      })
    } catch (error) {
      this.logger.error(
        `CANCELLATION_CHARGE_FAILED ${JSON.stringify({
          deliveryId: delivery.id,
          partnerId: delivery.partnerId,
          amount,
        })}: ${errorSummaryForLog(error)}`,
        describeErrorForLog(error).stack
      )
    }
  }

  // Spec 0015. Records a cancellation event (the pay) on a delivery whose status does
  // not change: never through processDeliveryEvent, which would drop it (no legal transition). The
  // status is CANCELED, or FAILED if the cancelled delivery has failed since.
  async recordCancellationEvent(
    event: DeliveryCourierPaidForCancellationEvent,
    status: EnumDeliveryStatus
  ): Promise<void> {
    await this.saveDeliveryEvent(event, { transitionSuccessful: true, oldStatus: status, newStatus: status })
  }

  // Spec 0016. Records a rider's drop off pin move: no status change, so never through
  // processDeliveryEvent (which would drop it). Old and new status are both the current one.
  async recordDropoffPointCorrectedEvent(
    event: DeliveryDropoffPointCorrectedEvent,
    status: EnumDeliveryStatus
  ): Promise<void> {
    await this.saveDeliveryEvent(event, { transitionSuccessful: true, oldStatus: status, newStatus: status })
  }

  // Spec 0032: a product report and its resolution, with no status change.
  async recordProductReportEvent(
    event: DeliveryProductReportedEvent | DeliveryProductReportResolvedEvent,
    status: EnumDeliveryStatus
  ): Promise<void> {
    await this.saveDeliveryEvent(event, { transitionSuccessful: true, oldStatus: status, newStatus: status })
  }

  // Spec 0035 (AC-23): whether this very reassignment's REASSIGNED row was saved as successful.
  async hasSuccessfulReassignedWithMessage(deliveryId: string, message: string): Promise<boolean> {
    return this.deliveryEventRepository.hasSuccessfulReassignedWithMessage(deliveryId, message)
  }

  // Spec 0043: a box record (a size assumed or changed, an admin past a full box). No status change,
  // so never through processDeliveryEvent (which refuses these); old and new status are the same.
  async recordBoxEvent(event: DeliveryBoxEvent, status: EnumDeliveryStatus): Promise<void> {
    await this.saveDeliveryEvent(event, { transitionSuccessful: true, oldStatus: status, newStatus: status })
  }

  // Spec 0047: a split event, saved with the old status equal to the new (no status change).
  async recordSplitEvent(event: DeliverySplitEvent, status: EnumDeliveryStatus): Promise<void> {
    await this.saveDeliveryEvent(event, { transitionSuccessful: true, oldStatus: status, newStatus: status })
  }

  // Spec 0047 (AC-3), row 11 review: the stamp a closing write stores when the split wait earns pay under
  // the settings in force at the close (spec 0033's rule for `waitPayOwedAt`), or null. If the settings
  // cannot be read, the wait is stamped anyway: the settle reads the rate again, and an unpaid rider is the
  // worse mistake (value 4).
  async splitWaitOwedAt(flaggedAt: Date, endedAt: Date): Promise<Date | null> {
    try {
      const config = this.configDomainService.instanceConfig
      if (!(await config.getWaitPayEnabled())) return null
      if ((await config.getWaitPayCentsPerMinute()) <= 0) return null
      return splitWaitMinutes(flaggedAt, endedAt) > 0 ? endedAt : null
    } catch (error) {
      this.logger.error(`Could not read the wait pay settings for a split wait: ${errorSummaryForLog(error)}`)
      return endedAt
    }
  }

  // Spec 0047 (AC-3, cross check 1): the wait from a split flag to the close, paid at the co-op's rate with
  // no free minutes, whole minutes rounded down, as one WAITING award (policy SPLIT_WAIT) with its
  // COURIER_PAID_FOR_WAIT event, and charged to the restaurant when the request was CONFIRMED or LEFT (the
  // restaurant picked the size); REFUSED and VOID are the co-op's. Read from the stored request, so the
  // sweep can call it again: does nothing unless `waitOwedAt` is set, writes each piece once (keyed by the
  // request id), and clears the stamp only when all of them exist. Never throws.
  async settleSplitWait(requestId: string): Promise<void> {
    try {
      if (!this.splitRequestRepository) return
      const request = await this.splitRequestRepository.findById(requestId)
      const stamp = request?.waitOwedAt
      if (!request || !stamp) return
      const endedAt = request.answeredAt ?? stamp
      const chargeRestaurant =
        request.status === EnumSplitRequestStatus.CONFIRMED || request.status === EnumSplitRequestStatus.LEFT
      // Spec 0109 (AC-4): the rate in force at the close. Off or 0 then writes nothing (the close stamps the wait
      // anyway when it could not read the settings).
      const config = this.configDomainService.instanceConfig
      const waitPayOn = await config.getWaitPayEnabled(endedAt)
      const centsPerMinute = waitPayOn ? await config.getWaitPayCentsPerMinute(endedAt) : 0
      const minutes = splitWaitMinutes(request.createdAt, endedAt)
      if (centsPerMinute > 0 && minutes > 0) {
        const delivery = await this.deliveryRepository.findByIdOrThrow(request.deliveryId)
        // Row 265: the rider's row and its COURIER_PAID_FOR_WAIT event in one transaction.
        const written = await this.savePayoutWithRecord(
          delivery.status,
          (tx) =>
            this.courierCompensationRepository.create(
              {
                amount: minutes * centsPerMinute,
                currencyCode: delivery.currencyCode,
                reason: EnumCourierCompensationReason.WAITING,
                policy: 'SPLIT_WAIT',
                message: `Waited ${minutes} min while dispatch split the order, at ${centsPerMinute} cents a minute`,
                waitMinutes: minutes,
                courierId: request.courierId,
                deliveryId: delivery.id,
                splitWaitOf: request.id,
              },
              tx
            ),
          (row) => splitWaitPaidEvent(delivery.id, row, request.id, minutes, centsPerMinute)
        )
        // Refused as a duplicate: an earlier try saved it. Read that award, the source of the charge below.
        const award = written ?? (await this.courierCompensationRepository.findSplitWaitPay(request.id))
        if (!award) throw new Error(`The split wait pay of request ${request.id} was refused as a duplicate but is not there`)
        if (!written) {
          // An award saved before row 265, in two steps, may lack its event. Found by the split request's id alone,
          // so rewording the English template (en.ts) cannot hide the first event and write a second (review of
          // 2026-11-22). The id is a cuid: no other line carries it.
          const paidMessages = await this.deliveryEventRepository.findWaitPaidMessages(delivery.id)
          if (!paidMessages.some((message) => message.includes(request.id))) {
            await this.saveDeliveryEvent(splitWaitPaidEvent(delivery.id, award, request.id, minutes, centsPerMinute), {
              transitionSuccessful: true,
              oldStatus: delivery.status,
              newStatus: delivery.status,
            })
          }
        }
        if (chargeRestaurant && delivery.partnerId) {
          await this.partnerChargeRepository.createSplitWaitChargeOnce({
            partnerId: delivery.partnerId,
            deliveryId: delivery.id,
            amount: award.amount,
            currencyCode: award.currencyCode,
            reason: EnumPartnerChargeReason.WAITING,
            waitMinutes: award.waitMinutes,
            splitWaitOf: request.id,
          })
        } else if (chargeRestaurant) {
          this.logger.warn(`Delivery ${delivery.id} has no restaurant: the split wait is not charged to anyone`)
        }
      }
      await this.splitRequestRepository.clearWaitOwed(request.id, stamp)
    } catch (error) {
      // The stamp stays, so the sweeps try again (every minute for a day, then hourly up to 30 days, spec 0109).
      this.logger.error(`SPLIT_WAIT_PAY_FAILED split ${requestId}: ${errorSummaryForLog(error)}`)
    }
  }

  // Row 11 review: the minute sweep's step for split waits still owed, closed between `since` and `before`.
  // Returns how many it tried.
  async settleOwedSplitWaits(since: Date, before: Date): Promise<number> {
    if (!this.splitRequestRepository) return 0
    const owing = await this.splitRequestRepository.findOwingWait(since, before)
    // Spec 0107 (AC-5): in the name of the admin who answered the split, if one did.
    for (const request of owing) {
      await runAsAdmin(request.answeredByUserId, () => this.settleSplitWait(request.id))
    }
    return owing.length
  }

  // Spec 0047 (cross check 6): whatever takes the rider off or ends the delivery closes an open split
  // request as VOID, pays the split wait up to now (the co-op's, nothing showed the size was wrong), and
  // says so on the record. Guarded by the caller.
  private async voidOpenSplitRequest(deliveryId: string, status: EnumDeliveryStatus): Promise<void> {
    if (!this.splitRequestRepository) return
    const open = await this.splitRequestRepository.findOpenForDelivery(deliveryId)
    if (!open) return
    const now = new Date()
    const closed = await this.splitRequestRepository.closeIfOpen(open.id, {
      status: EnumSplitRequestStatus.VOID,
      answeredAt: now,
      waitOwedAt: await this.splitWaitOwedAt(open.createdAt, now),
    })
    if (!closed) return
    const event: DeliverySplitClosedEvent = {
      deliveryId,
      type: EnumDeliveryEventType.SPLIT_CLOSED,
      actor: EnumEventActor.SYSTEM,
      source: EnumDeliveryEventSource.OPENCOURIER,
      courierId: open.courierId,
      ...eventText('SPLIT_VOIDED', { splitId: open.id }),
    }
    try {
      await this.recordSplitEvent(event, status)
    } catch (error) {
      this.logger.error(`Could not record the void of split ${open.id}: ${errorSummaryForLog(error)}`)
    }
    await this.settleSplitWait(open.id)
  }

  // Row 417: a leg that ends while no rider has it, after a rider was taken off it before pickup for a reason the restaurant
  // is charged for. That charge covers the one rider who is paid, so the split's charge would cover nobody.
  private async splitChargeCoversNobody(deliveryId: string): Promise<boolean> {
    const delivery = await this.deliveryRepository.findById(deliveryId)
    if (!delivery || delivery.courierId) return false
    return this.removalRequestRepository.wasChargedBeforePickup(deliveryId)
  }

  // Spec 0047 (cross check 5): a leg made by a split that ends without ever being accepted takes back its
  // restaurant charge (unless already billed), with an event. Row 417: also when that charge covers no rider.
  // Row 421: the charge and its event are saved in one transaction, so money never changes without its line on the
  // trail (binding value 1). If the event cannot be saved, the charge goes back to counting.
  // Row 422: a later try (`isRetry`) leaves a charge that an admin waived or put back. Answers whether this call took it back.
  // Guarded by the caller, which logs the error.
  private async voidSplitLegChargeIfNotNeeded(
    deliveryId: string,
    status: EnumDeliveryStatus,
    isRetry = false
  ): Promise<boolean> {
    if (
      (await this.deliveryEventRepository.hasSuccessfulEvent(deliveryId, EnumDeliveryEventType.ACCEPTED)) &&
      !(await this.splitChargeCoversNobody(deliveryId))
    ) {
      return false
    }
    // An error thrown inside this function makes the database undo everything written through `tx`.
    const { kept, takenBack } = await this.deliveryRepository.inTransaction(async (tx) => {
      if (isRetry && (await this.partnerChargeRepository.lockSplitLegChargeAndCheckLeaveAlone(deliveryId, tx))) {
        return { kept: null, takenBack: false }
      }
      const result = await this.partnerChargeRepository.deleteUnbilledSplitLegCharge(deliveryId, tx)
      const voided = result.removed
      // Spec 0110 (AC-18): a waived one was taken back already, and the trail says so.
      const counted = voided !== null && !voided.waivedAt
      if (counted) {
        const event: DeliveryPartnerSplitChargeVoidedEvent = {
          deliveryId,
          type: EnumDeliveryEventType.PARTNER_SPLIT_CHARGE_VOIDED,
          actor: EnumEventActor.SYSTEM,
          source: EnumDeliveryEventSource.OPENCOURIER,
          ...eventText('SPLIT_LEG_CHARGE_VOIDED', { amount: voided.amount, currency: voided.currencyCode }),
        }
        await this.saveRecordInTransaction(event, status, tx)
      }
      return { kept: result.kept, takenBack: counted }
    })
    if (kept) {
      // Nothing changed, so no event: the charge is on a bill already, and an admin undoes that bill to take
      // it back (row 11 review).
      this.logger.warn(`Split leg ${deliveryId} ended with no rider to pay from it, but its charge ${kept.id} is already billed and stays`)
    }
    return takenBack
  }

  // Row 422: the split legs that ended from `since` to `before` and still have a charge that counts, for the sweeps.
  async findEndedSplitLegsStillCharged(since: Date, before: Date) {
    return this.partnerChargeRepository.findEndedSplitLegsStillCharged(since, before)
  }

  // Row 422: the sweeps' later try at taking back an ended leg's charge, by the same rules as when the leg ended.
  // Answers whether it took the charge back. Never throws: a failure is logged and the next run tries again.
  async retrySplitChargeTakeBack(deliveryId: string, status: EnumDeliveryStatus): Promise<boolean> {
    try {
      return await this.voidSplitLegChargeIfNotNeeded(deliveryId, status, true)
    } catch (error) {
      this.logger.error(`Could not take back the split charge of delivery ${deliveryId}: ${errorSummaryForLog(error)}`)
      return false
    }
  }

  // Spec 0035: a removal event with no status change (or, `successful` false, an approval that did
  // not take). Never through processDeliveryEvent, which refuses these. Old and new status the same.
  async recordRemovalEvent(
    event: DeliveryRemovalEvent,
    status: EnumDeliveryStatus,
    successful = true
  ): Promise<void> {
    await this.saveDeliveryEvent(event, { transitionSuccessful: successful, oldStatus: status, newStatus: status })
  }

  // Spec 0035 (AC-9). Takes the rider off before pickup, as leaveWait does: the skip list first, one
  // conditional write back to waiting with any wait pay stamped in it, the event saved outside the
  // state machine's switch. Returns the event, or null if the delivery changed first; the caller
  // then records the failed approval and undoes its claim. The rest (the rider's and restaurant's
  // notices, and offering the order again) is finishRemovalBeforePickup, after the pay is written.
  async removeRiderBeforePickup(
    delivery: DeliveryEntity,
    courierId: string,
    label: string,
    // Spec 0054: the request's Greek label too, copied into the record with `label` (cross check 6).
    labelEl: string | null = null
  ): Promise<DeliveryRemovalApprovedEvent | null> {
    const deliveryId = delivery.id
    const oldStatus = delivery.status
    const endedAt = new Date()
    const waitPayOwed = await this.isWaitPayOwedAfterMove(delivery, endedAt)

    // The entry this act wrote (spec 0060), null when the add failed.
    let claim: SkipListClaim | null = null
    try {
      claim = await addCourierToRejectedList(this.cacheService, deliveryId, courierId, await this.offerSkipSeconds())
    } catch (error) {
      this.logger.error(
        `Could not put rider ${courierId} on the skip list of delivery ${deliveryId}: ${errorSummaryForLog(error)}`
      )
    }

    const event: DeliveryRemovalApprovedEvent = {
      deliveryId,
      type: EnumDeliveryEventType.REMOVAL_APPROVED,
      actor: EnumEventActor.ADMIN,
      source: EnumDeliveryEventSource.OPENCOURIER,
      courierId,
      occurredAt: endedAt,
      ...eventText('REMOVAL_APPROVED', removalLabels({ label, labelEl })),
    }

    // Spec 0062: the write (with its wait pay stamp) and its REMOVAL_APPROVED row commit together, or neither does. Spec
    // 0060 (AC-4): when it throws, the entry is taken back before the error goes on, unless the write landed all the same
    // (row 196); the caller then reopens the request (spec 0062, AC-5).
    let written: boolean
    try {
      written = await this.writeWithEvent(
        deliveryId,
        { status: oldStatus, courierId },
        {
          status: EnumDeliveryStatus.ASSIGNING_COURIER,
          courierId: null,
          matchedCourierId: null,
          offeredAt: null,
          offerExpiresAt: null,
          acceptedAt: null,
          handBackUntil: null,
          arrivedAtPickupAt: null,
          undispatchedAt: endedAt,
          ...(waitPayOwed ? { waitPayOwedAt: new Date() } : {}),
        },
        event,
        { transitionSuccessful: true, oldStatus, newStatus: EnumDeliveryStatus.ASSIGNING_COURIER }
      )
    } catch (error) {
      if (claim) await this.undoSkipListEntryAfterThrownWrite(deliveryId, claim, 'removal')
      throw error
    }

    if (!written) {
      if (claim) await this.undoSkipListEntry(deliveryId, claim)
      return null
    }

    if (waitPayOwed) await this.settleWaitPay(deliveryId)
    return event
  }

  // The second half of removeRiderBeforePickup, after the pay and the rider's notice: the restaurant
  // and rider told the status changed, then the order offered again, held until the food is due.
  // Never throws: the rider is off whatever happens here, and the backstop sweep finds the delivery.
  async finishRemovalBeforePickup(
    event: DeliveryRemovalApprovedEvent,
    oldStatus: EnumDeliveryStatus
  ): Promise<void> {
    const { deliveryId, courierId } = event
    try {
      const updated = await this.deliveryRepository.findByIdOrThrow(deliveryId)
      if (updated.partnerId) {
        await this.notifyPartner(updated.partnerId, EnumDeliveryStatus.ASSIGNING_COURIER, oldStatus, event)
      }
      // The delivery no longer carries the rider's id, so tell them explicitly.
      await this.notifyCourier(courierId, updated, EnumDeliveryStatus.ASSIGNING_COURIER, oldStatus, event)
    } catch (error) {
      this.logger.error(
        `Could not tell the restaurant or rider that a rider came off delivery ${deliveryId}: ${errorSummaryForLog(
          error
        )}`
      )
    }
    try {
      await this.offerOrWait(deliveryId)
    } catch (error) {
      this.logger.error(
        `Could not start matching after a rider came off delivery ${deliveryId}: ${errorSummaryForLog(error)}`
      )
    }
  }

  // Spec 0035 (AC-13 to AC-15, AC-18). Writes an approved removal's money, whichever pieces are still
  // missing, then marks it settled. After pickup the existing cancellation settlement does this;
  // before pickup, a paid reason's REMOVAL row and event, then any charge. Safe to call any number of
  // times, inline and from the minute sweep. Never throws; a failure leaves settledAt null for the sweep.
  async settleRemoval(requestId: string): Promise<void> {
    try {
      const request = await this.removalRequestRepository.findById(requestId)
      if (!request || request.status !== EnumRemovalRequestStatus.APPROVED || request.settledAt) return
      if (request.afterPickup) {
        await this.settleCancellation(request.deliveryId)
        return
      }
      const delivery = await this.deliveryRepository.findById(request.deliveryId)
      if (!delivery) return
      if (request.paidToRider) await this.payRiderForRemoval(delivery, request)
      await this.finishRemovalSettlement(delivery, request)
    } catch (error) {
      this.logger.error(
        `REMOVAL_SETTLE_FAILED ${JSON.stringify({ requestId })}: ${errorSummaryForLog(error)}`,
        describeErrorForLog(error).stack
      )
    }
  }

  // AC-14, before pickup: one CourierCompensation (unique removalOf) and its event, for the amount
  // fixed at the approve. Row 265: saved together in one transaction. A row already there (refused as a
  // duplicate) gets its event only if it has none: check, then write, as the cancellation award does (single
  // worker), which completes a row saved before row 265 in two steps.
  private async payRiderForRemoval(delivery: DeliveryEntity, request: DeliveryRemovalRequest): Promise<void> {
    const written = await this.savePayoutWithRecord(
      delivery.status,
      (tx) =>
        this.courierCompensationRepository.create(
          {
            amount: request.payAmount ?? 0,
            currencyCode: delivery.currencyCode,
            reason: EnumCourierCompensationReason.REMOVAL,
            policy: request.payPolicy ?? 'REMOVAL',
            message: `Paid for coming off a delivery: ${request.label}`,
            courierId: request.courierId,
            deliveryId: delivery.id,
            removalOf: request.id,
          },
          tx
        ),
      () => removalPaidEvent(delivery, request)
    )
    if (written) return

    // The event's message carries the request's id (`removal <request id>`) and this check reads it: keep the
    // id in the template. Found by the id alone, so rewording the rest cannot write a second event.
    const paid = await this.deliveryEventRepository.findMessagesOfType(
      delivery.id,
      EnumDeliveryEventType.COURIER_PAID_FOR_REMOVAL
    )
    if (!paid.some((message) => message.includes(request.id))) {
      await this.recordRemovalEvent(removalPaidEvent(delivery, request), delivery.status)
    }
  }

  // AC-15: the charge, on either path, then the request is settled. The charge is the amount fixed at
  // the approve, written once (unique removalOf), only on a delivery with a partner, and never a
  // delivery fee. Throws on a failure, for settleRemoval or the sweep to retry; settledAt stays null.
  private async finishRemovalSettlement(delivery: DeliveryEntity, request: DeliveryRemovalRequest): Promise<void> {
    if (request.chargedToRestaurant && delivery.partnerId && !(await this.legAlreadyCharged(request))) {
      const amount = request.payAmount ?? 0
      await this.partnerChargeRepository.createRemovalChargeOnce({
        partnerId: delivery.partnerId,
        deliveryId: delivery.id,
        amount,
        currencyCode: delivery.currencyCode,
        reason: EnumPartnerChargeReason.REMOVAL,
        removalOf: request.id,
      })
      const charged = await this.deliveryEventRepository.findMessagesOfType(
        delivery.id,
        EnumDeliveryEventType.PARTNER_CHARGED_FOR_REMOVAL
      )
      // By the request's id alone, as the rider's event above.
      if (!charged.some((message) => message.includes(request.id))) {
        const event: DeliveryPartnerChargedForRemovalEvent = {
          deliveryId: delivery.id,
          type: EnumDeliveryEventType.PARTNER_CHARGED_FOR_REMOVAL,
          actor: EnumEventActor.SYSTEM,
          source: EnumDeliveryEventSource.OPENCOURIER,
          ...eventText('PARTNER_CHARGED_FOR_REMOVAL', {
            amount,
            currency: delivery.currencyCode,
            ...removalLabels(request),
            requestId: request.id,
          }),
        }
        await this.recordRemovalEvent(event, delivery.status)
      }
    }
    await this.removalRequestRepository.markSettled(request.id)
  }

  // Row 417: a leg made by a split was charged one rider's whole pay at the split. A removal after pickup ends the leg, so
  // no other rider is paid for it, and a removal charge would bill the same pay twice (also when the reason does not pay
  // the rider). A removal before pickup sends the leg on to another rider, who is paid too, so there the charge stands.
  private async legAlreadyCharged(request: DeliveryRemovalRequest): Promise<boolean> {
    if (!request.afterPickup || !(await this.partnerChargeRepository.splitLegChargeCounts(request.deliveryId))) {
      return false
    }
    this.logger.log(
      `REMOVAL_NOT_CHARGED ${JSON.stringify({ deliveryId: request.deliveryId, requestId: request.id, why: 'charged at the split' })}`
    )
    return true
  }

  // Spec 0035 (AC-16, AC-18). Pays the trip back to the restaurant when a rider recorded RETURNED on
  // a job cancelled after pickup: the quote's distance fee times the co-op's percent. No rider
  // position is read. A zero amount writes nothing. Safe to call any number of times. Never throws.
  async settleReturnTrip(deliveryId: string): Promise<void> {
    try {
      const { delivery, quote } = await this.deliveryRepository.findByIdOrThrowWithQuote(deliveryId)
      if (delivery.foodOutcome !== EnumFoodOutcome.RETURNED || !delivery.courierId) return

      let award = await this.courierCompensationRepository.findReturnTripAward(deliveryId)
      if (!award) {
        // Spec 0109 (AC-4): the percent in force when the answer was recorded, however late this runs. The answer and its
        // time are always written together, so `?? undefined` only satisfies the type.
        const percent = await this.configDomainService.instanceConfig.getReturnTripPayPercent(
          delivery.foodOutcomeAt ?? undefined
        )
        const amount = returnTripPay(quote.distanceFee, percent)
        if (amount <= 0) return
        const courierId = delivery.courierId
        // Row 265: the row and its COURIER_PAID_FOR_RETURN_TRIP event in one transaction.
        const written = await this.savePayoutWithRecord(
          delivery.status,
          (tx) =>
            this.courierCompensationRepository.create(
              {
                amount,
                currencyCode: delivery.currencyCode,
                reason: EnumCourierCompensationReason.RETURN_TRIP,
                policy: 'RETURN_TRIP',
                message: `The trip back to the restaurant, at ${percent}% of the distance fee`,
                courierId,
                deliveryId,
                returnOf: deliveryId,
              },
              tx
            ),
          (row) => returnTripPaidEvent(deliveryId, row)
        )
        if (written) return
        // Another writer saved it first: read that row, and give it its event below if it has none.
        award = await this.courierCompensationRepository.findReturnTripAward(deliveryId)
        if (!award) throw new Error(`The return trip pay of delivery ${deliveryId} was refused as a duplicate but is not there`)
      }

      // A row already there (saved before row 265 in two steps, or by another writer): its event, if missing.
      const paidEvent = await this.deliveryEventRepository.findLatestOfTypes(deliveryId, [
        EnumDeliveryEventType.COURIER_PAID_FOR_RETURN_TRIP,
      ])
      if (!paidEvent) {
        await this.recordRemovalEvent(returnTripPaidEvent(deliveryId, award), delivery.status)
      }
    } catch (error) {
      this.logger.error(
        `RETURN_TRIP_SETTLE_FAILED ${JSON.stringify({ deliveryId })}: ${errorSummaryForLog(error)}`,
        describeErrorForLog(error).stack
      )
    }
  }

  // Spec 0047 (AC-7, cross check 12): tells the rider dispatch's answer to their split request, over the live
  // connection and by push. Never throws: the answer is already on the record.
  async notifySplitDecided(courierId: string, message: SplitRequestDecidedMessage): Promise<void> {
    try {
      const courier = await this.courierRepository.findById(courierId)
      if (courier?.userId) {
        await this.websocketDispatcher.sendSplitRequestDecided(courier.userId, message)
      }
    } catch (error) {
      this.logger.error(
        `Could not tell the rider of delivery ${message.deliveryId} the split outcome: ${errorSummaryForLog(error)}`
      )
    }
    this.offerPushService.splitRequestDecided(courierId, message)
  }

  // Spec 0035 (AC-11): tells the rider dispatch's answer, over the live connection and by push. Never
  // throws: the decision already happened and is on the record.
  async notifyRemovalDecided(courierId: string, message: RemovalRequestDecidedMessage): Promise<void> {
    try {
      const courier = await this.courierRepository.findById(courierId)
      if (courier?.userId) {
        await this.websocketDispatcher.sendRemovalRequestDecided(courier.userId, message)
      }
    } catch (error) {
      this.logger.error(
        `Could not tell the rider of delivery ${message.deliveryId} the removal outcome: ${errorSummaryForLog(error)}`
      )
    }
    this.offerPushService.removalRequestDecided(courierId, message)
  }

  // Spec 0023 (AC-6): tells the rider holding this job, if any, over the live connection and by push.
  // Never throws: the restaurant's action already happened and is on the record.
  async notifyReadyUpdated(delivery: DeliveryEntity, delayMinutes: number | null): Promise<void> {
    if (!delivery.courierId) return
    const message: JobReadyUpdatedMessage = {
      deliveryId: delivery.id,
      restaurantName: delivery.pickupBusinessName,
      readyAt: delivery.readyAt ? delivery.readyAt.toISOString() : null,
      foodReadyAt: delivery.foodReadyAt ? delivery.foodReadyAt.toISOString() : null,
      delayMinutes,
    }
    try {
      const courier = await this.courierRepository.findById(delivery.courierId)
      if (courier?.userId) {
        await this.websocketDispatcher.sendJobReadyUpdated(courier.userId, message)
      }
    } catch (error) {
      this.logger.error(
        `Could not tell the rider of delivery ${delivery.id} its ready time changed: ${errorSummaryForLog(error)}`
      )
    }
    this.offerPushService.jobReadyUpdated(delivery.courierId, message)
  }

  // Row 368: tells the rider that dispatch accepted their open offer for them, over the live connection and by push: the
  // job is theirs and the free hand back is already running. Never throws: the accept already happened.
  async notifyJobAcceptedByDispatch(delivery: DeliveryEntity): Promise<void> {
    if (!delivery.courierId) return
    const message: JobAcceptedByDispatchMessage = {
      deliveryId: delivery.id,
      shortId: orderCodeOf(delivery.id),
      restaurantName: delivery.pickupBusinessName,
      acceptedAt: (delivery.acceptedAt ?? new Date()).toISOString(),
      handBackUntil: delivery.handBackUntil?.toISOString() ?? null,
    }
    try {
      const courier = await this.courierRepository.findById(delivery.courierId)
      if (courier?.userId) {
        await this.websocketDispatcher.sendJobAcceptedByDispatch(courier.userId, message)
      }
    } catch (error) {
      this.logger.error(
        `Could not tell the rider of delivery ${delivery.id} that dispatch accepted it: ${errorSummaryForLog(error)}`
      )
    }
    this.offerPushService.jobAcceptedByDispatch(delivery.courierId, message)
  }

  // Spec 0055 (agy GA review): when an admin's finish did not land, whether its own write broke rather than lost a
  // race. Broken: the status is still the one read before the finish (nothing moved it), or it reads DROPPED_OFF with
  // no successful DROPPED_OFF event at all (the status landed and its event did not, so nobody would be paid).
  // Anything else (a rider's own drop off, a cancel, another admin) is a lost race.
  async adminFinishBroke(deliveryId: string, statusBefore: EnumDeliveryStatus): Promise<boolean> {
    const delivery = await this.deliveryRepository.findById(deliveryId)
    if (!delivery) return true
    if (delivery.status === statusBefore) return true
    if (delivery.status !== EnumDeliveryStatus.DROPPED_OFF) return false
    const events = await this.deliveryEventRepository.findManyByDeliveryId(deliveryId)
    return !events.some((event) => event.type === EnumDeliveryEventType.DROPPED_OFF && event.transitionSuccessful)
  }

  // Spec 0055 (AC-5): when the delivery's newest successful job step happened, the earliest time an admin may say it
  // was delivered (the floor a rider's queued taps use too).
  async latestJobStepOccurredAt(deliveryId: string): Promise<Date | null> {
    return this.deliveryEventRepository.findLatestJobStepOccurredAt(deliveryId)
  }

  // Spec 0055 (Value sourcing, "whether the finish landed"): processDeliveryEvent answers nothing, so an admin's
  // finish counts as landed only when the delivery reads DROPPED_OFF and its newest successful DROPPED_OFF is this
  // one: actor ADMIN, code DROPPED_OFF_BY_ADMIN, the same time and the same admin and reason.
  async adminFinishLanded(
    deliveryId: string,
    deliveredAt: Date,
    params: { admin: string; note: string }
  ): Promise<boolean> {
    const delivery = await this.deliveryRepository.findById(deliveryId)
    if (delivery?.status !== EnumDeliveryStatus.DROPPED_OFF) return false
    const events = await this.deliveryEventRepository.findManyByDeliveryId(deliveryId)
    const dropOffs = events
      .filter((event) => event.type === EnumDeliveryEventType.DROPPED_OFF && event.transitionSuccessful)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
    const newest = dropOffs[0]
    if (!newest) return false
    // `messageParams` is stored as JSON, so read it as a plain record of values.
    const stored = (newest.messageParams ?? {}) as Record<string, unknown>
    return (
      newest.actor === EnumEventActor.ADMIN &&
      newest.messageCode === 'DROPPED_OFF_BY_ADMIN' &&
      newest.occurredAt.getTime() === deliveredAt.getTime() &&
      stored.admin === params.admin &&
      stored.note === params.note
    )
  }

  // Spec 0055 (AC-10): tells the rider who held the job that dispatch marked it delivered for them, over the live
  // connection and by push. Never throws: the finish already happened. The DELIVERY_STATUS_UPDATED the drop off sent
  // is what refetches the rider's jobs; this one only words the notice.
  async notifyJobFinishedByDispatch(
    deliveryId: string,
    courierId: string,
    finishedAt: Date,
    setOffline: boolean
  ): Promise<void> {
    const message: JobFinishedByDispatchMessage = {
      deliveryId,
      shortId: orderCodeOf(deliveryId),
      finishedAt: finishedAt.toISOString(),
      setOffline,
    }
    try {
      const courier = await this.courierRepository.findById(courierId)
      if (courier?.userId) {
        await this.websocketDispatcher.sendJobFinishedByDispatch(courier.userId, message)
      }
    } catch (error) {
      this.logger.error(
        `Could not tell the rider of delivery ${deliveryId} that dispatch finished it: ${errorSummaryForLog(error)}`
      )
    }
    this.offerPushService.jobFinishedByDispatch(courierId, message)
  }

  // Spec 0081 (Value sourcing): when the delivery was cancelled, as its record says, or null with no such record.
  async cancellationOccurredAt(deliveryId: string): Promise<Date | null> {
    return this.deliveryEventRepository.findLatestSuccessfulOccurredAt(deliveryId, [EnumDeliveryEventType.CANCELED])
  }

  // Spec 0081 (AC-7): whether an answer about the food is on the record. An answer saved before spec 0106
  // may have lost its event.
  async hasFoodOutcomeEvent(deliveryId: string): Promise<boolean> {
    const occurredAt = await this.deliveryEventRepository.findLatestSuccessfulOccurredAt(deliveryId, [
      EnumDeliveryEventType.FOOD_RETURNED,
      EnumDeliveryEventType.FOOD_NOT_RETURNED,
    ])
    return occurredAt !== null
  }

  // Spec 0081 (AC-13): tells the rider that dispatch recorded what happened to the food, over the live connection and
  // by push. Never throws: the outcome is already on the record.
  async notifyFoodOutcomeByDispatch(deliveryId: string, courierId: string, outcome: EnumFoodOutcome): Promise<void> {
    const message: FoodOutcomeByDispatchMessage = { deliveryId, shortId: orderCodeOf(deliveryId), outcome }
    try {
      const courier = await this.courierRepository.findById(courierId)
      if (courier?.userId) {
        await this.websocketDispatcher.sendFoodOutcomeByDispatch(courier.userId, message)
      }
    } catch (error) {
      this.logger.error(
        `Could not tell the rider of delivery ${deliveryId} the food outcome: ${errorSummaryForLog(error)}`
      )
    }
    this.offerPushService.foodOutcomeByDispatch(courierId, message)
  }

  // Row 164: tells the rider holding this job that its restaurant changed the notes or the times, over the live
  // connection and by push, as `notifyReadyUpdated` does. Never throws: the edit already happened. No read or seen
  // record is kept (binding value 5). The caller decides "held" (`riderVisibleEdits` answers nothing otherwise);
  // here only a courier and something changed are checked.
  async notifyJobEdited(delivery: DeliveryEntity, changed: JobEditedField[]): Promise<void> {
    if (!delivery.courierId || changed.length === 0) return
    const message: JobEditedMessage = {
      deliveryId: delivery.id,
      restaurantName: delivery.pickupBusinessName,
      changed,
      editedAt: new Date().toISOString(),
    }
    try {
      const courier = await this.courierRepository.findById(delivery.courierId)
      if (courier?.userId) {
        await this.websocketDispatcher.sendJobEdited(courier.userId, message)
      }
    } catch (error) {
      this.logger.error(
        `Could not tell the rider of delivery ${delivery.id} its restaurant changed it: ${errorSummaryForLog(error)}`
      )
    }
    this.offerPushService.jobEdited(delivery.courierId, message)
  }

  private async endDelivery(
    dbDelivery: DeliveryEntity,
    deliveryEvent: DeliveryEvent,
    newStatus: EnumDeliveryStatus,
    oldStatus: EnumDeliveryStatus
  ): Promise<void> {
    const clearOffer =
      oldStatus === EnumDeliveryStatus.ASSIGNING_COURIER
        ? { matchedCourierId: null, offeredAt: null, offerExpiresAt: null }
        : {}

    await this.updateDeliveryAndSendNotifications(deliveryEvent, newStatus, oldStatus, clearOffer)
    await this.removeNoCourierRetry(dbDelivery.id)

    if (dbDelivery.courierId) {
      await this.matchWaitingDeliveries()
    }
  }

  // Every new offer reaches the rider through these two (spec 0003): the live connection first, then
  // push to their phones. Push is started, not awaited, so Google being slow or down never delays
  // or undoes an offer (AC-2). `finally` starts it even if the socket send threw, since a locked
  // phone is exactly the one the socket cannot reach.
  // `push` false: the open app hears of it, but no push goes out (the second order of a stack, whose push
  // the first one's carries, spec 0048 cross check 11).
  private async sendOfferToRider(courier: { id: string; userId: string }, delivery: DeliveryEntity, push = true) {
    try {
      await this.websocketDispatcher.sendOfferToCourier(courier.userId, new DeliveryCourierDto(delivery))
    } finally {
      if (push) this.offerPushService.newOffer(courier.id, delivery.id)
    }
  }

  // Row 154: what a rider's answer must reach on their other phones, read BEFORE the answer (a decline clears
  // the offer's fields): the deliveries this offer covers (a pair is both) and when it was made. Null when
  // this rider holds no open offer of it, so there is nothing to tell.
  async offerAnswerTargets(
    deliveryId: string,
    courierId: string
  ): Promise<{ courierId: string; deliveryIds: string[]; offeredAt: Date | null } | null> {
    // Review of rows 154 and 155: never throws, so a failed read can only skip the message, never the answer.
    let delivery: Awaited<ReturnType<DeliveryRepository['findById']>>
    try {
      delivery = await this.deliveryRepository.findById(deliveryId)
    } catch (error) {
      this.logger.error(`Could not read delivery ${deliveryId} before its answer: ${errorSummaryForLog(error)}`)
      return null
    }
    if (
      !delivery ||
      delivery.status !== EnumDeliveryStatus.ASSIGNING_COURIER ||
      delivery.matchedCourierId !== courierId
    ) {
      return null
    }
    const deliveryIds = await this.idsCoveredByOffer(deliveryId, courierId, delivery.offeredAt)
    return { courierId, deliveryIds, offeredAt: delivery.offeredAt }
  }

  // Row 154: after a rider's accept or decline went through, every phone of theirs drops the offer and stops
  // ringing (an OFFER_ENDED with ANSWERED). Never throws: the answer already happened.
  async tellPhonesOfferAnswered(targets: { courierId: string; deliveryIds: string[]; offeredAt: Date | null }) {
    try {
      const courier = await this.courierRepository.findById(targets.courierId)
      if (!courier) return
      for (const deliveryId of targets.deliveryIds) {
        await this.sendOfferEndedToRider(courier, {
          deliveryId,
          reason: 'ANSWERED',
          offeredAt: targets.offeredAt?.toISOString() ?? null,
        })
      }
    } catch (error) {
      this.logger.error(
        `Could not tell courier ${targets.courierId}'s phones that an offer was answered: ${errorSummaryForLog(error)}`
      )
    }
  }

  // An offer ended on the server: the open app drops it, and the alert on a locked phone stops (AC-6).
  private async sendOfferEndedToRider(courier: { id: string; userId: string }, message: OfferEndedMessage) {
    try {
      await this.websocketDispatcher.sendOfferEnded(courier.userId, message)
    } finally {
      this.offerPushService.offerEnded(courier.id, message)
    }
  }

  // Timer helpers. A failure to talk to Redis is logged, never thrown: it must not undo an offer
  // or a status change that already happened. Without its timer an offer rings on like expiry off.
  // `untilDeadlineMs` is the time left until the offer's deadline; the job runs the network grace
  // after it. `jobIdSuffix` gives a re-armed timer an id of its own, because BullMQ ignores an add
  // whose id is still in the queue (the first job may be running at that very moment).
  private async scheduleOfferExpiry(
    deliveryId: string,
    courierId: string,
    offeredAt: Date,
    untilDeadlineMs: number,
    jobIdSuffix = ''
  ) {
    try {
      await this.bullMQService.addJob<OfferExpiryJobPayload>(
        'offer-expiry',
        { deliveryId, courierId, offeredAt: offeredAt.toISOString() },
        {
          delay: Math.max(0, untilDeadlineMs) + OFFER_EXPIRY_GRACE_SECONDS * 1000,
          jobId: `${offerExpiryJobId(deliveryId, offeredAt)}${jobIdSuffix}`,
        }
      )
    } catch (error) {
      this.logger.error(`Could not set the expiry timer of delivery ${deliveryId}: ${errorSummaryForLog(error)}`)
    }
  }

  // Remove, then add: at most one backstop is pending per delivery, whatever triggered it. The id
  // carries the time because BullMQ ignores an add whose id still exists, and the job that calls
  // this from its own handler still exists while it runs.
  // A failed remove does not stop the add: an extra pending retry is harmless (it finds the delivery
  // offered and does nothing, and the next remove cleans it up), a missing one leaves it stuck.
  // `delayMs`: a held offer's next look (spec 0031); without it, the co-op's retry period.
  private async scheduleNoCourierRetry(deliveryId: string, delayMs?: number) {
    await this.removeNoCourierRetry(deliveryId)
    try {
      const delay = delayMs ?? (await this.configDomainService.instanceConfig.getNoCourierRetrySeconds()) * 1000
      await this.bullMQService.addJob<NoCourierRetryJobPayload>(
        'no-courier-retry',
        { deliveryId },
        { delay, jobId: `${noCourierRetryJobIdPrefix(deliveryId)}${Date.now()}` }
      )
    } catch (error) {
      this.logger.error(`Could not set the retry timer of delivery ${deliveryId}: ${errorSummaryForLog(error)}`)
    }
  }

  private async removeNoCourierRetry(deliveryId: string) {
    try {
      await this.bullMQService.removeDelayedJobsWithIdPrefix(noCourierRetryJobIdPrefix(deliveryId))
    } catch (error) {
      this.logger.error(`Could not remove the retry timer of delivery ${deliveryId}: ${errorSummaryForLog(error)}`)
    }
  }

  @OnEvent(NEST_DELIVERY_EVENT_NAME)
  private async handleDeliveryUpdateEvent(event: DeliveryEvent) {
    await this.processDeliveryEvent(event)
  }

  private async updateDeliveryAndSendNotifications(
    deliveryEvent: DeliveryEvent,
    newStatus: EnumDeliveryStatus,
    oldStatus: EnumDeliveryStatus,
    additionalDeliveryData: Omit<Prisma.DeliveryUncheckedUpdateInput, 'status'> = {}
  ) {
    // Decision 32.17 (row 32 review): conditional on the status read when the event came in, like
    // the cancel. A rider's drop off that lost the race to a paid cancellation must not land on top
    // of it (paid twice, a restaurant charged for a delivered order). A miss throws, and
    // processDeliveryEvent saves a failed transition, as for any event with no legal move.
    const written = await this.deliveryRepository.updateIfMatches(
      deliveryEvent.deliveryId,
      { status: oldStatus },
      { status: newStatus, ...additionalDeliveryData }
    )
    if (!written) {
      throw new CantUpdateDeliveryStatusError(
        `Delivery ${deliveryEvent.deliveryId} changed while ${deliveryEvent.type} was being applied (it was ${oldStatus}); the step did not take`
      )
    }
    const updatedDelivery = await this.deliveryRepository.findByIdOrThrow(deliveryEvent.deliveryId)

    await this.saveDeliveryEvent(deliveryEvent, {
      transitionSuccessful: true,
      oldStatus,
      newStatus,
    })

    if (updatedDelivery.partnerId) {
      await this.notifyPartner(updatedDelivery.partnerId, newStatus, oldStatus, deliveryEvent)
    }

    if (updatedDelivery.courierId) {
      await this.notifyCourier(updatedDelivery.courierId, updatedDelivery, newStatus, oldStatus, deliveryEvent)
    }

    return updatedDelivery
  }

  // Spec 0079 (AC-1, AC-2): tells the restaurant's own system by writing one waiting message; the sender posts it
  // later, so no step here waits for a restaurant's server. A failure is logged and never fails the step.
  private async notifyPartner(
    partnerId: string,
    newStatus: EnumDeliveryStatus,
    oldStatus: EnumDeliveryStatus,
    event: DeliveryEvent
  ) {
    if (EVENTS_NOT_SENT_TO_PARTNERS.includes(event.type)) return

    try {
      await this.partnerWebhookService.recordStatusChange({
        deliveryId: event.deliveryId,
        partnerId,
        eventType: event.type,
        oldStatus,
        newStatus,
        occurredAt: event.occurredAt,
      })
    } catch (error) {
      this.logger.error(
        `Error recording the webhook message for delivery ${event.deliveryId} to partner ${partnerId}: ${errorSummaryForLog(
          error
        )}`
      )
    }
  }
  private async notifyCourier(
    courierId: string,
    delivery: DeliveryEntity,
    newStatus: EnumDeliveryStatus,
    oldStatus: EnumDeliveryStatus,
    deliveryEvent: DeliveryEvent
  ) {
    try {
      this.logger.log(`Sending delivery updated: ${courierId}`)
      const courier = await this.courierRepository.findByIdOrThrow(courierId)

      await this.websocketDispatcher.dispatchDeliveryStatusUpdated(
        courier.userId,
        oldStatus,
        newStatus,
        new DeliveryCourierDto(delivery)
      )
    } catch (error) {
      this.logger.error(
        `Error sending event notification for delivery ${delivery.id} to courier ${courierId}: ${errorSummaryForLog(
          error
        )}`
      )
    }
  }

  // Spec 0062 (AC-1): for an act that ends with one conditional write (a decline, an offer's end, a hand back and the
  // like): the write and its event row in one database transaction, so a change that takes a rider off never lands
  // without its record (binding value 1), and the record never without the change. The row is written only when the write
  // matched: a lost race writes nothing here (a failed row, where the act has one, is saved apart, as before). The row's
  // after save work runs once the transaction has committed. Spec 0063: when the transaction throws, the row is looked up
  // by its own id; found means it committed and the act goes on as after a success, otherwise the error goes on to the
  // act, whose catch keeps or takes back its skip list entry (row 196). Returns whether the write matched.
  async writeWithEvent(
    deliveryId: string,
    where: Prisma.DeliveryWhereInput,
    data: IDeliveryUpdate,
    event: DeliveryEvent,
    outcome: EventOutcome
  ): Promise<boolean> {
    return this.writeWithEvents(deliveryId, where, data, [{ event, outcome }])
  }

  // Row 210: writeWithEvent for an act whose one conditional write carries several records (a restaurant's edit can
  // change the tip, the size and the drop off point at once). Every row commits with the write or none does, in the
  // order given. With no records it is the plain conditional write, as before. The commit lookup after an error asks
  // for the first row: the rows commit together, so one answers for all.
  // Spec 0068: `alsoInTransaction` (optional) runs inside the same transaction after the event rows, only when the
  // write matched, with the rows' ids in order; whatever it writes commits with them or not at all. A payout and its
  // pay record go there, so they never land without the act that earned them, nor the act without them. Its rows
  // never run through afterEventSaved (a pay record changes no status).
  async writeWithEvents(
    deliveryId: string,
    where: Prisma.DeliveryWhereInput,
    data: IDeliveryUpdate,
    records: EventWithOutcome[],
    alsoInTransaction?: (tx: Prisma.TransactionClient, rowIds: string[]) => Promise<void>
  ): Promise<boolean> {
    if (records.length === 0) {
      // Spec 0068 review: the in transaction step runs only after event rows; a caller passing one with none is a mistake.
      if (alsoInTransaction) throw new Error('writeWithEvents: an in transaction step needs at least one event record')
      return this.deliveryRepository.updateIfMatches(deliveryId, where, data)
    }
    // Built before the transaction, so nothing but the statements runs while it holds the delivery's row. Spec 0063:
    // each with its own id, chosen here (never in eventRow, which saveDeliveryEvent shares), so it can be looked up after
    // an error. Row 210: made in order, so rows saved in the same instant keep their order on the trail (it sorts by
    // time, then id). That leans on cuid v2's ids rising (a time and a counter at the front); a switch to random ids
    // such as cuid2 would need another way to keep the order.
    const rows = records.map(({ event, outcome }) => ({ ...this.eventRow(event, outcome), id: cuid() }))
    let written: boolean
    try {
      // `async (tx) => …`: Prisma hands this function its transaction; every query made through `tx` commits together.
      written = await this.deliveryRepository.inTransaction(async (tx) => {
        const matched = await this.deliveryRepository.updateIfMatches(deliveryId, where, data, tx)
        if (matched) {
          for (const row of rows) await this.deliveryEventRepository.create(row, tx)
          if (alsoInTransaction) {
            await alsoInTransaction(
              tx,
              rows.map((row) => row.id)
            )
          }
        }
        return matched
      })
    } catch (error) {
      // Spec 0063 (AC-2, AC-3): the rows exist only if the transaction committed (and the write matched). Found: the
      // answer was lost after the commit, so the act goes on as after a success. Not found, or not answered: the error
      // goes on, and the act's catch runs as before.
      // `?.` and `?? ''` only for the type checker: rows is never empty here (the empty case returned above).
      if (!(await this.eventRowCommitted(rows[0]?.id ?? ''))) throw error
      const types = records.map(({ event }) => event.type).join(', ')
      this.logger.warn(
        `The ${types} write on delivery ${deliveryId} committed though its answer was lost; the act goes on: ${errorSummaryForLog(error)}`
      )
      written = true
    }
    if (written) {
      for (const { event, outcome } of records) await this.afterEventSaved(event, outcome)
    }
    return written
  }

  // Spec 0063: whether the event row with this id is there, asked up to COMMIT_LOOKUP_TRIES times, each try limited to
  // COMMIT_LOOKUP_WAIT_MS, because the database just failed to answer once. Only `true` counts; anything else (false,
  // a failed or timed out try) is tried again, then read as "not committed". Never throws.
  private async eventRowCommitted(id: string): Promise<boolean> {
    for (let attempt = 1; attempt <= COMMIT_LOOKUP_TRIES; attempt++) {
      if (attempt > 1) await new Promise((resolve) => setTimeout(resolve, COMMIT_LOOKUP_GAP_MS))
      let timer: NodeJS.Timeout | undefined
      try {
        // `Promise.race`: whichever settles first wins, so a lookup that hangs gives up after the time limit.
        const found = await Promise.race([
          this.deliveryEventRepository.existsById(id),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('the lookup timed out')), COMMIT_LOOKUP_WAIT_MS)
          }),
        ])
        if (found === true) return true
      } catch (error) {
        this.logger.error(`Could not look up event ${id} (try ${attempt} of ${COMMIT_LOOKUP_TRIES}): ${errorSummaryForLog(error)}`)
      } finally {
        clearTimeout(timer)
      }
    }
    return false
  }

  // Row 265 (spec 0068's follow up): a payout row and its pay record in one database transaction, so rider pay never
  // lands without its line on the trail (binding value 1), nor the line without the pay. Rows 201, 205 and 210 did
  // the same for acts that take a rider off; this is the same idea for the older payouts (cancellation, wait, split
  // wait, removal, return trip). `writePayout` writes the row through `tx`; `recordOf` builds the record from the row
  // as written, so the amount on the trail is the amount paid. The record is saved with the delivery's status as both
  // old and new (a pay record changes no status) and its after save work runs once the transaction has committed, as
  // saveDeliveryEvent always did for these records.
  // The record's id is chosen first, so after a throw it is looked up (spec 0063): found means the transaction
  // committed and the answer was lost, so the payout goes on as after a success. A unique key refusing the row means
  // the payout is already there (written by an earlier call or by a sweep at the same moment): nothing was written,
  // and null tells the caller to read that row and add its record if an older two step write left it without one.
  // Any other error goes on to the caller, whose catch logs it for the sweep.
  private async savePayoutWithRecord(
    status: EnumDeliveryStatus,
    writePayout: (tx: Prisma.TransactionClient) => Promise<CourierCompensation>,
    recordOf: (payout: CourierCompensation) => DeliveryEvent
  ): Promise<CourierCompensation | null> {
    const outcome: EventOutcome = { transitionSuccessful: true, oldStatus: status, newStatus: status }
    const recordId = cuid()
    // Filled inside the transaction, read after it. An object, so its fields are still known after a lost answer.
    const saved: { payout?: CourierCompensation; record?: DeliveryEvent } = {}
    try {
      await this.deliveryRepository.inTransaction(async (tx) => {
        saved.payout = await writePayout(tx)
        saved.record = recordOf(saved.payout)
        await this.deliveryEventRepository.create({ ...this.eventRow(saved.record, outcome), id: recordId }, tx)
      })
    } catch (error) {
      if (error instanceof Error && isUniqueConstraintError(error)) return null
      if (!(await this.eventRowCommitted(recordId))) throw error
      this.logger.warn(
        `The ${saved.record?.type ?? 'pay'} record ${recordId} committed though its answer was lost; the payout goes on: ${errorSummaryForLog(error)}`
      )
    }
    // Only for the type checker: both are set before the record's row is written, and that row is there.
    if (!saved.payout || !saved.record) throw new Error(`Pay record ${recordId} was saved without its payout`)
    await this.afterEventSaved(saved.record, outcome)
    return saved.payout
  }

  // The three trailing values used to be positional parameters. Two of them were
  // EnumDeliveryStatus, so passing them in the wrong order still compiled — and the
  // failure path did exactly that, writing every failed row's statuses backwards.
  // An object parameter forces each value to be named at the call site.
  private async saveDeliveryEvent(deliveryEvent: DeliveryEvent, outcome: EventOutcome) {
    // Spec 0062: the row and the work after it are two steps, so writeWithEvent can put the row in the act's transaction.
    const saved = await this.deliveryEventRepository.create(this.eventRow(deliveryEvent, outcome))
    await this.afterEventSaved(deliveryEvent, outcome)
    return saved
  }

  // Spec 0068 (AC-3): the rider who dropped this delivery off may hold payouts for losing it earlier (a dispatch stop's
  // return, an admin's Reassign). Each one not settled yet is marked settled with a COURIER_PAY_SETTLED record, in one
  // transaction, so the delivery pays that rider once. Payouts to any other rider stay. A Reassign award counts only
  // when its REASSIGNED landed. Safe to run again: a settled row is skipped. Returns how many it settled.
  async settlePayoutsAtDropOff(deliveryId: string, courierId: string): Promise<number> {
    const unsettled = await this.courierCompensationRepository.findUnsettledTakenAwayPayouts(deliveryId, courierId)
    if (unsettled.length === 0) return 0
    const hasReassign = unsettled.some((row) => row.reason === EnumCourierCompensationReason.REASSIGNMENT)
    const standing = hasReassign
      ? await this.deliveryEventRepository.findStandingReassignAwardIds(deliveryId)
      : new Set<string>()
    const eligible = unsettled.filter(
      (row) => row.reason === EnumCourierCompensationReason.DISPATCH_STOP || standing.has(row.id)
    )
    if (eligible.length === 0) return 0
    const now = new Date()
    return this.deliveryRepository.inTransaction(async (tx) => {
      let settled = 0
      for (const row of eligible) {
        // Conditional on settledAt still null: a second run, or the sweep at the same moment, settles nothing twice.
        if (!(await this.courierCompensationRepository.markSettled(row.id, now, tx))) continue
        const settledEvent: DeliveryCourierPaySettledEvent = {
          deliveryId,
          type: EnumDeliveryEventType.COURIER_PAY_SETTLED,
          actor: EnumEventActor.SYSTEM,
          source: EnumDeliveryEventSource.OPENCOURIER,
          courierId,
          ...eventText('COURIER_PAY_SETTLED', {
            courierId,
            amount: row.amount,
            currency: row.currencyCode,
            awardId: row.id,
          }),
        }
        await this.saveRecordInTransaction(settledEvent, EnumDeliveryStatus.DROPPED_OFF, tx)
        settled += 1
      }
      return settled
    })
  }

  // Spec 0068 (AC-7): delivered orders whose rider still holds an unsettled stop or Reassign payout on them, for the
  // minute sweep's retry.
  async findDropOffsToSettle(since: Date): Promise<Array<{ deliveryId: string; courierId: string }>> {
    return this.courierCompensationRepository.findDeliveredWithUnsettledTakenAwayPayouts(since)
  }

  // Spec 0068 (AC-7): settling never throws into the drop off. A failure is one grep-able line naming what to settle
  // by hand; the minute sweep tries again for a day.
  async settlePayoutsAtDropOffGuarded(deliveryId: string, courierId: string): Promise<void> {
    try {
      await this.settlePayoutsAtDropOff(deliveryId, courierId)
    } catch (error) {
      let unsettled = 'unknown'
      try {
        const rows = await this.courierCompensationRepository.findUnsettledTakenAwayPayouts(deliveryId, courierId)
        unsettled = rows.map((row) => `${row.id}:${row.amount}`).join(',')
      } catch {
        // The line still names the delivery and the rider.
      }
      this.logger.error(
        `PAY_SETTLE_FAILED deliveryId=${deliveryId} courierId=${courierId} unsettled=${unsettled}: ${errorSummaryForLog(error)}`
      )
    }
  }

  // Spec 0068: saves a record that changes no status (a pay record) inside a caller's transaction: old and new status
  // both the delivery's status after the act, so afterEventSaved's rules never apply to it.
  async saveRecordInTransaction(
    event: DeliveryEvent,
    status: EnumDeliveryStatus,
    tx: Prisma.TransactionClient
  ): Promise<void> {
    const row = { ...this.eventRow(event, { transitionSuccessful: true, oldStatus: status, newStatus: status }), id: cuid() }
    await this.deliveryEventRepository.create(row, tx)
  }

  // Spec 0110: saves a record that says nothing about the delivery's status (a waived charge) inside a caller's
  // transaction, with null old and new status, as the review events are saved. The delivery may still be moving, so any
  // status written here could already be wrong.
  async saveStatuslessRecordInTransaction(event: DeliveryEvent, tx: Prisma.TransactionClient): Promise<void> {
    await this.deliveryEventRepository.create({ ...this.eventRow(event, { transitionSuccessful: true }), id: cuid() }, tx)
  }

  // Spec 0062: the DeliveryEvent row as saveDeliveryEvent has always written it, built without saving it.
  private eventRow(deliveryEvent: DeliveryEvent, outcome: EventOutcome): IDeliveryEventCreateInput {
    // Only OFFERED and OFFER_EXPIRED name a rider in the courierId column (spec 0002). Every
    // other event leaves it out (null), even when the event object carries a courierId.
    // Checking `type` narrows the union, so TypeScript knows courierId is a string on these two.
    // Spec 0015 adds the three cancellation records, which are each about one rider; spec 0016 the
    // rider's drop off pin move; spec 0033 who picked up, left, or was paid for a wait.
    const riderId =
      deliveryEvent.type === EnumDeliveryEventType.OFFERED ||
      deliveryEvent.type === EnumDeliveryEventType.OFFER_EXPIRED ||
      // Spec 0058: the rider whose offer an admin withdrew.
      deliveryEvent.type === EnumDeliveryEventType.OFFER_WITHDRAWN ||
      deliveryEvent.type === EnumDeliveryEventType.COURIER_PAID_FOR_CANCELLATION ||
      deliveryEvent.type === EnumDeliveryEventType.FOOD_RETURNED ||
      deliveryEvent.type === EnumDeliveryEventType.FOOD_NOT_RETURNED ||
      deliveryEvent.type === EnumDeliveryEventType.DROPOFF_POINT_CORRECTED ||
      deliveryEvent.type === EnumDeliveryEventType.HANDED_BACK ||
      deliveryEvent.type === EnumDeliveryEventType.PRODUCT_REPORTED ||
      deliveryEvent.type === EnumDeliveryEventType.PICKED_UP ||
      deliveryEvent.type === EnumDeliveryEventType.WAIT_UNDISPATCHED ||
      deliveryEvent.type === EnumDeliveryEventType.COURIER_PAID_FOR_WAIT ||
      // Spec 0035: the rider of a request, its answer and the removal or return trip pay. The
      // dispatch stop's return names a rider too, whose wait it now pays.
      deliveryEvent.type === EnumDeliveryEventType.RETURNED_TO_WAITING ||
      deliveryEvent.type === EnumDeliveryEventType.REMOVAL_REQUESTED ||
      deliveryEvent.type === EnumDeliveryEventType.REMOVAL_WITHDRAWN ||
      deliveryEvent.type === EnumDeliveryEventType.REMOVAL_DECLINED ||
      deliveryEvent.type === EnumDeliveryEventType.REMOVAL_APPROVED ||
      deliveryEvent.type === EnumDeliveryEventType.COURIER_PAID_FOR_REMOVAL ||
      deliveryEvent.type === EnumDeliveryEventType.COURIER_PAID_FOR_RETURN_TRIP ||
      // Spec 0068: the rider paid for a job taken away, or whose payout was settled into the delivery's pay.
      deliveryEvent.type === EnumDeliveryEventType.COURIER_PAID_FOR_DISPATCH_STOP ||
      deliveryEvent.type === EnumDeliveryEventType.COURIER_PAID_FOR_REASSIGNMENT ||
      deliveryEvent.type === EnumDeliveryEventType.COURIER_PAY_SETTLED ||
      // Spec 0038: the rider who asked for a review. These rows are normally written by the review
      // request's transaction; listed here so any path that saves one keeps the rider.
      deliveryEvent.type === EnumDeliveryEventType.REVIEW_REQUESTED ||
      deliveryEvent.type === EnumDeliveryEventType.REVIEW_ANSWERED ||
      deliveryEvent.type === EnumDeliveryEventType.COURIER_PAID_FOR_REVIEW ||
      // Spec 0043: the rider an admin put past a full box, so it is on that rider's record too.
      deliveryEvent.type === EnumDeliveryEventType.BOX_OVER_CAPACITY_CONFIRMED ||
      // Spec 0047: the rider who flagged a split, its answer and its close.
      deliveryEvent.type === EnumDeliveryEventType.SPLIT_REQUESTED ||
      deliveryEvent.type === EnumDeliveryEventType.SPLIT_CONFIRMED ||
      deliveryEvent.type === EnumDeliveryEventType.SPLIT_REFUSED ||
      deliveryEvent.type === EnumDeliveryEventType.SPLIT_CLOSED ||
      // Row 146: the rider who now carries the job and its add on; row 149, the rider who had both.
      deliveryEvent.type === EnumDeliveryEventType.ADD_ON_JOINED ||
      deliveryEvent.type === EnumDeliveryEventType.ADD_ON_LEFT ||
      // Spec 0040 (AC-2): the accepting rider, automatic, manual or admin, so time worked can find
      // each rider's jobs (Delivery.courierId only holds the latest rider).
      deliveryEvent.type === EnumDeliveryEventType.ACCEPTED
        ? deliveryEvent.courierId
        : // A REASSIGNED row stores the rider it was taken from (AC-20); the event's courierId is the new one.
          deliveryEvent.type === EnumDeliveryEventType.REASSIGNED
          ? deliveryEvent.droppedCourierId ?? undefined
          : undefined

    return {
      ...(riderId !== undefined ? { courierId: riderId } : {}),
      // A step that waited for signal keeps its tap time, on the success row and the failed row
      // alike (spec 0009, AC-7). Left out, the column default (now) records the arrival.
      ...(deliveryEvent.occurredAt ? { occurredAt: deliveryEvent.occurredAt } : {}),
      actor: deliveryEvent.actor,
      eventSource: deliveryEvent.source,
      // Spec 0054 (AC-4): the code, its values and the English sentence rendered from them, together.
      ...storedEventText(outcome.text ?? deliveryEvent),
      newStatus: outcome.newStatus || null,
      oldStatus: outcome.oldStatus || null,
      deliveryId: deliveryEvent.deliveryId,
      transitionSuccessful: outcome.transitionSuccessful,
      type: deliveryEvent.type,
    }
  }

  // Spec 0062: what follows a saved row (the removal request's close, an add on leaving, the split's close, a stack's
  // partners and stops, the rider's location). Each step is guarded, as before; run only after the row is committed.
  private async afterEventSaved(deliveryEvent: DeliveryEvent, outcome: EventOutcome): Promise<void> {
    // Spec 0035 (AC-12): whatever took the rider off or ended the delivery closes an open removal
    // request. One rule, here, so a future path cannot forget it: `CLOSED` has no event of its own,
    // since the event that closed it is on the trail. Guarded, so a failure never breaks this event.
    if (
      outcome.transitionSuccessful &&
      outcome.newStatus &&
      !DELIVERY_ONGOING_STATUSES.includes(outcome.newStatus)
    ) {
      try {
        await this.removalRequestRepository.closeOpenForDelivery(deliveryEvent.deliveryId)
      } catch (error) {
        this.logger.error(
          `Could not close an open removal request of delivery ${deliveryEvent.deliveryId}: ${errorSummaryForLog(
            error
          )}`
        )
      }
      // Row 149: an add on that leaves its job before its drop off (cancelled, failed, handed back, reassigned,
      // removed: every way off moves it from an ongoing status to one outside them) puts ADD_ON_LEFT on the job.
      // One rule, here, like the removal request's close above. A delivery never joined writes nothing.
      // Review of row 149: only a move OUT of an ongoing status counts. Offers, expiries, "nobody found" and
      // records on an ended delivery start outside the ongoing statuses and never part anything.
      if (
        outcome.newStatus !== EnumDeliveryStatus.DROPPED_OFF &&
        outcome.oldStatus !== undefined &&
        DELIVERY_ONGOING_STATUSES.includes(outcome.oldStatus)
      ) {
        try {
          await this.recordAddOnLeftIfJoined(deliveryEvent.deliveryId)
        } catch (error) {
          this.logger.error(
            `Could not record that delivery ${deliveryEvent.deliveryId} left its job: ${errorSummaryForLog(error)}`
          )
        }
      }
      // Spec 0047 (cross check 5): a split leg that ended without a rider ever taking it (row 417: or with none left to pay).
      if (
        outcome.oldStatus !== outcome.newStatus &&
        (outcome.newStatus === EnumDeliveryStatus.CANCELED || outcome.newStatus === EnumDeliveryStatus.FAILED)
      ) {
        try {
          await this.voidSplitLegChargeIfNotNeeded(deliveryEvent.deliveryId, outcome.newStatus)
        } catch (error) {
          this.logger.error(
            `Could not take back the split charge of delivery ${deliveryEvent.deliveryId}: ${errorSummaryForLog(error)}`
          )
        }
      }
    }

    // Spec 0047 (cross check 6), row 11 review: a split request is only open while the rider is at the
    // restaurant, so any step that moves the delivery off that status closes it as VOID and pays its wait: a
    // pickup posted by an admin, a cancellation, a removal, a reassignment, a return to waiting. Not on the
    // split events themselves, which keep the status (so the close cannot re-enter itself). Guarded.
    if (
      outcome.transitionSuccessful &&
      outcome.oldStatus === EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION &&
      outcome.newStatus &&
      outcome.newStatus !== outcome.oldStatus
    ) {
      try {
        await this.voidOpenSplitRequest(deliveryEvent.deliveryId, outcome.newStatus)
      } catch (error) {
        this.logger.error(
          `Could not close an open split request of delivery ${deliveryEvent.deliveryId}: ${errorSummaryForLog(error)}`
        )
      }
    }

    // Spec 0048 (AC-5): a delivery of an open stack that left the offer some other way than the rider's answer
    // (a cancellation, an admin's accept on the rider's behalf) leaves the other order offered to the same
    // rider alone, so it can still be taken. A group accept is untouched: both are taken by then. One rule,
    // here, so a future path cannot forget it. Guarded.
    if (
      outcome.transitionSuccessful &&
      outcome.oldStatus === EnumDeliveryStatus.ASSIGNING_COURIER &&
      outcome.newStatus &&
      outcome.newStatus !== EnumDeliveryStatus.ASSIGNING_COURIER
    ) {
      try {
        const moved = await this.deliveryRepository.findById(deliveryEvent.deliveryId)
        if (moved?.offerGroupId) await this.releaseStackPartners(moved.offerGroupId, moved.id)
        // Row 81: an add on (alone, with a stop list through the rider's job) joins that job when its rider
        // accepted it, and loses the list on any other way out. One rule, here, like the stack's above.
        else if (moved && moved.stopSequence !== null) await this.settleAddOnLeavingOffer(moved)
      } catch (error) {
        this.logger.error(
          `Could not release the stack partner of delivery ${deliveryEvent.deliveryId}: ${errorSummaryForLog(error)}`
        )
      }
    }

    // Spec 0048 (cross check 6): once the two deliveries of a stack are no longer with one rider (an order
    // delivered, cancelled, moved or handed back), the stop sequence is cleared on both and the survivor
    // goes on alone. Checked on every status change of a delivery that is part of a stack; one rule, here,
    // so a future path cannot forget it. Guarded: a sequence left behind is only advisory.
    if (outcome.transitionSuccessful && outcome.oldStatus !== outcome.newStatus) {
      try {
        const changed = await this.deliveryRepository.findById(deliveryEvent.deliveryId)
        if (changed?.offerGroupId && changed.stopSequence !== null) {
          await this.settleStackStops(changed.offerGroupId, changed.id)
        }
      } catch (error) {
        this.logger.error(
          `Could not settle the stop sequence of delivery ${deliveryEvent.deliveryId}: ${errorSummaryForLog(error)}`
        )
      }
    }

    // Spec 0038 (AC-15): a step that moved a delivery (a drop off, a cancellation, a removal, a
    // reassignment, a return to waiting, a hand back, leaving a wait, an offer ending) may have left an
    // Offline rider with no job: their stored position is erased now. One rule, here, so a future path
    // cannot forget it. The review events, saved with null statuses, never get here. Guarded, so a
    // failure never breaks this event.
    if (outcome.transitionSuccessful && outcome.oldStatus && outcome.newStatus) {
      try {
        await this.courierRepository.clearLocationIfOfflineAndFree()
      } catch (error) {
        this.logger.error(
          `Could not erase positions after an event on delivery ${deliveryEvent.deliveryId}: ${errorSummaryForLog(
            error
          )}`
        )
      }
    }
  }

  async schedulePickupDeliveryFulfillAndCapture(deliveryId: string) {
    const date = new Date(Date.now() + PICKUP_ORDER_FORCED_FULFILL_DELAY_MINUTES * 60 * 1000)

    this.logger.log(`Scheduling ${deliveryId} order pickup fulfillment ${date}`)
    await this.taskScheduler.scheduleTask<ForcePickupFulfillmentPayload>('schedule-force-pickup-fulfillment', date, {
      deliveryId,
    })
  }
}

// Spec 0054: the same ended offer, said of one order of two offered together. Each code that ends an offer
// has a stack twin, so the record keeps its shape (cross check 6: a new shape is a new code).
const STACK_VARIANT: Partial<Record<EventText['messageCode'], EventText['messageCode']>> = {
  OFFER_EXPIRED_AFTER: 'OFFER_EXPIRED_AFTER_STACK',
  RIDER_WENT_OFFLINE: 'RIDER_WENT_OFFLINE_STACK',
  DISPATCH_STOP_OFFER_ENDED: 'DISPATCH_STOP_OFFER_ENDED_STACK',
}

function stackVariantOf(text: EventText): EventText {
  const code = STACK_VARIANT[text.messageCode]
  if (!code) return text
  // The twin takes the same params as the code it stands for (see EVENT_MESSAGE_CODES).
  return eventText(code, text.messageParams as never)
}

// Row 265: the cancellation's pay record, from the award as written, shared by the save with the award and the
// sweep's completion of an older award saved without one.
function cancellationPaidEvent(
  delivery: { id: string; cancelledBy: EnumCancelledBy | null },
  award: { courierId: string; amount: number; currencyCode: string; policy: string },
  // Spec 0112: how much of the amount is the harsh weather supplement.
  weatherCents: number
): DeliveryCourierPaidForCancellationEvent {
  return {
    deliveryId: delivery.id,
    type: EnumDeliveryEventType.COURIER_PAID_FOR_CANCELLATION,
    actor: EnumEventActor.SYSTEM,
    source: EnumDeliveryEventSource.OPENCOURIER,
    courierId: award.courierId,
    ...eventText(
      'CANCELLATION_PAY',
      {
        courierId: award.courierId,
        amount: award.amount,
        currency: award.currencyCode,
        policy: award.policy,
        cancelledBy: delivery.cancelledBy ?? EnumCancelledBy.COOP,
      },
      // Beside the sentence's own values, and only when there is some, so other records stay as they were.
      weatherCents > 0 ? { weatherCents } : {}
    ),
  }
}

// Row 265: a wait's pay record, from the award as written, shared by the save with the award and the completion
// of an older award saved without one. The message carries `wait <waitOf>`, which finishWaitPayment's check reads.
function waitPaidEvent(
  deliveryId: string,
  award: { courierId: string; amount: number; currencyCode: string; message: string | null; waitMinutes: number | null },
  waitOf: string
): DeliveryCourierPaidForWaitEvent {
  return {
    deliveryId,
    type: EnumDeliveryEventType.COURIER_PAID_FOR_WAIT,
    actor: EnumEventActor.SYSTEM,
    source: EnumDeliveryEventSource.OPENCOURIER,
    courierId: award.courierId,
    ...waitPaidText(award, waitOf),
  }
}

// Row 265: a split wait's pay record, from the award as written. The figures are the award's own (review of
// 2026-11-22): on a retry the award is the first attempt's, and the rate may have changed since, so the local
// values could state a rate the rider was not paid at. The local values only fill in an award with no minutes.
function splitWaitPaidEvent(
  deliveryId: string,
  award: { courierId: string; amount: number; currencyCode: string; waitMinutes: number | null },
  splitId: string,
  minutes: number,
  centsPerMinute: number
): DeliveryCourierPaidForWaitEvent {
  return {
    deliveryId,
    type: EnumDeliveryEventType.COURIER_PAID_FOR_WAIT,
    actor: EnumEventActor.SYSTEM,
    source: EnumDeliveryEventSource.OPENCOURIER,
    courierId: award.courierId,
    ...eventText('COURIER_PAID_FOR_SPLIT_WAIT', {
      courierId: award.courierId,
      amount: award.amount,
      currency: award.currencyCode,
      minutes: award.waitMinutes || minutes,
      centsPerMinute: award.waitMinutes ? Math.round(award.amount / award.waitMinutes) : centsPerMinute,
      splitId,
    }),
  }
}

// Row 265: a removal's pay record. Its figures are the request's, fixed at the approve, as they always were. The
// message carries `removal <request id>`, which payRiderForRemoval's check reads.
function removalPaidEvent(
  delivery: { id: string; currencyCode: string },
  request: DeliveryRemovalRequest
): DeliveryCourierPaidForRemovalEvent {
  return {
    deliveryId: delivery.id,
    type: EnumDeliveryEventType.COURIER_PAID_FOR_REMOVAL,
    actor: EnumEventActor.SYSTEM,
    source: EnumDeliveryEventSource.OPENCOURIER,
    courierId: request.courierId,
    ...eventText('COURIER_PAID_FOR_REMOVAL', {
      courierId: request.courierId,
      amount: request.payAmount ?? 0,
      currency: delivery.currencyCode,
      policy: request.payPolicy,
      ...removalLabels(request),
      requestId: request.id,
    }),
  }
}

// Row 265: the return trip's pay record, from the award as written.
function returnTripPaidEvent(
  deliveryId: string,
  award: { courierId: string; amount: number; currencyCode: string }
): DeliveryCourierPaidForReturnTripEvent {
  return {
    deliveryId,
    type: EnumDeliveryEventType.COURIER_PAID_FOR_RETURN_TRIP,
    actor: EnumEventActor.SYSTEM,
    source: EnumDeliveryEventSource.OPENCOURIER,
    courierId: award.courierId,
    ...eventText('COURIER_PAID_FOR_RETURN_TRIP', {
      courierId: award.courierId,
      amount: award.amount,
      currency: award.currencyCode,
    }),
  }
}

// Spec 0054: the wait pay event's text, from what the rider's award row says. The minutes and rate are
// numbers on the award (spec 0036), so the record can be shown in any language; an award from before those
// columns keeps its English sentence as a note.
function waitPaidText(
  award: { courierId: string; amount: number; currencyCode: string; message: string | null; waitMinutes: number | null },
  waitOf: string
): EventText {
  const base = { courierId: award.courierId, amount: award.amount, currency: award.currencyCode, waitOf }
  if (award.waitMinutes && award.amount % award.waitMinutes === 0) {
    return eventText('COURIER_PAID_FOR_WAIT', {
      ...base,
      minutes: award.waitMinutes,
      centsPerMinute: award.amount / award.waitMinutes,
    })
  }
  return eventText('COURIER_PAID_FOR_WAIT_NOTE', { ...base, note: award.message ?? '' })
}

// Spec 0054 (cross check 6): a removal reason's two labels as a record carries them. A reason with no Greek
// label shows its English one in Greek too, so neither language reads blank.
// `labelEl?` is optional so a request row is accepted whether or not the generated client has the column yet.
export function removalLabels(source: { label: string; labelEl?: string | null }): { label: string; labelEl: string } {
  return { label: source.label, labelEl: source.labelEl || source.label }
}

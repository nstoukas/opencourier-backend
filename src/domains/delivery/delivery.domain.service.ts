import { CourierStatusNoticeService } from 'src/services/courier-status-notice/courier-status-notice.service'
import { OfferReasonRepository } from 'src/persistence/repositories/offer-reason.repository'
import { eventText } from 'src/domains/delivery-event/event-text'
import { RIDER_DEACTIVATED_SENTENCE, RIDER_HAS_JOB_SENTENCE } from 'src/domains/courier/account-upkeep'
import { CourierWaitRules } from 'src/domains/delivery/wait-pay'
import { PartnerRepository } from 'src/persistence/repositories/partner.repository'
import {
  READY_ACTION_STATUSES,
  READY_SENTENCES,
  delayedReadyAt,
  initialReadyAt,
  pastReadyLimit,
  readyActionRefusal,
} from './ready-signals'
import { etaAfterDelay, etaFrom, readRouteMinutes } from './dropoff-eta'
import type {
  DeliveryBoxSizeAssumedEvent,
  DeliveryBoxSizeChangedEvent,
  DeliveryBoxSizeConfirmedEvent,
  DeliveryBoxOverCapacityConfirmedEvent,
  DeliveryFoodNotReturnedEvent,
  DeliveryFoodReadyEvent,
  DeliveryFoodReturnedEvent,
  DeliveryReadyDelayedEvent,
  DeliveryRejectedEvent,
} from 'src/shared-types/delivery-events'
import { boxUnitsFor, wouldOverfillBox, RIDER_BOX_UNITS } from './box'
import { OrderLeg, missingLegNumbers } from './legs'
import { STACK_CHANGED_SENTENCE } from './stack'
import { ADD_ON_NOT_AUTOMATIC_SENTENCE, isAddOnOffer } from './add-on'
import { adminLabel } from 'src/domains/user/admin-label'
import {
  ConflictException,
  BadRequestException,
  Injectable,
  InternalServerErrorException,
  Logger,
} from '@nestjs/common'
import { DeliveryRepository } from 'src/persistence/repositories/delivery.repository'
import { DeliveryWhereArgs } from './types/delivery-where-args.type'
import {
  BoxSize,
  EnumDeliveryEventSource,
  EnumDeliveryEventType,
  EnumDeliveryStatus,
  EnumEventActor,
  EnumCourierCompensationReason,
  EnumCancelledBy,
  EnumCourierStatus,
  EnumCourierStatusChangeCause,
  EnumFoodOutcome,
  Prisma,
} from '@prisma/types'
import { DELIVERY_PICKED_UP_STATUSES } from 'src/shared-types/stateMachine'
import { IDeliveryUpdate } from './interfaces/IDeliveryUpdate'
import { DeliveryOfferView } from './types/delivery-offer-view.type'
import { DeliveryEntity } from './entities/delivery.entity'
import { IDeliveryCreate } from './interfaces/IDeliveryCreate'
import { EventEmitter2 } from '@nestjs/event-emitter'
import { CacheService } from 'src/services/cache/cache.service'
import {
  SkipListClaim,
  addCourierToRejectedList,
  courierIdFromSkipListMember,
  takeBackSkipListEntry,
} from 'src/services/cache/rejected-couriers'
import {
  ADMIN_REASON_ONLY_ON_CANCEL_MESSAGE,
  ADMIN_REJECTED_REFUSED_MESSAGE,
  ADMIN_STEP_NEEDS_RIDER_MESSAGE,
  BOX_SIZE_LOCKED_MESSAGE,
  BoxOverCapacityException,
  CantUpdateDeliveryStatusError,
  FINISH_FAILED_MESSAGE,
  FINISH_NO_RIDER_MESSAGE,
  FINISH_NOT_AFTER_PICKUP_MESSAGE,
  FINISH_TIME_OUT_OF_RANGE_MESSAGE,
  FinishAlreadyMovedException,
  FOOD_ALREADY_RECORDED_MESSAGE,
  FOOD_NO_RIDER_MESSAGE,
  FOOD_NOT_AFTER_PICKUP_MESSAGE,
  FOOD_NOTHING_TO_CORRECT_MESSAGE,
  FOOD_TIME_OUT_OF_RANGE_MESSAGE,
  DeliveryCantBeAcceptedException,
  OfferHasEndedException,
} from 'src/errors'
import {
  DeliveryEventService,
  offerEndedOutcome,
  unchangedStatusOutcome,
} from 'src/services/delivery-event/delivery-event.service'
import {
  DeliveryCanceledEvent,
  DeliveryConfirmedEvent,
  DeliveryDispatchedEvent,
  DeliveryDroppedOffEvent,
  DeliveryPickedUpEvent,
  DeliveryReassignedEvent,
  DELIVERY_ONGOING_STATUSES,
} from 'src/shared-types/index'
import { ISubmitDeliveryEvent } from '../delivery-event/interfaces/ISubmitDeliveryEvent'
import { CourierRepository } from 'src/persistence/repositories/courier.repository'
import { IDeliveryCreateRow } from './interfaces/IDeliveryCreate'
import { DeliveryQuoteRepository } from 'src/persistence/repositories/delivery-quote.repository'
import { payWithoutSupplement, supplementOfOrder } from 'src/domains/delivery-quote/rider-pay'
import { weatherSupplementAddedEvent } from 'src/domains/weather-supplement/weather-supplement'
import { CourierCompensationRepository } from 'src/persistence/repositories/courier-compensation.repository'
import { ConfigDomainService } from '../config/config.domain.service'
import {
  resolveReassignmentPayout,
  formatReassignmentAwardFailure,
  ReassignmentAwardLogContext,
  ReassignmentFailureStage,
} from './utils/reassignment-payout.util'
import { ICourierTap } from './interfaces/ICourierTap'
import { describeErrorForLog, errorSummaryForLog } from 'src/utils/errorForLog'

// Spec 0021 (AC-4): how a rider's arrival was made, as the end of its event message. Row 23's waiting
// pay starts from the arrival, so members must be able to read which kind each one was (value 1).
// A message, not a column: there is then no field to count one rider's taps by (value 5).
export function arrivalHow(detected?: boolean): string {
  return detected === true ? ' (detected by the app)' : ' (tapped by the rider)'
}

// Spec 0054: the same, as the code an event message carries (server.enum.arrivalHow in the translations).
export function arrivalCode(detected?: boolean): 'DETECTED' | 'TAPPED' {
  return detected === true ? 'DETECTED' : 'TAPPED'
}

// A restaurant row always has its own usual prep time; this covers a test delivery with no partner.
const DEFAULT_USUAL_PREP_MINUTES = 15

const ONE_MINUTE_MS = 60_000
// Spec 0081 (operator, 324.7): how long after the cancellation an admin may say the food came back.
const FOOD_RETURN_LIMIT_MS = 24 * 60 * ONE_MINUTE_MS

// Spec 0043: the admin who acted, as much as a record needs to name them (adminLabel).
// Row 268: with their display name when the caller has it, which the label then prefers.
export type AdminRef = { id: string; email: string | null; username: string | null; displayName?: string | null }

// Row 167: a restaurant's new size as part of its edit: the extra conditions for the edit's conditional write, and
// the fields it writes. `BoxSize` is the Prisma enum, so `data` can go into the write as it is.
export type BoxSizeChange = {
  where: { matchedCourierId: null; courierId: null; boxSize: BoxSize }
  data: { boxSize: BoxSize; boxUnits: number; boxSizeAssumed: false }
}

@Injectable()
export class DeliveryDomainService {
  private readonly logger = new Logger(DeliveryDomainService.name)
  constructor(
    private deliveryRepository: DeliveryRepository,
    private eventEmitter: EventEmitter2,
    private cacheService: CacheService,
    private deliveryEventService: DeliveryEventService,
    private courierRepository: CourierRepository,
    private courierCompensationRepository: CourierCompensationRepository,
    private configDomainService: ConfigDomainService,
    private partnerRepository: PartnerRepository,
    // Spec 0044 (decision 12.6): last and optional for TypeScript only; Nest always injects it.
    private offerReasonRepository?: OfferReasonRepository,
    // Spec 0066: optional for the same reason; tells the rider's phone an admin set them Offline.
    private courierStatusNoticeService?: CourierStatusNoticeService,
    // Spec 0112: optional for the same reason; the harsh weather supplement on an order's quote.
    private deliveryQuoteRepository?: DeliveryQuoteRepository
  ) {}

  async getById(deliveryId: string, otherFilters?: DeliveryWhereArgs) {
    const delivery = await this.deliveryRepository.findById(deliveryId, otherFilters)

    return delivery
  }

  async getByIdOrThrow(deliveryId: string, otherFilters?: DeliveryWhereArgs) {
    const delivery = await this.deliveryRepository.findByIdOrThrow(deliveryId, otherFilters)

    return delivery
  }

  async getByIdOrThrowWithQuote(deliveryId: string) {
    return this.deliveryRepository.findByIdOrThrowWithQuote(deliveryId)
  }

  async getByIdOrThrowWithLocation(deliveryId: string, otherFilters?: DeliveryWhereArgs) {
    const delivery = await this.deliveryRepository.findByIdOrThrowWithLocations(deliveryId, otherFilters)

    return delivery
  }

  async getByDeliveryQuoteId(deliveryQuoteId: string) {
    const delivery = await this.deliveryRepository.findByDeliveryQuoteId(deliveryQuoteId)

    return delivery
  }

  async getMany(args: DeliveryWhereArgs, page?: number, perPage?: number) {
    const deliveries = await this.deliveryRepository.findManyPaginated(args, page, perPage)

    return deliveries
  }

  // Spec 0097: orders, not deliveries; the legs of one order count once.
  async countOrders(args: DeliveryWhereArgs): Promise<number> {
    return this.deliveryRepository.countOrders(args)
  }

  async getOrderReferences(args: DeliveryWhereArgs): Promise<string[]> {
    return this.deliveryRepository.findOrderReferences(args)
  }

  // The admin Offer column (spec 0002, AC-11), for many deliveries in two queries. Only deliveries
  // still looking for a rider get anything: an open offer gets its rider's name, a delivery nobody
  // is offered gets the start of its wait. Keyed by delivery id; every delivery gets an entry.
  async getOfferViews(
    deliveries: Pick<DeliveryEntity, 'id' | 'status' | 'courierId' | 'matchedCourierId'>[]
  ): Promise<Map<string, DeliveryOfferView>> {
    const looking = deliveries.filter((d) => d.status === EnumDeliveryStatus.ASSIGNING_COURIER && !d.courierId)
    const offered = looking.filter((d) => d.matchedCourierId)
    const waiting = looking.filter((d) => !d.matchedCourierId)

    const names = await this.courierRepository.findNamesByIds(offered.map((d) => d.matchedCourierId as string))
    const waitingSince = await this.deliveryRepository.findLatestNoCourierAvailableAt(waiting.map((d) => d.id))

    const views = new Map<string, DeliveryOfferView>()
    for (const delivery of deliveries) {
      const isLooking = delivery.status === EnumDeliveryStatus.ASSIGNING_COURIER && !delivery.courierId
      views.set(delivery.id, {
        matchedCourierName:
          isLooking && delivery.matchedCourierId ? names.get(delivery.matchedCourierId) ?? null : null,
        waitingForCourierSince: isLooking && !delivery.matchedCourierId ? waitingSince.get(delivery.id) ?? null : null,
      })
    }
    return views
  }

  async getManyWithIncludes(args: DeliveryWhereArgs, page?: number, perPage?: number) {
    const deliveries = await this.deliveryRepository.findManyPaginated(args, page, perPage)

    return deliveries
  }

  async update(deliveryId: string, input: IDeliveryUpdate) {
    const delivery = await this.deliveryRepository.update(deliveryId, input)

    return delivery
  }

  // Spec 0033: what the rider's job card needs from the co-op's settings.
  async getCourierWaitRules(): Promise<CourierWaitRules> {
    const config = this.configDomainService.instanceConfig
    return {
      leaveMinutes: await config.getWaitLimitMinutes(),
      freeMinutes: await config.getWaitPayFreeMinutes(),
      payOn: (await config.getWaitPayEnabled()) && (await config.getWaitPayCentsPerMinute()) > 0,
      splitAnswerMinutes: await config.getSplitAnswerMinutes(),
    }
  }

  // Spec 0044 (AC-8): why each offer of this delivery went to its rider, oldest first.
  // Spec 0046 (AC-6): every leg of a restaurant's order, by leg number. Empty for no reference.
  async getOrderLegsOf(partnerId: string, orderReference: string | null | undefined): Promise<OrderLeg[]> {
    if (!orderReference) return []
    return this.deliveryRepository.findOrderLegs(partnerId, orderReference)
  }

  // Spec 0046 (AC-6, cross check 5): this delivery's order, its legs and the leg numbers never created.
  async getOrderLegs(delivery: DeliveryEntity): Promise<{ legs: OrderLeg[]; missingLegNumbers: number[] }> {
    if (delivery.legCount == null || !delivery.partnerId) return { legs: [], missingLegNumbers: [] }
    const legs = await this.getOrderLegsOf(delivery.partnerId, delivery.orderReference)
    return { legs, missingLegNumbers: missingLegNumbers(delivery.legCount, legs) }
  }

  async getOfferReasons(deliveryId: string) {
    return this.offerReasonRepository ? this.offerReasonRepository.findByDeliveryId(deliveryId) : []
  }

  // Spec 0033: what the restaurant was charged for keeping riders waiting on this delivery.
  async getWaitCharges(deliveryId: string) {
    return this.deliveryRepository.findWaitCharges(deliveryId)
  }

  async create(input: IDeliveryCreate) {
    // Every order gets a ready time (spec 0023, AC-1): the restaurant's pick, or its usual prep time.
    // `pickupReadyAt` keeps its own meaning; `readyAt` is the promise the restaurant can move later.
    const now = new Date()
    const partner = input.partnerId ? await this.partnerRepository.findById(input.partnerId) : null
    const pickupReadyAt = input.pickupReadyAt ? new Date(input.pickupReadyAt) : null
    // Spec 0029, AC-2: busy mode adds its minutes to every new order, picked time or usual one.
    const busyExtraMinutes = partner?.busyExtraMinutes ?? 0
    const readyAt = new Date(
      initialReadyAt(pickupReadyAt, partner?.usualPrepMinutes ?? DEFAULT_USUAL_PREP_MINUTES, now).getTime() +
        busyExtraMinutes * 60_000
    )
    // Spec 0043 (AC-1, AC-3): the size the restaurant picked, or the co-op's default size when none
    // was sent (recorded below as assumed). The units are copied from the setting now, so a later
    // change of the setting never alters this delivery.
    const { boxSize: sentBoxSize, ...rest } = input
    const instanceConfig = this.configDomainService.instanceConfig
    const boxSize = sentBoxSize ?? (await instanceConfig.getBoxDefaultSize())
    const boxUnits = boxUnitsFor(boxSize, {
      boxUnitsSmall: await instanceConfig.getBoxUnitsSmall(),
      boxUnitsMedium: await instanceConfig.getBoxUnitsMedium(),
      boxUnitsLarge: await instanceConfig.getBoxUnitsLarge(),
    })
    const boxSizeAssumed = !sentBoxSize
    // Row 242: the estimated delivery time is the ready time plus the route minutes, so it already holds a busy
    // kitchen's extra minutes and is never null when the quote is known. Without the route minutes, the caller's
    // (the quote's) estimate stays.
    const routeMinutes = await readRouteMinutes(this.deliveryRepository, rest.deliveryQuoteId, this.logger)
    const dropoffEta = etaFrom(readyAt, routeMinutes) ?? rest.dropoffEta ?? null
    // Spec 0033 (decision 23.6): the first promise is kept apart, so a later "+10" cannot erase a wait.
    const delivery = await this.createWithSupplementRecord({
      ...rest,
      dropoffEta,
      readyAt,
      promisedReadyAt: readyAt,
      boxSize,
      boxUnits,
      boxSizeAssumed,
    })

    // Spec 0043 (AC-3): before CREATED sends it into matching, so the record shows the size matching
    // used was assumed. No status change, never through processDeliveryEvent.
    if (boxSizeAssumed) {
      const assumedEvent: DeliveryBoxSizeAssumedEvent = {
        deliveryId: delivery.id,
        type: EnumDeliveryEventType.BOX_SIZE_ASSUMED,
        actor: EnumEventActor.SYSTEM,
        source: EnumDeliveryEventSource.OPENCOURIER,
        ...eventText('BOX_SIZE_ASSUMED', { size: boxSize, units: boxUnits }),
      }
      // Review fix: a failed insert must not stop the order. Before this guard it threw before CREATED,
      // and the delivery stayed in CREATED, never offered. The columns still say it was assumed.
      try {
        await this.deliveryEventService.recordBoxEvent(assumedEvent, delivery.status)
      } catch (error) {
        this.logger.error(`Could not record BOX_SIZE_ASSUMED for delivery ${delivery.id}: ${errorSummaryForLog(error)}`)
      }
    }

    await this.deliveryEventService.processDeliveryEvent({
      deliveryId: delivery.id,
      type: EnumDeliveryEventType.CREATED,
      actor: EnumEventActor.PARTNER,
      source: EnumDeliveryEventSource.PARTNER_APP,
      ...(busyExtraMinutes > 0
        ? eventText('CREATED_BUSY', {
            deliveryId: delivery.id,
            partnerId: input.partnerId ?? null,
            readyAt: readyAt.toISOString(),
            busyMinutes: busyExtraMinutes,
          })
        : eventText('CREATED', { deliveryId: delivery.id, partnerId: input.partnerId ?? null, readyAt: readyAt.toISOString() })),
    })

    return delivery
  }

  // Spec 0112 (AC-14): an order priced in harsh weather is saved together with its supplement's record, in one
  // transaction: if the record can't be saved, there is no order and the restaurant gets an error. An order with no
  // supplement is saved as before.
  private async createWithSupplementRecord(row: IDeliveryCreateRow): Promise<DeliveryEntity> {
    const supplement = await this.deliveryQuoteRepository?.findWeatherSupplement(row.deliveryQuoteId)
    if (!supplement) return this.deliveryRepository.create(row)
    return this.deliveryRepository.inTransaction(async (tx) => {
      const delivery = await this.deliveryRepository.create(row, tx)
      const event = weatherSupplementAddedEvent(delivery.id, { ...supplement, currency: delivery.currencyCode })
      await this.deliveryEventService.saveRecordInTransaction(event, delivery.status, tx)
      return delivery
    })
  }

  // Spec 0043 (AC-3, cross check 4) and row 167: what a restaurant's new size means for its edit. Refused while a
  // rider has been offered or holds the order (an open offer has already shown the size). The units are copied
  // again from the setting in force, and the size is no longer assumed. Nothing is written here: the partner edit
  // adds `where` and `data` to its own one conditional write, so the size lands with the rest of the edit or not
  // at all. `where` also keeps a size from changing under an offer that goes out at the same moment.
  async boxSizeChangeFor(delivery: DeliveryEntity, newSize: BoxSize): Promise<BoxSizeChange> {
    if (delivery.matchedCourierId !== null || delivery.courierId !== null) {
      throw new ConflictException(BOX_SIZE_LOCKED_MESSAGE)
    }
    const instanceConfig = this.configDomainService.instanceConfig
    const boxUnits = boxUnitsFor(newSize, {
      boxUnitsSmall: await instanceConfig.getBoxUnitsSmall(),
      boxUnitsMedium: await instanceConfig.getBoxUnitsMedium(),
      boxUnitsLarge: await instanceConfig.getBoxUnitsLarge(),
    })
    return {
      // `null` is a real condition in Prisma ("is null"); only `undefined` would drop it. boxSize is never null.
      where: { matchedCourierId: null, courierId: null, boxSize: delivery.boxSize },
      data: { boxSize: newSize, boxUnits, boxSizeAssumed: false },
    }
  }

  // Spec 0057 (AC-1, AC-3, AC-4): a restaurant's edit that sends the size the order already has, while that size was
  // assumed, confirms it: the flag is cleared in the edit's own conditional write, the units stay as they are, and a
  // rider being offered or holding the order does not refuse it (nothing they see moves). Null when there is nothing to
  // confirm. `where` also needs the flag still set, so two confirmations at once record one event: the second's write
  // loses, its edit reads again and no longer confirms. Never `undefined` in `where` (Prisma would drop the condition).
  boxSizeConfirmFor(
    delivery: DeliveryEntity,
    sentSize: BoxSize | null | undefined
  ): { where: { boxSize: BoxSize; boxSizeAssumed: true }; data: { boxSizeAssumed: false } } | null {
    if (sentSize == null || sentSize !== delivery.boxSize || !delivery.boxSizeAssumed) return null
    return { where: { boxSize: delivery.boxSize, boxSizeAssumed: true }, data: { boxSizeAssumed: false } }
  }

  // Spec 0057 (AC-2): the confirmation's record. Row 210: only built here; the partner edit saves it with its own write,
  // so it lands with the edit or not at all (it used to be saved after the write, and only logged if that failed).
  boxSizeConfirmedEvent(delivery: DeliveryEntity): DeliveryBoxSizeConfirmedEvent {
    return {
      deliveryId: delivery.id,
      type: EnumDeliveryEventType.BOX_SIZE_CONFIRMED,
      actor: EnumEventActor.PARTNER,
      source: EnumDeliveryEventSource.PARTNER_APP,
      ...eventText('BOX_SIZE_CONFIRMED_BY_RESTAURANT', { size: delivery.boxSize, units: delivery.boxUnits }),
    }
  }

  // Row 167 (value 1): the size change's record. Row 210: only built here; the partner edit saves it with its write.
  boxSizeChangedEvent(delivery: DeliveryEntity, change: BoxSizeChange): DeliveryBoxSizeChangedEvent {
    return {
      deliveryId: delivery.id,
      type: EnumDeliveryEventType.BOX_SIZE_CHANGED,
      actor: EnumEventActor.PARTNER,
      source: EnumDeliveryEventSource.PARTNER_APP,
      ...eventText('BOX_SIZE_CHANGED_BY_RESTAURANT', {
        fromSize: delivery.boxSize,
        fromUnits: delivery.boxUnits,
        toSize: change.data.boxSize,
        toUnits: change.data.boxUnits,
      }),
    }
  }

  // Spec 0023 (AC-3, AC-5): the restaurant moves the ready time later by 5, 10 or 15 minutes. One
  // conditional write on what was read, so a delay never lands after food ready or after pickup, and
  // two taps on the same time add once (the second sees the time changed).
  async delayReady(deliveryId: string, minutes: number, expectedReadyAt: Date | null): Promise<DeliveryEntity> {
    const delivery = await this.deliveryRepository.findByIdOrThrow(deliveryId)
    this.refuseReadyAction(delivery, true)
    if ((delivery.readyAt?.getTime() ?? null) !== (expectedReadyAt?.getTime() ?? null)) {
      throw new ConflictException(READY_SENTENCES.changed)
    }
    const now = new Date()
    const next = delayedReadyAt(delivery.readyAt, now, minutes)
    if (pastReadyLimit(next, delivery.createdAt)) {
      throw new ConflictException(READY_SENTENCES.tooLate)
    }
    // No status change, so never through processDeliveryEvent (which would drop it). No courierId: the restaurant acted.
    const delayed: DeliveryReadyDelayedEvent = {
      deliveryId,
      type: EnumDeliveryEventType.READY_DELAYED,
      actor: EnumEventActor.PARTNER,
      source: EnumDeliveryEventSource.PARTNER_APP,
      ...eventText('READY_DELAYED', { minutes, readyAt: next.toISOString() }),
    }
    // Row 242: the estimated delivery time moves with the ready time, in the same write, so the READY_DELAYED record
    // below is also the record of why the estimate moved. An estimate that was null is filled here.
    const routeMinutes = await readRouteMinutes(this.deliveryRepository, delivery.deliveryQuoteId, this.logger)
    const dropoffEta = etaAfterDelay(delivery.dropoffEta, next, minutes, routeMinutes)
    // Row 210 (spec 0062's rule): the new time and its record commit together, so a failed record leaves the time as it
    // was and the restaurant's tap answers an error; a second tap then finds the time it read and adds once.
    const written = await this.deliveryEventService.writeWithEvent(
      deliveryId,
      { readyAt: delivery.readyAt, foodReadyAt: null, status: { in: READY_ACTION_STATUSES } },
      // `...(cond ? { key } : {})` adds the key only when there is an estimate, so a write never clears one.
      { readyAt: next, ...(dropoffEta ? { dropoffEta } : {}) },
      delayed,
      unchangedStatusOutcome(delivery.status)
    )
    if (!written) {
      // Something changed between the read and the write: say what, from a fresh read.
      this.refuseReadyAction(await this.deliveryRepository.findByIdOrThrow(deliveryId), true)
      throw new ConflictException(READY_SENTENCES.changed)
    }
    const updated = await this.deliveryRepository.findByIdOrThrow(deliveryId)
    await this.deliveryEventService.notifyReadyUpdated(updated, minutes)
    return updated
  }


  // Spec 0023 (AC-4): the restaurant marks the food ready, once. A repeat (or a tap that lost a race to
  // another) answers the delivery as it is, with no second event.
  async markFoodReady(deliveryId: string): Promise<DeliveryEntity> {
    const delivery = await this.deliveryRepository.findByIdOrThrow(deliveryId)
    if (delivery.foodReadyAt) return delivery
    this.refuseReadyAction(delivery, false)
    const now = new Date()
    const ready: DeliveryFoodReadyEvent = {
      deliveryId,
      type: EnumDeliveryEventType.FOOD_READY,
      actor: EnumEventActor.PARTNER,
      source: EnumDeliveryEventSource.PARTNER_APP,
      ...eventText('FOOD_READY', { at: now.toISOString() }),
    }
    // Row 210 (spec 0062's rule): the mark and its record commit together. A failed record leaves the food not ready,
    // so a second tap can still mark it (and the held delivery below still goes out then).
    const written = await this.deliveryEventService.writeWithEvent(
      deliveryId,
      { foodReadyAt: null, status: { in: READY_ACTION_STATUSES } },
      { foodReadyAt: now },
      ready,
      unchangedStatusOutcome(delivery.status)
    )
    if (!written) {
      const again = await this.deliveryRepository.findByIdOrThrow(deliveryId)
      if (again.foodReadyAt) return again
      this.refuseReadyAction(again, false)
      throw new ConflictException(READY_SENTENCES.changed)
    }
    const updated = await this.deliveryRepository.findByIdOrThrow(deliveryId)
    await this.deliveryEventService.notifyReadyUpdated(updated, null)
    // Spec 0031, AC-7: a held delivery goes out now. Only one still waiting with nobody offered. The
    // restaurant's tap is already saved, so a failure here must not answer it with an error. Spec 0033
    // (AC-7): an order a rider left is held with Timed offers off too, so it goes out here as well.
    if (
      updated.status === EnumDeliveryStatus.ASSIGNING_COURIER &&
      !updated.matchedCourierId &&
      !updated.courierId &&
      (updated.undispatchedAt !== null ||
        (await this.configDomainService.instanceConfig.getOfferTimingEnabled()))
    ) {
      try {
        await this.deliveryEventService.offerOrWait(deliveryId)
      } catch (error) {
        this.logger.error(`Offering delivery ${deliveryId} after food ready failed: ${errorSummaryForLog(error)}`)
      }
    }
    return updated
  }

  // Throws the fixed 409 sentence when a ready action may not run on this delivery (AC-3, AC-4).
  // `foodReadyRefuses`: a delay is refused once the food is ready; food ready itself is not.
  private refuseReadyAction(delivery: DeliveryEntity, foodReadyRefuses: boolean): void {
    if (foodReadyRefuses && delivery.foodReadyAt) {
      throw new ConflictException(READY_SENTENCES.alreadyReady)
    }
    const refusal = readyActionRefusal(delivery.status)
    if (refusal) throw new ConflictException(refusal)
  }

  // Spec 0002, AC-5: an accept that reaches the server before the offer ends wins; one that arrives
  // after (expired, moved on, cancelled) gets 409 "This offer has ended" and changes nothing.
  // `automatic`: the rider's phone accepted on its own (auto accept, spec 0020). It only marks the
  // event's message; it is not stored anywhere a rider could be counted by (value 5).
  // `byAdmin` (row 334): an admin accepting on the rider's behalf. The event is then the admin's, with their name,
  // because the rider tapped nothing. It still names the rider, whose job it is: pay and time worked read
  // that. Of an open pair it accepts this order only (spec 0048, decision 80.5); the other stays offered to the same
  // rider as a single offer (the release rule in saveDeliveryEvent runs on its ACCEPTED). Only the rider accepts a
  // pair, after seeing both.
  async acceptDelivery(deliveryId: string, courierId: string, automatic = false, byAdmin?: AdminRef) {
    // No rider takes work during a heat or storm stop (spec 0014; row 29 review): an offer that
    // slipped past the stop's start cannot be accepted.
    await this.deliveryEventService.refuseIfDispatchStopped()
    // Spec 0051: a deactivated rider takes no work (checked again after the take, below).
    await this.deliveryEventService.refuseIfCourierDeactivated(courierId)
    // A rider in an active SOS takes no job, not even an offer that was already on their screen at
    // the hold: a mis-tap or the phone's auto accept would give a rider in danger work (decision
    // 73.10). The offer is left to expire as usual (spec 0022, AC-7). This is a check before the
    // write: an SOS that starts in the same few milliseconds is not caught, and the rider can still
    // hand the job back.
    await this.deliveryEventService.refuseIfCourierInSos(courierId)
    const delivery = await this.deliveryRepository.findByIdOrThrow(deliveryId)

    if (delivery.status !== EnumDeliveryStatus.ASSIGNING_COURIER || delivery.matchedCourierId !== courierId) {
      this.logger.log(
        `Courier ${courierId} answered delivery ${deliveryId} too late: status ${delivery.status}, offered to ${delivery.matchedCourierId}`
      )
      throw new OfferHasEndedException()
    }

    // Spec 0048 (AC-5): an offer of two orders together is accepted as a pair, by either delivery.
    // Decision 128.0 (AC-8 as amended): the phone's auto accept takes a pair like a single order. The box
    // limit (spec 0043) and the cap of two were already checked when the pair was offered, so it always fits.
    if (delivery.offerGroupId && !byAdmin) {
      return this.acceptStack(delivery, courierId, automatic)
    }
    // Row 81 (AC-8): one more order on the way is never accepted by the phone on its own either: the rider
    // must see what it adds to the job they are on. The rider's own accept goes through as a single one.
    if (automatic && isAddOnOffer(delivery)) throw new ConflictException(ADD_ON_NOT_AUTOMATIC_SENTENCE)

    // Take the offer in one conditional update. The expiry job and the offline hook only end an
    // offer nobody has taken (courierId null), so once this succeeds neither can touch it, and if
    // either got there first this matches nothing.
    const taken = await this.deliveryRepository.updateIfMatches(
      deliveryId,
      {
        status: EnumDeliveryStatus.ASSIGNING_COURIER,
        matchedCourierId: courierId,
        offeredAt: delivery.offeredAt,
        courierId: null,
      },
      { courierId, offerExpiresAt: null }
    )
    if (!taken) {
      throw new OfferHasEndedException()
    }

    // A stop that began between the first check and the claim, or (spec 0051, row 108 review) a
    // deactivation that committed meanwhile: give the offer back and refuse. The stop's minute sweep
    // catches what slips past even this (agy review of row 29).
    try {
      await this.deliveryEventService.refuseIfDispatchStopped()
      if (await this.deliveryEventService.isCourierDeactivatedAfterTake(courierId)) {
        throw new ConflictException(RIDER_DEACTIVATED_SENTENCE)
      }
    } catch (error) {
      await this.deliveryRepository.updateIfMatches(
        deliveryId,
        { status: EnumDeliveryStatus.ASSIGNING_COURIER, courierId },
        // Review fix (row 81): an add on given back loses its stop list through the job, as on a decline.
        { courierId: null, matchedCourierId: null, offeredAt: null, offerExpiresAt: null, stopSequence: Prisma.DbNull }
      )
      throw error
    }

    const words = { courierId, deliveryId: delivery.id }
    let text = eventText(automatic ? 'ACCEPTED_AUTOMATICALLY' : 'ACCEPTED', words)
    if (byAdmin) {
      text = eventText('ACCEPTED_BY_ADMIN', { ...words, admin: adminLabel(byAdmin) })
    }
    await this.deliveryEventService.processDeliveryEvent({
      deliveryId: delivery.id,
      type: EnumDeliveryEventType.ACCEPTED,
      actor: byAdmin ? EnumEventActor.ADMIN : EnumEventActor.COURIER,
      courierId: courierId,
      source: EnumDeliveryEventSource.OPENCOURIER,
      ...text,
    })

    // processDeliveryEvent never throws; it records a failure instead. If the accept did not take,
    // give the offer back exactly as it was, deadline included, so it is not stuck half taken.
    const afterAccept = await this.deliveryRepository.findByIdOrThrow(deliveryId)
    if (afterAccept.status === EnumDeliveryStatus.ASSIGNING_COURIER && afterAccept.courierId === courierId) {
      const givenBack = await this.deliveryRepository.updateIfMatches(
        deliveryId,
        { status: EnumDeliveryStatus.ASSIGNING_COURIER, courierId },
        { courierId: null, offerExpiresAt: delivery.offerExpiresAt, acceptedAt: null, handBackUntil: null }
      )
      // A deadline given back needs a timer behind it: the original expiry job may have run while
      // the offer was taken and done nothing (it only ends an offer nobody has taken).
      if (givenBack && delivery.offeredAt && delivery.offerExpiresAt) {
        await this.deliveryEventService.rearmOfferExpiry(
          deliveryId,
          courierId,
          delivery.offeredAt,
          delivery.offerExpiresAt
        )
      }
      // The request log no longer prints 404 answers (row 121), and this one is not an ordinary miss: the
      // rider won the offer but the server could not record the accept. One warning keeps it traceable.
      this.logger.warn(`Accept by courier ${courierId} on delivery ${deliveryId} did not take; offer given back`)
      throw new DeliveryCantBeAcceptedException(`Delivery ${deliveryId} could not be accepted, please try again`)
    }

    // Row 368: the rider tapped nothing, so their phone says the job is theirs while the hand back still runs. Only while
    // they really hold it: a cancel may have landed since.
    if (byAdmin && afterAccept.status === EnumDeliveryStatus.ACCEPTED && afterAccept.courierId === courierId) {
      await this.deliveryEventService.notifyJobAcceptedByDispatch(afterAccept)
    }

    return delivery
  }

  // Spec 0048 (AC-5, cross check 8): accepting a stack. Both deliveries are taken in one conditional write
  // (still offered to this rider by this offer, nobody has taken them, exactly two rows), else 409 and
  // nothing changes. Then the same checks as a single accept, and an ACCEPTED event for each, the tapped
  // one first. If the first ACCEPTED does not take, both offers are given back as they were. If only the
  // second does not, the first stands and the minute sweep completes the second (completeTakenAccepts).
  // Each delivery keeps its own pay, fixed at the offer from its own quote (AC-9).
  // `automatic` (decision 128.0): the phone's auto accept took the pair; both ACCEPTED messages say so,
  // the only place it is recorded (value 5), exactly as for a single order.
  private async acceptStack(delivery: DeliveryEntity, courierId: string, automatic = false) {
    const groupId = delivery.offerGroupId as string
    const taken = await this.deliveryRepository.takeOfferGroup(groupId, courierId, delivery.offeredAt)
    if (!taken) {
      this.logger.log(`Courier ${courierId} answered stack ${groupId} after it changed; nothing accepted`)
      throw new ConflictException(STACK_CHANGED_SENTENCE)
    }
    // Decision 128.6: the other delivery is read after the take, from the rows the take wrote, so an order
    // that joined or left the group between an earlier read and the take can never be left taken but
    // without its ACCEPTED event.
    const members = await this.deliveryRepository.findTakenGroupMembers(groupId, courierId, delivery.offeredAt)
    const partner = members.find((member) => member.id !== delivery.id)
    const both = partner ? [delivery, partner] : [delivery]

    // As for a single accept: a stop or a deactivation that landed between the first checks and the take
    // ends both offers and refuses.
    try {
      await this.deliveryEventService.refuseIfDispatchStopped()
      if (await this.deliveryEventService.isCourierDeactivatedAfterTake(courierId)) {
        throw new ConflictException(RIDER_DEACTIVATED_SENTENCE)
      }
    } catch (error) {
      for (const member of both) {
        await this.deliveryRepository.updateIfMatches(
          member.id,
          { status: EnumDeliveryStatus.ASSIGNING_COURIER, courierId },
          { courierId: null, matchedCourierId: null, offeredAt: null, offerExpiresAt: null, offerGroupId: null, stopSequence: Prisma.DbNull }
        )
      }
      throw error
    }

    const acceptOne = async (member: DeliveryEntity, other: DeliveryEntity | undefined) => {
      await this.deliveryEventService.processDeliveryEvent({
        deliveryId: member.id,
        type: EnumDeliveryEventType.ACCEPTED,
        actor: EnumEventActor.COURIER,
        courierId,
        source: EnumDeliveryEventSource.OPENCOURIER,
        ...(other
          ? eventText(automatic ? 'ACCEPTED_TOGETHER_AUTOMATICALLY' : 'ACCEPTED_TOGETHER', {
              courierId,
              deliveryId: member.id,
              otherDeliveryId: other.id,
            })
          : eventText(automatic ? 'ACCEPTED_AUTOMATICALLY' : 'ACCEPTED', { courierId, deliveryId: member.id })),
      })
      const after = await this.deliveryRepository.findByIdOrThrow(member.id)
      return !(after.status === EnumDeliveryStatus.ASSIGNING_COURIER && after.courierId === courierId)
    }

    if (!(await acceptOne(delivery, partner))) {
      // Give both back exactly as they were, deadlines included, with a timer behind each (as a single
      // accept does), so neither is stuck half taken. Both were offered together with one deadline, so the
      // tapped delivery's (read before the take, which clears it) is the partner's too.
      const { offeredAt, offerExpiresAt } = delivery
      for (const member of both) {
        const givenBack = await this.deliveryRepository.updateIfMatches(
          member.id,
          { status: EnumDeliveryStatus.ASSIGNING_COURIER, courierId },
          { courierId: null, offerExpiresAt, acceptedAt: null, handBackUntil: null }
        )
        if (givenBack && offeredAt && offerExpiresAt) {
          await this.deliveryEventService.rearmOfferExpiry(member.id, courierId, offeredAt, offerExpiresAt)
        }
      }
      this.logger.warn(`Accept by courier ${courierId} on stack ${groupId} did not take; offers given back`)
      throw new DeliveryCantBeAcceptedException(`Delivery ${delivery.id} could not be accepted, please try again`)
    }

    if (partner && !(await acceptOne(partner, delivery))) {
      this.logger.warn(
        `Second accept of stack ${groupId} (delivery ${partner.id}) did not take; the minute sweep completes it`
      )
    }
    return delivery
  }

  // Spec 0002, AC-5: same rule as accept. A decline after the offer ended gets 409 and changes nothing.
  async rejectDelivery(deliveryId: string, courierId: string) {
    const delivery = await this.deliveryRepository.findByIdOrThrow(deliveryId)

    if (delivery.status !== EnumDeliveryStatus.ASSIGNING_COURIER || delivery.matchedCourierId !== courierId) {
      this.logger.log(
        `Courier ${courierId} answered delivery ${deliveryId} too late: status ${delivery.status}, offered to ${delivery.matchedCourierId}`
      )
      throw new OfferHasEndedException()
    }

    // Spec 0048 (AC-5): declining either delivery of a stack ends both.
    if (delivery.offerGroupId) {
      await this.deliveryEventService.declineStack(delivery, courierId)
      return delivery
    }

    // Put the courier on this delivery's skip list BEFORE the offer is cleared, so a matcher running
    // in between (a rider coming Online, a retry) cannot offer it straight back to them. The claim is
    // the entry this call wrote (spec 0060), so a failed decline below takes back only that entry, never
    // one a racing withdraw or expiry wrote. Null when the add failed. A failed write is logged, not
    // thrown: the decline must still go through.
    let claim: SkipListClaim | null = null
    try {
      claim = await this.addCourierToRejectedList(deliveryId, courierId)
    } catch (error) {
      this.logger.error(
        `Could not add courier ${courierId} to the skip list of ${deliveryId}: ${errorSummaryForLog(error)}`
      )
    }

    const rejected: DeliveryRejectedEvent = {
      deliveryId: delivery.id,
      type: EnumDeliveryEventType.REJECTED,
      actor: EnumEventActor.COURIER,
      courierId: courierId,
      source: EnumDeliveryEventSource.OPENCOURIER,
      ...eventText('REJECTED', { courierId, deliveryId: delivery.id }),
    }

    // End the offer in one conditional update (all three offer fields are cleared together), so a
    // decline and the expiry job racing for the same offer cannot both act on it. Spec 0062: the update and the
    // REJECTED row commit together, in one transaction the event service runs, or neither does.
    let declined: boolean
    try {
      declined = await this.deliveryEventService.writeWithEvent(
        deliveryId,
        {
          status: EnumDeliveryStatus.ASSIGNING_COURIER,
          matchedCourierId: courierId,
          offeredAt: delivery.offeredAt,
          courierId: null,
        },
        // Row 81: a declined add on also loses its stop list through the rider's job (null on any other single).
        { matchedCourierId: null, offeredAt: null, offerExpiresAt: null, stopSequence: Prisma.DbNull },
        rejected,
        offerEndedOutcome(EnumDeliveryEventType.REJECTED)
      )
    } catch (error) {
      // Row 196: taken back only if the write did not land; the error goes on either way.
      if (claim) await this.undoOwnSkipListEntryAfterThrownWrite(deliveryId, claim, 'decline')
      throw error
    }
    if (!declined) {
      if (claim) await this.undoOwnSkipListEntry(deliveryId, claim)
      throw new OfferHasEndedException()
    }

    // The restaurant told and matching run again, as processDeliveryEvent did after saving REJECTED. Never throws.
    await this.deliveryEventService.followUpDecline(rejected, delivery.partnerId)

    return delivery
  }

  // Row 253: every payment and charge on this delivery, for the admin's cancel summary.
  async getPaymentsAndCharges(deliveryId: string) {
    return this.deliveryRepository.findPaymentsAndCharges(deliveryId)
  }

  // Spec 0015: what the restaurant was charged for this delivery's cancellation, if anything.
  async getPartnerCharge(deliveryId: string) {
    return this.deliveryRepository.findPartnerCharge(deliveryId)
  }

  // `cancelledBy` is who asked (spec 0015): the restaurant itself, or its customer through it.
  async cancelDelivery(deliveryId: string, requestedBy?: EnumCancelledBy | null) {
    // `??`, not a default parameter, so a null can never travel on as "nobody said" (row 32 review).
    const cancelledBy = requestedBy ?? EnumCancelledBy.RESTAURANT
    const delivery = await this.deliveryRepository.findByIdOrThrow(deliveryId)

    const canceledEvent: DeliveryCanceledEvent = {
      deliveryId: delivery.id,
      type: EnumDeliveryEventType.CANCELED,
      actor: EnumEventActor.PARTNER,
      source: EnumDeliveryEventSource.PARTNER_APP,
      cancelledBy,
      ...eventText('CANCELED_BY_PARTNER', { deliveryId: delivery.id, partnerId: delivery.partnerId, cancelledBy }),
    }
    await this.deliveryEventService.processDeliveryEvent(canceledEvent)

    // Read again: the restaurant's answer shows the status the cancel left, not the one before it
    // (agy review; upstream returned the read from before the event).
    return this.deliveryRepository.findByIdOrThrow(deliveryId)
  }

  // `detected` (spec 0021): true when the rider's app noticed the arrival by itself; anything else
  // (false or not sent) is a tap. It only marks the message, which is how members tell them apart.
  async courierArrivedAtDropOff(deliveryId: string, tap?: ICourierTap, detected?: boolean) {
    const delivery = await this.deliveryRepository.findByIdOrThrow(deliveryId)
    const occurredAt = tap ? await this.deliveryEventService.occurredAtForCourierTap(delivery, tap) : undefined

    // if (delivery.status !== EnumDeliveryStatus.PICKED_UP) {
    //   throw new CantUpdateDeliveryStatusError(`Delivery ${deliveryId} can not be marked as arrived at dropoff location, delivery hasn't been picked up. On status ${delivery.status}`)
    // }

    await this.deliveryEventService.processDeliveryEvent({
      deliveryId: delivery.id,
      type: EnumDeliveryEventType.ARRIVED_AT_DROPOFF_LOCATION,
      actor: EnumEventActor.COURIER,
      courierId: delivery.courierId,
      source: EnumDeliveryEventSource.OPENCOURIER,
      ...(occurredAt ? { occurredAt } : {}),
      ...eventText('ARRIVED_AT_DROPOFF', { deliveryId: delivery.id, courierId: delivery.courierId, how: arrivalCode(detected) }),
    })

    // Read again after the event, so the rider's app can see whether the step moved the delivery
    // (an event with no legal transition is dropped silently; spec 0009, AC-6).
    return this.deliveryRepository.findByIdOrThrow(deliveryId)
  }

  async markAsDelivered(deliveryId: string, deliveredData: any, tap?: ICourierTap) {
    const delivery = await this.deliveryRepository.findByIdOrThrow(deliveryId)
    const occurredAt = tap ? await this.deliveryEventService.occurredAtForCourierTap(delivery, tap) : undefined

    // TODO
    // if (delivery.status !== EnumDeliveryStatus.PICKED_UP) {
    //   throw new CantUpdateDeliveryStatusError(
    //     `Delivery ${deliveryId} can not be marked as delivered, it hasn't been picked up. On status ${delivery.status}`
    //   )
    // }

    await this.deliveryEventService.processDeliveryEvent({
      deliveryId: delivery.id,
      type: EnumDeliveryEventType.DROPPED_OFF,
      actor: EnumEventActor.COURIER,
      courierId: delivery.courierId,
      source: EnumDeliveryEventSource.OPENCOURIER,
      ...(occurredAt ? { occurredAt } : {}),
      ...eventText('MARKED_DELIVERED', { deliveryId: delivery.id, courierId: delivery.courierId }),
      deliveredData,
    })

    // Read again after the event, so the rider's app can see whether the step moved the delivery
    // (an event with no legal transition is dropped silently; spec 0009, AC-6).
    return this.deliveryRepository.findByIdOrThrow(deliveryId)
  }

  async markAsDispatched(deliveryId: string, tap?: ICourierTap) {
    const delivery = await this.deliveryRepository.findByIdOrThrow(deliveryId)

    if (delivery.status !== EnumDeliveryStatus.ACCEPTED) {
      throw new CantUpdateDeliveryStatusError(
        `Delivery ${deliveryId} can not be marked as dispatched. On status ${delivery.status}`
      )
    }
    const occurredAt = tap ? await this.deliveryEventService.occurredAtForCourierTap(delivery, tap) : undefined

    await this.deliveryEventService.processDeliveryEvent({
      deliveryId: delivery.id,
      type: EnumDeliveryEventType.DISPATCHED,
      actor: EnumEventActor.COURIER,
      courierId: delivery.courierId,
      source: EnumDeliveryEventSource.OPENCOURIER,
      ...(occurredAt ? { occurredAt } : {}),
      ...eventText('MARKED_DISPATCHED', { deliveryId: delivery.id, courierId: delivery.courierId }),
    })

    // Read again after the event, so the rider's app can see whether the step moved the delivery
    // (an event with no legal transition is dropped silently; spec 0009, AC-6).
    return this.deliveryRepository.findByIdOrThrow(deliveryId)
  }

  // `detected`: see courierArrivedAtDropOff.
  async courierArrivedAtPickup(deliveryId: string, tap?: ICourierTap, detected?: boolean) {
    const delivery = await this.deliveryRepository.findByIdOrThrow(deliveryId)
    const occurredAt = tap ? await this.deliveryEventService.occurredAtForCourierTap(delivery, tap) : undefined

    // if (delivery.status !== EnumDeliveryStatus.DISPATCHED) {
    //   throw new CantUpdateDeliveryStatusError(`Delivery ${deliveryId} can not be marked as arrived at pickup location, delivery isn't on dispatched status. On status ${delivery.status}`)
    // }

    await this.deliveryEventService.processDeliveryEvent({
      deliveryId: delivery.id,
      type: EnumDeliveryEventType.ARRIVED_AT_PICKUP_LOCATION,
      actor: EnumEventActor.COURIER,
      courierId: delivery.courierId,
      source: EnumDeliveryEventSource.OPENCOURIER,
      ...(occurredAt ? { occurredAt } : {}),
      ...eventText('ARRIVED_AT_PICKUP', { deliveryId: delivery.id, courierId: delivery.courierId, how: arrivalCode(detected) }),
    })

    // Read again after the event, so the rider's app can see whether the step moved the delivery
    // (an event with no legal transition is dropped silently; spec 0009, AC-6).
    return this.deliveryRepository.findByIdOrThrow(deliveryId)
  }

  async markAsPickedUp(deliveryId: string, tap?: ICourierTap) {
    const delivery = await this.deliveryRepository.findByIdOrThrow(deliveryId)
    const occurredAt = tap ? await this.deliveryEventService.occurredAtForCourierTap(delivery, tap) : undefined

    // TODO
    // if (delivery.status !== EnumDeliveryStatus.DISPATCHED) {
    //   throw new CantUpdateDeliveryStatusError(
    //     `Delivery ${deliveryId} can not be marked as picked up, it hasn't been dispatched. On status ${delivery.status}`
    //   )
    // }

    await this.deliveryEventService.processDeliveryEvent({
      deliveryId: delivery.id,
      type: EnumDeliveryEventType.PICKED_UP,
      actor: EnumEventActor.COURIER,
      courierId: delivery.courierId,
      source: EnumDeliveryEventSource.OPENCOURIER,
      ...(occurredAt ? { occurredAt } : {}),
      ...eventText('MARKED_PICKED_UP', { deliveryId: delivery.id, courierId: delivery.courierId }),
    })

    return this.deliveryRepository.findByIdOrThrow(deliveryId)
  }

  async markAsOnTheWay(deliveryId: string) {
    const delivery = await this.deliveryRepository.findByIdOrThrow(deliveryId)

    if (delivery.status !== EnumDeliveryStatus.PICKED_UP) {
      throw new CantUpdateDeliveryStatusError(
        `Delivery ${deliveryId} can not be marked as on the way, it hasn't been picked up. On status ${delivery.status}`
      )
    }

    await this.deliveryEventService.processDeliveryEvent({
      deliveryId: delivery.id,
      type: EnumDeliveryEventType.ON_THE_WAY,
      actor: EnumEventActor.COURIER,
      courierId: delivery.courierId,
      source: EnumDeliveryEventSource.OPENCOURIER,
      ...eventText('MARKED_ON_THE_WAY', { deliveryId: delivery.id, courierId: delivery.courierId }),
    })

    return delivery
  }

  async updateDeliveryStatus(deliveryId: string, status: EnumDeliveryStatus) {
    const delivery = await this.deliveryRepository.findByIdOrThrow(deliveryId)

    const updatedDelivery = await this.deliveryRepository.update(delivery.id, {
      status,
    })

    return updatedDelivery
  }

  // Row 144: the co-op's skip time (offerSkipMinutes) in seconds, the unit the skip list's Redis key expires in.
  private async offerSkipSeconds(): Promise<number> {
    return (await this.configDomainService.instanceConfig.getOfferSkipMinutes()) * 60
  }

  // Review of row 144: the undo of a failed decline's own skip entry is cleanup, so it never throws. Without
  // this, a settings read or Redis failure here would replace the decline's real error (say, the database
  // being down). If it fails, the rider sits out this one delivery for the co-op's skip time.
  // Spec 0060: it takes back only the entry this act wrote (its claim), so a racing act's entry for the
  // same rider stays.
  private async undoOwnSkipListEntry(deliveryId: string, claim: SkipListClaim): Promise<void> {
    try {
      await takeBackSkipListEntry(this.cacheService, deliveryId, claim)
    } catch (error) {
      // Review of row 189: the line names the rider the entry was for, so a stuck entry can be found.
      this.logger.error(
        `Could not take courier ${courierIdFromSkipListMember(claim)} back off the skip list of ${deliveryId}: ${errorSummaryForLog(error)}`
      )
    }
  }

  // Row 196: after an act's conditional write threw. A write can throw after the database committed it (the connection
  // drops on the reply); then the act did take the rider off, and their entry must stay or they could be offered the order
  // straight back. So the delivery is read again: rider still on it (offered or holding) = the write did not land, the
  // entry is taken back as spec 0060 rules; rider off it = it landed (or another act took them off), the entry stays for
  // the full offerSkipMinutes. A failed read takes it back, as before row 196. The read shows the moment it ran; a write
  // that commits even later is not seen. Never throws.
  private async undoOwnSkipListEntryAfterThrownWrite(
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
    await this.undoOwnSkipListEntry(deliveryId, claim)
  }

  // Writes a skip list entry of this call's own and returns it (spec 0060): the claim is the only entry
  // the caller may take back later. The list itself lives in src/services/cache/rejected-couriers.ts,
  // shared with the offer expiry.
  async addCourierToRejectedList(deliveryId: string, courierId: string): Promise<SkipListClaim> {
    return addCourierToRejectedList(this.cacheService, deliveryId, courierId, await this.offerSkipSeconds())
  }

  // `box`: spec 0043 (AC-6). The admin's confirm to put the new rider past a full box, and who they are.
  async reassignDelivery(
    deliveryId: string,
    newCourierId: string,
    payoutPolicy?: string,
    message?: string,
    box: { confirmOverCapacity?: boolean; admin?: AdminRef } = {}
  ) {
    // A heat or storm stop binds admins too (spec 0014, AC-4): restart dispatch first.
    await this.deliveryEventService.refuseIfDispatchStopped()
    // Never reassign to a rider in an active SOS (spec 0022, AC-7). The rider it is taken from may be
    // in one: that is an admin's call, and nothing about their job changes on its own.
    await this.deliveryEventService.refuseIfCourierDeactivated(newCourierId)
    // Row 219: never to an Offline rider, who would not see it.
    await this.deliveryEventService.refuseIfCourierOffline(newCourierId)
    await this.deliveryEventService.refuseIfCourierInSos(newCourierId)
    const delivery = await this.deliveryRepository.findByIdOrThrow(deliveryId)

    if (!DELIVERY_ONGOING_STATUSES.includes(delivery.status)) {
      throw new CantUpdateDeliveryStatusError(
        `Delivery ${deliveryId} is in status ${delivery.status} and cannot be reassigned`
      )
    }

    const droppedCourierId = delivery.courierId
    if (!droppedCourierId) {
      throw new CantUpdateDeliveryStatusError(
        `Delivery ${deliveryId} has no assigned courier to reassign from`
      )
    }

    if (newCourierId === droppedCourierId) {
      throw new BadRequestException('Delivery is already assigned to this courier')
    }

    await this.courierRepository.findByIdOrThrow(newCourierId)

    // Spec 0046 (AC-4): never a second leg of one order to the same rider at once, whatever the box says.
    await this.deliveryEventService.refuseIfCourierHoldsSiblingLeg(newCourierId, deliveryId)
    // Spec 0048 (cross check 10): never a third delivery for one rider, confirm or not.
    await this.deliveryEventService.refuseIfCourierHoldsTwo(newCourierId, deliveryId)

    // Spec 0043 (AC-6, cross check 1): before the award is written, so a refused move leaves nothing.
    const overCapacityHeldUnits = await this.refuseBoxOverCapacityUnlessConfirmed(
      newCourierId,
      delivery.boxUnits,
      box.confirmOverCapacity
    )

    const menu = await this.configDomainService.instanceConfig.getReassignmentPayoutPolicies()
    const defaultPolicy = await this.configDomainService.instanceConfig.getReassignmentPayoutDefaultPolicy()

    // Spec 0112 (AC-11): the co-op pays this, so it is a share of the job's pay without the harsh weather supplement.
    const { weatherFee } = await supplementOfOrder(this.deliveryQuoteRepository, delivery.deliveryQuoteId)
    const { policy, amount } = resolveReassignmentPayout(
      menu,
      defaultPolicy,
      payoutPolicy,
      payWithoutSupplement(delivery.totalCompensation, weatherFee)
    )
    const currencyCode = delivery.currencyCode

    const awardMessage =
      `Admin reassigned delivery from courier ${droppedCourierId} to courier ${newCourierId}; ` +
      `payout policy ${policy} awards ${amount} ${currencyCode} (cents) to the dropped courier` +
      (message ? `: ${message}` : '')

    // Every failure path below logs these same five fields, so a lost award can be
    // recreated from the log alone.
    const logContext = { deliveryId, droppedCourierId, amount, currencyCode, policy }

    // The award is written before the event on purpose. If this write fails, nothing has
    // happened yet — the delivery is untouched and the admin can retry. Writing it after
    // the event is what made a failed award unrecoverable: once the status is
    // ASSIGNING_COURIER the state machine has no REASSIGNED transition back out.
    let compensationId: string
    try {
      const compensation = await this.courierCompensationRepository.create({
        amount,
        currencyCode,
        reason: EnumCourierCompensationReason.REASSIGNMENT,
        policy,
        message: awardMessage,
        courierId: droppedCourierId,
        deliveryId,
      })
      compensationId = compensation.id
    } catch (error) {
      this.logger.error(
        formatReassignmentAwardFailure({ ...logContext, compensationId: null, stage: 'AWARD_WRITE_FAILED' }),
        describeErrorForLog(error).stack
      )
      throw error
    }

    // The entry this call wrote for the dropped courier (spec 0060), the only one it may take back.
    let claim: SkipListClaim
    try {
      claim = await this.addCourierToRejectedList(deliveryId, droppedCourierId)
    } catch (error) {
      // null: the skip list write is the thing that failed, so there is no entry of ours to undo.
      await this.rollbackReassignmentAward(compensationId, 'REASSIGNMENT_DID_NOT_TAKE_EFFECT', logContext, null)
      throw error
    }

    // Names this award, so a second reassign between the same two riders is never read as this one. In
    // English this is `${awardMessage} (award ${compensationId})`, word for word (spec 0054).
    const reassignedText = message
      ? eventText('REASSIGNED_WITH_NOTE', {
          droppedCourierId,
          newCourierId,
          policy,
          amount,
          currency: currencyCode,
          note: message,
          awardId: compensationId,
        })
      : eventText('REASSIGNED', { droppedCourierId, newCourierId, policy, amount, currency: currencyCode, awardId: compensationId })
    const eventMessage = reassignedText.message
    const reassignedEvent: DeliveryReassignedEvent = {
      deliveryId,
      type: EnumDeliveryEventType.REASSIGNED,
      actor: EnumEventActor.ADMIN,
      source: EnumDeliveryEventSource.OPENCOURIER,
      courierId: newCourierId,
      // Spec 0035 (AC-20): the rider it is taken from, so a wait is paid to whoever actually waited.
      droppedCourierId,
      // Spec 0044 (AC-6): named in the new offer's reason.
      adminUserId: box.admin?.id ?? null,
      // Spec 0068 (AC-2): the award above, so the move saves its COURIER_PAID_FOR_REASSIGNMENT record with it.
      payout: { compensationId, amount, currency: currencyCode, policy },
      ...reassignedText,
    }

    let reloadedDelivery
    try {
      await this.deliveryEventService.processDeliveryEvent(reassignedEvent)
      reloadedDelivery = await this.deliveryRepository.findByIdOrThrow(deliveryId)
    } catch (error) {
      // We cannot tell whether the reassignment landed, so keep the award (binding value 4:
      // protect courier income) and log loudly enough for a human to settle it.
      //
      // Known tradeoff, recorded so it stays a decision and not an accident: this is the ONE
      // failure path that is not idempotent. CourierCompensation has no unique constraint on
      // (courierId, deliveryId, reason) and the earnings query sums every row, so an admin who
      // retries after this error can end up with two REASSIGNMENT rows for the same drop. We
      // accept the risk of paying a courier twice over the risk of not paying them at all; the
      // REASSIGNMENT_OUTCOME_UNKNOWN log line tells a human which delivery to check.
      this.logger.error(
        formatReassignmentAwardFailure({ ...logContext, compensationId, stage: 'REASSIGNMENT_OUTCOME_UNKNOWN' }),
        describeErrorForLog(error).stack
      )
      throw error
    }

    // Spec 0035 (AC-23): the award stands only if this very REASSIGNED row was saved as successful.
    // Read from the trail, not the reloaded delivery, which an accept or a later reassign can change
    // in the moment between the two, undoing an award that was really earned.
    let tookEffect: boolean
    try {
      tookEffect = await this.deliveryEventService.hasSuccessfulReassignedWithMessage(deliveryId, eventMessage)
    } catch (error) {
      // Could not tell: keep the award (binding value 4), and log it the way the failure above does.
      this.logger.error(
        formatReassignmentAwardFailure({ ...logContext, compensationId, stage: 'REASSIGNMENT_OUTCOME_UNKNOWN' }),
        describeErrorForLog(error).stack
      )
      throw error
    }

    if (!tookEffect) {
      // The event was silently dropped (no legal transition) or its write missed or failed. Since spec 0064 the move
      // and its REASSIGNED row commit together, so no row means this reassignment moved nothing, even when the rider
      // is off the delivery (they handed it back first, say): the award must not stand (cross check 1). Before it, a
      // rider found off with no row kept the award, for a move whose row might have been lost.
      await this.rollbackReassignmentAward(
        compensationId,
        'REASSIGNMENT_DID_NOT_TAKE_EFFECT',
        logContext,
        claim
      )

      throw new CantUpdateDeliveryStatusError(
        `Reassignment of delivery ${deliveryId} did not take effect; the compensation award was rolled back`
      )
    }

    if (overCapacityHeldUnits !== null) {
      await this.recordBoxOverCapacityConfirmed(
        deliveryId,
        newCourierId,
        overCapacityHeldUnits,
        delivery.boxUnits,
        box.admin
      )
    }
    return reloadedDelivery
  }

  // Spec 0043 (AC-6): null when the order fits in the rider's box. Past a full box, a 409 with the
  // rider's held units and the order's units, unless the admin confirmed; then the held units, so the
  // caller records the override once its write has succeeded. A read before the write, like
  // refuseIfCourierInSos: an admin's assignment takes no lock on the rider (decision 9.4).
  private async refuseBoxOverCapacityUnlessConfirmed(
    courierId: string,
    deliveryUnits: number,
    confirmOverCapacity: boolean | undefined
  ): Promise<number | null> {
    const heldUnits = await this.courierRepository.heldBoxUnits(courierId)
    if (!wouldOverfillBox(heldUnits, deliveryUnits)) return null
    if (confirmOverCapacity !== true) throw new BoxOverCapacityException(heldUnits, deliveryUnits)
    return heldUnits
  }

  // Spec 0043 (AC-6, cross check 1): the admin's confirmed override, on the record with their name,
  // written after the assignment itself succeeded. No status change; the status is read again.
  private async recordBoxOverCapacityConfirmed(
    deliveryId: string,
    courierId: string,
    heldUnits: number,
    deliveryUnits: number,
    admin: AdminRef | undefined
  ): Promise<void> {
    const current = await this.deliveryRepository.findByIdOrThrow(deliveryId)
    const units = { deliveryUnits, heldUnits, boxUnits: RIDER_BOX_UNITS, totalUnits: heldUnits + deliveryUnits }
    const overEvent: DeliveryBoxOverCapacityConfirmedEvent = {
      deliveryId,
      type: EnumDeliveryEventType.BOX_OVER_CAPACITY_CONFIRMED,
      actor: EnumEventActor.ADMIN,
      source: EnumDeliveryEventSource.OPENCOURIER,
      courierId,
      ...(admin
        ? eventText('BOX_OVER_CAPACITY_CONFIRMED', { admin: adminLabel(admin), ...units })
        : eventText('BOX_OVER_CAPACITY_CONFIRMED_UNNAMED', units)),
    }
    await this.deliveryEventService.recordBoxEvent(overEvent, current.status)
  }

  // Unwinds a reassignment attempt that did not happen: removes the award row, and takes back the
  // skip list entry this attempt wrote (its claim, spec 0060), since the dropped courier never
  // actually lost the delivery. Null when there is no entry of ours to take back.
  // Deliberately never throws: the caller's own error is the one the admin should see, and a
  // failed cleanup must not hide it. Each failed cleanup is logged under its own stage so the
  // leftover is findable.
  // Omit constructs a type with all properties of ReassignmentAwardLogContext except
  // compensationId and stage.
  private async rollbackReassignmentAward(
    compensationId: string,
    stage: ReassignmentFailureStage,
    logContext: Omit<ReassignmentAwardLogContext, 'compensationId' | 'stage'>,
    claim: SkipListClaim | null
  ): Promise<void> {
    this.logger.error(formatReassignmentAwardFailure({ ...logContext, compensationId, stage }))

    try {
      await this.courierCompensationRepository.deleteById(compensationId)
    } catch (deleteError) {
      this.logger.error(
        formatReassignmentAwardFailure({ ...logContext, compensationId, stage: 'AWARD_ROLLBACK_FAILED' }),
        describeErrorForLog(deleteError).stack
      )
    }

    if (claim === null) return

    try {
      await takeBackSkipListEntry(this.cacheService, logContext.deliveryId, claim)
    } catch (cacheError) {
      this.logger.error(
        formatReassignmentAwardFailure({
          ...logContext,
          compensationId,
          stage: 'REJECTED_LIST_ROLLBACK_FAILED',
        }),
        describeErrorForLog(cacheError).stack
      )
    }
  }

  // Spec 0058: an admin withdraws the open offer they saw on the delivery page (`courierId` and `offeredAt`, which may
  // be null for an old untimed offer). DeliveryEventService ends it and records it; this names the admin and returns
  // the delivery as it is now. An empty reason (after trimming) counts as none.
  // Spec 0069 (AC-4): `setRiderOffline` also sets the rider Offline, for a phone that seems dead. In this order: the held
  // job check (409 RIDER_HAS_JOB, nothing written), the withdraw's write, Offline, then matching, so the rider is never
  // offered anything in between. An Offline step that fails after the withdraw landed never fails the request: it answers
  // riderSetOffline false. A rider already Offline gets no second status change.
  async withdrawOffer(
    deliveryId: string,
    input: { courierId: string; offeredAt: Date | null; reason?: string | null; setRiderOffline?: boolean },
    admin: AdminRef
  ) {
    const trimmed = input.reason?.trim() ?? ''
    const note = trimmed.length > 0 ? trimmed : null
    // The held job check runs inside the act, after its 404 and open offer checks and before its write (agy review).
    const refuseIfRiderHasJob = input.setRiderOffline
      ? async () => {
          if (await this.courierRepository.riderHasJob(input.courierId, deliveryId)) {
            throw new ConflictException(RIDER_HAS_JOB_SENTENCE)
          }
        }
      : undefined
    let riderSetOffline = false
    const setOfflineBeforeMatching = input.setRiderOffline
      ? async () => {
          try {
            riderSetOffline = await this.setRiderOfflineByAdmin(input.courierId, admin)
          } catch (error) {
            this.logger.error(
              `The offer of ${deliveryId} was withdrawn, but courier ${input.courierId} could not be set Offline: ${errorSummaryForLog(error)}`
            )
          }
        }
      : undefined
    await this.deliveryEventService.withdrawOfferAsAdmin({
      deliveryId,
      courierId: input.courierId,
      offeredAt: input.offeredAt,
      admin: adminLabel(admin),
      note,
      beforeWrite: refuseIfRiderHasJob,
      beforeMatching: setOfflineBeforeMatching,
    })
    return { delivery: await this.getByIdOrThrow(deliveryId), riderSetOffline }
  }

  // Spec 0069 (AC-4): the admin's existing Offline path, as finishForRider uses it (the record with cause ADMIN, the
  // rider's phone told, any open offer to them ended, the stored position erased). Run for an already Offline rider too
  // (agy review): changeStatus writes no second record then, but the open offers still end and the position still goes.
  // True when the rider is Offline afterwards; false only when there is no such rider.
  private async setRiderOfflineByAdmin(courierId: string, admin: AdminRef): Promise<boolean> {
    const courier = await this.courierRepository.findById(courierId)
    if (!courier) return false
    const changed = await this.courierRepository.changeStatus(
      courierId,
      EnumCourierStatus.OFFLINE,
      EnumCourierStatusChangeCause.ADMIN,
      admin.id
    )
    await this.courierStatusNoticeService?.afterChange(courierId, EnumCourierStatus.OFFLINE, EnumCourierStatusChangeCause.ADMIN, changed)
    await this.deliveryEventService.handleCourierStatusChanged(courierId, EnumCourierStatus.OFFLINE)
    return true
  }

  // Spec 0069 (AC-4): whether the rider a delivery is offered to holds a job now; null when nobody is offered it.
  async offeredRiderHasJob(delivery: { matchedCourierId: string | null; courierId: string | null }): Promise<boolean | null> {
    if (!delivery.matchedCourierId || delivery.courierId) return null
    return this.courierRepository.riderHasJob(delivery.matchedCourierId)
  }

  // Spec 0055: an admin marks a picked up delivery delivered for a rider whose phone died, so the rider is paid
  // through the ordinary drop off, exactly as if they had swiped it themselves. Every check runs before anything is
  // written; the rider is set Offline (if asked) before the drop off, so the matching run a drop off starts does not
  // offer them the next delivery.
  async finishForRider(
    deliveryId: string,
    input: { reason: string; deliveredAt: Date; setRiderOffline?: boolean },
    admin: AdminRef
  ) {
    const delivery = await this.deliveryRepository.findByIdOrThrow(deliveryId)
    // AC-6: only after pickup, and only with a rider to pay.
    if (!DELIVERY_PICKED_UP_STATUSES.includes(delivery.status)) {
      throw new ConflictException(FINISH_NOT_AFTER_PICKUP_MESSAGE)
    }
    const courierId = delivery.courierId
    if (!courierId) {
      throw new ConflictException(FINISH_NO_RIDER_MESSAGE)
    }
    // AC-5: not before the rider's last recorded step, and not more than a minute ahead of the server's clock.
    const floor = (await this.deliveryEventService.latestJobStepOccurredAt(deliveryId)) ?? delivery.createdAt
    const latest = Date.now() + 60_000
    // Review fix (decision 182.6): a time that does not parse is refused too (NaN compares false both ways).
    const at = input.deliveredAt.getTime()
    if (Number.isNaN(at) || at < floor.getTime() || at > latest) {
      throw new BadRequestException(FINISH_TIME_OUT_OF_RANGE_MESSAGE)
    }

    // AC-8: the admin's existing Offline path (as courier-account.service.ts does), which ends any open offer to them.
    let riderSetOffline = false
    if (input.setRiderOffline) {
      const changed = await this.courierRepository.changeStatus(
        courierId,
        EnumCourierStatus.OFFLINE,
        EnumCourierStatusChangeCause.ADMIN,
        admin.id
      )
      riderSetOffline = true
      // Spec 0066 (AC-6): the rider's phone stops tracking at once, even asleep.
      await this.courierStatusNoticeService?.afterChange(courierId, EnumCourierStatus.OFFLINE, EnumCourierStatusChangeCause.ADMIN, changed)
      await this.deliveryEventService.handleCourierStatusChanged(courierId, EnumCourierStatus.OFFLINE)
    }

    // AC-2: one ordinary drop off, the admin's, at the time the rider says they delivered it. The reason is the
    // admin's own words (`note`, never translated).
    const params = { admin: adminLabel(admin), note: input.reason }
    const droppedOffEvent: DeliveryDroppedOffEvent = {
      deliveryId,
      type: EnumDeliveryEventType.DROPPED_OFF,
      actor: EnumEventActor.ADMIN,
      source: EnumDeliveryEventSource.OPENCOURIER,
      occurredAt: input.deliveredAt,
      ...eventText('DROPPED_OFF_BY_ADMIN', params),
      deliveredData: {},
    }
    await this.deliveryEventService.processDeliveryEvent(droppedOffEvent)

    // AC-7: processDeliveryEvent answers nothing, so read back whether this finish is the one that landed.
    if (!(await this.deliveryEventService.adminFinishLanded(deliveryId, input.deliveredAt, params))) {
      // agy GA review: a write that broke is not "already moved on". It is logged by id and answers 500, so dispatch
      // knows the rider may be unpaid and someone looks at it; only a lost race answers 409.
      if (await this.deliveryEventService.adminFinishBroke(deliveryId, delivery.status)) {
        this.logger.error(`An admin's finish for delivery ${deliveryId} did not land and nothing else moved it`)
        throw new InternalServerErrorException(FINISH_FAILED_MESSAGE)
      }
      throw new FinishAlreadyMovedException(riderSetOffline)
    }
    if (riderSetOffline) {
      // AC-8: the rider holds nothing now, so their stored position goes (value 5, spec 0038).
      try {
        await this.courierRepository.clearLocationIfOfflineAndFree(courierId)
      } catch (error) {
        this.logger.error(`Could not erase the position of courier ${courierId}: ${errorSummaryForLog(error)}`)
      }
    }
    // AC-10: the rider's phone is told; never fails the route.
    await this.deliveryEventService.notifyJobFinishedByDispatch(
      deliveryId,
      courierId,
      input.deliveredAt,
      riderSetOffline
    )
    return this.getByIdOrThrow(deliveryId)
  }

  // Spec 0081: an admin records what happened to food cancelled after pickup, for a rider who can't. Returned pays the
  // trip back through settleReturnTrip, the same code as the rider's own answer, once per delivery. `replaces` is sent
  // only to correct a Not returned to Returned; nothing turns Returned into anything else.
  async recordFoodOutcomeForRider(
    deliveryId: string,
    input: { outcome: EnumFoodOutcome; note: string; happenedAt?: Date; replaces?: 'NOT_RETURNED' },
    admin: AdminRef
  ): Promise<DeliveryEntity> {
    const { outcome, note, happenedAt, replaces } = input
    // AC-10: mistakes only another client can make, so these sentences carry no code.
    if (replaces && outcome === EnumFoodOutcome.NOT_RETURNED) {
      throw new BadRequestException('Only a correction to RETURNED can be sent with replaces')
    }
    if (replaces && happenedAt) {
      throw new BadRequestException('happenedAt cannot be sent with a correction')
    }
    if (outcome === EnumFoodOutcome.NOT_RETURNED && happenedAt) {
      throw new BadRequestException('happenedAt cannot be sent with NOT_RETURNED')
    }
    if (outcome === EnumFoodOutcome.RETURNED && !replaces && !happenedAt) {
      throw new BadRequestException('happenedAt is required with RETURNED')
    }

    const delivery = await this.deliveryRepository.findByIdOrThrow(deliveryId)
    const { courierId, cancelledAt } = this.cancelledFoodOrRefuse(delivery, replaces)
    const now = new Date()
    const occurredAt = await this.foodOutcomeOccurredAt(deliveryId, cancelledAt, now, happenedAt, replaces)

    const base = {
      deliveryId,
      courierId,
      actor: EnumEventActor.ADMIN,
      source: EnumDeliveryEventSource.OPENCOURIER,
      occurredAt,
    }
    const params = { admin: adminLabel(admin), note }
    // Two separate objects, because each event type has its own interface.
    const returned: DeliveryFoodReturnedEvent = {
      ...base,
      type: EnumDeliveryEventType.FOOD_RETURNED,
      ...eventText('FOOD_RETURNED_BY_ADMIN', params),
    }
    const notReturned: DeliveryFoodNotReturnedEvent = {
      ...base,
      type: EnumDeliveryEventType.FOOD_NOT_RETURNED,
      ...eventText('FOOD_NOT_RETURNED_BY_ADMIN', params),
    }
    // AC-2, AC-8: the outcome and its event commit together, and only over the answer the admin saw.
    // AC-3: foodOutcomeAt is now, never the typed time, because the sweep that retries a failed payout counts from it.
    const written = await this.deliveryEventService.writeWithEvent(
      deliveryId,
      { courierId, foodOutcome: replaces ?? null },
      { foodOutcome: outcome, foodOutcomeAt: now },
      outcome === EnumFoodOutcome.RETURNED ? returned : notReturned,
      unchangedStatusOutcome(delivery.status)
    )
    if (!written) {
      // Someone answered between the read and the write: say what, from a fresh read.
      this.cancelledFoodOrRefuse(await this.deliveryRepository.findByIdOrThrow(deliveryId), replaces)
      throw new ConflictException(FOOD_ALREADY_RECORDED_MESSAGE)
    }

    // AC-4: never throws; the sweep completes a payout that failed.
    if (outcome === EnumFoodOutcome.RETURNED) {
      await this.deliveryEventService.settleReturnTrip(deliveryId)
    }
    // AC-13: the rider's phone is told; never fails the route.
    await this.deliveryEventService.notifyFoodOutcomeByDispatch(deliveryId, courierId, outcome)
    return this.getByIdOrThrow(deliveryId)
  }

  // Spec 0081 (AC-1, AC-8, AC-10): throws the refusal that fits this delivery, or answers its rider and when it was
  // cancelled. The status is not read: a cancelled delivery may have become FAILED since.
  private cancelledFoodOrRefuse(
    delivery: DeliveryEntity,
    replaces?: 'NOT_RETURNED'
  ): { courierId: string; cancelledAt: Date } {
    const { courierId, cancelledAt, cancelledFromStatus, foodOutcome } = delivery
    if (!cancelledAt || !cancelledFromStatus || !DELIVERY_PICKED_UP_STATUSES.includes(cancelledFromStatus)) {
      throw new ConflictException(FOOD_NOT_AFTER_PICKUP_MESSAGE)
    }
    if (!courierId) {
      throw new ConflictException(FOOD_NO_RIDER_MESSAGE)
    }
    if (replaces && !foodOutcome) {
      throw new ConflictException(FOOD_NOTHING_TO_CORRECT_MESSAGE)
    }
    if (foodOutcome !== (replaces ?? null)) {
      throw new ConflictException(FOOD_ALREADY_RECORDED_MESSAGE)
    }
    return { courierId, cancelledAt }
  }

  // Spec 0081 (AC-5 to AC-7): the time the food event is stamped with, which ends the job in the rider's time worked.
  private async foodOutcomeOccurredAt(
    deliveryId: string,
    cancelledAt: Date,
    now: Date,
    happenedAt?: Date,
    replaces?: 'NOT_RETURNED'
  ): Promise<Date> {
    // AC-7: the first answer's event already ended the job, so a correction is stamped with now. If that event was
    // never saved, the correction ends the job itself, at the cancellation, not days late.
    if (replaces && (await this.deliveryEventService.hasFoodOutcomeEvent(deliveryId))) return now

    const cancellation = (await this.deliveryEventService.cancellationOccurredAt(deliveryId)) ?? cancelledAt
    // AC-6: no time is taken for Not returned: the job ends at the cancellation.
    if (!happenedAt) return cancellation

    // AC-5: from the cancellation's own minute (the typed time has no seconds) to 24 hours after its exact time, and
    // not more than a minute ahead of the server's clock. A time that does not parse is NaN, refused by its own check.
    const at = happenedAt.getTime()
    const cancelled = cancellation.getTime()
    const earliest = Math.floor(cancelled / ONE_MINUTE_MS) * ONE_MINUTE_MS
    const latest = Math.min(cancelled + FOOD_RETURN_LIMIT_MS, now.getTime() + ONE_MINUTE_MS)
    if (Number.isNaN(at) || at < earliest || at > latest) {
      throw new BadRequestException(FOOD_TIME_OUT_OF_RANGE_MESSAGE)
    }
    // The food never comes back before the order was cancelled.
    return at < cancelled ? cancellation : happenedAt
  }

  // Row 254: a step only a rider takes (DISPATCHED, PICKED_UP) is refused with a coded 400 while no rider holds the
  // delivery. The state machine allows DISPATCHED from ASSIGNING_COURIER (an offered order has no rider yet), and its side
  // effect then failed on the missing rider: the admin route answered 200 with nothing moved and a failed row on the
  // trail. Refusing here records nothing and tells the admin why. A rider's own taps use other routes and are not touched.
  private async refuseStepWithoutRider(deliveryId: string): Promise<void> {
    const delivery = await this.getByIdOrThrow(deliveryId)
    if (!delivery.courierId) throw new BadRequestException(ADMIN_STEP_NEEDS_RIDER_MESSAGE)
  }

  // `admin`: who submitted it, named on a box over capacity record (spec 0043, AC-6).
  async submitDeliveryEvent(event: ISubmitDeliveryEvent, message?: string, admin?: AdminRef) {
    const actor = EnumEventActor.ADMIN
    // Spec 0054 (cross check 5): an admin's own words go on the record untranslated, as a note.
    const adminNote = message ? eventText('ADMIN_NOTE', { note: message }) : {}

    // Who cancelled belongs only to a cancellation (spec 0015): anywhere else it is a mistake.
    if (event.cancelledBy !== undefined && event.eventType !== EnumDeliveryEventType.CANCELED) {
      throw new BadRequestException('cancelledBy can only be sent with eventType CANCELED')
    }
    // Row 253: so is the admin's written reason. An empty one (only spaces, trimmed away) counts as none.
    const reason = event.reason ? event.reason : undefined
    if (reason !== undefined && event.eventType !== EnumDeliveryEventType.CANCELED) {
      throw new BadRequestException(ADMIN_REASON_ONLY_ON_CANCEL_MESSAGE)
    }

    switch (event.eventType) {
      case EnumDeliveryEventType.REASSIGNED:
        throw new BadRequestException('Use POST /api/admin/v1/deliveries/:id/reassign to reassign a delivery')
      case EnumDeliveryEventType.CONFIRMED:
        const confirmedEvent: DeliveryConfirmedEvent = {
          deliveryId: event.deliveryId,
          type: EnumDeliveryEventType.CONFIRMED,
          actor,
          source: EnumDeliveryEventSource.OPENCOURIER,
          ...adminNote,
        }
        await this.deliveryEventService.processDeliveryEvent(confirmedEvent)
        break
      case EnumDeliveryEventType.ACCEPTED: {
        if (!event.courierId) {
          throw new BadRequestException('courierId is required when submitting ACCEPTED to assign a courier')
        }
        // An admin gives nothing to a rider in an active SOS (spec 0022, AC-7), whether it is a new
        // hand offer or accepting the offer already out to them on their behalf.
        await this.deliveryEventService.refuseIfCourierDeactivated(event.courierId)
        // Row 219: nor to an Offline rider, who would not see it.
        await this.deliveryEventService.refuseIfCourierOffline(event.courierId)
        await this.deliveryEventService.refuseIfCourierInSos(event.courierId)
        const delivery = await this.getByIdOrThrow(event.deliveryId)
        if (
          delivery.status === EnumDeliveryStatus.ASSIGNING_COURIER &&
          delivery.matchedCourierId === event.courierId
        ) {
          // Spec 0048 (decision 80.5): this order alone, even when it is one of a pair offered together.
          // Row 334: recorded as this admin's act, not as the rider's tap. Without an admin to name it is refused, never
          // recorded as anybody's; the route always sends one.
          if (!admin) throw new BadRequestException('An admin is required to accept an offer for a rider')
          await this.acceptDelivery(event.deliveryId, event.courierId, false, admin)
        } else {
          // Spec 0043 (AC-6, cross check 1): a hand offer that would put the rider past a full box
          // answers 409 with the numbers, unless the admin confirmed it. Accepting the offer already
          // out to the rider (above) adds nothing to their box: an open offer is already counted.
          // The check before the write answers at once; the write itself checks again under a lock on
          // the rider (review fix), and its numbers are the ones recorded.
          // Spec 0046 (AC-4): a second leg of one order to the same rider is refused first, confirm or not.
          await this.deliveryEventService.refuseIfCourierHoldsSiblingLeg(event.courierId, event.deliveryId)
          // Spec 0048 (cross check 10): a third delivery is refused before the box question, since no confirm passes it.
          await this.deliveryEventService.refuseIfCourierHoldsTwo(event.courierId, event.deliveryId)
          await this.refuseBoxOverCapacityUnlessConfirmed(event.courierId, delivery.boxUnits, event.confirmOverCapacity)
          const atWrite = await this.deliveryEventService.offerDeliveryToCourierAsAdmin(
            event.deliveryId,
            event.courierId,
            message,
            event.confirmOverCapacity === true,
            admin?.id ?? null
          )
          if (wouldOverfillBox(atWrite.heldUnits, atWrite.deliveryUnits)) {
            await this.recordBoxOverCapacityConfirmed(
              event.deliveryId,
              event.courierId,
              atWrite.heldUnits,
              atWrite.deliveryUnits,
              admin
            )
          }
        }
        break
      }
      case EnumDeliveryEventType.DISPATCHED:
        // Row 254: refused before anything is recorded when no rider holds the delivery (see refuseStepWithoutRider).
        await this.refuseStepWithoutRider(event.deliveryId)
        const dispatchedEvent: DeliveryDispatchedEvent = {
          deliveryId: event.deliveryId,
          type: EnumDeliveryEventType.DISPATCHED,
          actor,
          ...adminNote,
          source: EnumDeliveryEventSource.OPENCOURIER,
        }
        await this.deliveryEventService.processDeliveryEvent(dispatchedEvent)
        break
      // Spec 0056 (AC-2): a decline is the rider's answer, so the admin route refuses it before anything is
      // recorded (no failed row, no matching). Keep this case: without it REJECTED falls to the default branch, which answers
      // 200 and does nothing, the silent success this spec removes. A rider's own decline is another path.
      case EnumDeliveryEventType.REJECTED:
        throw new BadRequestException(ADMIN_REJECTED_REFUSED_MESSAGE)
      case EnumDeliveryEventType.PICKED_UP:
        await this.refuseStepWithoutRider(event.deliveryId)
        const pickedUpEvent: DeliveryPickedUpEvent = {
          deliveryId: event.deliveryId,
          type: EnumDeliveryEventType.PICKED_UP,
          actor,
          ...adminNote,
          source: EnumDeliveryEventSource.OPENCOURIER,
        }
        await this.deliveryEventService.processDeliveryEvent(pickedUpEvent)
        break
      case EnumDeliveryEventType.CANCELED: {
        // An admin acting on the co-op's own decision unless they say the restaurant or customer asked.
        const cancelledBy = event.cancelledBy ?? EnumCancelledBy.COOP
        const canceledEvent: DeliveryCanceledEvent = {
          deliveryId: event.deliveryId,
          type: EnumDeliveryEventType.CANCELED,
          actor,
          source: EnumDeliveryEventSource.OPENCOURIER,
          cancelledBy,
          // Row 253: the admin's reason rides on the cancel's own record (the trail), as a reassign's note does. Before
          // this the reason was never sent, and the admin note this route builds was left off a cancel.
          ...(reason
            ? eventText('CANCELED_BY_ADMIN_WITH_NOTE', { cancelledBy, note: reason })
            : eventText('CANCELED_BY_ADMIN', { cancelledBy })),
        }
        await this.deliveryEventService.processDeliveryEvent(canceledEvent)
        break
      }
      // Spec 0055 (AC-6): an admin finishes a delivery only through its own route, with a reason and a time.
      case EnumDeliveryEventType.DROPPED_OFF:
        throw new BadRequestException('Use POST /api/admin/v1/deliveries/:id/finish-for-rider to finish a delivery')
      // Spec 0081 (AC-10): the food's outcome has its own route too, with a note and, for Returned, a time.
      case EnumDeliveryEventType.FOOD_RETURNED:
      case EnumDeliveryEventType.FOOD_NOT_RETURNED:
        throw new BadRequestException(
          'Use POST /api/admin/v1/deliveries/:id/food-outcome to record what happened to the food'
        )
      // Spec 0110: each has its own route, with a reason. Without these cases they would answer 200 and do nothing.
      case EnumDeliveryEventType.CANCELLATION_CORRECTED:
      case EnumDeliveryEventType.PARTNER_CHARGE_WAIVED:
      case EnumDeliveryEventType.PARTNER_CHARGE_PUT_BACK:
        throw new BadRequestException(
          'Use deliveries/:id/cancellation-correction, or partner-charges/:id/waive and put-back, under /api/admin/v1'
        )
      // Row 411: Failed pays the rider nothing, so an admin ends an order with a cancel, which does (settleCancellation).
      // Refused before anything is recorded. Keep this case: without it FAILED falls to the default branch, which answers
      // 200 and does nothing. Orders already Failed are untouched.
      case EnumDeliveryEventType.FAILED:
        throw new BadRequestException(
          'A delivery cannot be set to Failed. Cancel it instead (eventType CANCELED), so the rider who holds it is paid'
        )
      default:
        this.logger.log('Unknown status')
        break
    }

    return this.getByIdOrThrow(event.deliveryId)
  }
}

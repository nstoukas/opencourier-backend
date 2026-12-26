import { BadRequestException, ConflictException, Injectable } from '@nestjs/common'
import { eventText } from 'src/domains/delivery-event/event-text'
import {
  EnumCancelledBy,
  EnumCourierCompensationReason,
  EnumDeliveryEventSource,
  EnumDeliveryEventType,
  EnumEventActor,
  EnumFoodOutcome,
} from '@prisma/types'
import { DeliveryRepository } from 'src/persistence/repositories/delivery.repository'
import { DeliveryEventRepository } from 'src/persistence/repositories/delivery-event.repository'
import { CourierCompensationRepository } from 'src/persistence/repositories/courier-compensation.repository'
import { TakenAwayJobCourierDto } from './dtos/taken-away-job.courier.dto'
import { DeliveryEventService, unchangedStatusOutcome } from 'src/services/delivery-event/delivery-event.service'
import {
  DELIVERY_ONGOING_STATUSES,
  DELIVERY_PICKED_UP_STATUSES,
  DeliveryFoodNotReturnedEvent,
  DeliveryFoodReturnedEvent,
} from 'src/shared-types'
import { cancellationLeftOutSupplement } from 'src/domains/delivery-quote/rider-pay'
import { streetLine } from 'src/domains/location/street-line'
import { DeliveryNotFoundException } from 'src/errors'
import { CancelledJobCourierDto } from './dtos/cancelled-job.courier.dto'
import { FoodOutcomeCourierInput } from './queries/food-outcome.courier.input'
import { withoutUnstorable } from 'src/utils/storableText'

const ONE_DAY_MS = 24 * 60 * 60 * 1000

// Spec 0015: what a rider sees and does after a job they held was cancelled.
@Injectable()
export class CancelledJobsCourierService {
  constructor(
    private readonly deliveryRepository: DeliveryRepository,
    private readonly deliveryEventService: DeliveryEventService,
    // Spec 0070: the acts that took a job away, and their payouts.
    private readonly deliveryEventRepository: DeliveryEventRepository,
    private readonly courierCompensationRepository: CourierCompensationRepository
  ) {}

  // Spec 0070 (AC-1, AC-2, AC-6, AC-7): this rider's jobs taken away in the last 24 hours (a Reassign, or a dispatch
  // stop's return), newest first, with what they were paid: the payout row as paid, or null when there is none.
  async getMyTakenAwayJobs(courierId: string, now: Date = new Date()): Promise<TakenAwayJobCourierDto[]> {
    const acts = await this.deliveryEventRepository.findTakenAwayFromCourier(
      courierId,
      new Date(now.getTime() - ONE_DAY_MS)
    )
    const awardIds: string[] = []
    const stopReturnIds: string[] = []
    for (const act of acts) {
      if (act.type === EnumDeliveryEventType.REASSIGNED) {
        const awardId = (act.messageParams as { awardId?: unknown } | null)?.awardId
        if (typeof awardId === 'string') awardIds.push(awardId)
      } else {
        stopReturnIds.push(act.id)
      }
    }
    const payouts = await this.courierCompensationRepository.findTakenAwayPayouts(courierId, awardIds, stopReturnIds)
    return acts.map((act) => {
      const reassigned = act.type === EnumDeliveryEventType.REASSIGNED
      const awardId = reassigned ? (act.messageParams as { awardId?: unknown } | null)?.awardId : undefined
      const payout = reassigned
        ? payouts.find((row) => row.id === awardId)
        : payouts.find((row) => row.stopReturnOf === act.id)
      return new TakenAwayJobCourierDto({
        id: act.id,
        deliveryId: act.deliveryId,
        orderReference: act.delivery.orderReference,
        restaurantName: act.delivery.pickupBusinessName || act.delivery.pickupName,
        kind: reassigned ? 'REASSIGNED' : 'DISPATCH_STOP',
        takenAt: act.occurredAt,
        pickedUp: act.oldStatus !== null && DELIVERY_PICKED_UP_STATUSES.includes(act.oldStatus),
        payAmount: payout ? payout.amount : null,
        currencyCode: act.delivery.currencyCode,
      })
    })
  }

  // This rider's jobs cancelled in the last 24 hours after they accepted them (AC-7, AC-12).
  async getMyCancelledJobs(courierId: string, now: Date = new Date()): Promise<CancelledJobCourierDto[]> {
    const rows = await this.deliveryRepository.findCancelledJobsForCourier(
      courierId,
      new Date(now.getTime() - ONE_DAY_MS),
      DELIVERY_ONGOING_STATUSES
    )
    return rows.map((row) => this.toDto(row))
  }

  // Records what happened to the food, once, by the rider who held the job (AC-8). The write is conditional (only while
  // no outcome exists), so two taps or two phones cannot both record one. The event's time ends the job in the rider's
  // time worked (spec 0106, AC-7): Returned ends it at the tap, Not returned at the cancellation.
  async recordFoodOutcome(
    deliveryId: string,
    courierId: string,
    input: FoodOutcomeCourierInput
  ): Promise<CancelledJobCourierDto> {
    // Cleaned, not refused (spec 0106, AC-9): a note the database can't keep would fail on every tap.
    const note = withoutUnstorable(input.note ?? '').trim()
    if (input.outcome === EnumFoodOutcome.NOT_RETURNED && note === '') {
      throw new BadRequestException('Say what happened to the food when it was not returned.')
    }

    const delivery = await this.deliveryRepository.findById(deliveryId)
    if (!delivery || delivery.courierId !== courierId) {
      throw new DeliveryNotFoundException('Delivery not found')
    }
    if (!delivery.cancelledAt) {
      throw new ConflictException('This job is not cancelled.')
    }
    // The rider had the food when the job was cancelled: it goes back, and the outcome is asked for.
    if (!delivery.cancelledFromStatus || !DELIVERY_PICKED_UP_STATUSES.includes(delivery.cancelledFromStatus)) {
      throw new ConflictException('Nothing to return: this job was cancelled before pickup.')
    }

    const base = {
      deliveryId,
      actor: EnumEventActor.COURIER,
      source: EnumDeliveryEventSource.OPENCOURIER,
      courierId,
    }
    // The rider's own words, if any, untranslated (spec 0054, cross check 5).
    const ownWords = note === '' ? {} : eventText('RIDER_NOTE', { note })
    // Each event type has its own interface, so the two are written out apart.
    const event: DeliveryFoodReturnedEvent | DeliveryFoodNotReturnedEvent =
      input.outcome === EnumFoodOutcome.RETURNED
        ? { ...base, type: EnumDeliveryEventType.FOOD_RETURNED, ...eventText('FOOD_RETURNED', {}), ...ownWords }
        : {
            ...base,
            type: EnumDeliveryEventType.FOOD_NOT_RETURNED,
            ...ownWords,
            // Decision 329.1: with no trip back the work ended at the cancellation, however late the rider answers.
            // The time dispatch's route uses too (spec 0081, AC-6): the CANCELED event's, or the delivery's own when
            // that event was never saved.
            occurredAt: (await this.deliveryEventService.cancellationOccurredAt(deliveryId)) ?? delivery.cancelledAt,
          }
    // Spec 0106 (AC-1, AC-2): the answer and its event commit together or not at all, so an answer that pays is always on
    // the record. A failure goes on to the rider, who taps again.
    const written = await this.deliveryEventService.writeWithEvent(
      deliveryId,
      { courierId, foodOutcome: null },
      { foodOutcome: input.outcome, foodOutcomeAt: new Date() },
      event,
      unchangedStatusOutcome(delivery.status)
    )
    if (!written) {
      throw new ConflictException('The food outcome is already recorded.')
    }

    // Spec 0035 (AC-16): food brought back pays the trip. Never throws; the sweep completes a miss.
    if (input.outcome === EnumFoodOutcome.RETURNED) {
      await this.deliveryEventService.settleReturnTrip(deliveryId)
    }

    // Read without the 24 hour window: an outcome recorded for an older job is saved all the same,
    // and the answer says so (row 32 review: it answered 404 after saving). This one job by its id,
    // not a search of the newest 20 (agy review).
    const [row] = await this.deliveryRepository.findCancelledJobsForCourier(
      courierId,
      new Date(0),
      DELIVERY_ONGOING_STATUSES,
      deliveryId
    )
    if (!row) {
      throw new DeliveryNotFoundException('Delivery not found')
    }
    return this.toDto(row)
  }

  private toDto(row: Awaited<ReturnType<DeliveryRepository['findCancelledJobsForCourier']>>[number]) {
    const location = row.pickupLocation
    // `||`, not `??`: a stored formattedAddress can be an empty text, which must fall back too.
    const address =
      location?.formattedAddress ||
      [location && streetLine(location), location?.city, location?.state].filter(Boolean).join(', ')
    const pickedUp = row.cancelledFromStatus !== null && DELIVERY_PICKED_UP_STATUSES.includes(row.cancelledFromStatus)
    const award = row.courierCompensations.find((pay) => pay.reason === EnumCourierCompensationReason.CANCELLATION)
    const left = row.splitRequests[0]
    const splitWait = left && row.courierCompensations.find((pay) => pay.splitWaitOf === left.id)
    return new CancelledJobCourierDto({
      id: row.id,
      orderReference: row.orderReference,
      pickupName: row.pickupName,
      pickupBusinessName: row.pickupBusinessName,
      pickupAddress: address,
      pickupPoint: pickedUp && location ? { latitude: location.latitude, longitude: location.longitude } : null,
      pickupPhoneNumber: row.pickupPhoneNumber,
      cancelledBy: row.cancelledBy ?? EnumCancelledBy.COOP,
      // The query only returns rows with cancelledAt set.
      cancelledAt: row.cancelledAt as Date,
      pickedUp,
      // Null tells the app the pay is still being written. An unpaid removal never gets a row, so it is 0.
      payAmount: award?.amount ?? (row.removalRequests.length > 0 ? 0 : null),
      currencyCode: row.currencyCode,
      foodOutcome: row.foodOutcome,
      leftSplit: left !== undefined,
      // A stamp still there means the wait's pay is not written yet.
      splitWaitPayAmount: splitWait ? splitWait.amount : left?.waitOwedAt ? null : 0,
      payWithoutWeather: cancellationLeftOutSupplement(award?.amount ?? 0, row.delivery.weatherFee, row.deliveryEvent),
    })
  }
}

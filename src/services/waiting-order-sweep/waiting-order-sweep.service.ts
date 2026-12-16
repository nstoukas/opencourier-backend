import { Injectable, Logger, OnModuleInit } from '@nestjs/common'
import { BullMQService } from 'src/integrations/bullMQ/bullMQ.service'
import { TaskBusService } from 'src/services/taskBus/taskBus.service'
import { DeliveryEventService, noCourierRetryJobIdPrefix } from 'src/services/delivery-event/delivery-event.service'
import { DeliveryRepository } from 'src/persistence/repositories/delivery.repository'
import { DeliveryEventRepository } from 'src/persistence/repositories/delivery-event.repository'
import { DispatchStopRepository } from 'src/persistence/repositories/dispatch-stop.repository'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { LivePositionEraserService } from 'src/domains/privacy/live-position-eraser.service'
import { errorSummaryForLog } from 'src/utils/errorForLog'

// Spec 0061. Every minute, catches an order whose timer was lost: one that waits for a rider with no retry
// timer left in the queue (part 2), and an offer whose expiry timer never ran (part 1). With Redis down a
// timer cannot be written, and a rider's answer no longer waits for it, so this is what finds those
// orders once Redis is back. It runs on the queue too, so during an outage it does not run, and catches up
// after. It only calls the paths a timer would have called; while every timer is in place it does nothing.
export const WAITING_ORDER_SWEEP_JOB = 'waiting-order-sweep'
const EVERY_MINUTE = '* * * * *'
// AC-5: an offer is ended here only this long after its deadline, so its own expiry job (due at the
// deadline) always goes first while the queue works.
export const LATE_OFFER_GRACE_MS = 60 * 1000
// AC-4, AC-5: at most this many orders per part and run. The sweep shares the worker with the expiry jobs,
// so a long outage is caught up over a few minutes rather than in one long run.
export const WAITING_ORDER_SWEEP_CAP = 50

@Injectable()
export class WaitingOrderSweepService implements OnModuleInit {
  private readonly logger = new Logger(WaitingOrderSweepService.name)

  constructor(
    private readonly deliveryRepository: DeliveryRepository,
    private readonly deliveryEventRepository: DeliveryEventRepository,
    private readonly dispatchStopRepository: DispatchStopRepository,
    private readonly deliveryEventService: DeliveryEventService,
    private readonly configDomainService: ConfigDomainService,
    private readonly bullMQService: BullMQService,
    private readonly taskBusService: TaskBusService,
    private readonly livePositionEraserService: LivePositionEraserService
  ) {
    this.taskBusService.registerTaskHandler(WAITING_ORDER_SWEEP_JOB, async () => {
      await this.sweep(new Date())
    })
  }

  // Not awaited: with Redis down, startup must not wait for it.
  onModuleInit(): void {
    void this.schedule()
  }

  async schedule(): Promise<void> {
    try {
      await this.bullMQService.addRepeatableJob(WAITING_ORDER_SWEEP_JOB, {}, EVERY_MINUTE)
    } catch (error) {
      this.logger.error(`Could not schedule the waiting order sweep: ${errorSummaryForLog(error)}`)
    }
  }

  // Late offers first: ending one matches its order again at once, through the expiry's own path.
  async sweep(now: Date): Promise<void> {
    const lateOffers = await this.endLateOffers(now)
    const waiting = await this.offerOrdersWithoutTimer(now)
    // AC-7: the counts each run, and nothing about a customer.
    this.logger.log(`Waiting order sweep: late offers ${lateOffers}, orders with no retry timer ${waiting}`)
    // Spec 0078 (AC-10): nothing to do with orders, only here because this already runs every minute. Last, so it never
    // holds up an offer, and it never throws.
    await this.livePositionEraserService.eraseStale()
  }

  // Part 1 (AC-5): every open offer more than a minute past its deadline is ended through the expiry job's own
  // handler, with the stored offer time, so it writes exactly what the lost job would have: OFFER_EXPIRED,
  // the skip list entry, the rider told, matching again. The deadline is the stored one, whatever the
  // offer expiry switch says now. Runs during a dispatch stop too: an offer out then still has to end.
  // Returns how many late offers it found (the logged count), or a word when it could not read.
  private async endLateOffers(now: Date): Promise<number | string> {
    // `Awaited<ReturnType<...>>`: the type the repository method's promise gives, so this follows it if it changes.
    let offers: Awaited<ReturnType<DeliveryRepository['findLateOffers']>>
    try {
      offers = await this.deliveryRepository.findLateOffers(
        new Date(now.getTime() - LATE_OFFER_GRACE_MS),
        WAITING_ORDER_SWEEP_CAP
      )
    } catch (error) {
      this.logger.error(`The waiting order sweep could not read late offers: ${errorSummaryForLog(error)}`)
      return 'not read'
    }
    // One at a time, each on its own, so one bad order cannot stop the others.
    for (const offer of offers) {
      try {
        await this.deliveryEventService.handleOfferExpiryJob({
          deliveryId: offer.id,
          courierId: offer.matchedCourierId,
          offeredAt: offer.offeredAt.toISOString(),
        })
      } catch (error) {
        this.logger.error(
          `The waiting order sweep could not end the offer of delivery ${offer.id}: ${errorSummaryForLog(error)}`
        )
      }
    }
    return offers.length
  }

  // Part 2 (AC-4): every order waiting for a rider that has been quiet (no new event) for twice the retry
  // period and has no retry job in the queue is offered again through offerOrWait, as a lost retry job would
  // have done. A healthy wait writes no event between retries, so the quiet time alone cannot tell; the
  // queue read is what tells. Nothing is done while dispatch is stopped (its end matches every waiting
  // order again), nor when the queue cannot be read (a job we cannot see may be there).
  // Returns how many orders it found to offer again, or a word for why it did nothing.
  private async offerOrdersWithoutTimer(now: Date): Promise<number | string> {
    let candidates: string[]
    try {
      if (await this.dispatchStopRepository.findOn(now)) return 'skipped (dispatch is stopped)'
      candidates = await this.quietWaitingOrders(now)
    } catch (error) {
      this.logger.error(`The waiting order sweep could not read waiting orders: ${errorSummaryForLog(error)}`)
      return 'not read'
    }
    if (candidates.length === 0) return 0

    let pendingJobIds: string[]
    try {
      pendingJobIds = await this.bullMQService.findPendingJobIds()
    } catch (error) {
      this.logger.error(`The waiting order sweep could not read the queue: ${errorSummaryForLog(error)}`)
      return 'skipped (the queue could not be read)'
    }

    const withoutTimer = candidates
      .filter((id) => !pendingJobIds.some((jobId) => jobId.startsWith(noCourierRetryJobIdPrefix(id))))
      .slice(0, WAITING_ORDER_SWEEP_CAP)
    for (const id of withoutTimer) {
      try {
        await this.deliveryEventService.offerOrWait(id)
      } catch (error) {
        this.logger.error(`The waiting order sweep could not offer delivery ${id} again: ${errorSummaryForLog(error)}`)
      }
    }
    return withoutTimer.length
  }

  // The waiting orders whose newest event was saved more than twice noCourierRetrySeconds ago, the quietest
  // first. `createdAt` (when the event arrived), not `occurredAt`.
  private async quietWaitingOrders(now: Date): Promise<string[]> {
    const waiting = await this.deliveryRepository.findWaitingForCourier()
    if (waiting.length === 0) return []
    const retrySeconds = await this.configDomainService.instanceConfig.getNoCourierRetrySeconds()
    const quietBefore = now.getTime() - 2 * retrySeconds * 1000
    const newest = await this.deliveryEventRepository.findNewestCreatedAtByDelivery(waiting.map((order) => order.id))
    return waiting
      .map((order) => ({ id: order.id, lastAt: (newest.get(order.id) ?? order.createdAt).getTime() }))
      .filter((order) => order.lastAt < quietBefore)
      .sort((a, b) => a.lastAt - b.lastAt)
      .map((order) => order.id)
  }
}

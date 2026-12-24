import { Injectable, Logger, OnModuleInit } from '@nestjs/common'
import { EnumDeliveryEventType } from '@prisma/types'
import { DeliveryEventRepository } from 'src/persistence/repositories/delivery-event.repository'
import { runAsAdmin } from 'src/services/acting-admin/acting-admin'
import { DeliveryRepository } from 'src/persistence/repositories/delivery.repository'
import { DeliveryEventService } from 'src/services/delivery-event/delivery-event.service'
import { BullMQService } from 'src/integrations/bullMQ/bullMQ.service'
import { TaskBusService } from 'src/services/taskBus/taskBus.service'
import { DELIVERY_ONGOING_STATUSES } from 'src/shared-types/index'
import { RemovalRequestRepository } from 'src/persistence/repositories/removal-request.repository'
import { RemovalRequestService } from 'src/services/removal-request/removal-request.service'
import { SplitRequestService } from 'src/services/split-request/split-request.service'
import { errorSummaryForLog } from 'src/utils/errorForLog'

// Spec 0015, AC-10. Every minute, completes the settlement of any cancellation still missing a piece
// (the rider's award, its event, a restaurant's charge): a write that failed when the job was
// cancelled is retried here until it exists. A repeatable job of its own, not a step in the dispatch
// stop tick, so neither can stop the other.
const CANCELLATION_SWEEP_JOB = 'cancellation-award-sweep'
const EVERY_MINUTE = '* * * * *'
const ONE_DAY_MS = 24 * 60 * 60 * 1000
// The inline settlement right after a cancel takes milliseconds; leaving the newest minute alone keeps
// the sweep from racing it to write the same event.
const LEAVE_THE_INLINE_STEP_MS = 60 * 1000

@Injectable()
export class CancellationSweepService implements OnModuleInit {
  private readonly logger = new Logger(CancellationSweepService.name)

  constructor(
    private readonly deliveryRepository: DeliveryRepository,
    private readonly deliveryEventService: DeliveryEventService,
    private readonly bullMQService: BullMQService,
    private readonly taskBusService: TaskBusService,
    // Spec 0035: the same minute job completes removals and return trips.
    private readonly removalRequestRepository: RemovalRequestRepository,
    private readonly removalRequestService: RemovalRequestService,
    // Spec 0047: optional for the tests that build this service by hand; Nest always injects it.
    private readonly splitRequestService?: SplitRequestService,
    // Spec 0107: names the admin behind a payment finished late. Optional for the same tests.
    private readonly deliveryEventRepository?: DeliveryEventRepository
  ) {
    this.taskBusService.registerTaskHandler(CANCELLATION_SWEEP_JOB, async () => {
      await this.sweep(new Date())
    })
  }

  // Not awaited: with Redis down, startup must not wait for it.
  onModuleInit(): void {
    void this.schedule()
  }

  async schedule(): Promise<void> {
    try {
      await this.bullMQService.addRepeatableJob(CANCELLATION_SWEEP_JOB, {}, EVERY_MINUTE)
    } catch (error) {
      this.logger.error(`Could not schedule the cancellation sweep: ${errorSummaryForLog(error)}`)
    }
  }

  // Spec 0107 (AC-5): runs `settle` in the name of the admin whose act earned the money, read from the delivery's newest
  // event of this type. A failed read loses only the name, never the payment.
  private async inNameOfAdminBehind(
    deliveryId: string,
    type: EnumDeliveryEventType,
    settle: () => Promise<void>
  ): Promise<void> {
    let adminUserId: string | null = null
    try {
      adminUserId = (await this.deliveryEventRepository?.findAdminBehindNewest(deliveryId, type)) ?? null
    } catch (error) {
      this.logger.warn(`Could not read who is behind ${type} of delivery ${deliveryId}: ${errorSummaryForLog(error)}`)
    }
    await runAsAdmin(adminUserId, settle)
  }

  async sweep(now: Date): Promise<void> {
    await this.settleCancellations(now)
    await this.settleWaits(now)
    await this.settleSplitWaits(now)
    await this.settleRemovals(now)
    await this.settleReturnTrips(now)
    await this.startSplitLegs(now)
    await this.completeTakenAccepts(now)
    await this.settleTakenAwayPayouts(now)
  }

  // Spec 0068 (AC-7): a drop off whose settling failed is settled here, for a day. Settling skips rows already settled,
  // so racing the drop off's own step settles nothing twice.
  private async settleTakenAwayPayouts(now: Date): Promise<void> {
    let pairs: Array<{ deliveryId: string; courierId: string }>
    try {
      pairs = await this.deliveryEventService.findDropOffsToSettle(new Date(now.getTime() - ONE_DAY_MS))
    } catch (error) {
      this.logger.error(`The payout settling sweep could not read: ${errorSummaryForLog(error)}`)
      return
    }
    for (const { deliveryId, courierId } of pairs) {
      await this.inNameOfAdminBehind(deliveryId, EnumDeliveryEventType.DROPPED_OFF, () =>
        this.deliveryEventService.settlePayoutsAtDropOffGuarded(deliveryId, courierId)
      )
    }
  }

  // Spec 0048 (cross check 8), and row 172 for a single order: an accept whose ACCEPTED did not land is
  // completed here. The newest minute is left alone, so the sweep never races the accept that is still running.
  private async completeTakenAccepts(now: Date): Promise<void> {
    const completed = await this.deliveryEventService.completeTakenAccepts(
      new Date(now.getTime() - LEAVE_THE_INLINE_STEP_MS)
    )
    if (completed > 0) this.logger.warn(`Completed ${completed} accept(s) whose ACCEPTED had not landed`)
  }

  // Spec 0047 (cross check 7): split legs left in CREATED a minute after a confirm (the process stopped
  // between the commit and their start) are started now. Guarded, so it never stops the other steps.
  private async startSplitLegs(now: Date): Promise<void> {
    if (!this.splitRequestService) return
    try {
      const started = await this.splitRequestService.startUnstartedLegs(now)
      if (started > 0) this.logger.warn(`Started ${started} split leg(s) that were left in CREATED`)
    } catch (error) {
      this.logger.error(`The split leg sweep failed: ${errorSummaryForLog(error)}`)
    }
  }

  // Spec 0035 (AC-18): an approval whose money is not all written, or an interrupted one.
  private async settleRemovals(now: Date): Promise<void> {
    let requests: Awaited<ReturnType<RemovalRequestRepository['findApprovedUnsettled']>>
    try {
      requests = await this.removalRequestRepository.findApprovedUnsettled(
        new Date(now.getTime() - ONE_DAY_MS),
        new Date(now.getTime() - LEAVE_THE_INLINE_STEP_MS)
      )
    } catch (error) {
      this.logger.error(`The removal sweep could not read: ${errorSummaryForLog(error)}`)
      return
    }
    for (const request of requests) {
      try {
        // Spec 0107: the request itself says who approved it.
        await runAsAdmin(request.decidedByUserId, () =>
          this.removalRequestService.sweepApprovedUnsettled(request, now)
        )
      } catch (error) {
        this.logger.error(`The removal sweep failed on request ${request.id}: ${errorSummaryForLog(error)}`)
      }
    }
  }

  // Spec 0035 (AC-16, AC-18): food brought back whose trip is not fully paid. settleReturnTrip never
  // throws, so one bad delivery cannot stop the others.
  private async settleReturnTrips(now: Date): Promise<void> {
    let ids: string[]
    try {
      ids = await this.deliveryRepository.findReturnTripsToSettle(
        new Date(now.getTime() - ONE_DAY_MS),
        new Date(now.getTime() - LEAVE_THE_INLINE_STEP_MS)
      )
    } catch (error) {
      this.logger.error(`The return trip sweep could not read: ${errorSummaryForLog(error)}`)
      return
    }
    for (const id of ids) {
      await this.inNameOfAdminBehind(id, EnumDeliveryEventType.FOOD_RETURNED, () =>
        this.deliveryEventService.settleReturnTrip(id)
      )
    }
  }

  // Spec 0033: the same retry for restaurant delay pay, on the same minute job.
  private async settleWaits(now: Date): Promise<void> {
    let ids: string[]
    try {
      ids = await this.deliveryRepository.findWaitPayToSettle(
        new Date(now.getTime() - ONE_DAY_MS),
        new Date(now.getTime() - LEAVE_THE_INLINE_STEP_MS)
      )
    } catch (error) {
      this.logger.error(`The wait pay sweep could not read: ${errorSummaryForLog(error)}`)
      return
    }
    // settleWaitPay never throws, so one bad delivery cannot stop the others.
    for (const id of ids) {
      await this.deliveryEventService.settleWaitPay(id)
    }
  }

  // Spec 0047, row 11 review: the wait while dispatch split an order, the same retry for a day.
  private async settleSplitWaits(now: Date): Promise<void> {
    try {
      await this.deliveryEventService.settleOwedSplitWaits(
        new Date(now.getTime() - ONE_DAY_MS),
        new Date(now.getTime() - LEAVE_THE_INLINE_STEP_MS)
      )
    } catch (error) {
      this.logger.error(`The split wait sweep failed: ${errorSummaryForLog(error)}`)
    }
  }

  private async settleCancellations(now: Date): Promise<void> {
    let ids: string[]
    try {
      ids = await this.deliveryRepository.findCancellationsToSettle(
        new Date(now.getTime() - ONE_DAY_MS),
        new Date(now.getTime() - LEAVE_THE_INLINE_STEP_MS),
        DELIVERY_ONGOING_STATUSES
      )
    } catch (error) {
      this.logger.error(`The cancellation sweep could not read: ${errorSummaryForLog(error)}`)
      return
    }
    // One at a time, each on its own: settleCancellation never throws, and one bad delivery must not
    // stop the others.
    for (const id of ids) {
      try {
        await this.inNameOfAdminBehind(id, EnumDeliveryEventType.CANCELED, () =>
          this.deliveryEventService.settleCancellation(id)
        )
      } catch (error) {
        this.logger.error(`The cancellation sweep failed on delivery ${id}: ${errorSummaryForLog(error)}`)
      }
    }
  }
}

import { Injectable, Logger, OnModuleInit } from '@nestjs/common'
import { EnumDeliveryEventType, EnumDeliveryStatus } from '@prisma/types'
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
import { OWED_MONEY_KINDS, OwedMoneyItem, oldestRetried, oneDayBefore } from 'src/services/owed-money/owed-money'
import { OwedMoneyService } from 'src/services/owed-money/owed-money.service'

// Spec 0015, AC-10. Every minute, completes the settlement of any cancellation still missing a piece
// (the rider's award, its event, a restaurant's charge): a write that failed when the job was
// cancelled is retried here until it exists. A repeatable job of its own, not a step in the dispatch
// stop tick, so neither can stop the other.
const CANCELLATION_SWEEP_JOB = 'cancellation-award-sweep'
const EVERY_MINUTE = '* * * * *'
// Spec 0109. Every hour, at minute 23, finishes the money the minute job no longer looks at: earned from 30 days to 1
// day ago. A job of its own, so after an outage of days nothing owed is lost.
const OWED_PAY_CHECK_JOB = 'owed-pay-check'
const EVERY_HOUR = '23 * * * *'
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
    private readonly deliveryEventRepository?: DeliveryEventRepository,
    // Spec 0109: what the hourly check settles. Optional for the same tests.
    private readonly owedMoneyService?: OwedMoneyService
  ) {
    this.taskBusService.registerTaskHandler(CANCELLATION_SWEEP_JOB, async () => {
      await this.sweep(new Date())
    })
    this.taskBusService.registerTaskHandler(OWED_PAY_CHECK_JOB, async () => {
      await this.checkOwedPay(new Date())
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
    try {
      await this.bullMQService.addRepeatableJob(OWED_PAY_CHECK_JOB, {}, EVERY_HOUR)
    } catch (error) {
      this.logger.error(`Could not schedule the owed pay check: ${errorSummaryForLog(error)}`)
    }
  }

  // Spec 0109 (AC-1 to AC-3): settles everything OwedMoneyService finds, through the same functions as the minute job, so
  // each piece is still written once. Each kind and each order on its own: one that fails never stops the next.
  async checkOwedPay(now: Date): Promise<void> {
    if (!this.owedMoneyService) return
    const startedAt = Date.now()
    const found: Record<string, number> = {}
    for (const kind of OWED_MONEY_KINDS) {
      let items: OwedMoneyItem[]
      try {
        items = await this.owedMoneyService.findUnfinishedOfKind(kind, oldestRetried(now), oneDayBefore(now))
      } catch (error) {
        this.logger.error(`The owed pay check could not read ${kind}: ${errorSummaryForLog(error)}`)
        continue
      }
      if (items.length > 0) found[kind] = items.length
      for (const owed of items) {
        try {
          await this.settleOwed(owed, now)
        } catch (error) {
          this.logger.error(
            `The owed pay check failed on ${kind} of delivery ${owed.deliveryId}: ${errorSummaryForLog(error)}`
          )
        }
      }
    }
    await this.takeBackSplitCharges(oldestRetried(now), oneDayBefore(now))
    // How many it tried, not how many worked: a settle that fails logs its own line. The time matters because offers wait
    // in the same queue.
    if (Object.keys(found).length > 0) {
      this.logger.warn(`OWED_PAY_CHECK ${JSON.stringify({ found, tookMs: Date.now() - startedAt })}`)
    }
  }

  private async settleOwed(owed: OwedMoneyItem, now: Date): Promise<void> {
    const { deliveryId, courierId, requestId, adminUserId } = owed
    switch (owed.kind) {
      case 'CANCELLATION':
        return this.inNameOfAdminBehind(deliveryId, EnumDeliveryEventType.CANCELED, () =>
          this.deliveryEventService.settleCancellation(deliveryId)
        )
      case 'WAIT':
        return this.deliveryEventService.settleWaitPay(deliveryId)
      case 'SPLIT_WAIT':
        if (!requestId) return
        return runAsAdmin(adminUserId, () => this.deliveryEventService.settleSplitWait(requestId))
      case 'REMOVAL': {
        // Read again: the settle of the cancellation just before may have finished it.
        const request = requestId ? await this.removalRequestRepository.findById(requestId) : null
        if (!request || request.settledAt) return
        return runAsAdmin(adminUserId, () => this.removalRequestService.sweepApprovedUnsettled(request, now))
      }
      case 'RETURN_TRIP':
        return this.inNameOfAdminBehind(deliveryId, EnumDeliveryEventType.FOOD_RETURNED, () =>
          this.deliveryEventService.settleReturnTrip(deliveryId)
        )
      case 'TAKEN_AWAY':
        if (!courierId) return
        return this.inNameOfAdminBehind(deliveryId, EnumDeliveryEventType.DROPPED_OFF, () =>
          this.deliveryEventService.settlePayoutsAtDropOffGuarded(deliveryId, courierId)
        )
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
    await this.takeBackSplitCharges(oneDayBefore(now), new Date(now.getTime() - LEAVE_THE_INLINE_STEP_MS))
  }

  // Row 422: a split leg that ended with no rider to pay, whose charge could not be taken back at that moment. Every
  // minute for a day, then every hour up to 30 days, as for owed pay. Not one of OWED_MONEY_KINDS, because no rider is
  // owed anything.
  private async takeBackSplitCharges(since: Date, before: Date): Promise<void> {
    let legs: Awaited<ReturnType<DeliveryEventService['findEndedSplitLegsStillCharged']>>
    try {
      legs = await this.deliveryEventService.findEndedSplitLegsStillCharged(since, before)
    } catch (error) {
      this.logger.error(`The split charge sweep could not read: ${errorSummaryForLog(error)}`)
      return
    }
    let takenBack = 0
    for (const { deliveryId, status } of legs) {
      const endedBy =
        status === EnumDeliveryStatus.FAILED ? EnumDeliveryEventType.FAILED : EnumDeliveryEventType.CANCELED
      // Spec 0107: in the name of the admin who ended the leg, if one did, as when it works the first time.
      await this.inNameOfAdminBehind(deliveryId, endedBy, async () => {
        if (await this.deliveryEventService.retrySplitChargeTakeBack(deliveryId, status)) takenBack++
      })
    }
    if (takenBack > 0) {
      this.logger.warn(`Took back ${takenBack} split charge(s) left on ended legs with no rider to pay`)
    }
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

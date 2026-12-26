import { ConflictException, Injectable, Logger, OnModuleInit } from '@nestjs/common'
import {
  DispatchStop,
  EnumDispatchStopReason,
  EnumEventActor,
} from '@prisma/types'
import * as errors from 'src/errors'
import { DISPATCH_STOP_LOOKAHEAD_HOURS } from 'src/constants'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import {
  DISPATCH_STOP_SENTENCES,
  LocalDateTime,
  athensToUtc,
  nextSentence,
  reasonWords,
  stoppedSentence,
  storedReasonText,
} from 'src/domains/dispatch-stop/dispatch-stop-time'
import { CodedSentence, SentenceParams } from 'src/localization/coded-sentence'
import { BullMQService } from 'src/integrations/bullMQ/bullMQ.service'
import { DeliveryRepository } from 'src/persistence/repositories/delivery.repository'
import { DispatchStopRepository } from 'src/persistence/repositories/dispatch-stop.repository'
import { DeliveryEventService } from 'src/services/delivery-event/delivery-event.service'
import { TaskBusService } from 'src/services/taskBus/taskBus.service'
import { DispatchStopNoticeService } from './dispatch-stop-notice.service'
import { eventText } from 'src/domains/delivery-event/event-text'
import { describeErrorForLog, errorSummaryForLog } from 'src/utils/errorForLog'
import { UserRepository } from 'src/persistence/repositories/user.repository'
import { runAsAdmin } from 'src/services/acting-admin/acting-admin'

// Every minute: start the stops whose start passed, finish the ones whose end passed (spec 0014,
// AC-11). A repeatable job, because a one off job whose handler fails is never retried here.
const DISPATCH_STOP_TICK_JOB = 'dispatch-stop-tick'
const EVERY_MINUTE = '* * * * *'

// What a rider or a restaurant reads about a stop: never who created it (spec 0014, AC-10). `message` is the
// English sentence; `messageCode` (a key of `server.notice`) and `messageParams` let the app say it in its
// reader's language (spec 0054, AC-6).
export type DispatchStopView = {
  reason: EnumDispatchStopReason
  // Row 263: the admin's written reason, or null. Also inside `message` and `messageParams` (as `reasonText`).
  reasonText: string | null
  startsAt: Date
  endsAt: Date | null
  message: string
  messageCode: string
  messageParams: SentenceParams
}
export type DispatchState = { current: DispatchStopView | null; next: DispatchStopView | null }

// Stopping all dispatch for heat or a storm (spec 0014): creating, ending and cancelling stops, what
// riders and restaurants are told, and the work at a stop's start and end.
// `implements OnModuleInit` promises Nest an onModuleInit() method, which Nest calls once at startup.
@Injectable()
export class DispatchStopService implements OnModuleInit {
  private readonly logger = new Logger(DispatchStopService.name)

  constructor(
    private readonly dispatchStopRepository: DispatchStopRepository,
    private readonly deliveryRepository: DeliveryRepository,
    private readonly deliveryEventService: DeliveryEventService,
    private readonly configDomainService: ConfigDomainService,
    private readonly bullMQService: BullMQService,
    private readonly taskBusService: TaskBusService,
    // Row 207: tells the Online riders when a stop starts and ends.
    private readonly dispatchStopNoticeService: DispatchStopNoticeService,
    // Spec 0107: checks the admin the clock works for. Optional for the tests that build this service by hand.
    private readonly userRepository?: UserRepository
  ) {
    // When the tick comes due, BullMQProcessor hands it to the task bus by name, which calls this.
    this.taskBusService.registerTaskHandler(DISPATCH_STOP_TICK_JOB, async () => {
      await this.tick(new Date())
    })
  }

  // Not awaited, as the retention job: with Redis down, startup must not wait for it.
  onModuleInit(): void {
    void this.schedule()
  }

  async schedule(): Promise<void> {
    try {
      await this.bullMQService.addRepeatableJob(DISPATCH_STOP_TICK_JOB, {}, EVERY_MINUTE)
    } catch (error) {
      this.logger.error(`Could not schedule the dispatch stop tick: ${errorSummaryForLog(error)}`)
    }
  }

  // Stop now (no start) or schedule (a start and an end), in Athens time (spec 0014, AC-1, AC-2).
  // Stop now runs the start work before answering.
  async create(
    input: {
      reason: EnumDispatchStopReason
      reasonText?: string | null
      startsOn?: LocalDateTime
      endsOn?: LocalDateTime
    },
    adminUserId: string
  ): Promise<DispatchStop> {
    const now = new Date()
    // Row 263: checked first, so a too long reason is refused before anything is written.
    const reasonText = storedReasonText(input.reasonText)
    const startsAt = input.startsOn ? this.toUtcOrRefuse(input.startsOn, 'start') : now
    const endsAt = input.endsOn ? this.toUtcOrRefuse(input.endsOn, 'end') : null

    if (input.startsOn) {
      if (startsAt <= now) throw new errors.BadRequestException(DISPATCH_STOP_SENTENCES.startPast)
      if (!endsAt) throw new errors.BadRequestException(DISPATCH_STOP_SENTENCES.needsEnd)
    }
    if (endsAt && endsAt <= startsAt) {
      throw new errors.BadRequestException(DISPATCH_STOP_SENTENCES.endNotAfterStart)
    }

    const stop = await this.dispatchStopRepository.createIfNoOverlap(
      { reason: input.reason, reasonText, startsAt, endsAt, createdByUserId: adminUserId },
      { stopNow: !input.startsOn }
    )
    if (!stop) {
      throw new ConflictException(input.startsOn ? DISPATCH_STOP_SENTENCES.overlap : DISPATCH_STOP_SENTENCES.alreadyOn)
    }
    this.logger.log(`Admin ${adminUserId} ${input.startsOn ? 'scheduled' : 'started'} dispatch stop ${stop.id}`)

    if (!input.startsOn) await this.startWork(stop, EnumEventActor.ADMIN)
    return (await this.dispatchStopRepository.findById(stop.id)) ?? stop
  }

  // Restart (a stop that is on) or cancel (one that has not started). A restart runs the end work
  // before answering (spec 0014, AC-3).
  async endOrCancel(id: string, adminUserId: string): Promise<DispatchStop> {
    const existing = await this.dispatchStopRepository.findById(id)
    if (!existing) throw new errors.NotFoundException('Dispatch stop not found')
    const stop = await this.dispatchStopRepository.endOrCancel(id, new Date(), adminUserId)
    if (!stop) throw new ConflictException(DISPATCH_STOP_SENTENCES.alreadyEnded)
    this.logger.log(`Admin ${adminUserId} ${stop.cancelledAt ? 'cancelled' : 'ended'} dispatch stop ${id}`)
    if (stop.endedAt) await this.endWork(stop)
    // Read again, so the answer shows the end work as done.
    return (await this.dispatchStopRepository.findById(id)) ?? stop
  }

  // For the admin screen: the stop on, the scheduled ones, the record.
  async adminOverview(now: Date) {
    const [current, scheduled, history] = await Promise.all([
      this.dispatchStopRepository.findOn(now),
      this.dispatchStopRepository.findScheduled(now),
      this.dispatchStopRepository.findHistory(50),
    ])
    return { current, scheduled, history }
  }

  // The two delivery counts an admin sees before Stop now (never a count per rider).
  async preview() {
    return this.deliveryRepository.countOpenOffersAndHeldBeforePickup()
  }

  // What a rider or a restaurant is told: the stop on now, and the next one when it starts within
  // the lookahead (even while one is on).
  async state(audience: 'courier' | 'partner', now: Date): Promise<DispatchState> {
    const current = await this.dispatchStopRepository.findOn(now)
    const limit = new Date(now.getTime() + DISPATCH_STOP_LOOKAHEAD_HOURS * 3600 * 1000)
    const next = (await this.dispatchStopRepository.findScheduled(now)).find((stop) => stop.startsAt <= limit) ?? null
    const who = audience === 'courier' ? 'RIDER' : 'RESTAURANT'
    return {
      current: current ? this.view(current, stoppedSentence(who, current, now)) : null,
      next: next ? this.view(next, nextSentence(who, next, now)) : null,
    }
  }

  // The minute tick: start work for stops whose start passed, end work for stops whose end passed.
  // Each runs once (`startedAt`, `endWorkDoneAt`), so a second tick or a server restart is harmless.
  async tick(now: Date): Promise<void> {
    try {
      for (const stop of await this.dispatchStopRepository.findDueToStart(now)) {
        await this.inNameOf(stop.createdByUserId, stop, () => this.startWork(stop, EnumEventActor.SYSTEM))
      }
      // While a stop is on, the start work runs again every minute: an accept or an offer that raced
      // the start, or a return that failed, is caught within a minute. Every step is safe twice
      // (agy review of row 29).
      const on = await this.dispatchStopRepository.findOn(now)
      if (on?.startedAt) {
        await this.inNameOf(on.createdByUserId, on, () => this.sweep(on, EnumEventActor.SYSTEM))
      }
      for (const stop of await this.dispatchStopRepository.findDueToEnd(now)) {
        // Ended by hand but its end work did not finish: that admin's. Ended by the clock: the one who planned it.
        await this.inNameOf(stop.endedByUserId ?? stop.createdByUserId, stop, () => this.endWork(stop))
      }
    } catch (error) {
      this.logger.error(`The dispatch stop tick failed: ${errorSummaryForLog(error)}`, describeErrorForLog(error).stack)
    }
  }

  // Spec 0107 (AC-4, AC-15): the clock's work, in the name of the admin behind the stop. The stop keeps a plain id with
  // no link to the account, and an event can't be saved with an id that has no account. So it is looked up first, and
  // when it is not there the work runs with no name: orders going back and riders being paid come first.
  private async inNameOf(adminUserId: string, stop: DispatchStop, work: () => Promise<void>): Promise<void> {
    let known: string | null = null
    try {
      known = this.userRepository && (await this.userRepository.exists(adminUserId)) ? adminUserId : null
      if (!known) this.logger.warn(`Dispatch stop ${stop.id}: its admin has no account, so its events name nobody`)
    } catch (error) {
      this.logger.warn(`Dispatch stop ${stop.id}: its admin could not be looked up: ${errorSummaryForLog(error)}`)
    }
    await runAsAdmin(known, work)
  }

  // Start work (spec 0014, AC-5): first every open offer ends, then every delivery held before
  // pickup is read (after the offers ended, so an accept that landed meanwhile is included) and
  // returned to waiting, its rider paid by the co-op's reassignment setting.
  // The work runs first and is marked after, so a crash halfway is redone by the next tick; every
  // step is safe to run twice (row 29 review).
  async startWork(stop: DispatchStop, actor: EnumEventActor): Promise<void> {
    if (stop.startedAt) return
    await this.sweep(stop, actor)
    // Row 207: after the offers ended and the jobs went back, so the riders' screens already match what they read.
    // Before the mark, so a crash here is told again by the next tick (the phone shows one notice per stop).
    await this.dispatchStopNoticeService.stopped(stop, new Date())
    await this.dispatchStopRepository.markStarted(stop.id, new Date())
  }

  // End every open offer, then return every delivery held before pickup. Run at the start and then
  // every minute while the stop is on.
  private async sweep(stop: DispatchStop, actor: EnumEventActor): Promise<void> {
    const why = reasonWords(stop.reason)
    const ended = await this.deliveryEventService.endAllOpenOffersForDispatchStop(
      eventText('DISPATCH_STOP_OFFER_ENDED', { reason: stop.reason })
    )

    let returned = 0
    const held = await this.deliveryRepository.findAllHeldBeforePickup()
    for (const delivery of held) {
      if (await this.returnToWaiting(delivery.id, delivery.courierId, stop.reason, why, actor)) returned += 1
    }
    if (ended > 0 || returned > 0) {
      this.logger.log(`Dispatch stop ${stop.id}: ${ended} offers ended, ${returned} deliveries returned to waiting`)
    }
  }

  // End work (spec 0014, AC-4): every waiting delivery gets an offer or a recorded "nobody free".
  async endWork(stop: DispatchStop): Promise<void> {
    if (stop.endWorkDoneAt) return
    // A stop ending while another starts right away: nothing to match yet (the other's end will).
    if (!(await this.dispatchStopRepository.findOn(new Date()))) {
      // Row 207: told before the offers go out, so "dispatch is on again" comes before the first offer rings. Not
      // told when another stop is on: that stop's own start tells the riders it is stopped. Nor for a stop whose
      // start work never ran (the server was down all through it, or it was ended first): the riders were never told
      // it stopped (row 207 review).
      if (stop.startedAt) await this.dispatchStopNoticeService.restarted(stop, new Date())
      await this.deliveryEventService.matchAllWaitingDeliveriesAfterStop()
    }
    await this.dispatchStopRepository.markEndWorkDone(stop.id, new Date())
    this.logger.log(`Dispatch stop ${stop.id} ended: waiting deliveries matched again`)
  }

  // Returns one delivery to waiting and pays its rider in the same transaction (spec 0068; decision 29.5 still holds: the
  // payout lands only when this call's conditional write returned the delivery, so a pickup that wins is never paid).
  // Never throws; returns whether it was returned.
  private async returnToWaiting(
    deliveryId: string,
    courierId: string | null,
    reason: EnumDispatchStopReason,
    why: string,
    actor: EnumEventActor
  ): Promise<boolean> {
    if (!courierId) return false
    const logContext = { deliveryId, droppedCourierId: courierId }
    // The co-op's payout rules. Unreadable: the return still happens (AC-8), with no payout.
    let payout: { menu: Record<string, number>; defaultPolicy: string; message: string } | null = null
    try {
      const menu = await this.configDomainService.instanceConfig.getReassignmentPayoutPolicies()
      const defaultPolicy = await this.configDomainService.instanceConfig.getReassignmentPayoutDefaultPolicy()
      payout = { menu, defaultPolicy, message: `Dispatch stopped (${why}): delivery returned to waiting` }
    } catch (error) {
      // Logged as DISPATCH_STOP_PAYOUT_FAILED below, only if the job is then really returned (spec 0068 review).
      this.logger.warn(`The payout rules could not be read for delivery ${deliveryId}: ${errorSummaryForLog(error)}`)
    }
    let outcome: Awaited<ReturnType<DeliveryEventService['returnToWaitingForDispatchStop']>>
    try {
      outcome = await this.deliveryEventService.returnToWaitingForDispatchStop(
        deliveryId,
        courierId,
        actor,
        eventText('DISPATCH_STOP_RETURNED', { reason }),
        payout
      )
    } catch (error) {
      this.logger.error(`Returning delivery ${deliveryId} to waiting failed: ${errorSummaryForLog(error)}`)
      return false
    }
    if (!outcome.returned) return false
    if (outcome.payoutFailed) {
      // Logged with what is needed to pay the rider by hand: a share of totalCompensation minus weatherFee (spec 0112;
      // null means that part could not be read). The return itself stands.
      this.logger.error(
        `DISPATCH_STOP_PAYOUT_FAILED ${JSON.stringify({
          ...logContext,
          totalCompensation: outcome.totalCompensation,
          weatherFee: outcome.weatherFee,
          currencyCode: outcome.currencyCode,
        })}: the delivery was returned to waiting without its payout`
      )
    }
    return true
  }

  private toUtcOrRefuse(local: LocalDateTime, which: 'start' | 'end'): Date {
    const utc = athensToUtc(local)
    if (!utc) {
      throw new errors.BadRequestException(
        which === 'start' ? DISPATCH_STOP_SENTENCES.startNoSuchTime : DISPATCH_STOP_SENTENCES.endNoSuchTime
      )
    }
    return utc
  }

  private view(stop: DispatchStop, sentence: CodedSentence): DispatchStopView {
    return {
      reason: stop.reason,
      reasonText: stop.reasonText,
      startsAt: stop.startsAt,
      endsAt: stop.endedAt ?? stop.endsAt,
      message: sentence.message,
      messageCode: sentence.code,
      messageParams: sentence.params,
    }
  }
}

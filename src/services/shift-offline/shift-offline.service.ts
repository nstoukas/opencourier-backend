import { ConflictException, Injectable, Logger, OnModuleInit } from '@nestjs/common'
import { EnumCourierStatusChangeCause, ShiftBooking } from '@prisma/types'
import * as errors from 'src/errors'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import {
  FOLLOWED_UP_SHOWN_DAYS,
  OFFLINE_SWEEP_LOOKBACK_HOURS,
  offlineCountsMidShift,
} from 'src/domains/shift/shift-offline'
import { BullMQService } from 'src/integrations/bullMQ/bullMQ.service'
import { CacheService } from 'src/services/cache/cache.service'
import { OfflineEventForAdmin, ShiftBookingRepository } from 'src/persistence/repositories/shift-booking.repository'
import { ShiftDateChangeRepository } from 'src/persistence/repositories/shift-date-change.repository'
import { TaskBusService } from 'src/services/taskBus/taskBus.service'
import { errorSummaryForLog } from 'src/utils/errorForLog'

// Every minute: record the Offline changes whose break limit has just passed (spec 0049, cross check 1).
// A repeatable job, like the dispatch stop tick: a one off job whose handler fails is never retried here,
// and a sweep finds every change, whichever of the five status writers made it.
const SHIFT_OFFLINE_SWEEP_JOB = 'shift-offline-sweep'
const EVERY_MINUTE = '* * * * *'
// agy's review of row 79: the end of the window the last sweep judged, kept in Redis so a restart does
// not judge the same changes again. Each Offline change is judged once, under the break limit in force
// when its break ended; a later, lower limit cannot turn an earlier break into a record (cross check 1).
export const SHIFT_OFFLINE_WATERMARK_KEY = 'shift-offline-sweep:judged-up-to'
// Past the look back window an old watermark changes nothing, so it may expire.
const WATERMARK_TTL_SECONDS = 24 * 3_600

export const OFFLINE_EVENT_SENTENCES = {
  missing: 'This item is not on the list.',
  already: 'This item was already followed up.',
}

// Spec 0049 (row 79): going Offline during a booked shift. The record is for the rider and for an admin
// to check in with them in person. Nothing here counts, ranks or penalises it, and nothing that matches
// riders or pays them reads it (AC-7, value 5).
// `implements OnModuleInit` promises Nest an onModuleInit() method, which Nest calls once at startup.
@Injectable()
export class ShiftOfflineService implements OnModuleInit {
  private readonly logger = new Logger(ShiftOfflineService.name)

  constructor(
    private readonly bookings: ShiftBookingRepository,
    private readonly configDomainService: ConfigDomainService,
    private readonly bullMQService: BullMQService,
    private readonly taskBusService: TaskBusService,
    private readonly cacheService: CacheService,
    private readonly dateChanges: ShiftDateChangeRepository
  ) {
    // When the tick comes due, BullMQProcessor hands it to the task bus by name, which calls this.
    this.taskBusService.registerTaskHandler(SHIFT_OFFLINE_SWEEP_JOB, async () => {
      await this.sweep(new Date())
    })
  }

  // Not awaited: with Redis down, startup must not wait for it.
  onModuleInit(): void {
    void this.schedule()
  }

  async schedule(): Promise<void> {
    try {
      await this.bullMQService.addRepeatableJob(SHIFT_OFFLINE_SWEEP_JOB, {}, EVERY_MINUTE)
    } catch (error) {
      this.logger.error(`Could not schedule the shift offline sweep: ${errorSummaryForLog(error)}`)
    }
  }

  // Cross check 1: for each Offline change whose break limit has passed, an event if the rider is still
  // Offline then, a BOOKED booking covered the moment, and it was not in the shift's last 10 minutes.
  // Returns how many events it wrote (for tests and the log only; never stored).
  async sweep(now: Date): Promise<number> {
    const config = this.configDomainService.instanceConfig
    if (!(await config.getShiftsEnabled())) return 0
    const breakMs = (await config.getShiftBreakMinutes()) * 60_000
    const upTo = new Date(now.getTime() - breakMs)
    const lookback = new Date(upTo.getTime() - OFFLINE_SWEEP_LOOKBACK_HOURS * 3_600_000)
    // Review fix: never before Shifts was last switched on, so an Offline while Shifts was off leaves nothing.
    const switchedOnAt = await this.bookings.shiftsLastSwitchedOnAt()
    let from = switchedOnAt && switchedOnAt > lookback ? switchedOnAt : lookback
    // Only the changes after the last judged moment (1 ms later: the window's start is inclusive and
    // the database keeps milliseconds). If the limit was raised, upTo can fall behind the watermark,
    // and the window is empty until it catches up: those changes were judged already.
    const judgedUpTo = await this.cacheService.get<string>(SHIFT_OFFLINE_WATERMARK_KEY)
    if (judgedUpTo) {
      const afterJudged = new Date(new Date(judgedUpTo).getTime() + 1)
      if (afterJudged > from) from = afterJudged
    }
    if (from > upTo) return 0
    let written = 0
    // The earliest change that failed: the watermark stops just before it, so the next tick tries it again.
    let firstFailedAt: Date | null = null
    for (const change of await this.bookings.offlineChangesWithoutEvent(from, upTo)) {
      try {
        const breakEnds = new Date(change.createdAt.getTime() + breakMs)
        const [cameBackWithinBreak, booking] = await Promise.all([
          this.bookings.leftOfflineBetween(change.courierId, change.createdAt, breakEnds),
          this.expectedBookingAt(change.courierId, change.createdAt),
        ])
        if (!offlineCountsMidShift({ offlineAt: change.createdAt, booking, cameBackWithinBreak })) continue
        // Cross check 2: an admin's own change is already followed up by that admin; every other cause,
        // a cut off included, is open.
        const byAdmin = change.cause === EnumCourierStatusChangeCause.ADMIN && change.adminUserId !== null
        const created = await this.bookings.createOfflineEvent({
          shiftBookingId: (booking as { id: string }).id,
          courierId: change.courierId,
          courierStatusChangeId: change.id,
          cause: change.cause,
          offlineAt: change.createdAt,
          followedUpAt: byAdmin ? now : null,
          followedUpByUserId: byAdmin ? change.adminUserId : null,
        })
        if (created) written += 1
      } catch (error) {
        // One change failing must not stop the others; the next tick tries it again.
        this.logger.error(
          `Could not check status change ${change.id} for a shift offline record: ${errorSummaryForLog(error)}`
        )
        if (!firstFailedAt) firstFailedAt = change.createdAt
      }
    }
    const judged = firstFailedAt ? new Date(firstFailedAt.getTime() - 1) : upTo
    await this.cacheService.save(SHIFT_OFFLINE_WATERMARK_KEY, judged.toISOString(), WATERMARK_TTL_SECONDS)
    return written
  }

  // The rider's booked shift at that moment. Null on a date the co-op closed: nobody is expected then, so going Offline
  // leaves no record (spec 0111, AC-22).
  private async expectedBookingAt(courierId: string, at: Date): Promise<ShiftBooking | null> {
    const booking = await this.bookings.bookedCovering(courierId, at)
    if (!booking) return null
    const change = await this.dateChanges.find(booking.shiftSlotId, booking.date)
    return change?.closed ? null : booking
  }

  // AC-6, cross check 3: the open items, and the followed up ones for 7 days after their follow up.
  async adminList(now: Date): Promise<OfflineEventForAdmin[]> {
    const keepSince = new Date(now.getTime() - FOLLOWED_UP_SHOWN_DAYS * 86_400_000)
    return this.bookings.offlineEventsForAdmin(keepSince)
  }

  // AC-6: records the admin and the time; once only.
  async followUp(id: string, adminUserId: string, now: Date): Promise<void> {
    const outcome = await this.bookings.markFollowedUp(id, adminUserId, now)
    // The project's NotFoundException: an expected 404 is not logged as an error with a stack (row 121).
    if (outcome === 'missing') throw new errors.NotFoundException(OFFLINE_EVENT_SENTENCES.missing)
    if (outcome === 'already') throw new ConflictException(OFFLINE_EVENT_SENTENCES.already)
  }
}

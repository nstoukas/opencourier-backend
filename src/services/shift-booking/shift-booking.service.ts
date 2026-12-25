import { ConflictException, HttpStatus, Injectable, NotFoundException } from '@nestjs/common'
import { refusalBody, SentenceParams } from 'src/localization/coded-sentence'
import { EnumShiftBookingEventType, EnumShiftBookingStatus, ShiftBooking, ShiftDateChange } from '@prisma/types'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { dateRules, SHIFT_DATE_SENTENCES } from 'src/domains/shift/date-rules'
import {
  athensClock,
  dropDeadline,
  dropUntilText,
  isoWeekday,
  occurrenceTimes,
  scheduleDates,
} from 'src/domains/shift/shift-occurrences'
import { BookingWithSlot, ShiftBookingRepository } from 'src/persistence/repositories/shift-booking.repository'
import {
  NO_EFFECT_CODE,
  NO_EFFECT_SENTENCE,
  RIDER_OFFLINE_RECORD_DAYS,
  riderOfflineCoded,
  riderOfflineSentence,
} from 'src/domains/shift/shift-offline'
import { ShiftDateChangeRepository } from 'src/persistence/repositories/shift-date-change.repository'
import { ShiftSlotRepository } from 'src/persistence/repositories/shift-slot.repository'

// The sentences riders read (spec 0027): one place, so the app never words a refusal itself.
export const SHIFT_SENTENCES = {
  off: 'Shifts are off.',
  full: 'This shift just filled up.',
  started: 'This shift has already started.',
  overlap: 'You already have a shift at that time.',
  alreadyBooked: 'You already booked this shift.',
  notYours: 'This booking is no longer yours to change.',
  justTaken: 'This swap was just taken.',
  ownSwap: "You can't take your own swap.",
  removed: 'This slot was removed. You can still drop it.',
  notOnSchedule: 'This shift is not on the schedule.',
  noOpenSwap: 'No open swap here.',
  dropTooLate: (until: string) =>
    `This shift can no longer be dropped. You could drop it until ${until}; you can still offer it as a swap.`,
}

export interface ShiftOccurrence {
  shiftSlotId: string
  date: string
  startsAt: Date
  endsAt: Date
  startTime: string
  endTime: string
  // 0 on a closed date, so an app from before spec 0111 shows it as "Full" (AC-23).
  riderCap: number
  placesTaken: number
  myBookingId: string | null
  openSwap: { bookingId: string } | null
  // Spec 0111: closed on this date, and the co-op's note for it.
  closed: boolean
  note: string | null
}

export interface MyShiftBooking {
  id: string
  shiftSlotId: string
  date: string
  startsAt: Date
  endsAt: Date
  startTime: string
  endTime: string
  swapOfferedAt: Date | null
  dropUntil: Date
  dropUntilText: string
  slotRemoved: boolean
  // Spec 0111 (AC-21): the co-op closed this date after it was booked. The booking stays.
  dateClosed: boolean
  dateNote: string | null
}

// Spec 0049 (AC-5): one of the rider's own Offline records, worded here in English. Row 387: the codes and values let
// the app say the same two sentences in the rider's language; an older app reads `sentence` and `noEffect`.
export interface ShiftOfflineRecord {
  id: string
  offlineAt: Date
  sentence: string
  messageCode: string
  messageParams: SentenceParams
  noEffect: string
  noEffectCode: string
}

export interface ShiftSchedule {
  serverNow: Date
  occurrences: ShiftOccurrence[]
  myBookings: MyShiftBooking[]
  // Spec 0049: the rider's own records from the last 7 days, newest first; a shift may have ended.
  offlineRecords: ShiftOfflineRecord[]
}

// Spec 0027 (row 78): riders book occurrences of the weekly slots, drop them before the co-op's notice,
// and pass them on as swaps. Book and take run under the rider lock then the occurrence lock; drop,
// swap and withdraw are conditional writes; every change writes its ShiftBookingEvent in its transaction.
// Nothing here counts bookings per rider (value 5).
@Injectable()
export class ShiftBookingService {
  constructor(
    private readonly bookings: ShiftBookingRepository,
    private readonly slots: ShiftSlotRepository,
    private readonly configDomainService: ConfigDomainService,
    private readonly dateChanges: ShiftDateChangeRepository
  ) {}

  async schedule(courierId: string, now: Date): Promise<ShiftSchedule> {
    await this.refuseIfShiftsOff()
    const dates = scheduleDates(now)
    const [slots, taken, mine, swaps, noticeHours, offline, changes] = await Promise.all([
      this.slots.list(false),
      this.bookings.placesTaken(dates),
      this.bookings.currentBookingsOf(courierId, now),
      this.bookings.openSwapsNotBy(courierId, now),
      this.configDomainService.instanceConfig.getShiftDropNoticeHours(),
      this.bookings.ownOfflineRecords(courierId, new Date(now.getTime() - RIDER_OFFLINE_RECORD_DAYS * 86_400_000)),
      this.dateChanges.onDates(dates),
    ])
    const myByOccurrence = new Map(mine.map((booking) => [`${booking.shiftSlotId}:${booking.date}`, booking.id]))
    // The oldest open offer per occurrence (the list is oldest first, so the first one wins).
    const swapByOccurrence = new Map<string, string>()
    for (const swap of swaps) {
      const key = `${swap.shiftSlotId}:${swap.date}`
      if (!swapByOccurrence.has(key)) swapByOccurrence.set(key, swap.id)
    }
    const occurrences: ShiftOccurrence[] = []
    for (const date of dates) {
      const weekday = isoWeekday(date)
      for (const slot of slots) {
        if (slot.weekday !== weekday) continue
        const { startsAt, endsAt } = occurrenceTimes(date, slot)
        // Past or started; or empty or backwards, which only a slot inside the hour skipped on the night
        // the clocks go forward can be (row 78 review).
        if (startsAt <= now || endsAt <= startsAt) continue
        const key = `${slot.id}:${date}`
        const change = changes.get(key)
        const rules = dateRules(slot, change)
        // AC-20: nobody takes a swap of a closed shift, so none is offered.
        const swapId = rules.closed ? undefined : swapByOccurrence.get(key)
        occurrences.push({
          shiftSlotId: slot.id,
          date,
          startsAt,
          endsAt,
          // From the instants, as a booking's are, so the schedule and the rider's booking always agree.
          startTime: athensClock(startsAt, date),
          endTime: athensClock(endsAt, date),
          riderCap: rules.riderCap,
          placesTaken: taken.get(key) ?? 0,
          myBookingId: myByOccurrence.get(key) ?? null,
          openSwap: swapId ? { bookingId: swapId } : null,
          closed: rules.closed,
          note: change?.note ?? null,
        })
      }
    }
    occurrences.sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime())
    const offlineRecords = offline.map((record) => {
      const facts = {
        offlineAt: record.offlineAt,
        cause: record.cause,
        shiftStartsAt: record.shiftStartsAt,
        startTime: athensClock(record.shiftStartsAt, record.shiftDate),
        endTime: athensClock(record.shiftEndsAt, record.shiftDate),
      }
      return {
        id: record.id,
        offlineAt: record.offlineAt,
        sentence: riderOfflineSentence(facts),
        // `...` copies the function's two fields, messageCode and messageParams, into this object.
        ...riderOfflineCoded(facts),
        noEffect: NO_EFFECT_SENTENCE,
        noEffectCode: NO_EFFECT_CODE,
      }
    })
    return {
      serverNow: now,
      occurrences,
      myBookings: mine.map((booking) =>
        this.myBooking(booking, changes.get(`${booking.shiftSlotId}:${booking.date}`) ?? null, noticeHours, now)
      ),
      offlineRecords,
    }
  }

  async book(courierId: string, shiftSlotId: string, date: string, now: Date): Promise<MyShiftBooking> {
    await this.refuseIfShiftsOff()
    // Read before the transaction, so a queue at the locks only ever holds the transaction's own
    // connection (row 78 review). The cap read here is the one the count is checked against, unless the date has its
    // own (spec 0111), which is read under the lock.
    const slot = await this.slots.findById(shiftSlotId)
    if (!slot || slot.removedAt || !scheduleDates(now).includes(date) || isoWeekday(date) !== slot.weekday) {
      throw new NotFoundException(SHIFT_SENTENCES.notOnSchedule)
    }
    const { startsAt, endsAt } = occurrenceTimes(date, slot)
    if (startsAt <= now || endsAt <= startsAt) throw new ConflictException(SHIFT_SENTENCES.started)
    const created = await this.bookings.transaction(async (tx) => {
      await this.bookings.lockRider(tx, courierId)
      await this.bookings.lockOccurrence(tx, shiftSlotId, date)
      // Spec 0111 (AC-19): an admin changes a date under this same lock, so read here a close is never missed.
      const rules = dateRules(slot, await this.dateChanges.find(shiftSlotId, date, tx))
      if (rules.closed) throw new ConflictException(SHIFT_DATE_SENTENCES.closed)
      if (await this.bookings.alreadyBooked(tx, courierId, shiftSlotId, date)) {
        throw new ConflictException(SHIFT_SENTENCES.alreadyBooked)
      }
      if ((await this.bookings.countBooked(tx, shiftSlotId, date)) >= rules.riderCap) {
        throw new ConflictException(SHIFT_SENTENCES.full)
      }
      if (await this.bookings.overlapping(tx, courierId, startsAt, endsAt)) {
        throw new ConflictException(SHIFT_SENTENCES.overlap)
      }
      return this.bookings.createBooking(
        tx,
        { shiftSlotId, courierId, date, startsAt, endsAt, capAtBooking: rules.riderCap },
        { otherCourierId: null }
      )
    })
    return this.answer(created.id, now)
  }

  async drop(courierId: string, bookingId: string, now: Date): Promise<MyShiftBooking> {
    await this.refuseIfShiftsOff()
    const booking = await this.ownBooked(courierId, bookingId)
    const noticeHours = await this.configDomainService.instanceConfig.getShiftDropNoticeHours()
    const closed = await this.isDateClosed(booking)
    const until = dropUntilOf(booking, closed, noticeHours)
    // On a closed date the last moment is the start, and the usual sentence's "you can still offer it as a swap" would
    // not be true (spec 0111).
    if (closed && now > until) throw new ConflictException(SHIFT_SENTENCES.started)
    if (now > until) {
      const message = SHIFT_SENTENCES.dropTooLate(dropUntilText(until, now))
      const tooLate = { code: 'SHIFT_DROP_TOO_LATE', params: { until: until.toISOString() }, message }
      throw new ConflictException(refusalBody(HttpStatus.CONFLICT, tooLate))
    }
    await this.bookings.transaction(async (tx) => {
      const done = await this.bookings.updateIf(
        tx,
        { id: bookingId, courierId, status: EnumShiftBookingStatus.BOOKED },
        { status: EnumShiftBookingStatus.DROPPED, endedAt: now, swapOfferedAt: null }
      )
      if (!done) throw new ConflictException(SHIFT_SENTENCES.notYours)
      await this.bookings.event(tx, bookingId, EnumShiftBookingEventType.DROPPED, courierId)
    })
    return this.answer(bookingId, now)
  }

  async offerSwap(courierId: string, bookingId: string, now: Date): Promise<MyShiftBooking> {
    await this.refuseIfShiftsOff()
    const booking = await this.ownBooked(courierId, bookingId)
    if (booking.startsAt <= now) throw new ConflictException(SHIFT_SENTENCES.started)
    if (booking.shiftSlot.removedAt) throw new ConflictException(SHIFT_SENTENCES.removed)
    // Read without the lock: an offer made in the same instant as a close may still be stored. Nobody can take it
    // (take reads the date under the lock) and no rider sees it, like an offer older than the close (spec 0111).
    if (await this.isDateClosed(booking)) throw new ConflictException(SHIFT_DATE_SENTENCES.closed)
    // Already offered: a double tap changes nothing.
    if (booking.swapOfferedAt) return this.answer(bookingId, now)
    await this.bookings.transaction(async (tx) => {
      const done = await this.bookings.updateIf(
        tx,
        { id: bookingId, courierId, status: EnumShiftBookingStatus.BOOKED, swapOfferedAt: null },
        { swapOfferedAt: now }
      )
      if (!done) throw new ConflictException(SHIFT_SENTENCES.notYours)
      await this.bookings.event(tx, bookingId, EnumShiftBookingEventType.SWAP_OFFERED, courierId)
    })
    return this.answer(bookingId, now)
  }

  async withdrawSwap(courierId: string, bookingId: string, now: Date): Promise<MyShiftBooking> {
    await this.refuseIfShiftsOff()
    const booking = await this.ownBooked(courierId, bookingId)
    // Nothing offered: a double tap changes nothing.
    if (!booking.swapOfferedAt) return this.answer(bookingId, now)
    await this.bookings.transaction(async (tx) => {
      const done = await this.bookings.updateIf(
        tx,
        { id: bookingId, courierId, status: EnumShiftBookingStatus.BOOKED, swapOfferedAt: { not: null } },
        { swapOfferedAt: null }
      )
      // The offer was taken in between: the booking is no longer this rider's.
      if (!done) throw new ConflictException(SHIFT_SENTENCES.notYours)
      await this.bookings.event(tx, bookingId, EnumShiftBookingEventType.SWAP_WITHDRAWN, courierId)
    })
    return this.answer(bookingId, now)
  }

  // Takes another rider's open swap: their booking ends (SWAPPED_AWAY) and this rider gets one with the
  // same snapshot (date, times, cap at booking), never worked out again from the slot.
  async take(courierId: string, bookingId: string, now: Date): Promise<MyShiftBooking> {
    await this.refuseIfShiftsOff()
    const offered = await this.bookings.findBooking(bookingId)
    if (!offered || offered.status !== EnumShiftBookingStatus.BOOKED || !offered.swapOfferedAt) {
      throw new NotFoundException(SHIFT_SENTENCES.noOpenSwap)
    }
    if (offered.courierId === courierId) throw new ConflictException(SHIFT_SENTENCES.ownSwap)
    if (offered.startsAt <= now) throw new ConflictException(SHIFT_SENTENCES.started)
    const created = await this.bookings.transaction(async (tx) => {
      await this.bookings.lockRider(tx, courierId)
      await this.bookings.lockOccurrence(tx, offered.shiftSlotId, offered.date)
      const change = await this.dateChanges.find(offered.shiftSlotId, offered.date, tx)
      if (change?.closed) throw new ConflictException(SHIFT_DATE_SENTENCES.closed)
      // As in book (decision 78.5 relies on it): never two BOOKED rows of one rider on one occurrence,
      // even after an admin edit moved the slot's times.
      if (await this.bookings.alreadyBooked(tx, courierId, offered.shiftSlotId, offered.date)) {
        throw new ConflictException(SHIFT_SENTENCES.alreadyBooked)
      }
      if (await this.bookings.overlapping(tx, courierId, offered.startsAt, offered.endsAt)) {
        throw new ConflictException(SHIFT_SENTENCES.overlap)
      }
      const ended = await this.bookings.updateIf(
        tx,
        { id: bookingId, status: EnumShiftBookingStatus.BOOKED, swapOfferedAt: { not: null } },
        { status: EnumShiftBookingStatus.SWAPPED_AWAY, endedAt: now, swapOfferedAt: null }
      )
      if (!ended) throw new ConflictException(SHIFT_SENTENCES.justTaken)
      await this.bookings.event(tx, bookingId, EnumShiftBookingEventType.SWAP_TAKEN, offered.courierId, courierId)
      return this.bookings.createBooking(
        tx,
        {
          shiftSlotId: offered.shiftSlotId,
          courierId,
          date: offered.date,
          startsAt: offered.startsAt,
          endsAt: offered.endsAt,
          capAtBooking: offered.capAtBooking,
        },
        { otherCourierId: offered.courierId }
      )
    })
    return this.answer(created.id, now)
  }

  private async refuseIfShiftsOff(): Promise<void> {
    if (!(await this.configDomainService.instanceConfig.getShiftsEnabled())) {
      throw new ConflictException(SHIFT_SENTENCES.off)
    }
  }

  // This rider's booking, still BOOKED: another rider's or an unknown id is 404, an ended one 409.
  private async ownBooked(courierId: string, bookingId: string): Promise<BookingWithSlot> {
    const booking = await this.bookings.findBooking(bookingId)
    if (!booking || booking.courierId !== courierId) throw new NotFoundException(SHIFT_SENTENCES.notOnSchedule)
    if (booking.status !== EnumShiftBookingStatus.BOOKED) throw new ConflictException(SHIFT_SENTENCES.notYours)
    return booking
  }

  private async answer(bookingId: string, now: Date): Promise<MyShiftBooking> {
    const booking = await this.bookings.findBooking(bookingId)
    if (!booking) throw new NotFoundException(SHIFT_SENTENCES.notOnSchedule)
    const noticeHours = await this.configDomainService.instanceConfig.getShiftDropNoticeHours()
    const change = await this.dateChanges.find(booking.shiftSlotId, booking.date)
    return this.myBooking(booking, change, noticeHours, now)
  }

  private async isDateClosed(booking: ShiftBooking): Promise<boolean> {
    return (await this.dateChanges.find(booking.shiftSlotId, booking.date))?.closed ?? false
  }

  private myBooking(
    booking: BookingWithSlot,
    change: ShiftDateChange | null,
    noticeHours: number,
    now: Date
  ): MyShiftBooking {
    const dateClosed = change?.closed ?? false
    const until = dropUntilOf(booking, dateClosed, noticeHours)
    return {
      id: booking.id,
      shiftSlotId: booking.shiftSlotId,
      date: booking.date,
      startsAt: booking.startsAt,
      endsAt: booking.endsAt,
      startTime: athensClock(booking.startsAt, booking.date),
      endTime: athensClock(booking.endsAt, booking.date),
      swapOfferedAt: booking.swapOfferedAt,
      dropUntil: until,
      dropUntilText: dropUntilText(until, now),
      slotRemoved: booking.shiftSlot.removedAt !== null,
      dateClosed,
      dateNote: change?.note ?? null,
    }
  }
}

// When a booking can last be dropped: its start less the co-op's notice, or the start itself on a closed date (AC-21).
function dropUntilOf(booking: ShiftBooking, dateClosed: boolean, noticeHours: number): Date {
  return dateClosed ? booking.startsAt : dropDeadline(booking.startsAt, noticeHours)
}

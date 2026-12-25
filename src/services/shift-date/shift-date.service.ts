import { BadRequestException, ConflictException, Injectable } from '@nestjs/common'
import { Prisma, ShiftDateChange, ShiftSlot } from '@prisma/types'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import {
  DateChangeValues,
  dateRules,
  isChangeableDate,
  placesFree,
  sameDateValues,
  SHIFT_DATE_NOTE_MAX,
  SHIFT_DATE_SENTENCES,
} from 'src/domains/shift/date-rules'
import {
  athensClock,
  dropDeadline,
  isoWeekday,
  occurrenceTimes,
  scheduleDates,
} from 'src/domains/shift/shift-occurrences'
import * as errors from 'src/errors'
import { ShiftBookingRepository } from 'src/persistence/repositories/shift-booking.repository'
import { BookedPlace, ShiftDateChangeRepository } from 'src/persistence/repositories/shift-date-change.repository'
import { ShiftSlotRepository } from 'src/persistence/repositories/shift-slot.repository'
import { SHIFT_SENTENCES } from 'src/services/shift-booking/shift-booking.service'

export type ShiftCover = 'EMPTY' | 'BELOW_MINIMUM'

export interface ComingShiftRider {
  courierId: string
  name: string
  swapOffered: boolean
  // The booking's own times, only when they differ from the shift's (the slot was edited after it was booked).
  ownTimes: { startTime: string; endTime: string } | null
}

export interface ComingShift {
  shiftSlotId: string
  date: string
  startsAt: Date
  endsAt: Date
  startTime: string
  endTime: string
  started: boolean
  onSchedule: boolean
  closed: boolean
  note: string | null
  riderCap: number
  usualRiderCap: number
  minRiders: number | null
  placesTaken: number
  placesFree: number
  cover: ShiftCover | null
  changeSeen: Date | null
  riders: ComingShiftRider[]
}

export interface LaterDateChange {
  shiftSlotId: string
  date: string
  startTime: string
  endTime: string
  closed: boolean
  riderCap: number
  usualRiderCap: number
  note: string | null
  changeSeen: Date
}

export interface ComingShifts {
  serverNow: Date
  shifts: ComingShift[]
  laterChanges: LaterDateChange[]
}

export interface ShiftOnDate {
  startsAt: Date
  endsAt: Date
  usualRiderCap: number
  minRiders: number | null
  started: boolean
  reopenBlocked: boolean
  riders: { courierId: string; name: string }[]
  change: ShiftDateChange | null
}

// Greek alphabetical order, which also puts Latin names in theirs; two riders of one name go by id.
const GREEK_ORDER = new Intl.Collator('el')

// Spec 0111 (row 415): the coming shifts with who is booked, and changing one date of a weekly slot. It never changes a
// booking, and nothing here counts, compares or sorts by rider beyond their name (value 5). None of it asks whether
// Shifts is on, except to mark a thin shift (AC-25).
@Injectable()
export class ShiftDateService {
  constructor(
    private readonly dateChanges: ShiftDateChangeRepository,
    private readonly slots: ShiftSlotRepository,
    private readonly bookings: ShiftBookingRepository,
    private readonly configDomainService: ConfigDomainService
  ) {}

  // AC-1 to AC-5, AC-14: the shift running now and every shift of the 14 Athens dates from today, earliest first.
  async coming(now: Date): Promise<ComingShifts> {
    const dates = scheduleDates(now)
    const [slots, places, changes, later, shiftsEnabled] = await Promise.all([
      this.slots.list(true),
      this.dateChanges.bookedPlaces({ dates }),
      this.dateChanges.onDates(dates),
      // `as string`: scheduleDates always gives 14 dates, which the compiler cannot know.
      this.dateChanges.after(dates[dates.length - 1] as string),
      this.configDomainService.instanceConfig.getShiftsEnabled(),
    ])
    const placesByShift = new Map<string, BookedPlace[]>()
    for (const place of places) {
      const key = `${place.shiftSlotId}:${place.date}`
      placesByShift.set(key, [...(placesByShift.get(key) ?? []), place])
    }
    const shifts: ComingShift[] = []
    for (const date of dates) {
      for (const slot of slots) {
        const key = `${slot.id}:${date}`
        const booked = placesByShift.get(key) ?? []
        const shift = comingShift({ slot, date, booked, change: changes.get(key) ?? null, shiftsEnabled, now })
        if (shift) shifts.push(shift)
      }
    }
    shifts.sort(
      (a, b) =>
        a.startsAt.getTime() - b.startsAt.getTime() ||
        a.endsAt.getTime() - b.endsAt.getTime() ||
        a.shiftSlotId.localeCompare(b.shiftSlotId)
    )
    // A change on a slot that has moved to another weekday no longer applies, so it is not listed.
    const laterChanges = later
      .filter((change) => isOnSchedule(change.shiftSlot, change.date))
      .map((change) => {
        const { startsAt, endsAt } = occurrenceTimes(change.date, change.shiftSlot)
        const rules = dateRules(change.shiftSlot, change)
        return {
          shiftSlotId: change.shiftSlotId,
          date: change.date,
          startTime: athensClock(startsAt, change.date),
          endTime: athensClock(endsAt, change.date),
          closed: rules.closed,
          riderCap: rules.riderCap,
          usualRiderCap: change.shiftSlot.riderCap,
          note: change.note,
          changeSeen: change.updatedAt,
        }
      })
    return { serverNow: now, shifts, laterChanges }
  }

  // What the date dialog opens with. It answers for a shift that has started too, saying so.
  async onDate(shiftSlotId: string, date: string, now: Date): Promise<ShiftOnDate> {
    if (!isChangeableDate(date, now)) throw new BadRequestException(SHIFT_DATE_SENTENCES.outOfRange)
    const slot = await this.slotOnDate(shiftSlotId, date)
    const [change, places, noticeHours] = await Promise.all([
      this.dateChanges.find(shiftSlotId, date),
      this.dateChanges.bookedPlaces({ dates: [date], shiftSlotId }),
      this.configDomainService.instanceConfig.getShiftDropNoticeHours(),
    ])
    const { startsAt, endsAt } = occurrenceTimes(date, slot)
    const earliest = earliestStart(places)
    return {
      startsAt,
      endsAt,
      usualRiderCap: slot.riderCap,
      minRiders: dateRules(slot, change).minRiders,
      started: hasStarted(startsAt, earliest, now),
      reopenBlocked: change !== null && change.closed && reopenIsTooLate(earliest, noticeHours, now),
      riders: byName(places).map((place) => ({ courierId: place.courierId, name: place.name })),
      change,
    }
  }

  // AC-10 to AC-18. `seen` is the updatedAt of the change the admin was looking at, null when there was none.
  async change(
    shiftSlotId: string,
    date: string,
    values: DateChangeValues,
    seen: Date | null,
    adminId: string,
    now: Date
  ): Promise<ShiftDateChange> {
    if (!isChangeableDate(date, now)) throw new BadRequestException(SHIFT_DATE_SENTENCES.outOfRange)
    if (values.closed && values.riderCap !== null) {
      throw new BadRequestException(SHIFT_DATE_SENTENCES.closedWithLimit)
    }
    // `|| null`: an empty note is no note.
    const note = values.note?.trim() || null
    if (note && note.length > SHIFT_DATE_NOTE_MAX) throw new BadRequestException(SHIFT_DATE_SENTENCES.noteTooLong)
    const noticeHours = await this.configDomainService.instanceConfig.getShiftDropNoticeHours()
    return this.underLock(shiftSlotId, date, async (tx, slot, stored) => {
      // The slot's own limit is kept as "no limit of its own", so a later edit of the slot still reaches this date. A
      // limit the date already holds stays, also when the slot was edited to the same number since.
      const followsSlot = values.riderCap === slot.riderCap && values.riderCap !== (stored?.riderCap ?? null)
      const riderCap = followsSlot ? null : values.riderCap
      const next: DateChangeValues = { closed: values.closed, riderCap, note }
      if (!next.closed && next.riderCap === null && next.note === null) {
        throw new BadRequestException(SHIFT_DATE_SENTENCES.nothingChanged)
      }
      // AC-18: another admin saved the same thing first, or nothing was edited: no write and no record.
      if (stored && sameDateValues(stored, next)) return stored
      refuseIfNotSeen(stored, seen)
      await this.refuseIfTooLate(tx, slot, date, { reopens: (stored?.closed ?? false) && !next.closed, noticeHours, now })
      return this.dateChanges.save(tx, slot, date, stored, next, adminId)
    })
  }

  // AC-13: puts the date back to the weekly slot.
  async undo(shiftSlotId: string, date: string, seen: Date, adminId: string, now: Date): Promise<void> {
    if (!isChangeableDate(date, now)) throw new BadRequestException(SHIFT_DATE_SENTENCES.outOfRange)
    const noticeHours = await this.configDomainService.instanceConfig.getShiftDropNoticeHours()
    await this.underLock(shiftSlotId, date, async (tx, slot, stored) => {
      refuseIfNotSeen(stored, seen)
      // Another admin undid it first. (refuseIfNotSeen refuses that too; this tells the compiler `stored` is a row.)
      if (!stored) throw new ConflictException(SHIFT_DATE_SENTENCES.changed)
      await this.refuseIfTooLate(tx, slot, date, { reopens: stored.closed, noticeHours, now })
      await this.dateChanges.remove(tx, slot, stored, adminId)
    })
  }

  // AC-19: one transaction under the lock every booking of this shift takes, so a rider books before the change or reads
  // it, never in between. The slot and its change are read after the lock is held.
  private async underLock<T>(
    shiftSlotId: string,
    date: string,
    work: (tx: Prisma.TransactionClient, slot: ShiftSlot, stored: ShiftDateChange | null) => Promise<T>
  ): Promise<T> {
    return this.bookings.transaction(async (tx) => {
      await this.bookings.lockOccurrence(tx, shiftSlotId, date)
      const slot = await this.slotOnDate(shiftSlotId, date, tx)
      return work(tx, slot, await this.dateChanges.find(shiftSlotId, date, tx))
    })
  }

  private async slotOnDate(shiftSlotId: string, date: string, tx?: Prisma.TransactionClient): Promise<ShiftSlot> {
    const slot = await this.dateChanges.findSlot(shiftSlotId, tx)
    if (!slot || !isOnSchedule(slot, date)) throw new errors.NotFoundException(SHIFT_SENTENCES.notOnSchedule)
    return slot
  }

  private async refuseIfTooLate(
    tx: Prisma.TransactionClient,
    slot: ShiftSlot,
    date: string,
    { reopens, noticeHours, now }: { reopens: boolean; noticeHours: number; now: Date }
  ): Promise<void> {
    const earliest = await this.dateChanges.earliestBookedStart(slot.id, date, tx)
    if (hasStarted(occurrenceTimes(date, slot).startsAt, earliest, now)) {
      throw new ConflictException(SHIFT_SENTENCES.started)
    }
    if (reopens && reopenIsTooLate(earliest, noticeHours, now)) {
      throw new ConflictException(SHIFT_DATE_SENTENCES.reopenTooLate)
    }
  }
}

function refuseIfNotSeen(stored: ShiftDateChange | null, seen: Date | null): void {
  if ((stored?.updatedAt.getTime() ?? null) !== (seen?.getTime() ?? null)) {
    throw new ConflictException(SHIFT_DATE_SENTENCES.changed)
  }
}

function isOnSchedule(slot: { removedAt: Date | null; weekday: number }, date: string): boolean {
  return slot.removedAt === null && slot.weekday === isoWeekday(date)
}

// AC-10: a shift has started at the slot's start, or at the own start of any booking on it (a booking keeps the times it
// was made with, spec 0027).
function hasStarted(slotStartsAt: Date, earliestBooked: Date | null, now: Date): boolean {
  return slotStartsAt <= now || (earliestBooked !== null && earliestBooked <= now)
}

// AC-13: once the drop notice has passed for a booked rider, they were told they can drop until the start.
function reopenIsTooLate(earliestBooked: Date | null, noticeHours: number, now: Date): boolean {
  return earliestBooked !== null && now > dropDeadline(earliestBooked, noticeHours)
}

function earliestStart(places: BookedPlace[]): Date | null {
  return places.length === 0 ? null : new Date(Math.min(...places.map((place) => place.startsAt.getTime())))
}

function byName(places: BookedPlace[]): BookedPlace[] {
  return [...places].sort(
    (a, b) => GREEK_ORDER.compare(a.name, b.name) || (a.courierId < b.courierId ? -1 : a.courierId > b.courierId ? 1 : 0)
  )
}

// One shift of the list, or null when there is nothing to show on this date.
function comingShift(input: {
  slot: ShiftSlot
  date: string
  booked: BookedPlace[]
  change: ShiftDateChange | null
  shiftsEnabled: boolean
  now: Date
}): ComingShift | null {
  const { slot, date, booked, change, shiftsEnabled, now } = input
  const onSchedule = isOnSchedule(slot, date)
  const stillBooked = booked.some((place) => place.endsAt > now)
  const slotTimes = occurrenceTimes(date, slot)
  // `endsAt <= startsAt` only happens to a slot inside the hour skipped when the clocks go forward (row 78 review).
  const slotIsComing = onSchedule && slotTimes.endsAt > now && slotTimes.endsAt > slotTimes.startsAt
  if (!slotIsComing && !stillBooked) return null
  // AC-5: the slot was removed or moved, so the times left are those the riders booked.
  const { startsAt, endsAt } = onSchedule ? slotTimes : bookedTimes(booked)
  const started = hasStarted(startsAt, earliestStart(booked), now)
  const rules = dateRules(slot, change)
  const taken = booked.length
  // Off the schedule nobody can book, so there is no limit, no free place and no minimum.
  const limits = onSchedule
    ? { riderCap: rules.riderCap, usualRiderCap: slot.riderCap, minRiders: rules.minRiders }
    : { riderCap: 0, usualRiderCap: 0, minRiders: null }
  return {
    shiftSlotId: slot.id,
    date,
    startsAt,
    endsAt,
    startTime: athensClock(startsAt, date),
    endTime: athensClock(endsAt, date),
    started,
    onSchedule,
    closed: rules.closed,
    note: change?.note ?? null,
    ...limits,
    placesTaken: taken,
    placesFree: placesFree(limits.riderCap, taken),
    cover: rules.closed || !onSchedule || !shiftsEnabled ? null : coverOf(taken, limits.minRiders),
    changeSeen: change?.updatedAt ?? null,
    riders: byName(booked).map((place) => ({
      courierId: place.courierId,
      name: place.name,
      swapOffered: place.swapOffered && !started && !rules.closed,
      ownTimes: ownTimesOf(place, { startsAt, endsAt }),
    })),
  }
}

// From the earliest start to the latest end; `booked` is never empty here.
function bookedTimes(booked: BookedPlace[]): { startsAt: Date; endsAt: Date } {
  return {
    startsAt: new Date(Math.min(...booked.map((place) => place.startsAt.getTime()))),
    endsAt: new Date(Math.max(...booked.map((place) => place.endsAt.getTime()))),
  }
}

function ownTimesOf(place: BookedPlace, shift: { startsAt: Date; endsAt: Date }): ComingShiftRider['ownTimes'] {
  const same =
    place.startsAt.getTime() === shift.startsAt.getTime() && place.endsAt.getTime() === shift.endsAt.getTime()
  if (same) return null
  return { startTime: athensClock(place.startsAt, place.date), endTime: athensClock(place.endsAt, place.date) }
}

// AC-4: nobody booked, or fewer than the co-op wants. A fact about the shift, never about a rider.
function coverOf(taken: number, minRiders: number | null): ShiftCover | null {
  if (taken === 0) return 'EMPTY'
  return minRiders !== null && taken < minRiders ? 'BELOW_MINIMUM' : null
}

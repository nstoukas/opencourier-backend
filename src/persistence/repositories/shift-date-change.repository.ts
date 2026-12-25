import { Injectable } from '@nestjs/common'
import { EnumShiftBookingStatus, EnumShiftSlotChangeAction, Prisma, ShiftDateChange, ShiftSlot } from '@prisma/types'
import { DateChangeValues } from 'src/domains/shift/date-rules'
import { SHIFT_DATE_KEY } from 'src/shared-types/rider-facing-settings'
import { PrismaService } from '../../services/prisma/prisma.service'
import { EntityRepository } from '../EntityRepository'
import { writeSettingChange } from './setting-change.repository'

// One booked place as the dashboard's lists read it: the rider's name and nothing else about them (AC-3).
export interface BookedPlace {
  shiftSlotId: string
  date: string
  startsAt: Date
  endsAt: Date
  swapOffered: boolean
  courierId: string
  name: string
}

// What both histories keep for one date (spec 0111): the change and the slot's times on that date.
type DateRecord = DateChangeValues & { date: string; startMinute: number; endMinute: number }

export type DateChangeWithSlot = ShiftDateChange & { shiftSlot: ShiftSlot }

type Reader = Prisma.TransactionClient | PrismaService

// Spec 0111 (row 415): the dates on which a weekly slot differs, and the read of who is booked. A write runs inside the
// caller's transaction, after ShiftBookingRepository.lockOccurrence, so closing and booking never happen at once.
@Injectable()
export class ShiftDateChangeRepository extends EntityRepository {
  constructor(prisma: PrismaService) {
    super(prisma)
  }

  async find(shiftSlotId: string, date: string, tx: Reader = this.prisma): Promise<ShiftDateChange | null> {
    // `shiftSlotId_date` is the name Prisma gives the unique pair (@@unique([shiftSlotId, date])).
    return tx.shiftDateChange.findUnique({ where: { shiftSlotId_date: { shiftSlotId, date } } })
  }

  // The changes of these dates, keyed "slotId:date" as ShiftBookingRepository.placesTaken is.
  async onDates(dates: string[]): Promise<Map<string, ShiftDateChange>> {
    const rows = await this.prisma.shiftDateChange.findMany({ where: { date: { in: dates } } })
    return new Map(rows.map((row) => [`${row.shiftSlotId}:${row.date}`, row]))
  }

  // AC-14: changes after `date`, on slots that are not removed, soonest first.
  async after(date: string): Promise<DateChangeWithSlot[]> {
    return this.prisma.shiftDateChange.findMany({
      where: { date: { gt: date }, shiftSlot: { removedAt: null } },
      include: { shiftSlot: true },
      orderBy: [{ date: 'asc' }, { shiftSlot: { startMinute: 'asc' } }, { id: 'asc' }],
    })
  }

  // The slot, read inside the write's transaction, so its times and limit are the ones in force.
  async findSlot(shiftSlotId: string, tx: Reader = this.prisma): Promise<ShiftSlot | null> {
    return tx.shiftSlot.findUnique({ where: { id: shiftSlotId } })
  }

  // Every BOOKED place on these dates. Only the named columns are read: no phone and no booking time (AC-3).
  async bookedPlaces(where: { dates: string[]; shiftSlotId?: string }): Promise<BookedPlace[]> {
    const rows = await this.prisma.shiftBooking.findMany({
      where: { status: EnumShiftBookingStatus.BOOKED, date: { in: where.dates }, shiftSlotId: where.shiftSlotId },
      select: {
        shiftSlotId: true,
        date: true,
        startsAt: true,
        endsAt: true,
        swapOfferedAt: true,
        courierId: true,
        courier: { select: { firstName: true, lastName: true } },
      },
    })
    return rows.map((row) => ({
      shiftSlotId: row.shiftSlotId,
      date: row.date,
      startsAt: row.startsAt,
      endsAt: row.endsAt,
      swapOffered: row.swapOfferedAt !== null,
      courierId: row.courierId,
      name: `${row.courier.firstName} ${row.courier.lastName}`.trim(),
    }))
  }

  // The earliest start among the BOOKED places of one shift; null when nobody is booked.
  async earliestBookedStart(shiftSlotId: string, date: string, tx: Reader = this.prisma): Promise<Date | null> {
    const first = await tx.shiftBooking.findFirst({
      where: { shiftSlotId, date, status: EnumShiftBookingStatus.BOOKED },
      orderBy: { startsAt: 'asc' },
      select: { startsAt: true },
    })
    return first?.startsAt ?? null
  }

  // `stored` is the row the caller read under the lock, null when the date was as usual.
  async save(
    tx: Prisma.TransactionClient,
    slot: ShiftSlot,
    date: string,
    stored: ShiftDateChange | null,
    next: DateChangeValues,
    changedByUserId: string
  ): Promise<ShiftDateChange> {
    const before = await this.recordOf(tx, slot, stored)
    const saved = await tx.shiftDateChange.upsert({
      where: { shiftSlotId_date: { shiftSlotId: slot.id, date } },
      create: { shiftSlotId: slot.id, date, ...next, changedByUserId },
      update: { ...next, changedByUserId },
    })
    const after = { date, startMinute: slot.startMinute, endMinute: slot.endMinute, ...next }
    await this.record(tx, slot.id, EnumShiftSlotChangeAction.DATE_CHANGED, before, after, changedByUserId)
    return saved
  }

  // Puts the date back to the weekly slot (AC-13).
  async remove(
    tx: Prisma.TransactionClient,
    slot: ShiftSlot,
    stored: ShiftDateChange,
    changedByUserId: string
  ): Promise<void> {
    const before = await this.recordOf(tx, slot, stored)
    await tx.shiftDateChange.delete({ where: { id: stored.id } })
    await this.record(tx, slot.id, EnumShiftSlotChangeAction.DATE_RESTORED, before, null, changedByUserId)
  }

  // The stored change as the histories keep it, with the times its own record had (the slot may have moved since).
  private async recordOf(
    tx: Prisma.TransactionClient,
    slot: ShiftSlot,
    stored: ShiftDateChange | null
  ): Promise<DateRecord | null> {
    if (!stored) return null
    const rows = await tx.shiftSlotChange.findMany({
      where: { shiftSlotId: slot.id, action: EnumShiftSlotChangeAction.DATE_CHANGED },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { after: true },
    })
    // `as unknown as`: the column is Json, and only `save` above writes this action.
    const records = rows.map((row) => row.after as unknown as DateRecord | null)
    const last = records.find((record) => record?.date === stored.date) ?? slot
    return {
      date: stored.date,
      startMinute: last.startMinute,
      endMinute: last.endMinute,
      closed: stored.closed,
      riderCap: stored.riderCap,
      note: stored.note,
    }
  }

  // AC-17: the slot's own History, with the admin, and the settings record riders read (which never shows them who).
  private async record(
    tx: Prisma.TransactionClient,
    shiftSlotId: string,
    action: EnumShiftSlotChangeAction,
    before: DateRecord | null,
    after: DateRecord | null,
    changedByUserId: string
  ): Promise<void> {
    await tx.shiftSlotChange.create({
      data: {
        shiftSlotId,
        action,
        changedByUserId,
        before: before ? { ...before } : Prisma.DbNull,
        after: after ? { ...after } : Prisma.DbNull,
      },
    })
    await writeSettingChange(tx, {
      key: SHIFT_DATE_KEY,
      subject: shiftSlotId,
      oldValue: before,
      newValue: after,
      changedByUserId,
    })
  }
}

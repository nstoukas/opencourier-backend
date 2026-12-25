import { ApiProperty } from '@nestjs/swagger'
import { ShiftDateChange } from '@prisma/types'
import {
  ComingShift,
  ComingShiftRider,
  ComingShifts,
  LaterDateChange,
  ShiftCover,
  ShiftOnDate,
} from 'src/services/shift-date/shift-date.service'

// Spec 0111 (row 415). Each field is copied by name, so nothing new about a rider can slip into an answer: a name, their
// page's id and their place on this shift, never a phone, a booking time or a number about them (AC-3).
class ComingShiftRiderAdminDto {
  @ApiProperty() courierId: string
  @ApiProperty() name: string
  @ApiProperty() swapOffered: boolean
  @ApiProperty({ type: Object, nullable: true, description: "The booking's own times, when not the shift's" })
  ownTimes: { startTime: string; endTime: string } | null

  constructor(rider: ComingShiftRider) {
    this.courierId = rider.courierId
    this.name = rider.name
    this.swapOffered = rider.swapOffered
    this.ownTimes = rider.ownTimes
      ? { startTime: rider.ownTimes.startTime, endTime: rider.ownTimes.endTime }
      : null
  }
}

class ComingShiftAdminDto {
  @ApiProperty() shiftSlotId: string
  @ApiProperty({ example: '2026-12-25' }) date: string
  @ApiProperty({ type: Date }) startsAt: Date
  @ApiProperty({ type: Date }) endsAt: Date
  @ApiProperty({ example: '18:00' }) startTime: string
  @ApiProperty({ example: '23:00' }) endTime: string
  @ApiProperty() started: boolean
  @ApiProperty({ description: 'False: the slot was removed or moved to another weekday' }) onSchedule: boolean
  @ApiProperty() closed: boolean
  @ApiProperty({ type: String, nullable: true }) note: string | null
  @ApiProperty() riderCap: number
  @ApiProperty() usualRiderCap: number
  @ApiProperty({ type: Number, nullable: true }) minRiders: number | null
  @ApiProperty() placesTaken: number
  @ApiProperty() placesFree: number
  @ApiProperty({ type: String, enum: ['EMPTY', 'BELOW_MINIMUM'], nullable: true }) cover: ShiftCover | null
  @ApiProperty({ type: Date, nullable: true }) changeSeen: Date | null
  @ApiProperty({ type: [ComingShiftRiderAdminDto] }) riders: ComingShiftRiderAdminDto[]

  constructor(shift: ComingShift) {
    this.shiftSlotId = shift.shiftSlotId
    this.date = shift.date
    this.startsAt = shift.startsAt
    this.endsAt = shift.endsAt
    this.startTime = shift.startTime
    this.endTime = shift.endTime
    this.started = shift.started
    this.onSchedule = shift.onSchedule
    this.closed = shift.closed
    this.note = shift.note
    this.riderCap = shift.riderCap
    this.usualRiderCap = shift.usualRiderCap
    this.minRiders = shift.minRiders
    this.placesTaken = shift.placesTaken
    this.placesFree = shift.placesFree
    this.cover = shift.cover
    this.changeSeen = shift.changeSeen
    this.riders = shift.riders.map((rider) => new ComingShiftRiderAdminDto(rider))
  }
}

class LaterDateChangeAdminDto {
  @ApiProperty() shiftSlotId: string
  @ApiProperty() date: string
  @ApiProperty() startTime: string
  @ApiProperty() endTime: string
  @ApiProperty() closed: boolean
  @ApiProperty() riderCap: number
  @ApiProperty() usualRiderCap: number
  @ApiProperty({ type: String, nullable: true }) note: string | null
  @ApiProperty({ type: Date }) changeSeen: Date

  constructor(change: LaterDateChange) {
    this.shiftSlotId = change.shiftSlotId
    this.date = change.date
    this.startTime = change.startTime
    this.endTime = change.endTime
    this.closed = change.closed
    this.riderCap = change.riderCap
    this.usualRiderCap = change.usualRiderCap
    this.note = change.note
    this.changeSeen = change.changeSeen
  }
}

export class ComingShiftsAdminDto {
  @ApiProperty({ type: Date }) serverNow: Date
  @ApiProperty({ type: [ComingShiftAdminDto] }) shifts: ComingShiftAdminDto[]
  @ApiProperty({ type: [LaterDateChangeAdminDto] }) laterChanges: LaterDateChangeAdminDto[]

  constructor(coming: ComingShifts) {
    this.serverNow = coming.serverNow
    this.shifts = coming.shifts.map((shift) => new ComingShiftAdminDto(shift))
    this.laterChanges = coming.laterChanges.map((change) => new LaterDateChangeAdminDto(change))
  }
}

// The change as stored: `riderCap` null means the slot's own limit (or closed).
export class ShiftDateChangeAdminDto {
  @ApiProperty() shiftSlotId: string
  @ApiProperty() date: string
  @ApiProperty() closed: boolean
  @ApiProperty({ type: Number, nullable: true }) riderCap: number | null
  @ApiProperty({ type: String, nullable: true }) note: string | null
  @ApiProperty({ type: Date, description: 'Sent back as `seen`' }) updatedAt: Date

  constructor(change: ShiftDateChange) {
    this.shiftSlotId = change.shiftSlotId
    this.date = change.date
    this.closed = change.closed
    this.riderCap = change.riderCap
    this.note = change.note
    this.updatedAt = change.updatedAt
  }
}

class BookedRiderAdminDto {
  @ApiProperty() courierId: string
  @ApiProperty() name: string

  constructor(rider: { courierId: string; name: string }) {
    this.courierId = rider.courierId
    this.name = rider.name
  }
}

export class ShiftOnDateAdminDto {
  @ApiProperty({ type: Date }) startsAt: Date
  @ApiProperty({ type: Date }) endsAt: Date
  @ApiProperty() usualRiderCap: number
  @ApiProperty({ type: Number, nullable: true }) minRiders: number | null
  @ApiProperty() started: boolean
  @ApiProperty({ description: 'A closed date that can no longer be reopened' }) reopenBlocked: boolean
  @ApiProperty({ type: [BookedRiderAdminDto] }) riders: BookedRiderAdminDto[]
  @ApiProperty({ type: ShiftDateChangeAdminDto, nullable: true }) change: ShiftDateChangeAdminDto | null

  constructor(shift: ShiftOnDate) {
    this.startsAt = shift.startsAt
    this.endsAt = shift.endsAt
    this.usualRiderCap = shift.usualRiderCap
    this.minRiders = shift.minRiders
    this.started = shift.started
    this.reopenBlocked = shift.reopenBlocked
    this.riders = shift.riders.map((rider) => new BookedRiderAdminDto(rider))
    this.change = shift.change ? new ShiftDateChangeAdminDto(shift.change) : null
  }
}

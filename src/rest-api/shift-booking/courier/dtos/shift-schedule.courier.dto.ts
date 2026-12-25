import { ApiProperty } from '@nestjs/swagger'
import { SentenceParams } from 'src/localization/coded-sentence'
import {
  MyShiftBooking,
  ShiftOccurrence,
  ShiftOfflineRecord,
  ShiftSchedule,
} from 'src/services/shift-booking/shift-booking.service'

// Spec 0027. Times come as text in Athens wall time (startTime, endTime, dropUntilText), so the app never
// formats an instant in its own zone. An open swap carries its booking id only, never who offered it.
export class ShiftOccurrenceCourierDto {
  @ApiProperty() shiftSlotId: string
  @ApiProperty({ example: '2026-11-06' }) date: string
  @ApiProperty({ type: Date }) startsAt: Date
  @ApiProperty({ type: Date }) endsAt: Date
  @ApiProperty({ example: '19:00' }) startTime: string
  @ApiProperty({ example: '23:00' }) endTime: string
  @ApiProperty() riderCap: number
  @ApiProperty() placesTaken: number
  @ApiProperty({ type: String, nullable: true }) myBookingId: string | null
  @ApiProperty({ type: Object, nullable: true }) openSwap: { bookingId: string } | null
  // Spec 0111: the co-op closed this date, or left a note about it, shown as typed. Never a minimum (AC-9).
  @ApiProperty() closed: boolean
  @ApiProperty({ type: String, nullable: true }) note: string | null

  constructor(occurrence: ShiftOccurrence) {
    this.shiftSlotId = occurrence.shiftSlotId
    this.date = occurrence.date
    this.startsAt = occurrence.startsAt
    this.endsAt = occurrence.endsAt
    this.startTime = occurrence.startTime
    this.endTime = occurrence.endTime
    this.riderCap = occurrence.riderCap
    this.placesTaken = occurrence.placesTaken
    this.myBookingId = occurrence.myBookingId
    this.openSwap = occurrence.openSwap ? { bookingId: occurrence.openSwap.bookingId } : null
    this.closed = occurrence.closed
    this.note = occurrence.note
  }
}

export class MyShiftBookingCourierDto {
  @ApiProperty() id: string
  @ApiProperty() shiftSlotId: string
  @ApiProperty() date: string
  @ApiProperty({ type: Date }) startsAt: Date
  @ApiProperty({ type: Date }) endsAt: Date
  @ApiProperty() startTime: string
  @ApiProperty() endTime: string
  @ApiProperty({ type: Date, nullable: true }) swapOfferedAt: Date | null
  @ApiProperty({ type: Date }) dropUntil: Date
  @ApiProperty({ example: '18:00 today' }) dropUntilText: string
  @ApiProperty() slotRemoved: boolean
  @ApiProperty() dateClosed: boolean
  @ApiProperty({ type: String, nullable: true }) dateNote: string | null

  constructor(booking: MyShiftBooking) {
    this.id = booking.id
    this.shiftSlotId = booking.shiftSlotId
    this.date = booking.date
    this.startsAt = booking.startsAt
    this.endsAt = booking.endsAt
    this.startTime = booking.startTime
    this.endTime = booking.endTime
    this.swapOfferedAt = booking.swapOfferedAt
    this.dropUntil = booking.dropUntil
    this.dropUntilText = booking.dropUntilText
    this.slotRemoved = booking.slotRemoved
    this.dateClosed = booking.dateClosed
    this.dateNote = booking.dateNote
  }
}

// Spec 0049 (AC-5, cross check 4): only the rider's own record, its time and the words built from its cause.
export class ShiftOfflineRecordCourierDto {
  @ApiProperty() id: string
  @ApiProperty({ type: Date }) offlineAt: Date
  @ApiProperty({
    example: 'You went Offline at 21:10 during your shift on Fri 20 Nov, 20:00 to 24:00: you switched to Offline.',
  })
  sentence: string
  // Row 387: the sentence as a code (a key of `server.notice`) and values, for the rider's language.
  @ApiProperty({ example: 'SHIFT_WENT_OFFLINE' }) messageCode: string
  @ApiProperty({ type: Object }) messageParams: SentenceParams
  @ApiProperty({ example: 'This changes nothing about your offers or pay.' }) noEffect: string
  @ApiProperty({ example: 'SHIFT_OFFLINE_NO_EFFECT' }) noEffectCode: string

  constructor(record: ShiftOfflineRecord) {
    this.id = record.id
    this.offlineAt = record.offlineAt
    this.sentence = record.sentence
    this.messageCode = record.messageCode
    this.messageParams = record.messageParams
    this.noEffect = record.noEffect
    this.noEffectCode = record.noEffectCode
  }
}

export class ShiftScheduleCourierDto {
  @ApiProperty({ type: Date }) serverNow: Date
  @ApiProperty({ type: [ShiftOccurrenceCourierDto] }) occurrences: ShiftOccurrenceCourierDto[]
  @ApiProperty({ type: [MyShiftBookingCourierDto] }) myBookings: MyShiftBookingCourierDto[]
  @ApiProperty({ type: [ShiftOfflineRecordCourierDto] }) offlineRecords: ShiftOfflineRecordCourierDto[]

  constructor(schedule: ShiftSchedule) {
    this.serverNow = schedule.serverNow
    this.occurrences = schedule.occurrences.map((occurrence) => new ShiftOccurrenceCourierDto(occurrence))
    this.myBookings = schedule.myBookings.map((booking) => new MyShiftBookingCourierDto(booking))
    this.offlineRecords = schedule.offlineRecords.map((record) => new ShiftOfflineRecordCourierDto(record))
  }
}

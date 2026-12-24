import { ApiProperty } from '@nestjs/swagger'

// What the rider's job screen needs from the co-op's settings (row 72, spec 0021): the dispatch line
// and the arrival radius. The rest of the instance settings are not the courier app's business.
export class ContactCourierDto {
  // null when no representative has set a dispatch number: the app then shows no dispatch button.
  @ApiProperty({ type: String, nullable: true })
  dispatchPhoneNumber: string | null

  // Spec 0021: metres from the restaurant or the customer that the app counts as arrived; 0 = off.
  @ApiProperty({ type: Number })
  arrivalRadiusMetres: number

  // Spec 0027: whether the co-op runs shifts, and the hours before a shift's start it may still be dropped.
  @ApiProperty({ type: Boolean })
  shiftsEnabled: boolean

  @ApiProperty({ type: Number })
  shiftDropNoticeHours: number

  // Spec 0053 (AC-8): the period the address notes notice states ("182 days (about 6 months)").
  @ApiProperty({ type: Number })
  addressNoteRetentionDays: number

  // Row 363: whether waiting at a restaurant is paid now, so the split screen promises pay only when it is.
  @ApiProperty({ type: Boolean })
  waitPayOn: boolean

  constructor(data: {
    dispatchPhoneNumber: string | null
    arrivalRadiusMetres: number
    shiftsEnabled: boolean
    shiftDropNoticeHours: number
    addressNoteRetentionDays: number
    waitPayOn: boolean
  }) {
    this.dispatchPhoneNumber = data.dispatchPhoneNumber
    this.arrivalRadiusMetres = data.arrivalRadiusMetres
    this.shiftsEnabled = data.shiftsEnabled
    this.shiftDropNoticeHours = data.shiftDropNoticeHours
    this.addressNoteRetentionDays = data.addressNoteRetentionDays
    this.waitPayOn = data.waitPayOn
  }
}

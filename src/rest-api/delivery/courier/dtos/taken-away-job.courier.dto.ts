import { ApiProperty } from '@nestjs/swagger'

// Spec 0070: what took the job away. REASSIGNED: an admin gave it to another rider. DISPATCH_STOP: a dispatch stop
// returned it to waiting.
export const TAKEN_AWAY_KINDS = ['REASSIGNED', 'DISPATCH_STOP'] as const
export type TakenAwayKind = (typeof TAKEN_AWAY_KINDS)[number]

// Spec 0070 (AC-1, AC-2, AC-4): a job taken away from the rider, for their card. An allow list: nothing about the
// customer, the admin's note or the rider it went to.
export class TakenAwayJobCourierDto {
  // The act's event id: one entry per taking away (AC-5), the key the phone remembers an OK by.
  @ApiProperty({ type: String })
  id: string

  @ApiProperty({ type: String })
  deliveryId: string

  @ApiProperty({ type: String, nullable: true })
  orderReference: string | null

  // The restaurant's business name, else its pickup name.
  @ApiProperty({ type: String })
  restaurantName: string

  @ApiProperty({ enum: TAKEN_AWAY_KINDS })
  kind: TakenAwayKind

  // When it was taken away (the act's occurredAt).
  @ApiProperty({ type: Date })
  takenAt: Date

  // Taken after pickup (only a Reassign can): the rider still has the food (AC-3).
  @ApiProperty({ type: Boolean })
  pickedUp: boolean

  // What the rider is paid for it, in cents, as paid (never 0 for a settled one); null when no payout row exists (AC-2).
  @ApiProperty({ type: Number, nullable: true })
  payAmount: number | null

  @ApiProperty({ type: String })
  currencyCode: string

  constructor(data: TakenAwayJobCourierDto) {
    this.id = data.id
    this.deliveryId = data.deliveryId
    this.orderReference = data.orderReference
    this.restaurantName = data.restaurantName
    this.kind = data.kind
    this.takenAt = data.takenAt
    this.pickedUp = data.pickedUp
    this.payAmount = data.payAmount
    this.currencyCode = data.currencyCode
  }
}

import { BoxSize } from '@prisma/types'
import { ApiProperty } from '@nestjs/swagger'
import {
  EnumCancelledBy,
  EnumDeliverableAction,
  EnumDeliveryStatus,
  EnumFoodOutcome,
  EnumPartnerChargeReason,
  EnumUndeliverableAction,
  Prisma,
} from '@prisma/types'
import { DeliveryEntity } from 'src/domains/delivery/entities/delivery.entity'
import { PICKED_UP_STATUSES } from 'src/domains/delivery/ready-signals'
import { LocationEntity } from 'src/domains/location/entities/location.entity'
import { DeliveryPickupPartnerDto } from './delivery-pickup.partner.dto'
import { DeliveryDropoffPartnerDto } from './delivery-dropoff.partner.dto'
import { DeliveryCourierPartnerDto } from './delivery-courier.partner.dto'
import { CourierEntity } from 'src/domains/courier/entities/courier.entity'
import { CourierSettingEntity } from 'src/domains/courier-setting/entities/courier-setting.entity'

export interface DeliveryPartnerDtoRelations {
  courierWithSettings: {
    courier: CourierEntity
    courierSettings: CourierSettingEntity | null
  } | null
  pickupLocation?: LocationEntity | null
  dropoffLocation?: LocationEntity | null
}

// Row 243: what this restaurant was charged for a cancel of its order. A class rather than an interface,
// because Swagger can only read @ApiProperty lines off a class, so the partner API documents its shape.
export class DeliveryPartnerChargeDto {
  @ApiProperty({ type: Number, description: 'Amount in cents' })
  amount!: number

  @ApiProperty({ type: String })
  currencyCode!: string

  @ApiProperty({ enum: EnumPartnerChargeReason })
  reason!: EnumPartnerChargeReason
}

// Spec 0110: a cancellation charge the co-op took back. Only what it was worth.
class DeliveryWaivedChargePartnerDto {
  @ApiProperty({ type: Number, description: 'Amount in cents' })
  amount!: number

  @ApiProperty({ type: String })
  currencyCode!: string
}

export class DeliveryPartnerDto implements Partial<DeliveryEntity> {
  @ApiProperty({ type: String })
  id!: string

  @ApiProperty({ type: String })
  quoteId!: string

  @ApiProperty({ type: DeliveryCourierPartnerDto, nullable: true })
  courier: DeliveryCourierPartnerDto | null

  @ApiProperty({ type: DeliveryPickupPartnerDto })
  pickup: DeliveryPickupPartnerDto

  @ApiProperty({ type: Date })
  pickupReadyAt?: Date | null

  // Spec 0023: the restaurant's current ready promise, and when it marked the food ready (both null
  // on orders made before this change).
  @ApiProperty({ type: Date, nullable: true })
  readyAt: Date | null

  @ApiProperty({ type: Date, nullable: true })
  foodReadyAt: Date | null

  // Spec 0043: the size the restaurant picked (or the default, when it sent none).
  @ApiProperty({ enum: BoxSize })
  boxSize: BoxSize

  // Spec 0046 (AC-6): the leg labels the restaurant sent, so its order history can group the legs of
  // one order (same orderReference) and see a leg that was never sent. Both null for a single delivery.
  @ApiProperty({ type: Number, nullable: true })
  legNumber: number | null

  @ApiProperty({ type: Number, nullable: true })
  legCount: number | null

  // Spec 0047 (AC-8, AC-10): SPLIT when the order was split at pickup (this is one of its legs), LEFT when the
  // rider left it unsplit and it was cancelled to send again with the right sizes; null otherwise.
  @ApiProperty({ type: String, nullable: true, enum: ['SPLIT', 'LEFT'] })
  splitOutcome: 'SPLIT' | 'LEFT' | null = null

  // Row 243, matching the admin answer of spec 0015 (AC-13): who asked for the cancel, the status it came
  // from and when. All three null unless the order was cancelled.
  @ApiProperty({ enum: EnumCancelledBy, nullable: true })
  cancelledBy: EnumCancelledBy | null

  @ApiProperty({ enum: EnumDeliveryStatus, nullable: true })
  cancelledFromStatus: EnumDeliveryStatus | null

  @ApiProperty({ type: Date, nullable: true })
  cancelledAt: Date | null

  // Row 386: what happened to food picked up before the cancel; null until it is recorded. Never the note, and no
  // time: foodOutcomeAt is when it was recorded, not when the food came back.
  @ApiProperty({ enum: EnumFoodOutcome, nullable: true })
  foodOutcome: EnumFoodOutcome | null

  // Row 243: this restaurant's CANCELLATION charge for this order, or null when there is none. The
  // controller fills it in (one read for a whole list), like splitOutcome above.
  // `type: () => ...` (a function) lets Swagger read the class above lazily, after it is defined.
  @ApiProperty({ type: () => DeliveryPartnerChargeDto, nullable: true })
  partnerCharge: DeliveryPartnerChargeDto | null = null

  // Spec 0110 (AC-16): that charge once the co-op took it back; `partnerCharge` is then null. Never the reason or who
  // did it: those stay with the co-op.
  @ApiProperty({ type: () => DeliveryWaivedChargePartnerDto, nullable: true })
  waivedCharge: DeliveryWaivedChargePartnerDto | null = null

  @ApiProperty({ type: Date })
  pickupDeadlineAt?: Date | null

  @ApiProperty({ type: DeliveryDropoffPartnerDto })
  dropoff: DeliveryDropoffPartnerDto

  @ApiProperty({ type: Date })
  dropoffReadyAt?: Date | null

  @ApiProperty({ type: Date, nullable: true })
  dropoffEta: Date | null

  @ApiProperty({ type: Date })
  dropoffDeadlineAt?: Date | null

  @ApiProperty({ enum: EnumDeliverableAction })
  deliverableAction: EnumDeliverableAction

  @ApiProperty({ enum: EnumUndeliverableAction, nullable: true })
  undeliverableAction: EnumUndeliverableAction | null

  @ApiProperty({ type: String, nullable: true })
  undeliverableReason: string | null

  @ApiProperty({ type: Boolean })
  requiresId: boolean

  @ApiProperty({ type: String, nullable: true })
  orderReference: string | null

  @ApiProperty({ type: Number, nullable: true })
  orderTotalValue: number | null

  @ApiProperty({ type: [Object], nullable: true })
  orderItems: Prisma.JsonValue | null

  @ApiProperty({ enum: EnumDeliveryStatus })
  status: EnumDeliveryStatus

  // Row 348: a rider has picked the food up, now or before. An order given to another rider after its pickup goes back to
  // looking for a rider, and its status alone would read as if the food were still at the restaurant.
  @ApiProperty({ type: Boolean, description: 'Whether a rider has already picked the food up' })
  foodLeftShop: boolean

  // Row 387: whether a rider ever took this order, so the restaurant's page offers a complaint only when there was one.
  // Sent on one order's own answer and the webhook, not in lists.
  @ApiProperty({ type: Boolean, required: false, description: 'Whether a rider ever took this order' })
  hadRider?: boolean

  @ApiProperty({ type: [String] })
  customerNotes: string[]

  @ApiProperty({ type: String })
  currencyCode: string

  @ApiProperty({ type: Number, nullable: true })
  totalCost: number | null

  @ApiProperty({ type: Number, nullable: true })
  fee: number | null

  @ApiProperty({ type: Number })
  tips: number

  @ApiProperty({ type: Number, nullable: true })
  totalCompensation: number | null

  // Spec 0112 (AC-19): the harsh weather supplement inside the price, in cents; 0 when none, and for a leg made by a
  // split, whose supplement is in its charge. `fillWeatherFees` reads it from the quote.
  @ApiProperty({ type: Number })
  weatherFee = 0

  @ApiProperty({ type: String, nullable: true })
  idempotencyKey: string | null

  @ApiProperty({ type: String, nullable: true })
  externalStoreId: string | null

  @ApiProperty({ type: Object, nullable: true })
  externalUserInfo: Prisma.JsonValue | null

  @ApiProperty({ type: String, nullable: true })
  externalId: string | null

  @ApiProperty({ type: String })
  deliveryQuoteId: string

  // Spec 0078 (AC-5): when the customer's details were erased; null while they are held. Once set, the customer's
  // fields are empty and the app shows "Customer details erased" in their place.
  @ApiProperty({ type: Date, nullable: true })
  customerErasedAt: Date | null

  @ApiProperty({ type: Date })
  createdAt: Date

  constructor(data: DeliveryEntity, relations?: DeliveryPartnerDtoRelations) {
    const { courierWithSettings, pickupLocation, dropoffLocation } = relations || {}

    this.id = data.id
    this.quoteId = data.deliveryQuoteId
    this.customerErasedAt = data.customerErasedAt ?? null
    this.createdAt = data.createdAt

    this.courier = courierWithSettings
      ? new DeliveryCourierPartnerDto(data, courierWithSettings.courier, courierWithSettings.courierSettings)
      : null
    if (pickupLocation) this.pickup = new DeliveryPickupPartnerDto(data, pickupLocation)
    if (dropoffLocation) this.dropoff = new DeliveryDropoffPartnerDto(data, dropoffLocation)

    this.pickupReadyAt = data.pickupReadyAt
    this.readyAt = data.readyAt ?? null
    this.foodReadyAt = data.foodReadyAt ?? null
    this.boxSize = data.boxSize
    this.legNumber = data.legNumber ?? null
    this.legCount = data.legCount ?? null
    this.pickupDeadlineAt = data.pickupDeadlineAt
    this.cancelledBy = data.cancelledBy ?? null
    this.cancelledFromStatus = data.cancelledFromStatus ?? null
    this.cancelledAt = data.cancelledAt ?? null
    this.foodOutcome = data.foodOutcome ?? null

    this.dropoffReadyAt = data.dropoffReadyAt
    this.dropoffEta = data.dropoffEta
    this.dropoffDeadlineAt = data.dropoffDeadlineAt

    this.deliverableAction = data.deliverableAction
    this.undeliverableAction = data.undeliverableAction
    this.undeliverableReason = data.undeliverableReason
    this.orderReference = data.orderReference
    this.orderTotalValue = data.orderTotalValue
    this.orderItems = data.orderItems
    this.status = data.status
    // What the status proves by itself; `fillFoodLeftShop` asks the record for the others.
    this.foodLeftShop = data.status === EnumDeliveryStatus.DROPPED_OFF || PICKED_UP_STATUSES.includes(data.status)
    this.customerNotes = data.customerNotes
    this.currencyCode = data.currencyCode
    this.totalCost = data.totalCost
    this.fee = data.fee
    this.tips = data.tips
    this.totalCompensation = data.totalCompensation
    this.idempotencyKey = data.idempotencyKey
    this.externalStoreId = data.externalStoreId
    this.externalUserInfo = data.externalUserInfo
    this.externalId = data.externalId
    this.requiresId = data.requiresId
    this.deliveryQuoteId = data.deliveryQuoteId
  }
}

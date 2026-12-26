import { OfferReasonAdminDto } from './offer-reason.admin.dto'
import { BoxSize } from '@prisma/types'
import { ApiProperty } from '@nestjs/swagger'
import { StackStopKind, stackStopsOf } from 'src/domains/delivery/stack'
import { addOnFigures, isAddOnOffer } from 'src/domains/delivery/add-on'
import {
  EnumCancelledBy,
  EnumCourierCompensationReason,
  EnumDeliverableAction,
  EnumDeliveryStatus,
  EnumFoodOutcome,
  EnumChargeWaivedCause,
  EnumPartnerChargeReason,
  EnumUndeliverableAction,
  Prisma,
} from '@prisma/types'
import { DeliveryEntity } from 'src/domains/delivery/entities/delivery.entity'
import { OrderLeg } from 'src/domains/delivery/legs'
import { DeliveryQuoteEntity } from 'src/domains/delivery-quote/entities/delivery-quote.entity'
import { PutBackRefusal } from 'src/domains/partner-billing/charge-correction'
import { DeliveryOfferView } from 'src/domains/delivery/types/delivery-offer-view.type'

// Spec 0046 (AC-6): one leg of the order, as the delivery page lists it.
// Spec 0048: one stop of a stack, picking an order up or handing it over.
export class StackStopAdminDto {
  @ApiProperty({ type: String })
  deliveryId: string

  @ApiProperty({ enum: ['PICKUP', 'DROPOFF'] })
  stop: StackStopKind
}

// Row 253: one payment to a rider on this delivery, whatever its reason, as the cancel summary lists it.
export class DeliveryPaymentAdminDto {
  @ApiProperty({ enum: EnumCourierCompensationReason })
  reason: EnumCourierCompensationReason

  @ApiProperty({ type: Number, description: 'cents' })
  amount: number

  @ApiProperty({ type: String })
  currencyCode: string

  @ApiProperty({ type: String })
  courierId: string

  @ApiProperty({ type: String, nullable: true })
  courierName: string | null

  // Spec 0068: a payout for a job taken away that was later counted inside the same rider's pay for this delivery.
  @ApiProperty({ type: Date, nullable: true })
  settledAt: Date | null

  @ApiProperty({ type: Date })
  createdAt: Date

  // Row 419: a cancelled job's pay whose offer had the harsh weather supplement and which left it out.
  @ApiProperty({ type: Boolean })
  withoutWeather: boolean
}

// The open bill a charge is on, enough to name it and to open the restaurant's month.
class DeliveryChargeBillAdminDto {
  @ApiProperty({ type: String })
  id: string

  @ApiProperty({ type: String, nullable: true })
  reference: string | null

  @ApiProperty({ type: Date })
  createdAt: Date

  @ApiProperty({ type: String, example: '2026-12' })
  month: string
}

// Row 253: one charge to the restaurant on this delivery, whatever its reason. Spec 0110: a waived one (taken back) stays
// on the list with who waived it and when.
export class DeliveryChargeAdminDto {
  @ApiProperty({ enum: EnumPartnerChargeReason })
  reason: EnumPartnerChargeReason

  @ApiProperty({ type: Number, description: 'cents' })
  amount: number

  @ApiProperty({ type: String })
  currencyCode: string

  @ApiProperty({ type: Date })
  createdAt: Date

  @ApiProperty({ type: Date, nullable: true })
  waivedAt: Date | null

  // LEG_ENDED: the app waived it, so there is no name and no reason (row 420).
  @ApiProperty({ enum: EnumChargeWaivedCause, nullable: true })
  waivedCause: EnumChargeWaivedCause | null

  @ApiProperty({ type: String, nullable: true })
  waivedByLabel: string | null

  // The rest is what waiving and putting back need, so only an admin is sent it (spec 0110, AC-15).
  @ApiProperty({ type: String, required: false })
  id?: string

  // Null on a waived charge: the text was erased, or the app waived it (LEG_ENDED).
  @ApiProperty({ type: String, nullable: true, required: false })
  waiveReason?: string | null

  @ApiProperty({ type: () => DeliveryChargeBillAdminDto, nullable: true, required: false })
  bill?: DeliveryChargeBillAdminDto | null

  // Null when a put back would be accepted now, else the code it would answer.
  @ApiProperty({ type: String, nullable: true, required: false })
  putBackRefusal?: PutBackRefusal | null
}

// Spec 0033: one charge for keeping a rider waiting. Spec 0110: with who waived it and when, if anyone did.
export interface WaitChargeAdminView {
  amount: number // cents
  currencyCode: string
  createdAt: Date
  waivedAt: Date | null
  waivedByLabel: string | null
}

export class OrderLegAdminDto {
  @ApiProperty({ type: String })
  id: string

  @ApiProperty({ type: Number })
  legNumber: number

  @ApiProperty({ enum: EnumDeliveryStatus })
  status: EnumDeliveryStatus

  @ApiProperty({ type: String, nullable: true })
  courierId: string | null

  @ApiProperty({ type: String, nullable: true })
  courierName: string | null

  constructor(leg: OrderLeg) {
    this.id = leg.id
    this.legNumber = leg.legNumber
    this.status = leg.status
    this.courierId = leg.courierId
    this.courierName = leg.courierName
  }
}

export class DeliveryAdminDto implements Partial<DeliveryEntity> {
  @ApiProperty({ type: String })
  id!: string

  @ApiProperty({ type: String })
  pickupName: string

  @ApiProperty({ type: String })
  pickupPhoneNumber: string

  @ApiProperty({ type: String })
  pickupBusinessName: string

  @ApiProperty({ type: String, nullable: true })
  pickupNotes: string | null

  @ApiProperty({ type: String, nullable: true })
  pickupVerification: Prisma.JsonValue | null

  @ApiProperty({ type: String })
  pickupLocationId: string

  @ApiProperty({ type: Date })
  pickupReadyAt?: Date | null

  @ApiProperty({ type: Date })
  pickupDeadlineAt?: Date | null

  // Spec 0043 (AC-8): the size, the box units it was given at creation, and whether no size was sent.
  @ApiProperty({ enum: BoxSize })
  boxSize: BoxSize

  @ApiProperty({ type: Number })
  boxUnits: number

  @ApiProperty({ type: Boolean })
  boxSizeAssumed: boolean

  // Spec 0046 (AC-6): "Leg 1 of 2" on the list and the page. Both null for a single delivery.
  @ApiProperty({ type: Number, nullable: true })
  legNumber: number | null

  @ApiProperty({ type: Number, nullable: true })
  legCount: number | null

  // Spec 0046 (AC-6, cross check 5): every leg of this order (same restaurant and orderReference), this
  // one included, with its status and rider; and the leg numbers never created. Only the delivery page
  // sends them; empty elsewhere and for a single delivery.
  @ApiProperty({ type: () => OrderLegAdminDto, isArray: true })
  orderLegs: OrderLegAdminDto[] = []

  @ApiProperty({ type: Number, isArray: true })
  missingLegNumbers: number[] = []

  // Row 253: every payment to a rider and every charge to the restaurant on this delivery, oldest first, so the cancel
  // summary shows money that moved before the cancel (a reassign's award, a split leg's charge). Only the delivery page
  // sends them, and only for a cancelled delivery. Elsewhere they stay undefined (left out of the answer), so "no
  // payments" (an empty list) and "not sent" (no field) stay apart. `?` marks a field that may be missing.
  @ApiProperty({ type: () => DeliveryPaymentAdminDto, isArray: true, required: false })
  payments?: DeliveryPaymentAdminDto[]

  @ApiProperty({ type: () => DeliveryChargeAdminDto, isArray: true, required: false })
  charges?: DeliveryChargeAdminDto[]

  // Row 364: the two addresses on one line. Only the delivery page sends them (left out elsewhere); null when nothing is
  // known, and for the drop off once the customer's details were erased.
  @ApiProperty({ type: String, nullable: true, required: false })
  pickupAddress?: string | null

  @ApiProperty({ type: String, nullable: true, required: false })
  dropoffAddress?: string | null

  @ApiProperty({ type: String })
  dropoffName: string

  @ApiProperty({ type: String })
  dropoffPhoneNumber: string

  @ApiProperty({ type: Object, nullable: true })
  dropoffBusinessName: string | null

  @ApiProperty({ type: String, nullable: true })
  dropoffNotes: string | null

  @ApiProperty({ type: String, nullable: true })
  dropoffSellerNotes: string | null

  // Spec 0016: the floor and the name on the doorbell, as the restaurant sent them.
  @ApiProperty({ type: String, nullable: true })
  dropoffFloor: string | null

  @ApiProperty({ type: String, nullable: true })
  dropoffDoorbell: string | null

  @ApiProperty({ type: Object, nullable: true })
  dropoffVerification: Prisma.JsonValue | null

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

  @ApiProperty({ type: String })
  dropoffLocationId: string

  @ApiProperty({ type: [String] })
  deliveryTypes: string[]

  @ApiProperty({ type: Boolean })
  requiresDropoffSignature: boolean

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

  @ApiProperty({ type: [String] })
  customerNotes: string[]

  @ApiProperty({ type: String })
  currencyCode: string

  @ApiProperty({ type: Number, nullable: true })
  totalCost: number | null

  @ApiProperty({ type: Number, nullable: true })
  fee: number | null

  @ApiProperty({ type: Number, nullable: true })
  pay: number | null

  @ApiProperty({ type: Number })
  tips: number

  @ApiProperty({ type: Number, nullable: true })
  totalCompensation: number | null

  // The two parts of the rider's pay, from the delivery's quote (spec 0001). Only the
  // get by id endpoint loads the quote; every other endpoint sends null here.
  @ApiProperty({ type: Number, nullable: true })
  baseFee: number | null

  @ApiProperty({ type: Number, nullable: true })
  distanceFee: number | null

  // Spec 0112: the third part, the harsh weather supplement.
  @ApiProperty({ type: Number, nullable: true })
  weatherPercent: number | null

  @ApiProperty({ type: Number, nullable: true })
  weatherFee: number | null

  @ApiProperty({ type: Number, nullable: true })
  feePercentage: number | null

  @ApiProperty({ type: [String] })
  pickupTypes: string[]

  @ApiProperty({ type: String, nullable: true })
  imageType: string | null

  @ApiProperty({ type: String, nullable: true })
  imageName: string | null

  @ApiProperty({ type: Buffer, nullable: true })
  imageData: Buffer | null

  @ApiProperty({ type: String, nullable: true })
  idempotencyKey: string | null

  @ApiProperty({ type: String, nullable: true })
  externalStoreId: string | null

  @ApiProperty({ type: Object, nullable: true })
  returnVerification: Prisma.JsonValue | null

  @ApiProperty({ type: Object, nullable: true })
  externalUserInfo: Prisma.JsonValue | null

  @ApiProperty({ type: String, nullable: true })
  externalId: string | null

  @ApiProperty({ type: String, nullable: true })
  courierId: string | null

  @ApiProperty({ type: String, nullable: true })
  matchedCourierId: string | null

  @ApiProperty({ type: String, nullable: true })
  partnerId: string | null

  @ApiProperty({ type: String })
  deliveryQuoteId: string

  // Spec 0078 (AC-5): when the customer's details were erased; null while they are held. Once set, the customer's
  // fields are empty and the app shows "Customer details erased" in their place.
  @ApiProperty({ type: Date, nullable: true })
  customerErasedAt: Date | null

  @ApiProperty({ type: Date })
  createdAt: Date

  // Spec 0002, AC-11: the admin Offer column. An open offer shows who holds it and since when; a
  // delivery nobody could take shows since when it has waited. These name a rider only for the
  // offer they hold right now, never a history or a count (value 5).
  @ApiProperty({ type: Date, nullable: true })
  offeredAt: Date | null

  @ApiProperty({ type: Date, nullable: true })
  offerExpiresAt: Date | null

  // Spec 0048 (AC-4, cross check 7): the id two stacked deliveries share; kept after the accept as the link.
  @ApiProperty({ type: String, nullable: true })
  offerGroupId: string | null

  // Spec 0048 (AC-12): the order of the stack's four stops while the pair is with one rider; null otherwise.
  @ApiProperty({ type: () => StackStopAdminDto, isArray: true, nullable: true })
  stackStops: StackStopAdminDto[] | null

  // Spec 0048 (row 81, AC-12): true while this is an open add on offer to a rider on a job (its stackStops
  // name the job). addOnExtraKm/Minutes: what this delivery's LAST add on offer added, kept after that offer
  // ended as the record (null if never offered as an add on). They describe that offer, not the delivery's
  // state now: read them only beside the ADD_ON offer reason they belong to (review fix wording).
  @ApiProperty({ type: Boolean })
  addOn: boolean

  @ApiProperty({ type: Number, nullable: true })
  addOnExtraKm: number | null

  @ApiProperty({ type: Number, nullable: true })
  addOnExtraMinutes: number | null

  // The rider currently offered this delivery, while it is still looking for a rider.
  @ApiProperty({ type: String, nullable: true })
  matchedCourierName: string | null

  // Start of the current wait for a free rider (the latest NO_COURIER_AVAILABLE), while nobody is offered.
  @ApiProperty({ type: Date, nullable: true })
  waitingForCourierSince: Date | null

  // Spec 0015, AC-13: a cancellation, who asked for it and what happened to the food. The rider's
  // award is in the events (COURIER_PAID_FOR_CANCELLATION); the restaurant's charge is below.
  @ApiProperty({ enum: EnumCancelledBy, nullable: true })
  cancelledBy: EnumCancelledBy | null

  @ApiProperty({ enum: EnumDeliveryStatus, nullable: true })
  cancelledFromStatus: EnumDeliveryStatus | null

  @ApiProperty({ type: Date, nullable: true })
  cancelledAt: Date | null

  @ApiProperty({ enum: EnumFoodOutcome, nullable: true })
  foodOutcome: EnumFoodOutcome | null

  @ApiProperty({ type: Date, nullable: true })
  foodOutcomeAt: Date | null

  // Only the get by id endpoint loads it; null elsewhere, when there is no charge, and when it was waived (spec 0110).
  @ApiProperty({ type: Object, nullable: true })
  partnerCharge: { amount: number; currencyCode: string; createdAt: Date } | null

  // Spec 0033. Only the get by id endpoint loads it; empty elsewhere and when nothing was charged.
  @ApiProperty({ type: Object, isArray: true })
  waitCharges: WaitChargeAdminView[]

  // Spec 0044 (AC-8): why each offer went to its rider, oldest first. Only the delivery page sends them.
  @ApiProperty({ type: [OfferReasonAdminDto] })
  offerReasons: OfferReasonAdminDto[]

  // Spec 0069 (AC-4): whether the rider this delivery is offered to holds a job now (the Withdraw dialog's Offline tick is
  // then disabled). Only the delivery page sends it; null when nobody is offered it.
  @ApiProperty({ type: Boolean, nullable: true, required: false })
  offeredRiderHasJob?: boolean | null

  // `quote?` = optional: the list and event endpoints build this DTO without loading a quote.
  // `offerView?` = optional too: only the list and get by id endpoints look the rider name up.
  constructor(
    data: DeliveryEntity,
    quote?: DeliveryQuoteEntity,
    offerView?: DeliveryOfferView,
    partnerCharge?: { amount: number; currencyCode: string; createdAt: Date } | null,
    waitCharges: WaitChargeAdminView[] = [],
    offerReasons: OfferReasonAdminDto[] = []
  ) {
    this.id = data.id
    this.pickupName = data.pickupName
    this.pickupPhoneNumber = data.pickupPhoneNumber
    this.pickupBusinessName = data.pickupBusinessName
    this.pickupNotes = data.pickupNotes
    this.pickupVerification = data.pickupVerification
    this.pickupLocationId = data.pickupLocationId
    this.pickupReadyAt = data.pickupReadyAt
    this.pickupDeadlineAt = data.pickupDeadlineAt
    this.boxSize = data.boxSize
    this.boxUnits = data.boxUnits
    this.boxSizeAssumed = data.boxSizeAssumed
    this.legNumber = data.legNumber ?? null
    this.legCount = data.legCount ?? null

    this.dropoffName = data.dropoffName
    this.dropoffPhoneNumber = data.dropoffPhoneNumber
    this.dropoffBusinessName = data.dropoffBusinessName
    this.dropoffNotes = data.dropoffNotes
    this.dropoffSellerNotes = data.dropoffSellerNotes
    this.dropoffFloor = data.dropoffFloor
    this.dropoffDoorbell = data.dropoffDoorbell
    this.dropoffVerification = data.dropoffVerification
    this.dropoffReadyAt = data.dropoffReadyAt
    this.dropoffEta = data.dropoffEta
    this.dropoffDeadlineAt = data.dropoffDeadlineAt

    this.deliverableAction = data.deliverableAction
    this.undeliverableAction = data.undeliverableAction
    this.undeliverableReason = data.undeliverableReason
    this.dropoffLocationId = data.dropoffLocationId
    this.deliveryTypes = data.deliveryTypes
    this.requiresDropoffSignature = data.requiresDropoffSignature
    this.requiresId = data.requiresId
    this.orderReference = data.orderReference
    this.orderTotalValue = data.orderTotalValue
    this.orderItems = data.orderItems
    this.status = data.status
    this.customerNotes = data.customerNotes
    this.currencyCode = data.currencyCode
    this.totalCost = data.totalCost
    this.fee = data.fee
    this.pay = data.pay
    this.tips = data.tips
    this.totalCompensation = data.totalCompensation
    this.baseFee = quote?.baseFee ?? null
    this.distanceFee = quote?.distanceFee ?? null
    this.weatherPercent = quote?.weatherPercent ?? null
    this.weatherFee = quote?.weatherFee ?? null
    this.feePercentage = data.feePercentage
    this.pickupTypes = data.pickupTypes
    this.imageType = data.imageType
    this.imageName = data.imageName
    this.imageData = data.imageData
    this.idempotencyKey = data.idempotencyKey
    this.externalStoreId = data.externalStoreId
    this.returnVerification = data.returnVerification
    this.externalUserInfo = data.externalUserInfo
    this.externalId = data.externalId
    this.courierId = data.courierId
    this.matchedCourierId = data.matchedCourierId
    this.partnerId = data.partnerId
    this.deliveryQuoteId = data.deliveryQuoteId

    this.customerErasedAt = data.customerErasedAt ?? null
    this.createdAt = data.createdAt

    this.offeredAt = data.offeredAt
    this.offerExpiresAt = data.offerExpiresAt
    this.offerGroupId = data.offerGroupId ?? null
    this.stackStops = stackStopsOf(data.stopSequence)
    this.addOn = isAddOnOffer(data)
    const figures = addOnFigures(data.addOnExtraMetres ?? null, data.addOnExtraSeconds ?? null)
    this.addOnExtraKm = figures?.extraKm ?? null
    this.addOnExtraMinutes = figures?.extraMinutes ?? null
    this.matchedCourierName = offerView?.matchedCourierName ?? null
    this.waitingForCourierSince = offerView?.waitingForCourierSince ?? null
    this.cancelledBy = data.cancelledBy ?? null
    this.cancelledFromStatus = data.cancelledFromStatus ?? null
    this.cancelledAt = data.cancelledAt ?? null
    this.foodOutcome = data.foodOutcome ?? null
    this.foodOutcomeAt = data.foodOutcomeAt ?? null
    this.partnerCharge = partnerCharge ?? null
    this.waitCharges = waitCharges
    this.offerReasons = offerReasons
  }
}

// Spec 0069 (AC-4): a withdraw's answer: the delivery, and whether the rider was set Offline as asked (false when not
// asked, or when the Offline step failed after the withdraw landed; the withdraw stands either way).
export class DeliveryWithdrawOfferAdminDto extends DeliveryAdminDto {
  @ApiProperty({ type: Boolean })
  riderSetOffline: boolean

  constructor(delivery: DeliveryEntity, riderSetOffline: boolean) {
    super(delivery)
    this.riderSetOffline = riderSetOffline
  }
}

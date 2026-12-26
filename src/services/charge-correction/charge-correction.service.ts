import { BadRequestException, ConflictException, HttpStatus, Injectable, Logger } from '@nestjs/common'
import cuid from 'cuid'
import {
  EnumCancelledBy,
  EnumChargeWaivedCause,
  EnumDeliveryEventSource,
  EnumDeliveryEventType,
  EnumEventActor,
  EnumPartnerChargeReason,
  PartnerCharge,
  Prisma,
} from '@prisma/types'
import { eventText } from 'src/domains/delivery-event/event-text'
import { DeliveryEntity } from 'src/domains/delivery/entities/delivery.entity'
import { supplementOfOrder } from 'src/domains/delivery-quote/rider-pay'
import {
  CancelledOrder,
  ChargeEffect,
  CorrectionPlan,
  CorrectionRefusal,
  PutBackRefusal,
  isBilled,
  isCancelled,
  planCorrection,
  putBackRefusal,
} from 'src/domains/partner-billing/charge-correction'
import { AdminLabelSource, adminLabel } from 'src/domains/user/admin-label'
import { refusalBody } from 'src/localization/coded-sentence'
import { translate } from 'src/localization/translate'
import { DeliveryEventRepository } from 'src/persistence/repositories/delivery-event.repository'
import { DeliveryQuoteRepository } from 'src/persistence/repositories/delivery-quote.repository'
import { DeliveryRepository } from 'src/persistence/repositories/delivery.repository'
import {
  PartnerChargeRepository,
  lockIfCancelledByRestaurant,
} from 'src/persistence/repositories/partner-charge.repository'
import { RemovalRequestRepository } from 'src/persistence/repositories/removal-request.repository'
import { DeliveryEventService } from 'src/services/delivery-event/delivery-event.service'
import { BilledChargeLine, PartnerBillingService } from 'src/services/partner-billing/partner-billing.service'
import { DeliveryCancellationCorrectedEvent, DeliveryEvent } from 'src/shared-types/delivery-events'

type Refusal =
  | CorrectionRefusal
  | PutBackRefusal
  | 'CORRECTION_NOT_CANCELLED'
  | 'CORRECTION_OF_REMOVAL'
  | 'CORRECTION_CHANGED'
  | 'CHARGE_ALREADY_WAIVED'

// What each choice would do to the restaurant's charge, for the page to show before anything is confirmed (AC-5).
export interface CorrectionPreview {
  cancelledBy: EnumCancelledBy | null
  // Set when nothing about this cancel can be corrected; `choices` is then empty.
  blocked: 'CORRECTION_OF_REMOVAL' | null
  choices: {
    cancelledBy: EnumCancelledBy
    chargeEffect: ChargeEffect
    amount: number | null // cents
    currencyCode: string | null
    refusal: CorrectionRefusal | null
  }[]
  bill: { id: string; reference: string | null; createdAt: Date; month: string; partnerId: string } | null
}

export interface CorrectionInput {
  // Who cancelled and what happens to the charge, as the page showed them. Null: nobody was recorded.
  from: EnumCancelledBy | null
  to: EnumCancelledBy
  chargeEffect: ChargeEffect
  reason: string
}

// Spec 0110: an admin corrects who cancelled an order, or waives (takes back) a restaurant's charge, or puts it back.
// Each act and its one DeliveryEvent commit together (binding value 1). Nothing here reads or writes the rider's pay.
// Locks are always taken delivery first, then charge, so two acts can wait for each other but never both wait.
@Injectable()
export class ChargeCorrectionService {
  private readonly logger = new Logger(ChargeCorrectionService.name)

  constructor(
    private readonly deliveryRepository: DeliveryRepository,
    private readonly partnerChargeRepository: PartnerChargeRepository,
    private readonly removalRequestRepository: RemovalRequestRepository,
    private readonly deliveryEventService: DeliveryEventService,
    private readonly partnerBillingService: PartnerBillingService,
    // Spec 0112: last and optional for TypeScript only (tests that build this by hand); Nest always injects them.
    private readonly deliveryQuoteRepository?: DeliveryQuoteRepository,
    private readonly deliveryEventRepository?: DeliveryEventRepository
  ) {}

  // The order as the rules read it: its own fields, and the supplement on its quote if the rider was paid without it.
  private async withSupplement(delivery: DeliveryEntity): Promise<CancelledOrder & { id: string }> {
    const { weatherFee } = await supplementOfOrder(this.deliveryQuoteRepository, delivery.deliveryQuoteId)
    if (weatherFee === 0 || !(await this.riderPaidWithoutSupplement(delivery.id))) return { ...delivery, weatherFee: 0 }
    return { ...delivery, weatherFee }
  }

  // Read from the record of the pay, not guessed from who cancelled. A rider not paid yet (the pay failed and is tried
  // again later) is paid by who cancelled at that time: after a correction to the restaurant, with the supplement.
  private async riderPaidWithoutSupplement(deliveryId: string): Promise<boolean> {
    if (!this.deliveryEventRepository) return true
    const paid = await this.deliveryEventRepository.findLatestOfTypes(deliveryId, [
      EnumDeliveryEventType.COURIER_PAID_FOR_CANCELLATION,
    ])
    if (!paid) return false
    // The column is Json, so its shape is checked before it is read.
    const params = paid.messageParams as { weatherCents?: unknown } | null
    return !(typeof params?.weatherCents === 'number' && params.weatherCents > 0)
  }

  async previewCorrection(deliveryId: string): Promise<CorrectionPreview> {
    const delivery = await this.deliveryRepository.findByIdOrThrow(deliveryId)
    if (!isCancelled(delivery)) throw refused('CORRECTION_NOT_CANCELLED')
    const { cancelledBy } = delivery
    if (await this.removalRequestRepository.wasCancelledByRemoval(deliveryId)) {
      return { cancelledBy, blocked: 'CORRECTION_OF_REMOVAL', choices: [], bill: null }
    }
    const charge = await this.partnerChargeRepository.findCancellationChargeWithBill(deliveryId)
    const order = await this.withSupplement(delivery)
    const now = new Date()
    const others = Object.values(EnumCancelledBy).filter((who) => who !== cancelledBy)
    return {
      cancelledBy,
      blocked: null,
      choices: others.map((who) => {
        const { chargeEffect, amount, currencyCode, refusal } = planCorrection(order, charge, who, now)
        return { cancelledBy: who, chargeEffect, amount, currencyCode, refusal }
      }),
      bill: charge?.bill ?? null,
    }
  }

  // AC-1 to AC-5. The checks are in the order the spec lists the codes.
  async correct(
    deliveryId: string,
    input: CorrectionInput,
    admin: AdminLabelSource
  ): Promise<{ cancelledBy: EnumCancelledBy; chargeEffect: ChargeEffect }> {
    const { from, to } = input
    if (from === to) throw new BadRequestException('from and to must be different')
    const delivery = await this.deliveryRepository.findByIdOrThrow(deliveryId)
    if (!isCancelled(delivery)) throw refused('CORRECTION_NOT_CANCELLED')
    if (await this.removalRequestRepository.wasCancelledByRemoval(deliveryId)) throw refused('CORRECTION_OF_REMOVAL')

    const charge = await this.partnerChargeRepository.findByDeliveryId(deliveryId)
    const order = await this.withSupplement(delivery)
    const now = new Date()
    const plan = planCorrection(order, charge, to, now)
    if (delivery.cancelledBy !== from || plan.chargeEffect !== input.chargeEffect) throw refused('CORRECTION_CHANGED')
    if (plan.refusal) throw refused(plan.refusal)

    // A new charge's id is chosen here, because the event that names it is saved first.
    const chargeId = plan.chargeId ?? cuid()
    const written = await this.deliveryEventService.writeWithEvents(
      deliveryId,
      { cancelledBy: from },
      { cancelledBy: to },
      [{ event: correctedEvent(deliveryId, input, plan, chargeId), outcome: { transitionSuccessful: true } }],
      (tx) => this.moveCharge(tx, order, input, plan, chargeId, admin, now)
    )
    if (!written) throw refused('CORRECTION_CHANGED')

    this.logger.log(
      `CANCELLATION_CORRECTED ${JSON.stringify({
        deliveryId,
        from,
        to,
        chargeEffect: plan.chargeEffect,
        adminUserId: admin.id,
      })}`
    )
    return { cancelledBy: to, chargeEffect: plan.chargeEffect }
  }

  // The charge's part of a correction, in its transaction. The delivery's row is locked by now, so the charge is read
  // again and the plan worked out again: if another act landed since, this throws and all of the correction rolls back.
  private async moveCharge(
    tx: Prisma.TransactionClient,
    // As read before the correction: who cancelled is still the old value here.
    delivery: CancelledOrder & { id: string },
    { to, reason }: CorrectionInput,
    plan: CorrectionPlan,
    chargeId: string,
    admin: AdminLabelSource,
    now: Date
  ): Promise<void> {
    const charge = await this.partnerChargeRepository.findByDeliveryId(delivery.id, tx)
    const planNow = planCorrection(delivery, charge, to, now)
    if (planNow.chargeEffect !== plan.chargeEffect || planNow.chargeId !== plan.chargeId) {
      throw refused('CORRECTION_CHANGED')
    }
    if (planNow.refusal) throw refused(planNow.refusal)

    if (plan.chargeEffect === 'WAIVED') {
      const waiver = waiverBy(admin, EnumChargeWaivedCause.CORRECTION, reason)
      if (await this.partnerChargeRepository.waiveIfUnbilled(chargeId, waiver, tx)) return
      // A bill or another waiver took it a moment ago.
      const taken = await this.partnerChargeRepository.findByDeliveryId(delivery.id, tx)
      throw refused(taken && isBilled(taken) ? 'CHARGE_ON_BILL' : 'CORRECTION_CHANGED')
    }
    if (plan.chargeEffect === 'PUT_BACK') {
      const waivedAt = charge?.waivedAt
      if (waivedAt && (await this.partnerChargeRepository.putBackIfWaived(chargeId, waivedAt, tx))) return
      throw refused('CORRECTION_CHANGED')
    }
    if (plan.chargeEffect === 'ADDED') {
      // planCorrection only adds a charge to an order that has a restaurant; this tells TypeScript so.
      if (!delivery.partnerId) throw refused('CORRECTION_CHANGED')
      await this.partnerChargeRepository.createCancellationCharge(
        {
          id: chargeId,
          partnerId: delivery.partnerId,
          deliveryId: delivery.id,
          amount: planNow.amount ?? 0,
          currencyCode: delivery.currencyCode,
          reason: EnumPartnerChargeReason.CANCELLATION,
        },
        tx
      )
    }
  }

  // AC-6. Any of the four kinds, whole. Answers the month's line of the charge.
  async waive(chargeId: string, reason: string, admin: AdminLabelSource): Promise<BilledChargeLine> {
    const charge = await this.partnerChargeRepository.findWithCancelOrThrow(chargeId)
    const waived = await this.deliveryRepository.inTransaction(async (tx) => {
      const waiver = waiverBy(admin, EnumChargeWaivedCause.ADMIN, reason)
      if (!(await this.partnerChargeRepository.waiveIfUnbilled(chargeId, waiver, tx))) return false
      await this.deliveryEventService.saveStatuslessRecordInTransaction(
        chargeEvent(EnumDeliveryEventType.PARTNER_CHARGE_WAIVED, charge, reason),
        tx
      )
      return true
    })
    if (!waived) {
      // Nothing was written: it is on a bill, waived already, or gone (then this read answers 404).
      const chargeNow = await this.partnerChargeRepository.findWithCancelOrThrow(chargeId)
      if (isBilled(chargeNow)) throw refused('CHARGE_ON_BILL')
      throw refused(chargeNow.waivedAt ? 'CHARGE_ALREADY_WAIVED' : 'CORRECTION_CHANGED')
    }
    this.logger.log(
      `PARTNER_CHARGE_WAIVED ${JSON.stringify({ chargeId, deliveryId: charge.deliveryId, adminUserId: admin.id })}`
    )
    return this.partnerBillingService.getChargeLine(chargeId)
  }

  // AC-7. The charge counts again in its own month, unbilled.
  async putBack(chargeId: string, reason: string, admin: AdminLabelSource): Promise<BilledChargeLine> {
    const charge = await this.partnerChargeRepository.findWithCancelOrThrow(chargeId)
    const { waivedAt } = charge
    const refusal = putBackRefusal(charge, charge.delivery.cancelledBy, new Date())
    if (refusal) throw refused(refusal)

    const putBack = await this.deliveryRepository.inTransaction(async (tx) => {
      // The delivery's lock first, so this can't cross a correction of who cancelled.
      const isCancellation = charge.reason === EnumPartnerChargeReason.CANCELLATION
      if (isCancellation && !(await lockIfCancelledByRestaurant(charge.deliveryId, tx))) return false
      if (!waivedAt || !(await this.partnerChargeRepository.putBackIfWaived(chargeId, waivedAt, tx))) return false
      await this.deliveryEventService.saveStatuslessRecordInTransaction(
        chargeEvent(EnumDeliveryEventType.PARTNER_CHARGE_PUT_BACK, charge, reason),
        tx
      )
      return true
    })
    if (!putBack) {
      const chargeNow = await this.partnerChargeRepository.findWithCancelOrThrow(chargeId)
      throw refused(putBackRefusal(chargeNow, chargeNow.delivery.cancelledBy, new Date()) ?? 'CORRECTION_CHANGED')
    }
    this.logger.log(
      `PARTNER_CHARGE_PUT_BACK ${JSON.stringify({ chargeId, deliveryId: charge.deliveryId, adminUserId: admin.id })}`
    )
    return this.partnerBillingService.getChargeLine(chargeId)
  }
}

// A 409 with its code; the sentence is the one in src/localization/en.ts.
function refused(code: Refusal): ConflictException {
  const message = translate('en', `server.error.${code}`)
  return new ConflictException(refusalBody(HttpStatus.CONFLICT, { code, params: {}, message }))
}

function waiverBy(admin: AdminLabelSource, cause: EnumChargeWaivedCause, reason: string) {
  return { cause, waivedByUserId: admin.id, waivedByLabel: adminLabel(admin), reason }
}

// AC-9: the one event of a correction. The amount and the charge are named only when the charge changed.
function correctedEvent(
  deliveryId: string,
  { from, to, reason }: CorrectionInput,
  { chargeEffect, amount, currencyCode }: CorrectionPlan,
  chargeId: string
): DeliveryCancellationCorrectedEvent {
  const who = { from: from ?? 'UNKNOWN', to, note: reason }
  const money = { amount, currency: currencyCode, chargeId }
  const text =
    chargeEffect === 'NONE'
      ? eventText('CANCELLATION_CORRECTED', who)
      : eventText(CORRECTED_WITH_CHARGE[chargeEffect], { ...who, ...money })
  return {
    deliveryId,
    type: EnumDeliveryEventType.CANCELLATION_CORRECTED,
    actor: EnumEventActor.ADMIN,
    source: EnumDeliveryEventSource.OPENCOURIER,
    ...text,
  }
}

// `as const` keeps the exact words, so eventText knows which values each code takes.
const CORRECTED_WITH_CHARGE = {
  ADDED: 'CANCELLATION_CORRECTED_CHARGE_ADDED',
  WAIVED: 'CANCELLATION_CORRECTED_CHARGE_WAIVED',
  PUT_BACK: 'CANCELLATION_CORRECTED_CHARGE_PUT_BACK',
} as const

function chargeEvent(
  type: 'PARTNER_CHARGE_WAIVED' | 'PARTNER_CHARGE_PUT_BACK',
  charge: PartnerCharge,
  reason: string
): DeliveryEvent {
  return {
    deliveryId: charge.deliveryId,
    type,
    actor: EnumEventActor.ADMIN,
    source: EnumDeliveryEventSource.OPENCOURIER,
    ...eventText(type, {
      chargeReason: charge.reason,
      amount: charge.amount,
      currency: charge.currencyCode,
      chargeId: charge.id,
      note: reason,
    }),
  }
}

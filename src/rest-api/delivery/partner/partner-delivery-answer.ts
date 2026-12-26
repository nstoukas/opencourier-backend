import { EnumDeliveryEventType } from '@prisma/types'
import { CourierDomainService } from 'src/domains/courier/courier.domain.service'
import { DeliveryEntity } from 'src/domains/delivery/entities/delivery.entity'
import { LocationDomainService } from 'src/domains/location/location.domain.service'
import { DeliveryEventRepository } from 'src/persistence/repositories/delivery-event.repository'
import { DeliveryQuoteRepository } from 'src/persistence/repositories/delivery-quote.repository'
import { PartnerChargeRepository } from 'src/persistence/repositories/partner-charge.repository'
import { SplitRequestRepository } from 'src/persistence/repositories/split-request.repository'
import { DeliveryPartnerDto, DeliveryPartnerDtoRelations } from './dtos/delivery.partner.dto'

// Row 288: how one delivery becomes the answer its restaurant reads. The partner API and the webhook to the
// restaurant's own system both build it here, so neither can show a field the other does not.

// `extends` takes every field of the relations type and adds the delivery itself.
export interface PartnerDeliveryWithRelations extends DeliveryPartnerDtoRelations {
  delivery: DeliveryEntity
}

// The rider is the one who holds the order (`courierId`), so null until a rider accepts; a rider who was only offered
// it is never read. The caller checks first that this restaurant may see the delivery (partner-history.ts).
export async function readPartnerDeliveryRelations(
  delivery: DeliveryEntity,
  locationDomainService: LocationDomainService,
  courierDomainService: CourierDomainService
): Promise<PartnerDeliveryWithRelations> {
  const locations = await locationDomainService.getByIds([delivery.pickupLocationId, delivery.dropoffLocationId])

  return {
    delivery,
    courierWithSettings: delivery.courierId ? await courierDomainService.getByIdWithSettings(delivery.courierId) : null,
    pickupLocation: locations.find((location) => location.id === delivery.pickupLocationId),
    dropoffLocation: locations.find((location) => location.id === delivery.dropoffLocationId),
  }
}

// The answer of GET /deliveries/:id.
export async function partnerDeliveryAnswer(
  order: PartnerDeliveryWithRelations,
  partnerId: string,
  splitRequestRepository?: SplitRequestRepository,
  partnerChargeRepository?: PartnerChargeRepository,
  deliveryEventRepository?: DeliveryEventRepository,
  deliveryQuoteRepository?: DeliveryQuoteRepository
): Promise<DeliveryPartnerDto> {
  const answer = new DeliveryPartnerDto(order.delivery, order)
  await fillSplitOutcomes([answer], splitRequestRepository)
  await fillCancellationCharges([answer], partnerId, partnerChargeRepository)
  await fillFoodLeftShop([answer], deliveryEventRepository)
  await fillWeatherFees([answer], deliveryQuoteRepository)
  // Row 387: the rule a complaint is filed by (complaint.service.ts): the rider on it now, else one who accepted it.
  if (deliveryEventRepository) {
    answer.hadRider =
      order.delivery.courierId !== null ||
      (await deliveryEventRepository.hasSuccessfulEvent(answer.id, EnumDeliveryEventType.ACCEPTED))
  }
  return answer
}

// Row 348: an order whose status is before the pickup, or that ended, may still have been picked up earlier; its events
// say so. Read once for a whole list, and only for the orders whose status leaves it open.
export async function fillFoodLeftShop(
  answers: DeliveryPartnerDto[],
  deliveryEventRepository?: DeliveryEventRepository
): Promise<void> {
  if (!deliveryEventRepository) return
  const open = answers.filter((answer) => !answer.foodLeftShop)
  const pickedUp = await deliveryEventRepository.findPickedUpIds(open.map((answer) => answer.id))
  for (const answer of open) answer.foodLeftShop = pickedUp.has(answer.id)
}

// Spec 0112 (AC-19): the harsh weather supplement each order was priced with, read once for the whole list.
export async function fillWeatherFees(
  answers: DeliveryPartnerDto[],
  deliveryQuoteRepository?: DeliveryQuoteRepository
): Promise<void> {
  if (!deliveryQuoteRepository) return
  const fees = await deliveryQuoteRepository.findWeatherFeesForRestaurant(answers.map((answer) => answer.quoteId))
  for (const answer of answers) answer.weatherFee = fees.get(answer.quoteId) ?? 0
}

// Spec 0047 (AC-8, AC-10): tells the restaurant which of these orders were split at pickup or left unsplit.
export async function fillSplitOutcomes(
  answers: DeliveryPartnerDto[],
  splitRequestRepository?: SplitRequestRepository
): Promise<void> {
  if (!splitRequestRepository) return
  const outcomes = await splitRequestRepository.findOutcomesForDeliveries(
    answers.map((answer) => ({ id: answer.id, deliveryQuoteId: answer.quoteId }))
  )
  for (const answer of answers) answer.splitOutcome = outcomes.get(answer.id) ?? null
}

// Row 243: this restaurant's own cancellation charge on each cancelled order, read once for the whole
// list. Only cancelled orders are asked about, and the read is limited to this partner's charges.
export async function fillCancellationCharges(
  answers: DeliveryPartnerDto[],
  partnerId: string,
  partnerChargeRepository?: PartnerChargeRepository
): Promise<void> {
  if (!partnerChargeRepository) return
  const cancelledIds = answers.filter((answer) => answer.cancelledAt !== null).map((answer) => answer.id)
  const charges = await partnerChargeRepository.findCancellationChargesForPartner(partnerId, cancelledIds)
  for (const answer of answers) {
    const charge = charges.get(answer.id)
    if (!charge) continue
    const { amount, currencyCode, reason, waivedAt } = charge
    // Spec 0110: a waived charge is not a charge any more, but the restaurant is told that it was taken back.
    if (waivedAt) answer.waivedCharge = { amount, currencyCode }
    else answer.partnerCharge = { amount, currencyCode, reason }
  }
}

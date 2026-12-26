import { EnumCancelledBy, EnumQuoteSource } from '@prisma/types'
import { roundMoney } from 'src/core/utils/money'
// `import type`: only the shape is used here, so no code is loaded.
import type { DeliveryQuoteRepository } from 'src/persistence/repositories/delivery-quote.repository'

// Spec 0112: the one place that adds up what a quote pays its rider. Every amount is whole cents. No other code may add
// baseFee and distanceFee itself, or an order would be paid without its harsh weather supplement and nothing would fail.

// `Pick`-like shape: any object with these three numbers fits (a quote entity, a database row, a price just worked out).
export interface QuotePayParts {
  baseFee: number
  distanceFee: number
  weatherFee: number
}

// What the rider who delivers the order earns.
export function riderPayOf(quote: QuotePayParts): number {
  return normalPayOf(quote) + quote.weatherFee
}

// The same without the supplement: what the co-op's percentage is worked out on.
export function normalPayOf(quote: Pick<QuotePayParts, 'baseFee' | 'distanceFee'>): number {
  return quote.baseFee + quote.distanceFee
}

// The supplement itself, half a cent up. Whole numbers go in, so the division is the only step that can round.
export function weatherFeeFor(quote: Pick<QuotePayParts, 'baseFee' | 'distanceFee'>, percent: number): number {
  return percent > 0 ? roundMoney((normalPayOf(quote) * percent) / 100) : 0
}

// Spec 0112 (AC-11): the co-op never pays the supplement. A cancelled order's rider gets it only when the restaurant is
// charged for it: the restaurant cancelled (it is charged the whole price), or the order is a leg made by a split (it was
// charged that rider's whole pay at the split, whoever cancels).
function cancellationPaysSupplement(
  delivery: { cancelledBy: EnumCancelledBy | null; partnerId: string | null },
  quote: { source: EnumQuoteSource }
): boolean {
  if (!delivery.partnerId) return false
  return delivery.cancelledBy === EnumCancelledBy.RESTAURANT || quote.source === EnumQuoteSource.SPLIT
}

// What a cancelled job's pay is a share of.
export function cancellationPayBase(
  delivery: { cancelledBy: EnumCancelledBy | null; partnerId: string | null; totalCompensation: number | null },
  quote: SupplementOfOrder
): number | null {
  return cancellationPaysSupplement(delivery, quote)
    ? delivery.totalCompensation
    : payWithoutSupplement(delivery.totalCompensation, quote.weatherFee)
}

// Row 419: whether a cancelled job's pay left out a supplement its offer had, so the rider and dispatch can read why it is
// less. `paidRecords` are the order's "courier paid for cancellation" events: with none yet it is not known, so false.
// Nothing paid at all is not said either: harsh weather is not why.
export function cancellationLeftOutSupplement(
  amount: number,
  weatherFee: number,
  paidRecords: { messageParams: unknown }[]
): boolean {
  return amount > 0 && weatherFee > 0 && paidRecords.length > 0 && paidRecords.every((r) => weatherCentsOf(r) === 0)
}

// How much of a cancellation's pay is supplement, kept on its record beside the sentence's values; absent means none.
export function weatherCentsOf(paidRecord: { messageParams: unknown }): number {
  // The column is Json, so its shape is checked before it is read.
  const params = paidRecord.messageParams as { weatherCents?: unknown } | null
  return typeof params?.weatherCents === 'number' ? params.weatherCents : 0
}

// The two facts of an order's quote the payouts need.
export type SupplementOfOrder = { weatherFee: number; source: EnumQuoteSource }

// Reads them. `quotes` is only missing in tests that build a service by hand with its older argument list; Nest always
// injects it. A quote that can't be read throws, so nothing is paid on a guess.
export async function supplementOfOrder(
  quotes: DeliveryQuoteRepository | undefined,
  deliveryQuoteId: string
): Promise<SupplementOfOrder> {
  if (!quotes) return { weatherFee: 0, source: EnumQuoteSource.PARTNER }
  const { weatherFee, source } = await quotes.findByIdOrThrow(deliveryQuoteId)
  return { weatherFee, source }
}

// The pay a payout from the co-op itself is a share of: the job's pay without its supplement. Null stays null (a
// delivery with no pay yet), and never under 0.
export function payWithoutSupplement(totalCompensation: number | null, weatherFee: number): number | null {
  return totalCompensation === null ? null : Math.max(0, totalCompensation - weatherFee)
}

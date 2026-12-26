import { Delivery, DeliveryQuote, Location } from '@prisma/types'
import { convertToKM } from 'src/shared-types/distance-unit'
import { OfferTrip } from './offer-trip'
import { legPayload } from './legs'
import { dropoffAreaFor } from './dropoff-area'
import { Language } from 'src/localization/translate'

// The facts an offer shows a rider, and nothing else (spec 0003, AC-10). The push message is built
// from this. The in app offer card (row 70, spec 0019) shows the same drop off area: both come from
// dropoffAreaFor (spec 0072: the neighbourhood, else the co-op's town), so the two name the same place, and since row 100 the push carries the card's trip figures too, so
// the lock screen alert shows what the card shows. A push is visible on a lock screen that other people see, so the customer's
// name, phone, house number, notes and items must never get in here.
//
// This list IS the allow list: the builder returns exactly these keys, and the push sender copies
// only these keys into the FCM message. `as const` makes TypeScript treat the array as these exact
// strings rather than any string, so the type below can be built from it.
export const OFFER_CARD_PAYLOAD_KEYS = [
  'deliveryId',
  'offeredAt',
  'offerExpiresAt',
  'serverNow',
  'payTotal',
  // Spec 0112 (AC-15): how much of payTotal is the harsh weather supplement, in cents; '' when none.
  'payWeather',
  'currencyCode',
  'restaurantName',
  'dropoffArea',
  'distanceKm',
  'toPickupMetres',
  'toDropoffMetres',
  'minutes',
  'insistent',
  // Spec 0043 (AC-7): 'SMALL', 'MEDIUM' or 'LARGE'; the app words it ("Medium order").
  'boxSize',
  // Spec 0046 (AC-7): "Leg 1 of 2" of a multi leg order, as '1' and '2'; '' for a single delivery
  // (every key is sent, and '' means "not known" here, decision 10.2).
  'legNumber',
  'legCount',
  // Spec 0048 (cross check 11): one push carries a stack. The pair's shared id and the other order's
  // delivery id; '' for a single offer. Ids only: the phone loads both orders from the server.
  'offerGroupId',
  'partnerDeliveryId',
  // Spec 0048 (row 81): '1' for an add on, one more order on the way while on a job; '' otherwise. 'calm' is
  // '1' when the rider carries food already (cross check 2): the phone then never rings insistently.
  'addOn',
  'calm',
] as const

// `(typeof X)[number]` is "any one element of the array X": the union 'deliveryId' | 'offeredAt' | ...
export type OfferCardPayloadKey = (typeof OFFER_CARD_PAYLOAD_KEYS)[number]

// Row 190: the keys of the push that tells a rider's phones an offer has ended (OFFER_ENDED), besides its
// `type`. The sender builds the message from this list, and the courier app keeps a copy that its parity
// test compares with this one, so a key renamed on one side fails a test instead of the phone quietly
// ignoring the end (and the alert for an ended offer ringing on). Ids, a reason code and a time only.
export const OFFER_ENDED_PUSH_KEYS = ['deliveryId', 'reason', 'offeredAt'] as const

export type OfferEndedPushKey = (typeof OFFER_ENDED_PUSH_KEYS)[number]

// Every value is a string because FCM data messages carry strings only. An empty string means
// "not known" (no deadline, no distance yet).
export type OfferCardPayload = Record<OfferCardPayloadKey, string>

// What the builder is allowed to read. `Pick<Delivery, 'id' | ...>` is the Delivery type cut down to
// the named fields, so the builder cannot even see the customer's name or phone: reading one would
// be a compile error, not a review comment.
export interface OfferCardSource {
  delivery: Pick<
    Delivery,
    'id' | 'offeredAt' | 'offerExpiresAt' | 'totalCompensation' | 'currencyCode' | 'pickupBusinessName' | 'boxSize' | 'legNumber' | 'legCount'
  >
  // Spec 0072: only the stored neighbourhood. The street, house number and city are not even visible here, so the
  // area can never be built from them.
  dropoffLocation: Pick<Location, 'area'> | null
  // The quote the delivery was priced from: its distance is restaurant to customer, in the unit the
  // quote was made in.
  quote: Pick<DeliveryQuote, 'distance' | 'distanceUnit' | 'weatherFee'> | null
  // The card's trip (spec 0019): road metres to the restaurant and on to the customer, and the
  // minutes for both. Unknown figures are null, as on the card (row 100).
  trip: OfferTrip
  // Spec 0048: set when this offer is one of two orders offered together (the push names the other).
  stack?: { offerGroupId: string; partnerDeliveryId: string } | null
  // Row 81: set when this offer is an add on; `calm` while the rider carries food (cross check 2).
  addOn?: { calm: boolean } | null
}

export interface OfferCardOptions {
  // The server clock at send, so the phone can count down without trusting its own clock.
  serverNow: Date
  // True only on the 2 minute re-send of an offer with no deadline (AC-7).
  insistent?: boolean
  // Spec 0072 (AC-4, AC-5): the co-op's town name setting ('' when none), shown when the point has no neighbourhood,
  // and the offered rider's language, which decides Greek or Latin letters.
  townName: string
  language: Language
}

export function buildOfferCardPayload(source: OfferCardSource, options: OfferCardOptions): OfferCardPayload {
  const { delivery } = source

  // Typed as OfferCardPayload, so TypeScript refuses a key outside the allow list or a missing one.
  const payload: OfferCardPayload = {
    deliveryId: delivery.id,
    offeredAt: delivery.offeredAt ? delivery.offeredAt.toISOString() : '',
    offerExpiresAt: delivery.offerExpiresAt ? delivery.offerExpiresAt.toISOString() : '',
    serverNow: options.serverNow.toISOString(),
    // Rider pay as the offer shows it, in minor units (cents).
    payTotal: delivery.totalCompensation !== null ? String(Math.round(delivery.totalCompensation)) : '',
    payWeather: source.quote && source.quote.weatherFee > 0 ? String(source.quote.weatherFee) : '',
    currencyCode: delivery.currencyCode,
    // The business name (what Earnings and History show); pickupName is a contact person.
    restaurantName: delivery.pickupBusinessName,
    // Always a string, '' when there is neither a neighbourhood nor a town, so older apps keep working (AC-4).
    dropoffArea: dropoffAreaFor(source.dropoffLocation?.area, options.townName, options.language),
    // The quote's single figure, kept for an app older than row 100, which shows only this one.
    distanceKm: distanceKmOf(source.quote),
    // The card's figures (row 100): the app words them exactly as the card does.
    toPickupMetres: numberOrEmpty(source.trip.toPickupMetres),
    toDropoffMetres: numberOrEmpty(source.trip.toDropoffMetres),
    minutes: numberOrEmpty(source.trip.minutes),
    insistent: options.insistent ? '1' : '',
    boxSize: delivery.boxSize,
    ...legPayload(delivery),
    offerGroupId: source.stack?.offerGroupId ?? '',
    partnerDeliveryId: source.stack?.partnerDeliveryId ?? '',
    addOn: source.addOn ? '1' : '',
    calm: source.addOn?.calm ? '1' : '',
  }

  return payload
}

// A known whole number as text, or '' for unknown (FCM data carries strings only).
function numberOrEmpty(value: number | null): string {
  return value !== null && Number.isFinite(value) ? String(Math.round(value)) : ''
}

// Restaurant to customer, in km with one decimal ('3.4'), from the quote. Only an app older than row
// 100 shows it; the current app shows the two legs above.
function distanceKmOf(quote: OfferCardSource['quote']): string {
  if (!quote || !Number.isFinite(quote.distance)) return ''
  const km = convertToKM(quote.distance, quote.distanceUnit)
  return (Math.round(km * 10) / 10).toFixed(1)
}

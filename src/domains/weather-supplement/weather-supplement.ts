import {
  EnumDeliveryEventSource,
  EnumDeliveryEventType,
  EnumEventActor,
  EnumHarshWeather,
  WeatherSupplement,
} from '@prisma/types'
import { eventText } from 'src/domains/delivery-event/event-text'
import { CodedSentence } from 'src/localization/coded-sentence'
import { translate } from 'src/localization/translate'
import { DeliveryWeatherSupplementAddedEvent } from 'src/shared-types/delivery-events'

// Spec 0112, the harsh weather supplement: a percentage more for the rider on every order priced while it is on. An admin
// switches it on by hand, and it can end by itself, but nothing here or anywhere else in the app ever switches it on
// (binding value 5).

// The fixed refusals, so error-sentences.ts can give each a code.
export const WEATHER_SUPPLEMENT_SENTENCES = {
  percentNotSet: 'Set the harsh weather percentage first.',
  alreadyOn: 'The harsh weather supplement is already on.',
  alreadyOff: 'The harsh weather supplement is already off.',
  endNotInFuture: 'Pick an end time in the future.',
  noSuchTime: "This time doesn't exist. Pick another.",
  notFound: 'This harsh weather period was not found.',
}

type SupplementTimes = Pick<WeatherSupplement, 'startsAt' | 'endsAt' | 'endedAt'>

// On at `now`: started, not switched off, and its end (if any) still to come. At the end time itself it is already off.
// The database read of the same rule is ON_AT in weather-supplement.repository.ts: change both together.
export function isOnAt(supplement: SupplementTimes, now: Date): boolean {
  return (
    supplement.startsAt <= now && supplement.endedAt === null && (supplement.endsAt === null || supplement.endsAt > now)
  )
}

// When a period ended: switched off by hand, else its planned end once passed, else null (still on).
export function endOf(supplement: SupplementTimes, now: Date): Date | null {
  return isOnAt(supplement, now) ? null : supplement.endedAt ?? supplement.endsAt
}

// The notice to a rider or a restaurant while it is on: a key of `server.notice` with its values, and the English
// sentence. The app says it in its reader's language; `endsAt` stays an ISO time, shown in Athens time.
export function supplementNotice(
  audience: 'RIDER' | 'RESTAURANT',
  supplement: Pick<WeatherSupplement, 'weather' | 'percent' | 'endsAt'>
): CodedSentence {
  // The restaurant's sentence names the weather in brackets; "other" says nothing there, so it is left out.
  const other = audience === 'RESTAURANT' && supplement.weather === EnumHarshWeather.OTHER ? '_OTHER' : ''
  const code = `WEATHER_SUPPLEMENT_${audience}${other}${supplement.endsAt ? '' : '_OPEN'}`
  const params = {
    weather: supplement.weather,
    percent: supplement.percent,
    ...(supplement.endsAt ? { endsAt: supplement.endsAt.toISOString() } : {}),
  }
  return { code, params, message: translate('en', `server.notice.${code}`, params) }
}

// An order's own record of the supplement (AC-14). By SYSTEM, as BOX_SIZE_ASSUMED is: nobody acted on this order, the
// period decided. Who switched the period on is on the period.
export function weatherSupplementAddedEvent(
  deliveryId: string,
  supplement: { percent: number; amount: number; currency: string; weather: EnumHarshWeather }
): DeliveryWeatherSupplementAddedEvent {
  const { percent, amount, currency, weather } = supplement
  return {
    deliveryId,
    type: EnumDeliveryEventType.WEATHER_SUPPLEMENT_ADDED,
    actor: EnumEventActor.SYSTEM,
    source: EnumDeliveryEventSource.OPENCOURIER,
    ...(weather === EnumHarshWeather.OTHER
      ? eventText('WEATHER_SUPPLEMENT_ADDED_OTHER', { percent, amount, currency })
      : eventText('WEATHER_SUPPLEMENT_ADDED', { percent, amount, currency, weather })),
  }
}

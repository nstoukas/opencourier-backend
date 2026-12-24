import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common'
import { HttpService } from '@nestjs/axios'
import { ConfigService } from '@nestjs/config'
import { GEOCODER_SEARCH_TIMEOUT_MS, GEOCODER_URL } from 'src/constants'
import { errorSummaryForLog } from 'src/utils/errorForLog'
import { AddressSearchResult, toAddressSearchResult } from './address-search-result'
import { isPlaceInArea, viewboxOf } from './search-area'
import { withDayAsOnTheMap } from './street-day'
import { LocationRepository } from 'src/persistence/repositories/location.repository'

// What a restaurant reads when the address service gives no usable answer (spec 0073, AC-2). The portal
// then offers "type the address and place the pin". Coded ADDRESS_SEARCH_UNAVAILABLE (error-sentences.ts).
export const ADDRESS_SEARCH_UNAVAILABLE_MESSAGE = "Search isn't answering. Type the address and place the pin."

// The search's time limit when GEOCODER_SEARCH_TIMEOUT_MS is not set (AC-2: at most 4 seconds).
export const DEFAULT_SEARCH_TIMEOUT_MS = 4000

// How many places a search inside an area asks for at least (row 385).
export const SEARCH_LIMIT_IN_AREA = 10

// Greek first, then English, for every answer (spec 0071, AC-3): street and town names come back as
// Volos writes them.
export const GEOCODER_LANGUAGES = 'el,en'

// Spec 0072 (AC-2): the drop off area lookup waits at most this long, so a slow address service delays an order's
// creation by 2 seconds at worst and the rider sees the town instead.
export const REVERSE_TIMEOUT_MS = 2000

// Spec 0072 (AC-1): the answer's place names, smallest first. The first one present is stored.
export const AREA_PARTS = ['neighbourhood', 'quarter', 'suburb', 'city_district'] as const

// The longest name stored (the column is VarChar(120)).
export const AREA_MAX_LENGTH = 120

// The fields of a drop off Location the lookup reads. Its coordinates are sent to the address service and nowhere else.
export type AreaLookupLocation = { id: string; area: string | null; latitude: number; longitude: number }

// The service did not give an answer: no URL set, a timeout, a network error, or a status other than 200.
// Its message names the cause for the co-op's log, never what was asked.
export class GeocoderUnavailableError extends Error {
  constructor(reason: string) {
    super(reason)
    this.name = 'GeocoderUnavailableError'
  }
}

// The one place in the backend that knows the co-op's address service (spec 0073), and since spec 0072 its reverse
// lookup, which names the neighbourhood of a delivery's drop off point. Nothing else builds its URL, so a later change of service touches only this file.
// `@Injectable()` lets NestJS create one of these and hand it to any class that lists it in its constructor.
@Injectable()
export class GeocoderService {
  private readonly logger = new Logger(GeocoderService.name)
  // Null when GEOCODER_URL is empty: every lookup is then refused at once, and nothing is sent anywhere.
  private readonly baseUrl: string | null
  private readonly searchTimeoutMs: number
  // Spec 0072 (AC-1): the lookup running now for each location id, so a second creation on the same point waits for
  // it instead of asking again. Per backend process; the conditional write covers two processes.
  private readonly areaLookupsInFlight = new Map<string, Promise<void>>()

  constructor(
    private readonly httpService: HttpService,
    private readonly configService: ConfigService,
    // Spec 0072: `setArea` writes the name found. Optional only so tests that build the search by hand keep compiling;
    // Nest always injects it (PersistenceModule is global).
    private readonly locationRepository?: LocationRepository
  ) {
    const rawUrl = this.configService.get<string>(GEOCODER_URL)?.trim()
    this.baseUrl = rawUrl ? rawUrl.replace(/\/+$/, '') : null

    const timeoutRaw = Number(this.configService.get<string | number>(GEOCODER_SEARCH_TIMEOUT_MS))
    this.searchTimeoutMs = Number.isFinite(timeoutRaw) && timeoutRaw > 0 ? timeoutRaw : DEFAULT_SEARCH_TIMEOUT_MS
  }

  // False when GEOCODER_URL is empty (spec 0072 skips its lookup then).
  isConfigured(): boolean {
    return this.baseUrl !== null
  }

  // Up to `limit` places matching `q`, in the service's order, cut to the fields the portal reads (AC-1).
  // No match is an empty list. Any failure is the 503 ADDRESS_SEARCH_UNAVAILABLE (AC-2).
  // `region` is the co-op's served area (row 385): only places inside it are answered, because the map data also holds
  // streets far away, and an order to one is refused at the price.
  async search(q: string, limit: number, region: unknown = null): Promise<AddressSearchResult[]> {
    let answer: unknown
    try {
      const viewbox = viewboxOf(region)
      answer = await this.ask(
        '/search',
        {
          q: withDayAsOnTheMap(q),
          format: 'json',
          addressdetails: 1,
          // With an area, some answers may fall outside it below, so more are asked for than are kept.
          limit: viewbox ? Math.max(limit, SEARCH_LIMIT_IN_AREA) : limit,
          ...(viewbox && { viewbox, bounded: 1 }),
        },
        this.searchTimeoutMs
      )
    } catch (error: unknown) {
      // `q` is a customer's address (personal data): the log line names the cause only (AC-7).
      this.logger.warn(`Address search got no answer: ${errorSummaryForLog(error)}`)
      throw new ServiceUnavailableException(ADDRESS_SEARCH_UNAVAILABLE_MESSAGE)
    }
    if (!Array.isArray(answer)) {
      this.logger.warn('Address search got an answer that is not a list')
      throw new ServiceUnavailableException(ADDRESS_SEARCH_UNAVAILABLE_MESSAGE)
    }
    return answer
      .map(toAddressSearchResult)
      .filter((result): result is AddressSearchResult => result !== null)
      .filter((result) => isPlaceInArea(region, result))
      .slice(0, limit)
  }

  // Spec 0072 (AC-1, AC-8): the smallest named place around the point, in Greek, or null when the answer names none.
  // Only the two coordinates and fixed options are sent. Throws on a timeout, a network error, a status other than
  // 200 or an answer that is not an object; nameDropoffArea turns a throw into "no area".
  async reverse(latitude: number, longitude: number): Promise<string | null> {
    // zoom=18 builds the answer around the point itself (a building), so its address names the point's neighbourhood.
    const answer = await this.ask(
      '/reverse',
      { lat: latitude, lon: longitude, format: 'jsonv2', addressdetails: 1, zoom: 18 },
      REVERSE_TIMEOUT_MS
    )
    if (typeof answer !== 'object' || answer === null || Array.isArray(answer)) {
      throw new GeocoderUnavailableError('the answer is not an object')
    }
    // A point with nothing around it answers 200 with `{ error: "Unable to geocode" }` and no address.
    const address = (answer as { address?: unknown }).address
    if (typeof address !== 'object' || address === null) return null
    for (const part of AREA_PARTS) {
      const value = (address as Record<string, unknown>)[part]
      const name = typeof value === 'string' ? value.trim().slice(0, AREA_MAX_LENGTH).trim() : ''
      if (name) return name
    }
    return null
  }

  // Spec 0072 (AC-1, AC-2, AC-9): names a drop off location's neighbourhood once, when a delivery is created on it. A
  // location already named, or GEOCODER_URL empty, asks nothing. Never throws and never makes creation fail: every
  // failure leaves `area` empty (the town shows) and logs one warning with the location id and the reason, never the
  // coordinates. There is no retry here; a later delivery to the same unnamed point asks again.
  async nameDropoffArea(location: AreaLookupLocation): Promise<void> {
    if (location.area || !this.isConfigured() || !this.locationRepository) return
    const running = this.areaLookupsInFlight.get(location.id)
    if (running) return running
    const lookup = this.lookUpAndStoreArea(location).finally(() => this.areaLookupsInFlight.delete(location.id))
    this.areaLookupsInFlight.set(location.id, lookup)
    return lookup
  }

  private async lookUpAndStoreArea(location: AreaLookupLocation): Promise<void> {
    let name: string | null
    try {
      name = await this.reverse(location.latitude, location.longitude)
    } catch (error: unknown) {
      this.logger.warn(`Drop off area lookup for location ${location.id} got no answer: ${errorSummaryForLog(error)}`)
      return
    }
    if (!name) {
      this.logger.warn(`Drop off area lookup for location ${location.id} found no named place`)
      return
    }
    try {
      // Written only while the row's area is still empty, so a slower lookup never overwrites the first name.
      await this.locationRepository?.setArea(location.id, name)
    } catch (error: unknown) {
      this.logger.warn(`Drop off area for location ${location.id} could not be saved: ${errorSummaryForLog(error)}`)
    }
  }

  // One GET to the service, Greek first, given up after `timeoutMs`, accepting only a 200. Returns the
  // parsed body; throws GeocoderUnavailableError (or the HTTP client's own error) otherwise. Spec 0072's
  // reverse lookup calls it with its own 2 second limit and turns a throw into "no area".
  private async ask(path: string, params: Record<string, string | number>, timeoutMs: number): Promise<unknown> {
    if (!this.baseUrl) {
      throw new GeocoderUnavailableError(`${GEOCODER_URL} is empty`)
    }
    // `timeout` alone counts only until the answer starts; the abort also cuts an answer that starts and
    // then stalls, so the whole request is bounded.
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const response = await this.httpService.axiosRef.get(`${this.baseUrl}${path}`, {
        params,
        headers: { 'Accept-Language': GEOCODER_LANGUAGES },
        timeout: timeoutMs,
        signal: controller.signal,
        // Any status but 200 is a failure (AC-2), including the 3xx and 2xx the client would accept.
        validateStatus: (status) => status === 200,
        // Never follow a redirect: a 3xx is a failure above, and the query never goes to another host.
        maxRedirects: 0,
      })
      return response.data
    } finally {
      clearTimeout(timer)
    }
  }
}

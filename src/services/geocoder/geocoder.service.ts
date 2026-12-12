import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common'
import { HttpService } from '@nestjs/axios'
import { ConfigService } from '@nestjs/config'
import { GEOCODER_SEARCH_TIMEOUT_MS, GEOCODER_URL } from 'src/constants'
import { errorSummaryForLog } from 'src/utils/errorForLog'
import { AddressSearchResult, toAddressSearchResult } from './address-search-result'

// What a restaurant reads when the address service gives no usable answer (spec 0073, AC-2). The portal
// then offers "type the address and place the pin". Coded ADDRESS_SEARCH_UNAVAILABLE (error-sentences.ts).
export const ADDRESS_SEARCH_UNAVAILABLE_MESSAGE = "Search isn't answering. Type the address and place the pin."

// The search's time limit when GEOCODER_SEARCH_TIMEOUT_MS is not set (AC-2: at most 4 seconds).
export const DEFAULT_SEARCH_TIMEOUT_MS = 4000

// Greek first, then English, for every answer (spec 0071, AC-3): street and town names come back as
// Volos writes them.
export const GEOCODER_LANGUAGES = 'el,en'

// The service did not give an answer: no URL set, a timeout, a network error, or a status other than 200.
// Its message names the cause for the co-op's log, never what was asked.
export class GeocoderUnavailableError extends Error {
  constructor(reason: string) {
    super(reason)
    this.name = 'GeocoderUnavailableError'
  }
}

// The one place in the backend that knows the co-op's address service (spec 0073; spec 0072 adds its reverse
// lookup here). Nothing else builds its URL, so a later change of service touches only this file.
// `@Injectable()` lets NestJS create one of these and hand it to any class that lists it in its constructor.
@Injectable()
export class GeocoderService {
  private readonly logger = new Logger(GeocoderService.name)
  // Null when GEOCODER_URL is empty: every lookup is then refused at once, and nothing is sent anywhere.
  private readonly baseUrl: string | null
  private readonly searchTimeoutMs: number

  constructor(private readonly httpService: HttpService, private readonly configService: ConfigService) {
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
  async search(q: string, limit: number): Promise<AddressSearchResult[]> {
    let answer: unknown
    try {
      answer = await this.ask('/search', { q, format: 'json', addressdetails: 1, limit }, this.searchTimeoutMs)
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
      .slice(0, limit)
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

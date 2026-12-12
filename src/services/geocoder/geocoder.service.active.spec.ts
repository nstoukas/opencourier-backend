import { HttpService } from '@nestjs/axios'
import { ConfigService } from '@nestjs/config'
import { Logger, ServiceUnavailableException } from '@nestjs/common'
import { GEOCODER_SEARCH_TIMEOUT_MS, GEOCODER_URL } from 'src/constants'
import {
  ADDRESS_SEARCH_UNAVAILABLE_MESSAGE,
  DEFAULT_SEARCH_TIMEOUT_MS,
  GEOCODER_LANGUAGES,
  GeocoderService,
} from './geocoder.service'

describe('GeocoderService (Spec 0073, AC-1, AC-2, AC-7)', () => {
  let mockHttpService: { axiosRef: { get: jest.Mock } }
  let loggerWarnSpy: jest.SpyInstance
  let loggerLogSpy: jest.SpyInstance
  let loggerErrorSpy: jest.SpyInstance

  // Builds a GeocoderService with a plain ConfigService stub for the two geocoder env vars.
  const createService = (config: { url?: string; timeoutMs?: string | number } = {}) => {
    const mockConfigService = {
      get: jest.fn((key: string) => {
        if (key === GEOCODER_URL) return config.url
        if (key === GEOCODER_SEARCH_TIMEOUT_MS) return config.timeoutMs
        return undefined
      }),
    } as unknown as ConfigService

    return new GeocoderService(mockHttpService as unknown as HttpService, mockConfigService)
  }

  beforeEach(() => {
    mockHttpService = {
      axiosRef: {
        get: jest.fn(),
      },
    }
    loggerWarnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation()
    loggerLogSpy = jest.spyOn(Logger.prototype, 'log').mockImplementation()
    loggerErrorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation()
  })

  afterEach(() => {
    jest.useRealTimers()
    loggerWarnSpy.mockRestore()
    loggerLogSpy.mockRestore()
    loggerErrorSpy.mockRestore()
  })

  describe('AC-2 request shape', () => {
    test('sends one GET to ${GEOCODER_URL}/search with q, format=json, addressdetails=1, limit, Accept-Language: el,en, maxRedirects 0, and status 200 only', async () => {
      const service = createService({ url: 'http://geocoder:8080' })
      expect(service.isConfigured()).toBe(true)

      mockHttpService.axiosRef.get.mockResolvedValueOnce({ data: [] })

      await service.search('Κουμουνδούρου 20', 10)

      expect(mockHttpService.axiosRef.get).toHaveBeenCalledTimes(1)
      const [url, options] = mockHttpService.axiosRef.get.mock.calls[0]!
      expect(url).toBe('http://geocoder:8080/search')
      expect(options).toEqual(
        expect.objectContaining({
          params: {
            q: 'Κουμουνδούρου 20',
            format: 'json',
            addressdetails: 1,
            limit: 10,
          },
          headers: {
            'Accept-Language': GEOCODER_LANGUAGES,
          },
          timeout: DEFAULT_SEARCH_TIMEOUT_MS,
          maxRedirects: 0,
        })
      )
      expect(options.headers['Accept-Language']).toBe('el,en')
      expect(options.signal).toBeInstanceOf(AbortSignal)

      // validateStatus accepts ONLY 200; other 2xx, 3xx, 4xx and 5xx must all be rejected.
      expect(typeof options.validateStatus).toBe('function')
      expect(options.validateStatus(200)).toBe(true)
      for (const non200 of [201, 204, 301, 302, 400, 404, 429, 500, 502, 503]) {
        expect(options.validateStatus(non200)).toBe(false)
      }
    })

    test('drops trailing slashes from GEOCODER_URL before appending /search', async () => {
      const singleSlash = createService({ url: 'http://localhost:8088/' })
      const multiSlash = createService({ url: '  http://localhost:8088///  ' })
      mockHttpService.axiosRef.get.mockResolvedValue({ data: [] })

      await singleSlash.search('Βόλος', 1)
      await multiSlash.search('Βόλος', 1)

      expect(mockHttpService.axiosRef.get).toHaveBeenNthCalledWith(
        1,
        'http://localhost:8088/search',
        expect.objectContaining({ params: expect.objectContaining({ limit: 1 }) })
      )
      expect(mockHttpService.axiosRef.get).toHaveBeenNthCalledWith(
        2,
        'http://localhost:8088/search',
        expect.anything()
      )
    })
  })

  describe('AC-2 the 4 second time limit', () => {
    test.each([
      ['unset', undefined],
      ['blank', ''],
      ['non-numeric', 'four-seconds'],
      ['zero', '0'],
      ['negative', '-1000'],
    ])('uses the 4000 ms default when GEOCODER_SEARCH_TIMEOUT_MS is %s', async (_label, timeoutMs) => {
      const service = createService({ url: 'http://localhost:8088', timeoutMs })
      mockHttpService.axiosRef.get.mockResolvedValueOnce({ data: [] })

      await service.search('Ιάσονος', 10)

      expect(mockHttpService.axiosRef.get).toHaveBeenCalledWith(
        'http://localhost:8088/search',
        expect.objectContaining({ timeout: 4000 })
      )
    })

    test('uses a positive GEOCODER_SEARCH_TIMEOUT_MS when configured', async () => {
      const service = createService({ url: 'http://localhost:8088', timeoutMs: '2500' })
      mockHttpService.axiosRef.get.mockResolvedValueOnce({ data: [] })

      await service.search('Ιάσονος', 10)

      expect(mockHttpService.axiosRef.get).toHaveBeenCalledWith(
        'http://localhost:8088/search',
        expect.objectContaining({ timeout: 2500 })
      )
    })

    test('aborts a hanging request after 4000 ms and answers 503 ADDRESS_SEARCH_UNAVAILABLE', async () => {
      jest.useFakeTimers()
      const service = createService({ url: 'http://localhost:8088' })

      let capturedSignal: AbortSignal | undefined
      // Simulate an HTTP call that never resolves until its AbortSignal fires.
      mockHttpService.axiosRef.get.mockImplementationOnce((_url: string, config: { signal: AbortSignal }) => {
        capturedSignal = config.signal
        return new Promise((_resolve, reject) => {
          config.signal.addEventListener('abort', () => {
            const abortError = new Error('canceled')
            abortError.name = 'CanceledError'
            reject(abortError)
          })
        })
      })

      const searchPromise = service.search('Κουμουνδούρου 20', 10)
      // Attach the rejection check before advancing timers so Node does not flag an unhandled rejection.
      const assertion = expect(searchPromise).rejects.toMatchObject({
        constructor: ServiceUnavailableException,
        message: ADDRESS_SEARCH_UNAVAILABLE_MESSAGE,
      })

      // Still waiting just before the 4 second limit.
      jest.advanceTimersByTime(3999)
      expect(capturedSignal?.aborted).toBe(false)

      // At 4000 ms the controller aborts the request and search answers 503.
      jest.advanceTimersByTime(1)
      expect(capturedSignal?.aborted).toBe(true)
      await assertion
    })
  })

  describe('AC-2 failures and unconfigured service', () => {
    test.each([
      ['undefined', undefined],
      ['empty string', ''],
      ['whitespace only', '   '],
    ])('answers 503 without making any HTTP call when GEOCODER_URL is %s', async (_label, url) => {
      const service = createService({ url })

      expect(service.isConfigured()).toBe(false)

      await expect(service.search('Κουμουνδούρου 20', 10)).rejects.toThrow(ServiceUnavailableException)
      await expect(service.search('Κουμουνδούρου 20', 10)).rejects.toThrow(ADDRESS_SEARCH_UNAVAILABLE_MESSAGE)
      expect(mockHttpService.axiosRef.get).not.toHaveBeenCalled()
    })

    test('answers 503 with exact message on timeout/abort error', async () => {
      const service = createService({ url: 'http://localhost:8088' })
      const timeoutError = Object.assign(new Error('timeout of 4000ms exceeded'), { code: 'ECONNABORTED' })
      mockHttpService.axiosRef.get.mockRejectedValueOnce(timeoutError)

      let caught: unknown
      try {
        await service.search('Ιάσονος 10', 10)
      } catch (err) {
        caught = err
      }
      expect(caught).toBeInstanceOf(ServiceUnavailableException)
      expect((caught as ServiceUnavailableException).message).toBe(ADDRESS_SEARCH_UNAVAILABLE_MESSAGE)
    })

    test('answers 503 with exact message on network error', async () => {
      const service = createService({ url: 'http://localhost:8088' })
      const networkError = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:8088'), { code: 'ECONNREFUSED' })
      mockHttpService.axiosRef.get.mockRejectedValueOnce(networkError)

      let caught: unknown
      try {
        await service.search('Ιάσονος 10', 10)
      } catch (err) {
        caught = err
      }
      expect(caught).toBeInstanceOf(ServiceUnavailableException)
      expect((caught as ServiceUnavailableException).message).toBe(ADDRESS_SEARCH_UNAVAILABLE_MESSAGE)
    })

    test.each([204, 302, 500, 503])('answers 503 with exact message when the service answers status %i', async (status) => {
      const service = createService({ url: 'http://localhost:8088' })
      // Mirror axios's own validateStatus check so changing validateStatus breaks this test too.
      mockHttpService.axiosRef.get.mockImplementationOnce(
        // async so a refused status rejects, as axios does; there is nothing to await.
        // eslint-disable-next-line @typescript-eslint/require-await
        async (_url: string, config: { validateStatus?: (s: number) => boolean }) => {
          const accepted = config.validateStatus ? config.validateStatus(status) : status >= 200 && status < 300
          if (!accepted) {
            throw new Error(`Request failed with status code ${status}`)
          }
          return { status, data: [] }
        }
      )

      let caught: unknown
      try {
        await service.search('Ιάσονος 10', 10)
      } catch (err) {
        caught = err
      }
      expect(caught).toBeInstanceOf(ServiceUnavailableException)
      expect((caught as ServiceUnavailableException).message).toBe(ADDRESS_SEARCH_UNAVAILABLE_MESSAGE)
    })

    test.each([
      ['an object', { results: [] }],
      ['null', null],
      ['a string', '<html>oops</html>'],
      ['a number', 42],
    ])('answers 503 with exact message when the response body is not a list (%s)', async (_label, body) => {
      const service = createService({ url: 'http://localhost:8088' })
      mockHttpService.axiosRef.get.mockResolvedValueOnce({ data: body })

      let caught: unknown
      try {
        await service.search('Ιάσονος 10', 10)
      } catch (err) {
        caught = err
      }
      expect(caught).toBeInstanceOf(ServiceUnavailableException)
      expect((caught as ServiceUnavailableException).message).toBe(ADDRESS_SEARCH_UNAVAILABLE_MESSAGE)
    })
  })

  describe('AC-2 no match and AC-1 order, subset and limit cap', () => {
    test('returns an empty array (not an error) when the service finds no match', async () => {
      const service = createService({ url: 'http://localhost:8088' })
      mockHttpService.axiosRef.get.mockResolvedValueOnce({ data: [] })

      const results = await service.search('xyznonexistentstreet', 10)

      expect(results).toEqual([])
    })

    test('keeps the service order, strips extra fields, drops invalid entries, and caps output at limit', async () => {
      const service = createService({ url: 'http://localhost:8088' })
      mockHttpService.axiosRef.get.mockResolvedValueOnce({
        data: [
          {
            place_id: 101,
            licence: 'OSM',
            osm_id: 1,
            osm_type: 'way',
            boundingbox: ['1', '2', '3', '4'],
            lat: '39.361',
            lon: '22.941',
            display_name: 'First Street, Volos',
            address: { road: 'First Street', city: 'Volos', country: 'Greece' },
          },
          // Invalid entry (missing display_name) should be skipped without breaking order.
          {
            place_id: 102,
            lat: '39.362',
            lon: '22.942',
          },
          {
            place_id: 103,
            lat: '39.363',
            lon: '22.943',
            display_name: 'Second Street, Volos',
            address: { road: 'Second Street', postcode: '382 21' },
          },
          {
            place_id: 104,
            lat: '39.364',
            lon: '22.944',
            display_name: 'Third Street, Volos',
            address: { road: 'Third Street' },
          },
        ],
      })

      const results = await service.search('Street', 2)

      expect(results).toEqual([
        {
          place_id: 101,
          lat: '39.361',
          lon: '22.941',
          display_name: 'First Street, Volos',
          address: { road: 'First Street', city: 'Volos' },
        },
        {
          place_id: 103,
          lat: '39.363',
          lon: '22.943',
          display_name: 'Second Street, Volos',
          address: { road: 'Second Street', postcode: '382 21' },
        },
      ])
    })
  })

  describe('AC-7 no query text in logs', () => {
    const secretQuery = 'Κουμουνδούρου 20, Ανάληψη'

    const assertNoLoggerReceivedQuery = () => {
      const allCalls = [
        ...loggerWarnSpy.mock.calls,
        ...loggerLogSpy.mock.calls,
        ...loggerErrorSpy.mock.calls,
      ]
      for (const callArgs of allCalls) {
        for (const arg of callArgs) {
          const text = typeof arg === 'string' ? arg : JSON.stringify(arg)
          expect(text).not.toContain(secretQuery)
          expect(text).not.toContain('Κουμουνδούρου')
        }
      }
    }

    test('never logs the query text on empty GEOCODER_URL', async () => {
      const service = createService({ url: '' })
      await expect(service.search(secretQuery, 10)).rejects.toThrow(ServiceUnavailableException)
      expect(loggerWarnSpy).toHaveBeenCalled()
      assertNoLoggerReceivedQuery()
    })

    test('never logs the query text on network error or timeout', async () => {
      const service = createService({ url: 'http://localhost:8088' })
      mockHttpService.axiosRef.get.mockRejectedValueOnce(new Error('connect ECONNREFUSED 127.0.0.1:8088'))
      await expect(service.search(secretQuery, 10)).rejects.toThrow(ServiceUnavailableException)

      mockHttpService.axiosRef.get.mockRejectedValueOnce(new Error('timeout of 4000ms exceeded'))
      await expect(service.search(secretQuery, 10)).rejects.toThrow(ServiceUnavailableException)

      expect(loggerWarnSpy).toHaveBeenCalledTimes(2)
      assertNoLoggerReceivedQuery()
    })

    test('never logs the query text on non-200 status or non-list body', async () => {
      const service = createService({ url: 'http://localhost:8088' })
      mockHttpService.axiosRef.get.mockRejectedValueOnce(new Error('Request failed with status code 502'))
      await expect(service.search(secretQuery, 10)).rejects.toThrow(ServiceUnavailableException)

      mockHttpService.axiosRef.get.mockResolvedValueOnce({ data: { error: 'bad body' } })
      await expect(service.search(secretQuery, 10)).rejects.toThrow(ServiceUnavailableException)

      expect(loggerWarnSpy).toHaveBeenCalledTimes(2)
      assertNoLoggerReceivedQuery()
    })
  })
})

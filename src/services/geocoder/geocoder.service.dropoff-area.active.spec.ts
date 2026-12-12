import { HttpService } from '@nestjs/axios'
import { Logger } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { GEOCODER_URL } from 'src/constants'
import { LocationRepository } from 'src/persistence/repositories/location.repository'
import { AREA_MAX_LENGTH, GeocoderService, REVERSE_TIMEOUT_MS } from './geocoder.service'

// Spec 0072 (AC-1, AC-2, AC-8, AC-9): reverse lookup of a drop off point's neighbourhood.
describe('GeocoderService — drop off area reverse lookup (Spec 0072)', () => {
  const GEOCODER_BASE = 'http://geocoder.local:8080'
  const LAT = 39.361234
  const LON = 22.951234
  const COORD_FRAGMENTS = ['39.36', '22.95', '361234', '951234']

  let mockGet: jest.Mock
  let mockHttpService: HttpService
  let mockLocationRepository: { setArea: jest.Mock }

  function buildService(options: { url?: string } = { url: GEOCODER_BASE }): GeocoderService {
    const configService = {
      get: jest.fn((key: string) => (key === GEOCODER_URL ? options.url : undefined)),
    } as unknown as ConfigService
    return new GeocoderService(
      mockHttpService,
      configService,
      mockLocationRepository as unknown as LocationRepository
    )
  }

  // Jest 29 has advanceTimersByTimeAsync; this repo's @types/jest is older, so we type the helper locally.
  const advanceTimersByTimeAsync = (ms: number) =>
    (jest as unknown as { advanceTimersByTimeAsync(ms: number): Promise<void> }).advanceTimersByTimeAsync(ms)

  beforeEach(() => {
    mockGet = jest.fn()
    mockHttpService = { axiosRef: { get: mockGet } } as unknown as HttpService
    mockLocationRepository = { setArea: jest.fn().mockResolvedValue(true) }
  })

  afterEach(() => {
    jest.useRealTimers()
    jest.restoreAllMocks()
  })

  describe('happy path and place-name precedence (AC-1)', () => {
    test('stores neighbourhood returned by /reverse through locationRepository.setArea', async () => {
      mockGet.mockResolvedValueOnce({ data: { address: { neighbourhood: 'Νεάπολη', city: 'Δήμος Βόλου' } } })
      const service = buildService()

      await service.nameDropoffArea({ id: 'loc-1', area: null, latitude: LAT, longitude: LON })

      expect(mockLocationRepository.setArea).toHaveBeenCalledTimes(1)
      expect(mockLocationRepository.setArea).toHaveBeenCalledWith('loc-1', 'Νεάπολη')
    })

    test('picks smallest named place in order: neighbourhood > quarter > suburb > city_district', async () => {
      const service = buildService()

      mockGet.mockResolvedValueOnce({
        data: {
          address: {
            city_district: 'Δημοτική Ενότητα Βόλου',
            suburb: 'Βόλος',
            quarter: 'Άγιος Κωνσταντίνος',
            neighbourhood: 'Νεάπολη',
          },
        },
      })
      await expect(service.reverse(LAT, LON)).resolves.toBe('Νεάπολη')

      mockGet.mockResolvedValueOnce({
        data: {
          address: {
            city_district: 'Δημοτική Ενότητα Βόλου',
            suburb: 'Βόλος',
            quarter: 'Άγιος Κωνσταντίνος',
          },
        },
      })
      await expect(service.reverse(LAT, LON)).resolves.toBe('Άγιος Κωνσταντίνος')

      mockGet.mockResolvedValueOnce({
        data: {
          address: {
            city_district: 'Δημοτική Ενότητα Βόλου',
            suburb: 'Καραγάτς',
          },
        },
      })
      await expect(service.reverse(LAT, LON)).resolves.toBe('Καραγάτς')

      mockGet.mockResolvedValueOnce({
        data: {
          address: {
            city_district: 'Νέα Ιωνία',
          },
        },
      })
      await expect(service.reverse(LAT, LON)).resolves.toBe('Νέα Ιωνία')
    })

    test('trims the returned name and caps it at 120 characters (VarChar(120))', async () => {
      const service = buildService()
      const longName = `  ${'Α'.repeat(150)}  `
      mockGet.mockResolvedValueOnce({ data: { address: { neighbourhood: longName } } })

      const result = await service.reverse(LAT, LON)
      expect(result).toBe('Α'.repeat(AREA_MAX_LENGTH))
    })

    test('returns null and leaves area empty when answer has only road/city or no address', async () => {
      const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
      const service = buildService()

      mockGet.mockResolvedValueOnce({
        data: { address: { road: 'Κουμουνδούρου', house_number: '20', city: 'Δήμος Βόλου' } },
      })
      await service.nameDropoffArea({ id: 'loc-unnamed', area: null, latitude: LAT, longitude: LON })

      expect(mockLocationRepository.setArea).not.toHaveBeenCalled()
      expect(warnSpy).toHaveBeenCalledTimes(1)
      const logged = String(warnSpy.mock.calls[0]?.[0])
      expect(logged).toContain('loc-unnamed')
      for (const fragment of COORD_FRAGMENTS) expect(logged).not.toContain(fragment)
    })
  })

  describe('request contents (AC-8)', () => {
    test('sends only lat, lon and fixed query options to /reverse with Greek-first header and no redirects', async () => {
      mockGet.mockResolvedValueOnce({ data: { address: { neighbourhood: 'Ανάληψη' } } })
      const service = buildService()

      await service.nameDropoffArea({
        id: 'loc-secret-id-99',
        area: null,
        latitude: LAT,
        longitude: LON,
      })

      expect(mockGet).toHaveBeenCalledTimes(1)
      const [url, options] = mockGet.mock.calls[0]
      expect(url).toBe(`${GEOCODER_BASE}/reverse`)
      expect(options.params).toEqual({
        lat: LAT,
        lon: LON,
        format: 'jsonv2',
        addressdetails: 1,
        zoom: 18,
      })
      // No extra keys (no customer name, phone, address, order code or location/delivery id).
      expect(Object.keys(options.params).sort()).toEqual(['addressdetails', 'format', 'lat', 'lon', 'zoom'])
      expect(JSON.stringify(options.params)).not.toContain('loc-secret-id-99')
      expect(options.headers).toEqual({ 'Accept-Language': 'el,en' })
      expect(options.timeout).toBe(REVERSE_TIMEOUT_MS)
      expect(options.maxRedirects).toBe(0)
      expect(options.validateStatus(200)).toBe(true)
      expect(options.validateStatus(201)).toBe(false)
      expect(options.validateStatus(302)).toBe(false)
      expect(options.validateStatus(500)).toBe(false)
    })
  })

  describe('lookup off when GEOCODER_URL is empty (AC-9)', () => {
    test('makes no HTTP request and writes nothing when GEOCODER_URL is empty or blank', async () => {
      for (const emptyUrl of ['', '   ', undefined]) {
        const service = buildService({ url: emptyUrl })
        expect(service.isConfigured()).toBe(false)

        await service.nameDropoffArea({ id: 'loc-off', area: null, latitude: LAT, longitude: LON })
      }

      expect(mockGet).not.toHaveBeenCalled()
      expect(mockLocationRepository.setArea).not.toHaveBeenCalled()
    })
  })

  describe('reuse and parallel legs deduplication (AC-1)', () => {
    test('a location that already has an area makes no HTTP request', async () => {
      const service = buildService()

      await service.nameDropoffArea({ id: 'loc-named', area: 'Νεάπολη', latitude: LAT, longitude: LON })

      expect(mockGet).not.toHaveBeenCalled()
      expect(mockLocationRepository.setArea).not.toHaveBeenCalled()
    })

    test('two concurrent creations on the same unnamed location make only one HTTP request', async () => {
      let resolveHttp!: (value: unknown) => void
      mockGet.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveHttp = resolve
          })
      )
      const service = buildService()
      const loc = { id: 'loc-parallel', area: null, latitude: LAT, longitude: LON }

      const leg1 = service.nameDropoffArea(loc)
      const leg2 = service.nameDropoffArea(loc)

      expect(mockGet).toHaveBeenCalledTimes(1)

      resolveHttp({ data: { address: { neighbourhood: 'Καραγάτς' } } })
      await Promise.all([leg1, leg2])

      expect(mockGet).toHaveBeenCalledTimes(1)
      expect(mockLocationRepository.setArea).toHaveBeenCalledTimes(1)
      expect(mockLocationRepository.setArea).toHaveBeenCalledWith('loc-parallel', 'Καραγάτς')
    })

    test('clears in-flight entry after a failed lookup so a later delivery to that unnamed row asks again (AC-2)', async () => {
      jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
      mockGet
        .mockRejectedValueOnce(new Error('ECONNREFUSED'))
        .mockResolvedValueOnce({ data: { address: { neighbourhood: 'Νεάπολη' } } })
      const service = buildService()
      const loc = { id: 'loc-retry-later', area: null, latitude: LAT, longitude: LON }

      await service.nameDropoffArea(loc)
      expect(mockLocationRepository.setArea).not.toHaveBeenCalled()

      await service.nameDropoffArea(loc)
      expect(mockGet).toHaveBeenCalledTimes(2)
      expect(mockLocationRepository.setArea).toHaveBeenCalledWith('loc-retry-later', 'Νεάπολη')
    })
  })

  describe('2 s timeout and failure handling (AC-2)', () => {
    test('aborts at 2 seconds (fake timers), leaves area null, never throws, logs location id and no coordinates', async () => {
      jest.useFakeTimers()
      const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)

      // Simulate an HTTP call that hangs until the AbortController signal fires.
      let capturedSignal: AbortSignal | undefined
      mockGet.mockImplementationOnce((_url: string, options: { signal: AbortSignal }) => {
        capturedSignal = options.signal
        return new Promise((_resolve, reject) => {
          options.signal.addEventListener('abort', () => {
            const err = Object.assign(new Error('canceled'), { name: 'CanceledError', code: 'ERR_CANCELED' })
            reject(err)
          })
        })
      })

      const service = buildService()
      const done = service.nameDropoffArea({ id: 'loc-slow-1', area: null, latitude: LAT, longitude: LON })

      await advanceTimersByTimeAsync(REVERSE_TIMEOUT_MS - 1)
      expect(capturedSignal?.aborted).toBe(false)

      await advanceTimersByTimeAsync(1)
      expect(capturedSignal?.aborted).toBe(true)
      await expect(done).resolves.toBeUndefined()

      expect(mockGet).toHaveBeenCalledTimes(1)
      expect(mockLocationRepository.setArea).not.toHaveBeenCalled()
      expect(warnSpy).toHaveBeenCalledTimes(1)
      const logged = String(warnSpy.mock.calls[0]?.[0])
      expect(logged).toContain('loc-slow-1')
      expect(logged).toContain('ERR_CANCELED')
      for (const fragment of COORD_FRAGMENTS) expect(logged).not.toContain(fragment)
    })

    test('network error, non-object answer or DB save failure logs one warning with location id (no coords) and never throws or retries', async () => {
      const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
      const service = buildService()

      // 1. Network error
      mockGet.mockRejectedValueOnce(new Error('socket hang up'))
      await expect(
        service.nameDropoffArea({ id: 'loc-net-err', area: null, latitude: LAT, longitude: LON })
      ).resolves.toBeUndefined()

      // 2. Non-object response body (e.g. HTML error page string)
      mockGet.mockResolvedValueOnce({ data: '<html>502 Bad Gateway</html>' })
      await expect(
        service.nameDropoffArea({ id: 'loc-html-err', area: null, latitude: LAT, longitude: LON })
      ).resolves.toBeUndefined()

      // 3. setArea DB failure
      mockGet.mockResolvedValueOnce({ data: { address: { neighbourhood: 'Νεάπολη' } } })
      mockLocationRepository.setArea.mockRejectedValueOnce(new Error('DB write timeout'))
      await expect(
        service.nameDropoffArea({ id: 'loc-save-err', area: null, latitude: LAT, longitude: LON })
      ).resolves.toBeUndefined()

      expect(mockGet).toHaveBeenCalledTimes(3)
      expect(warnSpy).toHaveBeenCalledTimes(3)
      const allLogs = warnSpy.mock.calls.map((c) => String(c[0]))
      expect(allLogs[0]).toContain('loc-net-err')
      expect(allLogs[1]).toContain('loc-html-err')
      expect(allLogs[2]).toContain('loc-save-err')
      for (const line of allLogs) {
        for (const fragment of COORD_FRAGMENTS) expect(line).not.toContain(fragment)
      }
    })
  })
})

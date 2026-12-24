import { HttpService } from '@nestjs/axios'
import { ConfigService } from '@nestjs/config'
import { GEOCODER_URL } from 'src/constants'
import { GeocoderService, SEARCH_LIMIT_IN_AREA } from './geocoder.service'

// Row 385: what the address search asks of the service, and what it answers, when the co-op's area is given.
describe('GeocoderService.search inside the served area (row 385)', () => {
  // A triangle: its box has a north west corner that is outside the area.
  const region = {
    type: 'Polygon',
    coordinates: [[[22.88, 39.33], [23.02, 39.33], [23.02, 39.41], [22.88, 39.33]]],
  }

  const row = (id: number, lat: string, lon: string) => ({
    place_id: id,
    lat,
    lon,
    display_name: `Place ${id}`,
    address: { road: 'Ιάσονος' },
  })
  const inside = (id: number) => row(id, '39.34', '23.00')
  const inTheBoxOnly = (id: number) => row(id, '39.40', '22.89')
  const inAthens = (id: number) => row(id, '37.98', '23.72')

  let get: jest.Mock
  let service: GeocoderService

  beforeEach(() => {
    get = jest.fn().mockResolvedValue({ data: [] })
    const config = {
      get: (key: string) => (key === GEOCODER_URL ? 'http://geocoder:8080' : undefined),
    } as unknown as ConfigService
    service = new GeocoderService({ axiosRef: { get } } as unknown as HttpService, config)
  })

  const asked = (): Record<string, unknown> => get.mock.calls[0]![1].params
  const ids = async (limit: number, area: unknown) => (await service.search('Ιάσονος', limit, area)).map((r) => r.place_id)

  test('asks for the box around the area, bounded, and for enough results to filter', async () => {
    await service.search('Ιάσονος', 1, region)

    expect(SEARCH_LIMIT_IN_AREA).toBe(10)
    expect(asked()).toEqual({
      q: 'Ιάσονος',
      format: 'json',
      addressdetails: 1,
      limit: 10,
      viewbox: '22.88,39.41,23.02,39.33',
      bounded: 1,
    })
  })

  test('a limit above ten is asked for as it is', async () => {
    await service.search('Ιάσονος', 12, region)

    expect(asked().limit).toBe(12)
  })

  test.each<[string, unknown]>([
    ['no area', null],
    ['an area of another shape', { type: 'Point', coordinates: [22.94, 39.36] }],
  ])('with %s nothing is limited: no box, no bounded, the limit asked for, far results kept', async (_name, area) => {
    get.mockResolvedValueOnce({ data: [inAthens(1)] })

    expect(await ids(1, area)).toEqual([1])
    expect(asked()).not.toHaveProperty('viewbox')
    expect(asked()).not.toHaveProperty('bounded')
    expect(asked().limit).toBe(1)
  })

  test('leaves out a result inside the box but outside the area, and one far away', async () => {
    get.mockResolvedValueOnce({ data: [inTheBoxOnly(1), inside(2), inAthens(3), inside(4)] })

    expect(await ids(10, region)).toEqual([2, 4])
  })

  test('the limit counts the results kept, not the ones the service sent first', async () => {
    get.mockResolvedValueOnce({ data: [inAthens(1), inTheBoxOnly(2), inside(3), inside(4)] })

    expect(await ids(1, region)).toEqual([3])
  })

  test('the service is asked for a street named after a day as the map writes it', async () => {
    await service.search('28 Οκτωβρίου 10', 5, region)

    expect(asked().q).toBe('28ης Οκτωβρίου 10')
  })
})

import { ADDRESS_PARTS, toAddressSearchResult } from './address-search-result'

describe('toAddressSearchResult (Spec 0073, AC-1 field subset)', () => {
  const fullServiceEntry = {
    place_id: 42190,
    licence: 'Data © OpenStreetMap contributors',
    osm_type: 'way',
    osm_id: 987654321,
    lat: '39.3621452',
    lon: '22.9427189',
    class: 'highway',
    type: 'residential',
    place_rank: 26,
    importance: 0.42,
    addresstype: 'road',
    name: 'Κουμουνδούρου',
    display_name: 'Κουμουνδούρου 20, Ανάληψη, Βόλος, 385 00, Ελλάς',
    boundingbox: ['39.361', '39.363', '22.941', '22.944'],
    address: {
      house_number: '20',
      road: 'Κουμουνδούρου',
      city: 'Δήμος Βόλου',
      town: 'Βόλος',
      village: 'Ιωλκός',
      suburb: 'Νέα Ιωνία',
      neighbourhood: 'Ανάληψη',
      city_district: 'Δημοτική Ενότητα Βόλου',
      state: 'Θεσσαλία',
      postcode: '385 00',
      country_code: 'gr',
      // Extra address parts that must never pass through
      country: 'Ελλάς',
      county: 'Περιφερειακή Ενότητα Μαγνησίας',
      'ISO3166-2-lvl4': 'GR-E',
      amenity: 'Bakery',
    },
  }

  test('keeps place_id, lat, lon, display_name and all eleven AC-1 address parts', () => {
    const result = toAddressSearchResult(fullServiceEntry)

    expect(result).toEqual({
      place_id: 42190,
      lat: '39.3621452',
      lon: '22.9427189',
      display_name: 'Κουμουνδούρου 20, Ανάληψη, Βόλος, 385 00, Ελλάς',
      address: {
        house_number: '20',
        road: 'Κουμουνδούρου',
        city: 'Δήμος Βόλου',
        town: 'Βόλος',
        village: 'Ιωλκός',
        suburb: 'Νέα Ιωνία',
        neighbourhood: 'Ανάληψη',
        city_district: 'Δημοτική Ενότητα Βόλου',
        state: 'Θεσσαλία',
        postcode: '385 00',
        country_code: 'gr',
      },
    })
  })

  test('strips extra top-level fields and unknown address parts', () => {
    const result = toAddressSearchResult(fullServiceEntry)

    expect(result).not.toBeNull()
    expect(Object.keys(result!).sort()).toEqual(['address', 'display_name', 'lat', 'lon', 'place_id'])
    expect(result).not.toHaveProperty('licence')
    expect(result).not.toHaveProperty('osm_id')
    expect(result).not.toHaveProperty('osm_type')
    expect(result).not.toHaveProperty('boundingbox')
    expect(result).not.toHaveProperty('class')
    expect(result).not.toHaveProperty('importance')

    expect(Object.keys(result!.address).sort()).toEqual([...ADDRESS_PARTS].sort())
    expect(result!.address).not.toHaveProperty('country')
    expect(result!.address).not.toHaveProperty('county')
    expect(result!.address).not.toHaveProperty('ISO3166-2-lvl4')
    expect(result!.address).not.toHaveProperty('amenity')
  })

  test('omits non-string address parts while keeping the rest of the entry', () => {
    const result = toAddressSearchResult({
      place_id: 7,
      lat: '39.36',
      lon: '22.94',
      display_name: 'Ιάσονος, Βόλος',
      address: {
        road: 'Ιάσονος',
        house_number: 15, // number instead of string
        postcode: null,
        city: ['Βόλος'],
        country_code: 'gr',
      },
    })

    expect(result).toEqual({
      place_id: 7,
      lat: '39.36',
      lon: '22.94',
      display_name: 'Ιάσονος, Βόλος',
      address: {
        road: 'Ιάσονος',
        country_code: 'gr',
      },
    })
  })

  test('returns an empty address object when address is missing or not an object', () => {
    const withoutAddress = toAddressSearchResult({
      place_id: 8,
      lat: '39.36',
      lon: '22.94',
      display_name: 'Βόλος',
    })
    expect(withoutAddress?.address).toEqual({})

    const nullAddress = toAddressSearchResult({
      place_id: 9,
      lat: '39.36',
      lon: '22.94',
      display_name: 'Βόλος',
      address: null,
    })
    expect(nullAddress?.address).toEqual({})
  })

  test.each([
    ['null', null],
    ['undefined', undefined],
    ['a string', 'not an object'],
    ['a number', 123],
    ['missing place_id', { lat: '39.36', lon: '22.94', display_name: 'Βόλος' }],
    ['string place_id', { place_id: '123', lat: '39.36', lon: '22.94', display_name: 'Βόλος' }],
    ['NaN place_id', { place_id: Number.NaN, lat: '39.36', lon: '22.94', display_name: 'Βόλος' }],
    ['Infinity place_id', { place_id: Number.POSITIVE_INFINITY, lat: '39.36', lon: '22.94', display_name: 'Βόλος' }],
    ['missing lat', { place_id: 1, lon: '22.94', display_name: 'Βόλος' }],
    ['numeric lat instead of string', { place_id: 1, lat: 39.36, lon: '22.94', display_name: 'Βόλος' }],
    ['non-numeric lat', { place_id: 1, lat: 'north', lon: '22.94', display_name: 'Βόλος' }],
    ['missing lon', { place_id: 1, lat: '39.36', display_name: 'Βόλος' }],
    ['non-numeric lon', { place_id: 1, lat: '39.36', lon: '', display_name: 'Βόλος' }],
    ['missing display_name', { place_id: 1, lat: '39.36', lon: '22.94' }],
    ['non-string display_name', { place_id: 1, lat: '39.36', lon: '22.94', display_name: 42 }],
  ])('drops an unusable entry when %s', (_label, invalidEntry) => {
    expect(toAddressSearchResult(invalidEntry)).toBeNull()
  })
})

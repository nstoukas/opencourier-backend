import { isPlaceInArea, viewboxOf } from './search-area'

// Row 385: the box around the co-op's served area, and the test of whether a found place is really in it.
describe('viewboxOf (row 385)', () => {
  // A triangle: its box has a north west corner that is outside the area.
  const triangle = [[[22.88, 39.33], [23.02, 39.33], [23.02, 39.41], [22.88, 39.33]]]
  const polygon = { type: 'Polygon', coordinates: triangle }
  const farSquare = [[[23.1, 39.2], [23.2, 39.2], [23.2, 39.25], [23.1, 39.2]]]
  const feature = (geometry: unknown) => ({ type: 'Feature', properties: {}, geometry })

  // West, north, east, south.
  const BOX = '22.88,39.41,23.02,39.33'
  const BOTH = '22.88,39.41,23.2,39.2'

  test.each<[string, unknown, string]>([
    ['a Polygon', polygon, BOX],
    ['a Feature', feature(polygon), BOX],
    ['a FeatureCollection of one', { type: 'FeatureCollection', features: [feature(polygon)] }, BOX],
    ['a MultiPolygon', { type: 'MultiPolygon', coordinates: [triangle, farSquare] }, BOTH],
    [
      'a FeatureCollection of two',
      { type: 'FeatureCollection', features: [feature(polygon), feature({ type: 'Polygon', coordinates: farSquare })] },
      BOTH,
    ],
  ])('%s gives the box around it', (_name, region, box) => {
    expect(viewboxOf(region)).toBe(box)
  })

  // GeoJSON allows a height as a third number; it must not be read as a longitude or latitude.
  const withHeight = (rings: number[][][]) => rings.map((ring) => ring.map((point) => [...point, 250]))

  test.each<[string, unknown, string]>([
    ['a Polygon', { type: 'Polygon', coordinates: withHeight(triangle) }, BOX],
    ['a MultiPolygon', { type: 'MultiPolygon', coordinates: [withHeight(triangle), withHeight(farSquare)] }, BOTH],
  ])('%s whose points have a height gives the same box', (_name, region, box) => {
    expect(viewboxOf(region)).toBe(box)
  })

  test.each<[string, unknown]>([
    ['no region', null],
    ['nothing stored', undefined],
    ['an empty object', {}],
    ['a Point', { type: 'Point', coordinates: [22.94, 39.36] }],
    ['a LineString', { type: 'LineString', coordinates: [[22.9, 39.3], [23, 39.4]] }],
    ['an empty FeatureCollection', { type: 'FeatureCollection', features: [] }],
    ['a Polygon with no points', { type: 'Polygon', coordinates: [] }],
  ])('%s gives no box', (_name, region) => {
    expect(viewboxOf(region)).toBeNull()
  })

  test('a place in the box but outside the area is not in it', () => {
    expect(isPlaceInArea(polygon, { lat: '39.34', lon: '23.00' })).toBe(true)
    expect(isPlaceInArea(polygon, { lat: '39.40', lon: '22.89' })).toBe(false)
  })

  test('with no area every place is in it', () => {
    expect(isPlaceInArea(null, { lat: '37.98', lon: '23.72' })).toBe(true)
  })
})

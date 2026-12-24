import { isPositionInRegion, normalizeRegionForPostGIS } from 'src/utils/geoJsonUtils'

// Row 385: the box around the co-op's served area, as the address service takes it: west, north, east, south. Null when no
// area is set, or its shape is one that quotes treat as "everywhere": then the search is not limited either.
export function viewboxOf(region: unknown): string | null {
  const area = normalizeRegionForPostGIS(region)
  if (area?.type !== 'Polygon' && area?.type !== 'MultiPolygon') return null
  // `flat` turns the nested lists of points into one list: longitude, latitude, longitude, latitude…
  const numbers = (area.coordinates as unknown[]).flat(area.type === 'Polygon' ? 2 : 3) as number[]
  const longitudes = numbers.filter((_, index) => index % 2 === 0)
  const latitudes = numbers.filter((_, index) => index % 2 === 1)
  if (longitudes.length === 0) return null
  return [Math.min(...longitudes), Math.max(...latitudes), Math.max(...longitudes), Math.min(...latitudes)].join(',')
}

// Whether a place found lies in the area itself, by the test a quote uses: the box has corners outside it.
export function isPlaceInArea(region: unknown, place: { lat: string; lon: string }): boolean {
  return isPositionInRegion(region, { latitude: Number.parseFloat(place.lat), longitude: Number.parseFloat(place.lon) })
}

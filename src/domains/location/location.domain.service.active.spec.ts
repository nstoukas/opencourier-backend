import { LocationDomainService } from './location.domain.service'
import { EnumCountryCode } from '@prisma/types'
import { LocationRepository } from 'src/persistence/repositories/location.repository'
import { PrismaService } from 'src/services/prisma/prisma.service'
import { ILocationFindOrCreate } from './interfaces/ILocationFindOrCreate'

describe('LocationDomainService (Row 166: delete for unused Location rows)', () => {
  let service: LocationDomainService
  let mockLocationRepository: jest.Mocked<Partial<LocationRepository>>

  beforeEach(() => {
    mockLocationRepository = {
      findById: jest.fn(),
      findByIds: jest.fn(),
      create: jest.fn(),
      deleteIfUnused: jest.fn().mockResolvedValue(true),
      findByAddress: jest.fn(),
    }
    service = new LocationDomainService(mockLocationRepository as LocationRepository)
  })

  describe('deleteIfUnused (Row 166)', () => {
    it('delegates deletion to locationRepository.deleteIfUnused with the given locationId and answers true', async () => {
      const locationId = 'loc-unused-1'
      mockLocationRepository.deleteIfUnused = jest.fn().mockResolvedValue(true)
      const result = await service.deleteIfUnused(locationId)

      expect(mockLocationRepository.deleteIfUnused).toHaveBeenCalledTimes(1)
      expect(mockLocationRepository.deleteIfUnused).toHaveBeenCalledWith(locationId)
      expect(result).toBe(true)
    })

    it('delegates deletion to locationRepository.deleteIfUnused and answers false when in use', async () => {
      const locationId = 'loc-in-use-1'
      mockLocationRepository.deleteIfUnused = jest.fn().mockResolvedValue(false)
      const result = await service.deleteIfUnused(locationId)

      expect(mockLocationRepository.deleteIfUnused).toHaveBeenCalledTimes(1)
      expect(mockLocationRepository.deleteIfUnused).toHaveBeenCalledWith(locationId)
      expect(result).toBe(false)
    })
  })
})

type Row = Record<string, unknown>

// A small `prisma.location` that keeps its rows in an array and applies the `where` it is given: plain equality on
// each field, plus a top level OR. Anything else throws, so a lookup this fake cannot judge never passes by accident.
class FakeLocationTable {
  rows: Row[] = []

  create = ({ data }: { data: Row }) => {
    const row: Row = { ...data, id: `loc-${this.rows.length + 1}` }
    // The database stores a column that was not given as null.
    row.houseNumber = data.houseNumber ?? null
    // And this one as false (spec 0078).
    row.isAreaOnly = data.isAreaOnly ?? false
    this.rows.push(row)
    return Promise.resolve(row)
  }

  findFirst = ({ where }: { where: Row }) => Promise.resolve(this.rows.find((row) => this.matches(row, where)) ?? null)

  // Spec 0078: a stored address is marked as about to be used before it is handed out.
  updateMany = ({ where, data }: { where: Row; data: Row }) => {
    const rows = this.rows.filter((row) => this.matches(row, where))
    rows.forEach((row) => Object.assign(row, data))
    return Promise.resolve({ count: rows.length })
  }

  private matches(row: Row, where: Row): boolean {
    return Object.entries(where).every(([key, wanted]) => {
      if (key === 'OR') return (wanted as Row[]).some((branch) => this.matches(row, branch))
      // Prisma reads `undefined` as "no condition on this field".
      if (wanted === undefined) return true
      if (wanted !== null && typeof wanted === 'object') throw new Error(`FakeLocationTable cannot apply ${key}`)
      return row[key] === wanted
    })
  }
}

// Row 279: the rider reads the number of the order's own Location row, so one order must never get another's row.
// The real repository runs here, over the fake table above.
describe('LocationDomainService.findOrCreate (Row 279: the house number is part of the address)', () => {
  let table: FakeLocationTable
  let service: LocationDomainService

  // One street at one point: the map often knows the street, not its numbers.
  const iasonos: ILocationFindOrCreate = {
    streetAddress: ['Iasonos'],
    city: 'Volos',
    zipCode: '38221',
    state: 'Thessaly',
    countryCode: EnumCountryCode.GR,
    latitude: 39.3611,
    longitude: 22.9427,
  }

  beforeEach(() => {
    table = new FakeLocationTable()
    service = new LocationDomainService(new LocationRepository({ location: table } as unknown as PrismaService))
  })

  it('numbers 45 and 47 of one street at one point are two rows, each storing the number sent', async () => {
    const door45 = await service.findOrCreate({ ...iasonos, houseNumber: '45' })
    const door47 = await service.findOrCreate({ ...iasonos, houseNumber: '47' })

    expect(door45.houseNumber).toBe('45')
    expect(door47.houseNumber).toBe('47')
    expect(door47.id).not.toBe(door45.id)
    expect(table.rows.map((row) => row.houseNumber)).toEqual(['45', '47'])
  })

  it('the same number again reuses its own row, also when another number was stored first', async () => {
    await service.findOrCreate({ ...iasonos, houseNumber: '45' })
    const door47 = await service.findOrCreate({ ...iasonos, houseNumber: '47' })

    expect((await service.findOrCreate({ ...iasonos, houseNumber: '47' })).id).toBe(door47.id)
    expect(table.rows).toHaveLength(2)
  })

  it.each([undefined, ''])(
    'an address sent with number %p never takes a row that has a number',
    async (houseNumber) => {
      const door45 = await service.findOrCreate({ ...iasonos, houseNumber: '45' })
      const noNumber = await service.findOrCreate({ ...iasonos, houseNumber })

      expect(noNumber.id).not.toBe(door45.id)
      expect(noNumber.houseNumber || null).toBeNull()
    }
  )

  it.each([
    [undefined, null],
    [undefined, ''],
    ['', null],
    ['', ''],
  ])('an address sent with number %p reuses a row stored with number %p', async (sent, stored) => {
    // A numbered door of the same street is there first, so the reuse has to pass it by.
    await service.findOrCreate({ ...iasonos, houseNumber: '45' })
    const existing = await table.create({ data: { ...table.rows[0], houseNumber: stored } })

    expect((await service.findOrCreate({ ...iasonos, houseNumber: sent })).id).toBe(existing.id)
    expect(table.rows).toHaveLength(2)
  })

  it('a number is not lost to a row stored without one: the order gets a new row with its number', async () => {
    const noNumber = await service.findOrCreate(iasonos)
    const door45 = await service.findOrCreate({ ...iasonos, houseNumber: '45' })

    expect(door45.id).not.toBe(noNumber.id)
    expect(door45.houseNumber).toBe('45')
  })
})

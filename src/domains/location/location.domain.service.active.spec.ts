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
// each field, plus OR and AND. Anything else throws, so a lookup this fake cannot judge never passes by accident.
class FakeLocationTable {
  rows: Row[] = []

  create = ({ data }: { data: Row }) => {
    const row: Row = { ...data, id: `loc-${this.rows.length + 1}` }
    // The database stores a column that was not given as null.
    row.street = data.street ?? null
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
      // Prisma accepts AND as a list of conditions or a single condition object; every branch must match.
      if (key === 'AND') {
        if (!Array.isArray(wanted) && (wanted === null || typeof wanted !== 'object')) {
          throw new Error(`FakeLocationTable cannot apply ${key}`)
        }
        const branches = Array.isArray(wanted) ? (wanted as Row[]) : [wanted as Row]
        return branches.every((branch) => this.matches(row, branch))
      }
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

// Row 331: an order sent with no street must never inherit another customer's street saved at the same point.
// Runs the real LocationRepository over FakeLocationTable, alongside row 279's house number rule.
describe('LocationDomainService.findOrCreate (Row 331: an order with no street never takes another street)', () => {
  let table: FakeLocationTable
  let service: LocationDomainService

  // One point in Volos shared by orders with and without a street or house number.
  const point: Omit<ILocationFindOrCreate, 'streetAddress'> = {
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

  it.each([
    ['empty array', []],
    ['empty string', ['']],
  ])('clause (a): an address sent with no street (%s) never takes a row that has a street', async (_label, sent) => {
    const withStreet = await service.findOrCreate({ ...point, streetAddress: ['Κ'] })
    const withoutStreet = await service.findOrCreate({ ...point, streetAddress: sent })

    expect(withoutStreet.id).not.toBe(withStreet.id)
    expect(withoutStreet.street || null).toBeNull()
    expect(table.rows).toHaveLength(2)
  })

  it.each([
    [[], null],
    [[], ''],
    [[''], null],
    [[''], ''],
  ] as const)(
    'clause (a): an address sent with streetAddress %p reuses a row stored with street %p',
    async (sent, stored) => {
      // A row with another customer's street is stored first at the same point, so the lookup must skip it.
      await service.findOrCreate({ ...point, streetAddress: ['Κ'] })
      const existing = await table.create({ data: { ...table.rows[0], street: stored } })

      const found = await service.findOrCreate({ ...point, streetAddress: [...sent] })

      expect(found.id).toBe(existing.id)
      expect(table.rows).toHaveLength(2)
    }
  )

  it.each([
    ['empty array twice', [], []],
    ['empty string twice', [''], ['']],
    ['empty array then empty string', [], ['']],
    ['empty string then empty array', [''], []],
  ])(
    'clause (a): a quote or order sent twice with no street (%s) reuses its own row',
    async (_label, first, second) => {
      await service.findOrCreate({ ...point, streetAddress: ['Κ'] })
      const created = await service.findOrCreate({ ...point, streetAddress: first })
      const reused = await service.findOrCreate({ ...point, streetAddress: second })

      expect(reused.id).toBe(created.id)
      expect(reused.street || null).toBeNull()
      expect(table.rows).toHaveLength(2)
    }
  )

  it.each([null, ''])(
    'clause (b): a street is not lost to a row stored with street %p; each street reuses its own row',
    async (storedNoStreet) => {
      const noStreet = await table.create({
        data: { ...point, street: storedNoStreet, houseNumber: null, formattedAddress: '' },
      })
      const kappa = await service.findOrCreate({ ...point, streetAddress: ['Κ'] })
      const dimitriados = await service.findOrCreate({ ...point, streetAddress: ['Δημητριάδος'] })

      expect(kappa.id).not.toBe(noStreet.id)
      expect(dimitriados.id).not.toBe(noStreet.id)
      expect(dimitriados.id).not.toBe(kappa.id)
      expect(kappa.street).toBe('Κ')
      expect(dimitriados.street).toBe('Δημητριάδος')

      // Sending each street again reuses its own row, never the streetless row or the other street.
      expect((await service.findOrCreate({ ...point, streetAddress: ['Κ'] })).id).toBe(kappa.id)
      expect((await service.findOrCreate({ ...point, streetAddress: ['Δημητριάδος'] })).id).toBe(dimitriados.id)
      expect(table.rows).toHaveLength(3)
    }
  )

  it.each([
    [[], undefined],
    [[], ''],
    [[''], undefined],
    [[''], ''],
  ] as const)(
    'clause (c): no street (%p) and no number (%p) never takes a row with a street and no number',
    async (streetAddress, houseNumber) => {
      // If street used the top-level OR, houseNumber's OR would overwrite it and this lookup would take 'Iasonos'.
      const streetNoNumber = await service.findOrCreate({ ...point, streetAddress: ['Iasonos'] })
      const streetWithNumber = await service.findOrCreate({ ...point, streetAddress: ['Iasonos'], houseNumber: '7' })
      const noStreetWithNumber = await service.findOrCreate({ ...point, streetAddress: [], houseNumber: '7' })

      const neither = await service.findOrCreate({ ...point, streetAddress: [...streetAddress], houseNumber })

      expect(neither.id).not.toBe(streetNoNumber.id)
      expect(neither.id).not.toBe(streetWithNumber.id)
      expect(neither.id).not.toBe(noStreetWithNumber.id)
      expect(neither.street || null).toBeNull()
      expect(neither.houseNumber || null).toBeNull()
      expect(table.rows).toHaveLength(4)
    }
  )

  it.each([
    [null, null],
    [null, ''],
    ['', null],
    ['', ''],
  ] as const)(
    'clause (c): no street and no number reuses stored (street=%p, houseNumber=%p) past streeted and numbered rows',
    async (storedStreet, storedNumber) => {
      await service.findOrCreate({ ...point, streetAddress: ['Iasonos'] })
      await service.findOrCreate({ ...point, streetAddress: [], houseNumber: '7' })
      const target = await table.create({
        data: { ...point, street: storedStreet, houseNumber: storedNumber, formattedAddress: '' },
      })

      expect((await service.findOrCreate({ ...point, streetAddress: [] })).id).toBe(target.id)
      expect((await service.findOrCreate({ ...point, streetAddress: [''], houseNumber: '' })).id).toBe(target.id)
      expect(table.rows).toHaveLength(3)
    }
  )

  it.each([
    [[], null],
    [[], ''],
    [[''], null],
    [[''], ''],
  ] as const)(
    'clause (c): no street (%p) with a house number never takes a streeted or numberless row and reuses stored street %p',
    async (sentStreet, storedStreet) => {
      const streetWith7 = await service.findOrCreate({ ...point, streetAddress: ['Iasonos'], houseNumber: '7' })
      const neither = await service.findOrCreate({ ...point, streetAddress: [] })
      const noStreetWith9 = await service.findOrCreate({ ...point, streetAddress: [], houseNumber: '9' })

      const noStreetWith7 = await service.findOrCreate({
        ...point,
        streetAddress: [...sentStreet],
        houseNumber: '7',
      })
      expect(noStreetWith7.id).not.toBe(streetWith7.id)
      expect(noStreetWith7.id).not.toBe(neither.id)
      expect(noStreetWith7.id).not.toBe(noStreetWith9.id)
      expect(noStreetWith7.street || null).toBeNull()
      expect(noStreetWith7.houseNumber).toBe('7')

      // Repeat with a stored street of null or '' reuses that row instead of creating another.
      table.rows[table.rows.length - 1]!.street = storedStreet
      expect((await service.findOrCreate({ ...point, streetAddress: [...sentStreet], houseNumber: '7' })).id).toBe(
        noStreetWith7.id
      )
      expect(table.rows).toHaveLength(4)
    }
  )

  it('clause (c): a street with no number never takes a streetless row or a numbered row of the same street', async () => {
    const neither = await service.findOrCreate({ ...point, streetAddress: [] })
    const streetWith7 = await service.findOrCreate({ ...point, streetAddress: ['Iasonos'], houseNumber: '7' })

    const streetNoNumber = await service.findOrCreate({ ...point, streetAddress: ['Iasonos'] })
    expect(streetNoNumber.id).not.toBe(neither.id)
    expect(streetNoNumber.id).not.toBe(streetWith7.id)
    expect(streetNoNumber.street).toBe('Iasonos')
    expect(streetNoNumber.houseNumber || null).toBeNull()

    // Sending the same street with no number again reuses its row.
    expect((await service.findOrCreate({ ...point, streetAddress: ['Iasonos'], houseNumber: '' })).id).toBe(
      streetNoNumber.id
    )
    expect(table.rows).toHaveLength(3)
  })

  it('FakeLocationTable still throws on an unsupported operator inside where or AND', async () => {
    await table.create({ data: { ...point, street: 'Iasonos' } })
    expect(() => table.findFirst({ where: { street: { contains: 'Ias' } } })).toThrow(
      'FakeLocationTable cannot apply street'
    )
    expect(() => table.findFirst({ where: { AND: [{ street: { contains: 'Ias' } }] } })).toThrow(
      'FakeLocationTable cannot apply street'
    )
  })
})

// Row 332: missing or empty streetAddress stores null on both the lookup and the newly created row,
// and never crashes when streetAddress is omitted.
describe('LocationDomainService.findOrCreate (Row 332: street stored whole or null on search and create)', () => {
  const basePoint: Omit<ILocationFindOrCreate, 'streetAddress'> = {
    city: 'Volos',
    zipCode: '38221',
    state: 'Thessaly',
    countryCode: EnumCountryCode.GR,
    latitude: 39.3611,
    longitude: 22.9427,
  }

  it.each([
    ['omitted (undefined)', undefined],
    ['empty list', []],
    ['empty text in list', ['']],
  ])('passes street: null to both findByAddress and create when streetAddress is %s', async (_label, streetAddress) => {
    const mockRepo = {
      findByAddress: jest.fn().mockResolvedValue(null),
      claimForUse: jest.fn(),
      create: jest.fn().mockImplementation((data) => Promise.resolve({ id: 'loc-1', ...data })),
    }
    const service = new LocationDomainService(mockRepo as unknown as LocationRepository)

    const result = await service.findOrCreate({ ...basePoint, streetAddress })

    expect(mockRepo.findByAddress).toHaveBeenCalledWith(expect.objectContaining({ street: null }))
    expect(mockRepo.create).toHaveBeenCalledWith(expect.objectContaining({ street: null }))
    expect(result.street).toBeNull()
  })

  it('passes the full street string to both findByAddress and create (never a single character)', async () => {
    const mockRepo = {
      findByAddress: jest.fn().mockResolvedValue(null),
      claimForUse: jest.fn(),
      create: jest.fn().mockImplementation((data) => Promise.resolve({ id: 'loc-2', ...data })),
    }
    const service = new LocationDomainService(mockRepo as unknown as LocationRepository)

    const result = await service.findOrCreate({ ...basePoint, streetAddress: ['Κοραή 5'] })

    expect(mockRepo.findByAddress).toHaveBeenCalledWith(expect.objectContaining({ street: 'Κοραή 5' }))
    expect(mockRepo.create).toHaveBeenCalledWith(expect.objectContaining({ street: 'Κοραή 5' }))
    expect(result.street).toBe('Κοραή 5')
  })

  it('omitted streetAddress does not crash and never inherits an existing street at the same point', async () => {
    const table = new FakeLocationTable()
    const service = new LocationDomainService(new LocationRepository({ location: table } as unknown as PrismaService))

    const withStreet = await service.findOrCreate({ ...basePoint, streetAddress: ['Κοραή 5'] })
    const withoutStreet = await service.findOrCreate({ ...basePoint })

    expect(withoutStreet.id).not.toBe(withStreet.id)
    expect(withoutStreet.street).toBeNull()
    expect(table.rows).toHaveLength(2)
  })
})

import { EnumCountryCode } from '@prisma/types'
import { LocationRepository } from 'src/persistence/repositories/location.repository'
import { freshDatabase } from 'src/persistence/test-database.spec'
import { addLocation } from 'src/persistence/test-rows.spec'
import { LocationDomainService } from './location.domain.service'

// Row 331 on a real Postgres: confirms Prisma's AND around the street OR works alongside the houseNumber OR
// against stored null and '' values, and never hands another customer's street to a streetless order.
describe('LocationDomainService / LocationRepository.findByAddress on real Postgres (Row 331)', () => {
  const database = freshDatabase()

  const point = {
    city: 'Volos',
    zipCode: '38221',
    state: 'Thessaly',
    countryCode: EnumCountryCode.GR,
    latitude: 39.3611,
    longitude: 22.9427,
  }

  test('no street and no number: AND of two ORs skips streeted and numbered rows, and matches every null/empty pair', async () => {
    const { prisma } = database
    const repository = new LocationRepository(prisma)
    const service = new LocationDomainService(repository)

    // Decoys at the same point: each fails at least one of the two ORs (street or houseNumber).
    await addLocation(prisma, { ...point, street: 'Κ', houseNumber: null })
    await addLocation(prisma, { ...point, street: 'Κ', houseNumber: '' })
    await addLocation(prisma, { ...point, street: 'Κ', houseNumber: '7' })
    await addLocation(prisma, { ...point, street: null, houseNumber: '7' })
    await addLocation(prisma, { ...point, street: '', houseNumber: '7' })

    // None of the decoys has both an empty street and an empty house number.
    expect(await repository.findByAddress({ ...point, street: null, houseNumber: null })).toBeNull()

    // Each of the four (null | '') x (null | '') stored combinations must be matched by a streetless, numberless lookup.
    const pairs: Array<[string | null, string | null]> = [
      [null, null],
      [null, ''],
      ['', null],
      ['', ''],
    ]
    for (const [storedStreet, storedNumber] of pairs) {
      const target = await addLocation(prisma, { ...point, street: storedStreet, houseNumber: storedNumber })

      const byEmptyArray = await service.findOrCreate({ ...point, streetAddress: [] })
      const byEmptyString = await service.findOrCreate({ ...point, streetAddress: [''], houseNumber: '' })
      expect(byEmptyArray.id).toBe(target.id)
      expect(byEmptyString.id).toBe(target.id)

      // Remove this target so the next stored pair is tested on its own against the decoys.
      await prisma.location.delete({ where: { id: target.id } })
    }
  })

  test('no street with a number, a street with no number, and a street with a number stay separate on real Postgres', async () => {
    const { prisma } = database
    const service = new LocationDomainService(new LocationRepository(prisma))

    const streetWithNumber = await addLocation(prisma, { ...point, street: 'Κ', houseNumber: '7' })
    const streetNoNumber = await addLocation(prisma, { ...point, street: 'Κ', houseNumber: '' })
    const noStreetWithNumber = await addLocation(prisma, { ...point, street: '', houseNumber: '7' })
    const neither = await addLocation(prisma, { ...point, street: null, houseNumber: null })

    expect((await service.findOrCreate({ ...point, streetAddress: ['Κ'], houseNumber: '7' })).id).toBe(
      streetWithNumber.id
    )
    expect((await service.findOrCreate({ ...point, streetAddress: ['Κ'] })).id).toBe(streetNoNumber.id)
    expect((await service.findOrCreate({ ...point, streetAddress: [], houseNumber: '7' })).id).toBe(
      noStreetWithNumber.id
    )
    expect((await service.findOrCreate({ ...point, streetAddress: [''] })).id).toBe(neither.id)
    expect(await prisma.location.count()).toBe(4)
  })
})

import { EnumDataRequestStatus } from '@prisma/types'
import { NOW, openRequest, requestWorld, RequestWorld } from 'src/domains/privacy/data-request-fixtures.spec'
import { DataRequestRow } from 'src/persistence/repositories/data-request.repository'
import { DataRequestAdminDto } from './data-request.admin.dto'

// Row 408 (spec 0078, "Value sourcing"): the admin's answer says which language the person of the request uses, so the
// copy of their data can start from it. Read by the real service and repository, on the fake database.
describe('DataRequestAdminDto.subjectLanguage (row 408)', () => {
  let world: RequestWorld

  beforeEach(() => {
    world = requestWorld()
  })

  const addRider = (language: string | null) => {
    world.db.add('user', { id: 'user-rider', role: ['COURIER'], email: 'nikos@example.gr', password: 'hash', language })
    world.db.add('courier', { id: 'rider-1', userId: 'user-rider', firstName: 'Nikos', lastName: 'Pappas' })
  }
  const addShop = (language: string | null) => {
    world.db.add('user', { id: 'user-shop', role: ['PARTNER'], email: 'shop@example.gr', password: 'hash', language })
    world.db.add('partner', { id: 'shop-1', name: 'Taverna', userId: 'user-shop' })
  }

  // The same request the two ways admin reads it: its own page, and its row in the list.
  async function rowsOf(id: string): Promise<DataRequestRow[]> {
    const { request } = await world.service.details(id, 'admin-1', NOW)
    const listed = (await world.requests.list(EnumDataRequestStatus.OPEN, 1, 20)).rows.find((row) => row.id === id)
    if (!listed) throw new Error('The request is not in the list')
    return [request, listed]
  }
  const languagesOf = async (id: string) =>
    (await rowsOf(id)).map((row) => new DataRequestAdminDto(row).subjectLanguage)

  // The admin who asks reads Greek in this database, so 'en' can only be the person's own.
  test.each(['en', 'el'])("a rider who uses the app in %s: the rider's own language", async (language) => {
    addRider(language)
    expect(await languagesOf(await openRequest(world, { courierId: 'rider-1' }))).toEqual([language, language])
  })

  test.each(['en', 'el'])("a restaurant whose login uses %s: the login's language", async (language) => {
    addShop(language)
    expect(await languagesOf(await openRequest(world, { partnerId: 'shop-1' }))).toEqual([language, language])
  })

  test('the answer to opening a request says it too', async () => {
    addRider('en')
    const row = await world.service.open(
      { kind: 'ACCESS', subjectKind: 'RIDER', courierId: 'rider-1', receivedDay: '2026-12-15' },
      'admin-1',
      NOW
    )
    expect(new DataRequestAdminDto(row).subjectLanguage).toBe('en')
  })

  test('Greek for a customer, who has no login', async () => {
    expect(await languagesOf(await openRequest(world))).toEqual(['el', 'el'])
  })

  test('Greek for a restaurant with no login', async () => {
    world.db.add('partner', { id: 'shop-1', name: 'Taverna', userId: null })
    expect(await languagesOf(await openRequest(world, { partnerId: 'shop-1' }))).toEqual(['el', 'el'])
  })

  test.each(['fr', 'EN', '', null])('Greek for a value the app does not know: %j', async (language) => {
    addRider(language)
    addShop(language)
    expect(await languagesOf(await openRequest(world, { courierId: 'rider-1' }))).toEqual(['el', 'el'])
    expect(await languagesOf(await openRequest(world, { partnerId: 'shop-1' }))).toEqual(['el', 'el'])
  })

  test('of the login only the language is read, and nothing else of it reaches the answer', async () => {
    addRider('en')
    addShop('en')
    const rows = [
      ...(await rowsOf(await openRequest(world, { courierId: 'rider-1' }))),
      ...(await rowsOf(await openRequest(world, { partnerId: 'shop-1' }))),
    ]

    expect(rows.map((row) => (row.courier ?? row.partner)?.user)).toEqual(rows.map(() => ({ language: 'en' })))
    const answers = JSON.stringify(rows.map((row) => new DataRequestAdminDto(row)))
    expect(answers).not.toMatch(/example\.gr|hash|user-rider|user-shop/)
  })
})

import { EnumUserRole } from '@prisma/types'
import { freshDatabase } from 'src/persistence/test-database.spec'
import { addRestaurant, addRider, addUser } from 'src/persistence/test-rows.spec'
import { Client, wholeServer } from 'src/persistence/whole-server.spec'
import { ADMIN_ONLY, BOTH } from './admin-routes-list.spec'

// Spec 0108 (AC-1, AC-2, AC-3): the written list of admin routes, each one asked of the whole running server, so the real
// guard answers. Ids are made up and bodies empty: only whether the role was refused matters here, not what came after.
describe('Every admin route, asked by each role (Spec 0108)', () => {
  const database = freshDatabase()
  const server = wholeServer(database)

  // The server logs the made up requests' own errors.
  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => {})
    jest.spyOn(console, 'error').mockImplementation(() => {})
  })
  afterEach(() => {
    jest.restoreAllMocks()
  })

  function ask(as: Client, route: string) {
    const [method, path] = route.split(' ') as [string, string]
    const url = `/api/admin/v1/${path.replace(/:\w+/g, 'nothing')}`
    if (method === 'GET') return as.get(url)
    if (method === 'DELETE') return as.delete(url)
    if (method === 'PUT') return as.put(url)
    if (method === 'PATCH') return as.patch(url)
    return as.post(url)
  }

  // The routes that answered 403, or did not.
  async function refused(as: Client, routes: string[]) {
    const yes: string[] = []
    const no: string[] = []
    for (const route of routes) ((await ask(as, route)).status === 403 ? yes : no).push(route)
    return { yes, no }
  }

  const login = async (role: EnumUserRole) =>
    server.as(await addUser(database.prisma, { role: [role], email: `${role}@coop.test` }))

  test('a dispatcher gets 403 on every admins’ route (AC-2)', async () => {
    const { no } = await refused(await login('DISPATCHER'), ADMIN_ONLY)
    expect(no).toEqual([])
  })

  test('a dispatcher is let in on every route marked both (AC-1)', async () => {
    const { yes } = await refused(await login('DISPATCHER'), BOTH)
    expect(yes).toEqual([])
  })

  test('an admin is let in on every route, as before (AC-3)', async () => {
    const { yes } = await refused(await login('ADMIN'), [...BOTH, ...ADMIN_ONLY])
    expect(yes).toEqual([])
  })

  test.each(['COURIER', 'PARTNER'] as const)('a %s login gets 403 on every admin route, `me` too', async (role) => {
    const user = await addUser(database.prisma, { role: [role], email: `${role}@coop.test` })
    if (role === 'COURIER') await addRider(database.prisma, { userId: user.id })
    else await addRestaurant(database.prisma, { userId: user.id })
    const { no } = await refused(await server.as(user), [...BOTH, ...ADMIN_ONLY])
    expect(no).toEqual([])
  })
})

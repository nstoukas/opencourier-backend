import { EnumUserRole } from '@prisma/types'
import request from 'supertest'
import { freshDatabase } from 'src/persistence/test-database.spec'
import { addRestaurant, addRider, addUser } from 'src/persistence/test-rows.spec'
import { wholeServer } from 'src/persistence/whole-server.spec'
import { AuthDomainService } from './auth.domain.service'
import { PasswordService } from './password.service'

// Spec 0108 (AC-1, AC-14): who signs in to the dashboard, and what a closed login is told at each door, over HTTP of the
// whole server with real password hashes and real tokens.
describe('Signing in to the dashboard (Spec 0108)', () => {
  const database = freshDatabase()
  const server = wholeServer(database)
  const PASSWORD = 'a long password'

  // The shared test settings write the lifetime as "1h", which the token service reads as one second.
  beforeAll(() => {
    process.env.JWT_REFRESH_EXPIRATION = '3600'
  })
  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => {})
  })
  afterEach(() => {
    jest.restoreAllMocks()
  })

  // Sign ins are limited per email and minute, and the server outlives each test, so no two tests share an address.
  let made = 0
  async function account(role: EnumUserRole) {
    const email = `${role.toLowerCase()}-${++made}@coop.test`
    const password = await server.app.get(PasswordService, { strict: false }).hash(PASSWORD)
    const user = await addUser(database.prisma, { role: [role], email, password })
    if (role === 'COURIER') await addRider(database.prisma, { userId: user.id })
    if (role === 'PARTNER') await addRestaurant(database.prisma, { userId: user.id })
    return user
  }

  const signIn = (email: string | null, password = PASSWORD) =>
    request(server.app.getHttpServer()).post('/api/admin/v1/auth/login').send({ email, password })

  // Closed after its tokens were made, with the credentials changed too, as the close route leaves it.
  const close = (id: string) =>
    database.prisma.user.update({ where: { id }, data: { closedAt: new Date(), credentialsChangedAt: new Date() } })

  test.each(['ADMIN', 'DISPATCHER'] as const)(
    'the %s login signs in, and `me` says the role (AC-1, AC-3)',
    async (role) => {
      const user = await account(role)
      const { status, body } = await signIn(user.email)
      expect(status).toBe(201)
      expect(body.result.role).toEqual([role])
      const me = await request(server.app.getHttpServer())
        .get('/api/admin/v1/auth/me')
        .set('Authorization', `Bearer ${body.result.session.accessToken}`)
      expect(me.status).toBe(200)
      expect(me.body.result).toMatchObject({ id: user.id, role: [role] })
    }
  )

  test.each(['COURIER', 'PARTNER'] as const)('a %s is refused with 403 and gets no session (AC-1)', async (role) => {
    const user = await account(role)
    const { status, body } = await signIn(user.email)
    expect(status).toBe(403)
    expect(JSON.stringify(body)).not.toMatch(/accessToken|refreshToken/)
  })

  test('a closed login: 403 LOGIN_CLOSED with the right password only (AC-14)', async () => {
    const open = await account('ADMIN')
    const closed = await account('DISPATCHER')
    await close(closed.id)

    const right = await signIn(closed.email)
    expect(right.status).toBe(403)
    expect(right.body.result[0]).toMatchObject({
      code: 'LOGIN_CLOSED',
      message: 'This login is closed. Ask an admin.',
    })
    expect(JSON.stringify(right.body)).not.toContain('accessToken')

    // A wrong password gets exactly what an open login's wrong password gets: nothing about the account.
    const wrong = await signIn(closed.email, 'not the password')
    const ordinary = await signIn(open.email, 'not the password')
    expect(wrong.status).toBe(403)
    expect(wrong.body).toEqual(ordinary.body)
    expect(wrong.body.result[0].code).not.toBe('LOGIN_CLOSED')
  })

  test('an admin closes a login: its old tokens get 401 LOGIN_CLOSED, and its connections are cut (AC-14)', async () => {
    const admin = await account('ADMIN')
    const dispatcher = await account('DISPATCHER')
    const signedIn = await signIn(dispatcher.email)
    const { session } = signedIn.body.result
    const asDispatcher = await server.as(dispatcher)
    expect((await asDispatcher.get('/api/admin/v1/auth/me')).status).toBe(200)

    const closing = await (await server.as(admin)).post(`/api/admin/v1/dashboard-logins/${dispatcher.id}/close`)
    expect(closing.status).toBe(200)
    expect(server.sent.sockets).toContainEqual(['disconnectUser', dispatcher.id])
    // Tokens are timed in whole seconds, so the change is moved a minute on: now the tokens above are older than it, and
    // "credentials changed" applies to them as much as "closed" does. The person must read that the login is closed.
    await database.prisma.user.update({
      where: { id: dispatcher.id },
      data: { credentialsChangedAt: new Date(Date.now() + 60_000) },
    })

    const me = await asDispatcher.get('/api/admin/v1/auth/me')
    expect([me.status, me.body.result[0].code]).toEqual([401, 'LOGIN_CLOSED'])
    const act = await asDispatcher.put('/api/admin/v1/auth/language', { language: 'en' })
    expect([act.status, act.body.result[0].code]).toEqual([401, 'LOGIN_CLOSED'])

    // The refresh token, on the one path that takes one.
    const refresh = await request(server.app.getHttpServer())
      .post('/api/courier/v1/auth/refresh-tokens')
      .set('x-refresh-token', session.refreshToken)
      .send({ userId: dispatcher.id, refreshToken: session.refreshToken })
    expect([refresh.status, refresh.body.result[0].code]).toEqual([401, 'LOGIN_CLOSED'])

    // A session made without a password.
    const stored = await database.prisma.user.findUniqueOrThrow({ where: { id: dispatcher.id } })
    await expect(
      server.app.get(AuthDomainService, { strict: false }).createSessionForUser(stored as never)
    ).rejects.toMatchObject({ code: 'LOGIN_CLOSED' })
  })
})

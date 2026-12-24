// The whole server on a real Postgres. Imported first: it sets the test's environment before anything reads it.
import { wholeServer } from 'src/persistence/whole-server.spec'
import { Logger } from '@nestjs/common'
import { EnumUserRole, Prisma } from '@prisma/types'
import request from 'supertest'
import { PasswordService } from 'src/domains/auth/password.service'
import { freshDatabase } from 'src/persistence/test-database.spec'
import { addUser } from 'src/persistence/test-rows.spec'

// Spec 0108 (row 359), AC-13 to AC-22 over HTTP: the Logins routes, own password, and what a closed, reopened or changed
// login meets at the doors.

// Sign ins are counted per minute and every test here signs in. The shared helper's override does not reach a global guard,
// so the guard is replaced whole. The own password limit has its own test beside the auth controller.
jest.mock('src/services/request-limit/request-limit.guard', () => ({
  RequestLimitGuard: class {
    canActivate = () => true
  },
}))

// ResponseFormatMiddleware wraps every answer: `result` is the data, or a list with one refusal.
const data = (answer: request.Response) => answer.body.result
const refusal = (answer: request.Response) => answer.body.result[0]

const database = freshDatabase()
const server = wholeServer(database)

const API = '/api/admin/v1'
const LOGINS = `${API}/dashboard-logins`
const PASSWORD = 'first-password-ΑΒΓ'

let logged: jest.SpyInstance[]
beforeEach(() => {
  logged = [
    ...(['log', 'warn', 'error', 'debug', 'verbose'] as const).map((level) =>
      jest.spyOn(Logger.prototype, level).mockImplementation(() => {})
    ),
    ...(['log', 'warn', 'error', 'info', 'debug'] as const).map((level) =>
      jest.spyOn(console, level).mockImplementation(() => {})
    ),
  ]
})
afterEach(() => jest.restoreAllMocks())

// A token is dated in whole seconds, and one from the same second as a change still passes: wait for the next second.
const nextSecond = () => new Promise((done) => setTimeout(done, 1100))

async function addLogin(email: string, role: EnumUserRole[], fields: Partial<Prisma.UserUncheckedCreateInput> = {}) {
  const password = await server.app.get(PasswordService, { strict: false }).hash(PASSWORD)
  return addUser(database.prisma, { email, role, password, ...fields })
}
const addAdmin = (email = 'admin@coop.gr') => addLogin(email, [EnumUserRole.ADMIN])
const addDispatcher = (email = 'duty@coop.gr') => addLogin(email, [EnumUserRole.DISPATCHER])

const http = () => server.app.getHttpServer()
const signIn = (email: string, password = PASSWORD) =>
  request(http()).post(`${API}/auth/login`).send({ email, password })
const as = (token: string) => ({
  get: (path: string) => request(http()).get(path).set('Authorization', `Bearer ${token}`),
  post: (path: string, body: object = {}) =>
    request(http()).post(path).set('Authorization', `Bearer ${token}`).send(body),
  put: (path: string, body: object) => request(http()).put(path).set('Authorization', `Bearer ${token}`).send(body),
})
async function signedIn(email: string, password = PASSWORD) {
  const answer = await signIn(email, password).expect(201)
  return as(data(answer).session.accessToken)
}
const disconnected = () => server.sent.sockets.filter(([name]) => name === 'disconnectUser').map(([, id]) => id)

const newLogin = { displayName: 'Ελένη', email: 'eleni@coop.gr', password: 'eleni-password', role: 'DISPATCHER' }

describe('create (AC-13, AC-21)', () => {
  test('an admin makes a login that can sign in at once, stored lower case', async () => {
    await addAdmin()
    const admin = await signedIn('admin@coop.gr')

    const answer = await admin.post(LOGINS, { ...newLogin, email: '  Eleni@Coop.GR ' }).expect(201)

    expect(data(answer)).toEqual({
      id: expect.any(String),
      label: 'Ελένη (eleni@coop.gr)',
      displayName: 'Ελένη',
      email: 'eleni@coop.gr',
      role: 'DISPATCHER',
      closedAt: null,
      isMe: false,
      alsoRiderOrRestaurant: false,
    })
    const stored = await database.prisma.user.findUniqueOrThrow({ where: { id: data(answer).id } })
    expect(stored).toMatchObject({ role: ['DISPATCHER'], language: 'el' })
    await signedIn('eleni@coop.gr', 'eleni-password')
  })

  test.each(['eleni@coop.gr', 'ELENI@COOP.GR'])(
    'an email in use, typed as %s, is 409 with a sentence',
    async (email) => {
      await addAdmin()
      // Stored with capitals, as an older login may be.
      await addLogin('Eleni@coop.gr', [EnumUserRole.COURIER])
      const admin = await signedIn('admin@coop.gr')

      const answer = await admin.post(LOGINS, { ...newLogin, email }).expect(409)

      expect(refusal(answer).code).toBe('COURIER_EMAIL_TAKEN')
      expect(await database.prisma.user.count()).toBe(2)
    }
  )

  test.each([
    ['a password of 7', { password: '1234567' }],
    ['a password of 73', { password: 'x'.repeat(73) }],
    ['a number as the password', { password: 1234567890 }],
    ['no password', { password: undefined }],
    ["a rider's role", { role: 'COURIER' }],
    ["a restaurant's role", { role: 'PARTNER' }],
    ['two roles', { role: ['DISPATCHER', 'COURIER'] }],
    ['no role', { role: undefined }],
    ['no email', { email: undefined }],
    ['an email that is none', { email: 'eleni' }],
    ['no name', { displayName: undefined }],
    ['an empty name', { displayName: '  ' }],
    ['a name of 61', { displayName: 'α'.repeat(61) }],
  ])('%s is 400 and nothing is made', async (_what, change) => {
    await addAdmin()
    const admin = await signedIn('admin@coop.gr')

    await admin.post(LOGINS, { ...newLogin, ...change }).expect(400)

    expect(await database.prisma.user.count()).toBe(1)
  })

  test.each([8, 72])('a password of %i characters is accepted', async (length) => {
    await addAdmin()
    const admin = await signedIn('admin@coop.gr')

    await admin.post(LOGINS, { ...newLogin, password: 'x'.repeat(length) }).expect(201)
  })
})

describe('who may use the Logins routes (AC-13)', () => {
  test('a dispatcher is 403 on every one, and nobody without a login gets in', async () => {
    const other = await addAdmin()
    await addDispatcher()
    const dispatcher = await signedIn('duty@coop.gr')
    const one = `${LOGINS}/${other.id}`

    await dispatcher.get(LOGINS).expect(403)
    await dispatcher.post(LOGINS, newLogin).expect(403)
    await dispatcher.get(`${one}/changes`).expect(403)
    await dispatcher.post(`${one}/close`).expect(403)
    await dispatcher.post(`${one}/reopen`, { password: 'another-password' }).expect(403)
    await dispatcher.put(`${one}/role`, { role: 'DISPATCHER' }).expect(403)
    await dispatcher.put(`${one}/password`, { password: 'another-password' }).expect(403)
    await request(http()).get(LOGINS).expect(401)

    expect(await database.prisma.user.count()).toBe(2)
    expect(await database.prisma.dashboardLoginChange.count()).toBe(0)
    expect(disconnected()).toEqual([])
  })
})

describe('closing and reopening (AC-14, AC-15, AC-17)', () => {
  test('a closed login is told so only after the right password, and its open session stops', async () => {
    await addAdmin()
    const target = await addDispatcher()
    const admin = await signedIn('admin@coop.gr')
    const theirs = await signedIn('duty@coop.gr')
    await nextSecond()

    const closed = await admin.post(`${LOGINS}/${target.id}/close`).expect(200)

    expect(data(closed).closedAt).toEqual(expect.any(String))
    expect(disconnected()).toEqual([target.id])
    const right = await signIn('duty@coop.gr').expect(403)
    expect(refusal(right)).toMatchObject({ code: 'LOGIN_CLOSED', message: 'This login is closed. Ask an admin.' })
    const wrong = await signIn('duty@coop.gr', 'not-the-password').expect(403)
    expect(refusal(wrong).code).not.toBe('LOGIN_CLOSED')
    expect(JSON.stringify(wrong.body)).not.toContain('closed')
    const next = await theirs.get(`${API}/auth/me`).expect(401)
    expect(refusal(next).code).toBe('LOGIN_CLOSED')
  })

  test('reopening asks for a new password: the old one and the old session stay dead, the name stays', async () => {
    await addAdmin()
    const target = await addDispatcher()
    await database.prisma.user.update({ where: { id: target.id }, data: { displayName: 'Ελένη' } })
    const admin = await signedIn('admin@coop.gr')
    const theirs = await signedIn('duty@coop.gr')
    await nextSecond()
    await admin.post(`${LOGINS}/${target.id}/close`).expect(200)

    await admin.post(`${LOGINS}/${target.id}/reopen`, { password: 'short' }).expect(400)
    await admin.post(`${LOGINS}/${target.id}/reopen`).expect(400)
    const reopened = await admin.post(`${LOGINS}/${target.id}/reopen`, { password: 'second-password' }).expect(200)

    expect(data(reopened)).toMatchObject({ closedAt: null, displayName: 'Ελένη' })
    await signIn('duty@coop.gr').expect(403)
    const old = await theirs.get(`${API}/auth/me`).expect(401)
    expect(refusal(old).code).toBe('CREDENTIALS_CHANGED')
    await signedIn('duty@coop.gr', 'second-password')
  })

  test('your own login is 409 and you stay in; an unknown id, or a rider, is 404', async () => {
    const me = await addAdmin()
    const rider = await addLogin('rider@coop.gr', [EnumUserRole.COURIER])
    const admin = await signedIn('admin@coop.gr')
    const own = `${LOGINS}/${me.id}`

    expect(refusal(await admin.post(`${own}/close`).expect(409)).code).toBe('DASHBOARD_LOGIN_OWN')
    await admin.post(`${own}/reopen`, { password: 'another-password' }).expect(409)
    await admin.put(`${own}/role`, { role: 'DISPATCHER' }).expect(409)
    await admin.put(`${own}/password`, { password: 'another-password' }).expect(409)
    for (const id of [rider.id, 'nobody']) {
      expect(refusal(await admin.post(`${LOGINS}/${id}/close`).expect(404)).code).toBe('DASHBOARD_LOGIN_NOT_FOUND')
      await admin.post(`${LOGINS}/${id}/reopen`, { password: 'another-password' }).expect(404)
      await admin.put(`${LOGINS}/${id}/role`, { role: 'ADMIN' }).expect(404)
      await admin.put(`${LOGINS}/${id}/password`, { password: 'another-password' }).expect(404)
      await admin.get(`${LOGINS}/${id}/changes`).expect(404)
    }

    expect(await database.prisma.dashboardLoginChange.count()).toBe(0)
    await admin.get(`${API}/auth/me`).expect(200)
  })

  test('already closed, already open and the same role are 409, each with its code', async () => {
    await addAdmin()
    const target = await addDispatcher()
    const admin = await signedIn('admin@coop.gr')
    const one = `${LOGINS}/${target.id}`
    const code = async (test: request.Test) => refusal(await test.expect(409)).code

    expect(await code(admin.post(`${one}/reopen`, { password: 'another-password' }))).toBe(
      'DASHBOARD_LOGIN_ALREADY_OPEN'
    )
    expect(await code(admin.put(`${one}/role`, { role: 'DISPATCHER' }))).toBe('DASHBOARD_LOGIN_SAME_ROLE')
    await admin.post(`${one}/close`).expect(200)
    expect(await code(admin.post(`${one}/close`))).toBe('DASHBOARD_LOGIN_ALREADY_CLOSED')
    expect(await code(admin.put(`${one}/role`, { role: 'ADMIN' }))).toBe('DASHBOARD_LOGIN_IS_CLOSED')
    expect(await code(admin.put(`${one}/password`, { password: 'another-password' }))).toBe('DASHBOARD_LOGIN_IS_CLOSED')
  })
})

describe('role and password of another login (AC-16, AC-19, AC-22)', () => {
  test('a new role holds from the next request and the person is signed out', async () => {
    await addAdmin()
    const target = await addDispatcher()
    const admin = await signedIn('admin@coop.gr')
    const theirs = await signedIn('duty@coop.gr')
    await theirs.get(LOGINS).expect(403)
    await nextSecond()

    await admin.put(`${LOGINS}/${target.id}/role`, { role: 'COURIER' }).expect(400)
    const changed = await admin.put(`${LOGINS}/${target.id}/role`, { role: 'ADMIN' }).expect(200)

    expect(data(changed).role).toBe('ADMIN')
    expect(disconnected()).toEqual([target.id])
    expect(refusal(await theirs.get(`${API}/auth/me`).expect(401)).code).toBe('CREDENTIALS_CHANGED')
    await (await signedIn('duty@coop.gr')).get(LOGINS).expect(200)
  })

  test('a password an admin sets signs the person out everywhere; 204 with no body', async () => {
    await addAdmin()
    const target = await addDispatcher()
    const admin = await signedIn('admin@coop.gr')
    const theirs = await signedIn('duty@coop.gr')
    await nextSecond()

    await admin.put(`${LOGINS}/${target.id}/password`, { password: 'short' }).expect(400)
    await admin.put(`${LOGINS}/${target.id}/password`, { password: 1234567890 }).expect(400)
    const answer = await admin.put(`${LOGINS}/${target.id}/password`, { password: 'second-password' }).expect(204)

    expect(answer.body).toEqual({})
    expect(disconnected()).toEqual([target.id])
    await theirs.get(`${API}/auth/me`).expect(401)
    await signIn('duty@coop.gr').expect(403)
    await signedIn('duty@coop.gr', 'second-password')
  })

  test("an admin's login that is also a rider's is listed, marked, and can't be changed", async () => {
    await addAdmin()
    const mixed = await addLogin('both@coop.gr', [EnumUserRole.ADMIN, EnumUserRole.COURIER])
    const admin = await signedIn('admin@coop.gr')
    const one = `${LOGINS}/${mixed.id}`

    const list = await admin.get(LOGINS).expect(200)

    expect(data(list).find((login: { id: string }) => login.id === mixed.id)).toMatchObject({
      alsoRiderOrRestaurant: true,
    })
    expect(refusal(await admin.post(`${one}/close`).expect(409)).code).toBe('DASHBOARD_LOGIN_MIXED')
    await admin.put(`${one}/role`, { role: 'DISPATCHER' }).expect(409)
    await admin.put(`${one}/password`, { password: 'another-password' }).expect(409)
  })
})

describe('own password (AC-18)', () => {
  const change = { currentPassword: PASSWORD, newPassword: 'second-password' }

  test.each(['ADMIN', 'DISPATCHER'] as const)(
    'a %s stays in with the new session and is signed out everywhere else, recorded as their own act',
    async (role) => {
      const me = await addLogin('me@coop.gr', [role])
      const here = await signedIn('me@coop.gr')
      const elsewhere = await signedIn('me@coop.gr')
      await nextSecond()

      const answer = await here.put(`${API}/auth/password`, change).expect(200)

      expect(data(answer)).toMatchObject({ id: me.id, role: [role] })
      await as(data(answer).session.accessToken).get(`${API}/auth/me`).expect(200)
      expect(refusal(await elsewhere.get(`${API}/auth/me`).expect(401)).code).toBe('CREDENTIALS_CHANGED')
      expect(disconnected()).toEqual([me.id])
      expect(await database.prisma.dashboardLoginChange.findMany()).toEqual([
        expect.objectContaining({ userId: me.id, actorUserId: me.id, kind: 'PASSWORD_SET' }),
      ])
      await signIn('me@coop.gr').expect(403)
      await signedIn('me@coop.gr', 'second-password')
    }
  )

  test.each([
    ['a wrong current password', { currentPassword: 'guess-password' }, 403, 'ACCOUNT_WRONG_CURRENT_PASSWORD'],
    ['the same password again', { newPassword: PASSWORD }, 400, 'ACCOUNT_SAME_PASSWORD'],
  ])('%s is refused', async (_what, fields, status, code) => {
    await addDispatcher()
    const me = await signedIn('duty@coop.gr')

    const answer = await me.put(`${API}/auth/password`, { ...change, ...fields }).expect(status)

    expect(refusal(answer).code).toBe(code)
    expect(await database.prisma.dashboardLoginChange.count()).toBe(0)
    await signedIn('duty@coop.gr')
  })

  test.each([
    ['a new password of 7', { newPassword: '1234567' }],
    ['a new password of 73', { newPassword: 'x'.repeat(73) }],
    ['a number as the new password', { newPassword: 1234567890 }],
    ['no current password', { currentPassword: undefined }],
  ])('%s is 400', async (_what, fields) => {
    await addDispatcher()
    const me = await signedIn('duty@coop.gr')

    await me.put(`${API}/auth/password`, { ...change, ...fields }).expect(400)

    expect(await database.prisma.dashboardLoginChange.count()).toBe(0)
  })

  test("a login that is also a rider's is refused with a sentence", async () => {
    await addLogin('both@coop.gr', [EnumUserRole.ADMIN, EnumUserRole.COURIER])
    await database.prisma.courier.create({
      data: {
        firstName: 'Test',
        lastName: 'Rider',
        userId: (await database.prisma.user.findUniqueOrThrow({ where: { email: 'both@coop.gr' } })).id,
      },
    })
    const me = await signedIn('both@coop.gr')

    const answer = await me.put(`${API}/auth/password`, change).expect(409)

    expect(refusal(answer).code).toBe('DASHBOARD_LOGIN_MIXED')
    await signedIn('both@coop.gr')
  })
})

describe('the record and the secrets (AC-20)', () => {
  test('a login shows its changes newest first, and no password is in an answer, a log line or the record', async () => {
    const actor = await addAdmin()
    await database.prisma.user.update({ where: { id: actor.id }, data: { displayName: 'Μαρία' } })
    const admin = await signedIn('admin@coop.gr')
    const answers: unknown[] = []
    const keep = async (test: request.Test) => {
      const answer = await test
      expect(answer.status).toBeLessThan(500)
      answers.push(answer.body)
      return answer
    }

    const made = await keep(admin.post(LOGINS, newLogin))
    const one = `${LOGINS}/${data(made).id}`
    await keep(admin.put(`${one}/role`, { role: 'ADMIN' }))
    await keep(admin.put(`${one}/password`, { password: 'set-password-1' }))
    await keep(admin.post(`${one}/close`))
    await keep(admin.post(`${one}/reopen`, { password: 'reopen-password' }))
    // Refused ones too: an answer to a bad request is where a value is most easily echoed.
    await keep(admin.put(`${one}/password`, { password: 'x'.repeat(80) }))
    await keep(admin.post(LOGINS, newLogin))
    const changes = await keep(admin.get(`${one}/changes`))
    await keep(admin.get(LOGINS))

    const line = (kind: string, oldRole: string | null = null, newRole: string | null = null) => ({
      kind,
      oldRole,
      newRole,
      actorLabel: 'Μαρία (admin@coop.gr)',
      createdAt: expect.any(String),
    })
    expect(data(changes)).toEqual([
      line('REOPENED'),
      line('CLOSED'),
      line('PASSWORD_SET'),
      line('ROLE_CHANGED', 'DISPATCHER', 'ADMIN'),
      line('CREATED', null, 'DISPATCHER'),
    ])
    const hashes = (await database.prisma.user.findMany()).map((user) => user.password as string)
    const searched = [
      JSON.stringify(answers),
      JSON.stringify(logged.map((spy) => spy.mock.calls)),
      JSON.stringify(await database.prisma.dashboardLoginChange.findMany()),
    ]
    // The log search must have seen the lines of these acts.
    expect(searched[1]).toContain(data(made).id)
    for (const secret of [PASSWORD, 'eleni-password', 'set-password-1', 'reopen-password', 'xxxxxxxxxx', ...hashes]) {
      for (const text of searched) expect(text).not.toContain(secret)
    }
  })
})

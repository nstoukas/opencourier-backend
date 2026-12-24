import { BadRequestException, ConflictException, ForbiddenException, Logger } from '@nestjs/common'
import { EnumUserRole, Prisma } from '@prisma/types'
import { AuthDomainService } from 'src/domains/auth/auth.domain.service'
import { ACCOUNT_SENTENCES } from 'src/domains/courier/account-upkeep'
import { DASHBOARD_LOGIN_SENTENCES } from 'src/domains/user/dashboard-login'
import * as errors from 'src/errors'
import { DashboardLoginService } from './dashboard-login.service'

// Spec 0108 (row 359), AC-13 to AC-22: what the service does around the repository (tested on a real Postgres).

const ME = { id: 'me', role: [EnumUserRole.ADMIN] } as any

const row = (id: string, fields: Record<string, unknown> = {}) => ({
  id,
  email: `${id}@coop.gr`,
  username: null,
  displayName: null,
  role: [EnumUserRole.ADMIN],
  closedAt: null,
  ...fields,
})

// The plain password `x` is stored as `hash:x`.
function build() {
  const logins = {
    findAll: jest.fn(),
    exists: jest.fn(),
    findChanges: jest.fn().mockResolvedValue([]),
    create: jest.fn().mockResolvedValue(row('new')),
    change: jest.fn().mockResolvedValue(row('them')),
    setOwnPassword: jest.fn().mockResolvedValue(true),
  }
  const me = { ...row('me'), password: 'hash:old-password' } as Record<string, unknown>
  const users = {
    findById: jest.fn().mockImplementation(async () => ({ ...me })),
    findUserWithEmailIgnoringCase: jest.fn().mockResolvedValue(null),
  }
  // The real service's check of a closed login; only the session is a stand in.
  const auth = new AuthDomainService({} as any, {} as any, {} as any, {} as any, {} as any, {} as any)
  const createSession = jest.spyOn(auth, 'createSessionForUser').mockResolvedValue({ session: 'new', user: me } as any)
  const passwords = {
    hash: jest.fn(async (plain: string) => `hash:${plain}`),
    compare: jest.fn(async (plain: string, hash: string) => hash === `hash:${plain}`),
  }
  const sockets = { disconnectUser: jest.fn().mockResolvedValue(undefined) }
  const service = new DashboardLoginService(logins as any, users as any, auth, passwords as any, sockets as any)
  return { service, logins, users, me, createSession, sockets }
}

// The error a call was refused with.
const refusalOf = async (call: Promise<unknown>): Promise<any> => {
  try {
    await call
  } catch (error) {
    return error
  }
  throw new Error('Expected a refusal')
}

let logged: jest.SpyInstance[]
beforeEach(() => {
  logged = (['log', 'warn', 'error', 'debug', 'verbose'] as const).map((level) =>
    jest.spyOn(Logger.prototype, level).mockImplementation(() => {})
  )
})
afterEach(() => jest.restoreAllMocks())

const newLogin = {
  displayName: ' Μαρία ',
  email: '  New@Coop.GR ',
  password: 'first-password',
  role: 'DISPATCHER' as const,
}

describe('create (AC-13)', () => {
  test('stores the email trimmed and lower cased, the name tidied, and only a hash of the password', async () => {
    const { service, logins, users } = build()

    await service.create(ME, newLogin)

    expect(users.findUserWithEmailIgnoringCase).toHaveBeenCalledWith('new@coop.gr')
    expect(logins.create).toHaveBeenCalledWith(
      'me',
      { email: 'new@coop.gr', displayName: 'Μαρία', passwordHash: 'hash:first-password', role: 'DISPATCHER' },
      expect.any(Date)
    )
  })

  test.each(['', '   '])('refuses the name %p with a sentence, writing nothing', async (displayName) => {
    const { service, logins } = build()

    const refusal = await refusalOf(service.create(ME, { ...newLogin, displayName }))

    expect(refusal).toBeInstanceOf(BadRequestException)
    expect(refusal.message).toBe(DASHBOARD_LOGIN_SENTENCES.nameMissing)
    expect(logins.create).not.toHaveBeenCalled()
  })

  test('an email some login has, in any case of letters, is 409', async () => {
    const { service, logins, users } = build()
    users.findUserWithEmailIgnoringCase.mockResolvedValue({ id: 'other' })

    await expect(service.create(ME, newLogin)).rejects.toBeInstanceOf(errors.CourierEmailTakenException)
    expect(logins.create).not.toHaveBeenCalled()
  })

  test('two creates of one email at once: the database stops the second, answered the same 409', async () => {
    const { service, logins } = build()
    logins.create.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
        code: 'P2002',
        clientVersion: 'test',
        meta: { target: ['email'] },
      })
    )

    const refusal = await refusalOf(service.create(ME, newLogin))

    expect(refusal).toBeInstanceOf(errors.CourierEmailTakenException)
    expect(refusal.getStatus()).toBe(409)
  })

  test('any other failure is not told as a taken email', async () => {
    const { service, logins } = build()
    logins.create.mockRejectedValue(new Error('database gone'))

    await expect(service.create(ME, newLogin)).rejects.toThrow('database gone')
  })
})

describe('the list and the changes (AC-13, AC-20, AC-22)', () => {
  test('open ones first, then by name in Greek order, with me and mixed logins marked', async () => {
    const { service, logins } = build()
    logins.findAll.mockResolvedValue([
      row('closed-a', { displayName: 'Άννα', closedAt: new Date() }),
      row('z', { displayName: 'Ωρίων' }),
      // Accented capitals sort with their letter, not before the whole alphabet.
      row('me', { displayName: 'βασίλης' }),
      row('a', { displayName: 'Άρης', role: [EnumUserRole.ADMIN, EnumUserRole.COURIER] }),
      row('p', { displayName: 'Γιώργος', role: [EnumUserRole.ADMIN, EnumUserRole.PARTNER] }),
      row('d', { displayName: 'Δήμητρα', role: [EnumUserRole.DISPATCHER] }),
    ])

    const list = await service.list(ME)

    expect(list.map((login) => login.id)).toEqual(['a', 'me', 'p', 'd', 'z', 'closed-a'])
    expect(list.filter((login) => login.isMe).map((login) => login.id)).toEqual(['me'])
    expect(list.filter((login) => login.alsoRiderOrRestaurant).map((login) => login.id)).toEqual(['a', 'p'])
    expect(list.find((login) => login.id === 'd')).toEqual({
      id: 'd',
      label: 'Δήμητρα (d@coop.gr)',
      displayName: 'Δήμητρα',
      email: 'd@coop.gr',
      role: 'DISPATCHER',
      closedAt: null,
      isMe: false,
      alsoRiderOrRestaurant: false,
    })
  })

  test("the changes of an id that is no dashboard login's are 404", async () => {
    const { service, logins } = build()
    logins.exists.mockResolvedValue(false)

    await expect(service.changes('rider')).rejects.toBeInstanceOf(errors.NotFoundException)
    expect(logins.findChanges).not.toHaveBeenCalled()
  })
})

describe('changing another login (AC-14 to AC-17, AC-19, AC-22)', () => {
  const acts: Array<[string, (service: DashboardLoginService) => Promise<unknown>]> = [
    ['close', (s) => s.close(ME, 'them')],
    ['reopen', (s) => s.reopen(ME, 'them', 'new-password')],
    ['role', (s) => s.changeRole(ME, 'them', 'ADMIN')],
    ['password', (s) => s.setPassword(ME, 'them', 'new-password')],
  ]

  test.each(acts)('%s: the live connections of that login are closed, after the write', async (_name, act) => {
    const { service, logins, sockets } = build()

    await act(service)

    expect(sockets.disconnectUser.mock.calls).toEqual([['them']])
    expect(sockets.disconnectUser.mock.invocationCallOrder[0]!).toBeGreaterThan(
      logins.change.mock.invocationCallOrder[0]!
    )
  })

  test.each(acts)("%s: a connection that can't be closed does not fail the saved change", async (_name, act) => {
    const { service, sockets } = build()
    sockets.disconnectUser.mockRejectedValue(new Error('socket server gone'))

    await act(service)
  })

  test('reopen and set password hand the repository a hash, never the password', async () => {
    const { service, logins } = build()

    await service.reopen(ME, 'them', 'new-password')
    await service.setPassword(ME, 'them', 'other-password')

    expect(logins.change.mock.calls.map((call) => call[2])).toEqual([
      { kind: 'REOPENED', passwordHash: 'hash:new-password' },
      { kind: 'PASSWORD_SET', passwordHash: 'hash:other-password' },
    ])
  })

  test.each([
    ['OWN', 'close', 409, DASHBOARD_LOGIN_SENTENCES.own],
    ['MIXED', 'close', 409, DASHBOARD_LOGIN_SENTENCES.mixed],
    ['CLOSED', 'close', 409, DASHBOARD_LOGIN_SENTENCES.alreadyClosed],
    ['CLOSED', 'role', 409, DASHBOARD_LOGIN_SENTENCES.closed],
    ['CLOSED', 'password', 409, DASHBOARD_LOGIN_SENTENCES.closed],
    ['OPEN', 'reopen', 409, DASHBOARD_LOGIN_SENTENCES.alreadyOpen],
    ['SAME_ROLE', 'role', 409, DASHBOARD_LOGIN_SENTENCES.sameRole],
    ['MISSING', 'close', 404, DASHBOARD_LOGIN_SENTENCES.notFound],
  ])('%s on %s is %i with its sentence, and nobody is disconnected', async (word, name, status, sentence) => {
    const { service, logins, sockets } = build()
    logins.change.mockResolvedValue(word)
    const act = acts.find(([actName]) => actName === name)![1]

    const refusal = await refusalOf(act(service))

    expect(refusal.getStatus()).toBe(status)
    expect(refusal.message).toBe(sentence)
    expect(sockets.disconnectUser).not.toHaveBeenCalled()
  })

  test('an actor closed a moment ago is told their login is closed', async () => {
    const { service, logins, me } = build()
    logins.change.mockResolvedValue('ACTOR_NOT_ADMIN')
    me.closedAt = new Date()

    await expect(service.close(ME, 'them')).rejects.toBeInstanceOf(errors.LoginClosedException)
  })

  test('an actor who lost the admin role a moment ago is 403', async () => {
    const { service, logins } = build()
    logins.create.mockResolvedValue('ACTOR_NOT_ADMIN')

    const refusal = await refusalOf(service.create(ME, newLogin))

    expect(refusal.getStatus()).toBe(403)
  })
})

describe('own password (AC-18)', () => {
  const input = { currentPassword: 'old-password', newPassword: 'new-password' }

  test('saves the new hash against the one checked, closes the connections, then issues a session', async () => {
    const { service, logins, sockets, createSession } = build()

    const answer = await service.changeOwnPassword(ME, input)

    expect(logins.setOwnPassword).toHaveBeenCalledWith('me', 'hash:old-password', 'hash:new-password', expect.any(Date))
    expect(sockets.disconnectUser.mock.calls).toEqual([['me']])
    const order = [logins.setOwnPassword, sockets.disconnectUser, createSession].map(
      (mock) => mock.mock.invocationCallOrder[0]!
    )
    expect(order).toEqual([...order].sort((a, b) => a - b))
    expect(answer).toMatchObject({ session: 'new' })
  })

  test("a connection that can't be closed still answers the new session", async () => {
    const { service, sockets } = build()
    sockets.disconnectUser.mockRejectedValue(new Error('socket server gone'))

    await expect(service.changeOwnPassword(ME, input)).resolves.toMatchObject({ session: 'new' })
  })

  test.each([
    [
      'a wrong current password',
      { currentPassword: 'guess' },
      ForbiddenException,
      ACCOUNT_SENTENCES.wrongCurrentPassword,
    ],
    ['the same password again', { newPassword: 'old-password' }, BadRequestException, ACCOUNT_SENTENCES.samePassword],
  ])('%s is refused and nothing is written', async (_what, change, type, sentence) => {
    const { service, logins, sockets } = build()

    const refusal = await refusalOf(service.changeOwnPassword(ME, { ...input, ...change }))

    expect(refusal).toBeInstanceOf(type)
    expect(refusal.message).toBe(sentence)
    expect(logins.setOwnPassword).not.toHaveBeenCalled()
    expect(sockets.disconnectUser).not.toHaveBeenCalled()
  })

  test.each([EnumUserRole.COURIER, EnumUserRole.PARTNER])('a login that is also a %s is 409', async (role) => {
    const { service, logins, me } = build()
    me.role = [EnumUserRole.ADMIN, role]

    const refusal = await refusalOf(service.changeOwnPassword(ME, input))

    expect(refusal).toBeInstanceOf(ConflictException)
    expect(refusal.message).toBe(DASHBOARD_LOGIN_SENTENCES.mixed)
    expect(logins.setOwnPassword).not.toHaveBeenCalled()
  })

  test.each([
    ['closed meanwhile', new Date(), errors.LoginClosedException],
    ['given another password meanwhile', null, ForbiddenException],
  ])('a login %s gets no session', async (_what, closedAt, type) => {
    const { service, logins, me, sockets, createSession } = build()
    logins.setOwnPassword.mockImplementation(async () => {
      me.closedAt = closedAt
      return false
    })

    await expect(service.changeOwnPassword(ME, input)).rejects.toBeInstanceOf(type)
    expect(createSession).not.toHaveBeenCalled()
    expect(sockets.disconnectUser).not.toHaveBeenCalled()
  })

  test('no password or hash reaches a log line, even when the connections fail to close (AC-20)', async () => {
    const { service, sockets } = build()
    sockets.disconnectUser.mockRejectedValue(new Error('socket server gone'))

    await service.changeOwnPassword(ME, input)
    await service.create(ME, newLogin)
    await service.reopen(ME, 'them', 'reopen-password')
    await service.setPassword(ME, 'them', 'set-password')

    const lines = JSON.stringify(logged.map((spy) => spy.mock.calls))
    // The guard must have seen lines, or finding nothing in them says nothing.
    expect(lines).toContain('them')
    expect(lines).not.toMatch(/old-password|new-password|first-password|reopen-password|set-password|hash:/)
  })
})

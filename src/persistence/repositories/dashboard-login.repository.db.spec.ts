import { EnumDashboardLoginChangeKind, EnumUserRole, Prisma } from '@prisma/types'
import { PrismaService } from 'src/services/prisma/prisma.service'
import { freshDatabase, waitForLockWaiter } from '../test-database.spec'
import { addDelivery, addEvent, addUser, daysAgo, NOW } from '../test-rows.spec'
import { DashboardLoginEdit, DashboardLoginRepository } from './dashboard-login.repository'

// Spec 0108 (row 359), AC-13 to AC-21 on a real Postgres: every write of a dashboard login and its line in the record are
// one transaction, a refusal writes nothing, and two admins can't close each other.

// A promise the test opens by hand, so one transaction stays open while another runs.
function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

const database = freshDatabase()
let repository: DashboardLoginRepository
beforeEach(() => {
  repository = new DashboardLoginRepository(database.prisma)
})

const admin = (email: string, fields: Partial<Prisma.UserUncheckedCreateInput> = {}) =>
  addUser(database.prisma, { email, password: 'old-hash', role: [EnumUserRole.ADMIN], ...fields })
const dispatcher = (email: string, fields: Partial<Prisma.UserUncheckedCreateInput> = {}) =>
  admin(email, { role: [EnumUserRole.DISPATCHER], ...fields })

const stored = (id: string) => database.prisma.user.findUniqueOrThrow({ where: { id } })
const lines = () => database.prisma.dashboardLoginChange.findMany({ orderBy: { createdAt: 'asc' } })

// The one line a change leaves, without its own id.
const line = (
  userId: string,
  actorUserId: string,
  kind: string,
  roles: [string | null, string | null] = [null, null]
) => ({
  id: expect.any(String),
  userId,
  actorUserId,
  kind,
  oldRole: roles[0],
  newRole: roles[1],
  createdAt: NOW,
})

const newLogin = {
  email: 'new@coop.gr',
  displayName: 'Νέα',
  passwordHash: 'new-hash',
  role: 'DISPATCHER' as const,
}

describe('a change and its line (AC-13 to AC-19, AC-20)', () => {
  test('create writes the login with one role and one CREATED line (AC-13)', async () => {
    const actor = await admin('a@coop.gr')

    const created = await repository.create(actor.id, newLogin, NOW)

    if (created === 'ACTOR_NOT_ADMIN') throw new Error(created)
    expect(await stored(created.id)).toMatchObject({
      email: 'new@coop.gr',
      displayName: 'Νέα',
      password: 'new-hash',
      role: ['DISPATCHER'],
      closedAt: null,
    })
    // What the repository hands back never holds the password (AC-20).
    expect(created).not.toHaveProperty('password')
    expect(await lines()).toEqual([line(created.id, actor.id, 'CREATED', [null, 'DISPATCHER'])])
  })

  test('close dates the login and its credentials, and records CLOSED (AC-14)', async () => {
    const actor = await admin('a@coop.gr')
    const target = await dispatcher('d@coop.gr')

    await repository.change(actor.id, target.id, { kind: 'CLOSED' }, () => NOW)

    expect(await stored(target.id)).toMatchObject({ closedAt: NOW, credentialsChangedAt: NOW, password: 'old-hash' })
    expect(await lines()).toEqual([line(target.id, actor.id, 'CLOSED')])
  })

  test('reopen clears the date, sets the new password, and writes one REOPENED line only (AC-15)', async () => {
    const actor = await admin('a@coop.gr')
    const target = await dispatcher('d@coop.gr', { closedAt: daysAgo(3), displayName: 'Ελένη' })

    await repository.change(actor.id, target.id, { kind: 'REOPENED', passwordHash: 'new-hash' }, () => NOW)

    expect(await stored(target.id)).toMatchObject({
      closedAt: null,
      password: 'new-hash',
      credentialsChangedAt: NOW,
      displayName: 'Ελένη',
    })
    expect(await lines()).toEqual([line(target.id, actor.id, 'REOPENED')])
  })

  test('a role change records both roles and signs the person out (AC-16)', async () => {
    const actor = await admin('a@coop.gr')
    const target = await dispatcher('d@coop.gr')

    await repository.change(actor.id, target.id, { kind: 'ROLE_CHANGED', role: 'ADMIN' }, () => NOW)

    expect(await stored(target.id)).toMatchObject({ role: ['ADMIN'], credentialsChangedAt: NOW })
    expect(await lines()).toEqual([line(target.id, actor.id, 'ROLE_CHANGED', ['DISPATCHER', 'ADMIN'])])
  })

  test("an admin's password for another login signs them out and records PASSWORD_SET (AC-19)", async () => {
    const actor = await admin('a@coop.gr')
    const target = await admin('b@coop.gr')

    await repository.change(actor.id, target.id, { kind: 'PASSWORD_SET', passwordHash: 'new-hash' }, () => NOW)

    expect(await stored(target.id)).toMatchObject({ password: 'new-hash', credentialsChangedAt: NOW })
    expect(await lines()).toEqual([line(target.id, actor.id, 'PASSWORD_SET')])
  })

  test.each(['ADMIN', 'DISPATCHER'] as const)(
    'own password of a %s is recorded with themselves as the actor (AC-18)',
    async (role) => {
      const me = await admin('me@coop.gr', { role: [role] })

      expect(await repository.setOwnPassword(me.id, 'old-hash', 'new-hash', NOW)).toBe(true)

      expect(await stored(me.id)).toMatchObject({ password: 'new-hash', credentialsChangedAt: NOW })
      expect(await lines()).toEqual([line(me.id, me.id, 'PASSWORD_SET')])
    }
  )

  test.each([
    ['another password was set since it was checked', {}, 'stale-hash'],
    ['the login was closed since', { closedAt: daysAgo(1) }, 'old-hash'],
    ["the login is a rider's only", { role: [EnumUserRole.COURIER] }, 'old-hash'],
  ])('own password writes nothing when %s (AC-18)', async (_why, fields, oldHash) => {
    const me = await admin('me@coop.gr', fields)

    expect(await repository.setOwnPassword(me.id, oldHash, 'new-hash', NOW)).toBe(false)

    expect(await stored(me.id)).toMatchObject({ password: 'old-hash', credentialsChangedAt: null })
    expect(await lines()).toEqual([])
  })

  // The database itself refuses the line, so the change beside it must be undone.
  const breakTheRecord = async () => {
    await database.prisma.$executeRawUnsafe(
      `CREATE FUNCTION refuse_line() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'no line'; END $$`
    )
    await database.prisma.$executeRawUnsafe(
      `CREATE TRIGGER refuse_line BEFORE INSERT ON "DashboardLoginChange" FOR EACH ROW EXECUTE FUNCTION refuse_line()`
    )
  }

  test('a login and its line are saved together or not at all (AC-20)', async () => {
    const actor = await admin('a@coop.gr')
    const target = await dispatcher('d@coop.gr')
    await breakTheRecord()

    await expect(repository.create(actor.id, newLogin, NOW)).rejects.toThrow('no line')
    await expect(repository.change(actor.id, target.id, { kind: 'CLOSED' }, () => NOW)).rejects.toThrow('no line')
    await expect(repository.setOwnPassword(target.id, 'old-hash', 'new-hash', NOW)).rejects.toThrow('no line')

    expect(await database.prisma.user.count()).toBe(2)
    expect(await stored(target.id)).toMatchObject({ closedAt: null, password: 'old-hash', credentialsChangedAt: null })
  })
})

describe('a refused change writes nothing (AC-16, AC-17, AC-22)', () => {
  const close: DashboardLoginEdit = { kind: 'CLOSED' }
  const reopen: DashboardLoginEdit = { kind: 'REOPENED', passwordHash: 'new-hash' }
  const password: DashboardLoginEdit = { kind: 'PASSWORD_SET', passwordHash: 'new-hash' }
  const toAdmin: DashboardLoginEdit = { kind: 'ROLE_CHANGED', role: 'ADMIN' }
  const toDispatcher: DashboardLoginEdit = { kind: 'ROLE_CHANGED', role: 'DISPATCHER' }

  const everything = () => database.prisma.user.findMany({ orderBy: { id: 'asc' } })

  const expectRefused = async (actorId: string, targetId: string, edit: DashboardLoginEdit, refusal: string) => {
    const before = await everything()
    expect(await repository.change(actorId, targetId, edit, () => NOW)).toBe(refusal)
    expect(await everything()).toEqual(before)
    expect(await lines()).toEqual([])
  }

  test.each([close, reopen, password, toDispatcher])('your own login: $kind (AC-17)', async (edit) => {
    const me = await admin('me@coop.gr')
    await admin('other@coop.gr')

    await expectRefused(me.id, me.id, edit, 'OWN')
  })

  test.each([
    [EnumUserRole.COURIER, close],
    [EnumUserRole.COURIER, password],
    [EnumUserRole.PARTNER, toDispatcher],
    [EnumUserRole.PARTNER, close],
  ])('an admin who is also a %s (AC-22)', async (role, edit) => {
    const actor = await admin('a@coop.gr')
    const mixed = await admin('m@coop.gr', { role: [EnumUserRole.ADMIN, role] })

    await expectRefused(actor.id, mixed.id, edit, 'MIXED')
  })

  test.each([
    ['closing a closed one', daysAgo(1), close, 'CLOSED'],
    ['a role change of a closed one', daysAgo(1), toAdmin, 'CLOSED'],
    ['a password for a closed one', daysAgo(1), password, 'CLOSED'],
    ['reopening an open one', null, reopen, 'OPEN'],
    ['the role it has already', null, toDispatcher, 'SAME_ROLE'],
  ])('%s', async (_what, closedAt, edit, refusal) => {
    const actor = await admin('a@coop.gr')
    const target = await dispatcher('d@coop.gr', { closedAt })

    await expectRefused(actor.id, target.id, edit, refusal)
  })

  test("a rider's login, or an id that is nobody's, is not there", async () => {
    const actor = await admin('a@coop.gr')
    const rider = await admin('r@coop.gr', { role: [EnumUserRole.COURIER] })

    await expectRefused(actor.id, rider.id, close, 'MISSING')
    await expectRefused(actor.id, 'nobody', close, 'MISSING')
  })

  test.each([
    ['closed a moment ago', { closedAt: daysAgo(1) }],
    ['made a dispatcher a moment ago', { role: [EnumUserRole.DISPATCHER] }],
  ])('an actor %s can neither create nor change (AC-17)', async (_what, fields) => {
    const actor = await admin('a@coop.gr', fields)
    await admin('b@coop.gr')
    const target = await dispatcher('d@coop.gr')

    await expectRefused(actor.id, target.id, close, 'ACTOR_NOT_ADMIN')
    expect(await repository.create(actor.id, newLogin, NOW)).toBe('ACTOR_NOT_ADMIN')
    expect(await database.prisma.user.count()).toBe(3)
    expect(await lines()).toEqual([])
  })
})

describe('two admins at once (AC-17)', () => {
  const openAdmins = () => database.prisma.user.count({ where: { role: { has: 'ADMIN' }, closedAt: null } })

  // The first admin's change to the second is saved but not yet committed while the second tries to close the first.
  test.each([
    ['closing', { closedAt: NOW }],
    ['demoting', { role: [EnumUserRole.DISPATCHER] }],
  ])('while one is %s the other, the other waits and then may not close them', async (_what, data) => {
    const first = await admin('a@coop.gr')
    const second = await admin('b@coop.gr')
    const saved = deferred()
    const release = deferred()
    const firstChange = database.prisma.$transaction(
      async (tx) => {
        await tx.user.update({ where: { id: second.id }, data })
        saved.resolve()
        await release.promise
      },
      { timeout: 20000 }
    )
    await saved.promise

    let finished = false
    const secondChange = repository
      .change(second.id, first.id, { kind: 'CLOSED' }, () => NOW)
      .finally(() => (finished = true))
    try {
      await waitForLockWaiter(database.prisma, () => finished)
    } finally {
      release.resolve()
      await firstChange
    }

    expect(await secondChange).toBe('ACTOR_NOT_ADMIN')
    expect((await stored(first.id)).closedAt).toBeNull()
    expect(await openAdmins()).toBe(1)
  })

  test('closing each other together leaves exactly one open, five times over', async () => {
    for (let round = 0; round < 5; round++) {
      await database.prisma.dashboardLoginChange.deleteMany()
      await database.prisma.user.deleteMany()
      const first = await admin('a@coop.gr')
      const second = await admin('b@coop.gr')

      const answers = await Promise.all([
        repository.change(first.id, second.id, { kind: 'CLOSED' }, () => NOW),
        repository.change(second.id, first.id, { kind: 'CLOSED' }, () => NOW),
      ])

      expect(answers.filter((answer) => answer === 'ACTOR_NOT_ADMIN')).toHaveLength(1)
      expect(await openAdmins()).toBe(1)
      expect(await lines()).toHaveLength(1)
    }
  })

  // AC-19: a session opened with the old password during the wait for the lock must be dated before the change.
  test("an admin's password set reads the time only after its wait for the lock", async () => {
    const actor = await admin('a@coop.gr')
    const target = await dispatcher('d@coop.gr')
    const locked = deferred()
    const release = deferred()
    const holder = database.prisma.$transaction(
      async (tx) => {
        await tx.user.update({ where: { id: actor.id }, data: { displayName: 'held' } })
        locked.resolve()
        await release.promise
      },
      { timeout: 20000 }
    )
    await locked.promise

    const clock = jest.fn(() => new Date())
    let finished = false
    const change = repository
      .change(actor.id, target.id, { kind: 'PASSWORD_SET', passwordHash: 'new-hash' }, clock)
      .finally(() => (finished = true))
    let waitedUntil: Date
    try {
      await waitForLockWaiter(database.prisma, () => finished)
      expect(clock).not.toHaveBeenCalled()
      waitedUntil = new Date()
    } finally {
      release.resolve()
      await holder
      await change
    }

    const { credentialsChangedAt } = await stored(target.id)
    expect(credentialsChangedAt?.getTime()).toBeGreaterThanOrEqual(waitedUntil.getTime())
  })

  // NO KEY in the lock: an admin's act on a delivery must not wait behind a change to a login.
  test('a delivery event naming a locked admin is saved while the lock is held', async () => {
    const locked = await admin('a@coop.gr')
    const delivery = await addDelivery(database.prisma)
    const lockedNow = deferred()
    const release = deferred()
    const holder = database.prisma.$transaction(
      async (tx) => {
        // The repository's own lock, private, reached by name.
        await (repository as unknown as { lockOpenAdmins(db: unknown): Promise<string[]> }).lockOpenAdmins(tx)
        lockedNow.resolve()
        await release.promise
      },
      { timeout: 20000 }
    )
    await lockedNow.promise

    let timer: NodeJS.Timeout | undefined
    const event = addEvent(database.prisma as PrismaService, { deliveryId: delivery.id, adminUserId: locked.id })
    const waited = new Promise<string>((done) => {
      timer = setTimeout(() => done('blocked'), 5000)
    })
    const first = await Promise.race([event.then(() => 'saved'), waited])
    clearTimeout(timer)
    release.resolve()
    await holder
    await event

    expect(first).toBe('saved')
  })
})

describe('what is read (AC-20, AC-21, AC-22)', () => {
  test("the logins are the admins' and dispatchers', mixed and closed ones too, with no password", async () => {
    const a = await admin('a@coop.gr')
    const d = await dispatcher('d@coop.gr', { closedAt: daysAgo(1) })
    const m = await admin('m@coop.gr', { role: [EnumUserRole.ADMIN, EnumUserRole.COURIER] })
    await admin('r@coop.gr', { role: [EnumUserRole.COURIER] })
    await admin('p@coop.gr', { role: [EnumUserRole.PARTNER] })

    const found = await repository.findAll()

    expect(found.map((row) => row.id).sort()).toEqual([a.id, d.id, m.id].sort())
    for (const row of found) {
      expect(Object.keys(row).sort()).toEqual(['closedAt', 'displayName', 'email', 'id', 'role', 'username'])
    }
  })

  test("a login's changes come newest first, only its own, each with who did it (AC-20)", async () => {
    const actor = await admin('a@coop.gr', { displayName: 'Μαρία' })
    const target = await dispatcher('d@coop.gr')
    const other = await dispatcher('e@coop.gr')
    const add = (userId: string, kind: EnumDashboardLoginChangeKind, createdAt: Date) =>
      database.prisma.dashboardLoginChange.create({ data: { userId, actorUserId: actor.id, kind, createdAt } })
    // Written out of order.
    await add(target.id, 'CLOSED', daysAgo(2))
    await add(target.id, 'PASSWORD_SET', daysAgo(1))
    await add(target.id, 'CREATED', daysAgo(3))
    await add(other.id, 'CREATED', daysAgo(1))

    const found = await repository.findChanges(target.id)

    expect(found.map((row) => row.kind)).toEqual(['PASSWORD_SET', 'CLOSED', 'CREATED'])
    expect(found[0]?.actor).toEqual({ id: actor.id, email: 'a@coop.gr', username: null, displayName: 'Μαρία' })
  })

  test.each([EnumUserRole.ADMIN, EnumUserRole.COURIER, EnumUserRole.PARTNER])(
    'the database refuses a login that is a dispatcher and a %s (AC-21)',
    async (role) => {
      await expect(admin('x@coop.gr', { role: [EnumUserRole.DISPATCHER, role] })).rejects.toThrow(
        'User_dispatcher_holds_one_role'
      )
      const ok = await dispatcher('d@coop.gr')
      await expect(
        database.prisma.user.update({ where: { id: ok.id }, data: { role: ['DISPATCHER', role] } })
      ).rejects.toThrow('User_dispatcher_holds_one_role')
    }
  )
})

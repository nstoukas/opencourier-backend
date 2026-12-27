import { EnumCourierStatus, EnumDeliveryStatus, EnumDevicePlatform, EnumUserRole, Prisma } from '@prisma/types'
import { AuthDomainService } from 'src/domains/auth/auth.domain.service'
import { CourierDeviceDomainService } from 'src/domains/courier-device/courier-device.domain.service'
import { CourierEntity } from 'src/domains/courier/entities/courier.entity'
import { OldRecordsEraserService } from 'src/domains/privacy/old-records-eraser.service'
import { SignedOutException } from 'src/errors'
import { PasswordResetCourierRestApiService } from 'src/rest-api/auth/courier/password-reset.courier.rest-api.service'
import { CourierAdminRestApiService } from 'src/rest-api/courier/admin/courier.admin.rest-api.service'
import { CourierAccountService } from 'src/services/courier-account/courier-account.service'
import { PrismaService } from 'src/services/prisma/prisma.service'
import { freshDatabase, waitForLockWaiter } from '../test-database.spec'
import { addDelivery, addRider, addRiderDevice, addRiderLogin, addSos, addUser, daysAgo, NOW } from '../test-rows.spec'
import { CourierAccountRepository } from './courier-account.repository'
import { CourierDeviceRepository } from './courier-device.repository'
import { CourierLoginRepository } from './courier-login.repository'
import { CourierRepository } from './courier.repository'
import { DataSubjectRepository } from './data-subject.repository'
import { FormerPeopleErasureRepository } from './former-people-erasure.repository'
import { OldRecordsErasureRepository } from './old-records-erasure.repository'

// Spec 0117 (row 428): real Postgres tests for CourierLoginRepository (Part 2a),
// concurrent races under Postgres row locks (Part 2b), and login lifecycle / nightly clean up (Part 2c).

const THIRTY_DAYS_MS = 30 * 24 * 3600 * 1000

// Deferred promise so concurrent transactions are ordered deterministically without any sleep().
function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

// Intercepts the FIRST `$transaction` on `prisma` and pauses it right after its `$queryRaw` lock call completes,
// so a second transaction can be launched and observed waiting on the Postgres row lock via `waitForLockWaiter`.
function pauseFirstTransactionAfterLock(prisma: PrismaService) {
  const locked = deferred()
  const release = deferred()
  const realTx = prisma.$transaction.bind(prisma)
  let intercepted = false

  const spy = jest.spyOn(prisma, '$transaction').mockImplementation(((arg: unknown, opts?: unknown) => {
    if (!intercepted && typeof arg === 'function') {
      intercepted = true
      return realTx(async (tx: Prisma.TransactionClient) => {
        const realQueryRaw = tx.$queryRaw.bind(tx)
        let pausedOnce = false
        const wrappedTx = Object.assign(Object.create(Object.getPrototypeOf(tx)), tx, {
          $queryRaw: async (...rawArgs: unknown[]) => {
            const res = await (realQueryRaw as (...a: unknown[]) => Promise<unknown>)(...rawArgs)
            if (!pausedOnce) {
              pausedOnce = true
              locked.resolve()
              await release.promise
            }
            return res
          },
        })
        return (arg as (client: Prisma.TransactionClient) => Promise<unknown>)(wrappedTx)
      }, opts as any)
    }
    return (realTx as any)(arg, opts)
  }) as any)

  return { locked, release, restore: () => spy.mockRestore() }
}

// Builds real account / reset / admin services over the real Postgres repositories, with non-DB side effects stubbed.
function buildRealAccountServices(prisma: PrismaService) {
  const accounts = new CourierAccountRepository(prisma)
  const logins = new CourierLoginRepository(prisma)
  const courierRepository = new CourierRepository(prisma)
  const courierDomainService = {
    getByIdOrThrow: (id: string) => courierRepository.findByIdOrThrow(id),
    getByUserId: (userId: string) => prisma.courier.findUniqueOrThrow({ where: { userId } }),
    changeStatus: jest.fn().mockResolvedValue({ changed: true, fromStatus: EnumCourierStatus.OFFLINE }),
    isUserDeactivated: async (userId: string) => {
      const row = await prisma.courier.findUnique({ where: { userId }, select: { deactivatedAt: true } })
      return row?.deactivatedAt !== null && row?.deactivatedAt !== undefined
    },
  }
  const userDomainService = {
    findById: (id: string) => prisma.user.findUniqueOrThrow({ where: { id } }),
    findUserWithEmailIgnoringCase: (email: string) =>
      prisma.user.findFirst({ where: { email: { equals: email, mode: 'insensitive' } } }),
  }
  const passwordService = {
    compare: jest.fn().mockImplementation(async (plain: string, hash: string) => hash === `hash:${plain}`),
    hash: jest.fn().mockImplementation(async (plain: string) => `hash:${plain}`),
  }
  const authDomainService = new AuthDomainService(
    userDomainService as any,
    courierDomainService as any,
    {} as any,
    passwordService as any,
    {
      refreshTokenEnd: (now: Date) => new Date(now.getTime() + THIRTY_DAYS_MS),
      createEmailAuthSession: jest.fn().mockImplementation(async (payload: { loginId?: string }) => ({
        accessToken: `access:${payload.loginId ?? 'none'}`,
        refreshToken: `refresh:${payload.loginId ?? 'none'}`,
      })),
    } as any,
    {} as any,
    undefined,
    logins
  )
  const courierCutOffService = { cutOff: jest.fn().mockResolvedValue(undefined) }
  const websocketDispatcher = {
    disconnectUser: jest.fn().mockResolvedValue(undefined),
    disconnectOtherLogins: jest.fn().mockResolvedValue(undefined),
  }
  const cacheService = {
    get: jest.fn().mockResolvedValue(null),
    increment: jest.fn().mockResolvedValue(1),
    delete: jest.fn().mockResolvedValue(undefined),
  }
  const accountService = new CourierAccountService(
    accounts,
    courierRepository,
    courierDomainService as any,
    userDomainService as any,
    passwordService as any,
    authDomainService,
    courierCutOffService as any,
    { handleCourierStatusChanged: jest.fn().mockResolvedValue(undefined) } as any,
    { findTokensForCourier: jest.fn(), deleteByTokens: jest.fn(), deleteAllForCourier: jest.fn() } as any,
    websocketDispatcher as any,
    cacheService as any,
    { isConfigured: jest.fn().mockReturnValue(false), send: jest.fn() } as any,
    { instanceConfig: { getDetails: jest.fn().mockResolvedValue({ name: 'Volos Co-op' }) } } as any,
    prisma,
    { afterChange: jest.fn().mockResolvedValue(undefined) } as any
  )
  const adminApiService = new CourierAdminRestApiService(
    userDomainService as any,
    passwordService as any,
    courierRepository,
    courierCutOffService as any,
    accounts
  )
  const passwordResetService = {
    isAvailable: jest.fn().mockReturnValue(true),
    sendCodeIfRider: jest.fn(),
    claimCode: jest.fn(),
  }
  const resetService = new PasswordResetCourierRestApiService(
    passwordResetService as any,
    passwordService as any,
    authDomainService,
    courierCutOffService as any,
    accounts
  )

  return {
    accounts,
    logins,
    accountService,
    adminApiService,
    resetService,
    passwordResetService,
    courierCutOffService,
    websocketDispatcher,
  }
}

describe('CourierLoginRepository & spec 0117 on a real Postgres', () => {
  const database = freshDatabase()

  // ---- PART 2a: CourierLoginRepository ----
  describe('Part 2a: CourierLoginRepository', () => {
    describe('open (AC-2, AC-3, AC-13)', () => {
      test('writes the line with model, platform, createdAt and expiresAt when password matches and rider is active', async () => {
        const { prisma } = database
        const user = await addUser(prisma, { role: [EnumUserRole.COURIER], password: 'hash:secret-1' })
        const rider = await addRider(prisma, { userId: user.id })
        const repo = new CourierLoginRepository(prisma)

        const createdAt = new Date('2026-12-27T10:00:00.000Z')
        const expiresAt = new Date('2027-01-26T10:00:00.000Z')
        const id = await repo.open({
          courierId: rider.id,
          provenPassword: 'hash:secret-1',
          platform: EnumDevicePlatform.ANDROID,
          phoneModel: 'Samsung SM-A546B',
          now: createdAt,
          expiresAt,
        })

        expect(typeof id).toBe('string')
        const row = await prisma.courierLogin.findUniqueOrThrow({ where: { id: id! } })
        expect(row.courierId).toBe(rider.id)
        expect(row.platform).toBe(EnumDevicePlatform.ANDROID)
        expect(row.phoneModel).toBe('Samsung SM-A546B')
        expect(row.createdAt).toEqual(createdAt)
        expect(row.expiresAt).toEqual(expiresAt)
      })

      test('stores null platform and null phoneModel when unknown (AC-3)', async () => {
        const { prisma } = database
        const user = await addUser(prisma, { role: [EnumUserRole.COURIER], password: 'hash:secret-1' })
        const rider = await addRider(prisma, { userId: user.id })
        const repo = new CourierLoginRepository(prisma)

        const id = await repo.open({
          courierId: rider.id,
          provenPassword: 'hash:secret-1',
          platform: null,
          phoneModel: null,
          now: NOW,
          expiresAt: new Date(NOW.getTime() + THIRTY_DAYS_MS),
        })

        const row = await prisma.courierLogin.findUniqueOrThrow({ where: { id: id! } })
        expect(row.platform).toBeNull()
        expect(row.phoneModel).toBeNull()
      })

      test('answers null and writes nothing when the stored password is no longer the proven one (AC-13)', async () => {
        const { prisma } = database
        const user = await addUser(prisma, { role: [EnumUserRole.COURIER], password: 'hash:newer-password' })
        const rider = await addRider(prisma, { userId: user.id })
        const repo = new CourierLoginRepository(prisma)

        const id = await repo.open({
          courierId: rider.id,
          provenPassword: 'hash:old-password',
          platform: EnumDevicePlatform.IOS,
          phoneModel: 'iPhone',
          now: NOW,
          expiresAt: new Date(NOW.getTime() + THIRTY_DAYS_MS),
        })

        expect(id).toBeNull()
        expect(await prisma.courierLogin.count({ where: { courierId: rider.id } })).toBe(0)
      })

      test('answers null and writes nothing when the rider is deactivated (AC-13)', async () => {
        const { prisma } = database
        const user = await addUser(prisma, { role: [EnumUserRole.COURIER], password: 'hash:secret-1' })
        const rider = await addRider(prisma, { userId: user.id, deactivatedAt: daysAgo(1) })
        const repo = new CourierLoginRepository(prisma)

        const id = await repo.open({
          courierId: rider.id,
          provenPassword: 'hash:secret-1',
          platform: EnumDevicePlatform.ANDROID,
          phoneModel: 'Pixel 8',
          now: NOW,
          expiresAt: new Date(NOW.getTime() + THIRTY_DAYS_MS),
        })

        expect(id).toBeNull()
        expect(await prisma.courierLogin.count({ where: { courierId: rider.id } })).toBe(0)
      })
    })

    describe('renew (AC-4)', () => {
      test('moves expiresAt only, keeps id and createdAt, and adds no row', async () => {
        const { prisma } = database
        const user = await addUser(prisma, { role: [EnumUserRole.COURIER] })
        const rider = await addRider(prisma, { userId: user.id })
        const initialCreatedAt = new Date('2026-12-01T08:00:00.000Z')
        const initialExpiresAt = new Date('2026-12-31T08:00:00.000Z')
        const login = await addRiderLogin(prisma, {
          courierId: rider.id,
          phoneModel: 'Pixel 7',
          createdAt: initialCreatedAt,
          expiresAt: initialExpiresAt,
        })
        const repo = new CourierLoginRepository(prisma)

        const renewAt = new Date('2026-12-17T10:00:00.000Z')
        const nextExpiresAt = new Date('2027-01-16T10:00:00.000Z')
        const renewed = await repo.renew(login.id, user.id, renewAt, nextExpiresAt)

        expect(renewed).toBe(true)
        const rows = await prisma.courierLogin.findMany({ where: { courierId: rider.id } })
        expect(rows).toHaveLength(1)
        expect(rows[0]!.id).toBe(login.id)
        expect(rows[0]!.createdAt).toEqual(initialCreatedAt)
        expect(rows[0]!.expiresAt).toEqual(nextExpiresAt)
        expect(rows[0]!.phoneModel).toBe('Pixel 7')
      })

      test('refuses an expired line (expiresAt <= now), a deleted line, and another rider’s line', async () => {
        const { prisma } = database
        const userA = await addUser(prisma, { role: [EnumUserRole.COURIER] })
        const riderA = await addRider(prisma, { userId: userA.id })
        const userB = await addUser(prisma, { role: [EnumUserRole.COURIER] })
        const riderB = await addRider(prisma, { userId: userB.id })

        const expired = await addRiderLogin(prisma, {
          courierId: riderA.id,
          expiresAt: new Date(NOW.getTime() - 1000),
        })
        const exactBoundary = await addRiderLogin(prisma, {
          courierId: riderA.id,
          expiresAt: NOW,
        })
        const activeB = await addRiderLogin(prisma, {
          courierId: riderB.id,
          expiresAt: new Date(NOW.getTime() + THIRTY_DAYS_MS),
        })
        const repo = new CourierLoginRepository(prisma)
        const later = new Date(NOW.getTime() + 2 * THIRTY_DAYS_MS)

        expect(await repo.renew(expired.id, userA.id, NOW, later)).toBe(false)
        expect(await repo.renew(exactBoundary.id, userA.id, NOW, later)).toBe(false)
        expect(await repo.renew('deleted-login-id', userA.id, NOW, later)).toBe(false)
        expect(await repo.renew(activeB.id, userA.id, NOW, later)).toBe(false)

        // None of those rows moved.
        expect((await prisma.courierLogin.findUniqueOrThrow({ where: { id: expired.id } })).expiresAt).toEqual(
          expired.expiresAt
        )
        expect((await prisma.courierLogin.findUniqueOrThrow({ where: { id: activeB.id } })).expiresAt).toEqual(
          activeB.expiresAt
        )
      })
    })

    describe('exists (AC-15, AC-16)', () => {
      test('is true for its own rider’s userId and false for another rider’s userId or missing id', async () => {
        const { prisma } = database
        const userA = await addUser(prisma, { role: [EnumUserRole.COURIER] })
        const riderA = await addRider(prisma, { userId: userA.id })
        const userB = await addUser(prisma, { role: [EnumUserRole.COURIER] })
        await addRider(prisma, { userId: userB.id })
        const loginA = await addRiderLogin(prisma, { courierId: riderA.id })
        const repo = new CourierLoginRepository(prisma)

        expect(await repo.exists(loginA.id, userA.id)).toBe(true)
        expect(await repo.exists(loginA.id, userB.id)).toBe(false)
        expect(await repo.exists('no-such-login', userA.id)).toBe(false)
      })
    })

    describe('list (AC-2, AC-16)', () => {
      test('puts this phone first even when it is the oldest, sorts others newest first by createdAt then id, caps at 50 with true total, excludes expired and other riders', async () => {
        const { prisma } = database
        const rider = await addRider(prisma)
        const otherRider = await addRider(prisma)
        const future = new Date(NOW.getTime() + THIRTY_DAYS_MS)

        // Another rider's phone must never appear.
        await addRiderLogin(prisma, { courierId: otherRider.id, phoneModel: 'Stranger Phone', createdAt: NOW, expiresAt: future })
        // An expired phone of this rider is already signed out and excluded from list and total.
        await addRiderLogin(prisma, {
          courierId: rider.id,
          phoneModel: 'Expired Phone',
          createdAt: NOW,
          expiresAt: new Date(NOW.getTime() - 1000),
        })

        // This phone is the OLDEST of 53 active logins.
        const oldestMine = await addRiderLogin(prisma, {
          id: 'login-000-oldest',
          courierId: rider.id,
          phoneModel: 'Oldest Mine',
          createdAt: new Date('2026-11-01T00:00:00.000Z'),
          expiresAt: future,
        })

        // Two phones with the exact same newest timestamp to verify id desc tie-break.
        const tieTime = new Date('2026-12-27T12:00:00.000Z')
        await addRiderLogin(prisma, {
          id: 'login-tie-a',
          courierId: rider.id,
          phoneModel: 'Tie A',
          createdAt: tieTime,
          expiresAt: future,
        })
        await addRiderLogin(prisma, {
          id: 'login-tie-b',
          courierId: rider.id,
          phoneModel: 'Tie B',
          createdAt: tieTime,
          expiresAt: future,
        })

        // 50 more phones in between -> 53 active logins in total for this rider.
        const middleRows = Array.from({ length: 50 }, (_, index) => ({
          id: `login-mid-${String(index).padStart(2, '0')}`,
          courierId: rider.id,
          platform: EnumDevicePlatform.ANDROID,
          phoneModel: `Phone ${index}`,
          createdAt: new Date('2026-12-01T00:00:00.000Z'.replace('01T', `${String(Math.floor(index / 2) + 1).padStart(2, '0')}T`).replace('00:00:00', `${String(index % 24).padStart(2, '0')}:00:00`)),
          expiresAt: future,
        }))
        await prisma.courierLogin.createMany({ data: middleRows })

        const repo = new CourierLoginRepository(prisma)
        const result = await repo.list(rider.id, oldestMine.id, NOW, 50)

        expect(result.total).toBe(53)
        expect(result.logins).toHaveLength(50)
        // This phone is ALWAYS first even though it is the oldest.
        expect(result.logins[0]!.id).toBe(oldestMine.id)
        // Tie-break by id desc when createdAt is equal: login-tie-b before login-tie-a.
        expect(result.logins[1]!.id).toBe('login-tie-b')
        expect(result.logins[2]!.id).toBe('login-tie-a')
        // Remaining rows are strictly non-increasing by (createdAt desc, id desc).
        const others = result.logins.slice(1)
        for (let i = 1; i < others.length; i++) {
          const prev = others[i - 1]!
          const curr = others[i]!
          const orderOk =
            prev.createdAt.getTime() > curr.createdAt.getTime() ||
            (prev.createdAt.getTime() === curr.createdAt.getTime() && prev.id > curr.id)
          expect(orderOk).toBe(true)
        }
        // Neither stranger's phone nor expired phone is present.
        expect(result.logins.every((row) => row.courierId === rider.id)).toBe(true)
        expect(result.logins.some((row) => row.phoneModel === 'Expired Phone')).toBe(false)
      })
    })

    describe('signOutOthers (AC-6, AC-7, AC-8, AC-19)', () => {
      test('leaves only this line, cascades other phones’ CourierDevice rows while keeping this phone’s device, touches no other rider, answers 0 second time and SIGNED_OUT when own line is gone', async () => {
        const { prisma } = database
        const rider = await addRider(prisma)
        const otherRider = await addRider(prisma)

        const myLogin = await addRiderLogin(prisma, { courierId: rider.id, phoneModel: 'My Phone' })
        const otherLogin1 = await addRiderLogin(prisma, { courierId: rider.id, phoneModel: 'Old Phone' })
        const otherLogin2 = await addRiderLogin(prisma, { courierId: rider.id, phoneModel: 'Lost Phone' })
        const strangerLogin = await addRiderLogin(prisma, { courierId: otherRider.id, phoneModel: 'Stranger' })

        await addRiderDevice(prisma, { courierId: rider.id, loginId: myLogin.id, token: 'tok-mine' })
        await addRiderDevice(prisma, { courierId: rider.id, loginId: otherLogin1.id, token: 'tok-old' })
        await addRiderDevice(prisma, { courierId: rider.id, loginId: otherLogin2.id, token: 'tok-lost' })
        await addRiderDevice(prisma, { courierId: otherRider.id, loginId: strangerLogin.id, token: 'tok-stranger' })

        const repo = new CourierLoginRepository(prisma)

        // First sign out: deletes the 2 other logins and cascades their 2 devices.
        const first = await repo.signOutOthers(rider.id, myLogin.id)
        expect(first).toEqual({ outcome: 'DONE', signedOut: 2 })

        const remainingLogins = await prisma.courierLogin.findMany({ where: { courierId: rider.id } })
        expect(remainingLogins.map((l) => l.id)).toEqual([myLogin.id])
        const remainingDevices = await prisma.courierDevice.findMany({ where: { courierId: rider.id } })
        expect(remainingDevices.map((d) => d.token)).toEqual(['tok-mine'])

        // Other rider's login and device are completely untouched.
        expect(await prisma.courierLogin.count({ where: { courierId: otherRider.id } })).toBe(1)
        expect(await prisma.courierDevice.count({ where: { courierId: otherRider.id } })).toBe(1)

        // Second press is idempotent: 0 signed out, this phone stays.
        const second = await repo.signOutOthers(rider.id, myLogin.id)
        expect(second).toEqual({ outcome: 'DONE', signedOut: 0 })

        // Calling with a deleted login id (or another rider's login id) answers SIGNED_OUT.
        expect(await repo.signOutOthers(rider.id, otherLogin1.id)).toEqual({ outcome: 'SIGNED_OUT' })
        expect(await repo.signOutOthers(rider.id, strangerLogin.id)).toEqual({ outcome: 'SIGNED_OUT' })
      })

      test('changes nothing about the rider’s work: their status, their open offer and their delivery are the same rows before and after (AC-7)', async () => {
        const { prisma } = database
        // A rider at work: Online, with one offer still open and one delivery they have accepted.
        const rider = await addRider(prisma, { status: EnumCourierStatus.ONLINE })
        const openOffer = await addDelivery(prisma, {
          status: EnumDeliveryStatus.ASSIGNING_COURIER,
          matchedCourierId: rider.id,
          offeredAt: NOW,
        })
        const accepted = await addDelivery(prisma, { status: EnumDeliveryStatus.ACCEPTED, courierId: rider.id })
        const myLogin = await addRiderLogin(prisma, { courierId: rider.id })
        await addRiderLogin(prisma, { courierId: rider.id })

        // The whole rows, every column, so a change to any of them shows.
        const work = async () => ({
          rider: await prisma.courier.findUniqueOrThrow({ where: { id: rider.id } }),
          user: await prisma.user.findUniqueOrThrow({ where: { id: rider.userId } }),
          openOffer: await prisma.delivery.findUniqueOrThrow({ where: { id: openOffer.id } }),
          accepted: await prisma.delivery.findUniqueOrThrow({ where: { id: accepted.id } }),
          events: await prisma.deliveryEvent.findMany({ orderBy: { id: 'asc' } }),
        })
        const before = await work()
        // The setup is what the test says it is.
        expect(before.rider.status).toBe(EnumCourierStatus.ONLINE)
        expect(before.openOffer.matchedCourierId).toBe(rider.id)
        expect(before.accepted.courierId).toBe(rider.id)

        const result = await new CourierLoginRepository(prisma).signOutOthers(rider.id, myLogin.id)

        // The other phone really was signed out, so the comparison below is about a sign out that happened.
        expect(result).toEqual({ outcome: 'DONE', signedOut: 1 })
        expect(await work()).toEqual(before)
      })

      test('with an open SOS answers IN_SOS and keeps every line and device, then works once the SOS is closed (AC-19)', async () => {
        const { prisma } = database
        const rider = await addRider(prisma)
        const myLogin = await addRiderLogin(prisma, { courierId: rider.id })
        const otherLogin = await addRiderLogin(prisma, { courierId: rider.id })
        await addRiderDevice(prisma, { courierId: rider.id, loginId: myLogin.id, token: 'tok-a' })
        await addRiderDevice(prisma, { courierId: rider.id, loginId: otherLogin.id, token: 'tok-b' })
        const sos = await addSos(prisma, { courierId: rider.id, closedAt: null })

        const repo = new CourierLoginRepository(prisma)

        expect(await repo.signOutOthers(rider.id, myLogin.id)).toEqual({ outcome: 'IN_SOS' })
        expect(await prisma.courierLogin.count({ where: { courierId: rider.id } })).toBe(2)
        expect(await prisma.courierDevice.count({ where: { courierId: rider.id } })).toBe(2)

        // Close the SOS: now signOutOthers works normally.
        await prisma.sosIncident.update({ where: { id: sos.id }, data: { closedAt: NOW } })
        expect(await repo.signOutOthers(rider.id, myLogin.id)).toEqual({ outcome: 'DONE', signedOut: 1 })
        expect((await prisma.courierLogin.findMany({ where: { courierId: rider.id } })).map((l) => l.id)).toEqual([
          myLogin.id,
        ])
        expect((await prisma.courierDevice.findMany({ where: { courierId: rider.id } })).map((d) => d.token)).toEqual([
          'tok-a',
        ])
      })
    })

    describe('close (AC-11)', () => {
      test('deletes only this line and its CourierDevice by cascade, leaving other lines and other riders intact', async () => {
        const { prisma } = database
        const rider = await addRider(prisma)
        const otherRider = await addRider(prisma)

        const loginA = await addRiderLogin(prisma, { courierId: rider.id })
        const loginB = await addRiderLogin(prisma, { courierId: rider.id })
        const otherRiderLogin = await addRiderLogin(prisma, { courierId: otherRider.id })

        await addRiderDevice(prisma, { courierId: rider.id, loginId: loginA.id, token: 'tok-a' })
        await addRiderDevice(prisma, { courierId: rider.id, loginId: loginB.id, token: 'tok-b' })
        await addRiderDevice(prisma, { courierId: otherRider.id, loginId: otherRiderLogin.id, token: 'tok-other' })

        const repo = new CourierLoginRepository(prisma)

        // Cannot close another rider's login.
        await repo.close(rider.id, otherRiderLogin.id)
        expect(await prisma.courierLogin.count({ where: { courierId: otherRider.id } })).toBe(1)

        // Closes only loginA and its cascaded device.
        await repo.close(rider.id, loginA.id)
        expect((await prisma.courierLogin.findMany({ where: { courierId: rider.id } })).map((l) => l.id)).toEqual([
          loginB.id,
        ])
        expect((await prisma.courierDevice.findMany({ where: { courierId: rider.id } })).map((d) => d.token)).toEqual([
          'tok-b',
        ])
      })
    })
  })

  // ---- PART 2b: Concurrent races on real Postgres ----
  describe('Part 2b: concurrent races on real Postgres (no deadlocks, every order safe)', () => {
    test('two phones sign out the others at once: forced lock order leaves exactly one line and its device, second gets SIGNED_OUT (AC-8)', async () => {
      const { prisma } = database
      const rider = await addRider(prisma)
      const phoneA = await addRiderLogin(prisma, { courierId: rider.id, phoneModel: 'Phone A' })
      const phoneB = await addRiderLogin(prisma, { courierId: rider.id, phoneModel: 'Phone B' })
      await addRiderDevice(prisma, { courierId: rider.id, loginId: phoneA.id, token: 'tok-a' })
      await addRiderDevice(prisma, { courierId: rider.id, loginId: phoneB.id, token: 'tok-b' })

      const repo = new CourierLoginRepository(prisma)
      const pause = pauseFirstTransactionAfterLock(prisma)

      const callA = repo.signOutOthers(rider.id, phoneA.id).finally(() => pause.restore())
      await pause.locked.promise

      let bFinished = false
      const callB = repo.signOutOthers(rider.id, phoneB.id).finally(() => {
        bFinished = true
      })

      try {
        await waitForLockWaiter(prisma, () => bFinished)
        expect(bFinished).toBe(false)
      } finally {
        pause.release.resolve()
      }

      const [resA, resB] = await Promise.all([callA, callB])
      expect(resA).toEqual({ outcome: 'DONE', signedOut: 1 })
      expect(resB).toEqual({ outcome: 'SIGNED_OUT' })

      const remaining = await prisma.courierLogin.findMany({ where: { courierId: rider.id } })
      expect(remaining.map((l) => l.id)).toEqual([phoneA.id])
      const devices = await prisma.courierDevice.findMany({ where: { courierId: rider.id } })
      expect(devices.map((d) => d.token)).toEqual(['tok-a'])
    })

    test('two phones sign out the others truly at once (Promise.all): no deadlock and exactly one line stays (AC-8)', async () => {
      const { prisma } = database
      const rider = await addRider(prisma)
      const phoneA = await addRiderLogin(prisma, { courierId: rider.id })
      const phoneB = await addRiderLogin(prisma, { courierId: rider.id })
      const repo = new CourierLoginRepository(prisma)

      const outcomes = await Promise.all([repo.signOutOthers(rider.id, phoneA.id), repo.signOutOthers(rider.id, phoneB.id)])

      expect(outcomes.filter((o) => o.outcome === 'DONE')).toEqual([{ outcome: 'DONE', signedOut: 1 }])
      expect(outcomes.filter((o) => o.outcome === 'SIGNED_OUT')).toEqual([{ outcome: 'SIGNED_OUT' }])
      expect(await prisma.courierLogin.count({ where: { courierId: rider.id } })).toBe(1)
    })

    test('renewal and signOutOthers at once (order 1: signOut holds lock while renewal waits/runs; order 2: truly concurrent): other phone’s line is always gone (AC-6)', async () => {
      const { prisma } = database
      const user = await addUser(prisma, { role: [EnumUserRole.COURIER] })
      const rider = await addRider(prisma, { userId: user.id })
      const phoneA = await addRiderLogin(prisma, { courierId: rider.id, expiresAt: new Date(NOW.getTime() + THIRTY_DAYS_MS) })
      const phoneB = await addRiderLogin(prisma, { courierId: rider.id, expiresAt: new Date(NOW.getTime() + THIRTY_DAYS_MS) })
      const repo = new CourierLoginRepository(prisma)

      // Order 1: signOutOthers holds lock on Courier, deletes phoneB, then renewal runs (or commits before delete).
      const pause = pauseFirstTransactionAfterLock(prisma)
      const signOut = repo.signOutOthers(rider.id, phoneA.id).finally(() => pause.restore())
      await pause.locked.promise

      // Renew touches only phoneB's row; it completes while signOutOthers holds Courier, then signOutOthers deletes the renewed row.
      const renewed = await repo.renew(phoneB.id, user.id, NOW, new Date(NOW.getTime() + 2 * THIRTY_DAYS_MS))
      expect(renewed).toBe(true)

      pause.release.resolve()
      expect(await signOut).toEqual({ outcome: 'DONE', signedOut: 1 })
      // Even though renewal won the timestamp update first, signOutOthers still deleted phoneB's row.
      expect(await prisma.courierLogin.findUnique({ where: { id: phoneB.id } })).toBeNull()
      expect(await prisma.courierLogin.findUnique({ where: { id: phoneA.id } })).not.toBeNull()

      // Order 2: truly at once with a fresh phoneC.
      const phoneC = await addRiderLogin(prisma, { courierId: rider.id, expiresAt: new Date(NOW.getTime() + THIRTY_DAYS_MS) })
      const [signOut2] = await Promise.all([
        repo.signOutOthers(rider.id, phoneA.id),
        repo.renew(phoneC.id, user.id, NOW, new Date(NOW.getTime() + 2 * THIRTY_DAYS_MS)),
      ])
      expect(signOut2).toEqual({ outcome: 'DONE', signedOut: 1 })
      expect(await prisma.courierLogin.findUnique({ where: { id: phoneC.id } })).toBeNull()
    })

    test('device registration and signOutOthers at once (both forced lock orders): no CourierDevice of the signed-out phone is left, and late register gets SIGNED_OUT (AC-6)', async () => {
      const { prisma } = database
      const rider = await addRider(prisma)
      const phoneA = await addRiderLogin(prisma, { courierId: rider.id })
      const phoneB = await addRiderLogin(prisma, { courierId: rider.id })

      const logins = new CourierLoginRepository(prisma)
      const devices = new CourierDeviceDomainService(new CourierDeviceRepository(prisma))

      // Order 1: signOutOthers takes the rider lock first; device registration for phoneB blocks on Courier,
      // then fails with FK P2003 mapped to 401 SignedOutException.
      const pause1 = pauseFirstTransactionAfterLock(prisma)
      const signOut1 = logins.signOutOthers(rider.id, phoneA.id).finally(() => pause1.restore())
      await pause1.locked.promise

      let registerFinished = false
      const register1 = devices
        .register(rider.id, 'tok-phone-b-late', EnumDevicePlatform.ANDROID, phoneB.id)
        .finally(() => {
          registerFinished = true
        })

      try {
        await waitForLockWaiter(prisma, () => registerFinished)
        expect(registerFinished).toBe(false)
      } finally {
        pause1.release.resolve()
      }

      expect(await signOut1).toEqual({ outcome: 'DONE', signedOut: 1 })
      await expect(register1).rejects.toBeInstanceOf(SignedOutException)
      expect(await prisma.courierDevice.count({ where: { token: 'tok-phone-b-late' } })).toBe(0)

      // Order 2: device registration for phoneC takes the rider lock first and inserts its device;
      // signOutOthers blocks on Courier, then deletes phoneC and cascades the freshly written device.
      const phoneC = await addRiderLogin(prisma, { courierId: rider.id })
      const pause2 = pauseFirstTransactionAfterLock(prisma)
      const register2 = devices
        .register(rider.id, 'tok-phone-c-first', EnumDevicePlatform.IOS, phoneC.id)
        .finally(() => pause2.restore())
      await pause2.locked.promise

      let signOut2Finished = false
      const signOut2 = logins.signOutOthers(rider.id, phoneA.id).finally(() => {
        signOut2Finished = true
      })

      try {
        await waitForLockWaiter(prisma, () => signOut2Finished)
        expect(signOut2Finished).toBe(false)
      } finally {
        pause2.release.resolve()
      }

      await register2
      expect(await signOut2).toEqual({ outcome: 'DONE', signedOut: 1 })
      expect(await prisma.courierDevice.count({ where: { token: 'tok-phone-c-first' } })).toBe(0)
      expect(await prisma.courierLogin.findUnique({ where: { id: phoneC.id } })).toBeNull()
    })

    test('sign in while password changes (both forced lock orders): never leaves a line proven with the old password (AC-13)', async () => {
      const { prisma } = database
      const user = await addUser(prisma, { role: [EnumUserRole.COURIER], email: 'rider@coop.gr', password: 'hash:old-pw' })
      const rider = await addRider(prisma, { userId: user.id })
      const logins = new CourierLoginRepository(prisma)
      const accounts = new CourierAccountRepository(prisma)

      // Order 1: password change holds the rider lock and commits first; `open` with the old password waits on Courier,
      // then sees the stored password no longer matches and returns null without writing a row.
      const pause1 = pauseFirstTransactionAfterLock(prisma)
      const changePw1 = accounts
        .setPassword(rider.id, user.id, 'hash:new-pw-1', NOW, { onlyIfActive: false })
        .finally(() => pause1.restore())
      await pause1.locked.promise

      let open1Finished = false
      const open1 = logins
        .open({
          courierId: rider.id,
          provenPassword: 'hash:old-pw',
          platform: EnumDevicePlatform.ANDROID,
          phoneModel: 'Old Pw Phone',
          now: NOW,
          expiresAt: new Date(NOW.getTime() + THIRTY_DAYS_MS),
        })
        .finally(() => {
          open1Finished = true
        })

      try {
        await waitForLockWaiter(prisma, () => open1Finished)
        expect(open1Finished).toBe(false)
      } finally {
        pause1.release.resolve()
      }

      expect(await changePw1).toBe(true)
      expect(await open1).toBeNull()
      expect(await prisma.courierLogin.count({ where: { courierId: rider.id } })).toBe(0)

      // Order 2: `open` with current password (`hash:new-pw-1`) holds the lock first and inserts a row;
      // password change to `hash:new-pw-2` waits on Courier, then updates password AND deletes all logins in the same tx.
      const pause2 = pauseFirstTransactionAfterLock(prisma)
      const open2 = logins
        .open({
          courierId: rider.id,
          provenPassword: 'hash:new-pw-1',
          platform: EnumDevicePlatform.IOS,
          phoneModel: 'Racing Phone',
          now: NOW,
          expiresAt: new Date(NOW.getTime() + THIRTY_DAYS_MS),
        })
        .finally(() => pause2.restore())
      await pause2.locked.promise

      let changePw2Finished = false
      const changePw2 = accounts
        .setPassword(rider.id, user.id, 'hash:new-pw-2', NOW, { onlyIfActive: false })
        .finally(() => {
          changePw2Finished = true
        })

      try {
        await waitForLockWaiter(prisma, () => changePw2Finished)
        expect(changePw2Finished).toBe(false)
      } finally {
        pause2.release.resolve()
      }

      const openedId = await open2
      expect(openedId).not.toBeNull()
      expect(await changePw2).toBe(true)
      // The row opened with the old password was wiped by the password change.
      expect(await prisma.courierLogin.count({ where: { courierId: rider.id } })).toBe(0)
    })
  })

  // ---- PART 2c: AC-12 (every account/credential/erase path) & AC-14 (nightly cleanup) ----
  describe('Part 2c: AC-12 login removal in the same transaction on every path', () => {
    async function seedRiderWithTwoLogins(prisma: PrismaService) {
      const user = await addUser(prisma, {
        role: [EnumUserRole.COURIER],
        email: 'rider@coop.gr',
        password: 'hash:current-password',
      })
      const rider = await addRider(prisma, { userId: user.id, firstName: 'Nikos', lastName: 'Rider' })
      const login1 = await addRiderLogin(prisma, {
        courierId: rider.id,
        phoneModel: 'Phone 1',
        createdAt: new Date('2026-12-01T08:00:00.000Z'),
        expiresAt: new Date('2026-12-31T08:00:00.000Z'),
      })
      const login2 = await addRiderLogin(prisma, {
        courierId: rider.id,
        phoneModel: 'Phone 2',
        createdAt: new Date('2026-12-10T08:00:00.000Z'),
        expiresAt: new Date('2027-01-09T08:00:00.000Z'),
      })
      await addRiderDevice(prisma, { courierId: rider.id, loginId: login1.id, token: 'tok-1' })
      await addRiderDevice(prisma, { courierId: rider.id, loginId: login2.id, token: 'tok-2' })
      return { user, rider, login1, login2 }
    }

    test('reset by email deletes both previous lines in the same transaction as the password save, then opens one new line', async () => {
      const { prisma } = database
      const { user, rider, login1, login2 } = await seedRiderWithTwoLogins(prisma)
      const { resetService, passwordResetService } = buildRealAccountServices(prisma)
      passwordResetService.claimCode.mockResolvedValue({ user, courier: new CourierEntity(rider as any) })

      const result = await resetService.resetPassword('rider@coop.gr', '123456', 'reset-password-123', {
        platform: EnumDevicePlatform.ANDROID,
        phoneModel: 'Reset Phone',
      })

      const remaining = await prisma.courierLogin.findMany({ where: { courierId: rider.id } })
      expect(remaining).toHaveLength(1)
      expect(remaining[0]!.id).not.toBe(login1.id)
      expect(remaining[0]!.id).not.toBe(login2.id)
      expect(remaining[0]!.phoneModel).toBe('Reset Phone')
      expect(result.session?.accessToken).toBe(`access:${remaining[0]!.id}`)
      // Both old devices went with their old lines.
      expect(await prisma.courierDevice.count({ where: { courierId: rider.id } })).toBe(0)
    })

    test('admin’s new password deletes both lines (and their devices) in the same transaction', async () => {
      const { prisma } = database
      const admin = await addUser(prisma, { role: [EnumUserRole.ADMIN], email: 'admin@coop.gr' })
      const { rider } = await seedRiderWithTwoLogins(prisma)
      const { adminApiService } = buildRealAccountServices(prisma)

      await adminApiService.rotatePassword(rider.id, 'admin-new-pass-123', admin.id)

      expect(await prisma.courierLogin.count({ where: { courierId: rider.id } })).toBe(0)
      expect(await prisma.courierDevice.count({ where: { courierId: rider.id } })).toBe(0)
    })

    test('changed login email deletes both lines in the same transaction, while editing another field keeps them', async () => {
      const { prisma } = database
      const admin = await addUser(prisma, { role: [EnumUserRole.ADMIN], email: 'admin@coop.gr' })
      const { rider } = await seedRiderWithTwoLogins(prisma)
      const { accountService } = buildRealAccountServices(prisma)

      // Editing name alone must NOT sign out the rider's phones.
      await accountService.editByAdmin(rider.id, { firstName: 'Nikolaos' }, admin.id)
      expect(await prisma.courierLogin.count({ where: { courierId: rider.id } })).toBe(2)

      // Changing the login email deletes every line and device in the same transaction.
      await accountService.editByAdmin(rider.id, { email: 'nikos.new@coop.gr' }, admin.id)
      expect(await prisma.courierLogin.count({ where: { courierId: rider.id } })).toBe(0)
      expect(await prisma.courierDevice.count({ where: { courierId: rider.id } })).toBe(0)
    })

    test('deactivation deletes both lines in the same transaction', async () => {
      const { prisma } = database
      const admin = await addUser(prisma, { role: [EnumUserRole.ADMIN], email: 'admin@coop.gr' })
      const { rider } = await seedRiderWithTwoLogins(prisma)
      const accounts = new CourierAccountRepository(prisma)

      const res = await accounts.deactivate(rider.id, admin.id, 'Left the co-op', NOW)
      expect(res.outcome).toBe('DONE')
      expect(await prisma.courierLogin.count({ where: { courierId: rider.id } })).toBe(0)
      expect(await prisma.courierDevice.count({ where: { courierId: rider.id } })).toBe(0)
    })

    test('reactivation deletes any remaining lines in the same transaction', async () => {
      const { prisma } = database
      const admin = await addUser(prisma, { role: [EnumUserRole.ADMIN], email: 'admin@coop.gr' })
      const { rider } = await seedRiderWithTwoLogins(prisma)
      // Simulate a rider deactivated before spec 0117 who still had lines present.
      await prisma.courier.update({ where: { id: rider.id }, data: { deactivatedAt: daysAgo(10) } })
      const accounts = new CourierAccountRepository(prisma)

      const res = await accounts.reactivate(rider.id, admin.id, 'Returned', NOW)
      expect(res.outcome).toBe('DONE')
      expect(await prisma.courierLogin.count({ where: { courierId: rider.id } })).toBe(0)
      expect(await prisma.courierDevice.count({ where: { courierId: rider.id } })).toBe(0)
    })

    test('erase of a rider’s login at their request (DataSubjectRepository.eraseRiderNow) deletes both lines in the same transaction', async () => {
      const { prisma } = database
      const { rider } = await seedRiderWithTwoLogins(prisma)
      await prisma.courier.update({ where: { id: rider.id }, data: { deactivatedAt: daysAgo(5) } })
      const repo = new DataSubjectRepository(prisma)

      const res = await repo.eraseRiderNow(rider.id, NOW)
      expect(typeof res).toBe('object')
      expect(await prisma.courierLogin.count({ where: { courierId: rider.id } })).toBe(0)
      expect(await prisma.courierDevice.count({ where: { courierId: rider.id } })).toBe(0)
    })

    test('scheduled former-rider erase (FormerPeopleErasureRepository.eraseRider) deletes both lines in the same transaction', async () => {
      const { prisma } = database
      const { rider } = await seedRiderWithTwoLogins(prisma)
      await prisma.courier.update({ where: { id: rider.id }, data: { deactivatedAt: daysAgo(400) } })
      const repo = new FormerPeopleErasureRepository(prisma)

      const erased = await repo.eraseRider(rider.id, daysAgo(365), NOW)
      expect(erased).toBe(true)
      expect(await prisma.courierLogin.count({ where: { courierId: rider.id } })).toBe(0)
      expect(await prisma.courierDevice.count({ where: { courierId: rider.id } })).toBe(0)
    })

    test('rider’s own new password deletes all lines except this phone’s, keeps its createdAt, moves its expiresAt, and keeps its device', async () => {
      const { prisma } = database
      const { rider, login1, login2 } = await seedRiderWithTwoLogins(prisma)
      const { accountService, websocketDispatcher } = buildRealAccountServices(prisma)

      const beforeCall = Date.now()
      const result = await accountService.changeOwnPassword(
        new CourierEntity(rider as any),
        { currentPassword: 'current-password', newPassword: 'brand-new-password' },
        login1.id
      )

      expect(result.session.accessToken).toBe(`access:${login1.id}`)
      expect(websocketDispatcher.disconnectOtherLogins).toHaveBeenCalledWith(rider.userId, login1.id)
      expect(websocketDispatcher.disconnectUser).not.toHaveBeenCalled()

      const remaining = await prisma.courierLogin.findMany({ where: { courierId: rider.id } })
      expect(remaining).toHaveLength(1)
      expect(remaining[0]!.id).toBe(login1.id)
      // Sign in time never changes; expiresAt moves forward to now + refresh duration.
      expect(remaining[0]!.createdAt).toEqual(login1.createdAt)
      expect(remaining[0]!.expiresAt.getTime()).toBeGreaterThanOrEqual(beforeCall + THIRTY_DAYS_MS - 1000)

      // Only this phone's device stays; the other phone's device cascaded with login2.
      const devices = await prisma.courierDevice.findMany({ where: { courierId: rider.id } })
      expect(devices.map((d) => d.token)).toEqual(['tok-1'])
      expect(await prisma.courierLogin.findUnique({ where: { id: login2.id } })).toBeNull()
    })
  })

  // AC-12, the words "in the same transaction". The tests above pass as well when a line is deleted beside the change, on
  // another connection, or after it. Here one step is made to fail, and then the change and its deletes must both be undone.
  describe('Part 2c: AC-12 the lines go in the same transaction as the change (all of it or nothing)', () => {
    async function seedRiderWithTwoLogins(prisma: PrismaService) {
      const user = await addUser(prisma, {
        role: [EnumUserRole.COURIER],
        email: 'rider@coop.gr',
        password: 'hash:current-password',
      })
      const rider = await addRider(prisma, { userId: user.id, firstName: 'Nikos', lastName: 'Rider' })
      const login1 = await addRiderLogin(prisma, { courierId: rider.id, phoneModel: 'Phone 1' })
      const login2 = await addRiderLogin(prisma, { courierId: rider.id, phoneModel: 'Phone 2' })
      await addRiderDevice(prisma, { courierId: rider.id, loginId: login1.id, token: 'tok-1' })
      await addRiderDevice(prisma, { courierId: rider.id, loginId: login2.id, token: 'tok-2' })
      const admin = await addUser(prisma, { role: [EnumUserRole.ADMIN], email: 'admin@coop.gr' })
      return { rider, login1, admin }
    }
    // `Awaited<ReturnType<...>>` is TypeScript for "what that async function answers".
    type Seeded = Awaited<ReturnType<typeof seedRiderWithTwoLogins>>

    // Everything a change may write about the rider: the whole rows, every column.
    async function everythingAbout(prisma: PrismaService, { rider }: Seeded) {
      const courierId = rider.id
      return {
        user: await prisma.user.findUniqueOrThrow({ where: { id: rider.userId } }),
        rider: await prisma.courier.findUniqueOrThrow({ where: { id: courierId } }),
        logins: await prisma.courierLogin.findMany({ where: { courierId }, orderBy: { id: 'asc' } }),
        devices: await prisma.courierDevice.findMany({ where: { courierId }, orderBy: { id: 'asc' } }),
        accountChanges: await prisma.courierAccountChange.findMany({ where: { courierId }, orderBy: { id: 'asc' } }),
      }
    }

    // A database function that refuses whatever it is attached to. It lives in this test's throwaway database only.
    const REFUSAL = 'refused by the test'
    async function addRefusingFunction(prisma: PrismaService) {
      await prisma.$executeRawUnsafe(
        `CREATE FUNCTION test_refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION '${REFUSAL}'; END $$`
      )
    }

    // The two ways a change is made to fail.
    interface Failure {
      name: string
      arrange: (prisma: PrismaService) => Promise<unknown>
      // Whether the caller must get the error. See the first failure for why it is not always so.
      callerSeesIt: boolean
    }
    const FAILURES: Failure[] = [
      {
        // A "deferred constraint trigger" runs when the transaction commits, so after every step of the change, the
        // delete included. Each change below writes the rider's User row, so each one fails at its very end.
        // Prisma (5, today) answers a refused commit as if it had worked, although Postgres undid everything. So this
        // case can't ask for an error: the proof that the refusal ran is that the change itself is not saved.
        name: 'the change fails at its end, after the delete',
        arrange: (prisma) =>
          prisma.$executeRawUnsafe(
            `CREATE CONSTRAINT TRIGGER test_fail_at_commit AFTER UPDATE ON "User"
             DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION test_refuse()`
          ),
        callerSeesIt: false,
      },
      {
        // The other direction: the delete is refused, so the change it belongs to must not stay saved without it.
        name: 'the delete of the lines fails',
        arrange: (prisma) =>
          prisma.$executeRawUnsafe(
            `CREATE TRIGGER test_refuse_login_delete BEFORE DELETE ON "CourierLogin"
             FOR EACH ROW EXECUTE FUNCTION test_refuse()`
          ),
        callerSeesIt: true,
      },
    ]

    // One entry per change that ends sign ins. `prepare` is set up the change needs; `change` is the change itself.
    interface Path {
      name: string
      prepare?: (prisma: PrismaService, seeded: Seeded) => Promise<unknown>
      change: (prisma: PrismaService, seeded: Seeded) => Promise<unknown>
    }
    const deactivated = (days: number) => (prisma: PrismaService, { rider }: Seeded) =>
      prisma.courier.update({ where: { id: rider.id }, data: { deactivatedAt: daysAgo(days) } })
    const PATHS: Path[] = [
      {
        name: 'a new password by an admin or an emailed code (CourierAccountRepository.setPassword)',
        change: (prisma, { rider }) =>
          new CourierAccountRepository(prisma).setPassword(rider.id, rider.userId, 'hash:new-password', NOW, {
            onlyIfActive: false,
          }),
      },
      {
        name: 'a changed login email (CourierAccountService.editByAdmin)',
        change: (prisma, { rider, admin }) =>
          buildRealAccountServices(prisma).accountService.editByAdmin(rider.id, { email: 'nikos.new@coop.gr' }, admin.id),
      },
      {
        name: 'a deactivation (CourierAccountRepository.deactivate)',
        change: (prisma, { rider, admin }) =>
          new CourierAccountRepository(prisma).deactivate(rider.id, admin.id, 'Left the co-op', NOW),
      },
      {
        name: 'a reactivation (CourierAccountRepository.reactivate)',
        prepare: deactivated(10),
        change: (prisma, { rider, admin }) =>
          new CourierAccountRepository(prisma).reactivate(rider.id, admin.id, 'Returned', NOW),
      },
      {
        name: 'the rider’s own new password (CourierAccountService.changeOwnPassword)',
        change: (prisma, { rider, login1 }) =>
          buildRealAccountServices(prisma).accountService.changeOwnPassword(
            new CourierEntity(rider as any),
            { currentPassword: 'current-password', newPassword: 'brand-new-password' },
            login1.id
          ),
      },
      {
        name: 'an erase at the rider’s request (DataSubjectRepository.eraseRiderNow)',
        prepare: deactivated(5),
        change: (prisma, { rider }) => new DataSubjectRepository(prisma).eraseRiderNow(rider.id, NOW),
      },
      {
        name: 'the erase after the record period (FormerPeopleErasureRepository.eraseRider)',
        prepare: deactivated(400),
        change: (prisma, { rider }) => new FormerPeopleErasureRepository(prisma).eraseRider(rider.id, daysAgo(365), NOW),
      },
    ]

    // Every change with every failure: 7 changes, 2 failures, 14 tests.
    const cases = PATHS.flatMap((path) => FAILURES.map((failure) => ({ path, failure })))

    test.each(cases)('$path.name: when $failure.name, nothing is saved and both lines stay', async ({ path, failure }) => {
      const { prisma } = database
      const seeded = await seedRiderWithTwoLogins(prisma)
      await path.prepare?.(prisma, seeded)
      const before = await everythingAbout(prisma, seeded)
      expect(before.logins).toHaveLength(2)
      expect(before.devices).toHaveLength(2)
      // Last, so the setup above is not refused too.
      await addRefusingFunction(prisma)
      await failure.arrange(prisma)

      // `.then(ok, failed)` turns the outcome into a value: null when the change answered, else its error.
      const error: unknown = await path.change(prisma, seeded).then(
        () => null,
        (thrown: unknown) => thrown
      )
      // Never another error: that would mean the change stopped for a reason of its own, before the refusal.
      if (failure.callerSeesIt || error !== null) expect(String(error)).toContain(REFUSAL)

      // Undone as a whole: the lines, their offer alert addresses and every old value are as they were.
      expect(await everythingAbout(prisma, seeded)).toEqual(before)
    })
  })

  describe('Part 2c: AC-14 nightly old records clean up deletes expired lines only', () => {
    test('deleteEndedLogins and OldRecordsEraserService delete expired lines (and their devices) and keep lines that still have time', async () => {
      const { prisma } = database
      const rider = await addRider(prisma)

      const expiredPast = await addRiderLogin(prisma, {
        courierId: rider.id,
        phoneModel: 'Expired Past',
        expiresAt: new Date(NOW.getTime() - 60_000),
      })
      const expiredExact = await addRiderLogin(prisma, {
        courierId: rider.id,
        phoneModel: 'Expired Exact',
        expiresAt: NOW,
      })
      const stillValid = await addRiderLogin(prisma, {
        courierId: rider.id,
        phoneModel: 'Still Valid',
        expiresAt: new Date(NOW.getTime() + 60_000),
      })
      await addRiderDevice(prisma, { courierId: rider.id, loginId: expiredPast.id, token: 'tok-expired' })
      await addRiderDevice(prisma, { courierId: rider.id, loginId: stillValid.id, token: 'tok-valid' })

      const repo = new OldRecordsErasureRepository(prisma)

      // Dry-run count reports only the 2 ended sign ins.
      const dryRun = await repo.countOldRecords(daysAgo(365), NOW)
      expect(dryRun['ended sign ins']).toBe(2)

      // Batch size 1 deletes one expired row first, leaving 1 expired and 1 valid.
      expect(await repo.deleteEndedLogins(NOW, 1)).toBe(1)
      expect(await prisma.courierLogin.count({ where: { courierId: rider.id } })).toBe(2)

      // Running the real OldRecordsEraserService drains the rest in batches and keeps stillValid.
      const eraser = new OldRecordsEraserService(
        repo,
        {
          instanceConfig: {
            getOfferComparisonRetentionMonths: jest.fn().mockResolvedValue(12),
            getRecordsRetentionYears: jest.fn().mockResolvedValue(5),
            rememberRecordsErasedBefore: jest.fn().mockResolvedValue(undefined),
          },
        } as any
      )
      await eraser.eraseOldRecords(NOW)

      const remaining = await prisma.courierLogin.findMany({ where: { courierId: rider.id } })
      expect(remaining.map((l) => l.id)).toEqual([stillValid.id])
      expect(await prisma.courierLogin.findUnique({ where: { id: expiredPast.id } })).toBeNull()
      expect(await prisma.courierLogin.findUnique({ where: { id: expiredExact.id } })).toBeNull()
      // Device on expired login went by cascade; device on valid login stayed.
      const devices = await prisma.courierDevice.findMany({ where: { courierId: rider.id } })
      expect(devices.map((d) => d.token)).toEqual(['tok-valid'])
    })
  })
})

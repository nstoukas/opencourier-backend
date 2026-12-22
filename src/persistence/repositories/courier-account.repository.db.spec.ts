import { BadRequestException, ConflictException, Logger } from '@nestjs/common'
import {
  EnumCourierAccountChangeKind,
  EnumCourierDeliverySetting,
  EnumCourierStatus,
  EnumUserRole,
} from '@prisma/types'
import { ACCOUNT_SENTENCES } from 'src/domains/courier/account-upkeep'
import { CourierEntity } from 'src/domains/courier/entities/courier.entity'
import { ERASED_COURIER_VALUES } from 'src/domains/privacy/former-people'
import { codeForSentence } from 'src/localization/error-sentences'
import { CourierAccountService } from 'src/services/courier-account/courier-account.service'
import { PrismaService } from 'src/services/prisma/prisma.service'
import { freshDatabase } from '../test-database.spec'
import { addRider, addUser, daysAgo, NOW } from '../test-rows.spec'
import { CourierAccountRepository } from './courier-account.repository'
import { CourierRepository } from './courier.repository'
import { DataSubjectRepository } from './data-subject.repository'
import { FormerPeopleErasureRepository } from './former-people-erasure.repository'

// Scope row 302 (spec 0078, AC-11, AC-18; spec 0080):
// - lockForEdit locks the rider with FOR NO KEY UPDATE and re-reads their current stored fields on a real Postgres;
// - an edit during a real erase refuses with 409 ACCOUNT_ERASED (name erased) or 400 ACCOUNT_NEEDS_EMAIL
//   (deactivated rider whose login was erased and a new email typed), saving nothing and leaving no history row;
// - history oldValues come from the locked read, so an erased emergency contact is never written back into history
//   and a value already saved by another admin leaves no duplicate history row;
// - FOR NO KEY UPDATE avoids deadlocking with the rider's own password change while still waiting for erases.

// Deferred promise so concurrent transactions are ordered deterministically without any sleep().
function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

// Polls pg_locks joined with pg_stat_activity for this test's database until a transaction blocks on a row lock.
// (A Postgres transactionid row-lock wait has pg_locks.database = NULL, so we filter by pg_stat_activity.datname.)
async function waitForLockWaiter(prisma: PrismaService, hasFinished: () => boolean): Promise<void> {
  for (let tries = 0; tries < 2000; tries++) {
    if (hasFinished()) throw new Error('Expected lockForEdit to wait for the open erase lock')
    const rows = await prisma.$queryRaw<Array<{ waiting: number }>>`
      SELECT count(*)::int AS waiting
      FROM pg_locks l
      JOIN pg_stat_activity a ON a.pid = l.pid
      WHERE NOT l.granted AND a.datname = current_database()
    `
    if ((rows[0]?.waiting ?? 0) > 0) return
  }
  throw new Error('Timed out waiting for a transaction to block on a row lock')
}

// Builds the real CourierAccountService over the real Postgres repositories, with non-DB side effects stubbed.
function buildAccountService(prisma: PrismaService) {
  const accounts = new CourierAccountRepository(prisma)
  const courierRepository = new CourierRepository(prisma)
  const courierDomainService = {
    getByIdOrThrow: (id: string) => courierRepository.findByIdOrThrow(id),
    changeStatus: jest.fn().mockResolvedValue({ changed: true, fromStatus: EnumCourierStatus.OFFLINE }),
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
  const authDomainService = {
    createSessionForUser: jest.fn().mockResolvedValue({
      user: {},
      session: { accessToken: 'fresh-access', refreshToken: 'fresh-refresh' },
    }),
  }
  const courierDeviceRepository = {
    findTokensForCourier: jest.fn().mockResolvedValue([]),
    deleteByTokens: jest.fn().mockResolvedValue(0),
    deleteAllForCourier: jest.fn().mockResolvedValue(0),
  }
  const websocketDispatcher = { disconnectUser: jest.fn().mockResolvedValue(undefined) }
  const cacheService = {
    get: jest.fn().mockResolvedValue(null),
    increment: jest.fn().mockResolvedValue(1),
    delete: jest.fn().mockResolvedValue(undefined),
  }
  const mailService = { isConfigured: jest.fn().mockReturnValue(false), send: jest.fn() }
  const configDomainService = { instanceConfig: { getDetails: jest.fn().mockResolvedValue({ name: 'Volos Co-op' }) } }

  const service = new CourierAccountService(
    accounts,
    courierRepository,
    courierDomainService as any,
    userDomainService as any,
    passwordService as any,
    authDomainService as any,
    { cutOff: jest.fn().mockResolvedValue(undefined) } as any,
    { handleCourierStatusChanged: jest.fn().mockResolvedValue(undefined) } as any,
    courierDeviceRepository as any,
    websocketDispatcher as any,
    cacheService as any,
    mailService as any,
    configDomainService as any,
    prisma,
    { afterChange: jest.fn().mockResolvedValue(undefined) } as any
  )

  return { service, accounts, courierRepository, cacheService, mailService }
}

describe('CourierAccountRepository & CourierAccountService on a real Postgres (row 302, spec 0078 AC-11 & AC-18)', () => {
  const database = freshDatabase()

  afterEach(() => {
    jest.restoreAllMocks()
  })

  describe('CourierAccountRepository.lockForEdit (spec 0080, row 302)', () => {
    test('returns the rider fields and login email currently stored in Postgres', async () => {
      const { prisma } = database
      const user = await addUser(prisma, { role: [EnumUserRole.COURIER], email: 'nikos@coop.gr' })
      const rider = await addRider(prisma, {
        userId: user.id,
        firstName: 'Nikos',
        lastName: 'Rider',
        phoneNumber: '+306900000001',
        emergencyContactName: 'Maria',
        emergencyContactPhone: '+306922222222',
        deliverySetting: EnumCourierDeliverySetting.MANUAL,
        deactivatedAt: daysAgo(5),
        personalErasedAt: null,
      })

      const stored = await prisma.$transaction((tx) => new CourierAccountRepository(prisma).lockForEdit(rider.id, tx))

      expect(stored).toEqual({
        deactivatedAt: daysAgo(5),
        personalErasedAt: null,
        firstName: 'Nikos',
        lastName: 'Rider',
        phoneNumber: '+306900000001',
        emergencyContactName: 'Maria',
        emergencyContactPhone: '+306922222222',
        deliverySetting: EnumCourierDeliverySetting.MANUAL,
        email: 'nikos@coop.gr',
      })
    })

    test('waits for an open erase transaction holding FOR UPDATE, then reads the freshly committed erased values', async () => {
      const { prisma } = database
      const user = await addUser(prisma, { role: [EnumUserRole.COURIER], email: 'nikos@coop.gr' })
      const rider = await addRider(prisma, {
        userId: user.id,
        firstName: 'Nikos',
        lastName: 'Rider',
        deactivatedAt: daysAgo(5),
      })

      const eraseHoldsLock = deferred()
      const releaseErase = deferred()

      // DataSubjectRepository.eraseRiderNow accepts an outer tx, so we hold its FOR UPDATE lock until we release it.
      const eraseTx = prisma.$transaction(async (tx) => {
        await new DataSubjectRepository(prisma).eraseRiderNow(rider.id, NOW, tx)
        eraseHoldsLock.resolve()
        await releaseErase.promise
      })

      await eraseHoldsLock.promise

      let lockFinished = false
      const lockPromise = prisma
        .$transaction((tx) => new CourierAccountRepository(prisma).lockForEdit(rider.id, tx))
        .finally(() => {
          lockFinished = true
        })

      try {
        await waitForLockWaiter(prisma, () => lockFinished)
        expect(lockFinished).toBe(false)
      } finally {
        releaseErase.resolve()
        await eraseTx
      }

      const stored = await lockPromise
      expect(stored.email).toBeNull()
      expect(stored.emergencyContactName).toBeNull()
      expect(stored.emergencyContactPhone).toBeNull()
    })
  })

  describe('clause (3): admin edit refused when an erase lands between read and write', () => {
    test('name erased between read and write answers 409 ACCOUNT_ERASED, saves nothing, leaves no history row and logs nothing', async () => {
      const { prisma } = database
      const admin = await addUser(prisma, { role: [EnumUserRole.ADMIN], email: 'admin@coop.gr' })
      const user = await addUser(prisma, { role: [EnumUserRole.COURIER], email: 'nikos@coop.gr' })
      const rider = await addRider(prisma, {
        userId: user.id,
        firstName: 'Nikos',
        lastName: 'Rider',
        phoneNumber: '+306900000001',
        deactivatedAt: daysAgo(10),
        personalErasedAt: null,
      })

      const logged: string[] = []
      const { service, accounts } = buildAccountService(prisma)
      jest.spyOn((service as any).logger as Logger, 'log').mockImplementation((msg) => void logged.push(String(msg)))

      // Land the REAL nightly name erase right after editByAdmin's initial read and right before saveEdit's lock.
      const realLock = accounts.lockForEdit.bind(accounts)
      let erasedBetween = false
      jest.spyOn(accounts, 'lockForEdit').mockImplementation(async (courierId, tx) => {
        erasedBetween = await new FormerPeopleErasureRepository(prisma).eraseRider(rider.id, daysAgo(1), NOW)
        return realLock(courierId, tx)
      })

      let caught: unknown
      try {
        await service.editByAdmin(
          rider.id,
          { firstName: 'Typed', lastName: 'Back', phoneNumber: '+306911111111' },
          admin.id
        )
      } catch (error) {
        caught = error
      }

      expect(erasedBetween).toBe(true)
      expect(caught).toBeInstanceOf(ConflictException)
      expect((caught as ConflictException).getStatus()).toBe(409)
      expect((caught as ConflictException).message).toBe(ACCOUNT_SENTENCES.erased)
      expect(codeForSentence((caught as ConflictException).message)).toBe('ACCOUNT_ERASED')

      const stored = await prisma.courier.findUniqueOrThrow({ where: { id: rider.id } })
      expect(stored.firstName).toBe(ERASED_COURIER_VALUES.firstName)
      expect(stored.lastName).toBe(ERASED_COURIER_VALUES.lastName)
      expect(stored.phoneNumber).toBeNull()
      expect(stored.personalErasedAt).toEqual(NOW)

      expect(await prisma.courierAccountChange.count({ where: { courierId: rider.id } })).toBe(0)
      expect(logged).toEqual([])
    })

    test('deactivated rider whose login email is erased between read and write refuses a new email with 400 ACCOUNT_NEEDS_EMAIL, saving nothing and leaving no history row', async () => {
      const { prisma } = database
      const admin = await addUser(prisma, { role: [EnumUserRole.ADMIN], email: 'admin@coop.gr' })
      const user = await addUser(prisma, { role: [EnumUserRole.COURIER], email: 'nikos@coop.gr' })
      const rider = await addRider(prisma, {
        userId: user.id,
        firstName: 'Nikos',
        lastName: 'Rider',
        deactivatedAt: daysAgo(5),
        personalErasedAt: null,
      })

      const { service, accounts, cacheService, mailService } = buildAccountService(prisma)

      // Land the REAL requested login erase between editByAdmin's initial read and saveEdit's lock.
      const realLock = accounts.lockForEdit.bind(accounts)
      jest.spyOn(accounts, 'lockForEdit').mockImplementation(async (courierId, tx) => {
        const result = await new DataSubjectRepository(prisma).eraseRiderNow(rider.id, NOW)
        expect(typeof result).toBe('object')
        return realLock(courierId, tx)
      })

      let caught: unknown
      try {
        await service.editByAdmin(
          rider.id,
          { firstName: 'Nikolaos', email: 'nikos.back@coop.gr' },
          admin.id
        )
      } catch (error) {
        caught = error
      }

      expect(caught).toBeInstanceOf(BadRequestException)
      expect((caught as BadRequestException).getStatus()).toBe(400)
      expect((caught as BadRequestException).message).toBe(ACCOUNT_SENTENCES.needsEmail)
      expect(codeForSentence((caught as BadRequestException).message)).toBe('ACCOUNT_NEEDS_EMAIL')

      // Neither the new email nor the name beside it was saved.
      const storedUser = await prisma.user.findUniqueOrThrow({ where: { id: user.id } })
      expect(storedUser.email).toBeNull()
      const storedCourier = await prisma.courier.findUniqueOrThrow({ where: { id: rider.id } })
      expect(storedCourier.firstName).toBe('Nikos')

      expect(await prisma.courierAccountChange.count({ where: { courierId: rider.id } })).toBe(0)
      expect(cacheService.delete).not.toHaveBeenCalled()
      expect(mailService.send).not.toHaveBeenCalled()
    })

    test('deactivated rider whose login email is erased in between can still have non-email details saved without restoring a login', async () => {
      const { prisma } = database
      const admin = await addUser(prisma, { role: [EnumUserRole.ADMIN], email: 'admin@coop.gr' })
      const user = await addUser(prisma, { role: [EnumUserRole.COURIER], email: 'nikos@coop.gr' })
      const rider = await addRider(prisma, {
        userId: user.id,
        firstName: 'Nikos',
        lastName: 'Rider',
        deactivatedAt: daysAgo(5),
        personalErasedAt: null,
      })

      const { service, accounts } = buildAccountService(prisma)
      const realLock = accounts.lockForEdit.bind(accounts)
      jest.spyOn(accounts, 'lockForEdit').mockImplementation(async (courierId, tx) => {
        await new DataSubjectRepository(prisma).eraseRiderNow(rider.id, NOW)
        return realLock(courierId, tx)
      })

      await service.editByAdmin(rider.id, { firstName: 'Nikolaos' }, admin.id)

      const storedCourier = await prisma.courier.findUniqueOrThrow({ where: { id: rider.id } })
      expect(storedCourier.firstName).toBe('Nikolaos')
      const storedUser = await prisma.user.findUniqueOrThrow({ where: { id: user.id } })
      expect(storedUser.email).toBeNull()
    })
  })

  describe('clause (4): history oldValues come from under the lock', () => {
    test('an emergency contact erased between read and write (via real deactivation) is never written back into the history', async () => {
      const { prisma } = database
      const admin = await addUser(prisma, { role: [EnumUserRole.ADMIN], email: 'admin@coop.gr' })
      const user = await addUser(prisma, { role: [EnumUserRole.COURIER], email: 'nikos@coop.gr' })
      const rider = await addRider(prisma, {
        userId: user.id,
        firstName: 'Nikos',
        lastName: 'Rider',
        emergencyContactName: 'Maria Secret',
        emergencyContactPhone: '+306922222222',
        deactivatedAt: null,
      })

      const { service, accounts } = buildAccountService(prisma)

      // Land a REAL deactivation between editByAdmin's initial read and saveEdit's lock.
      // Deactivation erases emergencyContactName and emergencyContactPhone (spec 0078, AC-11).
      const realLock = accounts.lockForEdit.bind(accounts)
      jest.spyOn(accounts, 'lockForEdit').mockImplementation(async (courierId, tx) => {
        const result = await accounts.deactivate(rider.id, admin.id, 'Left the co-op', NOW)
        expect(result.outcome).toBe('DONE')
        return realLock(courierId, tx)
      })

      await service.editByAdmin(
        rider.id,
        { emergencyContactName: 'Eleni New', emergencyContactPhone: '+306933333333' },
        admin.id
      )

      const changes = await prisma.courierAccountChange.findMany({
        where: { courierId: rider.id, kind: EnumCourierAccountChangeKind.FIELD_EDITED },
        orderBy: { field: 'asc' },
      })
      expect(changes).toHaveLength(2)
      expect(changes[0]).toMatchObject({
        field: 'emergencyContactName',
        oldValue: null,
        newValue: 'Eleni New',
      })
      expect(changes[1]).toMatchObject({
        field: 'emergencyContactPhone',
        oldValue: null,
        newValue: '+306933333333',
      })

      // The erased emergency contact must not appear anywhere in the history table.
      const allChanges = await prisma.courierAccountChange.findMany({ where: { courierId: rider.id } })
      const serialized = JSON.stringify(allChanges)
      expect(serialized).not.toContain('Maria Secret')
      expect(serialized).not.toContain('+306922222222')
    })

    test('if another admin saved the same value meanwhile, no history row is left for that field', async () => {
      const { prisma } = database
      const admin1 = await addUser(prisma, { role: [EnumUserRole.ADMIN], email: 'admin1@coop.gr' })
      const admin2 = await addUser(prisma, { role: [EnumUserRole.ADMIN], email: 'admin2@coop.gr' })
      const user = await addUser(prisma, { role: [EnumUserRole.COURIER], email: 'nikos@coop.gr' })
      const rider = await addRider(prisma, {
        userId: user.id,
        firstName: 'Nikos',
        lastName: 'Old',
      })

      const { service, accounts } = buildAccountService(prisma)

      // Between admin1's initial read and lockForEdit, admin2 saves firstName='Nikolaos' and commits.
      const realLock = accounts.lockForEdit.bind(accounts)
      let admin2Ran = false
      jest.spyOn(accounts, 'lockForEdit').mockImplementation(async (courierId, tx) => {
        if (!admin2Ran) {
          admin2Ran = true
          // Run admin2's real edit directly through another service instance so it commits first.
          await buildAccountService(prisma).service.editByAdmin(rider.id, { firstName: 'Nikolaos' }, admin2.id)
        }
        return realLock(courierId, tx)
      })

      // Admin1 edits both firstName (same value admin2 just saved) and lastName (actually new).
      await service.editByAdmin(rider.id, { firstName: 'Nikolaos', lastName: 'New' }, admin1.id)

      const admin1Changes = await prisma.courierAccountChange.findMany({
        where: { courierId: rider.id, actorUserId: admin1.id },
      })
      expect(admin1Changes).toHaveLength(1)
      expect(admin1Changes[0]).toMatchObject({
        field: 'lastName',
        oldValue: 'Old',
        newValue: 'New',
      })

      const admin2Changes = await prisma.courierAccountChange.findMany({
        where: { courierId: rider.id, actorUserId: admin2.id },
      })
      expect(admin2Changes).toHaveLength(1)
      expect(admin2Changes[0]).toMatchObject({
        field: 'firstName',
        oldValue: 'Nikos',
        newValue: 'Nikolaos',
      })
    })
  })

  describe('clause (5): FOR NO KEY UPDATE avoids deadlock with the rider changing their own password', () => {
    test('an admin changing the rider email concurrently with the rider changing their own password succeeds without deadlock', async () => {
      const { prisma } = database
      const admin = await addUser(prisma, { role: [EnumUserRole.ADMIN], email: 'admin@coop.gr' })
      const user = await addUser(prisma, {
        role: [EnumUserRole.COURIER],
        email: 'nikos@coop.gr',
        password: 'hash:current-password',
      })
      const rider = await addRider(prisma, {
        userId: user.id,
        firstName: 'Nikos',
        lastName: 'Rider',
      })

      const { service, accounts } = buildAccountService(prisma)
      const adminHoldsCourierLock = deferred()
      const riderHoldsUserLock = deferred()

      // Step 1 (Tx A - admin email edit): acquire lockForEdit on Courier, signal, then wait until Tx B locks User.
      const realLock = accounts.lockForEdit.bind(accounts)
      jest.spyOn(accounts, 'lockForEdit').mockImplementation(async (courierId, tx) => {
        const stored = await realLock(courierId, tx)
        adminHoldsCourierLock.resolve()
        await riderHoldsUserLock.promise
        return stored
      })

      // Step 2 (Tx B - rider password change): right after tx.user.update locks User, accounts.record runs to insert
      // into CourierAccountChange (which takes a Postgres FOR KEY SHARE lock on Courier via its FK).
      // With FOR NO KEY UPDATE on Courier, FOR KEY SHARE is compatible so Tx B commits and Tx A proceeds.
      // With FOR UPDATE on Courier, Tx B blocks on Courier while Tx A blocks on User -> guaranteed Postgres deadlock!
      const realRecord = accounts.record.bind(accounts)
      jest.spyOn(accounts, 'record').mockImplementation(async (changes, tx) => {
        if (changes.some((c) => c.kind === EnumCourierAccountChangeKind.PASSWORD_CHANGED)) {
          riderHoldsUserLock.resolve()
        }
        return realRecord(changes, tx)
      })

      const adminEdit = service.editByAdmin(rider.id, { email: 'nikos.new@coop.gr' }, admin.id)

      await adminHoldsCourierLock.promise

      const riderEntity = new CourierEntity(rider as any)
      const riderPasswordChange = service.changeOwnPassword(riderEntity, {
        currentPassword: 'current-password',
        newPassword: 'brand-new-password',
      })

      await Promise.all([adminEdit, riderPasswordChange])

      // Both transactions committed cleanly.
      const storedUser = await prisma.user.findUniqueOrThrow({ where: { id: user.id } })
      expect(storedUser.email).toBe('nikos.new@coop.gr')
      expect(storedUser.password).toBe('hash:brand-new-password')

      const history = await prisma.courierAccountChange.findMany({
        where: { courierId: rider.id },
        orderBy: { kind: 'asc' },
      })
      expect(history.map((row) => row.kind)).toEqual([
        EnumCourierAccountChangeKind.FIELD_EDITED,
        EnumCourierAccountChangeKind.PASSWORD_CHANGED,
      ])
    })
  })
})

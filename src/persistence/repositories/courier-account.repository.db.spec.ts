import { BadRequestException, ConflictException, Logger } from '@nestjs/common'
import {
  EnumCourierAccountChangeKind,
  EnumCourierDeliverySetting,
  EnumCourierStatus,
  EnumUserRole,
  Prisma,
} from '@prisma/types'
import { AuthDomainService } from 'src/domains/auth/auth.domain.service'
import { RESET_CODE_REFUSED_MESSAGE } from 'src/domains/auth/password-reset.service'
import { ACCOUNT_SENTENCES } from 'src/domains/courier/account-upkeep'
import { CourierEntity } from 'src/domains/courier/entities/courier.entity'
import { ERASED_COURIER_VALUES } from 'src/domains/privacy/former-people'
import * as errors from 'src/errors'
import { codeForSentence } from 'src/localization/error-sentences'
import { PasswordResetCourierRestApiService } from 'src/rest-api/auth/courier/password-reset.courier.rest-api.service'
import { CourierAdminRestApiService } from 'src/rest-api/courier/admin/courier.admin.rest-api.service'
import { CourierAccountService } from 'src/services/courier-account/courier-account.service'
import { PrismaService } from 'src/services/prisma/prisma.service'
import { freshDatabase, waitForLockWaiter } from '../test-database.spec'
import { CourierLoginRepository } from './courier-login.repository'
import { addRider, addRiderLogin, addUser, daysAgo, NOW } from '../test-rows.spec'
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

// Builds the real CourierAccountService, CourierAdminRestApiService and PasswordResetCourierRestApiService
// over the real Postgres repositories, with non-DB side effects stubbed.
function buildAccountService(prisma: PrismaService) {
  const accounts = new CourierAccountRepository(prisma)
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
  // Real AuthDomainService so refuseIfDeactivated queries Postgres and throws AccountDeactivatedException (401).
  const authDomainService = new AuthDomainService(
    userDomainService as any,
    courierDomainService as any,
    {} as any,
    passwordService as any,
    {
      refreshTokenEnd: (now: Date) => new Date(now.getTime() + 30 * 24 * 3600 * 1000),
      createEmailAuthSession: jest.fn().mockResolvedValue({
        accessToken: 'fresh-access',
        refreshToken: 'fresh-refresh',
      }),
    } as any,
    {} as any,
    undefined,
    new CourierLoginRepository(prisma)
  )
  const courierCutOffService = { cutOff: jest.fn().mockResolvedValue(undefined) }
  const courierDeviceRepository = {
    findTokensForCourier: jest.fn().mockResolvedValue([]),
    deleteByTokens: jest.fn().mockResolvedValue(0),
    deleteAllForCourier: jest.fn().mockResolvedValue(0),
  }
  const websocketDispatcher = {
    disconnectUser: jest.fn().mockResolvedValue(undefined),
    disconnectOtherLogins: jest.fn().mockResolvedValue(undefined),
  }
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
    authDomainService,
    courierCutOffService as any,
    { handleCourierStatusChanged: jest.fn().mockResolvedValue(undefined) } as any,
    courierDeviceRepository as any,
    websocketDispatcher as any,
    cacheService as any,
    mailService as any,
    configDomainService as any,
    prisma,
    { afterChange: jest.fn().mockResolvedValue(undefined) } as any
  )

  const courierAdminService = new CourierAdminRestApiService(
    userDomainService as any,
    passwordService as any,
    courierRepository,
    courierCutOffService as any,
    accounts
  )

  const passwordResetService = {
    isAvailable: jest.fn().mockReturnValue(true),
    sendCodeIfRider: jest.fn().mockResolvedValue(undefined),
    claimCode: jest.fn(),
  }
  const courierResetService = new PasswordResetCourierRestApiService(
    passwordResetService as any,
    passwordService as any,
    authDomainService,
    courierCutOffService as any,
    accounts
  )

  return {
    service,
    accounts,
    courierRepository,
    authDomainService,
    courierCutOffService,
    courierAdminService,
    courierResetService,
    passwordResetService,
    cacheService,
    mailService,
  }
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

  // Reworked for row 323: both admin edits, deactivations and the rider's own password change lock the person (Courier)
  // first and the login (User) second. If changeOwnPassword writes User before lockForEdit, the rider holds User while
  // blocking on Courier and the admin edit / deactivation holds Courier while blocking on User -> Postgres deadlock 40P01.
  describe('clause (5) & row 323 (h): person-first locking avoids deadlocks with the rider changing their own password', () => {
    test('an admin edit changing BOTH phone and email crossing the rider changing their own password: no deadlock, email change ends the sign in and undoes the password change (spec 0117 AC-12)', async () => {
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
        phoneNumber: '+306900000001',
      })

      const login = await addRiderLogin(prisma, { courierId: rider.id })
      const { service, accounts } = buildAccountService(prisma)
      const adminHoldsCourierLock = deferred()
      const releaseAdmin = deferred()

      // Pause ONLY Tx A (the admin edit) right after lockForEdit acquires Courier FOR NO KEY UPDATE, before it writes User.
      const realLock = accounts.lockForEdit.bind(accounts)
      let pausedAdmin = false
      jest.spyOn(accounts, 'lockForEdit').mockImplementation(async (courierId, tx) => {
        if (!pausedAdmin) {
          pausedAdmin = true
          const stored = await realLock(courierId, tx)
          adminHoldsCourierLock.resolve()
          await releaseAdmin.promise
          return stored
        }
        return realLock(courierId, tx)
      })

      const adminEdit = service.editByAdmin(
        rider.id,
        { email: 'nikos.new@coop.gr', phoneNumber: '+306911111111' },
        admin.id
      )

      await adminHoldsCourierLock.promise

      // Start Tx B (rider password change) while Tx A holds Courier.
      // With person-first order, Tx B blocks on Courier before touching User.
      // Once Tx A commits, the new login email deleted every CourierLogin row, so Tx B is signed out cleanly (no 40P01 deadlock).
      const riderEntity = new CourierEntity(rider as any)
      let riderFinished = false
      const riderPasswordChange = service
        .changeOwnPassword(
          riderEntity,
          {
            currentPassword: 'current-password',
            newPassword: 'brand-new-password',
          },
          login.id
        )
        .finally(() => {
          riderFinished = true
        })

      try {
        await waitForLockWaiter(prisma, () => riderFinished)
        expect(riderFinished).toBe(false)
      } finally {
        releaseAdmin.resolve()
      }

      await adminEdit
      let caught: unknown
      try {
        await riderPasswordChange
      } catch (err) {
        caught = err
      }

      expect(caught).toBeInstanceOf(errors.SignedOutException)
      expect((caught as errors.SignedOutException).getStatus()).toBe(401)
      expect((caught as errors.SignedOutException).code).toBe(errors.ErrorCode.SIGNED_OUT)

      // Admin's email and phone edit committed; rider's password change was rolled back and all logins are gone.
      const storedUser = await prisma.user.findUniqueOrThrow({ where: { id: user.id } })
      expect(storedUser.email).toBe('nikos.new@coop.gr')
      expect(storedUser.password).toBe('hash:current-password')

      const storedCourier = await prisma.courier.findUniqueOrThrow({ where: { id: rider.id } })
      expect(storedCourier.phoneNumber).toBe('+306911111111')
      expect(await prisma.courierLogin.count({ where: { courierId: rider.id } })).toBe(0)

      const history = await prisma.courierAccountChange.findMany({
        where: { courierId: rider.id },
        orderBy: [{ kind: 'asc' }, { field: 'asc' }],
      })
      expect(history.map((row) => ({ kind: row.kind, field: row.field }))).toEqual([
        { kind: EnumCourierAccountChangeKind.FIELD_EDITED, field: 'email' },
        { kind: EnumCourierAccountChangeKind.FIELD_EDITED, field: 'phoneNumber' },
      ])
    })

    test('a deactivation crossing the rider changing their own password causes no 40P01 deadlock and refuses the password change with 401 ACCOUNT_DEACTIVATED', async () => {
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

      const login = await addRiderLogin(prisma, { courierId: rider.id })
      const { service, accounts } = buildAccountService(prisma)
      const deactivateHoldsCourierLock = deferred()
      const releaseDeactivate = deferred()

      // Pause the real CourierAccountRepository.deactivate transaction right after its FOR UPDATE lock on Courier
      // (when it calls tx.user.findUnique) and before it updates User.
      const realTx = prisma.$transaction.bind(prisma)
      let pausedDeactivate = false
      const txSpy = jest.spyOn(prisma, '$transaction').mockImplementation(((arg: unknown, opts?: unknown) => {
        if (!pausedDeactivate && typeof arg === 'function') {
          pausedDeactivate = true
          return realTx(async (tx: Prisma.TransactionClient) => {
            const realFindUser = tx.user.findUnique.bind(tx.user)
            const wrappedTx = Object.assign(Object.create(Object.getPrototypeOf(tx)), tx, {
              user: Object.assign(Object.create(Object.getPrototypeOf(tx.user)), tx.user, {
                findUnique: async (args: Prisma.UserFindUniqueArgs) => {
                  const res = await realFindUser(args)
                  deactivateHoldsCourierLock.resolve()
                  await releaseDeactivate.promise
                  return res
                },
              }),
            })
            return (arg as (client: Prisma.TransactionClient) => Promise<unknown>)(wrappedTx)
          }, opts as any)
        }
        return (realTx as any)(arg, opts)
      }) as any)

      const deactivatePromise = accounts.deactivate(rider.id, admin.id, 'Left the co-op', NOW).finally(() => {
        txSpy.mockRestore()
      })

      await deactivateHoldsCourierLock.promise

      const riderEntity = new CourierEntity(rider as any)
      let riderFinished = false
      const riderPasswordChange = service
        .changeOwnPassword(riderEntity, {
          currentPassword: 'current-password',
          newPassword: 'brand-new-password',
        }, login.id)
        .finally(() => {
          riderFinished = true
        })

      try {
        await waitForLockWaiter(prisma, () => riderFinished)
        expect(riderFinished).toBe(false)
      } finally {
        releaseDeactivate.resolve()
      }

      const deactivateOutcome = await deactivatePromise
      expect(deactivateOutcome.outcome).toBe('DONE')

      let caught: unknown
      try {
        await riderPasswordChange
      } catch (err) {
        caught = err
      }

      // No Postgres 40P01 deadlock: refused cleanly with 401 ACCOUNT_DEACTIVATED.
      expect(caught).toBeInstanceOf(errors.AccountDeactivatedException)
      expect((caught as errors.AccountDeactivatedException).getStatus()).toBe(401)
      expect((caught as errors.AccountDeactivatedException).code).toBe(errors.ErrorCode.ACCOUNT_DEACTIVATED)

      const storedUser = await prisma.user.findUniqueOrThrow({ where: { id: user.id } })
      expect(storedUser.password).toBe('hash:current-password')
      const passwordRows = await prisma.courierAccountChange.count({
        where: { courierId: rider.id, kind: EnumCourierAccountChangeKind.PASSWORD_CHANGED },
      })
      expect(passwordRows).toBe(0)
    })
  })

  describe('row 323 (d): admin new password for a rider whose login was erased in between', () => {
    test('login erased between read and write answers 404 "This rider has no login.", saves nothing, no cut off and no log', async () => {
      const { prisma } = database
      const admin = await addUser(prisma, { role: [EnumUserRole.ADMIN], email: 'admin@coop.gr' })
      const user = await addUser(prisma, {
        role: [EnumUserRole.COURIER],
        email: 'nikos@coop.gr',
        password: 'hash:old-password',
      })
      const rider = await addRider(prisma, {
        userId: user.id,
        firstName: 'Nikos',
        lastName: 'Rider',
        deactivatedAt: daysAgo(5),
      })

      const { courierAdminService, accounts, courierCutOffService } = buildAccountService(prisma)
      const logged: string[] = []
      jest.spyOn((courierAdminService as any).logger as Logger, 'log').mockImplementation((m) => void logged.push(String(m)))

      // Land the REAL requested erase of the rider's login right before accounts.setPassword runs.
      const realSet = accounts.setPassword.bind(accounts)
      jest.spyOn(accounts, 'setPassword').mockImplementation(async (courierId, userId, pw, changedAt, opts) => {
        const res = await new DataSubjectRepository(prisma).eraseRiderNow(rider.id, NOW)
        expect(typeof res).toBe('object')
        return realSet(courierId, userId, pw, changedAt, opts)
      })

      let caught: unknown
      try {
        await courierAdminService.rotatePassword(rider.id, 'newPassword123', admin.id)
      } catch (err) {
        caught = err
      }

      expect(caught).toBeInstanceOf(errors.NotFoundException)
      expect((caught as errors.NotFoundException).getStatus()).toBe(404)
      expect((caught as errors.NotFoundException).message).toBe('This rider has no login.')

      const storedUser = await prisma.user.findUniqueOrThrow({ where: { id: user.id } })
      expect(storedUser.email).toBeNull()
      expect(storedUser.password).toBeNull()
      expect(courierCutOffService.cutOff).not.toHaveBeenCalled()
      expect(logged).toEqual([])
    })

    test('happy path: rider with a login gets the new password saved and is cut off', async () => {
      const { prisma } = database
      const admin = await addUser(prisma, { role: [EnumUserRole.ADMIN], email: 'admin@coop.gr' })
      const user = await addUser(prisma, {
        role: [EnumUserRole.COURIER],
        email: 'nikos@coop.gr',
        password: 'hash:old-password',
      })
      const rider = await addRider(prisma, {
        userId: user.id,
        firstName: 'Nikos',
        lastName: 'Rider',
        deactivatedAt: daysAgo(5),
      })

      const { courierAdminService, courierCutOffService } = buildAccountService(prisma)

      await courierAdminService.rotatePassword(rider.id, 'newPassword123', admin.id)

      const storedUser = await prisma.user.findUniqueOrThrow({ where: { id: user.id } })
      expect(storedUser.password).toBe('hash:newPassword123')
      expect(courierCutOffService.cutOff).toHaveBeenCalledTimes(1)
    })
  })

  describe("row 323 (e): rider's reset by emailed code when deactivated in between", () => {
    test('deactivated between claim and save answers 400 RESET_CODE_REFUSED, password unchanged, no cut off, no history and no session', async () => {
      const { prisma } = database
      const admin = await addUser(prisma, { role: [EnumUserRole.ADMIN], email: 'admin@coop.gr' })
      const user = await addUser(prisma, {
        role: [EnumUserRole.COURIER],
        email: 'nikos@coop.gr',
        password: 'hash:old-password',
      })
      const rider = await addRider(prisma, {
        userId: user.id,
        firstName: 'Nikos',
        lastName: 'Rider',
      })

      const { courierResetService, passwordResetService, accounts, courierCutOffService, authDomainService } =
        buildAccountService(prisma)
      const sessionSpy = jest.spyOn(authDomainService, 'sessionForRiderLogin')
      const logged: string[] = []
      jest.spyOn((courierResetService as any).logger as Logger, 'log').mockImplementation((m) => void logged.push(String(m)))

      passwordResetService.claimCode.mockResolvedValue({
        user,
        courier: new CourierEntity(rider as any),
      })

      // Land a REAL deactivation between claimCode and accounts.setPassword.
      const realSet = accounts.setPassword.bind(accounts)
      jest.spyOn(accounts, 'setPassword').mockImplementation(async (courierId, userId, pw, changedAt, opts) => {
        const res = await accounts.deactivate(rider.id, admin.id, 'Left the co-op', NOW)
        expect(res.outcome).toBe('DONE')
        return realSet(courierId, userId, pw, changedAt, opts)
      })

      let caught: unknown
      try {
        await courierResetService.resetPassword('nikos@coop.gr', '123456', 'brandNewPassword123')
      } catch (err) {
        caught = err
      }

      expect(caught).toBeInstanceOf(BadRequestException)
      expect((caught as BadRequestException).getStatus()).toBe(400)
      expect((caught as BadRequestException).message).toBe(RESET_CODE_REFUSED_MESSAGE)
      expect(codeForSentence((caught as BadRequestException).message)).toBe('RESET_CODE_REFUSED')

      const storedUser = await prisma.user.findUniqueOrThrow({ where: { id: user.id } })
      expect(storedUser.password).toBe('hash:old-password')
      expect(courierCutOffService.cutOff).not.toHaveBeenCalled()
      expect(sessionSpy).not.toHaveBeenCalled()
      expect(logged).toEqual([])
      expect(
        await prisma.courierAccountChange.count({
          where: { courierId: rider.id, kind: EnumCourierAccountChangeKind.PASSWORD_CHANGED },
        })
      ).toBe(0)
    })

    test('happy path: active rider resets password, gets cut off, history recorded and session returned', async () => {
      const { prisma } = database
      const user = await addUser(prisma, {
        role: [EnumUserRole.COURIER],
        email: 'nikos@coop.gr',
        password: 'hash:old-password',
      })
      const rider = await addRider(prisma, {
        userId: user.id,
        firstName: 'Nikos',
        lastName: 'Rider',
      })

      const { courierResetService, passwordResetService, courierCutOffService } = buildAccountService(prisma)
      passwordResetService.claimCode.mockResolvedValue({
        user,
        courier: new CourierEntity(rider as any),
      })

      const result = await courierResetService.resetPassword('nikos@coop.gr', '123456', 'brandNewPassword123')

      expect(result.session?.accessToken).toBe('fresh-access')
      const storedUser = await prisma.user.findUniqueOrThrow({ where: { id: user.id } })
      expect(storedUser.password).toBe('hash:brandNewPassword123')
      expect(courierCutOffService.cutOff).toHaveBeenCalledTimes(1)
      expect(
        await prisma.courierAccountChange.count({
          where: { courierId: rider.id, kind: EnumCourierAccountChangeKind.PASSWORD_CHANGED },
        })
      ).toBe(1)
    })
  })

  describe("row 323 (f): rider's own password change when deactivated or changed by an admin in between", () => {
    test('deactivated in between gives 401 ACCOUNT_DEACTIVATED, password unchanged and no PASSWORD_CHANGED row', async () => {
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

      const login = await addRiderLogin(prisma, { courierId: rider.id })
      const { service, accounts } = buildAccountService(prisma)
      const realLock = accounts.lockForEdit.bind(accounts)
      jest.spyOn(accounts, 'lockForEdit').mockImplementation(async (courierId, tx) => {
        const res = await accounts.deactivate(rider.id, admin.id, 'Left the co-op', NOW)
        expect(res.outcome).toBe('DONE')
        return realLock(courierId, tx)
      })

      let caught: unknown
      try {
        await service.changeOwnPassword(new CourierEntity(rider as any), {
          currentPassword: 'current-password',
          newPassword: 'rider-new-password',
        }, login.id)
      } catch (err) {
        caught = err
      }

      expect(caught).toBeInstanceOf(errors.AccountDeactivatedException)
      expect((caught as errors.AccountDeactivatedException).getStatus()).toBe(401)
      expect((caught as errors.AccountDeactivatedException).code).toBe(errors.ErrorCode.ACCOUNT_DEACTIVATED)

      const storedUser = await prisma.user.findUniqueOrThrow({ where: { id: user.id } })
      expect(storedUser.password).toBe('hash:current-password')
      expect(
        await prisma.courierAccountChange.count({
          where: { courierId: rider.id, kind: EnumCourierAccountChangeKind.PASSWORD_CHANGED },
        })
      ).toBe(0)
    })

    test("admin sets a new password in between: answers 400 wrong current password, admin's password stands and no PASSWORD_CHANGED row", async () => {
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

      const login = await addRiderLogin(prisma, { courierId: rider.id })
      const { service, accounts, courierAdminService } = buildAccountService(prisma)
      const realLock = accounts.lockForEdit.bind(accounts)
      let adminRan = false
      jest.spyOn(accounts, 'lockForEdit').mockImplementation(async (courierId, tx) => {
        if (!adminRan) {
          adminRan = true
          // Real admin password rotation lands after the rider's initial check and before the rider's lock.
          await courierAdminService.rotatePassword(rider.id, 'admin-new-password', admin.id)
        }
        return realLock(courierId, tx)
      })

      let caught: unknown
      try {
        await service.changeOwnPassword(new CourierEntity(rider as any), {
          currentPassword: 'current-password',
          newPassword: 'rider-new-password',
        }, login.id)
      } catch (err) {
        caught = err
      }

      expect(caught).toBeInstanceOf(BadRequestException)
      expect((caught as BadRequestException).getStatus()).toBe(400)
      expect((caught as BadRequestException).message).toBe(ACCOUNT_SENTENCES.wrongCurrentPassword)

      const storedUser = await prisma.user.findUniqueOrThrow({ where: { id: user.id } })
      expect(storedUser.password).toBe('hash:admin-new-password')
      expect(
        await prisma.courierAccountChange.count({
          where: { courierId: rider.id, kind: EnumCourierAccountChangeKind.PASSWORD_CHANGED },
        })
      ).toBe(0)
    })
  })

  describe("row 323 (g): rider's own emergency contact when deactivated in between", () => {
    test('deactivated in between answers 401 ACCOUNT_DEACTIVATED and leaves emergency contact null', async () => {
      const { prisma } = database
      const admin = await addUser(prisma, { role: [EnumUserRole.ADMIN], email: 'admin@coop.gr' })
      const user = await addUser(prisma, { role: [EnumUserRole.COURIER], email: 'nikos@coop.gr' })
      const rider = await addRider(prisma, {
        userId: user.id,
        firstName: 'Nikos',
        lastName: 'Rider',
        emergencyContactName: 'Old Contact',
        emergencyContactPhone: '+306911111111',
      })

      const { service, accounts } = buildAccountService(prisma)
      // Rider was active when authenticated; deactivation commits before setOwnEmergencyContact writes.
      const res = await accounts.deactivate(rider.id, admin.id, 'Left the co-op', NOW)
      expect(res.outcome).toBe('DONE')

      let caught: unknown
      try {
        await service.setOwnEmergencyContact(new CourierEntity(rider as any), 'Maria Rider', '+306922222222')
      } catch (err) {
        caught = err
      }

      expect(caught).toBeInstanceOf(errors.AccountDeactivatedException)
      expect((caught as errors.AccountDeactivatedException).getStatus()).toBe(401)
      expect((caught as errors.AccountDeactivatedException).code).toBe(errors.ErrorCode.ACCOUNT_DEACTIVATED)

      const stored = await prisma.courier.findUniqueOrThrow({ where: { id: rider.id } })
      expect(stored.emergencyContactName).toBeNull()
      expect(stored.emergencyContactPhone).toBeNull()
    })

    test("an active rider's emergency contact is saved in Postgres", async () => {
      const { prisma } = database
      const user = await addUser(prisma, { role: [EnumUserRole.COURIER], email: 'nikos@coop.gr' })
      const rider = await addRider(prisma, {
        userId: user.id,
        firstName: 'Nikos',
        lastName: 'Rider',
      })

      const { service } = buildAccountService(prisma)
      await service.setOwnEmergencyContact(new CourierEntity(rider as any), '  Maria Rider ', ' +30 692 222 2222 ')

      const stored = await prisma.courier.findUniqueOrThrow({ where: { id: rider.id } })
      expect(stored.emergencyContactName).toBe('Maria Rider')
      expect(stored.emergencyContactPhone).toBe('+306922222222')
    })
  })

  describe("row 323 (j): rider's reset by emailed code when an admin changed their email after the code was claimed", () => {
    test('email changed between claim and save answers 400 RESET_CODE_REFUSED, password unchanged, no cut off, no history and no session', async () => {
      const { prisma } = database
      const admin = await addUser(prisma, { role: [EnumUserRole.ADMIN], email: 'admin@coop.gr' })
      const user = await addUser(prisma, {
        role: [EnumUserRole.COURIER],
        email: 'old.mailbox@coop.gr',
        password: 'hash:old-password',
      })
      const rider = await addRider(prisma, {
        userId: user.id,
        firstName: 'Nikos',
        lastName: 'Rider',
      })

      const { service, courierResetService, passwordResetService, accounts, courierCutOffService, authDomainService } =
        buildAccountService(prisma)
      const sessionSpy = jest.spyOn(authDomainService, 'sessionForRiderLogin')
      const logged: string[] = []
      jest.spyOn((courierResetService as any).logger as Logger, 'log').mockImplementation((m) => void logged.push(String(m)))

      // Code was claimed for the old mailbox.
      passwordResetService.claimCode.mockResolvedValue({
        user,
        courier: new CourierEntity(rider as any),
      })

      // Between claimCode and setPassword, an admin saves ANOTHER email for the same login.
      const realSet = accounts.setPassword.bind(accounts)
      jest.spyOn(accounts, 'setPassword').mockImplementation(async (courierId, userId, pw, changedAt, opts) => {
        await service.editByAdmin(rider.id, { email: 'new.mailbox@coop.gr' }, admin.id)
        return realSet(courierId, userId, pw, changedAt, opts)
      })

      let caught: unknown
      try {
        await courierResetService.resetPassword('old.mailbox@coop.gr', '123456', 'brandNewPassword123')
      } catch (err) {
        caught = err
      }

      expect(caught).toBeInstanceOf(BadRequestException)
      expect((caught as BadRequestException).getStatus()).toBe(400)
      expect((caught as BadRequestException).message).toBe(RESET_CODE_REFUSED_MESSAGE)
      expect(codeForSentence((caught as BadRequestException).message)).toBe('RESET_CODE_REFUSED')

      const storedUser = await prisma.user.findUniqueOrThrow({ where: { id: user.id } })
      expect(storedUser.email).toBe('new.mailbox@coop.gr')
      expect(storedUser.password).toBe('hash:old-password')
      expect(courierCutOffService.cutOff).not.toHaveBeenCalled()
      expect(sessionSpy).not.toHaveBeenCalled()
      expect(logged).toEqual([])
      expect(
        await prisma.courierAccountChange.count({
          where: { courierId: rider.id, kind: EnumCourierAccountChangeKind.PASSWORD_CHANGED },
        })
      ).toBe(0)
    })

    test("an admin's own new password for that rider (no onlyIfEmail) is still saved after their email changed", async () => {
      const { prisma } = database
      const admin = await addUser(prisma, { role: [EnumUserRole.ADMIN], email: 'admin@coop.gr' })
      const user = await addUser(prisma, {
        role: [EnumUserRole.COURIER],
        email: 'old.mailbox@coop.gr',
        password: 'hash:old-password',
      })
      const rider = await addRider(prisma, {
        userId: user.id,
        firstName: 'Nikos',
        lastName: 'Rider',
      })

      const { service, courierAdminService, accounts, courierCutOffService } = buildAccountService(prisma)

      // Even if another admin changes the email between rotatePassword's read and setPassword,
      // rotatePassword passes no onlyIfEmail so the admin's new password is still saved.
      const realSet = accounts.setPassword.bind(accounts)
      jest.spyOn(accounts, 'setPassword').mockImplementation(async (courierId, userId, pw, changedAt, opts) => {
        await service.editByAdmin(rider.id, { email: 'new.mailbox@coop.gr' }, admin.id)
        return realSet(courierId, userId, pw, changedAt, opts)
      })

      await courierAdminService.rotatePassword(rider.id, 'adminNewPassword123', admin.id)

      const storedUser = await prisma.user.findUniqueOrThrow({ where: { id: user.id } })
      expect(storedUser.email).toBe('new.mailbox@coop.gr')
      expect(storedUser.password).toBe('hash:adminNewPassword123')
      expect(courierCutOffService.cutOff).toHaveBeenCalledTimes(1)
    })
  })
})

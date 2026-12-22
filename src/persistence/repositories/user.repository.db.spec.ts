import { BadRequestException, ConflictException, Logger } from '@nestjs/common'
import { EnumErasedRecordType, EnumUserRole, Prisma } from '@prisma/types'
import { hashApiKey } from 'src/domains/auth/api-key'
import { RESET_CODE_REFUSED_MESSAGE } from 'src/domains/auth/password-reset.service'
import { LocationDomainService } from 'src/domains/location/location.domain.service'
import { PartnerDomainService } from 'src/domains/partner/partner.domain.service'
import { RESTAURANT_ERASED_SENTENCE, RESTAURANT_NEEDS_EMAIL_SENTENCE } from 'src/domains/partner/partner-availability'
import { UserDomainService } from 'src/domains/user/user.domain.service'
import { codeForSentence } from 'src/localization/error-sentences'
import { PasswordResetPartnerRestApiService } from 'src/rest-api/auth/partner/password-reset.partner.rest-api.service'
import { PartnerAdminRestApiService } from 'src/rest-api/partner/admin/partner.admin.rest-api.service'
import { PartnerWebhookAdminService } from 'src/rest-api/partner/admin/partner-webhook.admin.service'
import { PrismaService } from 'src/services/prisma/prisma.service'
import { freshDatabase } from '../test-database.spec'
import { addDataRequest, addLocation, addRestaurant, addUser, daysAgo, NOW } from '../test-rows.spec'
import { DataSubjectRepository } from './data-subject.repository'
import { FormerPeopleErasureRepository } from './former-people-erasure.repository'
import { LocationRepository } from './location.repository'
import { PartnerRepository } from './partner.repository'
import { UserRepository } from './user.repository'

// Scope row 323 (spec 0078, AC-19; spec 0080):
// - (a) New API key and an admin's new password for a restaurant refuse when the last erase (409 RESTAURANT_ERASED)
//   or an erase at request (400 RESTAURANT_NEEDS_EMAIL) lands between check and write, or is still open when the write
//   starts (waits on the Partner row lock, then refuses), saving nothing, returning no key, and logging nothing.
// - (b) A key and a password made on purpose AFTER an erase at request (no email, personalErasedAt null) are saved,
//   and the key's hash finds the login.
// - (c) A restaurant's own reset by emailed code refuses with 400 RESET_CODE_REFUSED when its login was erased in
//   between, leaving password null and logging nothing.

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
    if (hasFinished()) throw new Error('Expected the write to wait for the open erase lock')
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

// A disabled restaurant with a waiting erasure record, ready for both eraseRestaurantNow and eraseRestaurant.
async function seedErasableRestaurant(prisma: PrismaService, existingApiKeyHash: string | null = null) {
  const user = await addUser(prisma, {
    role: [EnumUserRole.PARTNER],
    email: 'taverna@volos.gr',
    password: 'hash:old-password',
    apiKeyHash: existingApiKeyHash,
    apiKeyCreatedAt: existingApiKeyHash ? daysAgo(20) : null,
  })
  const pickup = await addLocation(prisma, {
    street: 'Iasonos',
    houseNumber: '12',
    city: 'Volos',
    state: 'Magnesia',
    zipCode: '38221',
    latitude: 39.362,
    longitude: 22.944,
    formattedAddress: 'Iasonos 12, Volos',
  })
  const partner = await addRestaurant(prisma, {
    name: 'Taverna Volos',
    phoneNumber: '+302421000000',
    userId: user.id,
    pickupLocationId: pickup.id,
    disabledAt: daysAgo(10),
    personalErasedAt: null,
  })
  // AC-19: only a restaurant with a waiting erasure record is erased by the nightly job.
  const request = await addDataRequest(prisma, { subjectKind: 'RESTAURANT', partnerId: partner.id })
  await prisma.erasedRecord.create({
    data: {
      requestId: request.id,
      recordType: EnumErasedRecordType.PARTNER,
      recordId: partner.id,
      erasedAt: null,
    },
  })
  return { partner, pickup, user }
}

// Builds the real partner admin and password reset services over the real Postgres repositories.
function buildPartnerServices(prisma: PrismaService) {
  const userRepository = new UserRepository(prisma)
  const userDomainService = new UserDomainService(userRepository)
  const partnerRepository = new PartnerRepository(prisma)
  const partnerDomainService = new PartnerDomainService(partnerRepository)
  const locationDomainService = new LocationDomainService(new LocationRepository(prisma))
  const passwordService = {
    hash: jest.fn().mockImplementation(async (plain: string) => `hash:${plain}`),
  }
  const webhookAdminService = new PartnerWebhookAdminService({} as any, {} as any, { isUsable: () => false } as any, {} as any)

  const partnerAdminService = new PartnerAdminRestApiService(
    partnerDomainService,
    locationDomainService,
    userDomainService,
    passwordService as any,
    webhookAdminService
  )

  const passwordResetService = {
    isAvailable: jest.fn().mockReturnValue(true),
    sendCodeIfRestaurant: jest.fn().mockResolvedValue(undefined),
    claimRestaurantCode: jest.fn(),
  }
  const partnerResetService = new PasswordResetPartnerRestApiService(
    passwordResetService as any,
    passwordService as any,
    userDomainService
  )

  return {
    userRepository,
    userDomainService,
    partnerAdminService,
    partnerResetService,
    passwordResetService,
  }
}

// Holds the REAL FormerPeopleErasureRepository.eraseRestaurant transaction open right before commit,
// so a concurrent write can block on its FOR UPDATE Partner lock deterministically.
function startOpenLastErase(prisma: PrismaService, partnerId: string) {
  const eraseHoldsLock = deferred()
  const releaseErase = deferred()
  const realTx = prisma.$transaction.bind(prisma)
  let intercepted = false

  const spy = jest.spyOn(prisma, '$transaction').mockImplementation(((arg: unknown, opts?: unknown) => {
    if (!intercepted && typeof arg === 'function') {
      intercepted = true
      return realTx(async (tx: Prisma.TransactionClient) => {
        const realUpdateMany = tx.erasedRecord.updateMany.bind(tx.erasedRecord)
        // markErased runs at the very end of eraseRestaurant, while the FOR UPDATE lock on Partner is still held.
        const wrappedTx = Object.assign(Object.create(Object.getPrototypeOf(tx)), tx, {
          erasedRecord: Object.assign(Object.create(Object.getPrototypeOf(tx.erasedRecord)), tx.erasedRecord, {
            updateMany: async (args: Prisma.ErasedRecordUpdateManyArgs) => {
              const res = await realUpdateMany(args)
              eraseHoldsLock.resolve()
              await releaseErase.promise
              return res
            },
          }),
        })
        return (arg as (client: Prisma.TransactionClient) => Promise<unknown>)(wrappedTx)
      }, opts as any)
    }
    return (realTx as any)(arg, opts)
  }) as any)

  const erasePromise = new FormerPeopleErasureRepository(prisma).eraseRestaurant(partnerId, daysAgo(1), NOW).finally(() => {
    spy.mockRestore()
  })

  return { erasePromise, eraseHoldsLock, releaseErase }
}

describe('UserRepository restaurant login writes on a real Postgres (row 323, spec 0078 AC-19, spec 0080)', () => {
  const database = freshDatabase()

  afterEach(() => {
    jest.restoreAllMocks()
  })

  describe('clause (a): New API key and admin new password refuse when an erase lands in between or is open', () => {
    test('New API key: last erase committed between check and write gives 409 RESTAURANT_ERASED, saves nothing and logs nothing', async () => {
      const { prisma } = database
      const { partner, user } = await seedErasableRestaurant(prisma)
      const { partnerAdminService, userDomainService } = buildPartnerServices(prisma)

      const logged: string[] = []
      jest.spyOn((partnerAdminService as any).logger as Logger, 'log').mockImplementation((m) => void logged.push(String(m)))

      const realReplace = userDomainService.replaceApiKeyHash.bind(userDomainService)
      let erasedBetween = false
      jest.spyOn(userDomainService, 'replaceApiKeyHash').mockImplementation(async (login, hash, createdAt) => {
        erasedBetween = await new FormerPeopleErasureRepository(prisma).eraseRestaurant(partner.id, daysAgo(1), NOW)
        return realReplace(login, hash, createdAt)
      })

      let caught: unknown
      let returned: unknown
      try {
        returned = await partnerAdminService.createApiKey(partner.id, 'admin-1')
      } catch (err) {
        caught = err
      }

      expect(erasedBetween).toBe(true)
      expect(returned).toBeUndefined()
      expect(caught).toBeInstanceOf(ConflictException)
      expect((caught as ConflictException).getStatus()).toBe(409)
      expect((caught as ConflictException).message).toBe(RESTAURANT_ERASED_SENTENCE)
      expect(codeForSentence((caught as ConflictException).message)).toBe('RESTAURANT_ERASED')

      const storedUser = await prisma.user.findUniqueOrThrow({ where: { id: user.id } })
      expect(storedUser.apiKeyHash).toBeNull()
      expect(storedUser.apiKeyCreatedAt).toBeNull()
      expect(storedUser.password).toBeNull()
      expect(logged).toEqual([])
    })

    test('Admin new password: last erase committed between check and write gives 409 RESTAURANT_ERASED, saves nothing, returns no key and logs nothing', async () => {
      const { prisma } = database
      const { partner, user } = await seedErasableRestaurant(prisma, hashApiKey('ock_old_key'))
      const { partnerAdminService, userDomainService } = buildPartnerServices(prisma)

      const logged: string[] = []
      jest.spyOn((partnerAdminService as any).logger as Logger, 'log').mockImplementation((m) => void logged.push(String(m)))

      const realSet = userDomainService.setPasswordAndReplaceApiKey.bind(userDomainService)
      let erasedBetween = false
      jest
        .spyOn(userDomainService, 'setPasswordAndReplaceApiKey')
        .mockImplementation(async (login, pw, changedAt, keyHash) => {
          erasedBetween = await new FormerPeopleErasureRepository(prisma).eraseRestaurant(partner.id, daysAgo(1), NOW)
          return realSet(login, pw, changedAt, keyHash)
        })

      let caught: unknown
      let returned: unknown
      try {
        returned = await partnerAdminService.rotatePassword(partner.id, 'newPassword123', 'admin-1')
      } catch (err) {
        caught = err
      }

      expect(erasedBetween).toBe(true)
      expect(returned).toBeUndefined()
      expect(caught).toBeInstanceOf(ConflictException)
      expect((caught as ConflictException).getStatus()).toBe(409)
      expect((caught as ConflictException).message).toBe(RESTAURANT_ERASED_SENTENCE)
      expect(codeForSentence((caught as ConflictException).message)).toBe('RESTAURANT_ERASED')

      const storedUser = await prisma.user.findUniqueOrThrow({ where: { id: user.id } })
      expect(storedUser.password).toBeNull()
      expect(storedUser.apiKeyHash).toBeNull()
      expect(storedUser.apiKeyCreatedAt).toBeNull()
      expect(logged).toEqual([])
    })

    test('New API key: erase at request committed between check and write gives 400 RESTAURANT_NEEDS_EMAIL, saves nothing and logs nothing', async () => {
      const { prisma } = database
      const { partner, user } = await seedErasableRestaurant(prisma)
      const { partnerAdminService, userDomainService } = buildPartnerServices(prisma)

      const logged: string[] = []
      jest.spyOn((partnerAdminService as any).logger as Logger, 'log').mockImplementation((m) => void logged.push(String(m)))

      const realReplace = userDomainService.replaceApiKeyHash.bind(userDomainService)
      jest.spyOn(userDomainService, 'replaceApiKeyHash').mockImplementation(async (login, hash, createdAt) => {
        const res = await new DataSubjectRepository(prisma).eraseRestaurantNow(partner.id, NOW)
        expect(typeof res).toBe('object')
        return realReplace(login, hash, createdAt)
      })

      let caught: unknown
      let returned: unknown
      try {
        returned = await partnerAdminService.createApiKey(partner.id, 'admin-1')
      } catch (err) {
        caught = err
      }

      expect(returned).toBeUndefined()
      expect(caught).toBeInstanceOf(BadRequestException)
      expect((caught as BadRequestException).getStatus()).toBe(400)
      expect((caught as BadRequestException).message).toBe(RESTAURANT_NEEDS_EMAIL_SENTENCE)
      expect(codeForSentence((caught as BadRequestException).message)).toBe('RESTAURANT_NEEDS_EMAIL')

      const storedUser = await prisma.user.findUniqueOrThrow({ where: { id: user.id } })
      expect(storedUser.email).toBeNull()
      expect(storedUser.apiKeyHash).toBeNull()
      expect(storedUser.apiKeyCreatedAt).toBeNull()
      expect(logged).toEqual([])
    })

    test('Admin new password: erase at request committed between check and write gives 400 RESTAURANT_NEEDS_EMAIL, saves nothing, returns no key and logs nothing', async () => {
      const { prisma } = database
      const { partner, user } = await seedErasableRestaurant(prisma, hashApiKey('ock_old_key'))
      const { partnerAdminService, userDomainService } = buildPartnerServices(prisma)

      const logged: string[] = []
      jest.spyOn((partnerAdminService as any).logger as Logger, 'log').mockImplementation((m) => void logged.push(String(m)))

      const realSet = userDomainService.setPasswordAndReplaceApiKey.bind(userDomainService)
      jest
        .spyOn(userDomainService, 'setPasswordAndReplaceApiKey')
        .mockImplementation(async (login, pw, changedAt, keyHash) => {
          const res = await new DataSubjectRepository(prisma).eraseRestaurantNow(partner.id, NOW)
          expect(typeof res).toBe('object')
          return realSet(login, pw, changedAt, keyHash)
        })

      let caught: unknown
      let returned: unknown
      try {
        returned = await partnerAdminService.rotatePassword(partner.id, 'newPassword123', 'admin-1')
      } catch (err) {
        caught = err
      }

      expect(returned).toBeUndefined()
      expect(caught).toBeInstanceOf(BadRequestException)
      expect((caught as BadRequestException).getStatus()).toBe(400)
      expect((caught as BadRequestException).message).toBe(RESTAURANT_NEEDS_EMAIL_SENTENCE)
      expect(codeForSentence((caught as BadRequestException).message)).toBe('RESTAURANT_NEEDS_EMAIL')

      const storedUser = await prisma.user.findUniqueOrThrow({ where: { id: user.id } })
      expect(storedUser.email).toBeNull()
      expect(storedUser.password).toBeNull()
      expect(storedUser.apiKeyHash).toBeNull()
      expect(storedUser.apiKeyCreatedAt).toBeNull()
      expect(logged).toEqual([])
    })

    test.each(['createApiKey', 'rotatePassword'] as const)(
      '%s waits while a real last erase transaction is still open, then refuses with 409 RESTAURANT_ERASED',
      async (action) => {
        const { prisma } = database
        const { partner, user } = await seedErasableRestaurant(prisma, hashApiKey('ock_old_key'))
        const { partnerAdminService, userDomainService } = buildPartnerServices(prisma)

        const logged: string[] = []
        jest.spyOn((partnerAdminService as any).logger as Logger, 'log').mockImplementation((m) => void logged.push(String(m)))

        const writeStarted = deferred()
        const realReplace = userDomainService.replaceApiKeyHash.bind(userDomainService)
        const realSet = userDomainService.setPasswordAndReplaceApiKey.bind(userDomainService)

        // Start the open last erase right after restaurantLoginNotAdmin read the restaurant, before the write begins.
        let openErase!: ReturnType<typeof startOpenLastErase>
        if (action === 'createApiKey') {
          jest.spyOn(userDomainService, 'replaceApiKeyHash').mockImplementation(async (login, hash, createdAt) => {
            openErase = startOpenLastErase(prisma, partner.id)
            await openErase.eraseHoldsLock.promise
            writeStarted.resolve()
            return realReplace(login, hash, createdAt)
          })
        } else {
          jest
            .spyOn(userDomainService, 'setPasswordAndReplaceApiKey')
            .mockImplementation(async (login, pw, changedAt, keyHash) => {
              openErase = startOpenLastErase(prisma, partner.id)
              await openErase.eraseHoldsLock.promise
              writeStarted.resolve()
              return realSet(login, pw, changedAt, keyHash)
            })
        }

        let writeFinished = false
        const writePromise = (
          action === 'createApiKey'
            ? partnerAdminService.createApiKey(partner.id, 'admin-1')
            : partnerAdminService.rotatePassword(partner.id, 'newPassword123', 'admin-1')
        ).finally(() => {
          writeFinished = true
        })

        await writeStarted.promise

        try {
          await waitForLockWaiter(prisma, () => writeFinished)
          expect(writeFinished).toBe(false)
        } finally {
          openErase.releaseErase.resolve()
          expect(await openErase.erasePromise).toBe(true)
        }

        let caught: unknown
        try {
          await writePromise
        } catch (err) {
          caught = err
        }

        expect(caught).toBeInstanceOf(ConflictException)
        expect((caught as ConflictException).getStatus()).toBe(409)
        expect((caught as ConflictException).message).toBe(RESTAURANT_ERASED_SENTENCE)
        expect(codeForSentence((caught as ConflictException).message)).toBe('RESTAURANT_ERASED')

        const storedUser = await prisma.user.findUniqueOrThrow({ where: { id: user.id } })
        expect(storedUser.password).toBeNull()
        expect(storedUser.apiKeyHash).toBeNull()
        expect(logged).toEqual([])
      }
    )

    test.each(['createApiKey', 'rotatePassword'] as const)(
      '%s waits while a real erase at request transaction is still open, then refuses with 400 RESTAURANT_NEEDS_EMAIL',
      async (action) => {
        const { prisma } = database
        const { partner, user } = await seedErasableRestaurant(prisma, hashApiKey('ock_old_key'))
        const { partnerAdminService, userDomainService } = buildPartnerServices(prisma)

        const logged: string[] = []
        jest.spyOn((partnerAdminService as any).logger as Logger, 'log').mockImplementation((m) => void logged.push(String(m)))

        const eraseHoldsLock = deferred()
        const releaseErase = deferred()
        const writeStarted = deferred()
        let eraseTx!: Promise<void>

        const startOpenRequestedErase = () => {
          eraseTx = prisma.$transaction(async (tx) => {
            const res = await new DataSubjectRepository(prisma).eraseRestaurantNow(partner.id, NOW, tx)
            expect(typeof res).toBe('object')
            eraseHoldsLock.resolve()
            await releaseErase.promise
          })
        }

        const realReplace = userDomainService.replaceApiKeyHash.bind(userDomainService)
        const realSet = userDomainService.setPasswordAndReplaceApiKey.bind(userDomainService)
        if (action === 'createApiKey') {
          jest.spyOn(userDomainService, 'replaceApiKeyHash').mockImplementation(async (login, hash, createdAt) => {
            startOpenRequestedErase()
            await eraseHoldsLock.promise
            writeStarted.resolve()
            return realReplace(login, hash, createdAt)
          })
        } else {
          jest
            .spyOn(userDomainService, 'setPasswordAndReplaceApiKey')
            .mockImplementation(async (login, pw, changedAt, keyHash) => {
              startOpenRequestedErase()
              await eraseHoldsLock.promise
              writeStarted.resolve()
              return realSet(login, pw, changedAt, keyHash)
            })
        }

        let writeFinished = false
        const writePromise = (
          action === 'createApiKey'
            ? partnerAdminService.createApiKey(partner.id, 'admin-1')
            : partnerAdminService.rotatePassword(partner.id, 'newPassword123', 'admin-1')
        ).finally(() => {
          writeFinished = true
        })

        await writeStarted.promise

        try {
          await waitForLockWaiter(prisma, () => writeFinished)
          expect(writeFinished).toBe(false)
        } finally {
          releaseErase.resolve()
          await eraseTx
        }

        let caught: unknown
        try {
          await writePromise
        } catch (err) {
          caught = err
        }

        expect(caught).toBeInstanceOf(BadRequestException)
        expect((caught as BadRequestException).getStatus()).toBe(400)
        expect((caught as BadRequestException).message).toBe(RESTAURANT_NEEDS_EMAIL_SENTENCE)
        expect(codeForSentence((caught as BadRequestException).message)).toBe('RESTAURANT_NEEDS_EMAIL')

        const storedUser = await prisma.user.findUniqueOrThrow({ where: { id: user.id } })
        expect(storedUser.password).toBeNull()
        expect(storedUser.apiKeyHash).toBeNull()
        expect(logged).toEqual([])
      }
    )
  })

  describe('clause (b): a key and a password made on purpose AFTER an erase at request work', () => {
    test('after eraseRestaurantNow (no email, personalErasedAt null), createApiKey and rotatePassword save and findByApiKeyHash finds the login', async () => {
      const { prisma } = database
      const { partner, user } = await seedErasableRestaurant(prisma)
      const { partnerAdminService, userRepository } = buildPartnerServices(prisma)

      // Erase at request: clears email, password, apiKeyHash; keeps partner name (personalErasedAt stays null).
      const erased = await new DataSubjectRepository(prisma).eraseRestaurantNow(partner.id, NOW)
      expect(typeof erased).toBe('object')
      const afterErase = await prisma.user.findUniqueOrThrow({ where: { id: user.id } })
      expect(afterErase.email).toBeNull()
      expect(afterErase.password).toBeNull()
      expect(afterErase.apiKeyHash).toBeNull()

      // Admin makes a new API key on purpose while email is already null (hadEmail: false).
      const { apiKey: firstKey } = await partnerAdminService.createApiKey(partner.id, 'admin-1')
      expect(firstKey).toMatch(/^ock_/)

      const foundByFirstKey = await userRepository.findByApiKeyHash(hashApiKey(firstKey))
      expect(foundByFirstKey?.id).toBe(user.id)

      // Admin sets a new password on purpose: saves the password and replaces the API key.
      const secondKey = await partnerAdminService.rotatePassword(partner.id, 'purposefulPassword123', 'admin-1')
      expect(secondKey).toMatch(/^ock_/)
      expect(secondKey).not.toBe(firstKey)

      const storedAfterRotate = await prisma.user.findUniqueOrThrow({ where: { id: user.id } })
      expect(storedAfterRotate.password).toBe('hash:purposefulPassword123')
      expect(await userRepository.findByApiKeyHash(hashApiKey(firstKey))).toBeNull()
      expect((await userRepository.findByApiKeyHash(hashApiKey(secondKey!)))?.id).toBe(user.id)
    })

    test('after eraseRestaurantNow with no API key, rotatePassword saves the password and returns null', async () => {
      const { prisma } = database
      const { partner, user } = await seedErasableRestaurant(prisma)
      const { partnerAdminService } = buildPartnerServices(prisma)

      const erased = await new DataSubjectRepository(prisma).eraseRestaurantNow(partner.id, NOW)
      expect(typeof erased).toBe('object')

      const returnedKey = await partnerAdminService.rotatePassword(partner.id, 'purposefulPassword123', 'admin-1')

      expect(returnedKey).toBeNull()
      const storedUser = await prisma.user.findUniqueOrThrow({ where: { id: user.id } })
      expect(storedUser.password).toBe('hash:purposefulPassword123')
      expect(storedUser.apiKeyHash).toBeNull()
    })
  })

  describe("clause (c): restaurant's own reset by emailed code", () => {
    test('login erased between claim and save gives 400 RESET_CODE_REFUSED, password stays null, and nothing is logged', async () => {
      const { prisma } = database
      const { partner, user } = await seedErasableRestaurant(prisma, hashApiKey('ock_old_key'))
      const { partnerResetService, passwordResetService, userDomainService } = buildPartnerServices(prisma)

      const logged: string[] = []
      jest.spyOn((partnerResetService as any).logger as Logger, 'log').mockImplementation((m) => void logged.push(String(m)))

      passwordResetService.claimRestaurantCode.mockResolvedValue({ user, partnerId: partner.id })

      // Land the REAL requested erase right after claimRestaurantCode and before setPasswordAndRemoveApiKey.
      const realSet = userDomainService.setPasswordAndRemoveApiKey.bind(userDomainService)
      jest.spyOn(userDomainService, 'setPasswordAndRemoveApiKey').mockImplementation(async (login, pw, changedAt) => {
        const res = await new DataSubjectRepository(prisma).eraseRestaurantNow(partner.id, NOW)
        expect(typeof res).toBe('object')
        return realSet(login, pw, changedAt)
      })

      let caught: unknown
      try {
        await partnerResetService.resetPassword('taverna@volos.gr', '123456', 'brandNewPassword123')
      } catch (err) {
        caught = err
      }

      expect(caught).toBeInstanceOf(BadRequestException)
      expect((caught as BadRequestException).getStatus()).toBe(400)
      expect((caught as BadRequestException).message).toBe(RESET_CODE_REFUSED_MESSAGE)
      expect(codeForSentence((caught as BadRequestException).message)).toBe('RESET_CODE_REFUSED')

      const storedUser = await prisma.user.findUniqueOrThrow({ where: { id: user.id } })
      expect(storedUser.email).toBeNull()
      expect(storedUser.password).toBeNull()
      expect(storedUser.apiKeyHash).toBeNull()
      expect(logged).toEqual([])
    })

    test('happy path: unerased restaurant resets password and removes its existing API key', async () => {
      const { prisma } = database
      const { partner, user } = await seedErasableRestaurant(prisma, hashApiKey('ock_old_key'))
      const { partnerResetService, passwordResetService } = buildPartnerServices(prisma)

      passwordResetService.claimRestaurantCode.mockResolvedValue({ user, partnerId: partner.id })

      const result = await partnerResetService.resetPassword('taverna@volos.gr', '123456', 'brandNewPassword123')

      expect(result).toEqual({ apiKeyRemoved: true })
      const storedUser = await prisma.user.findUniqueOrThrow({ where: { id: user.id } })
      expect(storedUser.password).toBe('hash:brandNewPassword123')
      expect(storedUser.apiKeyHash).toBeNull()
      expect(storedUser.apiKeyRemovedByResetAt).toBeInstanceOf(Date)
    })
  })
})

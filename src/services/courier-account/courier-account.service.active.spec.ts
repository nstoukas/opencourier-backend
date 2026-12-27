import { ArgumentsHost, BadRequestException, ConflictException, Logger } from '@nestjs/common'
import { plainToInstance } from 'class-transformer'
import { validate } from 'class-validator'
import { Response } from 'express'
import { describeErrorForLog, errorSummaryForLog } from 'src/utils/errorForLog'
import {
  EnumCourierAccountChangeKind,
  EnumCourierDeliverySetting,
  EnumCourierStatus,
  EnumCourierStatusChangeCause,
  EnumStripeAccountStatus,
  EnumUserRole,
} from '@prisma/types'
import * as errors from 'src/errors'
import { resetKeys } from 'src/domains/auth/password-reset.service'
import { ACCOUNT_SENTENCES, RIDER_DEACTIVATED_SENTENCE } from 'src/domains/courier/account-upkeep'
import { EMERGENCY_PHONE_NOT_INTERNATIONAL_MESSAGE } from 'src/domains/courier/emergency-contact-phone'
import { CourierEntity } from 'src/domains/courier/entities/courier.entity'
import { HttpExceptionFilter } from 'src/filters/HttpExceptions.filter'
import { el } from 'src/localization/el'
import { en } from 'src/localization/en'
import { ERROR_SENTENCE_CODES } from 'src/localization/error-sentences'
import { CourierUpdateAdminInput } from 'src/rest-api/courier/admin/queries/courier-update.admin.input'
import { CourierAccountService } from './courier-account.service'

// Spec 0051 (row 108): rider account upkeep. Written from the spec's acceptance criteria and its cross
// check, not from the code: what an admin's deactivate, reactivate and edit do, what a rider's own password
// change does, and the record each leaves (AC-5).
describe('CourierAccountService (spec 0051: AC-1, AC-3, AC-4, AC-5, AC-8, cross checks 1 to 13)', () => {
  const COURIER_ID = 'courier-volos-1'
  const USER_ID = 'user-volos-1'
  const ADMIN_ID = 'admin-user-1'

  const courierEntity = (overrides: Partial<{ status: EnumCourierStatus; deactivatedAt: Date | null }> = {}) =>
    new CourierEntity({
      id: COURIER_ID,
      node_uri: null,
      firstName: 'Nikos',
      lastName: 'Rider',
      phoneNumber: '+306900000000',
      status: EnumCourierStatus.OFFLINE,
      deliverySetting: EnumCourierDeliverySetting.MANUAL,
      rejectedOffers: [],
      stripeAccountId: null,
      stripeAccountStatus: EnumStripeAccountStatus.PENDING,
      userId: USER_ID,
      createdAt: new Date('2026-01-01T10:00:00Z'),
      updatedAt: new Date('2026-01-01T10:00:00Z'),
      deactivatedAt: null,
      ...overrides,
    })

  // The rider's row as the edit reads it, with the login email.
  const storedRow = (overrides: Record<string, unknown> = {}) => ({
    id: COURIER_ID,
    node_uri: null,
    firstName: 'Nikos',
    lastName: 'Rider',
    phoneNumber: '+306900000000',
    status: EnumCourierStatus.OFFLINE,
    deliverySetting: EnumCourierDeliverySetting.MANUAL,
    stripeAccountId: null,
    stripeAccountStatus: EnumStripeAccountStatus.PENDING,
    deactivatedAt: null,
    deactivatedByUserId: null,
    emergencyContactName: null,
    emergencyContactPhone: null,
    userId: USER_ID,
    // The login's roles are read too: an admin's email is never changed here (row 108 review).
    user: { id: USER_ID, email: 'nikos@coop.gr', role: [EnumUserRole.COURIER] },
    ...overrides,
  })

  const storedUser = (overrides: Record<string, unknown> = {}) => ({
    id: USER_ID,
    email: 'nikos@coop.gr',
    password: 'hash-of-current',
    role: [EnumUserRole.COURIER],
    ...overrides,
  })

  let accounts: {
    deactivate: jest.Mock
    reactivate: jest.Mock
    hasLogin: jest.Mock
    lockForEdit: jest.Mock
    record: jest.Mock
    listFor: jest.Mock
  }
  let courierRepository: { findByPhoneNumber: jest.Mock }
  let courierDomainService: { getByIdOrThrow: jest.Mock; changeStatus: jest.Mock; update: jest.Mock }
  let userDomainService: { findById: jest.Mock; findUserWithEmailIgnoringCase: jest.Mock }
  let passwordService: { compare: jest.Mock; hash: jest.Mock }
  let authDomainService: { sessionForRiderLogin: jest.Mock; riderLoginEnd: jest.Mock; refuseIfDeactivated: jest.Mock }
  let courierCutOffService: { cutOff: jest.Mock }
  let deliveryEventService: { handleCourierStatusChanged: jest.Mock }
  let courierDeviceRepository: { findTokensForCourier: jest.Mock; deleteByTokens: jest.Mock; deleteAllForCourier: jest.Mock }
  let websocketDispatcher: { disconnectUser: jest.Mock; disconnectOtherLogins: jest.Mock }
  let cacheService: { get: jest.Mock; increment: jest.Mock; delete: jest.Mock }
  let mailService: { isConfigured: jest.Mock; send: jest.Mock }
  let configDomainService: { instanceConfig: { getDetails: jest.Mock } }
  let courierStatusNoticeService: { afterChange: jest.Mock }
  let tx: {
    courier: { update: jest.Mock }
    user: { update: jest.Mock; updateMany: jest.Mock }
    courierLogin: { updateMany: jest.Mock; deleteMany: jest.Mock }
  }
  let prisma: {
    $transaction: jest.Mock
    courier: { findUnique: jest.Mock; update: jest.Mock; updateMany: jest.Mock }
    user?: { findUnique: jest.Mock }
  }
  let service: CourierAccountService
  let order: string[]
  let logged: string[]

  // Every FIELD_EDITED (or other) row handed to the record, across calls.
  const recordedRows = () => accounts.record.mock.calls.flatMap((call) => call[0] as Array<Record<string, unknown>>)

  beforeEach(() => {
    order = []
    logged = []
    const noting = (name: string, result: unknown = undefined) =>
      jest.fn().mockImplementation(async () => {
        order.push(name)
        return result
      })

    accounts = {
      deactivate: noting('accounts.deactivate', { outcome: 'DONE', userId: USER_ID, droppedBookings: 2 }),
      reactivate: noting('accounts.reactivate', { outcome: 'DONE', userId: USER_ID }),
      // Spec 0078 (AC-18): true while the rider's login is kept.
      hasLogin: jest.fn().mockResolvedValue(true),
      // Row 302: mirrors the row findUnique just returned unless a test overrides lockForEdit to simulate a race.
      lockForEdit: jest.fn().mockImplementation(async () => {
        const lastRead = prisma.courier.findUnique.mock.results.at(-1)?.value
        const row = (await lastRead) ?? storedRow()
        return {
          deactivatedAt: row.deactivatedAt ?? null,
          personalErasedAt: row.personalErasedAt ?? null,
          firstName: row.firstName,
          lastName: row.lastName,
          phoneNumber: row.phoneNumber,
          emergencyContactName: row.emergencyContactName,
          emergencyContactPhone: row.emergencyContactPhone,
          deliverySetting: row.deliverySetting,
          email: row.user.email,
        }
      }),
      record: noting('accounts.record'),
      listFor: jest.fn().mockResolvedValue([]),
    }
    courierRepository = { findByPhoneNumber: jest.fn().mockResolvedValue(null) }
    courierDomainService = {
      getByIdOrThrow: jest.fn().mockResolvedValue(courierEntity()),
      changeStatus: noting('changeStatus', { changed: true, fromStatus: EnumCourierStatus.ONLINE }),
      update: noting('courierDomainService.update'),
    }
    userDomainService = {
      findById: jest.fn().mockResolvedValue(storedUser()),
      findUserWithEmailIgnoringCase: jest.fn().mockResolvedValue(null),
    }
    passwordService = {
      // The current password is "current-password"; anything else does not match the stored hash.
      compare: jest.fn().mockImplementation(async (plain: string) => plain === 'current-password'),
      hash: jest.fn().mockResolvedValue('hash-of-new'),
    }
    authDomainService = {
      riderLoginEnd: jest.fn().mockReturnValue(new Date('2027-01-31T00:00:00Z')),
      sessionForRiderLogin: jest.fn().mockImplementation(async (user: unknown) => ({
        user,
        session: { accessToken: 'fresh-access', refreshToken: 'fresh-refresh' },
      })),
      refuseIfDeactivated: jest.fn().mockResolvedValue(undefined),
    }
    courierCutOffService = { cutOff: noting('cutOff') }
    deliveryEventService = { handleCourierStatusChanged: noting('handleCourierStatusChanged') }
    courierDeviceRepository = {
      findTokensForCourier: jest.fn().mockResolvedValue(['token-this-phone', 'token-old-phone', 'token-tablet']),
      deleteByTokens: jest.fn().mockResolvedValue(2),
      deleteAllForCourier: jest.fn().mockResolvedValue(3),
    }
    websocketDispatcher = {
      disconnectUser: jest.fn().mockResolvedValue(undefined),
      disconnectOtherLogins: jest.fn().mockResolvedValue(undefined),
    }
    cacheService = {
      get: jest.fn().mockResolvedValue(null),
      increment: jest.fn().mockResolvedValue(1),
      delete: noting('cache.delete'),
    }
    mailService = { isConfigured: jest.fn().mockReturnValue(true), send: noting('mail.send') }
    configDomainService = { instanceConfig: { getDetails: jest.fn().mockResolvedValue({ name: 'Volos Riders Co-op' }) } }
    // Spec 0066: tells the rider's phone when an admin changes their status; mocked without pushing to `order` so
    // earlier ordering assertions keep their exact sequence.
    courierStatusNoticeService = { afterChange: jest.fn().mockResolvedValue(undefined) }
    tx = {
      courier: { update: noting('tx.courier.update') },
      user: { update: noting('tx.user.update'), updateMany: noting('tx.user.updateMany', { count: 1 }) },
      // Spec 0117: this phone's sign in exists; the others go.
      courierLogin: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
    }
    prisma = {
      $transaction: jest.fn().mockImplementation((work: (client: typeof tx) => unknown) => work(tx)),
      courier: {
        findUnique: jest.fn().mockResolvedValue(storedRow()),
        update: noting('prisma.courier.update'),
        updateMany: noting('prisma.courier.updateMany', { count: 1 }),
      },
      user: { findUnique: jest.fn().mockResolvedValue({ id: USER_ID, language: 'en' }) },
    }

    service = new CourierAccountService(
      accounts as any,
      courierRepository as any,
      courierDomainService as any,
      userDomainService as any,
      passwordService as any,
      authDomainService as any,
      courierCutOffService as any,
      deliveryEventService as any,
      courierDeviceRepository as any,
      websocketDispatcher as any,
      cacheService as any,
      mailService as any,
      configDomainService as any,
      prisma as any,
      courierStatusNoticeService as any
    )

    const logger = (service as any).logger as Logger
    for (const level of ['log', 'warn', 'error', 'debug'] as const) {
      jest.spyOn(logger, level).mockImplementation((...args: unknown[]) => {
        logged.push(args.map((arg) => (arg instanceof Error ? arg.message : String(arg))).join(' '))
      })
    }
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  describe('deactivate (AC-1, cross checks 1, 2, 4, 5, 8)', () => {
    const refusals: Array<[string, number, string]> = [
      ['ALREADY', 409, "This rider's account is already deactivated."],
      ['IS_ADMIN', 409, 'This login is also an admin. Take the admin role away first.'],
      ['IN_SOS', 409, 'This rider has an open SOS. Close it first.'],
      ['HOLDS_JOB', 409, 'This rider holds a job. Move it first.'],
    ]

    test.each(refusals)('%s answers %i with "%s", and the rider is not cut off', async (outcome, status, sentence) => {
      accounts.deactivate.mockResolvedValue({ outcome })

      const call = service.deactivate(COURIER_ID, ADMIN_ID, 'Left the co-op')
      await expect(call).rejects.toBeInstanceOf(ConflictException)
      await expect(call).rejects.toMatchObject({ status, message: sentence })

      expect(courierCutOffService.cutOff).not.toHaveBeenCalled()
      expect(cacheService.delete).not.toHaveBeenCalled()
    })

    test('MISSING answers 404, and nobody is cut off', async () => {
      accounts.deactivate.mockResolvedValue({ outcome: 'MISSING' })

      const call = service.deactivate('no-such-rider', ADMIN_ID, 'Left the co-op')
      await expect(call).rejects.toBeInstanceOf(errors.NotFoundException)
      await expect(call).rejects.toMatchObject({ statusCode: 404 })

      expect(courierCutOffService.cutOff).not.toHaveBeenCalled()
      expect(cacheService.delete).not.toHaveBeenCalled()
    })

    test('hands the rider, the admin, the reason and one moment to the locked transaction', async () => {
      await service.deactivate(COURIER_ID, ADMIN_ID, 'Left the co-op in November')

      expect(accounts.deactivate).toHaveBeenCalledTimes(1)
      expect(accounts.deactivate).toHaveBeenCalledWith(COURIER_ID, ADMIN_ID, 'Left the co-op in November', expect.any(Date))
    })

    test('DONE: after the transaction, the rider is cut off with cause DEACTIVATED and the admin id (cross check 4)', async () => {
      const rider = courierEntity({ status: EnumCourierStatus.ONLINE })
      courierDomainService.getByIdOrThrow.mockResolvedValue(rider)

      await service.deactivate(COURIER_ID, ADMIN_ID, 'Left the co-op')

      expect(courierCutOffService.cutOff).toHaveBeenCalledTimes(1)
      expect(courierCutOffService.cutOff).toHaveBeenCalledWith(rider, ADMIN_ID, EnumCourierStatusChangeCause.DEACTIVATED)
      expect(order.indexOf('accounts.deactivate')).toBeLessThan(order.indexOf('cutOff'))
    })

    test("DONE: every password reset key of the rider's user is dropped (cross check 2)", async () => {
      await service.deactivate(COURIER_ID, ADMIN_ID, 'Left the co-op')

      const dropped = cacheService.delete.mock.calls.map((call) => call[0] as string)
      // The pending code itself, by its literal name, and every guard beside it.
      expect(dropped).toContain(`password-reset:${USER_ID}`)
      expect([...dropped].sort()).toEqual(Object.values(resetKeys(USER_ID)).sort())
      for (const key of dropped) expect(key.startsWith('password-reset')).toBe(true)
    })

    test('DONE: a reset key that cannot be dropped does not undo the deactivation', async () => {
      cacheService.delete.mockRejectedValue(new Error('redis down'))

      await expect(service.deactivate(COURIER_ID, ADMIN_ID, 'Left the co-op')).resolves.toBeInstanceOf(CourierEntity)
      expect(courierCutOffService.cutOff).toHaveBeenCalledTimes(1)
    })

    test('DONE: answers the rider as it is after the cut off', async () => {
      const before = courierEntity({ status: EnumCourierStatus.ONLINE })
      const after = courierEntity({ status: EnumCourierStatus.OFFLINE, deactivatedAt: new Date('2026-11-21T10:00:00Z') })
      courierDomainService.getByIdOrThrow.mockResolvedValueOnce(before).mockResolvedValueOnce(after)

      await expect(service.deactivate(COURIER_ID, ADMIN_ID, 'Left the co-op')).resolves.toBe(after)
    })

    test('the reason never reaches a log line (it can name a person)', async () => {
      await service.deactivate(COURIER_ID, ADMIN_ID, 'Argument with Maria Papadopoulou')

      expect(logged.length).toBeGreaterThan(0)
      expect(logged.join('\n')).not.toContain('Maria')
      expect(logged.join('\n')).not.toContain('Argument')
    })
  })

  describe('reactivate (AC-3, cross check 9)', () => {
    test('hands the rider, the admin and the optional reason to the locked transaction and answers the rider', async () => {
      const rider = courierEntity()
      courierDomainService.getByIdOrThrow.mockResolvedValue(rider)

      await expect(service.reactivate(COURIER_ID, ADMIN_ID, 'Came back')).resolves.toBe(rider)
      // Spec 0078 (AC-18): the fifth argument is the new email, null when none was given.
      expect(accounts.reactivate).toHaveBeenCalledWith(COURIER_ID, ADMIN_ID, 'Came back', expect.any(Date), null)
    })

    test('a reason is optional', async () => {
      await service.reactivate(COURIER_ID, ADMIN_ID, null)
      expect(accounts.reactivate).toHaveBeenCalledWith(COURIER_ID, ADMIN_ID, null, expect.any(Date), null)
    })

    // Spec 0078 (AC-18): a rider whose login was erased at their request comes back only with a new email.
    describe('a new email (spec 0078, AC-18)', () => {
      // These are riders whose login was erased: only then is a new email looked at.
      beforeEach(() => {
        accounts.hasLogin.mockResolvedValue(false)
      })

      test('a rider whose login was erased and no email given answers 400 with the sentence', async () => {
        accounts.reactivate.mockResolvedValue({ outcome: 'NEEDS_EMAIL' })
        const call = service.reactivate(COURIER_ID, ADMIN_ID, null)
        await expect(call).rejects.toBeInstanceOf(BadRequestException)
        await expect(call).rejects.toMatchObject({
          status: 400,
          message: "This rider's login was erased. Give a new email to reactivate the account.",
        })
        expect(courierDomainService.changeStatus).not.toHaveBeenCalled()
      })

      test('a free email is passed trimmed and in lower case', async () => {
        await service.reactivate(COURIER_ID, ADMIN_ID, null, '  Nikos.Back@Coop.GR ')
        expect(userDomainService.findUserWithEmailIgnoringCase).toHaveBeenCalledWith('nikos.back@coop.gr')
        expect(accounts.reactivate).toHaveBeenCalledWith(COURIER_ID, ADMIN_ID, null, expect.any(Date), 'nikos.back@coop.gr')
      })

      test('an email another login has answers with the email-taken error, and nothing is reactivated', async () => {
        userDomainService.findUserWithEmailIgnoringCase.mockResolvedValue({ id: 'user-other', email: 'taken@coop.gr' })
        const call = service.reactivate(COURIER_ID, ADMIN_ID, null, 'Taken@coop.gr')
        await expect(call).rejects.toBeInstanceOf(errors.CourierEmailTakenException)
        expect(accounts.reactivate).not.toHaveBeenCalled()
      })

      test('two admins giving the same email at once: the unique index stops the second, answered as taken', async () => {
        const raced = Object.assign(new Error('Unique constraint failed'), {
          name: 'PrismaClientKnownRequestError',
          code: 'P2002',
          meta: { target: ['email'] },
        })
        accounts.reactivate.mockRejectedValue(raced)
        await expect(service.reactivate(COURIER_ID, ADMIN_ID, null, 'new@coop.gr')).rejects.toBeInstanceOf(
          errors.CourierEmailTakenException
        )
      })

      // Row 297 (g), review ruling 6: shared isEmailTakenError only maps P2002 on email; other DB errors pass through.
      test('a non-P2002 Prisma error naming email, or a P2002 on another column, is rethrown as it is', async () => {
        const nonUniqueOnEmail = Object.assign(new Error('Foreign key failed'), {
          name: 'PrismaClientKnownRequestError',
          code: 'P2003',
          meta: { target: ['email'] },
        })
        accounts.reactivate.mockRejectedValueOnce(nonUniqueOnEmail)
        await expect(service.reactivate(COURIER_ID, ADMIN_ID, null, 'new@coop.gr')).rejects.toBe(nonUniqueOnEmail)

        const uniqueOnPhone = Object.assign(new Error('Unique constraint failed'), {
          name: 'PrismaClientKnownRequestError',
          code: 'P2002',
          meta: { target: ['phoneNumber'] },
        })
        accounts.reactivate.mockRejectedValueOnce(uniqueOnPhone)
        await expect(service.reactivate(COURIER_ID, ADMIN_ID, null, 'new@coop.gr')).rejects.toBe(uniqueOnPhone)
      })

      test('an empty email is no email', async () => {
        await service.reactivate(COURIER_ID, ADMIN_ID, null, '   ')
        expect(userDomainService.findUserWithEmailIgnoringCase).not.toHaveBeenCalled()
        expect(accounts.reactivate).toHaveBeenCalledWith(COURIER_ID, ADMIN_ID, null, expect.any(Date), null)
      })

      test('whose login was erased is asked about by the rider id', async () => {
        await service.reactivate(COURIER_ID, ADMIN_ID, null, 'new@coop.gr')
        expect(accounts.hasLogin).toHaveBeenCalledWith(COURIER_ID)
      })
    })

    // Spec 0078 (AC-18), walkthrough choice 3: a rider who still has a login keeps it; a new email is not used, so it
    // is not checked either, and a taken one can't refuse the reactivation.
    describe('a rider who still has a login (spec 0078, AC-18)', () => {
      test('a taken email is never checked, and the rider is reactivated with no new email', async () => {
        accounts.hasLogin.mockResolvedValue(true)
        userDomainService.findUserWithEmailIgnoringCase.mockResolvedValue({ id: 'user-other', email: 'taken@coop.gr' })
        const rider = courierEntity()
        courierDomainService.getByIdOrThrow.mockResolvedValue(rider)

        await expect(service.reactivate(COURIER_ID, ADMIN_ID, 'Came back', 'taken@coop.gr')).resolves.toBe(rider)

        expect(userDomainService.findUserWithEmailIgnoringCase).not.toHaveBeenCalled()
        expect(accounts.reactivate).toHaveBeenCalledWith(COURIER_ID, ADMIN_ID, 'Came back', expect.any(Date), null)
      })

      test('a free email given is not passed on either', async () => {
        accounts.hasLogin.mockResolvedValue(true)
        await service.reactivate(COURIER_ID, ADMIN_ID, null, 'free@coop.gr')
        expect(userDomainService.findUserWithEmailIgnoringCase).not.toHaveBeenCalled()
        expect(accounts.reactivate).toHaveBeenCalledWith(COURIER_ID, ADMIN_ID, null, expect.any(Date), null)
      })
    })

    test('a rider who is not deactivated answers 409 with the sentence', async () => {
      accounts.reactivate.mockResolvedValue({ outcome: 'NOT_DEACTIVATED' })

      const call = service.reactivate(COURIER_ID, ADMIN_ID, null)
      await expect(call).rejects.toBeInstanceOf(ConflictException)
      await expect(call).rejects.toMatchObject({ status: 409, message: "This rider's account is not deactivated." })
    })

    test('an unknown rider answers 404', async () => {
      accounts.reactivate.mockResolvedValue({ outcome: 'MISSING' })

      const call = service.reactivate('no-such-rider', ADMIN_ID, null)
      await expect(call).rejects.toBeInstanceOf(errors.NotFoundException)
      await expect(call).rejects.toMatchObject({ statusCode: 404 })
    })

    test('restores no devices and does not cut the rider off again', async () => {
      await service.reactivate(COURIER_ID, ADMIN_ID, null)

      expect(courierCutOffService.cutOff).not.toHaveBeenCalled()
      expect(courierDeviceRepository.deleteAllForCourier).not.toHaveBeenCalled()
      expect(courierDeviceRepository.deleteByTokens).not.toHaveBeenCalled()
      expect(websocketDispatcher.disconnectUser).not.toHaveBeenCalled()
    })

    // Row 108 review (ruling: "Deactivated and Online"): a swallowed cut off failure or a status change in
    // flight can leave a deactivated rider Online, so reactivate puts them Offline itself (cross check 9).
    describe('sets the rider Offline (cross check 9, row 108 review)', () => {
      test('Offline with cause ADMIN and the admin id, once, after the account is reactivated', async () => {
        await service.reactivate(COURIER_ID, ADMIN_ID, 'Came back')

        expect(courierDomainService.changeStatus).toHaveBeenCalledTimes(1)
        expect(courierDomainService.changeStatus).toHaveBeenCalledWith(
          COURIER_ID,
          EnumCourierStatus.OFFLINE,
          EnumCourierStatusChangeCause.ADMIN,
          ADMIN_ID
        )
        expect(order.indexOf('accounts.reactivate')).toBeGreaterThanOrEqual(0)
        expect(order.indexOf('accounts.reactivate')).toBeLessThan(order.indexOf('changeStatus'))
      })

      test("ends the rider's open offers, as any change to Offline does", async () => {
        await service.reactivate(COURIER_ID, ADMIN_ID, null)

        expect(deliveryEventService.handleCourierStatusChanged).toHaveBeenCalledTimes(1)
        expect(deliveryEventService.handleCourierStatusChanged).toHaveBeenCalledWith(
          COURIER_ID,
          EnumCourierStatus.OFFLINE
        )
        expect(order.indexOf('changeStatus')).toBeLessThan(order.indexOf('handleCourierStatusChanged'))
      })

      test('answers the rider as read after the status change', async () => {
        const after = courierEntity({ status: EnumCourierStatus.OFFLINE })
        courierDomainService.getByIdOrThrow.mockImplementation(async () => {
          order.push('getByIdOrThrow')
          return after
        })

        await expect(service.reactivate(COURIER_ID, ADMIN_ID, null)).resolves.toBe(after)
        expect(order.indexOf('changeStatus')).toBeLessThan(order.lastIndexOf('getByIdOrThrow'))
      })

      test.each(['NOT_DEACTIVATED', 'MISSING'])(
        '%s: a refused reactivation changes no status and ends no offer',
        async (outcome) => {
          accounts.reactivate.mockResolvedValue({ outcome })

          await expect(service.reactivate(COURIER_ID, ADMIN_ID, null)).rejects.toBeDefined()

          expect(courierDomainService.changeStatus).not.toHaveBeenCalled()
          expect(deliveryEventService.handleCourierStatusChanged).not.toHaveBeenCalled()
        }
      )

      test('a status change that fails is logged, not thrown: the rider is reactivated and answered', async () => {
        const rider = courierEntity()
        courierDomainService.getByIdOrThrow.mockResolvedValue(rider)
        courierDomainService.changeStatus.mockRejectedValue(new Error('status write failed'))

        await expect(service.reactivate(COURIER_ID, ADMIN_ID, null)).resolves.toBe(rider)

        expect(accounts.reactivate).toHaveBeenCalledTimes(1)
        const errorLines = ((service as any).logger.error as jest.Mock).mock.calls
        expect(errorLines).toHaveLength(1)
        expect(String(errorLines[0][0])).toContain(COURIER_ID)
      })

      test('ending the offers that fails is logged, not thrown', async () => {
        const rider = courierEntity()
        courierDomainService.getByIdOrThrow.mockResolvedValue(rider)
        deliveryEventService.handleCourierStatusChanged.mockRejectedValue(new Error('redis down'))

        await expect(service.reactivate(COURIER_ID, ADMIN_ID, null)).resolves.toBe(rider)

        expect(courierDomainService.changeStatus).toHaveBeenCalledTimes(1)
        expect((service as any).logger.error as jest.Mock).toHaveBeenCalledTimes(1)
      })
    })
  })

  describe('editByAdmin: only the named fields (AC-4, cross check 11, decision 108.3)', () => {
    test('an unknown rider answers 404 and writes nothing', async () => {
      prisma.courier.findUnique.mockResolvedValue(null)

      const call = service.editByAdmin('no-such-rider', { firstName: 'Anna' }, ADMIN_ID)
      await expect(call).rejects.toBeInstanceOf(errors.NotFoundException)
      expect(prisma.$transaction).not.toHaveBeenCalled()
      expect(accounts.record).not.toHaveBeenCalled()
    })

    test('a rider whose details were erased is refused (409), whatever is edited, and nothing is written (spec 0078)', async () => {
      prisma.courier.findUnique.mockResolvedValue(storedRow({ deactivatedAt: new Date('2020-01-01T00:00:00Z'), personalErasedAt: new Date('2025-01-01T00:00:00Z') }))
      for (const edit of [{ firstName: 'Nikos' }, { email: 'nikos@example.gr' }, { status: EnumCourierStatus.OFFLINE }]) {
        const call = service.editByAdmin(COURIER_ID, edit, ADMIN_ID)
        await expect(call).rejects.toBeInstanceOf(ConflictException)
        await expect(call).rejects.toThrow(ACCOUNT_SENTENCES.erased)
      }
      expect(prisma.$transaction).not.toHaveBeenCalled()
      expect(courierDomainService.changeStatus).not.toHaveBeenCalled()
    })

    test('`deactivatedAt`, `node_uri` and the Stripe fields in the input change nothing and leave no row', async () => {
      const smuggled = {
        deactivatedAt: new Date('2020-01-01T00:00:00Z'),
        deactivatedByUserId: 'someone',
        node_uri: 'https://elsewhere.example/rider',
        stripeAccountId: 'acct_smuggled',
        stripeAccountStatus: EnumStripeAccountStatus.COMPLETE,
        userId: 'another-user',
        id: 'another-id',
      }

      await service.editByAdmin(COURIER_ID, smuggled as any, ADMIN_ID)

      expect(prisma.$transaction).not.toHaveBeenCalled()
      expect(tx.courier.update).not.toHaveBeenCalled()
      expect(tx.user.update).not.toHaveBeenCalled()
      expect(courierDomainService.update).not.toHaveBeenCalled()
      expect(prisma.courier.update).not.toHaveBeenCalled()
      expect(recordedRows()).toEqual([])
    })

    test('beside a real change, the smuggled keys still never reach the write', async () => {
      await service.editByAdmin(
        COURIER_ID,
        { firstName: 'Nikolaos', deactivatedAt: new Date(), node_uri: 'x', stripeAccountId: 'acct_x' } as any,
        ADMIN_ID
      )

      expect(tx.courier.update).toHaveBeenCalledTimes(1)
      expect(tx.courier.update).toHaveBeenCalledWith({ where: { id: COURIER_ID }, data: { firstName: 'Nikolaos' } })
      expect(recordedRows().map((row) => row.field)).toEqual(['firstName'])
    })
  })

  describe('editByAdmin: one FIELD_EDITED row per changed field, none when unchanged (AC-5, AC-11, cross check 10)', () => {
    test('a save with the stored values writes nothing and records nothing', async () => {
      const rider = courierEntity()
      courierDomainService.getByIdOrThrow.mockResolvedValue(rider)

      const result = await service.editByAdmin(
        COURIER_ID,
        {
          firstName: 'Nikos',
          lastName: 'Rider',
          phoneNumber: '+306900000000',
          email: 'nikos@coop.gr',
          emergencyContactName: '',
          emergencyContactPhone: null,
          deliverySetting: EnumCourierDeliverySetting.MANUAL,
        },
        ADMIN_ID
      )

      expect(result).toBe(rider)
      expect(prisma.$transaction).not.toHaveBeenCalled()
      expect(tx.courier.update).not.toHaveBeenCalled()
      expect(tx.user.update).not.toHaveBeenCalled()
      expect(accounts.record).not.toHaveBeenCalled()
      expect(mailService.send).not.toHaveBeenCalled()
    })

    test('an empty edit writes nothing and records nothing', async () => {
      await service.editByAdmin(COURIER_ID, {}, ADMIN_ID)

      expect(prisma.$transaction).not.toHaveBeenCalled()
      expect(accounts.record).not.toHaveBeenCalled()
    })

    test('one changed field leaves exactly one row: the admin, FIELD_EDITED, the field, old and new value', async () => {
      await service.editByAdmin(COURIER_ID, { lastName: 'Papadopoulos' }, ADMIN_ID)

      expect(recordedRows()).toEqual([
        {
          courierId: COURIER_ID,
          actorUserId: ADMIN_ID,
          actorIsRider: false,
          kind: EnumCourierAccountChangeKind.FIELD_EDITED,
          field: 'lastName',
          oldValue: 'Rider',
          newValue: 'Papadopoulos',
        },
      ])
    })

    test('several changed fields leave one row each, and unchanged ones beside them leave none', async () => {
      await service.editByAdmin(
        COURIER_ID,
        {
          firstName: 'Nikolaos',
          lastName: 'Rider', // unchanged
          phoneNumber: '+306911111111',
          emergencyContactName: 'Maria Rider',
          emergencyContactPhone: '+306922222222',
          deliverySetting: EnumCourierDeliverySetting.AUTO_ACCEPT,
        },
        ADMIN_ID
      )

      const rows = recordedRows()
      expect(rows.map((row) => row.field).sort()).toEqual(
        ['deliverySetting', 'emergencyContactName', 'emergencyContactPhone', 'firstName', 'phoneNumber'].sort()
      )
      for (const row of rows) {
        expect(row).toMatchObject({
          courierId: COURIER_ID,
          actorUserId: ADMIN_ID,
          actorIsRider: false,
          kind: EnumCourierAccountChangeKind.FIELD_EDITED,
        })
      }
      // The phone in full, old and new (AC-5).
      expect(rows.find((row) => row.field === 'phoneNumber')).toMatchObject({
        oldValue: '+306900000000',
        newValue: '+306911111111',
      })
      expect(rows.find((row) => row.field === 'deliverySetting')).toMatchObject({
        oldValue: EnumCourierDeliverySetting.MANUAL,
        newValue: EnumCourierDeliverySetting.AUTO_ACCEPT,
      })
      expect(tx.courier.update).toHaveBeenCalledWith({
        where: { id: COURIER_ID },
        data: {
          firstName: 'Nikolaos',
          phoneNumber: '+306911111111',
          emergencyContactName: 'Maria Rider',
          emergencyContactPhone: '+306922222222',
          deliverySetting: EnumCourierDeliverySetting.AUTO_ACCEPT,
        },
      })
    })

    test('the rows are written in the same transaction as the fields', async () => {
      await service.editByAdmin(COURIER_ID, { firstName: 'Nikolaos' }, ADMIN_ID)

      expect(prisma.$transaction).toHaveBeenCalledTimes(1)
      expect(accounts.record).toHaveBeenCalledTimes(1)
      // The record is handed the transaction's client, not left to write on its own.
      expect(accounts.record.mock.calls[0][1]).toBe(tx)
    })

    test('a name that differs only by spaces around it is unchanged', async () => {
      await service.editByAdmin(COURIER_ID, { firstName: '  Nikos  ' }, ADMIN_ID)

      expect(prisma.$transaction).not.toHaveBeenCalled()
      expect(accounts.record).not.toHaveBeenCalled()
    })

    test('clearing the emergency contact stores null and records the old value', async () => {
      prisma.courier.findUnique.mockResolvedValue(
        storedRow({ emergencyContactName: 'Maria Rider', emergencyContactPhone: '+306922222222' })
      )

      await service.editByAdmin(COURIER_ID, { emergencyContactName: '   ', emergencyContactPhone: null }, ADMIN_ID)

      expect(tx.courier.update).toHaveBeenCalledWith({
        where: { id: COURIER_ID },
        data: { emergencyContactName: null, emergencyContactPhone: null },
      })
      expect(recordedRows()).toEqual([
        expect.objectContaining({ field: 'emergencyContactName', oldValue: 'Maria Rider', newValue: null }),
        expect.objectContaining({ field: 'emergencyContactPhone', oldValue: '+306922222222', newValue: null }),
      ])
    })

    test('no value an admin typed reaches a log line', async () => {
      await service.editByAdmin(
        COURIER_ID,
        { firstName: 'Nikolaos', phoneNumber: '+306911111111', email: 'new.address@coop.gr' },
        ADMIN_ID
      )

      const all = logged.join('\n')
      expect(all).not.toContain('Nikolaos')
      expect(all).not.toContain('+306911111111')
      expect(all).not.toContain('new.address@coop.gr')
      expect(all).not.toContain('nikos@coop.gr')
    })
  })

  // Row 269: an admin's change of the emergency phone follows the rider's own rule (row 227), + and the country code,
  // because it is the number the co-op calls during an SOS. Only a changed number is checked: the page sends the whole
  // form, so a phone that comes back as stored (or is not sent) is never refused, even an old one that is not
  // international, and an unrelated edit still saves (decision run8.21).
  describe("editByAdmin: the rider's emergency phone (row 269)", () => {
    const refusalOf = async (call: Promise<unknown>) => {
      let caught: unknown
      try {
        await call
      } catch (error) {
        caught = error
      }
      return caught
    }

    test('a changed phone that is not international ("123") answers 400 with the sentence, and nothing is written or recorded', async () => {
      const caught = await refusalOf(
        service.editByAdmin(COURIER_ID, { firstName: 'Nikolaos', emergencyContactPhone: '123' }, ADMIN_ID)
      )

      expect(caught).toBeInstanceOf(BadRequestException)
      expect((caught as BadRequestException).getStatus()).toBe(400)
      expect((caught as BadRequestException).message).toBe(EMERGENCY_PHONE_NOT_INTERNATIONAL_MESSAGE)
      // The name beside it is not saved either: a refused edit changes nothing.
      expect(prisma.$transaction).not.toHaveBeenCalled()
      expect(tx.courier.update).not.toHaveBeenCalled()
      expect(prisma.courier.update).not.toHaveBeenCalled()
      expect(accounts.record).not.toHaveBeenCalled()
    })

    test.each([
      ['a local number with no +', '6912345678'],
      ['00 instead of +', '0030 6912345678'],
      ['a country code starting with 0', '+0123456789'],
      ['letters', '+30 69x 234 5678'],
    ])('%s over a good stored number is refused the same way', async (_name, typed) => {
      prisma.courier.findUnique.mockResolvedValue(storedRow({ emergencyContactPhone: '+306922222222' }))

      const caught = await refusalOf(service.editByAdmin(COURIER_ID, { emergencyContactPhone: typed }, ADMIN_ID))

      expect(caught).toBeInstanceOf(BadRequestException)
      expect((caught as BadRequestException).message).toBe(EMERGENCY_PHONE_NOT_INTERNATIONAL_MESSAGE)
      expect(prisma.$transaction).not.toHaveBeenCalled()
      expect(accounts.record).not.toHaveBeenCalled()
    })

    test('a new "123" over an old one that is not international is still a change, and refused', async () => {
      prisma.courier.findUnique.mockResolvedValue(storedRow({ emergencyContactPhone: '456' }))

      const caught = await refusalOf(service.editByAdmin(COURIER_ID, { emergencyContactPhone: '123' }, ADMIN_ID))

      expect(caught).toBeInstanceOf(BadRequestException)
      expect(prisma.$transaction).not.toHaveBeenCalled()
    })

    test('the refusal comes before the status: no status change, no offers ended, nothing written', async () => {
      prisma.courier.findUnique.mockResolvedValue(storedRow({ status: EnumCourierStatus.ONLINE }))

      const caught = await refusalOf(
        service.editByAdmin(
          COURIER_ID,
          { status: EnumCourierStatus.OFFLINE, firstName: 'Nikolaos', emergencyContactPhone: '123' },
          ADMIN_ID
        )
      )

      expect(caught).toBeInstanceOf(BadRequestException)
      expect(courierDomainService.changeStatus).not.toHaveBeenCalled()
      expect(deliveryEventService.handleCourierStatusChanged).not.toHaveBeenCalled()
      expect(order).toEqual([])
      expect(prisma.$transaction).not.toHaveBeenCalled()
      expect(accounts.record).not.toHaveBeenCalled()
    })

    test('the refusal reaches the admin as HTTP 400 coded EMERGENCY_PHONE_NOT_INTERNATIONAL, worded in en and el', async () => {
      const caught = await refusalOf(service.editByAdmin(COURIER_ID, { emergencyContactPhone: '123' }, ADMIN_ID))

      const mockResponse = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() }
      const mockHost = {
        getType: () => 'http',
        switchToHttp: () => ({
          getResponse: () => mockResponse as unknown as Response,
          getRequest: () => ({}),
          getNext: () => ({}),
        }),
      } as unknown as ArgumentsHost
      new HttpExceptionFilter().catch(caught as BadRequestException, mockHost)

      expect(mockResponse.status).toHaveBeenCalledWith(400)
      expect(mockResponse.json).toHaveBeenCalledWith(
        expect.objectContaining({
          statusCode: 400,
          message: EMERGENCY_PHONE_NOT_INTERNATIONAL_MESSAGE,
          code: 'EMERGENCY_PHONE_NOT_INTERNATIONAL',
        })
      )
      expect(en.server.error.EMERGENCY_PHONE_NOT_INTERNATIONAL).toBe(EMERGENCY_PHONE_NOT_INTERNATIONAL_MESSAGE)
      expect(el.server.error.EMERGENCY_PHONE_NOT_INTERNATIONAL).toMatch(/[Ͱ-Ͽἀ-῿]/)
    })

    describe('an old number that is not international, left as it was, is never refused (run8.21)', () => {
      test.each([
        ['sent back exactly as stored', '123', '123'],
        ['sent back with spaces around it', '123', ' 123 '],
        ['a stored local number sent back', '6912345678', '6912345678'],
      ])('%s: the name beside it saves, and the phone leaves no row', async (_name, stored, typed) => {
        prisma.courier.findUnique.mockResolvedValue(storedRow({ emergencyContactPhone: stored }))

        await service.editByAdmin(COURIER_ID, { firstName: 'Nikolaos', emergencyContactPhone: typed }, ADMIN_ID)

        expect(tx.courier.update).toHaveBeenCalledWith({ where: { id: COURIER_ID }, data: { firstName: 'Nikolaos' } })
        expect(recordedRows().map((row) => row.field)).toEqual(['firstName'])
      })

      test('not sent at all: the name saves and the stored phone is not touched', async () => {
        prisma.courier.findUnique.mockResolvedValue(storedRow({ emergencyContactPhone: '123' }))

        await service.editByAdmin(COURIER_ID, { firstName: 'Nikolaos' }, ADMIN_ID)

        expect(tx.courier.update).toHaveBeenCalledWith({ where: { id: COURIER_ID }, data: { firstName: 'Nikolaos' } })
        expect(recordedRows().map((row) => row.field)).toEqual(['firstName'])
      })

      test('the whole form sent back with a status: the status changes and nothing else is refused or written', async () => {
        prisma.courier.findUnique.mockResolvedValue(storedRow({ emergencyContactPhone: '123' }))

        await service.editByAdmin(
          COURIER_ID,
          {
            status: EnumCourierStatus.ONLINE,
            firstName: 'Nikos',
            lastName: 'Rider',
            phoneNumber: '+306900000000',
            email: 'nikos@coop.gr',
            emergencyContactName: '',
            emergencyContactPhone: '123',
            deliverySetting: EnumCourierDeliverySetting.MANUAL,
          },
          ADMIN_ID
        )

        expect(courierDomainService.changeStatus).toHaveBeenCalledTimes(1)
        expect(prisma.$transaction).not.toHaveBeenCalled()
        expect(accounts.record).not.toHaveBeenCalled()
      })

      // The review's ruling: both sides are compared once spaces, dashes, dots and brackets are out, since the
      // admin route stored an old number as it was typed.
      test.each([
        ['(691) 234 5678', '691 2345678'],
        ['691 234 5678', '6912345678'],
        ['691-234-5678', '691.234.5678'],
      ])('stored %p and typed %p are the same number: not refused, no phone row', async (stored, typed) => {
        prisma.courier.findUnique.mockResolvedValue(storedRow({ emergencyContactPhone: stored }))

        await service.editByAdmin(COURIER_ID, { lastName: 'Papadopoulos', emergencyContactPhone: typed }, ADMIN_ID)

        expect(tx.courier.update).toHaveBeenCalledWith({
          where: { id: COURIER_ID },
          data: { lastName: 'Papadopoulos' },
        })
        expect(recordedRows().map((row) => row.field)).toEqual(['lastName'])
      })
    })

    test('a good new number is stored compact, with one FIELD_EDITED row holding the old and the compact new value', async () => {
      prisma.courier.findUnique.mockResolvedValue(storedRow({ emergencyContactPhone: '123' }))

      await service.editByAdmin(COURIER_ID, { emergencyContactPhone: ' +30 (691) 234-56.78 ' }, ADMIN_ID)

      expect(tx.courier.update).toHaveBeenCalledWith({
        where: { id: COURIER_ID },
        data: { emergencyContactPhone: '+306912345678' },
      })
      expect(recordedRows()).toEqual([
        {
          courierId: COURIER_ID,
          actorUserId: ADMIN_ID,
          actorIsRider: false,
          kind: EnumCourierAccountChangeKind.FIELD_EDITED,
          field: 'emergencyContactPhone',
          oldValue: '123',
          newValue: '+306912345678',
        },
      ])
    })

    test('row 349: the stored number typed with an extra 0 is no change: nothing written, nothing in the history', async () => {
      prisma.courier.findUnique.mockResolvedValue(storedRow({ emergencyContactPhone: '+306912345678' }))

      await service.editByAdmin(COURIER_ID, { emergencyContactPhone: '+30 (0)691 234 5678' }, ADMIN_ID)

      expect(prisma.$transaction).not.toHaveBeenCalled()
      expect(accounts.record).not.toHaveBeenCalled()
    })

    test('row 349: a new number typed with an extra 0 is stored and recorded without it', async () => {
      prisma.courier.findUnique.mockResolvedValue(storedRow({ emergencyContactPhone: '+306922222222' }))

      await service.editByAdmin(COURIER_ID, { emergencyContactPhone: '+30 (0)691 234 5678' }, ADMIN_ID)

      expect(tx.courier.update).toHaveBeenCalledWith({
        where: { id: COURIER_ID },
        data: { emergencyContactPhone: '+306912345678' },
      })
      expect(recordedRows()).toEqual([
        expect.objectContaining({
          field: 'emergencyContactPhone',
          oldValue: '+306922222222',
          newValue: '+306912345678',
        }),
      ])
    })

    test('a good number typed with spaces over the same number stored compact is unchanged', async () => {
      prisma.courier.findUnique.mockResolvedValue(storedRow({ emergencyContactPhone: '+306912345678' }))

      await service.editByAdmin(COURIER_ID, { emergencyContactPhone: '+30 691 234 5678' }, ADMIN_ID)

      expect(prisma.$transaction).not.toHaveBeenCalled()
      expect(accounts.record).not.toHaveBeenCalled()
    })

    test.each([
      ['null', null],
      ['empty', ''],
      ['blank', '   '],
    ])('%s over an old number clears it: null stored, never "", and one row', async (_name, typed) => {
      prisma.courier.findUnique.mockResolvedValue(storedRow({ emergencyContactPhone: '123' }))

      await service.editByAdmin(COURIER_ID, { emergencyContactPhone: typed }, ADMIN_ID)

      expect(tx.courier.update).toHaveBeenCalledWith({
        where: { id: COURIER_ID },
        data: { emergencyContactPhone: null },
      })
      expect(recordedRows()).toEqual([
        expect.objectContaining({ field: 'emergencyContactPhone', oldValue: '123', newValue: null }),
      ])
    })
  })

  describe('editByAdmin: the phone is unique (AC-4)', () => {
    test("another rider's phone is refused, and nothing is written or recorded", async () => {
      courierRepository.findByPhoneNumber.mockResolvedValue({ id: 'courier-other' })

      const call = service.editByAdmin(COURIER_ID, { phoneNumber: '+306911111111' }, ADMIN_ID)
      await expect(call).rejects.toBeInstanceOf(errors.CourierPhoneTakenException)
      await expect(call).rejects.toThrow('That phone is already used by another rider.')

      expect(courierRepository.findByPhoneNumber).toHaveBeenCalledWith('+306911111111')
      expect(prisma.$transaction).not.toHaveBeenCalled()
      expect(accounts.record).not.toHaveBeenCalled()
    })

    test("two admins saving the same phone at once: the unique index's refusal reads as the same sentence", async () => {
      const clash = Object.assign(new Error('Unique constraint failed'), { code: 'P2002', meta: { target: ['phoneNumber'] } })
      clash.name = 'PrismaClientKnownRequestError'
      prisma.$transaction.mockRejectedValue(clash)

      await expect(service.editByAdmin(COURIER_ID, { phoneNumber: '+306911111111' }, ADMIN_ID)).rejects.toBeInstanceOf(
        errors.CourierPhoneTakenException
      )
    })
  })

  describe('editByAdmin: the login email (AC-4, cross check 11)', () => {
    test('is trimmed and lower cased before it is compared, looked up and saved', async () => {
      await service.editByAdmin(COURIER_ID, { email: '  Nikos.NEW@Coop.GR ' }, ADMIN_ID)

      expect(userDomainService.findUserWithEmailIgnoringCase).toHaveBeenCalledWith('nikos.new@coop.gr')
      expect(tx.user.update).toHaveBeenCalledTimes(1)
      expect(tx.user.update.mock.calls[0][0].where).toEqual({ id: USER_ID })
      expect(tx.user.update.mock.calls[0][0].data.email).toBe('nikos.new@coop.gr')
      expect(recordedRows()).toEqual([
        {
          courierId: COURIER_ID,
          actorUserId: ADMIN_ID,
          actorIsRider: false,
          kind: EnumCourierAccountChangeKind.FIELD_EDITED,
          field: 'email',
          // In full, old and new (AC-5).
          oldValue: 'nikos@coop.gr',
          newValue: 'nikos.new@coop.gr',
        },
      ])
    })

    test("the rider's own email in other capitals is not a change: nothing written, no row, no mail", async () => {
      await service.editByAdmin(COURIER_ID, { email: ' NIKOS@Coop.gr ' }, ADMIN_ID)

      expect(prisma.$transaction).not.toHaveBeenCalled()
      expect(accounts.record).not.toHaveBeenCalled()
      expect(mailService.send).not.toHaveBeenCalled()
      expect(cacheService.delete).not.toHaveBeenCalled()
    })

    // Row 108 review (ruling: "An unchanged form rewriting the email"): logins made before the lower casing
    // are stored with capitals. Saving the form unchanged sent the same address back, the server lower cased
    // it, saw a "change", and signed the rider out. The two are compared ignoring case.
    describe('a stored email with capitals (row 108 review)', () => {
      beforeEach(() => {
        prisma.courier.findUnique.mockResolvedValue(
          storedRow({ user: { id: USER_ID, email: 'Nikos.Rider@Coop.GR', role: [EnumUserRole.COURIER] } })
        )
      })

      const unchanged = ['Nikos.Rider@Coop.GR', 'nikos.rider@coop.gr', '  NIKOS.RIDER@COOP.GR ']

      test.each(unchanged)('"%s" sent back is no change: no write, no row, no session end, no mail', async (email) => {
        const rider = courierEntity()
        courierDomainService.getByIdOrThrow.mockResolvedValue(rider)

        await expect(service.editByAdmin(COURIER_ID, { email }, ADMIN_ID)).resolves.toBe(rider)

        expect(prisma.$transaction).not.toHaveBeenCalled()
        // No row.
        expect(accounts.record).not.toHaveBeenCalled()
        // No session end: credentialsChangedAt is only ever set by this write.
        expect(tx.user.update).not.toHaveBeenCalled()
        expect(tx.user.updateMany).not.toHaveBeenCalled()
        expect(websocketDispatcher.disconnectUser).not.toHaveBeenCalled()
        // No mail, no reset code dropped, and no lookup for a clash with itself.
        expect(mailService.send).not.toHaveBeenCalled()
        expect(cacheService.delete).not.toHaveBeenCalled()
        expect(userDomainService.findUserWithEmailIgnoringCase).not.toHaveBeenCalled()
      })

      test('beside a real change, the unchanged email is left out: one row, no session end, no mail', async () => {
        await service.editByAdmin(COURIER_ID, { email: 'nikos.rider@coop.gr', firstName: 'Nikolaos' }, ADMIN_ID)

        expect(recordedRows().map((row) => row.field)).toEqual(['firstName'])
        expect(tx.user.update).not.toHaveBeenCalled()
        expect(mailService.send).not.toHaveBeenCalled()
        expect(cacheService.delete).not.toHaveBeenCalled()
      })

      test('a really different email is still a change, recorded with the old value as it was stored', async () => {
        await service.editByAdmin(COURIER_ID, { email: 'Nikos.New@coop.gr' }, ADMIN_ID)

        expect(tx.user.update).toHaveBeenCalledTimes(1)
        expect(tx.user.update.mock.calls[0][0].data.email).toBe('nikos.new@coop.gr')
        expect(recordedRows()).toEqual([
          expect.objectContaining({ field: 'email', oldValue: 'Nikos.Rider@Coop.GR', newValue: 'nikos.new@coop.gr' }),
        ])
        expect(mailService.send).toHaveBeenCalledTimes(1)
        expect(mailService.send.mock.calls[0][0].to).toBe('Nikos.Rider@Coop.GR')
      })
    })

    // Row 108 review (ruling: "Input edges answering 500"): `email: null` reads as not sent.
    describe('`email: null` (row 108 review)', () => {
      test('alone, it is not an error and changes nothing', async () => {
        const rider = courierEntity()
        courierDomainService.getByIdOrThrow.mockResolvedValue(rider)

        await expect(service.editByAdmin(COURIER_ID, { email: null } as any, ADMIN_ID)).resolves.toBe(rider)

        expect(prisma.$transaction).not.toHaveBeenCalled()
        expect(tx.user.update).not.toHaveBeenCalled()
        expect(accounts.record).not.toHaveBeenCalled()
        expect(mailService.send).not.toHaveBeenCalled()
        expect(cacheService.delete).not.toHaveBeenCalled()
        expect(userDomainService.findUserWithEmailIgnoringCase).not.toHaveBeenCalled()
      })

      test('beside another field, that field is saved and the email is left alone', async () => {
        await service.editByAdmin(COURIER_ID, { email: null, firstName: 'Nikolaos' } as any, ADMIN_ID)

        expect(tx.courier.update).toHaveBeenCalledWith({ where: { id: COURIER_ID }, data: { firstName: 'Nikolaos' } })
        expect(tx.user.update).not.toHaveBeenCalled()
        expect(recordedRows().map((row) => row.field)).toEqual(['firstName'])
        expect(mailService.send).not.toHaveBeenCalled()
      })

      test('an empty or blank email is not sent either (the login keeps its email)', async () => {
        await service.editByAdmin(COURIER_ID, { email: '   ' }, ADMIN_ID)

        expect(prisma.$transaction).not.toHaveBeenCalled()
        expect(accounts.record).not.toHaveBeenCalled()
      })
    })

    // Row 108 review (ruling: "Changing the email of a login that is also an admin"): refused, as the set
    // password route refuses it, because a changed email ends every session of that login.
    describe('a login that is also an admin (row 108 review)', () => {
      beforeEach(() => {
        prisma.courier.findUnique.mockResolvedValue(
          storedRow({ user: { id: USER_ID, email: 'nikos@coop.gr', role: [EnumUserRole.COURIER, EnumUserRole.ADMIN] } })
        )
      })

      test("the rider's roles are read with the row", async () => {
        await service.editByAdmin(COURIER_ID, { firstName: 'Nikolaos' }, ADMIN_ID)

        const query = prisma.courier.findUnique.mock.calls[0][0]
        expect(query.where).toEqual({ id: COURIER_ID })
        expect(query.include.user.select).toMatchObject({ id: true, email: true, role: true })
      })

      test('a changed email answers 409 with the sentence, and nothing is written, recorded, dropped or mailed', async () => {
        const call = service.editByAdmin(COURIER_ID, { email: 'nikos.new@coop.gr', firstName: 'Nikolaos' }, ADMIN_ID)
        await expect(call).rejects.toBeInstanceOf(ConflictException)
        await expect(call).rejects.toMatchObject({
          status: 409,
          message: 'This login is also an admin. Take the admin role away first.',
        })

        expect(prisma.$transaction).not.toHaveBeenCalled()
        expect(tx.user.update).not.toHaveBeenCalled()
        expect(tx.courier.update).not.toHaveBeenCalled()
        expect(accounts.record).not.toHaveBeenCalled()
        expect(cacheService.delete).not.toHaveBeenCalled()
        expect(mailService.send).not.toHaveBeenCalled()
      })

      test('refused before the address is looked up, so a taken address is not what the admin is told', async () => {
        userDomainService.findUserWithEmailIgnoringCase.mockResolvedValue({ id: 'user-other', email: 'taken@coop.gr' })

        await expect(service.editByAdmin(COURIER_ID, { email: 'taken@coop.gr' }, ADMIN_ID)).rejects.toMatchObject({
          status: 409,
          message: 'This login is also an admin. Take the admin role away first.',
        })
      })

      test('its other fields can still be edited, and its own email sent back unchanged is fine', async () => {
        await expect(
          service.editByAdmin(COURIER_ID, { email: 'NIKOS@coop.gr', phoneNumber: '+306911111111' }, ADMIN_ID)
        ).resolves.toBeInstanceOf(CourierEntity)

        expect(tx.courier.update).toHaveBeenCalledWith({
          where: { id: COURIER_ID },
          data: { phoneNumber: '+306911111111' },
        })
        expect(tx.user.update).not.toHaveBeenCalled()
        expect(recordedRows().map((row) => row.field)).toEqual(['phoneNumber'])
      })
    })

    test("another account's email, in any capitals, is refused, and nothing is written, recorded or mailed", async () => {
      userDomainService.findUserWithEmailIgnoringCase.mockResolvedValue({ id: 'user-other', email: 'Taken@Coop.gr' })

      const call = service.editByAdmin(COURIER_ID, { email: 'TAKEN@coop.gr', firstName: 'Nikolaos' }, ADMIN_ID)
      await expect(call).rejects.toBeInstanceOf(errors.CourierEmailTakenException)
      await expect(call).rejects.toThrow('That email is already used by another account.')

      expect(userDomainService.findUserWithEmailIgnoringCase).toHaveBeenCalledWith('taken@coop.gr')
      expect(prisma.$transaction).not.toHaveBeenCalled()
      expect(accounts.record).not.toHaveBeenCalled()
      expect(mailService.send).not.toHaveBeenCalled()
    })

    test('a changed email sets credentialsChangedAt (ending the sessions) and keeps the password', async () => {
      const before = Date.now()
      await service.editByAdmin(COURIER_ID, { email: 'nikos.new@coop.gr' }, ADMIN_ID)

      const data = tx.user.update.mock.calls[0][0].data
      expect(data.credentialsChangedAt).toBeInstanceOf(Date)
      expect(data.credentialsChangedAt.getTime()).toBeGreaterThanOrEqual(before)
      expect(data).not.toHaveProperty('password')
      expect(Object.keys(data).sort()).toEqual(['credentialsChangedAt', 'email'])
    })

    test('the email and the other fields are saved in one transaction with their rows', async () => {
      await service.editByAdmin(COURIER_ID, { email: 'nikos.new@coop.gr', firstName: 'Nikolaos' }, ADMIN_ID)

      expect(prisma.$transaction).toHaveBeenCalledTimes(1)
      expect(tx.courier.update).toHaveBeenCalledWith({ where: { id: COURIER_ID }, data: { firstName: 'Nikolaos' } })
      expect(tx.user.update).toHaveBeenCalledTimes(1)
      expect(recordedRows().map((row) => row.field).sort()).toEqual(['email', 'firstName'])
      // The email never goes into the Courier row.
      expect(tx.courier.update.mock.calls[0][0].data).not.toHaveProperty('email')
    })

    test('a changed email drops every password reset key of the user', async () => {
      await service.editByAdmin(COURIER_ID, { email: 'nikos.new@coop.gr' }, ADMIN_ID)

      const dropped = cacheService.delete.mock.calls.map((call) => call[0] as string)
      expect(dropped).toContain(`password-reset:${USER_ID}`)
      expect([...dropped].sort()).toEqual(Object.values(resetKeys(USER_ID)).sort())
    })

    test('a changed email mails the OLD address, naming the co-op and the new address', async () => {
      await service.editByAdmin(COURIER_ID, { email: 'nikos.new@coop.gr' }, ADMIN_ID)

      expect(mailService.send).toHaveBeenCalledTimes(1)
      const mail = mailService.send.mock.calls[0][0]
      expect(mail.to).toBe('nikos@coop.gr')
      expect(mail.to).not.toBe('nikos.new@coop.gr')
      expect(mail.text).toBe(
        'Your login email for Volos Riders Co-op was changed to nikos.new@coop.gr. If you did not expect this, contact the co-op.'
      )
      // Sent only once the change is saved.
      expect(order.indexOf('tx.user.update')).toBeLessThan(order.indexOf('mail.send'))
    })

    test('a changed email mails the notice in the rider user language (Greek when language is el)', async () => {
      prisma.user!.findUnique.mockResolvedValue({ id: USER_ID, language: 'el' })

      await service.editByAdmin(COURIER_ID, { email: 'nikos.new@coop.gr' }, ADMIN_ID)

      expect(mailService.send).toHaveBeenCalledTimes(1)
      const mail = mailService.send.mock.calls[0][0]
      expect(mail.text).toBe(
        'Το email σύνδεσής σας για Volos Riders Co-op άλλαξε σε nikos.new@coop.gr. Αν δεν το περιμένατε, επικοινωνήστε με τον συνεταιρισμό.'
      )
      expect(mail.subject).toBe('Το email σύνδεσής σας για Volos Riders Co-op άλλαξε')
    })

    test('with no co-op name stored, the notice says "the co-op"', async () => {
      configDomainService.instanceConfig.getDetails.mockResolvedValue({})

      await service.editByAdmin(COURIER_ID, { email: 'nikos.new@coop.gr' }, ADMIN_ID)

      expect(mailService.send.mock.calls[0][0].text).toBe(
        'Your login email for the co-op was changed to nikos.new@coop.gr. If you did not expect this, contact the co-op.'
      )
    })

    test('with mail off, the change is still saved and recorded, and no mail is tried', async () => {
      mailService.isConfigured.mockReturnValue(false)

      await service.editByAdmin(COURIER_ID, { email: 'nikos.new@coop.gr' }, ADMIN_ID)

      expect(tx.user.update).toHaveBeenCalledTimes(1)
      expect(recordedRows()).toHaveLength(1)
      expect(mailService.send).not.toHaveBeenCalled()
    })

    test('a mail that fails does not undo or fail the edit, and no address is logged', async () => {
      mailService.send.mockRejectedValue(new Error('SMTP refused nikos@coop.gr'))

      await expect(service.editByAdmin(COURIER_ID, { email: 'nikos.new@coop.gr' }, ADMIN_ID)).resolves.toBeInstanceOf(
        CourierEntity
      )
      expect(tx.user.update).toHaveBeenCalledTimes(1)
      expect(logged.join('\n')).not.toContain('nikos@coop.gr')
      expect(logged.join('\n')).not.toContain('nikos.new@coop.gr')
    })

    test('an edit that does not change the email mails nobody and ends no session', async () => {
      await service.editByAdmin(COURIER_ID, { firstName: 'Nikolaos' }, ADMIN_ID)

      expect(tx.user.update).not.toHaveBeenCalled()
      expect(mailService.send).not.toHaveBeenCalled()
      expect(cacheService.delete).not.toHaveBeenCalled()
    })
  })

  // Row 301 (spec 0078, AC-18): a deactivated rider whose login was erased gets a new email only from Reactivate,
  // which also settles their waiting erase request. Edit details refuses a new email with 400 ACCOUNT_NEEDS_EMAIL
  // before changing anything, while other details remain editable and riders with a login (or active riders with no
  // login) can still have their email changed.
  describe('editByAdmin: a deactivated rider whose login was erased (row 301, spec 0078 AC-18)', () => {
    const DEACTIVATED_AT = new Date('2026-11-21T09:00:00Z')

    // A rider who left and had their login erased at their request: deactivatedAt is set and user.email is null.
    const erasedLoginRider = (overrides: Record<string, unknown> = {}) =>
      storedRow({
        deactivatedAt: DEACTIVATED_AT,
        user: { id: USER_ID, email: null, role: [EnumUserRole.COURIER] },
        ...overrides,
      })

    const refusalOf = async (call: Promise<unknown>) => {
      let caught: unknown
      try {
        await call
      } catch (error) {
        caught = error
      }
      return caught
    }

    test('giving a new email is refused with 400 ACCOUNT_SENTENCES.needsEmail, mapped to code ACCOUNT_NEEDS_EMAIL in en and el', async () => {
      prisma.courier.findUnique.mockResolvedValue(erasedLoginRider())

      const caught = await refusalOf(service.editByAdmin(COURIER_ID, { email: '  Nikos.Back@Coop.GR ' }, ADMIN_ID))

      expect(caught).toBeInstanceOf(BadRequestException)
      expect((caught as BadRequestException).getStatus()).toBe(400)
      expect((caught as BadRequestException).message).toBe(ACCOUNT_SENTENCES.needsEmail)

      // Run the thrown exception through the real HttpExceptionFilter to confirm the wire code and both languages.
      const mockResponse = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() }
      const mockHost = {
        getType: () => 'http',
        switchToHttp: () => ({
          getResponse: () => mockResponse as unknown as Response,
          getRequest: () => ({}),
          getNext: () => ({}),
        }),
      } as unknown as ArgumentsHost
      new HttpExceptionFilter().catch(caught as BadRequestException, mockHost)

      expect(mockResponse.status).toHaveBeenCalledWith(400)
      expect(mockResponse.json).toHaveBeenCalledWith(
        expect.objectContaining({
          statusCode: 400,
          message: ACCOUNT_SENTENCES.needsEmail,
          code: 'ACCOUNT_NEEDS_EMAIL',
        })
      )
      expect(ERROR_SENTENCE_CODES).toContainEqual([ACCOUNT_SENTENCES.needsEmail, 'ACCOUNT_NEEDS_EMAIL'])
      expect(en.server.error.ACCOUNT_NEEDS_EMAIL).toBe(ACCOUNT_SENTENCES.needsEmail)
      expect(el.server.error.ACCOUNT_NEEDS_EMAIL).toMatch(/[\u0370-\u03FF\u1F00-\u1FFF]/)
    })

    test('a refused edit with name, phone, delivery setting and status OFFLINE changes nothing at all', async () => {
      prisma.courier.findUnique.mockResolvedValue(erasedLoginRider())
      // Even if the typed email belongs to another account, the refusal happens before any email lookup is acted on.
      userDomainService.findUserWithEmailIgnoringCase.mockResolvedValue({ id: 'user-other', email: 'taken@coop.gr' })

      const caught = await refusalOf(
        service.editByAdmin(
          COURIER_ID,
          {
            firstName: 'Nikolaos',
            lastName: 'Papadopoulos',
            phoneNumber: '+306911111111',
            deliverySetting: EnumCourierDeliverySetting.AUTO_ACCEPT,
            status: EnumCourierStatus.OFFLINE,
            email: 'taken@coop.gr',
          },
          ADMIN_ID
        )
      )

      expect(caught).toBeInstanceOf(BadRequestException)
      expect((caught as BadRequestException).getStatus()).toBe(400)
      expect((caught as BadRequestException).message).toBe(ACCOUNT_SENTENCES.needsEmail)

      expect(courierDomainService.changeStatus).not.toHaveBeenCalled()
      expect(courierStatusNoticeService.afterChange).not.toHaveBeenCalled()
      expect(deliveryEventService.handleCourierStatusChanged).not.toHaveBeenCalled()
      expect(prisma.$transaction).not.toHaveBeenCalled()
      expect(tx.courier.update).not.toHaveBeenCalled()
      expect(tx.user.update).not.toHaveBeenCalled()
      expect(tx.user.updateMany).not.toHaveBeenCalled()
      expect(prisma.courier.update).not.toHaveBeenCalled()
      expect(courierDomainService.update).not.toHaveBeenCalled()
      expect(accounts.record).not.toHaveBeenCalled()
      expect(userDomainService.findUserWithEmailIgnoringCase).not.toHaveBeenCalled()
      expect(courierRepository.findByPhoneNumber).not.toHaveBeenCalled()
      expect(cacheService.delete).not.toHaveBeenCalled()
      expect(mailService.send).not.toHaveBeenCalled()
      expect(order).toEqual([])
    })

    test('refuses before the status check (even ONLINE) and before the admin-role check, changing nothing', async () => {
      prisma.courier.findUnique.mockResolvedValue(
        erasedLoginRider({ user: { id: USER_ID, email: null, role: [EnumUserRole.COURIER, EnumUserRole.ADMIN] } })
      )

      const caught = await refusalOf(
        service.editByAdmin(
          COURIER_ID,
          { status: EnumCourierStatus.ONLINE, email: 'nikos.back@coop.gr' },
          ADMIN_ID
        )
      )

      expect(caught).toBeInstanceOf(BadRequestException)
      expect((caught as BadRequestException).message).toBe(ACCOUNT_SENTENCES.needsEmail)
      expect(courierDomainService.changeStatus).not.toHaveBeenCalled()
      expect(courierStatusNoticeService.afterChange).not.toHaveBeenCalled()
      expect(prisma.$transaction).not.toHaveBeenCalled()
      expect(accounts.record).not.toHaveBeenCalled()
    })

    test.each<[string, Record<string, unknown>]>([
      ['left out', {}],
      ['null', { email: null }],
      ['empty', { email: '' }],
      ['only spaces', { email: '   ' }],
    ])(
      'other details can still be edited when email is %s: saved and recorded, login stays erased',
      async (_label, emailInput) => {
        prisma.courier.findUnique.mockResolvedValue(erasedLoginRider())

        const result = await service.editByAdmin(
          COURIER_ID,
          {
            ...emailInput,
            firstName: 'Nikolaos',
            phoneNumber: '+306911111111',
            deliverySetting: EnumCourierDeliverySetting.AUTO_ACCEPT,
            status: EnumCourierStatus.OFFLINE,
          } as any,
          ADMIN_ID
        )

        expect(result).toBeInstanceOf(CourierEntity)
        expect(courierDomainService.changeStatus).toHaveBeenCalledWith(
          COURIER_ID,
          EnumCourierStatus.OFFLINE,
          EnumCourierStatusChangeCause.ADMIN,
          ADMIN_ID
        )
        expect(courierStatusNoticeService.afterChange).toHaveBeenCalledTimes(1)
        expect(tx.courier.update).toHaveBeenCalledWith({
          where: { id: COURIER_ID },
          data: {
            firstName: 'Nikolaos',
            phoneNumber: '+306911111111',
            deliverySetting: EnumCourierDeliverySetting.AUTO_ACCEPT,
          },
        })
        expect(tx.user.update).not.toHaveBeenCalled()
        expect(userDomainService.findUserWithEmailIgnoringCase).not.toHaveBeenCalled()
        expect(mailService.send).not.toHaveBeenCalled()
        expect(recordedRows().map((row) => row.field).sort()).toEqual([
          'deliverySetting',
          'firstName',
          'phoneNumber',
        ])
      }
    )

    test.each<[string, unknown]>([
      ['null', null],
      ['empty', ''],
      ['only spaces', '   '],
    ])('sending only %s email with no other change does not refuse and writes nothing', async (_label, email) => {
      prisma.courier.findUnique.mockResolvedValue(erasedLoginRider())

      await expect(service.editByAdmin(COURIER_ID, { email } as any, ADMIN_ID)).resolves.toBeInstanceOf(CourierEntity)
      expect(prisma.$transaction).not.toHaveBeenCalled()
      expect(tx.user.update).not.toHaveBeenCalled()
      expect(accounts.record).not.toHaveBeenCalled()
    })

    test('a deactivated rider who still has a login can still have their email changed', async () => {
      prisma.courier.findUnique.mockResolvedValue(
        storedRow({
          deactivatedAt: DEACTIVATED_AT,
          user: { id: USER_ID, email: 'nikos@coop.gr', role: [EnumUserRole.COURIER] },
        })
      )

      await expect(service.editByAdmin(COURIER_ID, { email: '  Nikos.New@Coop.GR ' }, ADMIN_ID)).resolves.toBeInstanceOf(
        CourierEntity
      )

      expect(userDomainService.findUserWithEmailIgnoringCase).toHaveBeenCalledWith('nikos.new@coop.gr')
      expect(tx.user.update).toHaveBeenCalledTimes(1)
      expect(tx.user.update).toHaveBeenCalledWith({
        where: { id: USER_ID },
        data: { email: 'nikos.new@coop.gr', credentialsChangedAt: expect.any(Date) },
      })
      expect(recordedRows()).toEqual([
        {
          courierId: COURIER_ID,
          actorUserId: ADMIN_ID,
          actorIsRider: false,
          kind: EnumCourierAccountChangeKind.FIELD_EDITED,
          field: 'email',
          oldValue: 'nikos@coop.gr',
          newValue: 'nikos.new@coop.gr',
        },
      ])
      expect(mailService.send).toHaveBeenCalledTimes(1)
      expect(mailService.send.mock.calls[0][0].to).toBe('nikos@coop.gr')
    })

    test('an active rider who has a login can still have their email changed', async () => {
      prisma.courier.findUnique.mockResolvedValue(
        storedRow({
          deactivatedAt: null,
          user: { id: USER_ID, email: 'nikos@coop.gr', role: [EnumUserRole.COURIER] },
        })
      )

      await expect(service.editByAdmin(COURIER_ID, { email: 'nikos.new@coop.gr' }, ADMIN_ID)).resolves.toBeInstanceOf(
        CourierEntity
      )

      expect(tx.user.update).toHaveBeenCalledWith({
        where: { id: USER_ID },
        data: { email: 'nikos.new@coop.gr', credentialsChangedAt: expect.any(Date) },
      })
      expect(recordedRows()).toEqual([
        expect.objectContaining({ field: 'email', oldValue: 'nikos@coop.gr', newValue: 'nikos.new@coop.gr' }),
      ])
    })

    test('an active rider with no login email can still be given one (Reactivate would not take them)', async () => {
      prisma.courier.findUnique.mockResolvedValue(
        storedRow({
          deactivatedAt: null,
          user: { id: USER_ID, email: null, role: [EnumUserRole.COURIER] },
        })
      )

      await expect(service.editByAdmin(COURIER_ID, { email: '  Nikos.New@Coop.GR ' }, ADMIN_ID)).resolves.toBeInstanceOf(
        CourierEntity
      )

      expect(userDomainService.findUserWithEmailIgnoringCase).toHaveBeenCalledWith('nikos.new@coop.gr')
      expect(tx.user.update).toHaveBeenCalledTimes(1)
      expect(tx.user.update).toHaveBeenCalledWith({
        where: { id: USER_ID },
        data: { email: 'nikos.new@coop.gr', credentialsChangedAt: expect.any(Date) },
      })
      expect(recordedRows()).toEqual([
        {
          courierId: COURIER_ID,
          actorUserId: ADMIN_ID,
          actorIsRider: false,
          kind: EnumCourierAccountChangeKind.FIELD_EDITED,
          field: 'email',
          oldValue: null,
          newValue: 'nikos.new@coop.gr',
        },
      ])
      expect(cacheService.delete).toHaveBeenCalledWith(`password-reset:${USER_ID}`)
      // There was no previous email address to notify.
      expect(mailService.send).not.toHaveBeenCalled()
    })
  })

  describe('editByAdmin: the status (spec 0040, spec 0002, cross check 7)', () => {
    test('goes first, through changeStatus with cause ADMIN and the admin id, then ends open offers, before the fields are saved', async () => {
      await service.editByAdmin(COURIER_ID, { status: EnumCourierStatus.OFFLINE, firstName: 'Nikolaos' }, ADMIN_ID)

      expect(courierDomainService.changeStatus).toHaveBeenCalledWith(
        COURIER_ID,
        EnumCourierStatus.OFFLINE,
        EnumCourierStatusChangeCause.ADMIN,
        ADMIN_ID
      )
      expect(deliveryEventService.handleCourierStatusChanged).toHaveBeenCalledWith(COURIER_ID, EnumCourierStatus.OFFLINE)
      expect(order.slice(0, 3)).toEqual(['changeStatus', 'handleCourierStatusChanged', 'tx.courier.update'])
      // The status is written only by changeStatus, never with the fields.
      expect(tx.courier.update.mock.calls[0][0].data).not.toHaveProperty('status')
    })

    test('with no status in the edit, the status is not touched', async () => {
      await service.editByAdmin(COURIER_ID, { firstName: 'Nikolaos' }, ADMIN_ID)

      expect(courierDomainService.changeStatus).not.toHaveBeenCalled()
      expect(deliveryEventService.handleCourierStatusChanged).not.toHaveBeenCalled()
    })

    test.each([EnumCourierStatus.ONLINE, EnumCourierStatus.LAST_CALL])(
      'a deactivated rider cannot be set %s: 409 with the sentence, and nothing is changed',
      async (status) => {
        prisma.courier.findUnique.mockResolvedValue(storedRow({ deactivatedAt: new Date('2026-11-21T09:00:00Z') }))

        const call = service.editByAdmin(COURIER_ID, { status, firstName: 'Nikolaos' }, ADMIN_ID)
        await expect(call).rejects.toBeInstanceOf(ConflictException)
        await expect(call).rejects.toMatchObject({ status: 409, message: "This rider's account is deactivated." })

        expect(courierDomainService.changeStatus).not.toHaveBeenCalled()
        expect(deliveryEventService.handleCourierStatusChanged).not.toHaveBeenCalled()
        expect(prisma.$transaction).not.toHaveBeenCalled()
        expect(accounts.record).not.toHaveBeenCalled()
      }
    )

    test('a deactivated rider can still be set Offline, and their details can still be edited', async () => {
      prisma.courier.findUnique.mockResolvedValue(storedRow({ deactivatedAt: new Date('2026-11-21T09:00:00Z') }))

      await service.editByAdmin(COURIER_ID, { status: EnumCourierStatus.OFFLINE, lastName: 'Papadopoulos' }, ADMIN_ID)

      expect(courierDomainService.changeStatus).toHaveBeenCalledWith(
        COURIER_ID,
        EnumCourierStatus.OFFLINE,
        EnumCourierStatusChangeCause.ADMIN,
        ADMIN_ID
      )
      expect(recordedRows().map((row) => row.field)).toEqual(['lastName'])
    })

    test('an active rider can be set Online', async () => {
      await service.editByAdmin(COURIER_ID, { status: EnumCourierStatus.ONLINE }, ADMIN_ID)

      expect(courierDomainService.changeStatus).toHaveBeenCalledWith(
        COURIER_ID,
        EnumCourierStatus.ONLINE,
        EnumCourierStatusChangeCause.ADMIN,
        ADMIN_ID
      )
    })
  })

  describe('changeOwnPassword (AC-8, cross check 13)', () => {
    const rider = courierEntity({ status: EnumCourierStatus.ONLINE })
    const TRIES_KEY = `password-change-tries:${USER_ID}`

    const expectNoPasswordWritten = () => {
      expect(passwordService.hash).not.toHaveBeenCalled()
      expect(prisma.$transaction).not.toHaveBeenCalled()
      expect(tx.user.update).not.toHaveBeenCalled()
      expect(tx.user.updateMany).not.toHaveBeenCalled()
      expect(accounts.record).not.toHaveBeenCalled()
      expect(authDomainService.sessionForRiderLogin).not.toHaveBeenCalled()
      expect(tx.courierLogin.deleteMany).not.toHaveBeenCalled()
      expect(courierDeviceRepository.deleteByTokens).not.toHaveBeenCalled()
    }

    test('a wrong current password answers 400 with the sentence, is counted for an hour, and changes nothing', async () => {
      const call = service.changeOwnPassword(rider, { currentPassword: 'not-it', newPassword: 'a-new-password' }, 'login-1')
      await expect(call).rejects.toBeInstanceOf(BadRequestException)
      await expect(call).rejects.toMatchObject({ status: 400, message: 'Your current password is not right.' })

      expect(cacheService.increment).toHaveBeenCalledTimes(1)
      expect(cacheService.increment).toHaveBeenCalledWith(TRIES_KEY, 3600)
      expectNoPasswordWritten()
    })

    test('the count is per rider', async () => {
      userDomainService.findById.mockResolvedValue(storedUser({ id: 'user-other' }))

      await expect(
        service.changeOwnPassword(rider, { currentPassword: 'not-it', newPassword: 'a-new-password' }, 'login-1')
      ).rejects.toBeInstanceOf(BadRequestException)
      expect(cacheService.increment).toHaveBeenCalledWith('password-change-tries:user-other', 3600)
    })

    test('after 5 wrong tries in the hour: 400 "Too many wrong passwords", even with the right current password, and nothing is compared', async () => {
      cacheService.get.mockResolvedValue(5)

      const call = service.changeOwnPassword(rider, { currentPassword: 'current-password', newPassword: 'a-new-password' }, 'login-1')
      await expect(call).rejects.toBeInstanceOf(BadRequestException)
      await expect(call).rejects.toMatchObject({ status: 400, message: 'Too many wrong passwords. Try again in an hour.' })

      expect(cacheService.get).toHaveBeenCalledWith(TRIES_KEY)
      expect(passwordService.compare).not.toHaveBeenCalled()
      expectNoPasswordWritten()
    })

    test('with 4 wrong tries so far, the fifth try is still heard: the right password changes it', async () => {
      cacheService.get.mockResolvedValue(4)

      await expect(
        service.changeOwnPassword(rider, { currentPassword: 'current-password', newPassword: 'a-new-password' }, 'login-1')
      ).resolves.toBeDefined()
      expect(tx.user.updateMany).toHaveBeenCalledTimes(1)
    })

    test('a new password equal to the current one answers 400 with the sentence, is not counted as a wrong try, and changes nothing', async () => {
      const call = service.changeOwnPassword(rider, {
        currentPassword: 'current-password',
        newPassword: 'current-password',
      }, 'login-1')
      await expect(call).rejects.toBeInstanceOf(BadRequestException)
      await expect(call).rejects.toMatchObject({
        status: 400,
        message: 'Your new password must be different from the current one.',
      })

      expect(cacheService.increment).not.toHaveBeenCalled()
      expectNoPasswordWritten()
    })

    test('a rider whose password was cleared (after a reactivation) cannot use this door: 400, nothing changed', async () => {
      userDomainService.findById.mockResolvedValue(storedUser({ password: null }))

      const call = service.changeOwnPassword(rider, { currentPassword: '', newPassword: 'a-new-password' }, 'login-1')
      await expect(call).rejects.toBeInstanceOf(BadRequestException)
      expectNoPasswordWritten()
    })

    test('success: stores the hash of the new password and sets credentialsChangedAt, in one transaction with the record', async () => {
      const before = Date.now()
      await service.changeOwnPassword(rider, { currentPassword: 'current-password', newPassword: 'a-new-password' }, 'login-1')

      expect(passwordService.hash).toHaveBeenCalledWith('a-new-password')
      expect(prisma.$transaction).toHaveBeenCalledTimes(1)
      expect(accounts.lockForEdit).toHaveBeenCalledWith(COURIER_ID, tx)
      expect(tx.user.updateMany).toHaveBeenCalledTimes(1)
      const update = tx.user.updateMany.mock.calls[0][0]
      expect(update.where).toEqual({ id: USER_ID, password: 'hash-of-current' })
      expect(update.data.password).toBe('hash-of-new')
      expect(update.data.credentialsChangedAt).toBeInstanceOf(Date)
      expect(update.data.credentialsChangedAt.getTime()).toBeGreaterThanOrEqual(before)
      expect(accounts.record.mock.calls[0][1]).toBe(tx)
    })

    test('success: passes a transaction timeout longer than the 60 s a rider erase at request may take (row 323)', async () => {
      await service.changeOwnPassword(rider, { currentPassword: 'current-password', newPassword: 'a-new-password' }, 'login-1')

      expect(prisma.$transaction).toHaveBeenCalledTimes(1)
      const options = prisma.$transaction.mock.calls[0]?.[1] as { timeout?: number } | undefined
      expect(options?.timeout).toBeGreaterThan(60_000)
    })

    test('success: records PASSWORD_CHANGED by the rider, with no admin and no password in the row (AC-5)', async () => {
      await service.changeOwnPassword(rider, { currentPassword: 'current-password', newPassword: 'a-new-password' }, 'login-1')

      const rows = recordedRows()
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({
        courierId: COURIER_ID,
        actorUserId: null,
        actorIsRider: true,
        kind: EnumCourierAccountChangeKind.PASSWORD_CHANGED,
      })
      const written = JSON.stringify(rows)
      expect(written).not.toContain('a-new-password')
      expect(written).not.toContain('current-password')
      expect(written).not.toContain('hash-of-new')
      expect(written).not.toContain('hash-of-current')
    })

    test("success: the other phones' logins are deleted in the transaction, this phone's login gets a new expiresAt, and only the other connections are closed (spec 0117 AC-12)", async () => {
      await service.changeOwnPassword(
        rider,
        {
          currentPassword: 'current-password',
          newPassword: 'a-new-password',
        },
        'login-1'
      )

      // This phone's sign in stays with a new expiresAt; the other phones' sign ins go (taking their devices by cascade).
      expect(tx.courierLogin.updateMany).toHaveBeenCalledWith({
        where: { id: 'login-1', courierId: COURIER_ID },
        data: { expiresAt: new Date('2027-01-31T00:00:00Z') },
      })
      expect(tx.courierLogin.deleteMany).toHaveBeenCalledWith({
        where: { courierId: COURIER_ID, id: { not: 'login-1' } },
      })
      // Replaces the old post-commit device pruning by pushToken.
      expect(courierDeviceRepository.findTokensForCourier).not.toHaveBeenCalled()
      expect(courierDeviceRepository.deleteByTokens).not.toHaveBeenCalled()
      expect(courierDeviceRepository.deleteAllForCourier).not.toHaveBeenCalled()
      expect(websocketDispatcher.disconnectOtherLogins).toHaveBeenCalledWith(USER_ID, 'login-1')
      expect(websocketDispatcher.disconnectUser).not.toHaveBeenCalled()
    })

    test('when this phone was signed out meanwhile (login row gone), throws SignedOutException and deletes no other logins', async () => {
      tx.courierLogin.updateMany.mockResolvedValue({ count: 0 })

      await expect(
        service.changeOwnPassword(
          rider,
          { currentPassword: 'current-password', newPassword: 'a-new-password' },
          'login-1'
        )
      ).rejects.toMatchObject({ code: 'SIGNED_OUT', statusCode: 401 })
      expect(tx.courierLogin.deleteMany).not.toHaveBeenCalled()
      expect(authDomainService.sessionForRiderLogin).not.toHaveBeenCalled()
    })

    test('success: the rider is not set Offline and is not cut off', async () => {
      await service.changeOwnPassword(
        rider,
        {
          currentPassword: 'current-password',
          newPassword: 'a-new-password',
        },
        'login-1'
      )

      expect(courierCutOffService.cutOff).not.toHaveBeenCalled()
      expect(courierDomainService.changeStatus).not.toHaveBeenCalled()
      expect(deliveryEventService.handleCourierStatusChanged).not.toHaveBeenCalled()
    })

    test('success: returns a fresh session on the same loginId, made after the password was saved', async () => {
      const reloaded = storedUser({ password: 'hash-of-new' })
      userDomainService.findById.mockResolvedValueOnce(storedUser()).mockResolvedValue(reloaded)
      authDomainService.sessionForRiderLogin.mockImplementation(async (user: unknown) => {
        order.push('sessionForRiderLogin')
        return { user, session: { accessToken: 'fresh-access', refreshToken: 'fresh-refresh' } }
      })

      const result = await service.changeOwnPassword(
        rider,
        {
          currentPassword: 'current-password',
          newPassword: 'a-new-password',
        },
        'login-1'
      )

      expect(result).toEqual({ user: reloaded, session: { accessToken: 'fresh-access', refreshToken: 'fresh-refresh' } })
      expect(authDomainService.sessionForRiderLogin).toHaveBeenCalledTimes(1)
      expect(authDomainService.sessionForRiderLogin).toHaveBeenCalledWith(reloaded, 'login-1')
      expect(order.indexOf('tx.user.updateMany')).toBeGreaterThanOrEqual(0)
      expect(order.indexOf('tx.user.updateMany')).toBeLessThan(order.indexOf('sessionForRiderLogin'))
    })

    test('success: the count of wrong tries is cleared', async () => {
      await service.changeOwnPassword(rider, { currentPassword: 'current-password', newPassword: 'a-new-password' }, 'login-1')
      expect(cacheService.delete).toHaveBeenCalledWith(TRIES_KEY)
    })

    test('success even when closing the other live connections throws: the password is saved and the session returned', async () => {
      const socketError = new Error('socket down')
      websocketDispatcher.disconnectOtherLogins.mockRejectedValue(socketError)

      const result = await service.changeOwnPassword(
        rider,
        {
          currentPassword: 'current-password',
          newPassword: 'a-new-password',
        },
        'login-1'
      )

      expect(result.session).toEqual({ accessToken: 'fresh-access', refreshToken: 'fresh-refresh' })
      expect(tx.user.updateMany).toHaveBeenCalledTimes(1)

      const errorCalls = ((service as any).logger.error as jest.Mock).mock.calls
      expect(errorCalls).toHaveLength(1)

      expect(errorCalls[0]![0]).toBe(
        `Could not close the connections of courier ${rider.id}: ${errorSummaryForLog(socketError)}`
      )
      expect(errorCalls[0]![1]).toBe(describeErrorForLog(socketError).stack)
      expect(errorCalls[0]![1]).not.toBeInstanceOf(Error)
    })

    test('no password, old or new, reaches a log line', async () => {
      await service.changeOwnPassword(rider, { currentPassword: 'current-password', newPassword: 'a-new-password' }, 'login-1')
      await service
        .changeOwnPassword(rider, { currentPassword: 'wrong-guess-1', newPassword: 'a-new-password' }, 'login-1')
        .catch(() => undefined)

      const all = logged.join('\n')
      expect(all).not.toContain('current-password')
      expect(all).not.toContain('a-new-password')
      expect(all).not.toContain('wrong-guess-1')
    })
  })

  describe('recordPasswordChange (AC-5, cross check 10)', () => {
    test("an admin's set password is recorded as PASSWORD_CHANGED by that admin", async () => {
      await service.recordPasswordChange(COURIER_ID, { adminUserId: ADMIN_ID })

      expect(recordedRows()).toEqual([
        expect.objectContaining({
          courierId: COURIER_ID,
          actorUserId: ADMIN_ID,
          actorIsRider: false,
          kind: EnumCourierAccountChangeKind.PASSWORD_CHANGED,
        }),
      ])
    })

    test("a rider's own change is recorded as PASSWORD_CHANGED by the rider, with no admin", async () => {
      await service.recordPasswordChange(COURIER_ID, 'rider')

      expect(recordedRows()).toEqual([
        expect.objectContaining({
          courierId: COURIER_ID,
          actorUserId: null,
          actorIsRider: true,
          kind: EnumCourierAccountChangeKind.PASSWORD_CHANGED,
        }),
      ])
    })

    // Row 108 review (ruling: "The set password route can answer 500 after doing everything"): the password
    // is already saved when the row is written, so a failed write is logged and never thrown.
    test.each<[string, { adminUserId: string } | 'rider']>([
      ["an admin's set password", { adminUserId: ADMIN_ID }],
      ["a rider's own change", 'rider'],
    ])('%s: a record that cannot be written is logged, never thrown', async (_name, actor) => {
      const dbError = new Error('database down')
      accounts.record.mockRejectedValue(dbError)

      await expect(service.recordPasswordChange(COURIER_ID, actor)).resolves.toBeUndefined()

      expect(accounts.record).toHaveBeenCalledTimes(1)
      const errorLines = ((service as any).logger.error as jest.Mock).mock.calls
      expect(errorLines).toHaveLength(1)
      expect(String(errorLines[0][0])).toBe(
        `Could not record the password change of courier ${COURIER_ID}: ${errorSummaryForLog(dbError)}`
      )
      expect(errorLines[0][1]).toBe(describeErrorForLog(dbError).stack)
      expect(errorLines[0][1]).not.toBeInstanceOf(Error)
      if (typeof errorLines[0][1] === 'string') {
        const frames = errorLines[0][1].split('\n')
        expect(frames.length).toBeGreaterThan(0)
        frames.forEach((f: string) => expect(f).toMatch(/^\s+at\s/))
      }
    })

    test('a record that throws at once (not a rejected promise) is not thrown either', async () => {
      accounts.record.mockImplementation(() => {
        throw new Error('no connection')
      })

      await expect(service.recordPasswordChange(COURIER_ID, 'rider')).resolves.toBeUndefined()
    })

    test('a record that is written logs no error', async () => {
      await service.recordPasswordChange(COURIER_ID, { adminUserId: ADMIN_ID })

      expect((service as any).logger.error as jest.Mock).not.toHaveBeenCalled()
    })
  })

  describe('history (AC-5, AC-6, AC-7)', () => {
    test("answers this rider's record as the repository lists it (newest first)", async () => {
      const rows = [{ id: 'change-2' }, { id: 'change-1' }]
      accounts.listFor.mockResolvedValue(rows)

      await expect(service.history(COURIER_ID)).resolves.toBe(rows)
      expect(accounts.listFor).toHaveBeenCalledWith(COURIER_ID)
    })
  })

  describe("the rider's own emergency contact (cross checks 10 and 12)", () => {
    const rider = courierEntity()

    test('is saved on the server, trimmed', async () => {
      await service.setOwnEmergencyContact(rider, '  Maria Rider ', ' +306922222222 ')

      expect(prisma.courier.updateMany).toHaveBeenCalledWith({
        where: { id: COURIER_ID, deactivatedAt: null },
        data: { emergencyContactName: 'Maria Rider', emergencyContactPhone: '+306922222222' },
      })
    })

    test('an empty or missing part is stored as null', async () => {
      await service.setOwnEmergencyContact(rider, '   ', null)

      expect(prisma.courier.updateMany).toHaveBeenCalledWith({
        where: { id: COURIER_ID, deactivatedAt: null },
        data: { emergencyContactName: null, emergencyContactPhone: null },
      })
    })

    test("is not recorded as an account change (it is the rider's own)", async () => {
      await service.setOwnEmergencyContact(rider, 'Maria Rider', '+306922222222')
      expect(accounts.record).not.toHaveBeenCalled()
    })

    test('is read back as name and phone; a rider with none reads nulls', async () => {
      prisma.courier.findUnique.mockResolvedValueOnce({
        emergencyContactName: 'Maria Rider',
        emergencyContactPhone: '+306922222222',
      })
      await expect(service.emergencyContactOf(COURIER_ID)).resolves.toEqual({
        name: 'Maria Rider',
        phone: '+306922222222',
      })

      prisma.courier.findUnique.mockResolvedValueOnce({ emergencyContactName: null, emergencyContactPhone: null })
      await expect(service.emergencyContactOf(COURIER_ID)).resolves.toEqual({ name: null, phone: null })
    })

    // Row 227: the rider's emergency contact phone must be a valid international number (+ and country code).
    test('refuses an uncallable phone ("123") with BadRequestException and writes nothing', async () => {
      let caught: unknown
      try {
        await service.setOwnEmergencyContact(rider, 'New Name', '123')
      } catch (error) {
        caught = error
      }

      expect(caught).toBeInstanceOf(BadRequestException)
      expect((caught as BadRequestException).message).toBe(EMERGENCY_PHONE_NOT_INTERNATIONAL_MESSAGE)
      // Neither the phone nor the name may be written when the phone is refused.
      expect(prisma.courier.updateMany).not.toHaveBeenCalled()
    })

    test('refuses a local phone without + ("6912345678") and writes nothing', async () => {
      await expect(service.setOwnEmergencyContact(rider, 'Maria Rider', '6912345678')).rejects.toThrow(
        BadRequestException
      )
      expect(prisma.courier.updateMany).not.toHaveBeenCalled()
    })

    test('stores a valid formatted number in compact form', async () => {
      await service.setOwnEmergencyContact(rider, 'Maria Rider', ' +30 691 234 5678 ')
      expect(prisma.courier.updateMany).toHaveBeenLastCalledWith({
        where: { id: COURIER_ID, deactivatedAt: null },
        data: { emergencyContactName: 'Maria Rider', emergencyContactPhone: '+306912345678' },
      })

      await service.setOwnEmergencyContact(rider, 'Maria Rider', '(+30) 691-234.5678')
      expect(prisma.courier.updateMany).toHaveBeenLastCalledWith({
        where: { id: COURIER_ID, deactivatedAt: null },
        data: { emergencyContactName: 'Maria Rider', emergencyContactPhone: '+306912345678' },
      })
    })

    test.each([
      ['+3006912345678', '+306912345678'],
      ['123', '123'],
    ])('row 349: a contact stored as %s before the rule is read as %s', async (stored, read) => {
      prisma.courier.findUnique.mockResolvedValueOnce({
        emergencyContactName: 'Maria Rider',
        emergencyContactPhone: stored,
      })
      await expect(service.emergencyContactOf(COURIER_ID)).resolves.toEqual({ name: 'Maria Rider', phone: read })
    })

    test('row 349: a Greek number with an extra 0 is stored without it, and any other +30 0… is refused', async () => {
      await service.setOwnEmergencyContact(rider, 'Maria Rider', '+30 (0)691 234 5678')
      expect(prisma.courier.updateMany).toHaveBeenLastCalledWith({
        where: { id: COURIER_ID, deactivatedAt: null },
        data: { emergencyContactName: 'Maria Rider', emergencyContactPhone: '+306912345678' },
      })

      prisma.courier.updateMany.mockClear()
      await expect(service.setOwnEmergencyContact(rider, 'Maria Rider', '+30 (0)691 234 567')).rejects.toThrow(
        EMERGENCY_PHONE_NOT_INTERNATIONAL_MESSAGE
      )
      expect(prisma.courier.updateMany).not.toHaveBeenCalled()
    })

    test('clearing the phone with "", spaces only, or null stores null and does not throw', async () => {
      for (const blankPhone of ['', '   ', null] as Array<string | null>) {
        prisma.courier.updateMany.mockClear()

        await expect(service.setOwnEmergencyContact(rider, 'Maria Rider', blankPhone)).resolves.toBeUndefined()
        expect(prisma.courier.updateMany).toHaveBeenCalledWith({
          where: { id: COURIER_ID, deactivatedAt: null },
          data: { emergencyContactName: 'Maria Rider', emergencyContactPhone: null },
        })
      }
    })

    test('sends HTTP 400 with code EMERGENCY_PHONE_NOT_INTERNATIONAL through the real HttpExceptionFilter and defines EN/EL copy', async () => {
      let caught: unknown
      try {
        await service.setOwnEmergencyContact(rider, 'Maria Rider', '123')
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(BadRequestException)

      // Minimal Nest ArgumentsHost mock so we can run the thrown exception through the real HttpExceptionFilter.
      const mockResponse = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() }
      const mockHost = {
        getType: () => 'http',
        switchToHttp: () => ({
          getResponse: () => mockResponse as unknown as Response,
          getRequest: () => ({}),
          getNext: () => ({}),
        }),
      } as unknown as ArgumentsHost

      new HttpExceptionFilter().catch(caught as BadRequestException, mockHost)

      expect(mockResponse.status).toHaveBeenCalledWith(400)
      expect(mockResponse.json).toHaveBeenCalledWith(
        expect.objectContaining({
          statusCode: 400,
          message: EMERGENCY_PHONE_NOT_INTERNATIONAL_MESSAGE,
          code: 'EMERGENCY_PHONE_NOT_INTERNATIONAL',
        })
      )

      // Pin the error code mapping and both languages' wording under server.error.
      expect(ERROR_SENTENCE_CODES).toContainEqual([
        EMERGENCY_PHONE_NOT_INTERNATIONAL_MESSAGE,
        'EMERGENCY_PHONE_NOT_INTERNATIONAL',
      ])
      expect(en.server.error.EMERGENCY_PHONE_NOT_INTERNATIONAL).toBe(EMERGENCY_PHONE_NOT_INTERNATIONAL_MESSAGE)
      expect(el.server.error.EMERGENCY_PHONE_NOT_INTERNATIONAL).toBeTruthy()
      expect(el.server.error.EMERGENCY_PHONE_NOT_INTERNATIONAL).toMatch(/[\u0370-\u03FF\u1F00-\u1FFF]/)
      expect(el.server.error.EMERGENCY_PHONE_NOT_INTERNATIONAL).not.toBe(
        en.server.error.EMERGENCY_PHONE_NOT_INTERNATIONAL
      )
    })
  })

  // Scope row 302 (spec 0078, AC-11, AC-18): saveEdit locks the rider and checks erase state again under the lock,
  // taking history oldValues from the locked row and dropping no-op rows when another admin already saved the value.
  describe('editByAdmin: race with an erase or another admin between read and write (row 302)', () => {
    const lockedSnapshot = (overrides: Record<string, unknown> = {}) => ({
      deactivatedAt: null,
      personalErasedAt: null,
      firstName: 'Nikos',
      lastName: 'Rider',
      phoneNumber: '+306900000000',
      emergencyContactName: null,
      emergencyContactPhone: null,
      deliverySetting: EnumCourierDeliverySetting.MANUAL,
      email: 'nikos@coop.gr',
      ...overrides,
    })

    test('clause (3): personalErasedAt set between read and lock answers 409 ACCOUNT_ERASED, writes nothing and leaves no history or log', async () => {
      accounts.lockForEdit.mockResolvedValueOnce(
        lockedSnapshot({
          deactivatedAt: new Date('2021-01-01T00:00:00Z'),
          personalErasedAt: new Date('2026-12-22T02:40:00Z'),
        })
      )

      const call = service.editByAdmin(
        COURIER_ID,
        { firstName: 'Nikolaos', email: 'nikos.new@coop.gr' },
        ADMIN_ID
      )
      await expect(call).rejects.toBeInstanceOf(ConflictException)
      await expect(call).rejects.toMatchObject({ status: 409, message: ACCOUNT_SENTENCES.erased })

      expect(accounts.lockForEdit).toHaveBeenCalledWith(COURIER_ID, tx)
      expect(tx.courier.update).not.toHaveBeenCalled()
      expect(tx.user.update).not.toHaveBeenCalled()
      expect(accounts.record).not.toHaveBeenCalled()
      expect(cacheService.delete).not.toHaveBeenCalled()
      expect(mailService.send).not.toHaveBeenCalled()
      expect(logged).toEqual([])
    })

    test('clause (3): deactivated rider whose login email was erased between read and lock refuses a new email with 400 ACCOUNT_NEEDS_EMAIL', async () => {
      prisma.courier.findUnique.mockResolvedValue(
        storedRow({ deactivatedAt: new Date('2026-11-21T09:00:00Z') })
      )
      accounts.lockForEdit.mockResolvedValueOnce(
        lockedSnapshot({ deactivatedAt: new Date('2026-11-21T09:00:00Z'), email: null })
      )

      const call = service.editByAdmin(
        COURIER_ID,
        { firstName: 'Nikolaos', email: 'nikos.back@coop.gr' },
        ADMIN_ID
      )
      await expect(call).rejects.toBeInstanceOf(BadRequestException)
      await expect(call).rejects.toMatchObject({ status: 400, message: ACCOUNT_SENTENCES.needsEmail })

      expect(tx.courier.update).not.toHaveBeenCalled()
      expect(tx.user.update).not.toHaveBeenCalled()
      expect(accounts.record).not.toHaveBeenCalled()
      expect(cacheService.delete).not.toHaveBeenCalled()
      expect(mailService.send).not.toHaveBeenCalled()
      expect(logged).toEqual([])
    })

    test('clause (4): history oldValue comes from lockForEdit so an erased emergency contact is never written back', async () => {
      // First read still saw the old emergency contact; under the lock it has been erased to null.
      prisma.courier.findUnique.mockResolvedValue(
        storedRow({ emergencyContactName: 'Maria Secret', emergencyContactPhone: '+306922222222' })
      )
      accounts.lockForEdit.mockResolvedValueOnce(
        lockedSnapshot({ emergencyContactName: null, emergencyContactPhone: null })
      )

      await service.editByAdmin(
        COURIER_ID,
        { emergencyContactName: 'Eleni New', emergencyContactPhone: '+306933333333' },
        ADMIN_ID
      )

      expect(recordedRows()).toEqual([
        expect.objectContaining({
          field: 'emergencyContactName',
          oldValue: null,
          newValue: 'Eleni New',
        }),
        expect.objectContaining({
          field: 'emergencyContactPhone',
          oldValue: null,
          newValue: '+306933333333',
        }),
      ])
    })

    test('clause (4): when another admin saved the same value between read and lock, no history row is passed for that field', async () => {
      accounts.lockForEdit.mockResolvedValueOnce(lockedSnapshot({ firstName: 'Nikolaos' }))

      await service.editByAdmin(COURIER_ID, { firstName: 'Nikolaos', lastName: 'Papadopoulos' }, ADMIN_ID)

      expect(recordedRows()).toEqual([
        expect.objectContaining({
          field: 'lastName',
          oldValue: 'Rider',
          newValue: 'Papadopoulos',
        }),
      ])
    })
  })

  // Scope row 322: a refused edit of a rider never saves their status, tells their phone, or ends their open offers.
  describe('editByAdmin: refused edit never saves status (row 322)', () => {
    const expectNothingSavedOrNotified = () => {
      expect(courierDomainService.changeStatus).not.toHaveBeenCalled()
      expect(courierStatusNoticeService.afterChange).not.toHaveBeenCalled()
      expect(deliveryEventService.handleCourierStatusChanged).not.toHaveBeenCalled()
      expect(prisma.$transaction).not.toHaveBeenCalled()
      expect(accounts.record).not.toHaveBeenCalled()
    }

    test('taken email with status and changed name is refused (409) before status, notice, offers, transaction or history', async () => {
      userDomainService.findUserWithEmailIgnoringCase.mockResolvedValue({ id: 'other-user-id' })

      await expect(
        service.editByAdmin(
          COURIER_ID,
          { status: EnumCourierStatus.OFFLINE, firstName: 'Nikolaos', email: 'taken@coop.gr' },
          ADMIN_ID
        )
      ).rejects.toBeInstanceOf(errors.CourierEmailTakenException)

      expectNothingSavedOrNotified()
    })

    test('taken phone with status and changed name is refused (409) before status, notice, offers, transaction or history', async () => {
      courierRepository.findByPhoneNumber.mockResolvedValue({ id: 'other-courier-id' })

      await expect(
        service.editByAdmin(
          COURIER_ID,
          { status: EnumCourierStatus.OFFLINE, firstName: 'Nikolaos', phoneNumber: '+306999999999' },
          ADMIN_ID
        )
      ).rejects.toBeInstanceOf(errors.CourierPhoneTakenException)

      expectNothingSavedOrNotified()
    })

    test("login that is also an admin's with status and changed name is refused (409) before status, notice, offers, transaction or history", async () => {
      prisma.courier.findUnique.mockResolvedValue(
        storedRow({ user: { id: USER_ID, email: 'nikos@coop.gr', role: [EnumUserRole.COURIER, EnumUserRole.ADMIN] } })
      )

      const call = service.editByAdmin(
        COURIER_ID,
        { status: EnumCourierStatus.OFFLINE, firstName: 'Nikolaos', email: 'new-admin@coop.gr' },
        ADMIN_ID
      )
      await expect(call).rejects.toBeInstanceOf(ConflictException)
      await expect(call).rejects.toMatchObject({
        status: 409,
        message: 'This login is also an admin. Take the admin role away first.',
      })

      expectNothingSavedOrNotified()
    })

    test.each([EnumCourierStatus.ONLINE, EnumCourierStatus.LAST_CALL])(
      'deactivated rider given %s with changed name is refused (409) before status, notice, offers, transaction or history',
      async (status) => {
        prisma.courier.findUnique.mockResolvedValue(storedRow({ deactivatedAt: new Date('2026-11-21T09:00:00Z') }))

        const call = service.editByAdmin(COURIER_ID, { status, firstName: 'Nikolaos' }, ADMIN_ID)
        await expect(call).rejects.toBeInstanceOf(ConflictException)
        await expect(call).rejects.toMatchObject({ status: 409, message: RIDER_DEACTIVATED_SENTENCE })

        expectNothingSavedOrNotified()
      }
    )

    test('an edit with only a status still changes it, tells the phone and handles open offers without a detail transaction', async () => {
      const steps: string[] = []
      courierDomainService.changeStatus.mockImplementation(async () => {
        steps.push('changeStatus')
        return { changed: true, fromStatus: EnumCourierStatus.ONLINE }
      })
      courierStatusNoticeService.afterChange.mockImplementation(async () => {
        steps.push('afterChange')
      })
      deliveryEventService.handleCourierStatusChanged.mockImplementation(async () => {
        steps.push('handleCourierStatusChanged')
      })

      await service.editByAdmin(COURIER_ID, { status: EnumCourierStatus.OFFLINE }, ADMIN_ID)

      expect(courierDomainService.changeStatus).toHaveBeenCalledWith(
        COURIER_ID,
        EnumCourierStatus.OFFLINE,
        EnumCourierStatusChangeCause.ADMIN,
        ADMIN_ID
      )
      expect(courierStatusNoticeService.afterChange).toHaveBeenCalledWith(
        COURIER_ID,
        EnumCourierStatus.OFFLINE,
        EnumCourierStatusChangeCause.ADMIN,
        { changed: true, fromStatus: EnumCourierStatus.ONLINE }
      )
      expect(deliveryEventService.handleCourierStatusChanged).toHaveBeenCalledWith(COURIER_ID, EnumCourierStatus.OFFLINE)
      expect(steps).toEqual(['changeStatus', 'afterChange', 'handleCourierStatusChanged'])
      expect(prisma.$transaction).not.toHaveBeenCalled()
      expect(accounts.record).not.toHaveBeenCalled()
    })

    test('an accepted edit with status, email and phone runs status, notice, offers, then the details, in that order', async () => {
      const steps: string[] = []
      courierDomainService.changeStatus.mockImplementation(async () => {
        steps.push('changeStatus')
        return { changed: true, fromStatus: EnumCourierStatus.ONLINE }
      })
      courierStatusNoticeService.afterChange.mockImplementation(async () => {
        steps.push('afterChange')
      })
      deliveryEventService.handleCourierStatusChanged.mockImplementation(async () => {
        steps.push('handleCourierStatusChanged')
      })
      tx.user.update.mockImplementation(async () => {
        steps.push('tx.user.update')
      })
      tx.courier.update.mockImplementation(async () => {
        steps.push('tx.courier.update')
      })
      accounts.record.mockImplementation(async () => {
        steps.push('accounts.record')
      })

      await service.editByAdmin(
        COURIER_ID,
        { status: EnumCourierStatus.OFFLINE, email: 'nikos.fresh@coop.gr', phoneNumber: '+306911111111' },
        ADMIN_ID
      )

      expect(steps).toEqual([
        'changeStatus',
        'afterChange',
        'handleCourierStatusChanged',
        'tx.user.update',
        'tx.courier.update',
        'accounts.record',
      ])
    })

    test.each([
      ['email', { status: EnumCourierStatus.OFFLINE, email: 'race@coop.gr' }, errors.CourierEmailTakenException],
      [
        'phoneNumber',
        { status: EnumCourierStatus.OFFLINE, phoneNumber: '+306988888888' },
        errors.CourierPhoneTakenException,
      ],
    ] as const)(
      'ruled: database unique constraint (P2002 on %s) answers 409, status stands, and no detail is recorded',
      async (targetField, input, ExpectedError) => {
        const p2002 = Object.assign(new Error('Unique constraint failed'), {
          name: 'PrismaClientKnownRequestError',
          code: 'P2002',
          meta: { target: [targetField] },
        })
        if (targetField === 'email') tx.user.update.mockRejectedValueOnce(p2002)
        else tx.courier.update.mockRejectedValueOnce(p2002)

        await expect(service.editByAdmin(COURIER_ID, input, ADMIN_ID)).rejects.toBeInstanceOf(ExpectedError)

        // Status ran before the transaction and stands; no detail history row was recorded.
        expect(courierDomainService.changeStatus).toHaveBeenCalledWith(
          COURIER_ID,
          EnumCourierStatus.OFFLINE,
          EnumCourierStatusChangeCause.ADMIN,
          ADMIN_ID
        )
        expect(courierStatusNoticeService.afterChange).toHaveBeenCalledTimes(1)
        expect(deliveryEventService.handleCourierStatusChanged).toHaveBeenCalledWith(
          COURIER_ID,
          EnumCourierStatus.OFFLINE
        )
        expect(accounts.record).not.toHaveBeenCalled()
      }
    )

    test('deliverySetting null reads as not sent: nothing saved and no history row', async () => {
      await service.editByAdmin(COURIER_ID, { deliverySetting: null as unknown as EnumCourierDeliverySetting }, ADMIN_ID)

      expect(prisma.$transaction).not.toHaveBeenCalled()
      expect(tx.courier.update).not.toHaveBeenCalled()
      expect(accounts.record).not.toHaveBeenCalled()
    })

    test('deliverySetting null beside another changed field saves only the other field', async () => {
      await service.editByAdmin(
        COURIER_ID,
        { firstName: 'Nikolaos', deliverySetting: null as unknown as EnumCourierDeliverySetting },
        ADMIN_ID
      )

      expect(tx.courier.update).toHaveBeenCalledWith({
        where: { id: COURIER_ID },
        data: { firstName: 'Nikolaos' },
      })
      expect(recordedRows().map((row) => row.field)).toEqual(['firstName'])
    })

    test('CourierUpdateAdminInput accepts 255-letter firstName, lastName and phoneNumber and refuses 256 letters', async () => {
      const refusedFields = async (body: Record<string, unknown>) => {
        const validationErrors = await validate(plainToInstance(CourierUpdateAdminInput, body))
        return validationErrors.map((err) => err.property)
      }

      // 255 characters fits the database columns.
      expect(
        await refusedFields({
          firstName: 'a'.repeat(255),
          lastName: 'b'.repeat(255),
          phoneNumber: '1'.repeat(255),
        })
      ).toEqual([])

      // Over 255 characters is refused at validation time, before editByAdmin runs.
      expect(await refusedFields({ firstName: 'a'.repeat(256), lastName: 'Rider' })).toEqual(['firstName'])
      expect(await refusedFields({ firstName: 'Nikos', lastName: 'b'.repeat(256) })).toEqual(['lastName'])
      expect(await refusedFields({ firstName: 'Nikos', lastName: 'Rider', phoneNumber: '1'.repeat(256) })).toEqual([
        'phoneNumber',
      ])
    })

    // Row 322 review: Postgres rejects NUL bytes in text columns; refuse them at validation time, before saving status.
    test('CourierUpdateAdminInput refuses a NUL character in firstName, lastName, phoneNumber or emergencyContactName, while allowing Greek letters and an emoji', async () => {
      const refusedFields = async (body: Record<string, unknown>) => {
        const validationErrors = await validate(plainToInstance(CourierUpdateAdminInput, body))
        return validationErrors.map((err) => err.property)
      }

      // Greek letters and an emoji are valid storable text.
      expect(
        await refusedFields({
          firstName: 'Νίκος 🛵',
          lastName: 'Παπαδόπουλος',
          phoneNumber: '+306912345678',
          emergencyContactName: 'Μαρία ☎️',
        })
      ).toEqual([])

      // A NUL character in any of the four text fields is refused by @Matches.
      expect(await refusedFields({ firstName: 'Nikos\u0000', lastName: 'Rider' })).toEqual(['firstName'])
      expect(await refusedFields({ firstName: 'Nikos', lastName: 'Ri\u0000der' })).toEqual(['lastName'])
      expect(await refusedFields({ firstName: 'Nikos', lastName: 'Rider', phoneNumber: '+3069\u0000123' })).toEqual([
        'phoneNumber',
      ])
      expect(
        await refusedFields({ firstName: 'Nikos', lastName: 'Rider', emergencyContactName: 'Maria\u0000' })
      ).toEqual(['emergencyContactName'])
    })
  })

  // Row 384: the rider's own phone follows the emergency contact's rule, so the restaurant and dispatch can dial it.
  describe("editByAdmin: the rider's own phone can be dialled (row 384)", () => {
    test.each([
      '+30 (0)691 111 1111',
      '+30 691-111-1111',
      '+30 (691) 111.1111',
      '(+30) (0)691 111 1111',
      '+30 0691 111 1111',
    ])('%j is stored as +306911111111, asked for uniqueness on that form, with one row', async (typed) => {
      await service.editByAdmin(COURIER_ID, { phoneNumber: typed }, ADMIN_ID)

      expect(courierRepository.findByPhoneNumber).toHaveBeenCalledWith('+306911111111')
      expect(tx.courier.update).toHaveBeenCalledWith({ where: { id: COURIER_ID }, data: { phoneNumber: '+306911111111' } })
      expect(recordedRows().map((row) => row.field)).toEqual(['phoneNumber'])
    })

    test('another rider holding the stored form refuses the number typed another way', async () => {
      courierRepository.findByPhoneNumber.mockImplementation(async (phone: string) =>
        phone === '+306911111111' ? { id: 'courier-other' } : null
      )

      await expect(
        service.editByAdmin(COURIER_ID, { phoneNumber: '+30 (0)691-111-1111' }, ADMIN_ID)
      ).rejects.toBeInstanceOf(errors.CourierPhoneTakenException)
      expect(prisma.$transaction).not.toHaveBeenCalled()
    })

    test.each(['123', '6911111111', '0030 691 111 1111', 'no phone', '+30 (0)691', '+0691 111 1111'])(
      'a new %j is refused with 400 and nothing is written, the status included',
      async (typed) => {
        prisma.courier.findUnique.mockResolvedValue(storedRow({ status: EnumCourierStatus.ONLINE }))

        const call = service.editByAdmin(
          COURIER_ID,
          { status: EnumCourierStatus.OFFLINE, firstName: 'Nikolaos', phoneNumber: typed },
          ADMIN_ID
        )

        await expect(call).rejects.toBeInstanceOf(BadRequestException)
        await expect(call).rejects.toMatchObject({ message: EMERGENCY_PHONE_NOT_INTERNATIONAL_MESSAGE })
        expect(order).toEqual([])
        expect(prisma.$transaction).not.toHaveBeenCalled()
        expect(accounts.record).not.toHaveBeenCalled()
      }
    )

    test.each([
      ['a local number', '6912345678'],
      ['one with the extra 0', '+3006912345678'],
      ['one stored with spaces', '691 234 5678'],
    ])('%s stored before the rule and sent back unchanged saves the name, and leaves no phone row', async (_n, stored) => {
      prisma.courier.findUnique.mockResolvedValue(storedRow({ phoneNumber: stored }))

      await service.editByAdmin(COURIER_ID, { firstName: 'Nikolaos', phoneNumber: stored }, ADMIN_ID)

      expect(tx.courier.update).toHaveBeenCalledWith({ where: { id: COURIER_ID }, data: { firstName: 'Nikolaos' } })
      expect(recordedRows().map((row) => row.field)).toEqual(['firstName'])
      expect(courierRepository.findByPhoneNumber).not.toHaveBeenCalled()
    })

    test('the stored number typed with the extra 0 is no change', async () => {
      await service.editByAdmin(COURIER_ID, { firstName: 'Nikolaos', phoneNumber: '+30 (0)690 000 0000' }, ADMIN_ID)

      expect(recordedRows().map((row) => row.field)).toEqual(['firstName'])
      expect(courierRepository.findByPhoneNumber).not.toHaveBeenCalled()
    })

    test.each([
      ['null', null],
      ['empty', ''],
      ['only spaces', '   '],
    ])('%s clears the phone, as before', async (_n, typed) => {
      await service.editByAdmin(COURIER_ID, { phoneNumber: typed as string | null }, ADMIN_ID)

      expect(tx.courier.update).toHaveBeenCalledWith({ where: { id: COURIER_ID }, data: { phoneNumber: null } })
      expect(recordedRows().map((row) => row.field)).toEqual(['phoneNumber'])
    })
  })
})

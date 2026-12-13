import { Logger } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { EnumCourierDeliverySetting, EnumCourierStatus, EnumStripeAccountStatus, EnumUserRole } from '@prisma/types'
import * as crypto from 'crypto'
import { JWT_SECRET_KEY } from 'src/constants'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { CourierDomainService } from 'src/domains/courier/courier.domain.service'
import { CourierEntity } from 'src/domains/courier/entities/courier.entity'
import { UserEntity } from 'src/domains/user/entities/user.entity'
import { UserDomainService } from 'src/domains/user/user.domain.service'
import * as errors from 'src/errors'
import { CacheService } from 'src/services/cache/cache.service'
import { MailService } from 'src/services/mail/mail.service'
import {
  buildResetEmail,
  PasswordResetService,
  RESET_BY_EMAIL_OFF_MESSAGE,
  RESET_CODE_REFUSED_MESSAGE,
  RESET_CODE_TTL_SECONDS,
  RESET_CODES_PER_HOUR,
  RESET_RESEND_WAIT_SECONDS,
  RESET_TRIES_PER_CODE,
  RESET_TRIES_PER_DAY,
  resetKeys,
} from './password-reset.service'
import { describeError } from 'src/utils/errorForLog'
import { PartnerRepository } from 'src/persistence/repositories/partner.repository'

jest.mock('crypto', () => {
  const actual = jest.requireActual('crypto')
  return {
    ...actual,
    randomInt: jest.fn(),
  }
})

describe('PasswordResetService (Spec 0039 AC-7, AC-8, AC-9, AC-10, AC-11, AC-12, AC-13)', () => {
  let service: PasswordResetService
  let mockCacheService: {
    increment: jest.Mock
    take: jest.Mock
    setIfAbsent: jest.Mock
    save: jest.Mock
    get: jest.Mock
    delete: jest.Mock
  }
  let mockMailService: {
    isConfigured: jest.Mock
    send: jest.Mock
  }
  let mockUserDomainService: {
    findUserWithEmail: jest.Mock
  }
  let mockCourierDomainService: {
    getByUserId: jest.Mock
  }
  let mockConfigDomainService: {
    instanceConfig: {
      getDetails: jest.Mock
    }
  }
  let mockConfigService: {
    get: jest.Mock
  }
  let mockPartnerRepository: {
    findByUserId: jest.Mock
  }
  let loggerSpies: {
    log: jest.SpyInstance
    error: jest.SpyInstance
    warn: jest.SpyInstance
  }

  const testSecretKey = 'super-test-jwt-secret-key-12345'

  const mockCourierUser = new UserEntity({
    id: 'user-courier-1',
    email: 'rider@volos.coop',
    password: 'hashed-old-password',
    role: [EnumUserRole.COURIER],
    username: null,
    apiKeyHash: null,
    apiKeyCreatedAt: null,
    apiKeyRemovedByResetAt: null,
    credentialsChangedAt: null,
    language: 'el',
    createdAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt: new Date('2026-01-01T00:00:00Z'),
  })

  const mockPartnerUser = new UserEntity({
    id: 'user-partner-1',
    email: 'taverna@volos.coop',
    password: 'hashed-old-password',
    role: [EnumUserRole.PARTNER],
    username: 'tavernavolos',
    apiKeyHash: 'partner-key-hash',
    apiKeyCreatedAt: new Date('2026-07-01T10:00:00Z'),
    apiKeyRemovedByResetAt: null,
    credentialsChangedAt: null,
    language: 'el',
    createdAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt: new Date('2026-01-01T00:00:00Z'),
  })

  const mockCourierEntity = new CourierEntity({
    id: 'courier-1',
    node_uri: null,
    firstName: 'Kostas',
    lastName: 'Karyotakis',
    phoneNumber: '+306912345678',
    status: EnumCourierStatus.ONLINE,
    deliverySetting: EnumCourierDeliverySetting.MANUAL,
    rejectedOffers: [],
    stripeAccountId: null,
    stripeAccountStatus: EnumStripeAccountStatus.PENDING,
    userId: 'user-courier-1',
    createdAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt: new Date('2026-01-01T00:00:00Z'),
  })

  beforeEach(() => {
    ;(crypto.randomInt as jest.Mock).mockImplementation((min: number, max?: number) => {
      if (max === undefined) return Math.floor(Math.random() * min)
      return Math.floor(Math.random() * (max - min)) + min
    })

    mockCacheService = {
      increment: jest.fn(),
      take: jest.fn(),
      setIfAbsent: jest.fn(),
      save: jest.fn(),
      get: jest.fn(),
      delete: jest.fn(),
    }
    mockMailService = {
      isConfigured: jest.fn().mockReturnValue(true),
      send: jest.fn().mockResolvedValue(undefined),
    }
    mockUserDomainService = {
      findUserWithEmail: jest.fn(),
    }
    mockCourierDomainService = {
      getByUserId: jest.fn(),
    }
    mockPartnerRepository = {
      findByUserId: jest.fn().mockResolvedValue({ id: 'partner-1' }),
    }
    mockConfigDomainService = {
      instanceConfig: {
        getDetails: jest.fn().mockResolvedValue({ name: 'Volos Couriers Co-op' }),
      },
    }
    mockConfigService = {
      get: jest.fn((key: string) => {
        if (key === JWT_SECRET_KEY) return testSecretKey
        return undefined
      }),
    }

    service = new PasswordResetService(
      mockCacheService as unknown as CacheService,
      mockMailService as unknown as MailService,
      mockUserDomainService as unknown as UserDomainService,
      mockCourierDomainService as unknown as CourierDomainService,
      mockConfigDomainService as unknown as ConfigDomainService,
      mockConfigService as unknown as ConfigService,
      mockPartnerRepository as unknown as PartnerRepository
    )

    const logger = (service as any).logger as Logger
    loggerSpies = {
      log: jest.spyOn(logger, 'log').mockImplementation(() => {}),
      error: jest.spyOn(logger, 'error').mockImplementation(() => {}),
      warn: jest.spyOn(logger, 'warn').mockImplementation(() => {}),
    }

    service.onModuleInit()
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  describe('Clause 6: Availability and init (AC-12)', () => {
    test('isAvailable returns true when mail is configured and JWT_SECRET_KEY is present', () => {
      expect(service.isAvailable()).toBe(true)
    })

    test('isAvailable returns false when mailService.isConfigured is false', () => {
      mockMailService.isConfigured.mockReturnValue(false)
      expect(service.isAvailable()).toBe(false)
    })

    test('when JWT_SECRET_KEY is empty, logs "Mail is off: JWT_SECRET_KEY is empty..." and isAvailable is false', () => {
      mockConfigService.get.mockReturnValue('')
      const unkeyedService = new PasswordResetService(
        mockCacheService as unknown as CacheService,
        mockMailService as unknown as MailService,
        mockUserDomainService as unknown as UserDomainService,
        mockCourierDomainService as unknown as CourierDomainService,
        mockConfigDomainService as unknown as ConfigDomainService,
        mockConfigService as unknown as ConfigService
      )
      const logger = (unkeyedService as any).logger as Logger
      const logSpy = jest.spyOn(logger, 'log').mockImplementation(() => {})

      unkeyedService.onModuleInit()

      expect(unkeyedService.isAvailable()).toBe(false)
      expect(logSpy).toHaveBeenCalledWith(`Mail is off: ${JWT_SECRET_KEY} is empty, so reset codes cannot be made`)
    })
  })

  describe('Clause 1: findRider (AC-7)', () => {
    test('matches email exactly as typed', async () => {
      mockUserDomainService.findUserWithEmail.mockImplementation(async (email: string) => {
        if (email === 'Rider@Volos.Coop') return mockCourierUser
        return null
      })
      mockCourierDomainService.getByUserId.mockResolvedValue(mockCourierEntity)

      const result = await service.findRider('Rider@Volos.Coop')

      expect(result).not.toBeNull()
      expect(result?.user.id).toBe('user-courier-1')
      expect(mockUserDomainService.findUserWithEmail).toHaveBeenCalledWith('Rider@Volos.Coop')
    })

    test('matches trimmed and lower-cased email if exact typed does not match', async () => {
      mockUserDomainService.findUserWithEmail.mockImplementation(async (email: string) => {
        if (email === 'rider@volos.coop') return mockCourierUser
        return null
      })
      mockCourierDomainService.getByUserId.mockResolvedValue(mockCourierEntity)

      const result = await service.findRider('  Rider@Volos.Coop  ')

      expect(result).not.toBeNull()
      expect(result?.user.id).toBe('user-courier-1')
      expect(mockUserDomainService.findUserWithEmail).toHaveBeenNthCalledWith(1, '  Rider@Volos.Coop  ')
      expect(mockUserDomainService.findUserWithEmail).toHaveBeenNthCalledWith(2, 'rider@volos.coop')
    })

    test('returns null when user does not exist', async () => {
      mockUserDomainService.findUserWithEmail.mockResolvedValue(null)

      const result = await service.findRider('unknown@volos.coop')

      expect(result).toBeNull()
      expect(mockCourierDomainService.getByUserId).not.toHaveBeenCalled()
    })

    test('returns null when user has no email', async () => {
      const userWithoutEmail = new UserEntity({
        ...mockCourierUser,
        email: null,
      })
      mockUserDomainService.findUserWithEmail.mockResolvedValue(userWithoutEmail)

      const result = await service.findRider('noemail@volos.coop')

      expect(result).toBeNull()
    })

    test('returns null for restaurant/partner user (no COURIER role)', async () => {
      const restaurantUser = new UserEntity({
        ...mockCourierUser,
        role: [EnumUserRole.PARTNER],
      })
      mockUserDomainService.findUserWithEmail.mockResolvedValue(restaurantUser)

      const result = await service.findRider('restaurant@volos.coop')

      expect(result).toBeNull()
      expect(mockCourierDomainService.getByUserId).not.toHaveBeenCalled()
    })

    test('returns null for admin user even if they also have COURIER role', async () => {
      const adminCourierUser = new UserEntity({
        ...mockCourierUser,
        role: [EnumUserRole.COURIER, EnumUserRole.ADMIN],
      })
      mockUserDomainService.findUserWithEmail.mockResolvedValue(adminCourierUser)

      const result = await service.findRider('adminrider@volos.coop')

      expect(result).toBeNull()
      expect(mockCourierDomainService.getByUserId).not.toHaveBeenCalled()
    })

    test('returns null when user has COURIER role but no Courier row in database', async () => {
      mockUserDomainService.findUserWithEmail.mockResolvedValue(mockCourierUser)
      const notFoundError = new Error('Courier record not found')
      notFoundError.name = 'NotFoundError'
      mockCourierDomainService.getByUserId.mockRejectedValue(notFoundError)

      const result = await service.findRider('nocourier@volos.coop')

      expect(result).toBeNull()
    })
  })

  // Spec 0051 (AC-2, cross check 2): a deactivated rider gets no reset code and so no reset session:
  // the lookup answers nothing, the same silent 202 as an unknown email.
  describe('Spec 0051: findRider answers nothing for a deactivated rider (cross check 2)', () => {
    const deactivatedRider = () =>
      new CourierEntity({ ...mockCourierEntity, deactivatedAt: new Date('2026-11-21T09:00:00Z') })

    test('returns null for a deactivated rider, by the email as typed or lower cased', async () => {
      mockUserDomainService.findUserWithEmail.mockImplementation(async (email: string) =>
        email === 'rider@volos.coop' ? mockCourierUser : null
      )
      mockCourierDomainService.getByUserId.mockResolvedValue(deactivatedRider())

      await expect(service.findRider('rider@volos.coop')).resolves.toBeNull()
      await expect(service.findRider('  Rider@Volos.Coop ')).resolves.toBeNull()
      expect(mockCourierDomainService.getByUserId).toHaveBeenCalledWith('user-courier-1')
    })

    test('sendCodeIfRider for a deactivated rider stores no code and sends no mail', async () => {
      mockUserDomainService.findUserWithEmail.mockResolvedValue(mockCourierUser)
      mockCourierDomainService.getByUserId.mockResolvedValue(deactivatedRider())

      await service.sendCodeIfRider('rider@volos.coop')

      expect(mockCacheService.save).not.toHaveBeenCalled()
      expect(mockCacheService.setIfAbsent).not.toHaveBeenCalled()
      expect(mockMailService.send).not.toHaveBeenCalled()
    })

    test('an active rider (deactivatedAt null) is still found', async () => {
      mockUserDomainService.findUserWithEmail.mockResolvedValue(mockCourierUser)
      mockCourierDomainService.getByUserId.mockResolvedValue(
        new CourierEntity({ ...mockCourierEntity, deactivatedAt: null })
      )

      const result = await service.findRider('rider@volos.coop')
      expect(result?.courier.id).toBe(mockCourierEntity.id)
    })
  })

  describe('Clause 2 & 3: sendCodeIfRider, code rules and email (AC-7, AC-8, AC-9, AC-13)', () => {
    beforeEach(() => {
      mockUserDomainService.findUserWithEmail.mockResolvedValue(mockCourierUser)
      mockCourierDomainService.getByUserId.mockResolvedValue(mockCourierEntity)
      mockCacheService.setIfAbsent.mockResolvedValue(true) // 60s wait passed
      mockCacheService.increment.mockResolvedValue(1) // hourly count = 1
      mockCacheService.save.mockResolvedValue(undefined)
      mockCacheService.delete.mockResolvedValue(undefined)
    })

    test('silently returns and creates no code or mail when rider is null', async () => {
      mockUserDomainService.findUserWithEmail.mockResolvedValue(null)

      await service.sendCodeIfRider('unknown@volos.coop')

      expect(mockCacheService.setIfAbsent).not.toHaveBeenCalled()
      expect(mockCacheService.save).not.toHaveBeenCalled()
      expect(mockMailService.send).not.toHaveBeenCalled()
    })

    test('keeps leading zeros (4219 -> "004219"), stores HMAC SHA-256 and deletes tries', async () => {
      ;(crypto.randomInt as jest.Mock).mockReturnValue(4219)

      await service.sendCodeIfRider('rider@volos.coop')

      const keys = resetKeys('user-courier-1')
      // 1. Wait key set for 60s
      expect(mockCacheService.setIfAbsent).toHaveBeenCalledWith(keys.wait, 1, RESET_RESEND_WAIT_SECONDS)
      // 2. Count incremented for 3600s
      expect(mockCacheService.increment).toHaveBeenCalledWith(keys.count, 3600)

      // 3. Code hashed with HMAC SHA-256 of "<userId>:<code>" keyed with JWT_SECRET_KEY
      const expectedHash = crypto.createHmac('sha256', testSecretKey).update('user-courier-1:004219').digest('hex')

      expect(mockCacheService.save).toHaveBeenCalledWith(keys.code, { codeHash: expectedHash }, RESET_CODE_TTL_SECONDS)
      // Never stores the raw code
      const savedPayload = mockCacheService.save.mock.calls[0]?.[1]
      expect(JSON.stringify(savedPayload)).not.toContain('004219')

      // 4. Tries key deleted to reset attempts for the new code
      expect(mockCacheService.delete).toHaveBeenCalledWith(keys.tries)

      // 5. Mail sent with 6-digit code to the stored user.email
      expect(mockMailService.send).toHaveBeenCalledWith(
        expect.objectContaining({
          to: 'rider@volos.coop',
          text: expect.stringContaining('004219'),
          html: expect.stringContaining('004219'),
        })
      )

      // 6. Log line with userId
      expect(loggerSpies.log).toHaveBeenCalledWith('Password reset code sent to user user-courier-1')
    })

    test('sends mail to stored user.email, not the typed email (AC-9)', async () => {
      // Typed email has uppercase and extra spaces
      const typedEmail = '  RIDER@VOLOS.COOP  '
      mockUserDomainService.findUserWithEmail.mockImplementation(async (e: string) => {
        if (e === 'rider@volos.coop') return mockCourierUser
        return null
      })

      await service.sendCodeIfRider(typedEmail)

      expect(mockMailService.send).toHaveBeenCalledWith(
        expect.objectContaining({
          to: 'rider@volos.coop',
        })
      )
    })

    test('refuses to make a code when 60s wait key already exists (setIfAbsent returns false)', async () => {
      mockCacheService.setIfAbsent.mockResolvedValue(false)

      await service.sendCodeIfRider('rider@volos.coop')

      expect(mockCacheService.increment).not.toHaveBeenCalled()
      expect(mockCacheService.save).not.toHaveBeenCalled()
      expect(mockMailService.send).not.toHaveBeenCalled()
    })

    test('allows up to 5 codes per hour: 5th code is created, 6th is refused (AC-8)', async () => {
      // 5th attempt: increment returns 5 -> allowed
      mockCacheService.increment.mockResolvedValue(5)
      await service.sendCodeIfRider('rider@volos.coop')
      expect(mockCacheService.save).toHaveBeenCalledTimes(1)
      expect(mockMailService.send).toHaveBeenCalledTimes(1)

      mockCacheService.save.mockClear()
      mockMailService.send.mockClear()

      // 6th attempt: increment returns 6 -> refused
      mockCacheService.increment.mockResolvedValue(6)
      await service.sendCodeIfRider('rider@volos.coop')
      expect(mockCacheService.save).not.toHaveBeenCalled()
      expect(mockMailService.send).not.toHaveBeenCalled()
    })

    test('when mail sending fails, logs error with userId and describeError, never the email (AC-12, AC-13)', async () => {
      const mailError = new Error('SMTP connection refused to rider@volos.coop')
      ;(mailError as any).code = 'ECONNREFUSED'
      ;(mailError as any).responseCode = 550
      mockMailService.send.mockRejectedValue(mailError)

      await service.sendCodeIfRider('rider@volos.coop')

      expect(loggerSpies.error).toHaveBeenCalledWith(
        'Could not send a password reset code to user user-courier-1: Error ECONNREFUSED 550'
      )
      const loggedText = loggerSpies.error.mock.calls.map((c) => c.join(' ')).join(' ')
      expect(loggedText).not.toContain('rider@volos.coop')
      expect(loggedText).not.toContain('SMTP connection refused')
    })

    test('when cacheService fails, catches and logs error with userId and describeError, never email', async () => {
      mockCacheService.setIfAbsent.mockRejectedValue(new Error('Redis connection lost searching for rider@volos.coop'))

      await service.sendCodeIfRider('rider@volos.coop')

      expect(loggerSpies.error).toHaveBeenCalledWith('Password reset for user user-courier-1 failed: Error')
      const loggedText = loggerSpies.error.mock.calls.map((c) => c.join(' ')).join(' ')
      expect(loggedText).not.toContain('rider@volos.coop')
    })

    test('clears old password-reset-tries before saving new code and does not touch day tries (Clause 5)', async () => {
      ;(crypto.randomInt as jest.Mock).mockReturnValue(4219)

      await service.sendCodeIfRider('rider@volos.coop')

      const keys = resetKeys('user-courier-1')
      expect(mockCacheService.delete).toHaveBeenCalledWith(keys.tries)

      const deleteInvocation =
        mockCacheService.delete.mock.invocationCallOrder[
          mockCacheService.delete.mock.calls.findIndex(([key]) => key === keys.tries)
        ]
      const saveInvocation =
        mockCacheService.save.mock.invocationCallOrder[
          mockCacheService.save.mock.calls.findIndex(([key]) => key === keys.code)
        ]
      expect(deleteInvocation).toBeDefined()
      expect(saveInvocation).toBeDefined()
      expect(deleteInvocation!).toBeLessThan(saveInvocation!)

      // Day key is never touched or deleted when making a code
      expect(mockCacheService.delete).not.toHaveBeenCalledWith(keys.dayTries)
      expect(mockCacheService.increment).not.toHaveBeenCalledWith(keys.dayTries, expect.anything())
      expect(mockCacheService.save).not.toHaveBeenCalledWith(keys.dayTries, expect.anything(), expect.anything())
    })

    test('sends mail with fallback "τον συνεταιρισμό / the co-op" when instance details has no name (AC-9, Clause 6)', async () => {
      mockConfigDomainService.instanceConfig.getDetails.mockResolvedValue({})
      ;(crypto.randomInt as jest.Mock).mockReturnValue(4219)

      await service.sendCodeIfRider('rider@volos.coop')

      expect(mockMailService.send).toHaveBeenCalledTimes(1)
      expect(mockMailService.send).toHaveBeenCalledWith(
        expect.objectContaining({
          to: 'rider@volos.coop',
          subject: 'Κωδικός επαναφοράς για τον συνεταιρισμό / Password reset code for the co-op',
          text: expect.stringContaining('004219'),
        })
      )
      expect(loggerSpies.error).not.toHaveBeenCalled()
    })

    test('sends mail in the rider user language when English (spec 0054, cross check 8)', async () => {
      const englishRider = new UserEntity({
        ...mockCourierUser,
        language: 'en',
      })
      mockUserDomainService.findUserWithEmail.mockResolvedValue(englishRider)
      ;(crypto.randomInt as jest.Mock).mockReturnValue(4219)

      await service.sendCodeIfRider('rider@volos.coop')

      expect(mockMailService.send).toHaveBeenCalledTimes(1)
      const sent = mockMailService.send.mock.calls[0][0]
      expect(sent.to).toBe('rider@volos.coop')
      // English subject is first when user.language is 'en'
      expect(sent.subject).toMatch(/^Password reset code/)
      // English body is before Greek body in text
      const englishSentence = 'Type this code in the app to set a new password.'
      const greekSentence = 'Πληκτρολογήστε αυτόν τον κωδικό στην εφαρμογή'
      expect(sent.text.indexOf(englishSentence)).toBeLessThan(sent.text.indexOf(greekSentence))
    })

    test('sends mail in the rider user language when Greek (spec 0054, cross check 8)', async () => {
      const greekRider = new UserEntity({
        ...mockCourierUser,
        language: 'el',
      })
      mockUserDomainService.findUserWithEmail.mockResolvedValue(greekRider)
      ;(crypto.randomInt as jest.Mock).mockReturnValue(4219)

      await service.sendCodeIfRider('rider@volos.coop')

      expect(mockMailService.send).toHaveBeenCalledTimes(1)
      const sent = mockMailService.send.mock.calls[0][0]
      expect(sent.to).toBe('rider@volos.coop')
      // Greek subject is first when user.language is 'el'
      expect(sent.subject).toMatch(/^Κωδικός επαναφοράς/)
      // Greek body is before English body in text
      const englishSentence = 'Type this code in the app to set a new password.'
      const greekSentence = 'Πληκτρολογήστε αυτόν τον κωδικό στην εφαρμογή'
      expect(sent.text.indexOf(greekSentence)).toBeLessThan(sent.text.indexOf(englishSentence))
    })

    // Row 246: riders still type the code in the mobile app, so their reset mail stays unchanged.
    test('Row 246: rider reset email keeps the app wording in both languages (text and html) and never names the sign in page', async () => {
      ;(crypto.randomInt as jest.Mock).mockReturnValue(4219)

      await service.sendCodeIfRider('rider@volos.coop')

      expect(mockMailService.send).toHaveBeenCalledTimes(1)
      const sent = mockMailService.send.mock.calls[0][0]
      const greekAppBody =
        'Πληκτρολογήστε αυτόν τον κωδικό στην εφαρμογή για να ορίσετε νέο κωδικό πρόσβασης. Ισχύει για 15 λεπτά. Αν δεν τον ζητήσατε εσείς, αγνοήστε αυτό το μήνυμα.'
      const englishAppBody =
        "Type this code in the app to set a new password. It works for 15 minutes. If you didn't ask for it, ignore this email."
      const englishAppBodyHtml = englishAppBody.replace("'", '&#39;')

      expect(sent.text).toContain(greekAppBody)
      expect(sent.text).toContain(englishAppBody)
      expect(sent.text.indexOf(greekAppBody)).toBeLessThan(sent.text.indexOf(englishAppBody))
      expect(sent.text).not.toContain('on the sign in page')
      expect(sent.text).not.toContain('στη σελίδα σύνδεσης')

      expect(sent.html).toContain(greekAppBody)
      expect(sent.html).toContain(englishAppBodyHtml)
      expect(sent.html.indexOf(greekAppBody)).toBeLessThan(sent.html.indexOf(englishAppBodyHtml))
      expect(sent.html).not.toContain('on the sign in page')
      expect(sent.html).not.toContain('στη σελίδα σύνδεσης')
    })
  })

  describe('Clause 3: buildResetEmail (AC-9)', () => {
    test('subject includes instance name and never the code', () => {
      const email = buildResetEmail('004219', 'Volos Couriers Co-op')

      expect(email.subject).toBe(
        'Κωδικός επαναφοράς για Volos Couriers Co-op / Password reset code for Volos Couriers Co-op'
      )
      expect(email.subject).not.toContain('004219')
    })

    test('uses fallback names when instance name is empty', () => {
      const email = buildResetEmail('004219', '')

      expect(email.subject).toBe('Κωδικός επαναφοράς για τον συνεταιρισμό / Password reset code for the co-op')
      expect(email.subject).not.toContain('004219')
    })

    test('both plain text and html bodies contain the code and Greek and English sentences', () => {
      const email = buildResetEmail('004219', 'Volos Couriers')

      const greekSentence =
        'Πληκτρολογήστε αυτόν τον κωδικό στην εφαρμογή για να ορίσετε νέο κωδικό πρόσβασης. Ισχύει για 15 λεπτά. Αν δεν τον ζητήσατε εσείς, αγνοήστε αυτό το μήνυμα.'
      const englishSentence =
        "Type this code in the app to set a new password. It works for 15 minutes. If you didn't ask for it, ignore this email."

      // Text body
      expect(email.text).toContain('004219')
      expect(email.text).toContain(greekSentence)
      expect(email.text).toContain(englishSentence)

      // HTML body (HTML escaped)
      expect(email.html).toContain('004219')
      expect(email.html).toContain(greekSentence)
      expect(email.html).toContain('Type this code in the app')
      expect(email.html).toContain('didn&#39;t')
    })

    test('buildResetEmail puts rider User.language first (spec 0054, cross check 8)', () => {
      const emailEl = buildResetEmail('004219', 'Volos Couriers', 'el')
      const greekSentence =
        'Πληκτρολογήστε αυτόν τον κωδικό στην εφαρμογή για να ορίσετε νέο κωδικό πρόσβασης. Ισχύει για 15 λεπτά. Αν δεν τον ζητήσατε εσείς, αγνοήστε αυτό το μήνυμα.'
      const englishSentence =
        "Type this code in the app to set a new password. It works for 15 minutes. If you didn't ask for it, ignore this email."

      expect(emailEl.text.indexOf(greekSentence)).toBeLessThan(emailEl.text.indexOf(englishSentence))

      const emailEn = buildResetEmail('004219', 'Volos Couriers', 'en')
      expect(emailEn.text.indexOf(englishSentence)).toBeLessThan(emailEn.text.indexOf(greekSentence))
    })

    // Row 246: passing no fourth argument or 'app' produces the exact rider mail as before.
    test('Row 246: buildResetEmail with omitted fourth argument or "app" returns the exact rider email', () => {
      const greekAppBody =
        'Πληκτρολογήστε αυτόν τον κωδικό στην εφαρμογή για να ορίσετε νέο κωδικό πρόσβασης. Ισχύει για 15 λεπτά. Αν δεν τον ζητήσατε εσείς, αγνοήστε αυτό το μήνυμα.'
      const englishAppBody =
        "Type this code in the app to set a new password. It works for 15 minutes. If you didn't ask for it, ignore this email."

      const defaultEl = buildResetEmail('004219', 'Volos Couriers')
      const omittedEl = buildResetEmail('004219', 'Volos Couriers', 'el')
      const explicitAppEl = buildResetEmail('004219', 'Volos Couriers', 'el', 'app')

      expect(omittedEl).toEqual(defaultEl)
      expect(explicitAppEl).toEqual(omittedEl)
      expect(explicitAppEl.text).toBe(`004219\n\n${greekAppBody}\n\n${englishAppBody}\n`)

      const omittedEn = buildResetEmail('004219', 'Volos Couriers', 'en')
      const explicitAppEn = buildResetEmail('004219', 'Volos Couriers', 'en', 'app')

      expect(explicitAppEn).toEqual(omittedEn)
      expect(explicitAppEn.text).toBe(`004219\n\n${englishAppBody}\n\n${greekAppBody}\n`)
    })

    // Row 246: 'website' uses the sign in page sentence in both languages, account language first, with no "app".
    test('Row 246: buildResetEmail with "website" uses the sign in page wording in both languages for "el" and "en"', () => {
      const greekWebsiteBody =
        'Πληκτρολογήστε αυτόν τον κωδικό επαναφοράς στη σελίδα σύνδεσης για να ορίσετε νέο κωδικό πρόσβασης. Ισχύει για 15 λεπτά. Αν δεν τον ζητήσατε εσείς, αγνοήστε αυτό το μήνυμα.'
      const englishWebsiteBody =
        "Type this code on the sign in page to set a new password. It works for 15 minutes. If you didn't ask for it, ignore this email."
      const englishWebsiteBodyHtml = englishWebsiteBody.replace("'", '&#39;')

      const emailEl = buildResetEmail('004219', 'Volos Couriers', 'el', 'website')
      expect(emailEl.subject).toBe('Κωδικός επαναφοράς για Volos Couriers / Password reset code for Volos Couriers')
      expect(emailEl.subject).not.toContain('004219')
      expect(emailEl.text).toBe(`004219\n\n${greekWebsiteBody}\n\n${englishWebsiteBody}\n`)
      expect(emailEl.html).toContain('004219')
      expect(emailEl.html).toContain(greekWebsiteBody)
      expect(emailEl.html).toContain(englishWebsiteBodyHtml)
      expect(emailEl.html.indexOf(greekWebsiteBody)).toBeLessThan(emailEl.html.indexOf(englishWebsiteBodyHtml))
      expect(emailEl.text).not.toMatch(/\bapp\b/i)
      expect(emailEl.text).not.toContain('εφαρμογή')
      expect(emailEl.html).not.toMatch(/\bapp\b/i)
      expect(emailEl.html).not.toContain('εφαρμογή')

      const emailEn = buildResetEmail('004219', 'Volos Couriers', 'en', 'website')
      expect(emailEn.subject).toBe('Password reset code for Volos Couriers / Κωδικός επαναφοράς για Volos Couriers')
      expect(emailEn.subject).not.toContain('004219')
      expect(emailEn.text).toBe(`004219\n\n${englishWebsiteBody}\n\n${greekWebsiteBody}\n`)
      expect(emailEn.html).toContain('004219')
      expect(emailEn.html).toContain(englishWebsiteBodyHtml)
      expect(emailEn.html).toContain(greekWebsiteBody)
      expect(emailEn.html.indexOf(englishWebsiteBodyHtml)).toBeLessThan(emailEn.html.indexOf(greekWebsiteBody))
      expect(emailEn.text).not.toMatch(/\bapp\b/i)
      expect(emailEn.text).not.toContain('εφαρμογή')
      expect(emailEn.html).not.toMatch(/\bapp\b/i)
      expect(emailEn.html).not.toContain('εφαρμογή')
    })

    test('Row 246: buildResetEmail with "website" and empty coop name uses fallback names and website bodies', () => {
      const email = buildResetEmail('004219', '', 'el', 'website')

      expect(email.subject).toBe('Κωδικός επαναφοράς για τον συνεταιρισμό / Password reset code for the co-op')
      expect(email.text).toContain('στη σελίδα σύνδεσης')
      expect(email.text).toContain('on the sign in page')
      expect(email.text).not.toMatch(/\bapp\b/i)
      expect(email.text).not.toContain('εφαρμογή')
      expect(email.html).toContain('στη σελίδα σύνδεσης')
      expect(email.html).toContain('on the sign in page')
      expect(email.html).not.toMatch(/\bapp\b/i)
      expect(email.html).not.toContain('εφαρμογή')
    })
  })

  describe('Clause 4: claimCode (AC-10, AC-11)', () => {
    const validCode = '004219'
    let validHash: string

    beforeEach(() => {
      validHash = crypto.createHmac('sha256', testSecretKey).update(`user-courier-1:${validCode}`).digest('hex')

      mockUserDomainService.findUserWithEmail.mockResolvedValue(mockCourierUser)
      mockCourierDomainService.getByUserId.mockResolvedValue(mockCourierEntity)
      mockCacheService.increment.mockResolvedValue(1) // tries = 1
      mockCacheService.get.mockResolvedValue({ codeHash: validHash })
      mockCacheService.take.mockResolvedValue({ codeHash: validHash })
      mockCacheService.delete.mockResolvedValue(undefined)
    })

    test('successfully claims code with take (GETDEL), deletes tries, and returns rider', async () => {
      const rider = await service.claimCode('rider@volos.coop', validCode)

      expect(rider.user.id).toBe('user-courier-1')
      expect(rider.courier.id).toBe('courier-1')

      const keys = resetKeys('user-courier-1')
      // Tries incremented first
      expect(mockCacheService.increment).toHaveBeenCalledWith(keys.tries, RESET_CODE_TTL_SECONDS)
      expect(mockCacheService.increment).toHaveBeenCalledWith(keys.dayTries, 86400)
      // Code read and verified
      expect(mockCacheService.get).toHaveBeenCalledWith(keys.code)
      // Code claimed atomically with take
      expect(mockCacheService.take).toHaveBeenCalledWith(keys.code)
      // Tries key deleted after claim
      expect(mockCacheService.delete).toHaveBeenCalledWith(keys.tries)
    })

    test('throws 400 when rider is not found', async () => {
      mockUserDomainService.findUserWithEmail.mockResolvedValue(null)

      await expect(service.claimCode('unknown@volos.coop', validCode)).rejects.toThrow(
        new errors.BadRequestException(RESET_CODE_REFUSED_MESSAGE)
      )
      expect(mockCacheService.increment).not.toHaveBeenCalled()
    })

    test('per-code limit boundary: at exactly 5 tries with the right code succeeds (Clause 2)', async () => {
      const keys = resetKeys('user-courier-1')
      mockCacheService.increment.mockImplementation(async (key: string) => {
        if (key === keys.tries) return 5
        if (key === keys.dayTries) return 5
        return 1
      })

      const rider = await service.claimCode('rider@volos.coop', validCode)

      expect(rider.user.id).toBe('user-courier-1')
      expect(mockCacheService.take).toHaveBeenCalledWith(keys.code)
    })

    test('per-code limit boundary: at 6 tries (> 5), code is deleted and refused without comparing (Clause 2)', async () => {
      const keys = resetKeys('user-courier-1')
      mockCacheService.increment.mockImplementation(async (key: string) => {
        if (key === keys.tries) return 6
        if (key === keys.dayTries) return 6
        return 1
      })

      await expect(service.claimCode('rider@volos.coop', validCode)).rejects.toThrow(
        new errors.BadRequestException(RESET_CODE_REFUSED_MESSAGE)
      )

      // Code deleted
      expect(mockCacheService.delete).toHaveBeenCalledWith(keys.code)
      // Never compared: get and take were not called
      expect(mockCacheService.get).not.toHaveBeenCalled()
      expect(mockCacheService.take).not.toHaveBeenCalled()
    })

    test('decision 17.21: increments day tries with 86400s; at exactly 10 day tries the right code works (Clause 1)', async () => {
      const keys = resetKeys('user-courier-1')
      mockCacheService.increment.mockImplementation(async (key: string) => {
        if (key === keys.dayTries) return 10
        if (key === keys.tries) return 1
        return 1
      })

      const rider = await service.claimCode('rider@volos.coop', validCode)

      expect(rider.user.id).toBe('user-courier-1')
      expect(mockCacheService.increment).toHaveBeenCalledWith(keys.dayTries, 86400)
      expect(mockCacheService.take).toHaveBeenCalledWith(keys.code)
    })

    test('decision 17.21: above 10 day tries (> 10), code is deleted and refused without comparing even when code is right (Clause 1)', async () => {
      const keys = resetKeys('user-courier-1')
      mockCacheService.increment.mockImplementation(async (key: string) => {
        if (key === keys.dayTries) return 11
        if (key === keys.tries) return 1
        return 1
      })

      await expect(service.claimCode('rider@volos.coop', validCode)).rejects.toThrow(
        new errors.BadRequestException(RESET_CODE_REFUSED_MESSAGE)
      )

      expect(mockCacheService.delete).toHaveBeenCalledWith(keys.code)
      expect(mockCacheService.get).not.toHaveBeenCalled()
      expect(mockCacheService.take).not.toHaveBeenCalled()
    })

    test('throws 400 when no pending code exists in cache (null)', async () => {
      mockCacheService.get.mockResolvedValue(null)

      await expect(service.claimCode('rider@volos.coop', validCode)).rejects.toThrow(
        new errors.BadRequestException(RESET_CODE_REFUSED_MESSAGE)
      )
      expect(mockCacheService.take).not.toHaveBeenCalled()
    })

    test('throws 400 when code hash does not match', async () => {
      const wrongCode = '999999'

      await expect(service.claimCode('rider@volos.coop', wrongCode)).rejects.toThrow(
        new errors.BadRequestException(RESET_CODE_REFUSED_MESSAGE)
      )
      expect(mockCacheService.take).not.toHaveBeenCalled()
    })

    test('single use: throws 400 when take returns null (already claimed or concurrent claim)', async () => {
      // get sees it, but take returns null (someone else claimed it)
      mockCacheService.take.mockResolvedValue(null)

      await expect(service.claimCode('rider@volos.coop', validCode)).rejects.toThrow(
        new errors.BadRequestException(RESET_CODE_REFUSED_MESSAGE)
      )
    })

    test('throws 400 when take returns a different hash (replaced code during race)', async () => {
      mockCacheService.take.mockResolvedValue({ codeHash: 'newly-generated-hash-during-race' })

      await expect(service.claimCode('rider@volos.coop', validCode)).rejects.toThrow(
        new errors.BadRequestException(RESET_CODE_REFUSED_MESSAGE)
      )
    })
  })

  describe('describeError helper', () => {
    test('extracts name, code, responseCode; drops message', () => {
      const err = new Error('Secret address: user@coop.gr was rejected')
      ;(err as any).code = 'EAUTH'
      ;(err as any).responseCode = 535

      const desc = describeError(err)
      expect(desc).toBe('Error EAUTH 535')
      expect(desc).not.toContain('user@coop.gr')
      expect(desc).not.toContain('Secret address')
    })

    test('handles non-object errors gracefully', () => {
      expect(describeError('some string')).toBe('Error')
      expect(describeError(null)).toBe('Error')
      expect(describeError(undefined)).toBe('Error')
    })
  })

  describe('Row 153: findRestaurant (Clause 1, Clause 3)', () => {
    test('matches email exactly as typed', async () => {
      mockUserDomainService.findUserWithEmail.mockImplementation(async (email: string) => {
        if (email === 'Taverna@Volos.Coop') return mockPartnerUser
        return null
      })
      mockPartnerRepository.findByUserId.mockResolvedValue({ id: 'partner-1' })

      const result = await service.findRestaurant('Taverna@Volos.Coop')

      expect(result).not.toBeNull()
      expect(result?.user.id).toBe('user-partner-1')
      expect(result?.partnerId).toBe('partner-1')
      expect(mockUserDomainService.findUserWithEmail).toHaveBeenCalledWith('Taverna@Volos.Coop')
    })

    test('matches trimmed and lower-cased email if exact typed does not match', async () => {
      mockUserDomainService.findUserWithEmail.mockImplementation(async (email: string) => {
        if (email === 'taverna@volos.coop') return mockPartnerUser
        return null
      })
      mockPartnerRepository.findByUserId.mockResolvedValue({ id: 'partner-1' })

      const result = await service.findRestaurant('  Taverna@Volos.Coop  ')

      expect(result).not.toBeNull()
      expect(result?.user.id).toBe('user-partner-1')
      expect(mockUserDomainService.findUserWithEmail).toHaveBeenNthCalledWith(1, '  Taverna@Volos.Coop  ')
      expect(mockUserDomainService.findUserWithEmail).toHaveBeenNthCalledWith(2, 'taverna@volos.coop')
    })

    test('returns null when user does not exist', async () => {
      mockUserDomainService.findUserWithEmail.mockResolvedValue(null)

      const result = await service.findRestaurant('unknown@volos.coop')

      expect(result).toBeNull()
      expect(mockPartnerRepository.findByUserId).not.toHaveBeenCalled()
    })

    test('returns null when user has no email', async () => {
      const userWithoutEmail = new UserEntity({
        ...mockPartnerUser,
        email: null,
      })
      mockUserDomainService.findUserWithEmail.mockResolvedValue(userWithoutEmail)

      const result = await service.findRestaurant('noemail@volos.coop')

      expect(result).toBeNull()
    })

    test('returns null for courier/rider user (no PARTNER role) (Clause 3)', async () => {
      mockUserDomainService.findUserWithEmail.mockResolvedValue(mockCourierUser)

      const result = await service.findRestaurant('rider@volos.coop')

      expect(result).toBeNull()
      expect(mockPartnerRepository.findByUserId).not.toHaveBeenCalled()
    })

    test('returns null for admin user even if they also have PARTNER role (Clause 3)', async () => {
      const adminPartnerUser = new UserEntity({
        ...mockPartnerUser,
        role: [EnumUserRole.PARTNER, EnumUserRole.ADMIN],
      })
      mockUserDomainService.findUserWithEmail.mockResolvedValue(adminPartnerUser)

      const result = await service.findRestaurant('adminpartner@volos.coop')

      expect(result).toBeNull()
      expect(mockPartnerRepository.findByUserId).not.toHaveBeenCalled()
    })

    test('returns null when partnerRepository is not injected / undefined (Clause 3)', async () => {
      mockUserDomainService.findUserWithEmail.mockResolvedValue(mockPartnerUser)

      const serviceWithoutRepo = new PasswordResetService(
        mockCacheService as unknown as CacheService,
        mockMailService as unknown as MailService,
        mockUserDomainService as unknown as UserDomainService,
        mockCourierDomainService as unknown as CourierDomainService,
        mockConfigDomainService as unknown as ConfigDomainService,
        mockConfigService as unknown as ConfigService
      )

      const result = await serviceWithoutRepo.findRestaurant('taverna@volos.coop')

      expect(result).toBeNull()
    })

    test('returns null when user has PARTNER role but no Partner row in database (Clause 3)', async () => {
      mockUserDomainService.findUserWithEmail.mockResolvedValue(mockPartnerUser)
      mockPartnerRepository.findByUserId.mockResolvedValue(null)

      const result = await service.findRestaurant('nopartner@volos.coop')

      expect(result).toBeNull()
      expect(mockPartnerRepository.findByUserId).toHaveBeenCalledWith('user-partner-1')
    })
  })

  describe('Row 153: Cross-Route Isolation (Clause 3)', () => {
    test('findRider rejects restaurant user (PARTNER role) even with valid email', async () => {
      mockUserDomainService.findUserWithEmail.mockResolvedValue(mockPartnerUser)

      const rider = await service.findRider('taverna@volos.coop')

      expect(rider).toBeNull()
      expect(mockCourierDomainService.getByUserId).not.toHaveBeenCalled()
    })

    test('findRestaurant rejects rider user (COURIER role)', async () => {
      mockUserDomainService.findUserWithEmail.mockResolvedValue(mockCourierUser)

      const restaurant = await service.findRestaurant('rider@volos.coop')

      expect(restaurant).toBeNull()
      expect(mockPartnerRepository.findByUserId).not.toHaveBeenCalled()
    })

    test('neither findRider nor findRestaurant allows an ADMIN user', async () => {
      const fullAdmin = new UserEntity({
        ...mockCourierUser,
        role: [EnumUserRole.ADMIN, EnumUserRole.COURIER, EnumUserRole.PARTNER],
      })
      mockUserDomainService.findUserWithEmail.mockResolvedValue(fullAdmin)

      expect(await service.findRider('admin@volos.coop')).toBeNull()
      expect(await service.findRestaurant('admin@volos.coop')).toBeNull()
    })
  })

  describe('Row 153: sendCodeIfRestaurant (Clause 1, Clause 4)', () => {
    beforeEach(() => {
      mockUserDomainService.findUserWithEmail.mockResolvedValue(mockPartnerUser)
      mockPartnerRepository.findByUserId.mockResolvedValue({ id: 'partner-1' })
      mockCacheService.setIfAbsent.mockResolvedValue(true) // 60s wait passed
      mockCacheService.increment.mockResolvedValue(1) // hourly count = 1
      mockCacheService.save.mockResolvedValue(undefined)
      mockCacheService.delete.mockResolvedValue(undefined)
    })

    test('silently returns and creates no code or mail when restaurant is null (Clause 1)', async () => {
      mockUserDomainService.findUserWithEmail.mockResolvedValue(null)

      await service.sendCodeIfRestaurant('unknown@volos.coop')

      expect(mockCacheService.setIfAbsent).not.toHaveBeenCalled()
      expect(mockCacheService.save).not.toHaveBeenCalled()
      expect(mockMailService.send).not.toHaveBeenCalled()
    })

    test('stores HMAC SHA-256 in Redis, sends mail, and logs user id (Clause 1, Clause 4)', async () => {
      ;(crypto.randomInt as jest.Mock).mockReturnValue(4219)

      await service.sendCodeIfRestaurant('taverna@volos.coop')

      const keys = resetKeys('user-partner-1')
      // 1. Wait key set for 60s
      expect(mockCacheService.setIfAbsent).toHaveBeenCalledWith(keys.wait, 1, RESET_RESEND_WAIT_SECONDS)
      // 2. Count incremented for 3600s
      expect(mockCacheService.increment).toHaveBeenCalledWith(keys.count, 3600)

      // 3. Code hashed with HMAC SHA-256 of "<userId>:<code>" keyed with JWT_SECRET_KEY
      const expectedHash = crypto.createHmac('sha256', testSecretKey).update('user-partner-1:004219').digest('hex')

      expect(mockCacheService.save).toHaveBeenCalledWith(keys.code, { codeHash: expectedHash }, RESET_CODE_TTL_SECONDS)
      // Never stores the raw code
      const savedPayload = mockCacheService.save.mock.calls[0]?.[1]
      expect(JSON.stringify(savedPayload)).not.toContain('004219')

      // 4. Tries key deleted to reset attempts for the new code
      expect(mockCacheService.delete).toHaveBeenCalledWith(keys.tries)

      // 5. Mail sent with 6-digit code to the stored user.email
      expect(mockMailService.send).toHaveBeenCalledWith(
        expect.objectContaining({
          to: 'taverna@volos.coop',
          text: expect.stringContaining('004219'),
          html: expect.stringContaining('004219'),
        })
      )

      // 6. Log line with userId (AC-13, Clause 4)
      expect(loggerSpies.log).toHaveBeenCalledWith('Password reset code sent to user user-partner-1')
    })

    test('sends mail to stored user.email, not the typed email (Clause 1)', async () => {
      const typedEmail = '  TAVERNA@VOLOS.COOP  '
      mockUserDomainService.findUserWithEmail.mockImplementation(async (e: string) => {
        if (e === 'taverna@volos.coop') return mockPartnerUser
        return null
      })

      await service.sendCodeIfRestaurant(typedEmail)

      expect(mockMailService.send).toHaveBeenCalledWith(
        expect.objectContaining({
          to: 'taverna@volos.coop',
        })
      )
    })

    test('refuses to make a code when 60s wait key already exists (Clause 1)', async () => {
      mockCacheService.setIfAbsent.mockResolvedValue(false)

      await service.sendCodeIfRestaurant('taverna@volos.coop')

      expect(mockCacheService.increment).not.toHaveBeenCalled()
      expect(mockCacheService.save).not.toHaveBeenCalled()
      expect(mockMailService.send).not.toHaveBeenCalled()
    })

    test('allows up to 5 codes per hour: 5th code is created, 6th is refused (Clause 1)', async () => {
      mockCacheService.increment.mockResolvedValue(5)
      await service.sendCodeIfRestaurant('taverna@volos.coop')
      expect(mockCacheService.save).toHaveBeenCalledTimes(1)
      expect(mockMailService.send).toHaveBeenCalledTimes(1)

      mockCacheService.save.mockClear()
      mockMailService.send.mockClear()

      mockCacheService.increment.mockResolvedValue(6)
      await service.sendCodeIfRestaurant('taverna@volos.coop')
      expect(mockCacheService.save).not.toHaveBeenCalled()
      expect(mockMailService.send).not.toHaveBeenCalled()
    })

    test('when mail sending fails, logs error with userId and describeError, never email (Clause 4)', async () => {
      const mailError = new Error('SMTP connection refused to taverna@volos.coop')
      ;(mailError as any).code = 'ECONNREFUSED'
      ;(mailError as any).responseCode = 550
      mockMailService.send.mockRejectedValue(mailError)

      await service.sendCodeIfRestaurant('taverna@volos.coop')

      expect(loggerSpies.error).toHaveBeenCalledWith(
        'Could not send a password reset code to user user-partner-1: Error ECONNREFUSED 550'
      )
      const loggedText = loggerSpies.error.mock.calls.map((c) => c.join(' ')).join(' ')
      expect(loggedText).not.toContain('taverna@volos.coop')
      expect(loggedText).not.toContain('SMTP connection refused')
    })

    test('when cacheService fails, catches and logs error with userId and describeError, never email (Clause 4)', async () => {
      mockCacheService.setIfAbsent.mockRejectedValue(new Error('Redis connection lost for taverna@volos.coop'))

      await service.sendCodeIfRestaurant('taverna@volos.coop')

      expect(loggerSpies.error).toHaveBeenCalledWith('Password reset for user user-partner-1 failed: Error')
      const loggedText = loggerSpies.error.mock.calls.map((c) => c.join(' ')).join(' ')
      expect(loggedText).not.toContain('taverna@volos.coop')
    })

    test('sends mail in the partner user language when English', async () => {
      const enPartnerUser = new UserEntity({
        ...mockPartnerUser,
        language: 'en',
      })
      mockUserDomainService.findUserWithEmail.mockResolvedValue(enPartnerUser)
      ;(crypto.randomInt as jest.Mock).mockReturnValue(4219)

      await service.sendCodeIfRestaurant('taverna@volos.coop')

      expect(mockMailService.send).toHaveBeenCalledTimes(1)
      const sent = mockMailService.send.mock.calls[0][0]
      expect(sent.to).toBe('taverna@volos.coop')
      expect(sent.subject).toMatch(/^Password reset code/)
    })

    // Row 246: restaurants use the website, so their reset mail names the sign in page and never "the app".
    test('Row 246: restaurant reset email names the sign in page in both languages (text and html) and never mentions the app for a Greek user', async () => {
      ;(crypto.randomInt as jest.Mock).mockReturnValue(4219)

      await service.sendCodeIfRestaurant('taverna@volos.coop')

      expect(mockMailService.send).toHaveBeenCalledTimes(1)
      const sent = mockMailService.send.mock.calls[0][0]
      const greekWebsiteBody =
        'Πληκτρολογήστε αυτόν τον κωδικό επαναφοράς στη σελίδα σύνδεσης για να ορίσετε νέο κωδικό πρόσβασης. Ισχύει για 15 λεπτά. Αν δεν τον ζητήσατε εσείς, αγνοήστε αυτό το μήνυμα.'
      const englishWebsiteBody =
        "Type this code on the sign in page to set a new password. It works for 15 minutes. If you didn't ask for it, ignore this email."
      const englishWebsiteBodyHtml = englishWebsiteBody.replace("'", '&#39;')

      expect(sent.to).toBe('taverna@volos.coop')
      expect(sent.subject).toMatch(/^Κωδικός επαναφοράς/)
      expect(sent.subject).not.toContain('004219')

      expect(sent.text).toContain('004219')
      expect(sent.text).toContain(greekWebsiteBody)
      expect(sent.text).toContain(englishWebsiteBody)
      expect(sent.text.indexOf(greekWebsiteBody)).toBeLessThan(sent.text.indexOf(englishWebsiteBody))
      expect(sent.text).not.toMatch(/\bapp\b/i)
      expect(sent.text).not.toContain('εφαρμογή')

      expect(sent.html).toContain('004219')
      expect(sent.html).toContain(greekWebsiteBody)
      expect(sent.html).toContain(englishWebsiteBodyHtml)
      expect(sent.html.indexOf(greekWebsiteBody)).toBeLessThan(sent.html.indexOf(englishWebsiteBodyHtml))
      expect(sent.html).not.toMatch(/\bapp\b/i)
      expect(sent.html).not.toContain('εφαρμογή')
    })

    test('Row 246: restaurant reset email puts English sign in page wording first for an English user and never mentions the app', async () => {
      const enPartnerUser = new UserEntity({
        ...mockPartnerUser,
        language: 'en',
      })
      mockUserDomainService.findUserWithEmail.mockResolvedValue(enPartnerUser)
      ;(crypto.randomInt as jest.Mock).mockReturnValue(4219)

      await service.sendCodeIfRestaurant('taverna@volos.coop')

      expect(mockMailService.send).toHaveBeenCalledTimes(1)
      const sent = mockMailService.send.mock.calls[0][0]
      const greekWebsiteBody =
        'Πληκτρολογήστε αυτόν τον κωδικό επαναφοράς στη σελίδα σύνδεσης για να ορίσετε νέο κωδικό πρόσβασης. Ισχύει για 15 λεπτά. Αν δεν τον ζητήσατε εσείς, αγνοήστε αυτό το μήνυμα.'
      const englishWebsiteBody =
        "Type this code on the sign in page to set a new password. It works for 15 minutes. If you didn't ask for it, ignore this email."
      const englishWebsiteBodyHtml = englishWebsiteBody.replace("'", '&#39;')

      expect(sent.subject).toMatch(/^Password reset code/)
      expect(sent.text).toContain(englishWebsiteBody)
      expect(sent.text).toContain(greekWebsiteBody)
      expect(sent.text.indexOf(englishWebsiteBody)).toBeLessThan(sent.text.indexOf(greekWebsiteBody))
      expect(sent.html).toContain(englishWebsiteBodyHtml)
      expect(sent.html).toContain(greekWebsiteBody)
      expect(sent.html.indexOf(englishWebsiteBodyHtml)).toBeLessThan(sent.html.indexOf(greekWebsiteBody))
      expect(sent.text).not.toMatch(/\bapp\b/i)
      expect(sent.text).not.toContain('εφαρμογή')
      expect(sent.html).not.toMatch(/\bapp\b/i)
      expect(sent.html).not.toContain('εφαρμογή')
    })
  })

  describe('Row 153: claimRestaurantCode (Clause 2, Clause 4)', () => {
    const validCode = '004219'
    let validHash: string

    beforeEach(() => {
      validHash = crypto.createHmac('sha256', testSecretKey).update(`user-partner-1:${validCode}`).digest('hex')

      mockUserDomainService.findUserWithEmail.mockResolvedValue(mockPartnerUser)
      mockPartnerRepository.findByUserId.mockResolvedValue({ id: 'partner-1' })
      mockCacheService.increment.mockResolvedValue(1) // tries = 1
      mockCacheService.get.mockResolvedValue({ codeHash: validHash })
      mockCacheService.take.mockResolvedValue({ codeHash: validHash })
      mockCacheService.delete.mockResolvedValue(undefined)
    })

    test('successfully claims code with take (GETDEL), deletes tries, and returns restaurant (Clause 2)', async () => {
      const result = await service.claimRestaurantCode('taverna@volos.coop', validCode)

      expect(result.user.id).toBe('user-partner-1')
      expect(result.partnerId).toBe('partner-1')

      const keys = resetKeys('user-partner-1')
      expect(mockCacheService.increment).toHaveBeenCalledWith(keys.tries, RESET_CODE_TTL_SECONDS)
      expect(mockCacheService.increment).toHaveBeenCalledWith(keys.dayTries, 86400)
      expect(mockCacheService.get).toHaveBeenCalledWith(keys.code)
      expect(mockCacheService.take).toHaveBeenCalledWith(keys.code)
      expect(mockCacheService.delete).toHaveBeenCalledWith(keys.tries)
    })

    test('throws 400 when restaurant is not found (unknown email, rider email, admin email)', async () => {
      mockUserDomainService.findUserWithEmail.mockResolvedValue(null)

      await expect(service.claimRestaurantCode('unknown@volos.coop', validCode)).rejects.toThrow(
        new errors.BadRequestException(RESET_CODE_REFUSED_MESSAGE)
      )
      expect(mockCacheService.increment).not.toHaveBeenCalled()
    })

    test('per-code limit boundary: at exactly 5 tries with the right code succeeds (Clause 2)', async () => {
      const keys = resetKeys('user-partner-1')
      mockCacheService.increment.mockImplementation(async (key: string) => {
        if (key === keys.tries) return 5
        if (key === keys.dayTries) return 5
        return 1
      })

      const result = await service.claimRestaurantCode('taverna@volos.coop', validCode)

      expect(result.user.id).toBe('user-partner-1')
      expect(mockCacheService.take).toHaveBeenCalledWith(keys.code)
    })

    test('per-code limit boundary: at 6 tries (> 5), code is deleted and refused without comparing (Clause 2)', async () => {
      const keys = resetKeys('user-partner-1')
      mockCacheService.increment.mockImplementation(async (key: string) => {
        if (key === keys.tries) return 6
        if (key === keys.dayTries) return 6
        return 1
      })

      await expect(service.claimRestaurantCode('taverna@volos.coop', validCode)).rejects.toThrow(
        new errors.BadRequestException(RESET_CODE_REFUSED_MESSAGE)
      )

      expect(mockCacheService.delete).toHaveBeenCalledWith(keys.code)
      expect(mockCacheService.get).not.toHaveBeenCalled()
      expect(mockCacheService.take).not.toHaveBeenCalled()
    })

    test('day tries limit boundary: at exactly 10 day tries the right code works (Clause 2)', async () => {
      const keys = resetKeys('user-partner-1')
      mockCacheService.increment.mockImplementation(async (key: string) => {
        if (key === keys.dayTries) return 10
        if (key === keys.tries) return 1
        return 1
      })

      const result = await service.claimRestaurantCode('taverna@volos.coop', validCode)

      expect(result.user.id).toBe('user-partner-1')
      expect(mockCacheService.increment).toHaveBeenCalledWith(keys.dayTries, 86400)
      expect(mockCacheService.take).toHaveBeenCalledWith(keys.code)
    })

    test('day tries limit boundary: above 10 day tries (> 10), code is deleted and refused without comparing (Clause 2)', async () => {
      const keys = resetKeys('user-partner-1')
      mockCacheService.increment.mockImplementation(async (key: string) => {
        if (key === keys.dayTries) return 11
        if (key === keys.tries) return 1
        return 1
      })

      await expect(service.claimRestaurantCode('taverna@volos.coop', validCode)).rejects.toThrow(
        new errors.BadRequestException(RESET_CODE_REFUSED_MESSAGE)
      )

      expect(mockCacheService.delete).toHaveBeenCalledWith(keys.code)
      expect(mockCacheService.get).not.toHaveBeenCalled()
      expect(mockCacheService.take).not.toHaveBeenCalled()
    })

    test('throws 400 when no pending code exists in cache (null) (Clause 2)', async () => {
      mockCacheService.get.mockResolvedValue(null)

      await expect(service.claimRestaurantCode('taverna@volos.coop', validCode)).rejects.toThrow(
        new errors.BadRequestException(RESET_CODE_REFUSED_MESSAGE)
      )
      expect(mockCacheService.take).not.toHaveBeenCalled()
    })

    test('throws 400 when code hash does not match (Clause 2)', async () => {
      const wrongCode = '999999'

      await expect(service.claimRestaurantCode('taverna@volos.coop', wrongCode)).rejects.toThrow(
        new errors.BadRequestException(RESET_CODE_REFUSED_MESSAGE)
      )
      expect(mockCacheService.take).not.toHaveBeenCalled()
    })

    test('single use: throws 400 when take returns null (already claimed) (Clause 2)', async () => {
      mockCacheService.take.mockResolvedValue(null)

      await expect(service.claimRestaurantCode('taverna@volos.coop', validCode)).rejects.toThrow(
        new errors.BadRequestException(RESET_CODE_REFUSED_MESSAGE)
      )
    })

    test('throws 400 when take returns a different hash (replaced code during race) (Clause 2)', async () => {
      mockCacheService.take.mockResolvedValue({ codeHash: 'different-hash' })

      await expect(service.claimRestaurantCode('taverna@volos.coop', validCode)).rejects.toThrow(
        new errors.BadRequestException(RESET_CODE_REFUSED_MESSAGE)
      )
    })
  })
})

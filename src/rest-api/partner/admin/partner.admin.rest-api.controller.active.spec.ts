import { EnumCountryCode, EnumUserRole } from '@prisma/types'
import { HTTP_CODE_METADATA } from '@nestjs/common/constants'
import { ROLES_KEY } from 'src/decorators/roles.decorator'
import { PartnerAdminRestApiController } from './partner.admin.rest-api.controller'
import { PartnerDomainService } from 'src/domains/partner/partner.domain.service'
import { PartnerAvailabilityDomainService } from 'src/domains/partner/partner-availability.domain.service'
import { PartnerAdminRestApiService } from './partner.admin.rest-api.service'
import { PartnerEntity } from 'src/domains/partner/entities/partner.entity'
import { UserEntity } from 'src/domains/user/entities/user.entity'
import { PartnerAdminDto } from './dtos/partner.admin.dto'

describe('PartnerAdminRestApiController', () => {
  let controller: PartnerAdminRestApiController
  let mockPartnerDomainService: jest.Mocked<PartnerDomainService>
  let mockPartnerAdminRestApiService: jest.Mocked<PartnerAdminRestApiService>
  let mockPartnerAvailabilityDomainService: jest.Mocked<PartnerAvailabilityDomainService>
  // Spec 0079: the webhook routes' service.
  let mockPartnerWebhookAdminService: {
    makeSecret: jest.Mock
    messagesOf: jest.Mock
    resend: jest.Mock
  }

  const mockPartnerEntity = new PartnerEntity({
    id: 'partner-100',
    name: 'Taverna Volos',
    logo: null,
    phoneNumber: '+302421000000',
    webhookUrl: null,
    usualPrepMinutes: 15,
    busyExtraMinutes: null,
    pausedUntil: null,
    disabledAt: null,
    disabledReason: null,
    userId: 'user-200',
    pickupLocationId: 'loc-300',
    createdAt: new Date('2026-07-01T10:00:00Z'),
    updatedAt: new Date('2026-07-01T10:00:00Z'),
    user: { email: 'taverna@volos.gr', apiKeyCreatedAt: null, apiKeyRemovedByResetAt: null },
    pickupLocation: {
      id: 'loc-300',
      addressLine1: null,
      addressLine2: null,
      city: 'Volos',
      state: 'Magnesia',
      street: 'Iasonos',
      zipCode: '38221',
      countryCode: EnumCountryCode.GR,
      stateCode: 'Magnesia',
      houseNumber: '12',
      longitude: 22.944,
      latitude: 39.362,
      formattedAddress: 'Iasonos 12, Volos',
      area: null,
      createdAt: new Date('2026-07-01T10:00:00Z'),
      updatedAt: new Date('2026-07-01T10:00:00Z'),
    },
  })

  // Spec 0108: the read routes answer by the signed in person's role.
  const viewer = new UserEntity({ id: 'admin-user-7', role: [EnumUserRole.ADMIN] } as any)
  const dispatcher = new UserEntity({ id: 'dispatcher-1', role: [EnumUserRole.DISPATCHER] } as any)

  beforeEach(() => {
    mockPartnerDomainService = {
      getMany: jest.fn(),
      getByIdOrThrow: jest.fn(),
    } as unknown as jest.Mocked<PartnerDomainService>

    mockPartnerAdminRestApiService = {
      createRestaurant: jest.fn(),
      updateRestaurant: jest.fn(),
      rotatePassword: jest.fn(),
      createApiKey: jest.fn(),
      removeApiKey: jest.fn(),
    } as unknown as jest.Mocked<PartnerAdminRestApiService>

    mockPartnerAvailabilityDomainService = {
      disable: jest.fn(),
      enable: jest.fn(),
      getChanges: jest.fn(),
    } as unknown as jest.Mocked<PartnerAvailabilityDomainService>

    mockPartnerWebhookAdminService = {
      makeSecret: jest.fn(),
      messagesOf: jest.fn(),
      resend: jest.fn(),
    }

    controller = new PartnerAdminRestApiController(
      mockPartnerDomainService,
      mockPartnerAdminRestApiService,
      mockPartnerAvailabilityDomainService,
      { getWaitRecord: jest.fn() } as any,
      mockPartnerWebhookAdminService as any,
    )
  })

  describe('listPartners', () => {
    test('returns paginated partner DTO from domain service getMany', async () => {
      mockPartnerDomainService.getMany.mockResolvedValue({
        data: [mockPartnerEntity],
        pagination: {
          perPage: 10,
          totalItems: 1,
          totalPages: 1,
          currentItems: 1,
          currentPage: 1,
          prevPage: null,
          nextPage: null,
        },
      })

      const result = await controller.listPartners({ page: 1, perPage: 10 }, viewer)

      expect(mockPartnerDomainService.getMany).toHaveBeenCalledWith(1, 10, undefined, true)
      expect(result.data).toHaveLength(1)
      expect(result.data[0]?.id).toBe('partner-100')
      expect(result.pagination?.totalItems).toBe(1)
    })
  })

  // Row 106: the restaurants list search reaches the domain service unchanged; dropping it in the
  // controller would make every search list every restaurant.
  describe('listPartners search (scope row 106)', () => {
    const emptyPage = {
      data: [],
      pagination: { perPage: 10, totalItems: 0, totalPages: 0, currentItems: 0, currentPage: 1, prevPage: null, nextPage: null },
    }

    test('hands the search text to getMany as its third argument', async () => {
      mockPartnerDomainService.getMany.mockResolvedValue(emptyPage)

      await controller.listPartners({ page: 2, perPage: 10, search: 'Νόσης Ιάσονος' }, viewer)

      expect(mockPartnerDomainService.getMany).toHaveBeenCalledTimes(1)
      expect(mockPartnerDomainService.getMany).toHaveBeenCalledWith(2, 10, 'Νόσης Ιάσονος', true)
    })

    // Spec 0108 (AC-6): a dispatcher's search must not look in the login emails, or it could guess one.
    test("a dispatcher's search leaves the login emails out", async () => {
      mockPartnerDomainService.getMany.mockResolvedValue(emptyPage)

      await controller.listPartners({ page: 1, perPage: 10, search: 'nosh' }, dispatcher)

      expect(mockPartnerDomainService.getMany).toHaveBeenCalledWith(1, 10, 'nosh', false)
    })

    test('hands undefined when no search was sent', async () => {
      mockPartnerDomainService.getMany.mockResolvedValue(emptyPage)

      await controller.listPartners({ page: 1, perPage: 10 }, viewer)

      expect(mockPartnerDomainService.getMany.mock.calls[0]?.[2]).toBeUndefined()
    })
  })

  describe('getPartnerById', () => {
    test('returns PartnerAdminDto for partner matching requested ID', async () => {
      mockPartnerDomainService.getByIdOrThrow.mockResolvedValue(mockPartnerEntity)

      const result = await controller.getPartnerById('partner-100', viewer)

      expect(mockPartnerDomainService.getByIdOrThrow).toHaveBeenCalledWith('partner-100')
      expect(result.id).toBe('partner-100')
      expect(result.name).toBe('Taverna Volos')
      expect((result as PartnerAdminDto).email).toBe('taverna@volos.gr')
    })
  })

  describe('createPartner', () => {
    test('delegates restaurant creation to admin REST API service and wraps result in DTO', async () => {
      mockPartnerAdminRestApiService.createRestaurant.mockResolvedValue(mockPartnerEntity)

      const input = {
        name: 'Taverna Volos',
        email: 'taverna@volos.gr',
        password: 'securePassword123',
      }

      const result = await controller.createPartner(input)

      expect(mockPartnerAdminRestApiService.createRestaurant).toHaveBeenCalledWith(input)
      expect(result.id).toBe('partner-100')
      expect(result.name).toBe('Taverna Volos')
    })
  })

  describe('updatePartner', () => {
    const editor = new UserEntity({ id: 'admin-user-7', role: [EnumUserRole.ADMIN] } as any)

    test('delegates update to admin REST API service, with the admin, and returns updated DTO', async () => {
      mockPartnerAdminRestApiService.updateRestaurant.mockResolvedValue({
        partner: mockPartnerEntity,
        newWebhookSecret: null,
      })

      const input = { name: 'Taverna Volos Updated' }
      const result = await controller.updatePartner('partner-100', input, editor)

      expect(mockPartnerAdminRestApiService.updateRestaurant).toHaveBeenCalledWith('partner-100', input, 'admin-user-7')
      expect(result.id).toBe('partner-100')
      // Spec 0079 (AC-8): no secret was made, so the answer has no such field at all.
      expect(result).not.toHaveProperty('newWebhookSecret')
    })

    test('spec 0079 (AC-8): a secret the edit made is in this answer, once', async () => {
      mockPartnerAdminRestApiService.updateRestaurant.mockResolvedValue({
        partner: new PartnerEntity({ ...mockPartnerEntity, webhookUrl: 'https://own.example/hook' } as any),
        newWebhookSecret: 'whsec_made-now',
      })

      const result = await controller.updatePartner('partner-100', { webhookUrl: 'https://own.example/hook' }, editor)

      expect(result.newWebhookSecret).toBe('whsec_made-now')
      expect(result.webhookUrl).toBe('https://own.example/hook')
    })
  })

  // Spec 0079: the restaurant's webhook routes, admins only, with the admin's id passed on.
  describe('webhook routes (spec 0079)', () => {
    const admin = new UserEntity({ id: 'admin-user-7', role: [EnumUserRole.ADMIN] } as any)
    const row = {
      id: 'msg-1',
      deliveryId: 'del-1',
      partnerId: 'partner-100',
      sequence: 2,
      eventType: 'PICKED_UP',
      oldStatus: 'DISPATCHED',
      newStatus: 'PICKED_UP',
      occurredAt: new Date('2026-12-17T10:00:00Z'),
      status: 'WAITING',
      tries: 0,
      nextTryAt: new Date('2026-12-17T10:05:00Z'),
      lastTryAt: new Date('2026-12-17T10:04:00Z'),
      lastAnswer: 'HTTP 500',
      deliveredAt: null,
      givenUpAt: null,
      resentAt: new Date('2026-12-17T10:05:00Z'),
      resentByUserId: 'admin-user-7',
      createdAt: new Date('2026-12-17T10:00:00Z'),
    }

    test('POST webhook-secret answers the secret, its date and until when the old one signs (AC-8)', async () => {
      const createdAt = new Date('2026-12-17T10:00:00Z')
      const previousValidUntil = new Date('2026-12-18T10:00:00Z')
      mockPartnerWebhookAdminService.makeSecret.mockResolvedValue({ secret: 'whsec_x', createdAt, previousValidUntil })

      const result = await controller.createWebhookSecret('partner-100', admin)

      expect(mockPartnerWebhookAdminService.makeSecret).toHaveBeenCalledWith('partner-100', 'admin-user-7', expect.any(Date))
      expect({ ...result }).toEqual({ secret: 'whsec_x', createdAt, previousValidUntil })
    })

    test('GET webhook-messages answers the figures and the given up rows, by ids and statuses only (AC-11)', async () => {
      mockPartnerWebhookAdminService.messagesOf.mockResolvedValue({
        lastDeliveredAt: null,
        waitingCount: 3,
        givenUpCount: 1,
        givenUp: [{ ...row, status: 'GIVEN_UP', givenUpAt: new Date('2026-12-17T10:20:00Z') }],
      })

      const result = await controller.getWebhookMessages('partner-100')

      expect(mockPartnerWebhookAdminService.messagesOf).toHaveBeenCalledWith('partner-100', expect.any(Date))
      expect(result.waitingCount).toBe(3)
      expect(result.givenUpCount).toBe(1)
      expect(result.givenUp[0]!.id).toBe('msg-1')
      // The admin's id who pressed Send again is kept on the row, never put in an answer.
      expect(result.givenUp[0]).not.toHaveProperty('resentByUserId')
      expect(result.givenUp[0]).not.toHaveProperty('nextTryAt')
    })

    test('POST resend passes the restaurant, the message and the admin, and answers the row waiting again (AC-13)', async () => {
      mockPartnerWebhookAdminService.resend.mockResolvedValue(row)

      const result = await controller.resendWebhookMessage('partner-100', 'msg-1', admin)

      expect(mockPartnerWebhookAdminService.resend).toHaveBeenCalledWith(
        'partner-100',
        'msg-1',
        'admin-user-7',
        expect.any(Date)
      )
      expect(result.status).toBe('WAITING')
      expect(result.resentAt).toEqual(row.resentAt)
    })

    test.each(['createWebhookSecret', 'getWebhookMessages', 'resendWebhookMessage'] as const)(
      '%s is for admins only',
      (handler) => {
        expect(Reflect.getMetadata(ROLES_KEY, controller[handler])).toEqual([EnumUserRole.ADMIN])
      }
    )

    test('Send again answers 200, not 201', () => {
      expect(Reflect.getMetadata(HTTP_CODE_METADATA, controller.resendWebhookMessage)).toBe(200)
    })
  })

  describe('rotatePartnerPassword (Spec 0037, AC-1)', () => {
    const mockAdmin = new UserEntity({
      id: 'admin-user-42',
      email: 'admin@coop.gr',
      password: 'hashed-admin-pw',
      role: [EnumUserRole.ADMIN],
      username: null,
      apiKeyHash: null,
      apiKeyCreatedAt: null,
      apiKeyRemovedByResetAt: null,
      credentialsChangedAt: null,
      language: 'el',
      createdAt: new Date(),
      updatedAt: new Date(),
    })

    test('returns 200 PartnerRotatePasswordAdminDto with new apiKey when restaurant had a key (AC-1)', async () => {
      mockPartnerAdminRestApiService.rotatePassword.mockResolvedValue('ock_new_replaced_key_123')

      const result = await controller.rotatePartnerPassword(
        'partner-100',
        { password: 'newSecurePassword123' },
        mockAdmin,
      )

      expect(mockPartnerAdminRestApiService.rotatePassword).toHaveBeenCalledWith(
        'partner-100',
        'newSecurePassword123',
        'admin-user-42',
      )
      expect(result.apiKey).toBe('ock_new_replaced_key_123')
    })

    test('returns 200 PartnerRotatePasswordAdminDto with apiKey: null when restaurant had no key (AC-1)', async () => {
      mockPartnerAdminRestApiService.rotatePassword.mockResolvedValue(null)

      const result = await controller.rotatePartnerPassword(
        'partner-100',
        { password: 'newSecurePassword123' },
        mockAdmin,
      )

      expect(mockPartnerAdminRestApiService.rotatePassword).toHaveBeenCalledWith(
        'partner-100',
        'newSecurePassword123',
        'admin-user-42',
      )
      expect(result.apiKey).toBeNull()
    })
  })

  describe('createPartnerApiKey (Spec 0037, AC-3)', () => {
    test('calls createApiKey on service and returns 201 PartnerApiKeyAdminDto with key and created date', async () => {
      const mockAdmin = new UserEntity({
        id: 'admin-user-42',
        email: 'admin@coop.gr',
        password: 'hash',
        role: [EnumUserRole.ADMIN],
        username: null,
        apiKeyHash: null,
        apiKeyCreatedAt: null,
        apiKeyRemovedByResetAt: null,
        credentialsChangedAt: null,
        language: 'el',
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      const createdAt = new Date('2026-11-18T12:00:00Z')
      mockPartnerAdminRestApiService.createApiKey.mockResolvedValue({
        apiKey: 'ock_new_admin_key_789',
        apiKeyCreatedAt: createdAt,
      })

      const result = await controller.createPartnerApiKey('partner-100', mockAdmin)

      expect(mockPartnerAdminRestApiService.createApiKey).toHaveBeenCalledWith('partner-100', 'admin-user-42')
      expect(result.apiKey).toBe('ock_new_admin_key_789')
      expect(result.apiKeyCreatedAt).toBe(createdAt)
    })
  })

  describe('removePartnerApiKey (Spec 0037, AC-4)', () => {
    test('calls removeApiKey on service and returns undefined (204 No Content)', async () => {
      const mockAdmin = new UserEntity({
        id: 'admin-user-42',
        email: 'admin@coop.gr',
        password: 'hash',
        role: [EnumUserRole.ADMIN],
        username: null,
        apiKeyHash: null,
        apiKeyCreatedAt: null,
        apiKeyRemovedByResetAt: null,
        credentialsChangedAt: null,
        language: 'el',
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      mockPartnerAdminRestApiService.removeApiKey.mockResolvedValue(undefined)

      const result = await controller.removePartnerApiKey('partner-100', mockAdmin)

      expect(mockPartnerAdminRestApiService.removeApiKey).toHaveBeenCalledWith('partner-100', 'admin-user-42')
      expect(result).toBeUndefined()
    })
  })

  describe('routing and security metadata (Spec 0037 AC-11)', () => {
    test('createPartnerApiKey handler carries @Roles([ADMIN])', () => {
      const roles = Reflect.getMetadata(ROLES_KEY, controller.createPartnerApiKey)
      expect(roles).toEqual([EnumUserRole.ADMIN])
    })

    test('removePartnerApiKey handler carries @Roles([ADMIN]) and HTTP code 204', () => {
      const roles = Reflect.getMetadata(ROLES_KEY, controller.removePartnerApiKey)
      expect(roles).toEqual([EnumUserRole.ADMIN])
      const httpCode = Reflect.getMetadata(HTTP_CODE_METADATA, controller.removePartnerApiKey)
      expect(httpCode).toBe(204)
    })

    test('rotatePartnerPassword handler carries @Roles([ADMIN]) and HTTP code 200', () => {
      const roles = Reflect.getMetadata(ROLES_KEY, controller.rotatePartnerPassword)
      expect(roles).toEqual([EnumUserRole.ADMIN])
      const httpCode = Reflect.getMetadata(HTTP_CODE_METADATA, controller.rotatePartnerPassword)
      expect(httpCode).toBe(200)
    })
  })
})

import {
  AuthMiddleware,
  BEARER_SCHEME,
  MIXED_CREDENTIALS_MESSAGE,
  REFRESH_TOKENS_METHOD,
  REFRESH_TOKENS_PATH,
} from './AuthMiddleware'
import { CREDENTIALS_CHANGED_MESSAGE, accountDeactivatedMessage } from '../domains/auth/credentials-change'
import { API_KEY_IN_URL_MESSAGE } from '../domains/auth/api-key'
import { AccountDeactivatedException, CredentialsChangedException, ErrorCode, UnauthorizedException } from '../errors'
import { EnumUserRole } from '@prisma/types'
import { UserEntity } from '../domains/user/entities/user.entity'
import { ExtractJwt } from 'passport-jwt'
import 'reflect-metadata'
import { Controller, INestApplication, MiddlewareConsumer, Module, NestModule, Get, Post } from '@nestjs/common'
import { Test } from '@nestjs/testing'
import { HttpAdapterHost } from '@nestjs/core'
import request from 'supertest'
import { HttpExceptionFilter } from '../filters/HttpExceptions.filter'
import { AuthDomainService } from '../domains/auth/auth.domain.service'
import { CourierDomainService } from '../domains/courier/courier.domain.service'
import { PartnerDomainService } from '../domains/partner/partner.domain.service'

describe('AuthMiddleware', () => {
  let middleware: AuthMiddleware
  let mockAuthService: any
  let mockCourierDomainService: any
  let mockPartnerDomainService: any

  // Sample partner and courier users for testing credential resolution
  const mockPartnerUser = new UserEntity({
    id: 'user-partner-1',
    email: 'nosh@coop.gr',
    password: 'hash',
    role: [EnumUserRole.PARTNER],
    username: 'nosh',
    apiKeyHash: 'hash-nosh-123',
    apiKeyCreatedAt: new Date('2026-07-01T10:00:00Z'),
    apiKeyRemovedByResetAt: null,
    credentialsChangedAt: null,
    language: 'el',
    createdAt: new Date('2026-07-01T10:00:00Z'),
    updatedAt: new Date('2026-07-01T10:00:00Z'),
  })

  const mockCourierUser = new UserEntity({
    id: 'user-courier-1',
    email: 'rider@coop.gr',
    password: 'hash',
    role: [EnumUserRole.COURIER],
    username: 'rider1',
    apiKeyHash: null,
    apiKeyCreatedAt: null,
    apiKeyRemovedByResetAt: null,
    credentialsChangedAt: null,
    language: 'el',
    createdAt: new Date('2026-07-01T10:00:00Z'),
    updatedAt: new Date('2026-07-01T10:00:00Z'),
  })

  const mockPartnerEntity = { id: 'partner-nosh-id', userId: 'user-partner-1' }
  const mockCourierEntity = { id: 'courier-rider-id', userId: 'user-courier-1' }

  beforeEach(() => {
    mockAuthService = {
      userForAuthorizationHeader: jest.fn(),
      userForRefreshToken: jest.fn(),
      userForApiKey: jest.fn(),
    }
    mockCourierDomainService = {
      getByUserId: jest.fn(),
    }
    mockPartnerDomainService = {
      getByUserId: jest.fn(),
    }

    middleware = new AuthMiddleware(mockAuthService, mockCourierDomainService, mockPartnerDomainService)
  })

  describe('Spec 0013 AC-5: passes 401 credentials changed on', () => {
    test('passes 401 CredentialsChangedException with CREDENTIALS_CHANGED_MESSAGE on, code kept, when authorization header token was issued before credentials change', async () => {
      // Spec 0051 (cross check 3): the door now throws its own exception, with the code the app reads.
      const credentialsChangedErr = new CredentialsChangedException(CREDENTIALS_CHANGED_MESSAGE)
      mockAuthService.userForAuthorizationHeader.mockRejectedValue(credentialsChangedErr)

      const req: any = {
        headers: {
          authorization: 'Bearer revoked-token',
        },
        query: {},
      }
      const res: any = {}
      const next = jest.fn()

      // Silence console.log from AuthMiddleware catch block
      jest.spyOn(console, 'log').mockImplementation(() => {})

      await middleware.use(req, res, next)

      expect(next).toHaveBeenCalledTimes(1)
      const passedError = next.mock.calls[0][0]
      expect(passedError).toBe(credentialsChangedErr)
      expect(passedError).toBeInstanceOf(CredentialsChangedException)
      expect(passedError).not.toBeInstanceOf(UnauthorizedException)
      expect(passedError.getStatus()).toBe(401)
      expect(passedError.code).toBe(ErrorCode.CREDENTIALS_CHANGED)
      expect(passedError.message).toBe(CREDENTIALS_CHANGED_MESSAGE)
    })

    test('passes 401 CredentialsChangedException on, code kept, when x-refresh-token was issued before credentials change', async () => {
      const credentialsChangedErr = new CredentialsChangedException(CREDENTIALS_CHANGED_MESSAGE)
      mockAuthService.userForRefreshToken.mockRejectedValue(credentialsChangedErr)

      const req: any = {
        headers: {
          'x-refresh-token': 'revoked-refresh-token',
        },
        query: {},
        method: 'POST',
        originalUrl: REFRESH_TOKENS_PATH,
      }
      const res: any = {}
      const next = jest.fn()

      jest.spyOn(console, 'log').mockImplementation(() => {})

      await middleware.use(req, res, next)

      expect(next).toHaveBeenCalledTimes(1)
      const passedError = next.mock.calls[0][0]
      expect(passedError).toBe(credentialsChangedErr)
      expect(passedError.getStatus()).toBe(401)
      expect(passedError.code).toBe(ErrorCode.CREDENTIALS_CHANGED)
      expect(passedError.message).toBe(CREDENTIALS_CHANGED_MESSAGE)
    })

    test('attaches currentUser and calls next() without error for valid authorization header', async () => {
      const user = new UserEntity({
        id: 'admin-1',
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
      mockAuthService.userForAuthorizationHeader.mockResolvedValue(user)

      const req: any = {
        headers: {
          authorization: 'Bearer valid-token',
        },
        query: {},
      }
      const res: any = {}
      const next = jest.fn()

      await middleware.use(req, res, next)

      expect(req.currentUser).toBe(user)
      expect(next).toHaveBeenCalledWith()
    })
  })

  // Spec 0051 (AC-2, cross checks 2 and 3): a deactivated rider's bearer and refresh are refused with the
  // code ACCOUNT_DEACTIVATED. The middleware must hand that error on as it is: turning it into the plain
  // "Unauthorized" would lose the code the app's notice reads.
  describe('Spec 0051: passes 401 ACCOUNT_DEACTIVATED on, unchanged', () => {
    const deactivatedErr = () => new AccountDeactivatedException(accountDeactivatedMessage(null))

    beforeEach(() => {
      jest.spyOn(console, 'log').mockImplementation(() => {})
    })

    test('a bearer token of a deactivated rider: the same error reaches next, and no rider is attached', async () => {
      const err = deactivatedErr()
      mockAuthService.userForAuthorizationHeader.mockRejectedValue(err)
      const req: any = { headers: { authorization: 'Bearer deactivated-token' }, query: {} }
      const next = jest.fn()

      await middleware.use(req, {} as any, next)

      expect(next).toHaveBeenCalledTimes(1)
      const passedError = next.mock.calls[0][0]
      expect(passedError).toBe(err)
      expect(passedError.getStatus()).toBe(401)
      expect(passedError.code).toBe(ErrorCode.ACCOUNT_DEACTIVATED)
      expect(passedError.message).toBe(
        'Your account was deactivated by the co-op. If you think this is a mistake, contact the co-op.'
      )
      expect(req.currentUser).toBeUndefined()
      expect(req.currentCourier).toBeUndefined()
      expect(mockCourierDomainService.getByUserId).not.toHaveBeenCalled()
    })

    test('a refresh token of a deactivated rider: the same error reaches next', async () => {
      const err = deactivatedErr()
      mockAuthService.userForRefreshToken.mockRejectedValue(err)
      const req: any = {
        headers: { 'x-refresh-token': 'deactivated-refresh-token' },
        query: {},
        method: 'POST',
        originalUrl: REFRESH_TOKENS_PATH,
      }
      const next = jest.fn()

      await middleware.use(req, {} as any, next)

      expect(next).toHaveBeenCalledTimes(1)
      const passedError = next.mock.calls[0][0]
      expect(passedError).toBe(err)
      expect(passedError.code).toBe(ErrorCode.ACCOUNT_DEACTIVATED)
      expect(passedError.getStatus()).toBe(401)
      expect(req.currentUser).toBeUndefined()
    })
  })

  describe('Scope row 113: refuses mixed credentials (API key beside login token)', () => {
    test('x-api-key header + "Bearer <token>": next called with 401 UnauthorizedException(MIXED_CREDENTIALS_MESSAGE), no lookups performed, req.currentUser unset', async () => {
      const req: any = {
        headers: {
          'x-api-key': 'nosh-api-key-123',
          authorization: 'Bearer rider-jwt-token',
        },
        query: {},
      }
      const res: any = {}
      const next = jest.fn()

      await middleware.use(req, res, next)

      // (1) Request is refused with 401 UnauthorizedException carrying MIXED_CREDENTIALS_MESSAGE
      expect(next).toHaveBeenCalledTimes(1)
      const passedError = next.mock.calls[0][0]
      expect(passedError).toBeInstanceOf(UnauthorizedException)
      expect(passedError.getStatus()).toBe(401)
      expect(passedError.message).toBe(MIXED_CREDENTIALS_MESSAGE)

      // (2) NONE of userForApiKey, userForAuthorizationHeader, userForRefreshToken is called
      expect(mockAuthService.userForApiKey).not.toHaveBeenCalled()
      expect(mockAuthService.userForAuthorizationHeader).not.toHaveBeenCalled()
      expect(mockAuthService.userForRefreshToken).not.toHaveBeenCalled()
      expect(mockPartnerDomainService.getByUserId).not.toHaveBeenCalled()
      expect(mockCourierDomainService.getByUserId).not.toHaveBeenCalled()

      // (3) req.currentUser stays unset
      expect(req.currentUser).toBeUndefined()
      expect(req.currentPartner).toBeUndefined()
      expect(req.currentCourier).toBeUndefined()
    })

    test('?api_key query + Bearer: refused first with 401 UnauthorizedException(API_KEY_IN_URL_MESSAGE) (address sentence wins over mixed credentials), no lookups performed, req.currentUser unset', async () => {
      const req: any = {
        headers: {
          authorization: 'Bearer valid-jwt-token',
        },
        query: {
          api_key: 'nosh-api-key-123',
        },
      }
      const res: any = {}
      const next = jest.fn()

      await middleware.use(req, res, next)

      expect(next).toHaveBeenCalledTimes(1)
      const passedError = next.mock.calls[0][0]
      expect(passedError).toBeInstanceOf(UnauthorizedException)
      expect(passedError.getStatus()).toBe(401)
      expect(passedError.message).toBe(API_KEY_IN_URL_MESSAGE)

      expect(mockAuthService.userForApiKey).not.toHaveBeenCalled()
      expect(mockAuthService.userForAuthorizationHeader).not.toHaveBeenCalled()
      expect(mockAuthService.userForRefreshToken).not.toHaveBeenCalled()
      expect(req.currentUser).toBeUndefined()
    })

    test('x-api-key + x-refresh-token: next called with 401 UnauthorizedException(MIXED_CREDENTIALS_MESSAGE), no lookups performed, req.currentUser unset', async () => {
      const req: any = {
        headers: {
          'x-api-key': 'nosh-api-key-123',
          'x-refresh-token': 'valid-refresh-token-value',
        },
        query: {},
      }
      const res: any = {}
      const next = jest.fn()

      await middleware.use(req, res, next)

      expect(next).toHaveBeenCalledTimes(1)
      const passedError = next.mock.calls[0][0]
      expect(passedError).toBeInstanceOf(UnauthorizedException)
      expect(passedError.getStatus()).toBe(401)
      expect(passedError.message).toBe(MIXED_CREDENTIALS_MESSAGE)

      expect(mockAuthService.userForApiKey).not.toHaveBeenCalled()
      expect(mockAuthService.userForAuthorizationHeader).not.toHaveBeenCalled()
      expect(mockAuthService.userForRefreshToken).not.toHaveBeenCalled()
      expect(req.currentUser).toBeUndefined()
    })

    test('?api_key query + x-refresh-token: refused first with 401 UnauthorizedException(API_KEY_IN_URL_MESSAGE) (address sentence wins over mixed credentials), no lookups performed, req.currentUser unset', async () => {
      const req: any = {
        headers: {
          'x-refresh-token': 'valid-refresh-token-value',
        },
        query: {
          api_key: 'nosh-api-key-123',
        },
      }
      const res: any = {}
      const next = jest.fn()

      await middleware.use(req, res, next)

      expect(next).toHaveBeenCalledTimes(1)
      const passedError = next.mock.calls[0][0]
      expect(passedError).toBeInstanceOf(UnauthorizedException)
      expect(passedError.getStatus()).toBe(401)
      expect(passedError.message).toBe(API_KEY_IN_URL_MESSAGE)

      expect(mockAuthService.userForApiKey).not.toHaveBeenCalled()
      expect(mockAuthService.userForAuthorizationHeader).not.toHaveBeenCalled()
      expect(mockAuthService.userForRefreshToken).not.toHaveBeenCalled()
      expect(req.currentUser).toBeUndefined()
    })

    test('refuses mixed credentials whichever route is targeted (e.g. partner chat messages route)', async () => {
      // Regardless of req.path or req.originalUrl, AuthMiddleware intercepts before any route/guard
      const req: any = {
        headers: {
          'x-api-key': 'nosh-api-key-123',
          authorization: 'Bearer rider-jwt-token',
        },
        query: {},
        originalUrl: '/api/partner/v1/chat/messages',
        path: '/api/partner/v1/chat/messages',
      }
      const res: any = {}
      const next = jest.fn()

      await middleware.use(req, res, next)

      expect(next).toHaveBeenCalledTimes(1)
      const passedError = next.mock.calls[0][0]
      expect(passedError).toBeInstanceOf(UnauthorizedException)
      expect(passedError.getStatus()).toBe(401)
      expect(passedError.message).toBe(MIXED_CREDENTIALS_MESSAGE)
      expect(req.currentUser).toBeUndefined()
      expect(mockAuthService.userForApiKey).not.toHaveBeenCalled()
    })
  })

  describe('Scope row 113: valid unmixed credentials and non-bearer auth work as before', () => {
    test('API key alone in x-api-key header: userForApiKey is called and req.currentUser / currentPartner are set as before (no refusal)', async () => {
      mockAuthService.userForApiKey.mockResolvedValue(mockPartnerUser)
      mockPartnerDomainService.getByUserId.mockResolvedValue(mockPartnerEntity)

      const req: any = {
        headers: {
          'x-api-key': 'nosh-api-key-123',
        },
        query: {},
      }
      const res: any = {}
      const next = jest.fn()

      await middleware.use(req, res, next)

      expect(mockAuthService.userForApiKey).toHaveBeenCalledTimes(1)
      expect(mockAuthService.userForApiKey).toHaveBeenCalledWith('nosh-api-key-123')
      expect(mockAuthService.userForAuthorizationHeader).not.toHaveBeenCalled()
      expect(mockAuthService.userForRefreshToken).not.toHaveBeenCalled()
      expect(mockPartnerDomainService.getByUserId).toHaveBeenCalledWith(mockPartnerUser.id)

      expect(req.currentUser).toBe(mockPartnerUser)
      expect(req.currentPartner).toBe(mockPartnerEntity)
      expect(next).toHaveBeenCalledWith()
    })

    test('API key alone in ?api_key query: refused with 401 API_KEY_IN_URL_MESSAGE (AC-9: address sentence, no lookup, req.currentUser unset)', async () => {
      const req: any = {
        headers: {},
        query: {
          api_key: 'nosh-query-key-456',
        },
      }
      const res: any = {}
      const next = jest.fn()

      await middleware.use(req, res, next)

      expect(next).toHaveBeenCalledTimes(1)
      const passedError = next.mock.calls[0][0]
      expect(passedError).toBeInstanceOf(UnauthorizedException)
      expect(passedError.getStatus()).toBe(401)
      expect(passedError.message).toBe(API_KEY_IN_URL_MESSAGE)

      expect(mockAuthService.userForApiKey).not.toHaveBeenCalled()
      expect(mockAuthService.userForAuthorizationHeader).not.toHaveBeenCalled()
      expect(mockAuthService.userForRefreshToken).not.toHaveBeenCalled()
      expect(mockPartnerDomainService.getByUserId).not.toHaveBeenCalled()

      expect(req.currentUser).toBeUndefined()
      expect(req.currentPartner).toBeUndefined()
    })

    test('Bearer alone: as before (userForAuthorizationHeader called, req.currentUser / currentCourier set, no refusal)', async () => {
      mockAuthService.userForAuthorizationHeader.mockResolvedValue(mockCourierUser)
      mockCourierDomainService.getByUserId.mockResolvedValue(mockCourierEntity)

      const req: any = {
        headers: {
          authorization: 'Bearer rider-access-token',
        },
        query: {},
      }
      const res: any = {}
      const next = jest.fn()

      await middleware.use(req, res, next)

      expect(mockAuthService.userForAuthorizationHeader).toHaveBeenCalledTimes(1)
      expect(mockAuthService.userForAuthorizationHeader).toHaveBeenCalledWith('Bearer rider-access-token', {
        riderRoute: false,
      })
      expect(mockAuthService.userForApiKey).not.toHaveBeenCalled()
      expect(mockAuthService.userForRefreshToken).not.toHaveBeenCalled()
      expect(mockCourierDomainService.getByUserId).toHaveBeenCalledWith(mockCourierUser.id)

      expect(req.currentUser).toBe(mockCourierUser)
      expect(req.currentCourier).toBe(mockCourierEntity)
      expect(next).toHaveBeenCalledWith()
    })

    test('An Authorization header that is not a Bearer scheme (e.g. "Basic x") beside an API key IS refused as mixed credentials (decision 113.2)', async () => {
      const req: any = {
        headers: {
          'x-api-key': 'nosh-api-key-123',
          authorization: 'Basic dXNlcjpwYXNzd29yZA==',
        },
        query: {},
      }
      const res: any = {}
      const next = jest.fn()

      await middleware.use(req, res, next)

      expect(next).toHaveBeenCalledTimes(1)
      const passedError = next.mock.calls[0][0]
      expect(passedError).toBeInstanceOf(UnauthorizedException)
      expect(passedError.getStatus()).toBe(401)
      expect(passedError.message).toBe(MIXED_CREDENTIALS_MESSAGE)

      expect(mockAuthService.userForApiKey).not.toHaveBeenCalled()
      expect(mockAuthService.userForAuthorizationHeader).not.toHaveBeenCalled()
      expect(mockAuthService.userForRefreshToken).not.toHaveBeenCalled()

      expect(req.currentUser).toBeUndefined()
      expect(req.currentPartner).toBeUndefined()
      expect(req.currentCourier).toBeUndefined()
    })

    test('No credential at all: next() with no error, nothing looked up', async () => {
      const req: any = {
        headers: {},
        query: {},
      }
      const res: any = {}
      const next = jest.fn()

      await middleware.use(req, res, next)

      expect(next).toHaveBeenCalledTimes(1)
      expect(next).toHaveBeenCalledWith()
      expect(mockAuthService.userForApiKey).not.toHaveBeenCalled()
      expect(mockAuthService.userForAuthorizationHeader).not.toHaveBeenCalled()
      expect(mockAuthService.userForRefreshToken).not.toHaveBeenCalled()
      expect(req.currentUser).toBeUndefined()
    })
  })

  describe('Scope row 113 review fix (commit 7b20088, decision 113.2): header variants and bearer scheme matching', () => {
    // The exact spellings and variants required to be pinned
    const authHeaderSpellings = [
      { header: 'bearer token-abc', desc: 'lowercase "bearer <t>"' },
      { header: 'BEARER token-abc', desc: 'uppercase "BEARER <t>"' },
      { header: 'Bearer\ttoken-abc', desc: 'tab separator "Bearer\\t<t>"' },
      { header: '  Bearer token-abc', desc: 'leading spaces "  Bearer <t>"' },
      { header: 'Basic dXNlcjpwYXNzd29yZA==', desc: '"Basic x"' },
      { header: 'CustomScheme some-other-token', desc: 'any other non empty Authorization value' },
    ]

    describe('API key beside any non-empty Authorization header is refused (401 MIXED_CREDENTIALS_MESSAGE)', () => {
      authHeaderSpellings.forEach(({ header, desc }) => {
        test(`x-api-key header beside ${desc}: 401 with MIXED_CREDENTIALS_MESSAGE, no lookup called, req.currentUser unset`, async () => {
          const req: any = {
            headers: {
              'x-api-key': 'nosh-api-key-123',
              authorization: header,
            },
            query: {},
          }
          const res: any = {}
          const next = jest.fn()

          await middleware.use(req, res, next)

          expect(next).toHaveBeenCalledTimes(1)
          const passedError = next.mock.calls[0][0]
          expect(passedError).toBeInstanceOf(UnauthorizedException)
          expect(passedError.getStatus()).toBe(401)
          expect(passedError.message).toBe(MIXED_CREDENTIALS_MESSAGE)

          expect(mockAuthService.userForApiKey).not.toHaveBeenCalled()
          expect(mockAuthService.userForAuthorizationHeader).not.toHaveBeenCalled()
          expect(mockAuthService.userForRefreshToken).not.toHaveBeenCalled()
          expect(mockPartnerDomainService.getByUserId).not.toHaveBeenCalled()
          expect(mockCourierDomainService.getByUserId).not.toHaveBeenCalled()

          expect(req.currentUser).toBeUndefined()
          expect(req.currentPartner).toBeUndefined()
          expect(req.currentCourier).toBeUndefined()
        })

        test(`?api_key query beside ${desc}: 401 with API_KEY_IN_URL_MESSAGE (refused first in URL check), no lookup called, req.currentUser unset`, async () => {
          const req: any = {
            headers: {
              authorization: header,
            },
            query: {
              api_key: 'nosh-query-key-456',
            },
          }
          const res: any = {}
          const next = jest.fn()

          await middleware.use(req, res, next)

          expect(next).toHaveBeenCalledTimes(1)
          const passedError = next.mock.calls[0][0]
          expect(passedError).toBeInstanceOf(UnauthorizedException)
          expect(passedError.getStatus()).toBe(401)
          expect(passedError.message).toBe(API_KEY_IN_URL_MESSAGE)

          expect(mockAuthService.userForApiKey).not.toHaveBeenCalled()
          expect(mockAuthService.userForAuthorizationHeader).not.toHaveBeenCalled()
          expect(mockAuthService.userForRefreshToken).not.toHaveBeenCalled()
          expect(mockPartnerDomainService.getByUserId).not.toHaveBeenCalled()
          expect(mockCourierDomainService.getByUserId).not.toHaveBeenCalled()

          expect(req.currentUser).toBeUndefined()
          expect(req.currentPartner).toBeUndefined()
          expect(req.currentCourier).toBeUndefined()
        })
      })
    })

    describe('Authorization header of only whitespace beside a key is not mixed: key path runs', () => {
      const whitespaceHeaders = [
        { header: '   ', desc: 'spaces only' },
        { header: '\t  \t', desc: 'tabs and spaces' },
        { header: ' \n\t ', desc: 'spaces, newlines, and tabs' },
      ]

      whitespaceHeaders.forEach(({ header, desc }) => {
        test(`x-api-key header beside whitespace authorization (${desc}): key path runs as normal`, async () => {
          mockAuthService.userForApiKey.mockResolvedValue(mockPartnerUser)
          mockPartnerDomainService.getByUserId.mockResolvedValue(mockPartnerEntity)

          const req: any = {
            headers: {
              'x-api-key': 'nosh-api-key-123',
              authorization: header,
            },
            query: {},
          }
          const res: any = {}
          const next = jest.fn()

          await middleware.use(req, res, next)

          expect(mockAuthService.userForApiKey).toHaveBeenCalledTimes(1)
          expect(mockAuthService.userForApiKey).toHaveBeenCalledWith('nosh-api-key-123')
          expect(mockAuthService.userForAuthorizationHeader).not.toHaveBeenCalled()
          expect(mockAuthService.userForRefreshToken).not.toHaveBeenCalled()
          expect(mockPartnerDomainService.getByUserId).toHaveBeenCalledWith(mockPartnerUser.id)

          expect(req.currentUser).toBe(mockPartnerUser)
          expect(req.currentPartner).toBe(mockPartnerEntity)
          expect(next).toHaveBeenCalledWith()
        })

        test(`?api_key query beside whitespace authorization (${desc}): refused with 401 API_KEY_IN_URL_MESSAGE (AC-9)`, async () => {
          const req: any = {
            headers: {
              authorization: header,
            },
            query: {
              api_key: 'nosh-query-key-456',
            },
          }
          const res: any = {}
          const next = jest.fn()

          await middleware.use(req, res, next)

          expect(next).toHaveBeenCalledTimes(1)
          const passedError = next.mock.calls[0][0]
          expect(passedError).toBeInstanceOf(UnauthorizedException)
          expect(passedError.getStatus()).toBe(401)
          expect(passedError.message).toBe(API_KEY_IN_URL_MESSAGE)

          expect(mockAuthService.userForApiKey).not.toHaveBeenCalled()
          expect(mockAuthService.userForAuthorizationHeader).not.toHaveBeenCalled()
          expect(mockAuthService.userForRefreshToken).not.toHaveBeenCalled()
          expect(mockPartnerDomainService.getByUserId).not.toHaveBeenCalled()

          expect(req.currentUser).toBeUndefined()
          expect(req.currentPartner).toBeUndefined()
        })
      })
    })

    describe('login token alone in each spelling vs header that is not a bearer scheme alone', () => {
      const bearerSpellings = [
        { header: 'bearer rider-access-token', desc: 'lowercase "bearer <t>"' },
        { header: 'BEARER rider-access-token', desc: 'uppercase "BEARER <t>"' },
        { header: 'Bearer\trider-access-token', desc: 'tab-separated "Bearer\\t<t>"' },
      ]

      bearerSpellings.forEach(({ header, desc }) => {
        test(`login token alone in ${desc}: userForAuthorizationHeader IS called and req.currentUser is set`, async () => {
          mockAuthService.userForAuthorizationHeader.mockResolvedValue(mockCourierUser)
          mockCourierDomainService.getByUserId.mockResolvedValue(mockCourierEntity)

          const req: any = {
            headers: {
              authorization: header,
            },
            query: {},
          }
          const res: any = {}
          const next = jest.fn()

          await middleware.use(req, res, next)

          expect(mockAuthService.userForAuthorizationHeader).toHaveBeenCalledTimes(1)
          expect(mockAuthService.userForAuthorizationHeader).toHaveBeenCalledWith(header, { riderRoute: false })
          expect(mockAuthService.userForApiKey).not.toHaveBeenCalled()
          expect(mockAuthService.userForRefreshToken).not.toHaveBeenCalled()
          expect(mockCourierDomainService.getByUserId).toHaveBeenCalledWith(mockCourierUser.id)

          expect(req.currentUser).toBe(mockCourierUser)
          expect(req.currentCourier).toBe(mockCourierEntity)
          expect(next).toHaveBeenCalledWith()
        })
      })

      test('a header that is not a bearer scheme alone ("Basic x") is not looked up (next() with no user, as before)', async () => {
        const req: any = {
          headers: {
            authorization: 'Basic dXNlcjpwYXNzd29yZA==',
          },
          query: {},
        }
        const res: any = {}
        const next = jest.fn()

        await middleware.use(req, res, next)

        expect(next).toHaveBeenCalledTimes(1)
        expect(next).toHaveBeenCalledWith()
        expect(mockAuthService.userForAuthorizationHeader).not.toHaveBeenCalled()
        expect(mockAuthService.userForApiKey).not.toHaveBeenCalled()
        expect(mockAuthService.userForRefreshToken).not.toHaveBeenCalled()
        expect(req.currentUser).toBeUndefined()
        expect(req.currentPartner).toBeUndefined()
        expect(req.currentCourier).toBeUndefined()
      })
    })

    describe('BEARER_SCHEME matches what passport-jwt fromAuthHeaderAsBearerToken accepts (review minor 1)', () => {
      test('ExtractJwt.fromAuthHeaderAsBearerToken() returns a token exactly when BEARER_SCHEME matches', () => {
        const extractor = ExtractJwt.fromAuthHeaderAsBearerToken()
        const cases = [
          { header: 'bearer token-abc', expectedToken: 'token-abc', desc: 'lowercase "bearer <t>"' },
          { header: 'BEARER token-abc', expectedToken: 'token-abc', desc: 'uppercase "BEARER <t>"' },
          { header: 'Bearer\ttoken-abc', expectedToken: 'token-abc', desc: 'tab-separated "Bearer\\t<t>"' },
          { header: '  Bearer token-abc', expectedToken: 'token-abc', desc: 'leading spaces "  Bearer <t>"' },
          { header: 'Basic dXNlcjpwYXNzd29yZA==', expectedToken: null, desc: '"Basic x"' },
          { header: 'CustomScheme other-val', expectedToken: null, desc: 'any other non-empty header' },
        ]

        for (const { header, expectedToken, desc } of cases) {
          const fakeReq: any = { headers: { authorization: header } }
          const extractedToken = extractor(fakeReq)
          const schemeMatches = BEARER_SCHEME.test(header)

          // Returns a token exactly when BEARER_SCHEME matches
          expect(Boolean(extractedToken)).toBe(schemeMatches)
          if (expectedToken !== null) {
            expect(schemeMatches).toBe(true)
            expect(extractedToken).toBe(expectedToken)
          } else {
            expect(schemeMatches).toBe(false)
            expect(extractedToken).toBeNull()
          }
        }
      })
    })
  })

  describe('Spec 0037: Restaurant API Key in URL Refusal & Header Auth (AC-9, AC-10, AC-14)', () => {
    describe('AC-9: Query string api_key refusal on any route and in any shape', () => {
      const queryShapes = [
        { query: { api_key: 'valid-or-invalid-key' }, desc: 'string value' },
        { query: { api_key: '' }, desc: 'empty string value' },
        { query: { api_key: ['k1', 'k2'] }, desc: 'array value (from api_key[]=)' },
        { query: { api_key: { nested: 'val' } }, desc: 'object value' },
        { query: { api_key: null }, desc: 'null value' },
      ]

      queryShapes.forEach(({ query, desc }) => {
        test(`refuses request with 401 API_KEY_IN_URL_MESSAGE when query has api_key as ${desc}`, async () => {
          const req: any = {
            headers: {},
            query,
            originalUrl: '/api/partner/v1/deliveries',
          }
          const res: any = {}
          const next = jest.fn()

          await middleware.use(req, res, next)

          expect(next).toHaveBeenCalledTimes(1)
          const err = next.mock.calls[0][0]
          expect(err).toBeInstanceOf(UnauthorizedException)
          expect(err.getStatus()).toBe(401)
          expect(err.message).toBe(API_KEY_IN_URL_MESSAGE)

          expect(mockAuthService.userForApiKey).not.toHaveBeenCalled()
          expect(mockAuthService.userForAuthorizationHeader).not.toHaveBeenCalled()
          expect(mockAuthService.userForRefreshToken).not.toHaveBeenCalled()
          expect(req.currentUser).toBeUndefined()
        })
      })

      test('refuses request on public route when query has api_key (first check before any handler)', async () => {
        const req: any = {
          headers: {},
          query: { api_key: 'some-key' },
          originalUrl: '/api/public/v1/metadata',
        }
        const res: any = {}
        const next = jest.fn()

        await middleware.use(req, res, next)

        expect(next).toHaveBeenCalledTimes(1)
        const err = next.mock.calls[0][0]
        expect(err).toBeInstanceOf(UnauthorizedException)
        expect(err.message).toBe(API_KEY_IN_URL_MESSAGE)
        expect(req.currentUser).toBeUndefined()
      })

      test('API_KEY_IN_URL_MESSAGE wins over MIXED_CREDENTIALS_MESSAGE when query has api_key AND Bearer token sent', async () => {
        const req: any = {
          headers: {
            authorization: 'Bearer valid-token',
          },
          query: { api_key: 'some-key' },
        }
        const res: any = {}
        const next = jest.fn()

        await middleware.use(req, res, next)

        expect(next).toHaveBeenCalledTimes(1)
        const err = next.mock.calls[0][0]
        expect(err).toBeInstanceOf(UnauthorizedException)
        expect(err.message).toBe(API_KEY_IN_URL_MESSAGE)
      })
    })

    describe('AC-10 & AC-14: Header-only API key resolution', () => {
      test('AC-14: valid key in x-api-key header sets req.currentUser and req.currentPartner', async () => {
        mockAuthService.userForApiKey.mockResolvedValue(mockPartnerUser)
        mockPartnerDomainService.getByUserId.mockResolvedValue(mockPartnerEntity)

        const req: any = {
          headers: {
            'x-api-key': 'ock_valid_partner_key',
          },
          query: {},
        }
        const res: any = {}
        const next = jest.fn()

        await middleware.use(req, res, next)

        expect(mockAuthService.userForApiKey).toHaveBeenCalledWith('ock_valid_partner_key')
        expect(mockPartnerDomainService.getByUserId).toHaveBeenCalledWith(mockPartnerUser.id)
        expect(req.currentUser).toBe(mockPartnerUser)
        expect(req.currentPartner).toBe(mockPartnerEntity)
        expect(next).toHaveBeenCalledWith()
      })

      test('empty x-api-key header counts as no key and calls next() with no user', async () => {
        const req: any = {
          headers: {
            'x-api-key': '',
          },
          query: {},
        }
        const res: any = {}
        const next = jest.fn()

        await middleware.use(req, res, next)

        expect(mockAuthService.userForApiKey).not.toHaveBeenCalled()
        expect(next).toHaveBeenCalledWith()
        expect(req.currentUser).toBeUndefined()
      })

      test('AC-10: unknown/removed/replaced key throws 401 which middleware passes to next()', async () => {
        const notFoundErr = new UnauthorizedException('This API key does not work. Ask the co-op for a new one.')
        mockAuthService.userForApiKey.mockRejectedValue(notFoundErr)

        const req: any = {
          headers: {
            'x-api-key': 'ock_unknown_or_removed_key',
          },
          query: {},
        }
        const res: any = {}
        const next = jest.fn()

        jest.spyOn(console, 'log').mockImplementation(() => {})

        await middleware.use(req, res, next)

        expect(next).toHaveBeenCalledWith(notFoundErr)
        expect(req.currentUser).toBeUndefined()
      })
    })
  })

  describe('Scope row 211: a refresh token beside another login is refused', () => {
    const expectRefused = (next: jest.Mock, req: any, message = MIXED_CREDENTIALS_MESSAGE) => {
      expect(next).toHaveBeenCalledTimes(1)
      const passedError = next.mock.calls[0][0]
      expect(passedError).toBeInstanceOf(UnauthorizedException)
      expect(passedError.getStatus()).toBe(401)
      expect(passedError.message).toBe(message)
      expect(mockAuthService.userForApiKey).not.toHaveBeenCalled()
      expect(mockAuthService.userForAuthorizationHeader).not.toHaveBeenCalled()
      expect(mockAuthService.userForRefreshToken).not.toHaveBeenCalled()
      expect(mockPartnerDomainService.getByUserId).not.toHaveBeenCalled()
      expect(mockCourierDomainService.getByUserId).not.toHaveBeenCalled()
      expect(req.currentUser).toBeUndefined()
      expect(req.currentPartner).toBeUndefined()
      expect(req.currentCourier).toBeUndefined()
    }

    test('x-refresh-token + "Bearer <token>": refused with MIXED_CREDENTIALS_MESSAGE, no lookups, req.currentUser unset', async () => {
      mockAuthService.userForRefreshToken.mockResolvedValue(mockCourierUser)
      const req: any = {
        headers: { 'x-refresh-token': 'rider-refresh', authorization: 'Bearer other-user-jwt' },
        query: {},
      }
      const next = jest.fn()

      await middleware.use(req, {} as any, next)

      expectRefused(next, req)
    })

    test.each([
      ['lower case bearer', 'bearer other-jwt'],
      ['upper case BEARER', 'BEARER other-jwt'],
      ['a tab after the scheme', 'Bearer\tother-jwt'],
      ['a Basic header', 'Basic abc'],
      ['a bare token with no scheme', 'other-jwt'],
    ])('refresh token beside %s is refused', async (_label, authorization) => {
      const req: any = { headers: { 'x-refresh-token': 'rider-refresh', authorization }, query: {} }
      const next = jest.fn()

      await middleware.use(req, {} as any, next)

      expectRefused(next, req)
    })

    test('a repeated refresh header ("a, b") beside a Bearer is refused', async () => {
      const req: any = { headers: { 'x-refresh-token': 'a, b', authorization: 'Bearer other-jwt' }, query: {} }
      const next = jest.fn()

      await middleware.use(req, {} as any, next)

      expectRefused(next, req)
    })

    test.each([
      ['the refresh route', '/api/courier/v1/auth/refresh'],
      ['a public route', '/api/public/v1/metadata'],
      ['an API key route', '/api/partner/v1/deliveries'],
    ])('the refusal does not depend on the route (%s)', async (_label, path) => {
      const req: any = {
        headers: { 'x-refresh-token': 'rider-refresh', authorization: 'Bearer other-jwt' },
        query: {},
        originalUrl: path,
        path,
      }
      const next = jest.fn()

      await middleware.use(req, {} as any, next)

      expectRefused(next, req)
    })

    test('all three credentials (API key + refresh token + Bearer): still MIXED_CREDENTIALS_MESSAGE, no lookups', async () => {
      const req: any = {
        headers: { 'x-api-key': 'key', 'x-refresh-token': 'rider-refresh', authorization: 'Bearer other-jwt' },
        query: {},
      }
      const next = jest.fn()

      await middleware.use(req, {} as any, next)

      expectRefused(next, req)
    })

    test('?api_key= + refresh token + Bearer: API_KEY_IN_URL_MESSAGE wins', async () => {
      const req: any = {
        headers: { 'x-refresh-token': 'rider-refresh', authorization: 'Bearer other-jwt' },
        query: { api_key: 'key' },
      }
      const next = jest.fn()

      await middleware.use(req, {} as any, next)

      expectRefused(next, req, API_KEY_IN_URL_MESSAGE)
    })

    test.each([
      ['no authorization header', undefined],
      ['an empty authorization header', ''],
      ['a whitespace only authorization header', '   '],
    ])('a refresh token alone still refreshes (%s)', async (_label, authorization) => {
      mockAuthService.userForRefreshToken.mockResolvedValue(mockCourierUser)
      mockCourierDomainService.getByUserId.mockResolvedValue(mockCourierEntity)
      const headers: any = { 'x-refresh-token': 'rider-refresh' }
      if (authorization !== undefined) headers.authorization = authorization
      const req: any = { headers, query: {}, method: 'POST', originalUrl: REFRESH_TOKENS_PATH }
      const next = jest.fn()

      await middleware.use(req, {} as any, next)

      expect(mockAuthService.userForRefreshToken).toHaveBeenCalledTimes(1)
      expect(mockAuthService.userForRefreshToken).toHaveBeenCalledWith('rider-refresh')
      expect(mockAuthService.userForAuthorizationHeader).not.toHaveBeenCalled()
      expect(req.currentUser).toBe(mockCourierUser)
      expect(req.currentCourier).toBe(mockCourierEntity)
      expect(next).toHaveBeenCalledTimes(1)
      expect(next).toHaveBeenCalledWith()
    })

    test.each([
      ['no x-refresh-token header', undefined],
      ['an empty x-refresh-token header', ''],
    ])('a Bearer alone still works (%s)', async (_label, refresh) => {
      mockAuthService.userForAuthorizationHeader.mockResolvedValue(mockCourierUser)
      mockCourierDomainService.getByUserId.mockResolvedValue(mockCourierEntity)
      const headers: any = { authorization: 'Bearer rider-jwt' }
      if (refresh !== undefined) headers['x-refresh-token'] = refresh
      const req: any = { headers, query: {} }
      const next = jest.fn()

      await middleware.use(req, {} as any, next)

      expect(mockAuthService.userForAuthorizationHeader).toHaveBeenCalledTimes(1)
      expect(mockAuthService.userForAuthorizationHeader).toHaveBeenCalledWith('Bearer rider-jwt', { riderRoute: false })
      expect(mockAuthService.userForRefreshToken).not.toHaveBeenCalled()
      expect(req.currentUser).toBe(mockCourierUser)
      expect(next).toHaveBeenCalledTimes(1)
      expect(next).toHaveBeenCalledWith()
    })
  })

  describe('Scope row 212: a refresh token is accepted only on the refresh route', () => {
    const refreshReq = (over: any = {}, headers: any = {}): any => ({
      headers: { 'x-refresh-token': 'rider-refresh', ...headers },
      query: {},
      method: 'POST',
      originalUrl: REFRESH_TOKENS_PATH,
      ...over,
    })

    const expectNotSignedIn = (next: jest.Mock, req: any) => {
      expect(next).toHaveBeenCalledTimes(1)
      const passedError = next.mock.calls[0][0]
      expect(passedError).toBeInstanceOf(UnauthorizedException)
      expect(passedError.getStatus()).toBe(401)
      expect(passedError.message).toBe('Unauthorized')
      expect(mockAuthService.userForApiKey).not.toHaveBeenCalled()
      expect(mockAuthService.userForAuthorizationHeader).not.toHaveBeenCalled()
      expect(mockAuthService.userForRefreshToken).not.toHaveBeenCalled()
      expect(mockPartnerDomainService.getByUserId).not.toHaveBeenCalled()
      expect(mockCourierDomainService.getByUserId).not.toHaveBeenCalled()
      expect(req.currentUser).toBeUndefined()
      expect(req.currentPartner).toBeUndefined()
      expect(req.currentCourier).toBeUndefined()
    }

    test('the constants are POST and the courier refresh address', () => {
      expect(REFRESH_TOKENS_METHOD).toBe('POST')
      expect(REFRESH_TOKENS_PATH).toBe('/api/courier/v1/auth/refresh-tokens')
    })

    test.each([
      ['a partner API key route', 'POST', '/api/partner/v1/delivery-quotes/x'],
      ['a partner API key route (GET)', 'GET', '/api/partner/v1/deliveries'],
      ['a rider route', 'GET', '/api/courier/v1/deliveries'],
      ['a rider route (POST)', 'POST', '/api/courier/v1/auth/change-password'],
      ['a public route', 'GET', '/api/public/v1/metadata'],
      ['the graphql route', 'POST', '/graphql'],
      ['the root', 'GET', '/'],
    ])('a refresh token alone on %s is refused as not signed in, before any lookup', async (_label, method, path) => {
      mockAuthService.userForRefreshToken.mockResolvedValue(mockCourierUser)
      const req = refreshReq({ method, originalUrl: path })
      const next = jest.fn()

      await middleware.use(req, {} as any, next)

      expectNotSignedIn(next, req)
    })

    test.each([
      ['a trailing slash', 'POST', `${REFRESH_TOKENS_PATH}/`],
      ['a different letter case', 'POST', '/api/courier/v1/auth/Refresh-Tokens'],
      ['a longer path', 'POST', `${REFRESH_TOKENS_PATH}/extra`],
      ['a path only starting the same way', 'POST', `${REFRESH_TOKENS_PATH}x`],
      ['GET on the refresh path', 'GET', REFRESH_TOKENS_PATH],
      ['PUT on the refresh path', 'PUT', REFRESH_TOKENS_PATH],
      ['a lower case method', 'post', REFRESH_TOKENS_PATH],
      ['a query string on a wrong path', 'POST', '/api/partner/v1/deliveries?x=/api/courier/v1/auth/refresh-tokens'],
    ])('near misses fail closed (%s)', async (_label, method, path) => {
      const req = refreshReq({ method, originalUrl: path })
      const next = jest.fn()

      await middleware.use(req, {} as any, next)

      expectNotSignedIn(next, req)
    })

    test('an empty originalUrl is refused, not thrown', async () => {
      const req: any = { headers: { 'x-refresh-token': 'rider-refresh' }, query: {}, method: 'POST', originalUrl: '' }
      const next = jest.fn()

      await middleware.use(req, {} as any, next)

      expectNotSignedIn(next, req)
    })

    test('the refresh route works with the refresh token alone: lookup made, user set', async () => {
      mockAuthService.userForRefreshToken.mockResolvedValue(mockCourierUser)
      mockCourierDomainService.getByUserId.mockResolvedValue(mockCourierEntity)
      const req = refreshReq()
      const next = jest.fn()

      await middleware.use(req, {} as any, next)

      expect(mockAuthService.userForRefreshToken).toHaveBeenCalledTimes(1)
      expect(mockAuthService.userForRefreshToken).toHaveBeenCalledWith('rider-refresh')
      expect(req.currentUser).toBe(mockCourierUser)
      expect(req.currentCourier).toBe(mockCourierEntity)
      expect(next).toHaveBeenCalledTimes(1)
      expect(next).toHaveBeenCalledWith()
    })

    test.each([['?a=1'], ['?'], ['?x=/y?z']])('the refresh route works with a query string (%s)', async (qs) => {
      mockAuthService.userForRefreshToken.mockResolvedValue(mockCourierUser)
      mockCourierDomainService.getByUserId.mockResolvedValue(mockCourierEntity)
      const req = refreshReq({ originalUrl: `${REFRESH_TOKENS_PATH}${qs}` })
      const next = jest.fn()

      await middleware.use(req, {} as any, next)

      expect(mockAuthService.userForRefreshToken).toHaveBeenCalledTimes(1)
      expect(req.currentUser).toBe(mockCourierUser)
      expect(next).toHaveBeenCalledWith()
    })

    test('the refresh route is still found when req.path is cut by the mount point', async () => {
      mockAuthService.userForRefreshToken.mockResolvedValue(mockCourierUser)
      mockCourierDomainService.getByUserId.mockResolvedValue(mockCourierEntity)
      const req = refreshReq({ path: '/', baseUrl: REFRESH_TOKENS_PATH })
      const next = jest.fn()

      await middleware.use(req, {} as any, next)

      expect(mockAuthService.userForRefreshToken).toHaveBeenCalledTimes(1)
      expect(req.currentUser).toBe(mockCourierUser)
    })

    describe('requests with no refresh token are untouched, whatever the path', () => {
      const paths = [
        ['a partner route', 'POST', '/api/partner/v1/delivery-quotes/x'],
        ['a rider route', 'GET', '/api/courier/v1/deliveries'],
        ['a public route', 'GET', '/api/public/v1/metadata'],
        ['graphql', 'POST', '/graphql'],
        ['the refresh route', 'POST', REFRESH_TOKENS_PATH],
        ['a request with no method or url at all', undefined, undefined],
      ] as const

      test.each(paths)('a Bearer alone works (%s)', async (_label, method, path) => {
        mockAuthService.userForAuthorizationHeader.mockResolvedValue(mockCourierUser)
        mockCourierDomainService.getByUserId.mockResolvedValue(mockCourierEntity)
        const req: any = { headers: { authorization: 'Bearer rider-jwt' }, query: {}, method, originalUrl: path }
        const next = jest.fn()

        await middleware.use(req, {} as any, next)

        expect(mockAuthService.userForAuthorizationHeader).toHaveBeenCalledWith('Bearer rider-jwt', {
          riderRoute: Boolean(path?.startsWith('/api/courier/')),
        })
        expect(req.currentUser).toBe(mockCourierUser)
        expect(next).toHaveBeenCalledTimes(1)
        expect(next).toHaveBeenCalledWith()
      })

      test.each(paths)('an API key alone works (%s)', async (_label, method, path) => {
        mockAuthService.userForApiKey.mockResolvedValue(mockPartnerUser)
        mockPartnerDomainService.getByUserId.mockResolvedValue(mockPartnerEntity)
        const req: any = { headers: { 'x-api-key': 'key' }, query: {}, method, originalUrl: path }
        const next = jest.fn()

        await middleware.use(req, {} as any, next)

        expect(mockAuthService.userForApiKey).toHaveBeenCalledWith('key')
        expect(req.currentUser).toBe(mockPartnerUser)
        expect(req.currentPartner).toBe(mockPartnerEntity)
        expect(next).toHaveBeenCalledTimes(1)
        expect(next).toHaveBeenCalledWith()
      })

      test('an empty x-refresh-token header off the refresh route is no refresh token: Bearer works', async () => {
        mockAuthService.userForAuthorizationHeader.mockResolvedValue(mockCourierUser)
        mockCourierDomainService.getByUserId.mockResolvedValue(mockCourierEntity)
        const req: any = {
          headers: { authorization: 'Bearer rider-jwt', 'x-refresh-token': '' },
          query: {},
          method: 'GET',
          originalUrl: '/api/courier/v1/deliveries',
        }
        const next = jest.fn()

        await middleware.use(req, {} as any, next)

        expect(req.currentUser).toBe(mockCourierUser)
        expect(next).toHaveBeenCalledWith()
      })

      test('no credentials at all passes straight through on any path', async () => {
        const req: any = { headers: {}, query: {}, method: 'GET', originalUrl: '/api/public/v1/metadata' }
        const next = jest.fn()

        await middleware.use(req, {} as any, next)

        expect(next).toHaveBeenCalledTimes(1)
        expect(next).toHaveBeenCalledWith()
        expect(req.currentUser).toBeUndefined()
      })
    })

    describe('rows 113 and 211 refusals still come first, on every path including the refresh route', () => {
      const paths = [
        ['the refresh route', 'POST', REFRESH_TOKENS_PATH],
        ['a partner route', 'POST', '/api/partner/v1/delivery-quotes/x'],
        ['a rider route', 'GET', '/api/courier/v1/deliveries'],
        ['graphql', 'POST', '/graphql'],
      ] as const

      const expectMixed = (next: jest.Mock, req: any) => {
        expect(next).toHaveBeenCalledTimes(1)
        const passedError = next.mock.calls[0][0]
        expect(passedError).toBeInstanceOf(UnauthorizedException)
        expect(passedError.message).toBe(MIXED_CREDENTIALS_MESSAGE)
        expect(mockAuthService.userForRefreshToken).not.toHaveBeenCalled()
        expect(mockAuthService.userForApiKey).not.toHaveBeenCalled()
        expect(req.currentUser).toBeUndefined()
      }

      test.each(paths)('refresh token + API key: MIXED_CREDENTIALS_MESSAGE (%s)', async (_l, method, path) => {
        const req = refreshReq({ method, originalUrl: path }, { 'x-api-key': 'key' })
        const next = jest.fn()

        await middleware.use(req, {} as any, next)

        expectMixed(next, req)
      })

      test.each(paths)('refresh token + Bearer: MIXED_CREDENTIALS_MESSAGE (%s)', async (_l, method, path) => {
        const req = refreshReq({ method, originalUrl: path }, { authorization: 'Bearer other-jwt' })
        const next = jest.fn()

        await middleware.use(req, {} as any, next)

        expectMixed(next, req)
      })

      test.each(paths)(
        'refresh token + non Bearer Authorization: MIXED_CREDENTIALS_MESSAGE (%s)',
        async (_l, method, path) => {
          const req = refreshReq({ method, originalUrl: path }, { authorization: 'Basic abc' })
          const next = jest.fn()

          await middleware.use(req, {} as any, next)

          expectMixed(next, req)
        }
      )
    })
  })
})

// Row 212 over real HTTP: the comparison must work on the `originalUrl` Express really produces under Nest, not
// only on hand built fakes. The real AuthMiddleware on every route, as app.module.ts does, with mocked services.
@Controller('api/courier/v1/auth')
class DummyRefreshController {
  @Post('refresh-tokens')
  refresh() {
    return { ok: true }
  }
}

@Controller('api/partner/v1')
class DummyOtherController {
  @Post('deliveries')
  create() {
    return { ok: true }
  }

  @Get('deliveries')
  list() {
    return { ok: true }
  }
}

describe('Scope row 212 over real HTTP: a refresh token only on the refresh address', () => {
  let app: INestApplication
  const authService = {
    userForRefreshToken: jest.fn(),
    userForAuthorizationHeader: jest.fn(),
    userForApiKey: jest.fn(),
  }
  const courierService = { getByUserId: jest.fn() }
  const partnerService = { getByUserId: jest.fn() }
  const courierUser = new UserEntity({
    id: 'u1',
    email: 'r@coop.gr',
    password: 'hash',
    role: [EnumUserRole.COURIER],
    username: 'r',
    apiKeyHash: null,
    apiKeyCreatedAt: null,
    apiKeyRemovedByResetAt: null,
    credentialsChangedAt: null,
    language: 'el',
    createdAt: new Date(),
    updatedAt: new Date(),
  })

  @Module({
    controllers: [DummyRefreshController, DummyOtherController],
    providers: [
      AuthMiddleware,
      { provide: AuthDomainService, useValue: authService },
      { provide: CourierDomainService, useValue: courierService },
      { provide: PartnerDomainService, useValue: partnerService },
    ],
  })
  class TestAuthModule implements NestModule {
    configure(consumer: MiddlewareConsumer): void {
      consumer.apply(AuthMiddleware).forRoutes('*')
    }
  }

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [TestAuthModule] }).compile()
    app = moduleRef.createNestApplication()
    const { httpAdapter } = app.get(HttpAdapterHost)
    app.useGlobalFilters(new HttpExceptionFilter(httpAdapter))
    await app.init()
  })

  afterAll(async () => {
    await app.close()
  })

  beforeEach(() => {
    jest.clearAllMocks()
    jest.spyOn(console, 'log').mockImplementation(() => {})
    authService.userForRefreshToken.mockResolvedValue(courierUser)
    courierService.getByUserId.mockResolvedValue({ id: 'c1' })
  })

  it('the real refresh address reaches the lookup and the route', async () => {
    const res = await request(app.getHttpServer())
      .post('/api/courier/v1/auth/refresh-tokens')
      .set('x-refresh-token', 'tok')

    expect(res.status).toBe(201)
    expect(authService.userForRefreshToken).toHaveBeenCalledWith('tok')
  })

  it('the real refresh address with a query string still reaches the lookup', async () => {
    const res = await request(app.getHttpServer())
      .post('/api/courier/v1/auth/refresh-tokens?x=1')
      .set('x-refresh-token', 'tok')

    expect(res.status).toBe(201)
    expect(authService.userForRefreshToken).toHaveBeenCalledWith('tok')
  })

  it('another route with a refresh token is refused 401 before any lookup', async () => {
    const res = await request(app.getHttpServer()).post('/api/partner/v1/deliveries').set('x-refresh-token', 'tok')

    expect(res.status).toBe(401)
    expect(authService.userForRefreshToken).not.toHaveBeenCalled()
  })

  it('GET on the refresh address is refused 401 before any lookup', async () => {
    const res = await request(app.getHttpServer())
      .get('/api/courier/v1/auth/refresh-tokens')
      .set('x-refresh-token', 'tok')

    expect(res.status).toBe(401)
    expect(authService.userForRefreshToken).not.toHaveBeenCalled()
  })

  it('a trailing slash on the refresh address is refused 401 before any lookup', async () => {
    const res = await request(app.getHttpServer())
      .post('/api/courier/v1/auth/refresh-tokens/')
      .set('x-refresh-token', 'tok')

    expect(res.status).toBe(401)
    expect(authService.userForRefreshToken).not.toHaveBeenCalled()
  })

  it('a Bearer alone still works on another route', async () => {
    authService.userForAuthorizationHeader.mockResolvedValue(courierUser)

    const res = await request(app.getHttpServer()).get('/api/partner/v1/deliveries').set('authorization', 'Bearer jwt')

    expect(res.status).toBe(200)
    expect(authService.userForAuthorizationHeader).toHaveBeenCalledWith('Bearer jwt', { riderRoute: false })
  })
})

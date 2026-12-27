import { Logger } from '@nestjs/common'
import { JwtService } from '@nestjs/jwt'
import { IoAdapter } from '@nestjs/platform-socket.io'
import { EnumUserRole } from '@prisma/types'
import { sign } from 'jsonwebtoken'
import { Server } from 'socket.io'
import { AuthDomainService } from './auth.domain.service'
import { isRiderRoute, loginIdOf, loginIdOfVerifiedToken } from './courier-login-token'
import { CREDENTIALS_CHANGED_MESSAGE, SIGNED_OUT_MESSAGE } from './credentials-change'
import { UserEntity } from '../user/entities/user.entity'
import {
  AccountDeactivatedException,
  CredentialsChangedException,
  ErrorCode,
  LoginClosedException,
  SignedOutException,
} from 'src/errors'
import { AblyDispatcher } from 'src/integrations/ably/ably.dispatcher'
import { AuthMiddleware, REFRESH_TOKENS_PATH } from 'src/middleware/AuthMiddleware'
import { CourierLoginRepository } from 'src/persistence/repositories/courier-login.repository'
import { CourierRepository } from 'src/persistence/repositories/courier.repository'
import { UserRepository } from 'src/persistence/repositories/user.repository'
import { ADMIN_SOCKET_NAMESPACE } from 'src/services/socketio/admin-socket.gateway'
import { SocketIOAdapter } from 'src/services/socketio/socketio.adapter'
import { SocketIODispatcher } from 'src/services/socketio/socketio.dispatcher'
import { SocketGateway, SOCKET_GATEWAY_NAMESPACE } from 'src/services/socketio/socketio.gateway'
import { SocketIOService } from 'src/services/socketio/socketio.service'

// Spec 0117 (Part 2d, AC-6 & AC-15): tests for the three doors — HTTP & refresh (AuthMiddleware + AuthDomainService),
// Socket.IO handshake adapter (both namespaces), and SocketGateway post-list recheck + selective disconnect.

const makeUser = (overrides: Partial<UserEntity> = {}): UserEntity =>
  new UserEntity({
    id: 'user-1',
    email: 'rider@coop.gr',
    password: 'hash-password',
    role: [EnumUserRole.COURIER],
    username: null,
    apiKeyHash: null,
    apiKeyCreatedAt: null,
    apiKeyRemovedByResetAt: null,
    credentialsChangedAt: null,
    closedAt: null,
    language: 'el',
    createdAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt: new Date('2026-01-01T00:00:00Z'),
    ...overrides,
  })

describe('Spec 0117 Part 2d: The three doors (AC-6, AC-15)', () => {
  describe('isRiderRoute & loginIdOf helpers', () => {
    test.each([
      ['/api/courier/v1/deliveries', true],
      ['/API/COURIER/v1/deliveries', true],
      ['/api/Courier/V1/courier/logins?page=1', true],
      ['http://localhost:3000/api/courier/v1/auth/logout', true],
      // Appearing ONLY in the query string of another route must NOT count as a rider route.
      ['/api/admin/v1/couriers?next=/api/courier/v1/deliveries', false],
      ['/api/partner/v1/deliveries?redirect=/api/courier/v1/auth/me', false],
      ['/api/admin/v1/couriers', false],
      ['/api/partner/v1/deliveries', false],
      ['/api/public/v1/metadata', false],
    ])('isRiderRoute(%s) -> %s', (url, expected) => {
      expect(isRiderRoute(url)).toBe(expected)
    })

    test('loginIdOf reads a non-empty string and returns null for missing, empty, or non-string values', () => {
      expect(loginIdOf({ loginId: 'login-1' })).toBe('login-1')
      expect(loginIdOf({ loginId: '' })).toBeNull()
      expect(loginIdOf({ loginId: 123 })).toBeNull()
      expect(loginIdOf({})).toBeNull()
      expect(loginIdOf(null)).toBeNull()
    })
  })

  describe('Door 1: HTTP & refresh token (AuthDomainService + AuthMiddleware)', () => {
    let authService: AuthDomainService
    let userDomainService: { findById: jest.Mock }
    let courierDomainService: { getByUserId: jest.Mock; isUserDeactivated: jest.Mock }
    let tokenService: {
      decodeToken: jest.Mock
      decodeRefreshToken: jest.Mock
      createEmailAuthSession: jest.Mock
      refreshTokenEnd: jest.Mock
    }
    let courierLoginRepository: { exists: jest.Mock; renew: jest.Mock; open: jest.Mock }
    // Live logins by "loginId:userId" so the stand-in checks its real arguments.
    let activeLogins: Set<string>

    beforeEach(() => {
      activeLogins = new Set(['login-alive:user-1'])
      userDomainService = { findById: jest.fn() }
      courierDomainService = {
        getByUserId: jest.fn().mockResolvedValue({ id: 'courier-1', userId: 'user-1' }),
        isUserDeactivated: jest.fn().mockResolvedValue(false),
      }
      tokenService = {
        decodeToken: jest.fn(),
        decodeRefreshToken: jest.fn(),
        createEmailAuthSession: jest.fn().mockResolvedValue({
          accessToken: 'new-access',
          refreshToken: 'new-refresh',
        }),
        refreshTokenEnd: jest.fn((now: Date) => new Date(now.getTime() + 30 * 24 * 3600 * 1000)),
      }
      courierLoginRepository = {
        exists: jest.fn(async (loginId: string, userId: string) => activeLogins.has(`${loginId}:${userId}`)),
        renew: jest.fn(async (loginId: string, userId: string) => activeLogins.has(`${loginId}:${userId}`)),
        open: jest.fn(),
      }
      authService = new AuthDomainService(
        userDomainService as any,
        courierDomainService as any,
        {} as any,
        {} as any,
        tokenService as any,
        {} as any,
        undefined,
        courierLoginRepository as any
      )
    })

    test('HTTP: a rider token with NO loginId is refused 401 SIGNED_OUT on /api/courier/ (including capitals), allowed elsewhere and when /api/courier/ is only in query string', async () => {
      const dualRoleUser = makeUser({ role: [EnumUserRole.COURIER, EnumUserRole.ADMIN] })
      userDomainService.findById.mockResolvedValue(dualRoleUser)
      const oldJwt = sign({ sub: dualRoleUser.id, email: dualRoleUser.email, role: dualRoleUser.role }, 'test-secret')
      tokenService.decodeToken.mockReturnValue({ sub: dualRoleUser.id, email: dualRoleUser.email, iat: 2000000000 })

      const middleware = new AuthMiddleware(authService, courierDomainService as any, { getByUserId: jest.fn() } as any)
      jest.spyOn(console, 'log').mockImplementation(() => {})

      // Rider routes (normal & capitals): refused 401 SIGNED_OUT.
      for (const url of ['/api/courier/v1/deliveries', '/API/COURIER/v1/deliveries', '/api/Courier/v1/courier/logins']) {
        const req: any = { headers: { authorization: `Bearer ${oldJwt}` }, query: {}, originalUrl: url }
        const next = jest.fn()
        await middleware.use(req, {} as any, next)

        expect(next).toHaveBeenCalledTimes(1)
        const err = next.mock.calls[0][0]
        expect(err).toBeInstanceOf(SignedOutException)
        expect(err.getStatus()).toBe(401)
        expect(err.code).toBe(ErrorCode.SIGNED_OUT)
        expect(err.message).toBe(SIGNED_OUT_MESSAGE)
      }

      // Non-rider route, and another route with /api/courier/ ONLY in the query string: NOT refused!
      for (const url of ['/api/admin/v1/couriers', '/api/admin/v1/couriers?next=/api/courier/v1/deliveries']) {
        const req: any = { headers: { authorization: `Bearer ${oldJwt}` }, query: {}, originalUrl: url }
        const next = jest.fn()
        await middleware.use(req, {} as any, next)

        expect(next).toHaveBeenCalledWith()
        expect(req.currentUser).toBe(dualRoleUser)
        expect(req.currentLoginId).toBeUndefined()
      }
    })

    test('HTTP: a token carrying a dead loginId (or another rider’s loginId) is refused 401 SIGNED_OUT on EVERY route, including admin routes', async () => {
      const dualRoleUser = makeUser({ role: [EnumUserRole.COURIER, EnumUserRole.ADMIN] })
      userDomainService.findById.mockResolvedValue(dualRoleUser)
      const deadJwt = sign(
        { sub: dualRoleUser.id, email: dualRoleUser.email, role: dualRoleUser.role, loginId: 'login-gone' },
        'test-secret'
      )
      tokenService.decodeToken.mockReturnValue({
        sub: dualRoleUser.id,
        email: dualRoleUser.email,
        iat: 2000000000,
        loginId: 'login-gone',
      })
      // Even if login-gone existed for another user, it must still be refused for user-1.
      activeLogins.add('login-gone:other-user')

      const middleware = new AuthMiddleware(authService, courierDomainService as any, { getByUserId: jest.fn() } as any)
      jest.spyOn(console, 'log').mockImplementation(() => {})

      for (const url of ['/api/courier/v1/deliveries', '/api/admin/v1/couriers']) {
        const req: any = { headers: { authorization: `Bearer ${deadJwt}` }, query: {}, originalUrl: url }
        const next = jest.fn()
        await middleware.use(req, {} as any, next)

        expect(next.mock.calls[0][0]).toBeInstanceOf(SignedOutException)
      }
    })

    test('HTTP: a valid rider token sets req.currentLoginId from the verified Bearer or refresh token', async () => {
      const rider = makeUser()
      userDomainService.findById.mockResolvedValue(rider)
      const validJwt = sign(
        { sub: rider.id, email: rider.email, role: rider.role, loginId: 'login-alive' },
        'test-secret'
      )
      tokenService.decodeToken.mockReturnValue({
        sub: rider.id,
        email: rider.email,
        iat: 2000000000,
        loginId: 'login-alive',
      })
      tokenService.decodeRefreshToken.mockReturnValue({
        sub: rider.id,
        email: rider.email,
        iat: 2000000000,
        loginId: 'login-alive',
      })

      const middleware = new AuthMiddleware(authService, courierDomainService as any, { getByUserId: jest.fn() } as any)

      const bearerReq: any = {
        headers: { authorization: `Bearer ${validJwt}` },
        query: {},
        originalUrl: '/api/courier/v1/courier/logins',
      }
      const next1 = jest.fn()
      await middleware.use(bearerReq, {} as any, next1)
      expect(next1).toHaveBeenCalledWith()
      expect(bearerReq.currentLoginId).toBe('login-alive')
      expect(loginIdOfVerifiedToken(validJwt)).toBe('login-alive')

      const refreshReq: any = {
        headers: { 'x-refresh-token': validJwt },
        query: {},
        method: 'POST',
        originalUrl: REFRESH_TOKENS_PATH,
      }
      const next2 = jest.fn()
      await middleware.use(refreshReq, {} as any, next2)
      expect(next2).toHaveBeenCalledWith()
      expect(refreshReq.currentLoginId).toBe('login-alive')
    })

    test('HTTP & refresh: reason precedence is deactivated > closed > credentials changed > signed out', async () => {
      const changedAt = new Date('2026-12-20T10:00:00.000Z')
      const olderIat = Math.floor(changedAt.getTime() / 1000) - 60
      const deadPayload = { sub: 'user-1', email: 'rider@coop.gr', iat: olderIat, loginId: 'login-dead' }
      tokenService.decodeToken.mockReturnValue(deadPayload)
      tokenService.decodeRefreshToken.mockReturnValue(deadPayload)

      // 1. All four fail -> ACCOUNT_DEACTIVATED wins.
      courierDomainService.isUserDeactivated.mockResolvedValue(true)
      userDomainService.findById.mockResolvedValue(
        makeUser({ closedAt: changedAt, credentialsChangedAt: changedAt })
      )
      await expect(
        authService.userForAuthorizationHeader('Bearer t', { riderRoute: true })
      ).rejects.toBeInstanceOf(AccountDeactivatedException)
      await expect(authService.userForRefreshToken('Bearer t')).rejects.toBeInstanceOf(AccountDeactivatedException)

      // 2. Active, but closed + credentialsChanged + dead login -> LOGIN_CLOSED wins.
      courierDomainService.isUserDeactivated.mockResolvedValue(false)
      await expect(
        authService.userForAuthorizationHeader('Bearer t', { riderRoute: true })
      ).rejects.toBeInstanceOf(LoginClosedException)
      await expect(authService.userForRefreshToken('Bearer t')).rejects.toBeInstanceOf(LoginClosedException)

      // 3. Active & open, but credentialsChanged + dead login -> CREDENTIALS_CHANGED wins.
      userDomainService.findById.mockResolvedValue(makeUser({ closedAt: null, credentialsChangedAt: changedAt }))
      await expect(
        authService.userForAuthorizationHeader('Bearer t', { riderRoute: true })
      ).rejects.toBeInstanceOf(CredentialsChangedException)
      await expect(authService.userForRefreshToken('Bearer t')).rejects.toBeInstanceOf(CredentialsChangedException)

      // 4. Active, open & fresh credentials, but dead login -> SIGNED_OUT.
      userDomainService.findById.mockResolvedValue(makeUser({ closedAt: null, credentialsChangedAt: null }))
      await expect(
        authService.userForAuthorizationHeader('Bearer t', { riderRoute: true })
      ).rejects.toBeInstanceOf(SignedOutException)
      await expect(authService.userForRefreshToken('Bearer t')).rejects.toBeInstanceOf(SignedOutException)
    })

    test('HTTP & refresh: restaurant and admin tokens without loginId are unchanged (AC-15)', async () => {
      for (const role of [EnumUserRole.PARTNER, EnumUserRole.ADMIN, EnumUserRole.DISPATCHER]) {
        const user = makeUser({ id: `u-${role}`, role: [role] })
        userDomainService.findById.mockResolvedValue(user)
        tokenService.decodeToken.mockReturnValue({ sub: user.id, email: user.email, iat: 2000000000 })
        tokenService.decodeRefreshToken.mockReturnValue({ sub: user.id, email: user.email, iat: 2000000000 })

        // Even with riderRoute: true, AuthDomainService does not throw SIGNED_OUT (the role guard answers 403).
        await expect(authService.userForAuthorizationHeader('Bearer tok', { riderRoute: true })).resolves.toBe(user)
        await expect(authService.userForAuthorizationHeader('Bearer tok', { riderRoute: false })).resolves.toBe(user)
        await expect(authService.userForRefreshToken('Bearer tok')).resolves.toBe(user)
      }
      expect(courierLoginRepository.exists).not.toHaveBeenCalled()
    })

    test('refreshTokens: renews the existing loginId and refuses with SIGNED_OUT when missing or renew returns false', async () => {
      const rider = makeUser()
      userDomainService.findById.mockResolvedValue(rider)

      // Valid renewal keeps loginId in the new tokens.
      tokenService.decodeRefreshToken.mockReturnValue({ sub: rider.id, email: rider.email, loginId: 'login-alive' })
      await authService.refreshTokens(rider.id, 'refresh-tok')
      expect(courierLoginRepository.renew).toHaveBeenCalledWith('login-alive', rider.id, expect.any(Date), expect.any(Date))
      expect(tokenService.createEmailAuthSession).toHaveBeenCalledWith(
        expect.objectContaining({ sub: rider.id, loginId: 'login-alive' })
      )

      // Dead loginId -> SignedOutException, no new session signed.
      tokenService.createEmailAuthSession.mockClear()
      tokenService.decodeRefreshToken.mockReturnValue({ sub: rider.id, email: rider.email, loginId: 'login-dead' })
      await expect(authService.refreshTokens(rider.id, 'refresh-tok')).rejects.toBeInstanceOf(SignedOutException)
      expect(tokenService.createEmailAuthSession).not.toHaveBeenCalled()

      // No loginId (pre-spec token) -> SignedOutException, no new session signed.
      tokenService.decodeRefreshToken.mockReturnValue({ sub: rider.id, email: rider.email })
      await expect(authService.refreshTokens(rider.id, 'refresh-tok')).rejects.toBeInstanceOf(SignedOutException)
      expect(tokenService.createEmailAuthSession).not.toHaveBeenCalled()
    })
  })

  describe('Door 2: Socket.IO adapter (both namespaces)', () => {
    let mockJwtService: { verify: jest.Mock }
    let mockUserRepository: { findUserWithEmail: jest.Mock }
    let mockCourierRepository: { isUserDeactivated: jest.Mock }
    let mockCourierLoginRepository: { exists: jest.Mock }
    let courierMiddleware: (socket: any, next: (err?: any) => void) => Promise<void>
    let adminMiddleware: (socket: any, next: (err?: any) => void) => Promise<void>
    let activeLogins: Set<string>

    beforeEach(() => {
      activeLogins = new Set(['login-alive:user-1'])
      mockJwtService = { verify: jest.fn() }
      mockUserRepository = { findUserWithEmail: jest.fn() }
      mockCourierRepository = { isUserDeactivated: jest.fn().mockResolvedValue(false) }
      mockCourierLoginRepository = {
        exists: jest.fn(async (loginId: string, userId: string) => activeLogins.has(`${loginId}:${userId}`)),
      }
      const mockApp = {
        get: jest.fn((token: unknown) => {
          if (token === JwtService) return mockJwtService
          if (token === UserRepository) return mockUserRepository
          if (token === CourierRepository) return mockCourierRepository
          if (token === CourierLoginRepository) return mockCourierLoginRepository
          return null
        }),
      }
      jest.spyOn(IoAdapter.prototype, 'createIOServer').mockImplementation(() => new Server())
      const adapter = new SocketIOAdapter(mockApp as any, {} as any)
      jest.spyOn((adapter as any).logger, 'debug').mockImplementation(() => {})
      jest.spyOn((adapter as any).logger, 'log').mockImplementation(() => {})
      jest.spyOn((adapter as any).logger, 'warn').mockImplementation(() => {})
      jest.spyOn((adapter as any).logger, 'error').mockImplementation(() => {})

      const server = adapter.createIOServer(0, {} as any)
      courierMiddleware = (server.of(SOCKET_GATEWAY_NAMESPACE) as any)._fns[0]
      adminMiddleware = (server.of(ADMIN_SOCKET_NAMESPACE) as any)._fns[0]
    })

    afterEach(() => {
      jest.restoreAllMocks()
    })

    const socketWithAuth = () => ({ handshake: { auth: { authorization: 'Bearer tok' }, headers: {} } })

    test('both namespaces refuse a dead loginId with SignedOutException and data.code SIGNED_OUT', async () => {
      const dual = { id: 'user-1', email: 'both@coop.gr', role: [EnumUserRole.COURIER, EnumUserRole.ADMIN] }
      mockUserRepository.findUserWithEmail.mockResolvedValue(dual)
      mockJwtService.verify.mockReturnValue({ sub: dual.id, email: dual.email, role: dual.role, loginId: 'login-dead' })

      for (const mw of [courierMiddleware, adminMiddleware]) {
        const socket: any = socketWithAuth()
        const next = jest.fn()
        await mw(socket, next)

        const err = next.mock.calls[0][0]
        expect(err).toBeInstanceOf(SignedOutException)
        expect(err.getStatus()).toBe(401)
        expect(err.data).toEqual({ code: ErrorCode.SIGNED_OUT })
        expect(socket.loginId).toBeUndefined()
      }
    })

    test('only couriers refuses a token without loginId; admins accepts it (also for a dual-role rider+admin)', async () => {
      const dual = { id: 'user-1', email: 'both@coop.gr', role: [EnumUserRole.COURIER, EnumUserRole.ADMIN] }
      mockUserRepository.findUserWithEmail.mockResolvedValue(dual)
      mockJwtService.verify.mockReturnValue({ sub: dual.id, email: dual.email, role: dual.role })

      // couriers refuses with data.code SIGNED_OUT.
      const courierNext = jest.fn()
      await courierMiddleware(socketWithAuth(), courierNext)
      expect(courierNext.mock.calls[0][0]).toBeInstanceOf(SignedOutException)
      expect(courierNext.mock.calls[0][0].data).toEqual({ code: ErrorCode.SIGNED_OUT })

      // admins accepts it.
      const adminSocket: any = socketWithAuth()
      const adminNext = jest.fn()
      await adminMiddleware(adminSocket, adminNext)
      expect(adminNext).toHaveBeenCalledWith()
      expect(adminSocket.userId).toBe('user-1')
      expect(adminSocket.loginId).toBeUndefined()
    })

    test('remembers socket.loginId when a rider connects with a live login', async () => {
      const rider = { id: 'user-1', email: 'rider@coop.gr', role: [EnumUserRole.COURIER] }
      mockUserRepository.findUserWithEmail.mockResolvedValue(rider)
      mockJwtService.verify.mockReturnValue({ sub: rider.id, email: rider.email, role: rider.role, loginId: 'login-alive' })

      const socket: any = socketWithAuth()
      const next = jest.fn()
      await courierMiddleware(socket, next)

      expect(next).toHaveBeenCalledWith()
      expect(socket.loginId).toBe('login-alive')
    })

    test('a database error while asking exists carries NO data.code so the app tries again', async () => {
      const rider = { id: 'user-1', email: 'rider@coop.gr', role: [EnumUserRole.COURIER] }
      mockUserRepository.findUserWithEmail.mockResolvedValue(rider)
      mockJwtService.verify.mockReturnValue({ sub: rider.id, email: rider.email, role: rider.role, loginId: 'login-alive' })
      mockCourierLoginRepository.exists.mockRejectedValue(new Error('Postgres connection reset'))

      const next = jest.fn()
      await courierMiddleware(socketWithAuth(), next)

      expect(next).toHaveBeenCalledTimes(1)
      const err = next.mock.calls[0][0]
      expect(err).toBeDefined()
      expect(err).not.toBeInstanceOf(SignedOutException)
      expect(err.data).toBeUndefined()
    })

    test('reason precedence on socket handshake: deactivated > closed > credentials changed > signed out', async () => {
      const changedAt = new Date('2026-12-20T10:00:00.000Z')
      const olderIat = Math.floor(changedAt.getTime() / 1000) - 60
      mockJwtService.verify.mockReturnValue({
        sub: 'user-1',
        email: 'rider@coop.gr',
        role: ['COURIER'],
        iat: olderIat,
        loginId: 'login-dead',
      })

      // 1. Deactivated wins.
      mockCourierRepository.isUserDeactivated.mockResolvedValue(true)
      mockUserRepository.findUserWithEmail.mockResolvedValue({
        id: 'user-1',
        email: 'rider@coop.gr',
        role: [EnumUserRole.COURIER],
        closedAt: changedAt,
        credentialsChangedAt: changedAt,
      })
      const n1 = jest.fn()
      await courierMiddleware(socketWithAuth(), n1)
      expect(n1.mock.calls[0][0].data).toEqual({ code: ErrorCode.ACCOUNT_DEACTIVATED })

      // 2. Closed wins over credentials changed & signed out.
      mockCourierRepository.isUserDeactivated.mockResolvedValue(false)
      const n2 = jest.fn()
      await courierMiddleware(socketWithAuth(), n2)
      expect(n2.mock.calls[0][0].data).toEqual({ code: ErrorCode.LOGIN_CLOSED })

      // 3. Credentials changed wins over signed out.
      mockUserRepository.findUserWithEmail.mockResolvedValue({
        id: 'user-1',
        email: 'rider@coop.gr',
        role: [EnumUserRole.COURIER],
        closedAt: null,
        credentialsChangedAt: changedAt,
      })
      const n3 = jest.fn()
      await courierMiddleware(socketWithAuth(), n3)
      expect(n3.mock.calls[0][0].data).toEqual({ code: ErrorCode.CREDENTIALS_CHANGED })
      expect(n3.mock.calls[0][0].message).toBe(CREDENTIALS_CHANGED_MESSAGE)

      // 4. Dead loginId -> SIGNED_OUT.
      mockUserRepository.findUserWithEmail.mockResolvedValue({
        id: 'user-1',
        email: 'rider@coop.gr',
        role: [EnumUserRole.COURIER],
        closedAt: null,
        credentialsChangedAt: null,
      })
      const n4 = jest.fn()
      await courierMiddleware(socketWithAuth(), n4)
      expect(n4.mock.calls[0][0].data).toEqual({ code: ErrorCode.SIGNED_OUT })
    })
  })

  describe('Door 3: SocketGateway.handleConnection & disconnectOtherLogins', () => {
    const fakeSocket = (id: string, userId: string, loginId?: string): any => ({
      id,
      userId,
      loginId,
      channelNames: [`COURIER:${userId}`],
      on: jest.fn(),
      disconnect: jest.fn(),
      emit: jest.fn(),
    })

    test('handleConnection puts the client on the list FIRST, then asks exists and closes it when the line is gone or missing', async () => {
      const order: string[] = []
      const socketService = new SocketIOService()
      const origHandle = socketService.handleConnection.bind(socketService)
      jest.spyOn(socketService, 'handleConnection').mockImplementation((client) => {
        order.push('listed')
        origHandle(client)
      })
      const courierLoginRepository = {
        exists: jest.fn(async (loginId: string, userId: string) => {
          order.push(`exists:${loginId}:${userId}`)
          return loginId === 'login-alive' && userId === 'user-1'
        }),
      }
      const gateway = new SocketGateway(socketService, courierLoginRepository as any)

      // Dead line -> added to list first, then checked, then disconnected.
      const deadClient = fakeSocket('sock-dead', 'user-1', 'login-dead')
      await gateway.handleConnection(deadClient)
      expect(order).toEqual(['listed', 'exists:login-dead:user-1'])
      expect(deadClient.disconnect).toHaveBeenCalledWith(true)

      // Missing loginId -> disconnected without calling exists.
      const noLoginClient = fakeSocket('sock-none', 'user-1', undefined)
      await gateway.handleConnection(noLoginClient)
      expect(noLoginClient.disconnect).toHaveBeenCalledWith(true)

      // Live line -> kept open.
      const liveClient = fakeSocket('sock-live', 'user-1', 'login-alive')
      await gateway.handleConnection(liveClient)
      expect(liveClient.disconnect).not.toHaveBeenCalled()
    })

    test('handleConnection leaves the client open and logs when exists throws a database error', async () => {
      const socketService = new SocketIOService()
      const courierLoginRepository = {
        exists: jest.fn().mockRejectedValue(new Error('DB transient error')),
      }
      const gateway = new SocketGateway(socketService, courierLoginRepository as any)
      const errSpy = jest.spyOn((gateway as any).logger as Logger, 'error').mockImplementation(() => {})

      const client = fakeSocket('sock-1', 'user-1', 'login-alive')
      await gateway.handleConnection(client)

      expect(client.disconnect).not.toHaveBeenCalled()
      expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('sock-1'))
      errSpy.mockRestore()
    })

    test('SocketIOService & SocketIODispatcher.disconnectOtherLogins close only this rider’s other couriers connections, leaving this phone, other riders and admin connections open', () => {
      const socketService = new SocketIOService()
      const adminGateway = { disconnectUser: jest.fn(), publishMessage: jest.fn() }
      const dispatcher = new SocketIODispatcher(socketService, adminGateway as any)

      const myPhone = fakeSocket('s-mine', 'user-1', 'login-mine')
      const myOtherPhone = fakeSocket('s-other', 'user-1', 'login-other')
      const myThirdPhone = fakeSocket('s-third', 'user-1', 'login-third')
      const otherRider = fakeSocket('s-stranger', 'user-2', 'login-stranger')

      for (const s of [myPhone, myOtherPhone, myThirdPhone, otherRider]) {
        socketService.handleConnection(s)
      }

      dispatcher.disconnectOtherLogins('user-1', 'login-mine')

      // Only the rider's OTHER logins on couriers were closed.
      expect(myOtherPhone.disconnect).toHaveBeenCalledWith(true)
      expect(myThirdPhone.disconnect).toHaveBeenCalledWith(true)
      // This phone and other riders stay open.
      expect(myPhone.disconnect).not.toHaveBeenCalled()
      expect(otherRider.disconnect).not.toHaveBeenCalled()
      // Admin namespace is NEVER touched by disconnectOtherLogins.
      expect(adminGateway.disconnectUser).not.toHaveBeenCalled()
    })

    test('AblyDispatcher.disconnectOtherLogins logs a warning and does not throw', () => {
      const ablyDispatcher = new AblyDispatcher({} as any)
      const warnSpy = jest.spyOn((ablyDispatcher as any).logger as Logger, 'warn').mockImplementation(() => {})

      expect(() => ablyDispatcher.disconnectOtherLogins('user-1')).not.toThrow()
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('user-1'))
      warnSpy.mockRestore()
    })
  })
})

import { JwtService } from '@nestjs/jwt'
import { IoAdapter } from '@nestjs/platform-socket.io'
import { EnumUserRole } from '@prisma/types'
import { Server } from 'socket.io'
import { ErrorCode } from 'src/errors'
import { UserRepository } from 'src/persistence/repositories/user.repository'
import { ADMIN_SOCKET_NAMESPACE } from './admin-socket.gateway'
import { SocketIOAdapter } from './socketio.adapter'
import { SOCKET_GATEWAY_NAMESPACE } from './socketio.gateway'

// Spec 0108 (AC-14): a closed login opens no live connection, and hears why.
describe('a closed login at the socket handshake', () => {
  afterEach(() => jest.restoreAllMocks())

  test.each([SOCKET_GATEWAY_NAMESPACE, ADMIN_SOCKET_NAMESPACE])('%s refuses it with LOGIN_CLOSED', async (name) => {
    const closedAt = new Date()
    const user = {
      id: 'u',
      role: [EnumUserRole.DISPATCHER],
      closedAt,
      // Closing changes this too; the closed answer must win.
      credentialsChangedAt: closedAt,
    }
    const jwt = { verify: () => ({ email: 'duty@coop.gr', iat: 1 }) }
    const users = { findUserWithEmail: async () => user }
    const app = { get: (token: unknown) => (token === JwtService ? jwt : token === UserRepository ? users : null) }
    // No real port or server.
    jest.spyOn(IoAdapter.prototype, 'createIOServer').mockImplementation(() => new Server())
    const server = new SocketIOAdapter(app as any, {} as any).createIOServer(0, {} as any)
    const middleware = (server.of(name) as any)._fns[0]
    const next = jest.fn()

    await middleware({ handshake: { auth: { authorization: 'Bearer token' }, headers: {} }, join: jest.fn() }, next)

    expect(next.mock.calls).toHaveLength(1)
    expect(next.mock.calls[0][0]).toMatchObject({ data: { code: ErrorCode.LOGIN_CLOSED } })
  })
})

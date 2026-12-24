import { EnumUserRole } from '@prisma/types'
import * as errors from 'src/errors'
import { AuthDomainService } from './auth.domain.service'

// Spec 0108 (AC-14): a closed dashboard login is refused at every door, and hears that it is closed rather than that its
// password changed (closing changes both).
describe('a closed login at each door', () => {
  const closed = {
    id: 'u',
    email: 'duty@coop.gr',
    password: 'hash',
    role: [EnumUserRole.DISPATCHER],
    closedAt: new Date('2026-12-20T10:00:00Z'),
    // Every token below is older than this, so the credentials check would refuse it too.
    credentialsChangedAt: new Date('2026-12-20T10:00:00Z'),
  }
  const users = {
    findById: jest.fn().mockResolvedValue(closed),
    findByEmail: jest.fn().mockResolvedValue(closed),
    findUserWithEmail: jest.fn().mockResolvedValue(closed),
  }
  const tokens = {
    decodeToken: () => ({ sub: 'u', iat: 1 }),
    decodeRefreshToken: () => ({ sub: 'u', iat: 1 }),
    createEmailAuthSession: jest.fn(),
  }
  const passwords = { compare: jest.fn(async (plain: string) => plain === 'right') }
  const service = new AuthDomainService(users as any, {} as any, {} as any, passwords as any, tokens as any, {} as any)

  test.each([
    [
      'sign in with the right password',
      403,
      () => service.loginWithEmail({ email: 'duty@coop.gr', password: 'right' }),
    ],
    ['an old access token', 401, () => service.userForAuthorizationHeader('Bearer old')],
    ['an old refresh token', 401, () => service.userForRefreshToken('Bearer old')],
    ['renewing the session', 401, () => service.refreshTokens('u', 'old')],
    ['a new session', 401, () => service.createSessionForUser(closed as any)],
  ])('%s is refused with LOGIN_CLOSED (%i) and no session is made', async (_door, status, open) => {
    const refusal = await (open as () => Promise<unknown>)().then(
      () => undefined,
      (error) => error
    )

    expect(refusal).toBeInstanceOf(errors.LoginClosedException)
    expect(refusal.getStatus()).toBe(status)
    expect(tokens.createEmailAuthSession).not.toHaveBeenCalled()
  })

  test('a wrong password is not told that the login is closed', async () => {
    await expect(service.loginWithEmail({ email: 'duty@coop.gr', password: 'wrong' })).rejects.toThrow(
      'These credentials are incorrect'
    )
  })
})

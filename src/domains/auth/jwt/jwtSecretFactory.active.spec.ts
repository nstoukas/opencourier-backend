import { assertJwtSecretsDiffer } from './jwtSecretFactory'

const LOGIN = 'test-login-secret-9f3a'
const REFRESH = 'test-refresh-secret-4c7d'

describe('assertJwtSecretsDiffer (row 213)', () => {
  it('does nothing when the secrets differ', () => {
    expect(() => assertJwtSecretsDiffer(LOGIN, REFRESH)).not.toThrow()
  })

  it('throws when the secrets are equal', () => {
    expect(() => assertJwtSecretsDiffer(LOGIN, LOGIN)).toThrow()
  })

  it('names both settings and never prints either value', () => {
    let message = ''
    try {
      assertJwtSecretsDiffer(LOGIN, LOGIN)
    } catch (e) {
      message = (e as Error).message
    }
    expect(message).toContain('JWT_SECRET_KEY')
    expect(message).toContain('JWT_REFRESH_SECRET_KEY')
    expect(message).not.toContain(LOGIN)
    expect(message).not.toContain(REFRESH)
  })
})

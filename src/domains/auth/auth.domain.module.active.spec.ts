import { JwtModule } from '@nestjs/jwt'
import { AuthDomainModule } from './auth.domain.module'
import { JWT_EXPIRATION, JWT_REFRESH_SECRET_KEY, JWT_SECRET_KEY } from '../../constants'

const LOGIN = 'test-login-secret-9f3a'
const REFRESH = 'test-refresh-secret-4c7d'

// Pull the real useFactory out of the module's JwtModule.registerAsync(...) import.
const getRealFactory = (): ((config: { get: (key: string) => unknown }) => any) => {
  const imports: any[] = Reflect.getMetadata('imports', AuthDomainModule)
  const jwt = imports.find((i) => i && i.module === JwtModule)
  expect(jwt).toBeDefined()
  const provider = (jwt.providers as any[]).find((p) => p && typeof p.useFactory === 'function')
  expect(provider).toBeDefined()
  return provider.useFactory
}

const run = (values: Record<string, unknown>) => {
  const factory = getRealFactory()
  return () => factory({ get: (key: string) => values[key] })
}

describe('AuthDomainModule JwtModule factory (row 213)', () => {
  it('starts with the login secret, refresh secret and expiry when the secrets differ', () => {
    const options = run({ [JWT_SECRET_KEY]: LOGIN, [JWT_REFRESH_SECRET_KEY]: REFRESH, [JWT_EXPIRATION]: '15m' })()
    expect(options).toEqual({
      secret: LOGIN,
      refreshSecret: REFRESH,
      signOptions: { expiresIn: '15m' },
    })
  })

  it('refuses to start when the two secrets are equal', () => {
    expect(run({ [JWT_SECRET_KEY]: LOGIN, [JWT_REFRESH_SECRET_KEY]: LOGIN, [JWT_EXPIRATION]: '15m' })).toThrow()
  })

  it('names both settings and never prints the secret', () => {
    let message = ''
    try {
      run({ [JWT_SECRET_KEY]: LOGIN, [JWT_REFRESH_SECRET_KEY]: LOGIN, [JWT_EXPIRATION]: '15m' })()
    } catch (e) {
      message = (e as Error).message
    }
    expect(message).toContain('JWT_SECRET_KEY')
    expect(message).toContain('JWT_REFRESH_SECRET_KEY')
    expect(message).not.toContain(LOGIN)
  })

  it('still refuses a missing login secret', () => {
    expect(run({ [JWT_REFRESH_SECRET_KEY]: REFRESH, [JWT_EXPIRATION]: '15m' })).toThrow()
  })

  it('still refuses a missing refresh secret', () => {
    expect(run({ [JWT_SECRET_KEY]: LOGIN, [JWT_EXPIRATION]: '15m' })).toThrow()
  })

  it('still refuses a missing expiry', () => {
    expect(run({ [JWT_SECRET_KEY]: LOGIN, [JWT_REFRESH_SECRET_KEY]: REFRESH })).toThrow()
  })
})

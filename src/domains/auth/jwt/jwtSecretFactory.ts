import { ConfigService } from '@nestjs/config'
import { JWT_REFRESH_SECRET_KEY, JWT_SECRET_KEY } from '../../../constants'

// Row 213: a refresh token sent as a Bearer login is refused only because it was
// signed with a different secret than login tokens (rows 211 and 212 rest on this).
// With equal secrets a refresh token would pass as a login token for its whole,
// longer life, so the backend refuses to start. The message names the two settings
// and never their values, since it lands in the startup log.
export const assertJwtSecretsDiffer = (secret: string, refreshSecret: string): void => {
  if (secret === refreshSecret) {
    throw new Error(
      `${JWT_SECRET_KEY} and ${JWT_REFRESH_SECRET_KEY} must differ: with equal secrets a refresh token passes as a login token. Set a different value for one of them.`
    )
  }
}

export const jwtSecretFactory = {
  provide: JWT_SECRET_KEY,
  useFactory: (configService: ConfigService): Promise<string> => {
    const secret = configService.get(JWT_SECRET_KEY)
    if (secret) {
      return secret
    }
    throw new Error('jwtSecretFactory missing secret')
  },
  inject: [ConfigService],
}

export const jwtRefreshSecretFactory = {
  provide: JWT_REFRESH_SECRET_KEY,
  useFactory: (configService: ConfigService): Promise<string> => {
    const secret = configService.get(JWT_REFRESH_SECRET_KEY)
    if (secret) {
      return secret
    }
    throw new Error('jwtRefreshSecretFactory missing secret')
  },
  inject: [ConfigService],
}

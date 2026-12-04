import { Global, Module } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { JwtModule } from '@nestjs/jwt'
import { AuthDomainService } from './auth.domain.service'
import { TokenService } from './token.service'
import { JWT_EXPIRATION, JWT_REFRESH_SECRET_KEY, JWT_SECRET_KEY } from '../../constants'
import { PassportModule } from '@nestjs/passport'
import { PasswordService } from './password.service'
import { JwtStrategy } from './jwt/jwt.strategy'
import { assertJwtSecretsDiffer, jwtRefreshSecretFactory, jwtSecretFactory } from './jwt/jwtSecretFactory'
import { UserDomainModule } from '../user/user.domain.module'
import { CourierDomainModule } from '../courier/courier.domain.module'
import { JwtRefreshStrategy } from './jwt/jwt-refresh.strategy'
import { AblyModule } from 'src/integrations/ably/ably.module'
import { PartnerDomainModule } from '../partner/partner.domain.module'
import { ConfigDomainModule } from '../config/config.domain.module'

@Global()
@Module({
  imports: [
    AblyModule, // Required to import ably service when global socket dispatcher is socketio.
    PassportModule,
    UserDomainModule,
    CourierDomainModule,
    PartnerDomainModule,
    // Spec 0051: the deactivated message names the co-op's dispatch phone.
    ConfigDomainModule,
    JwtModule.registerAsync({
      imports: [],
      inject: [ConfigService],
      useFactory: (configService: ConfigService) => {
        const secret = configService.get(JWT_SECRET_KEY)
        const refreshSecret = configService.get(JWT_REFRESH_SECRET_KEY)
        const expiresIn = configService.get(JWT_EXPIRATION)
        if (!secret) {
          throw new Error("Didn't get a valid jwt secret")
        }
        if (!refreshSecret) {
          throw new Error("Didn't get a valid jwt refresh secret")
        }
        // Row 213: equal secrets would let a refresh token act as a login token.
        assertJwtSecretsDiffer(secret, refreshSecret)
        if (!expiresIn) {
          throw new Error('Jwt expire in value is not valid')
        }
        return {
          secret: secret,
          refreshSecret: refreshSecret,
          signOptions: { expiresIn },
        }
      },
    }),
  ],
  providers: [
    AuthDomainService,
    PasswordService,
    JwtStrategy,
    JwtRefreshStrategy,
    jwtSecretFactory,
    jwtRefreshSecretFactory,
    TokenService,
    ConfigService,
  ],
  exports: [AuthDomainService, PasswordService],
})
export class AuthDomainModule {}
